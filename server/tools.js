// Tool schemas (OpenAI function format), implementations, path safety and diffing.

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';

export const MAX_TOOL_OUTPUT = 4000;
const MAX_READ_LINES = 2000;
const MAX_DIR_ENTRIES = 300;
const BASH_TIMEOUT_MS = 30_000;
const writeLocks = new Map();

/** Return the executable used for the platform's approved shell command. */
export function shellName(platform = process.platform, env = process.env) {
  return env?.HARNESS_SHELL || (platform === 'win32' ? 'powershell.exe' : 'bash');
}

/** Build shell invocation without consulting model-controlled arguments. */
export function shellInvocation(command, platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    return { file: shellName(platform, env), args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command] };
  }
  return { file: shellName(platform, env), args: ['-lc', command] };
}

export function processTreeKillPlan(pid, platform = process.platform) {
  return platform === 'win32'
    ? { file: 'taskkill.exe', args: ['/pid', String(pid), '/T', '/F'] }
    : { signal: 'SIGKILL', processGroup: -Number(pid) };
}

function killProcessTree(child, platform = process.platform) {
  const plan = processTreeKillPlan(child.pid, platform);
  if (platform === 'win32') {
    try { execFile(plan.file, plan.args, () => {}); } catch { child.kill(); }
  } else {
    try { process.kill(plan.processGroup, plan.signal); } catch { child.kill(plan.signal); }
  }
}

export const TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file from the workspace. Returns at most 2000 lines.',
      parameters: {
        type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the workspace root.' },
        offset: { type: 'integer', description: 'Zero-based line offset for pagination.' },
        limit: { type: 'integer', description: 'Maximum lines to return (up to 2000).' },
        charOffset: { type: 'integer', description: 'Character offset for continuing a truncated long line.' },
      },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace one exact occurrence in a UTF-8 workspace file. Include expectedHash from read_file when available.',
      parameters: { type: 'object', properties: {
        path: { type: 'string' }, oldText: { type: 'string' }, newText: { type: 'string' }, expectedHash: { type: 'string' },
      }, required: ['path', 'oldText', 'newText'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List the entries of a directory in the workspace. Directories end with "/".',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Directory path relative to the workspace root. Use "." for the root.' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Recursively search the workspace for a regular expression. Output is capped and works on macOS, Linux, and Windows.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Basic regular expression to search for.' },
          path: { type: 'string', description: 'Optional directory or file to search. Defaults to the workspace root.' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a file in the workspace with the given full content. May require user approval.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to the workspace root.' },
          content: { type: 'string', description: 'Complete new file content.' },
          expectedHash: { type: 'string', description: 'SHA-256 hash from the read used to prepare this write.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'bash',
      description: 'Run a shell command in the workspace root using the platform shell (bash on macOS/Linux, PowerShell on Windows). 30 second timeout. May require user approval.',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string', description: 'Shell command to run.' } },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_page',
      description:
        'Open an HTML page of this project in a real browser and report what is actually broken: console errors, unhandled promise rejections, scripts/stylesheets/images that failed to load, and elements that rendered at 0x0 (a canvas or image with no size draws nothing, and nothing throws). If that comes back clean it also loads the page a second time with no layout at all and then reveals it, which is what a background tab or a hidden panel does. Use it after you create or edit a page.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Path to the HTML page, relative to the workspace root. For example "index.html" or "sketch/index.html".',
          },
          waitMs: {
            type: 'integer',
            description: 'How long to let the page run before inspecting it, in milliseconds. Default 1200, maximum 5000.',
          },
        },
        required: ['path'],
      },
    },
  },
];

export const APPROVAL_TOOLS = new Set(['write_file', 'edit_file', 'bash']);

export function needsApproval(name, approvalMode) {
  return (name === 'bash' || approvalMode === 'ask') && APPROVAL_TOOLS.has(name);
}

export function permissionKind(name) {
  return name === 'write_file' || name === 'edit_file' ? 'write' : 'bash';
}

export function truncate(text, max = MAX_TOOL_OUTPUT) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const marker = `\n… [truncated ${s.length - max} chars]`;
  return s.slice(0, Math.max(0, max - marker.length)) + marker;
}

