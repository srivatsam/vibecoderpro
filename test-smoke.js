// End-to-end smoke test over WebSocket using the mock provider.
// Boots the real server on a temp port with a temp workspace, drives a full
// turn including an approved write, then asserts the file landed on disk.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

// Pure, network-free helpers, imported so the name rules can be checked
// directly instead of only through a daemon round-trip.
import { isCloudModelName, isValidOllamaModelName } from './server/models.js';
// v10 — the report writer, the tool table and the system prompt are all pure,
// so they are asserted directly rather than only through a browser round-trip.
import vm from 'node:vm';
import {
  PAGE_CHECK_REVEAL_MS,
  TOOL_SCHEMAS,
  countProblems,
  formatPageReport,
  mergeResiliencePass,
  needsApproval,
  normalizeWait,
  shouldRunResiliencePass,
} from './server/tools.js';
import { systemPrompt } from './server/agent.js';

// Explicit authentication for offline protocol clients and their child servers.
const TEST_AUTH_TOKEN = 'smoke-local-authentication-token';
process.env.HARNESS_AUTH_TOKEN = TEST_AUTH_TOKEN;
const fetch = (url, init = {}) => globalThis.fetch(url, { ...init, headers: { authorization: `Bearer ${TEST_AUTH_TOKEN}`, ...init.headers } });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, 'server', 'index.js');
function changeCounts({ path, additions, deletions }) { return { path, additions, deletions }; }
const WRITE_TARGET = 'hello-from-harness.md';

// Unreachable on purpose: every offline phase must behave as "provider down".
const DEAD_URL = 'http://127.0.0.1:1';

const state = { child: null, ws: null, ws8: null, ws9: null, ws10: null, ws11: null, tmp: null, extra: [], stub: null, authStub: null };
let step = 0;

function log(msg) {
  console.log(`  ${String(++step).padStart(2, '0')}. ${msg}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHealth(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error('Server did not become healthy in time.');
}

/** GET a JSON endpoint. Returns {status, body, text} — never throws on 4xx. */
async function api(port, pathAndQuery) {
  const res = await fetch(`http://127.0.0.1:${port}${pathAndQuery}`);
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, body, text };
}

const q = encodeURIComponent;

/* ------------------------------------------------------------------ *
 * A tiny WS client that records every frame so we can await on shapes.
 * ------------------------------------------------------------------ */

class Client {
  constructor(url) {
    this.frames = [];
    this.waiters = [];
    this.ws = new WebSocket(url, { headers: { authorization: `Bearer ${TEST_AUTH_TOKEN}` } });
    this.ready = new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      this.frames.push(frame);
      for (const w of [...this.waiters]) {
        if (w.match(frame)) {
          this.waiters.splice(this.waiters.indexOf(w), 1);
          clearTimeout(w.timer);
          w.resolve(frame);
        }
      }
    });
  }

  send(frame) {
    this.ws.send(JSON.stringify(frame));
  }

  /** Resolves with the first frame (already received or future) matching `match`. */
  expect(match, { label = 'frame', timeout = 20000, fromIndex = 0 } = {}) {
    for (let i = fromIndex; i < this.frames.length; i++) {
      if (match(this.frames[i])) return Promise.resolve(this.frames[i]);
    }
    return new Promise((resolve, reject) => {
      const waiter = { match, resolve };
      waiter.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`Timed out waiting for ${label}. Seen: ${this.frames.map((f) => f.type).join(', ')}`));
      }, timeout);
      this.waiters.push(waiter);
    });
  }

  find(match) {
    return this.frames.filter(match);
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

function byType(type, extra = () => true) {
  return (f) => f.type === type && extra(f);
}

/* ------------------------------------------------------------------ *
 * Fake providers (v4). No real network call is ever made by this test:
 * an Ollama-shaped /api/tags and an OpenRouter-shaped /api/v1/models are
 * served locally, and request counters prove the 60s cache works.
 * ------------------------------------------------------------------ */

const STUB_OLLAMA_TAGS = {
  models: [
    {
      name: 'qwen2.5-coder:14b',
      model: 'qwen2.5-coder:14b',
      modified_at: '2026-01-01T00:00:00Z',
      size: 9_000_000_000,
      digest: 'aaa',
      details: { family: 'qwen2', parameter_size: '14.8B', quantization_level: 'Q4_K_M', context_length: 32768 },
      capabilities: ['completion', 'tools'],
    },
    {
      // Cloud: Ollama only holds a manifest stub, tokens come from remote_host.
      name: 'gpt-oss:120b-cloud',
      model: 'gpt-oss:120b-cloud',
      remote_model: 'gpt-oss:120b',
      remote_host: 'https://ollama.com',
      modified_at: '2026-01-02T00:00:00Z',
      size: 307,
      digest: 'bbb',
      details: { parameter_size: '117B', quantization_level: 'MXFP4', context_length: 131072 },
      capabilities: ['completion', 'tools', 'thinking'],
    },
    {
      name: 'nomic-embed-text:latest',
      model: 'nomic-embed-text:latest',
      modified_at: '2026-01-03T00:00:00Z',
      size: 274_000_000,
      digest: 'ccc',
      details: { family: 'nomic-bert', parameter_size: '137M', quantization_level: 'F16', context_length: 2048 },
      capabilities: ['embedding'],
    },
  ],
};

const STUB_OPENROUTER_CATALOG = {
  data: [
    {
      id: 'openai/gpt-4o-mini',
      name: 'OpenAI: GPT-4o mini',
      context_length: 128000,
      pricing: { prompt: '0.00000015', completion: '0.0000006' },
      supported_parameters: ['tools', 'tool_choice'],
    },
    {
      id: 'deepseek/deepseek-chat',
      name: 'DeepSeek V3',
      context_length: 64000,
      pricing: { prompt: '0.00000027', completion: '0.0000011' },
      supported_parameters: ['tools'],
    },
    {
      // No tool support -> must never appear in the catalog.
      id: 'meta-llama/llama-3-8b',
      name: 'Llama 3 8B',
      context_length: 8192,
      pricing: { prompt: '0.00000005', completion: '0.00000008' },
      supported_parameters: ['temperature'],
    },
  ],
};

/* --- v5: models OpenRouter only exposes on the public list ------------ */

const STUB_OPENROUTER_V5 = [
  {
    id: 'z-ai/glm-4.6:free',
    name: 'Z.AI: GLM 4.6 (free)',
    description: 'A coding-focused open model.',
    context_length: 200000,
    pricing: { prompt: '0', completion: '0' },
    supported_parameters: ['tools'],
  },
  {
    id: 'openai/gpt-oss-120b',
    name: 'OpenAI: gpt-oss 120b',
    // Deliberately longer than the 160-char budget so trimming is observable.
    description:
      'An open-weight mixture-of-experts model built for general assistant work, agentic tool use and long-context reasoning, with configurable reasoning effort and a permissive licence for self-hosting anywhere.',
    context_length: 131072,
    pricing: { prompt: '0.00000005', completion: '0.0000002' },
    supported_parameters: ['tools'],
  },
];

/* --- v5: an ollama.com/search page, shaped like the real markup ------- */

function stubLibraryCard(name, description, chips) {
  return `
  <li class="flex items-baseline border-b border-neutral-200 py-6">
    <a href="/library/${name}" class="group w-full">
      <div class="flex flex-col mb-1" title="${name}">
        <h2 class="truncate text-xl font-medium md:text-2xl">
          <span >${name}</span>
        </h2>
        <p class="max-w-lg break-words text-neutral-800 text-md">${description}</p>
      </div>
      <div class="flex flex-col">
        <div class="flex flex-wrap space-x-2">
          ${chips.map((c) => `<span  class="inline-flex my-1 items-center rounded-md bg-indigo-50 px-2 py-[2px] text-xs">${c}</span>`).join('\n')}
        </div>
      </div>
    </a>
  </li>`;
}

const STUB_LIBRARY_HTML = `<!doctype html><html><body><ul role="list" class="grid grid-cols-1">
${stubLibraryCard('qwen3-coder', 'The most agentic code model to date, built for tool use.', ['tools', 'thinking'])}
${stubLibraryCard('qwen2.5-coder', 'Code-specific Qwen models &#8212; already on this machine.', ['tools'])}
${stubLibraryCard('granite4', 'A small general model tuned for code generation.', ['tools'])}
${stubLibraryCard('mistral-small3.2', 'Enhanced instruction following and function calling.', ['tools', 'vision'])}
${stubLibraryCard('gemma4', 'A capable general model that also writes code, hosted on Ollama Cloud.', ['tools', 'cloud'])}
</ul></body></html>`;

// A redesign / error page: parses to zero entries, which must trigger the fallback.
const STUB_LIBRARY_BROKEN = '<!doctype html><html><body><main><p>Nothing to see here.</p></main></body></html>';

async function startStubProviders() {
  const hits = { tags: 0, orModels: 0, authKey: 0, library: 0, pull: 0 };
  // Flipped by the tests to simulate ollama.com being unreachable / redesigned.
  const control = { libraryMode: 'live', openrouterAuth: [] };

  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    const json = (obj) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (pathname === '/api/tags') { hits.tags++; return json(STUB_OLLAMA_TAGS); }
    if (pathname === '/api/v1/models') {
      hits.orModels++;
      control.openrouterAuth.push(req.headers.authorization || null);
      return json(STUB_OPENROUTER_CATALOG);
    }
    if (pathname === '/api/v1/auth/key') { hits.authKey++; return json({ data: { label: 'Stub key' } }); }

    if (pathname === '/search') {
      hits.library++;
      if (control.libraryMode === 'down') {
        res.writeHead(503, { 'content-type': 'text/html' });
        return res.end('<h1>Service unavailable</h1>');
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(control.libraryMode === 'broken' ? STUB_LIBRARY_BROKEN : STUB_LIBRARY_HTML);
    }

    // The daemon's streaming pull, complete with a total-less verify step.
    if (pathname === '/api/pull' && req.method === 'POST') {
      hits.pull++;
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        let model = '';
        try { model = JSON.parse(body)?.model || ''; } catch {}
        // v7: an account that cannot run this model answers 402 BEFORE streaming.
        if (model.startsWith('paid')) {
          res.writeHead(402, { 'content-type': 'application/json' });
          return res.end('{"error":"this model requires an Ollama subscription"}');
        }
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('{"status":"pulling manifest"}\n');
        if (!model || model.startsWith('nope')) {
          return res.end('{"error":"pull model manifest: file does not exist"}\n');
        }
        res.write('{"status":"pulling aa11","digest":"sha256:aa11","total":1000,"completed":250}\n');
        res.write('{"status":"pulling aa11","digest":"sha256:aa11","total":1000,"completed":1000}\n');
        res.write('{"status":"verifying sha256 digest"}\n');
        // The pull really did install something: /api/tags must now say so.
        STUB_OLLAMA_TAGS.models.push({
          name: `${model}:latest`,
          model: `${model}:latest`,
          modified_at: '2026-02-01T00:00:00Z',
          size: 4_000_000_000,
          digest: 'ddd',
          details: { family: 'qwen3', parameter_size: '30B', quantization_level: 'Q4_K_M', context_length: 262144 },
          capabilities: ['completion', 'tools'],
        });
        res.end('{"status":"success"}\n');
      });
      return undefined;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  });
  const port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  return { server, hits, control, port, base: `http://127.0.0.1:${port}` };
}

async function startOpenRouterAuthStub(validKey) {
  const authorizations = [];
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (pathname === '/api/v1/auth/key') {
      const authorization = req.headers.authorization || '';
      authorizations.push(authorization);
      if (authorization === `Bearer ${validKey}`) return json(200, { data: { label: 'Smoke-test key' } });
      return json(401, { error: { message: 'Invalid key' } });
    }
    // Keep the initial smoke catalog offline so curated fallback assertions
    // still cover the no-pricing behavior after a key is saved.
    if (pathname === '/api/v1/models') return json(503, { error: 'Catalog intentionally unavailable.' });
    return json(404, { error: 'Not found.' });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, base: `http://127.0.0.1:${server.address().port}`, authorizations };
}

/** POST JSON and read the whole (possibly newline-delimited) response. */
async function postJson(port, pathAndQuery, payload) {
  const res = await fetch(`http://127.0.0.1:${port}${pathAndQuery}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try { return JSON.parse(l); } catch { return { unparsed: l }; }
    });
  return { status: res.status, contentType: res.headers.get('content-type') || '', text, lines };
}

/** Every model entry — from REST or the `models` frame — carries the same shape. */
const MODEL_KEYS = [
  'id', 'provider', 'name', 'available', 'kind',
  'contextLength', 'paramSize', 'sizeBytes', 'supportsTools', 'supportsStreaming', 'pricing', 'unavailableReason',
];

function assertModelShape(m, where) {
  for (const key of MODEL_KEYS) assert.ok(key in m, `${where}: ${m.id} is missing "${key}"`);
  assert.ok(['hosted', 'local', 'cloud', 'mock'].includes(m.kind), `${where}: ${m.id} has an odd kind "${m.kind}"`);
  assert.equal(typeof m.available, 'boolean', `${where}: ${m.id}.available must be a boolean`);
  assert.equal(typeof m.supportsTools, 'boolean', `${where}: ${m.id}.supportsTools must be a boolean`);
  assert.ok(m.supportsStreaming === null || typeof m.supportsStreaming === 'boolean', `${where}: ${m.id}.supportsStreaming`);
  assert.ok(m.contextLength === null || Number.isInteger(m.contextLength), `${where}: ${m.id}.contextLength`);
  assert.ok(m.paramSize === null || typeof m.paramSize === 'string', `${where}: ${m.id}.paramSize`);
  assert.ok(m.sizeBytes === null || Number.isInteger(m.sizeBytes), `${where}: ${m.id}.sizeBytes`);
  assert.ok(m.pricing === null || typeof m.pricing === 'object', `${where}: ${m.id}.pricing`);
  if (m.available) assert.equal(m.unavailableReason, null, `${where}: ${m.id} is available but carries a reason`);
  else assert.ok(m.unavailableReason, `${where}: ${m.id} is unavailable without a reason`);
}

const byId = (models, id) => models.find((m) => m.id === id);

/* ------------------------------------------------------------------ *
 * Test phases
 * ------------------------------------------------------------------ */

async function newSession(client) {
  const mark = client.frames.length;
  client.send({ type: 'new_session' });
  const loaded = await client.expect(byType('session_loaded'), { label: 'session_loaded', fromIndex: mark });
  return loaded.sessionId;
}

/* ------------------------------------------------------------------ *
 * v10 — running the injected shim's audit for real, without a browser.
 *
 * The whole point of check_page is that this project has no headless
 * browser to lean on (express + ws only). That constraint applies to the
 * test too: rather than assert on a copy of the logic, the SHIPPED shim
 * source is lifted out of an HTTP response and executed against a DOM
 * stub built to contain exactly the two cases that matter — a canvas at
 * 0x0 inside a parent that has real size, and elements that are 0x0
 * because somebody hid them on purpose.
 * ------------------------------------------------------------------ */

/** A DOM small enough to read, real enough for the audit to walk. */
function fakeDom(viewport) {
  const all = [];
  const listeners = { window: {}, document: {} };
  const posted = [];

  const make = (tag, o = {}) => {
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: o.id || '',
      hidden: !!o.hidden,
      style: { display: o.display || 'block', visibility: o.visibility || 'visible', contentVisibility: 'visible' },
      rect: o.rect || [0, 0],
      attrs: o.attrs || {},
      childNodes: [],
      parentElement: null,
      own: o.text || '',
      width: o.width,
      height: o.height,
      naturalWidth: o.naturalWidth,
      naturalHeight: o.naturalHeight,
      getAttribute(name) {
        return name === 'class' ? this.attrs.class || '' : this.attrs[name] ?? null;
      },
      getBoundingClientRect() {
        return { width: this.rect[0], height: this.rect[1] };
      },
      get children() {
        return this.childNodes;
      },
      get textContent() {
        return this.own + this.childNodes.map((c) => c.textContent).join('');
      },
      closest(sel) {
        const want = sel.split(',').map((x) => x.trim().toUpperCase());
        for (let n = this; n; n = n.parentElement) if (want.includes(n.tagName)) return n;
        return null;
      },
      append(...kids) {
        for (const k of kids) {
          k.parentElement = this;
          this.childNodes.push(k);
        }
        return this;
      },
    };
    all.push(node);
    return node;
  };

  const matches = (el, sel) => {
    const s = sel.trim();
    if (s === '[id]') return !!el.id;
    if (s === 'link[rel~="stylesheet"]') return el.tagName === 'LINK' && /stylesheet/.test(el.attrs.rel || '');
    return el.tagName === s.toUpperCase();
  };

  /* The page under test: one genuine bug, three things that only LOOK like one. */
  const canvas = make('canvas', { id: 'mainCanvas', rect: [0, 0], width: 0, height: 0 });
  const container = make('div', { id: 'canvas-container', rect: [1280, 669] }).append(canvas);
  const hiddenCanvas = make('canvas', { id: 'hiddenCanvas', rect: [0, 0], width: 0, height: 0 });
  const hiddenPanel = make('div', { id: 'hidden-panel', display: 'none', rect: [0, 0] }).append(hiddenCanvas);
  const trayIcon = make('svg', { id: 'trayIcon', rect: [0, 0] });
  const tray = make('div', { id: 'tray', hidden: true, rect: [0, 0] }).append(trayIcon);
  const logo = make('img', { id: 'logo', rect: [120, 40], naturalWidth: 120, naturalHeight: 40 });
  // Laid out at full size, but with nothing to paint into: the nastiest of the
  // family, because every measurement of it looks correct.
  const hudCanvas = make('canvas', { id: 'hudCanvas', rect: [800, 200], width: 0, height: 0 });
  const hud = make('div', { id: 'hud', rect: [800, 200] }).append(hudCanvas);
  const board = make('div', { id: 'board', rect: [400, 300] });
  const toolbar = make('div', { id: 'toolbar', rect: [1280, 60], text: 'Brush' });
  const probe = make('script', {});
  const body = make('body', { rect: viewport }).append(container, hiddenPanel, tray, logo, hud, board, toolbar, probe);
  const html = make('html', { rect: viewport }).append(body);

  const on = (bag) => (type, fn) => {
    (bag[type] = bag[type] || []).push(fn);
  };

  const document = {
    readyState: 'loading',
    title: 'Sketch',
    body,
    documentElement: { clientWidth: viewport[0], clientHeight: viewport[1] },
    scripts: all.filter((n) => n.tagName === 'SCRIPT'),
    addEventListener: on(listeners.document),
    querySelectorAll: (sel) => all.filter((el) => sel.split(',').some((s) => matches(el, s))),
    getElementsByTagName: () => all,
  };
  const window = {
    console: { error() {} },
    addEventListener: on(listeners.window),
    /* A listener that throws does NOT stop the dispatch in a browser — it
       surfaces as an uncaught error on window, which is the only reason the
       shim ever sees an InvalidStateError out of somebody's resize handler.
       v11 leans on that, so the stub has to behave the same way. */
    dispatchEvent(ev) {
      for (const fn of (listeners.window[ev.type] || []).slice()) {
        try {
          fn(ev);
        } catch (err) {
          if (ev.type === 'error') throw err;
          for (const onError of (listeners.window.error || []).slice()) {
            onError({
              type: 'error',
              message: `${err.name ? `${err.name}: ` : ''}${err.message}`,
              filename: 'http://127.0.0.1:9/canvas.js',
              lineno: 15,
              colno: 9,
              error: err,
            });
          }
        }
      }
      return true;
    },
    dispatch(type, extra) {
      window.dispatchEvent({ type, ...(extra || {}) });
    },
  };
  window.parent = { postMessage: (msg) => posted.push(msg) };
  /* v11 — the studio giving the frame a real viewport. Only the page's own
     scripts (i.e. the test's resize listener) can fix what is inside it. */
  const reveal = (vp) => {
    document.documentElement.clientWidth = vp[0];
    document.documentElement.clientHeight = vp[1];
    body.rect = vp.slice();
    html.rect = vp.slice();
  };
  const nodes = { canvas, container, hudCanvas, hud, logo, board };
  return { window, document, posted, html, reveal, nodes };
}

/** A stand-in for the DOM `Event` the shim constructs when it nudges a resize. */
class FakeEvent {
  constructor(type) {
    this.type = type;
  }
}

/**
 * Execute the real shim in its own realm and return the audit it posts.
 * @param {string} shimSrc  the one-line script as the preview server served it
 */
async function runShimAudit(shimSrc, { viewport = [1280, 800] } = {}) {
  const { window, document, posted } = fakeDom(viewport);
  const search = '?__hsCheck=t1&__hsWait=1';
  bootShim(shimSrc, { window, document, search });
  document.readyState = 'complete';
  window.dispatch('load');
  await sleep(120);
  const final = posted.filter((m) => m && m.final).pop();
  assert.ok(final, 'the shim posts a final report once it has measured the page');
  // Back across the realm boundary: the shim built these objects with its own
  // Array/Object, which deepEqual would otherwise refuse to match.
  return JSON.parse(JSON.stringify(final.audit));
}

function bootShim(shimSrc, { window, document, search }) {
  vm.runInNewContext(shimSrc, {
    window,
    document,
    location: { href: `http://127.0.0.1:9/index.html${search}`, search },
    getComputedStyle: (el) => el.style,
    setTimeout,
    clearTimeout,
    URL,
    console,
    decodeURIComponent,
    Event: FakeEvent,
  });
}

