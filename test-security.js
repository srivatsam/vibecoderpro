// Security boundary integration checks. Uses a real isolated server and no browser.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-security-'));
const workspace = path.join(root, 'workspace');
const data = path.join(root, 'data');
const configPath = path.join(root, 'config.json');
const token = 'security-test-token-0123456789';
const desktopCapability = 'desktop-capability-test';
const port = await freePort();
const previewPort = await freePort();
await fs.mkdir(path.join(workspace, '.git'), { recursive: true });
await fs.writeFile(path.join(workspace, 'index.html'), '<!doctype html><title>ok</title>');
await fs.writeFile(path.join(workspace, '.env'), 'SECRET=should-not-serve');
await fs.writeFile(path.join(workspace, 'config.json'), '{"private":true}');
await fs.writeFile(path.join(workspace, '.git', 'config'), '[core]\nsecret=true');
const outside = path.join(root, 'outside.txt');
await fs.writeFile(outside, 'outside');
await fs.symlink(outside, path.join(workspace, 'alias.txt'));
await fs.writeFile(configPath, JSON.stringify({
  projects: [{ id: 'p_test', name: 'test', path: workspace, addedAt: Date.now() }],
  activeProject: 'p_test',
  fallbackChain: ['mock/mock-coder'],
  approvalMode: 'ask',
  onboarded: true,
}));

