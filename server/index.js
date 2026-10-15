#!/usr/bin/env node
// VibeCoderPro server: express static + REST API + WebSocket at /ws.
//
// Usage: vibecoderpro [workspaceDir]   (or: node server/index.js [workspaceDir])
// Env:   PORT (4180), PREVIEW_PORT (PORT+1), OPENROUTER_API_KEY, OLLAMA_URL

import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';

import { getCatalog, listModels, pullOllamaModel, testProvider, validateOpenRouterKey, invalidateGatewayCache } from './models.js';
import { authorizeGatewayMutation, mergeGatewayConnection, normalizeGatewayConnection, validateGatewayConnection } from './gateway.js';
import { ModelRouter } from './router.js';
import { SessionStore } from './sessions.js';
import { AgentRun } from './agent.js';
import { restoreCheckpoint, listCheckpoints } from './recovery.js';
import { createAccess } from './access.js';
import { registerDeploymentRoutes } from './deployment-routes.js';
import {
  PAGE_CHECK_DEFAULT_WAIT,
  PAGE_CHECK_GRACE_MS,
  PAGE_CHECK_MAX_WAIT,
  PAGE_CHECK_NO_CLIENT,
  mergeResiliencePass,
  resolveInWorkspace,
  shouldRunResiliencePass,
} from './tools.js';
import {
  DATA_DIR,
  CONFIG_PATH,
  activeProject,
  addProject,
  applyConfigPatch,
  completeOnboarding,
  getConfig,
  getProject,
  getProjectDeploymentProfile,
  setProjectDeploymentProfile,
  projectPath,
  isManagedDesktop,
  gatewayConnection,
  gatewaySecureMode,
  legacyProject,
  loadConfig,
  publicConfig,
  removeProject,
  renameProject,
  resolveInHome,
  setProviderKey,
  setGatewayConnection,
  clearGatewayConnection,
  switchProject,
} from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');

const FILE_MAX_BYTES = 200 * 1024;
const TREE_EXCLUDE = new Set(['.git', 'node_modules', '.data']);
// Preview's default-page search: three levels deep, and never more folders than
// this, so pointing the app at a huge tree cannot stall the request.
const PREVIEW_DEPTH = 3;
const PREVIEW_SCAN_CAP = 400;
const PREVIEW_ENTRY_MAX = 12; // how many candidates the entry endpoint reports

const PORT = Number(process.env.PORT || 4180);
const HOST = process.env.HOST || '127.0.0.1';
// v9: the preview gets its OWN origin so a previewed app cannot read or clear
// the studio's localStorage. Its port is announced in the config frame — the
// client never guesses it. 0 once we know the listener could not start.
const PREVIEW_PORT_WANTED = Number(process.env.PREVIEW_PORT || PORT + 1);
let previewPort = 0;

/** A URL the browser can actually reach — 0.0.0.0/:: are bind addresses, not hosts. */
function urlHost(host) {
  if (!host || host === '0.0.0.0' || host === '::' || host === '::0') return '127.0.0.1';
  return host.includes(':') ? `[${host}]` : host;
}
const STUDIO_ORIGIN = `http://${urlHost(HOST)}:${PORT}`;
function previewOrigin() {
  return previewPort ? `http://${urlHost(HOST)}:${previewPort}` : '';
}

loadConfig(process.argv[2]);

let VERSION = '0.0.0';
try {
  VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || VERSION;
} catch {
  // Keep booting even without a readable package.json.
}

/* ------------------------------------------------------------------ *
 * Path helpers
 * ------------------------------------------------------------------ */

function httpError(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function apiError(res, err) {
  const message = err?.message || String(err);
  if (err?.status) return res.status(err.status).json({ error: message });
  if (/escapes the workspace|outside your home/.test(message)) return res.status(400).json({ error: message });
  if (err?.code === 'ENOENT') return res.status(404).json({ error: 'That path does not exist.' });
  if (err?.code === 'EACCES' || err?.code === 'EPERM') return res.status(403).json({ error: 'Permission denied.' });
  if (err?.code === 'ENOTDIR') return res.status(400).json({ error: 'That path is not a directory.' });
  return res.status(500).json({ error: message });
}

/** Root folder for a REST request: the given project, or the active one. */
function projectRoot(projectId) {
  const given = typeof projectId === 'string' ? projectId.trim() : '';
  if (given) {
    const project = getProject(given);
    if (!project) throw httpError(`Project ${given} not found.`, 404);
    return project.path;
  }
  const active = activeProject();
  if (!active) throw httpError('No project is open.', 400);
  return active.path;
}

function authorizedDesktopProjectPath(given, supplied) {
  if (!process.env.HARNESS_PROJECT_CAPABILITY || typeof supplied !== 'string') return false;
  let real;
  try { real = fs.realpathSync(path.resolve(String(given || ''))); } catch { return false; }
  const expected = crypto.createHmac('sha256', process.env.HARNESS_PROJECT_CAPABILITY).update(real).digest('hex');
  const actual = Buffer.from(supplied);
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
}
function authorizedDesktopAction(action, supplied) {
  if (!process.env.HARNESS_PROJECT_CAPABILITY || typeof supplied !== 'string') return false;
  const expected = crypto.createHmac('sha256', process.env.HARNESS_PROJECT_CAPABILITY).update(action).digest('hex');
  const actual = Buffer.from(supplied); const wanted = Buffer.from(expected);
  return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
}

/** Resolve a project-relative path, refusing `..` escapes and symlinks that leave it. */
async function resolveProjectFile(root, rel) {
  const abs = resolveInWorkspace(root, rel); // throws on `..` / absolute escapes
  let real = abs;
  try {
    real = await fsp.realpath(abs);
  } catch {
    return abs; // does not exist yet — the caller's stat will report it
  }
  const relToRoot = path.relative(root, real);
  if (relToRoot && (relToRoot.startsWith('..') || path.isAbsolute(relToRoot))) {
    throw new Error(`Path "${rel}" escapes the workspace.`);
  }
  return real;
}

function toProjectRel(root, abs) {
  const rel = path.relative(root, abs);
  return rel ? rel.split(path.sep).join('/') : '.';
}

/** NUL bytes or a high share of control characters => not a text file. */
function looksBinary(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 8000));
  if (sample.length === 0) return false;
  let control = 0;
  for (const byte of sample) {
    if (byte === 0) return true;
    if (byte < 9 || (byte > 13 && byte < 32)) control++;
  }
  return control / sample.length > 0.3;
}

/* ------------------------------------------------------------------ *
 * Wiring
 * ------------------------------------------------------------------ */

const store = new SessionStore(DATA_DIR);
const router = new ModelRouter(() => getConfig());
const restoringProjects = new Set();
const activeRuns = new Map(); // sessionId -> AgentRun

