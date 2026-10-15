// Fixed-origin Vercel API adapter. Never accepts a configurable API origin.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const API_ORIGIN = 'https://api.vercel.com';
const SECURE_MODE_ENV = 'VIBECODERPRO_GATEWAY_SECURE';
const CONNECTION_ENV = 'VIBECODERPRO_DEPLOYMENT_CONNECTION_JSON';
const ALLOWED_STATES = new Set(['BUILDING', 'READY', 'ERROR', 'CANCELED', 'QUEUED', 'INITIALIZING', 'UNKNOWN']);
let secureConnection;
let secureInitialized = false;

function genericVercelError(status = 0) {
  const error = new Error(status ? `Vercel request failed (${status}).` : 'Could not connect to Vercel.');
  if (status) error.status = status;
  return error;
}

export function normalizeVercelConnection(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid Vercel connection.');
  const token = typeof input.token === 'string' ? input.token.trim() : '';
  const teamId = typeof input.teamId === 'string' ? input.teamId.trim() : '';
  if (!token || token.length > 4096 || /[\u0000-\u001f\u007f]/.test(token) || teamId.length > 128 || /[\u0000-\u001f\u007f]/.test(teamId)) {
    throw new Error('Invalid Vercel connection.');
  }
  return { token, teamId };
}

function secureMode() { return process.env[SECURE_MODE_ENV] === '1'; }

function readSecureConnection() {
  if (secureInitialized) return secureConnection;
  secureInitialized = true;
  try {
    const parsed = JSON.parse(process.env[CONNECTION_ENV] || 'null');
    secureConnection = parsed ? normalizeVercelConnection(parsed) : null;
  } catch { secureConnection = null; }
  return secureConnection;
}

export function getVercelConnection(dataDir) {
  if (secureMode()) return readSecureConnection();
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dataDir, 'deployment-credentials.json'), 'utf8'));
    return normalizeVercelConnection(value);
  } catch { return null; }
}

export function setVercelConnection(dataDir, input) {
  const connection = normalizeVercelConnection(input);
  if (secureMode()) {
    secureConnection = connection;
    secureInitialized = true;
    return connection;
  }
  const destination = path.join(dataDir, 'deployment-credentials.json');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(connection)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, destination);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    throw new Error('Could not save the Vercel connection securely.', { cause: error });
  }
  return connection;
}

export function clearVercelConnection(dataDir) {
  if (secureMode()) {
    secureConnection = null;
    secureInitialized = true;
    delete process.env[CONNECTION_ENV];
    return;
  }
  try { fs.unlinkSync(path.join(dataDir, 'deployment-credentials.json')); }
  catch (error) { if (error?.code !== 'ENOENT') throw new Error('Could not clear the Vercel connection.'); }
}

export function vercelCredentialFingerprint(input) {
  const connection = normalizeVercelConnection(input);
  return createHash('sha256').update(JSON.stringify(connection)).digest('hex');
}

async function apiRequest(token, resource, { method = 'GET', body, teamId = '', fetchImpl = fetch, timeoutMs = 12_000 } = {}) {
  const url = new URL(resource, API_ORIGIN);
  if (teamId) url.searchParams.set('teamId', teamId);
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    });
  } catch { throw genericVercelError(); }
  if (!response.ok) throw genericVercelError(response.status);
  const result = await response.json().catch(() => null);
  if (!result || typeof result !== 'object') throw genericVercelError();
  return result;
}

/** Validate token and optional team membership; never include provider payloads in errors. */
export async function validateVercelConnection(input, { fetchImpl = fetch } = {}) {
  const connection = normalizeVercelConnection(input);
  const user = await apiRequest(connection.token, '/v2/user', { fetchImpl });
  if (!user?.user?.id && !user?.id) throw genericVercelError();
  if (connection.teamId) await apiRequest(connection.token, `/v2/teams/${encodeURIComponent(connection.teamId)}`, { fetchImpl });
  return connection;
}

function normalizeProject(raw) {
  if (!raw || typeof raw.id !== 'string' || !raw.id || typeof raw.name !== 'string' || !raw.name) return null;
  return { id: raw.id, name: raw.name, rootDirectory: typeof raw.rootDirectory === 'string' ? raw.rootDirectory : '.' };
}

export async function listVercelProjects(connectionInput, { fetchImpl = fetch } = {}) {
  const connection = normalizeVercelConnection(connectionInput);
  const projects = [];
  let next = '';
  for (let page = 0; page < 10; page++) {
    const query = new URLSearchParams({ limit: '100' });
    if (connection.teamId) query.set('teamId', connection.teamId);
    if (next) query.set('until', next);
    const data = await apiRequest(connection.token, `/v9/projects?${query}`, { fetchImpl });
    for (const raw of Array.isArray(data.projects) ? data.projects : []) {
      const item = normalizeProject(raw);
      if (item) projects.push(item);
    }
    next = String(data.pagination?.next || '');
    if (!next || projects.length >= 1000) break;
  }
  return projects;
}

function safeDeploymentUrl(value) {
  const raw = typeof value === 'string' ? value : '';
  let parsed;
  try { parsed = new URL(raw.startsWith('https://') ? raw : `https://${raw}`); } catch { return ''; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port ||
      !(parsed.hostname === 'vercel.app' || parsed.hostname.endsWith('.vercel.app')) || parsed.search || parsed.hash) return '';
  return `https://${parsed.host}${parsed.pathname}`;
}

function safeState(value) {
  const state = String(value || '').toUpperCase();
  return ALLOWED_STATES.has(state) ? state : 'UNKNOWN';
}

export async function createVercelPreview({ connection, project, files, profile, fetchImpl = fetch }) {
  const payload = {
    name: project.name,
    project: project.id,
    files,
    projectSettings: {
      ...(profile.framework !== 'auto' ? { framework: profile.framework === 'static' ? null : profile.framework } : {}),
      ...(profile.buildCommand ? { buildCommand: profile.buildCommand } : {}),
      ...(profile.outputDirectory ? { outputDirectory: profile.outputDirectory } : {}),
    },
  };
  // `target` is deliberately omitted: Vercel creates a preview deployment.
  const deployment = await apiRequest(connection.token, '/v13/deployments', {
    method: 'POST', body: payload, teamId: connection.teamId, fetchImpl,
  });
  if (deployment.projectId !== project.id || deployment.target === 'production') throw genericVercelError();
  const url = safeDeploymentUrl(deployment.url);
  if (typeof deployment.id !== 'string' || !deployment.id) throw genericVercelError();
  return { id: deployment.id, url, state: safeState(deployment.readyState || deployment.state) };
}

export async function getVercelDeployment({ connection, projectId, deploymentId, fetchImpl = fetch }) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(deploymentId || ''))) throw genericVercelError();
  const data = await apiRequest(connection.token, `/v13/deployments/${encodeURIComponent(deploymentId)}`, {
    teamId: connection.teamId, fetchImpl,
  });
  if (data.projectId !== projectId) throw genericVercelError();
  const url = safeDeploymentUrl(data.url);
  if (!data.id) throw genericVercelError();
  return { id: String(data.id), url, state: safeState(data.readyState || data.state) };
}
