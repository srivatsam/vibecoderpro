// Config state: config.json load/save, patching, project management, and the
// SANITIZED view sent to clients.
//
// SECURITY: `openrouterKey` is stored on disk but must never reach a client.
// Only `publicConfig()` is allowed to leave this process — it exposes
// `openrouterKeySet` plus the last 4 characters, never the key itself.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normalizeGatewayConnection } from './gateway.js';
import { normalizeDeploymentProfile } from './deployment.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');

// When installed as a package (`npx vibecoderpro` / `npm i -g`) the package
// directory is disposable, so state lives in ~/.vibecoderpro instead.
// Existing installs retain their original state directory after the rename.
const INSTALLED = ROOT.split(path.sep).includes('node_modules');
const renamedState = path.join(os.homedir(), '.vibecoderpro');
const legacyState = path.join(os.homedir(), '.harness-studio');
const STATE_DIR = INSTALLED
  ? (!fs.existsSync(renamedState) && fs.existsSync(legacyState) ? legacyState : renamedState)
  : ROOT;

// HARNESS_CONFIG_PATH / HARNESS_DATA_DIR let tests run against throwaway state.
export const CONFIG_PATH = process.env.HARNESS_CONFIG_PATH || path.join(STATE_DIR, 'config.json');
export const DATA_DIR = process.env.HARNESS_DATA_DIR || path.join(STATE_DIR, '.data');

export const DEFAULT_CONFIG = {
  projects: [],
  activeProject: '',
  fallbackChain: [
    'openrouter/deepseek/deepseek-chat',
    'openrouter/qwen/qwen3-coder',
  ],
  routingVersion: 2,
  approvalMode: 'ask',
  openrouterKey: '',
  gatewayConnection: null,
  onboarded: false,
};

// Private managed desktop builds use the offline model until a protected
// hosted-model service is available. This switch is supplied only by the
// desktop host process; ordinary community installs keep their normal setup.
export function isManagedDesktop() {
  return process.env.VIBECODERPRO_MANAGED_DESKTOP === '1';
}
export function mockEnabled() { return process.env.VIBECODERPRO_DISABLE_MOCK !== '1'; }
export function managedAIEnabled() {
  return isManagedDesktop() && process.env.VIBECODERPRO_MANAGED_AI === '1' && !!process.env.VIBECODERPRO_MANAGED_TOKEN;
}

let config = { ...DEFAULT_CONFIG };
let lastSavedConfig = structuredClone(config);
let secureGatewayConnection = null;

// The project that pre-v3 sessions (no `projectId` on disk) belong to.
let legacyProjectId = '';

export function getConfig() {
  return config;
}

export function gatewaySecureMode() { return process.env.VIBECODERPRO_GATEWAY_SECURE === '1'; }

/** Raw credentials are process-local and must never be sent through publicConfig(). */
export function gatewayConnection() {
  if (gatewaySecureMode()) return secureGatewayConnection;
  return config.gatewayConnection || null;
}

export function setGatewayConnection(connection) {
  const normalized = normalizeGatewayConnection(connection);
  if (gatewaySecureMode()) {
    secureGatewayConnection = normalized;
    return normalized;
  }
  config.gatewayConnection = normalized;
  saveConfig();
  return normalized;
}

export function clearGatewayConnection() {
  if (gatewaySecureMode()) {
    secureGatewayConnection = null;
    delete process.env.VIBECODERPRO_GATEWAY_CONNECTION_JSON;
    return;
  }
  config.gatewayConnection = null;
  saveConfig();
}

/** The project id that owns session files written before v3. */
export function legacyProject() {
  return legacyProjectId;
}

/* ------------------------------------------------------------------ *
 * Home jail (shared by /api/browse and add_project)
 * ------------------------------------------------------------------ */

export function homeDir() {
  const home = os.homedir();
  try {
    return fs.realpathSync(home);
  } catch {
    return home;
  }
}

