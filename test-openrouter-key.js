import assert from 'node:assert/strict';
import http from 'node:http';
import { validateOpenRouterKey } from './server/models.js';
import { completeOpenRouter } from './server/providers.js';

const validKey = 'sk-or-v1-unit-test-valid-1234';
const invalidKey = 'sk-or-v1-unit-test-invalid-5678';
const requests = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({ url: req.url, authorization: req.headers.authorization || '', body });
    res.writeHead(req.headers.authorization === `Bearer ${validKey}` ? 200 : 401, {
      'content-type': 'application/json',
    });
    res.end(JSON.stringify(req.headers.authorization === `Bearer ${validKey}`
      ? { data: { label: 'private account label' } }
      : { error: { message: 'Rejected test credential.' } }));
  });
});

const oldFetch = globalThis.fetch;
const oldBase = process.env.OPENROUTER_BASE_URL;
const oldApiKey = process.env.OPENROUTER_API_KEY;
let serverStarted = false;

try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  serverStarted = true;
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  process.env.OPENROUTER_BASE_URL = base;

  const valid = await validateOpenRouterKey(validKey);
  assert.deepEqual(valid, { ok: true, detail: 'Connected to OpenRouter.' });
  assert.equal(requests.at(-1).authorization, `Bearer ${validKey}`);
  assert.ok(!JSON.stringify(valid).includes(validKey));
  assert.ok(!JSON.stringify(valid).includes('private account label'), 'provider labels stay private');

  const countBeforeMalformed = requests.length;
  for (const malformed of ['', '   ', 'key with spaces', 'key\nwith-newline', 'x'.repeat(513)]) {
    const result = await validateOpenRouterKey(malformed);
    assert.equal(result.ok, false, 'malformed key must be rejected');
    if (malformed) assert.ok(!JSON.stringify(result).includes(malformed));
  }
  assert.equal(requests.length, countBeforeMalformed, 'malformed values do not reach OpenRouter');

  const rejected = await validateOpenRouterKey(invalidKey);
  assert.equal(rejected.ok, false);
  assert.match(rejected.detail, /key was rejected/i);
  assert.ok(!JSON.stringify(rejected).includes(invalidKey));

  process.env.OPENROUTER_BASE_URL = 'http://127.0.0.1:1/api/v1';
  const offline = await validateOpenRouterKey(validKey);
  assert.equal(offline.ok, false);
  assert.match(offline.detail, /could not verify/i);
  assert.ok(!JSON.stringify(offline).includes(validKey));

  const globalKey = 'owner-global-key-must-not-be-used';
  const requestKey = 'request-scoped-key-only';
  process.env.OPENROUTER_API_KEY = globalKey;
  const sse = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: 'Ready.' } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 7, completion_tokens: 3 } })}`,
    'data: [DONE]',
    '',
  ].join('\n\n');
  const receivedText = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), authorization: options.headers.Authorization, body: options.body });
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const result = await completeOpenRouter({
    apiKey: requestKey,
    baseUrl: 'https://router.test/api/v1',
    model: 'vendor/code-model',
    messages: [{ role: 'user', content: 'Read the README.' }],
    tools: [{ type: 'function', function: { name: 'read_file' } }],
    onText: chunk => receivedText.push(chunk),
  });
  assert.equal(process.env.OPENROUTER_API_KEY, globalKey, 'request-scoped completion never changes the global key');
  assert.equal(requests.at(-1).authorization, `Bearer ${requestKey}`);
  assert.equal(requests.at(-1).url, 'https://router.test/api/v1/chat/completions');
  const sentBody = JSON.parse(requests.at(-1).body);
  assert.equal(sentBody.model, 'vendor/code-model');
  assert.equal(sentBody.stream, true);
  assert.equal(result.content, 'Ready.');
  assert.deepEqual(receivedText, ['Ready.']);
  assert.deepEqual(result.toolCalls, [{ id: 'call_1', name: 'read_file', arguments: '{"path":"README.md"}' }]);
  assert.deepEqual(result.usage, { tokensIn: 7, tokensOut: 3 });
  assert.ok(!JSON.stringify(result).includes(requestKey), 'completion result does not expose the request key');
  console.log('OpenRouter key validation and request-scoped completion tests passed');
} finally {
  globalThis.fetch = oldFetch;
  if (oldBase === undefined) delete process.env.OPENROUTER_BASE_URL;
  else process.env.OPENROUTER_BASE_URL = oldBase;
  if (oldApiKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = oldApiKey;
  if (serverStarted) {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
}
