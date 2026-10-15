const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { registerDeploymentHandlers } = require('./server/deployment-native.cjs');

(async () => {
  const handlers = new Map();
  let trusted = true, working = false, answer = 0, prompts = 0, saved = null, cleared = false, requested;
  const review = { reviewId: 'review_1', digest: 'a'.repeat(64), projectName: 'Local project', targetName: 'Cloud project', fileCount: 2, bytes: 1234 };
  registerDeploymentHandlers({
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    assertIdle: async () => { if (!trusted || working) throw new Error('Unavailable'); },
    dialog: { showMessageBox: async (_window, options) => { prompts++; assert.match(options.message, /Local project/); assert.equal(options.defaultId, 0); return { response: answer }; } },
    getWindow: () => ({}), getOrigin: () => 'http://127.0.0.1:4310', getToken: () => 'local-access', getCapability: () => 'local-capability',
    validateConnection: async input => ({ token: input.token, teamId: 'team_1' }),
    saveConnection: async value => { saved = value; }, clearConnection: async () => { cleared = true; },
    fetchImpl: async (url, options) => { if (url.endsWith('/activity')) return { ok: true, json: async () => ({ busy: false }) }; requested = { url, options }; return { ok: true, json: async () => ({ ...review }) }; },
  });
  const consent = handlers.get('approve-deployment-preview');
  const input = { projectId: 'p_test', reviewId: 'review_1', projectName: 'Spoofed renderer label', fileCount: 0 };
  trusted = false; await assert.rejects(consent({}, input)); assert.equal(prompts, 0);
  trusted = true; working = true; await assert.rejects(consent({}, input)); assert.equal(prompts, 0);
  working = false;
  assert.equal(await consent({}, input), null);
  assert.equal(requested.url, 'http://127.0.0.1:4310/api/projects/p_test/deployment/review/review_1');
  assert.equal(requested.options.headers.authorization, 'Bearer local-access');
  assert.equal(requested.options.redirect, 'error');
  answer = 1;
  const approved = await consent({}, input);
  assert.equal(approved.authorization, crypto.createHmac('sha256', 'local-capability').update(`deploy:preview:review_1:${review.digest}`).digest('hex'));
  review.digest = 'invalid'; await assert.rejects(consent({}, input)); assert.equal(prompts, 2);
  const connection = await handlers.get('store-deployment-connection')({}, { token: 'private-platform-token' });
  assert.equal(saved.token, 'private-platform-token'); assert.equal(JSON.stringify(connection).includes(saved.token), false);
  await handlers.get('clear-deployment-connection')({}); assert.equal(cleared, true);
  console.log('Native deployment consent, host validation and credential masking checks passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
