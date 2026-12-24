// Model catalog + provider truth (v4).
//
// One shared metadata shape is used by `/api/models`, `/api/models/catalog`
// and the `models` WS frame:
//
//   { id, provider, name, available,
//     kind: "hosted"|"local"|"cloud"|"mock",
//     contextLength, paramSize, sizeBytes, supportsTools,
//     pricing: {promptPerM, completionPerM}|null,
//     unavailableReason }
//
// `/api/models` is the SINGLE SOURCE OF TRUTH: it lists every usable model
// plus every id in config.fallbackChain, so the chat picker and Settings can
// never disagree. Chain ids whose provider is unusable come back with
// `available:false` and a human `unavailableReason`.
//
// Network calls (OpenRouter catalog, Ollama /api/tags) are cached in memory for
// ~60s and re-fetched as soon as the API key or the Ollama URL changes.

import { createHash } from 'node:crypto';

import { getConfig, openrouterApiKey, mockEnabled, gatewayConnection } from './config.js';
import {
  CURATED_OPENROUTER_MODELS,
  ollamaLibraryUrl,
  ollamaUrl,
  openrouterBase,
  parseModelId,
} from './providers.js';
import { discoverGatewayModels, gatewayConnectionFingerprint, safeGatewayModels } from './gateway.js';

const CACHE_TTL_MS = 60_000; // successful lookups
const ERROR_TTL_MS = 5_000; // failures: retry sooner, but never hammer
// The public catalogs move slowly and are the only outbound calls we make while
// the user browses, so they get their own, much longer TTLs (v5).
const OPENROUTER_CATALOG_TTL_MS = 10 * 60_000;
const OLLAMA_LIBRARY_TTL_MS = 30 * 60_000;
const OLLAMA_TIMEOUT_MS = 2_000;
const OLLAMA_TEST_TIMEOUT_MS = 5_000;
const OLLAMA_LIBRARY_TIMEOUT_MS = 8_000;
const OPENROUTER_TIMEOUT_MS = 8_000;
const PROVIDER_TEST_TIMEOUT_MS = 5_000;
const PULL_CONNECT_TIMEOUT_MS = 15_000;
// How long `/api/models` is willing to wait on OpenRouter enrichment before
// listing curated entries with null pricing (the fetch still finishes and fills
// the cache for the next call).
const ENRICH_BUDGET_MS = 3_000;

export const UNAVAILABLE = {
  openrouterKey: 'needs an OpenRouter key',
  ollamaDown: 'Ollama is not running',
};

let gatewayCache = { fingerprint: '', expiresAt: 0, models: [], ok: false };

async function gatewayIndex({ force = false } = {}) {
  const connection = gatewayConnection();
  if (!connection) return { ok: false, models: [] };
  const fingerprint = gatewayConnectionFingerprint(connection);
  if (!force && gatewayCache.fingerprint === fingerprint && gatewayCache.expiresAt > Date.now()) return gatewayCache;
  try {
    const discovered = await discoverGatewayModels(connection);
    gatewayCache = { fingerprint, expiresAt: Date.now() + 30_000, models: safeGatewayModels(discovered, connection.model), ok: true };
  } catch {
    gatewayCache = { fingerprint, expiresAt: Date.now() + 5_000, models: safeGatewayModels([], connection.model), ok: false };
  }
  return gatewayCache;
}

export function invalidateGatewayCache() { gatewayCache = { fingerprint: '', expiresAt: 0, models: [], ok: false }; }

/** Model families that are worth surfacing first when browsing a catalog. */
const CODING_PATTERNS = [
  /deepseek/i,
  /qwen.*coder/i,
  /codestral/i,
  /devstral/i,
  /code-/i,
  /-code/i,
  /glm/i,
  /kimi/i,
  /minimax/i,
  /grok-code/i,
  /codex/i,
  /claude/i,
  /gpt-5/i,
  /gemini.*pro/i,
];

/** A description that talks about code counts too (used for the Ollama library). */
const CODING_TEXT = /cod(e|ing)/i;

export function isCodingModel(id, description = '') {
  const name = String(id || '');
  if (CODING_PATTERNS.some((re) => re.test(name))) return true;
  return description ? CODING_TEXT.test(String(description)) : false;
}

/* ------------------------------------------------------------------ *
 * Tiny per-provider cache. `fingerprint` invalidates on key / URL change.
 * ------------------------------------------------------------------ */

const cache = new Map(); // key -> { fingerprint, at, promise, value }

