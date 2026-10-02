// Focused provider boundary tests. Run with: node test-providers.js
import assert from 'node:assert/strict';
import { getProvider, providers, ProviderError, isRateLimitError, maxOutputTokens } from './server/providers.js';
import { ModelRouter } from './server/router.js';

const encoder = new TextEncoder();
const response = (chunks, wait = 0, delayFirst = true) => new Response(new ReadableStream({
  async start(controller) {
    for (const [index, chunk] of chunks.entries()) {
      if (wait && (delayFirst || index > 0)) await new Promise((resolve) => setTimeout(resolve, wait));
      controller.enqueue(encoder.encode(chunk));
    }
    controller.close();
  },
}));

const originalFetch = globalThis.fetch;
const originalKey = process.env.OPENROUTER_API_KEY;
process.env.OPENROUTER_API_KEY = 'test';
process.env.PROVIDER_FIRST_TOKEN_TIMEOUT_MS = '25';
process.env.PROVIDER_IDLE_TIMEOUT_MS = '25';
process.env.PROVIDER_ERROR_BODY_TIMEOUT_MS = '25';
delete process.env.HARNESS_MAX_OUTPUT_TOKENS;

async function openrouter(fetchImpl) {
  globalThis.fetch = fetchImpl;
  return getProvider('openrouter').complete({
    model: 'stub', messages: [], signal: new AbortController().signal,
  });
}