const access = createAccess({ host: HOST, port: PORT, token: process.env.HARNESS_AUTH_TOKEN || undefined });
const app = express();
app.use(access.middleware);
app.use(express.json({ limit: '2mb' }));
app.use(express.static(PUBLIC_DIR));

registerDeploymentRoutes(app, {
  dataDir: DATA_DIR, getProject, getProjectDeploymentProfile, setProjectDeploymentProfile, projectPath,
  isSecureMode: gatewaySecureMode,
  anyProjectBusy: () => activeRuns.size > 0 || restoringProjects.size > 0,
  projectBusy: id => [...activeRuns.values()].some(run => run.projectId === id) || restoringProjects.has(id),
});

app.get('/api/version', (_req, res) => res.json({ version: VERSION }));

app.post('/api/onboarding/complete', (_req, res) => {
  completeOnboarding();
  broadcast(configFrame());
  res.json({ ok: true, onboarded: true });
});

/**
 * The single source of truth for model choice: every usable model plus every id
 * in the fallback chain, the latter flagged `available:false` with a reason.
 */
app.get('/api/models', async (req, res) => {
  try {
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    res.json({ models: await listModels({ force }) });
  } catch (err) {
    res.status(500).json({ models: [], error: err.message });
  }
});

/**
 * Browsable per-provider catalog. Always 200 with {provider, ok, models, detail}
 * — a keyless or unreachable provider is `ok:false` + `detail`, never an error.
 */
app.get('/api/models/catalog', async (req, res) => {
  const provider = String(req.query.provider || '').trim();
  const force = req.query.refresh === '1' || req.query.refresh === 'true';
  try {
    res.json(await getCatalog(provider, { force }));
  } catch (err) {
    res.json({ provider, ok: false, models: [], detail: err?.message || String(err) });
  }
});

function gatewayPublicConnection(connection = gatewayConnection()) {
  return connection ? {
    baseUrl: connection.baseUrl,
    model: connection.model,
    keySet: !!connection.key,
    keyLast4: connection.key ? connection.key.slice(-4) : '',
    provider: connection.provider,
  } : null;
}

app.get('/api/ai/gateway', async (_req, res) => {
  const connection = gatewayConnection();
  if (!connection) return res.json({ connection: null, models: [] });
  try {
    const catalog = await getCatalog('gateway');
    res.json({ connection: gatewayPublicConnection(connection), models: catalog.models });
  } catch {
    res.json({ connection: gatewayPublicConnection(connection), models: [] });
  }
});

app.post('/api/ai/gateway', async (req, res) => {
  let connection;
  try { connection = normalizeGatewayConnection(req.body); }
  catch { return res.status(400).json({ error: 'Invalid AI endpoint connection.' }); }
  if (gatewaySecureMode() && !authorizeGatewayMutation(req, 'set', connection)) {
    return res.status(403).json({ error: 'This desktop action is not authorized.' });
  }
  try {
    connection = mergeGatewayConnection(connection, gatewayConnection());
    const verified = await validateGatewayConnection(connection);
    setGatewayConnection(verified);
    invalidateGatewayCache();
    const catalog = await getCatalog('gateway');
    broadcast(configFrame());
    await broadcastModels();
    res.json({ connection: gatewayPublicConnection(verified), models: catalog.models });
  } catch {
    res.status(400).json({ error: 'Could not connect to that AI endpoint. Check the URL, key, and model.' });
  }
});

app.delete('/api/ai/gateway', async (req, res) => {
  if (gatewaySecureMode() && !authorizeGatewayMutation(req, 'clear')) {
    return res.status(403).json({ error: 'This desktop action is not authorized.' });
  }
  try {
    clearGatewayConnection();
    invalidateGatewayCache();
    broadcast(configFrame());
    await broadcastModels();
    res.json({ connection: null, models: [] });
  } catch {
    res.status(500).json({ error: 'Could not clear the AI endpoint connection.' });
  }
});

/**
 * One-click install for Ollama models. Body `{model}`.
 *
 * Streams newline-delimited JSON straight through from the local daemon:
 *   {status, completed, total, percent}   …repeated…
 *   {done:true}    on success  |  {error:"…"}  on failure
 *
 * A `<name>:cloud` add ends with `{done:true, cloud:true}` — nothing was
 * downloaded, only a manifest was written (v7).
 *
 * Problems found BEFORE the stream starts (bad name, daemon down) answer with a
 * matching HTTP status and a single `{error}` JSON body — which is also a valid
 * NDJSON line, so a line-reading client sees the same shape either way.
 */
app.post('/api/ollama/pull', async (req, res) => {
  const model = typeof req.body?.model === 'string' ? req.body.model.trim() : '';

  let streaming = false;
  const write = (obj) => {
    if (!streaming) {
      streaming = true;
      res.writeHead(200, {
        'content-type': 'application/x-ndjson',
        'cache-control': 'no-cache',
        'x-accel-buffering': 'no', // never buffer a progress stream behind a proxy
      });
    }
    res.write(`${JSON.stringify(obj)}\n`);
  };

  // A closed tab must stop the download, not keep the socket busy.
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  let result;
  try {
    result = await pullOllamaModel(model, write, { signal: controller.signal });
  } catch (err) {
    result = { ok: false, started: streaming, status: 500, error: err?.message || String(err) };
  }

  if (!result.ok) {
    if (streaming || result.started) {
      write({ error: result.error });
      return res.end();
    }
    return res.status(result.status || 400).json({ error: result.error });
  }

  // The model list changed on disk — tell every open client, then close the stream.
  await broadcastModels().catch(() => {});
  // v7: a `<name>:cloud` add wrote a manifest, not gigabytes. Saying so lets the
  // client skip the "downloaded to this machine" wording entirely.
  write(result.cloud ? { done: true, cloud: true } : { done: true });
  res.end();
});

app.get('/api/health', (_req, res) => {
  const active = activeProject();
  res.json({
    ok: true,
    workspace: active ? active.path : '',
    activeProject: active ? active.id : '',
    previewOrigin: previewOrigin(),
    previewPort: previewPort || null,
  });
});