/* ------------------------------------------------------------------ *
 * v11 — the layout-resilience pass, driven through the SHIPPED shim.
 *
 * The frame starts with no layout at all (viewport 0x0), which is what a
 * background tab hands a page. `onReveal` is the app under test: whatever
 * it does on the resize that follows is the difference between a page
 * that recovers and one that stays wedged forever.
 * ------------------------------------------------------------------ */
async function runShimReveal(shimSrc, studioOrigin, { onReveal } = {}) {
  const dom = fakeDom([0, 0]);
  const { window, document, posted } = dom;
  bootShim(shimSrc, { window, document, search: '?__hsCheck=t2&__hsWait=1&__hsReveal=1' });
  document.readyState = 'complete';
  window.dispatch('load');
  await sleep(60);

  const ready = posted.filter((m) => m && m.audit && m.audit.reveal === 'ready').pop();
  assert.ok(ready, 'the hidden pass says "loaded, reveal me" instead of measuring a frame with no layout');
  assert.ok(!posted.some((m) => m && m.final),
    'and it does NOT report itself final — a 0x0 frame has nothing trustworthy to say yet');

  if (onReveal) window.addEventListener('resize', () => onReveal(dom.nodes));
  dom.reveal([1280, 800]);
  window.dispatch('message', { data: { __harnessStudio: 'reveal', settleMs: 5 }, origin: studioOrigin });
  await sleep(120);

  const final = posted.filter((m) => m && m.final).pop();
  assert.ok(final, 'the reveal pass reports once the page has had its 400ms to settle');
  return JSON.parse(JSON.stringify(final.audit));
}

