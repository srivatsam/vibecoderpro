// Gateway boundary tests use only a local fake OpenAI-compatible server.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { spawnSync } from 'node:child_process';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-gateway-'));
const repoDir = path.dirname(fileURLToPath(import.meta.url));
process.env.HARNESS_CONFIG_PATH = path.join(tempDir, 'secure-config.json');
process.env.HARNESS_DATA_DIR = path.join(tempDir, 'data');
process.env.VIBECODERPRO_GATEWAY_SECURE = '1';
process.env.HARNESS_PROJECT_CAPABILITY = 'test-project-capability';
delete process.env.VIBECODERPRO_GATEWAY_CONNECTION_JSON;

const gateway = await import('./server/gateway.js');
const config = await import('./server/config.js');
const providers = await import('./server/providers.js');
const modelsApi = await import('./server/models.js');

let modelRequests = 0;
let completionRequests = 0;
let lastHeaders;
let includeOtherModel = true;
let completionError = false;
let completionHang = false;
const fake = http.createServer((req, res) => {
  lastHeaders = req.headers;
  if (req.url === '/redirect/models') {
    res.writeHead(302, { Location: '/v1/models' }).end();
    return;
  }
  if (req.url === '/unauthorized/models') {
    res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'secret-marker-in-provider-body' }));
    return;
  }
  if (req.url === '/v1/models') {
    modelRequests++;
    if (req.headers.authorization !== 'Bearer gateway-secret-sentinel') {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'secret-marker-in-provider-body' }));
      return;
    }
    const data = [
      { id: 'test-model', name: 'Test Model' },
      { id: 'no-tools', name: 'No Tools', supports_tools: false },
      { id: 'text-embedding-3-small', name: 'Embedding' },
    ];
    if (includeOtherModel) data.push({ id: 'other-model', name: 'Other Model' });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data }));
    return;
  }
  if (req.url === '/v1/chat/completions') {
    completionRequests++;
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const requestBody = JSON.parse(body);
      assert.ok(['test-model', 'other-model'].includes(requestBody.model));
      if (completionError) {
        res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `echo gateway-secret-sentinel secret-marker-in-provider-body` }));
        return;
      }
      if (completionHang) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"waiting"}}]}\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (requestBody.tools?.length) {
        res.end('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\\"path\\":\\".\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n');
      } else {
        res.end('data: {"choices":[{"delta":{"content":"local reply"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      }
    });
    return;
  }
  res.writeHead(404).end();
});

