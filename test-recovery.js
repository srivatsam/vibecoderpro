import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { captureCheckpoint, finishCheckpoint, restoreCheckpoint } from './server/recovery.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-recovery-'));
const workspace = path.join(root, 'workspace'); const dataDir = path.join(root, 'data');
await fs.mkdir(workspace);
try {
  const file = path.join(workspace, 'script.sh');
  await fs.writeFile(file, 'before', { mode: 0o755 });
  const cp = await captureCheckpoint({ sessionId: 's', turnId: 't', workspace, path: 'script.sh', dataDir });
  await fs.writeFile(file, 'after');
  await finishCheckpoint({ id: cp.id, dataDir, workspace });
  await restoreCheckpoint({ id: cp.id, dataDir, workspace });
  assert.equal(await fs.readFile(file, 'utf8'), 'before');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o755);
  const twice = await captureCheckpoint({ sessionId: 's', turnId: 't-lock', workspace, path: 'script.sh', dataDir });
  await fs.writeFile(file, 'lock-write'); await finishCheckpoint({ id: twice.id, dataDir, workspace });
  const restores = await Promise.allSettled([
    restoreCheckpoint({ id: twice.id, dataDir, workspace }),
    restoreCheckpoint({ id: twice.id, dataDir, workspace }),
  ]);
  assert.equal(restores.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(restores.filter((x) => x.status === 'rejected').length, 1);

  const fresh = await captureCheckpoint({ sessionId: 's', turnId: 't2', workspace, path: 'new.txt', dataDir });
  await fs.writeFile(path.join(workspace, 'new.txt'), 'created');
  await finishCheckpoint({ id: fresh.id, dataDir, workspace });
  await restoreCheckpoint({ id: fresh.id, dataDir, workspace });
  await assert.rejects(fs.access(path.join(workspace, 'new.txt')));

  const conflict = await captureCheckpoint({ sessionId: 's', turnId: 't3', workspace, path: 'script.sh', dataDir });
  await fs.writeFile(file, 'changed'); await finishCheckpoint({ id: conflict.id, dataDir, workspace });
  await fs.writeFile(file, 'intervening');
  await assert.rejects(() => restoreCheckpoint({ id: conflict.id, dataDir, workspace }), /changed since/);

  const supplied = await captureCheckpoint({ sessionId: 's', turnId: 't5', workspace, path: 'script.sh', dataDir });
  await fs.writeFile(file, 'tool-result');
  const suppliedHash = (await import('node:crypto')).createHash('sha256').update('tool-result').digest('hex');
  await finishCheckpoint({ id: supplied.id, dataDir, workspace, expectedResultHash: suppliedHash });
  await fs.writeFile(file, 'later-write');
  await assert.rejects(() => restoreCheckpoint({ id: supplied.id, dataDir, workspace }), /changed since/);

  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-recovery-out-'));
  await fs.writeFile(path.join(outside, 'secret'), 'x'); await fs.symlink(path.join(outside, 'secret'), path.join(workspace, 'link'));
  await assert.rejects(() => captureCheckpoint({ sessionId: 's', turnId: 't4', workspace, path: 'link', dataDir }));
  await fs.rm(outside, { recursive: true, force: true });
  console.log('recovery tests passed');
} finally { await fs.rm(root, { recursive: true, force: true }); }