/** Directory picker: directories only, home-jailed, hidden folders hidden. */
app.get('/api/browse', async (req, res) => {
  try {
    const { home, target } = resolveInHome(req.query.path);
    const stat = await fsp.stat(target);
    if (!stat.isDirectory()) throw httpError('That path is not a folder.', 400);

    let entries = [];
    try {
      entries = await fsp.readdir(target, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'EACCES' || err.code === 'EPERM') entries = [];
      else throw err;
    }
    const dirs = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => ({ name: e.name, path: path.join(target, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));

    res.json({ path: target, parent: target === home ? null : path.dirname(target), home, dirs });
  } catch (err) {
    apiError(res, err);
  }
});

/** One level of a project's file tree, dirs first. `projectId` defaults to the active project. */
app.get('/api/tree', async (req, res) => {
  try {
    const root = projectRoot(req.query.projectId);
    const abs = await resolveProjectFile(root, req.query.path ?? '.');
    const stat = await fsp.stat(abs);
    if (!stat.isDirectory()) throw httpError('That path is not a folder.', 400);

    const dirents = await fsp.readdir(abs, { withFileTypes: true });
    const entries = [];
    for (const d of dirents) {
      if (TREE_EXCLUDE.has(d.name)) continue;
      const childAbs = path.join(abs, d.name);
      const type = d.isDirectory() ? 'dir' : 'file';
      let size = 0;
      if (type === 'file') {
        try {
          size = (await fsp.stat(childAbs)).size;
        } catch {
          size = 0;
        }
      }
      entries.push({ name: d.name, path: toProjectRel(root, childAbs), type, size });
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));

    res.json({ path: toProjectRel(root, abs), entries });
  } catch (err) {
    apiError(res, err);
  }
});

/** Read-only file viewer source. 200KB cap, binary files reported not returned. */
app.get('/api/file', async (req, res) => {
  try {
    const root = projectRoot(req.query.projectId);
    const rel = String(req.query.path ?? '').trim();
    if (!rel || rel === '.') throw httpError('No file path given.', 400);
    const abs = await resolveProjectFile(root, rel);
    const stat = await fsp.stat(abs);
    if (stat.isDirectory()) throw httpError('That path is a folder.', 400);
    if (!stat.isFile()) throw httpError('That path is not a readable file.', 400);

    const handle = await fsp.open(abs, 'r');
    let slice;
    try {
      const buf = Buffer.alloc(Math.min(stat.size, FILE_MAX_BYTES));
      const { bytesRead } = buf.length ? await handle.read(buf, 0, buf.length, 0) : { bytesRead: 0 };
      slice = buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }

    const relPath = toProjectRel(root, abs);
    if (looksBinary(slice)) return res.json({ path: relPath, binary: true, size: stat.size });
    res.json({
      path: relPath,
      content: slice.toString('utf8'),
      truncated: stat.size > FILE_MAX_BYTES,
      size: stat.size,
    });
  } catch (err) {
    apiError(res, err);
  }
});

/* ------------------------------------------------------------------ *
 * v8 — Preview. A vibecoding IDE has to be able to show you the app it
 * just wrote, so the project is served over HTTP, jailed to the project
 * folder exactly like /api/file.
 *
 * v9 — the same files are also served from a SECOND listener on its own
 * port, so the previewed app gets its own origin (and therefore its own
 * localStorage, cookies and script access), plus an injected error-capture
 * shim that turns the pane into a verification loop.
 * ------------------------------------------------------------------ */

/**
 * Every `index.html` within PREVIEW_DEPTH levels, ranked for "what was the
 * user just building": most recently modified first, shallowest as the
 * tie-break (v9 — v8 ranked by depth alone and kept showing the first app
 * after a second one was built).
 */
async function findPreviewEntries(root, depth = PREVIEW_DEPTH) {
  const found = [];
  let level = [''];
  let scanned = 0;
  for (let d = 0; d < depth && level.length; d++) {
    const next = [];
    for (const rel of level) {
      if (scanned++ > PREVIEW_SCAN_CAP) {
        level = [];
        break;
      }
      let dirents;
      try {
        dirents = await fsp.readdir(rel ? path.join(root, rel) : root, { withFileTypes: true });
      } catch {
        continue;
      }
      const hit = dirents.find((e) => e.isFile() && e.name.toLowerCase() === 'index.html');
      if (hit) {
        const relPath = rel ? `${rel}/${hit.name}` : hit.name;
        let modifiedAt = 0;
        try {
          modifiedAt = (await fsp.stat(path.join(root, relPath))).mtimeMs;
        } catch {
          modifiedAt = 0;
        }
        found.push({ path: relPath, depth: d, modifiedAt });
      }
      for (const e of dirents) {
        if (!e.isDirectory() || TREE_EXCLUDE.has(e.name) || e.name.startsWith('.')) continue;
        next.push(rel ? `${rel}/${e.name}` : e.name);
      }
    }
    next.sort((a, b) => a.localeCompare(b));
    level = next;
  }
  found.sort((a, b) => b.modifiedAt - a.modifiedAt || a.depth - b.depth || a.path.localeCompare(b.path));
  return found.slice(0, PREVIEW_ENTRY_MAX);
}

async function findPreviewEntry(root, depth = PREVIEW_DEPTH) {
  const [best] = await findPreviewEntries(root, depth);
  return best ? best.path : null;
}

/** What the Preview pane needs before it can show anything. */
app.get('/api/preview-entry', async (req, res) => {
  try {
    const root = projectRoot(req.query.projectId);
    const candidates = await findPreviewEntries(root);
    res.json({
      ok: true,
      path: candidates.length ? candidates[0].path : null,
      candidates,
      root: path.basename(root),
    });
  } catch (err) {
    apiError(res, err);
  }
});

/* ---------------- v9: the injected error-capture shim ---------------- */

const HTML_FILE = /\.x?html?$/i;
const SHIM_MAX = 50; // never let a page in a throw-loop flood the parent

/** A loopback http(s) origin, optionally pinned to one port. Anything else → null. */
function loopbackOrigin(value, port) {
  if (typeof value !== 'string' || !value) return null;
  let u;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return null;
  const actualPort = u.port || (u.protocol === 'https:' ? '443' : '80');
  if (port != null && actualPort !== String(port)) return null;
  return u.origin;
}

/**
 * Which studio window this page should report to. The client stamps its own
 * origin on the iframe URL; a plain in-frame navigation loses that, so the
 * referrer is the next best answer and the bound host is the last resort.
 * The parent also re-announces itself on every load (see the `hello` handler
 * in the shim), which covers everything these three miss.
 */
function studioOriginFor(req) {
  return (
    loopbackOrigin(req.query?.__hsOrigin, PORT) ||
    loopbackOrigin(req.headers?.referer, PORT) ||
    STUDIO_ORIGIN
  );
}

/**
 * The shim, built for one request. It is a classic inline script placed first
 * in <head>, so its listeners exist before any module or deferred script runs.
 * It NEVER touches disk — this string only ever joins the response body.
 */