function cachedLookup(key, fingerprint, load, { force = false, ttl = CACHE_TTL_MS } = {}) {
  const hit = cache.get(key);
  if (hit && hit.fingerprint === fingerprint) {
    if (hit.promise) return hit.promise; // in flight — share it
    const maxAge = hit.value?.ok ? ttl : ERROR_TTL_MS;
    if (!force && Date.now() - hit.at < maxAge) return Promise.resolve(hit.value);
  }
  const entry = { fingerprint, at: Date.now(), promise: null, value: null };
  entry.promise = load()
    .then((value) => {
      entry.value = value;
      entry.at = Date.now();
      entry.promise = null;
      return value;
    })
    .catch((err) => {
      cache.delete(key);
      throw err;
    });
  cache.set(key, entry);
  return entry.promise;
}

/** Drop every cached provider lookup (tests / explicit refresh). */
export function clearModelCache() {
  cache.clear();
}

/**
 * Forget what Ollama had installed. Called right after a successful pull so the
 * very next `/api/models` read already knows about the new model.
 */
export function invalidateOllamaCache() {
  cache.delete('ollama');
}

/** Resolve with `fallback` if `promise` has not settled within `ms`. */
function withBudget(promise, ms, fallback) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

function fingerprintKey(key) {
  // Never keep the raw key around as a cache key.
  return key ? createHash('sha256').update(key).digest('hex').slice(0, 16) : 'none';
}

/* ------------------------------------------------------------------ *
 * Shared entry shape
 * ------------------------------------------------------------------ */

function entry({
  id,
  provider,
  name,
  available = true,
  kind,
  contextLength = null,
  paramSize = null,
  sizeBytes = null,
  supportsTools = false,
  supportsStreaming = null,
  pricing = null,
  unavailableReason = null,
}) {
  return {
    id,
    provider,
    name,
    available,
    kind,
    contextLength,
    paramSize,
    sizeBytes,
    supportsTools,
    supportsStreaming,
    pricing,
    unavailableReason,
  };
}

function intOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function textOrNull(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return s || null;
}

/* ------------------------------------------------------------------ *
 * Ollama — /api/tags is the only source of truth for local vs cloud
 * ------------------------------------------------------------------ */

/**
 * @returns {Promise<{ok: boolean, models: object[], detail: string}>}
 * Never throws: an unreachable daemon is a normal, expected state.
 */
