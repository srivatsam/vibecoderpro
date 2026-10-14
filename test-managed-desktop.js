// Managed desktop defaults to offline use and never accepts customer keys.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecoderpro-managed-'));
const configPath = path.join(dir, 'config.json');
process.env.VIBECODERPRO_MANAGED_DESKTOP = '1';
process.env.HARNESS_CONFIG_PATH = configPath;
process.env.HARNESS_DATA_DIR = path.join(dir, 'data');
process.env.OPENROUTER_API_KEY = 'inherited-operator-secret';

try {
  const config = await import('./server/config.js');
  fs.writeFileSync(configPath, JSON.stringify({ openrouterKey: 'legacy-customer-key', onboarded: false }));
  config.loadConfig();

  assert.deepEqual(config.getConfig().fallbackChain, ['mock/mock-coder']);
  assert.equal(config.publicConfig().onboarded, true);
  assert.equal(config.publicConfig().managedDesktop, true);
  assert.equal(config.publicConfig().openrouterKeySet, false);
  assert.equal(config.publicConfig().openrouterKeyFromEnv, false);
  assert.equal(config.openrouterApiKey(), '');
  assert.throws(() => config.applyConfigPatch({ openrouterKey: 'attempted-key' }), /unavailable/);
  assert.throws(() => config.setProviderKey('openrouter', 'attempted-key'), /unavailable/);

  process.env.VIBECODERPRO_MANAGED_TOKEN = 'customer-session-token';
  process.env.VIBECODERPRO_MANAGED_AI = '1';
  process.env.VIBECODERPRO_MANAGED_MODEL_ID = 'openrouter/vendor/model';
  process.env.VIBECODERPRO_MANAGED_PROVIDER_ID = 'vendor/model';
  config.loadConfig();
  assert.deepEqual(config.getConfig().fallbackChain, ['openrouter/vendor/model', 'mock/mock-coder']);
  assert.equal(config.openrouterApiKey(), 'customer-session-token', 'the bearer token is internal transport configuration');
  const publicManagedConfig = config.publicConfig();
  assert.equal(publicManagedConfig.managedConnected, true);
  assert.equal(publicManagedConfig.managedAI, true);
  assert.equal(publicManagedConfig.managedModel, 'openrouter/vendor/model');
  assert.equal(publicManagedConfig.openrouterKeySet, false);
  assert.equal(publicManagedConfig.openrouterKeyLast4, '');
  assert.doesNotMatch(JSON.stringify(publicManagedConfig), /customer-session-token|operator-secret/);

  process.env.VIBECODERPRO_DISABLE_MOCK = '1';
  process.env.OLLAMA_URL = 'http://127.0.0.1:1';
  config.loadConfig();
  assert.deepEqual(config.getConfig().fallbackChain, ['openrouter/vendor/model']);
  assert.equal(config.publicConfig().mockEnabled, false);
  const { getProvider } = await import('./server/providers.js');
  const { ModelRouter } = await import('./server/router.js');
  const { listModels, getCatalog } = await import('./server/models.js');
  assert.equal(getProvider('mock').available(), false);
  config.applyConfigPatch({ fallbackChain: ['mock/mock-coder'] });
  assert.deepEqual(config.getConfig().fallbackChain, []);
  const router = new ModelRouter(() => ({ fallbackChain: ['mock/mock-coder'] }));
  assert.deepEqual(router.buildChain('mock/mock-coder'), []);
  delete process.env.VIBECODERPRO_MANAGED_TOKEN;
  delete process.env.VIBECODERPRO_MANAGED_AI;
  config.loadConfig();
  await assert.rejects(router.complete({modelId:'mock/mock-coder'}), /No AI model is connected/);
  assert.ok((await listModels()).every(model => model.provider !== 'mock'));
  assert.deepEqual((await getCatalog('mock')).models, []);

} finally {
  delete process.env.VIBECODERPRO_DISABLE_MOCK;
  delete process.env.OLLAMA_URL;
  delete process.env.VIBECODERPRO_MANAGED_DESKTOP;
  delete process.env.HARNESS_CONFIG_PATH;
  delete process.env.HARNESS_DATA_DIR;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.VIBECODERPRO_MANAGED_TOKEN;
  delete process.env.VIBECODERPRO_MANAGED_AI;
  delete process.env.VIBECODERPRO_MANAGED_MODEL_ID;
  delete process.env.VIBECODERPRO_MANAGED_PROVIDER_ID;
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('managed desktop checks passed');