try {
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${fake.address().port}/v1`;
  const connectionInput = { baseUrl: ` ${base}/ `, key: ' gateway-secret-sentinel ', model: ' test-model ', provider: '' };
  const normalized = gateway.normalizeGatewayConnection(connectionInput);
  assert.deepEqual(Object.keys(normalized), ['baseUrl', 'key', 'model', 'provider']);
  assert.equal(normalized.baseUrl, base);
  assert.equal(normalized.provider, 'openai-compatible');
  assert.throws(() => gateway.normalizeGatewayConnection({ ...normalized, baseUrl: 'http://example.com/v1' }));
  assert.throws(() => gateway.normalizeGatewayConnection({ ...normalized, baseUrl: 'https://user:pass@example.com/v1' }));
  assert.throws(() => gateway.normalizeGatewayConnection({ ...normalized, baseUrl: `${base}?x=1` }));
  const previousConnection = { ...normalized };
  const modelOnly = gateway.mergeGatewayConnection({ ...normalized, key: '', model: 'other-model' }, previousConnection);
  assert.equal(modelOnly.key, normalized.key);
  assert.equal(modelOnly.model, 'other-model');
  assert.throws(() => gateway.mergeGatewayConnection({ ...normalized, key: '', baseUrl: `${base}/different` }, previousConnection));
  assert.throws(() => gateway.mergeGatewayConnection({ ...normalized, key: '', provider: 'openai' }, previousConnection));

  config.loadConfig();
  const verified = await gateway.validateGatewayConnection(normalized);
  assert.deepEqual(verified, normalized);
  await assert.rejects(gateway.validateGatewayConnection({ ...normalized, model: 'no-tools' }));
  assert.equal(modelRequests, 2);
  assert.equal(lastHeaders.authorization, 'Bearer gateway-secret-sentinel');
  config.setGatewayConnection(verified);
  const gatewayCatalog = await modelsApi.getCatalog('gateway', { force: true });
  assert.equal(gatewayCatalog.ok, true);
  assert.equal(gatewayCatalog.models.find((model) => model.id === 'gateway/test-model')?.available, true);
  assert.equal(gatewayCatalog.models.find((model) => model.id === 'gateway/other-model')?.available, true);
  assert.equal(gatewayCatalog.models.find((model) => model.id === 'gateway/other-model')?.supportsTools, null);
  assert.equal(gatewayCatalog.models.find((model) => model.id === 'gateway/no-tools')?.available, false);
  assert.equal(gatewayCatalog.models.find((model) => model.id === 'gateway/text-embedding-3-small'), undefined);
  config.setGatewayConnection({ ...verified, model: 'no-tools' });
  const noToolsStatus = await modelsApi.testProvider('gateway');
  assert.equal(noToolsStatus.ok, false);
  assert.match(noToolsStatus.detail, /support tool calls/);
  config.setGatewayConnection(verified);

  const expectedAuth = gateway.gatewayAuthorization('set', verified);
  assert.equal(gateway.authorizeGatewayMutation({ get: () => expectedAuth }, 'set', verified), true);
  assert.equal(gateway.authorizeGatewayMutation({ get: () => '0'.repeat(64) }, 'set', verified), false);
  const clearAuth = gateway.gatewayAuthorization('clear');
  assert.equal(gateway.authorizeGatewayMutation({ get: () => clearAuth }, 'clear'), true);

  const publicView = config.publicConfig();
  assert.deepEqual(publicView.gatewayConnection, {
    baseUrl: base, model: 'test-model', keySet: true, keyLast4: 'inel', provider: 'openai-compatible',
  });
  assert.equal(JSON.stringify(publicView).includes('gateway-secret-sentinel'), false);
  const result = await providers.getProvider('gateway').complete({
    model: 'test-model', messages: [{ role: 'user', content: 'hello' }], tools: [], signal: new AbortController().signal,
  });
  assert.equal(result.content, 'local reply');
  const withTools = await providers.getProvider('gateway').complete({
    model: 'other-model', messages: [{ role: 'user', content: 'read it' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    signal: new AbortController().signal,
  });
  assert.equal(withTools.toolCalls[0]?.name, 'read_file');
  assert.equal(completionRequests, 2);
  assert.equal(lastHeaders.authorization, 'Bearer gateway-secret-sentinel');

  completionError = true;
  await assert.rejects(
    providers.getProvider('gateway').complete({ model: 'test-model', messages: [], signal: new AbortController().signal }),
    (error) => !error.message.includes('gateway-secret-sentinel') && !error.message.includes('secret-marker-in-provider-body'),
  );
  completionError = false;
  includeOtherModel = false;
  const refreshedCatalog = await modelsApi.getCatalog('gateway', { force: true });
  assert.equal(refreshedCatalog.models.find((model) => model.id === 'gateway/other-model'), undefined);
  await assert.rejects(
    providers.getProvider('gateway').complete({ model: 'other-model', messages: [], signal: new AbortController().signal }),
    (error) => error.message.includes('not available') && !error.message.includes('gateway-secret-sentinel'),
  );

  completionHang = true;
  const abortController = new AbortController();
  const pending = providers.getProvider('gateway').complete({ model: 'test-model', messages: [], signal: abortController.signal });
  setTimeout(() => abortController.abort(), 10);
  await assert.rejects(pending, (error) => error.name === 'AbortError');
  completionHang = false;

  assert.throws(() => config.applyConfigPatch({ openrouterKey: 'ws-raw-openrouter-secret' }));
  assert.throws(() => config.setProviderKey('openrouter', 'ws-raw-openrouter-secret'));
  config.getConfig().openrouterKey = 'accidental-internal-key';
  config.getConfig().gatewayConnection = { ...verified, key: 'accidental-gateway-key' };
  config.saveConfig();
  const secureConfigFile = fs.readFileSync(process.env.HARNESS_CONFIG_PATH, 'utf8');
  assert.equal(secureConfigFile.includes('accidental-internal-key'), false);
  assert.equal(secureConfigFile.includes('accidental-gateway-key'), false);

  await assert.rejects(
    gateway.validateGatewayConnection({ ...normalized, baseUrl: `http://127.0.0.1:${fake.address().port}/redirect` }),
    (error) => !error.message.includes('secret-marker-in-provider-body') && !error.message.includes('gateway-secret-sentinel'),
  );
  await assert.rejects(
    gateway.validateGatewayConnection({ ...normalized, baseUrl: `http://127.0.0.1:${fake.address().port}/unauthorized` }),
    (error) => !error.message.includes('secret-marker-in-provider-body') && !error.message.includes('gateway-secret-sentinel'),
  );

  config.setGatewayConnection({ ...verified, key: 'new-secret-never-on-disk' });
  assert.equal(fs.readFileSync(process.env.HARNESS_CONFIG_PATH, 'utf8').includes('new-secret-never-on-disk'), false);
  assert.equal(JSON.stringify(config.publicConfig()).includes('new-secret-never-on-disk'), false);
  config.clearGatewayConnection();
  assert.equal(config.gatewayConnection(), null);

  const regularPath = path.join(tempDir, 'plain-config.json');
  const regularScript = `
    import fs from 'node:fs';
    import { loadConfig, setGatewayConnection, publicConfig } from ${JSON.stringify(new URL('./server/config.js', import.meta.url).href)};
    loadConfig();
    setGatewayConnection({baseUrl:'https://api.example.test/v1', key:'disk-only-sentinel', model:'m'});
    const stored=fs.readFileSync(process.env.HARNESS_CONFIG_PATH,'utf8');
    if (!stored.includes('disk-only-sentinel')) process.exit(2);
    if (JSON.stringify(publicConfig()).includes('disk-only-sentinel')) process.exit(3);
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', regularScript], {
    encoding: 'utf8', env: {
      ...process.env,
      HARNESS_CONFIG_PATH: regularPath,
      HARNESS_DATA_DIR: path.join(tempDir, 'regular-data'),
      VIBECODERPRO_GATEWAY_SECURE: '0',
    },
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.equal((fs.statSync(regularPath).mode & 0o777), 0o600);

  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const apiPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const apiToken = 'gateway-api-test-token';
  const capability = 'gateway-api-test-capability';
  const apiProcess = spawn(process.execPath, ['server/index.js'], {
    cwd: repoDir,
    env: {
      ...process.env,
      PORT: String(apiPort), PREVIEW_PORT: String(apiPort + 1), HOST: '127.0.0.1',
      HARNESS_AUTH_TOKEN: apiToken, HARNESS_PROJECT_CAPABILITY: capability,
      HARNESS_CONFIG_PATH: path.join(tempDir, 'api-config.json'),
      HARNESS_DATA_DIR: path.join(tempDir, 'api-data'),
      VIBECODERPRO_GATEWAY_SECURE: '1',
      VIBECODERPRO_GATEWAY_CONNECTION_JSON: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let apiOutput = '';
  apiProcess.stdout.on('data', (chunk) => { apiOutput += chunk.toString(); });
  apiProcess.stderr.on('data', (chunk) => { apiOutput += chunk.toString(); });
  const apiUrl = `http://127.0.0.1:${apiPort}/api/ai/gateway`;
  const authHeaders = { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' };
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      try { ready = (await fetch(`http://127.0.0.1:${apiPort}/api/version`)).ok; } catch {}
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(ready, true, apiOutput);
    const postBody = { ...verified, baseUrl: base };
    const denied = await fetch(apiUrl, { method: 'POST', headers: authHeaders, body: JSON.stringify(postBody) });
    assert.equal(denied.status, 403);
    const signed = gateway.gatewayAuthorization('set', postBody, capability);
    const saved = await fetch(apiUrl, {
      method: 'POST', headers: { ...authHeaders, 'x-vcp-gateway-authorization': signed }, body: JSON.stringify(postBody),
    });
    assert.equal(saved.status, 200, await saved.text());
    const state = await fetch(apiUrl, { headers: authHeaders }).then((response) => response.json());
    assert.equal(state.connection.model, 'test-model');
    assert.equal(state.connection.keyLast4, 'inel');
    assert.equal(JSON.stringify(state).includes('gateway-secret-sentinel'), false);
    const onboarding = await fetch(`http://127.0.0.1:${apiPort}/api/onboarding/complete`, { method: 'POST', headers: authHeaders });
    assert.deepEqual(await onboarding.json(), { ok: true, onboarded: true });
    const deniedClear = await fetch(apiUrl, { method: 'DELETE', headers: authHeaders });
    assert.equal(deniedClear.status, 403);
    const cleared = await fetch(apiUrl, {
      method: 'DELETE', headers: { ...authHeaders, 'x-vcp-gateway-authorization': gateway.gatewayAuthorization('clear', null, capability) },
    });
    assert.equal(cleared.status, 200);
    assert.deepEqual(await cleared.json(), { connection: null, models: [] });

    const socket = new WebSocket(`ws://127.0.0.1:${apiPort}/ws`, ['harness', apiToken]);
    const wsErrors = [];
    socket.on('message', (raw) => {
      try {
        const frame = JSON.parse(raw.toString());
        if (frame.type === 'error') wsErrors.push(frame.message);
      } catch {}
    });
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    const waitForErrors = async (count) => {
      for (let i = 0; i < 100 && wsErrors.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(wsErrors.length >= count, `Expected ${count} WS errors, got ${wsErrors.length}`);
    };
    socket.send(JSON.stringify({ type: 'set_config', patch: { openrouterKey: 'ws-raw-openrouter-secret' } }));
    await waitForErrors(1);
    socket.send(JSON.stringify({ type: 'set_key', provider: 'openrouter', key: 'ws-raw-openrouter-secret' }));
    await waitForErrors(2);
    socket.close();
    const apiStoredConfig = fs.readFileSync(path.join(tempDir, 'api-config.json'), 'utf8');
    assert.equal(apiStoredConfig.includes('ws-raw-openrouter-secret'), false);
    assert.equal(apiStoredConfig.includes('gateway-secret-sentinel'), false);
  } finally {
    apiProcess.kill('SIGTERM');
    await new Promise((resolve) => apiProcess.once('exit', resolve));
  }

  console.log('Gateway tests passed.');
} finally {
  await new Promise((resolve) => fake.close(resolve));
  fs.rmSync(tempDir, { recursive: true, force: true });
}
