// MIT. Native deployment credentials and explicit preview consent.
// The host supplies OS-backed storage; cloud credentials never reach renderer responses.
const crypto = require('node:crypto');

function registerDeploymentHandlers({ ipcMain, assertIdle, dialog, getWindow,
  getOrigin, getToken, getCapability, validateConnection, saveConnection,
  clearConnection, fetchImpl = globalThis.fetch }) {
  async function ensureIdle(event) {
    await assertIdle(event);
    const response = await fetchImpl(`${getOrigin()}/api/deployments/activity`, {
      headers: { authorization: `Bearer ${getToken()}` }, redirect: 'error', signal: AbortSignal.timeout(10000),
    }).catch(() => null);
    const activity = response?.ok ? await response.json().catch(() => null) : null;
    if (activity?.busy !== false) throw new Error('Finish or stop all active project work before changing deployment connections or deploying.');
  }
  ipcMain.handle('store-deployment-connection', async (event, input) => {
    await ensureIdle(event);
    const connection = await validateConnection(input);
    await ensureIdle(event);
    await saveConnection(connection);
    return { connected: true, teamId: connection.teamId || '' };
  });

  ipcMain.handle('clear-deployment-connection', async (event) => {
    await ensureIdle(event);
    await clearConnection();
    return { connected: false, teamId: '' };
  });

  ipcMain.handle('approve-deployment-preview', async (event, input = {}) => {
    await ensureIdle(event);
    const { projectId, reviewId } = input;
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(projectId || '') ||
        !/^[A-Za-z0-9_-]{1,100}$/.test(reviewId || '')) throw new Error('Review the upload again before deploying.');
    // Read authoritative review metadata locally. The renderer cannot choose
    // a different target or file count for the operating-system confirmation.
    const response = await fetchImpl(`${getOrigin()}/api/projects/${encodeURIComponent(projectId)}/deployment/review/${encodeURIComponent(reviewId)}`, {
      headers: { authorization: `Bearer ${getToken()}` },
      redirect: 'error', signal: AbortSignal.timeout(10000),
    }).catch(() => null);
    if (!response?.ok) throw new Error('The upload review expired. Review the files again.');
    const review = await response.json().catch(() => null);
    if (!review || review.reviewId !== reviewId || !/^[a-f0-9]{64}$/.test(review.digest || '') ||
        !Number.isSafeInteger(review.fileCount) || review.fileCount < 1 || review.fileCount > 500 ||
        !Number.isSafeInteger(review.bytes) || review.bytes < 1 || review.bytes > 8 * 1024 * 1024 ||
        typeof review.projectName !== 'string' || typeof review.targetName !== 'string') {
      throw new Error('The upload review could not be verified.');
    }
    await ensureIdle(event);
    const name = value => value.replace(/[\r\n\t]/g, ' ').slice(0, 120);
    const options = {
      type: 'question', title: 'Deploy preview?',
      message: `Deploy ${name(review.projectName)} to ${name(review.targetName)}?`,
      detail: `${review.fileCount} reviewed files (${Math.ceil(review.bytes / 1024)} KB) will be uploaded to Vercel. Inspect the source for secrets before approving; automated scanning is limited. Vercel will run this project's build code and may charge your account. This creates a preview deployment.`,
      buttons: ['Cancel', 'Deploy preview'], defaultId: 0, cancelId: 0, noLink: true,
    };
    const window = getWindow();
    const answer = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
    if (answer.response !== 1) return null;
    await ensureIdle(event);
    const capability = getCapability();
    if (!capability) throw new Error('Deployment authorization is unavailable.');
    return { authorization: crypto.createHmac('sha256', capability)
      .update(`deploy:preview:${reviewId}:${review.digest}`).digest('hex') };
  });
}

module.exports = { registerDeploymentHandlers };