try {
  await assert.rejects(
    openrouter(async () => response(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'])),
    (error) => error instanceof ProviderError && error.code === 'INCOMPLETE_STREAM',
  );

  await assert.rejects(
    openrouter(async () => ({ ok: true, body: { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }) } })),
    (error) => error instanceof ProviderError && error.code === 'FIRST_TOKEN_TIMEOUT',
  );

  await assert.rejects(
    openrouter(async () => ({ ok: true, body: { getReader: () => {
      let first = true;
      return { read: () => first
        ? (first = false, Promise.resolve({ done: false, value: encoder.encode('data: {"choices":[{"delta":{"content":"started"}}]}\n\n') }))
        : new Promise(() => {}), cancel: async () => {} };
    } } })),
    (error) => error instanceof ProviderError && error.code === 'IDLE_TIMEOUT',
  );

  await assert.rejects(
    openrouter(async () => ({ ok: true, body: { getReader: () => ({
      read: () => new Promise(() => {}), cancel: async () => {},
    }) } })),
    (error) => error instanceof ProviderError && error.code === 'FIRST_TOKEN_TIMEOUT',
  );

  const withUsage = await openrouter(async () => response([
    'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n',
    'data: {"usage":{"prompt_tokens":9,"completion_tokens":5},"choices":[]}\n\n',
    'data: [DONE]\n\n',
  ]));
  assert.equal(withUsage.usage.tokensIn, 9);
  assert.equal(withUsage.usage.tokensOut, 5);

  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return response(['data: [DONE]\n\n']);
  };
  await getProvider('openrouter').complete({ model: 'stub', messages: [], signal: new AbortController().signal });
  assert.equal(requestBody.max_tokens, 4096);
  assert.equal(maxOutputTokens({ HARNESS_MAX_OUTPUT_TOKENS: '999999' }), 16384);
  assert.equal(maxOutputTokens({ HARNESS_MAX_OUTPUT_TOKENS: '1' }), 256);
  assert.equal(isRateLimitError(new ProviderError('insufficient credits', { status: 402 })), true);

  await assert.rejects(
    openrouter(async () => ({ status: 500, statusText: 'Server Error', ok: false, body: {
      getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }),
    } })),
    (error) => error instanceof ProviderError && error.status === 500,
  );

  const bodyAbort = new AbortController();
  globalThis.fetch = async () => ({ status: 500, statusText: 'Server Error', ok: false, body: {
    getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }),
  } });
  const bodyPending = getProvider('openrouter').complete({ model: 'stub', messages: [], signal: bodyAbort.signal });
  setTimeout(() => bodyAbort.abort(), 5);
  await assert.rejects(bodyPending, (error) => error.name === 'AbortError');

  await assert.rejects(
    openrouter(async () => new Promise(() => {})),
    (error) => error instanceof ProviderError && error.code === 'FIRST_TOKEN_TIMEOUT',
  );

  const abort = new AbortController();
  globalThis.fetch = async () => ({ ok: true, body: { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }) } });
  const pending = getProvider('openrouter').complete({ model: 'stub', messages: [], signal: abort.signal });
  setTimeout(() => abort.abort(), 5);
  await assert.rejects(pending, (error) => error.name === 'AbortError');

  await assert.rejects(
    openrouter(async () => response([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"write_file","arguments":"{bad"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ])),
    (error) => error.code === 'INVALID_TOOL_ARGUMENTS',
  );

  providers.stub = {
    available: () => true,
    async complete({ onText }) { onText?.('old'); throw new ProviderError('quota', { status: 429 }); },
  };
  let replay;
  providers.fallback = {
    available: () => true,
    async complete({ messages, onText }) { replay = messages; onText?.('new'); return { content: 'new', toolCalls: [], usage: {} }; },
  };
  const resets = [];
  const switches = [];
  const result = await new ModelRouter(() => ({ fallbackChain: ['fallback/model'] })).complete({
    modelId: 'stub/model', messages: [{ role: 'user', content: 'continue this' }], onReset: (event) => resets.push(event), onSwitch: (event) => switches.push(event),
  });
  assert.equal(result.content, 'new');
  assert.equal(resets.length, 1);
  assert.equal(resets[0].from, 'stub/model');
  assert.equal(replay[0].content, 'continue this');
  assert.equal(switches.length, 1);
  assert.match(switches[0].message, /\*\*model\*\* \(Rate limited or out of quota\) → switched to \*\*model\*\*/);

  providers.mid = {
    available: () => true,
    async complete() { throw new ProviderError('model not found', { status: 404, body: 'model not installed' }); },
  };
  providers.final = {
    available: () => true,
    async complete({ messages }) {
      assert.equal(messages[0].content, 'continue this');
      return { content: 'resumed', toolCalls: [], usage: {} };
    },
  };
  const eventualSwitches = [];
  const resumed = await new ModelRouter(() => ({ fallbackChain: ['mid/model', 'final/model'] })).complete({
    modelId: 'stub/model', messages: [{ role: 'user', content: 'continue this' }], onSwitch: (event) => eventualSwitches.push(event),
  });
  assert.equal(resumed.content, 'resumed');
  assert.equal(eventualSwitches.length, 1);
  assert.equal(eventualSwitches[0].from, 'stub/model');
  assert.equal(eventualSwitches[0].to, 'final/model');
  assert.equal(eventualSwitches[0].reason, 'Rate limited or out of quota');

  let unavailableCalled = false;
  providers.missing = {
    available: () => true,
    async complete() { unavailableCalled = true; throw new Error('must be skipped'); },
  };
  const availabilityRouter = new ModelRouter(() => ({ fallbackChain: ['missing/model', 'final/model'] }));
  const filtered = availabilityRouter.buildChain('stub/model', new Map([
    ['stub/model', true], ['missing/model', false], ['final/model', true],
  ]));
  assert.deepEqual(filtered, ['stub/model', 'final/model']);
  assert.equal(unavailableCalled, false);
} finally {
  delete providers.stub;
  delete providers.fallback;
  delete providers.mid;
  delete providers.final;
  delete providers.missing;
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = originalKey;
  delete process.env.PROVIDER_FIRST_TOKEN_TIMEOUT_MS;
  delete process.env.PROVIDER_IDLE_TIMEOUT_MS;
  delete process.env.PROVIDER_ERROR_BODY_TIMEOUT_MS;
  delete process.env.HARNESS_MAX_OUTPUT_TOKENS;
}

console.log('provider tests passed');