export function contentHash(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

/* ------------------------------------------------------------------ *
 * Path safety
 * ------------------------------------------------------------------ */

export function resolveInWorkspace(workspace, p) {
  const root = path.resolve(workspace);
  const target = path.resolve(root, String(p ?? '.'));
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path "${p}" escapes the workspace.`);
  }
  return target;
}

async function canonicalContained(workspace, abs) {
  const root = await fs.realpath(path.resolve(workspace));
  // A missing final target may be a dangling symlink. Refuse unresolved links
  // instead of treating their lexical parent as the target.
  let probe = root;
  for (const part of path.relative(root, abs).split(path.sep).filter(Boolean)) {
    probe = path.join(probe, part);
    try {
      const st = await fs.lstat(probe);
      if (st.isSymbolicLink()) {
        try { await fs.realpath(probe); } catch (err) {
          if (err.code === 'ENOENT') throw new Error(`Path "${abs}" uses a dangling symlink.`);
          throw err;
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      break;
    }
  }
  let candidate;
  try {
    candidate = await fs.realpath(abs);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    let cursor = path.dirname(abs);
    while (cursor !== path.dirname(cursor)) {
      try {
        const parent = await fs.realpath(cursor);
        candidate = path.join(parent, path.relative(cursor, abs));
        break;
      } catch (parentErr) {
        if (parentErr.code !== 'ENOENT') throw parentErr;
        cursor = path.dirname(cursor);
      }
    }
    if (!candidate) candidate = abs;
  }
  const rel = path.relative(root, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Path "${abs}" escapes the workspace.`);
  return candidate;
}

async function safePath(workspace, p) {
  const abs = resolveInWorkspace(workspace, p);
  return canonicalContained(workspace, abs);
}

/**
 * The canonical workspace-relative form of a tool path, always with `/`.
 * The approval card and the write's `fileChange` both go through this, so the
 * UI keys "Files touched" on the same string for both and cannot double-count
 * `./index.html` against `index.html` (v8).
 */
export function workspaceRelPath(workspace, p) {
  const abs = resolveInWorkspace(workspace, p);
  const rel = path.relative(path.resolve(workspace), abs);
  return rel ? rel.split(path.sep).join('/') : '.';
}

/* ------------------------------------------------------------------ *
 * Line diff (LCS)
 * ------------------------------------------------------------------ */

function splitLines(text) {
  if (text === '' || text == null) return [];
  return String(text).replace(/\r\n/g, '\n').split('\n');
}

/**
 * @returns {{diff: Array<{op:'add'|'del'|'ctx', ln:number, text:string}>, additions:number, deletions:number}}
 */
export function computeDiff(oldText, newText) {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const diff = [];
  let additions = 0;
  let deletions = 0;

  // Too big for an O(n*m) table — fall back to a whole-file replacement view.
  if (a.length * b.length > 4_000_000) {
    a.forEach((text, i) => diff.push({ op: 'del', ln: i + 1, text }));
    b.forEach((text, i) => diff.push({ op: 'add', ln: i + 1, text }));
    return { diff: capDiff(diff), additions: b.length, deletions: a.length };
  }

  const n = a.length;
  const m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      diff.push({ op: 'ctx', ln: j + 1, text: b[j] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      diff.push({ op: 'del', ln: i + 1, text: a[i] });
      deletions++;
      i++;
    } else {
      diff.push({ op: 'add', ln: j + 1, text: b[j] });
      additions++;
      j++;
    }
  }
  while (i < n) {
    diff.push({ op: 'del', ln: i + 1, text: a[i] });
    deletions++;
    i++;
  }
  while (j < m) {
    diff.push({ op: 'add', ln: j + 1, text: b[j] });
    additions++;
    j++;
  }

  return { diff: capDiff(diff), additions, deletions };
}

function capDiff(diff, max = 600) {
  if (diff.length <= max) return diff;
  const head = diff.slice(0, max);
  head.push({ op: 'ctx', ln: 0, text: `… ${diff.length - max} more lines` });
  return head;
}

