import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveInWorkspace, contentHash, withToolPathLock } from './tools.js';

const ID_RE = /^[a-f0-9-]{16,80}$/;

async function contained(workspace, abs) {
  const root = await fs.realpath(path.resolve(workspace));
  let probe = root;
  for (const part of path.relative(root, abs).split(path.sep).filter(Boolean)) {
    probe = path.join(probe, part);
    try {
      const st = await fs.lstat(probe);
      if (st.isSymbolicLink()) {
        try { await fs.realpath(probe); } catch (err) {
          if (err.code === 'ENOENT') throw new Error(`Path uses a dangling symlink: ${path.relative(root, abs)}`);
          throw err;
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      break;
    }
  }
  let canonical;
  try { canonical = await fs.realpath(abs); }
  catch (err) {
    if (err.code !== 'ENOENT') throw err;
    let parent = path.dirname(abs);
    while (true) {
      try { canonical = path.join(await fs.realpath(parent), path.relative(parent, abs)); break; }
      catch (e) { if (e.code !== 'ENOENT' || parent === path.dirname(parent)) throw e; parent = path.dirname(parent); }
    }
  }
  const rel = path.relative(root, canonical);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Path escapes the workspace: ${abs}`);
  return canonical;
}

function recordPath(dataDir, id) {
  if (!ID_RE.test(id)) throw new Error('Invalid recovery checkpoint id.');
  return path.join(path.resolve(dataDir), 'recovery', `${id}.json`);
}

async function saveRecord(file, record) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(5).toString('hex')}`;
  try {
    await fs.writeFile(tmp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
    await fs.chmod(tmp, 0o600);
    await fs.rename(tmp, file);
  } finally { await fs.rm(tmp, { force: true }).catch(() => {}); }
}

export async function captureCheckpoint({ sessionId, turnId, workspace, path: targetPath, expectedHash, dataDir, data }) {
  const abs = await contained(workspace, resolveInWorkspace(workspace, targetPath));
  let exists = true; let content = ''; let mode = null;
  try {
    const stat = await fs.stat(abs); mode = stat.mode & 0o777; content = await fs.readFile(abs, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    exists = false;
  }
  const originalHash = contentHash(content);
  if (expectedHash != null && expectedHash !== originalHash) throw new Error('Recovery checkpoint refused: file changed before capture.');
  const id = crypto.randomUUID();
  const workspaceRoot = await fs.realpath(path.resolve(workspace));
  const record = { id, sessionId: String(sessionId ?? ''), turnId: String(turnId ?? ''), workspaceRoot, path: path.relative(workspaceRoot, abs).split(path.sep).join('/'), exists, content, mode, originalHash, resultingHash: null, finished: false, restored: false, data: data ?? null, createdAt: Date.now() };
  await saveRecord(recordPath(dataDir, id), record);
  return { id, path: record.path, originalHash: record.originalHash };
}

export async function finishCheckpoint({ id, dataDir, workspace, sessionId, expectedResultHash }) {
  const file = recordPath(dataDir, id); const record = JSON.parse(await fs.readFile(file, 'utf8'));
  if (sessionId != null && String(sessionId) !== record.sessionId) throw new Error('Recovery checkpoint session mismatch.');
  if ((await fs.realpath(path.resolve(workspace))) !== record.workspaceRoot) throw new Error('Recovery checkpoint workspace mismatch.');
  const abs = await contained(workspace, resolveInWorkspace(workspace, record.path));
  if (expectedResultHash != null) {
    if (!/^[a-f0-9]{64}$/.test(expectedResultHash)) throw new Error('Invalid recovery result hash.');
    record.resultingHash = expectedResultHash;
  } else {
    try { record.resultingHash = contentHash(await fs.readFile(abs, 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT') throw err; record.resultingHash = contentHash(''); }
  }
  record.finished = true;
  await saveRecord(file, record);
  return { id: record.id, path: record.path, resultingHash: record.resultingHash };
}

async function restoreCheckpointUnsafe({ id, dataDir, workspace, sessionId }) {
  const file = recordPath(dataDir, id); const record = JSON.parse(await fs.readFile(file, 'utf8'));
  if (sessionId != null && String(sessionId) !== record.sessionId) throw new Error('Recovery checkpoint session mismatch.');
  if (!record.finished) throw new Error('Recovery checkpoint is not finished.');
  if (record.restored) throw new Error('Recovery checkpoint was already restored.');
  if ((await fs.realpath(path.resolve(workspace))) !== record.workspaceRoot) throw new Error('Recovery checkpoint workspace mismatch.');
  const abs = await contained(workspace, resolveInWorkspace(workspace, record.path));
  let current = null;
  try { current = contentHash(await fs.readFile(abs, 'utf8')); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (current !== record.resultingHash) throw new Error('Recovery restore refused: file changed since the checkpoint write.');
  if (!record.exists) await fs.rm(abs, { force: true });
  else {
    const tmp = `${abs}.restore-${process.pid}-${crypto.randomBytes(5).toString('hex')}`;
    await fs.writeFile(tmp, record.content, { encoding: 'utf8', mode: record.mode ?? 0o600 });
    await fs.rename(tmp, abs);
    if (record.mode != null) await fs.chmod(abs, record.mode);
  }
  record.restored = true;
  await saveRecord(file, record);
  return { id: record.id, path: record.path, restored: true };
}

export async function restoreCheckpoint(options) {
  const record = JSON.parse(await fs.readFile(recordPath(options.dataDir, options.id), 'utf8'));
  const abs = resolveInWorkspace(options.workspace, record.path);
  let lockPath = abs;
  try { lockPath = await fs.realpath(abs); } catch { /* new-file restore: lexical parent is canonicalized during restore */ }
  return withToolPathLock(lockPath, () => restoreCheckpointUnsafe(options));
}

export async function listCheckpoints({ dataDir, workspace, sessionId }) {
  const dir = path.join(path.resolve(dataDir), 'recovery');
  let files = [];
  try { files = await fs.readdir(dir); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  const root = await fs.realpath(path.resolve(workspace));
  const out = [];
  for (const name of files.filter((f) => f.endsWith('.json'))) {
    try {
      const record = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
      if (record.sessionId !== String(sessionId) || record.workspaceRoot !== root || !record.finished) continue;
      out.push({ id: record.id, path: record.path, createdAt: record.createdAt, restored: !!record.restored });
    } catch { /* Ignore incomplete records. */ }
  }
  return out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 100);
}