function loadOllamaTags(timeoutMs) {
  return (async () => {
    try {
      const res = await fetch(`${ollamaUrl()}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return { ok: false, models: [], detail: `Ollama answered with ${res.status}.` };
      const data = await res.json().catch(() => ({}));
      const models = (data?.models || []).filter((m) => m && typeof m.name === 'string' && m.name);
      return { ok: true, models, detail: '' };
    } catch {
      return { ok: false, models: [], detail: `${UNAVAILABLE.ollamaDown}.` };
    }
  })();
}

export function ollamaTags({ force = false, timeoutMs = OLLAMA_TIMEOUT_MS } = {}) {
  return cachedLookup('ollama', ollamaUrl(), () => loadOllamaTags(timeoutMs), { force });
}

/**
 * A `:cloud` tagged model is REMOTE-BACKED, not local: Ollama only holds a
 * manifest stub for it (`size` is a few hundred bytes) and every token is
 * served by `remote_host`. That distinction is the whole point of `kind`.
 */
export function ollamaKind(raw) {
  return raw?.remote_model || raw?.remote_host ? 'cloud' : 'local';
}

export function normalizeOllamaModel(raw) {
  const details = raw?.details || {};
  const kind = ollamaKind(raw);
  const hasCapabilities = Array.isArray(raw?.capabilities);
  const capabilities = hasCapabilities ? raw.capabilities : [];
  const supportsTools = hasCapabilities ? capabilities.includes('tools') : true;
  return entry({
    id: `ollama/${raw.name}`,
    provider: 'ollama',
    name: raw.name,
    available: supportsTools,
    kind,
    contextLength: intOrNull(details.context_length),
    paramSize: textOrNull(details.parameter_size),
    // Cloud entries only store a manifest stub locally, so a byte size would be
    // a lie — report null rather than "308 B".
    sizeBytes: kind === 'local' ? intOrNull(raw.size) : null,
    supportsTools,
    unavailableReason: supportsTools ? null : 'Model does not support tool calls.',
  });
}

/** Catalog rows carry the raw /api/tags extras the picker can show. */
function ollamaCatalogEntry(raw) {
  const details = raw?.details || {};
  return {
    ...normalizeOllamaModel(raw),
    coding: isCodingModel(raw.name),
    family: textOrNull(details.family),
    quantization: textOrNull(details.quantization_level),
    capabilities: Array.isArray(raw?.capabilities) ? [...raw.capabilities] : [],
    remoteHost: textOrNull(raw.remote_host),
    remoteModel: textOrNull(raw.remote_model),
    modifiedAt: textOrNull(raw.modified_at),
  };
}

/** "Running · 3 models (0 local, 3 cloud)." — shared by test_provider + catalog. */
export function ollamaSummary(models) {
  if (!models.length) return 'Running, but no models are installed.';
  const local = models.filter((m) => m.kind === 'local').length;
  const cloud = models.length - local;
  const noun = models.length === 1 ? 'model' : 'models';
  return `Running · ${models.length} ${noun} (${local} local, ${cloud} cloud).`;
}

/* ------------------------------------------------------------------ *
 * Ollama library (v5) — what you could install, scraped from ollama.com
 *
 * There is no library JSON API, so the public search page is parsed. The
 * markup is read defensively (href / <h2> / <p> / chip spans) and ANY parse
 * that yields zero entries counts as a failure, which falls back to a built-in
 * list — the browser must never show an empty library just because the site
 * was slow, redesigned or blocked.
 * ------------------------------------------------------------------ */

/** Model name as used by `ollama pull` (also the /library/<name> slug). */
export const OLLAMA_MODEL_NAME_RE = /^[a-z0-9][a-z0-9._:/-]{0,80}$/;

/** Capability chips ollama.com renders next to a library entry. */
const LIBRARY_CHIPS = new Set(['tools', 'thinking', 'vision', 'embedding', 'insert', 'cloud', 'completion']);

/** Shown when the live list is unreachable — never an empty browser. */
const BUILTIN_OLLAMA_LIBRARY = [
  { name: 'qwen2.5-coder', description: 'Code-specific Qwen models for code generation, reasoning and fixing.' },
  { name: 'qwen3-coder', description: 'The latest agentic coding model in the Qwen series, strong at tool use.' },
  { name: 'deepseek-coder-v2', description: 'A mixture-of-experts code model with performance comparable to GPT-4 Turbo.' },
  { name: 'devstral', description: 'An agentic coding model from Mistral AI, built for exploring codebases.' },
  { name: 'codestral', description: "Mistral AI's code model, fluent in 80+ programming languages." },
  { name: 'codellama', description: 'A large language model for generating and discussing code.' },
  { name: 'starcoder2', description: 'Transparently trained open code models in 3B, 7B and 15B sizes.' },
  { name: 'granite-code', description: "IBM's decoder-only code model family for code generation tasks." },
  { name: 'codegemma', description: 'Lightweight code models for code completion and instruction following.' },
];

const ENTITIES = { quot: '"', apos: "'", nbsp: ' ', lt: '<', gt: '>', amp: '&' };

function decodeEntities(value) {
  return String(value)
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&(quot|apos|nbsp|lt|gt|amp);/g, (_, name) => ENTITIES[name]);
}

function stripTags(html) {
  return decodeEntities(String(html).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/**
 * Parse ollama.com search markup into `{name, label, description, capabilities}`.
 * Exported for the test suite — pure, no network.
 * @returns {Array<{name: string, label: string, description: string, capabilities: string[]}>}
 */
export function parseOllamaLibrary(html) {
  const out = [];
  const seen = new Set();
  // Each entry is anchored by its /library/<name> link; slice from one anchor to
  // the next so a stray <p> can never bleed in from the following card.
  const chunks = String(html || '').split(/href="\/library\//i);
  for (let i = 1; i < chunks.length; i++) {
    const chunk = chunks[i];
    const slug = /^([^"'#?\/\s]+)/.exec(chunk);
    if (!slug) continue;
    const name = decodeEntities(slug[1]).toLowerCase();
    if (!OLLAMA_MODEL_NAME_RE.test(name) || seen.has(name)) continue;
    seen.add(name);

    const body = chunk.slice(0, 8000);
    const heading = /<h2[^>]*>([\s\S]*?)<\/h2>/i.exec(body);
    const paragraph =
      /<p[^>]*class="[^"]*max-w-lg[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(body) || /<p[^>]*>([\s\S]*?)<\/p>/i.exec(body);

    const capabilities = [];
    for (const span of body.matchAll(/<span[^>]*>([\s\S]*?)<\/span>/gi)) {
      const chip = stripTags(span[1]).toLowerCase();
      if (LIBRARY_CHIPS.has(chip) && !capabilities.includes(chip)) capabilities.push(chip);
    }

    out.push({
      name,
      label: (heading && stripTags(heading[1])) || name,
      description: paragraph ? shortDescription(stripTags(paragraph[1])) : '',
      capabilities,
    });
  }
  return out;
}

function loadOllamaLibrary() {
  return (async () => {
    const builtin = {
      ok: true,
      source: 'builtin',
      entries: BUILTIN_OLLAMA_LIBRARY.map((m) => ({
        name: m.name,
        label: m.name,
        description: m.description,
        capabilities: ['tools'],
      })),
    };
    try {
      const res = await fetch(ollamaLibraryUrl(), {
        headers: { accept: 'text/html', 'user-agent': 'vibecoderpro' },
        signal: AbortSignal.timeout(OLLAMA_LIBRARY_TIMEOUT_MS),
      });
      if (!res.ok) {
        return { ...builtin, detail: `ollama.com answered with ${res.status} — showing built-in suggestions.` };
      }
      const entries = parseOllamaLibrary(await res.text());
      // Zero parsed entries means the markup moved: treat it as a failure.
      if (!entries.length) {
        return { ...builtin, detail: "Couldn't read the ollama.com library — showing built-in suggestions." };
      }
      return { ok: true, source: 'live', entries, detail: `${entries.length} models available to install.` };
    } catch {
      return { ...builtin, detail: "Couldn't reach ollama.com — showing built-in suggestions." };
    }
  })();
}

/** Cached 30 min: the library changes far more slowly than a browsing session. */
function ollamaLibrary({ force = false } = {}) {
  return cachedLookup('ollama-library', ollamaLibraryUrl(), loadOllamaLibrary, {
    force,
    ttl: OLLAMA_LIBRARY_TTL_MS,
  });
}

/** "qwen2.5-coder:14b" -> "qwen2.5-coder" — library rows are untagged base names. */
function baseName(name) {
  return String(name || '').split(':')[0].toLowerCase();
}

/**
 * v7 — a library entry carrying the `cloud` chip runs on Ollama's servers.
 * Adding it writes a ~310-byte manifest, not gigabytes, so it is NOT a
 * "download to this machine" decision and must never be gated behind the
 * local-model options toggle. `cloudId` is the exact name to pull.
 */
function libraryEntry(raw, installedBases, source) {
  const installed = installedBases.has(baseName(raw.name));
  const capabilities = Array.isArray(raw.capabilities) ? raw.capabilities : [];
  const cloudCapable = capabilities.includes('cloud');
  const cloudId = cloudCapable ? `${raw.name}:cloud` : null;
  const reason = cloudCapable
    ? `not added yet — add \`${cloudId}\` to run it on Ollama Cloud`
    : `not installed — run \`ollama pull ${raw.name}\``;
  return {
    ...entry({
      id: `ollama/${raw.name}`,
      provider: 'ollama',
      name: raw.name,
      available: installed,
      // A cloud-capable entry is remote-backed the moment it is added, so it
      // reports the kind it will actually have — never "local".
      kind: cloudCapable ? 'cloud' : 'local',
      supportsTools: capabilities.length ? capabilities.includes('tools') : true,
      unavailableReason: installed ? null : reason,
    }),
    coding: isCodingModel(raw.name, raw.description),
    label: raw.label || raw.name,
    description: raw.description || '',
    capabilities,
    cloudCapable,
    cloudId,
    installed,
    source,
  };
}

/* ------------------------------------------------------------------ *
 * OpenRouter — live catalog, used both for browsing and for enrichment
 * ------------------------------------------------------------------ */

function openrouterPricing(pricing) {
  const prompt = Number(pricing?.prompt);
  const completion = Number(pricing?.completion);
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null;
  const perM = (n) => (Number.isFinite(n) ? Math.round(n * 1e6 * 1e4) / 1e4 : null);
  return { promptPerM: perM(prompt), completionPerM: perM(completion) };
}

function openrouterSupportsTools(raw) {
  const direct = raw?.supported_parameters;
  const legacy = raw?.architecture?.supported_parameters;
  const declared = Array.isArray(direct) ? direct : (Array.isArray(legacy) ? legacy : null);
  // Missing metadata is unknown, so keep the model usable. An explicit list is
  // authoritative and can safely reject text-only models.
  return declared == null || declared.includes('tools') || declared.includes('tool_choice');
}

/**
 * The OpenRouter model list is PUBLIC (v5): browsing needs no key at all. A key,
 * when present, is sent as a bearer purely for personalised availability — it is
 * never required, so the catalog is populated before onboarding finishes.
 */
function loadOpenrouterCatalog(key) {
  return (async () => {
    let res;
    try {
      res = await fetch(`${openrouterBase()}/models`, {
        headers: key ? { Authorization: `Bearer ${key}` } : undefined,
        signal: AbortSignal.timeout(OPENROUTER_TIMEOUT_MS),
      });
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      return {
        ok: false,
        models: [],
        detail: timedOut ? 'OpenRouter did not answer in time.' : 'Could not reach OpenRouter.',
      };
    }
    if ((res.status === 401 || res.status === 403) && key) {
      // A stale key must never hide the public list — fall back to browsing anonymously.
      try {
        res = await fetch(`${openrouterBase()}/models`, {
          signal: AbortSignal.timeout(OPENROUTER_TIMEOUT_MS),
        });
      } catch {
        return { ok: false, models: [], detail: 'Could not reach OpenRouter.' };
      }
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, models: [], detail: 'That key was rejected. Check it under Providers.' };
    }
    if (!res.ok) return { ok: false, models: [], detail: `OpenRouter answered with ${res.status}.` };

    const data = await res.json().catch(() => null);
    const list = Array.isArray(data?.data) ? data.data : [];
    if (!list.length) return { ok: false, models: [], detail: 'OpenRouter returned no models.' };
    return { ok: true, models: list, detail: '' };
  })();
}

function openrouterCatalogRaw({ force = false } = {}) {
  const key = openrouterApiKey();
  return cachedLookup(
    'openrouter',
    `${openrouterBase()}|${fingerprintKey(key)}`,
    () => loadOpenrouterCatalog(key),
    { force, ttl: OPENROUTER_CATALOG_TTL_MS },
  );
}

const DESCRIPTION_MAX = 160;

/** One tidy line: no markup, no newlines, ~160 chars. Always a string. */
function shortDescription(value) {
  const text = String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= DESCRIPTION_MAX) return text;
  const cut = text.slice(0, DESCRIPTION_MAX - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > 80 ? cut.slice(0, space) : cut).replace(/[\s.,;:—-]+$/, '')}…`;
}

function openrouterEntryFromRaw(raw) {
  const id = String(raw?.id || '');
  const pricing = openrouterPricing(raw?.pricing);
  const supportsTools = openrouterSupportsTools(raw);
  const supportsStreaming = typeof raw?.supports_streaming === 'boolean'
    ? raw.supports_streaming
    : (typeof raw?.streaming === 'boolean' ? raw.streaming : null);
  return {
    ...entry({
      id: `openrouter/${id}`,
      provider: 'openrouter',
      name: textOrNull(raw?.name) || id,
      available: supportsTools,
      kind: 'hosted',
      contextLength: intOrNull(raw?.context_length ?? raw?.top_provider?.context_length),
      supportsTools,
      supportsStreaming,
      unavailableReason: supportsTools ? null : 'Model does not support tool calls.',
      pricing,
    }),
    coding: isCodingModel(id),
    description: shortDescription(raw?.description),
    free: !!pricing && pricing.promptPerM === 0 && pricing.completionPerM === 0,
  };
}

/**
 * id -> {contextLength, pricing, name} for enrichment. Best-effort: an empty
 * map just means curated entries list with null pricing.
 */
async function openrouterIndex({ force = false } = {}) {
  const raw = await withBudget(openrouterCatalogRaw({ force }), ENRICH_BUDGET_MS, { ok: false, models: [] });
  const index = new Map();
  if (!raw.ok) return index;
  for (const m of raw.models) {
    if (!m?.id) continue;
    index.set(String(m.id), {
      name: textOrNull(m.name) || String(m.id),
      contextLength: intOrNull(m.context_length ?? m.top_provider?.context_length),
      pricing: openrouterPricing(m.pricing),
      supportsTools: openrouterSupportsTools(m),
      supportsStreaming: typeof m.supports_streaming === 'boolean'
        ? m.supports_streaming
        : (typeof m.streaming === 'boolean' ? m.streaming : null),
    });
  }
  return index;
}

function openrouterEntry(modelId, index, { available = true, unavailableReason = null } = {}) {
  const meta = index?.get(modelId) || null;
  // Curated models predate the compatibility field; retain their historical
  // usable behavior until the provider supplies an explicit false.
  const supportsTools = meta ? meta.supportsTools !== false : true;
  const usable = available && supportsTools !== false;
  return entry({
    id: `openrouter/${modelId}`,
    provider: 'openrouter',
    name: meta?.name || modelId,
    available: usable,
    kind: 'hosted',
    contextLength: meta?.contextLength ?? null,
    supportsTools,
    supportsStreaming: meta?.supportsStreaming ?? null,
    pricing: meta?.pricing ?? null,
    unavailableReason: usable ? unavailableReason : (supportsTools === false ? 'Model does not support tool calls.' : unavailableReason),
  });
}

/* ------------------------------------------------------------------ *
 * mock
 * ------------------------------------------------------------------ */

function mockEntry() {
  return entry({
    id: 'mock/mock-coder',
    provider: 'mock',
    name: 'mock-coder',
    available: true,
    kind: 'mock',
    supportsTools: true,
  });
}

/* ------------------------------------------------------------------ *
 * GET /api/models  +  the `models` WS frame
 * ------------------------------------------------------------------ */

/** An id in the fallback chain that no provider could supply. */
function chainEntry(fullId, { orIndex, orKey, tags }) {
  const { provider, model } = parseModelId(fullId);

  if (provider === 'mock') return { ...mockEntry(), id: fullId, name: model || 'mock-coder' };

  if (provider === 'openrouter') {
    // With a key, OpenRouter serves any id — not just the curated four.
    return openrouterEntry(model, orIndex, {
      available: !!orKey,
      unavailableReason: orKey ? null : UNAVAILABLE.openrouterKey,
    });
  }

  if (provider === 'ollama') {
    // Ollama tags cloud-backed models with a cloud suffix (`qwen3.5:cloud`,
    // `gpt-oss:120b-cloud`). Match the same set the client guards on.
    const kind = /[:\-_]cloud$/i.test(model) ? 'cloud' : 'local';
    const reason = tags.ok
      ? `not installed — run \`ollama pull ${model}\``
      : UNAVAILABLE.ollamaDown;
    return entry({
      id: fullId,
      provider: 'ollama',
      name: model,
      available: false,
      kind,
      supportsTools: false,
      unavailableReason: reason,
    });
  }

  if (provider === 'gateway') {
    const connection = gatewayConnection();
    const available = !!connection && !!gatewayCache.models.some((item) => item.id === fullId && item.available);
    return entry({
      id: fullId, provider: 'gateway', name: model, available,
      kind: 'hosted', supportsTools: gatewayCache.models.find((item) => item.id === fullId)?.supportsTools ?? null, supportsStreaming: true,
      unavailableReason: available ? null : (!connection ? 'No AI endpoint is connected.' : 'Could not reach the connected AI endpoint or the model is unavailable.'),
    });
  }

  return entry({
    id: fullId,
    provider: provider || 'unknown',
    name: model || fullId,
    available: false,
    kind: 'hosted',
    unavailableReason: `unknown provider "${provider}"`,
  });
}

