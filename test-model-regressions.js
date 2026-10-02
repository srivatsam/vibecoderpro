// Focused regression checks for model selection and fallback presentation.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ModelRouter } from './server/router.js';
import { providers, ProviderError } from './server/providers.js';

const ui = await fs.readFile(path.join(process.cwd(), 'public/app.js'), 'utf8');

// The configured chain must remain the source of ordering for model selection.
assert.match(ui, /state\.config\.fallbackChain\s*\|\|\s*\[\]/);
assert.match(ui, /chainPick/);
assert.match(ui, /document\.createTextNode\('Model chain'\)/);
assert.match(ui, /chainIndex === 0 \? 'Primary'/);

// A provider switch is the current model for the turn and must update the
// selection state shown by the composer, rather than only the transient chip.
assert.match(ui, /function onModelSwitched[\s\S]*state\.selectedModel\s*=\s*f\.to/,
  'model_switched must update the current selection');

// The offline mock remains an explicit execution model for tests, but must not
// be injected into user-facing model results or selectors by default.
assert.doesNotMatch(ui, /const order = \['openrouter', 'ollama', 'mock'\]/,
  'mock must not be a default user-facing selector group');

const originalMockComplete = providers.mock.complete;
providers.mock.complete = async ({ model }) => {
  if (model === 'first') throw new ProviderError('model not found', { status: 404 });
  return { content: 'ok', toolCalls: [], usage: {} };
};
try {
  const switches = [];
  const result = await new ModelRouter(() => ({ fallbackChain: ['mock/second'] })).complete({
    modelId: 'mock/first', messages: [{ role: 'user', content: 'hello' }],
    onSwitch: (event) => switches.push(event),
  });
  assert.equal(result.modelId, 'mock/second');
  assert.deepEqual(switches.map((s) => [s.from, s.to]), [['mock/first', 'mock/second']]);
} finally {
  providers.mock.complete = originalMockComplete;
}

console.log('model regression checks passed');
