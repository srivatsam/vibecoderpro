const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
class Element {
  constructor(tag = 'div') { this.tag = tag; this.children = []; this.listeners = {}; this.value = ''; this.checked = false; this.disabled = false; this.textContent = ''; }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  setAttribute() {}
  addEventListener(event, callback) { this.listeners[event] = callback; }
  async emit(event = 'click') { return this.listeners[event]?.(); }
}
function walk(root, predicate) { if (predicate(root)) return root; for (const child of root.children) { const found = walk(child, predicate); if (found) return found; } return null; }
(async () => {
  const nodes = Object.fromEntries(['deploymentBody', 'deployBtn', 'deploymentHeading', 'deploymentClose'].map(id => [id, new Element()]));
  let activeProject = { id: 'project_a', name: 'App A' }, onClose, approval = null, resolveApproval;
  const requests = [];
  const profile = { hosting: 'vercel', backend: 'none', framework: 'static', rootDirectory: '.', buildCommand: '', outputDirectory: '', requiredEnv: [], vercelProjectId: 'prj_test', supabaseProjectRef: '' };
  const review = { reviewId: 'review_test', digest: 'a'.repeat(64), files: ['index.html'], fileCount: 1, bytes: 42, targetName: 'App A preview', warnings: [] };
  const bridge = {
    project: () => activeProject, busy: () => false, open: callback => { onClose = callback; }, close: () => onClose?.(),
    request: async (url, options = {}) => {
      requests.push({ url, ...options });
      if (url.includes('/file?path=')) return { file: 'index.html', text: '<h1>Reviewed source</h1>', binary: false };
      if (url.endsWith('/projects')) return { projects: [{ id: 'prj_test', name: 'App A preview' }], connected: true };
      if (url.endsWith('/review')) return { ...review };
      if (url.endsWith('/preview')) return { id: 'deployment_1', url: 'https://app-a.vercel.app', state: 'READY' };
      return { profile: { ...profile }, connection: { connected: true }, readiness: { checks: [] }, latest: null };
    },
  };
  const context = vm.createContext({
    document: { getElementById: id => nodes[id], createElement: tag => new Element(tag) },
    window: { __hs: { deployment: bridge }, harnessDesktop: { isDesktop: true, requestDeploymentApproval: async () => approval } },
    URL, setTimeout: () => 1, clearTimeout() {},
  });
  vm.runInContext(fs.readFileSync('public/deploy.js', 'utf8'), context);
  const body = nodes.deploymentBody;
  const button = text => { const found = walk(body, node => node.tag === 'button' && node.textContent === text); assert.ok(found, text); return found; };
  const consent = () => { const found = walk(body, node => node.tag === 'input' && node.type === 'checkbox'); assert.ok(found); return found; };
  async function approveCheckbox() { const checkbox = consent(); checkbox.checked = true; await checkbox.emit('change'); }
  await nodes.deployBtn.emit(); await button('Review preview upload').emit();
  await button('index.html').emit();
  assert.ok(walk(body, node => node.tag === 'pre' && node.textContent === '<h1>Reviewed source</h1>'));
  assert.equal(button('Deploy preview').disabled, true, 'A review alone does not authorize upload');
  await approveCheckbox(); await button('Deploy preview').emit();
  assert.equal(requests.filter(request => request.url.endsWith('/preview')).length, 0, 'Canceling native consent never deploys');
  activeProject = { id: 'project_b', name: 'App B' }; approval = { authorization: 'host-grant' };
  await approveCheckbox(); await button('Deploy preview').emit();
  const upload = requests.find(request => request.url.endsWith('/preview'));
  assert.equal(upload.url, '/api/projects/project_a/deployment/preview', 'Project switching cannot redirect the reviewed upload');
  assert.equal(JSON.parse(upload.body).desktopAuthorization, 'host-grant');
  assert.equal(JSON.parse(upload.body).confirmed, true);

  await nodes.deploymentClose.emit(); activeProject = { id: 'project_a', name: 'App A' };
  await nodes.deployBtn.emit(); await button('Review preview upload').emit(); await approveCheckbox();
  context.window.harnessDesktop.requestDeploymentApproval = () => new Promise(resolve => { resolveApproval = resolve; });
  const inFlight = button('Deploy preview').emit();
  await Promise.resolve(); await Promise.resolve();
  await nodes.deploymentClose.emit(); resolveApproval({ authorization: 'late-grant' }); await inFlight;
  assert.equal(requests.filter(request => request.url.endsWith('/preview')).length, 1, 'Closing the panel cancels a pending consent flow');
  console.log('Deployment UI explicit consent, native cancellation and project-binding checks passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