/**
 * The union of every usable model AND every id in config.fallbackChain.
 * @returns {Promise<object[]>}
 */
export async function listModels({ force = false } = {}) {
  const key = openrouterApiKey();
  const [orIndex, tags, gateway] = await Promise.all([
    key ? openrouterIndex({ force }) : Promise.resolve(new Map()),
    ollamaTags({ force }),
    gatewayIndex({ force }),
  ]);

  const models = [];
  const seen = new Set();
  const push = (m) => {
    if (!m || seen.has(m.id) || (!mockEnabled() && m.provider === 'mock')) return;
    seen.add(m.id);
    models.push(m);
  };

  if (key) {
    for (const id of CURATED_OPENROUTER_MODELS) push(openrouterEntry(id, orIndex));
  }

  for (const raw of tags.models) push(normalizeOllamaModel(raw));

  for (const model of gateway.models) push(model);

  push(mockEntry());

  // Chain ids the providers above could not supply — listed, but honest.
  for (const fullId of getConfig().fallbackChain || []) {
    if (typeof fullId !== 'string' || !fullId || seen.has(fullId)) continue;
    push(chainEntry(fullId, { orIndex, orKey: key, tags }));
  }

  return models;
}

/* ------------------------------------------------------------------ *
 * GET /api/models/catalog?provider=…
 * ------------------------------------------------------------------ */

