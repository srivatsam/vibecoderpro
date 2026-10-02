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
} finally {
  delete process.env.VIBECODERPRO_MANAGED_DESKTOP;
  delete process.env.HARNESS_CONFIG_PATH;
  delete process.env.HARNESS_DATA_DIR;
  delete process.env.OPENROUTER_API_KEY;
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('managed desktop checks passed');