function previewShim(targetOrigin) {
  const target = JSON.stringify(targetOrigin);
  const studioPort = JSON.stringify(String(PORT));
  // Collapsed to ONE line before it goes out: an injected script that spans
  // lines would shift every line number the page reports about itself, and the
  // whole point of the shim is to tell the agent WHERE something broke.
  const body = `/* VibeCoderPro: injected in flight, not part of this file on disk. */
(function(){
  if (window.__harnessStudioProbe) return;
  window.__harnessStudioProbe = 1;
  var TARGET = ${target}, STUDIO_PORT = ${studioPort}, MAX = ${SHIM_MAX};
  var MEDIA = 'canvas,img,svg,video';
  var BOXES = { DIV:1, MAIN:1, SECTION:1, ARTICLE:1, ASIDE:1, NAV:1, HEADER:1, FOOTER:1, UL:1, OL:1, DL:1, TABLE:1, TBODY:1, FORM:1, P:1, PRE:1, OUTPUT:1, FIGURE:1 };
  var items = [], seq = 0, dropped = 0, audit = null, audited = false;
  function qs(name){ var m = new RegExp('[?&]' + name + '=([^&#]*)').exec(location.search || ''); return m ? decodeURIComponent(m[1]) : ''; }
  var CHECK = qs('__hsCheck');
  var WAIT = Math.max(0, Math.min(${PAGE_CHECK_MAX_WAIT}, Number(qs('__hsWait')) || ${PAGE_CHECK_DEFAULT_WAIT}));
  /* v11 — this load is the layout-resilience pass: the frame has NO layout
     yet, and the studio will reveal it once we say we are done loading.
     revealFrom marks where in the item list the reveal window began, so a throw
     during the reveal is attributed to the reveal and not to the load. */
  var REVEAL = !!CHECK && qs('__hsReveal') === '1', revealFrom = -1;
  function cut(v, n){ v = v == null ? '' : String(v); return v.length > n ? v.slice(0, n) + '…' : v; }
  function str(v){
    if (v instanceof Error) return (v.name ? v.name + ': ' : '') + v.message;
    if (typeof v === 'string') return v;
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  }
  function studio(o){
    try {
      var u = new URL(o), h = u.hostname.replace(/^\\[|\\]$/g, '');
      return (h === '127.0.0.1' || h === 'localhost' || h === '::1') && (u.port || '80') === STUDIO_PORT;
    } catch (e) { return false; }
  }
  function flush(final){
    if (window.parent === window || !TARGET) return;
    try {
      window.parent.postMessage(
        { __harnessStudio: 'problems', href: String(location.href), checkId: CHECK, final: !!final,
          dropped: dropped, items: items, audit: audit },
        TARGET
      );
    } catch (e) {}
  }
  function push(kind, message, source, line, column, stack){
    if (items.length >= MAX) { dropped++; if (dropped === 1) flush(); return; }
    items.push({
      seq: ++seq, kind: kind, message: cut(message, 400) || 'Unknown error',
      source: cut(source, 200), line: line || 0, column: column || 0, stack: cut(stack, 700)
    });
    flush();
  }
  /* v10 — capture phase, because a <script src> or <link href> that 404s fires
     its error event AT the element and never reaches window.onerror. One
     listener serves both: for a resource failure e.target is the element. */
  window.addEventListener('error', function(e){
    var t = e && e.target;
    if (t && t !== window && t.nodeType === 1) {
      var tag = String(t.tagName || '').toLowerCase();
      var url = t.currentSrc || t.src || t.href || '';
      push('resource', 'Failed to load <' + tag + '>: ' + (url || '(no src)'), url, 0, 0, '');
      return;
    }
    push('error', (e && e.message) || 'Script error', e && e.filename,
         e && e.lineno, e && e.colno, e && e.error && e.error.stack);
  }, true);
  window.addEventListener('unhandledrejection', function(e){
    var r = e && e.reason;
    push('rejection', 'Unhandled promise rejection: ' + str(r), '', 0, 0, r && r.stack);
  });
  var real = window.console && window.console.error;
  if (real) {
    window.console.error = function(){
      try { push('console', Array.prototype.map.call(arguments, str).join(' '), '', 0, 0, ''); } catch (e) {}
      return real.apply(window.console, arguments);
    };
  }
  /* The studio says hello after every load; adopt whatever origin it speaks
     from (loopback + the studio's own port only) and re-send what we have. */
  window.addEventListener('message', function(e){
    if (!e || !e.data || !studio(e.origin)) return;
    if (e.data.__harnessStudio === 'reveal') {
      /* The frame just went from 0x0 to its real size. Nudge the page the way
         a tab becoming visible does, then measure once it has settled. */
      if (!REVEAL || revealFrom >= 0) return;
      revealFrom = items.length;
      try { window.dispatchEvent(new Event('resize')); } catch (err) {}
      setTimeout(revealAudit, Math.max(0, Math.min(2000, Number(e.data.settleMs) || 400)));
      return;
    }
    if (e.data.__harnessStudio !== 'hello') return;
    TARGET = e.origin;
    flush(audited);
  });
  /* ---- v10: the layout audit. Nothing here throws, which is exactly why
     the v9 collectors alone reported the broken drawing app as clean. ---- */
  function box(el){ var r = el.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; }
  function desc(el){
    if (!el || el.nodeType !== 1) return null;
    var b = box(el);
    return { tag: String(el.tagName || '').toLowerCase(), id: el.id || '',
             cls: cut((el.getAttribute && el.getAttribute('class')) || '', 60), w: b[0], h: b[1] };
  }
  /* Deliberately hidden UI must never be reported. A closed menu, a modal that
     has not opened and an <svg> in <defs> are all 0x0 on purpose; flagging them
     would teach the user to ignore this panel, so they are excluded here. */
  function offstage(el){
    try { if (el.closest && el.closest('defs,symbol,head,noscript,template')) return true; } catch (e) {}
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.hidden) return true;
      var cs = null;
      try { cs = getComputedStyle(n); } catch (e) { return false; }
      if (!cs) return false;
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
      if (cs.contentVisibility === 'hidden') return true;
    }
    return false;
  }
  function zeroSized(){
    var out = [], list = document.querySelectorAll(MEDIA);
    for (var i = 0; i < list.length && out.length < 12; i++) {
      var el = list[i], tag = String(el.tagName || '').toLowerCase();
      if (tag === 'svg' && el.parentElement && el.parentElement.closest && el.parentElement.closest('svg')) continue;
      var b = box(el);
      /* A canvas fails in two ways, and only one of them is visible in the
         box: a 0-wide element, or a full-size element whose DRAWING BUFFER is
         0. The second one paints nothing while measuring perfectly, so it has
         to be caught on its own terms. */
      var blank = tag === 'canvas' && !(el.width > 0 && el.height > 0);
      if (b[0] > 0 && b[1] > 0 && !blank) continue;
      if (offstage(el)) continue;
      var o = desc(el);
      if (tag === 'canvas') { o.natW = el.width || 0; o.natH = el.height || 0; o.buffer = 1; }
      else if (tag === 'img') { o.natW = el.naturalWidth || 0; o.natH = el.naturalHeight || 0; }
      else if (tag === 'video') { o.natW = el.videoWidth || 0; o.natH = el.videoHeight || 0; }
      o.parent = desc(el.parentElement);
      out.push(o);
    }
    return out;
  }
  function emptyContainers(){
    var out = [], list = document.querySelectorAll('[id]');
    for (var i = 0; i < list.length && out.length < 8; i++) {
      var el = list[i];
      if (!BOXES[el.tagName]) continue;
      if (el.children.length || (el.textContent || '').trim()) continue;
      if (offstage(el)) continue;
      out.push(desc(el));
    }
    return out;
  }
  function counts(){
    var body = document.body;
    return {
      elements: document.getElementsByTagName('*').length,
      scripts: Math.max(0, document.scripts.length - 1),
      stylesheets: document.querySelectorAll('link[rel~="stylesheet"],style').length,
      bodyText: !!(body && (body.innerText || body.textContent || '').trim()),
      viewportW: document.documentElement ? document.documentElement.clientWidth : 0,
      viewportH: document.documentElement ? document.documentElement.clientHeight : 0
    };
  }
  function snapshot(){
    var c = counts();
    var a = { title: cut(document.title || '', 120), url: String(location.href), counts: c,
              zeroSized: [], emptyContainers: [], skipped: '' };
    if (!c.viewportW || !c.viewportH) {
      /* No layout box at all: every element would measure 0x0 and every one of
         them would be a false positive. Say so instead of guessing. */
      a.skipped = 'The page was measured in a frame with no layout, so element sizes were not checked.';
    } else {
      try { a.zeroSized = zeroSized(); a.emptyContainers = emptyContainers(); } catch (e) {}
    }
    return a;
  }
  function runAudit(){
    if (audited) return;
    audited = true;
    audit = snapshot();
    /* v11 — on the resilience pass this frame is deliberately unlaid-out, so
       there is nothing to measure yet. Say we are loaded and wait to be
       revealed; the studio answers with a reveal message. */
    if (REVEAL) { audit.reveal = 'ready'; flush(false); return; }
    flush(true);
  }
  /* v11 — the measurement that matters: taken after the frame was given a real
     size. Anything still 0x0 here sized itself against a container that had no
     layout and never recovered, and anything thrown since revealFrom belongs
     to the reveal — an InvalidStateError out of drawImage is the whole clue. */
  function revealAudit(){
    audit = snapshot();
    audit.reveal = 'done';
    audit.revealErrors = items.slice(revealFrom < 0 ? items.length : revealFrom);
    audited = true;
    flush(true);
  }
  var delay = CHECK ? WAIT : 700;
  if (document.readyState === 'complete') setTimeout(runAudit, delay);
  else {
    window.addEventListener('load', function(){ setTimeout(runAudit, delay); });
    /* A page holding an image or font that never resolves would never fire
       load; audit anyway rather than leaving the agent waiting. */
    document.addEventListener('DOMContentLoaded', function(){ setTimeout(runAudit, delay + 1500); });
  }
  flush();
})();`.replace(/\s*\n\s*/g, ' ');
  return `<script data-vibecoderpro="preview-probe">${body}</script>`;
}

