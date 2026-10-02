import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionStore } from './server/sessions.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-persistence-'));
try {
  const store = new SessionStore(root);
  const session = { id: 's_concurrent', title: 'first', updatedAt: 1, messages: [], history: [] };
  await Promise.all(Array.from({ length: 30 }, (_, i) => {
    session.title = `title-${i}`;
    return store.save(session);
  }));
  const persisted = JSON.parse(await fs.readFile(path.join(root, 'sessions', `${session.id}.json`), 'utf8'));
  assert.match(persisted.title, /^title-/);
  assert.equal(fsSync.statSync(path.join(root, 'sessions', `${session.id}.json`)).mode & 0o777, 0o600);

  session.title = 'before-delete';
  const pending = store.save(session);
  await store.remove(session.id);
  await pending.catch(() => {});
  await assert.rejects(() => store.save(session), /deleted/);
  await assert.rejects(() => fs.access(path.join(root, 'sessions', `${session.id}.json`)));

  const configDir = path.join(root, 'config-fixture');
  await fs.mkdir(configDir);
  process.env.HARNESS_CONFIG_PATH = path.join(configDir, 'config.json');
  process.env.HARNESS_DATA_DIR = path.join(configDir, '.data');
  const config = await import(`./server/config.js?test=${Date.now()}`);
  config.loadConfig(configDir);
  assert.equal(fsSync.statSync(process.env.HARNESS_CONFIG_PATH).mode & 0o777, 0o600);
  fsSync.chmodSync(process.env.HARNESS_CONFIG_PATH, 0o644);
  config.saveConfig();
  assert.equal(fsSync.statSync(process.env.HARNESS_CONFIG_PATH).mode & 0o777, 0o600);

  fsSync.writeFileSync(process.env.HARNESS_CONFIG_PATH, JSON.stringify({
    fallbackChain: ['openrouter/qwen/qwen3-coder', 'ollama/qwen2.5-coder:14b'],
    routingVersion: 1,
  }));
  const migrated = config.loadConfig(configDir);
  assert.deepEqual(migrated.fallbackChain, ['openrouter/qwen/qwen3-coder']);
  assert.equal(migrated.routingVersion, 2);

  fsSync.writeFileSync(process.env.HARNESS_CONFIG_PATH, '{broken');
  assert.throws(() => config.loadConfig(configDir), /Could not read config/);
  assert.equal(fsSync.readFileSync(process.env.HARNESS_CONFIG_PATH, 'utf8'), '{broken');
  console.log('persistence checks passed');
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
