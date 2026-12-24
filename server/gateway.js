// User-owned OpenAI-compatible endpoint validation and discovery.
// Credentials stay local and never appear in errors or public metadata.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const GATEWAY_PROVIDERS = Object.freeze([
  'openai-compatible', 'openai', 'azure-openai', 'anthropic', 'google',
  'bedrock', 'groq', 'together', 'mistral', 'deepseek', 'ollama',
]);

const verifiedModels = new Map();
const MODEL_CACHE_MS = 30_000;

function genericError() { return new Error('Could not connect to that AI endpoint. Check the URL, key, and model.'); }

function loopback(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' ||
    /^127(?:\.\d{1,3}){3}$/.test(host);
}

/** Fixed field order is part of the Electron IPC authorization contract. */
export function normalizeGatewayConnection(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid gateway connection.');
  const baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim().replace(/\/+$/, '') : '';
  const key = typeof input.key === 'string' ? input.key.trim() : '';
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  const provider = typeof input.provider === 'string' && input.provider.trim() ? input.provider.trim() : 'openai-compatible';
  if (!baseUrl || baseUrl.length > 2048 || key.length > 4096 || /[\u0000-\u001f\u007f]/.test(key) || !model || model.length > 256 || /[\u0000-\u001f\u007f]/.test(model)) {
    throw new Error('Invalid gateway connection.');
  }
  if (!GATEWAY_PROVIDERS.includes(provider)) throw new Error('Invalid gateway provider.');
  let url;
  try { url = new URL(baseUrl); } catch { throw new Error('Invalid gateway URL.'); }
  if (url.username || url.password || url.search || url.hash || !['https:', 'http:'].includes(url.protocol)) {
    throw new Error('Invalid gateway URL.');
  }
  if (url.protocol === 'http:' && !loopback(url.hostname)) throw new Error('Use HTTPS for remote AI endpoints.');
  return { baseUrl: url.toString().replace(/\/+$/, ''), key, model, provider };
}

/** Preserve a saved key for model-only edits; endpoint changes require re-entry. */
export function mergeGatewayConnection(input, previous = null) {
  const next = normalizeGatewayConnection(input);
  if (next.key) return next;
  let prior = null;
  try { prior = previous ? normalizeGatewayConnection(previous) : null; } catch {}
  if (!prior?.key) return next;
  if (prior.baseUrl !== next.baseUrl || prior.provider !== next.provider) {
    throw new Error('Enter the API key again after changing the endpoint or provider.');
  }
  next.key = prior.key;
  return next;
}

function endpointUrl(connection, leaf) {
  return `${connection.baseUrl}/${leaf}`;
}

function requestHeaders(connection) {
  const headers = { Accept: 'application/json' };
  if (connection.key) headers.Authorization = `Bearer ${connection.key}`;
  if (connection.provider !== 'openai-compatible') headers['x-portkey-provider'] = connection.provider;
  return headers;
}

/** Fetch model IDs only; redirects are rejected to prevent credential forwarding. */
export async function discoverGatewayModels(connectionInput, { timeoutMs = 8000 } = {}) {
  const connection = normalizeGatewayConnection(connectionInput);
  let response;
  try {
    response = await fetch(endpointUrl(connection, 'models'), {
      headers: requestHeaders(connection), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    });
  } catch { throw genericError(); }
  if (response.status >= 300 && response.status < 400) throw genericError();
  if (!response.ok) throw genericError();
  const payload = await response.json().catch(() => null);
  const data = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : null;
  if (!data) throw genericError();
  const models = data.map((item) => {
    const id = typeof item === 'string' ? item : item?.id || item?.name;
    if (typeof id !== 'string' || !id || id.length > 256 || /[\r\n\0]/.test(id)) return null;
    const parameters = Array.isArray(item?.supported_parameters) ? item.supported_parameters : null;
    const supportsTools = typeof item?.supports_tools === 'boolean' ? item.supports_tools
      : typeof item?.supportsTools === 'boolean' ? item.supportsTools
        : parameters ? parameters.includes('tools') || parameters.includes('tool_choice') : null;
    return { id, name: typeof item?.name === 'string' ? item.name.slice(0, 200) : id, supportsTools };
  }).filter(Boolean);
  const chatModels = models.filter((item) => !/(?:embed(?:ding)?|rerank|moderation|transcri(?:be|ption)|text-to-speech|\btts\b|whisper|dall-e|image-generation)/i.test(item.id));
  if (!chatModels.length) throw genericError();
  verifiedModels.set(gatewayConnectionFingerprint(connection), { expiresAt: Date.now() + MODEL_CACHE_MS, models: chatModels });
  return chatModels;
}

/** Verifies the endpoint and selected model. It makes no generation request. */
export async function validateGatewayConnection(input) {
  const connection = normalizeGatewayConnection(input);
  const models = await discoverGatewayModels(connection);
  if (!models.some((item) => item.id === connection.model && item.supportsTools !== false)) throw genericError();
  return connection;
}

/** Recheck stale discovery before allowing an arbitrary discovered model id. */
export async function gatewayModelAvailable(connectionInput, modelId) {
  const connection = normalizeGatewayConnection(connectionInput);
  const fingerprint = gatewayConnectionFingerprint(connection);
  let cached = verifiedModels.get(fingerprint);
  if (!cached || cached.expiresAt <= Date.now()) {
    try {
      await discoverGatewayModels(connection);
      cached = verifiedModels.get(fingerprint);
    } catch {
      verifiedModels.set(fingerprint, { expiresAt: Date.now() + 5_000, models: [] });
      return false;
    }
  }
  return cached.models.some((item) => item.id === modelId && item.supportsTools !== false);
}

export function gatewayConnectionFingerprint(connection) {
  return createHash('sha256').update(JSON.stringify(normalizeGatewayConnection(connection))).digest('hex');
}

/** Electron and the local API share this exact authorization calculation. */
export function gatewayAuthorization(action, connection, capability = process.env.HARNESS_PROJECT_CAPABILITY) {
  if (typeof capability !== 'string' || !capability) return '';
  const payload = action === 'clear'
    ? 'gateway:clear'
    : `gateway:set:${gatewayConnectionFingerprint(connection)}`;
  return createHmac('sha256', capability).update(payload).digest('hex');
}

export function authorizeGatewayMutation(req, action, connection) {
  const expected = gatewayAuthorization(action, connection);
  const given = String(req?.get?.('x-vcp-gateway-authorization') || '');
  if (!expected || !/^[a-f0-9]{64}$/i.test(given)) return false;
  const left = Buffer.from(expected, 'hex');
  const right = Buffer.from(given, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

export function safeGatewayModels(models, selectedModel) {
  const result = models.map(({ id, name, supportsTools }) => ({
    id: `gateway/${id}`,
    provider: 'gateway',
    name: String(name || id),
    available: supportsTools !== false,
    kind: 'hosted',
    supportsTools: typeof supportsTools === 'boolean' ? supportsTools : null,
    supportsStreaming: true,
    ...(supportsTools === false ? { unavailableReason: 'Model does not support tool calls.' } : {}),
  }));
  if (!result.some((model) => model.id === `gateway/${selectedModel}`)) {
    result.unshift({ id: `gateway/${selectedModel}`, provider: 'gateway', name: selectedModel, available: false, kind: 'hosted', supportsTools: null, supportsStreaming: true, unavailableReason: 'Selected model is not available from the connected endpoint.' });
  }
  return result;
}