/** First script in <head>. Falls back to the top of the document if there is none. */
function injectShim(html, script) {
  const head = /<head\b[^>]*>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + script + html.slice(head.index + head[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  const at = doctype ? doctype[0].length : 0;
  return html.slice(0, at) + script + html.slice(at);
}

/**
 * One implementation behind both listeners: the active project's files over
 * HTTP. Directories resolve to their index.html; `..`, absolute paths and
 * symlinks that leave the project are refused by resolveProjectFile; nothing
 * is cached, so the pane's auto-reload always shows the newest write.
 */
function assertPreviewPublic(root, abs) {
  const parts = path.relative(root, abs).split(path.sep);
  const name = path.basename(abs).toLowerCase();
  const stateDir = path.resolve(DATA_DIR);
  if (parts.some(p => p.startsWith('.') || p === 'node_modules') ||
      ['config.json', 'credentials.json', 'secrets.json'].includes(name) ||
      /\.(pem|key|p12|pfx)$/i.test(name) ||
      abs === path.resolve(CONFIG_PATH) || abs === stateDir || abs.startsWith(stateDir + path.sep)) {
    throw httpError('This file is private and cannot be previewed.', 403);
  }
}

async function servePreviewFile(req, res, rel) {
  const root = projectRoot(req.query.projectId);
  if (rel.includes('\0')) throw httpError('That path is not valid.', 400);

  assertPreviewPublic(root, resolveInWorkspace(root, rel || '.'));
  let abs = await resolveProjectFile(root, rel || '.');
  assertPreviewPublic(root, abs);
  let stat;
  try {
    stat = await fsp.stat(abs);
  } catch {
    throw httpError('Not found in this project.', 404);
  }
  if (stat.isDirectory()) {
    abs = await resolveProjectFile(root, rel ? `${rel.replace(/\/+$/, '')}/index.html` : 'index.html');
    assertPreviewPublic(root, abs);
    try {
      stat = await fsp.stat(abs);
    } catch {
      throw httpError('This folder has no index.html.', 404);
    }
  }
  if (!stat.isFile()) throw httpError('That path is not a file.', 404);

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // v9: HTML gets the probe, and only HTML. Everything else is byte-for-byte
  // what is on disk — a stylesheet or a JSON fixture must never grow a script.
  if (HTML_FILE.test(abs)) {
    const onDisk = await fsp.readFile(abs, 'utf8');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(injectShim(onDisk, previewShim(studioOriginFor(req))));
    return;
  }

  // res.sendFile carries the mime database (and range requests) — the content
  // type has to be real or a stylesheet or module script will not load.
  await new Promise((resolve) => {
    res.sendFile(abs, { acceptRanges: true, cacheControl: false, dotfiles: 'deny' }, (err) => {
      if (err && !res.headersSent) apiError(res, err);
      resolve();
    });
  });
}

/* ---------------- v10: the preview server's own 404 log ----------------
 * The in-page capture listener sees most failed subresources, but not all of
 * them (a fetch(), a CSS url(), a module import the browser never surfaces to
 * an element). The server knows for certain what it refused to serve, so a
 * check also gets the truth from this side. Requests made by a page under
 * check carry `__hsCheck` on the page URL, which arrives on subresources as
 * the referrer — that is how a miss is attributed to the right check.
 */
const PREVIEW_404_MAX = 80;
const PREVIEW_404_WINDOW_MS = 60_000;
const preview404 = [];

function checkIdFor(req) {
  const direct = req.query?.__hsCheck;
  if (typeof direct === 'string' && direct) return direct;
  const ref = req.headers?.referer;
  if (typeof ref !== 'string' || !ref) return '';
  try {
    return new URL(ref).searchParams.get('__hsCheck') || '';
  } catch {
    return '';
  }
}

function noteMissing(req, err) {
  if (!err || err.status !== 404) return;
  const checkId = checkIdFor(req);
  if (!checkId) return;
  const url = String(req.originalUrl || req.url || '').split('?')[0];
  preview404.push({ checkId, url, at: Date.now() });
  while (preview404.length > PREVIEW_404_MAX) preview404.shift();
}

/** Everything this check asked for and did not get, newest kept, deduped. */
function missingFor(checkId) {
  const cutoff = Date.now() - PREVIEW_404_WINDOW_MS;
  const seen = new Set();
  const out = [];
  for (const m of preview404) {
    if (m.checkId !== checkId || m.at < cutoff || seen.has(m.url)) continue;
    seen.add(m.url);
    out.push(m.url);
  }
  return out;
}

// Legacy links redirect; generated code must never execute on the control origin.
app.get('/api/preview/*', (req, res) => {
  if (!previewPort) return res.status(503).json({ error: 'The isolated preview is unavailable.' });
  const suffix = req.originalUrl.slice('/api/preview'.length);
  res.redirect(307, `${previewOrigin()}${suffix}`);
});

app.get('/', (_req, res) => {
  // Only reached when public/index.html is missing.
  res
    .status(200)
    .type('html')
    .send('<!doctype html><meta charset="utf-8"><title>VibeCoderPro</title><body style="font:16px system-ui;padding:40px"><h1>VibeCoderPro</h1><p>Backend is running. The UI (<code>public/index.html</code>) is not built yet.</p><p><a href="/api/models">/api/models</a></p></body>');
});

const server = http.createServer(app);

/* ------------------------------------------------------------------ *
 * v9 — the preview's own origin. Same files, same jail, same content
 * types, different port: a previewed app that calls localStorage.clear()
 * now clears its own bucket instead of the studio's theme and model.
 * Bound to 127.0.0.1 (or HOST) exactly like the main server.
 * ------------------------------------------------------------------ */
const previewApp = express();

previewApp.use((req, res, next) => {
  // The studio parent fetches these URLs to decide whether a page exists
  // before it shows the frame, so GET has to be readable cross-origin — but
  // only from a loopback studio origin, never from a page on the internet.
  const origin = loopbackOrigin(req.headers.origin, PORT);
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).json({ error: 'The preview only serves GET.' });
  }
  next();
});