/** Build the `permission_request` detail payload for a tool call. */
export async function buildPermissionDetail(name, args, workspace) {
  if (name === 'bash') return { command: String(args?.command ?? '') };

  const relPath = workspaceRelPath(workspace, args?.path);
  const abs = await safePath(workspace, args?.path);
  let existing = '';
  try {
    existing = await fs.readFile(abs, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    existing = '';
  }
  const next = name === 'edit_file'
    ? (() => { const oldText = String(args?.oldText ?? ''); if (!oldText) throw new Error('edit_file oldText must not be empty.'); const i = existing.indexOf(oldText); if (i < 0) throw new Error('Exact text was not found.'); if (existing.indexOf(oldText, i + oldText.length) >= 0) throw new Error('Exact text occurs more than once.'); return existing.slice(0, i) + String(args?.newText ?? '') + existing.slice(i + oldText.length); })()
    : String(args?.content ?? '');
  if (args?.expectedHash && args.expectedHash !== contentHash(existing)) throw new Error('The file changed since the model prepared this edit.');
  const { diff, additions, deletions } = computeDiff(existing, next);
  return { path: relPath, diff, additions, deletions, baseHash: contentHash(existing) };
}

/* ------------------------------------------------------------------ *
 * Implementations
 * ------------------------------------------------------------------ */

async function readFileTool(args, workspace) {
  const abs = await safePath(workspace, args?.path);
  const raw = await fs.readFile(abs, 'utf8');
  const lines = raw.split('\n');
  const offset = Math.max(0, Math.floor(Number(args?.offset) || 0));
  const charOffset = Math.max(0, Math.floor(Number(args?.charOffset) || 0));
  const limit = Math.min(MAX_READ_LINES, Math.max(1, Math.floor(Number(args?.limit) || MAX_READ_LINES)));
  const start = charOffset || lines.slice(0, offset).join('\n').length + (offset ? 1 : 0);
  const selected = raw.slice(start).split('\n');
  const end = Math.min(selected.length, limit);
  const hash = contentHash(raw);
  const baseLine = raw.slice(0, start).split('\n').length - 1;
  const nextLine = baseLine + end < lines.length ? baseLine + end : null;
  const footer = () => `\n\n[file hash: ${hash}; offset: ${offset}; next offset: ${nextLine ?? 'end'}${charOffset ? `; char offset: ${start}` : ''}]`;
  // Reserve room for the character-continuation footer and its numeric offset.
  const budget = Math.max(0, MAX_TOOL_OUTPUT - footer().length - 96);
  let body = selected.slice(0, end).join('\n');
  let nextChar = null;
  if (body.length > budget) {
    body = body.slice(0, Math.max(0, budget));
    nextChar = start + body.length;
  }
  const suffix = nextChar == null ? footer() : `\n\n[file hash: ${hash}; char offset: ${nextChar}; next char offset: ${nextChar}]`;
  return body + suffix;
}

async function listDirTool(args, workspace) {
  const abs = await safePath(workspace, args?.path ?? '.');
  const entries = await fs.readdir(abs, { withFileTypes: true });
  const names = entries
    .filter((e) => e.name !== '.git' && e.name !== 'node_modules')
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    .sort((x, y) => x.localeCompare(y));
  if (!names.length) return '(empty directory)';
  const shown = names.slice(0, MAX_DIR_ENTRIES);
  const extra = names.length - shown.length;
  return shown.join('\n') + (extra > 0 ? `\n… [${extra} more entries]` : '');
}

export async function searchWorkspace(pattern, workspace, relativePath = '.', signal) {
  let regex;
  try { regex = new RegExp(String(pattern)); }
  catch (err) { return `Invalid regular expression: ${err.message}`; }
  const root = await safePath(workspace, relativePath);
  const results = [];
  let files = 0;
  let bytes = 0;
  const MAX_FILES = 1000;
  const MAX_BYTES = 8 * 1024 * 1024;
  async function walk(dir) {
    if (signal?.aborted) return;
    if (files >= MAX_FILES || bytes >= MAX_BYTES || results.join('\n').length >= MAX_TOOL_OUTPUT) return;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (signal?.aborted || files >= MAX_FILES || bytes >= MAX_BYTES) return;
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const target = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue; // never follow links, including links inside the workspace
      if (entry.isDirectory()) { await walk(target); continue; }
      if (!entry.isFile()) continue;
      files++;
      let data;
      try { data = await fs.readFile(target); } catch { continue; }
      bytes += data.length;
      if (data.includes(0)) continue;
      const text = data.toString('utf8');
      const rel = path.relative(workspace, target) || entry.name;
      for (const [index, line] of text.split(/\r?\n/).entries()) {
        regex.lastIndex = 0;
        if (regex.test(line)) results.push(`${rel}:${index + 1}:${line}`);
        if (results.join('\n').length >= MAX_TOOL_OUTPUT) return;
      }
    }
  }
  await walk(root);
  if (signal?.aborted) return 'Search cancelled.';
  return results.length ? truncate(results.join('\n')) : 'No matches.';
}