async function main() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-smoke-'));
  state.tmp = tmp;
  const SECRET = 'sk-or-v1-smoketest-secret-9876';
  const authStub = await startOpenRouterAuthStub(SECRET);
  state.authStub = authStub.server;
  const workspace = path.join(tmp, 'workspace');
  const dataDir = path.join(tmp, 'data');
  const configPath = path.join(tmp, 'config.json');
  await fs.mkdir(workspace, { recursive: true });

  // Fake HOME so the home-jailed /api/browse is deterministic.
  const fakeHome = path.join(tmp, 'home');
  await fs.mkdir(path.join(fakeHome, 'projects', 'nested'), { recursive: true });
  await fs.mkdir(path.join(fakeHome, '.hidden'), { recursive: true });
  await fs.writeFile(path.join(fakeHome, 'loose-file.txt'), 'not a directory', 'utf8');
  const realHome = await fs.realpath(fakeHome);

  const port = await freePort();

  log(`temp workspace ${workspace}`);

  const child = spawn(process.execPath, [SERVER, workspace], {
    env: {
      ...process.env,
      PORT: String(port),
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      HARNESS_DATA_DIR: dataDir,
      HARNESS_CONFIG_PATH: configPath,
      OPENROUTER_API_KEY: '',
      OLLAMA_URL: DEAD_URL, // guaranteed unreachable -> no ollama models
      OPENROUTER_BASE_URL: `${authStub.base}/api/v1`, // auth is stubbed; the catalog intentionally returns 503
      OLLAMA_LIBRARY_URL: `${DEAD_URL}/search`, // ollama.com unreachable -> builtin fallback
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  state.child = child;
  child.stdout.on('data', (d) => process.stdout.write(`     [server] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`     [server:err] ${d}`));
  child.on('exit', (code) => {
    if (code !== 0 && code !== null) console.error(`     [server] exited with code ${code}`);
  });

  await waitForHealth(port);
  log('server booted');

  // --- GET /api/models ------------------------------------------------
  const modelsRes = await fetch(`http://127.0.0.1:${port}/api/models`);
  assert.equal(modelsRes.status, 200, '/api/models should return 200');
  const modelsJson = await modelsRes.json();
  assert.ok(Array.isArray(modelsJson.models), '/api/models must return {models: []}');
  assert.ok(
    modelsJson.models.some((m) => m.id === 'mock/mock-coder' && m.provider === 'mock' && m.available === true),
    'mock/mock-coder must always be listed',
  );
  log(`GET /api/models -> ${modelsJson.models.length} model(s)`);

  // --- v4: shared metadata shape --------------------------------------
  for (const m of modelsJson.models) assertModelShape(m, '/api/models');
  const mockEntry = byId(modelsJson.models, 'mock/mock-coder');
  assert.equal(mockEntry.kind, 'mock', 'the mock model reports kind "mock"');
  assert.equal(mockEntry.supportsTools, true, 'the mock model can drive the agent loop');
  log('every /api/models entry carries the v4 metadata shape');

  // --- v4: /api/models is the single source of truth -------------------
  // No key + no Ollama, so every chain id must still be listed — unavailable,
  // with a reason a human can act on.
  const chainNow = JSON.parse(await fs.readFile(configPath, 'utf8')).fallbackChain;
  for (const id of chainNow) {
    assert.ok(byId(modelsJson.models, id), `chain id ${id} must appear in /api/models`);
  }
  const orChain = byId(modelsJson.models, 'openrouter/deepseek/deepseek-chat');
  assert.equal(orChain.available, false, 'a keyless OpenRouter chain id is unavailable');
  assert.equal(orChain.kind, 'hosted', 'openrouter models are "hosted"');
  assert.match(orChain.unavailableReason, /OpenRouter key/i, 'the reason names the missing key');
  assert.equal(orChain.pricing, null, 'no live catalog -> no pricing, but the entry still lists');
  assert.ok(!chainNow.includes('ollama/qwen2.5-coder:14b'), 'a fresh config never claims an uninstalled local Ollama model');
  log('chain ids are listed with available:false + a reason when unusable');

  // --- v4: catalog endpoint never 500s --------------------------------
  const catOr = await api(port, '/api/models/catalog?provider=openrouter');
  assert.equal(catOr.status, 200, 'a keyless catalog request is still a 200');
  assert.equal(catOr.body.provider, 'openrouter');
  assert.equal(catOr.body.ok, false, 'no key -> ok:false');
  assert.deepEqual(catOr.body.models, [], 'no key -> no models');
  assert.ok(catOr.body.detail, 'ok:false always comes with a detail');

  const catOllama = await api(port, '/api/models/catalog?provider=ollama');
  assert.equal(catOllama.status, 200, 'an unreachable catalog request is still a 200');
  assert.equal(catOllama.body.ok, false);
  assert.equal(catOllama.body.detail, 'Ollama is not running.', 'the ollama detail string is verbatim');

  const catBogus = await api(port, '/api/models/catalog?provider=nope');
  assert.equal(catBogus.status, 200, 'an unknown provider is reported, not thrown');
  assert.equal(catBogus.body.ok, false);
  assert.match(catBogus.body.detail, /Unknown provider/i);
  log('/api/models/catalog answers ok:false + detail instead of erroring');

  // --- v5: the library is never empty, even with everything offline ----
  assert.deepEqual(catOllama.body.installed, [], 'nothing is installed while the daemon is down');
  assert.equal(catOllama.body.source, 'builtin', 'an unreachable ollama.com falls back to the built-in list');
  assert.ok(catOllama.body.library.length >= 5, 'the built-in library is never empty');
  assert.ok(catOllama.body.library.every((m) => m.source === 'builtin'), 'every fallback row is marked builtin');
  assert.ok(catOllama.body.library.every((m) => m.installed === false), 'nothing can be installed with no daemon');
  assert.ok(
    catOllama.body.library.some((m) => m.name === 'qwen2.5-coder' && m.coding === true),
    'the built-in suggestions are coding models',
  );
  assert.match(catOllama.body.libraryDetail, /built-in/i, 'the UI is told why it is seeing suggestions');
  for (const m of catOllama.body.library) assertModelShape(m, 'builtin ollama library');
  log('ollama library falls back to built-in suggestions when ollama.com is unreachable');

  // --- v5: pull refuses bad names and a missing daemon, cleanly --------
  for (const bad of ['../../etc/passwd', 'Qwen3-Coder; rm -rf /', '', 'a'.repeat(200)]) {
    const rejected = await postJson(port, '/api/ollama/pull', { model: bad });
    assert.equal(rejected.status, 400, `"${bad}" must be rejected before any network call`);
    assert.match(rejected.lines[0].error, /not a valid model name/i, 'the refusal says what was wrong');
  }
  const noDaemon = await postJson(port, '/api/ollama/pull', { model: 'qwen3-coder' });
  assert.equal(noDaemon.status, 503, 'a dead daemon is a 503, not a hang or a 500');
  assert.match(noDaemon.lines[0].error, /Ollama is not running/i, 'the error tells the user to start Ollama');
  log('POST /api/ollama/pull validates the model name and reports a stopped daemon');

  // --- connect + init -------------------------------------------------
  const client = new Client(`ws://127.0.0.1:${port}/ws`);
  state.ws = client;
  await client.ready;
  client.send({ type: 'init' });
  const configFrame = await client.expect(byType('config'), { label: 'config' });
  const modelsFrame = await client.expect(byType('models'), { label: 'models' });
  await client.expect(byType('session_list'), { label: 'session_list' });

  // v4 parity: the frame the chat picker renders and the REST endpoint Settings
  // renders are the same list, in the same shape.
  for (const m of modelsFrame.models) assertModelShape(m, 'models frame');
  assert.deepEqual(
    modelsFrame.models.map((m) => m.id),
    modelsJson.models.map((m) => m.id),
    'the models frame and /api/models must never disagree',
  );
  assert.equal(configFrame.config.approvalMode, 'ask', 'default approvalMode is "ask"');
  assert.equal(configFrame.config.workspace, await fs.realpath(workspace), 'workspace comes from argv[2]');
  assert.ok(Array.isArray(configFrame.config.projects), 'config frames carry a projects array');
  assert.ok(Array.isArray(configFrame.config.fallbackChain) && configFrame.config.fallbackChain.length > 0);
  assert.equal(configFrame.config.onboarded, false, 'fresh boot (no config.json) starts un-onboarded');
  assert.equal(configFrame.config.openrouterKeySet, false, 'no key configured on a fresh boot');
  assert.ok(!('openrouterKey' in configFrame.config), 'config frame must not carry an openrouterKey field');
  log('init -> config, models, session_list');

  /* ================= PHASE 1: ask mode, approve a write ================= */
  const sessionId = await newSession(client);
  log(`new session ${sessionId}`);

  let mark = client.frames.length;
  client.send({ type: 'user_message', sessionId, text: 'create a hello file', model: 'mock/mock-coder' });

  await client.expect(byType('status', (f) => f.state === 'working'), { label: 'status working', fromIndex: mark });
  await client.expect(byType('text_delta'), { label: 'text_delta', fromIndex: mark });
  const listStart = await client.expect(byType('tool_start', (f) => f.name === 'list_dir'), {
    label: 'tool_start list_dir',
    fromIndex: mark,
  });
  const listResult = await client.expect(byType('tool_result', (f) => f.callId === listStart.callId), {
    label: 'tool_result list_dir',
    fromIndex: mark,
  });
  assert.equal(listResult.isError, false, 'list_dir should succeed');
  log('mock ran list_dir automatically');

  const perm = await client.expect(byType('permission_request'), { label: 'permission_request', fromIndex: mark });
  assert.equal(perm.sessionId, sessionId);
  assert.equal(perm.kind, 'write', 'write_file must request a "write" permission');
  assert.equal(perm.detail.path, WRITE_TARGET);
  assert.equal(perm.detail.deletions, 0, 'new file has no deletions');
  assert.ok(perm.detail.additions >= 3, 'new file diff should be all additions');
  assert.ok(Array.isArray(perm.detail.diff) && perm.detail.diff.every((d) => ['add', 'del', 'ctx'].includes(d.op)));
  log(`permission_request (write ${perm.detail.path}, +${perm.detail.additions}/-${perm.detail.deletions})`);

  // Checked synchronously so the approve goes out in the same tick the
  // permission_request landed — that ordering used to lose the approval.
  const existedBeforeApproval = fsSync.existsSync(path.join(workspace, WRITE_TARGET));
  client.send({ type: 'approve', sessionId, callId: perm.callId, approved: true });
  assert.equal(existedBeforeApproval, false, 'file must not be written before approval');

  const writeResult = await client.expect(byType('tool_result', (f) => f.callId === perm.callId), {
    label: 'tool_result write_file',
    fromIndex: mark,
  });
  assert.equal(writeResult.isError, false, `write_file failed: ${writeResult.output}`);
  log('approved -> write executed');

  await client.expect(byType('text_done'), { label: 'text_done', fromIndex: mark });
  await client.expect(byType('status', (f) => f.state === 'idle'), { label: 'status idle', fromIndex: mark });
  log('text_done + status idle');

  const written = await fs.readFile(path.join(workspace, WRITE_TARGET), 'utf8');
  assert.match(written, /Hello from VibeCoderPro/, 'written file content');
  assert.equal(written.split('\n').length, 3, 'mock writes 3 lines');
  log(`${WRITE_TARGET} exists in the workspace`);

  const usage = client.find(byType('usage')).at(-1);
  assert.ok(usage.tokensIn > 0 && usage.tokensOut > 0, 'usage counters should be non-zero');
  assert.equal(usage.switches, 0, 'mock should not trigger fallbacks');
  log(`usage in=${usage.tokensIn} out=${usage.tokensOut} switches=${usage.switches}`);

  // --- transcript replay ---------------------------------------------
  mark = client.frames.length;
  client.send({ type: 'load_session', sessionId });
  const reloaded = await client.expect(byType('session_loaded'), { label: 'session_loaded replay', fromIndex: mark });
  const roles = reloaded.messages.map((m) => m.role);
  assert.ok(roles.includes('user') && roles.includes('assistant'), 'transcript has user + assistant turns');
  assert.ok(roles.includes('tool_card'), 'transcript has tool cards');
  const diffCard = reloaded.messages.find((m) => m.role === 'diff_card');
  assert.ok(diffCard, 'transcript has a diff card');
  assert.equal(diffCard.resolution, 'approved', 'diff card records the approval');
  log(`transcript replays ${reloaded.messages.length} messages`);

  /* ================= PHASE 2: reject a write ================= */
  const rejectSession = await newSession(client);
  mark = client.frames.length;
  client.send({ type: 'user_message', sessionId: rejectSession, text: 'create a file for me', model: 'mock/mock-coder' });
  const perm2 = await client.expect(byType('permission_request', (f) => f.sessionId === rejectSession), {
    label: 'permission_request (reject case)',
    fromIndex: mark,
  });
  fsSync.rmSync(path.join(workspace, WRITE_TARGET), { force: true });
  client.send({ type: 'approve', sessionId: rejectSession, callId: perm2.callId, approved: false });
  const rejected = await client.expect(byType('tool_result', (f) => f.callId === perm2.callId), {
    label: 'tool_result (rejected)',
    fromIndex: mark,
  });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.output, 'User rejected this action.');
  await client.expect(byType('status', (f) => f.state === 'idle' && f.sessionId === rejectSession), {
    label: 'status idle after reject',
    fromIndex: mark,
  });
  await assert.rejects(fs.access(path.join(workspace, WRITE_TARGET)), 'rejected write must not touch disk');
  log('rejection blocks the write and the loop continues');

  /* ================= PHASE 3: auto-approve mode ================= */
  mark = client.frames.length;
  client.send({ type: 'set_config', patch: { approvalMode: 'auto' } });
  const cfg2 = await client.expect(byType('config', (f) => f.config.approvalMode === 'auto'), {
    label: 'config auto',
    fromIndex: mark,
  });
  assert.equal(cfg2.config.approvalMode, 'auto');

  const autoSession = await newSession(client);
  mark = client.frames.length;
  client.send({ type: 'user_message', sessionId: autoSession, text: 'create a hello file', model: 'mock/mock-coder' });
  const autoStart = await client.expect(byType('tool_start', (f) => f.name === 'write_file'), {
    label: 'tool_start write_file (auto)',
    fromIndex: mark,
  });
  const autoResult = await client.expect(byType('tool_result', (f) => f.callId === autoStart.callId), {
    label: 'tool_result write_file (auto)',
    fromIndex: mark,
  });
  assert.equal(autoResult.isError, false);
  await client.expect(byType('status', (f) => f.state === 'idle' && f.sessionId === autoSession), {
    label: 'status idle (auto)',
    fromIndex: mark,
  });
  assert.equal(
    client.find(byType('permission_request', (f) => f.sessionId === autoSession)).length,
    0,
    'auto mode must not ask for permission',
  );
  await fs.access(path.join(workspace, WRITE_TARGET));
  log('auto mode writes without asking');

  /* ================= PHASE 4: path escapes are rejected ================= */
  // Direct tool-level check via the running server would need a model that
  // requests it; assert the guard itself instead.
  const { resolveInWorkspace } = await import('./server/tools.js');
  assert.throws(() => resolveInWorkspace(workspace, '../../etc/passwd'), /escapes the workspace/);
  assert.throws(() => resolveInWorkspace(workspace, '/etc/passwd'), /escapes the workspace/);
  assert.equal(resolveInWorkspace(workspace, 'a/b.txt'), path.join(workspace, 'a/b.txt'));
  log('path escapes rejected');

  /* ================= PHASE 5: GET /api/version ================= */
  const pkg = JSON.parse(await fs.readFile(path.join(__dirname, 'package.json'), 'utf8'));
  const version = await api(port, '/api/version');
  assert.equal(version.status, 200);
  assert.equal(version.body.version, pkg.version, '/api/version mirrors package.json');
  log(`GET /api/version -> ${version.body.version}`);

  /* ================= PHASE 6: GET /api/browse (home-jailed) ================= */
  const browseHome = await api(port, '/api/browse');
  assert.equal(browseHome.status, 200);
  assert.equal(browseHome.body.path, realHome, 'no path -> the home folder');
  assert.equal(browseHome.body.parent, null, 'home has no parent to walk up to');
  const homeDirNames = browseHome.body.dirs.map((d) => d.name);
  assert.deepEqual(homeDirNames, ['projects'], 'directories only, hidden folders excluded');
  assert.equal(browseHome.body.dirs[0].path, path.join(realHome, 'projects'), 'dirs carry absolute paths');
  assert.ok(!homeDirNames.includes('loose-file.txt'), 'files are never listed');

  const browseChild = await api(port, `/api/browse?path=${q(path.join(realHome, 'projects'))}`);
  assert.equal(browseChild.status, 200);
  assert.equal(browseChild.body.parent, realHome, 'child folders report their parent');
  assert.deepEqual(browseChild.body.dirs.map((d) => d.name), ['nested']);

  for (const escape of ['/etc', '../../etc', `${realHome}/../..`, '/']) {
    const denied = await api(port, `/api/browse?path=${q(escape)}`);
    assert.equal(denied.status, 403, `/api/browse must refuse "${escape}" (got ${denied.status})`);
    assert.ok(denied.body.error, 'refusals carry an error message');
  }
  log('GET /api/browse lists dirs, jails to home, refuses escapes');

  /* ================= PHASE 7: GET /api/tree + /api/file ================= */
  await fs.mkdir(path.join(workspace, 'src'), { recursive: true });
  await fs.mkdir(path.join(workspace, 'node_modules', 'pkg'), { recursive: true });
  await fs.mkdir(path.join(workspace, '.git'), { recursive: true });
  await fs.mkdir(path.join(workspace, '.data'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'src', 'app.js'), 'export const hi = 1;\n', 'utf8');
  await fs.writeFile(path.join(workspace, 'notes.md'), '# Notes\n\nline two\n', 'utf8');
  await fs.writeFile(path.join(workspace, 'big.txt'), 'a'.repeat(300 * 1024), 'utf8');
  await fs.writeFile(path.join(workspace, 'bin.dat'), Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02, 0x00, 0xff]));

  const tree = await api(port, '/api/tree?path=.');
  assert.equal(tree.status, 200);
  const treeNames = tree.body.entries.map((e) => e.name);
  for (const hidden of ['node_modules', '.git', '.data']) {
    assert.ok(!treeNames.includes(hidden), `${hidden} must be excluded from the tree`);
  }
  assert.ok(treeNames.includes('src') && treeNames.includes('notes.md'));
  const types = tree.body.entries.map((e) => e.type);
  assert.equal(types.indexOf('dir') === -1 || types.lastIndexOf('dir') < types.indexOf('file'), true, 'dirs sort first');
  const srcEntry = tree.body.entries.find((e) => e.name === 'src');
  assert.equal(srcEntry.type, 'dir');
  assert.equal(srcEntry.path, 'src', 'entry paths are workspace-relative');
  const notesEntry = tree.body.entries.find((e) => e.name === 'notes.md');
  assert.equal(notesEntry.type, 'file');
  assert.ok(notesEntry.size > 0, 'file entries carry a size');

  const subtree = await api(port, '/api/tree?path=src');
  assert.equal(subtree.status, 200);
  assert.deepEqual(subtree.body.entries.map((e) => e.path), ['src/app.js'], 'one level at a time');

  for (const escape of ['../../etc', '/etc', '../..']) {
    const denied = await api(port, `/api/tree?path=${q(escape)}`);
    assert.equal(denied.status, 400, `/api/tree must refuse "${escape}" (got ${denied.status})`);
  }
  log('GET /api/tree walks one level, hides .git/node_modules/.data, refuses escapes');

  const fileRes = await api(port, '/api/file?path=notes.md');
  assert.equal(fileRes.status, 200);
  assert.equal(fileRes.body.content, '# Notes\n\nline two\n');
  assert.equal(fileRes.body.truncated, false);
  assert.equal(fileRes.body.path, 'notes.md');

  const bigRes = await api(port, '/api/file?path=big.txt');
  assert.equal(bigRes.status, 200);
  assert.equal(bigRes.body.truncated, true, 'files over 200KB report truncated');
  assert.equal(bigRes.body.content.length, 200 * 1024, 'content is capped at 200KB');

  const binRes = await api(port, '/api/file?path=bin.dat');
  assert.equal(binRes.status, 200);
  assert.equal(binRes.body.binary, true, 'binary files are flagged, not returned');
  assert.equal(binRes.body.content, undefined, 'binary files carry no content');

  assert.equal((await api(port, '/api/file?path=src')).status, 400, 'a folder is not a file');
  for (const escape of ['../../etc/passwd', '/etc/passwd', '../config.json']) {
    const denied = await api(port, `/api/file?path=${q(escape)}`);
    assert.equal(denied.status, 400, `/api/file must refuse "${escape}" (got ${denied.status})`);
    assert.ok(!denied.text.includes('root:'), 'nothing outside the workspace is ever read');
  }
  assert.equal((await api(port, '/api/file?path=nope.md')).status, 404, 'missing files 404');
  log('GET /api/file reads, caps at 200KB, detects binaries, refuses escapes');

  /* ================= PHASE 8: rename + delete session ================= */
  const doomed = await newSession(client);
  mark = client.frames.length;
  client.send({ type: 'rename_session', sessionId: doomed, title: 'Renamed by the smoke test' });
  const afterRename = await client.expect(
    byType('session_list', (f) => f.sessions.some((s) => s.id === doomed && s.title === 'Renamed by the smoke test')),
    { label: 'session_list after rename', fromIndex: mark },
  );
  assert.ok(afterRename.sessions.some((s) => s.id === doomed), 'renamed session stays in the list');
  const onDisk = JSON.parse(await fs.readFile(path.join(dataDir, 'sessions', `${doomed}.json`), 'utf8'));
  assert.equal(onDisk.title, 'Renamed by the smoke test', 'rename persists to disk');

  mark = client.frames.length;
  client.send({ type: 'delete_session', sessionId: doomed });
  await client.expect(byType('session_list', (f) => !f.sessions.some((s) => s.id === doomed)), {
    label: 'session_list after delete',
    fromIndex: mark,
  });
  await assert.rejects(fs.access(path.join(dataDir, 'sessions', `${doomed}.json`)), 'delete removes the file');
  mark = client.frames.length;
  client.send({ type: 'load_session', sessionId: doomed });
  await client.expect(byType('error', (f) => String(f.message).includes(doomed)), {
    label: 'error loading a deleted session',
    fromIndex: mark,
  });
  log('rename + delete session round-trip');

  /* ================= PHASE 9: test_provider ================= */
  mark = client.frames.length;
  client.send({ type: 'test_provider', provider: 'mock' });
  const mockStatus = await client.expect(byType('provider_status', (f) => f.provider === 'mock'), {
    label: 'provider_status mock',
    fromIndex: mark,
  });
  assert.equal(mockStatus.ok, true);
  assert.ok(typeof mockStatus.detail === 'string' && mockStatus.detail);

  mark = client.frames.length;
  client.send({ type: 'test_provider', provider: 'ollama' });
  const ollamaStatus = await client.expect(byType('provider_status', (f) => f.provider === 'ollama'), {
    label: 'provider_status ollama',
    fromIndex: mark,
  });
  assert.equal(ollamaStatus.ok, false, 'unreachable Ollama reports not ok');
  assert.equal(ollamaStatus.detail, 'Ollama is not running.', 'v4 detail string for a dead daemon');

  mark = client.frames.length;
  client.send({ type: 'test_provider', provider: 'openrouter' });
  const orStatus = await client.expect(byType('provider_status', (f) => f.provider === 'openrouter'), {
    label: 'provider_status openrouter (no key)',
    fromIndex: mark,
  });
  assert.equal(orStatus.ok, false, 'no key -> not ok, and no network call');
  log('test_provider answers for mock / ollama / openrouter');

  /* ================= PHASE 10: set_key never leaks the key ================= */
  mark = client.frames.length;
  client.send({ type: 'set_key', provider: 'openrouter', key: SECRET });
  const savedAck = await client.expect(byType('provider_key_saved', (f) => f.provider === 'openrouter'), {
    label: 'provider_key_saved after valid key',
    fromIndex: mark,
  });
  assert.ok(!JSON.stringify(savedAck).includes(SECRET), 'the save acknowledgment never contains the key');
  const keyed = await client.expect(byType('config', (f) => f.config.openrouterKeySet === true), {
    label: 'config after set_key',
    fromIndex: mark,
  });
  assert.equal(keyed.config.openrouterKeyLast4, '9876', 'only the last 4 characters are exposed');
  assert.ok(!('openrouterKey' in keyed.config), 'no raw key field on the config frame');
  assert.ok(!JSON.stringify(keyed).includes(SECRET), 'the raw key never appears in a config frame');

  const modelsAfterKey = await client.expect(
    byType('models', (f) => f.models.some((m) => m.provider === 'openrouter' && m.available)),
    { label: 'models re-broadcast after set_key', fromIndex: mark },
  );
  assert.ok(!JSON.stringify(modelsAfterKey).includes(SECRET), 'the raw key never appears in a models frame');

  // v4: the live OpenRouter catalog is unreachable here, so enrichment must
  // degrade to null pricing instead of dropping the curated entries.
  const curated = modelsAfterKey.models.filter((m) => m.provider === 'openrouter' && m.available);
  assert.ok(curated.length >= 4, 'the curated OpenRouter list survives an unreachable catalog');
  for (const m of curated) {
    assertModelShape(m, 'models frame (keyed)');
    assert.equal(m.kind, 'hosted');
    assert.equal(m.supportsTools, true, 'curated OpenRouter models are tool-capable');
    assert.equal(m.pricing, null, 'no catalog reachable -> pricing is null, not invented');
    assert.equal(m.contextLength, null, 'no catalog reachable -> contextLength is null');
  }
  log('curated OpenRouter models still list (null pricing) when the catalog is unreachable');

  const INVALID_SECRET = 'sk-or-v1-invalid-smoketest-0000';
  mark = client.frames.length;
  client.send({ type: 'set_key', provider: 'openrouter', key: INVALID_SECRET });
  const rejectedKey = await client.expect(byType('error', (f) => f.requestType === 'set_key'), {
    label: 'invalid key is rejected',
    fromIndex: mark,
  });
  assert.match(rejectedKey.message, /key was rejected/i);
  assert.ok(!JSON.stringify(rejectedKey).includes(INVALID_SECRET), 'the error never echoes the submitted key');
  assert.equal(client.frames.slice(mark).some((f) => f.type === 'provider_key_saved'), false,
    'invalid key does not receive a saved acknowledgment');
  assert.equal(JSON.parse(await fs.readFile(configPath, 'utf8')).openrouterKey, SECRET,
    'rejecting a replacement leaves the previously saved key unchanged');
  assert.ok(authStub.authorizations.includes(`Bearer ${SECRET}`));
  assert.ok(authStub.authorizations.includes(`Bearer ${INVALID_SECRET}`));
  log('invalid OpenRouter key is rejected without replacing the saved key');

  const storedConfig = JSON.parse(await fs.readFile(configPath, 'utf8'));
  assert.equal(storedConfig.openrouterKey, SECRET, 'the key is stored server-side (config.json only)');

  for (const endpoint of ['/api/models', '/api/health', '/api/version', '/api/tree?path=.', '/api/browse']) {
    const probe = await api(port, endpoint);
    assert.ok(!probe.text.includes(SECRET), `${endpoint} must never echo the key`);
  }

  // Re-init a fresh client: nothing it receives may contain the key either.
  const client2 = new Client(`ws://127.0.0.1:${port}/ws`);
  await client2.ready;
  client2.send({ type: 'init' });
  const reinit = await client2.expect(byType('config'), { label: 'config on re-init' });
  assert.equal(reinit.config.openrouterKeySet, true);
  assert.equal(reinit.config.openrouterKeyLast4, '9876');
  await client2.expect(byType('models'), { label: 'models on re-init' });
  await client2.expect(byType('session_list'), { label: 'session_list on re-init' });
  assert.ok(!JSON.stringify(client2.frames).includes(SECRET), 'no frame on a fresh connection carries the key');
  client2.close();
  log('set_key stores the key server-side and never serializes it to a client');

  // --- removal via set_config {openrouterKey: null} --------------------
  mark = client.frames.length;
  client.send({ type: 'set_config', patch: { openrouterKey: null } });
  const cleared = await client.expect(byType('config', (f) => f.config.openrouterKeySet === false), {
    label: 'config after key removal',
    fromIndex: mark,
  });
  assert.equal(cleared.config.openrouterKeyLast4, '');
  // v4: chain ids stay listed after the key goes away — they just go unavailable.
  const modelsAfterClear = await client.expect(
    byType('models', (f) => !f.models.some((m) => m.provider === 'openrouter' && m.available)),
    { label: 'models re-broadcast after key removal', fromIndex: mark },
  );
  assert.ok(
    modelsAfterClear.models.some(
      (m) => m.id === 'openrouter/deepseek/deepseek-chat' && /OpenRouter key/i.test(m.unavailableReason || ''),
    ),
    'the chain id is still listed after the key is removed, now with a reason',
  );
  assert.equal(JSON.parse(await fs.readFile(configPath, 'utf8')).openrouterKey, '', 'removal clears config.json');
  log('set_config {openrouterKey:null} removes the key');

  /* ================= PHASE 11: onboarding ================= */
  mark = client.frames.length;
  client.send({ type: 'complete_onboarding' });
  const onboardedFrame = await client.expect(byType('config', (f) => f.config.onboarded === true), {
    label: 'config after complete_onboarding',
    fromIndex: mark,
  });
  assert.equal(onboardedFrame.config.onboarded, true);
  assert.equal(JSON.parse(await fs.readFile(configPath, 'utf8')).onboarded, true, 'onboarding persists');
  log('complete_onboarding flips the flag and persists it');

  /* ================= PHASE 12: projects in the config frame ================= */
  const cfgNow = client.find(byType('config')).at(-1);
  assert.equal(cfgNow.config.projects.length, 1, 'argv[2] becomes project #1');
  const p1 = cfgNow.config.projects[0];
  assert.match(p1.id, /^p_/, 'project ids are p_-prefixed');
  assert.equal(p1.path, await fs.realpath(workspace), 'the project carries an absolute path');
  assert.equal(p1.name, path.basename(workspace), 'name defaults to the folder basename');
  assert.ok(Number.isFinite(p1.addedAt), 'projects record when they were added');
  assert.equal(cfgNow.config.activeProject, p1.id, 'the sole project is active');
  const listP1 = client.find(byType('session_list')).at(-1);
  assert.ok(listP1.sessions.every((s) => s.projectId === p1.id), 'sessions are stamped with their project');
  log(`config carries projects[] + activeProject (${p1.name})`);

  /* ================= PHASE 13: add_project ================= */
  const alpha = path.join(realHome, 'projects', 'alpha');
  const beta = path.join(realHome, 'projects', 'beta');
  await fs.mkdir(alpha, { recursive: true });
  await fs.mkdir(beta, { recursive: true });

  mark = client.frames.length;
  client.send({ type: 'add_project', path: alpha });
  const cfgAlpha = await client.expect(byType('config', (f) => f.config.projects.length === 2), {
    label: 'config after add_project',
    fromIndex: mark,
  });
  const alphaProject = cfgAlpha.config.projects.find((pr) => pr.path === alpha);
  assert.ok(alphaProject, 'the added folder shows up in projects[]');
  assert.equal(alphaProject.name, 'alpha', 'name defaults to the folder basename');
  assert.equal(cfgAlpha.config.activeProject, alphaProject.id, 'a newly added project becomes active');
  assert.equal(cfgAlpha.config.workspace, alpha, 'the legacy workspace mirror follows the active project');

  const listAlpha = await client.expect(
    byType('session_list', (f) => f.sessions.length === 1 && f.sessions[0].projectId === alphaProject.id),
    { label: 'session_list for the new project', fromIndex: mark },
  );
  assert.ok(!listAlpha.sessions.some((s) => s.id === sessionId), "another project's sessions are hidden");
  log('add_project creates it, makes it active, auto-creates one session');

  mark = client.frames.length;
  client.send({ type: 'add_project', path: path.join(realHome, 'nope-not-here') });
  await client.expect(byType('error', (f) => /does not exist/i.test(f.message)), {
    label: 'error for a missing folder',
    fromIndex: mark,
  });
  mark = client.frames.length;
  client.send({ type: 'add_project', path: '/etc' });
  await client.expect(byType('error', (f) => /outside your home/i.test(f.message)), {
    label: 'error for a folder outside home',
    fromIndex: mark,
  });
  assert.equal(
    client.find(byType('config')).at(-1).config.projects.length,
    2,
    'refused add_project calls never grow the project list',
  );
  log('add_project refuses missing folders and anything outside home');

  /* ================= PHASE 14: switch_project isolates sessions ================= */
  mark = client.frames.length;
  client.send({ type: 'switch_project', projectId: p1.id });
  await client.expect(byType('config', (f) => f.config.activeProject === p1.id), {
    label: 'config after switch_project',
    fromIndex: mark,
  });
  const listBack = await client.expect(byType('session_list', (f) => f.sessions.some((s) => s.id === sessionId)), {
    label: 'session_list after switching back',
    fromIndex: mark,
  });
  assert.ok(listBack.sessions.every((s) => s.projectId === p1.id), 'only the active project’s sessions are listed');
  assert.ok(!listBack.sessions.some((s) => s.projectId === alphaProject.id), 'session lists never mix projects');
  log('switch_project swaps session_list, per-project isolation holds');

  /* ================= PHASE 15: an in-flight turn keeps ITS project ================= */
  mark = client.frames.length;
  client.send({ type: 'set_config', patch: { approvalMode: 'ask' } });
  await client.expect(byType('config', (f) => f.config.approvalMode === 'ask'), {
    label: 'config back to ask',
    fromIndex: mark,
  });

  fsSync.rmSync(path.join(workspace, WRITE_TARGET), { force: true });
  fsSync.rmSync(path.join(alpha, WRITE_TARGET), { force: true });

  const inflight = await newSession(client); // created in project #1, which is active
  mark = client.frames.length;
  client.send({ type: 'user_message', sessionId: inflight, text: 'create a hello file', model: 'mock/mock-coder' });
  const permInflight = await client.expect(byType('permission_request', (f) => f.sessionId === inflight), {
    label: 'permission_request (in-flight case)',
    fromIndex: mark,
  });

  // Switch the ACTIVE project while the turn is parked on an approval.
  const switchMark = client.frames.length;
  client.send({ type: 'switch_project', projectId: alphaProject.id });
  await client.expect(byType('config', (f) => f.config.activeProject === alphaProject.id), {
    label: 'config switched mid-turn',
    fromIndex: switchMark,
  });

  client.send({ type: 'approve', sessionId: inflight, callId: permInflight.callId, approved: true });
  const inflightResult = await client.expect(byType('tool_result', (f) => f.callId === permInflight.callId), {
    label: 'tool_result (in-flight write)',
    fromIndex: mark,
  });
  assert.equal(inflightResult.isError, false, `in-flight write failed: ${inflightResult.output}`);
  await fs.access(path.join(workspace, WRITE_TARGET));
  await assert.rejects(
    fs.access(path.join(alpha, WRITE_TARGET)),
    'switching the active project must never redirect an in-flight turn',
  );
  log('a running session writes into ITS project after switch_project');

  /* ================= PHASE 16: /api/tree + /api/file take projectId ================= */
  await fs.writeFile(path.join(alpha, 'alpha-note.md'), '# alpha\n', 'utf8');

  const treeAlpha = await api(port, `/api/tree?path=.&projectId=${q(alphaProject.id)}`);
  assert.equal(treeAlpha.status, 200);
  assert.ok(treeAlpha.body.entries.some((e) => e.name === 'alpha-note.md'));

  const treeP1 = await api(port, `/api/tree?path=.&projectId=${q(p1.id)}`);
  assert.equal(treeP1.status, 200);
  assert.ok(treeP1.body.entries.some((e) => e.name === 'notes.md'), 'projectId reads the other project');
  assert.ok(!treeP1.body.entries.some((e) => e.name === 'alpha-note.md'), 'trees never blend projects');

  const fileAlpha = await api(port, `/api/file?path=alpha-note.md&projectId=${q(alphaProject.id)}`);
  assert.equal(fileAlpha.body.content, '# alpha\n');
  assert.equal((await api(port, '/api/file?path=alpha-note.md')).status, 200, 'no projectId -> active project');
  assert.equal((await api(port, '/api/tree?path=.&projectId=p_nope')).status, 404, 'unknown projectId 404s');
  for (const escape of ['../../etc/passwd', '/etc/passwd']) {
    const denied = await api(port, `/api/file?path=${q(escape)}&projectId=${q(p1.id)}`);
    assert.equal(denied.status, 400, `projectId must not loosen the jail for "${escape}"`);
    assert.ok(!denied.text.includes('root:'));
  }
  log('/api/tree + /api/file honour projectId and stay jailed');

  /* ================= PHASE 17: rename_project ================= */
  mark = client.frames.length;
  client.send({ type: 'rename_project', projectId: alphaProject.id, name: 'Alpha Renamed' });
  await client.expect(
    byType('config', (f) => f.config.projects.some((pr) => pr.id === alphaProject.id && pr.name === 'Alpha Renamed')),
    { label: 'config after rename_project', fromIndex: mark },
  );
  const storedProjects = JSON.parse(await fs.readFile(configPath, 'utf8')).projects;
  assert.equal(storedProjects.find((pr) => pr.id === alphaProject.id).name, 'Alpha Renamed', 'rename persists');
  log('rename_project persists to config.json');

  /* ================= PHASE 18: remove_project ================= */
  mark = client.frames.length;
  client.send({ type: 'add_project', path: beta });
  const cfgBeta = await client.expect(byType('config', (f) => f.config.projects.length === 3), {
    label: 'config after adding a third project',
    fromIndex: mark,
  });
  const betaProject = cfgBeta.config.projects.find((pr) => pr.path === beta);
  const betaList = await client.expect(
    byType('session_list', (f) => f.sessions.length === 1 && f.sessions[0].projectId === betaProject.id),
    { label: 'session_list for beta', fromIndex: mark },
  );
  const betaSessionId = betaList.sessions[0].id;

  mark = client.frames.length;
  client.send({ type: 'remove_project', projectId: betaProject.id }); // beta is the ACTIVE one
  const cfgRemoved = await client.expect(byType('config', (f) => f.config.projects.length === 2), {
    label: 'config after remove_project',
    fromIndex: mark,
  });
  assert.ok(!cfgRemoved.config.projects.some((pr) => pr.id === betaProject.id));
  assert.equal(
    cfgRemoved.config.activeProject,
    cfgRemoved.config.projects[0].id,
    'removing the active project falls back to the first remaining',
  );
  const listRemoved = await client.expect(byType('session_list'), {
    label: 'session_list after remove_project',
    fromIndex: mark,
  });
  assert.ok(!listRemoved.sessions.some((s) => s.id === betaSessionId), "a removed project's sessions are hidden");
  await fs.access(path.join(dataDir, 'sessions', `${betaSessionId}.json`)); // kept on disk
  await fs.access(beta); // the folder itself is never touched
  log('remove_project hides its sessions but keeps folder + session files');

  /* ================= PHASE 19: the last project cannot be removed ================= */
  mark = client.frames.length;
  client.send({ type: 'remove_project', projectId: alphaProject.id });
  const cfgOne = await client.expect(byType('config', (f) => f.config.projects.length === 1), {
    label: 'config down to one project',
    fromIndex: mark,
  });
  const lastProjectId = cfgOne.config.projects[0].id;

  mark = client.frames.length;
  client.send({ type: 'remove_project', projectId: lastProjectId });
  const refused = await client.expect(byType('error', (f) => /last project/i.test(f.message)), {
    label: 'error refusing to remove the last project',
    fromIndex: mark,
  });
  assert.ok(refused.message, 'the refusal explains itself');
  assert.equal(
    JSON.parse(await fs.readFile(configPath, 'utf8')).projects.length,
    1,
    'the last project survives the refused removal',
  );
  log('remove_project refuses to remove the last project');

  // Final sweep: the secret must appear in exactly zero frames of the session.
  assert.ok(!JSON.stringify(client.frames).includes(SECRET), 'no frame in the whole session leaked the key');
  log('no frame in the session ever contained the raw key');

  client.close();

  /* ================= PHASE 20: legacy v2 config migrates on boot ================= */
  const legacyRoot = path.join(tmp, 'legacy');
  const legacyWorkspace = path.join(legacyRoot, 'my-app');
  const legacyData = path.join(legacyRoot, 'data');
  const legacyConfigPath = path.join(legacyRoot, 'config.json');
  await fs.mkdir(legacyWorkspace, { recursive: true });
  await fs.mkdir(path.join(legacyData, 'sessions'), { recursive: true });

  // Exactly the v2 shape: a `workspace` string, no projects.
  await fs.writeFile(
    legacyConfigPath,
    JSON.stringify(
      {
        workspace: legacyWorkspace,
        fallbackChain: ['mock/mock-coder'],
        approvalMode: 'ask',
        openrouterKey: '',
        onboarded: true,
      },
      null,
      2,
    ),
    'utf8',
  );
  // …and a session file from before projectId existed.
  await fs.writeFile(
    path.join(legacyData, 'sessions', 's_legacy_0001.json'),
    JSON.stringify({
      id: 's_legacy_0001',
      title: 'A v2 session',
      createdAt: 1,
      updatedAt: 2,
      messages: [{ role: 'user', content: 'hi' }],
      history: [{ role: 'user', content: 'hi' }],
      usage: { tokensIn: 0, tokensOut: 0, switches: 0 },
    }),
    'utf8',
  );

  const legacyPort = await freePort();
  const legacyChild = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(legacyPort),
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      HARNESS_DATA_DIR: legacyData,
      HARNESS_CONFIG_PATH: legacyConfigPath,
      OPENROUTER_API_KEY: '',
      OLLAMA_URL: 'http://127.0.0.1:1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  state.extra.push(legacyChild);
  legacyChild.stderr.on('data', (d) => process.stderr.write(`     [legacy:err] ${d}`));
  await waitForHealth(legacyPort);

  const legacyClient = new Client(`ws://127.0.0.1:${legacyPort}/ws`);
  await legacyClient.ready;
  legacyClient.send({ type: 'init' });
  const legacyCfg = await legacyClient.expect(byType('config'), { label: 'config on a legacy boot' });
  assert.equal(legacyCfg.config.projects.length, 1, 'a legacy workspace migrates to exactly one project');
  const migrated = legacyCfg.config.projects[0];
  assert.equal(migrated.path, await fs.realpath(legacyWorkspace), 'the project points at the old workspace');
  assert.equal(migrated.name, 'my-app', 'the migrated project is named after the folder');
  assert.equal(legacyCfg.config.activeProject, migrated.id, 'the migrated project is active');
  assert.equal(legacyCfg.config.onboarded, true, 'other v2 settings survive the migration');

  const legacyList = await legacyClient.expect(byType('session_list'), { label: 'session_list on a legacy boot' });
  assert.ok(
    legacyList.sessions.some((s) => s.id === 's_legacy_0001' && s.projectId === migrated.id),
    'pre-v3 sessions are adopted by the migrated project',
  );

  const rewritten = JSON.parse(await fs.readFile(legacyConfigPath, 'utf8'));
  assert.ok(!('workspace' in rewritten), 'the legacy workspace key is dropped from config.json');
  assert.equal(rewritten.projects.length, 1);
  assert.equal(rewritten.activeProject, migrated.id);

  const adopted = JSON.parse(await fs.readFile(path.join(legacyData, 'sessions', 's_legacy_0001.json'), 'utf8'));
  assert.equal(adopted.projectId, migrated.id, 'adoption is written back to the session file');
  assert.equal(adopted.updatedAt, 2, 'adoption does not reshuffle the session list');
  legacyClient.close();
  log('legacy v2 config.json migrates to projects[] and adopts its sessions');

  /* ================= PHASE 21: v4 provider truth against fake providers ================= */
  const stub = await startStubProviders();
  state.stub = stub.server;

  const stubRoot = path.join(tmp, 'stub');
  const stubWorkspace = path.join(stubRoot, 'app');
  const stubData = path.join(stubRoot, 'data');
  const stubConfigPath = path.join(stubRoot, 'config.json');
  await fs.mkdir(stubWorkspace, { recursive: true });
  await fs.writeFile(
    stubConfigPath,
    JSON.stringify({
      fallbackChain: [
        'openrouter/deepseek/deepseek-chat',
        'ollama/llama-guard3:8b', // Ollama is up, but this one is not installed
        'mock/mock-coder',
      ],
      approvalMode: 'ask',
      openrouterKey: 'sk-or-stub-key-1234',
      onboarded: true,
    }),
    'utf8',
  );

  const stubPort = await freePort();
  const stubChild = spawn(process.execPath, [SERVER, stubWorkspace], {
    env: {
      ...process.env,
      PORT: String(stubPort),
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      HARNESS_DATA_DIR: stubData,
      HARNESS_CONFIG_PATH: stubConfigPath,
      OPENROUTER_API_KEY: '',
      OLLAMA_URL: stub.base,
      OPENROUTER_BASE_URL: `${stub.base}/api/v1`,
      OLLAMA_LIBRARY_URL: `${stub.base}/search`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  state.extra.push(stubChild);
  stubChild.stderr.on('data', (d) => process.stderr.write(`     [stub:err] ${d}`));
  await waitForHealth(stubPort);

  // Warm the caches, then assert on a settled read.
  await api(stubPort, '/api/models');
  const stubModels = (await api(stubPort, '/api/models')).body.models;
  for (const m of stubModels) assertModelShape(m, 'stub /api/models');

  const local = byId(stubModels, 'ollama/qwen2.5-coder:14b');
  assert.equal(local.kind, 'local', 'a model with no remote_host is local');
  assert.equal(local.available, true);
  assert.equal(local.paramSize, '14.8B', 'paramSize comes from details.parameter_size');
  assert.equal(local.contextLength, 32768, 'contextLength comes from details.context_length');
  assert.equal(local.sizeBytes, 9_000_000_000, 'local models report their on-disk size');
  assert.equal(local.supportsTools, true, 'supportsTools comes from capabilities containing "tools"');

  const cloud = byId(stubModels, 'ollama/gpt-oss:120b-cloud');
  assert.equal(cloud.kind, 'cloud', 'remote_model/remote_host means cloud, never local');
  assert.equal(cloud.paramSize, '117B');
  assert.equal(cloud.contextLength, 131072);
  assert.equal(cloud.sizeBytes, null, 'a cloud manifest stub is not a model size');
  assert.equal(cloud.supportsTools, true);

  const embed = byId(stubModels, 'ollama/nomic-embed-text:latest');
  assert.equal(embed.supportsTools, false, 'no "tools" capability -> supportsTools false');
  assert.equal(embed.available, false, 'known text-only models are excluded from agent turns');
  assert.match(embed.unavailableReason, /tool calls/i);
  assert.equal(embed.kind, 'local');
  log('ollama entries carry kind (local vs cloud), paramSize, contextLength, supportsTools');

  // Key present + catalog reachable -> curated entries are enriched.
  const enriched = byId(stubModels, 'openrouter/deepseek/deepseek-chat');
  assert.equal(enriched.available, true, 'a key makes OpenRouter chain ids available');
  assert.equal(enriched.kind, 'hosted');
  assert.equal(enriched.contextLength, 64000, 'context comes from the live catalog');
  assert.deepEqual(enriched.pricing, { promptPerM: 0.27, completionPerM: 1.1 }, 'pricing is per-million tokens');
  for (const id of ['openrouter/qwen/qwen3-coder', 'openrouter/mistralai/codestral-2508', 'openrouter/meta-llama/llama-4-maverick']) {
    const m = byId(stubModels, id);
    assert.ok(m && m.available, `${id} is listed once a key is set`);
    assert.equal(m.pricing, null, 'a curated id missing from the catalog keeps null pricing');
  }

  const missing = byId(stubModels, 'ollama/llama-guard3:8b');
  assert.equal(missing.available, false, 'a chain id Ollama does not have is unavailable');
  assert.match(missing.unavailableReason, /ollama pull/i, 'the reason tells the user how to fix it');
  log('openrouter entries are enriched with live context + pricing');

  // --- catalog: openrouter --------------------------------------------
  const orBefore = stub.hits.orModels;
  const stubCatOr = await api(stubPort, '/api/models/catalog?provider=openrouter');
  assert.equal(stubCatOr.status, 200);
  assert.equal(stubCatOr.body.ok, true);
  assert.equal(stub.hits.orModels, orBefore, 'a second catalog read inside 60s is served from cache');
  const orModels = stubCatOr.body.models;
  assert.equal(orModels.length, 2, 'models without tool support are filtered out');
  assert.ok(!orModels.some((m) => m.id.includes('llama-3-8b')), 'the tool-less model is gone');
  assert.equal(orModels[0].id, 'openrouter/deepseek/deepseek-chat', 'coding models sort first');
  assert.equal(orModels[0].coding, true, 'known coding families are flagged');
  assert.equal(orModels[1].coding, false, 'non-coding models are flagged too');
  assert.equal(orModels[0].name, 'DeepSeek V3', 'the catalog keeps the human name');
  assert.deepEqual(orModels[1].pricing, { promptPerM: 0.15, completionPerM: 0.6 });
  for (const m of orModels) assertModelShape(m, 'openrouter catalog');

  const refreshed = await api(stubPort, '/api/models/catalog?provider=openrouter&refresh=1');
  assert.equal(refreshed.body.ok, true);
  assert.equal(stub.hits.orModels, orBefore + 1, 'refresh=1 bypasses the cache');
  log('catalog?provider=openrouter -> tool-capable only, coding-first, priced');

  // --- catalog: ollama -------------------------------------------------
  const stubCatOllama = await api(stubPort, '/api/models/catalog?provider=ollama');
  assert.equal(stubCatOllama.body.ok, true);
  assert.equal(stubCatOllama.body.models.length, 3, 'the ollama catalog lists everything /api/tags returns');
  assert.equal(stubCatOllama.body.detail, 'Running · 3 models (2 local, 1 cloud).');
  const catLocal = byId(stubCatOllama.body.models, 'ollama/qwen2.5-coder:14b');
  assert.equal(catLocal.quantization, 'Q4_K_M', 'catalog rows carry the full /api/tags details');
  assert.deepEqual(catLocal.capabilities, ['completion', 'tools']);
  const catCloud = byId(stubCatOllama.body.models, 'ollama/gpt-oss:120b-cloud');
  assert.equal(catCloud.remoteHost, 'https://ollama.com', 'cloud rows say where they actually run');
  log('catalog?provider=ollama -> full details incl. remote host');

  // --- test_provider detail strings ------------------------------------
  const stubClient = new Client(`ws://127.0.0.1:${stubPort}/ws`);
  await stubClient.ready;
  stubClient.send({ type: 'test_provider', provider: 'ollama' });
  const stubOllamaStatus = await stubClient.expect(byType('provider_status', (f) => f.provider === 'ollama'), {
    label: 'provider_status ollama (stub)',
  });
  assert.equal(stubOllamaStatus.ok, true);
  assert.equal(
    stubOllamaStatus.detail,
    'Running · 3 models (2 local, 1 cloud).',
    'the running detail string is verbatim',
  );
  log('test_provider reports the local/cloud split verbatim');

  // Ollama with zero models: same daemon, different truth.
  const emptyModels = STUB_OLLAMA_TAGS.models;
  STUB_OLLAMA_TAGS.models = [];
  try {
    stubClient.send({ type: 'test_provider', provider: 'ollama' });
    const emptyStatus = await stubClient.expect(
      byType('provider_status', (f) => f.provider === 'ollama' && f.detail !== stubOllamaStatus.detail),
      { label: 'provider_status ollama (no models)' },
    );
    assert.equal(emptyStatus.ok, true, 'a running daemon with no models is still reachable');
    assert.equal(emptyStatus.detail, 'Running, but no models are installed.');
  } finally {
    STUB_OLLAMA_TAGS.models = emptyModels;
  }
  stubClient.close();
  log('test_provider distinguishes "not running" from "running with nothing installed"');

  /* ================= PHASE 22: v5 live discovery (keyless, stubbed) ================= */
  // Same fake providers, but no OpenRouter key at all: browsing must work anyway.
  STUB_OPENROUTER_CATALOG.data.push(...STUB_OPENROUTER_V5);

  const v5Root = path.join(tmp, 'v5');
  const v5Workspace = path.join(v5Root, 'app');
  const v5ConfigPath = path.join(v5Root, 'config.json');
  await fs.mkdir(v5Workspace, { recursive: true });
  await fs.writeFile(
    v5ConfigPath,
    JSON.stringify({ fallbackChain: ['mock/mock-coder'], approvalMode: 'ask', openrouterKey: '', onboarded: true }),
    'utf8',
  );

  const v5Port = await freePort();
  const v5Child = spawn(process.execPath, [SERVER, v5Workspace], {
    env: {
      ...process.env,
      PORT: String(v5Port),
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      HARNESS_DATA_DIR: path.join(v5Root, 'data'),
      HARNESS_CONFIG_PATH: v5ConfigPath,
      OPENROUTER_API_KEY: '', // the whole point: no key anywhere
      OLLAMA_URL: stub.base,
      OPENROUTER_BASE_URL: `${stub.base}/api/v1`,
      OLLAMA_LIBRARY_URL: `${stub.base}/search`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  state.extra.push(v5Child);
  v5Child.stderr.on('data', (d) => process.stderr.write(`     [v5:err] ${d}`));
  await waitForHealth(v5Port);

  // --- openrouter: public browsing, no key ----------------------------
  stub.control.openrouterAuth.length = 0;
  const v5Or = await api(v5Port, '/api/models/catalog?provider=openrouter');
  assert.equal(v5Or.status, 200);
  assert.equal(v5Or.body.ok, true, 'the OpenRouter catalog is public — browsing needs no key');
  assert.ok(
    stub.control.openrouterAuth.length && stub.control.openrouterAuth.every((h) => !h),
    'a keyless browse sends no Authorization header',
  );
  const v5Models = v5Or.body.models;
  assert.equal(v5Models.length, 4, 'tool-less models are still filtered out of the public list');
  assert.ok(!v5Models.some((m) => m.id.includes('llama-3-8b')), 'no tools -> not in the catalog');
  assert.deepEqual(
    v5Models.map((m) => m.id),
    [
      'openrouter/z-ai/glm-4.6:free', // coding + free
      'openrouter/deepseek/deepseek-chat', // coding, $0.27
      'openrouter/openai/gpt-oss-120b', // then cheapest first
      'openrouter/openai/gpt-4o-mini',
    ],
    'coding first, then by prompt price ascending',
  );
  const freeRow = v5Models[0];
  assert.equal(freeRow.free, true, 'zero prompt + completion price is flagged free');
  assert.equal(freeRow.coding, true);
  assert.equal(freeRow.contextLength, 200000);
  assert.equal(v5Models[1].free, false, 'a paid model is not flagged free');
  const trimmed = byId(v5Models, 'openrouter/openai/gpt-oss-120b');
  assert.ok(trimmed.description.length <= 161, `descriptions are trimmed (got ${trimmed.description.length})`);
  assert.ok(trimmed.description.endsWith('…'), 'a trimmed description says so');
  assert.equal(freeRow.description, 'A coding-focused open model.', 'a short description is passed through whole');
  for (const m of v5Models) assertModelShape(m, 'public openrouter catalog');
  log('catalog?provider=openrouter browses the PUBLIC list with no key, trimmed + priced');

  // --- ollama: installed + library ------------------------------------
  const v5Ollama = (await api(v5Port, '/api/models/catalog?provider=ollama')).body;
  assert.equal(v5Ollama.ok, true, 'ok tracks the daemon');
  assert.equal(v5Ollama.source, 'live', 'the scrape succeeded');
  assert.equal(v5Ollama.installed.length, 3, 'installed comes straight from /api/tags');
  assert.deepEqual(v5Ollama.models, v5Ollama.installed, 'the v4 `models` key still means "installed"');
  assert.equal(v5Ollama.library.length, 5, 'every card on the search page is parsed');
  const libIds = v5Ollama.library.map((m) => m.id);
  assert.deepEqual(
    libIds,
    ['ollama/gemma4', 'ollama/granite4', 'ollama/qwen2.5-coder', 'ollama/qwen3-coder', 'ollama/mistral-small3.2'],
    'library rows sort coding-first',
  );
  const granite = byId(v5Ollama.library, 'ollama/granite4');
  assert.equal(granite.coding, true, 'a description mentioning code counts as coding');
  assert.deepEqual(granite.capabilities, ['tools'], 'capability chips are parsed');
  assert.equal(byId(v5Ollama.library, 'ollama/mistral-small3.2').coding, false, 'other models are not coding');
  assert.equal(
    byId(v5Ollama.library, 'ollama/qwen3-coder').description,
    'The most agentic code model to date, built for tool use.',
    'descriptions come through decoded and tag-free',
  );
  const alreadyHave = byId(v5Ollama.library, 'ollama/qwen2.5-coder');
  assert.equal(alreadyHave.installed, true, 'a library row matching an installed base name is marked installed');
  assert.equal(byId(v5Ollama.library, 'ollama/qwen3-coder').installed, false, 'the rest are not');
  assert.ok(v5Ollama.library.every((m) => m.source === 'live'));
  for (const m of v5Ollama.library) assertModelShape(m, 'live ollama library');
  log('catalog?provider=ollama returns installed + a scraped, installable library');

  // A redesigned (or broken) page parses to nothing -> built-in suggestions.
  stub.control.libraryMode = 'broken';
  const v5Fallback = (await api(v5Port, '/api/models/catalog?provider=ollama&refresh=1')).body;
  assert.equal(v5Fallback.ok, true, 'a failed scrape does not make the provider unusable');
  assert.equal(v5Fallback.source, 'builtin', 'zero parsed entries counts as a failure');
  assert.ok(v5Fallback.library.length >= 5, 'the built-in list stands in');
  assert.ok(
    v5Fallback.library.some((m) => m.name === 'qwen2.5-coder' && m.installed === true),
    'built-in rows are still cross-checked against what is installed',
  );
  stub.control.libraryMode = 'live';
  log('a zero-entry parse falls back to built-in suggestions instead of an empty list');

  // --- pull: streams progress, then flips /api/models ------------------
  const before = (await api(v5Port, '/api/models')).body.models;
  assert.ok(!byId(before, 'ollama/qwen3-coder:latest'), 'the new model is not installed yet');

  const badName = await postJson(v5Port, '/api/ollama/pull', { model: 'Qwen3-Coder!' });
  assert.equal(badName.status, 400, 'names outside ^[a-z0-9][a-z0-9._:/-]{0,80}$ never reach the daemon');
  assert.equal(stub.hits.pull, 0, 'a rejected name makes no daemon call at all');

  const failed = await postJson(v5Port, '/api/ollama/pull', { model: 'nope-not-real' });
  assert.equal(failed.status, 200, 'a failure mid-stream is still a 200 stream');
  assert.deepEqual(failed.lines.at(-1), { error: 'pull model manifest: file does not exist' }, 'the daemon error is forwarded verbatim');
  assert.ok(!failed.lines.some((l) => l.done), 'a failed pull never claims done');

  const pulled = await postJson(v5Port, '/api/ollama/pull', { model: 'qwen3-coder' });
  assert.equal(pulled.status, 200);
  assert.match(pulled.contentType, /ndjson/, 'progress is newline-delimited JSON');
  assert.deepEqual(pulled.lines.at(-1), { done: true }, 'a finished pull ends with {done:true}');
  const progress = pulled.lines.filter((l) => !l.done);
  for (const line of progress) {
    for (const key of ['status', 'completed', 'total', 'percent']) {
      assert.ok(key in line, `progress lines carry "${key}"`);
    }
    assert.ok(line.percent >= 0 && line.percent <= 100, 'percent stays in range');
  }
  assert.deepEqual(
    progress.map((l) => l.percent),
    [0, 25, 100, 100, 100],
    'percent tracks completed/total and never jumps backwards',
  );
  assert.equal(progress[1].completed, 250);
  assert.equal(progress[1].total, 1000);
  assert.equal(progress.at(-1).status, 'success');

  const after = (await api(v5Port, '/api/models')).body.models;
  const fresh = byId(after, 'ollama/qwen3-coder:latest');
  assert.ok(fresh, 'a successful pull invalidates the cache: /api/models sees the model immediately');
  assert.equal(fresh.available, true);
  assert.equal(fresh.kind, 'local');
  assert.equal(fresh.supportsTools, true);
  log('POST /api/ollama/pull streams progress, forwards failures and refreshes /api/models');

  /* ================= PHASE 23: v7 cloud models are first-class ================= */
  console.log('\n--- v7: Ollama Cloud entries (offline, stubbed) ---');

  // --- the library says which entries run on Ollama's servers -----------
  const v7Ollama = (await api(v5Port, '/api/models/catalog?provider=ollama&refresh=1')).body;
  for (const m of v7Ollama.library) {
    assert.equal(typeof m.cloudCapable, 'boolean', `${m.id} must say whether it is cloud-capable`);
  }
  const gemma = byId(v7Ollama.library, 'ollama/gemma4');
  assert.ok(gemma, 'the cloud-capable card is parsed like any other');
  assert.equal(gemma.cloudCapable, true, 'a `cloud` capability chip means cloudCapable');
  assert.equal(gemma.cloudId, 'gemma4:cloud', 'cloudId is the exact name to pull');
  assert.equal(gemma.kind, 'cloud', 'it is remote-backed, never "local"');
  assert.equal(gemma.installed, false, 'nothing on this machine matches it yet');
  assert.match(gemma.unavailableReason, /Ollama Cloud/, 'the reason names the cloud, not `ollama pull`');

  // (qwen3-coder was installed by the phase above, so its reason is null now.)
  const plain = byId(v7Ollama.library, 'ollama/mistral-small3.2');
  assert.equal(plain.cloudCapable, false, 'no `cloud` chip means no cloud id');
  assert.equal(plain.cloudId, null, 'cloudId is null rather than invented');
  assert.equal(plain.kind, 'local', 'a download is still a download');
  assert.match(plain.unavailableReason, /ollama pull/, 'and it is still described as one');

  // The bug this fixes: a cloud-only user browsing for "gemma" must find one.
  const cloudRows = v7Ollama.library.filter((m) => m.cloudCapable && !m.installed);
  assert.ok(
    cloudRows.some((m) => m.name.includes('gemma')),
    'searching the library for gemma finds a cloud entry that needs no download',
  );
  log('library entries expose cloudCapable + cloudId, and gemma4 reads as cloud');

  // --- the validator accepts `:cloud`, and rejects what it always did ----
  for (const good of ['gemma4:cloud', 'qwen3-coder:480b-cloud', 'qwen2.5-coder:14b', 'library/devstral']) {
    assert.equal(isValidOllamaModelName(good), true, `${good} is a legal model name`);
  }
  for (const bad of ['Gemma4:cloud', 'gemma4 :cloud', 'gemma4;cloud', '', ':cloud']) {
    assert.equal(isValidOllamaModelName(bad), false, `${bad} must never reach the daemon`);
  }
  assert.equal(isCloudModelName('gemma4:cloud'), true);
  assert.equal(isCloudModelName('qwen3-coder'), false);
  log('the model-name validator accepts `:cloud` ids and still refuses the rest');

  // --- adding a cloud model: same endpoint, a manifest-only answer -------
  const pullsBefore = stub.hits.pull;
  const cloudAdd = await postJson(v5Port, '/api/ollama/pull', { model: 'gemma4:cloud' });
  assert.equal(cloudAdd.status, 200);
  assert.equal(stub.hits.pull, pullsBefore + 1, 'a `:cloud` name is passed through, not rejected');
  assert.deepEqual(
    cloudAdd.lines.at(-1),
    { done: true, cloud: true },
    'a cloud add is flagged so the UI can skip all download wording',
  );
  const afterCloud = (await api(v5Port, '/api/models')).body.models;
  assert.ok(byId(afterCloud, 'ollama/gemma4:cloud:latest') || byId(afterCloud, 'ollama/gemma4:cloud'),
    'the added cloud model shows up in /api/models straight away');

  const localAdd = await postJson(v5Port, '/api/ollama/pull', { model: 'granite4' });
  assert.deepEqual(localAdd.lines.at(-1), { done: true }, 'a normal download carries no cloud flag');
  log('POST /api/ollama/pull adds `:cloud` ids and marks the final line cloud:true');

  // --- 402 is the account talking: keep the status AND the sentence -----
  const refused402 = await postJson(v5Port, '/api/ollama/pull', { model: 'paid-model:cloud' });
  assert.equal(refused402.status, 402, '402 is forwarded, not flattened into a 502');
  assert.deepEqual(
    refused402.lines.at(-1),
    { error: 'this model requires an Ollama subscription' },
    'the subscription message is surfaced verbatim',
  );
  log('a 402 from Ollama keeps its status and its wording');

  /* ================= PHASE 24: v8 — findings from dogfooding ================= */
  console.log('\n--- v8: files touched, per-turn approval, preview ---');

  const v8Workspace = path.join(tmp, 'v8-project');
  await fs.mkdir(path.join(v8Workspace, 'public'), { recursive: true });
  await fs.mkdir(path.join(v8Workspace, 'nested', 'deeper'), { recursive: true });
  await fs.writeFile(path.join(v8Workspace, 'public', 'index.html'),
    '<!doctype html><title>Expense</title><link rel="stylesheet" href="app.css"><h1>It runs</h1>', 'utf8');
  await fs.writeFile(path.join(v8Workspace, 'public', 'app.css'), 'h1{color:rebeccapurple}', 'utf8');
  await fs.writeFile(path.join(v8Workspace, 'public', 'data.json'), '{"ok":true}', 'utf8');
  await fs.writeFile(path.join(v8Workspace, 'nested', 'deeper', 'index.html'), '<p>too deep to win</p>', 'utf8');
  // v9 ranks by mtime first, so pin them: the nested page is older than the
  // shallow one, which keeps this phase asserting the depth tie-break.
  const oldStamp = new Date(Date.now() - 5 * 60_000);
  await fs.utimes(path.join(v8Workspace, 'nested', 'deeper', 'index.html'), oldStamp, oldStamp);
  // The thing the preview must never serve, one level ABOVE the project root.
  const outsideFile = path.join(tmp, 'v8-secret.txt');
  await fs.writeFile(outsideFile, 'TOP-SECRET-NOT-YOURS', 'utf8');
  // …not even through a symlink that lives inside the project.
  await fs.symlink(outsideFile, path.join(v8Workspace, 'escape.txt')).catch(() => {});

  const v8Port = await freePort();
  const v8Child = spawn(process.execPath, [SERVER, v8Workspace], {
    env: {
      ...process.env,
      PORT: String(v8Port),
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      HARNESS_DATA_DIR: path.join(tmp, 'v8-data'),
      HARNESS_CONFIG_PATH: path.join(tmp, 'v8-config.json'),
      PREVIEW_PORT: String(await freePort()), // PORT+1 is not free in a test run
      OPENROUTER_API_KEY: '',
      OLLAMA_URL: DEAD_URL,
      OPENROUTER_BASE_URL: `${DEAD_URL}/api/v1`,
      OLLAMA_LIBRARY_URL: `${DEAD_URL}/search`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  state.extra.push(v8Child);
  v8Child.stdout.on('data', (d) => process.stdout.write(`     [v8] ${d}`));
  v8Child.stderr.on('data', (d) => process.stderr.write(`     [v8:err] ${d}`));
  await waitForHealth(v8Port);

  /** Raw fetch — the preview is judged on its headers as much as its body. */
  const raw = async (p) => {
    const res = await fetch(`http://127.0.0.1:${v8Port}${p}`);
    return {
      status: res.status,
      type: res.headers.get('content-type') || '',
      cache: res.headers.get('cache-control') || '',
      text: await res.text(),
    };
  };

  // --- item 4: the default page ---------------------------------------
  const entry = await api(v8Port, '/api/preview-entry');
  assert.equal(entry.status, 200);
  assert.equal(entry.body.path, 'public/index.html', 'the newest index.html is the default page (depth breaks ties)');

  // --- item 4: serving, with real content types ------------------------
  const page = await raw('/api/preview/public/index.html');
  assert.equal(page.status, 200, 'the project is served over http');
  assert.match(page.type, /text\/html/, 'html is served as html');
  assert.match(page.text, /It runs/, 'the real file comes back');
  assert.match(page.cache, /no-store/, 'never cached — auto-reload must show the newest write');

  const css = await raw('/api/preview/public/app.css');
  assert.match(css.type, /text\/css/, 'a stylesheet keeps its type or it will not apply');
  const json = await raw('/api/preview/public/data.json');
  assert.match(json.type, /application\/json/, 'json keeps its type');

  const dirIndex = await raw('/api/preview/public/');
  assert.equal(dirIndex.status, 200, 'a directory resolves to its index.html');
  assert.match(dirIndex.text, /It runs/);
  assert.equal((await raw('/api/preview/public')).status, 200, 'with or without the trailing slash');
  assert.equal((await raw('/api/preview/nested')).status, 404, 'a folder with no index.html is a 404');
  assert.equal((await raw('/api/preview/nope.html')).status, 404, 'a missing file is a 404');

  // --- item 4: nothing outside the project, ever -----------------------
  for (const attempt of [
    '/api/preview/%2e%2e/v8-secret.txt',
    '/api/preview/%2e%2e/%2e%2e/etc/passwd',
    '/api/preview/public/%2e%2e/%2e%2e/v8-secret.txt',
    '/api/preview/escape.txt',
  ]) {
    const res = await raw(attempt);
    assert.ok(res.status === 400 || res.status === 404, `${attempt} must not be served (got ${res.status})`);
    assert.ok(!res.text.includes('TOP-SECRET'), `${attempt} leaked content from outside the project`);
  }
  log('/api/preview serves the project, resolves directories, refuses traversal and symlink escapes');

  // A page written at the root takes over the moment it exists.
  await fs.writeFile(path.join(v8Workspace, 'index.html'), '<p>root</p>', 'utf8');
  assert.equal((await api(v8Port, '/api/preview-entry')).body.path, 'index.html', 'the page just written wins');
  await fs.rm(path.join(v8Workspace, 'index.html'));
  log('the default page is re-resolved live as pages appear and disappear');

  // --- item 1: every write reports what it changed ---------------------
  const v8 = new Client(`ws://127.0.0.1:${v8Port}/ws`);
  state.ws8 = v8;
  await v8.ready;
  v8.send({ type: 'init' });
  await v8.expect(byType('config'), { label: 'v8 config' });
  await v8.expect(byType('session_list'), { label: 'v8 session_list' });

  const askSession = await newSession(v8);
  let m8 = v8.frames.length;
  v8.send({ type: 'user_message', sessionId: askSession, text: 'create a hello file', model: 'mock/mock-coder' });
  const askPerm = await v8.expect(byType('permission_request', (f) => f.sessionId === askSession), {
    label: 'v8 permission_request (ask)',
    fromIndex: m8,
  });

  // item 3, second half: a reload mid-turn gets the live state back. The turn
  // is parked on this approval, so there is no race here.
  const reloadMark = v8.frames.length;
  v8.send({ type: 'load_session', sessionId: askSession });
  await v8.expect(byType('status', (f) => f.sessionId === askSession && f.state === 'working'), {
    label: 'status working after a mid-turn reload',
    fromIndex: reloadMark,
  });
  const scopeOnLoad = await v8.expect(byType('approval_scope', (f) => f.sessionId === askSession), {
    label: 'approval_scope after a mid-turn reload',
    fromIndex: reloadMark,
  });
  assert.equal(scopeOnLoad.active, false, 'nothing was approved for the turn yet');
  log('a reload mid-turn gets status + approval scope back from the server');

  v8.send({ type: 'approve', sessionId: askSession, callId: askPerm.callId, approved: true });
  const askWrite = await v8.expect(byType('tool_result', (f) => f.callId === askPerm.callId), {
    label: 'v8 tool_result (ask)',
    fromIndex: m8,
  });
  assert.ok(askWrite.fileChange, 'an approved write reports its fileChange');
  assert.deepEqual(changeCounts(askWrite.fileChange), { path: WRITE_TARGET, additions: 3, deletions: 0 },
    'the counts match the approval diff exactly');
  assert.deepEqual(
    { path: askPerm.detail.path, additions: askPerm.detail.additions, deletions: askPerm.detail.deletions },
    changeCounts(askWrite.fileChange),
    'the card and the result describe the same change — the UI cannot double-count',
  );
  await v8.expect(byType('status', (f) => f.sessionId === askSession && f.state === 'idle'), {
    label: 'v8 idle (ask)',
    fromIndex: m8,
  });
  log('write_file carries fileChange in ask mode, matching the approval diff');

  // --- item 2: flipping to auto answers the card already on screen ------
  const stuckSession = await newSession(v8);
  // Existing content, so the counts have to be a real diff, not "all new".
  await fs.writeFile(path.join(v8Workspace, WRITE_TARGET), 'old one\nold two\nold three\nold four\n', 'utf8');
  m8 = v8.frames.length;
  v8.send({ type: 'user_message', sessionId: stuckSession, text: 'create a hello file', model: 'mock/mock-coder' });
  const stuckPerm = await v8.expect(byType('permission_request', (f) => f.sessionId === stuckSession), {
    label: 'v8 permission_request (stuck)',
    fromIndex: m8,
  });
  // No `approve` is ever sent for this call id — only the mode changes.
  v8.send({ type: 'set_config', patch: { approvalMode: 'auto' } });
  const resolved = await v8.expect(byType('permission_resolved', (f) => f.callId === stuckPerm.callId), {
    label: 'permission_resolved after the mode flip',
    fromIndex: m8,
  });
  assert.equal(resolved.approved, true, 'the pending request is approved, not dropped');
  assert.equal(resolved.reason, 'approval-mode', 'the client can say why it resolved itself');
  const stuckWrite = await v8.expect(byType('tool_result', (f) => f.callId === stuckPerm.callId), {
    label: 'v8 tool_result (stuck)',
    fromIndex: m8,
  });
  assert.equal(stuckWrite.isError, false, 'the write ran instead of waiting forever');
  // A real LCS diff, not "everything is new": the blank line the two versions
  // share is context, so it is 2 additions / 4 deletions, never 3/5.
  assert.deepEqual(changeCounts(stuckWrite.fileChange), { path: WRITE_TARGET, additions: 2, deletions: 4 },
    'an overwrite counts only the lines it actually replaced');
  assert.equal(
    v8.find(byType('approve')).length + v8.find((f) => f.type === 'error' && /waiting for approval/.test(f.message || '')).length,
    0,
    'no approval click and no error was needed',
  );
  await v8.expect(byType('status', (f) => f.sessionId === stuckSession && f.state === 'idle'), {
    label: 'v8 idle (stuck)',
    fromIndex: m8,
  });
  log('flipping to auto-approve mid-turn resolves the card that was already waiting');

  // --- item 1 (auto): the mode with no cards at all still reports -------
  v8.send({ type: 'set_config', patch: { approvalMode: 'ask' } });
  await v8.expect(byType('config', (f) => f.config.approvalMode === 'ask'), { label: 'v8 back to ask' });
  await fs.rm(path.join(v8Workspace, WRITE_TARGET), { force: true });
  await fs.rm(path.join(v8Workspace, 'notes'), { recursive: true, force: true });

  // --- item 3: approve all in this turn --------------------------------
  const turnSession = await newSession(v8);
  m8 = v8.frames.length;
  v8.send({ type: 'user_message', sessionId: turnSession, text: 'create two files for me', model: 'mock/mock-coder' });
  const firstPerm = await v8.expect(byType('permission_request', (f) => f.sessionId === turnSession), {
    label: 'v8 permission_request (turn)',
    fromIndex: m8,
  });
  v8.send({ type: 'approve', sessionId: turnSession, callId: firstPerm.callId, approved: true, scope: 'turn' });
  const scopeOn = await v8.expect(byType('approval_scope', (f) => f.sessionId === turnSession && f.active === true), {
    label: 'approval_scope active',
    fromIndex: m8,
  });
  assert.equal(scopeOn.active, true);

  const writes = [];
  const secondWrite = await v8.expect(
    byType('tool_result', (f) => f.sessionId === turnSession && f.fileChange && f.fileChange.path !== WRITE_TARGET),
    { label: 'second write of the turn', fromIndex: m8 },
  );
  assert.deepEqual(changeCounts(secondWrite.fileChange), { path: 'notes/second-from-harness.md', additions: 4, deletions: 0 },
    'the second write reports a normalised project-relative path');
  const idle = await v8.expect(byType('status', (f) => f.sessionId === turnSession && f.state === 'idle'), {
    label: 'v8 idle (turn)',
    fromIndex: m8,
  });
  assert.ok(idle);

  for (const f of v8.frames.slice(m8)) if (f.type === 'tool_result' && f.fileChange) writes.push(f.fileChange.path);
  assert.deepEqual(writes, [WRITE_TARGET, 'notes/second-from-harness.md'], 'both writes of the turn are reported');
  assert.equal(
    v8.find(byType('permission_request', (f) => f.sessionId === turnSession)).length,
    1,
    'only the first write asked — the rest of the turn was covered',
  );
  await fs.access(path.join(v8Workspace, 'notes', 'second-from-harness.md'));

  const scopes = v8.find(byType('approval_scope', (f) => f.sessionId === turnSession)).map((f) => f.active);
  assert.deepEqual(scopes, [true, false], 'the scope goes on with the click and off when the turn goes idle');
  const scopeOffAt = v8.frames.findIndex((f, i) => i >= m8 && f.type === 'approval_scope' && f.active === false);
  const idleAt = v8.frames.findIndex((f, i) => i >= m8 && f.type === 'status' && f.state === 'idle' && f.sessionId === turnSession);
  assert.ok(scopeOffAt < idleAt, 'the client learns the scope ended before it sees the turn end');
  log('“Approve all in this turn” covers the whole turn and expires with it');

  // The next turn asks again — the scope never leaks past the turn it was set in.
  m8 = v8.frames.length;
  await fs.rm(path.join(v8Workspace, WRITE_TARGET), { force: true });
  v8.send({ type: 'user_message', sessionId: turnSession, text: 'create a hello file', model: 'mock/mock-coder' });
  const nextPerm = await v8.expect(byType('permission_request', (f) => f.sessionId === turnSession), {
    label: 'the next turn asks again',
    fromIndex: m8,
  });
  v8.send({ type: 'approve', sessionId: turnSession, callId: nextPerm.callId, approved: false });
  await v8.expect(byType('status', (f) => f.sessionId === turnSession && f.state === 'idle'), {
    label: 'v8 idle (after scope)',
    fromIndex: m8,
  });
  log('the per-turn approval does not survive into the next turn');

  // --- item 4 again: preview keeps up with what the agent writes --------
  const afterWrites = await api(v8Port, '/api/preview-entry');
  assert.equal(afterWrites.body.path, 'public/index.html', 'the default page is stable across turns');
  const stillJailed = await raw('/api/preview/%2e%2e/v8-secret.txt');
  assert.ok(stillJailed.status === 400 || stillJailed.status === 404);
  v8.close();
  log('preview stays jailed and keeps answering after a build');

  /* ============ PHASE 25: v9 — preview isolation + verification ============ */
  console.log('\n--- v9: the preview gets its own origin, and reports what breaks ---');

  const v9Workspace = path.join(tmp, 'v9-project');
  await fs.mkdir(path.join(v9Workspace, 'app'), { recursive: true });
  await fs.mkdir(path.join(v9Workspace, 'deep', 'nested'), { recursive: true });

  const V9_PAGE = [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>Kanban</title>',
    '<link rel="stylesheet" href="app.css"></head>',
    '<body><h1>Board</h1>',
    '<script type="module" src="app.js"></script>',
    '</body></html>',
    '',
  ].join('\n');
  await fs.writeFile(path.join(v9Workspace, 'app', 'index.html'), V9_PAGE, 'utf8');
  await fs.writeFile(path.join(v9Workspace, 'app', 'app.css'), 'h1{color:teal}\n', 'utf8');
  await fs.writeFile(path.join(v9Workspace, 'app', 'app.js'), 'export const board = [];\n', 'utf8');
  await fs.writeFile(path.join(v9Workspace, 'app', 'data.json'), '{"cards":[]}', 'utf8');
  // No <head> at all — the shim still has to land, and land first.
  await fs.writeFile(path.join(v9Workspace, 'app', 'bare.html'), '<!doctype html>\n<p>bare</p>\n', 'utf8');
  await fs.writeFile(path.join(v9Workspace, 'index.html'), '<!doctype html><head></head><p>root, and older</p>', 'utf8');
  await fs.writeFile(path.join(v9Workspace, 'deep', 'nested', 'index.html'), '<!doctype html><head></head><p>deep</p>', 'utf8');
  const v9Secret = path.join(tmp, 'v9-secret.txt');
  await fs.writeFile(v9Secret, 'TOP-SECRET-NOT-YOURS', 'utf8');
  await fs.symlink(v9Secret, path.join(v9Workspace, 'escape.txt')).catch(() => {});

  // Pinned times: the root page is the OLDEST, so ranking by recency (v9) and
  // ranking by depth (v8) disagree — which is exactly what is under test.
  const stampAt = async (rel, msAgo) => {
    const when = new Date(Date.now() - msAgo);
    await fs.utimes(path.join(v9Workspace, rel), when, when);
  };
  await stampAt('index.html', 9 * 60_000);
  await stampAt('deep/nested/index.html', 6 * 60_000);
  await stampAt('app/index.html', 60_000);

  const v9Port = await freePort();
  const v9PreviewPort = await freePort();
  const v9Child = spawn(process.execPath, [SERVER, v9Workspace], {
    env: {
      ...process.env,
      PORT: String(v9Port),
      PREVIEW_PORT: String(v9PreviewPort),
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      HARNESS_DATA_DIR: path.join(tmp, 'v9-data'),
      HARNESS_CONFIG_PATH: path.join(tmp, 'v9-config.json'),
      OPENROUTER_API_KEY: '',
      OLLAMA_URL: DEAD_URL,
      OPENROUTER_BASE_URL: `${DEAD_URL}/api/v1`,
      OLLAMA_LIBRARY_URL: `${DEAD_URL}/search`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  state.extra.push(v9Child);
  v9Child.stdout.on('data', (d) => process.stdout.write(`     [v9] ${d}`));
  v9Child.stderr.on('data', (d) => process.stderr.write(`     [v9:err] ${d}`));
  await waitForHealth(v9Port);

  const STUDIO = `http://127.0.0.1:${v9Port}`;
  /** Fetch from the PREVIEW origin — a different port is the whole point. */
  const pv = async (p, init) => {
    const res = await fetch(`http://127.0.0.1:${v9PreviewPort}${p}`, init);
    return {
      status: res.status,
      type: res.headers.get('content-type') || '',
      cache: res.headers.get('cache-control') || '',
      cors: res.headers.get('access-control-allow-origin'),
      vary: res.headers.get('vary') || '',
      text: await res.text(),
    };
  };

  // --- item 1: a second listener, on its own port ----------------------
  const health = await api(v9Port, '/api/health');
  assert.equal(health.body.previewPort, v9PreviewPort, 'PREVIEW_PORT is honoured');
  assert.equal(health.body.previewOrigin, `http://127.0.0.1:${v9PreviewPort}`,
    'the preview origin is a real origin, not the studio one');
  assert.notEqual(health.body.previewOrigin, STUDIO, 'the preview is NOT the studio origin');

  const v9ws = new Client(`ws://127.0.0.1:${v9Port}/ws`);
  state.ws9 = v9ws;
  await v9ws.ready;
  v9ws.send({ type: 'init' });
  const v9Config = await v9ws.expect(byType('config'), { label: 'v9 config' });
  assert.equal(v9Config.config.previewOrigin, `http://127.0.0.1:${v9PreviewPort}`,
    'config carries previewOrigin so the client never guesses the port');
  assert.equal(v9Config.config.previewPort, v9PreviewPort);
  v9ws.close();

  const isoPage = await pv('/app/index.html');
  assert.equal(isoPage.status, 200, 'the preview origin serves the project');
  assert.match(isoPage.type, /text\/html/, 'html is still html');
  assert.match(isoPage.text, /<h1>Board<\/h1>/, 'the real page comes back');
  assert.match(isoPage.cache, /no-store/, 'still never cached');
  assert.match((await pv('/app/app.css')).type, /text\/css/, 'a stylesheet keeps its type');
  assert.match((await pv('/app/data.json')).type, /application\/json/, 'json keeps its type');
  assert.equal((await pv('/app/')).status, 200, 'a directory resolves to its index.html');
  assert.equal((await pv('/app')).status, 200, 'with or without the trailing slash');
  assert.equal((await pv('/deep')).status, 404, 'a folder with no index.html is a 404');
  assert.equal((await pv('/nope.html')).status, 404, 'a missing file is a 404');
  assert.equal((await pv('/app/index.html', { method: 'POST' })).status, 405, 'the preview only serves GET');

  for (const attempt of [
    '/%2e%2e/v9-secret.txt',
    '/%2e%2e/%2e%2e/etc/passwd',
    '/app/%2e%2e/%2e%2e/v9-secret.txt',
    '/escape.txt',
  ]) {
    const res = await pv(attempt);
    assert.ok(res.status === 400 || res.status === 404, `${attempt} must not be served (got ${res.status})`);
    assert.ok(!res.text.includes('TOP-SECRET'), `${attempt} leaked content from outside the project`);
  }
  log('the preview listens on its own port, serves the same jailed files and refuses traversal');

  // --- item 1: CORS is for the studio, not for the internet ------------
  const corsOk = await pv('/app/index.html', { headers: { origin: STUDIO } });
  assert.equal(corsOk.cors, STUDIO, 'the studio may read the response to decide if the page exists');
  assert.match(corsOk.vary, /Origin/i, 'the CORS answer varies by origin');
  const corsEvil = await pv('/app/index.html', { headers: { origin: 'https://evil.example' } });
  assert.equal(corsEvil.cors, null, 'a page on the internet gets no CORS grant to local files');
  const missingCors = await pv('/nope.html', { headers: { origin: STUDIO } });
  assert.equal(missingCors.cors, STUDIO, 'the error body is readable too — that is what renders the empty state');
  assert.equal(JSON.parse(missingCors.text).error, 'Not found in this project.');
  log('permissive CORS for the studio origin only; the JSON error is what the pane renders');

  // --- item 2: newest index.html wins, depth only breaks ties ----------
  const v9Entry = await api(v9Port, '/api/preview-entry');
  assert.equal(v9Entry.body.path, 'app/index.html', 'the most recently modified index.html is the entry');
  assert.deepEqual(v9Entry.body.candidates.map((c) => c.path),
    ['app/index.html', 'deep/nested/index.html', 'index.html'],
    'candidates are ranked newest first, not shallowest first');
  await fs.writeFile(path.join(v9Workspace, 'deep', 'nested', 'index.html'), '<!doctype html><head></head><p>rebuilt</p>', 'utf8');
  assert.equal((await api(v9Port, '/api/preview-entry')).body.path, 'deep/nested/index.html',
    'building a second app moves the entry to it, however deep it is');
  await stampAt('deep/nested/index.html', 6 * 60_000);

  // Same mtime, different depth: the shallow one wins the tie.
  const tie = new Date(Date.now() - 30_000);
  await fs.utimes(path.join(v9Workspace, 'index.html'), tie, tie);
  await fs.utimes(path.join(v9Workspace, 'app', 'index.html'), tie, tie);
  assert.equal((await api(v9Port, '/api/preview-entry')).body.path, 'index.html',
    'a dead heat falls back to the shallowest page');
  await stampAt('index.html', 9 * 60_000);
  await stampAt('app/index.html', 60_000);
  log('the entry is the newest index.html, with depth as the tie-break');

  // --- item 3: the shim — HTML only, never on disk ---------------------
  const PROBE = 'data-vibecoderpro="preview-probe"';
  const onDiskBefore = await fs.readFile(path.join(v9Workspace, 'app', 'index.html'));
  const served = await pv('/app/index.html');
  assert.ok(served.text.includes(PROBE), 'the shim is injected into HTML');
  assert.ok(served.text.includes('__harnessStudio'), '…and it is the probe we wrote');
  assert.match(served.text, /<head[^>]*><script data-vibecoderpro="preview-probe">/,
    'the shim is the FIRST script in <head>, before anything that can throw');
  assert.ok(!/postMessage\([^;]*,\s*['"]\*['"]\s*\)/.test(served.text),
    'the shim never posts to "*" — it targets the studio origin');
  assert.ok(served.text.includes(`"${STUDIO}"`), 'the shim targets this studio origin');
  assert.equal(
    served.text.split('\n').length,
    V9_PAGE.split('\n').length,
    'the shim is one line inside an existing line, so reported line numbers stay true',
  );

  const onDiskAfter = await fs.readFile(path.join(v9Workspace, 'app', 'index.html'));
  assert.ok(onDiskBefore.equals(onDiskAfter), 'previewing a page never rewrites it');
  assert.ok(!onDiskAfter.toString('utf8').includes('vibecoderpro'), 'the file on disk has no shim in it');
  assert.equal(
    served.text.replace(/<script data-vibecoderpro="preview-probe">[\s\S]*?<\/script>/, ''),
    onDiskAfter.toString('utf8'),
    'strip the injected script and the response IS the file',
  );

  for (const asset of ['/app/app.css', '/app/app.js', '/app/data.json']) {
    const res = await pv(asset);
    assert.ok(!res.text.includes('vibecoderpro'), `${asset} must come back untouched`);
    assert.ok(!res.text.includes('__harnessStudio'), `${asset} must not be injected into`);
  }
  const bare = await pv('/app/bare.html');
  assert.ok(bare.text.includes(PROBE), 'a page with no <head> still gets the probe');
  assert.match(bare.text, /^<!doctype html>\s*<script data-vibecoderpro/i, '…right after the doctype');
  log('the shim lands in HTML only, first in <head>, and never touches the file on disk');

  // --- item 3: who the shim reports to ---------------------------------
  const viaQuery = await pv(`/app/index.html?__hsOrigin=${q(`http://localhost:${v9Port}`)}`);
  assert.ok(viaQuery.text.includes(`"http://localhost:${v9Port}"`),
    'the client can name its own origin so localhost stays localhost');
  const spoofed = await pv(`/app/index.html?__hsOrigin=${q('https://evil.example')}`);
  assert.ok(!spoofed.text.includes('evil.example'), 'an off-machine target is refused');
  assert.ok(spoofed.text.includes(`"${STUDIO}"`), '…and falls back to the bound studio origin');
  const viaReferer = await pv('/app/index.html', { headers: { referer: `http://localhost:${v9Port}/` } });
  assert.ok(viaReferer.text.includes(`"http://localhost:${v9Port}"`),
    'an in-frame navigation still reports to the window that opened it');
  log('the shim targets a loopback studio origin only — query, then referrer, then the bound host');

  // --- the old endpoint keeps working for open-in-new-tab --------------
  const mainPort = await fetch(`${STUDIO}/api/preview/app/index.html`);
  const mainText = await mainPort.text();
  assert.equal(mainPort.status, 200, 'legacy preview links resolve');
  assert.equal(new URL(mainPort.url).origin, `http://127.0.0.1:${v9PreviewPort}`, 'legacy preview redirects to isolated origin');
  assert.ok(mainText.includes('<h1>Board</h1>'), '…serving the same page');
  const mainCss = await fetch(`${STUDIO}/api/preview/app/app.css`);
  assert.ok(!(await mainCss.text()).includes('vibecoderpro'), '…with the same HTML-only rule');
  log('/api/preview/* survives on the main port for the open-in-new-tab link');

  /* ============ PHASE 26: v10 — the agent verifies its own work ============ */
  console.log('\n--- v10: check_page, the browser as the test harness ---');

  // --- the pure parts, no server needed --------------------------------
  const checkSchema = TOOL_SCHEMAS.find((t) => t.function?.name === 'check_page');
  assert.ok(checkSchema, 'check_page is a tool the model can see');
  assert.match(checkSchema.function.description, /0x0|zero/i,
    'the description says what it is FOR — silent breakage, not just errors');
  assert.equal(needsApproval('check_page', 'ask'), false,
    'checking a page is read-only: it must never sit behind an approval click');
  assert.equal(normalizeWait(undefined), 1200, 'the default wait is 1200ms');
  assert.equal(normalizeWait(99_999), 5000, '…capped at 5000ms');
  assert.equal(normalizeWait(-5), 1200, '…and nonsense falls back to the default');

  const prompt = systemPrompt('/tmp/x', 'x');
  assert.match(prompt, /check_page/, 'the system prompt names the tool');
  const v10Sentences = prompt
    .split('\n')
    .filter((l) => /check_page|reports? before/.test(l))
    .join(' ');
  assert.ok(v10Sentences.split('.').filter((s) => s.trim()).length === 2,
    'exactly two sentences — a paragraph here makes a small model worse, not better');
  log('check_page is offered without an approval gate, and the prompt asks for it in two sentences');

  // The sentence the whole feature exists to produce.
  const headline = formatPageReport('sketch/index.html', {
    url: 'http://127.0.0.1:9/sketch/index.html',
    title: 'Sketch App',
    counts: { elements: 61, scripts: 1, stylesheets: 1, bodyText: true, viewportW: 1280, viewportH: 800 },
    consoleErrors: [], pageErrors: [], rejections: [], failedResources: [], emptyContainers: [],
    zeroSized: [{
      tag: 'canvas', id: 'mainCanvas', cls: '', w: 0, h: 0, natW: 0, natH: 0,
      parent: { tag: 'div', id: 'canvas-container', cls: '', w: 1280, h: 669 },
    }],
  });
  assert.match(headline, /1 problem found/, 'the headline counts the problems');
  assert.match(headline, /<canvas id="mainCanvas"> is 0x0/, 'the element is named');
  assert.match(headline, /<div id="canvas-container"> which is 1280x669/,
    '…beside the parent size, which is what makes it obviously a bug');
  const clean = formatPageReport('kanban/index.html', {
    url: 'u', title: 't', counts: { elements: 20, scripts: 1, stylesheets: 1, bodyText: true },
    consoleErrors: [], pageErrors: [], rejections: [], failedResources: [], zeroSized: [], emptyContainers: [],
  });
  assert.match(clean, /no problems found/, 'a working page reads as clean');
  assert.ok(!/\(0\)|:\n-/.test(clean), '…with no empty category headings to skim past');
  log('the report reads as one actionable sentence: canvas 0x0 inside a 1280x669 parent');

  // --- a server of its own ---------------------------------------------
  const v10Workspace = path.join(tmp, 'v10-project');
  await fs.mkdir(v10Workspace, { recursive: true });
  await fs.writeFile(
    path.join(v10Workspace, 'index.html'),
    '<!doctype html><html><head><title>Sketch</title></head><body>' +
      '<div id="canvas-container"><canvas id="mainCanvas"></canvas></div>' +
      '<script src="missing-module.js"></script></body></html>',
    'utf8',
  );

  const v10Port = await freePort();
  const v10PreviewPort = await freePort();
  const v10Data = path.join(tmp, 'v10-data');
  const v10Child = spawn(process.execPath, [SERVER, v10Workspace], {
    env: {
      ...process.env,
      PORT: String(v10Port),
      PREVIEW_PORT: String(v10PreviewPort),
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      HARNESS_DATA_DIR: v10Data,
      HARNESS_CONFIG_PATH: path.join(tmp, 'v10-config.json'),
      OPENROUTER_API_KEY: '',
      OLLAMA_URL: DEAD_URL,
      OPENROUTER_BASE_URL: `${DEAD_URL}/api/v1`,
      OLLAMA_LIBRARY_URL: `${DEAD_URL}/search`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  state.extra.push(v10Child);
  v10Child.stdout.on('data', (d) => process.stdout.write(`     [v10] ${d}`));
  v10Child.stderr.on('data', (d) => process.stderr.write(`     [v10:err] ${d}`));
  await waitForHealth(v10Port);
  const V10_PREVIEW = `http://127.0.0.1:${v10PreviewPort}`;

  // --- item 2: the shim watches resource failures too ------------------
  const v10Served = await (await fetch(`${V10_PREVIEW}/index.html`)).text();
  const shimLine = /<script data-vibecoderpro="preview-probe">([\s\S]*?)<\/script>/.exec(v10Served);
  assert.ok(shimLine, 'the v9 shim is still injected');
  const SHIM_SRC = shimLine[1];
  assert.ok(!SHIM_SRC.includes('\n'),
    'the shim is STILL one line — v9 collapsed it so a page\'s reported line numbers match its file on disk');
  assert.match(SHIM_SRC, /addEventListener\('error'[\s\S]{0,800}?,\s*true\)/,
    'the error listener is capture-phase, which is the only way a 404 on a <script src> is seen');
  assert.match(SHIM_SRC, /'resource', 'Failed to load/, '…and a failed subresource is recorded as its own kind');
  assert.match(SHIM_SRC, /zeroSized|MEDIA/, 'the audit ships inside the same shim, not a second reporting path');
  const v10Css = await fetch(`${V10_PREVIEW}/index.html?x=1`);
  assert.match(v10Css.headers.get('content-type') || '', /text\/html/);
  const onDiskV10 = await fs.readFile(path.join(v10Workspace, 'index.html'), 'utf8');
  assert.ok(!onDiskV10.includes('vibecoderpro'), 'the page on disk is still untouched');
  log('the shim gained capture-phase resource failures and the layout audit, and is still one line');

  // --- item 1: the round trip through a connected client ---------------
  const v10ws = new Client(`ws://127.0.0.1:${v10Port}/ws`);
  state.ws10 = v10ws;
  await v10ws.ready;
  v10ws.send({ type: 'init' });
  const v10List = await v10ws.expect(byType('session_list'), { label: 'v10 session_list' });
  const v10Session = v10List.sessions[0]?.id
    || (v10ws.send({ type: 'new_session' }),
        (await v10ws.expect(byType('session_loaded'), { label: 'v10 session' })).sessionId);

  // The stand-in for a browser: answer page_check the way public/app.js does,
  // and fetch a subresource that is not there so the server's 404 log has
  // something to contribute.
  let sawCheck = null;
  let stubAnswers = true;
  v10ws.ws.on('message', async (raw) => {
    const f = JSON.parse(raw.toString());
    if (f.type !== 'page_check' || sawCheck) return;
    sawCheck = f;
    if (!stubAnswers) return;   // a connected client that simply never replies
    await fetch(`${V10_PREVIEW}/missing-module.js`, {
      headers: { referer: `${V10_PREVIEW}/index.html?__hsCheck=${f.checkId}` },
    }).catch(() => {});
    v10ws.send({
      type: 'page_check_result',
      checkId: f.checkId,
      report: {
        url: `${V10_PREVIEW}/index.html`,
        title: 'Sketch',
        counts: { elements: 12, scripts: 1, stylesheets: 0, bodyText: false, viewportW: 1280, viewportH: 800 },
        consoleErrors: [], pageErrors: [], rejections: [], failedResources: [], emptyContainers: [],
        zeroSized: [{
          tag: 'canvas', id: 'mainCanvas', cls: '', w: 0, h: 0, natW: 0, natH: 0,
          parent: { tag: 'div', id: 'canvas-container', cls: '', w: 1280, h: 669 },
        }],
      },
    });
  });

  v10ws.send({ type: 'user_message', sessionId: v10Session, text: 'check the page index.html', model: 'mock/mock-coder' });
  const checkResult = await v10ws.expect(
    (f) => f.type === 'tool_result' && f.sessionId === v10Session && /check_page/.test(f.output || ''),
    { label: 'v10 check_page result' },
  );
  assert.ok(sawCheck, 'the server asked the connected browser to load the page');
  assert.equal(sawCheck.path, 'index.html', 'the workspace-relative path is what the browser is asked for');
  assert.equal(sawCheck.waitMs, 200, 'the requested wait is passed through');
  assert.ok(sawCheck.checkId, 'every check is identified, so a stale answer cannot be mistaken for this one');
  assert.match(checkResult.output, /<canvas id="mainCanvas"> is 0x0/, 'the 0x0 canvas reaches the model');
  assert.match(checkResult.output, /1280x669/, '…with the parent size beside it');
  assert.match(checkResult.output, /missing-module\.js/,
    'the server folds its OWN 404 log in: the browser never saw that request fail');
  await v10ws.expect(byType('status', (f) => f.sessionId === v10Session && f.state === 'idle'),
    { label: 'v10 idle' });
  log('check_page round-trips through the connected client and merges the preview server\'s 404 log');

  // --- item 1: honest degradation, twice -------------------------------
  // (a) a client that hears the request and ignores it must not hold the loop.
  sawCheck = null;
  stubAnswers = false;
  const deafStart = Date.now();
  v10ws.send({ type: 'user_message', sessionId: v10Session, text: 'check the page nowhere.html', model: 'mock/mock-coder' });
  const deafResult = await v10ws.expect(
    (f) => f.type === 'tool_result' && f.sessionId === v10Session && /check_page nowhere/.test(f.output || ''),
    { label: 'v10 unanswered check', timeout: 20000 },
  );
  const deafMs = Date.now() - deafStart;
  assert.match(deafResult.output, /browser/i, 'an unanswered check says so in plain words');
  assert.ok(deafMs < 15000, `the agent loop was released in ${deafMs}ms, not left hanging`);
  assert.ok(deafResult.isError, '…and it is flagged as a failure, not read as "clean"');
  await v10ws.expect(byType('status', (f) => f.sessionId === v10Session && f.state === 'idle'),
    { label: 'v10 idle after unanswered check', timeout: 20000 });
  log(`a browser that never answers is given up on in ${deafMs}ms — the turn always ends`);

  // (b) nobody watching at all: answer immediately, from the transcript on disk.
  const headlessWs = new Client(`ws://127.0.0.1:${v10Port}/ws`);
  await headlessWs.ready;
  headlessWs.send({ type: 'new_session' });
  const headlessSession = (await headlessWs.expect(byType('session_loaded'), { label: 'v10 headless session' })).sessionId;
  v10ws.close();
  headlessWs.send({ type: 'user_message', sessionId: headlessSession, text: 'check the page index.html', model: 'mock/mock-coder' });
  await sleep(150);
  headlessWs.close();

  const sessionFile = path.join(v10Data, 'sessions', `${headlessSession}.json`);
  let headlessCard = null;
  for (let i = 0; i < 60 && !headlessCard; i++) {
    await sleep(200);
    try {
      const saved = JSON.parse(await fs.readFile(sessionFile, 'utf8'));
      headlessCard = (saved.messages || []).find((m) => m.role === 'tool_card' && m.name === 'check_page');
    } catch {}
  }
  assert.ok(headlessCard, 'the turn finished and was persisted even with nobody connected');
  assert.match(headlessCard.output, /No browser is connected/,
    'with no browser at all the agent is told so at once, in words it can act on');
  assert.match(headlessCard.output, /Open VibeCoderPro in a browser/, '…and told how to fix it');
  assert.equal(headlessCard.isError, true, 'a check that could not run is not a pass');
  log('with no browser attached the check fails fast and honestly instead of hanging the turn');

  // --- the audit itself, run as shipped --------------------------------
  // No headless browser is allowed here (express + ws only), so the real shim
  // source is lifted out of the response and run against a DOM stub. This is
  // the check that decides whether the panel is trustworthy: a false positive
  // on a deliberately hidden element would teach the user to ignore it.
  const auditReport = await runShimAudit(SHIM_SRC);
  const flagged = Array.from(auditReport.zeroSized, (z) => z.id);
  assert.deepEqual(flagged, ['mainCanvas', 'hudCanvas'],
    'both zero-size canvases are flagged — and nothing else is');
  assert.ok(!flagged.includes('hiddenCanvas'), 'a canvas under display:none is NOT a bug');
  assert.ok(!flagged.includes('trayIcon'), 'an <svg> inside a [hidden] ancestor is NOT a bug');
  assert.ok(!flagged.includes('logo'), 'an image that rendered at a real size is left alone');
  const flaggedCanvas = auditReport.zeroSized[0];
  assert.equal(flaggedCanvas.parent.id, 'canvas-container', 'the parent is reported alongside');
  assert.deepEqual([flaggedCanvas.parent.w, flaggedCanvas.parent.h], [1280, 669],
    '…at its real size, which is what makes the report actionable');
  assert.deepEqual([flaggedCanvas.natW, flaggedCanvas.natH], [0, 0], 'the canvas bitmap size is reported too');
  const hud2 = auditReport.zeroSized[1];
  assert.deepEqual([hud2.w, hud2.h], [800, 200], 'the second one measures perfectly on screen…');
  assert.deepEqual([hud2.natW, hud2.natH], [0, 0], '…and has nothing to paint into, which is the actual bug');
  assert.match(formatPageReport('p.html', { zeroSized: [hud2], counts: {} }),
    /laid out at 800x200 but its drawing buffer is 0x0/,
    'the report says which of the two failures it is');
  assert.deepEqual(Array.from(auditReport.emptyContainers, (e) => e.id), ['board'],
    'a container that rendered nothing is reported; a hidden one is not');
  assert.equal(auditReport.counts.bodyText, true, 'the counts report whether the body drew any text at all');
  assert.equal(auditReport.title, 'Sketch', 'the page title comes back with the report');
  log('the audit flags a 0x0 canvas in a sized parent and refuses to flag deliberately hidden elements');

  // A frame with no layout would measure EVERYTHING at zero — say so instead.
  const noLayout = await runShimAudit(SHIM_SRC, { viewport: [0, 0] });
  assert.deepEqual(noLayout.zeroSized, [], 'a frame with no layout reports no zero-size findings');
  assert.match(noLayout.skipped, /no layout/, '…and says why, rather than inventing dozens of false positives');
  log('an unlaid-out frame is reported as unmeasured, never as a page full of broken elements');

  /* ====== PHASE 27: v11 — catching the failure v10 could not see ====== */
  console.log('\n--- v11: the layout-resilience pass ---');

  // --- the honesty rules, as pure predicates ---------------------------
  const cleanFirst = {
    counts: { viewportW: 1280, viewportH: 800, elements: 40 },
    consoleErrors: [], pageErrors: [], rejections: [], failedResources: [],
    zeroSized: [], emptyContainers: [],
  };
  assert.equal(shouldRunResiliencePass(cleanFirst, 1200, 7000), true,
    'a clean sized pass earns the second look');
  assert.equal(
    shouldRunResiliencePass({ ...cleanFirst, zeroSized: [{ tag: 'canvas', id: 'c' }] }, 1200, 7000), false,
    'a page that ALREADY has a 0x0 canvas is not put through it — the same bug under two names teaches nobody anything',
  );
  assert.equal(
    shouldRunResiliencePass({ ...cleanFirst, pageErrors: [{ message: 'boom' }] }, 1200, 7000), false,
    '…and neither is a page that threw',
  );
  assert.equal(shouldRunResiliencePass(cleanFirst, 5000, 60_000), false,
    'a check already asking for the maximum wait skips it: the budget is spent');
  assert.equal(shouldRunResiliencePass(cleanFirst, 1200, 1200 + PAGE_CHECK_REVEAL_MS - 1), false,
    'and it is skipped rather than overrunning the deadline the agent loop is counting down');
  assert.equal(shouldRunResiliencePass({ error: 'no browser' }, 1200, 9000), false,
    'a first pass that never landed has no clean result to build on');
  assert.equal(shouldRunResiliencePass({ ...cleanFirst, counts: { viewportW: 0, viewportH: 0 } }, 1200, 9000), false,
    '…and neither does one that measured nothing');
  log('the second pass runs only after a clean, measured first pass, and only if it fits the budget');

  // --- lateLayout is its own category, with its own fix -----------------
  const lateReport = mergeResiliencePass({ ...cleanFirst, url: 'u', title: 'Sketch App' }, {
    revealed: true,
    counts: { viewportW: 1280, viewportH: 800 },
    zeroSized: [{
      tag: 'canvas', id: 'mainCanvas', cls: '', w: 0, h: 0, natW: 0, natH: 0, buffer: 1,
      parent: { tag: 'div', id: 'canvas-container', cls: '', w: 1280, h: 669 },
    }],
    revealErrors: [{
      message: "InvalidStateError: Failed to execute 'drawImage' on 'CanvasRenderingContext2D': The image argument is a canvas element with a width or height of 0.",
      source: 'http://127.0.0.1:9/canvas.js', line: 15, column: 9, phase: 'reveal',
    }],
  });
  assert.deepEqual(lateReport.zeroSized, [],
    'lateLayout is reported SEPARATELY from zeroSized — different cause, different fix');
  assert.equal(lateReport.lateLayout.length, 1);
  assert.equal(countProblems(lateReport), 2, 'the stuck element and the throw both count as problems');
  const lateText = formatPageReport('sketch/index.html', lateReport);
  assert.match(lateText, /2 problems found/, 'the headline counts them');
  assert.match(lateText, /<canvas id="mainCanvas"> stays 0x0 after being revealed at 1280x800/,
    'the sentence names the element and what was done to it');
  assert.match(lateText, /measured its container before layout and never recovered/, '…and why it is broken');
  assert.match(lateText, /inside <div id="canvas-container"> which is 1280x669/, '…beside the parent that does have size');
  assert.match(lateText, /Thrown while the page was being revealed at 1280x800: InvalidStateError/,
    'the reveal-window throw is attributed to the reveal, with its message intact');
  assert.match(lateText, /drawImage.*width or height of 0/, '…because that message IS the actionable clue');
  assert.match(lateText, /canvas\.js:15/, '…and it still says where');
  assert.match(lateText, /guard drawImage against a zero-size source/, 'the fix is spelled out');
  assert.ok(!/Elements that draw nothing/.test(lateText),
    'the full-size category stays empty: this page is fine at 1280x800, which is the whole point');
  log('a late-layout casualty reads as its own problem, with the InvalidStateError beside it');

  // A page that survives the reveal says so, and stays a pass.
  const survived = formatPageReport('paint/index.html', mergeResiliencePass({ ...cleanFirst }, {
    revealed: true, counts: { viewportW: 1280, viewportH: 800 }, zeroSized: [], revealErrors: [],
  }));
  assert.match(survived, /no problems found/, 'a page that survives a hidden load is still clean');
  assert.match(survived, /also survives loading without layout/, '…and is told so, so the agent stops poking at it');

  // A second pass that could not run degrades to a note, never to a false pass.
  const degraded = formatPageReport('x.html', mergeResiliencePass({ ...cleanFirst }, { error: 'the frame never answered' }));
  assert.match(degraded, /no problems found/, 'a pass that could not run is not invented as a failure');
  assert.match(degraded, /did not complete \(the frame never answered\)/, '…but it is never silently claimed either');
  assert.ok(!/also survives loading without layout/.test(degraded), '…and the page is not credited with surviving it');
  log('a resilience pass that cannot run says so instead of quietly counting as a pass');

  // --- the real shim, loaded with no layout and then revealed ----------
  const studioOrigin = `http://127.0.0.1:${v10Port}`;
  const wedged = await runShimReveal(SHIM_SRC, studioOrigin);
  assert.ok(Array.from(wedged.zeroSized, (z) => z.id).includes('mainCanvas'),
    'an element that stays 0x0 after the reveal is flagged');
  assert.equal(wedged.zeroSized[0].parent.w, 1280, '…with the parent measured at the size it now has');
  assert.equal(wedged.reveal, 'done', 'the audit says it is the post-reveal measurement');
  assert.deepEqual(wedged.revealErrors, [], 'nothing threw here — the element is simply still 0x0');

  // The app that does the right thing on being shown must NOT be flagged.
  const recovered = await runShimReveal(SHIM_SRC, studioOrigin, {
    // What a page that handles being revealed does: size to the container it
    // can finally measure, and size the drawing buffer with it.
    onReveal(nodes) {
      for (const [el, w, h] of [[nodes.canvas, 1280, 669], [nodes.hudCanvas, 800, 200]]) {
        el.rect = [w, h];
        el.width = w;
        el.height = h;
      }
    },
  });
  assert.deepEqual(recovered.zeroSized, [],
    'a page that sizes itself on the reveal is NOT flagged — a false positive here is worse than no check');
  assert.deepEqual(recovered.revealErrors, [], '…and it threw nothing on the way');

  // The failure that started all of this: the resize handler throws, so the
  // page never recovers AND the reason is on the record.
  const threw = await runShimReveal(SHIM_SRC, studioOrigin, {
    onReveal() {
      const err = new Error("Failed to execute 'drawImage' on 'CanvasRenderingContext2D': The image argument is a canvas element with a width or height of 0.");
      err.name = 'InvalidStateError';
      throw err;
    },
  });
  assert.equal(threw.revealErrors.length, 1, 'an error thrown inside the reveal window is captured');
  assert.match(threw.revealErrors[0].message, /InvalidStateError.*drawImage/,
    '…with its message, which is the clue that tells the agent what to guard');
  assert.equal(threw.revealErrors[0].line, 15, '…and the line it came from');
  assert.ok(Array.from(threw.zeroSized, (z) => z.id).includes('mainCanvas'),
    'and the canvas it wedged is still reported as stuck');
  log('the shim, loaded with no layout and revealed at 1280x800, separates "recovered" from "wedged"');

  // --- the whole round trip: two page_checks, one budget ---------------
  const v11ws = new Client(`ws://127.0.0.1:${v10Port}/ws`);
  state.ws11 = v11ws;
  await v11ws.ready;
  v11ws.send({ type: 'new_session' });
  const v11Session = (await v11ws.expect(byType('session_loaded'), { label: 'v11 session' })).sessionId;

  let asked = [];
  let firstPassClean = true;
  v11ws.ws.on('message', (raw) => {
    const f = JSON.parse(raw.toString());
    if (f.type !== 'page_check') return;
    asked.push(f);
    const base = {
      url: `${V10_PREVIEW}/index.html`, title: 'Sketch App',
      counts: { elements: 40, scripts: 1, stylesheets: 1, bodyText: true, viewportW: 1280, viewportH: 800 },
      consoleErrors: [], pageErrors: [], rejections: [], failedResources: [], emptyContainers: [], zeroSized: [],
    };
    if (!f.reveal) {
      if (!firstPassClean) {
        base.zeroSized = [{ tag: 'canvas', id: 'mainCanvas', cls: '', w: 0, h: 0, natW: 0, natH: 0,
          parent: { tag: 'div', id: 'canvas-container', cls: '', w: 1280, h: 669 } }];
      }
      v11ws.send({ type: 'page_check_result', checkId: f.checkId, report: base });
      return;
    }
    v11ws.send({
      type: 'page_check_result',
      checkId: f.checkId,
      report: {
        ...base,
        revealed: true,
        zeroSized: [{ tag: 'canvas', id: 'mainCanvas', cls: '', w: 0, h: 0, natW: 0, natH: 0, buffer: 1,
          parent: { tag: 'div', id: 'canvas-container', cls: '', w: 1280, h: 669 } }],
        revealErrors: [{
          message: "InvalidStateError: Failed to execute 'drawImage' on 'CanvasRenderingContext2D': The image argument is a canvas element with a width or height of 0.",
          source: `${V10_PREVIEW}/canvas.js`, line: 15, column: 9, phase: 'reveal',
        }],
      },
    });
  });

  v11ws.send({ type: 'user_message', sessionId: v11Session, text: 'check the page index.html', model: 'mock/mock-coder' });
  const v11Result = await v11ws.expect(
    (f) => f.type === 'tool_result' && f.sessionId === v11Session && /check_page/.test(f.output || ''),
    { label: 'v11 check_page result', timeout: 20000 },
  );
  assert.equal(asked.length, 2, 'a clean sized pass is followed by exactly one more frame load');
  assert.equal(asked[0].reveal, false, 'the first load is the sized one v10 shipped');
  assert.equal(asked[1].reveal, true, 'the second is the one with no layout');
  assert.equal(asked[1].path, 'index.html', '…on the same page');
  assert.notEqual(asked[0].checkId, asked[1].checkId, '…under its own id, so the answers cannot be crossed');
  assert.match(v11Result.output, /stays 0x0 after being revealed at 1280x800/,
    'the failure that started this whole thread finally reaches the model');
  assert.match(v11Result.output, /InvalidStateError/, '…with the throw that wedged it');
  await v11ws.expect(byType('status', (f) => f.sessionId === v11Session && f.state === 'idle'),
    { label: 'v11 idle', timeout: 20000 });
  log('a clean page is loaded a second time with no layout, and the late-layout break reaches the agent');

  // Rule 1, live: a first pass that already found something is not re-run.
  asked = [];
  firstPassClean = false;
  let mark11 = v11ws.frames.length;
  v11ws.send({ type: 'user_message', sessionId: v11Session, text: 'check the page index.html', model: 'mock/mock-coder' });
  const dirtyResult = await v11ws.expect(
    (f) => f.type === 'tool_result' && f.sessionId === v11Session && /check_page/.test(f.output || ''),
    { label: 'v11 dirty first pass', timeout: 20000, fromIndex: mark11 },
  );
  assert.equal(asked.length, 1, 'a page that is already broken is checked once, not twice');
  assert.match(dirtyResult.output, /1 problem found/, '…and reported once');
  assert.ok(!/revealed at 1280x800/.test(dirtyResult.output), '…with no second opinion invented for it');
  await v11ws.expect(byType('status', (f) => f.sessionId === v11Session && f.state === 'idle'),
    { label: 'v11 idle after dirty pass', timeout: 20000, fromIndex: mark11 });

  // Rule 4, live: at the maximum wait there is no budget left to spend.
  asked = [];
  firstPassClean = true;
  mark11 = v11ws.frames.length;
  v11ws.send({ type: 'user_message', sessionId: v11Session, text: 'check the page index.html wait 5000', model: 'mock/mock-coder' });
  await v11ws.expect(
    (f) => f.type === 'tool_result' && f.sessionId === v11Session && /check_page/.test(f.output || ''),
    { label: 'v11 max wait', timeout: 25000, fromIndex: mark11 },
  );
  assert.equal(asked.length, 1, 'at the maximum wait the extra frame load is skipped, not squeezed in');
  assert.equal(asked[0].waitMs, 5000);
  await v11ws.expect(byType('status', (f) => f.sessionId === v11Session && f.state === 'idle'),
    { label: 'v11 idle after max wait', timeout: 25000, fromIndex: mark11 });
  v11ws.close();
  log('the pass is skipped when the page is already broken, and when the wait is already at maximum');
}

async function cleanup() {
  state.ws?.close();
  state.ws8?.close();
  state.ws9?.close();
  state.ws10?.close();
  state.ws11?.close();
  if (state.stub) {
    // Keep-alive sockets from the child would stall a plain close().
    state.stub.closeAllConnections?.();
    state.stub.close();
  }
  if (state.authStub) {
    state.authStub.closeAllConnections?.();
    state.authStub.close();
  }
  for (const child of [state.child, ...state.extra]) {
    if (!child || child.exitCode !== null) continue;
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((r) => child.once('exit', r)),
      sleep(2000).then(() => child.kill('SIGKILL')),
    ]);
  }
  if (state.tmp) await fs.rm(state.tmp, { recursive: true, force: true }).catch(() => {});
}

const guard = setTimeout(async () => {
  console.error('\nFAIL: smoke test timed out after 90s');
  await cleanup();
  process.exit(1);
}, 90_000);

console.log('VibeCoderPro smoke test\n');
try {
  await main();
  clearTimeout(guard);
  await cleanup();
  console.log('\nPASS: all smoke checks green');
  process.exit(0);
} catch (err) {
  clearTimeout(guard);
  console.error(`\nFAIL: ${err?.stack || err}`);
  await cleanup();
  process.exit(1);
}