/**
 * Resolve a browse target and refuse anything outside the user's home folder.
 * Throws an Error carrying `.status = 403` so HTTP callers can pass it straight
 * through and WS callers can turn it into an `error` frame.
 */
export function resolveInHome(given) {
  const home = homeDir();
  const raw = typeof given === 'string' && given.trim() ? given.trim() : home;
  let target = path.resolve(home, raw);
  try {
    target = fs.realpathSync(target); // symlinks must not hop the jail
  } catch {
    // Non-existent path: the prefix check below still applies.
  }
  const rel = path.relative(home, target);
  if (rel && (rel.startsWith('..') || path.isAbsolute(rel))) {
    const err = new Error('That folder is outside your home folder.');
    err.status = 403;
    throw err;
  }
  return { home, target };
}

/* ------------------------------------------------------------------ *
 * Projects
 * ------------------------------------------------------------------ */

export function makeProjectId() {
  return `p_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
}

function realpathOrSelf(abs) {
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

/** Resolve + create a workspace folder (CLI arg and legacy migration only). */
export function resolveWorkspace(p) {
  const abs = path.resolve(p);
  try {
    fs.mkdirSync(abs, { recursive: true });
    return fs.realpathSync(abs); // keeps /var vs /private/var comparisons honest on macOS
  } catch {
    return abs;
  }
}

export function projectName(abs, given) {
  const name = typeof given === 'string' ? given.trim() : '';
  return name || path.basename(abs) || abs;
}

function makeProject(abs, name) {
  return { id: makeProjectId(), name: projectName(abs, name), path: abs, addedAt: Date.now(), deploymentProfile: normalizeDeploymentProfile() };
}

function normalizeProject(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const given = typeof raw.path === 'string' ? raw.path.trim() : '';
  if (!given) return null;
  const abs = realpathOrSelf(path.resolve(given));
  const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.id) ? raw.id : makeProjectId();
  return {
    id,
    name: projectName(abs, raw.name),
    path: abs,
    addedAt: Number.isFinite(raw.addedAt) ? raw.addedAt : Date.now(),
    deploymentProfile: normalizeDeploymentProfile(raw.deploymentProfile),
  };
}

export function listProjects() {
  return config.projects.map((p) => ({ ...p }));
}

export function getProject(id) {
  if (typeof id !== 'string' || !id) return null;
  return config.projects.find((p) => p.id === id) || null;
}

export function getProjectDeploymentProfile(id) {
  const project = getProject(id);
  return project ? normalizeDeploymentProfile(project.deploymentProfile) : null;
}

export function setProjectDeploymentProfile(id, profile) {
  const project = getProject(id);
  if (!project) throw new Error(`Project ${id} not found.`);
  project.deploymentProfile = normalizeDeploymentProfile(profile);
  saveConfig();
  return structuredClone(project.deploymentProfile);
}

export function activeProject() {
  return getProject(config.activeProject) || config.projects[0] || null;
}

/** Absolute root of a project, falling back to the active one. */
export function projectPath(id) {
  const project = getProject(id) || activeProject();
  return project ? project.path : process.cwd();
}

/**
 * Add (or re-select) a project. The folder must already exist and live inside
 * the user's home folder — same jail as /api/browse.
 * @returns {{project: object, created: boolean}}
 */
export function addProject(givenPath, name, { allowOutsideHome = false } = {}) {
  const raw = typeof givenPath === 'string' ? givenPath.trim() : '';
  if (!raw) throw new Error('No folder given.');

  const { target } = allowOutsideHome ? { target: realpathOrSelf(path.resolve(raw)) } : resolveInHome(raw); // desktop bridge may authorize external folders
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new Error(`That folder does not exist: ${raw}`);
  }
  if (!stat.isDirectory()) throw new Error('That path is not a folder.');
  try {
    fs.accessSync(target, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    throw new Error('VibeCoderPro needs read and write permission for that folder. Choose another folder or allow access in system settings.');
  }

  const existing = config.projects.find((p) => p.path === target);
  if (existing) {
    if (typeof name === 'string' && name.trim()) existing.name = name.trim();
    config.activeProject = existing.id;
    saveConfig();
    return { project: { ...existing }, created: false };
  }

  const project = makeProject(target, name);
  config.projects.push(project);
  config.activeProject = project.id;
  saveConfig();
  return { project: { ...project }, created: true };
}

export function switchProject(id) {
  const project = getProject(id);
  if (!project) throw new Error(`Project ${id} not found.`);
  config.activeProject = project.id;
  saveConfig();
  return { ...project };
}

export function renameProject(id, name) {
  const project = getProject(id);
  if (!project) throw new Error(`Project ${id} not found.`);
  project.name = projectName(project.path, name);
  saveConfig();
  return { ...project };
}

/**
 * Remove a project from the list. The folder itself is never touched and its
 * sessions stay on disk (hidden). Removing the last project is refused.
 */
export function removeProject(id) {
  const project = getProject(id);
  if (!project) throw new Error(`Project ${id} not found.`);
  if (config.projects.length <= 1) {
    throw new Error('This is your last project — add another one before removing it.');
  }
  config.projects = config.projects.filter((p) => p.id !== id);
  if (config.activeProject === id) config.activeProject = config.projects[0].id;
  saveConfig();
  return { removed: { ...project }, activeProject: config.activeProject };
}

/* ------------------------------------------------------------------ *
 * Load / save
 * ------------------------------------------------------------------ */

export function loadConfig(cliWorkspace) {
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw new Error(`Could not read config at ${CONFIG_PATH}: ${err.message}`, { cause: err });
    }
    stored = {};
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    throw new Error(`Could not read config at ${CONFIG_PATH}: expected a JSON object.`);
  }
  config = { ...DEFAULT_CONFIG, ...stored };

  // Projects, de-duplicated by resolved path.
  const seen = new Set();
  config.projects = (Array.isArray(stored.projects) ? stored.projects : [])
    .map(normalizeProject)
    .filter((p) => {
      if (!p || seen.has(p.path)) return false;
      seen.add(p.path);
      return true;
    });

  // v2 -> v3 migration: a legacy `workspace` string becomes the sole project.
  const legacyWorkspace = typeof stored.workspace === 'string' ? stored.workspace.trim() : '';
  if (!config.projects.length && legacyWorkspace) {
    const project = makeProject(resolveWorkspace(legacyWorkspace));
    config.projects.push(project);
    config.activeProject = project.id;
    legacyProjectId = project.id;
  }
  delete config.workspace; // the key never survives a load

  // `vibecoderpro <dir>` selects (or adds) that folder. Not home-jailed:
  // the CLI arg comes from the user's own shell, not from the browser.
  if (typeof cliWorkspace === 'string' && cliWorkspace.trim()) {
    const abs = resolveWorkspace(cliWorkspace.trim());
    const existing = config.projects.find((p) => p.path === abs);
    if (existing) {
      config.activeProject = existing.id;
    } else {
      const project = makeProject(abs);
      config.projects.push(project);
      config.activeProject = project.id;
    }
  }

  // There is always at least one project.
  if (!config.projects.length) {
    const project = makeProject(resolveWorkspace(process.cwd()));
    config.projects.push(project);
    config.activeProject = project.id;
  }
  if (!getProject(config.activeProject)) config.activeProject = config.projects[0].id;
  if (!legacyProjectId) legacyProjectId = config.projects[0].id;

  if (!Array.isArray(config.fallbackChain) || !config.fallbackChain.length || !Array.isArray(stored.fallbackChain) || !stored.fallbackChain.length) {
    config.fallbackChain = isManagedDesktop()
      ? ['mock/mock-coder']
      : [...DEFAULT_CONFIG.fallbackChain];
  }
  // v1 shipped a local Ollama model in every fallback chain even when that
  // exact tag was not installed. Remove only that legacy default; users can
  // still add any model after Ollama reports its real id from /api/tags.
  if (!(Number(stored.routingVersion) >= 2)) {
    config.fallbackChain = config.fallbackChain.filter((id) => id !== 'ollama/qwen2.5-coder:14b');
    if (!config.fallbackChain.length) config.fallbackChain = [...DEFAULT_CONFIG.fallbackChain];
  }
  config.routingVersion = 2;
  // Remove obsolete per-turn budget settings from older previews.
  delete config.turnTokenBudget;
  delete config.turnCostBudgetUsd;
  if (!['ask', 'auto'].includes(config.approvalMode)) config.approvalMode = 'ask';
  config.openrouterKey = typeof config.openrouterKey === 'string' ? config.openrouterKey : '';
  if (gatewaySecureMode()) {
    config.gatewayConnection = null;
    try {
      const initial = JSON.parse(process.env.VIBECODERPRO_GATEWAY_CONNECTION_JSON || 'null');
      secureGatewayConnection = initial ? normalizeGatewayConnection(initial) : null;
    } catch {
      secureGatewayConnection = null;
    }
  } else {
    secureGatewayConnection = null;
    try {
      config.gatewayConnection = stored.gatewayConnection ? normalizeGatewayConnection(stored.gatewayConnection) : null;
    } catch {
      config.gatewayConnection = null;
    }
  }
  config.onboarded = isManagedDesktop() || config.onboarded === true;
  if (isManagedDesktop()) {
    const managedModel = managedAIEnabled() ? String(process.env.VIBECODERPRO_MANAGED_MODEL_ID || '') : '';
    const remaining = (config.fallbackChain || []).filter(id => !String(id).startsWith('openrouter/'));
    config.fallbackChain = managedModel
      ? [managedModel, ...remaining.filter(id => id !== managedModel)]
      : (remaining.length ? remaining : ['mock/mock-coder']);
  }
  if (!mockEnabled()) config.fallbackChain = config.fallbackChain.filter(id => !/^mock(?:\/|-|$)/i.test(id));
  saveConfig();
  return config;
}

export function saveConfig() {
  if (gatewaySecureMode()) {
    config.openrouterKey = '';
    config.gatewayConnection = null;
  }
  const previous = lastSavedConfig;
  const text = `${JSON.stringify(config, null, 2)}\n`;
  let tmp = '';
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    // 0600: the file can hold an API key.
    tmp = `${CONFIG_PATH}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, CONFIG_PATH);
    lastSavedConfig = structuredClone(config);
    return config;
  } catch (err) {
    if (tmp) {
      try { fs.unlinkSync(tmp); } catch {}
    }
    // Keep runtime state aligned with the last known durable state. Callers
    // receive the failure and can surface it instead of reporting success.
    config = structuredClone(previous);
    const failure = new Error(`Could not save config at ${CONFIG_PATH}: ${err.message}`, { cause: err });
    console.error('[config] could not save:', failure.message);
    throw failure;
  }
}

