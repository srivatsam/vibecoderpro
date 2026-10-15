// Project-scoped deployment UI. Cloud tokens are transient input, never UI state.
(() => {
  const bridge = window.__hs.deployment;
  const body = document.getElementById('deploymentBody');
  let current = null;
  function node(tag, className, text) { const n = document.createElement(tag); if (className) n.className = className; if (text) n.textContent = text; return n; }
  function valid(s) { return current === s; }
  const endpoint = s => `/api/projects/${encodeURIComponent(s.project.id)}/deployment`;
  function link(text, href) { const a = node('a', 'deployment-link', text); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; }
  function button(s, label, action, primary = false) {
    const b = node('button', primary ? 'btn-primary' : 'btn-ghost', label); b.type = 'button'; b.disabled = s.busy || bridge.busy();
    b.addEventListener('click', () => operate(s, action)); return b;
  }
  function invalidate(s) {
    s.review = null;
    s.previewFile = null;
    if (s.reviewNode) s.reviewNode.replaceChildren(node('p', 'detail', 'Settings changed. Save and review the upload again.'));
  }
  function field(s, grid, label, key, choices) {
    const wrap = node('label', 'deployment-field'); wrap.append(node('span', '', label));
    const input = node(choices ? 'select' : 'input', 'field');
    if (choices) for (const [value, text] of choices) { const option = node('option', '', text); option.value = value; input.append(option); }
    else { input.type = 'text'; input.autocomplete = 'off'; input.spellcheck = false; input.maxLength = key === 'requiredEnv' ? 2000 : 256; }
    input.value = key === 'requiredEnv' ? (s.profile[key] || []).join(', ') : s.profile[key] || '';
    input.disabled = s.busy;
    input.addEventListener(choices ? 'change' : 'input', () => {
      s.profile[key] = key === 'requiredEnv' ? input.value.split(/[\s,]+/).filter(Boolean) : input.value;
      invalidate(s);
      if (key === 'hosting' || key === 'backend') render(s);
    });
    wrap.append(input); grid.append(wrap); return input;
  }
  async function load(s, keepDraft = false) {
    const data = await bridge.request(endpoint(s));
    if (!valid(s)) return;
    if (!keepDraft) s.profile = data.profile;
    s.connection = data.connection; s.readiness = data.readiness; s.latest = data.latest;
    if (s.connection.connected) {
      const list = await bridge.request('/api/deployments/vercel/projects');
      if (!valid(s)) return;
      s.projects = list.projects;
    } else s.projects = [];
  }
  async function save(s) {
    const data = await bridge.request(endpoint(s), { method: 'PUT', body: JSON.stringify({ profile: s.profile }) });
    if (!valid(s)) return;
    s.profile = data.profile; s.readiness = data.readiness; s.connection = data.connection; s.review = null;
  }
  async function operate(s, action) {
    if (!valid(s) || s.busy) return;
    if (bridge.busy()) { s.message = 'Finish or stop the current AI turn first.'; render(s); return; }
    s.busy = true; s.message = ''; render(s);
    try { await action(); }
    catch (error) { if (valid(s)) s.message = error.message || 'This action could not be completed. Please try again.'; }
    finally { if (valid(s)) { s.busy = false; render(s); schedulePoll(s); } }
  }
  function status(s) {
    if (!s.statusNode) return;
    s.statusNode.replaceChildren();
    if (!s.latest) return;
    s.statusNode.append(node('p', 'detail', `Last preview: ${s.latest.state || 'UNKNOWN'}`));
    try {
      const url = new URL(s.latest.url);
      if (url.protocol === 'https:' && url.hostname.endsWith('.vercel.app') && !url.username && !url.password && !url.port) s.statusNode.append(link('Open preview ↗', url.href));
    } catch { /* invalid provider URLs never become links */ }
  }
  function schedulePoll(s) {
    clearTimeout(s.poll);
    if (!valid(s) || !s.latest || ['READY', 'ERROR', 'CANCELED'].includes(s.latest.state) || s.polls >= 60) return;
    s.poll = setTimeout(async () => {
      if (!valid(s)) return;
      try { const data = await bridge.request(endpoint(s) + '/status'); if (!valid(s)) return; s.latest = data.latest; s.polls++; status(s); schedulePoll(s); }
      catch { if (valid(s)) s.statusNode.append(node('p', 'detail', 'Status could not be refreshed. Check your Vercel dashboard.')); }
    }, 5000);
  }
  function render(s) {
    if (!valid(s)) return;
    body.replaceChildren();
    body.append(node('p', 'hint', `Settings for ${s.project.name}. Platform bills go directly to your account.`));
    if (!s.profile) { body.append(node('p', 'detail', s.message || 'Loading project settings…')); return; }
    const grid = node('div', 'deployment-grid'); body.append(grid);
    field(s, grid, 'App hosting', 'hosting', [['none', 'Choose hosting'], ['vercel', 'Vercel'], ['railway', 'Railway']]);
    field(s, grid, 'Database and auth', 'backend', [['none', 'None'], ['supabase', 'Supabase']]);
    field(s, grid, 'Framework', 'framework', [['auto', 'Use Vercel project settings'], ['nextjs', 'Next.js'], ['vite', 'Vite'], ['static', 'Static site'], ['node', 'Node.js']]);
    field(s, grid, 'App root folder', 'rootDirectory');
    field(s, grid, 'Build command (optional)', 'buildCommand');
    field(s, grid, 'Build output folder (optional)', 'outputDirectory');
    field(s, grid, 'Required environment names, separated by commas', 'requiredEnv');
    if (s.profile.backend === 'supabase') {
      field(s, grid, 'Supabase project reference (optional)', 'supabaseProjectRef');
      body.append(node('p', 'hint', 'Supabase settings guide the AI. Set credentials in your hosting dashboard. Database creation, migrations, and direct account connection are not included yet.'), link('Open Supabase ↗', 'https://supabase.com/dashboard'));
    }
    if (s.profile.hosting === 'railway') body.append(node('p', 'hint', 'Railway settings guide the AI for server-backed apps. Direct Railway deployment is coming later; use the Railway dashboard for now.'), link('Open Railway ↗', 'https://railway.com/dashboard'));
    if (s.profile.hosting === 'vercel') renderVercel(s);
    const actions = node('div', 'deployment-actions');
    actions.append(button(s, s.busy ? 'Working…' : 'Save settings', () => save(s)), button(s, 'Check readiness', async () => { await save(s); await load(s, true); }));
    body.append(actions);
    if (s.readiness) {
      const checks = node('div', 'deployment-checks');
      for (const check of s.readiness.checks || []) {
        if (s.profile.hosting !== 'vercel' && !['Project folder', 'Framework'].includes(check.label)) continue;
        checks.append(node('p', `detail ${check.status === 'error' ? 'bad' : ''}`, `${check.status === 'ok' ? '✓' : '•'} ${check.label}: ${check.detail}`));
      }
      if (s.readiness.requiredEnvSuggestions?.length) checks.append(node('p', 'detail', `Names found in .env.example: ${s.readiness.requiredEnvSuggestions.join(', ')}. Values are never imported.`));
      body.append(checks);
    }
    s.statusNode = node('div', 'deployment-status'); body.append(s.statusNode); status(s);
    if (s.message) { const message = node('p', 'detail bad', s.message); message.setAttribute('role', 'status'); body.append(message); }
  }
  function renderVercel(s) {
    const connection = node('section', 'deployment-section'); connection.append(node('h3', '', 'Vercel account'));
    if (!s.connection?.connected) {
      connection.append(node('p', 'hint', 'Connect with a Vercel access token. It stays in this app’s local storage, encrypted in desktop builds. Browser sign-in is planned.'));
      const token = node('input', 'field'); token.type = 'password'; token.autocomplete = 'new-password'; token.placeholder = 'Vercel access token'; token.setAttribute('aria-label', 'Vercel access token'); token.disabled = s.busy;
      const team = node('input', 'field'); team.placeholder = 'Team ID (optional for personal projects)'; team.setAttribute('aria-label', 'Vercel team ID'); team.autocomplete = 'off'; team.disabled = s.busy;
      const connect = node('button', 'btn-ghost', 'Connect Vercel'); connect.disabled = s.busy || bridge.busy();
      connect.addEventListener('click', () => {
        const input = { token: token.value, teamId: team.value }; token.value = '';
        operate(s, async () => {
          if (window.harnessDesktop?.isDesktop) {
            if (!window.harnessDesktop.storeDeploymentConnection) throw new Error('Update the desktop app to connect deployment accounts.');
            await window.harnessDesktop.storeDeploymentConnection(input);
          } else await bridge.request('/api/deployments/vercel/connection', { method: 'POST', body: JSON.stringify(input) });
          await load(s, true);
        });
      });
      connection.append(token, team, connect, link('Create a Vercel access token ↗', 'https://vercel.com/account/settings/tokens'));
    } else {
      connection.append(node('p', 'detail', 'Connected. Select an existing Vercel project.'));
      const choices = [['', 'Choose project'], ...s.projects.map(p => [p.id, p.name])];
      field(s, connection, 'Vercel project', 'vercelProjectId', choices);
      connection.append(button(s, 'Disconnect Vercel', async () => {
        if (window.harnessDesktop?.isDesktop) await window.harnessDesktop.clearDeploymentConnection();
        else await bridge.request('/api/deployments/vercel/connection', { method: 'DELETE' });
        s.review = null; await load(s, true);
      }));
      connection.append(link('Open Vercel dashboard ↗', 'https://vercel.com/dashboard'));
    }
    body.append(connection);
    body.append(button(s, 'Review preview upload', async () => { await save(s); const review = await bridge.request(endpoint(s) + '/review', { method: 'POST', body: '{}' }); if (valid(s)) s.review = review; }, true));
    s.reviewNode = node('section', 'deployment-section'); body.append(s.reviewNode);
    if (s.review) {
      const review = s.review;
      s.reviewNode.append(node('h3', '', 'Review this upload'), node('p', 'detail', `${review.fileCount} files · ${Math.ceil(review.bytes / 1024)} KB → ${review.targetName}`));
      const details = node('details', 'deployment-files'); details.append(node('summary', '', 'View included files'));
      const list = node('ul');
      for (const file of review.files) {
        const row = node('li');
        row.append(button(s, file, async () => {
          const inspected = await bridge.request(endpoint(s) + '/review/' + encodeURIComponent(review.reviewId) + '/file?path=' + encodeURIComponent(file));
          if (valid(s) && s.review?.reviewId === review.reviewId) s.previewFile = { ...inspected, reviewId: review.reviewId };
        }));
        list.append(row);
      }
      details.append(list); s.reviewNode.append(details);
      s.reviewNode.append(node('p', 'hint', 'Select a file to inspect the exact upload snapshot. Review source contents for secrets; automated scanning cannot detect every credential.'));
      if (s.previewFile?.reviewId === review.reviewId) {
        s.reviewNode.append(node('h4', '', s.previewFile.file));
        s.reviewNode.append(node('pre', 'deployment-source', s.previewFile.binary ? 'Binary asset — inspect it in your project folder before approving.' : s.previewFile.text || '(empty file)'));
      }
      for (const warning of review.warnings || []) s.reviewNode.append(node('p', 'hint', warning));
      const consent = node('label', 'deployment-consent'), checkbox = node('input'); checkbox.type = 'checkbox'; checkbox.disabled = s.busy;
      consent.append(checkbox, node('span', '', 'I reviewed the included source for secrets and configured preview environment values in Vercel. Cloud builds run my project code and may charge my account.')); s.reviewNode.append(consent);
      const deploy = button(s, 'Deploy preview', async () => {
        if (!checkbox.checked || !s.review) throw new Error('Review the upload and confirm before deploying.');
        let approval = null;
        if (window.harnessDesktop?.isDesktop) {
          if (!window.harnessDesktop.requestDeploymentApproval) throw new Error('Update the desktop app to authorize deployment.');
          approval = await window.harnessDesktop.requestDeploymentApproval({ projectId: s.project.id, reviewId: review.reviewId });
          if (!approval) return;
        }
        if (!valid(s)) return;
        s.review = null;
        const latest = await bridge.request(endpoint(s) + '/preview', { method: 'POST', body: JSON.stringify({ reviewId: review.reviewId, confirmed: true, desktopAuthorization: approval?.authorization }) });
        if (valid(s)) { s.latest = latest; s.polls = 0; }
      }, true);
      deploy.disabled = true;
      checkbox.addEventListener('change', () => { deploy.disabled = !checkbox.checked || s.busy || bridge.busy(); });
      s.reviewNode.append(deploy);
    }
  }
  document.getElementById('deployBtn').addEventListener('click', async () => {
    const project = bridge.project();
    if (!project) return;
    if (current) bridge.close();
    const s = { project, busy: false, profile: null, projects: [], polls: 0 }; current = s;
    document.getElementById('deploymentHeading').textContent = `Deploy · ${project.name}`;
    bridge.open(() => { clearTimeout(s.poll); if (valid(s)) current = null; });
    render(s);
    try { await load(s); if (valid(s)) { render(s); schedulePoll(s); } }
    catch { if (valid(s)) { s.message = 'Deployment settings could not be loaded. Reopen this panel to try again.'; render(s); } }
  });
  document.getElementById('deploymentClose').addEventListener('click', () => bridge.close());
})();
