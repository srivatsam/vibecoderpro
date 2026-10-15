import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';
import { createAccess } from './server/access.js';
import { normalizeDeploymentProfile, deploymentPromptContext, createDeploymentReview, confirmDeploymentReview, getDeploymentReview, getDeploymentReviewFile, consumeDeploymentReview, inspectDeploymentProject } from './server/deployment.js';
import { createVercelPreview, validateVercelConnection } from './server/vercel-deploy.js';
import { registerDeploymentRoutes } from './server/deployment-routes.js';

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-deploy-')));
const projectRoot = path.join(root, 'project'), dataDir = path.join(root, 'state');
await fs.mkdir(projectRoot); await fs.mkdir(dataDir);
const connection = { token: 'test-platform-token', teamId: '' };
const profile = normalizeDeploymentProfile({ hosting: 'vercel', framework: 'static', vercelProjectId: 'prj_test', token: connection.token });
const originalFetch = globalThis.fetch;
let server;
try {
  assert.equal(profile.token, undefined);
  assert.equal(normalizeDeploymentProfile({ buildCommand: 'echo "token = \'hardcoded-sensitive-value\'" && npm run build' }).buildCommand, '');
  assert.equal(normalizeDeploymentProfile({ rootDirectory: '../../outside' }).rootDirectory, '.');
  assert.equal(deploymentPromptContext({ ...profile, buildCommand: 'do-not-send-to-model', password: 'private-password' }).includes('do-not-send'), false);
  await fs.writeFile(path.join(projectRoot, 'index.html'), '<h1>Hello</h1>');
  await fs.writeFile(path.join(projectRoot, '.env'), 'TOKEN=excluded-local-secret');
  await fs.writeFile(path.join(projectRoot, '.env.example'), 'PUBLIC_API_URL=example-value\nPRIVATE_API_KEY=placeholder');
  await fs.writeFile(path.join(projectRoot, '.gitignore'), 'ignored.json\n');
  await fs.mkdir(path.join(projectRoot, 'nested'));
  await fs.writeFile(path.join(projectRoot, 'nested/ignored.json'), '{"private":"ignored"}');
  await fs.writeFile(path.join(projectRoot, 'nested/.gitignore'), '/private.txt\n');
  await fs.writeFile(path.join(projectRoot, 'nested/private.txt'), 'ignored nested file');
  await fs.writeFile(path.join(projectRoot, 'credentials.json'), 'sensitive filename');
  const reviewArgs = { projectId: 'p_test', projectName: 'Test project', targetName: 'Cloud project', projectRoot, profile, credentialFingerprint: 'credentials-v1' };
  let review = await createDeploymentReview(reviewArgs);
  assert.deepEqual(review.files, ['index.html']);
  assert.equal(JSON.stringify(review).includes('excluded-local-secret'), false);
  const inspection = await inspectDeploymentProject(projectRoot, profile);
  assert.equal(inspection.framework, 'static');
  assert.deepEqual(inspection.requiredEnvSuggestions, ['PUBLIC_API_URL', 'PRIVATE_API_KEY']);
  const confirmed = await confirmDeploymentReview({ ...reviewArgs, reviewId: review.reviewId });
  assert.deepEqual(confirmed.uploadFiles.map(file => file.file), ['index.html']);
  await assert.rejects(confirmDeploymentReview({ ...reviewArgs, reviewId: review.reviewId, credentialFingerprint: 'different' }), error => error.status === 409);
  await assert.rejects(confirmDeploymentReview({ ...reviewArgs, reviewId: review.reviewId, profile: { ...profile, vercelProjectId: 'prj_other' } }), error => error.status === 409);
  await fs.writeFile(path.join(projectRoot, 'index.html'), '<h1>Changed after approval</h1>');
  assert.equal(getDeploymentReviewFile('p_test', review.reviewId, 'index.html').text, '<h1>Hello</h1>', 'Inspection shows immutable reviewed bytes');
  assert.equal(getDeploymentReviewFile('another-project', review.reviewId, 'index.html'), null);
  assert.equal(getDeploymentReviewFile('p_test', review.reviewId, '../.env'), null);
  await assert.rejects(confirmDeploymentReview({ ...reviewArgs, reviewId: review.reviewId }), error => error.status === 409);
  consumeDeploymentReview('p_test', review.reviewId); assert.equal(getDeploymentReview('p_test', review.reviewId), null);
  await fs.symlink(path.join(projectRoot, 'index.html'), path.join(projectRoot, 'link.html'));
  await assert.rejects(createDeploymentReview(reviewArgs), /symbolic link/); await fs.unlink(path.join(projectRoot, 'link.html'));
  await fs.writeFile(path.join(projectRoot, 'unsafe.png'), Buffer.concat([Buffer.from([0, 1]), Buffer.from('sk-or-v1-' + 'a'.repeat(32))]));
  await assert.rejects(createDeploymentReview(reviewArgs), /provider credential/); await fs.unlink(path.join(projectRoot, 'unsafe.png'));
  for (const secretSource of [
    'const token = "hardcoded-sensitive-value-123";',
    'const db = "postgres://admin:privatepassword@db.example/app";',
    'const key = "' + Buffer.from('{"alg":"HS256"}').toString('base64url') + '.' + Buffer.from('{"iss":"supabase","role":"service_role"}').toString('base64url') + '.signature";',
  ]) {
    await fs.writeFile(path.join(projectRoot, 'app-config.js'), secretSource);
    await assert.rejects(createDeploymentReview(reviewArgs), /provider credential/);
  }
  await fs.unlink(path.join(projectRoot, 'app-config.js'));
  await fs.writeFile(path.join(projectRoot, 'large.txt'), Buffer.alloc(2 * 1024 * 1024 + 1, 'x'));
  await assert.rejects(createDeploymentReview(reviewArgs), /larger than 2 MiB/); await fs.unlink(path.join(projectRoot, 'large.txt'));
  await fs.writeFile(path.join(projectRoot, 'vercel.json'), '{"env":{"TOKEN":"unsafe"}}');
  await assert.rejects(createDeploymentReview(reviewArgs), /secret-related/); await fs.unlink(path.join(projectRoot, 'vercel.json'));
  await fs.mkdir(path.join(projectRoot, 'app')); await fs.writeFile(path.join(projectRoot, 'app/index.html'), 'subfolder');
  const subReview = await createDeploymentReview({ ...reviewArgs, profile: { ...profile, rootDirectory: 'app' } });
  assert.deepEqual(subReview.files, ['app/index.html']);
  await fs.rm(path.join(projectRoot, 'app'), { recursive: true });

  let payload;
  const fakeDeploy = async (url, options) => {
    assert.equal(url.origin, 'https://api.vercel.com'); assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, `Bearer ${connection.token}`);
    payload = JSON.parse(options.body);
    return Response.json({ id: 'dpl_test', projectId: 'prj_test', url: 'test-preview.vercel.app', readyState: 'BUILDING', target: null });
  };
  await createVercelPreview({ connection, project: { id: 'prj_test', name: 'Cloud project' }, files: confirmed.uploadFiles, profile, fetchImpl: fakeDeploy });
  assert.equal(payload.target, undefined); assert.equal(payload.projectSettings.framework, null);
  assert.equal(JSON.stringify(payload).includes(connection.token), false);
  await assert.rejects(validateVercelConnection(connection, { fetchImpl: async () => Response.json({ error: { message: connection.token } }, { status: 401 }) }), error => !error.message.includes(connection.token));
  const unsafeUrl = await createVercelPreview({ connection, project: { id: 'prj_test', name: 'Cloud project' }, files: [], profile, fetchImpl: async () => Response.json({ id: 'dpl_test', projectId: 'prj_test', url: 'malicious.example', target: null }) });
  assert.equal(unsafeUrl.url, '', 'Unsafe URLs never become navigation links; the accepted deployment remains trackable');
  const queued = await createVercelPreview({ connection, project: { id: 'prj_test', name: 'Cloud project' }, files: [], profile, fetchImpl: async () => Response.json({ id: 'dpl_test', projectId: 'prj_test', readyState: 'QUEUED' }) });
  assert.equal(queued.id, 'dpl_test'); assert.equal(queued.url, '');

  process.env.HARNESS_CONFIG_PATH = path.join(dataDir, 'config.json');
  process.env.HARNESS_DATA_DIR = dataDir;
  const config = await import('./server/config.js');
  config.loadConfig(projectRoot);
  const project = config.activeProject();
  let cloudWrites = 0, busy = false;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.origin !== 'https://api.vercel.com') return originalFetch(input, options);
    if (url.pathname === '/v2/user') return Response.json({ user: { id: 'user_test' } });
    if (url.pathname === '/v9/projects') return Response.json({ projects: [{ id: 'prj_test', name: 'Cloud project', rootDirectory: null }], pagination: {} });
    if (url.pathname === '/v13/deployments' && options.method === 'POST') {
      cloudWrites++; const submitted = JSON.parse(options.body);
      assert.equal(submitted.target, undefined); assert.equal(submitted.project, 'prj_test');
      assert.equal(JSON.stringify(submitted).includes('excluded-local-secret'), false);
      return Response.json({ id: 'dpl_test', projectId: 'prj_test', url: 'test-preview.vercel.app', readyState: 'BUILDING', target: null });
    }
    if (url.pathname === '/v13/deployments/dpl_test') return Response.json({ id: 'dpl_test', projectId: 'prj_test', url: 'test-preview.vercel.app', readyState: 'READY' });
    throw new Error('Unexpected cloud request');
  };
  const app = express(); server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port, origin = `http://127.0.0.1:${port}`;
  app.use(createAccess({ host: '127.0.0.1', port, token: 'local-test-auth' }).middleware); app.use(express.json());
  registerDeploymentRoutes(app, { dataDir, ...config, projectBusy: () => busy, isSecureMode: () => process.env.VIBECODERPRO_GATEWAY_SECURE === '1' });
  const route = `/api/projects/${project.id}/deployment`;
  async function request(path, method = 'GET', body, headers = {}) {
    const response = await originalFetch(origin + path, { method, headers: { authorization: 'Bearer local-test-auth', 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() };
  }
  assert.equal((await request(route, 'GET', null, { authorization: '' })).status, 401);
  assert.equal((await request(route, 'GET', null, { origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await request('/api/deployments/vercel/connection', 'POST', connection)).status, 200);
  assert.equal((await fs.stat(path.join(dataDir, 'deployment-credentials.json'))).mode & 0o777, 0o600);
  assert.equal((await request(route, 'PUT', { profile: { ...profile, token: 'bad' } })).status, 400);
  assert.equal((await request(route, 'PUT', { profile: { ...profile, rootDirectory: '../' } })).status, 400);
  const saved = await request(route, 'PUT', { profile }); assert.equal(saved.status, 200); assert.equal(saved.data.readiness.ready, true);
  assert.equal((await request(route, 'PUT', { profile: { ...profile, buildCommand: 'echo "token = \'hardcoded-sensitive-value\'" && npm run build' } })).status, 400);
  assert.equal(JSON.stringify((await request(route)).data).includes('hardcoded-sensitive-value'), false);
  config.loadConfig(projectRoot); assert.equal(config.activeProject().deploymentProfile.hosting, 'vercel');
  assert.equal((await fs.readFile(process.env.HARNESS_CONFIG_PATH, 'utf8')).includes(connection.token), false);
  assert.equal((await request(route + '/preview', 'POST', {})).status, 400); assert.equal(cloudWrites, 0);
  review = (await request(route + '/review', 'POST', {})).data;
  assert.equal((await request(route + '/review/' + review.reviewId + '/file?path=index.html')).data.file, 'index.html');
  assert.equal((await request(route + '/review/' + review.reviewId + '/file?path=../.env')).status, 404);
  await fs.writeFile(path.join(projectRoot, 'index.html'), 'changed again');
  assert.equal((await request(route + '/preview', 'POST', { reviewId: review.reviewId, confirmed: true })).status, 409); assert.equal(cloudWrites, 0);
  review = (await request(route + '/review', 'POST', {})).data;
  process.env.VIBECODERPRO_GATEWAY_SECURE = '1'; process.env.VIBECODERPRO_DEPLOYMENT_CONNECTION_JSON = JSON.stringify(connection); process.env.HARNESS_PROJECT_CAPABILITY = 'native-capability';
  assert.equal((await request('/api/deployments/vercel/connection', 'POST', connection)).status, 403);
  assert.equal((await request(route + '/preview', 'POST', { reviewId: review.reviewId, confirmed: true })).status, 403);
  const authorization = crypto.createHmac('sha256', 'native-capability').update(`deploy:preview:${review.reviewId}:${review.digest}`).digest('hex');
  const deploymentBody = { reviewId: review.reviewId, confirmed: true, desktopAuthorization: authorization };
  busy = true; assert.equal((await request(route + '/preview', 'POST', deploymentBody)).status, 409); busy = false;
  const parallel = await Promise.all([request(route + '/preview', 'POST', deploymentBody), request(route + '/preview', 'POST', deploymentBody)]);
  assert.equal(parallel.filter(result => result.status === 200).length, 1);
  assert.ok(parallel.some(result => [409, 410].includes(result.status))); assert.equal(cloudWrites, 1);
  assert.equal((await request(route + '/preview', 'POST', deploymentBody)).status, 410); assert.equal(cloudWrites, 1);
  assert.equal((await request(route + '/status')).data.latest.state, 'READY');
  assert.equal((await request('/api/projects/not-found/deployment')).status, 404);
  console.log('Deployment profiles, snapshots, exclusions, cloud contract, REST auth, native consent and replay checks passed');
} finally {
  globalThis.fetch = originalFetch;
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await fs.rm(root, { recursive: true, force: true });
}
