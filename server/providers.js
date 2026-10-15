// Providers: openrouter, ollama, mock.
// Every provider exposes the same shape:
//   available()  -> boolean
//   complete({ model, messages, tools, signal, onText })
//     -> { content, toolCalls: [{id, name, arguments}], usage: {tokensIn, tokensOut} }
// `onText` receives incremental text deltas as they stream in.

import { openrouterApiKey, mockEnabled, gatewayConnection } from './config.js';
import { gatewayModelAvailable, normalizeGatewayConnection } from './gateway.js';

const OPENROUTER_DEFAULT_BASE = 'https://openrouter.ai/api/v1';

/** OpenRouter API root. `OPENROUTER_BASE_URL` exists so tests can point at a stub. */
export function openrouterBase() {
  return (process.env.OPENROUTER_BASE_URL || OPENROUTER_DEFAULT_BASE).replace(/\/+$/, '');
}

export const CURATED_OPENROUTER_MODELS = [
  'deepseek/deepseek-chat',
  'qwen/qwen3-coder',
  'mistralai/codestral-2508',
  'meta-llama/llama-4-maverick',
];

export function ollamaUrl() {
  return (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
}

/**
 * Ollama has no library JSON API, so the browsable list is scraped from the
 * public search page. `OLLAMA_LIBRARY_URL` exists so tests can point at a stub.
 */
export function ollamaLibraryUrl() {
  return process.env.OLLAMA_LIBRARY_URL || 'https://ollama.com/search?c=tools';
}

/** Model ids are `provider/model`; openrouter model ids contain `/`, so split on the FIRST `/` only. */
export function parseModelId(fullId) {
  const id = String(fullId || '');
  const i = id.indexOf('/');
  if (i === -1) return { provider: id, model: '' };
  return { provider: id.slice(0, i), model: id.slice(i + 1) };
}

/** Short model label for user-facing fallback notices. */
export function modelDisplayName(fullId) {
  const { model } = parseModelId(fullId);
  const label = model.split('/').filter(Boolean).at(-1) || model || String(fullId || 'model');
  return label.replace(/[-_]+/g, (match) => match[0] === '_' ? '_' : '-');
}

export class ProviderError extends Error {
  constructor(message, { status = 0, body = '', code = '' } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.body = body;
    this.code = code;
  }
}

export function isAbortError(err) {
  return !!err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
}

/** Network-level failure (host down, DNS, refused) — the provider is unreachable, not rate limited. */
export function isUnreachableError(err) {
  if (!err) return false;
  const code = err.cause?.code || err.code || '';
  if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'FIRST_TOKEN_TIMEOUT', 'IDLE_TIMEOUT'].includes(code)) return true;
  return /fetch failed|network|unreachable/i.test(err.message || '');
}

export function isModelUnavailable(err) {
  if (!err) return false;
  if (err.status === 404) return true;
  const haystack = `${err.code || ''} ${err.body || ''} ${err.message || ''}`;
  return /model\s+(?:not found|does not exist|is unavailable)|(?:not installed|unknown model|no such model)/i.test(haystack);
}

export function isRateLimitError(err) {
  if (!err) return false;
  if (err.status === 429) return true;
  const haystack = `${err.code || ''} ${err.body || ''} ${err.message || ''}`;
  if (err.status === 402 && /credit|quota|payment required|insufficient/i.test(haystack)) return true;
  return /insufficient_quota|rate_limit_exceeded|rate limit/i.test(haystack);
}

export function maxOutputTokens(env = process.env) {
  const requested = Number(env?.HARNESS_MAX_OUTPUT_TOKENS);
  if (!Number.isFinite(requested)) return 4096;
  return Math.min(16_384, Math.max(256, Math.floor(requested)));
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(String(text).length / 4));
}

function estimateMessageTokens(messages) {
  let total = 0;
  for (const m of messages || []) {
    total += estimateTokens(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || ''));
    for (const tc of m.tool_calls || []) total += estimateTokens(tc.function?.arguments || '');
  }
  return total;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const e = new Error('Aborted');
      e.name = 'AbortError';
      return reject(e);
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      const e = new Error('Aborted');
      e.name = 'AbortError';
      reject(e);
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/* ------------------------------------------------------------------ *
 * OpenAI-compatible SSE streaming (used by openrouter + ollama)
 * ------------------------------------------------------------------ */