/**
 * Apply a client `set_config` patch. Unknown keys are ignored.
 * `{openrouterKey: null}` (or "") removes the stored key.
 * `{workspace}` re-points the ACTIVE project (kept for compatibility).
 */
export function applyConfigPatch(patch = {}) {
  if ((isManagedDesktop() || gatewaySecureMode()) && ('openrouterKey' in patch) &&
      (isManagedDesktop() || (typeof patch.openrouterKey === 'string' && patch.openrouterKey.trim()))) {
    throw new Error(gatewaySecureMode() ? 'Provider keys must use the desktop secure connection.' : 'Provider keys are unavailable in this managed desktop build.');
  }
  if (typeof patch.approvalMode === 'string' && ['ask', 'auto'].includes(patch.approvalMode)) {
    config.approvalMode = patch.approvalMode;
  }
  if (Array.isArray(patch.fallbackChain)) {
    config.fallbackChain = patch.fallbackChain.filter((x) => typeof x === 'string' && x && (mockEnabled() || !/^mock(?:\/|-|$)/i.test(x)));
  }
  if (typeof patch.workspace === 'string' && patch.workspace.trim()) {
    const abs = resolveWorkspace(patch.workspace.trim());
    const existing = config.projects.find((p) => p.path === abs);
    if (existing) {
      config.activeProject = existing.id;
    } else {
      const current = activeProject();
      if (current) {
        current.path = abs;
        current.name = path.basename(abs) || abs;
      }
    }
  }
  if (typeof patch.onboarded === 'boolean') {
    config.onboarded = patch.onboarded;
  }
  if ('openrouterKey' in patch) {
    config.openrouterKey = typeof patch.openrouterKey === 'string' ? patch.openrouterKey.trim() : '';
  }
  saveConfig();
  return config;
}

