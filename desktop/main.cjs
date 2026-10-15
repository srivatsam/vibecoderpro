const { app, BrowserWindow, Menu, shell, dialog, ipcMain, safeStorage, crashReporter } = require('electron');
const { autoUpdater } = require('electron-updater');
const { spawn } = require('node:child_process');
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const providerVault = require('../server/provider-vault.cjs');
const { registerDeploymentHandlers } = require('../server/deployment-native.cjs');

let mainWindow = null;
let backend = null;
let studioPort = 0;
let previewPort = 0;
let quitting = false;
let starting = null;
let backendExited = false;
let desktopLogFile = '';
let manualUpdateCheck = false;
const projectCapability = crypto.randomBytes(32).toString('hex');
const secureKeyFile = () => path.join(app.getPath('userData'), 'openrouter-key.enc');
const logBuffer = [];
const credentialSecrets = new Set();
let gatewayConnection = null;
let deploymentConnection = null;
let restartingBackend = false;
const backendAccessToken = crypto.randomBytes(32).toString('hex');
const gatewayFile = () => path.join(app.getPath('userData'), 'ai-gateway.enc');
const deploymentFile = () => path.join(app.getPath('userData'), 'deployment-vercel.enc');
const gatewayModule = () => import(pathToFileURL(path.join(__dirname, '..', 'server', 'gateway.js')).href);
const releasePage = 'https://github.com/srivatsam/vibecoderpro/releases';
const manualUpdatesOnly = () => app.isPackaged && require('../package.json').communityUnsigned === true;
const manualUpdateState = () => ({ state: 'unavailable', message: 'Download community updates from GitHub Releases.' });
const secureStorageAvailable = () => safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== 'basic_text';
async function secureKeyRead() {
  if (!secureStorageAvailable()) return '';
  try { return safeStorage.decryptString(await fsp.readFile(secureKeyFile())); } catch { return ''; }
}
async function secureKeyWrite(value) {
  if (!secureStorageAvailable()) throw new Error('The operating system secure credential store is unavailable.');
  const file = secureKeyFile();
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  try {
    await fsp.writeFile(tmp, safeStorage.encryptString(String(value || '')), { mode: 0o600 });
    await fsp.chmod(tmp, 0o600);
    await fsp.rename(tmp, file);
  } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
}
async function secureKeyClear() { await fsp.rm(secureKeyFile(), { force: true }); }
async function migratePlaintextKey() {
  const configFile = path.join(app.getPath('userData'), 'config.json');
  let stored;
  try { stored = JSON.parse(await fsp.readFile(configFile, 'utf8')); } catch { return secureKeyRead(); }
  if (typeof stored.openrouterKey === 'string' && stored.openrouterKey.trim()) {
    if (!secureStorageAvailable()) throw new Error('Secure credential storage is unavailable. Remove the legacy plaintext OpenRouter key before starting the community app.');
    await secureKeyWrite(stored.openrouterKey.trim());
    stored.openrouterKey = '';
    const tmp = `${configFile}.secure-migration-${process.pid}`;
    try {
      await fsp.writeFile(tmp, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
      await fsp.chmod(tmp, 0o600);
      await fsp.rename(tmp, configFile);
    } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
  }
  return secureKeyRead();
}

app.setName('VibeCoderPro Community');
if (process.env.HARNESS_DESKTOP_USER_DATA) app.setPath('userData', path.resolve(process.env.HARNESS_DESKTOP_USER_DATA));
else {
  const legacyProfile = path.join(app.getPath('appData'), 'VibeCoderPro Community');
  if (!fs.existsSync(app.getPath('userData')) && fs.existsSync(legacyProfile)) app.setPath('userData', legacyProfile);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function workspacePath() {
  if (process.env.HARNESS_WORKSPACE) return process.env.HARNESS_WORKSPACE;
  const legacyWorkspace = path.join(app.getPath('documents'), 'Harness Projects');
  return fs.existsSync(legacyWorkspace) ? legacyWorkspace : path.join(app.getPath('documents'), 'VibeCoderPro Projects');
}
function logLine(line) {
  let clean = String(line);
  for(const key of [backendAccessToken, ...credentialSecrets])if(key)clean=clean.split(key).join('[REDACTED]');
  clean=clean.slice(0,2000);
  logBuffer.push(clean);
  if (logBuffer.length > 200) logBuffer.shift();
  if (desktopLogFile) fsp.appendFile(desktopLogFile, `${new Date().toISOString()} ${clean}${clean.endsWith('\n') ? '' : '\n'}`).catch(() => {});
  return clean;
}
async function initializeDiagnostics() {
  app.setAppLogsPath();
  await fsp.mkdir(app.getPath('logs'), { recursive: true });
  desktopLogFile = path.join(app.getPath('logs'), 'main.log');
  crashReporter.start({ uploadToServer: false, compress: false });
}
function diagnostics() {
  return { appVersion: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome,
    platform: process.platform, arch: process.arch, packaged: app.isPackaged, studioPort, previewPort,
    backendExited, workspace: workspacePath(), logs: logBuffer.slice(-100),
    logFile: desktopLogFile, crashDumpsPath: app.getPath('crashDumps'), generatedAt: new Date().toISOString() };
}
async function exportDiagnostics() {
  const result = await dialog.showSaveDialog(mainWindow, { title: 'Export VibeCoderPro diagnostics', defaultPath: 'vibecoderpro-diagnostics.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (result.canceled || !result.filePath) return { canceled: true };
  await fsp.writeFile(result.filePath, JSON.stringify(diagnostics(), null, 2), { mode: 0o600 });
  return { canceled: false, path: result.filePath };
}
function emitUpdate(state, detail = {}) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('harness-update', { state, ...detail });
}
function showAppMessage(options) {
  return mainWindow && !mainWindow.isDestroyed() ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options);
}
function setupUpdater() {
  if (!app.isPackaged) return;
  if (manualUpdatesOnly()) { emitUpdate('unavailable', { message: manualUpdateState().message }); return; }
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => emitUpdate('checking'));
  autoUpdater.on('update-available', async (info) => {
    manualUpdateCheck = false;
    emitUpdate('available', { version: info.version });
    const answer = await showAppMessage({ type: 'info', title: 'VibeCoderPro update',
      message: `VibeCoderPro ${info.version} is available.`, detail: 'Download it now and keep working while it finishes?',
      buttons: ['Later', 'Download'], defaultId: 1, cancelId: 0 });
    if (answer.response === 1) autoUpdater.downloadUpdate().catch((error) => emitUpdate('unavailable', { message: error.message }));
  });
  autoUpdater.on('update-not-available', async (info) => {
    emitUpdate('current', { version: info.version });
    if (manualUpdateCheck) await showAppMessage({ type: 'info', title: 'VibeCoderPro is up to date', message: `You have the latest version (${app.getVersion()}).` });
    manualUpdateCheck = false;
  });
  autoUpdater.on('download-progress', (progress) => emitUpdate('downloading', { percent: progress.percent }));
  autoUpdater.on('update-downloaded', async (info) => {
    emitUpdate('ready', { version: info.version });
    const answer = await showAppMessage({ type: 'info', title: 'Update ready',
      message: `VibeCoderPro ${info.version} is ready to install.`, buttons: ['Later', 'Restart now'], defaultId: 1, cancelId: 0 });
    if (answer.response === 1) autoUpdater.quitAndInstall(false, true);
  });
  autoUpdater.on('error', async (error) => {
    emitUpdate('unavailable', { message: error.message });
    if (manualUpdateCheck) await showAppMessage({ type: 'warning', title: 'Could not check for updates', message: 'VibeCoderPro could not reach the release server.', detail: error.message });
    manualUpdateCheck = false;
  });
  autoUpdater.checkForUpdates().catch((error) => emitUpdate('unavailable', { message: error.message }));
}
async function pickProjectFolder() {
  if (!mainWindow) return { canceled: true };
  let selected = '';
  if (!app.isPackaged && process.env.HARNESS_DESKTOP_SMOKE && process.env.HARNESS_DESKTOP_SMOKE_PICKER_PATH) {
    selected = path.resolve(process.env.HARNESS_DESKTOP_SMOKE_PICKER_PATH);
  } else {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Add a project folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths?.[0]) return { canceled: true };
    selected = path.resolve(result.filePaths[0]);
  }
  let real;
  try {
    real = await fsp.realpath(selected);
    const stat = await fsp.stat(real);
    if (!stat.isDirectory()) throw new Error('Selected path is not a folder.');
    await fsp.access(real, fs.constants.R_OK | fs.constants.W_OK);
  } catch (err) {
    throw new Error(`That folder cannot be used: ${err.message}`);
  }
  if (app.isPackaged || !(process.env.HARNESS_DESKTOP_SMOKE && process.env.HARNESS_DESKTOP_SMOKE_PICKER_PATH)) {
    const trust = await dialog.showMessageBox(mainWindow, {
      type: 'question', title: 'Trust project folder',
      message: `Trust “${path.basename(real)}”?`,
      detail: `${real}\n\nThe agent can read files in this folder. File changes follow your approval setting. Terminal commands require approval and can access beyond this folder. Cloud models may receive project content.`,
      buttons: ['Trust folder', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
    });
    if (trust.response !== 0) return { canceled: true };
  }
  const authorization = crypto.createHmac('sha256', projectCapability).update(real).digest('hex');
  return { canceled: false, path: real, name: path.basename(real) || real, authorization };
}
function allowedUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') &&
      [String(studioPort), String(previewPort)].includes(u.port);
  } catch { return false; }
}
function spawnBackend(workspace) {
  const server = path.resolve(__dirname, '..', 'server', 'index.js');
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', PORT: String(studioPort), PREVIEW_PORT: String(previewPort),
    HARNESS_CONFIG_PATH: path.join(app.getPath('userData'), 'config.json'), HARNESS_DATA_DIR: path.join(app.getPath('userData'), 'data'), HOST: '127.0.0.1', HARNESS_AUTH_TOKEN: backendAccessToken, VIBECODERPRO_GATEWAY_SECURE: '1', VIBECODERPRO_GATEWAY_CONNECTION_JSON: gatewayConnection ? JSON.stringify(gatewayConnection) : '', VIBECODERPRO_DEPLOYMENT_CONNECTION_JSON: deploymentConnection ? JSON.stringify(deploymentConnection) : '', HARNESS_PROJECT_CAPABILITY: projectCapability, HARNESS_REQUIRE_PROJECT_TRUST: '1' };
  delete env.ELECTRON_NO_ASAR;
  backend = spawn(process.execPath, [server], { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
  backend.stdout.on('data', (d) => { process.stdout.write(logLine(`[server] ${d}`)); });
  backend.stderr.on('data', (d) => { process.stderr.write(logLine(`[server] ${d}`)); });
  backend.on('error', (err) => dialog.showErrorBox('VibeCoderPro could not start', err.message));
  backend.on('exit', (code, sig) => { backendExited = true; if (!quitting && !restartingBackend) dialog.showErrorBox('VibeCoderPro stopped', `The local server exited (${code ?? sig ?? 0}).`); });
}
async function waitForServer() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try { const r = await fetch(`http://127.0.0.1:${studioPort}/api/health`); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('The local server did not become ready within 15 seconds.');
}
function makeWindow() {
  mainWindow = new BrowserWindow({ width: 1440, height: 950, minWidth: 980, minHeight: 700,
    backgroundColor: '#111318', webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false } });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => { if (allowedUrl(url) && url.startsWith(`http://127.0.0.1:${previewPort}/`)) shell.openExternal(url); else if (/^https?:\/\//.test(url) && !allowedUrl(url)) shell.openExternal(url); return { action: 'deny' }; });
  mainWindow.webContents.on('will-navigate', (event, url) => { if (!allowedUrl(url) || !url.startsWith(`http://127.0.0.1:${studioPort}/`)) { event.preventDefault(); if (/^https?:\/\//.test(url)) shell.openExternal(url); } });
  mainWindow.webContents.on('will-frame-navigate', (event, details) => {
    const url = details?.url || '';
    if (details?.isMainFrame) return;
    if (!allowedUrl(url) && url !== 'about:blank') event.preventDefault();
  });
  mainWindow.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  mainWindow.webContents.session.setPermissionCheckHandler(() => false);
  mainWindow.on('closed', () => { mainWindow = null; });
  return mainWindow;
}
async function desktopSmoke(win) {
  const target = process.env.HARNESS_DESKTOP_SMOKE;
  if (!target) return;
  const deadline = Date.now() + 15000;
  let ready = false; let meta = {};
  while (Date.now() < deadline) {
    meta = await win.webContents.executeJavaScript("({ready: document.readyState === 'complete' && !!window.__hs && !!window.__hs.state && window.__hs.state.connected && Array.isArray(window.__hs.state.projects), title: document.title, onboarding: !!document.querySelector('#onb:not(.hidden)')})").catch(() => ({}));
    ready = !!meta.ready;
    if (ready) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  let picker = null;
  if (!app.isPackaged && process.env.HARNESS_DESKTOP_SMOKE_PICKER_PATH) {
    picker = await win.webContents.executeJavaScript('window.harnessDesktop.pickProjectFolder()');
    ready = ready && picker?.canceled === false && picker?.path === await fsp.realpath(process.env.HARNESS_DESKTOP_SMOKE_PICKER_PATH) && /^[a-f0-9]{64}$/.test(picker?.authorization || '');
  }
  await win.webContents.executeJavaScript("(async()=>{if(document.fonts?.ready) await document.fonts.ready; const a=[...document.getAnimations()].filter(x=>x.playState==='running').map(x=>x.finished.catch(()=>{})); await Promise.race([Promise.all(a),new Promise(r=>setTimeout(r,2000))]); await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));})()", true).catch(() => {});
  const image = await win.webContents.capturePage();
  const pngPath = `${target}.png`;
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(pngPath, image.toPNG());
  await fsp.writeFile(target, JSON.stringify({ ready, title: meta.title || '', onboarding: !!meta.onboarding, pickerAuthorized: !!picker, studioPort, previewPort, url: win.webContents.getURL(), screenshot: pngPath }));
  setTimeout(() => ready ? app.quit() : app.exit(1), 100);
}
async function start() {
  deploymentConnection = await providerVault.read(deploymentFile(), safeStorage);
  if (deploymentConnection?.token) credentialSecrets.add(deploymentConnection.token);
  await fsp.mkdir(workspacePath(), { recursive: true });
  gatewayConnection = await providerVault.read(gatewayFile(), safeStorage);
  if(gatewayConnection?.key)credentialSecrets.add(gatewayConnection.key);
  const secureKey = await migratePlaintextKey();
  if(secureKey)credentialSecrets.add(secureKey);
  if(process.env.OPENROUTER_API_KEY)credentialSecrets.add(process.env.OPENROUTER_API_KEY);
  if (secureKey && !process.env.OPENROUTER_API_KEY) process.env.OPENROUTER_API_KEY = secureKey;
  studioPort = await freePort(); previewPort = await freePort();
  spawnBackend(workspacePath());
  await waitForServer();
  const win = makeWindow();
  await win.loadURL(`http://127.0.0.1:${studioPort}/`);
  desktopSmoke(win).catch((err) => { if (process.env.HARNESS_DESKTOP_SMOKE) { fs.mkdirSync(path.dirname(process.env.HARNESS_DESKTOP_SMOKE), { recursive: true }); fs.writeFileSync(process.env.HARNESS_DESKTOP_SMOKE, JSON.stringify({ ready: false, error: err.message })); stopBackend(); setTimeout(() => app.exit(1), 1000).unref(); } });
}
function stopBackend() { if (!backend || backendExited) return; quitting = true; backend.kill('SIGTERM'); setTimeout(() => { if (backend && !backendExited) backend.kill('SIGKILL'); }, 1000).unref(); }
function trustedRenderer(event) {
  try {
    const u = new URL(event.senderFrame?.url || '');
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && Number(u.port) === studioPort;
  } catch { return false; }
}
ipcMain.handle('pick-project-folder', async (event) => { if (!trustedRenderer(event)) throw new Error('Untrusted renderer.'); return pickProjectFolder(); });
ipcMain.handle('get-diagnostics', (event) => { if (!trustedRenderer(event)) throw new Error('Untrusted renderer.'); return diagnostics(); });
ipcMain.handle('export-diagnostics', (event) => { if (!trustedRenderer(event)) throw new Error('Untrusted renderer.'); return exportDiagnostics(); });
ipcMain.handle('check-for-updates', async (event) => {
  if (!trustedRenderer(event)) throw new Error('Untrusted renderer.');
  if (!app.isPackaged) return { state: 'unavailable', message: 'Updates are available in packaged builds.' };
  if (manualUpdatesOnly()) { await shell.openExternal(releasePage); return manualUpdateState(); }
  try { manualUpdateCheck = true; await autoUpdater.checkForUpdates(); return { state: 'checking' }; }
  catch (error) { return { state: 'unavailable', message: error.message }; }
});
ipcMain.handle('download-update', async (event) => {
  if (!trustedRenderer(event)) throw new Error('Untrusted renderer.');
  if (!app.isPackaged) return { state: 'unavailable' };
  if (manualUpdatesOnly()) return manualUpdateState();
  try { await autoUpdater.downloadUpdate(); return { state: 'downloading' }; }
  catch (error) { return { state: 'unavailable', message: error.message }; }
});
ipcMain.handle('install-update', (event) => { if (!trustedRenderer(event)) throw new Error('Untrusted renderer.'); if (manualUpdatesOnly()) return manualUpdateState(); if (app.isPackaged) autoUpdater.quitAndInstall(false, true); return { state: 'installing' }; });
ipcMain.handle('secure-provider-key', async (event, value) => { if (!trustedRenderer(event)) throw new Error('Untrusted renderer.');
  const key = String(value || '').trim();
  if (!key || key.length > 512 || /\s/.test(key)) throw new Error('Enter a valid OpenRouter API key.');
  const response = await fetch(`${(process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, '')}/auth/key`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(5000) }).catch(() => null);
  if (!response?.ok) throw new Error('OpenRouter could not verify that key. Your previous key has not been changed.');
  const result = await response.json().catch(() => null);
  if (!result?.data || typeof result.data !== 'object') throw new Error('OpenRouter returned an invalid key response.');
  await secureKeyWrite(key); process.env.OPENROUTER_API_KEY=key; credentialSecrets.add(key); return crypto.createHmac('sha256', projectCapability).update(`key:set:${crypto.createHash('sha256').update(key).digest('hex')}`).digest('hex'); });
ipcMain.handle('clear-secure-provider-key', async (event) => { if (!trustedRenderer(event)) throw new Error('Untrusted renderer.'); await secureKeyClear(); delete process.env.OPENROUTER_API_KEY; return crypto.createHmac('sha256', projectCapability).update('key:clear').digest('hex'); });
async function restartForGateway() {
  if(backend&&!backendExited){
    restartingBackend=true;const previous=backend;
    await new Promise(resolve=>{const timeout=setTimeout(()=>{previous.kill('SIGKILL');resolve();},5000);previous.once('exit',()=>{clearTimeout(timeout);resolve();});previous.kill('SIGTERM');});
  }
  restartingBackend=false;spawnBackend(workspacePath());await waitForServer();
}
async function gatewayState() {
  const result=await fetch(`http://127.0.0.1:${studioPort}/api/ai/gateway`,{headers:{authorization:`Bearer ${backendAccessToken}`},signal:AbortSignal.timeout(10000),redirect:'error'});
  if(!result.ok)throw new Error('The AI connection could not be loaded.');
  return result.json();
}
async function gatewayIdle(event) {
  if(!trustedRenderer(event))throw new Error('Untrusted renderer.');
  if(await mainWindow.webContents.executeJavaScript("window.__hs?.state?.status === 'working'"))throw new Error('Finish or stop the current turn before changing AI connections.');
}
ipcMain.handle('store-gateway-connection',async(event,input)=>{
  await gatewayIdle(event);
  const gateway = await gatewayModule();
  const next = await gateway.validateGatewayConnection(gateway.mergeGatewayConnection(input, gatewayConnection));
  await providerVault.write(gatewayFile(),next,safeStorage);gatewayConnection=next;credentialSecrets.add(next.key);
  await restartForGateway();return gatewayState();
});
ipcMain.handle('clear-gateway-connection',async(event)=>{
  await gatewayIdle(event);await providerVault.clear(gatewayFile());gatewayConnection=null;
  await restartForGateway();return gatewayState();
});
registerDeploymentHandlers({
  ipcMain, assertIdle: gatewayIdle, dialog, getWindow: () => mainWindow,
  getOrigin: () => `http://127.0.0.1:${studioPort}`,
  getToken: () => backendAccessToken, getCapability: () => projectCapability,
  validateConnection: async input => (await import(pathToFileURL(path.join(__dirname, '..', 'server', 'vercel-deploy.js')).href)).validateVercelConnection(input),
  saveConnection: async connection => {
    await providerVault.write(deploymentFile(), connection, safeStorage);
    deploymentConnection = connection;
    credentialSecrets.add(connection.token);
    await restartForGateway();
  },
  clearConnection: async () => {
    await providerVault.clear(deploymentFile());
    deploymentConnection = null;
    await restartForGateway();
  },
});
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); } });
  app.whenReady().then(async () => {
    if(process.platform==='darwin')app.dock?.setIcon(path.join(__dirname,'..','public','brand-icon.png'));
    await initializeDiagnostics();
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: 'VibeCoderPro', submenu: [{ role: 'about' }, { type: 'separator' },
      { label: 'Export diagnostics…', click: () => exportDiagnostics() },
      { label: 'Check for updates…', click: () => { if (manualUpdatesOnly()) return shell.openExternal(releasePage); if (!app.isPackaged) return showAppMessage({ type: 'info', message: 'Updates are checked in packaged builds.' }); manualUpdateCheck = true; return autoUpdater.checkForUpdates().catch(() => {}); } },
      { type: 'separator' }, { role: 'quit' }] }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }]));
    starting = start().finally(() => { starting = null; });
    await starting;
    setupUpdater();
  }).catch((err) => {
    if (process.env.HARNESS_DESKTOP_SMOKE) {
      fs.mkdirSync(path.dirname(process.env.HARNESS_DESKTOP_SMOKE), { recursive: true });
      fs.writeFileSync(process.env.HARNESS_DESKTOP_SMOKE, JSON.stringify({ ready: false, error: err.message }));
      stopBackend();
      app.exit(1);
      return;
    }
    dialog.showErrorBox('VibeCoderPro failed to start', err.stack || err.message);
    app.quit();
  });
  app.on('activate', () => { if (starting) return; if (!mainWindow && backend) { const win = makeWindow(); win.loadURL(`http://127.0.0.1:${studioPort}/`).catch(() => {}); } else if (!mainWindow) { starting = start().finally(() => { starting = null; }); } });
  app.on('before-quit', (event) => { if (!backend || backendExited || quitting) return; event.preventDefault(); stopBackend(); setTimeout(() => app.exit(0), 1200).unref(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