function finishToolCalls(acc) {
  return [...acc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, entry]) => ({
      id: entry.id || `call_${index}`,
      name: entry.name || '',
      arguments: entry.args || '',
    }));
}

function applyToolCallDeltas(acc, deltas) {
  for (const [i, tc] of (deltas || []).entries()) {
    const index = Number.isInteger(tc.index) ? tc.index : i;
    const entry = acc.get(index) || { id: '', name: '', args: '' };
    if (tc.id) entry.id = tc.id;
    const fn = tc.function || {};
    // Names and arguments both arrive incrementally — accumulate by index.
    if (typeof fn.name === 'string' && fn.name) entry.name += fn.name;
    if (typeof fn.arguments === 'string') entry.args += fn.arguments;
    acc.set(index, entry);
  }
}

function timeoutMs(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function abortError() {
  const error = new Error('Aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

async function readWithDeadline(reader, signal, ms, code) {
  if (signal?.aborted) throw abortError();
  let timer;
  let abortHandler;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reader.cancel().catch(() => {});
          reject(new ProviderError(
            code === 'FIRST_TOKEN_TIMEOUT' ? 'Provider did not produce a first token in time.' : 'Provider stream stopped making progress.',
            { code },
          ));
        }, ms);
        abortHandler = () => reject(abortError());
        signal?.addEventListener?.('abort', abortHandler, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', abortHandler);
  }
}

async function fetchWithDeadline(url, options, signal) {
  const ms = timeoutMs('PROVIDER_FIRST_TOKEN_TIMEOUT_MS', 15_000);
  let timer;
  let abortHandler;
  const transport = new AbortController();
  const forwardAbort = () => transport.abort();
  signal?.addEventListener?.('abort', forwardAbort, { once: true });
  const request = { ...options, signal: transport.signal };
  try {
    return await Promise.race([
      fetch(url, request),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          transport.abort();
          reject(new ProviderError('Provider did not produce a response in time.', { code: 'FIRST_TOKEN_TIMEOUT' }));
        }, ms);
        abortHandler = () => reject(abortError());
        signal?.addEventListener?.('abort', abortHandler, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', abortHandler);
    signal?.removeEventListener?.('abort', forwardAbort);
  }
}

async function readErrorBody(res, signal) {
  if (!res.body?.getReader) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const started = Date.now();
  const timeout = timeoutMs('PROVIDER_ERROR_BODY_TIMEOUT_MS', 2_000);
  let text = '';
  try {
    for (;;) {
      const remaining = timeout - (Date.now() - started);
      if (remaining <= 0) break;
      let item;
      try {
        item = await readWithDeadline(reader, signal, remaining, 'ERROR_BODY_TIMEOUT');
      } catch (error) {
        if (error?.code === 'ERROR_BODY_TIMEOUT') break;
        throw error;
      }
      if (item.done) break;
      text += decoder.decode(item.value, { stream: true });
      if (text.length >= 8_000) return text.slice(0, 8_000);
    }
  } finally {
    try { await reader.cancel(); } catch {}
  }
  return text.slice(0, 8_000);
}

export async function streamOpenAICompatible({ url, headers, model, messages, tools, signal, onText, includeUsage, redirect = 'follow' }) {
  const body = { model, messages, stream: true, max_tokens: maxOutputTokens() };
  if (includeUsage) body.stream_options = { include_usage: true };
  if (tools && tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  let res;
  try {
    res = await fetchWithDeadline(url, { method: 'POST', headers, body: JSON.stringify(body), signal, redirect }, signal);
  } catch (err) {
    if (isAbortError(err)) throw err;
    throw new ProviderError(`Request to ${url} failed: ${err.message}`, { code: err.cause?.code || err.code || '' });
  }

  if (!res.ok || !res.body) {
    const text = await readErrorBody(res, signal);
    let code = '';
    let stated = '';
    try {
      const parsed = JSON.parse(text);
      code = parsed?.error?.code || parsed?.error?.type || '';
      stated = typeof parsed?.error === 'string' ? parsed.error : parsed?.error?.message || '';
    } catch {}
    // v7 — 402 is the account speaking ("this model requires an Ollama
    // subscription"), not a transport fault. Surface its sentence verbatim
    // instead of burying it in "HTTP 402 from http://…/chat/completions: {…}".
    const message =
      res.status === 402 && stated
        ? String(stated)
        : `HTTP ${res.status} from ${url}: ${text.slice(0, 500) || res.statusText}`;
    throw new ProviderError(message, {
      status: res.status,
      body: text,
      code: String(code || ''),
    });
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const toolAcc = new Map();
  let buffer = '';
  let content = '';
  let usage = null;
  let streamError = null;
  let finished = false;
  let doneMarker = false;
  let finishedAt = 0;
  let sawProgress = false;
  let progressVersion = 0;
  let lastProgressAt = Date.now();
  const firstTokenStartedAt = lastProgressAt;

  const handleChunk = (chunk) => {
    if (!chunk || typeof chunk !== 'object') return;
    if (chunk.error) {
      const e = chunk.error;
      streamError = new ProviderError(e.message || 'Provider stream error', {
        status: Number(e.status || e.code) || 0,
        body: JSON.stringify(e),
        code: String(e.code || e.type || ''),
      });
      return;
    }
    if (chunk.usage) usage = chunk.usage;
    const choice = (chunk.choices || [])[0];
    if (!choice) return;
    // Streaming shape.
    const delta = choice.delta || {};
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      sawProgress = true;
      progressVersion++;
      onText?.(delta.content);
    }
    if (delta.tool_calls) {
      sawProgress = true;
      progressVersion++;
      applyToolCallDeltas(toolAcc, delta.tool_calls);
    }
    // Some OpenAI-compatible servers emit a whole message instead of deltas.
    const msg = choice.message;
    if (msg) {
      if (typeof msg.content === 'string' && msg.content) {
        content += msg.content;
        sawProgress = true;
        progressVersion++;
        onText?.(msg.content);
      }
      if (msg.tool_calls) {
        sawProgress = true;
        progressVersion++;
        applyToolCallDeltas(toolAcc, msg.tool_calls);
      }
    }
    if (choice.finish_reason) {
      finished = true;
      finishedAt ||= Date.now();
    }
  };

  const processEvent = (raw) => {
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(':')) continue;
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload) continue;
      if (payload === '[DONE]') {
        finished = true;
        doneMarker = true;
        continue;
      }
      try {
        handleChunk(JSON.parse(payload));
      } catch {
        // Ignore malformed SSE payloads rather than killing the whole turn.
      }
    }
  };

  try {
    for (;;) {
      const progressBefore = progressVersion;
      const timeout = finished
        ? timeoutMs('PROVIDER_FINISH_GRACE_MS', 250)
        : timeoutMs(sawProgress ? 'PROVIDER_IDLE_TIMEOUT_MS' : 'PROVIDER_FIRST_TOKEN_TIMEOUT_MS', sawProgress ? 30_000 : 15_000);
      const base = finished ? finishedAt : (sawProgress ? lastProgressAt : firstTokenStartedAt);
      const remaining = timeout - (Date.now() - base);
      let readResult;
      try {
        readResult = await readWithDeadline(
          reader,
          signal,
          Math.max(1, remaining),
          finished ? 'FINISH_GRACE_TIMEOUT' : (sawProgress ? 'IDLE_TIMEOUT' : 'FIRST_TOKEN_TIMEOUT'),
        );
      } catch (error) {
        if (finished && error?.code === 'FINISH_GRACE_TIMEOUT') break;
        throw error;
      }
      const { done, value } = readResult;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        processEvent(raw);
      }
      if (progressVersion !== progressBefore) lastProgressAt = Date.now();
      if (streamError || doneMarker) break;
    }
  } finally {
    try { await reader.cancel(); } catch {}
  }
  if (buffer.trim()) processEvent(buffer);
  if (streamError) throw streamError;
  if (!finished) throw new ProviderError('Provider closed the stream before completion.', { code: 'INCOMPLETE_STREAM' });

  const toolCalls = finishToolCalls(toolAcc);
  for (const call of toolCalls) {
    if (!call.name || !call.arguments) throw new ProviderError('Provider returned an incomplete tool call.', { code: 'INCOMPLETE_TOOL_CALL' });
    try { JSON.parse(call.arguments); } catch {
      throw new ProviderError('Provider returned invalid tool arguments.', { code: 'INVALID_TOOL_ARGUMENTS' });
    }
  }

  return {
    content,
    toolCalls,
    usage: {
      tokensIn: usage?.prompt_tokens ?? estimateMessageTokens(messages),
      tokensOut: usage?.completion_tokens ?? estimateTokens(content),
    },
  };
}

