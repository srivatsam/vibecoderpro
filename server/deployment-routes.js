// Authenticated deployment API routes. UI-facing values are always sanitized.
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  confirmDeploymentReview,
  createDeploymentReview,
  deploymentReadiness,
  getDeploymentReview,
  getDeploymentReviewFile,
  normalizeDeploymentProfile,
  inspectDeploymentProject,
  consumeDeploymentReview,
} from './deployment.js';
import {
  clearVercelConnection,
  createVercelPreview,
  getVercelConnection,
  getVercelDeployment,
  listVercelProjects,
  setVercelConnection,
  validateVercelConnection,
  vercelCredentialFingerprint,
} from './vercel-deploy.js';

const PROFILE_FIELDS = new Set([
  'hosting', 'backend', 'framework', 'rootDirectory', 'buildCommand', 'outputDirectory',
  'requiredEnv', 'vercelProjectId', 'supabaseProjectRef',
]);
const latestByProject = new Map();
const deployingProjects = new Set();

function publicConnection(connection) {
  return { connected: !!connection, teamId: connection?.teamId || '' };
}

function safeStatus(error) {
  const status = Number(error?.status);
  return status >= 400 && status <= 599 ? status : 400;
}

function responseError(res, error, fallback) {
  const status = safeStatus(error);
  const safeReviewError = /^Deployment review blocked|^The deployment root|^The project folder/.test(error?.message || '');
  const message = error?.status || safeReviewError ? String(error.message || fallback) : fallback;
  return res.status(status).json({ error: message });
}

function deploymentAuthorization(capability, reviewId, digest) {
  if (!capability) return '';
  return createHmac('sha256', capability).update(`deploy:preview:${reviewId}:${digest}`).digest('hex');
}