previewApp.get('/*', async (req, res) => {
  try {
    await servePreviewFile(req, res, String(req.params[0] || ''));
  } catch (err) {
    noteMissing(req, err);
    apiError(res, err);
  }
});

const previewServer = http.createServer(previewApp);

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, 'http://127.0.0.1');
  if (pathname !== '/ws' || !access.allowed(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

function send(ws, frame) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
}

function broadcast(frame) {
  const data = JSON.stringify(frame);
  for (const client of wss.clients) {
    if (client.readyState === client.OPEN) client.send(data);
  }
}

/* ------------------------------------------------------------------ *
 * v10 — check_page's transport. The constraint that makes this work is
 * the absence of a headless browser: the ONE browser on this machine is
 * the one already rendering the preview, so the server borrows it. The
 * agent's tool call becomes `page_check` on the wire; the client loads
 * the page offscreen, lets it run, and answers `page_check_result`.
 *
 * The degradation matters as much as the feature: a session with nobody
 * watching (a CI run, a closed tab) must be told so immediately, and a
 * client that connects but never answers must not hold the agent loop
 * open past waitMs + grace.
 * ------------------------------------------------------------------ */
const pageChecks = new Map(); // checkId -> finish(report)
let pageCheckSeq = 0;

function hasBrowserClient() {
  for (const client of wss.clients) if (client.readyState === client.OPEN) return true;
  return false;
}

/**
 * v11 — one agent-visible check, up to two frame loads.
 *
 * The sized pass is v10's, unchanged. If it comes back clean the same page is
 * loaded again with no layout and revealed at 1280x800, because that is the
 * failure v10 structurally cannot see. Both passes share ONE deadline: the
 * budget the agent loop was already counting down, so adding the pass never
 * makes a check take longer than it used to.
 */
async function requestPageCheck({ path: rel, waitMs, projectId, signal }) {
  const wait = Math.min(PAGE_CHECK_MAX_WAIT, Math.max(0, Number(waitMs) || PAGE_CHECK_DEFAULT_WAIT));
  if (!hasBrowserClient()) return { error: PAGE_CHECK_NO_CLIENT };

  const deadline = Date.now() + wait + PAGE_CHECK_GRACE_MS;
  const first = await onePageCheck({ rel, wait, projectId, signal, reveal: false, deadline });
  if (!shouldRunResiliencePass(first, wait, deadline - Date.now())) return first;
  const second = await onePageCheck({ rel, wait, projectId, signal, reveal: true, deadline });
  return mergeResiliencePass(first, second);
}

function onePageCheck({ rel, wait, projectId, signal, reveal, deadline }) {
  const budget = Math.max(1000, Math.min(wait + PAGE_CHECK_GRACE_MS, deadline - Date.now()));
  const checkId = `chk${Date.now().toString(36)}-${++pageCheckSeq}`;
  return new Promise((resolve) => {
    let settled = false;
    const onAbort = () => finish({ error: 'The page check was stopped.' });

    function finish(report) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pageChecks.delete(checkId);
      signal?.removeEventListener?.('abort', onAbort);
      // What the browser saw, plus what this server knows it refused to serve.
      if (report && !report.error) {
        const known = new Set((report.failedResources || []).map((f) => pathOf(f && f.url)));
        const merged = [...(report.failedResources || [])];
        for (const url of missingFor(checkId)) {
          if (!known.has(pathOf(url))) merged.push({ url, tag: '' });
        }
        report.failedResources = merged;
      }
      resolve(report);
    }

    const timer = setTimeout(
      () => finish({ error: `${PAGE_CHECK_NO_CLIENT} (No answer after ${budget}ms.)` }),
      budget,
    );
    pageChecks.set(checkId, finish);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    broadcast({
      type: 'page_check', checkId, path: rel, waitMs: wait, projectId: projectId || '',
      // v11 — the client loads this one with no layout and reveals it after.
      reveal: !!reveal,
    });
  });
}