/* ------------------------------------------------------------------ *
 * openrouter
 * ------------------------------------------------------------------ */

// Request-scoped credentials avoid global-key sharing in hosted free workspaces.
export async function completeOpenRouter({ apiKey, baseUrl = openrouterBase(), model, messages, tools, signal, onText }) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) throw new ProviderError('Connect OpenRouter before chatting.');
  return streamOpenAICompatible({
    url: `${baseUrl.replace(/\/+$/, '')}/chat/completions`,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`,
      'HTTP-Referer': 'https://github.com/srivatsam/vibecoderpro', 'X-Title': 'VibeCoderPro' },
    model, messages, tools, signal, onText, includeUsage: true,
  });
}

const openrouter = {
  id: 'openrouter',
  available() {
    // Env var wins; otherwise the key the user saved through the UI.
    return !!openrouterApiKey();
  },
  async complete({ model, messages, tools, signal, onText }) {
    return streamOpenAICompatible({
      url: `${openrouterBase()}/chat/completions`,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${openrouterApiKey()}`,
        'HTTP-Referer': 'https://github.com/srivatsam/vibecoderpro',
        'X-Title': 'VibeCoderPro',
      },
      model,
      messages,
      tools,
      signal,
      onText,
      includeUsage: true,
    });
  },
};

