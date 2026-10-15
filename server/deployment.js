// Project deployment profiles and consent-bound source snapshots.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const PROFILE_DEFAULTS = Object.freeze({
  hosting: 'none', backend: 'none', framework: 'auto', rootDirectory: '.',
  buildCommand: '', outputDirectory: '', requiredEnv: [], vercelProjectId: '', supabaseProjectRef: '',
});
const MAX_FILES = 500;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const REVIEW_TTL_MS = 5 * 60_000;
const reviews = new Map();

const SOURCE_EXTENSIONS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.json', '.html', '.css', '.scss', '.sass', '.less',
  '.md', '.txt', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.avif', '.woff', '.woff2',
  '.ttf', '.otf', '.eot', '.wasm', '.xml', '.yml', '.yaml', '.toml', '.sql', '.py', '.go', '.rs',
  '.java', '.kt', '.swift', '.lock', '.prisma', '.graphql', '.gql', '.vue', '.svelte', '.astro', '.map',
]);
const SPECIAL_FILES = new Set(['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'composer.json', 'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum', 'requirements.txt', 'Pipfile', 'Pipfile.lock', 'tsconfig.json', 'jsconfig.json', 'vercel.json']);
const SKIP_DIRS = new Set(['.git', '.vercel', '.data', 'node_modules', 'vendor', 'dist', 'build', 'out', '.next', '.nuxt', '.output', '.cache', 'coverage', 'target', '.turbo', '.svelte-kit', '.astro']);
const SECRET_NAME = /(^|[._-])(secrets?|credentials?|tokens?|passwords?|private[-_.]?key|certificate|keystore|service[-_]?account)([._-]|$)|^(?:config\.json|id_rsa|id_ed25519)$|\.(?:pem|key|p12|pfx|cer|crt)$/i;
const SECRET_CONTENT = [
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
  /\bsk-(?:or-v1-)?[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[A-Z0-9]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\b(?:sb_secret_|sbp_|npm_|vcp_|vercel_)[A-Za-z0-9_-]{20,}\b/,
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis):\/\/[^\s/"'`]+:[^\s@"'`]+@[^\s"'`]+/i,
  /\b(?:OPENAI|OPENROUTER|ANTHROPIC|VERCEL|SUPABASE|AWS|GITHUB)_(?:API_)?(?:KEY|TOKEN|SECRET)\s*[:=]\s*['"]?[A-Za-z0-9_./+-]{16,}/i,
];

function boundedString(value, max, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const result = value.trim();
  return result.length <= max && !/[\0\r\n]/.test(result) ? result : fallback;
}

function safeRelativeDirectory(value, fallback = '.') {
  const candidate = boundedString(value, 256, fallback).replace(/\\/g, '/');
  if (!candidate || candidate.startsWith('/') || /^[A-Za-z]:/.test(candidate)) return fallback;
  const parts = candidate.split('/').filter((part) => part && part !== '.');
  if (parts.some((part) => part === '..' || part.startsWith('.'))) return fallback;
  if (parts.some((part) => !/^[A-Za-z0-9 _.-]{1,80}$/.test(part))) return fallback;
  return parts.length ? parts.join('/') : '.';
}

/** Normalize a config profile by copying only public, bounded fields. */
export function normalizeDeploymentProfile(input = {}) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const requiredEnv = Array.isArray(raw.requiredEnv)
    ? [...new Set(raw.requiredEnv.filter((name) => typeof name === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(name)))].slice(0, 100)
    : [];
  return {
    hosting: ['none', 'vercel', 'railway'].includes(raw.hosting) ? raw.hosting : PROFILE_DEFAULTS.hosting,
    backend: ['none', 'supabase'].includes(raw.backend) ? raw.backend : PROFILE_DEFAULTS.backend,
    framework: ['auto', 'nextjs', 'vite', 'static', 'node'].includes(raw.framework) ? raw.framework : PROFILE_DEFAULTS.framework,
    rootDirectory: safeRelativeDirectory(raw.rootDirectory),
    buildCommand: containsCredentialText(String(raw.buildCommand || '')) ? '' : boundedString(raw.buildCommand, 256),
    outputDirectory: safeRelativeDirectory(raw.outputDirectory, ''),
    requiredEnv,
    vercelProjectId: boundedString(raw.vercelProjectId, 128),
    supabaseProjectRef: /^[a-z0-9-]{0,64}$/.test(String(raw.supabaseProjectRef || '')) ? String(raw.supabaseProjectRef || '') : '',
  };
}

export function deploymentPromptContext(profileInput) {
  const profile = normalizeDeploymentProfile(profileInput);
  const lines = [
    `Hosting target: ${profile.hosting}.`,
    `Backend: ${profile.backend}.`,
    `Framework: ${profile.framework}.`,
    `Project root: ${profile.rootDirectory}.`,
  ];
  if (profile.outputDirectory) lines.push(`Build output directory: ${profile.outputDirectory}.`);
  if (profile.backend === 'supabase' && profile.supabaseProjectRef) lines.push(`Supabase project reference: ${profile.supabaseProjectRef}. Keep credentials in platform environment settings.`);
  if (profile.requiredEnv.length) lines.push(`Required environment variable names: ${profile.requiredEnv.join(', ')}. Values are managed outside source files.`);
  // Intentionally do not include buildCommand or any credentials in model context.
  return lines.join('\n');
}

function sha256(data) { return createHash('sha256').update(data).digest('hex'); }
function profileDigest(profile) { return sha256(JSON.stringify(normalizeDeploymentProfile(profile))); }
function credentialDigest(value) { return sha256(String(value || '')); }

function isHidden(relative) { return relative.split('/').some((part) => part.startsWith('.')); }
function isSecretPath(relative) { return relative.split('/').some((part) => SECRET_NAME.test(part)); }
function allowedFile(relative) {
  const name = path.posix.basename(relative);
  return SPECIAL_FILES.has(name) || SOURCE_EXTENSIONS.has(path.posix.extname(name).toLowerCase());
}

function globToRegExp(pattern, scope = '') {
  const rooted = pattern.startsWith('/');
  const normalized = pattern.replace(/^\//, '').replace(/\/$/, '');
  const escaped = normalized.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*').replace(/\?/g, '[^/]');
  const prefix = scope ? scope.replace(/[.+^${}()|[\]\\]/g, '\\$&') + '/' : '';
  return new RegExp(`^${prefix}${!rooted && !normalized.includes('/') ? '(?:.*/)?' : ''}(?:${escaped})(?:/.*)?$`);
}

function parseIgnore(text, scope) {
  const lines = String(text || '').split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#') && !line.startsWith('!'));
  if (lines.length > 500 || lines.some(line => line.length > 256 || /[\[\]\\]/.test(line))) throw new Error('Deployment review blocked because an ignore file uses unsupported patterns. Use simple paths or wildcards.');
  return lines.map(line => globToRegExp(line, scope));
}

function ignored(relative, patterns) { return patterns.some((pattern) => pattern.test(relative)); }

async function readIgnoreFiles(root, scope = '') {
  const patterns = [];
  for (const name of ['.gitignore', '.vercelignore']) {
    try {
      const file = path.join(root, name), stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024) throw new Error('Deployment review blocked because an ignore file is not a bounded regular file.');
      const handle = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const bytes = await handle.readFile();
        if (bytes.length > 64 * 1024) throw new Error('Deployment review blocked because an ignore file exceeds its limit.');
        patterns.push(...parseIgnore(bytes.toString('utf8'), scope));
      } finally { await handle.close(); }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return patterns;
}

function envExampleNames(text) {
  const names = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line);
    if (match) names.push(match[1]);
  }
  return [...new Set(names)].slice(0, 100);
}

function containsCredentialText(text) {
  const literals = /\b(?:[A-Za-z0-9_]*(?:api_?key|access_?token|auth_?token|secret|password|service_?role(?:_?key)?)[A-Za-z0-9_]*|token)["']?\s*[:=]\s*(['"`])([^'"`\r\n]{8,})\1/gi;
  let literal, hardcoded = false;
  while ((literal = literals.exec(text))) {
    if (!/^(?:your[-_ ]|example|placeholder|replace[-_ ]|<|\$\{)/i.test(literal[2])) { hardcoded = true; break; }
  }
  const jwt = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
  let match, privateJwt = false;
  while ((match = jwt.exec(text))) {
    try {
      const payload = JSON.parse(Buffer.from(match[0].split('.')[1], 'base64url'));
      // Legacy Supabase anonymous keys are deliberately public; service-role
      // keys and other embedded bearer tokens must not be uploaded.
      if (!(payload.iss === 'supabase' && payload.role === 'anon')) privateJwt = true;
    } catch { privateJwt = true; }
  }
  return hardcoded || privateJwt || SECRET_CONTENT.some((pattern) => pattern.test(text));
}

function assertNoSecrets(buffer, relative) {
  if (containsCredentialText(buffer.toString('utf8'))) {
    throw new Error(`Deployment review blocked because ${relative} appears to contain a private key or provider credential.`);
  }
}

function assertSafeVercelConfig(relative, buffer) {
  if (relative !== 'vercel.json') return;
  let value;
  try { value = JSON.parse(buffer.toString('utf8')); } catch { throw new Error('Deployment review blocked because vercel.json is invalid JSON.'); }
  if (String(value?.target || '').toLowerCase() === 'production' || value?.crons || value?.env || value?.build?.env || value?.builds) {
    throw new Error('Deployment review blocked because vercel.json contains production, cron, or secret-related settings.');
  }
}

async function assertNoSymlinkPath(projectRoot, rootDirectory) {
  const rootStat = await fs.lstat(projectRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('The project folder is not a regular directory.');
  let current = projectRoot;
  if (rootDirectory !== '.') {
    for (const part of rootDirectory.split('/')) {
      current = path.join(current, part);
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) throw new Error('The deployment root may not use symbolic links.');
    }
  }
  const realRoot = await fs.realpath(projectRoot);
  const realTarget = await fs.realpath(current);
  const relative = path.relative(realRoot, realTarget);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('The deployment root escapes the project folder.');
  return realTarget;
}

async function collectSnapshot(projectRoot, profileInput) {
  const profile = normalizeDeploymentProfile(profileInput);
  const root = await assertNoSymlinkPath(path.resolve(projectRoot), profile.rootDirectory);
  const ignoreRules = await readIgnoreFiles(root);
  const files = [];
  let bytes = 0;
  let excludedCount = 0;
  let scanned = 0;
  const exampleEnv = new Set();

  async function visit(directory, prefix = '', inheritedRules = ignoreRules) {
    if (prefix.split('/').length > 30) throw new Error('Deployment review blocked because the folder tree is too deep.');
    const rules = prefix ? [...inheritedRules, ...await readIgnoreFiles(directory, prefix)] : inheritedRules;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (++scanned > 10000) throw new Error('Deployment review blocked because the project contains too many entries. Narrow the app root folder.');
      if (/[\\\u0000-\u001f\u007f]/.test(entry.name)) throw new Error('Deployment review blocked because a filename contains unsupported characters.');
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Deployment review blocked because the project contains a symbolic link.');
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || isHidden(relative) || isSecretPath(relative) || ignored(relative, rules)) {
          excludedCount++;
          continue;
        }
        await visit(absolute, relative, rules);
        continue;
      }
      if (!entry.isFile()) { excludedCount++; continue; }
      if (relative === '.env.example') {
        const stat = await fs.lstat(absolute);
        if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('Deployment review blocked because .env.example exceeds its limit.');
        const handle = await fs.open(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        try {
          const opened = await handle.stat();
          if (opened.ino !== stat.ino) throw new Error('Deployment review blocked because .env.example changed while reading.');
          const example = await handle.readFile();
          if (example.length > 64 * 1024) throw new Error('Deployment review blocked because .env.example exceeds its limit.');
          envExampleNames(example.toString('utf8')).forEach(name => exampleEnv.add(name));
        } finally { await handle.close(); }
        excludedCount++;
        continue;
      }
      if (isHidden(relative) || isSecretPath(relative) || ignored(relative, rules) || !allowedFile(relative)) {
        excludedCount++;
        continue;
      }
      const stat = await fs.lstat(absolute);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Deployment review blocked because a source file changed while it was being read.');
      if (stat.size > MAX_FILE_BYTES) throw new Error(`Deployment review blocked because ${relative} is larger than 2 MiB.`);
      if (files.length >= MAX_FILES) throw new Error('Deployment review blocked because it contains more than 500 files.');
      if (bytes + stat.size > MAX_BYTES) throw new Error('Deployment review blocked because it is larger than 8 MiB.');
      let handle;
      let buffer;
      try {
        handle = await fs.open(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        const opened = await handle.stat();
        if (!opened.isFile() || opened.ino !== stat.ino) throw new Error('Deployment review blocked because a source file changed while it was being read.');
        buffer = await handle.readFile();
      } finally { await handle?.close(); }
      if (buffer.length > MAX_FILE_BYTES || bytes + buffer.length > MAX_BYTES) throw new Error('Deployment review blocked because the source changed beyond the snapshot size limits.');
      assertNoSecrets(buffer, relative);
      assertSafeVercelConfig(relative, buffer);
      const uploadPath = profile.rootDirectory === '.' ? relative : `${profile.rootDirectory}/${relative}`;
      files.push({ file: uploadPath, bytes: buffer.length, hash: sha256(buffer), data: buffer.toString('base64') });
      bytes += buffer.length;
    }
  }

  await visit(root);
  if (!files.length) throw new Error('Deployment review blocked because no supported source files were found.');
  const digest = sha256(JSON.stringify(files.map(({ file, hash }) => [file, hash])));
  return { files, digest, fileCount: files.length, bytes, excludedCount, exampleEnv: [...exampleEnv].sort() };
}

function cleanupReviews() {
  const now = Date.now();
  for (const [id, item] of reviews) if (item.expiresAt <= now) reviews.delete(id);
  while (reviews.size > 5) reviews.delete(reviews.keys().next().value);
}

function publicReview(item) {
  return {
    reviewId: item.reviewId, digest: item.digest, files: item.files.map((file) => file.file),
    fileCount: item.fileCount, bytes: item.bytes, excludedCount: item.excludedCount,
    projectName: item.projectName, targetName: item.targetName, warnings: [...item.warnings],
  };
}

export async function createDeploymentReview({ projectId, projectName, projectRoot, targetName, profile, credentialFingerprint = '' }) {
  cleanupReviews();
  const currentProfile = normalizeDeploymentProfile(profile);
  const snapshot = await collectSnapshot(projectRoot, currentProfile);
  const warnings = ['Preview builds run the reviewed project code on Vercel and may incur charges.'];
  if (currentProfile.requiredEnv.length || snapshot.exampleEnv.length) {
    warnings.push('Configure required environment values in Vercel; environment files are excluded from this upload.');
  }
  if (snapshot.excludedCount) warnings.push(`${snapshot.excludedCount} hidden, ignored, unsupported, or sensitive entries will be excluded.`);
  const record = {
    ...snapshot, reviewId: randomUUID(), projectId, projectName, targetName,
    profileDigest: profileDigest(currentProfile), credentialFingerprint: credentialDigest(credentialFingerprint),
    projectRoot: path.resolve(projectRoot), rootDirectory: currentProfile.rootDirectory,
    expiresAt: Date.now() + REVIEW_TTL_MS, warnings,
  };
  reviews.set(record.reviewId, record);
  cleanupReviews();
  return publicReview(record);
}

export function getDeploymentReview(projectId, reviewId) {
  cleanupReviews();
  const item = reviews.get(String(reviewId || ''));
  if (!item || item.projectId !== projectId) return null;
  return publicReview(item);
}

/** Inspect exactly the bytes approved for upload, never a fresh filesystem read. */
export function getDeploymentReviewFile(projectId, reviewId, file) {
  cleanupReviews();
  const item = reviews.get(reviewId);
  if (!item || item.projectId !== projectId || typeof file !== 'string') return null;
  const entry = item.files.find(entry => entry.file === file);
  if (!entry) return null;
  const buffer = Buffer.from(entry.data, 'base64');
  const binary = buffer.subarray(0, 8000).includes(0);
  return { file: entry.file, bytes: entry.bytes, hash: entry.hash, binary, text: binary ? null : buffer.toString('utf8') };
}

export function consumeDeploymentReview(projectId, reviewId) {
  const item = reviews.get(reviewId);
  if (item?.projectId === projectId) reviews.delete(reviewId);
}

/** Re-snapshot and compare all consent bindings immediately before upload. */
export async function confirmDeploymentReview({ projectId, reviewId, projectRoot, profile, credentialFingerprint }) {
  cleanupReviews();
  const item = reviews.get(String(reviewId || ''));
  if (!item || item.projectId !== projectId) throw Object.assign(new Error('Deployment review expired. Review the project again.'), { status: 410 });
  const normalized = normalizeDeploymentProfile(profile);
  if (item.projectRoot !== path.resolve(projectRoot) || item.profileDigest !== profileDigest(normalized) ||
      item.credentialFingerprint !== credentialDigest(credentialFingerprint) || item.rootDirectory !== normalized.rootDirectory) {
    throw Object.assign(new Error('The project, profile, or Vercel connection changed after review. Review it again.'), { status: 409 });
  }
  const latest = await collectSnapshot(projectRoot, normalized);
  if (latest.digest !== item.digest) throw Object.assign(new Error('Project files changed after review. Review the updated files before deploying.'), { status: 409 });
  return { ...publicReview(item), uploadFiles: item.files.map(({ file, data }) => ({ file, data, encoding: 'base64' })) };
}

export function deploymentReadiness(profileInput, { projectRoot, connection, remoteProject } = {}) {
  const profile = normalizeDeploymentProfile(profileInput);
  const blockers = [];
  const warnings = [];
  if (profile.hosting !== 'vercel') blockers.push('Choose Vercel as the hosting target for this preview workflow.');
  if (!connection?.connected) blockers.push('Connect a Vercel account.');
  if (!profile.vercelProjectId) blockers.push('Choose an existing Vercel project.');
  if (profile.vercelProjectId && !remoteProject) blockers.push('The selected Vercel project is not available to this account.');
  if (remoteProject && safeRelativeDirectory(remoteProject.rootDirectory || '.', '.') !== profile.rootDirectory) {
    blockers.push('The selected project root does not match its existing Vercel project settings.');
  }
  if (profile.requiredEnv.length) warnings.push('The configured environment variable values must already exist in the Vercel project.');
  if (projectRoot && !path.isAbsolute(projectRoot)) warnings.push('The project folder could not be resolved.');
  return { ready: blockers.length === 0, blockers, warnings, fileCount: 0, bytes: 0 };
}

/** Read bounded project metadata only; never read environment values. */
export async function inspectDeploymentProject(projectRoot, profileInput) {
  const profile = normalizeDeploymentProfile(profileInput);
  try {
    const root = await assertNoSymlinkPath(projectRoot, profile.rootDirectory);
    async function textFile(name, limit) {
      const file = path.join(root, name), stat = await fs.lstat(file).catch(() => null);
      if (!stat) return null;
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > limit) throw new Error('Invalid project metadata.');
      const handle = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const opened = await handle.stat();
        if (opened.ino !== stat.ino || opened.size > limit) throw new Error('Project metadata changed.');
        const bytes = await handle.readFile();
        if (bytes.length > limit) throw new Error('Project metadata exceeds its limit.');
        return bytes.toString('utf8');
      } finally { await handle.close(); }
    }
    const rawPackage = await textFile('package.json', 512 * 1024);
    const pkg = rawPackage ? JSON.parse(rawPackage) : null;
    const dependencies = { ...pkg?.dependencies, ...pkg?.devDependencies };
    const index = await fs.lstat(path.join(root, 'index.html')).catch(() => null);
    const detected = dependencies.next ? 'nextjs' : dependencies.vite ? 'vite' : index?.isFile() ? 'static' : pkg ? 'node' : 'unknown';
    const example = await textFile('.env.example', 64 * 1024);
    return {
      valid: true, framework: detected,
      suggestedBuildCommand: pkg?.scripts?.build ? 'npm run build' : '',
      suggestedOutputDirectory: detected === 'vite' ? 'dist' : '',
      requiredEnvSuggestions: envExampleNames(example || ''),
      checks: [{ label: 'Project folder', status: 'ok', detail: 'The selected folder is accessible.' },
        { label: 'Framework', status: detected === 'unknown' ? 'warning' : 'ok', detail: detected === 'unknown' ? 'Choose a framework or configure the Vercel project manually.' : `Detected ${detected}.` }],
    };
  } catch {
    return { valid: false, framework: 'unknown', checks: [{ label: 'Project folder', status: 'error', detail: 'Check the root folder and package.json. Symbolic links are not supported.' }], requiredEnvSuggestions: [] };
  }
}