function validDesktopAuthorization(supplied, expected) {
  if (!expected || !/^[a-f0-9]{64}$/i.test(String(supplied || ''))) return false;
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(String(supplied), 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

function requireProject(getProject, id, res) {
  const project = getProject(id);
  if (project) return project;
  res.status(404).json({ error: 'Project not found.' });
  return null;
}

async function remoteProjectFor(profile, connection) {
  if (!connection || !profile.vercelProjectId) return null;
  const projects = await listVercelProjects(connection);
  return projects.find((project) => project.id === profile.vercelProjectId) || null;
}

async function connectionAndProjects(dataDir) {
  const connection = getVercelConnection(dataDir);
  if (!connection) return { connection: null, projects: [] };
  return { connection, projects: await listVercelProjects(connection) };
}

async function readinessFor(profile, project, connection, remoteProject) {
  const base = deploymentReadiness(profile, { projectRoot: project.path, connection: publicConnection(connection), remoteProject });
  const inspection = await inspectDeploymentProject(project.path, profile);
  if (!inspection.valid) { base.ready = false; base.blockers.push('Check the project root and package.json.'); }
  return { ...base, ...inspection, ready: base.ready, checks: [...inspection.checks,
    ...base.blockers.map(detail => ({ label: 'Deployment setup', status: 'error', detail })),
    ...base.warnings.map(detail => ({ label: 'Before deploying', status: 'warning', detail }))] };
}

export function registerDeploymentRoutes(app, dependencies) {
  const {
    dataDir,
    getProject,
    getProjectDeploymentProfile,
    setProjectDeploymentProfile,
    projectPath,
    isSecureMode = () => false,
    projectBusy = () => false,
    anyProjectBusy = () => false,
  } = dependencies;

  app.get('/api/deployments/activity', (_req, res) => res.json({ busy: anyProjectBusy() || deployingProjects.size > 0 }));

  app.get('/api/deployments/vercel/projects', async (_req, res) => {
    const connection = getVercelConnection(dataDir);
    if (!connection) return res.json({ projects: [], connected: false });
    try {
      const projects = await listVercelProjects(connection);
      res.json({ projects: projects.map(({ id, name }) => ({ id, name })), connected: true });
    } catch {
      res.status(502).json({ projects: [], connected: true, error: 'Could not load Vercel projects.' });
    }
  });

  app.post('/api/deployments/vercel/connection', async (req, res) => {
    if (isSecureMode()) return res.status(403).json({ error: 'Use the desktop secure connection flow.' });
    try {
      const connection = await validateVercelConnection(req.body);
      setVercelConnection(dataDir, connection);
      res.json(publicConnection(connection));
    } catch (error) { responseError(res, error, 'Could not validate the Vercel connection.'); }
  });

  app.delete('/api/deployments/vercel/connection', (req, res) => {
    if (isSecureMode()) return res.status(403).json({ error: 'Use the desktop secure connection flow.' });
    try {
      clearVercelConnection(dataDir);
      res.json(publicConnection(null));
    } catch { res.status(500).json({ error: 'Could not clear the Vercel connection.' }); }
  });

  app.get('/api/projects/:projectId/deployment', async (req, res) => {
    const project = requireProject(getProject, req.params.projectId, res);
    if (!project) return;
    const profile = getProjectDeploymentProfile(project.id) || normalizeDeploymentProfile();
    const connection = getVercelConnection(dataDir);
    let remoteProject = null;
    try { remoteProject = await remoteProjectFor(profile, connection); }
    catch { /* readiness below remains blocked without leaking provider detail */ }
    const readiness = await readinessFor(profile, project, connection, remoteProject);
    res.json({ profile, readiness, connection: publicConnection(connection), latest: latestByProject.get(project.id) || null });
  });

  app.put('/api/projects/:projectId/deployment', async (req, res) => {
    const project = requireProject(getProject, req.params.projectId, res);
    if (!project) return;
    const body = req.body?.profile;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !PROFILE_FIELDS.has(key))) {
      return res.status(400).json({ error: 'Invalid deployment profile.' });
    }
    const profile = normalizeDeploymentProfile(body);
    if (typeof body.buildCommand === 'string' && body.buildCommand.trim() !== profile.buildCommand) return res.status(400).json({ error: 'Use a short build command without credentials. Configure secret values on the platform.' });
    for (const key of ['rootDirectory', 'outputDirectory']) {
      const value = body[key];
      if (typeof value === 'string' && (/^(?:[/\\]|[A-Za-z]:)/.test(value) || value.split(/[\\/]/).some(part => part === '..'))) return res.status(400).json({ error: 'Choose a folder inside the project.' });
    }
    const connection = getVercelConnection(dataDir);
    let remoteProject = null;
    try { remoteProject = await remoteProjectFor(profile, connection); }
    catch { return res.status(502).json({ error: 'Could not verify the selected Vercel project.' }); }
    if (profile.vercelProjectId && connection && !remoteProject) return res.status(400).json({ error: 'Choose a Vercel project available to this account.' });
    try {
      const saved = setProjectDeploymentProfile(project.id, profile);
      const readiness = await readinessFor(saved, project, connection, remoteProject);
      res.json({ profile: saved, readiness, connection: publicConnection(connection), latest: latestByProject.get(project.id) || null });
    } catch { res.status(400).json({ error: 'Could not save the deployment profile.' }); }
  });

  app.post('/api/projects/:projectId/deployment/review', async (req, res) => {
    const project = requireProject(getProject, req.params.projectId, res);
    if (!project) return;
    const profile = getProjectDeploymentProfile(project.id) || normalizeDeploymentProfile();
    if (profile.hosting !== 'vercel') return res.status(400).json({ error: 'Choose Vercel as the hosting target first.' });
    const connection = getVercelConnection(dataDir);
    if (!connection) return res.status(400).json({ error: 'Connect a Vercel account first.' });
    try {
      const remoteProject = await remoteProjectFor(profile, connection);
      if (!remoteProject) return res.status(400).json({ error: 'Choose an existing Vercel project available to this account.' });
      const readiness = await readinessFor(profile, project, connection, remoteProject);
      if (!readiness.ready) return res.status(400).json({ error: readiness.blockers[0] });
      const review = await createDeploymentReview({
        projectId: project.id, projectName: project.name, projectRoot: projectPath(project.id),
        targetName: remoteProject.name, profile, credentialFingerprint: vercelCredentialFingerprint(connection),
      });
      res.json(review);
    } catch (error) { responseError(res, error, 'Could not review the project for deployment.'); }
  });

  app.get('/api/projects/:projectId/deployment/review/:reviewId', (req, res) => {
    const project = requireProject(getProject, req.params.projectId, res);
    if (!project) return;
    const review = getDeploymentReview(project.id, req.params.reviewId);
    if (!review) return res.status(404).json({ error: 'Deployment review not found or expired.' });
    res.json(review);
  });

  app.get('/api/projects/:projectId/deployment/review/:reviewId/file', (req, res) => {
    const project = requireProject(getProject, req.params.projectId, res);
    if (!project) return;
    const file = getDeploymentReviewFile(project.id, req.params.reviewId, req.query.path);
    if (!file) return res.status(404).json({ error: 'That file is not part of the current upload review.' });
    res.set('Cache-Control', 'no-store').json(file);
  });

  app.post('/api/projects/:projectId/deployment/preview', async (req, res) => {
    const project = requireProject(getProject, req.params.projectId, res);
    if (!project) return;
    if (req.body?.confirmed !== true || typeof req.body?.reviewId !== 'string') {
      return res.status(400).json({ error: 'Confirm the reviewed project before deploying.' });
    }
    const review = getDeploymentReview(project.id, req.body.reviewId);
    if (!review) return res.status(410).json({ error: 'Deployment review expired. Review the project again.' });
    if (isSecureMode()) {
      const expected = deploymentAuthorization(process.env.HARNESS_PROJECT_CAPABILITY, review.reviewId, review.digest);
      if (!validDesktopAuthorization(req.body.desktopAuthorization, expected)) return res.status(403).json({ error: 'This desktop deployment action is not authorized.' });
    }
    if (projectBusy(project.id) || deployingProjects.has(project.id)) return res.status(409).json({ error: 'Wait for the active operation before deploying.' });
    const profile = getProjectDeploymentProfile(project.id) || normalizeDeploymentProfile();
    const connection = getVercelConnection(dataDir);
    if (!connection) return res.status(400).json({ error: 'Connect a Vercel account first.' });
    deployingProjects.add(project.id);
    try {
      const confirmed = await confirmDeploymentReview({
        projectId: project.id, reviewId: review.reviewId, projectRoot: projectPath(project.id), profile,
        credentialFingerprint: vercelCredentialFingerprint(connection),
      });
      const remoteProject = await remoteProjectFor(profile, connection);
      if (!remoteProject) return res.status(409).json({ error: 'The selected Vercel project changed. Review again.' });
      const readiness = deploymentReadiness(profile, { projectRoot: project.path, connection: publicConnection(connection), remoteProject });
      if (!readiness.ready) return res.status(409).json({ error: readiness.blockers[0] });
      if (projectBusy(project.id)) return res.status(409).json({ error: 'Stop the active AI turn before deploying.' });
      consumeDeploymentReview(project.id, review.reviewId);
      const latest = await createVercelPreview({ connection, project: remoteProject, files: confirmed.uploadFiles, profile });
      latestByProject.set(project.id, latest);
      res.json({ ...latest, reviewId: review.reviewId });
    } catch (error) { responseError(res, error, 'Could not create a Vercel preview deployment. Review again before retrying.'); }
    finally { deployingProjects.delete(project.id); }
  });

  app.get('/api/projects/:projectId/deployment/status', async (req, res) => {
    const project = requireProject(getProject, req.params.projectId, res);
    if (!project) return;
    const latest = latestByProject.get(project.id) || null;
    if (!latest) return res.json({ latest: null });
    const profile = getProjectDeploymentProfile(project.id) || normalizeDeploymentProfile();
    const connection = getVercelConnection(dataDir);
    if (!connection) return res.status(400).json({ error: 'Connect a Vercel account first.' });
    try {
      const refreshed = await getVercelDeployment({ connection, projectId: profile.vercelProjectId, deploymentId: latest.id });
      latestByProject.set(project.id, refreshed);
      res.json({ latest: refreshed });
    } catch { res.status(502).json({ error: 'Could not load the Vercel deployment status.' }); }
  });
}