const child = spawn(process.execPath, ['server/index.js'], {
  cwd: process.cwd(),
  env: { ...process.env, PORT: String(port), PREVIEW_PORT: String(previewPort), HOST: '127.0.0.1',
    HARNESS_REQUIRE_PROJECT_TRUST: '1', HARNESS_AUTH_TOKEN: token, HARNESS_PROJECT_CAPABILITY: desktopCapability, HARNESS_CONFIG_PATH: configPath, HARNESS_DATA_DIR: data,
    OPENROUTER_API_KEY: '', OLLAMA_URL: 'http://127.0.0.1:1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stdout.on('data', (b) => { output += b.toString(); });
child.stderr.on('data', (b) => { output += b.toString(); });

try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/api/health`)).ok);
  const studio = `http://127.0.0.1:${port}`;
  const preview = `http://127.0.0.1:${previewPort}`;
  const auth = { authorization: `Bearer ${token}` };

  assert.equal((await fetch(`${studio}/api/file?path=index.html`)).status, 401, 'file API must require auth');
  assert.equal((await fetch(`${studio}/API/file?path=index.html`)).status, 401, 'case variant file API must require auth');
  assert.equal((await fetch(`${studio}/Api/models`)).status, 401, 'case variant model API must require auth');
  assert.equal((await fetch(`${studio}/api/file?path=index.html`, { headers: auth })).status, 200);
  assert.equal((await requestRaw(port, '/api/health', { host: `127.0.0.1:${port + 1}` })).statusCode, 403, 'host mismatch');
  assert.equal((await fetch(`${studio}/api/auth`, { headers: { 'sec-fetch-site': 'same-origin' } })).status, 200);
  assert.equal((await fetch(`${studio}/api/auth`, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);

  await expectWs(`${studio.replace('http', 'ws')}/ws`, { origin: 'https://evil.example', protocols: ['harness', token] }, false);
  await expectWs(`${studio.replace('http', 'ws')}/ws`, { origin: `http://127.0.0.1:${port}` }, false);
  await expectWs(`${studio.replace('http', 'ws')}/ws`, { origin: `http://127.0.0.1:${port}`, protocols: ['harness', token] }, true);

  for (const privatePath of ['.env', 'config.json', '.git/config', 'alias.txt']) {
    const res = await fetch(`${preview}/${privatePath}`);
    assert.ok([400, 403, 404].includes(res.status), `${privatePath} leaked with ${res.status}`);
  }
  const publicRes = await fetch(`${preview}/index.html`);
  assert.equal(publicRes.status, 200);
  const legacy = await fetch(`${studio}/api/preview/index.html`, { redirect: 'manual' });
  assert.equal(legacy.status, 307);
  assert.match(legacy.headers.get('location') || '', new RegExp(`^${preview.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  const outsideA = path.join(root, 'native-project-a');
  const outsideB = path.join(root, 'native-project-b');
  await fs.mkdir(outsideA); await fs.mkdir(outsideB);

  const ws = await openWs(`${studio.replace('http', 'ws')}/ws`, { protocols: ['harness', token] });
  ws.send(JSON.stringify({ type: 'init' }));
  ws.send(JSON.stringify({ type: 'set_key', provider: 'openrouter', key: 'must-not-persist', desktopSecure: true, desktopAuthorization: 'invalid' }));
  await nextFrame(ws, (f) => f.type === 'error' && /credential authorization/i.test(f.message || ''));
  assert.doesNotMatch(await fs.readFile(configPath, 'utf8'), /must-not-persist/, 'invalid desktop grant persisted a plaintext key');
  ws.send(JSON.stringify({ type: 'new_session' }));
  const loaded = await nextFrame(ws, (f) => f.type === 'session_loaded');
  ws.send(JSON.stringify({ type: 'user_message', sessionId: loaded.sessionId, text: 'create a file' }));
  const firstApproval = await nextFrame(ws, (f) => f.type === 'permission_request');
  ws.send(JSON.stringify({ type: 'approve', sessionId: loaded.sessionId, callId: firstApproval.callId, approved: true }));
  const firstWrite = await nextFrame(ws, (f) => f.type === 'tool_result' && f.fileChange?.recoveryId);
  const checkpointId = firstWrite.fileChange.recoveryId;
  const recoveryList = nextFrame(ws, (f) => f.type === 'recovery_list' && f.checkpoints?.some((c) => c.id === checkpointId));
  ws.send(JSON.stringify({ type: 'list_recovery', sessionId: loaded.sessionId }));
  await recoveryList;
  await nextFrame(ws, (f) => f.type === 'status' && f.state === 'idle');

  // A restore is rejected while another run is active in the same project.
  ws.send(JSON.stringify({ type: 'new_session' }));
  const active = await nextFrame(ws, (f) => f.type === 'session_loaded' && f.sessionId !== loaded.sessionId);
  ws.send(JSON.stringify({ type: 'user_message', sessionId: active.sessionId, text: 'create a file' }));
  await nextFrame(ws, (f) => f.type === 'permission_request');
  ws.send(JSON.stringify({ type: 'restore_checkpoint', sessionId: loaded.sessionId, checkpointId }));
  await nextFrame(ws, (f) => f.type === 'error' && /active work|finish/i.test(f.message || ''));

  // Delete the pending run and ensure its asynchronous cleanup cannot revive it.
  ws.send(JSON.stringify({ type: 'delete_session', sessionId: active.sessionId }));
  await nextFrame(ws, (f) => f.type === 'session_list' && !f.sessions.some((s) => s.id === active.sessionId));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fsSync.existsSync(path.join(data, 'sessions', `${active.sessionId}.json`)), false, 'deleted run resurrected session');

  // A checkpoint is bound to its originating session.
  ws.send(JSON.stringify({ type: 'new_session' }));
  const wrongSession = await nextFrame(ws, (f) => f.type === 'session_loaded' && f.sessionId !== loaded.sessionId && f.sessionId !== active.sessionId);
  ws.send(JSON.stringify({ type: 'restore_checkpoint', sessionId: wrongSession.sessionId, checkpointId }));
  await nextFrame(ws, (f) => f.type === 'error' && /session mismatch/i.test(f.message || ''));

  ws.send(JSON.stringify({ type: 'restore_checkpoint', sessionId: loaded.sessionId, checkpointId }));
  await nextFrame(ws, (f) => f.type === 'checkpoint_restored' && f.id === checkpointId);
  assert.equal(fsSync.existsSync(path.join(workspace, 'hello-from-harness.md')), false, 'restore did not remove new file');
  ws.send(JSON.stringify({ type: 'load_session', sessionId: loaded.sessionId }));
  const restoredSession = await nextFrame(ws, (f) => f.type === 'session_loaded' && f.sessionId === loaded.sessionId);
  assert.ok(restoredSession.messages.some((m) => m.fileChange?.recoveryId === checkpointId && m.fileChange.restored === true), 'restored flag was not persisted');

  // A changed file must refuse a restore rather than overwrite user work.
  ws.send(JSON.stringify({ type: 'user_message', sessionId: loaded.sessionId, text: 'create a file' }));
  const secondApproval = await nextFrame(ws, (f) => f.type === 'permission_request');
  ws.send(JSON.stringify({ type: 'approve', sessionId: loaded.sessionId, callId: secondApproval.callId, approved: true }));
  const secondWrite = await nextFrame(ws, (f) => f.type === 'tool_result' && f.fileChange?.recoveryId);
  const changedCheckpoint = secondWrite.fileChange.recoveryId;
  await nextFrame(ws, (f) => f.type === 'status' && f.state === 'idle');
  await fs.writeFile(path.join(workspace, 'hello-from-harness.md'), 'user changed this');
  ws.send(JSON.stringify({ type: 'restore_checkpoint', sessionId: loaded.sessionId, checkpointId: changedCheckpoint }));
  await nextFrame(ws, (f) => f.type === 'error' && /file changed/i.test(f.message || ''));
  const untrustedHome = nextFrame(ws, f => f.type === 'error' && /trust this folder/i.test(f.message || ''));
  ws.send(JSON.stringify({ type: 'add_project', path: os.homedir() }));
  await untrustedHome;
  const grantA = crypto.createHmac('sha256', desktopCapability).update(await fs.realpath(outsideA)).digest('hex');
  const deniedProject = nextFrame(ws, (f) => f.type === 'error' && /outside|home|folder/i.test(f.message || ''));
  ws.send(JSON.stringify({ type: 'add_project', path: outsideB, desktopAuthorization: grantA }));
  await deniedProject;
  const grantB = crypto.createHmac('sha256', desktopCapability).update(await fs.realpath(outsideB)).digest('hex');
  const acceptedProject = nextFrame(ws, (f) => f.type === 'config' && f.config?.projects?.some((p) => String(p.path).endsWith('native-project-b')));
  ws.send(JSON.stringify({ type: 'add_project', path: outsideB, desktopAuthorization: grantB }));
  await acceptedProject;
  ws.close();
  console.log('security checks passed');
} finally {
  if (!child.killed) child.kill('SIGTERM');
  if (child.exitCode === null) await new Promise((resolve) => {
    child.once('exit', resolve);
    setTimeout(resolve, 1000).unref();
  });
  await fs.rm(root, { recursive: true, force: true });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address()?.port;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(predicate, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { if (await predicate()) return; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for server. Output: ${output}`);
}

function openWs(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options.protocols, { origin: options.origin });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function requestRaw(port, requestPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, headers }, (res) => {
      res.resume();
      res.once('end', () => resolve(res));
    });
    req.once('error', reject);
    req.end();
  });
}

async function expectWs(url, options, accepted) {
  try {
    const ws = await openWs(url, options);
    ws.close();
    assert.equal(accepted, true, 'unauthorized WebSocket was accepted');
  } catch {
    assert.equal(accepted, false, 'authorized WebSocket was rejected');
  }
}

function nextFrame(ws, match, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WebSocket frame.')), timeout);
    const onMessage = (raw) => {
      let frame;
      try { frame = JSON.parse(raw.toString()); } catch { return; }
      if (!match(frame)) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(frame);
    };
    ws.on('message', onMessage);
  });
}