async function grepTool(args, workspace, signal, platform = process.platform) {
  const dir = await safePath(workspace, args?.path ?? '.');
  const pattern = String(args?.pattern ?? '');
  if (!pattern) return Promise.resolve('No pattern provided.');
  if (platform === 'win32') return searchWorkspace(pattern, workspace, args?.path ?? '.', signal);
  return new Promise((resolve) => {
    execFile(
      'grep',
      ['-rn', '-I', '--color=never', '--exclude-dir=node_modules', '--exclude-dir=.git', '--', pattern, dir],
      { cwd: workspace, maxBuffer: 4 * 1024 * 1024, timeout: 15_000, signal },
      (err, stdout, stderr) => {
        if (stdout) {
          const rel = stdout.split('\n').map((l) => l.replace(`${workspace}/`, '')).join('\n');
          return resolve(truncate(rel));
        }
        if (err && err.code === 1) return resolve('No matches.');
        if (err) return resolve(truncate(`grep failed: ${stderr || err.message}`));
        return resolve('No matches.');
      },
    );
  });
}

/**
 * Writes and reports WHAT changed. The line counts are computed exactly the way
 * the approval diff is — from the file as it was a moment before the write — so
 * "Files touched" and the sidebar diff stay right in auto-approve mode too,
 * where no approval card was produced (v8, bug 1).
 *
 * @returns {Promise<{output:string, fileChange:{path:string, additions:number, deletions:number,diff:Array}}>}
 */