/* ------------------------------------------------------------------ *
 * ollama (OpenAI-compatible endpoint)
 * ------------------------------------------------------------------ */

const ollama = {
  id: 'ollama',
  available() {
    return true; // Reachability is discovered at call time and treated as "skip to next".
  },
  async complete({ model, messages, tools, signal, onText }) {
    return streamOpenAICompatible({
      url: `${ollamaUrl()}/v1/chat/completions`,
      headers: { 'Content-Type': 'application/json' },
      model,
      messages,
      tools,
      signal,
      onText,
      includeUsage: false,
    });
  },
};

/* ------------------------------------------------------------------ *
 * User-owned OpenAI-compatible endpoint
 * ------------------------------------------------------------------ */

export async function completeGateway({ model, messages, tools, signal, onText }) {
  const configured = gatewayConnection();
  if (!configured || !(await gatewayModelAvailable(configured, model))) throw new ProviderError('The selected model is not available from the connected AI endpoint.');
  const connection = normalizeGatewayConnection(configured);
  try {
    return await streamOpenAICompatible({
      url: `${connection.baseUrl}/chat/completions`,
      headers: {
        'Content-Type': 'application/json',
        ...(connection.key ? { Authorization: `Bearer ${connection.key}` } : {}),
        ...(connection.provider !== 'openai-compatible' ? { 'x-portkey-provider': connection.provider } : {}),
      },
      model, messages, tools, signal, onText, includeUsage: false, redirect: 'error',
    });
  } catch (error) {
    if (isAbortError(error)) {
      const aborted = new Error('Aborted');
      aborted.name = 'AbortError';
      aborted.code = 'ABORT_ERR';
      throw aborted;
    }
    // Provider response bodies and messages can echo request credentials. Keep
    // only status for fallback classification and a generic user-facing error.
    const status = Number(error?.status) || 0;
    const message = isUnreachableError(error) ? 'The connected AI endpoint is unreachable.' : 'The connected AI endpoint could not complete the request.';
    throw new ProviderError(message, { status });
  }
}

const gateway = {
  id: 'gateway',
  available() { return !!gatewayConnection(); },
  complete: completeGateway,
};

/* ------------------------------------------------------------------ *
 * mock — offline, deterministic. Powers demos and the smoke test.
 * ------------------------------------------------------------------ */

const MOCK_WORD_DELAY_MS = 30;
export const MOCK_WRITE_PATH = 'hello-from-harness.md';
export const MOCK_WRITE_CONTENT = [
  '# Hello from VibeCoderPro',
  '',
  'This file was created by the mock provider — no network required.',
].join('\n');
// A second write in the SAME turn, asked for with "two files". Multi-file turns
// are where per-turn approval and "Files touched" actually get tested (v8).
export const MOCK_WRITE_PATH_2 = 'notes/second-from-harness.md';
export const MOCK_WRITE_CONTENT_2 = [
  '# Second file',
  '',
  'Written in the same turn as the first one.',
  '',
].join('\n');

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return String(messages[i].content || '');
  }
  return '';
}