/** Compare a browser's absolute URL and a server path on equal terms. */
function pathOf(url) {
  const s = String(url || '');
  try {
    return new URL(s).pathname;
  } catch {
    return s.split('?')[0];
  }
}

/** The only place a config frame is built — always the sanitized view. */
function configFrame() {
  const config = publicConfig();
  // v9: the client must never guess the preview port. Empty string = this
  // build could not open the second listener, so fall back to /api/preview.
  config.previewOrigin = previewOrigin();
  config.previewPort = previewPort || null;
  return { type: 'config', config };
}

/** `session_list` only ever carries the ACTIVE project's sessions. */
async function sendSessionList(target) {
  const active = activeProject();
  const sessions = await store.list(active ? active.id : '', legacyProject());
  const frame = { type: 'session_list', sessions };
  if (target) send(target, frame);
  else broadcast(frame);
}

/** The project a session belongs to — never "whatever is active right now". */
function projectForSession(session) {
  if (session.projectId) return getProject(session.projectId);
  return getProject(legacyProject()) || activeProject();
}

/** Make sure a project the user just opened has something to type into. */
async function ensureSessionForProject(projectId) {
  const existing = await store.list(projectId, legacyProject());
  if (existing.length) return null;
  return store.create(projectId);
}

async function broadcastModels() {
  broadcast({ type: 'models', models: await listModels() });
}

function sendSessionLoaded(ws, session) {
  send(ws, {
    type: 'session_loaded',
    sessionId: session.id,
    title: session.title,
    messages: session.messages,
  });
  const u = session.usage || { tokensIn: 0, tokensOut: 0, switches: 0 };
  send(ws, { type: 'usage', sessionId: session.id, tokensIn: u.tokensIn, tokensOut: u.tokensOut, switches: u.switches });
  // A reload lands mid-turn often enough to matter: hand the client back the
  // live state (working, and whether "approve all in this turn" is on) instead
  // of a transcript that looks finished (v8, item 3).
  const run = activeRuns.get(session.id);
  if (run) for (const frame of run.stateFrames()) send(ws, frame);
}

wss.on('connection', (ws) => {
  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, { type: 'error', message: 'Malformed JSON frame.' });
    }

    try {
      await handleMessage(ws, msg);
    } catch (err) {
      send(ws, { type: 'error', sessionId: msg?.sessionId, requestType: msg?.type,
        state: activeRuns.has(msg?.sessionId) ? 'working' : 'idle', message: err?.message || String(err) });
    }
  });
});