/** Coding models first, then by id. */
function sortCatalog(models) {
  return models.sort((a, b) => {
    if (a.coding !== b.coding) return a.coding ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

/** Coding first, then cheapest prompt price, then id — free models float up. */
function sortByPrice(models) {
  const price = (m) => (Number.isFinite(m.pricing?.promptPerM) ? m.pricing.promptPerM : Infinity);
  return models.sort((a, b) => {
    if (a.coding !== b.coding) return a.coding ? -1 : 1;
    const diff = price(a) - price(b);
    if (diff) return diff < 0 ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

async function openrouterCatalog(force) {
  const raw = await openrouterCatalogRaw({ force });
  if (!raw.ok) return { provider: 'openrouter', ok: false, models: [], detail: raw.detail };

  const models = sortByPrice(
    raw.models.filter((m) => m?.id && openrouterSupportsTools(m)).map(openrouterEntryFromRaw),
  );
  const coding = models.filter((m) => m.coding).length;
  return {
    provider: 'openrouter',
    ok: true,
    models,
    detail: `${models.length} tool-capable models · ${coding} coding-focused.`,
  };
}

/**
 * Two groups (v5): what this machine already has, and what it could install.
 * `ok` still tracks the DAEMON — the library is browsable either way, so a
 * stopped daemon shows the list with Install disabled rather than nothing.
 */
async function ollamaCatalog(force) {
  const [tags, library] = await Promise.all([
    ollamaTags({ force, timeoutMs: OLLAMA_TEST_TIMEOUT_MS }),
    ollamaLibrary({ force }),
  ]);

  const installed = tags.ok ? sortCatalog(tags.models.map(ollamaCatalogEntry)) : [];
  const installedBases = new Set(installed.map((m) => baseName(m.name)));
  const libraryModels = sortCatalog(library.entries.map((raw) => libraryEntry(raw, installedBases, library.source)));

  return {
    provider: 'ollama',
    ok: tags.ok,
    // `models` stays the installed list so every pre-v5 reader keeps working.
    models: installed,
    installed,
    library: libraryModels,
    source: library.source, // "live" | "builtin"
    libraryDetail: library.detail,
    detail: tags.ok ? ollamaSummary(installed) : tags.detail,
  };
}

/**
 * Full discoverable list for a provider. Always resolves to
 * `{provider, ok, models, detail}` — an unreachable or keyless provider is
 * `ok:false` + `detail`, never an HTTP error.
 */
export async function getCatalog(provider, { force = false } = {}) {
  const name = String(provider || '').trim();
  switch (name) {
    case 'openrouter':
      return openrouterCatalog(force);
    case 'ollama':
      return ollamaCatalog(force);
    case 'gateway': {
      if (!gatewayConnection()) return { provider: 'gateway', ok: false, models: [], detail: 'Connect your OpenAI-compatible endpoint first.' };
      const result = await gatewayIndex({ force });
      return {
        provider: 'gateway', ok: result.ok, models: result.models,
        detail: result.ok ? `${result.models.length} models available from your endpoint.` : 'Could not reach the connected AI endpoint.',
      };
    }
    case 'mock':
      return { provider: 'mock', ok: mockEnabled(), models: mockEnabled() ? [{ ...mockEntry(), coding: false }] : [], detail: mockEnabled() ? 'Always ready — runs offline.' : 'Demo model is disabled in this app.' };
    default:
      return { provider: name, ok: false, models: [], detail: `Unknown provider "${name}".` };
  }
}

/* ------------------------------------------------------------------ *
 * POST /api/ollama/pull — one-click install (v5)
 * ------------------------------------------------------------------ */

/**
 * `gemma4:cloud`, `qwen2.5-coder:14b`, `library/foo` all pass; anything with a
 * capital, a space or a shell metacharacter does not. The `:` in the character
 * class is what makes the v7 cloud ids (`<name>:cloud`) valid — cloud adds go
 * through exactly the same endpoint as a download.
 */
export function isValidOllamaModelName(name) {
  return typeof name === 'string' && OLLAMA_MODEL_NAME_RE.test(name);
}

/** A `<name>:cloud` pull only writes a manifest — there is nothing to download. */
export function isCloudModelName(name) {
  return /:cloud$/i.test(String(name || ''));
}

/**
 * Percent needs a total, and the daemon interleaves total-less steps
 * ("verifying sha256 digest", "writing manifest") between layers — those carry
 * the last known percent forward so a progress bar never jumps backwards.
 */
function pullProgress(raw, lastPercent = 0) {
  const total = Number(raw?.total);
  const completed = Number(raw?.completed);
  const t = Number.isFinite(total) && total > 0 ? Math.round(total) : 0;
  const c = Number.isFinite(completed) && completed > 0 ? Math.round(completed) : 0;
  const done = raw?.status === 'success';
  let percent = lastPercent;
  if (done) percent = 100;
  else if (t) percent = Math.max(0, Math.min(100, Math.round((c / t) * 100)));
  return { status: textOrNull(raw?.status) || 'downloading', completed: c, total: t, percent };
}

/**
 * Proxy the local daemon's `POST /api/pull`, translating its newline-delimited
 * progress into our own `{status, completed, total, percent}` lines.
 *
 * `onProgress` is called per line. Resolves `{ok, error, status}` — `status` is
 * the HTTP status the caller should use when nothing was streamed yet. Never
 * throws: an unreachable daemon is a normal state with a readable message.
 */
export async function pullOllamaModel(model, onProgress, { signal } = {}) {
  const cloud = isCloudModelName(model);
  if (!isValidOllamaModelName(model)) {
    return { ok: false, started: false, status: 400, cloud, error: `"${String(model)}" is not a valid model name.` };
  }

  let res;
  try {
    res = await fetch(`${ollamaUrl()}/api/pull`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, stream: true }),
      signal: signal || AbortSignal.timeout(PULL_CONNECT_TIMEOUT_MS),
    });
  } catch {
    return {
      ok: false,
      started: false,
      status: 503,
      cloud,
      error: `${UNAVAILABLE.ollamaDown}. Start Ollama and try again.`,
    };
  }

  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => '');
    let detail = '';
    try {
      detail = JSON.parse(body)?.error || '';
    } catch {
      detail = body.slice(0, 200);
    }
    // 402 is the account answer, not a transport failure: "this model requires
    // an Ollama subscription". Keep the status AND the wording — a generic
    // "answered with 402" would send the user hunting for a bug that isn't one.
    const status = res.status === 404 || res.status === 401 || res.status === 402 ? res.status : 502;
    return {
      ok: false,
      started: false,
      status,
      cloud,
      error: detail || `Ollama answered with ${res.status}.`,
    };
  }

  // From here on the response is a live stream: report problems as lines.
  let buffer = '';
  let succeeded = false;
  let failure = '';
  let lastPercent = 0;

  const handleLine = (line) => {
    const text = line.trim();
    if (!text) return;
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      return; // a partial or non-JSON line is not worth failing the pull over
    }
    if (raw?.error) {
      failure = String(raw.error);
      return;
    }
    if (raw?.status === 'success') succeeded = true;
    const progress = pullProgress(raw, lastPercent);
    lastPercent = progress.percent;
    onProgress(progress);
  };

  // Chunks arrive as Uint8Array; decode with `stream:true` so a multi-byte
  // character split across two chunks still comes out whole.
  const decoder = new TextDecoder();
  try {
    for await (const chunk of res.body) {
      buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) handleLine(line);
      if (failure) break;
    }
    if (!failure) handleLine(buffer + decoder.decode());
  } catch (err) {
    if (!failure) failure = err?.name === 'AbortError' ? 'The download was cancelled.' : 'The download was interrupted.';
  }

  if (failure) return { ok: false, started: true, status: 200, cloud, error: failure };
  if (!succeeded) {
    const short = cloud ? 'The add stopped before Ollama confirmed it.' : 'The download ended before it finished.';
    return { ok: false, started: true, status: 200, cloud, error: short };
  }

  // The machine has a new model — make sure /api/models says so immediately.
  invalidateOllamaCache();
  return { ok: true, started: true, status: 200, cloud, error: '' };
}