async function writeFileTool(args, workspace) {
  const rel = workspaceRelPath(workspace, args?.path);
  const abs = await safePath(workspace, args?.path);
  const content = String(args?.content ?? '');

  return withToolPathLock(abs, async () => {
    let existing = '';
    try { existing = await fs.readFile(abs, 'utf8'); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    const { diff, additions, deletions } = computeDiff(existing, content);
    if (args?.expectedHash && contentHash(existing) !== args.expectedHash) throw new Error(`Conflict: ${rel} changed since it was read (expected ${args.expectedHash}, found ${contentHash(existing)}).`);
    await atomicWrite(abs, content, workspace);
    return { output: `Wrote ${content.split('\n').length} lines to ${rel}`, fileChange: { path: rel, additions, deletions, diff, resultingHash: contentHash(content) } };
  });
}

export async function withToolPathLock(abs, fn) {
  const prior = writeLocks.get(abs) || Promise.resolve();
  const current = prior.catch(() => {}).then(fn);
  writeLocks.set(abs, current);
  try { return await current; } finally { if (writeLocks.get(abs) === current) writeLocks.delete(abs); }
}

async function atomicWrite(abs, content, workspace) {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await canonicalContained(workspace, path.dirname(abs));
  let mode = 0o600;
  try { mode = (await fs.stat(abs)).mode & 0o777; } catch (err) { if (err.code !== 'ENOENT') throw err; }
  const tmp = `${abs}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    await fs.writeFile(tmp, content, { encoding: 'utf8', mode });
    await fs.chmod(tmp, mode);
    await canonicalContained(workspace, abs);
    await fs.rename(tmp, abs);
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

async function editFileTool(args, workspace) {
  const rel = workspaceRelPath(workspace, args?.path);
  const abs = await safePath(workspace, args?.path);
  const oldText = String(args?.oldText ?? '');
  if (!oldText) throw new Error('edit_file oldText must not be empty.');
  return withToolPathLock(abs, async () => {
    const existing = await fs.readFile(abs, 'utf8');
    const hash = contentHash(existing);
    if (args?.expectedHash && args.expectedHash !== hash) throw new Error(`Conflict: ${rel} changed since it was read (expected ${args.expectedHash}, found ${hash}).`);
    const at = existing.indexOf(oldText);
    if (at < 0) throw new Error(`Exact text was not found in ${rel}.`);
    if (existing.indexOf(oldText, at + oldText.length) >= 0) throw new Error(`Exact text occurs more than once in ${rel}; provide a more specific match.`);
    const content = existing.slice(0, at) + String(args?.newText ?? '') + existing.slice(at + oldText.length);
    await atomicWrite(abs, content, workspace);
    const d = computeDiff(existing, content);
    return { output: `Edited ${rel}`, fileChange: { path: rel, additions: d.additions, deletions: d.deletions, diff: d.diff, resultingHash: contentHash(content) } };
  });
}

function bashTool(args, workspace, signal) {
  const command = String(args?.command ?? '');
  if (!command.trim()) return Promise.resolve('No command provided.');
  if (signal?.aborted) return Promise.resolve({ output: 'Command cancelled before it started.', exitCode: null, cancelled: true });
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.HARNESS_AUTH_TOKEN;
    delete env.OPENAI_API_KEY;
    delete env.OPENROUTER_API_KEY;
    delete env.VIBECODERPRO_MANAGED_TOKEN;
    const invocation = shellInvocation(command);
    const child = spawn(invocation.file, invocation.args, { cwd: workspace, detached: process.platform !== 'win32', env });
    let out = '';
    let outputTruncated = false;
    let killedByTimeout = false;
    const timer = setTimeout(() => {
      killedByTimeout = true;
      killProcessTree(child);
    }, BASH_TIMEOUT_MS);
    const onAbort = () => killProcessTree(child);
    signal?.addEventListener?.('abort', onAbort, { once: true });

    const collect = (d) => { if (out.length < MAX_TOOL_OUTPUT) out += d.toString().slice(0, MAX_TOOL_OUTPUT - out.length); else outputTruncated = true; };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (err) => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve({ output: `Failed to run command: ${err.message}`, exitCode: null, spawnError: true });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      const cancelled = !!signal?.aborted;
      const suffix = killedByTimeout ? '\n[timed out after 30s]' : cancelled ? '\n[cancelled]' : `\n[exit code ${code}]`;
      const tail = (outputTruncated ? '\n[output truncated]' : '') + suffix;
      const room = Math.max(0, MAX_TOOL_OUTPUT - tail.length);
      resolve({ output: (out || '(no output)').slice(0, room) + tail, exitCode: code, timedOut: killedByTimeout, cancelled });
    });
  });
}

/* ------------------------------------------------------------------ *
 * v10 — check_page. The agent built a page; this is how it finds out
 * whether the page actually works. There is no headless browser here
 * (deps are express + ws), so the browser already rendering the preview
 * IS the test harness: the server asks a connected client to load the
 * page offscreen and report back. Everything below is the pure part —
 * argument shaping and turning a report into a sentence a small model
 * can act on. The WS round-trip lives in server/index.js.
 * ------------------------------------------------------------------ */

export const PAGE_CHECK_DEFAULT_WAIT = 1200;
export const PAGE_CHECK_MAX_WAIT = 5000;
/** How long past the page's own wait we allow before giving up on the client. */
export const PAGE_CHECK_GRACE_MS = 8000;
export const PAGE_CHECK_NO_CLIENT =
  'No browser is connected, so this page could not be checked. Open VibeCoderPro in a browser to enable page checks.';

/* ------------------------------------------------------------------ *
 * v11 — the layout-resilience pass.
 *
 * v10 pre-sizes its check frame to 1280x800, so the failure that began
 * this whole thread is invisible to it: a page loaded WITHOUT layout (a
 * background tab, a collapsed panel, a route revealed later) measures
 * its container as 0x0, wires a canvas to that, and never recovers —
 * the later resize() calls drawImage with a zero-wide source and throws
 * InvalidStateError, wedging the app for good.
 *
 * So: after the sized check comes back clean, load the same page once
 * more in a frame with NO layout, reveal it at 1280x800, and measure
 * again. The rules below are what keep the result honest.
 * ------------------------------------------------------------------ */

/** The reveal window (400ms settle) plus headroom for the extra frame load. */
export const PAGE_CHECK_REVEAL_MS = 1600;
/** The size the second pass reveals the frame at — named once, reported everywhere. */
export const REVEAL_W = 1280;
export const REVEAL_H = 800;

/** Everything a report counts as broken. Empty containers are a hint, not a bug. */
export function countProblems(report) {
  const r = report && typeof report === 'object' ? report : {};
  const n = (k) => (Array.isArray(r[k]) ? r[k].length : 0);
  return n('consoleErrors') + n('pageErrors') + n('rejections') + n('failedResources')
    + n('zeroSized') + n('lateLayout') + n('revealErrors');
}

/**
 * Whether the second pass is worth running at all.
 *
 * - A first pass that already found something is NOT run again: the same
 *   canvas reported twice under two different names teaches nobody anything.
 * - A first pass that measured nothing (no viewport) has no clean result to
 *   build on, so there is nothing to be resilient about yet.
 * - The extra frame load has to fit the timeout the agent loop is already
 *   counting down, which is why `remainingMs` is a parameter and why a check
 *   already asking for the maximum wait skips the pass entirely.
 */
export function shouldRunResiliencePass(report, waitMs, remainingMs) {
  if (!report || typeof report !== 'object' || report.error) return false;
  if (Number(waitMs) >= PAGE_CHECK_MAX_WAIT) return false;
  if (countProblems(report) > 0) return false;
  const c = report.counts;
  if (!c || !(Number(c.viewportW) > 0) || !(Number(c.viewportH) > 0)) return false;
  return Number(remainingMs) >= Number(waitMs) + PAGE_CHECK_REVEAL_MS;
}

function addNote(report, sentence) {
  report.note = report.note ? `${report.note} ${sentence}` : sentence;
  return report;
}

/**
 * Fold the second pass into the first pass's report. `lateLayout` is kept
 * apart from `zeroSized` on purpose: an element that is 0x0 at full size was
 * never sized at all, while an element that is 0x0 only after a late reveal
 * sized itself once, against a container that had not been laid out yet.
 * Different cause, different fix, different sentence.
 */
export function mergeResiliencePass(report, reveal) {
  const out = report && typeof report === 'object' ? report : {};
  const r = reveal && typeof reveal === 'object' ? reveal : null;
  const measured = r && !r.error && r.revealed
    && r.counts && Number(r.counts.viewportW) > 0 && Number(r.counts.viewportH) > 0;
  if (!measured) {
    const why = r && r.error ? ` (${r.error})` : '';
    return addNote(out, `The layout-resilience pass did not complete${why}, so this page was only checked at ${REVEAL_W}x${REVEAL_H}.`);
  }
  out.lateLayoutChecked = true;
  out.lateLayout = Array.isArray(r.zeroSized) ? r.zeroSized : [];
  out.revealErrors = Array.isArray(r.revealErrors) ? r.revealErrors : [];
  return out;
}

export function normalizeWait(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return PAGE_CHECK_DEFAULT_WAIT;
  return Math.min(PAGE_CHECK_MAX_WAIT, Math.max(0, Math.round(n)));
}

function elDesc(e) {
  const tag = String((e && e.tag) || 'element').toLowerCase();
  let s = `<${tag}`;
  if (e && e.id) s += ` id="${e.id}"`;
  else if (e && e.cls) s += ` class="${String(e.cls).split(/\s+/).slice(0, 2).join(' ')}"`;
  return `${s}>`;
}

function size(w, h) {
  return `${Math.round(Number(w) || 0)}x${Math.round(Number(h) || 0)}`;
}

function problemLines(list, render, cap = 8) {
  const rows = list.slice(0, cap).map((x) => `- ${render(x)}`);
  if (list.length > cap) rows.push(`- …and ${list.length - cap} more.`);
  return rows;
}

function where(p) {
  if (!p || !p.source) return '';
  let src = String(p.source);
  try {
    src = new URL(src).pathname;
  } catch {
    /* already relative */
  }
  if (!src) return '';
  return ` (${src}${p.line ? `:${p.line}${p.column ? `:${p.column}` : ''}` : ''})`;
}

/**
 * The tool result. It has to read well to a small model: the headline says how
 * many problems there are, then each category names the element and the fix it
 * implies. "canvas 0x0 inside a 1280x669 parent" is the whole point — that one
 * sentence is what turns a silent failure into something to go and fix.
 */
export function formatPageReport(rel, report) {
  const r = report && typeof report === 'object' ? report : {};
  if (r.error) return `check_page ${rel}: ${r.error}`;

  const consoleErrors = Array.isArray(r.consoleErrors) ? r.consoleErrors : [];
  const pageErrors = Array.isArray(r.pageErrors) ? r.pageErrors : [];
  const rejections = Array.isArray(r.rejections) ? r.rejections : [];
  const failed = Array.isArray(r.failedResources) ? r.failedResources : [];
  const zero = Array.isArray(r.zeroSized) ? r.zeroSized : [];
  const empty = Array.isArray(r.emptyContainers) ? r.emptyContainers : [];
  // v11 — the second pass's findings, counted but never merged into zeroSized.
  const late = Array.isArray(r.lateLayout) ? r.lateLayout : [];
  const revealErrors = Array.isArray(r.revealErrors) ? r.revealErrors : [];
  const total = countProblems({ consoleErrors, pageErrors, rejections, failedResources: failed, zeroSized: zero, lateLayout: late, revealErrors });

  const head = total === 0
    ? `check_page ${rel}: no problems found.`
    : `check_page ${rel}: ${total} problem${total === 1 ? '' : 's'} found.`;
  const out = [head];

  if (r.url) out.push(`URL: ${r.url}`);
  if (r.title) out.push(`Title: ${r.title}`);
  const c = r.counts && typeof r.counts === 'object' ? r.counts : null;
  if (c) {
    out.push(
      `Rendered: ${c.elements || 0} elements, ${c.scripts || 0} script(s), ${c.stylesheets || 0} stylesheet(s), ` +
        `viewport ${size(c.viewportW, c.viewportH)}, body ${c.bodyText ? 'has' : 'has NO'} visible text.`,
    );
  }

  if (pageErrors.length) {
    out.push('', `Uncaught errors (${pageErrors.length}):`, ...problemLines(pageErrors, (p) => `${p.message}${where(p)}`));
  }
  if (rejections.length) {
    out.push('', `Unhandled promise rejections (${rejections.length}):`, ...problemLines(rejections, (p) => p.message));
  }
  if (consoleErrors.length) {
    out.push('', `console.error calls (${consoleErrors.length}):`, ...problemLines(consoleErrors, (p) => p.message));
  }
  if (failed.length) {
    out.push(
      '',
      `Resources that failed to load (${failed.length}):`,
      ...problemLines(failed, (f) => `${f.url}${f.tag ? ` (<${f.tag}>)` : ''} did not load — check the path and the file name.`),
    );
  }
  if (zero.length) {
    out.push(
      '',
      `Elements that draw nothing (${zero.length}) — present in the markup, invisible on screen:`,
      ...problemLines(zero, (z) => {
        const parent = z.parent
          ? ` inside ${elDesc(z.parent)} which is ${size(z.parent.w, z.parent.h)}`
          : '';
        // A canvas laid out at full size whose buffer is 0 is the nastiest of
        // these: it measures perfectly and paints nothing.
        if (z.buffer && z.w > 0 && z.h > 0) {
          return `${elDesc(z)} is laid out at ${size(z.w, z.h)} but its drawing buffer is ${size(z.natW, z.natH)}${parent}.`;
        }
        const intrinsic = z.natW != null && z.natH != null ? `, intrinsic size ${size(z.natW, z.natH)}` : '';
        return `${elDesc(z)} is ${size(z.w, z.h)}${intrinsic}${parent}.`;
      }),
    );
    out.push('A canvas only paints inside its width/height, so a zero size in a parent that HAS size means the size was never applied — set canvas.width/height from the parent after layout, and again on resize.');
  }
  /* v11 — a category of its own. Everything above was measured at full size;
     everything here survived that and still broke when the page was loaded
     without layout first, which is what a background tab does to it. */
  if (late.length || revealErrors.length) {
    out.push(
      '',
      `Breaks when the page loads without layout (${late.length + revealErrors.length}) — the page was loaded in a zero-size frame, ` +
        `then revealed at ${REVEAL_W}x${REVEAL_H}:`,
    );
    if (late.length) {
      out.push(...problemLines(late, (z) => {
        const parent = z.parent ? ` inside ${elDesc(z.parent)} which is ${size(z.parent.w, z.parent.h)}` : '';
        if (z.buffer && z.w > 0 && z.h > 0) {
          return `${elDesc(z)} is laid out at ${size(z.w, z.h)} but its drawing buffer is still ${size(z.natW, z.natH)} after being revealed at ${REVEAL_W}x${REVEAL_H}${parent} — it measured its container before layout and never recovered.`;
        }
        return `${elDesc(z)} stays ${size(z.w, z.h)} after being revealed at ${REVEAL_W}x${REVEAL_H}${parent} — it measured its container before layout and never recovered.`;
      }));
    }
    if (revealErrors.length) {
      // The actionable clue. `InvalidStateError` out of drawImage names both
      // the call and the reason the page never recovered on its own.
      out.push(...problemLines(revealErrors, (p) => {
        const when = p.phase === 'load' ? 'while the page was loading with no layout' : `while the page was being revealed at ${REVEAL_W}x${REVEAL_H}`;
        return `Thrown ${when}: ${p.message}${where(p)}`;
      }));
    }
    out.push(`Size it on the first resize/requestAnimationFrame after becoming visible, and guard drawImage against a zero-size source.`);
  }
  if (empty.length) {
    out.push(
      '',
      // Not counted as a problem: an unfilled list is normal on a fresh app.
      `For information — containers that rendered nothing (${empty.length}). Normal if there is no data yet; a bug only if something should have filled them:`,
      ...problemLines(empty, (e) => `${elDesc(e)} is ${size(e.w, e.h)} with no children and no text.`, 6),
    );
  }

  if (total === 0) {
    out.push('', 'No console errors, uncaught errors, unhandled rejections, failed resource loads or zero-sized elements.');
    if (r.lateLayoutChecked) {
      out.push(`It also survives loading without layout: revealed at ${REVEAL_W}x${REVEAL_H} from a zero-size frame, every element sized itself and nothing threw.`);
    }
  }
  if (r.note) out.push('', r.note);
  return out.join('\n');
}

/**
 * @returns {Promise<{output: string, isError: boolean, fileChange?: {path:string, additions:number, deletions:number}}>}
 */
export async function executeTool(name, args, { workspace, signal, checkPage, expectedHash } = {}) {
  try {
    if (expectedHash && (name === 'write_file' || name === 'edit_file')) {
      if (args?.expectedHash && args.expectedHash !== expectedHash) {
        return { output: 'Conflict: approval snapshot does not match the requested edit.', isError: true };
      }
      args = { ...(args || {}), expectedHash };
    }
    let output;
    let fileChange = null;
    switch (name) {
      case 'read_file': output = await readFileTool(args, workspace); break;
      case 'list_dir': output = await listDirTool(args, workspace); break;
      case 'grep': output = await grepTool(args, workspace, signal); break;
      case 'write_file': {
        const written = await writeFileTool(args, workspace);
        output = written.output;
        fileChange = written.fileChange;
        break;
      }
      case 'edit_file': {
        const edited = await editFileTool(args, workspace);
        output = edited.output;
        fileChange = edited.fileChange;
        break;
      }
      case 'bash': {
        const ran = await bashTool(args, workspace, signal);
        output = ran.output;
        if (ran.spawnError || ran.timedOut || ran.cancelled || (ran.exitCode != null && ran.exitCode !== 0)) {
          const result = { output: truncate(output), isError: true, shell: ran };
          return result;
        }
        break;
      }
      case 'check_page': {
        // Workspace-jail the path here too, so a check can never point the
        // browser at something outside the project the turn belongs to.
        const rel = workspaceRelPath(workspace, args?.path);
        await safePath(workspace, args?.path);
        if (!checkPage) return { output: PAGE_CHECK_NO_CLIENT, isError: true };
        const report = await checkPage({ path: rel, waitMs: normalizeWait(args?.waitMs), signal });
        return { output: truncate(formatPageReport(rel, report)), isError: !!(report && report.error) };
      }
      default: return { output: `Unknown tool "${name}".`, isError: true };
    }
    const result = { output: truncate(output), isError: false };
    if (fileChange) result.fileChange = fileChange;
    return result;
  } catch (err) {
    return { output: truncate(`Error: ${err.message}`), isError: true };
  }
}