async function handleMessage(ws, msg) {
  switch (msg.type) {
    case 'init': {
      await sendSessionList(ws);
      send(ws, configFrame());
      send(ws, { type: 'models', models: await listModels() });
      return;
    }

    case 'new_session': {
      const active = activeProject();
      const session = await store.create(active ? active.id : '');
      await sendSessionList();
      sendSessionLoaded(ws, session);
      return;
    }

    case 'load_session': {
      const session = await store.get(msg.sessionId);
      if (!session) return send(ws, { type: 'error', message: `Session ${msg.sessionId} not found.` });
      sendSessionLoaded(ws, session);
      return;
    }

    case 'rename_session': {
      const session = await store.rename(msg.sessionId, msg.title);
      if (!session) return send(ws, { type: 'error', message: `Session ${msg.sessionId} not found.` });
      await sendSessionList();
      return;
    }

    case 'delete_session': {
      activeRuns.get(msg.sessionId)?.stop();
      const removed = await store.remove(msg.sessionId);
      if (!removed) return send(ws, { type: 'error', message: `Session ${msg.sessionId} not found.` });
      await sendSessionList();
      return;
    }

    case 'user_message': {
      const session = await store.get(msg.sessionId);
      if (!session) return send(ws, { type: 'error', message: `Session ${msg.sessionId} not found.` });
      if (activeRuns.has(session.id)) {
        return send(ws, { type: 'error', sessionId: session.id, message: 'This session is already working. Stop it first.' });
      }
      const text = String(msg.text || '').trim();
      if (!text) return;

      // Capture the SESSION's project once, here. The whole turn resolves paths
      // against it, so switching the active project mid-turn cannot redirect it.
      const project = projectForSession(session);
      if (!project) {
        return send(ws, {
          type: 'error',
          sessionId: session.id,
          message: 'This session belongs to a project you removed. Add it back to keep working here.',
        });
      }

      if (restoringProjects.has(project.id)) throw new Error('An edit is being restored. Try again in a moment.');
      const run = new AgentRun({
        session,
        store,
        router,
        getConfig: () => getConfig(),
        emit: (frame) => broadcast(frame),
        modelId: msg.model || 'mock/mock-coder',
        text,
        workspace: project.path,
        projectName: project.name,
        deploymentProfile: project.deploymentProfile,
        projectId: project.id,
        checkPage: requestPageCheck,
        recoveryDataDir: DATA_DIR,
      });
      activeRuns.set(session.id, run);
      run
        .run()
        .catch((err) => broadcast({ type: 'error', sessionId: session.id, message: err?.message || String(err) }))
        .finally(async () => {
          activeRuns.delete(session.id);
          await sendSessionList();
        });
      return;
    }

    case 'restore_checkpoint': {
      const session = await store.get(msg.sessionId);
      if (!session) throw new Error('Session not found.');
      const project = projectForSession(session);
      if (!project) throw new Error('This project is no longer available.');
      if (restoringProjects.has(project.id) || [...activeRuns.values()].some(run => run.projectId === project.id)) {
        throw new Error('Wait for this project’s active work to finish before restoring an edit.');
      }
      restoringProjects.add(project.id);
      try {
        const restored = await restoreCheckpoint({ id: String(msg.checkpointId || ''), dataDir: DATA_DIR,
          workspace: project.path, sessionId: session.id });
        for (const card of session.messages) {
          if (card.fileChange?.recoveryId === restored.id) card.fileChange.restored = true;
        }
        session.messages.push({ role: 'assistant', content: `Restored the previous contents of ${restored.path}.` });
        session.history.push({ role: 'user', content: `I restored the previous contents of ${restored.path}. Re-read it before further edits.` });
        await store.save(session);
        broadcast({ type: 'checkpoint_restored', sessionId: session.id, ...restored });
      } finally { restoringProjects.delete(project.id); }
      return;
    }

    case 'list_recovery': {
      const session = await store.get(msg.sessionId);
      if (!session) throw new Error('Session not found.');
      const project = projectForSession(session);
      if (!project) throw new Error('This project is no longer available.');
      send(ws, { type: 'recovery_list', sessionId: session.id,
        checkpoints: await listCheckpoints({ dataDir: DATA_DIR, workspace: project.path, sessionId: session.id }) });
      return;
    }

    case 'approve': {
      const run = activeRuns.get(msg.sessionId);
      if (!run) return send(ws, { type: 'error', sessionId: msg.sessionId, message: 'Nothing is waiting for approval.' });
      // `scope:"turn"` = "Approve all in this turn" (v8): approve this one and
      // stop asking until the turn goes idle.
      run.approve(msg.callId, msg.approved, msg.scope);
      return;
    }

    /* v10 — the browser answering a `page_check`. First answer wins: several
       tabs may be open, and they would all report on the same page. */
    case 'page_check_result': {
      const finish = pageChecks.get(String(msg.checkId || ''));
      if (!finish) return; // already timed out, or never ours
      const report = msg.report && typeof msg.report === 'object' ? msg.report : null;
      finish(report || { error: 'The browser sent back an unreadable report.' });
      return;
    }

    case 'stop': {
      const run = activeRuns.get(msg.sessionId);
      if (run) run.stop();
      else send(ws, { type: 'status', sessionId: msg.sessionId, state: 'idle', model: null });
      return;
    }

    case 'set_config': {
      const patch = msg.patch || {};
      if (msg.desktopClearKey) {
        if (!authorizedDesktopAction('key:clear', msg.desktopAuthorization)) throw new Error('Invalid desktop credential authorization.');
        process.env.OPENROUTER_API_KEY = '';
      }
      applyConfigPatch(patch);
      broadcast(configFrame());
      // v8 (bug 2): leaving "ask" mid-turn must not strand a card that is
      // already waiting for a click — nothing would ever answer it.
      if ('approvalMode' in patch && (getConfig().approvalMode || 'ask') !== 'ask') {
        for (const run of activeRuns.values()) run.autoResolvePending('approval-mode');
      }
      // The model list is derived from the key AND the chain (chain ids are
      // always listed, available or not) — re-broadcast when either moves.
      if ('openrouterKey' in patch || 'fallbackChain' in patch) await broadcastModels();
      return;
    }

    case 'set_key': {
      if (isManagedDesktop()) throw new Error('Provider keys are unavailable in this managed desktop build.');
      if (gatewaySecureMode() && !msg.desktopSecure) throw new Error('Provider keys must use the desktop secure connection.');
      if (msg.provider !== 'openrouter') throw new Error('Choose OpenRouter.');
      const key = typeof msg.key === 'string' ? msg.key.trim() : '';
      if (msg.desktopSecure) {
        const action = `key:set:${crypto.createHash('sha256').update(key).digest('hex')}`;
        if (!authorizedDesktopAction(action, msg.desktopAuthorization)) throw new Error('Invalid desktop credential authorization.');
      } else {
        const validation = await validateOpenRouterKey(key);
        if (!validation.ok) throw new Error(validation.detail);
      }
      if (msg.desktopSecure) {
        process.env.OPENROUTER_API_KEY = key;
        applyConfigPatch({ openrouterKey: '' });
      } else {
        setProviderKey(msg.provider, msg.key);
      }
      send(ws, { type: 'provider_key_saved', provider: 'openrouter' });
      await broadcastModels();
      broadcast(configFrame());
      return;
    }

    case 'test_provider': {
      const provider = String(msg.provider || '');
      const { ok, detail } = await testProvider(provider);
      send(ws, { type: 'provider_status', provider, ok, detail });
      return;
    }

    case 'add_project': {
      // Web/CLI paths stay home-jailed; only a path-bound desktop bridge grant
      // can authorize a native-picked folder outside that jail.
      const allowOutsideHome = authorizedDesktopProjectPath(msg.path, msg.desktopAuthorization);
      if (process.env.HARNESS_REQUIRE_PROJECT_TRUST === '1' && !allowOutsideHome) throw new Error('Select and trust this folder through the system picker first.');
      const { project } = addProject(msg.path, msg.name, { allowOutsideHome });
      await ensureSessionForProject(project.id);
      broadcast(configFrame());
      await sendSessionList();
      return;
    }

    case 'switch_project': {
      switchProject(msg.projectId);
      broadcast(configFrame());
      await sendSessionList();
      return;
    }

    case 'rename_project': {
      renameProject(msg.projectId, msg.name);
      broadcast(configFrame());
      await sendSessionList();
      return;
    }

    case 'remove_project': {
      // Refuses to remove the last project. Sessions stay on disk, hidden.
      removeProject(msg.projectId);
      broadcast(configFrame());
      await sendSessionList();
      return;
    }

    case 'complete_onboarding': {
      completeOnboarding();
      broadcast(configFrame());
      return;
    }

    default:
      send(ws, { type: 'error', message: `Unknown message type "${msg.type}".` });
  }
}

await fsp.mkdir(DATA_DIR, { recursive: true }).catch(() => {});
// Sessions written before v3 have no projectId — hand them to the project the
// legacy `workspace` migrated into, once.
await store.adoptOrphans(legacyProject()).catch(() => {});

/**
 * PORT+1 is a convention, not a guarantee — something else may already hold
 * it. Rather than dying (or, worse, silently sharing the studio's origin
 * again) take any free port: the client is told which one in `config`.
 */
async function startPreviewServer() {
  const listen = (port) =>
    new Promise((resolve, reject) => {
      const onError = (err) => {
        previewServer.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        previewServer.removeListener('error', onError);
        resolve(previewServer.address().port);
      };
      previewServer.once('error', onError);
      previewServer.once('listening', onListening);
      previewServer.listen(port, HOST);
    });

  try {
    previewPort = await listen(PREVIEW_PORT_WANTED);
  } catch (err) {
    if (err?.code !== 'EADDRINUSE') {
      console.warn(`Preview server could not start (${err?.message || err}) — preview disabled.`);
      previewPort = 0;
      return;
    }
    try {
      previewPort = await listen(0);
      console.warn(`Port ${PREVIEW_PORT_WANTED} was taken — the preview is on ${previewPort} instead.`);
    } catch (err2) {
      console.warn(`Preview server could not start (${err2?.message || err2}) — preview disabled.`);
      previewPort = 0;
    }
  }
}

await startPreviewServer();

server.listen(PORT, HOST, () => {
  const config = getConfig();
  const active = activeProject();
  console.log(`VibeCoderPro ${VERSION} listening on http://${HOST}:${PORT}`);
  console.log(`Project: ${active ? `${active.name} — ${active.path}` : '(none)'}`);
  if (config.projects.length > 1) console.log(`Projects: ${config.projects.length}`);
  console.log(`Approval mode: ${config.approvalMode}`);
  console.log(previewPort ? `Preview (isolated origin): ${previewOrigin()}` : 'Preview: unavailable');
});

function shutdown() {
  for (const run of activeRuns.values()) run.stop();
  previewServer.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