/** Everything that happened after the most recent user message (this turn's tool activity). */
function currentTurnTail(messages) {
  let idx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') { idx = i; break; }
  }
  return messages.slice(idx + 1);
}

async function streamWords(text, signal, onText) {
  const words = text.split(' ');
  for (let i = 0; i < words.length; i++) {
    await sleep(MOCK_WORD_DELAY_MS, signal);
    const piece = i === words.length - 1 ? words[i] : `${words[i]} `;
    onText?.(piece);
  }
  return text;
}

const mock = {
  id: 'mock',
  available() {
    return mockEnabled();
  },
  async complete({ messages, signal, onText }) {
    const userTurns = messages.filter((m) => m.role === 'user').length;
    const tail = currentTurnTail(messages);
    const calledThisTurn = tail
      .filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
      .flatMap((m) => m.tool_calls.map((tc) => tc.function?.name));
    const toolResults = tail.filter((m) => m.role === 'tool');
    const text = lastUserText(messages);
    const wantsWrite = /write a file|create/i.test(text);
    const writesThisTurn = calledThisTurn.filter((n) => n === 'write_file').length;
    const wantsTwo = /two files/i.test(text);

    const tokensIn = estimateMessageTokens(messages);
    const done = (content, toolCalls = []) => ({
      content,
      toolCalls,
      usage: { tokensIn, tokensOut: estimateTokens(content) + estimateTokens(JSON.stringify(toolCalls)) },
    });

    // 1. First turn of a session: look around the workspace first.
    if (userTurns <= 1 && !calledThisTurn.includes('list_dir')) {
      const content = await streamWords('Let me look at the workspace first.', signal, onText);
      return done(content, [{ id: 'call_list_dir_1', name: 'list_dir', arguments: JSON.stringify({ path: '.' }) }]);
    }

    // 2. Asked to create/write a file: propose a write (triggers the approval flow).
    if (wantsWrite && writesThisTurn === 0) {
      const content = await streamWords(`I will create ${MOCK_WRITE_PATH} for you.`, signal, onText);
      return done(content, [
        {
          id: 'call_write_file_1',
          name: 'write_file',
          arguments: JSON.stringify({ path: MOCK_WRITE_PATH, content: MOCK_WRITE_CONTENT }),
        },
      ]);
    }

    // 2b. "…two files" — a second write in the same turn, so a turn with more
    // than one approval in it can be driven offline.
    if (wantsWrite && wantsTwo && writesThisTurn === 1) {
      const content = await streamWords(`And ${MOCK_WRITE_PATH_2} as well.`, signal, onText);
      return done(content, [
        {
          id: 'call_write_file_2',
          name: 'write_file',
          arguments: JSON.stringify({ path: `./${MOCK_WRITE_PATH_2}`, content: MOCK_WRITE_CONTENT_2 }),
        },
      ]);
    }

    // 2c. v10 — "check the page <path>": drive check_page offline, so the
    // browser round-trip (and its degradation with nobody watching) can be
    // exercised without a model or a network.
    const check = /check the page(?:\s+([\w./-]+))?/i.exec(text);
    if (check && !calledThisTurn.includes('check_page')) {
      const target = check[1] || 'index.html';
      const wait = Number((/wait\s+(\d+)/i.exec(text) || [])[1] || 200);
      const content = await streamWords(`Checking ${target} in the browser.`, signal, onText);
      return done(content, [
        {
          id: 'call_check_page_1',
          name: 'check_page',
          arguments: JSON.stringify({ path: target, waitMs: wait }),
        },
      ]);
    }

    // 3. Text-only reply. Acknowledge any tool results from this turn.
    let reply;
    if (toolResults.length) {
      const names = [...new Set(calledThisTurn)].join(', ') || 'the tools';
      reply = `Done — I ran ${names} and the result looks good. Anything else?`;
    } else {
      reply = `Got it: "${text.slice(0, 80)}". Mock provider here, so nothing was executed.`;
    }
    const content = await streamWords(reply, signal, onText);
    return done(content);
  },
};

export const providers = { openrouter, ollama, gateway, mock };

export function getProvider(name) {
  return providers[name] || null;
}

// Model discovery (listModels + the catalog endpoint) and connection tests live
// in ./models.js — they describe models rather than run completions.