/* ------------------------------------------------------------------ *
 * Connection test (powers the `test_provider` frame)
 * ------------------------------------------------------------------ */

export async function validateOpenRouterKey(value) {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!key || key.length > 512 || /[\s\r\n]/.test(key)) return { ok: false, detail: 'Enter a valid OpenRouter API key.' };
  try {
    const res = await fetch(`${openrouterBase()}/auth/key`, {
      headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(PROVIDER_TEST_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) return { ok: false, detail: 'That key was rejected. Check it and try again.' };
    if (!res.ok) return { ok: false, detail: 'OpenRouter is unavailable. Your previous key has not been changed.' };
    const data = await res.json();
    return data?.data && typeof data.data === 'object'
      ? { ok: true, detail: 'Connected to OpenRouter.' }
      : { ok: false, detail: 'OpenRouter returned an invalid key response.' };
  } catch {
    return { ok: false, detail: 'Could not verify the key with OpenRouter. Try again.' };
  }
}
async function testOpenRouter() { return validateOpenRouterKey(openrouterApiKey()); }

/**
 * Ollama truth, in one line:
 *   not reachable      -> "Ollama is not running."
 *   reachable, none    -> "Running, but no models are installed."
 *   reachable, N       -> "Running · N models (L local, C cloud)."
 * L may be 0 while `ok` stays true — the daemon is up, it just has nothing local.
 */
async function testOllama() {
  const tags = await ollamaTags({ force: true, timeoutMs: OLLAMA_TEST_TIMEOUT_MS });
  if (!tags.ok) return { ok: false, detail: `${UNAVAILABLE.ollamaDown}.` };
  return { ok: true, detail: ollamaSummary(tags.models.map(normalizeOllamaModel)) };
}

/** @returns {Promise<{ok: boolean, detail: string}>} — never throws, never leaks the key. */
export async function testProvider(provider) {
  switch (provider) {
    case 'openrouter': return testOpenRouter();
    case 'ollama': return testOllama();
    case 'gateway': {
      const connection = gatewayConnection();
      if (!connection) return { ok: false, detail: 'Connect your OpenAI-compatible endpoint first.' };
      try {
        const models = await discoverGatewayModels(connection);
        return models.some((item) => item.id === connection.model && item.supportsTools !== false)
          ? { ok: true, detail: 'Connected to your AI endpoint.' }
          : { ok: false, detail: 'The selected model is unavailable or does not support tool calls.' };
      } catch { return { ok: false, detail: 'Could not reach the connected AI endpoint.' }; }
    }
    case 'mock': return { ok: mockEnabled(), detail: mockEnabled() ? 'Always ready — runs offline.' : 'Demo model is disabled in this app.' };
    default: return { ok: false, detail: `Unknown provider "${provider}".` };
  }
}