/** @returns {boolean} true when the stored key actually changed. */
export function setProviderKey(provider, key) {
  if (isManagedDesktop() || gatewaySecureMode()) throw new Error('Provider keys are unavailable in this managed desktop build.');
  if (provider !== 'openrouter') throw new Error(`Unknown provider "${provider}".`);
  const next = typeof key === 'string' ? key.trim() : '';
  const changed = next !== config.openrouterKey;
  config.openrouterKey = next;
  saveConfig();
  return changed;
}

export function completeOnboarding() {
  config.onboarded = true;
  saveConfig();
  return config;
}

/** Env wins over the UI-managed key. */
export function openrouterApiKey() {
  if (isManagedDesktop()) return managedAIEnabled() ? process.env.VIBECODERPRO_MANAGED_TOKEN : '';
  if (gatewaySecureMode()) return process.env.OPENROUTER_API_KEY || '';
  return process.env.OPENROUTER_API_KEY || config.openrouterKey || '';
}

export function openrouterKeyFromEnv() {
  return !isManagedDesktop() && !!process.env.OPENROUTER_API_KEY;
}

/**
 * The ONLY config shape that may be serialized to a client.
 * Never spread the raw config object into a frame or an HTTP response.
 */
export function publicConfig() {
  const managedConnected = isManagedDesktop() && !!process.env.VIBECODERPRO_MANAGED_TOKEN;
  const managedAI = managedAIEnabled();
  const key = isManagedDesktop() ? '' : openrouterApiKey();
  const last4 = key ? key.slice(-4) : '';
  const gateway = gatewayConnection();
  const active = activeProject();
  return {
    projects: listProjects(),
    activeProject: active ? active.id : '',
    // Legacy mirror of the active project's path — v2 clients still read it.
    workspace: active ? active.path : '',
    fallbackChain: [...(config.fallbackChain || [])],
    approvalMode: config.approvalMode,
    onboarded: !!config.onboarded,
    mockEnabled: mockEnabled(),
    managedDesktop: isManagedDesktop(),
    managedServiceConfigured: isManagedDesktop() && !!process.env.VIBECODERPRO_SERVICE_ORIGIN,
    managedConnected,
    managedAI,
    managedModel: managedAI ? process.env.VIBECODERPRO_MANAGED_MODEL_ID || '' : '',
    openrouterKeySet: !!key,
    openrouterKeyLast4: last4,
    openrouterKeyMasked: last4 ? `••••••••${last4}` : '',
    openrouterKeyFromEnv: openrouterKeyFromEnv(),
    gatewayConnection: gateway ? {
      baseUrl: gateway.baseUrl,
      model: gateway.model,
      keySet: !!gateway.key,
      keyLast4: gateway.key ? gateway.key.slice(-4) : '',
      provider: gateway.provider,
    } : null,
  };
}
