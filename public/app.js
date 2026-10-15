/* ══════════════════════════════════════════════════════════════════
   VibeCoderPro — frontend.
   Every server frame enters through handleFrame(frame). No frameworks,
   no external requests except the Google Fonts stylesheet.
   ══════════════════════════════════════════════════════════════════ */
(function () {
'use strict';

/* ── tiny helpers ─────────────────────────────────────────────── */
const $ = id => document.getElementById(id);
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
const fmt = n => (typeof n === 'number' && isFinite(n) ? n : 0).toLocaleString('en-US');

/* Safe markdown: headings, lists, tables, fenced/inline code and bold. Input is always
   escaped first — raw model output is never injected as HTML. */
function markdown(src) {
  const text = String(src == null ? '' : src);
  let out = '';
  const fence = /```([A-Za-z0-9_+#.-]*)[ \t]*\r?\n?([\s\S]*?)(?:```|$)/g;
  let last = 0, m;
  while ((m = fence.exec(text)) !== null) {
    out += inlineMd(text.slice(last, m.index));
    out += '<pre class="code"><code>' + esc(m[2].replace(/\n$/, '')) + '</code></pre>';
    last = fence.lastIndex;
    if (fence.lastIndex === m.index) fence.lastIndex++; // safety
  }
  out += inlineMd(text.slice(last));
  return out;
}
function inlineMd(chunk) {
  if (!chunk.trim()) return '';
  const spans = [];
  // pull inline code out first so ** inside it is never treated as bold
  let s = chunk.replace(/`([^`\n]+)`/g, (_, c) => {
    spans.push(c);
    return '\u0000' + (spans.length - 1) + '\u0000';
  });
  // models often emit literal <br> tags in prose — treat them as line breaks,
  // not text (code spans were pulled out above, so theirs stay verbatim)
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = esc(s);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, (_, b) => '<strong>' + b + '</strong>');
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => '<code>' + esc(spans[+i]) + '</code>');
  const lines = s.replace(/\r\n?/g, '\n').split('\n');
  const indent = line => (line.match(/^[ \t]*/)[0].replace(/\t/g, '    ')).length;
  const heading = line => line.match(/^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/);
  const listItem = line => {
    const match = line.match(/^([ \t]*)(?:([-+*])|(\d{1,9})[.)])[ \t]+(.+)$/);
    return match && { indent: indent(line), tag: match[3] == null ? 'ul' : 'ol', start: match[3], text: match[4] };
  };
  const tableAt = i => lines[i]?.trim().startsWith('|') && lines[i + 1]?.trim().startsWith('|');
  function listAt(start, depth = 0) {
    const first = listItem(lines[start]);
    let html = '<' + first.tag + (first.tag === 'ol' && Number(first.start) !== 1 ? ' start="' + Number(first.start) + '"' : '') + '>';
    let i = start, itemOpen = false;
    while (i < lines.length) {
      const item = listItem(lines[i]);
      if (item && item.indent === first.indent && item.tag === first.tag) {
        if (itemOpen) html += '</li>';
        html += '<li>' + item.text;
        itemOpen = true; i++; continue;
      }
      if (item && item.indent > first.indent) {
        // Keep pathological model output from exhausting the rendering stack.
        if (depth >= 20) { html += '<br>' + item.text; i++; continue; }
        const nested = listAt(i, depth + 1);
        html += nested.html; i = nested.next; continue;
      }
      if (!lines[i].trim()) {
        let next = i + 1;
        while (next < lines.length && !lines[next].trim()) next++;
        const following = next < lines.length && listItem(lines[next]);
        if (following && following.indent >= first.indent) { i = next; continue; }
        break;
      }
      if (!item && indent(lines[i]) > first.indent && !heading(lines[i]) && !tableAt(i)) {
        html += '<br>' + lines[i].trim(); i++; continue;
      }
      break;
    }
    return { html: html + (itemOpen ? '</li>' : '') + '</' + first.tag + '>', next: i };
  }
  let out = '', i = 0;
  while (i < lines.length) {
    if (!lines[i].trim()) { i++; continue; }
    const title = heading(lines[i]);
    if (title) { const level = title[1].length; out += '<h' + level + '>' + title[2] + '</h' + level + '>'; i++; continue; }
    if (listItem(lines[i])) { const list = listAt(i); out += list.html; i = list.next; continue; }
    if (tableAt(i)) {
      out += '<div class="md-table"><table>';
      let row = 0;
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        const cells = lines[i++].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
        if (cells.every(c => /^[\s:-]*$/.test(c))) continue;
        const tag = row++ === 0 ? 'th' : 'td';
        out += '<tr>' + cells.map(c => '<' + tag + '>' + c + '</' + tag + '>').join('') + '</tr>';
      }
      out += '</table></div>'; continue;
    }
    const paragraph = [lines[i++]];
    while (i < lines.length && lines[i].trim() && !heading(lines[i]) && !listItem(lines[i]) && !tableAt(i)) paragraph.push(lines[i++]);
    out += '<p>' + paragraph.join('<br>') + '</p>';
  }
  return out;
}

/* ── state ────────────────────────────────────────────────────── */
const state = {
  ws: null,
  connected: false,
  sessions: [],
  sessionId: null,
  title: '',
  status: 'idle',
  models: [],
  config: { approvalMode: 'ask', fallbackChain: [], workspace: '', managedDesktop: false, managedServiceConfigured: false, managedConnected: false, managedModel: '', managedAI: false },
  managedAccount: { configured: false, connected: false, online: false, account: null, model: {}, managedAI: false, credits: null, error: '' },
  managedAccountLoaded: false,
  managedAccountLoading: false,
  managedAccountBusy: false,
  selectedModel: null,
  activeModel: null,
  serverModel: false,           // true once status/model_switched named a model
  openRouterSavePending: false,
  openRouterSavedAwaitModels: false,
  openRouterSaveTimer: null,
  exhausted: {},                 // modelId -> true (rate-limited this session)
  usage: { tokensIn: 0, tokensOut: 0, switches: 0 },
  files: new Map(),              // path -> {additions, deletions}
  changes: new Map(),            // path -> latest applied code change
  tools: new Map(),              // callId -> {card, body, meta}
  perms: new Map(),              // callId -> {card, actions}
  stream: null,                  // {node, raw}
  statusRow: null,
  timer: null,
  pendingText: null,
  bootstrapped: false,
  replaying: false,              // true while a loaded transcript is being drawn

  /* ── v2 ────────────────────────────────────────────────────── */
  onboarding: null,              // {step, workspace, browsePath, dirs, parent, model} while running
  filesOk: null,                 // null = untested, true = /api/tree works, false = hidden
  treeLoaded: false,
  sideTab: 'sessions',
  chainOrder: [],                // every model id the user has put in the chain, in order
  chainOff: {},                  // modelId -> true when disabled (kept out of the saved chain)
  providerStatus: {},            // provider -> {state:'idle'|'busy'|'ok'|'bad', detail}
  gatewayConnection: null,
  gatewayDraft: null,
  gatewayLoaded: false,
  gatewayBusy: false,
  providerWaiters: {},           // provider -> timeout id for the 5s "no answer" fallback
  setTab: 'providers',
  setView: 'tabs',               // v6: 'tabs' | 'browse' — Browse is an inner view of the SAME dialog
  localOptions: null,            // v6: null = not read from localStorage yet; false = cloud-only user
  dragIndex: null,               // chain row being dragged, by index
  renaming: null,                // sessionId whose title is being edited inline
  replacingKey: false,           // Providers tab is showing the "new key" field
  setFocusKey: null,             // data-fk to refocus after a settings re-render
  overlays: [],                  // stack of {node, restore} — Esc closes the top one

  /* ── v3 — projects ─────────────────────────────────────────── */
  projects: null,                // null = this server has no projects (v2) — switcher stays hidden
  activeProject: null,           // project id
  pendingProject: null,          // id we asked to switch to; the next session_list belongs to it
  projectTimer: null,            // safety net if the server never answers a switch
  renamingProject: null,         // project id being renamed inline
  lastProjectKey: null,          // what the Files tree was last loaded for
  nativeProjectPickerBusy: false,
  addProject: null,              // picker state while the Add project modal is open
  recovery: [],                  // finished file checkpoints for the active session

  /* ── v4/v5 — model catalog ─────────────────────────────────── */
  // provider -> {loading, ok, supported, detail, models[], installed[], library[], builtin}
  catalog: { provider: null, query: '', queryTimer: null, data: {} },
  pulls: {},                     // ollama model name -> live install progress

  /* ── v8 ────────────────────────────────────────────────────── */
  approveAllTurn: false,         // server says: no more asking until this turn ends
  preview: {
    ok: null,                    // null = untested, true = /api/preview works, false = hidden
    on: false,
    path: '',                    // what the iframe is showing, project-relative
    entry: null,                 // the project's default index.html (server-found)
    entryFor: null,              // which project `entry` was found for
    reloadTimer: null,
    loading: false,
    error: null,                 // the API said no (missing path) — show it as a state, not a JSON page

    /* ── v9 ─────────────────────────────────────────────────── */
    origin: '',                  // the preview's OWN origin; '' = same-origin fallback
    navToken: 0,                 // only the newest navigation may set the src
    frameHref: '',               // where the frame actually is, as the shim reports it
    problems: [],                // what the injected shim reported, newest last
    dropped: 0,                  // problems the shim stopped collecting (throw loop)
    problemsOpen: false,
    suggest: null,               // a newer index.html, offered rather than forced
    suggestDismissed: '',        // …and the one the user said no to

    /* ── v10 ────────────────────────────────────────────────── */
    audit: null,                 // the shim's layout findings for the visible page
    checking: ''                 // path the agent is checking right now, '' when idle
  }
};

/* Frames the server may never send (v1 server, older build): anything the UI
   waits on gets a timeout so a missing feature degrades instead of hanging. */
const PROVIDER_TIMEOUT = 6000;

/* ── REST helper — every v2 endpoint is optional ──────────────── */
let accessToken = '';
async function api(path) {
  const res = await fetch(path, { headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json' } });
  if (!res.ok) {
    const err = new Error('HTTP ' + res.status);
    err.status = res.status;
    throw err;
  }
  return res.json();
}
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
const MOD = isMac ? '⌘' : 'Ctrl+';

/* ══════════════════════════════════════════════════════════════
   v4 — icons. 16px, stroke:currentColor, 1.5, no fill, so they take
   the colour of whatever control holds them in either theme.
   ══════════════════════════════════════════════════════════════ */
/* Icons are Lucide (lucide.dev, ISC licence) path data, inlined — no CDN,
   no dependency. Lucide draws on a 24x24 grid at stroke-width 2; rendering
   at 16px keeps the optical weight of the rest of the UI. */
function svg(body) {
  return '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" ' +
         'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" ' +
         'aria-hidden="true" focusable="false">' + body + '</svg>';
}
const ICONS = {
  /* lucide: settings — the familiar cog */
  gear: svg('<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>'),
  /* lucide: panel-right */
  panel: svg('<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/>'),
  /* lucide: moon */
  moon: svg('<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>'),
  /* lucide: sun */
  sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>'),
  /* lucide: cpu — the composer's model picker */
  chip: svg('<rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2"/>'),
  /* lucide: arrow-left */
  back: svg('<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>'),
  /* lucide: plus */
  plus: svg('<path d="M5 12h14M12 5v14"/>'),
  /* lucide: refresh-cw */
  refresh: svg('<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 21H3v-5"/>'),
  /* lucide: folder — the project switcher */
  folder: svg('<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>'),
  /* lucide: chevron-down */
  caret: svg('<path d="m6 9 6 6 6-6"/>'),
  /* lucide: app-window — the v8 preview toggle */
  window: svg('<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M10 4v4"/><path d="M2 8h20"/><path d="M6 4v4"/>'),
  /* lucide: external-link */
  external: svg('<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>'),
  /* lucide: triangle-alert — the v9 problems count */
  alert: svg('<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>'),
  /* lucide: x */
  close: svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>')
};
function paintIcons() {
  const put = (id, icon) => { const n = $(id); if (n) n.innerHTML = icon; };
  put('settingsGlyph', ICONS.gear);
  put('ctxGlyph', ICONS.panel);
  put('modelBtnIcon', ICONS.chip);
  put('setBackGlyph', ICONS.back);
  put('projGlyph', ICONS.folder);
  put('projCaret', ICONS.caret);
  put('modelCaret', ICONS.caret);
  put('newGlyph', ICONS.plus);
  put('treeRefreshGlyph', ICONS.refresh);
  put('previewGlyph', ICONS.window);
  put('prevReloadGlyph', ICONS.refresh);
  put('prevOpenGlyph', ICONS.external);
  put('prevProblemsGlyph', ICONS.alert);
  put('prevProbsCloseGlyph', ICONS.close);
  put('prevSuggestNoGlyph', ICONS.close);
}

/* ── theme ────────────────────────────────────────────────────── */
function applyTheme(t) {
  document.documentElement.setAttribute('data-theme', t);
  $('themeGlyph').innerHTML = t === 'dark' ? ICONS.moon : ICONS.sun;
  $('themeBtn').setAttribute('aria-label', t === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
}
function currentTheme() { return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'; }
function initTheme() {
  applyTheme(currentTheme());
  $('themeBtn').addEventListener('click', () => {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try { localStorage.setItem('hs-theme', next); } catch (e) {}
  });
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = e => {
      let stored = null;
      try { stored = localStorage.getItem('hs-theme'); } catch (err) {}
      if (stored !== 'light' && stored !== 'dark') applyTheme(e.matches ? 'light' : 'dark');
    };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  }
}

/* ── websocket + reconnect ────────────────────────────────────── */
let backoff = 500, reconnectTimer = null, tickTimer = null, retryAt = 0;

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return proto + '//' + location.host + '/ws';
}
async function connect() {
  clearTimeout(reconnectTimer);
  if (!location.host) {              // opened straight off disk — static preview
    showBanner('Static preview — no server to connect to.', false);
    return;
  }
  let ws;
  try {
    const res = await fetch('/api/auth', { cache: 'no-store' });
    if (!res.ok) throw new Error('Connection authorization failed');
    accessToken = (await res.json()).token;
    ws = new WebSocket(wsUrl(), ['harness', accessToken]);
  }
  catch (e) { scheduleReconnect(); return; }
  state.ws = ws;

  ws.onopen = () => {
    state.connected = true;
    backoff = 500;
    hideBanner();
    renderChip();
    send({ type: 'init' });
    if (state.sessionId) send({ type: 'load_session', sessionId: state.sessionId });
  };
  ws.onmessage = ev => {
    let frame;
    try { frame = JSON.parse(ev.data); } catch (e) { return; }
    if (frame && typeof frame === 'object') handleFrame(frame);
  };
  ws.onclose = () => {
    if (state.connected) setStatus('idle');
    state.connected = false;
    state.ws = null;
    renderChip();
    scheduleReconnect();
  };
  ws.onerror = () => { try { ws.close(); } catch (e) {} };
}
function scheduleReconnect() {
  backoff = Math.min(Math.round(backoff * 1.7), 15000);
  const wait = Math.round(backoff * (0.85 + Math.random() * 0.3));
  retryAt = Date.now() + wait;
  showBanner('', true);
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, wait);
}
function showBanner(msg, counting) {
  const b = $('banner');
  b.hidden = false;
  clearInterval(tickTimer);
  if (counting) {
    const paint = () => {
      const s = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
      $('bannerText').textContent = 'Disconnected — reconnecting in ' + s + 's';
    };
    paint();
    tickTimer = setInterval(paint, 500);
    $('retryBtn').hidden = false;
  } else {
    $('bannerText').textContent = msg;
    $('retryBtn').hidden = true;
  }
}
function hideBanner() { clearInterval(tickTimer); $('banner').hidden = true; }
function send(obj) {
  if (state.ws && state.ws.readyState === 1) { state.ws.send(JSON.stringify(obj)); return true; }
  return false;
}

/* ── frame router — every server message lands here ───────────── */
function handleFrame(f) {
  switch (f.type) {
    case 'session_list':   onSessionList(f); break;
    case 'session_loaded': onSessionLoaded(f); break;
    case 'config':         onConfig(f.config || {}); break;
    case 'models':         onModels(f.models || []); break;
    case 'provider_key_saved': onProviderKeySaved(f); break;
    case 'status':         if (mine(f)) onStatus(f); break;
    case 'text_delta':     if (mine(f)) onDelta(f.delta || ''); break;
    case 'text_reset':     if (mine(f)) { if (state.stream) state.stream.node.remove(); endStreamSilently(); } break;
    case 'text_done':      if (mine(f)) endStream(); break;
  case 'checkpoint_restored':
      if (mine(f)) {
        document.querySelectorAll('[data-recovery-id]').forEach(button => {
          if (button.dataset.recoveryId === f.id) { button.disabled = true; button.textContent = 'Restored'; }
        });
        const restoredPath = String(f.path || '').replace(/^\.\//, '');
        const restoredChange = state.changes.get(restoredPath);
        if (restoredChange) {
          state.changes.set(restoredPath, { ...restoredChange, status: 'restored' });
          renderCodeChanges();
        }
        addAssistant('Restored the previous contents of ' + f.path + '.');
        toast('ok', 'Edit restored', f.path);
        if (state.preview.on) reloadPreview();
        send({ type: 'list_recovery', sessionId: state.sessionId });
      }
      break;
    case 'recovery_list':
      if (mine(f)) { state.recovery = Array.isArray(f.checkpoints) ? f.checkpoints : []; renderSessions(); }
      break;
    case 'tool_start':     if (mine(f)) addToolCard(f.callId, f.name, f.args); break;
    case 'tool_result':    if (mine(f)) fillToolCard(f.callId, f.output, f.isError, f.fileChange); break;
    case 'permission_request':
      if (mine(f)) addPermissionCard(f.callId, f.kind, f.detail || {}, null);
      break;
    /* v8 — the server answered a card for us (approval mode left "ask"). */
    case 'permission_resolved':
      if (mine(f)) resolvePermission(f.callId, f.approved !== false, autoWhy(f.reason));
      break;
    /* v8 — "Approve all in this turn" is on or off, per the server. */
    case 'approval_scope':  if (mine(f)) setApprovalScope(f.active === true); break;
    /* v10 — the agent wants a page loaded and measured. Deliberately NOT
       gated on mine(): the check is this browser's capability, not this
       session's, and the server needs an answer whichever tab is in front. */
    case 'page_check':      runPageCheck(f); break;
    case 'model_switched': if (mine(f)) onModelSwitched(f); break;
    case 'usage':          if (mine(f)) onUsage(f); break;
    case 'provider_status': onProviderStatus(f); break;
    case 'error':          onError(f); break;
    default: break;       // unknown frames are ignored, never fatal
  }
}
function mine(f) { return !f.sessionId || !state.sessionId || f.sessionId === state.sessionId; }

/* ── sessions ─────────────────────────────────────────────────── */
function onSessionList(f) {
  state.sessions = Array.isArray(f.sessions) ? f.sessions : [];
  // Never rebuild the list out from under someone typing a new name.
  if (!state.renaming) renderSessions();
  if (!state.bootstrapped) {
    state.bootstrapped = true;
    if (state.sessions.length) send({ type: 'load_session', sessionId: state.sessions[0].id });
    else send({ type: 'new_session' });
    return;
  }
  // This list is the project we just switched to: open its newest session.
  // The server may already have made one — only create when the list is empty.
  if (state.pendingProject) {
    settleProjectSwitch();
    state.sessionId = null;
    if (state.sessions.length) send({ type: 'load_session', sessionId: state.sessions[0].id });
    else send({ type: 'new_session' });
    renderSessions();
    return;
  }
  // The loaded session vanished (deleted here or elsewhere) — land somewhere real.
  if (state.sessionId && !state.sessions.some(s => s.id === state.sessionId)) {
    state.sessionId = null;
    if (state.sessions.length) send({ type: 'load_session', sessionId: state.sessions[0].id });
    else send({ type: 'new_session' });
  }
}
/* The session name is no longer painted into the top bar (v7) — the sidebar
   card is highlighted instead — but the browser tab still names the session. */
function paintDocTitle() {
  const t = state.title;
  document.title = !t || t === 'New session' ? 'VibeCoderPro' : t + ' · VibeCoderPro';
}
function onSessionLoaded(f) {
  state.sessionId = f.sessionId;
  state.title = f.title || 'New session';
  state.files.clear();
  state.changes.clear();
  state.tools.clear();
  state.perms.clear();
  state.approveAllTurn = false;   // the server re-announces it if this turn is still running
  state.usage = { tokensIn: 0, tokensOut: 0, switches: 0 };
  state.recovery = [];
  paintDocTitle();
  clearThread();
  state.replaying = true;        // a transcript is history, not a live write (v8)
  try { (Array.isArray(f.messages) ? f.messages : []).forEach(replay); }
  finally { state.replaying = false; }
  if (!$('threadInner').children.length) showEmptyThread();
  renderSessions();
  send({ type: 'list_recovery', sessionId: f.sessionId });
  renderUsage();
  renderFiles();
  renderCodeChanges();
  renderApproval();
  scrollThread(true);
  if (state.pendingText != null) { const t = state.pendingText; state.pendingText = null; submit(t); }
}
function replay(m) {
  if (!m || typeof m !== 'object') return;
  switch (m.role) {
    case 'user':      addUser(m.content || ''); break;
    case 'assistant': addAssistant(m.content || ''); break;
    case 'tool_card':
      addToolCard(m.callId, m.name, m.args);
      if (m.output != null || m.isError) fillToolCard(m.callId, m.output, m.isError, m.fileChange);
      break;
    case 'diff_card':
      addPermissionCard(m.callId, permKind(m), m.detail || {}, m.resolution || null);
      break;
    case 'system_note':
      if (m.noteType === 'model_switched') addSysNote(m.from, m.to, m.reason);
      break;
    default: break;
  }
}
/* Persisted permission cards are all role "diff_card"; a bash one carries
   detail.command instead of detail.diff. Honour an explicit kind if present. */
function permKind(m) {
  if (m.kind === 'bash' || m.kind === 'write') return m.kind;
  const d = m.detail || {};
  return (d.command != null && !d.diff) ? 'bash' : 'write';
}

function renderSessions() {
  const wrap = $('sessGroups');
  closeRowMenu();
  wrap.textContent = '';
  if (state.pendingProject) {                    // mid-switch: don't show the old project's sessions
    const box = el('div', 'side-empty');
    const p = activeProjectObj();
    box.appendChild(el('b', null, 'Opening ' + (p ? projectName(p) : 'the project') + '…'));
    box.appendChild(el('span', null, 'Its sessions land here in a moment.'));
    wrap.appendChild(box);
    return;
  }
  if (!state.sessions.length) {
    const box = el('div', 'side-empty');
    box.appendChild(el('b', null, 'No sessions yet'));
    box.appendChild(el('span', null, 'Start one and every message, edit and command lands here.'));
    wrap.appendChild(box);
    return;
  }
  const groups = [['Today', []], ['Yesterday', []], ['Earlier', []]];
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  state.sessions.forEach(s => {
    const t = ts(s.updatedAt);
    const i = t >= midnight ? 0 : (t >= midnight - 864e5 ? 1 : 2);
    groups[i][1].push(s);
  });
  groups.forEach(([label, items]) => {
    if (!items.length) return;
    const g = el('div', 'sess-group');
    g.appendChild(el('span', 'side-label', label));
    const list = el('div', 'sess-list');
    items.forEach(s => list.appendChild(sessionRow(s)));
    g.appendChild(list);
    wrap.appendChild(g);
  });
  renderRecoveryHistory(wrap);
}
function renderRecoveryHistory(wrap) {
  if (!state.recovery?.length) return;
  const section = el('div', 'sess-group recovery-history');
  section.appendChild(el('span', 'side-label', 'Recovery history'));
  const list = el('div', 'sess-list');
  state.recovery.forEach((checkpoint) => {
    const row = el('div', 'sess-row');
    const info = el('div', 'sess');
    info.appendChild(el('b', null, checkpoint.path || 'Edited file'));
    info.appendChild(el('span', null, checkpoint.restored ? 'Restored' : relTime(ts(checkpoint.createdAt))));
    row.appendChild(info);
    if (!checkpoint.restored) {
      const restore = el('button', 'sess-more', 'Restore');
      restore.title = 'Restore this checkpoint';
      restore.addEventListener('click', () => send({ type: 'restore_checkpoint', sessionId: state.sessionId, checkpointId: checkpoint.id }));
      row.appendChild(restore);
    }
    list.appendChild(row);
  });
  section.appendChild(list); wrap.appendChild(section);
}
function sessionRow(s) {
  const row = el('div', 'sess-row' + (s.id === state.sessionId ? ' active' : ''));
  const b = el('button', 'sess');
  if (s.id === state.sessionId) b.setAttribute('aria-current', 'true');
  b.appendChild(el('b', null, s.title || 'Untitled session'));
  const bits = [];
  if (s.updatedAt) bits.push(relTime(ts(s.updatedAt)));
  if (typeof s.turns === 'number') bits.push(s.turns + ' turn' + (s.turns === 1 ? '' : 's'));
  b.appendChild(el('span', null, bits.join(' · ')));
  b.addEventListener('click', () => {
    if (s.id === state.sessionId) return;
    send({ type: 'load_session', sessionId: s.id });
  });
  row.appendChild(b);

  const more = el('button', 'sess-more', '⋯');
  more.setAttribute('aria-label', 'Options for ' + (s.title || 'this session'));
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  more.addEventListener('click', e => {
    e.stopPropagation();
    toggleRowMenu(row, more, (menu) => {
      const rename = el('button', null, 'Rename');
      rename.setAttribute('role', 'menuitem');
      rename.addEventListener('click', () => { closeRowMenu(); startRename(row, s); });
      const del = el('button', 'danger', 'Delete');
      del.setAttribute('role', 'menuitem');
      del.addEventListener('click', () => confirmDelete(menu, s));
      menu.appendChild(rename);
      menu.appendChild(del);
    });
  });
  row.appendChild(more);
  return row;
}

/* ── session ⋯ menu: rename / delete ──────────────────────────── */
let openRowMenu = null;
function closeRowMenu() {
  if (!openRowMenu) return;
  const { menu, btn } = openRowMenu;
  openRowMenu = null;
  if (menu.parentNode) menu.remove();
  if (btn) btn.setAttribute('aria-expanded', 'false');
}
/* Shared by session rows, project rows and (v6) chain rows: `build(menu)`
   fills in the items. `opts.flip` lets a row inside a scrolling pane push its
   menu upward when there is no room below — sessions/projects keep their
   CSS-driven placement untouched. */
function toggleRowMenu(row, btn, build, opts) {
  const same = openRowMenu && openRowMenu.btn === btn;
  closeRowMenu();
  if (same) return;
  const menu = el('div', 'row-menu');
  menu.setAttribute('role', 'menu');
  build(menu);
  menu.addEventListener('click', e => e.stopPropagation());
  menu.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.stopPropagation(); closeRowMenu(); btn.focus(); }
  });
  row.appendChild(menu);
  if (opts && opts.flip) {
    const m = menu.getBoundingClientRect(), r = row.getBoundingClientRect();
    if (m.bottom > window.innerHeight - 10 && r.top - m.height > 10) menu.classList.add('up');
  }
  btn.setAttribute('aria-expanded', 'true');
  openRowMenu = { menu, btn };
  const first = menu.querySelector('button:not([disabled])');
  if (first) first.focus();
}
/* One polite live region for changes that have no visible announcement of
   their own. Cleared first so the same message twice is still spoken. */
function announce(message) {
  const node = $('a11yLive');
  if (!node) return;
  node.textContent = '';
  setTimeout(() => { node.textContent = String(message || ''); }, 40);
}
function confirmDelete(menu, s) {
  menu.textContent = '';
  menu.appendChild(el('p', 'confirm-q', 'Delete “' + (s.title || 'this session') + '”? This can’t be undone.'));
  const rowc = el('div', 'confirm-row');
  const yes = el('button', 'yes', 'Delete');
  const no = el('button', 'no', 'Keep');
  yes.addEventListener('click', () => {
    closeRowMenu();
    if (!send({ type: 'delete_session', sessionId: s.id })) {
      toast('bad', 'Not connected', 'Nothing was deleted — the server is unreachable.');
      return;
    }
    // optimistic: drop it locally so the list never looks stale
    state.sessions = state.sessions.filter(x => x.id !== s.id);
    if (s.id === state.sessionId) state.sessionId = null;
    renderSessions();
    if (!state.sessionId) send({ type: 'new_session' });
  });
  no.addEventListener('click', () => closeRowMenu());
  rowc.appendChild(yes); rowc.appendChild(no);
  menu.appendChild(rowc);
  yes.focus();
}
function startRename(row, s) {
  const btn = row.querySelector('.sess');
  if (!btn) return;
  const input = el('input', 'rename-input');
  input.type = 'text';
  input.value = s.title || '';
  input.setAttribute('aria-label', 'Session name');
  input.maxLength = 120;
  btn.hidden = true;
  row.insertBefore(input, btn);
  state.renaming = s.id;
  let done = false;
  const finish = commit => {
    if (done) return;
    done = true;
    state.renaming = null;
    const next = input.value.trim();
    input.remove();
    btn.hidden = false;
    if (commit && next && next !== s.title) {
      if (send({ type: 'rename_session', sessionId: s.id, title: next })) {
        s.title = next;                                  // optimistic
        const b = btn.querySelector('b');
        if (b) b.textContent = next;
        if (s.id === state.sessionId) {
          state.title = next;
          paintDocTitle();
        }
      } else toast('bad', 'Not connected', 'The new name will not stick until the server is back.');
    }
    renderSessions();          // pick up anything that arrived while editing
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  input.focus();
  input.select();
}
function ts(v) {
  if (typeof v === 'number') return v;
  const t = Date.parse(v);
  return isNaN(t) ? 0 : t;
}
function relTime(t) {
  if (!t) return '';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (s < 86400) return Math.floor(s / 3600) + ' hr ago';
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/* ── config / models ──────────────────────────────────────────── */
function desktopFallbackModel() {
  if (state.config.mockEnabled !== false) return 'mock/mock-coder';
  return state.models.find(m => m.available && m.provider === 'ollama')?.id || null;
}
function onConfig(cfg) {
  state.config = Object.assign({ approvalMode: 'ask', fallbackChain: [], workspace: '' }, cfg);
  if (!Array.isArray(state.config.fallbackChain)) state.config.fallbackChain = [];
  if (!state.selectedModel) {
    let stored = null;
    try { stored = localStorage.getItem('hs-model'); } catch (e) {}
    state.selectedModel = stored || state.config.fallbackChain.find(id => !/^mock(?:\/|-|$)/i.test(id)) || null;
  }
  if (state.config.mockEnabled === false && /^mock(?:\/|-|$)/i.test(String(state.selectedModel || ''))) { state.selectedModel = null; state.activeModel = null; state.serverModel = null; }
  if (state.config.managedDesktop) {
    const managedModel = state.config.managedConnected && state.config.managedAI && state.config.managedModel;
    if (managedModel) state.selectedModel = state.config.managedModel;
    else if (!state.selectedModel || /^openrouter\//i.test(String(state.selectedModel))) state.selectedModel = desktopFallbackModel();
    try { state.selectedModel ? localStorage.setItem('hs-model', state.selectedModel) : localStorage.removeItem('hs-model'); } catch (e) {}
  } else if (/^mock(?:\/|-|$)/i.test(String(state.selectedModel || ''))) {
    state.selectedModel = state.config.fallbackChain.find(id => !/^mock(?:\/|-|$)/i.test(id)) || null;
  }
  if (!state.activeModel || (state.config.managedDesktop && /^openrouter\//i.test(String(state.activeModel || '')))) state.activeModel = state.selectedModel;
  // v3: a server that sends no `projects` behaves exactly as it did before.
  state.projects = Array.isArray(cfg.projects) ? cfg.projects.filter(p => p && p.id) : null;
  if (state.projects) {
    const known = state.projects.some(p => p.id === cfg.activeProject);
    state.activeProject = known ? cfg.activeProject
      : (state.projects.length ? state.projects[0].id : null);
    if (state.pendingProject === 'new') state.pendingProject = state.activeProject;   // add_project: adopt whatever the server made active
    else if (state.pendingProject && state.pendingProject !== state.activeProject) settleProjectSwitch();
  } else {
    state.activeProject = null;
    settleProjectSwitch();
  }
  renderProjects();
  applyProjectContext();
  syncChainOrder();
  renderApproval();
  renderCodeChanges();
  renderChip();
  renderModelMenu();
  if (settingsOpen()) renderSettings();

  // A v1 server never sends `onboarded` — absent means "already set up".
  if (state.config.onboarded === false) {
    if (state.onboarding) renderOnb();
    else openOnboarding();
  } else if (state.onboarding) finishOnboardingUI();

  if (state.filesOk === null) probeFiles();
  // v9: the preview's own origin, straight from the server — never guessed.
  adoptPreviewOrigin(state.config);
  // v8: one probe decides whether this server can preview at all.
  if (state.preview.ok === null) loadPreviewEntry(true);
}
function baseName(p){ return String(p || '').split('/').filter(Boolean).pop() || p || ''; }

/* ══════════════════════════════════════════════════════════════
   v3 — projects. A server that never sends `projects` keeps the
   plain "on <folder>" label and none of this is reachable.
   ══════════════════════════════════════════════════════════════ */
function hasProjects() { return Array.isArray(state.projects) && state.projects.length > 0; }
function activeProjectObj() {
  if (!hasProjects()) return null;
  return state.projects.find(p => p.id === state.activeProject) || state.projects[0];
}
function projectName(p) { return (p && (p.name || baseName(p.path))) || 'Untitled project'; }
function projectPath(p) { return (p && p.path) || ''; }
/* Long absolute paths are unreadable in a 330px row — show the tail that
   actually tells projects apart. The full path stays in the tooltip. */
function shortPath(p) {
  const parts = String(p || '').split('/').filter(Boolean);
  if (parts.length <= 3) return p || '';
  return '…/' + parts.slice(-2).join('/');
}
/* Everything workspace-scoped (labels, tree, viewer) follows the active project. */
function currentPath() {
  const p = activeProjectObj();
  return p ? projectPath(p) : (state.config.workspace || '');
}
function projectKey() { return state.activeProject || state.config.workspace || ''; }
/* REST calls carry the project so the server never has to guess. */
function withProject(url) {
  if (!state.activeProject) return url;
  return url + (url.indexOf('?') < 0 ? '?' : '&') + 'projectId=' + encodeURIComponent(state.activeProject);
}

function applyProjectContext() {
  const p = activeProjectObj();
  const path = currentPath();
  const label = p ? projectName(p) : (path ? baseName(path) : '');
  const pathLabel = $('statWorkspace');
  pathLabel.replaceChildren();
  String(path || '—').split(/([\\/])/).forEach(part => {
    pathLabel.appendChild(document.createTextNode(part));
    if (part === '/' || part === '\\') pathLabel.appendChild(el('wbr'));
  });
  $('statWorkspace').title = path;
  $('statProjectName').textContent = label || 'No project selected';
  $('statProjectName').title = path;
  $('statWsLabel').textContent = p ? 'Project folder' : 'Workspace folder';
  $('wsLabel').textContent = (!p && path) ? 'on ' + baseName(path) : '';
  $('wsLabel').title = p ? '' : path;
  $('wsLabel').hidden = !!p;
  $('treeRootName').textContent = label || 'workspace';
  $('treeRootName').title = path;

  const key = projectKey();
  if (key === state.lastProjectKey) return;
  state.lastProjectKey = key;
  state.treeLoaded = false;
  $('treeRoot').textContent = '';
  if (state.filesOk && state.sideTab === 'files') loadTreeRoot();
  if (state.preview.ok !== null) resetPreviewForProject();   // different folder, different app (v8)
}

function renderProjects() {
  const wrap = $('projWrap');
  const on = hasProjects();
  wrap.hidden = !on;
  $('fineProjKey').hidden = !on;
  $('fineProjWord').hidden = !on;
  if (!on) { closeProjMenu(); return; }
  const p = activeProjectObj();
  $('projBtnName').textContent = projectName(p);
  $('projBtn').title = projectPath(p) + ' — switch project (' + MOD + 'P)';
  if (projMenuOpen()) renderProjMenu();
}

function projMenuOpen() { return $('projMenu').classList.contains('open'); }
function closeProjMenu() {
  $('projMenu').classList.remove('open');
  $('projBtn').setAttribute('aria-expanded', 'false');
}
function toggleProjMenu(force) {
  if (!hasProjects()) return;
  const open = force == null ? !projMenuOpen() : !!force;
  closeMenus();
  closeRowMenu();
  if (!open) return;
  renderProjMenu();
  $('projMenu').classList.add('open');
  $('projBtn').setAttribute('aria-expanded', 'true');
  const first = $('projMenu').querySelector('button');
  if (first) first.focus({ preventScroll: true });
}

function renderProjMenu() {
  if (state.renamingProject) return;          // never rebuild under an open name field
  const menu = $('projMenu');
  closeRowMenu();
  menu.textContent = '';
  menu.appendChild(el('span', 'proj-label', 'Projects'));
  const list = el('div', 'proj-list');
  (state.projects || []).forEach(p => list.appendChild(projRow(p)));
  menu.appendChild(list);
  const add = el('button', 'proj-add');
  add.setAttribute('role', 'menuitem');
  add.appendChild(el('span', 'ic', '＋'));
  add.appendChild(el('span', null, 'Add project…'));
  add.addEventListener('click', () => { closeProjMenu(); openAddProject(); });
  menu.appendChild(add);
}
function projRow(p) {
  const active = p.id === state.activeProject;
  const row = el('div', 'proj-row' + (active ? ' active' : ''));
  const pick = el('button', 'proj-pick');
  pick.setAttribute('role', 'menuitemradio');
  pick.setAttribute('aria-checked', active ? 'true' : 'false');
  pick.appendChild(el('span', 'check', active ? '✓' : ''));
  const col = el('span', 'col');
  col.appendChild(el('b', null, projectName(p)));
  col.appendChild(el('span', 'pth', shortPath(projectPath(p))));
  pick.appendChild(col);
  pick.title = projectPath(p);
  pick.addEventListener('click', () => {
    if (active) { closeProjMenu(); $('projBtn').focus({ preventScroll: true }); return; }
    switchProject(p);
  });
  row.appendChild(pick);

  const more = el('button', 'proj-more', '⋯');
  more.setAttribute('aria-label', 'Options for ' + projectName(p));
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  more.addEventListener('click', e => {
    e.stopPropagation();
    toggleRowMenu(row, more, (menu) => {
      const rename = el('button', null, 'Rename');
      rename.setAttribute('role', 'menuitem');
      rename.addEventListener('click', () => { closeRowMenu(); startProjectRename(row, p); });
      menu.appendChild(rename);
      const rm = el('button', 'danger', 'Remove');
      rm.setAttribute('role', 'menuitem');
      if ((state.projects || []).length < 2) {
        rm.disabled = true;
        rm.title = 'This is your only project — add another first.';
      } else {
        rm.addEventListener('click', () => confirmRemoveProject(menu, p));
      }
      menu.appendChild(rm);
    });
  });
  row.appendChild(more);
  return row;
}

function switchProject(p) {
  closeProjMenu();
  if (p.id === state.activeProject) return;
  if (!send({ type: 'switch_project', projectId: p.id })) {
    toast('bad', 'Not connected', 'Still on ' + projectName(activeProjectObj()) + ' — the server is unreachable.');
    return;
  }
  // Paint the new project immediately; the sessions swap when the list lands.
  state.pendingProject = p.id;
  state.activeProject = p.id;
  clearTimeout(state.projectTimer);
  state.projectTimer = setTimeout(() => {
    if (!state.pendingProject) return;
    settleProjectSwitch();
    renderSessions();
    toast('warn', 'Still on the old project', 'This server did not answer the switch. Nothing changed.');
  }, 6000);
  renderProjects();
  applyProjectContext();
  renderSessions();
  $('projBtn').focus({ preventScroll: true });
}
function settleProjectSwitch() {
  clearTimeout(state.projectTimer);
  state.projectTimer = null;
  state.pendingProject = null;
}

function startProjectRename(row, p) {
  const pick = row.querySelector('.proj-pick');
  if (!pick) return;
  const input = el('input', 'rename-input');
  input.type = 'text';
  input.value = projectName(p);
  input.maxLength = 80;
  input.setAttribute('aria-label', 'Project name');
  pick.hidden = true;
  row.insertBefore(input, pick);
  state.renamingProject = p.id;
  let done = false;
  const finish = commit => {
    if (done) return;
    done = true;
    state.renamingProject = null;
    const next = input.value.trim();
    input.remove();
    pick.hidden = false;
    if (commit && next && next !== projectName(p)) {
      if (send({ type: 'rename_project', projectId: p.id, name: next })) p.name = next;   // optimistic
      else toast('bad', 'Not connected', 'The new name will not stick until the server is back.');
    }
    renderProjects();
    renderProjMenu();
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  input.focus();
  input.select();
}
function confirmRemoveProject(menu, p) {
  menu.textContent = '';
  menu.appendChild(el('p', 'confirm-q',
    'Remove “' + projectName(p) + '” from VibeCoderPro? The folder and its sessions stay on disk — you can add it back any time.'));
  const row = el('div', 'confirm-row');
  const yes = el('button', 'yes', 'Remove');
  const no = el('button', 'no', 'Keep');
  yes.addEventListener('click', () => {
    closeRowMenu();
    if (!send({ type: 'remove_project', projectId: p.id })) {
      toast('bad', 'Not connected', 'Nothing was removed — the server is unreachable.');
      return;
    }
    if (p.id === state.activeProject) state.pendingProject = null;   // the server picks the next one
    toast('ok', 'Project removed', projectName(p) + ' is off the list. The folder and its sessions are untouched.');
  });
  no.addEventListener('click', () => closeRowMenu());
  row.appendChild(yes); row.appendChild(no);
  menu.appendChild(row);
  yes.focus();
}

/* ── Add project modal — same directory picker as onboarding ──── */
function openAddProject() {
  if (window.harnessDesktop?.pickProjectFolder) {
    if (state.nativeProjectPickerBusy) return;
    state.nativeProjectPickerBusy = true;
    closeProjMenu();
    window.harnessDesktop.pickProjectFolder().then(picked => {
      if (!picked || picked.canceled || !picked.path || !picked.authorization) return;
      addSelectedProject(picked.path, picked.name, picked.authorization);
    }).catch(err => toast('warn', 'Cannot open that folder', err.message || 'Try selecting the folder again.'))
      .finally(() => { state.nativeProjectPickerBusy = false; });
    return;
  }
  if (state.addProject) return;
  const pk = makePicker(renderAddProject, () => {
    $('addProjGo').disabled = !pickerChosenPath(pk);
  });
  pk.verb = 'Add ';
  pk.onSubmit = submitAddProject;
  state.addProject = pk;
  renderAddProject();
  openOverlay($('addProj'), { onClose: () => { state.addProject = null; } });
  pickerStart(pk, currentPath());

}
function closeAddProject() { closeOverlay($('addProj')); }
function renderAddProject() {
  const pk = state.addProject;
  if (!pk) return;
  const body = $('addProjBody');
  body.textContent = '';
  body.appendChild(el('p', 'onb-sub', 'Pick a folder. The agent reads and writes inside it and nowhere else, and its sessions stay with it.'));
  body.appendChild(pickerPane(pk));
  $('addProjGo').disabled = !pickerChosenPath(pk);
}
function submitAddProject() {
  const pk = state.addProject;
  if (!pk) return;
  const path = pickerChosenPath(pk);
  if (!path) return;
  addSelectedProject(path, pk.nativeName, pk.nativeAuthorization);
}
function addSelectedProject(path, name, authorization) {
  if (!send({ type: 'add_project', path, ...(name ? { name } : {}), ...(authorization ? { desktopAuthorization: authorization } : {}) })) {
    toast('bad', 'Not connected', 'The project was not added — the server is unreachable.');
    return;
  }
  state.pendingProject = 'new';        // the next session_list is the new project's
  clearTimeout(state.projectTimer);
  state.projectTimer = setTimeout(() => {
    if (!state.pendingProject) return;
    settleProjectSwitch();
    renderSessions();
  }, 6000);
  closeAddProject();
  toast('ok', 'Now on ' + baseName(path), 'New sessions land in this project. Switch back any time with ' + MOD + 'P.');
}

/* The saved chain only carries ENABLED models. Disabled ones are remembered
   here so the toggle in Settings is reversible without losing the order. */
function syncChainOrder() {
  const chain = state.config.fallbackChain || [];
  const keep = state.chainOrder.filter(id => chain.indexOf(id) >= 0 || state.chainOff[id]);
  chain.forEach(id => { if (keep.indexOf(id) < 0) keep.push(id); });
  state.chainOrder = keep;
  // anything present in the saved chain is by definition enabled
  chain.forEach(id => { delete state.chainOff[id]; });
}
function chainRowsModel() {
  return state.chainOrder.map(id => ({ id, enabled: !state.chainOff[id] }));
}
function pushChain() {
  const chain = state.chainOrder.filter(id => !state.chainOff[id]);
  state.config.fallbackChain = chain;
  renderCodeChanges();
  if (!send({ type: 'set_config', patch: { fallbackChain: chain } }))
    toast('bad', 'Not connected', 'The routing order will not stick until the server is back.');
}
function onModels(list) {
  state.models = (Array.isArray(list) ? list : []).map(normModel).filter(m => m.id);
  if (state.openRouterSavedAwaitModels) selectAvailableOpenRouterModel();
  const known = state.models.some(m => m.id === state.selectedModel && m.available && !isHiddenSelectorModel(m));
  if (!known) {
    // prefer the first fallback-chain entry the server actually offers, else any available model
    const chainPick = (state.config.fallbackChain || [])
      .find(id => state.models.some(m => m.id === id && m.available && !isHiddenSelectorModel(m)));
    const first = state.models.find(m => m.available && !isHiddenSelectorModel(m));
    state.selectedModel = chainPick || (first ? first.id : state.selectedModel);
  }
  // the chip only shows a server-reported model once status/model_switched says so
  if (!state.serverModel) state.activeModel = state.selectedModel;
  renderModelMenu();
  renderChip();
  renderCodeChanges();
  if (state.onboarding) {
    if (state.onboarding.step === 2 && !state.onboarding.model) state.onboarding.model = defaultModelGuess();
    renderOnb();
  }
  refreshSettings();
}
function fullId(m) {
  if (!m) return '';
  if (typeof m === 'string') return m;
  const id = String(m.id || ''), p = String(m.provider || '');
  if (!p || !id) return id || p;
  return id === p || id.indexOf(p + '/') === 0 ? id : p + '/' + id;
}
function splitModel(full) {
  const s = String(full || ''), i = s.indexOf('/');
  return i < 0 ? { provider: '', name: s } : { provider: s.slice(0, i), name: s.slice(i + 1) };
}
const PROVIDER_LABEL = { openrouter: 'OpenRouter', ollama: 'Ollama', gateway: 'AI gateway', mock: 'Mock' };
function providerLabel(p) { return PROVIDER_LABEL[p] || (p ? p[0].toUpperCase() + p.slice(1) : 'Other'); }
function shortName(full) {
  const parts = splitModel(full).name.split('/');
  return parts[parts.length - 1] || full;
}
function isHiddenSelectorModel(m) {
  const provider = String(m?.provider || '').toLowerCase();
  const id = String(m?.id || '').toLowerCase();
  if (state.config.managedDesktop && provider === 'openrouter') {
    return !(state.config.managedConnected && state.config.managedAI && id === String(state.config.managedModel || '').toLowerCase());
  }
  return (!state.config.managedDesktop || state.config.mockEnabled === false) && (provider === 'mock' || id === 'mock-coder' || id.startsWith('mock/'));
}

/* ══════════════════════════════════════════════════════════════
   v4 — model metadata. One shape for /api/models, the `models`
   frame and /api/models/catalog. Anything the server omits is
   inferred so an older build degrades instead of lying: a
   `:cloud` Ollama tag is never shown as a local model.
   ══════════════════════════════════════════════════════════════ */
const KIND_LABEL = { local: 'Local', cloud: 'Cloud', hosted: 'Hosted', mock: 'Offline' };
const KIND_TITLE = {
  local: 'Runs on this machine.',
  cloud: 'Runs on Ollama’s servers — needs your Ollama account and a connection.',
  hosted: 'Runs on the provider’s servers.',
  mock: 'Built in. No key, no network.'
};
function inferKind(provider, name, raw) {
  if (raw && KIND_LABEL[raw]) return raw;
  if (provider === 'mock') return 'mock';
  if (provider === 'ollama') return /(^|[:_\-])cloud$/i.test(String(name || '')) ? 'cloud' : 'local';
  return 'hosted';
}
function normModel(m) {
  if (!m) return { id: '' };
  const id = fullId(m);
  const sp = splitModel(id);
  const provider = m.provider || sp.provider;
  const rawName = m.name || sp.name;
  const cloudish = !!(m.remote_host || m.remote_model);
  let kind = cloudish ? 'cloud' : inferKind(provider, rawName, m.kind);
  // When Ollama is unreachable the server cannot read the tag details and
  // falls back to "local" for chain ids. A `…:cloud` / `…-cloud` tag is never
  // a local model, so the name wins that one direction — never the reverse.
  if (kind === 'local' && provider === 'ollama' && /(^|[:_\-])cloud$/i.test(String(rawName || ''))) kind = 'cloud';
  return {
    id: id,
    provider: provider,
    name: rawName,
    available: m.available !== false,
    kind: kind,
    contextLength: typeof m.contextLength === 'number' ? m.contextLength : null,
    paramSize: m.paramSize ? String(m.paramSize) : null,
    sizeBytes: typeof m.sizeBytes === 'number' ? m.sizeBytes : null,
    // tri-state on purpose: null = this server never said, so no badge is claimed
    supportsTools: typeof m.supportsTools === 'boolean' ? m.supportsTools : null,
    pricing: m.pricing && typeof m.pricing === 'object' ? m.pricing : null,
    unavailableReason: m.unavailableReason ? String(m.unavailableReason) : null,
    coding: m.coding === true,
    /* v5 — the live catalog carries a blurb and a free-tier flag. Both are
       optional: a server that omits them just renders one line less. */
    description: unentity(typeof m.description === 'string' ? m.description.trim() : ''),
    free: m.free === true || isFreePricing(m.pricing)
  };
}
function isFreePricing(p) {
  if (!p || typeof p !== 'object') return false;
  const a = typeof p.promptPerM === 'number' ? p.promptPerM : null;
  const b = typeof p.completionPerM === 'number' ? p.completionPerM : null;
  if (a == null && b == null) return false;
  return (a || 0) === 0 && (b || 0) === 0;
}
function modelById(id) { return state.models.find(m => m.id === id) || null; }
function fmtCtx(n) {
  if (!n || !isFinite(n)) return '';
  if (n >= 1000000) return String(+(n / 1000000).toFixed(1)).replace(/\.0$/, '') + 'M ctx';
  if (n >= 1000) return Math.round(n / 1000) + 'K ctx';
  return n + ' ctx';
}
function money(v) {
  if (v == null || !isFinite(v)) return '';
  if (v === 0) return '0';
  return v < 1 ? String(+v.toFixed(3)) : String(+v.toFixed(2));
}
function fmtPrice(p) {
  if (!p) return '';
  const a = typeof p.promptPerM === 'number' ? p.promptPerM : null;
  const b = typeof p.completionPerM === 'number' ? p.completionPerM : null;
  if (a == null && b == null) return '';
  if ((a || 0) === 0 && (b || 0) === 0) return 'free';
  if (a != null && b != null) return '$' + money(a) + '/$' + money(b) + ' per M';
  return '$' + money(a == null ? b : a) + ' per M';
}
/* The one-line "what is this model" summary used everywhere a model is listed. */
function metaLine(m) {
  return [m.paramSize, fmtCtx(m.contextLength), fmtPrice(m.pricing),
          m.sizeBytes ? humanSize(m.sizeBytes) : '']
    .filter(Boolean).join(' · ');
}
function badge(cls, text, title) {
  const b = el('span', 'badge ' + cls, text);
  if (title) b.title = title;
  return b;
}
function kindBadge(kind) {
  return badge('k-' + kind, KIND_LABEL[kind] || kind, KIND_TITLE[kind] || '');
}
/* Tri-state, and only meaningful for a model you could actually pick:
   an entry that is unavailable has its reason to tell instead. */
function toolsBadge(supports, available) {
  if (available === false) return null;
  if (supports === true) return badge('tools', 'Tools', 'Can run the agent’s tools — reads, edits, commands.');
  if (supports === false) return badge('notools', 'No tools',
    'Text only — this model cannot read or edit files, so it cannot drive the agent.');
  return null;                       // unknown: claim nothing
}
/* Why a model can't be picked. Server truth first, then a plain-language guess. */
function whyUnavailable(m) {
  if (!m) return 'This server does not offer that model right now.';
  if (m.unavailableReason) return m.unavailableReason;
  if (m.provider === 'openrouter') return 'Needs an OpenRouter key.';
  if (m.provider === 'ollama') return 'Ollama is not running, or this model is not installed.';
  return 'Not available right now.';
}

/* v7 — the top-bar model chip is gone (it duplicated this pill), so the
   composer's picker is the shell's single model surface. */
function renderChip() {
  $('modelBtnName').textContent = state.selectedModel ? shortName(state.selectedModel) : '—';
  $('modelBtn').title = state.selectedModel || 'Choose a model';
  renderOpenRouterSetupCta();
}
function needsOpenRouterSetup() {
  if (state.config.managedDesktop || keyIsSet()) return false;
  return !state.models.some(m => m.available && (m.provider === 'openrouter' || m.provider === 'ollama'));
}
function openOpenRouterSetup() {
  if (state.config.managedDesktop) return;
  if (state.onboarding) { onbStep(1); return; }
  closeMenus();
  openSettings('providers');
}
function renderOpenRouterSetupCta() {
  const row = $('modelBtn')?.parentElement;
  if (!row) return;
  let button = $('connectOpenRouterBtn');
  if (!button) {
    button = el('button', 'btn-sm connect-openrouter', 'Connect OpenRouter');
    button.id = 'connectOpenRouterBtn';
    button.type = 'button';
    button.setAttribute('aria-label', 'Connect OpenRouter to use hosted AI models');
    button.addEventListener('click', openOpenRouterSetup);
    const approval = $('approvalBtn');
    row.insertBefore(button, approval || null);
  }
  button.hidden = !needsOpenRouterSetup();
  button.disabled = state.openRouterSavePending;
  button.textContent = state.openRouterSavePending ? 'Connecting…' : 'Connect OpenRouter';
  button.title = 'Add your OpenRouter key to use hosted models';
}
function selectAvailableOpenRouterModel() {
  const model = state.models.find(m => m.available && m.provider === 'openrouter' && !isHiddenSelectorModel(m));
  if (!model) return false;
  state.openRouterSavedAwaitModels = false;
  state.selectedModel = model.id;
  if (!state.serverModel) state.activeModel = model.id;
  try { localStorage.setItem('hs-model', model.id); } catch (e) {}
  return true;
}
function onProviderKeySaved(frame) {
  if (state.config.managedDesktop || frame.provider !== 'openrouter' || !state.openRouterSavePending) return;
  clearTimeout(state.openRouterSaveTimer);
  state.openRouterSavePending = false;
  state.openRouterSavedAwaitModels = true;
  state.config.openrouterKeySet = true;
  delete state.config.openrouterKeyLast4;
  state.providerStatus.openrouter = { state: 'ok', detail: 'OpenRouter is connected.' };
  clearTimeout(state.providerWaiters.openrouter);
  const input = document.querySelector('[aria-label="OpenRouter API key"]');
  if (input) input.value = '';
  if (state.onboarding) state.onboarding.keyDraft = '';
  selectAvailableOpenRouterModel();
  renderChip();
  renderModelMenu();
  paintProviderPills();
  if (state.onboarding) renderOnb();
  if (settingsOpen()) renderSettings();
  toast('ok', 'OpenRouter connected', state.selectedModel && /^openrouter\//i.test(state.selectedModel)
    ? shortName(state.selectedModel) + ' is ready to use.'
    : 'Your key is saved. OpenRouter models are loading.');
}
function renderModelMenu() {
  const menu = $('modelMenu');
  menu.textContent = '';
  const visibleModels = state.models.filter(m => !isHiddenSelectorModel(m));
  if (!visibleModels.length) {
    menu.appendChild(el('p', 'menu-empty', 'No models yet — connect a provider in Settings (' + MOD + ',).'));
    return;
  }
  const chain = (state.config.fallbackChain || []).filter(id => !/^mock(?:\/|-|$)/i.test(id));
  const chainIds = new Set(chain);
  const appendOption = (m, chainIndex = -1) => {
    const sel = m.id === state.selectedModel;
    const b = el('button', 'model-opt' + (sel ? ' sel' : '') + (m.available ? '' : ' out'));
    b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', sel ? 'true' : 'false');
    b.appendChild(el('span', 'check', sel ? '✓' : ''));
    b.appendChild(el('span', 'n', m.name || m.id));
    b.appendChild(kindBadge(m.kind));
    const chainRole = chainIndex === 0 ? 'Primary' : chainIndex > 0 ? 'Fallback ' + chainIndex : '';
    const detail = state.exhausted[m.id] ? 'rate-limited'
      : (m.available ? metaLine(m) : whyUnavailable(m));
    const hint = [chainRole, detail].filter(Boolean).join(' · ');
    const u = el('span', 'u', hint);
    if (hint) u.title = hint;
    b.appendChild(u);
    b.title = m.id + (m.available ? '' : ' — ' + whyUnavailable(m));
    if (!m.available) b.disabled = true;
    b.addEventListener('click', () => {
      state.selectedModel = m.id;
      try { localStorage.setItem('hs-model', m.id); } catch (e) {}
      if (state.status !== 'working') state.activeModel = m.id;
      closeMenus();
      renderModelMenu(); renderChip(); renderCodeChanges();
    });
    menu.appendChild(b);
  };

  const configured = chain.map(id => visibleModels.find(m => m.id === id)).filter(Boolean);
  if (configured.length) {
    const g = el('div', 'grp');
    g.appendChild(el('span', 'conn' + (configured.some(m => m.available) ? '' : ' off')));
    g.appendChild(document.createTextNode('Model chain'));
    menu.appendChild(g);
    configured.forEach(m => appendOption(m, chain.indexOf(m.id)));
  }

  const byProvider = new Map();
  visibleModels.filter(m => !chainIds.has(m.id)).forEach(m => {
    if (!byProvider.has(m.provider)) byProvider.set(m.provider, []);
    byProvider.get(m.provider).push(m);
  });
  const providers = Array.from(byProvider.keys()).sort((a, b) => a.localeCompare(b));
  providers.forEach(p => {
    const items = byProvider.get(p).sort((a, b) => a.id.localeCompare(b.id));
    const anyUp = items.some(m => m.available);
    const g = el('div', 'grp');
    g.appendChild(el('span', 'conn' + (anyUp ? '' : ' off')));
    g.appendChild(document.createTextNode(providerLabel(p)));
    menu.appendChild(g);
    items.forEach(m => appendOption(m));
  });
}
/* Bounded lists keep the panel compact; expanded previews preserve their state. */
function contextFileLabel(filePath, status) {
  const parts = String(filePath || '').replace(/\\/g, '/').split('/');
  const label = el('div', 'context-file-label');
  label.appendChild(el('span', 'nm', parts.pop() || filePath));
  const detail = [status && status.replace(/^./, c => c.toUpperCase()), parts.join('/')].filter(Boolean).join(' · ');
  if (detail) label.appendChild(el('span', 'folder', detail));
  return label;
}
function renderCodeChanges() {
  const box = $('codeChanges');
  if (!box) return;
  const expanded = new Set(Array.from(box.querySelectorAll('details[open]')).map(node => node.dataset.path));
  box.textContent = '';
  $('changesCount').textContent = String(state.changes.size);
  if (!state.changes.size) { box.appendChild(el('p', 'ctx-empty', 'No changes yet.')); return; }
  state.changes.forEach((change, filePath) => {
    const card = el('details', 'code-change');
    card.dataset.path = filePath;
    card.open = expanded.has(filePath);
    const summary = el('summary'); summary.title = filePath;
    summary.appendChild(contextFileLabel(filePath, change.status || 'applied'));
    const meta = el('div', 'meta');
    meta.appendChild(el('span', 'add', '+' + change.additions));
    meta.appendChild(el('span', 'del', '−' + change.deletions));
    summary.appendChild(meta);
    summary.appendChild(el('span', 'ctx-chevron', '›')).setAttribute('aria-hidden', 'true');
    card.appendChild(summary);
    if (Array.isArray(change.diff) && change.diff.length) card.appendChild(renderDiffBody(change.diff));
    else card.appendChild(el('p', 'ctx-empty', 'No line preview available.'));
    box.appendChild(card);
  });
}
function renderApproval() {
  const auto = state.config.approvalMode !== 'ask';
  const turn = state.approveAllTurn === true;   // v8 — only until this turn ends
  const b = $('approvalBtn');
  b.textContent = turn ? 'Approving this turn' : auto ? 'Auto-approve' : 'Ask each edit';
  b.setAttribute('aria-pressed', (auto || turn) ? 'true' : 'false');
  b.title = turn ? SCOPE_LABEL + ' — the setting below goes back to ' + (auto ? 'auto-approve' : 'asking') + ' when it ends'
    : auto ? 'Auto-approving file edits; shell commands still ask — click to require every edit'
           : 'Asking before each edit — click to auto-approve';
  $('statApproval').textContent = turn ? 'This turn' : auto ? 'Auto-approve' : 'Ask each edit';
}

/* ── thread rendering ─────────────────────────────────────────── */
const inner = () => $('threadInner');
function clearThread() { inner().textContent = ''; endStreamSilently(); state.statusRow = null; stopTimer(); }
function showEmptyThread() {
  const box = el('div', 'thread-empty');
  box.appendChild(el('h2', null, 'Ready when you are'));
  box.appendChild(el('p', null, 'Describe what to build or fix. The agent reads your files, proposes the edit, and waits for your yes before anything changes on disk.'));
  inner().appendChild(box);
}
function dropEmptyThread() {
  const e = inner().querySelector('.thread-empty');
  if (e) e.remove();
}
function append(node) {
  dropEmptyThread();
  const st = state.statusRow;
  if (st && st.parentNode === inner()) inner().insertBefore(node, st);
  else inner().appendChild(node);
  scrollThread();
  return node;
}
function nearBottom() {
  const t = $('thread');
  return t.scrollHeight - t.scrollTop - t.clientHeight < 140;
}
let stickBottom = true;
function scrollThread(force) {
  if (!force && !stickBottom) return;
  const t = $('thread');
  requestAnimationFrame(() => { t.scrollTop = t.scrollHeight; });
}

function addUser(text) { return append(el('div', 'msg-user', text)); }
function addAssistant(text) {
  const node = el('div', 'msg-ai');
  node.innerHTML = markdown(text);
  return append(node);
}

/* streaming assistant text */
let rafPending = false;
function onDelta(delta) {
  if (!state.stream) {
    state.stream = { node: append(el('div', 'msg-ai streaming')), raw: '' };
  }
  state.stream.raw += delta;
  if (!rafPending) {
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      if (!state.stream) return;
      state.stream.node.innerHTML = markdown(state.stream.raw);  // caret is a CSS ::after
      scrollThread();
    });
  }
}
function endStream() {
  if (!state.stream) return;
  const s = state.stream;
  state.stream = null;
  s.node.classList.remove('streaming');
  s.node.innerHTML = markdown(s.raw);
  if (!s.raw.trim()) s.node.remove();
  scrollThread();
}
function endStreamSilently() { state.stream = null; }

/* tool cards */
const GLYPHS = { read_file: 'Read', list_dir: 'List', grep: 'Search', write_file: 'Write', bash: 'Run' };
function toolGlyph(name) {
  return GLYPHS[name] || String(name || 'Tool').split('_')[0].replace(/^./, c => c.toUpperCase()).slice(0, 10);
}
function toolDesc(name, args) {
  const a = args && typeof args === 'object' ? args : {};
  if (name === 'grep') return '"' + (a.pattern || '') + '"' + (a.path ? ' · ' + a.path : '');
  if (name === 'bash') return a.command || '';
  if (a.path != null) return String(a.path) || '.';
  const keys = Object.keys(a);
  if (!keys.length) return name || '';
  try { return JSON.stringify(a).slice(0, 160); } catch (e) { return name || ''; }
}
function addToolCard(callId, name, args) {
  endStream();
  if (callId != null && state.tools.has(callId)) return state.tools.get(callId).card;
  const card = el('div', 'tool');
  const head = el('button', 'tool-head');
  head.setAttribute('aria-expanded', 'false');
  head.appendChild(el('span', 'glyph', toolGlyph(name)));
  head.appendChild(el('span', 'desc', toolDesc(name, args)));
  const meta = el('span', 'meta');
  meta.appendChild(el('span', 'spinner sm'));
  meta.appendChild(el('span', null, 'running'));
  head.appendChild(meta);
  head.appendChild(el('span', 'chev', '▶'));
  head.addEventListener('click', () => {
    const open = card.classList.toggle('open');
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  const body = el('div', 'tool-body');
  let argText = '';
  try { argText = JSON.stringify(args == null ? {} : args, null, 2); } catch (e) { argText = String(args); }
  body.textContent = argText;
  card.appendChild(head); card.appendChild(body);
  append(card);
  if (callId != null) state.tools.set(callId, { card, body, meta });
  return card;
}
function fillToolCard(callId, output, isError, fileChange) {
  /* v8 (bug 1): the write itself reports what it changed, so "Files touched"
     is complete in auto-approve mode too — where no diff card ever exists.
     Registering runs even if the card is gone (a replayed transcript). */
  if (fileChange && !isError) registerFileChange(fileChange);
  const entry = state.tools.get(callId);
  if (!entry) return;
  const text = output == null ? '' : String(output);
  entry.body.textContent = text || '(no output)';
  entry.meta.textContent = '';
  const lines = text ? text.split('\n').length : 0;
  entry.meta.appendChild(el('span', null, isError ? 'error' : (lines ? lines + ' line' + (lines === 1 ? '' : 's') : 'done')));
  entry.meta.className = 'meta' + (isError ? ' bad' : '');
  if (fileChange && fileChange.recoveryId && !isError && !entry.card.querySelector('[data-recovery-id]')) {
    const undo = el('button', 'btn-sm', fileChange.restored ? 'Restored' : 'Undo this edit');
    undo.dataset.recoveryId = fileChange.recoveryId;
    undo.disabled = !!fileChange.restored;
    const ownerSession = state.sessionId;
    undo.addEventListener('click', () => {
      if (state.status === 'working') {
        toast('bad', 'Task is running', 'Wait for the task to finish before undoing this edit.');
        return;
      }
      if (!send({ type: 'restore_checkpoint', sessionId: ownerSession, checkpointId: fileChange.recoveryId })) {
        toast('bad', 'Not connected', 'Reconnect before restoring this edit.');
      }
    });
    entry.card.appendChild(undo);
  }
  if (isError) { entry.card.classList.add('err', 'open'); entry.card.querySelector('.tool-head').setAttribute('aria-expanded', 'true'); }
  scrollThread();
}

/* permission cards (write diff + bash) */
function addPermissionCard(callId, kind, detail, resolution) {
  endStream();
  if (callId != null && state.perms.has(callId)) {
    if (resolution) resolvePermission(callId, resolution === 'approved');
    return state.perms.get(callId).card;
  }
  const card = el('div', 'diff' + (resolution ? '' : ' pending'));
  const head = el('div', 'diff-head');

  if (kind === 'bash') {
    head.appendChild(el('span', 'kind', 'BASH'));
    head.appendChild(el('span', 'file', 'Run command in workspace'));
    card.appendChild(head);
    const body = el('div', 'cmd-body');
    body.appendChild(el('span', 'prompt', '$ '));
    body.appendChild(document.createTextNode(String(detail.command == null ? '' : detail.command)));
    card.appendChild(body);
  } else {
    head.appendChild(el('span', 'kind', 'WRITE'));
    head.appendChild(el('span', 'file', detail.path || 'untitled'));
    const adds = typeof detail.additions === 'number' ? detail.additions
      : (detail.diff || []).filter(d => d.op === 'add').length;
    const dels = typeof detail.deletions === 'number' ? detail.deletions
      : (detail.diff || []).filter(d => d.op === 'del').length;
    const stats = el('span', 'stats');
    stats.appendChild(el('span', 'add', '+' + adds));
    stats.appendChild(document.createTextNode(' '));
    stats.appendChild(el('span', 'del', '−' + dels));
    head.appendChild(stats);
    card.appendChild(head);
    card.appendChild(renderDiffBody(detail.diff || []));
    if (detail.path && resolution !== 'rejected') registerFile(detail.path, adds, dels, resolution === 'approved');
    if (detail.path && resolution !== 'rejected') {
      registerCodeChange(detail.path, adds, dels, detail.diff || [], resolution === 'approved' ? 'applied' : 'awaiting approval', callId);
    }
  }

  const actions = el('div', 'diff-actions');
  card.appendChild(actions);
  append(card);
  const entry = { card, actions, kind, callId, path: kind === 'write' ? (detail.path || '') : '' };
  if (callId != null) state.perms.set(callId, entry);

  if (resolution) paintResolved(entry, resolution === 'approved');
  else paintPending(entry);
  return card;
}
function renderDiffBody(lines) {
  const body = el('div', 'diff-body');
  if (!lines.length) {
    body.appendChild(el('div', 'dl ctx')).appendChild(el('span', 'c', '(no changes reported)'));
    return body;
  }
  lines.forEach(d => {
    const op = d && d.op === 'add' ? 'add' : d && d.op === 'del' ? 'del' : 'ctx';
    const row = el('div', 'dl ' + op);
    row.appendChild(el('span', 'ln', d && d.ln != null ? String(d.ln) : ''));
    const sign = op === 'add' ? '+' : op === 'del' ? '-' : ' ';
    row.appendChild(el('span', 'c', sign + ' ' + String(d && d.text != null ? d.text : '')));
    body.appendChild(row);
  });
  return body;
}
function paintPending(entry) {
  entry.actions.textContent = '';
  entry.card.classList.add('pending');
  const ok = el('button', 'btn btn-approve', 'Approve');
  const no = el('button', 'btn btn-reject', 'Reject');
  // v8 (item 3): the third way out of a 10-file build — approve this one and
  // stop asking until the turn ends, without touching the global setting.
  const all = el('button', 'btn btn-all', 'Approve all in this turn');
  all.title = 'Approve this and everything else the agent does in this turn. Back to asking when the turn ends.';
  ok.addEventListener('click', () => respond(entry, true));
  no.addEventListener('click', () => respond(entry, false));
  all.addEventListener('click', () => respond(entry, true, 'turn'));
  entry.actions.appendChild(ok);
  entry.actions.appendChild(all);
  entry.actions.appendChild(no);
  entry.actions.appendChild(el('span', 'hint', '⏎ approve · esc reject'));
  entry.card.addEventListener('keydown', e => {
    if (e.key === 'Escape' && entry.card.classList.contains('pending')) { e.preventDefault(); respond(entry, false); }
  });
  // move focus to the decision only if the composer isn't being used;
  // preventScroll keeps the browser from scrolling the whole document
  if (document.activeElement !== $('input')) setTimeout(() => ok.focus({ preventScroll: true }), 30);
  scrollThread();
}
function respond(entry, approved, scope) {
  const frame = { type: 'approve', sessionId: state.sessionId, callId: entry.callId, approved: approved };
  if (scope) frame.scope = scope;
  send(frame);
  paintResolved(entry, approved);
  // Optimistic: the server confirms with an `approval_scope` frame, but the
  // status row should not lag a round trip behind the click.
  if (approved && scope === 'turn') setApprovalScope(true);
  $('input').focus();
}
function resolvePermission(callId, approved, why) {
  const entry = state.perms.get(callId);
  if (entry) paintResolved(entry, approved, why);
}
/* Why a card resolved without anyone clicking it (v8). */
function autoWhy(reason) {
  return reason === 'approval-mode' ? 'auto-approve was turned on' : 'approved automatically';
}
function paintResolved(entry, approved, why) {
  if (!approved && entry.path) dropProposedFile(entry.path);
  if (entry.kind === 'write' && entry.path) {
    const key = String(entry.path).replace(/^\.\//, '');
    const change = state.changes.get(key);
    if (change && change.callId === entry.callId) {
      if (approved) change.status = 'applied';
      else state.changes.delete(key);
      renderCodeChanges();
    }
  }
  entry.card.classList.remove('pending');
  entry.actions.textContent = '';
  const label = entry.kind === 'bash'
    ? (approved ? '✓ Command approved' : '✕ Command rejected')
    : (approved ? '✓ Applied' : '✕ Rejected — tell the agent what to change.');
  const row = el('span', approved ? 'applied' : 'declined', label);
  if (approved && why) row.appendChild(el('span', 'why', ' · ' + why));
  entry.actions.appendChild(row);
}

/* system note + toasts */
function addSysNote(from, to, reason) {
  const line = el('div', 'sysline');
  line.appendChild(el('span', null, '⇄'));
  const swap = el('span', 'swap');
  swap.appendChild(el('b', null, shortName(from || '?')));
  swap.appendChild(document.createTextNode(' ' + (reason ? '(' + reason + ')' : 'unavailable') + ' → switched to '));
  swap.appendChild(el('b', null, shortName(to || '?')));
  swap.appendChild(document.createTextNode('. Context replayed, task resumed.'));
  line.appendChild(swap);
  endStream();
  return append(line);
}
function onModelSwitched(f) {
  if (f.from) state.exhausted[f.from] = true;
  if (f.to) {
    state.activeModel = f.to; state.selectedModel = f.to; state.serverModel = true;
    try { localStorage.setItem('hs-model', f.to); } catch (e) {}
  }
  state.usage.switches = (state.usage.switches || 0) + 1;
  addSysNote(f.from, f.to, f.reason);
  renderChip(); renderCodeChanges(); renderModelMenu(); renderUsage();
  toast('warn', 'Model switched', shortName(f.from || '?') + ' → ' + shortName(f.to || '?') +
    (f.reason ? ' (' + f.reason + ')' : '') + '. Context replayed.');
}
function toast(kind, title, body) {
  const t = el('div', 'toast' + (kind === 'ok' ? ' ok' : kind === 'bad' ? ' bad' : ''));
  const box = el('div');
  box.appendChild(el('b', null, title));
  box.appendChild(el('p', null, body));
  t.appendChild(box);
  const x = el('button', 'x', '✕');
  x.setAttribute('aria-label', 'Dismiss notification');
  x.addEventListener('click', () => t.remove());
  t.appendChild(x);
  $('toasts').appendChild(t);
  setTimeout(() => t.remove(), kind === 'bad' ? 9000 : 6000);
}
function onError(f) {
  if (f.requestType === 'set_key' && (f.provider == null || f.provider === 'openrouter') && state.openRouterSavePending) {
    clearTimeout(state.openRouterSaveTimer);
    state.openRouterSavePending = false;
    state.openRouterSavedAwaitModels = false;
    state.providerStatus.openrouter = { state: 'bad', detail: f.message || 'The key was not saved.' };
    restoreOpenRouterKeyForm();
    renderChip();
    paintProviderPills();
    if (state.onboarding) renderOnb();
    toast('bad', 'OpenRouter key not saved', f.message || 'Check the key and try again.');
    return;
  }
  toast('bad', 'Error', f.message || 'Something went wrong.');
  if (mine(f) && (!f.requestType || f.requestType === 'user_message')) {
    setStatus(f.state === 'working' ? 'working' : 'idle');
  }
}

/* status + usage */
function onStatus(f) {
  if (f.model) { state.activeModel = f.model; state.serverModel = true; }
  setStatus(f.state === 'working' ? 'working' : 'idle');
  if (f.state !== 'working') {
    // idle: the top chip re-syncs to the composer's selection — one source of
    // truth; it only diverges while a fallback is actually running a turn
    state.serverModel = false;
    state.activeModel = state.selectedModel;
    setApprovalScope(false);   // per-turn approval never outlives the turn (v8)
  }
  renderChip(); renderCodeChanges();
}
function setStatus(next) {
  state.status = next;
  const busy = next === 'working';
  const input = $('input'), sendBtn = $('sendBtn');
  input.disabled = busy;
  $('inputWrap').classList.toggle('busy', busy);
  sendBtn.textContent = busy ? 'Stop' : 'Send';
  sendBtn.classList.toggle('stop', busy);
  if (busy) {
    if (!state.statusRow) {
      const row = el('div', 'status');
      row.setAttribute('aria-live', 'polite');
      row.appendChild(el('span', 'spinner'));
      row.appendChild(el('span', null, 'Working · '));
      const secs = el('span', 'secs', '0s');
      row.appendChild(secs);
      const stop = el('button', 'stop-btn', 'Stop');
      stop.addEventListener('click', stopRun);
      row.appendChild(stop);
      row.appendChild(el('span', 'scope', SCOPE_LABEL)).hidden = !state.approveAllTurn;
      dropEmptyThread();
      inner().appendChild(row);
      state.statusRow = row;
      startTimer(secs);
      scrollThread();
    }
  } else {
    endStream();
    stopTimer();
    if (state.statusRow) { state.statusRow.remove(); state.statusRow = null; }
  }
}
/* v8 — per-turn approval, announced where the turn's state already lives. */
const SCOPE_LABEL = 'Approving the rest of this turn';
function setApprovalScope(on) {
  const next = !!on;
  const changed = state.approveAllTurn !== next;
  state.approveAllTurn = next;
  renderApprovalScope();
  if (!changed) return;
  if (next) announce(SCOPE_LABEL + '. Edits and commands will not stop for you until it ends.');
  else if (state.config.approvalMode === 'ask') announce('Back to asking before each edit.');
}
function renderApprovalScope() {
  const chip = state.statusRow ? state.statusRow.querySelector('.scope') : null;
  if (chip) chip.hidden = !state.approveAllTurn;
  renderApproval();
}
function startTimer(node) {
  let s = 0;
  stopTimer();
  state.timer = setInterval(() => { s++; node.textContent = s + 's'; }, 1000);
}
function stopTimer() { if (state.timer) { clearInterval(state.timer); state.timer = null; } }
function stopRun() {
  send({ type: 'stop', sessionId: state.sessionId });
  const row = state.statusRow;
  if (row) { const b = row.querySelector('.stop-btn'); if (b) { b.disabled = true; b.textContent = 'Stopping…'; } }
}
function onUsage(f) {
  state.usage = {
    tokensIn: f.tokensIn || 0,
    tokensOut: f.tokensOut || 0,
    switches: f.switches || 0
  };
  renderUsage();
}
/* v7 — the top-bar usage chip is gone; the context panel already had these. */
function renderUsage() {
  $('statIn').textContent = fmt(state.usage.tokensIn);
  $('statOut').textContent = fmt(state.usage.tokensOut);
  $('statSwitch').textContent = fmt(state.usage.switches);
}
/* One place where a path enters "Files touched" (v8). Keyed by path and always
   SET, never added to, so a diff card and the write's own report of the same
   path collapse into one row instead of counting the edit twice. */
function registerFile(path, additions, deletions, applied) {
  const key = String(path == null ? '' : path).replace(/^\.\//, '');
  if (!key || key === '.') return;
  state.files.set(key, {
    additions: typeof additions === 'number' && isFinite(additions) ? additions : 0,
    deletions: typeof deletions === 'number' && isFinite(deletions) ? deletions : 0,
    applied: !!applied           // false = proposed, still waiting for a yes
  });
  renderFiles();
}
/* A rejected proposal never touched disk, so it must not stay in the list. */
function dropProposedFile(path) {
  const key = String(path == null ? '' : path).replace(/^\.\//, '');
  const rec = key && state.files.get(key);
  if (!rec || rec.applied) return;
  state.files.delete(key);
  renderFiles();
}
function registerFileChange(fc) {
  if (!fc || typeof fc !== 'object' || !fc.path) return;
  registerFile(fc.path, fc.additions, fc.deletions, true);
  const key = String(fc.path).replace(/^\.\//, '');
  const existing = state.changes.get(key) || {};
  registerCodeChange(key, fc.additions, fc.deletions, fc.diff || existing.diff || [], fc.restored ? 'restored' : 'applied', existing.callId);
  previewOnWrite(String(fc.path).replace(/^\.\//, ''));
}
function registerCodeChange(path, additions, deletions, diff, status, callId) {
  const key = String(path == null ? '' : path).replace(/^\.\//, '');
  if (!key || key === '.') return;
  state.changes.set(key, {
    additions: Number.isFinite(additions) ? additions : 0,
    deletions: Number.isFinite(deletions) ? deletions : 0,
    diff: Array.isArray(diff) ? diff : [],
    status: status || 'applied',
    callId,
  });
  renderCodeChanges();
}
function renderFiles() {
  const box = $('filesList');
  box.textContent = '';
  $('filesCount').textContent = String(state.files.size);
  if (!state.files.size) { box.appendChild(el('p', 'ctx-empty', 'No files changed yet.')); return; }
  state.files.forEach((v, path) => {
    const row = el('div', 'file-row');
    row.title = path;
    const icon = el('span', 'file-icon');
    icon.innerHTML = svg('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/>');
    row.appendChild(icon);
    row.appendChild(contextFileLabel(path, v.applied ? '' : 'awaiting approval'));
    const chg = el('span', 'chg');
    chg.appendChild(el('span', 'add', '+' + v.additions));
    chg.appendChild(document.createTextNode(' '));
    chg.appendChild(el('span', 'del', '−' + v.deletions));
    row.appendChild(chg);
    box.appendChild(row);
  });
}

/* ── composer ─────────────────────────────────────────────────── */
function autogrow() {
  const t = $('input');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 210) + 'px';
}
function submit(text) {
  const body = String(text == null ? '' : text).trim();
  if (!body) return false;
  if (!state.sessionId) {                 // no session yet: create, then flush on session_loaded
    if (!send({ type: 'new_session' })) {
      toast('bad', 'Not connected', 'Message not sent — waiting for the server to come back.');
      return false;
    }
    state.pendingText = body;
    return true;
  }
  if (!send({ type: 'user_message', sessionId: state.sessionId, text: body, model: state.selectedModel })) {
    toast('bad', 'Not connected', 'Message not sent — waiting for the server to come back.');
    return false;
  }
  addUser(body);
  setStatus('working');
  if (state.title === 'New session' || !state.title) {
    state.title = body.slice(0, 60);
    paintDocTitle();
  }
  return true;
}
function sendFromComposer() {
  const t = $('input');
  if (!t.value.trim()) return;
  if (submit(t.value)) { t.value = ''; autogrow(); }   // keep the draft if the send failed
}

/* ── menus ────────────────────────────────────────────────────── */
function closeMenus() {
  $('modelMenu').classList.remove('open');
  $('modelBtn').setAttribute('aria-expanded', 'false');
  closeProjMenu();
}

/* ══════════════════════════════════════════════════════════════
   v2 — overlays, onboarding, settings, file explorer
   ══════════════════════════════════════════════════════════════ */

/* ── overlay stack: focus trap, restore, Esc ──────────────────── */
const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),' +
  'textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
function topOverlay() { return state.overlays.length ? state.overlays[state.overlays.length - 1] : null; }
function openOverlay(node, opts) {
  const o = Object.assign({ node: node, restore: document.activeElement, dismissible: true }, opts || {});
  if (state.overlays.some(x => x.node === node)) return;
  state.overlays.push(o);
  node.hidden = false;
  const first = node.querySelector(FOCUSABLE);
  if (first) setTimeout(() => first.focus({ preventScroll: true }), 20);
}
function closeOverlay(node) {
  const i = state.overlays.findIndex(x => x.node === node);
  if (i < 0) return;
  const o = state.overlays.splice(i, 1)[0];
  node.hidden = true;
  if (o.onClose) o.onClose();
  if (o.restore && document.contains(o.restore)) { try { o.restore.focus({ preventScroll: true }); } catch (e) {} }
}
function trapTab(e) {
  const top = topOverlay();
  if (!top || e.key !== 'Tab') return;
  const items = Array.from(top.node.querySelectorAll(FOCUSABLE)).filter(n => n.offsetParent !== null);
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (!top.node.contains(document.activeElement)) { e.preventDefault(); first.focus(); return; }
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

/* ── provider connection status ───────────────────────────────── */
function statusPill(provider) {
  const p = el('span', 'status-pill');
  p.setAttribute('data-prov', provider);
  p.appendChild(el('span', 'd'));
  p.appendChild(el('span', 'lbl', ''));
  return p;
}
const PROV_TEXT = {
  idle: 'Not checked', busy: 'Checking…', ok: 'Connected', bad: 'Not reachable'
};
function paintProviderPills() {
  document.querySelectorAll('[data-prov]').forEach(node => {
    const st = state.providerStatus[node.getAttribute('data-prov')] || { state: 'idle' };
    node.className = 'status-pill' + (st.state === 'ok' ? ' ok' : st.state === 'bad' ? ' bad' : st.state === 'busy' ? ' busy' : '');
    const lbl = node.querySelector('.lbl');
    if (lbl) lbl.textContent = st.label || PROV_TEXT[st.state] || '';
  });
  document.querySelectorAll('[data-provdetail]').forEach(node => {
    const st = state.providerStatus[node.getAttribute('data-provdetail')] || {};
    node.textContent = st.detail || '';
    node.className = 'detail' + (st.state === 'bad' ? ' bad' : '');
  });
}
function testProvider(provider) {
  clearTimeout(state.providerWaiters[provider]);
  state.providerStatus[provider] = { state: 'busy', detail: '' };
  paintProviderPills();
  if (!send({ type: 'test_provider', provider: provider })) {
    state.providerStatus[provider] = { state: 'bad', detail: 'Not connected to VibeCoderPro.' };
    paintProviderPills();
    return;
  }
  state.providerWaiters[provider] = setTimeout(() => {
    const cur = state.providerStatus[provider];
    if (cur && cur.state === 'busy') {
      state.providerStatus[provider] = { state: 'idle', label: 'Unknown',
        detail: 'This server did not answer the check. Everything else still works.' };
      paintProviderPills();
    }
  }, PROVIDER_TIMEOUT);
}
function onProviderStatus(f) {
  const provider = f.provider || 'openrouter';
  clearTimeout(state.providerWaiters[provider]);
  if (provider === 'openrouter' && state.openRouterSavePending && !f.ok) {
    clearTimeout(state.openRouterSaveTimer);
    state.openRouterSavePending = false;
    state.openRouterSavedAwaitModels = false;
    restoreOpenRouterKeyForm();
    renderChip();
    toast('bad', 'OpenRouter key not saved', f.detail || 'OpenRouter could not validate this key. Check it and try again.');
  }
  state.providerStatus[provider] = {
    state: f.ok ? 'ok' : 'bad',
    detail: f.detail ? String(f.detail) : (f.ok ? '' : 'Could not reach this provider.')
  };
  paintProviderPills();
}
function restoreOpenRouterKeyForm() {
  document.querySelectorAll('[aria-label="OpenRouter API key"]').forEach(input => { input.disabled = false; });
  document.querySelectorAll('.prov button[data-openrouter-pending]').forEach(button => {
    button.disabled = false;
    button.textContent = button.dataset.openrouterPending || 'Save key';
    delete button.dataset.openrouterPending;
  });
}

/* Key masking — the raw key never reaches the client. */
function maskedKey() {
  const c = state.config || {};
  if (c.openrouterKeyMasked) return String(c.openrouterKeyMasked);
  const last4 = c.openrouterKeyLast4 || c.openrouterKeyTail || c.openrouterKeyHint || '';
  return 'sk-or-' + '•'.repeat(12) + (last4 ? String(last4).slice(-4) : '••••');
}
function keyIsSet() {
  const c = state.config || {};
  return c.openrouterKeySet === true || c.openrouterKeyFromEnv === true;
}
function keyFromEnv() { return (state.config || {}).openrouterKeyFromEnv === true; }

/* ── Onboarding ───────────────────────────────────────────────── */
const ONB_COPY = [
  { h: 'Choose a place to work',
    s: 'The agent reads and writes inside this folder and nowhere else. Pick a project you already have, or an empty folder to start something new.' },
  { h: 'Bring a model along',
    s: 'OpenRouter runs hosted models with one key. Ollama uses models already on this machine. Neither is required — there is a built-in offline model you can try first.' },
  { h: 'Pick your starting model',
    s: 'This is what new messages use. If it ever hits a rate limit, VibeCoderPro moves to the next model in your chain and keeps going.' }
];
function openOnboarding() {
  if (state.onboarding) return;
  const pk = makePicker(renderOnb, () => { $('onbNext').disabled = !onbChosenPath(); });
  pk.onSubmit = () => $('onbNext').click();
  state.onboarding = { step: 0, keyDraft: '', model: null, picker: pk };
  openOverlay($('onb'), { dismissible: false });
  renderOnb();
  pickerStart(pk, state.config.workspace);
}
function finishOnboardingUI() {
  if (!state.onboarding) return;
  state.onboarding = null;
  closeOverlay($('onb'));
  $('input').focus({ preventScroll: true });
}
function onbStep(n) {
  const o = state.onboarding;
  if (!o) return;
  o.step = Math.max(0, Math.min(2, n));
  if (o.step === 1) {
    if (!state.providerStatus.ollama) testProvider('ollama');
    if (keyIsSet() && !state.providerStatus.openrouter) testProvider('openrouter');
  }
  if (o.step === 2 && !o.model) o.model = defaultModelGuess();
  renderOnb();
  const scroll = $('onb').querySelector('.onb-scroll');
  if (scroll) scroll.scrollTop = 0;
}
function defaultModelGuess() {
  const avail = state.models.filter(m => m.available);
  const chain = (state.config.fallbackChain || []).find(id => avail.some(m => m.id === id));
  if (chain) return chain;
  const nonMock = avail.find(m => m.provider !== 'mock');
  return (nonMock || avail[0] || state.models[0] || {}).id || null;
}
function renderOnb() {
  const o = state.onboarding;
  if (!o) return;
  const copy = state.config.managedDesktop && o.step === 1
    ? { h: 'Sign in to VibeCoderPro', s: 'Use your account for the managed model included with your Mac access. Local Ollama remains optional.' }
    : ONB_COPY[o.step];
  $('onbHeading').textContent = copy.h;
  $('onbSub').textContent = copy.s;
  if (state.config.managedDesktop) {
    const step = $('onbSteps').querySelector('[data-step="1"] .t');
    if (step) {
      step.querySelector('b').textContent = 'Sign in';
      step.querySelector('em').textContent = 'Use your account or local Ollama';
    }
  }
  Array.from($('onbSteps').children).forEach((li, i) => {
    li.className = i === o.step ? 'on' : (i < o.step ? 'done' : '');
    const n = li.querySelector('.n');
    if (n) n.textContent = i < o.step ? '✓' : String(i + 1);
  });
  const pane = $('onbPane');
  pane.textContent = '';
  if (o.step === 0) pane.appendChild(onbWorkspacePane());
  else if (o.step === 1) pane.appendChild(onbProviderPane());
  else pane.appendChild(onbModelPane());

  const back = $('onbBack'), skip = $('onbSkip'), next = $('onbNext');
  back.hidden = o.step === 0;
  skip.hidden = o.step !== 1;
  skip.textContent = state.config.mockEnabled === false ? 'Continue to models' : 'Skip — use the offline model';
  next.textContent = o.step === 2 ? 'Start building' : 'Continue';
  next.disabled = o.step === 0 ? !onbChosenPath() : (o.step === 2 ? !o.model : false);
  paintProviderPills();
}
function onbChosenPath() {
  return pickerChosenPath(state.onboarding && state.onboarding.picker);
}
function onbWorkspacePane() { return pickerPane(state.onboarding.picker); }

/* ══════════════════════════════════════════════════════════════
   Directory picker — one component, two homes: onboarding step 1
   and the v3 "Add project" modal. `rerender` repaints the pane it
   lives in; `onChange` only refreshes the primary button.
   ══════════════════════════════════════════════════════════════ */
function makePicker(rerender, onChange) {
  return {
    browsePath: '', dirs: [], parent: null, browseOk: null, browse404: false,
    loading: false, manual: false, manualValue: '',
    rerender: rerender || function () {}, onChange: onChange || function () {}
  };
}
function pickerChosenPath(pk) {
  if (!pk) return '';
  return String((pk.manual ? pk.manualValue : pk.browsePath) || '').trim();
}
async function pickerFetch(pk, p) {
  try {
    const q = p ? '?path=' + encodeURIComponent(p) : '';
    const data = await api('/api/browse' + q);
    pk.browseOk = true;
    pk.browsePath = data.path || p || '';
    pk.parent = data.parent || null;
    pk.dirs = Array.isArray(data.dirs) ? data.dirs : [];
    return true;
  } catch (e) {
    if (e.status === 404) pk.browse404 = true;
    return false;
  }
}
/* Try the caller's folder first, then home; if neither answers, fall back
   to a plain path field so the flow is never a dead end. */
async function pickerStart(pk, seed) {
  pk.loading = true;
  pk.rerender();
  let ok = false;
  if (seed) ok = await pickerFetch(pk, seed);
  if (!ok && !pk.browse404) ok = await pickerFetch(pk, '');
  if (!ok) {
    pk.browseOk = false;
    pk.manual = true;
    if (!pk.manualValue) pk.manualValue = seed || '';
  }
  pk.loading = false;
  pk.rerender();
}
async function pickerGo(pk, p) {
  pk.loading = true;
  pk.rerender();
  const ok = await pickerFetch(pk, p);
  pk.loading = false;
  if (!ok) toast('warn', 'Cannot open that folder', 'It may be outside your home folder or unreadable.');
  pk.rerender();
}
function pickerPane(pk) {
  const wrap = el('div');

  if (pk.manual) {
    const f = el('input', 'field');
    f.type = 'text';
    f.placeholder = '/Users/you/projects/my-app';
    f.value = pk.manualValue || '';
    f.setAttribute('aria-label', 'Folder path');
    f.addEventListener('input', () => { pk.manualValue = f.value; pk.onChange(); });
    f.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); pk.onSubmit && pk.onSubmit(); } });
    wrap.appendChild(f);
    wrap.appendChild(el('p', 'onb-sub', 'Type the full path to the folder you want to work in. We could not open the folder browser on this server, so this does the same job.'));
    return wrap;
  }

  if (pk.loading && !pk.browsePath) {
    wrap.appendChild(el('p', 'view-msg', 'Looking around your home folder…'));
    return wrap;
  }

  /* breadcrumb */
  const crumbs = el('nav', 'crumbs');
  crumbs.setAttribute('aria-label', 'Folder path');
  const parts = String(pk.browsePath || '').split('/').filter(Boolean);
  const rootBtn = el('button', null, '/');
  rootBtn.addEventListener('click', () => pickerGo(pk, '/'));
  crumbs.appendChild(rootBtn);
  let acc = '';
  parts.forEach((p, i) => {
    acc += '/' + p;
    const at = acc;
    crumbs.appendChild(el('span', 'sep', '›'));
    const b = el('button', null, p);
    if (i === parts.length - 1) b.setAttribute('aria-current', 'true');
    b.addEventListener('click', () => pickerGo(pk, at));
    crumbs.appendChild(b);
  });
  wrap.appendChild(crumbs);

  const list = el('div', 'dirlist');
  if (pk.parent) {
    const up = el('button', null);
    up.appendChild(el('span', 'ic', '↑'));
    up.appendChild(el('span', 'nm', '..'));
    up.appendChild(el('span', 'go', 'up one level'));
    up.addEventListener('click', () => pickerGo(pk, pk.parent));
    list.appendChild(up);
  }
  if (!pk.dirs.length) {
    list.appendChild(el('p', 'empty', pk.loading ? 'Loading…' : 'No folders in here — this one is ready to use.'));
  } else {
    pk.dirs.forEach(d => {
      const b = el('button', null);
      b.appendChild(el('span', 'ic', '▸'));
      b.appendChild(el('span', 'nm', d.name));
      b.appendChild(el('span', 'go', 'open'));
      b.addEventListener('click', () => pickerGo(pk, d.path || (pk.browsePath.replace(/\/$/, '') + '/' + d.name)));
      list.appendChild(b);
    });
  }
  wrap.appendChild(list);

  const picked = el('div', 'picked');
  picked.appendChild(el('span', null, '✓'));
  const col = el('span');
  col.appendChild(document.createTextNode(pk.verb || 'Work in '));
  col.appendChild(el('b', null, pk.browsePath || '—'));
  picked.appendChild(col);
  wrap.appendChild(picked);
  return wrap;
}
function onbProviderPane() {
  if (state.config.managedDesktop) return managedAccountPane();
  const o = state.onboarding;
  const wrap = el('div');

  /* OpenRouter */
  const or = el('div', 'prov');
  const orHead = el('div', 'prov-head');
  orHead.appendChild(el('h3', null, 'OpenRouter'));
  orHead.appendChild(statusPill('openrouter'));
  or.appendChild(orHead);
  or.appendChild(el('p', 'hint', 'One key, many hosted models. Create a key at openrouter.ai/keys — it is stored on this machine only.'));
  if (keyIsSet()) {
    const row = el('div', 'key-row');
    row.appendChild(el('div', 'key-mask', maskedKey()));
    const test = el('button', 'btn-sm', 'Test');
    test.addEventListener('click', () => testProvider('openrouter'));
    row.appendChild(test);
    if (!keyFromEnv()) {
      const rm = el('button', 'btn-sm danger', 'Remove');
      rm.addEventListener('click', removeKey);
      row.appendChild(rm);
    }
    or.appendChild(row);
  } else {
    const row = el('div', 'key-row');
    const f = el('input', 'field');
    f.type = 'password';
    f.placeholder = 'sk-or-v1-…';
    f.autocomplete = 'off';
    f.spellcheck = false;
    f.value = o.keyDraft || '';
    f.setAttribute('aria-label', 'OpenRouter API key');
    f.addEventListener('input', () => { o.keyDraft = f.value; });
    f.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveKey(f.value); } });
    row.appendChild(f);
    const save = el('button', 'btn-sm', 'Connect');
    save.addEventListener('click', () => saveKey(f.value));
    row.appendChild(save);
    or.appendChild(row);
  }
  const orDetail = el('p', 'detail');
  orDetail.setAttribute('data-provdetail', 'openrouter');
  or.appendChild(orDetail);
  wrap.appendChild(or);

  /* Ollama */
  const ol = el('div', 'prov');
  const olHead = el('div', 'prov-head');
  olHead.appendChild(el('h3', null, 'Ollama'));
  olHead.appendChild(statusPill('ollama'));
  ol.appendChild(olHead);
  ol.appendChild(el('p', 'hint', 'Models running on this computer. Nothing to configure — if Ollama is running, we find it.'));
  const olRow = el('div', 'key-row');
  const recheck = el('button', 'btn-sm', 'Check again');
  recheck.addEventListener('click', () => testProvider('ollama'));
  olRow.appendChild(recheck);
  ol.appendChild(olRow);
  const olDetail = el('p', 'detail');
  olDetail.setAttribute('data-provdetail', 'ollama');
  ol.appendChild(olDetail);
  wrap.appendChild(ol);

  const gatewayLink = el('button', 'btn-sm', 'Connect another AI or gateway');
  gatewayLink.addEventListener('click', () => openSettings('providers'));
  wrap.appendChild(gatewayLink);

  return wrap;
}
async function saveKey(value) {
  const key = String(value || '').trim();
  if (!key) { toast('warn', 'Nothing to save', 'Paste your OpenRouter key first, or skip and use the offline model.'); return; }
  if (state.config.managedDesktop || state.openRouterSavePending) return;
  state.openRouterSavePending = true;
  state.providerStatus.openrouter = { state: 'busy', detail: 'Checking and saving your key…' };
  renderChip();
  paintProviderPills();
  document.querySelectorAll('[aria-label="OpenRouter API key"]').forEach(input => { input.disabled = true; });
  document.querySelectorAll('.prov button').forEach(button => {
    if (button.textContent === 'Connect' || button.textContent === 'Save key') {
      button.dataset.openrouterPending = button.textContent;
      button.disabled = true;
      button.textContent = 'Connecting…';
    }
  });
  let desktopAuthorization = '';
  if (window.harnessDesktop?.storeProviderKey) {
    try { desktopAuthorization = await window.harnessDesktop.storeProviderKey(key); }
    catch (err) {
      state.openRouterSavePending = false;
      state.providerStatus.openrouter = { state: 'bad', detail: err.message || 'The key was not saved.' };
      restoreOpenRouterKeyForm();
      renderChip();
      paintProviderPills();
      toast('bad', 'Secure storage unavailable', err.message || 'The key was not saved.');
      return;
    }
  }
  const desktopSecure = !!window.harnessDesktop?.storeProviderKey;
  if (!send({ type: 'set_key', provider: 'openrouter', key, ...(desktopSecure ? { desktopSecure: true, desktopAuthorization } : {}) })) {
    state.openRouterSavePending = false;
    state.providerStatus.openrouter = { state: 'bad', detail: 'The key was not saved — the server is unreachable.' };
    restoreOpenRouterKeyForm();
    renderChip();
    paintProviderPills();
    toast('bad', 'Not connected', 'The key was not saved — the server is unreachable.');
    return;
  }
  clearTimeout(state.openRouterSaveTimer);
  state.openRouterSaveTimer = setTimeout(() => {
    if (!state.openRouterSavePending) return;
    state.openRouterSavePending = false;
    state.providerStatus.openrouter = { state: 'idle', detail: 'No confirmation received. Check your connection and try again.' };
    restoreOpenRouterKeyForm();
    renderChip();
    paintProviderPills();
    toast('warn', 'No confirmation yet', 'The key was not confirmed as saved. Check your connection before trying again.');
  }, 20000);
}
async function removeKey() {
  const desktopSecure = !!window.harnessDesktop?.clearProviderKey;
  let desktopAuthorization = '';
  if (desktopSecure) {
    try { desktopAuthorization = await window.harnessDesktop.clearProviderKey(); }
    catch (err) { toast('bad', 'Could not remove key', err.message || 'Try again.'); return; }
  }
  if (!send({ type: 'set_config', patch: { openrouterKey: null }, ...(desktopSecure ? { desktopClearKey: true, desktopAuthorization } : {}) })) {
    toast('bad', 'Not connected', 'The key was not removed — the server is unreachable.');
    return;
  }
  state.config.openrouterKeySet = false;
  delete state.config.openrouterKeyLast4;
  delete state.providerStatus.openrouter;
  if (state.onboarding) renderOnb();
  if (settingsOpen()) renderSettings();
  toast('ok', 'Key removed', 'OpenRouter models are no longer available to this workspace.');
}
function onbModelPane() {
  const o = state.onboarding;
  const wrap = el('div');
  const list = modelPickList(o.model, id => { o.model = id; renderOnb(); });
  wrap.appendChild(list);
  return wrap;
}
function modelPickList(selected, onPick) {
  const list = el('div', 'pick-list');
  const visibleModels = state.models.filter(m => !isHiddenSelectorModel(m));
  if (!visibleModels.length) {
    list.appendChild(el('p', 'view-msg', state.config.mockEnabled === false ? 'No AI model is connected. Connect a managed account or start Ollama.' : 'No models reported yet. The offline model appears as soon as the server answers.'));
    return list;
  }
  const byProvider = new Map();
  visibleModels.forEach(m => {
    if (!byProvider.has(m.provider)) byProvider.set(m.provider, []);
    byProvider.get(m.provider).push(m);
  });
  const chain = state.config.fallbackChain || [];
  const rank = id => { const i = chain.indexOf(id); return i < 0 ? Number.MAX_SAFE_INTEGER : i; };
  Array.from(byProvider.keys())
    .sort((a, b) => Math.min(...byProvider.get(a).map(m => rank(m.id))) - Math.min(...byProvider.get(b).map(m => rank(m.id))) || a.localeCompare(b))
    .forEach(p => {
      const grp = el('div', 'pick-grp');
      grp.appendChild(el('span', 'conn' + (byProvider.get(p).some(m => m.available) ? '' : ' off')));
      grp.appendChild(document.createTextNode(providerLabel(p)));
      list.appendChild(grp);
      byProvider.get(p).sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id)).forEach(m => {
        const b = el('button', 'pick' + (m.id === selected ? ' sel' : ''));
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', m.id === selected ? 'true' : 'false');
        b.appendChild(el('span', 'radio'));
        const col = el('span', 'col');
        col.appendChild(el('b', null, shortName(m.id)));
        col.appendChild(el('span', null, m.provider === 'ollama' ? 'Runs on this machine' : m.provider === 'gateway' ? 'Runs through your AI gateway' : m.provider === 'openrouter' ? 'Hosted via OpenRouter' : 'Hosted by ' + providerLabel(m.provider)));
        b.appendChild(col);
        if (!m.available) b.appendChild(el('span', 'tagline', 'needs setup'));
        b.disabled = !m.available;
        b.addEventListener('click', () => onPick(m.id));
        list.appendChild(b);
      });
    });
  return list;
}
async function onbNext() {
  const o = state.onboarding;
  if (!o) return;
  if (o.step === 0) {
    const p = onbChosenPath();
    if (!p) return;
    if (p !== state.config.workspace) {
      if (!send({ type: 'set_config', patch: { workspace: p } })) {
        toast('bad', 'Not connected', 'The workspace was not saved — the server is unreachable.');
        return;
      }
      state.config.workspace = p;
    }
    onbStep(1);
    return;
  }
  if (o.step === 1) { onbStep(2); return; }
  if (!o.model) return;
  await completeOnboardingWithModel(o.model);
}

/* ══════════════════════════════════════════════════════════════
   v4/v5 — model catalog browser. `/api/models/catalog?provider=…`
   answers {provider, ok, models, detail}; v5 adds `installed` +
   `library` for Ollama and needs no key for OpenRouter, so both
   tabs show what the provider offers RIGHT NOW. An unreachable
   provider is ok:false + detail, never an error; a server without
   the endpoint (404) falls back to the `models` frame.

   v6 — this is no longer a modal of its own. It is the Settings
   dialog's second VIEW: same card, same scrim, one footer. Esc goes
   back to the Models tab rather than out of Settings entirely.
   ══════════════════════════════════════════════════════════════ */
const CATALOG_PROVIDERS = ['openrouter', 'ollama'];
/* The live OpenRouter catalog is ~425 rows. Building them all costs more than
   anyone can read, so a section renders at most this many and says so. */
const CAT_ROW_CAP = 60;
const CAT_DEBOUNCE = 140;
function browseOpen() { return settingsOpen() && state.setView === 'browse'; }
function catalogEntry(p) { return state.catalog.data[p] || null; }
function defaultCatalogProvider() {
  if (state.config.managedDesktop) return 'ollama';
  if (keyIsSet()) return 'openrouter';
  const ol = state.providerStatus.ollama;
  if (ol && ol.state === 'ok') return 'ollama';
  return state.models.some(m => m.provider === 'ollama') ? 'ollama' : 'openrouter';
}
function emptyCatalog(extra) {
  return Object.assign({ loading: false, ok: null, supported: true, detail: '',
    models: [], installed: [], library: [], builtin: false, daemonOk: null }, extra || {});
}
async function loadCatalog(provider, force) {
  if (CATALOG_PROVIDERS.indexOf(provider) < 0) return;
  const have = catalogEntry(provider);
  if (have && !force && !have.loading) return;
  state.catalog.data[provider] = emptyCatalog({ loading: true });
  afterCatalogChange();
  let next;
  try {
    next = readCatalog(await api('/api/models/catalog?provider=' + encodeURIComponent(provider)));
  } catch (e) {
    next = emptyCatalog({
      supported: e.status !== 404,
      ok: false,
      detail: e.status === 404
        ? 'This version of VibeCoderPro cannot browse ' + providerLabel(provider) +
          ' yet. What it already found is listed in Settings → Models.'
        : 'Could not read the catalog from the server.'
    });
  }
  state.catalog.data[provider] = next;
  afterCatalogChange();
}
/* One reader for both catalog shapes. v4 sent a flat `models`; v5 splits
   Ollama into `installed` + `library`. Missing halves stay empty rather
   than being invented. */
function readCatalog(d) {
  const arr = v => (Array.isArray(v) ? v : []);
  const models = arr(d && d.models).map(normModel).filter(m => m.id);
  const grouped = !!(d && Array.isArray(d.installed));
  const library = arr(d && d.library).map(normLibraryModel).filter(m => m.name);
  const src = String((d && (d.source || d.librarySource)) || '');
  return emptyCatalog({
    ok: !!(d && d.ok !== false),
    detail: d && d.detail ? String(d.detail) : '',
    models: models,
    installed: grouped ? arr(d.installed).map(normModel).filter(m => m.id) : models,
    library: library,
    grouped: grouped || library.length > 0,
    // "we could not reach ollama.com, here are known-good suggestions"
    builtin: src === 'builtin' ||
      (library.length > 0 && library.every(m => m.source === 'builtin')),
    daemonOk: typeof (d && d.daemonOk) === 'boolean' ? d.daemonOk
      : (d && d.daemon && typeof d.daemon.ok === 'boolean' ? d.daemon.ok : null)
  });
}
/* A library entry is a model you could install, not one you have: it is
   named by its base name (`qwen2.5-coder`), has no tag and no size yet.

   v7 — an entry with the `cloud` capability runs on Ollama's servers. Adding
   it writes a manifest (~310 bytes), so it is NOT a download decision and is
   read from `cloudCapable`/`cloudId`. Older servers send neither, so the chip
   list is the fallback: the meaning is the same. */
function normLibraryModel(m) {
  if (!m) return { name: '' };
  const name = String(m.name || m.model || m.id || '').replace(/^ollama\//, '').trim();
  const caps = Array.isArray(m.capabilities) ? m.capabilities.map(String) : [];
  const cloudCapable = m.cloudCapable === true ||
    (typeof m.cloudCapable !== 'boolean' && caps.indexOf('cloud') >= 0);
  return {
    name: name,
    id: name ? 'ollama/' + name : '',
    description: unentity(typeof m.description === 'string' ? m.description.trim() : ''),
    capabilities: caps,
    coding: m.coding === true,
    installed: m.installed === true,
    cloudCapable: cloudCapable,
    cloudId: m.cloudId ? String(m.cloudId) : (cloudCapable && name ? name + ':cloud' : ''),
    supportsTools: typeof m.supportsTools === 'boolean' ? m.supportsTools
      : (caps.indexOf('tools') >= 0 ? true : null),
    source: m.source ? String(m.source) : ''
  };
}
/* Library blurbs are scraped from a web page, so they can still carry HTML
   entities. Decoded from a fixed table — never through innerHTML. */
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', hellip: '…',
  mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”' };
function unentity(s) {
  return String(s == null ? '' : s).replace(/&(#\d{1,6}|#x[0-9a-fA-F]{1,5}|[a-zA-Z]{2,8});/g, (all, ref) => {
    if (ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : all;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, ref) ? ENTITIES[ref] : all;
  });
}
function afterCatalogChange() { refreshSettings(); }
/* Enter the Browse view. Settings is opened first if it is not already up, so
   Browse always lives inside one dialog with one scrim and one footer. */
function openBrowse(provider) {
  const p = state.config.managedDesktop ? 'ollama' : CATALOG_PROVIDERS.indexOf(provider) >= 0 ? provider
    : (state.catalog.provider || defaultCatalogProvider());
  state.catalog.provider = p;
  state.setView = 'browse';
  state.setFocusKey = null;
  clearCatalogQuery();
  if (!settingsOpen()) openSettingsOverlay();
  renderSettings();
  $('setPane').scrollTop = 0;
  // the back arrow is the anchor of this view — Esc and it do the same thing
  setTimeout(() => { if (browseOpen()) $('setBack').focus({ preventScroll: true }); }, 25);
  loadCatalog(p);
  primeCatalogTab(p);
}
/* Leave Browse for the Models tab it was opened from, putting focus back on
   the trigger. Never closes the dialog — that is what Close/Esc-again do. */
function exitBrowse() {
  if (state.setView !== 'browse') return;
  state.setView = 'tabs';
  state.setTab = 'routing';
  state.setFocusKey = 'browse';
  clearCatalogQuery();
  renderSettings();
  $('setPane').scrollTop = 0;
}
function catalogTab(p) {
  if (state.config.managedDesktop && p === 'openrouter') return;
  if (state.catalog.provider === p) return;
  state.catalog.provider = p;
  clearCatalogQuery();
  renderSettings();
  $('setPane').scrollTop = 0;
  loadCatalog(p);
  primeCatalogTab(p);
}
/* Install has to be honest about the daemon, so ask the server directly
   the first time the Ollama tab is shown. */
function primeCatalogTab(p) {
  if (p === 'ollama' && !state.providerStatus.ollama) testProvider('ollama');
}
function clearCatalogQuery() {
  clearTimeout(state.catalog.queryTimer);
  state.catalog.query = '';
  $('catSearch').value = '';
}
function catQuery() { return String(state.catalog.query || '').trim(); }
/* Search covers id + name + description — the three things a row shows —
   plus the cloud id, so typing "gemma4:cloud" finds the row that offers it. */
function catFilter(list, q) {
  if (!q) return list;
  const needle = q.toLowerCase();
  return list.filter(m => ((m.id || '') + ' ' + (m.name || '') + ' ' +
    (m.cloudId || '') + ' ' + (m.description || '')).toLowerCase().indexOf(needle) >= 0);
}
/* Paints the Browse view into the SETTINGS body + footer note. Called only
   from renderSettings, so there is exactly one place that owns #setPane. */
function renderCatalog() {
  const p = state.config.managedDesktop ? 'ollama' : (state.catalog.provider || defaultCatalogProvider());
  state.catalog.provider = p;
  CATALOG_PROVIDERS.forEach(k => {
    const b = $('catTab' + k[0].toUpperCase() + k.slice(1));
    if (!b) return;
    b.hidden = state.config.managedDesktop && k === 'openrouter';
    const on = k === p;
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
  });
  const box = $('setPane');
  box.textContent = '';
  const note = $('setNote');
  const c = catalogEntry(p);

  if (!c || c.loading) {
    box.appendChild(el('p', 'view-msg', 'Asking ' + providerLabel(p) + ' what it offers…'));
    note.textContent = 'Changes save as you make them.';
    return;
  }
  const count = p === 'ollama' ? renderOllamaCatalog(box, c) : renderHostedCatalog(box, c, p);
  note.textContent = count || 'Changes save as you make them.';
}
/* ── OpenRouter: one long live list, no key required to look ──── */
function renderHostedCatalog(box, c, p) {
  if (!c.models.length) { box.appendChild(catalogEmpty(c, p)); return ''; }
  if (c.ok === false && c.detail) box.appendChild(catFlag(c.detail, true));
  if (p === 'openrouter' && !keyIsSet()) box.appendChild(keyBanner());
  const q = catQuery();
  const matched = catFilter(c.models, q);
  if (!matched.length) {
    box.appendChild(el('p', 'view-msg', 'Nothing here matches “' + q + '”.'));
    return countNote(0, 0, c.models.length, 'model');
  }
  const shown = matched.slice(0, CAT_ROW_CAP);
  const list = el('div', 'mlist');
  shown.forEach(m => list.appendChild(catalogRow(m)));
  box.appendChild(list);
  if (matched.length > shown.length) box.appendChild(moreRow(shown.length, matched.length, q));
  return countNote(shown.length, matched.length, c.models.length, 'model');
}
/* ── Ollama: three sections, because there are three real choices ──
   v7. A library entry with the `cloud` capability runs on Ollama's
   servers: adding it writes a ~310-byte manifest, so it is neither
   "installed" nor a download, and gating it behind local options (as
   v6 did) hid two thirds of the library from a cloud-only user.

     Installed              — what this machine already answers with
     Run on Ollama Cloud    — cloudCapable, never gated, button "Add"
     Download to this machine — the rest, still opt-in, still a pull

   Search runs across whatever is on screen, and a match hiding in the
   gated section is announced rather than denied. */
function renderOllamaCatalog(box, c) {
  const q = catQuery();
  const up = ollamaUp();
  const lib = c.library || [];
  // Installed cloud entries live under Installed — a row is offered once.
  const cloudLib = lib.filter(m => m.cloudCapable && !m.installed);
  const downloadLib = lib.filter(m => !m.cloudCapable);
  const showDownload = localOptions() && downloadLib.length > 0;

  if (!c.installed.length && !cloudLib.length && !showDownload) {
    box.appendChild(catalogEmpty(c, 'ollama'));
    return '';
  }

  const inst = catFilter(c.installed, q);
  const cloud = catFilter(cloudLib, q);
  const dl = showDownload ? catFilter(downloadLib, q) : [];
  // Matches the user cannot see because they never asked for local options.
  // Only ever a SEARCH answer: with no query there is nothing being denied,
  // and the toggle under Providers already explains the section.
  const hiddenMatches = q && !showDownload ? catFilter(downloadLib, q).length : 0;

  // With a query on, a section with no matches is dropped rather than
  // repeating "no match" three times over.
  const quiet = !!q;
  const sections = [
    { on: !quiet || inst.length > 0, render: () => instSection(box, c, up, q, inst, cloudLib.length, showDownload) },
    { on: (!quiet || cloud.length > 0) && cloudLib.length > 0, render: () => cloudSection(box, c, up, q, cloud) },
    { on: showDownload && (!quiet || dl.length > 0), render: () => downloadSection(box, c, up, q, dl) }
  ];
  const live = sections.filter(s => s.on);
  const shown = { inst: 0, cloud: 0, dl: 0 };
  if (!live.length) {
    box.appendChild(el('p', 'view-msg', 'Nothing in Ollama matches “' + q + '”.'));
  } else {
    live.forEach(s => {
      const got = s.render();
      Object.assign(shown, got);
    });
  }
  if (hiddenMatches) box.appendChild(hiddenDownloadNote(hiddenMatches, q));
  // An old server sends no library at all: say why the list stops here.
  if (localOptions() && !lib.length && c.installed.length) {
    box.appendChild(catFlag('This build cannot list the Ollama library. Install from a terminal with ' +
      '`ollama pull <model>` and it shows up above.', false));
  }

  const bits = [countPart(shown.inst, inst.length, c.installed.length, 'installed')];
  if (cloudLib.length) bits.push(countPart(shown.cloud, cloud.length, cloudLib.length, 'on cloud'));
  if (showDownload) bits.push(countPart(shown.dl, dl.length, downloadLib.length, 'to download'));
  return bits.filter(Boolean).join(' · ');
}
/* 1 — what this machine can answer with right now (local + cloud alike). */
function instSection(box, c, up, q, inst, cloudCount, showDownload) {
  box.appendChild(catSection('Installed',
    'On this machine or attached to your Ollama account — add one straight to the chain.'));
  if (!c.installed.length) {
    box.appendChild(up === false
      ? catFlag(c.detail || 'Ollama is not running, so nothing is installed here yet.', true)
      : catFlag(cloudCount
        ? 'Nothing added yet — pick a cloud model below and it is ready in a second.'
        : showDownload
          ? 'Nothing installed yet — pick one below and VibeCoderPro pulls it for you.'
          : 'Nothing installed yet.', false));
    return { inst: 0 };
  }
  if (!inst.length) {
    box.appendChild(el('p', 'cat-none', 'No installed model matches “' + q + '”.'));
    return { inst: 0 };
  }
  const list = el('div', 'mlist');
  inst.slice(0, CAT_ROW_CAP).forEach(m => list.appendChild(catalogRow(m)));
  const n = Math.min(inst.length, CAT_ROW_CAP);
  box.appendChild(list);
  if (inst.length > n) box.appendChild(moreRow(n, inst.length, q));
  return { inst: n };
}
/* 2 — Ollama Cloud. Never gated: adding one costs a manifest, not a disk. */
function cloudSection(box, c, up, q, cloud) {
  box.appendChild(catSection('Run on Ollama Cloud',
    'Runs on Ollama’s servers. Nothing is downloaded to this machine.', 'cloud'));
  if (up === false) box.appendChild(catFlag(c.detail || 'Start Ollama to add any of these.', true));
  if (!cloud.length) {
    box.appendChild(el('p', 'cat-none', 'No cloud model matches “' + q + '”.'));
    return { cloud: 0 };
  }
  const list = el('div', 'mlist');
  cloud.slice(0, CAT_ROW_CAP).forEach(m => list.appendChild(cloudRow(m, up)));
  const n = Math.min(cloud.length, CAT_ROW_CAP);
  box.appendChild(list);
  if (cloud.length > n) box.appendChild(moreRow(n, cloud.length, q));
  return { cloud: n };
}
/* 3 — the gigabytes. Opt-in, and it says what it will cost. */
function downloadSection(box, c, up, q, dl) {
  box.appendChild(catSection('Download to this machine',
    'Pulled straight to this machine. Downloads are a few GB — the model runs offline afterwards.'));
  if (c.builtin) {
    box.appendChild(catFlag('Showing built-in suggestions — ollama.com could not be reached, so this is not the full library.', false));
  }
  if (up === false) box.appendChild(catFlag(c.detail || 'Start Ollama to install any of these.', true));
  if (!dl.length) {
    box.appendChild(el('p', 'cat-none', 'Nothing to download matches “' + q + '”.'));
    return { dl: 0 };
  }
  const list = el('div', 'mlist');
  dl.slice(0, CAT_ROW_CAP).forEach(m => list.appendChild(libraryRow(m, up)));
  const n = Math.min(dl.length, CAT_ROW_CAP);
  box.appendChild(list);
  if (dl.length > n) box.appendChild(moreRow(n, dl.length, q));
  return { dl: n };
}
/* The empty state must never claim a model is missing when it is only
   hidden — so say how many, and offer the switch that reveals them. */
function hiddenDownloadNote(n, q) {
  const wrap = el('div', 'cat-banner quiet');
  const col = el('div', 'col');
  col.appendChild(el('b', null, n + (n === 1 ? ' more model matches' : ' more models match') +
    ' “' + q + '” — as a download'));
  col.appendChild(el('span', null,
    n === 1 ? 'It would be downloaded to this machine, so it is hidden until you ask for local model options.'
      : 'They would be downloaded to this machine, so they are hidden until you ask for local model options.'));
  wrap.appendChild(col);
  const go = el('button', 'btn-sm', 'Show downloads');
  go.title = 'Turn on “Show local model options”';
  go.addEventListener('click', () => setLocalOptions(true));
  wrap.appendChild(go);
  return wrap;
}
function catSection(title, hint, mod) {
  const s = el('div', 'cat-sec' + (mod ? ' ' + mod : ''));
  s.appendChild(el('h3', null, title));
  if (hint) s.appendChild(el('p', null, hint));
  return s;
}
function catFlag(text, warn) {
  return el('p', 'cat-flag' + (warn ? ' warn' : ''), text);
}
function moreRow(shown, matched, q) {
  return el('p', 'cat-more', 'Showing ' + shown + ' of ' + matched +
    (q ? ' matches' : ' models') + ' — ' + (q ? 'keep typing' : 'search') + ' to narrow the list.');
}
/* Counts never round or guess: shown ≤ matched ≤ total, all three real. */
function countNote(shown, matched, total, noun) {
  const plural = n => n + ' ' + noun + (n === 1 ? '' : 's');
  if (!total) return '';
  if (shown < matched) {
    return 'Showing ' + shown + ' of ' + plural(matched) +
      (matched < total ? ' matching (' + total + ' in all)' : '') + ' — refine your search';
  }
  if (matched < total) return matched + ' of ' + plural(total) + ' shown';
  return plural(total) + ' · adding one puts it at the end of your chain';
}
function countPart(shown, matched, total, label) {
  if (!total) return '';
  if (shown < matched) return shown + ' of ' + matched + ' ' + label + ' shown (' + total + ' total)';
  if (matched < total) return matched + ' of ' + total + ' ' + label;
  return total + ' ' + label;
}
/* Browsing is public; running is not. Say so once, above the rows, with the
   way to fix it — instead of 60 identical buttons. */
function keyBanner() {
  const b = el('div', 'cat-banner');
  const col = el('div', 'col');
  col.appendChild(el('b', null, 'Browsing is free — running these is not.'));
  col.appendChild(el('span', null,
    'Add anything to your chain now. Each row stays greyed out in the model picker until an OpenRouter key is saved.'));
  b.appendChild(col);
  const go = el('button', 'btn-sm', 'Add a key');
  go.title = 'Open Settings → Providers';
  go.addEventListener('click', goToProviders);
  b.appendChild(go);
  return b;
}
/* From inside Browse, straight to the tab that fixes the problem. */
function goToProviders() {
  state.setView = 'tabs';
  if (settingsOpen()) setSettingsTab('providers'); else openSettings('providers');
}
function catalogEmpty(c, p) {
  const box = el('div', 'cat-empty');
  box.appendChild(el('p', 'view-msg', c.detail ||
    (c.ok === false ? 'This provider is not reachable right now.' : 'No models to show yet.')));
  const row = el('div', 'cat-empty-acts');
  if (p === 'openrouter' && !keyIsSet()) {
    const go = el('button', 'btn-sm', 'Add a key');
    go.addEventListener('click', goToProviders);
    row.appendChild(go);
  }
  if (c.supported !== false) {
    const again = el('button', 'btn-sm', 'Try again');
    again.addEventListener('click', () => loadCatalog(p, true));
    row.appendChild(again);
  }
  if (row.children.length) box.appendChild(row);
  return box;
}
/* A row you can add to the chain: live catalog entry or installed model. */
function catalogRow(m) {
  const inChain = state.chainOrder.indexOf(m.id) >= 0;
  const noKey = m.provider === 'openrouter' && !keyIsSet();
  const row = el('div', 'mrow');
  const col = el('div', 'mcol');
  const top = el('div', 'mtop');
  const title = catTitle(m);
  top.appendChild(el('b', title === shortName(m.id) ? null : 'nm-h', title));
  top.appendChild(kindBadge(m.kind));
  if (m.free) top.appendChild(badge('free', 'Free', 'No charge per token on OpenRouter’s free tier.'));
  const tb = toolsBadge(m.supportsTools, m.available);
  if (tb) top.appendChild(tb);
  if (m.coding) top.appendChild(badge('coding', 'Coding', 'A model tuned for writing code.'));
  col.appendChild(top);

  const sub = el('span', 'msub');
  sub.appendChild(el('code', 'mid', m.id));
  const meta = [fmtCtx(m.contextLength), m.free ? '' : fmtPrice(m.pricing), m.paramSize,
    m.sizeBytes ? humanSize(m.sizeBytes) : ''].filter(Boolean).join(' · ');
  if (meta) sub.appendChild(document.createTextNode(' · ' + meta));
  sub.title = m.id;
  col.appendChild(sub);
  if (m.description) col.appendChild(el('span', 'mdesc', m.description));
  if (noKey) col.appendChild(el('span', 'mneed', 'Needs a key to run.'));
  row.appendChild(col);

  const btn = el('button', 'btn-sm add', inChain ? 'Added' : 'Add');
  btn.disabled = inChain;
  btn.title = inChain ? 'Already in your model chain.'
    : (noKey ? 'Add ' + shortName(m.id) + ' to your chain — it runs once a key is saved.'
             : 'Add ' + shortName(m.id) + ' to the end of your chain');
  btn.setAttribute('aria-label', (inChain ? 'Already added: ' : 'Add ') + m.id);
  if (!inChain) btn.addEventListener('click', () => addToChain(m.id));
  row.appendChild(btn);
  return row;
}
/* OpenRouter names models ("DeepSeek: DeepSeek V3"); Ollama does not. */
function catTitle(m) {
  const n = String(m.name || '');
  return n && n !== m.id && n !== splitModel(m.id).name ? n : shortName(m.id);
}

/* ══════════════════════════════════════════════════════════════
   v5 — one-click install. POST /api/ollama/pull streams
   newline-delimited JSON: {status, completed, total, percent}…
   then {done:true} or {error}. Progress is painted straight onto
   two nodes on an animation frame — no re-render per chunk, and
   the bar is transform-only so nothing reflows.
   ══════════════════════════════════════════════════════════════ */
function libraryRow(m, up) {
  const rec = state.pulls[m.name];
  const busy = !!(rec && rec.active);
  const installed = m.installed || !!(rec && rec.done);
  const row = el('div', 'mrow lib' + (installed ? '' : busy ? ' busy' : ''));
  const col = el('div', 'mcol');
  const top = el('div', 'mtop');
  top.appendChild(el('b', null, m.name));
  if (installed) top.appendChild(badge('installed', 'Installed', 'Already on this machine.'));
  const tb = toolsBadge(m.supportsTools, true);
  if (tb) top.appendChild(tb);
  if (m.coding) top.appendChild(badge('coding', 'Coding', 'A model tuned for writing code.'));
  col.appendChild(top);
  if (m.description) col.appendChild(el('span', 'mdesc', m.description));
  if (rec && (rec.active || rec.failed)) col.appendChild(pullBlock(rec));
  row.appendChild(col);

  const btn = el('button', 'btn-sm add', installed ? 'Installed' : busy ? 'Installing…' : rec && rec.failed ? 'Try again' : 'Install');
  btn.disabled = installed || busy || up === false;
  btn.setAttribute('aria-label', (installed ? 'Already installed: ' : 'Install ') + m.name);
  btn.title = installed ? 'Already on this machine — it is listed under Installed.'
    : up === false ? 'Ollama is not running. Start it, then install from here.'
    : busy ? 'Downloading now.'
    : 'Download ' + m.name + ' to this machine';
  if (!btn.disabled) btn.addEventListener('click', () => pullModel(m.name));
  row.appendChild(btn);
  return row;
}
/* ── v7 — the cloud row ────────────────────────────────────────
   Same endpoint, a different promise: `gemma4:cloud` writes a
   manifest, so there is nothing to measure. No bar, no MB, no
   percent — just "Adding…" for the second it takes. */
function cloudRow(m, up) {
  const id = m.cloudId || (m.name + ':cloud');
  const rec = state.pulls[id];
  const busy = !!(rec && rec.active);
  const added = m.installed || !!(rec && rec.done);
  const row = el('div', 'mrow lib' + (added ? '' : busy ? ' busy' : ''));
  const col = el('div', 'mcol');
  const top = el('div', 'mtop');
  top.appendChild(el('b', null, m.name));
  top.appendChild(kindBadge('cloud'));
  if (added) top.appendChild(badge('installed', 'Added', 'Already attached to your Ollama account.'));
  const tb = toolsBadge(m.supportsTools, true);
  if (tb) top.appendChild(tb);
  if (m.coding) top.appendChild(badge('coding', 'Coding', 'A model tuned for writing code.'));
  col.appendChild(top);
  const sub = el('span', 'msub');
  sub.appendChild(el('code', 'mid', 'ollama/' + id));
  sub.title = id;
  col.appendChild(sub);
  if (m.description) col.appendChild(el('span', 'mdesc', m.description));
  if (rec && rec.active) col.appendChild(el('span', 'cat-adding', 'Adding… nothing is being downloaded.'));
  if (rec && rec.failed) col.appendChild(el('span', 'pull-err', rec.error || 'That model could not be added.'));
  row.appendChild(col);

  const btn = el('button', 'btn-sm add', added ? 'Added' : busy ? 'Adding…' : rec && rec.failed ? 'Try again' : 'Add');
  btn.disabled = added || busy || up === false;
  btn.setAttribute('aria-label', (added ? 'Already added: ' : 'Add ') + id);
  btn.title = added ? 'Already attached to your Ollama account — it is listed under Installed.'
    : up === false ? 'Ollama is not running. Start it, then add from here.'
    : busy ? 'Adding now.'
    : 'Add ' + id + ' — it runs on Ollama’s servers, nothing is downloaded';
  if (!btn.disabled) btn.addEventListener('click', () => pullModel(id, { cloud: true }));
  row.appendChild(btn);
  return row;
}
/* The live bar. Kept in the row so the model it belongs to is never in doubt. */
function pullBlock(rec) {
  const wrap = el('div', 'pull');
  if (rec.failed) {
    wrap.appendChild(el('span', 'pull-err', rec.error || 'The download stopped.'));
    return wrap;
  }
  const bar = el('div', 'pull-track');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-label', 'Downloading ' + rec.name);
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  const fill = el('div', 'pull-fill');
  bar.appendChild(fill);
  wrap.appendChild(bar);
  const txt = el('span', 'pull-txt');
  wrap.appendChild(txt);
  rec.nodes = { bar: bar, fill: fill, txt: txt };
  paintPull(rec);
  return wrap;
}
function pullText(rec) {
  const bits = [rec.status || 'starting'];
  if (rec.total > 0) {
    bits.push(Math.round(rec.percent) + '%');
    bits.push(humanSize(rec.completed) + ' of ' + humanSize(rec.total));
  }
  return bits.join(' · ');
}
function paintPull(rec) {
  const n = rec.nodes;
  if (!n || !n.fill || !document.contains(n.fill)) return;
  const p = Math.max(0, Math.min(1, (rec.percent || 0) / 100));
  n.fill.style.transform = 'scaleX(' + p.toFixed(4) + ')';
  n.txt.textContent = pullText(rec);
  n.bar.setAttribute('aria-valuenow', String(Math.round(rec.percent || 0)));
}
/* Ollama emits progress far faster than a screen refreshes — coalesce. */
function schedulePullPaint(rec) {
  if (rec.raf) return;
  rec.raf = requestAnimationFrame(() => { rec.raf = 0; paintPull(rec); });
}
/* `opts.cloud` only changes what this narrates: the request, the stream and
   the bookkeeping are identical, because on the wire they are the same call. */
async function pullModel(name, opts) {
  const model = String(name || '').trim();
  if (!model) return;
  const cloud = !!(opts && opts.cloud);
  const prev = state.pulls[model];
  if (prev && prev.active) return;
  if (prev && prev.raf) cancelAnimationFrame(prev.raf);
  const rec = state.pulls[model] = {
    name: model, cloud: cloud, status: 'contacting Ollama', percent: 0, completed: 0, total: 0,
    active: true, done: false, failed: false, error: '', nodes: null, raf: 0
  };
  refreshSettings();
  // The cloud row has no progress bar to watch, so say the state out loud.
  if (cloud) announce('Adding ' + model + ' on Ollama Cloud. Nothing is being downloaded.');

  let res;
  try {
    res = await fetch('/api/ollama/pull', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + accessToken, 'content-type': 'application/json', accept: 'application/x-ndjson' },
      body: JSON.stringify({ model: model })
    });
  } catch (e) {
    return failPull(rec, cloud
      ? 'VibeCoderPro could not be reached to add that model.'
      : 'VibeCoderPro could not be reached to start the download.');
  }
  if (!res.ok) {
    let msg = res.status === 404
      ? 'This version of VibeCoderPro cannot install models. Run `ollama pull ' + model + '` in a terminal instead.'
      : (cloud ? 'Adding ' : 'The install ') + 'was refused (' + res.status + ').';
    let stated = '';
    try {
      const j = await res.json();
      if (j && (j.error || j.detail)) stated = String(j.error || j.detail);
    } catch (e) {}
    if (stated) msg = stated;
    // 402 is the account answering, not a bug: show Ollama's own sentence and
    // do not dress it up as a failed download.
    if (res.status === 402) return failPull(rec, stated || 'This model requires an Ollama subscription.', { account: true });
    return failPull(rec, msg);
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    // No streaming in this browser: the pull still runs, we just cannot narrate it.
    try { await res.text(); } catch (e) {}
    return finishPull(rec);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buf += dec.decode(chunk.value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        onPullLine(rec, line);
      }
    }
    onPullLine(rec, buf + dec.decode());
  } catch (e) {
    // A dropped stream must never leave a bar creeping forever.
    return failPull(rec, cloud
      ? 'The connection to VibeCoderPro dropped before Ollama confirmed the model. Nothing was charged or downloaded; try again.'
      : 'The download stopped early — the connection to VibeCoderPro dropped. Nothing was half-installed; try again.');
  }
  // The daemon's own words, forwarded verbatim — including the 402 sentence
  // about needing an Ollama subscription.
  if (rec.error) return failPull(rec, rec.error, { account: /subscription|payment|402/i.test(rec.error) });
  if (!rec.done) {
    return failPull(rec, cloud
      ? 'Ollama never confirmed the model was added. Try again.'
      : 'The download ended before Ollama said it was finished. Try again.');
  }
  return finishPull(rec);
}
function onPullLine(rec, line) {
  const s = String(line || '').trim();
  if (!s) return;
  let j;
  try { j = JSON.parse(s); } catch (e) { return; }   // a partial/odd line is not fatal
  if (!j || typeof j !== 'object') return;
  if (j.error) { rec.error = String(j.error); return; }
  if (j.status) rec.status = String(j.status);
  if (typeof j.total === 'number' && j.total > 0) rec.total = j.total;
  if (typeof j.completed === 'number') rec.completed = j.completed;
  if (typeof j.percent === 'number' && isFinite(j.percent)) rec.percent = j.percent;
  else if (rec.total > 0) rec.percent = (rec.completed / rec.total) * 100;
  if (j.done === true || /^success$/i.test(rec.status)) { rec.done = true; rec.percent = 100; }
  schedulePullPaint(rec);
}
function failPull(rec, message, opts) {
  rec.active = false;
  rec.failed = true;
  rec.done = false;
  rec.error = message;
  if (rec.raf) { cancelAnimationFrame(rec.raf); rec.raf = 0; }
  rec.nodes = null;
  refreshSettings();
  // An account answer is not a breakage — title it for what it is.
  const account = !!(opts && opts.account);
  toast('bad', account ? 'Ollama says no' : rec.cloud ? 'Could not add that model' : 'Install stopped', message);
}
async function finishPull(rec) {
  rec.active = false;
  rec.done = true;
  rec.failed = false;
  rec.percent = 100;
  if (rec.raf) { cancelAnimationFrame(rec.raf); rec.raf = 0; }
  rec.nodes = null;
  // the server drops its cache on a successful pull — re-read both lists so the
  // row flips to Installed against real data, not optimism
  await loadCatalog('ollama', true);
  refreshModelsFromRest();
  testProvider('ollama');
  const id = installedIdFor(rec.name);
  addToChain(id, { silent: true });
  refreshSettings();
  const got = (catalogEntry('ollama').installed || []).find(m => m.id === id);
  const onCloud = rec.cloud || (got && got.kind === 'cloud');
  toast('ok', (onCloud ? 'Added ' : 'Installed ') + rec.name, (onCloud
    ? shortName(id) + ' runs on Ollama’s servers — nothing was downloaded here'
    : shortName(id) + ' runs on this machine now') + ', and it is last in your model chain.');
}
/* Ollama stores `qwen2.5-coder` as `qwen2.5-coder:latest`; the chain must
   hold the id the server actually reports, or it lists as unavailable. */
function installedIdFor(name) {
  const c = catalogEntry('ollama');
  const list = (c && c.installed && c.installed.length ? c.installed
    : state.models.filter(m => m.provider === 'ollama'));
  const want = 'ollama/' + name;
  const exact = list.find(m => m.id === want);
  if (exact) return exact.id;
  const tagged = list.find(m => m.id === want + ':latest') ||
    list.find(m => m.id.indexOf(want + ':') === 0);
  return tagged ? tagged.id : want;
}
/* /api/models is REST, so a fresh install can update the picker without
   waiting for a `models` broadcast. */
async function refreshModelsFromRest() {
  try {
    const d = await api('/api/models');
    if (d && Array.isArray(d.models)) onModels(d.models);
  } catch (e) {}
}
/* Tri-state: true / false / null when nothing has told us yet. */
function ollamaUp() {
  const st = state.providerStatus.ollama;
  if (st && st.state === 'ok') return true;
  if (st && st.state === 'bad') return false;
  const c = catalogEntry('ollama');
  if (c && !c.loading) {
    if (typeof c.daemonOk === 'boolean') return c.daemonOk;
    // the library has a built-in fallback, so ok:false can only be the daemon
    if (c.ok === false) return false;
    if (c.installed.length) return true;
  }
  return null;
}
function addToChain(id, opts) {
  if (!id || state.chainOrder.indexOf(id) >= 0) return;
  state.chainOrder.push(id);
  delete state.chainOff[id];
  pushChain();
  refreshSettings();
  if (opts && opts.silent) return;
  const needsKey = splitModel(id).provider === 'openrouter' && !keyIsSet();
  toast('ok', 'Added to your chain', needsKey
    ? shortName(id) + ' is last in line. It runs once an OpenRouter key is saved under Providers.'
    : shortName(id) + ' is last in line. Move it up in Settings → Models to try it sooner.');
}

/* ══════════════════════════════════════════════════════════════
   v6 — Settings. ONE dialog with two views: the three tabs, and the
   Browse-models inner view. Leaving Browse never closes the dialog.
   ══════════════════════════════════════════════════════════════ */
function settingsOpen() { return !$('settings').hidden; }
/* The dialog always reopens on its tabs, whichever way it was dismissed. */
function openSettingsOverlay() {
  openOverlay($('settings'), { onClose: () => { state.setView = 'tabs'; state.setFocusKey = null; } });
}
function openSettings(tab) {
  state.setFocusKey = null;
  state.replacingKey = false;
  state.setView = 'tabs';
  if (tab) state.setTab = tab;
  renderSettings();
  if (!settingsOpen()) openSettingsOverlay();
  primeSettingsTab(state.setTab);
}
function closeSettings() { closeOverlay($('settings')); }
function setSettingsTab(tab) {
  state.setTab = tab;
  state.setView = 'tabs';
  state.setFocusKey = null;
  state.replacingKey = false;
  renderSettings();
  $('setPane').scrollTop = 0;          // a new tab always starts at its top
  primeSettingsTab(tab);
}
/* ── Local model options (v6, item 7) ─────────────────────────────
   Pulling a model writes gigabytes to this machine. That is a real
   choice, so it is opt-in: OFF until asked for, remembered per browser.
   With it off nothing anywhere offers an install, a pull hint or a
   disk-size warning — a cloud-only user simply never sees them. */
const LOCAL_OPT_KEY = 'hs-local-options';
function localOptions() {
  if (state.localOptions == null) {
    let v = null;
    try { v = localStorage.getItem(LOCAL_OPT_KEY); } catch (e) {}
    state.localOptions = v === '1';
  }
  return state.localOptions;
}
function setLocalOptions(on) {
  state.localOptions = !!on;
  try { localStorage.setItem(LOCAL_OPT_KEY, on ? '1' : '0'); } catch (e) {}
  renderSettings();
}
/* Providers shows CONNECTION truth (v7 — no model rows), so the one thing
   worth asking for on arrival is whether the daemon answers. */
function primeSettingsTab(tab) {
  if (tab !== 'providers') return;
  if (!state.providerStatus.ollama) testProvider('ollama');
}
/* Re-render Settings after a frame lands — but never blank a key someone
   is halfway through typing. */
function refreshSettings() {
  if (!settingsOpen()) return;
  const a = document.activeElement;
  const typing = a && a.tagName === 'INPUT' && ['password', 'text', 'search'].indexOf(a.type) >= 0;
  if (typing && a.value && $('setPane').contains(a)) return;
  renderSettings();
}
function renderSettings() {
  const browse = state.setView === 'browse';
  const pane = $('setPane');
  /* The card's chrome is the only thing that changes between the two views:
     the head grows a back arrow, the tab strip swaps for the provider bar. */
  $('setBack').hidden = !browse;
  $('setTabs').hidden = browse;
  $('setBrowseBar').hidden = !browse;
  $('setHeading').textContent = browse ? 'Browse models' : 'Settings';
  $('setClose').setAttribute('aria-label', 'Close settings');
  pane.classList.toggle('cat-body', browse);
  if (browse) { renderCatalog(); return; }

  $('setNote').textContent = 'Changes save as you make them.';
  // `routing` is the historical key for the tab now labelled "Models".
  const tabs = { providers: 'setTabProviders', routing: 'setTabRouting', behavior: 'setTabBehavior' };
  Object.keys(tabs).forEach(k => {
    const b = $(tabs[k]);
    const on = k === state.setTab;
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
  });
  pane.textContent = '';
  if (state.setTab === 'providers') pane.appendChild(providersPane());
  else if (state.setTab === 'routing') pane.appendChild(modelsPane());
  else pane.appendChild(behaviorPane());
  paintProviderPills();
  if (state.config.managedDesktop) loadManagedAccount();
  // a config broadcast can re-render under the user; put the caret back
  if (state.setFocusKey) {
    const back = pane.querySelector('[data-fk="' + state.setFocusKey + '"]');
    if (back && !back.disabled) back.focus({ preventScroll: true });
    else state.setFocusKey = null;
  }
}
function providersPane() {
  const wrap = el('div');

  if (state.config.managedDesktop) {
    wrap.appendChild(managedAccountPane());
  } else {
  const or = el('div', 'prov');
  const h = el('div', 'prov-head');
  h.appendChild(el('h3', null, 'OpenRouter'));
  h.appendChild(statusPill('openrouter'));
  or.appendChild(h);
  or.appendChild(el('p', 'hint', keyFromEnv()
    ? 'Using the key from your OPENROUTER_API_KEY environment variable. Remove it there to change it.'
    : 'Hosted models on demand. Your key stays on this machine and is only sent to OpenRouter.'));

  const row = el('div', 'key-row');
  if (keyIsSet() && !state.replacingKey) {
    row.appendChild(el('div', 'key-mask', maskedKey()));
    const test = el('button', 'btn-sm', 'Test');
    test.addEventListener('click', () => testProvider('openrouter'));
    row.appendChild(test);
    if (!keyFromEnv()) {
      const rep = el('button', 'btn-sm', 'Replace');
      rep.addEventListener('click', () => { state.replacingKey = true; renderSettings(); });
      row.appendChild(rep);
      const rm = el('button', 'btn-sm danger', 'Remove');
      rm.addEventListener('click', () => { state.replacingKey = false; removeKey(); });
      row.appendChild(rm);
    }
  } else {
    const f = el('input', 'field');
    f.type = 'password';
    f.placeholder = 'sk-or-v1-…';
    f.autocomplete = 'off';
    f.spellcheck = false;
    f.setAttribute('aria-label', 'OpenRouter API key');
    f.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); state.replacingKey = false; saveKey(f.value); } });
    row.appendChild(f);
    const save = el('button', 'btn-sm', 'Save key');
    save.addEventListener('click', () => { state.replacingKey = false; saveKey(f.value); });
    row.appendChild(save);
    if (state.replacingKey) {
      const cancel = el('button', 'btn-sm', 'Cancel');
      cancel.addEventListener('click', () => { state.replacingKey = false; renderSettings(); });
      row.appendChild(cancel);
    }
  }
  or.appendChild(row);
  const d1 = el('p', 'detail'); d1.setAttribute('data-provdetail', 'openrouter'); or.appendChild(d1);
  wrap.appendChild(or);
  }

  const ol = el('div', 'prov');
  const h2 = el('div', 'prov-head');
  h2.appendChild(el('h3', null, 'Ollama'));
  h2.appendChild(statusPill('ollama'));
  ol.appendChild(h2);
  ol.appendChild(el('p', 'hint', 'Local and Ollama Cloud models, no key needed. VibeCoderPro looks for Ollama at ' +
    (state.config.ollamaUrl || 'http://127.0.0.1:11434') + '. Which models you have is listed in Models → Browse.'));
  // v6 item 5 / v7: this card is about the CONNECTION. Not one model is named
  // here — Models → Browse is the only place models are listed or added.
  const olRow = el('div', 'key-row');
  const t = el('button', 'btn-sm', 'Test connection');
  t.addEventListener('click', () => { testProvider('ollama'); loadCatalog('ollama', true); });
  olRow.appendChild(t);
  ol.appendChild(olRow);
  const d2 = el('p', 'detail'); d2.setAttribute('data-provdetail', 'ollama'); ol.appendChild(d2);
  ol.appendChild(localOptionToggle());
  wrap.appendChild(ol);

  wrap.appendChild(gatewayPane());

  if (state.config.mockEnabled !== false) {
  const mk = el('div', 'prov');
  const h3 = el('div', 'prov-head');
  h3.appendChild(el('h3', null, 'Offline model'));
  const p3 = el('span', 'status-pill ok');
  p3.appendChild(el('span', 'd'));
  p3.appendChild(el('span', 'lbl', 'Always on'));
  h3.appendChild(p3);
  mk.appendChild(h3);
  mk.appendChild(el('p', 'hint', 'A built-in model that never leaves your machine. It is the last stop in the fallback chain, so a session can always finish.'));
  wrap.appendChild(mk);
  }
  return wrap;
}

function gatewayPane() {
  const card = el('div', 'prov gateway-prov');
  const head = el('div', 'prov-head');
  head.appendChild(el('h3', null, 'Connect your AI'));
  head.appendChild(statusPill('gateway'));
  card.appendChild(head);
  card.appendChild(el('p', 'hint', 'Use the OpenAI API endpoint below or enter a compatible gateway URL that supports GET /models and POST /chat/completions, such as a self-hosted LiteLLM or Portkey endpoint. The provider bills you directly; ChatGPT or Claude consumer subscriptions may not include API access.'));
  const fields = el('div', 'gateway-fields');
  const endpoint = el('input', 'field');
  endpoint.type = 'url'; endpoint.placeholder = 'https://gateway.example.com/v1';
  endpoint.autocomplete = 'url'; endpoint.spellcheck = false;
  endpoint.setAttribute('aria-label', 'Gateway endpoint');
  endpoint.value = state.gatewayDraft?.baseUrl || state.gatewayConnection?.baseUrl || 'https://api.openai.com/v1';
  fields.appendChild(endpoint);
  const model = el('input', 'field');
  model.type = 'text'; model.placeholder = 'Model ID, for example gpt-4o';
  model.autocomplete = 'off'; model.spellcheck = false;
  model.setAttribute('aria-label', 'Gateway model ID');
  model.value = state.gatewayDraft?.model || state.gatewayConnection?.model || '';
  fields.appendChild(model);
  const key = el('input', 'field');
  key.type = 'password'; key.placeholder = state.gatewayConnection?.keySet ? 'Leave blank to keep key for same endpoint and routing' : 'API key';
  key.autocomplete = 'new-password'; key.spellcheck = false;
  key.setAttribute('aria-label', 'Gateway API key');
  fields.appendChild(key);
  const route = document.createElement('select');
  route.className = 'field'; route.setAttribute('aria-label', 'Portkey upstream provider (optional)');
  [['openai-compatible', 'OpenAI-compatible / no routing header'], ['openai', 'Portkey → OpenAI'], ['anthropic', 'Portkey → Anthropic'], ['google', 'Portkey → Google']].forEach(([value, label]) => {
    const option = document.createElement('option'); option.value = value; option.textContent = label;
    route.appendChild(option);
  });
  route.value = state.gatewayDraft?.provider || state.gatewayConnection?.provider || 'openai-compatible';
  fields.appendChild(route);
  card.appendChild(fields);
  const actions = el('div', 'key-row');
  const connect = el('button', 'btn-sm', state.gatewayBusy ? 'Connecting…' : (state.gatewayConnection ? 'Update connection' : 'Connect'));
  connect.disabled = state.gatewayBusy;
  connect.addEventListener('click', () => saveGatewayConnection({ endpoint, model, key, route }));
  actions.appendChild(connect);
  if (state.gatewayConnection) {
    const remove = el('button', 'btn-sm danger', 'Disconnect');
    remove.disabled = state.gatewayBusy;
    remove.addEventListener('click', clearGatewayConnection);
    actions.appendChild(remove);
  }
  card.appendChild(actions);
  const detail = el('p', 'detail'); detail.dataset.gatewayDetail = 'true';
  const meta = state.gatewayConnection;
  if (meta?.keySet) detail.textContent = 'Connected' + (meta.keyLast4 ? ' · key ending in ' + meta.keyLast4 : '') + '. Available models come from this endpoint.';
  else detail.textContent = 'Your key stays on this machine. Model availability depends on the endpoint.';
  card.appendChild(detail);
  if (!state.gatewayLoaded && !state.gatewayBusy) loadGatewayConnection();
  return card;
}

async function loadGatewayConnection() {
  state.gatewayLoaded = true;
  try {
    const data = await api('/api/ai/gateway');
    state.gatewayConnection = data?.connection || null;
    if (Array.isArray(data?.models)) onModels(data.models);
    state.providerStatus.gateway = state.gatewayConnection
      ? { state: 'ok', detail: 'Gateway connection is saved.' }
      : { state: 'idle', detail: '' };
    if (settingsOpen()) refreshSettings();
  } catch (_) { /* older servers simply omit this optional settings API */ }
}

async function refreshGatewayModels(preferredModel, suppliedModels) {
  if (Array.isArray(suppliedModels)) onModels(suppliedModels);
  try {
    const data = await api('/api/models');
    if (Array.isArray(data?.models)) onModels(data.models);
  } catch (_) { /* model list refresh is best-effort */ }
  const desired = preferredModel ? 'gateway/' + preferredModel : '';
  const pick = desired && state.models.find(m => m.id === desired && m.available);
  if (!pick) return false;
  state.selectedModel = pick.id;
  if (!state.serverModel) state.activeModel = pick.id;
  try { localStorage.setItem('hs-model', pick.id); } catch (_) {}
  renderChip(); renderModelMenu();
  return true;
}

async function completeOnboardingWithModel(id) {
  if (!state.onboarding || !state.models.some(m => m.id === id && m.available)) return false;
  state.onboarding.model = id;
  state.selectedModel = id;
  state.activeModel = id;
  try { localStorage.setItem('hs-model', id); } catch (_) {}
  renderChip(); renderModelMenu();
  let acknowledged = false;
  for (const delay of [0, 300, 700, 1400]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    try {
      const response = await fetch('/api/onboarding/complete', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json' }
      });
      if (response.ok) {
        const result = await response.json();
        acknowledged = result?.ok === true && result?.onboarded === true;
        if (acknowledged) break;
      } else if (response.status < 500) {
        break;
      }
    } catch (_) { /* the local backend may still be restarting */ }
  }
  if (!acknowledged) {
    toast('bad', 'Setup is not finished yet', 'The local server has not confirmed onboarding. Try Start building again from model selection when it reconnects.');
    return false;
  }
  state.config.onboarded = true;
  finishOnboardingUI();
  if (settingsOpen()) closeSettings();
  toast('ok', 'You are set up', 'Your AI model is ready. Ask for a change and the agent gets to work.');
  return true;
}

async function saveGatewayConnection(fields) {
  const baseUrl = fields.endpoint.value.trim();
  const model = fields.model.value.trim();
  const secret = fields.key.value;
  const sameSavedEndpoint = !!state.gatewayConnection &&
    canonicalGatewayEndpoint(baseUrl) === canonicalGatewayEndpoint(state.gatewayConnection.baseUrl) &&
    (fields.route.value || 'openai-compatible') === (state.gatewayConnection.provider || 'openai-compatible');
  let keyOptional = false;
  try {
    const url = new URL(baseUrl);
    keyOptional = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname.toLowerCase());
  } catch (_) {}
  if (!baseUrl || !model || (!secret && !keyOptional && !(sameSavedEndpoint && state.gatewayConnection.keySet))) {
    toast('warn', 'Add connection details', 'Enter the endpoint and model ID, plus an API key unless this is a local endpoint or the saved endpoint and routing are unchanged.'); return;
  }
  fields.key.value = '';
  state.gatewayDraft = { baseUrl, model, provider: fields.route.value };
  state.gatewayBusy = true;
  if (settingsOpen()) renderSettings();
  try {
    let connection;
    let returnedModels;
    if (window.harnessDesktop?.storeGatewayConnection) {
      connection = await window.harnessDesktop.storeGatewayConnection({ baseUrl, key: secret, model, provider: fields.route.value });
    } else {
      const response = await fetch('/api/ai/gateway', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ baseUrl, key: secret, model, provider: fields.route.value })
      });
      if (!response.ok) throw new Error('Connection could not be saved. Check the endpoint and key.');
      const result = await response.json();
      connection = result.connection;
      returnedModels = result.models;
    }
    state.gatewayConnection = connection?.connection || connection || { baseUrl, model, provider: fields.route.value, keySet: !!secret };
    state.gatewayDraft = null;
    state.providerStatus.gateway = { state: 'ok', detail: 'Gateway connection is saved.' };
    state.gatewayLoaded = true;
    state.gatewayBusy = false;
    const modelReady = await refreshGatewayModels(model, returnedModels || connection?.models);
    if (settingsOpen()) renderSettings();
    toast('ok', 'AI gateway connected', 'Models reported by the endpoint are ready to choose.');
    if (modelReady && state.onboarding) await completeOnboardingWithModel('gateway/' + model);
  } catch (_) {
    state.gatewayBusy = false;
    if (settingsOpen()) renderSettings();
    toast('bad', 'Could not connect gateway', 'Check the endpoint, model ID, and API key, then try again.');
  }
}

function canonicalGatewayEndpoint(value) {
  try {
    const url = new URL(String(value || '').trim());
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return url.origin.toLowerCase() + url.pathname + url.search;
  } catch (_) { return ''; }
}

async function clearGatewayConnection() {
  state.gatewayBusy = true;
  if (settingsOpen()) renderSettings();
  try {
    if (window.harnessDesktop?.clearGatewayConnection) {
      await window.harnessDesktop.clearGatewayConnection();
    } else {
      const response = await fetch('/api/ai/gateway', { method: 'DELETE', headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json' } });
      if (!response.ok) throw new Error('Could not disconnect.');
    }
    state.gatewayConnection = null;
    state.gatewayDraft = null;
    state.providerStatus.gateway = { state: 'idle', detail: '' };
    state.gatewayBusy = false;
    await refreshGatewayModels();
    if (settingsOpen()) renderSettings();
    toast('ok', 'Gateway disconnected', 'The saved gateway connection was removed.');
  } catch (_) {
    state.gatewayBusy = false;
    if (settingsOpen()) renderSettings();
    toast('bad', 'Could not disconnect gateway', 'Try again when the local server is available.');
  }
}
function managedAccountPane() {
  const card = el('div', 'prov');
  const status = state.managedAccount;
  card.appendChild(el('h3', null, 'VibeCoderPro account'));
  if (!status.configured) {
    card.appendChild(el('p', 'hint', 'Account access is not configured for this build. You can use Ollama running on this computer.'));
    if (status.configurationError) card.appendChild(el('p', 'detail', status.configurationError));
    return card;
  }
  if (status.connected) {
    card.appendChild(el('p', 'hint', status.account?.email || (status.online ? 'Signed in' : 'Your saved account session could not be reached.')));
    if (status.account?.ownsMac === false) {
      card.appendChild(el('p', 'detail', 'Mac access is not active for this account. Contact support if you believe this is an error.'));
    } else if (status.online && !status.managedAI) {
      card.appendChild(el('p', 'detail', status.credits === 0
        ? 'Managed model access is paused because this account has no turns remaining.'
        : 'Managed model access is currently unavailable for this account.'));
    } else if (status.model?.id) {
      card.appendChild(el('p', 'detail', `Managed model: ${status.model.id}`));
    }
    if (status.credits != null) card.appendChild(el('p', 'detail', `Managed turns remaining: ${status.credits}`));
    if (status.managedTurnsLimit != null) card.appendChild(el('p', 'detail', `Included managed turns: ${status.managedTurnsLimit}`));
    if (status.dailyTurnsRemaining != null) card.appendChild(el('p', 'detail', `Turns remaining today: ${status.dailyTurnsRemaining}`));
    if (status.error) card.appendChild(el('p', 'detail', status.error));
    const row = el('div', 'key-row');
    const signOut = el('button', 'btn-sm danger', state.managedAccountBusy ? 'Please wait…' : 'Sign out');
    signOut.disabled = state.managedAccountBusy;
    signOut.addEventListener('click', managedSignOut);
    row.appendChild(signOut);
    if (!status.online) {
      const retry = el('button', 'btn-sm', 'Try again');
      retry.disabled = state.managedAccountBusy;
      retry.addEventListener('click', () => loadManagedAccount(true));
      row.appendChild(retry);
    }
    card.appendChild(row);
    return card;
  }
  card.appendChild(el('p', 'hint', 'Sign in to use the managed model included with your Mac access. Your account session is stored securely on this Mac.'));
  if (status.configurationError) card.appendChild(el('p', 'detail', status.configurationError));
  if (status.error) card.appendChild(el('p', 'detail', status.error));
  if (state.managedAccountLoading) card.appendChild(el('p', 'detail', 'Checking your saved session…'));
  const form = el('form', 'key-row managed-login-form');
  const email = el('input', 'field');
  email.type = 'email'; email.autocomplete = 'username'; email.required = true;
  email.placeholder = 'Email'; email.setAttribute('aria-label', 'VibeCoderPro account email');
  const password = el('input', 'field');
  password.type = 'password'; password.autocomplete = 'current-password'; password.required = true;
  password.placeholder = 'Password'; password.setAttribute('aria-label', 'VibeCoderPro account password');
  const submit = el('button', 'btn-sm', state.managedAccountBusy ? 'Signing in…' : 'Sign in');
  submit.type = 'submit'; submit.disabled = state.managedAccountBusy;
  form.append(email, password, submit);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!window.harnessDesktop?.signInManagedAccount || state.managedAccountBusy) return;
    state.managedAccountBusy = true;
    state.managedAccount.error = '';
    renderSettings();
    try {
      state.managedAccount = await window.harnessDesktop.signInManagedAccount(email.value, password.value);
      state.managedAccountLoaded = true;
      state.config.managedConnected = state.managedAccount.connected;
      state.config.managedAI = state.managedAccount.managedAI;
      state.config.managedModel = state.managedAccount.model?.id || '';
      state.selectedModel = state.config.managedAI ? state.config.managedModel : desktopFallbackModel();
      state.activeModel = state.selectedModel;
      try { state.selectedModel ? localStorage.setItem('hs-model', state.selectedModel) : localStorage.removeItem('hs-model'); } catch (e) {}
      password.value = '';
      renderSettings();
      renderChip();
      renderModelMenu();
    } catch (error) {
      password.value = '';
      state.managedAccount.error = error.message || 'Could not sign in. Try again.';
    } finally {
      state.managedAccountBusy = false;
      renderSettings();
      email.focus({ preventScroll: true });
    }
  });
  card.appendChild(form);
  return card;
}
function loadManagedAccount(force = false) {
  if (!state.config.managedDesktop || !window.harnessDesktop?.getManagedAccount || state.managedAccountLoading || (state.managedAccountLoaded && !force)) return;
  state.managedAccountLoading = true;
  window.harnessDesktop.getManagedAccount().then(account => {
    state.managedAccount = account;
    state.managedAccountLoaded = true;
  }).catch(error => {
    state.managedAccount.error = error.message || 'Could not load account status.';
    state.managedAccountLoaded = true;
  }).finally(() => {
    state.managedAccountLoading = false;
    if (settingsOpen()) renderSettings();
  });
}
async function managedSignOut() {
  if (!window.harnessDesktop?.signOutManagedAccount || state.managedAccountBusy) return;
  state.managedAccountBusy = true;
  try {
    state.managedAccount = await window.harnessDesktop.signOutManagedAccount();
    state.managedAccountLoaded = true;
    state.config.managedConnected = false;
    state.config.managedAI = false;
    state.config.managedModel = '';
    state.selectedModel = desktopFallbackModel();
    state.activeModel = state.selectedModel;
    try { state.selectedModel ? localStorage.setItem('hs-model', state.selectedModel) : localStorage.removeItem('hs-model'); } catch (e) {}
    renderChip(); renderModelMenu();
  } catch (error) {
    state.managedAccount.error = error.message || 'Could not sign out.';
  } finally {
    state.managedAccountBusy = false;
    renderSettings();
  }
}
/* The one switch that turns every pull/install/disk affordance on. */
function localOptionToggle() {
  const on = localOptions();
  const wrap = el('label', 'switch local-opt');
  const cb = el('input');
  cb.type = 'checkbox';
  cb.checked = on;
  cb.setAttribute('data-fk', 'localopt');
  cb.addEventListener('change', () => {
    state.setFocusKey = 'localopt';
    setLocalOptions(cb.checked);
  });
  wrap.appendChild(cb);
  const col = el('span', 'col');
  col.appendChild(el('b', null, 'Show local model options'));
  col.appendChild(el('span', null, on
    ? 'On — Models → Browse offers a “Download to this machine” section. Those models are a few GB each and run offline afterwards.'
    : 'Off — Browse offers Ollama Cloud models only, which cost no disk space. Turn this on to download models onto this machine.'));
  wrap.appendChild(col);
  return wrap;
}

/* ══════════════════════════════════════════════════════════════
   v6 — the Models tab does ONE job: own the chain. The chain reads
   as a ladder (numbered rungs, connected, tried top to bottom) and
   "Browse models" is the single way to add to it. The duplicate
   "already known to this workspace" list is gone — it offered a
   third way to do the same thing and pushed Browse below the fold.
   ══════════════════════════════════════════════════════════════ */
function modelsPane() {
  const wrap = el('div');
  const block = el('div', 'set-block');
  block.appendChild(el('h3', null, 'Model chain'));
  block.appendChild(el('p', 'lead',
    'Tried top to bottom. If one hits a rate limit, the next takes over mid-task.'));

  const rows = chainRowsModel();
  const list = el('div', 'chain-edit ladder');
  if (!rows.length) {
    list.appendChild(el('p', 'view-msg',
      'No models in the chain yet. Browse a provider below — the first one you add becomes your primary.'));
  }
  rows.forEach((r, i) => list.appendChild(chainLadderRow(r, i, rows.length)));
  block.appendChild(list);
  wrap.appendChild(block);

  /* No heading here on purpose: with the duplicate list gone this is the
     only other thing on the tab, and the tab has to clear the fold at 900px. */
  const add = el('div', 'set-block add-block');
  const browse = el('div', 'set-row');
  const bcol = el('span', 'col');
  bcol.appendChild(el('b', null, 'Add a model'));
  bcol.appendChild(el('span', null, 'Everything OpenRouter and Ollama offer right now.'));
  browse.appendChild(bcol);
  const bbtn = el('button', 'btn-sm', 'Browse models');
  bbtn.setAttribute('data-fk', 'browse');            // focus returns here on exit
  bbtn.addEventListener('click', () => openBrowse());
  browse.appendChild(bbtn);
  add.appendChild(browse);
  wrap.appendChild(add);
  return wrap;
}

/* One rung. Drag by the grip OR use the ⋯ menu — drag is never the only
   route, and either route announces the new position politely. */
function chainLadderRow(r, i, total) {
  const m = modelById(r.id);
  const out = state.models.length > 0 && !(m && m.available);
  const item = el('div', 'chain-item' + (r.enabled ? '' : ' off') + (out ? ' out' : ''));
  item.setAttribute('data-id', r.id);

  const grip = el('span', 'grip', '⠿');
  grip.setAttribute('aria-hidden', 'true');          // keyboard users get the ⋯ menu
  grip.title = 'Drag to reorder';
  item.appendChild(grip);

  item.appendChild(el('span', 'ord', String(i + 1)));

  const col = el('span', 'col');
  const nameRow = el('span', 'nm');
  nameRow.appendChild(el('b', null, shortName(r.id)));
  if (i === 0) nameRow.appendChild(badge('primary', 'Primary', 'Tried first on every new message.'));
  if (m) nameRow.appendChild(kindBadge(m.kind));
  const tb = m ? toolsBadge(m.supportsTools, m.available) : null;
  if (tb) nameRow.appendChild(tb);
  col.appendChild(nameRow);
  // the same truth the composer picker shows — a chain entry that cannot
  // run says so here, with the server's reason
  const sub = out ? whyUnavailable(m)
    : [providerLabel(splitModel(r.id).provider), m ? metaLine(m) : ''].filter(Boolean).join(' · ');
  const subEl = el('span', out ? 'why' : 'meta', sub);
  subEl.title = r.id;
  col.appendChild(subEl);
  item.appendChild(col);

  const sw = el('label', 'switch');
  const cb = el('input');
  cb.type = 'checkbox';
  cb.checked = r.enabled && !out;
  cb.disabled = out;
  cb.setAttribute('data-fk', 'sw:' + r.id);
  cb.setAttribute('aria-label', 'Use ' + shortName(r.id) + ' in the chain');
  cb.addEventListener('change', () => {
    state.setFocusKey = 'sw:' + r.id;
    if (cb.checked) delete state.chainOff[r.id];
    else state.chainOff[r.id] = true;
    pushChain();
    renderSettings();
  });
  sw.appendChild(cb);
  sw.appendChild(el('span', null, out ? 'Unavailable' : r.enabled ? 'On' : 'Off'));
  item.appendChild(sw);

  const more = el('button', 'chain-more', '⋯');
  more.setAttribute('aria-label', 'Reorder or remove ' + shortName(r.id));
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  more.setAttribute('data-fk', 'menu:' + r.id);
  more.addEventListener('click', e => {
    e.stopPropagation();
    toggleRowMenu(item, more, menu => buildChainMenu(menu, r.id, i, total), { flip: true });
  });
  item.appendChild(more);

  wireChainDrag(item, grip, i);
  return item;
}
function buildChainMenu(menu, id, i, total) {
  const mk = (label, cls, enabled, run) => {
    const b = el('button', cls || null, label);
    b.setAttribute('role', 'menuitem');
    if (!enabled) b.disabled = true;
    else b.addEventListener('click', () => { closeRowMenu(); run(); });
    menu.appendChild(b);
    return b;
  };
  mk('Move up', null, i > 0, () => moveChain(i, -1));
  mk('Move down', null, i < total - 1, () => moveChain(i, 1));
  mk('Make primary', null, i > 0, () => makePrimary(i));
  mk('Remove from chain', 'danger', true, () => removeFromChain(id));
}

/* ── Reordering: menu, drag, one shared landing ────────────────── */
function moveChain(i, dir) {
  const j = i + dir;
  if (j < 0 || j >= state.chainOrder.length) return;
  const arr = state.chainOrder;
  const moved = arr[i];
  arr[i] = arr[j]; arr[j] = moved;
  afterReorder(moved, j, true);
}
function makePrimary(i) {
  const arr = state.chainOrder;
  if (i <= 0 || i >= arr.length) return;
  const moved = arr.splice(i, 1)[0];
  arr.unshift(moved);
  afterReorder(moved, 0, true);
}
function dropChain(from, to) {
  const arr = state.chainOrder;
  if (from < 0 || from >= arr.length || to < 0 || to >= arr.length || from === to) return;
  const moved = arr.splice(from, 1)[0];
  arr.splice(to, 0, moved);
  afterReorder(moved, to, false);
}
function removeFromChain(id) {
  const i = state.chainOrder.indexOf(id);
  if (i < 0) return;
  state.chainOrder.splice(i, 1);
  delete state.chainOff[id];
  state.setFocusKey = null;
  pushChain();
  renderSettings();
  announce(shortName(id) + ' removed from the chain. ' +
    state.chainOrder.length + ' model' + (state.chainOrder.length === 1 ? '' : 's') + ' left.');
  toast('ok', 'Out of your chain', shortName(id) +
    ' will not be tried any more. Add it back any time from Browse models.');
}
/* Every route in and out of a reorder lands here: save, repaint, and say
   out loud where the row ended up. */
function afterReorder(id, index, keepFocus) {
  state.setFocusKey = keepFocus ? 'menu:' + id : null;
  pushChain();
  renderSettings();
  announce(shortName(id) + ' moved to position ' + (index + 1) + ' of ' + state.chainOrder.length +
    (index === 0 ? '. It is now the primary model.' : '.'));
}

/* Native HTML5 drag, armed only by the grip so the switch and the ⋯ button
   stay clickable. Keyboard reordering never goes through here. */
function wireChainDrag(item, grip, i) {
  const arm = () => { item.draggable = true; };
  const disarm = () => { item.draggable = false; };
  grip.addEventListener('pointerdown', arm);
  grip.addEventListener('pointerup', disarm);
  grip.addEventListener('pointercancel', disarm);

  item.addEventListener('dragstart', e => {
    if (!item.draggable) { e.preventDefault(); return; }
    state.dragIndex = i;
    item.classList.add('dragging');
    try {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', item.getAttribute('data-id') || '');
    } catch (err) {}
  });
  item.addEventListener('dragend', () => {
    disarm();
    item.classList.remove('dragging');
    clearDropMarks();
    state.dragIndex = null;
  });
  item.addEventListener('dragover', e => {
    if (state.dragIndex == null || state.dragIndex === i) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'move'; } catch (err) {}
    clearDropMarks();
    item.classList.add(state.dragIndex < i ? 'drop-after' : 'drop-before');
  });
  item.addEventListener('dragleave', () => item.classList.remove('drop-before', 'drop-after'));
  item.addEventListener('drop', e => {
    e.preventDefault();
    e.stopPropagation();
    const from = state.dragIndex;
    state.dragIndex = null;
    clearDropMarks();
    if (from == null) return;
    dropChain(from, i);
  });
}
function clearDropMarks() {
  document.querySelectorAll('.chain-item.drop-before,.chain-item.drop-after')
    .forEach(n => n.classList.remove('drop-before', 'drop-after'));
}
function behaviorPane() {
  const wrap = el('div');

  const a = el('div', 'set-block');
  a.appendChild(el('h3', null, 'Edits and commands'));
  a.appendChild(el('p', 'lead', 'Ask mode pauses before each file edit. Auto-approve lets file edits run immediately. Shell commands still ask, unless you approve the whole turn.'));
  const seg = el('div', 'seg');
  seg.setAttribute('role', 'group');
  seg.setAttribute('aria-label', 'Approval mode');
  [['ask', 'Ask each edit'], ['auto', 'Auto-approve']].forEach(([val, label]) => {
    const b = el('button', null, label);
    b.setAttribute('aria-pressed', (state.config.approvalMode || 'ask') === val ? 'true' : 'false');
    b.addEventListener('click', () => {
      state.config.approvalMode = val;
      renderApproval();
      renderSettings();
      if (!send({ type: 'set_config', patch: { approvalMode: val } }))
        toast('bad', 'Not connected', 'This will not stick until the server is back.');
    });
    seg.appendChild(b);
  });
  a.appendChild(seg);
  wrap.appendChild(a);

  const t = el('div', 'set-block');
  t.appendChild(el('h3', null, 'Appearance'));
  let stored = null;
  try { stored = localStorage.getItem('hs-theme'); } catch (e) {}
  const active = stored === 'light' || stored === 'dark' ? stored : 'system';
  const tseg = el('div', 'seg');
  tseg.setAttribute('role', 'group');
  tseg.setAttribute('aria-label', 'Theme');
  [['light', 'Light'], ['dark', 'Dark'], ['system', 'Match system']].forEach(([val, label]) => {
    const b = el('button', null, label);
    b.setAttribute('aria-pressed', active === val ? 'true' : 'false');
    b.addEventListener('click', () => {
      try {
        if (val === 'system') localStorage.removeItem('hs-theme');
        else localStorage.setItem('hs-theme', val);
      } catch (e) {}
      applyTheme(val === 'system'
        ? (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
        : val);
      renderSettings();
    });
    tseg.appendChild(b);
  });
  t.appendChild(tseg);
  wrap.appendChild(t);

  const k = el('div', 'set-block');
  k.appendChild(el('h3', null, 'Keyboard'));
  const keys = el('div', 'keys-list');
  const rows = [[MOD + 'N', 'Start a new session']];
  if (hasProjects()) rows.push([MOD + 'P', 'Switch project']);
  rows.push(
   [MOD + ',', 'Open settings'],
   [MOD + 'B', 'Show or hide the context panel'],
   ['⏎', 'Send the message'],
   ['⇧⏎', 'New line'],
   ['Esc', 'Close what is open']);
  rows.forEach(([key, what]) => {
    const row = el('div');
    row.appendChild(el('kbd', null, key));
    row.appendChild(el('span', null, what));
    keys.appendChild(row);
  });
  k.appendChild(keys);
  wrap.appendChild(k);
  return wrap;
}

/* ── Files explorer ───────────────────────────────────────────── */
function switchSide(tab) {
  if (tab === 'files' && !state.filesOk) return;
  state.sideTab = tab;
  const onSessions = tab === 'sessions';
  $('tabSessions').setAttribute('aria-selected', onSessions ? 'true' : 'false');
  $('tabSessions').tabIndex = onSessions ? 0 : -1;
  $('tabFiles').setAttribute('aria-selected', onSessions ? 'false' : 'true');
  $('tabFiles').tabIndex = onSessions ? -1 : 0;
  $('paneSessions').hidden = !onSessions;
  $('paneFiles').hidden = onSessions;
  if (!onSessions && !state.treeLoaded) loadTreeRoot();
}
/* Availability check only — the tree itself is loaded lazily when the tab is
   opened, so a workspace change mid-probe can never paint stale entries. */
async function probeFiles() {
  if (state.filesOk !== null) return;
  try {
    await api(withProject('/api/tree?path='));
    state.filesOk = true;
    $('tabFiles').hidden = false;
    if (state.sideTab === 'files' && !state.treeLoaded) loadTreeRoot();
  } catch (e) {
    state.filesOk = false;                 // no /api/tree on this server — no Files tab
    $('tabFiles').hidden = true;
    if (state.sideTab === 'files') switchSide('sessions');
  }
}
async function loadTreeRoot() {
  const root = $('treeRoot');
  const forProject = projectKey();
  root.textContent = '';
  root.appendChild(el('p', 'tree-note', 'Reading the project…'));
  try {
    const data = await api(withProject('/api/tree?path='));
    if (forProject !== projectKey()) return;   // the project moved under us
    state.filesOk = true;
    state.treeLoaded = true;
    paintTree(root, data.entries || [], 0);
  } catch (e) {
    root.textContent = '';
    root.appendChild(el('p', 'tree-note', 'Could not read the workspace right now.'));
  }
}
function paintTree(container, entries, depth) {
  container.textContent = '';
  if (!entries.length) {
    container.appendChild(el('p', 'tree-note', depth ? 'Empty folder' : 'Nothing here yet — ask the agent to create the first file.'));
    return;
  }
  entries.forEach(e => container.appendChild(treeNode(e)));
}
function treeNode(entry) {
  const isDir = entry.type === 'dir';
  const node = el('div', 'tree-node');
  const item = el('button', 'tree-item' + (isDir ? ' dir' : ' file'));
  item.appendChild(el('span', 'tw', isDir ? '▶' : ''));
  item.appendChild(el('span', 'ic', isDir ? '▤' : '·'));
  item.appendChild(el('span', 'nm', entry.name));
  item.title = entry.path || entry.name;
  if (!isDir && typeof entry.size === 'number') item.appendChild(el('span', 'sz', humanSize(entry.size)));
  node.appendChild(item);

  if (isDir) {
    const kids = el('div', 'tree-kids');
    kids.hidden = true;
    node.appendChild(kids);
    item.setAttribute('aria-expanded', 'false');
    let loaded = false;
    item.addEventListener('click', async () => {
      const open = node.classList.toggle('open');
      kids.hidden = !open;
      item.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (!open || loaded) return;
      loaded = true;
      kids.appendChild(el('p', 'tree-note', 'Loading…'));
      try {
        const data = await api(withProject('/api/tree?path=' + encodeURIComponent(entry.path || entry.name)));
        paintTree(kids, data.entries || [], 1);
      } catch (err) {
        loaded = false;
        kids.textContent = '';
        kids.appendChild(el('p', 'tree-note', 'Could not open this folder.'));
      }
    });
  } else {
    item.addEventListener('click', () => openViewer(entry.path || entry.name));
  }
  return node;
}
function humanSize(n) {
  if (!isFinite(n)) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}

/* ── read-only file viewer ────────────────────────────────────── */
const VIEW_LINE_CAP = 4000;
async function openViewer(relPath) {
  $('viewPath').textContent = relPath;
  $('viewPath').title = relPath;
  $('viewMeta').textContent = '';
  const body = $('viewBody');
  body.textContent = '';
  body.appendChild(el('p', 'view-msg', 'Opening…'));
  openOverlay($('viewer'));
  let data;
  try {
    data = await api(withProject('/api/file?path=' + encodeURIComponent(relPath)));
  } catch (e) {
    body.textContent = '';
    body.appendChild(el('p', 'view-msg', e.status === 404
      ? 'That file is not there any more.'
      : 'Could not open this file.'));
    return;
  }
  body.textContent = '';
  if (data.binary) {
    $('viewMeta').textContent = 'binary';
    body.appendChild(el('p', 'view-msg', 'This one is not text — nothing to show. The agent can still read and change it.'));
    return;
  }
  const text = String(data.content == null ? '' : data.content);
  const lines = text.split('\n');
  const shown = Math.min(lines.length, VIEW_LINE_CAP);
  const frag = document.createDocumentFragment();
  for (let i = 0; i < shown; i++) {
    const row = el('div', 'vl');
    row.appendChild(el('span', 'ln', String(i + 1)));
    row.appendChild(el('span', 'c', lines[i]));
    frag.appendChild(row);
  }
  body.appendChild(frag);
  $('viewMeta').textContent = lines.length + ' line' + (lines.length === 1 ? '' : 's');
  if (data.truncated || lines.length > shown) {
    const note = el('div', 'view-trunc');
    note.appendChild(el('span', null, '⚠'));
    note.appendChild(el('span', null, data.truncated
      ? 'Showing the first part of this file — it is too big to display in full.'
      : 'Showing the first ' + fmt(shown) + ' lines.'));
    body.appendChild(note);
  }
}

/* ══════════════════════════════════════════════════════════════
   v8 — Preview. The project the agent is building, served by
   GET /api/preview/*, beside the thread. A server without that
   endpoint never shows the toggle at all.
   ══════════════════════════════════════════════════════════════ */
const PREVIEW_RELOAD_MS = 400;
const PREVIEW_KEY = 'hs-preview';
const NO_INDEX_TITLE = 'Nothing to preview yet — this project has no index.html.';
let previewRestored = false;   // the "was it open last time" check runs once

/* v9 — the preview has its own origin, so it has its own localStorage: an app
   that calls localStorage.clear() can no longer wipe the studio's theme and
   model. The port comes from `config`; the client never guesses it, and falls
   back to the same-origin endpoint when the server could not open it. */
function adoptPreviewOrigin(cfg) {
  let origin = '';
  const port = Number(cfg && cfg.previewPort);
  const loopback = /^(127\.0\.0\.1|localhost|\[?::1\]?)$/i.test(location.hostname || '');
  if (port > 0 && loopback && /^https?:$/.test(location.protocol)) {
    // Same hostname as the studio, different port — keeps "localhost" a
    // localhost preview instead of bouncing the user to a second spelling.
    origin = location.protocol + '//' + location.hostname + ':' + port;
  } else if (typeof (cfg && cfg.previewOrigin) === 'string' && /^https?:\/\//.test(cfg.previewOrigin)) {
    origin = cfg.previewOrigin.replace(/\/+$/, '');
  }
  if (origin === state.preview.origin) return;
  state.preview.origin = origin;
  // Already showing something from the old origin: move it across.
  if (state.preview.on && state.preview.path) navigatePreview();
}

/* Where the iframe points: the isolated origin when there is one. */
function previewUrl(rel, bust) {
  const parts = String(rel || '').split('/').filter(p => p && p !== '.');
  const base = state.preview.origin;
  if (!base) return '';
  let url = (base + '/') + parts.map(encodeURIComponent).join('/');
  const q = [];
  if (state.activeProject) q.push('projectId=' + encodeURIComponent(state.activeProject));
  // Lets the injected shim aim its postMessage at THIS window's origin.
  if (base) q.push('__hsOrigin=' + encodeURIComponent(location.origin));
  if (bust) q.push('_hs=' + Date.now());
  return q.length ? url + '?' + q.join('&') : url;
}

/* The same file on the main port. v9 keeps /api/preview/* alive for the
   open-in-new-tab link and for clients that predate the second listener. */
function previewApiUrl(rel) {
  const parts = String(rel || '').split('/').filter(p => p && p !== '.');
  let url = '/api/preview/' + parts.map(encodeURIComponent).join('/');
  if (state.activeProject) url += '?projectId=' + encodeURIComponent(state.activeProject);
  return url;
}

/* The server finds the default page (v9: the newest index.html within three
   levels, shallowest breaking the tie) — the client never crawls the tree
   itself. `adopt` = open it once we know it. */
async function loadPreviewEntry(adopt) {
  const forProject = projectKey();
  let data;
  try {
    data = await api(withProject('/api/preview-entry'));
  } catch (e) {
    if (state.preview.ok === null) {          // this server has no preview at all
      state.preview.ok = false;
      $('previewBtn').hidden = true;
      if (state.preview.on) setPreview(false);
    }
    return;
  }
  if (forProject !== projectKey()) return;    // the project moved under us
  state.preview.ok = true;
  state.preview.entry = data && data.path ? String(data.path) : null;
  state.preview.entryFor = forProject;
  $('previewBtn').hidden = false;

  if (!previewRestored) {                     // reopen it if it was open last time
    previewRestored = true;
    let want = null;
    try { want = localStorage.getItem(PREVIEW_KEY); } catch (e) {}
    if (want === '1') { setPreview(true); return; }
  }
  if (adopt && !state.preview.path && state.preview.entry) setPreviewPath(state.preview.entry);
  else paintPreview();
}

/* A project switch means a different folder — drop what was on screen. */
function resetPreviewForProject() {
  clearTimeout(state.preview.reloadTimer);
  state.preview.entry = null;
  state.preview.path = '';
  state.preview.navToken++;
  state.preview.suggestDismissed = '';   // a different folder, a fresh offer
  clearProblems();
  dismissSuggestion(true);
  $('prevPath').value = '';
  $('prevFrame').removeAttribute('src');
  paintPreview();
  if (state.preview.ok !== false) loadPreviewEntry(true);
}

function setPreview(on) {
  const pv = state.preview;
  if (pv.ok === false) return;
  pv.on = !!on;
  $('preview').hidden = !pv.on;
  const btn = $('previewBtn');
  btn.setAttribute('aria-pressed', pv.on ? 'true' : 'false');
  btn.setAttribute('aria-label', pv.on ? 'Hide preview' : 'Show preview');
  btn.classList.toggle('active', pv.on);
  try { localStorage.setItem(PREVIEW_KEY, pv.on ? '1' : '0'); } catch (e) {}
  if (!pv.on) { announce('Preview hidden.'); return; }
  if (!pv.path && pv.entry) setPreviewPath(pv.entry);
  else if (pv.path && !$('prevFrame').getAttribute('src')) navigatePreview();
  else paintPreview();
  announce(pv.path ? 'Preview shown: ' + pv.path : 'Preview shown.');
}

function setPreviewPath(p) {
  const clean = String(p == null ? '' : p).trim().replace(/^\.\//, '').replace(/^\/+/, '');
  state.preview.path = clean;
  if ($('prevPath').value !== clean) $('prevPath').value = clean;
  navigatePreview();
}

/* v9 — the frame is cross-origin now, so a bad path can no longer be spotted by
   reading contentDocument. Ask the same URL ourselves first: the preview server
   answers GET cross-origin for the studio, so the JSON error is readable here,
   and the src is only set once we know there is a real page behind it. */
async function navigatePreview(explicitUrl) {
  const pv = state.preview;
  pv.error = null;
  pv.frameHref = '';
  clearProblems();
  paintPreview();
  if (!pv.on || !pv.path) return;
  if (!pv.origin) {
    pv.error = 'The isolated preview is unavailable. Restart VibeCoderPro to retry.';
    $('prevFrame').removeAttribute('src');
    paintPreview();
    return;
  }

  const token = ++pv.navToken;
  const url = explicitUrl || previewUrl(pv.path, true);
  pv.loading = true;
  let error = null;
  try {
    const res = await fetch(url, { headers: { accept: 'text/html,*/*' }, cache: 'no-store' });
    if (!res.ok) {
      let msg = '';
      try { msg = ((await res.json()) || {}).error || ''; } catch (e) {}
      error = msg || 'That path is not in this project (HTTP ' + res.status + ').';
    }
  } catch (e) {
    error = null;   // network/CORS hiccup — show the frame anyway rather than a wrong verdict
  }
  if (token !== pv.navToken) return;               // a newer navigation won
  pv.loading = false;
  if (error) {
    pv.error = error;
    $('prevFrame').removeAttribute('src');
    paintPreview();
    return;
  }
  $('prevFrame').src = url;
  paintPreview();
}

function reloadPreview() {
  clearTimeout(state.preview.reloadTimer);
  const pv = state.preview;
  if (!pv.on || !pv.path) return;
  // Cross-origin: contentWindow.location is not ours to read, so the v8 trick
  // of calling reload() on the frame is gone. The shim reports where the frame
  // actually is, which keeps a page the user clicked through to on screen.
  const base = pv.origin || location.origin;
  if (pv.frameHref && pv.frameHref.indexOf(base + '/') === 0) {
    const fresh = freshPreviewUrl(pv.frameHref);
    if (fresh) { navigatePreview(fresh); return; }
  }
  navigatePreview();
}

/* Same page, new cache-buster — an identical src is not guaranteed to re-navigate. */
function freshPreviewUrl(href) {
  try {
    const u = new URL(href);
    u.searchParams.set('__hsOrigin', location.origin);
    u.searchParams.set('_hs', String(Date.now()));
    return u.toString();
  } catch (e) { return null; }
}

/* A write landed. Reload if it was inside what we are showing (debounced), and
   adopt the first page the agent writes when nothing is on screen yet. */
function previewOnWrite(relPath) {
  const pv = state.preview;
  const changed = String(relPath || '');
  if (pv.ok === false || !changed || state.replaying) return;
  if (!pv.path) {
    if (!/\.html?$/i.test(changed)) return;
    if (!pv.entry) pv.entry = changed;
    if (pv.on) setPreviewPath(changed);
    else { $('prevPath').value = changed; state.preview.path = changed; paintPreview(); }
    return;
  }
  // v9 — an index.html that is not the one on screen usually means a second app
  // was just built. Re-resolve the entry and OFFER it; never yank the pane.
  if (/(^|\/)index\.html?$/i.test(changed) && changed !== pv.path) offerNewEntry(changed);

  const cut = pv.path.lastIndexOf('/');
  const dir = cut < 0 ? '' : pv.path.slice(0, cut + 1);
  if (dir && changed.indexOf(dir) !== 0) return;   // written outside the previewed folder
  clearTimeout(pv.reloadTimer);
  pv.reloadTimer = setTimeout(reloadPreview, PREVIEW_RELOAD_MS);
}

/* Re-ask the server which page this project starts at (it ranks by newest
   first), then show a one-line offer. */
async function offerNewEntry(changed) {
  const pv = state.preview;
  if (pv.suggestDismissed === changed) return;
  try {
    const data = await api(withProject('/api/preview-entry'));
    if (data && data.path) pv.entry = String(data.path);
  } catch (e) { /* the offer does not need the server to agree */ }
  if (changed === pv.path || pv.suggestDismissed === changed) return;
  pv.suggest = changed;
  paintPreview();
  if (pv.on) announce(changed + ' was just written. Open it in the preview?');
}

function dismissSuggestion(quiet) {
  const pv = state.preview;
  if (!pv.suggest) return;
  if (!quiet) pv.suggestDismissed = pv.suggest;
  pv.suggest = null;
  paintPreview();
}

function acceptSuggestion() {
  const next = state.preview.suggest;
  if (!next) return;
  state.preview.suggest = null;
  state.preview.suggestDismissed = '';
  setPreviewPath(next);
}

/* The parent introduces itself after every load, so the shim knows exactly
   which window and origin to post to even after an in-frame navigation. */
function helloPreview() {
  const frame = $('prevFrame');
  // A frame with no src is about:blank — same origin as the studio, so a
  // greeting aimed at the preview origin would only log a warning.
  if (!frame.getAttribute('src') || !frame.contentWindow) return;
  try { frame.contentWindow.postMessage({ __harnessStudio: 'hello' }, state.preview.origin || location.origin); } catch (e) {}
}

/* ══════════════════════════════════════════════════════════════
   v10 — check_page. There is no headless browser here; this IS the
   browser. The server asks (`page_check`), we load the page off-screen
   in the preview's own origin, let it run, and hand back what the
   injected shim measured (`page_check_result`).

   Every failure path answers. An agent waiting on a promise that never
   settles is worse than an agent told "that page 404s".
   ══════════════════════════════════════════════════════════════ */
const CHECK_GRACE_MS = 6000;      // past the page's own wait, then we answer anyway
/* v11 — the reveal run's extra budget: the settle window plus a tighter grace,
   so the client always answers before the server stops waiting for it. */
const REVEAL_SETTLE_MS = 400;
const REVEAL_GRACE_MS = 4000;
const REVEAL_W = 1280, REVEAL_H = 800;
const checkRuns = new Map();      // checkId → the run in flight

function checkUrl(rel, checkId, waitMs, projectId, reveal) {
  const parts = String(rel || '').split('/').filter(p => p && p !== '.');
  const base = state.preview.origin;
  const url = (base ? base + '/' : '/api/preview/') + parts.map(encodeURIComponent).join('/');
  const q = ['__hsCheck=' + encodeURIComponent(checkId), '__hsWait=' + waitMs, '_hs=' + Date.now()];
  // The SERVER says which project — the agent's turn is pinned to one, and the
  // user may have switched the active project since it started.
  if (projectId) q.push('projectId=' + encodeURIComponent(projectId));
  if (base) q.push('__hsOrigin=' + encodeURIComponent(location.origin));
  if (reveal) q.push('__hsReveal=1');
  return url + '?' + q.join('&');
}

/* The shim posts everything it has; this is the shape the tool result is
   written from. Categories stay separate because the fix for each differs. */
function reportFromProbe(data) {
  const items = Array.isArray(data.items) ? data.items : [];
  const a = data.audit && typeof data.audit === 'object' ? data.audit : {};
  const pick = kind => items.filter(p => p && p.kind === kind).map(p => ({
    message: String(p.message || ''),
    source: String(p.source || ''),
    line: Number(p.line) || 0,
    column: Number(p.column) || 0
  }));
  const notes = [];
  if (a.skipped) notes.push(String(a.skipped));
  if (data.dropped) notes.push(data.dropped + ' further messages were not collected.');
  const out = {
    url: String(a.url || data.href || ''),
    title: String(a.title || ''),
    counts: a.counts && typeof a.counts === 'object' ? a.counts : null,
    pageErrors: pick('error'),
    rejections: pick('rejection'),
    consoleErrors: pick('console'),
    failedResources: items.filter(p => p && p.kind === 'resource')
      .map(p => ({ url: String(p.source || p.message || ''), tag: '' })),
    zeroSized: Array.isArray(a.zeroSized) ? a.zeroSized : [],
    emptyContainers: Array.isArray(a.emptyContainers) ? a.emptyContainers : [],
    note: notes.join(' ')
  };
  /* v11 — the resilience pass. `revealed` is the client's word that the frame
     really was revealed and re-measured; without it the server will not read
     an empty zeroSized as "this page survives a hidden load". Errors carry the
     phase they happened in, because "thrown while being revealed" is a
     different bug report from "thrown while loading". */
  if (a.reveal === 'done') {
    const revealSeqs = new Set((Array.isArray(a.revealErrors) ? a.revealErrors : []).map(p => p && p.seq));
    out.revealed = true;
    out.revealErrors = items.map(p => ({
      message: String((p && p.message) || ''),
      source: String((p && p.source) || ''),
      line: Number(p && p.line) || 0,
      column: Number(p && p.column) || 0,
      phase: revealSeqs.has(p && p.seq) ? 'reveal' : 'load'
    }));
  }
  return out;
}

async function runPageCheck(f) {
  const checkId = String(f.checkId || '');
  if (!checkId || checkRuns.has(checkId)) return;
  if (!state.preview.origin) {
    send({ type: 'page_check_result', checkId, report: { error: 'The isolated preview is unavailable.' } });
    return;
  }
  const rel = String(f.path || '');
  const waitMs = Math.max(0, Math.min(5000, Number(f.waitMs) || 1200));
  // v11 — the server decides whether this load is the sized pass or the
  // layout-resilience one; the client only has to stage it.
  const reveal = !!f.reveal;
  const url = checkUrl(rel, checkId, waitMs, f.projectId, reveal);

  const run = { rel, frame: null, timer: 0, done: false, onProbe: null };
  run.finish = report => {
    if (run.done) return;
    run.done = true;
    clearTimeout(run.timer);
    checkRuns.delete(checkId);
    if (run.frame && run.frame.parentNode) run.frame.parentNode.removeChild(run.frame);
    paintChecking();
    send({ type: 'page_check_result', checkId, report });
  };
  checkRuns.set(checkId, run);
  paintChecking();

  /* Ask for the page ourselves first: a path that is not there, or a file that
     is not HTML, should come back as that sentence rather than as a timeout. */
  try {
    const res = await fetch(url, { headers: { accept: 'text/html,*/*' }, cache: 'no-store' });
    if (!res.ok) {
      let msg = '';
      try { msg = ((await res.json()) || {}).error || ''; } catch (e) {}
      run.finish({ error: (msg || 'HTTP ' + res.status) + ' — ' + rel + ' is not a page in this project.' });
      return;
    }
    const type = (res.headers.get('content-type') || '').split(';')[0].trim();
    if (type && !/html/i.test(type)) {
      run.finish({ error: rel + ' is ' + type + ', not an HTML page, so there is nothing to check.' });
      return;
    }
  } catch (e) { /* CORS or a network hiccup — let the frame try for real */ }
  if (run.done) return;

  const frame = document.createElement('iframe');
  /* The sized pass is parked off-screen but genuinely LAID OUT. The resilience
     pass is the opposite on purpose: 0x0, which is what a background tab or a
     collapsed panel gives a page at load time. */
  frame.className = 'check-frame' + (reveal ? ' unlaid' : '');
  frame.title = 'Checking ' + rel;
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('tabindex', '-1');
  frame.src = url;
  document.body.appendChild(frame);
  run.frame = frame;

  if (reveal) {
    run.onProbe = data => {
      const a = data && data.audit;
      if (!a || a.reveal !== 'ready' || run.revealed) return;
      run.revealed = true;
      revealCheckFrame(run, frame);
    };
    run.timer = setTimeout(() => run.finish({
      error: rel + ' was loaded without layout but never reported back within ' +
        (waitMs + REVEAL_SETTLE_MS + REVEAL_GRACE_MS) + 'ms.'
    }), waitMs + REVEAL_SETTLE_MS + REVEAL_GRACE_MS);
    return;
  }
  run.timer = setTimeout(() => run.finish({
    error: rel + ' loaded but never reported back within ' + (waitMs + CHECK_GRACE_MS) + 'ms.'
  }), waitMs + CHECK_GRACE_MS);
}

/* v11 — the reveal. Give the frame a real viewport, then let the layout land
   before the page is asked how big it is; measuring in the same tick is how
   you get a false clean.

   Two animation frames is the right wait — and it is NOT enough on its own. A
   studio tab in the background gets no animation frames at all, and the whole
   point of check_page is that the agent can verify its work while the user is
   somewhere else. So the timer is the floor and whichever lands first wins. */
function revealCheckFrame(run, frame) {
  frame.classList.remove('unlaid');
  let sent = false;
  const post = () => {
    if (sent || run.done || !frame.contentWindow) return;
    sent = true;
    try {
      frame.contentWindow.postMessage(
        { __harnessStudio: 'reveal', settleMs: REVEAL_SETTLE_MS, w: REVEAL_W, h: REVEAL_H },
        state.preview.origin || location.origin
      );
    } catch (e) { /* the frame went away mid-reveal; the timer answers */ }
  };
  requestAnimationFrame(() => requestAnimationFrame(post));
  setTimeout(post, 120);
}

/* One line in the preview footer while a check is in flight, so a page that
   flickers open off-screen is explained rather than mysterious. */
function paintChecking() {
  const running = [...checkRuns.values()].filter(r => !r.done);
  state.preview.checking = running.length ? running[running.length - 1].rel : '';
  paintPreview();
}

/* ── v9: problems reported by the previewed page ───────────────── */

/* The shim posts its whole list every time, keyed by seq — so this is a
   replace, never an append, and a duplicate delivery cannot double-count. */
function onPreviewProblems(data) {
  const pv = state.preview;
  const items = Array.isArray(data && data.items) ? data.items : [];
  const thrown = items.slice(0, 60).map(p => ({
    seq: Number(p && p.seq) || 0,
    kind: String((p && p.kind) || 'error'),
    message: String((p && p.message) || 'Unknown error'),
    source: String((p && p.source) || ''),
    line: Number(p && p.line) || 0,
    column: Number(p && p.column) || 0
  }));
  // v10 — the audit arrives once, a moment after load; the error list is posted
  // on every throw. Keep the audit until the next navigation clears it, so a
  // late error does not erase the 0x0 canvas we already found.
  const a = data && typeof data.audit === 'object' && data.audit ? data.audit : null;
  if (a) pv.audit = a;
  pv.problems = thrown.concat(auditProblems(pv.audit));
  pv.dropped = Number(data && data.dropped) || 0;
  // Every load posts once, even with nothing wrong — which is how we learn
  // where the frame ended up after a click-through.
  if (typeof (data && data.href) === 'string') pv.frameHref = data.href;
  paintPreview();
}

/* v10 — the things that broke without throwing. A 0x0 canvas belongs in this
   list exactly as much as an exception does: the app is equally dead. */
function elLabel(e) {
  let s = '<' + String((e && e.tag) || 'element');
  if (e && e.id) s += ' id="' + e.id + '"';
  else if (e && e.cls) s += ' class="' + String(e.cls).trim().split(/\s+/).slice(0, 2).join(' ') + '"';
  return s + '>';
}
function auditProblems(a) {
  if (!a) return [];
  const out = [];
  (Array.isArray(a.zeroSized) ? a.zeroSized : []).forEach(z => {
    const where = z.parent
      ? ', inside ' + elLabel(z.parent) + ' at ' + (z.parent.w | 0) + '×' + (z.parent.h | 0)
      : '';
    const blankBuffer = z.buffer && z.w > 0 && z.h > 0;
    out.push({
      seq: 0, kind: 'layout', source: '', line: 0, column: 0,
      message: blankBuffer
        ? elLabel(z) + ' is ' + (z.w | 0) + '×' + (z.h | 0) + ' on screen but its drawing buffer is ' +
          (z.natW | 0) + '×' + (z.natH | 0) + where + ' — it paints nothing.'
        : elLabel(z) + ' renders at ' + (z.w | 0) + '×' + (z.h | 0) + where +
          ' — nothing drawn at that size is visible.'
    });
  });
  /* Empty containers deliberately do NOT appear here. An unfilled list is
     normal on a fresh app — a kanban board with no cards yet has three of
     them — and a red badge over something that is working exactly as intended
     is how a panel like this loses the user's trust for good. check_page still
     mentions them to the agent, where they are a hint rather than an alarm. */
  return out;
}

function clearProblems() {
  const pv = state.preview;
  if (!pv.problems.length && !pv.problemsOpen && !pv.dropped && !pv.audit) return;
  pv.problems = [];
  pv.dropped = 0;
  pv.audit = null;
  pv.problemsOpen = false;
  paintPreview();
}

function toggleProblems(force) {
  const pv = state.preview;
  const open = force == null ? !pv.problemsOpen : !!force;
  pv.problemsOpen = open && pv.problems.length > 0;
  paintPreview();
  if (pv.problemsOpen) $('prevProbsSend').focus({ preventScroll: true });
}

/* What each row is called, and which of the two inks it wears: red for
   something that threw, the layout ink for something that only LOOKS fine. */
const PROBLEM_LABEL = {
  error: 'error', rejection: 'rejection', console: 'console.error',
  resource: 'not loaded', layout: 'zero size'
};
const PROBLEM_TONE = { console: 'console', layout: 'layout' };

function problemWhere(p) {
  if (!p.source) return '';
  let where = p.source;
  try { where = new URL(p.source).pathname; } catch (e) { /* already relative */ }
  if (p.line) where += ':' + p.line + (p.column ? ':' + p.column : '');
  return where;
}

/* One click from "it is broken" to "fix it": the composer is filled, not sent,
   so the message can still be edited or thrown away. */
function sendProblemsToAgent() {
  const pv = state.preview;
  if (!pv.problems.length) return;
  const lines = pv.problems.slice(0, 12).map(p => {
    const where = problemWhere(p);
    return '- ' + p.message + (where ? '  (' + where + ')' : '');
  });
  if (pv.problems.length > 12 || pv.dropped) {
    lines.push('- …and ' + (pv.problems.length - Math.min(12, pv.problems.length) + pv.dropped) + ' more.');
  }
  const text = 'The preview reported these problems on ' + (pv.path || 'the page') + ':\n' +
               lines.join('\n') + '\n\nFind the cause and fix it, then run check_page on the page to confirm.';
  const input = $('input');
  const draft = input.value.replace(/\s+$/, '');
  input.value = draft ? draft + '\n\n' + text : text;
  autogrow();
  toggleProblems(false);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  announce('The preview errors were added to the composer.');
}

function paintPreview() {
  const pv = state.preview;
  const showing = !!pv.path && !pv.error;
  $('prevStage').classList.toggle('empty', !showing);
  $('prevEmpty').hidden = showing;
  $('prevOpen').disabled = !pv.path;
  $('prevReload').disabled = !pv.path;

  let title = NO_INDEX_TITLE;
  let body = 'Ask the agent for a page and it shows up here. Already have one? Type its path above.';
  if (pv.error) {
    title = 'Nothing at ' + pv.path;
    body = pv.error + ' Check the path, or ask the agent to create it.';
  } else if (pv.entry && !pv.path) {
    title = 'Nothing loaded — this project starts at ' + pv.entry + '.';
    body = 'Type a path above and press Enter to open it.';
  }
  $('prevEmptyTitle').textContent = title;
  $('prevEmptyBody').textContent = body;

  /* ── v9: problems count, list, and the offer of a newer page ── */
  const count = pv.problems.length;
  const btn = $('prevProblems');
  btn.hidden = count === 0;
  $('prevProblemsCount').textContent = String(count + pv.dropped);
  btn.setAttribute('aria-expanded', pv.problemsOpen ? 'true' : 'false');
  btn.setAttribute('aria-label', count === 1
    ? '1 problem reported by this page'
    : count + ' problems reported by this page');

  const panel = $('prevProbs');
  panel.hidden = !pv.problemsOpen || !count;
  if (!panel.hidden) {
    $('prevProbsTitle').textContent = count === 1 ? '1 problem' : count + ' problems' +
      (pv.dropped ? ' (' + pv.dropped + ' more not collected)' : '');
    const list = $('prevProbsList');
    list.textContent = '';
    pv.problems.forEach(p => {
      const li = el('li');
      li.appendChild(el('span', 'kind' + (PROBLEM_TONE[p.kind] ? ' ' + PROBLEM_TONE[p.kind] : ''),
        PROBLEM_LABEL[p.kind] || p.kind));
      li.appendChild(el('span', 'msg', p.message));
      const where = problemWhere(p);
      if (where) {
        const w = el('span', 'where', where);
        w.title = where;
        li.appendChild(w);
      }
      list.appendChild(li);
    });
  }

  const note = $('prevSuggest');
  note.hidden = !pv.suggest;
  if (pv.suggest) {
    const text = $('prevSuggestText');
    text.textContent = '';
    text.appendChild(el('code', null, pv.suggest));
    text.appendChild(document.createTextNode(' was just written.'));
  }

  const foot = $('prevFootText');
  foot.classList.toggle('checking', !!pv.checking);
  foot.textContent = pv.checking
    ? 'The agent is checking ' + pv.checking + ' …'
    : (pv.path
      ? pv.path + ' · reloads itself when the agent writes here'
      : 'Serving this project over http. Nothing loaded yet.');
  foot.title = pv.path ? previewUrl(pv.path) : '';
}

/* ── wiring ───────────────────────────────────────────────────── */
function wire() {
  $('newBtn').addEventListener('click', () => {
    if (!send({ type: 'new_session' })) toast('bad', 'Not connected', 'Cannot create a session while disconnected.');
  });

  $('sendBtn').addEventListener('click', () => {
    if (state.status === 'working') stopRun(); else sendFromComposer();
  });

  const input = $('input');
  input.addEventListener('input', autogrow);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendFromComposer(); }
  });

  $('thread').addEventListener('scroll', () => { stickBottom = nearBottom(); });

  $('modelBtn').addEventListener('click', e => {
    e.stopPropagation();
    const open = !$('modelMenu').classList.contains('open');
    closeMenus();
    $('modelMenu').classList.toggle('open', open);
    $('modelBtn').setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  $('projBtn').addEventListener('click', e => { e.stopPropagation(); toggleProjMenu(); });

  document.addEventListener('click', e => {
    const inMenu = ['modelMenu', 'modelBtn', 'projMenu', 'projBtn']
      .some(id => $(id).contains(e.target));
    if (!inMenu) closeMenus();
    if (openRowMenu && !openRowMenu.menu.contains(e.target) && !openRowMenu.btn.contains(e.target)) closeRowMenu();
  });

  /* ── keyboard: Esc closes the top thing, Cmd/Ctrl shortcuts ── */
  document.addEventListener('keydown', e => {
    if (e.key === 'Tab') { trapTab(e); return; }
    if (e.key === 'Escape') {
      if (openRowMenu) { closeRowMenu(); return; }
      const top = topOverlay();
      if (top) {
        // v6: Browse is a view INSIDE Settings — Esc steps back to Models
        // first, and only a second Esc leaves the dialog.
        if (top.node === $('settings') && state.setView === 'browse') { exitBrowse(); return; }
        if (top.dismissible) closeOverlay(top.node);
        return;
      }
      if (projMenuOpen()) { closeProjMenu(); $('projBtn').focus({ preventScroll: true }); return; }
      // v9: the problems sheet is a disclosure, not a modal — Esc still closes it.
      if (state.preview.problemsOpen) { toggleProblems(false); $('prevProblems').focus(); return; }
      closeMenus();
      return;
    }
    const mod = e.metaKey || e.ctrlKey;
    if (!mod || e.altKey) return;
    const key = (e.key || '').toLowerCase();
    if (key === 'n') {
      e.preventDefault();
      if (state.onboarding) return;
      if (!send({ type: 'new_session' })) toast('bad', 'Not connected', 'Cannot create a session while disconnected.');
    } else if (key === ',') {
      e.preventDefault();
      if (state.onboarding) return;
      if (settingsOpen()) closeSettings(); else openSettings();
    } else if (key === 'b') {
      e.preventDefault();
      toggleCtx();
    } else if (key === 'p') {
      // Only claim the shortcut when there is a switcher to open — otherwise
      // the browser keeps its own ⌘P.
      if (!hasProjects() || state.onboarding || topOverlay()) return;
      e.preventDefault();
      if (projMenuOpen()) { closeProjMenu(); $('projBtn').focus({ preventScroll: true }); }
      else toggleProjMenu(true);
    }
  });

  /* ── sidebar tabs ── */
  $('tabSessions').addEventListener('click', () => switchSide('sessions'));
  $('tabFiles').addEventListener('click', () => switchSide('files'));
  [['tabSessions', 'sessions'], ['tabFiles', 'files']].forEach(([id]) => {
    $(id).addEventListener('keydown', e => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const other = id === 'tabSessions' ? 'tabFiles' : 'tabSessions';
      if ($(other).hidden) return;
      switchSide(other === 'tabFiles' ? 'files' : 'sessions');
      $(other).focus();
    });
  });
  $('treeRefresh').addEventListener('click', loadTreeRoot);

  /* ── settings ── */
  $('settingsBtn').addEventListener('click', () => openSettings());
  $('setClose').addEventListener('click', closeSettings);
  $('setDone').addEventListener('click', closeSettings);
  $('setBack').addEventListener('click', exitBrowse);
  $('settings').addEventListener('mousedown', e => { if (e.target === $('settings')) closeSettings(); });
  $('setTabProviders').addEventListener('click', () => setSettingsTab('providers'));
  $('setTabRouting').addEventListener('click', () => setSettingsTab('routing'));
  $('setTabBehavior').addEventListener('click', () => setSettingsTab('behavior'));

  /* ── Browse models (inner view of Settings) ── */
  $('catTabOpenrouter').addEventListener('click', () => catalogTab('openrouter'));
  $('catTabOllama').addEventListener('click', () => catalogTab('ollama'));
  [['catTabOpenrouter', 'catTabOllama'], ['catTabOllama', 'catTabOpenrouter']].forEach(([id, other]) => {
    $(id).addEventListener('keydown', e => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      catalogTab(other === 'catTabOllama' ? 'ollama' : 'openrouter');
      $(other).focus();
    });
  });
  /* Debounced: 400+ rows must not be re-filtered on every keystroke. */
  $('catSearch').addEventListener('input', () => {
    const v = $('catSearch').value;
    clearTimeout(state.catalog.queryTimer);
    state.catalog.queryTimer = setTimeout(() => {
      if (state.catalog.query === v) return;
      state.catalog.query = v;
      renderSettings();
      $('setPane').scrollTop = 0;
    }, CAT_DEBOUNCE);
  });
  $('catSearch').addEventListener('keydown', e => {
    // a search field swallows Esc in some browsers — keep the overlay contract.
    // With text in it Esc clears the search; empty, it bubbles out to the
    // document handler, which steps back to the Models tab.
    if (e.key === 'Escape' && $('catSearch').value) {
      e.preventDefault(); e.stopPropagation();
      clearCatalogQuery();
      renderSettings();
    }
  });

  /* ── add project ── */
  $('addProjClose').addEventListener('click', closeAddProject);
  $('addProjCancel').addEventListener('click', closeAddProject);
  $('addProjGo').addEventListener('click', submitAddProject);
  $('addProj').addEventListener('mousedown', e => { if (e.target === $('addProj')) closeAddProject(); });

  /* ── file viewer ── */
  $('viewClose').addEventListener('click', () => closeOverlay($('viewer')));
  $('viewer').addEventListener('mousedown', e => { if (e.target === $('viewer')) closeOverlay($('viewer')); });

  /* ── onboarding ── */
  $('onbBack').addEventListener('click', () => onbStep(state.onboarding ? state.onboarding.step - 1 : 0));
  $('onbNext').addEventListener('click', onbNext);
  $('onbSkip').addEventListener('click', () => {
    const mock = state.models.find(m => m.provider === 'mock');
    if (state.onboarding) state.onboarding.model = mock ? mock.id : defaultModelGuess();
    onbStep(2);
  });

  $('approvalBtn').addEventListener('click', () => {
    const next = state.config.approvalMode === 'ask' ? 'auto' : 'ask';
    state.config.approvalMode = next;
    renderApproval();
    if (!send({ type: 'set_config', patch: { approvalMode: next } }))
      toast('bad', 'Not connected', 'Approval mode will not stick until the server is back.');
  });

  $('ctxBtn').addEventListener('click', toggleCtx);

  /* ── preview (v8) ── */
  $('previewBtn').addEventListener('click', () => setPreview(!state.preview.on));
  $('prevReload').addEventListener('click', reloadPreview);
  $('prevOpen').addEventListener('click', () => {
    if (!state.preview.path) return;
    // Open on the isolated preview origin when there is one: a tab on the main
    // port is same-origin with the studio, so a page there could clear hs-* keys.
    // Falls back to /api/preview/* only when no separate listener came up.
    window.open(previewUrl(state.preview.path), '_blank', 'noopener');
  });
  $('prevPath').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); setPreviewPath($('prevPath').value); }
    if (e.key === 'Escape') { e.stopPropagation(); $('prevPath').value = state.preview.path; $('prevPath').blur(); }
  });
  $('prevPath').addEventListener('change', () => setPreviewPath($('prevPath').value));
  $('prevFrame').addEventListener('load', () => {
    state.preview.loading = false;
    helloPreview();     // v9: tell the shim which origin to report to
  });

  /* ── v9: problems + the newer-page offer ── */
  $('prevProblems').addEventListener('click', () => toggleProblems());
  $('prevProbsClose').addEventListener('click', () => { toggleProblems(false); $('prevProblems').focus(); });
  $('prevProbsClear').addEventListener('click', () => { clearProblems(); announce('Problems cleared.'); });
  $('prevProbsSend').addEventListener('click', sendProblemsToAgent);
  $('prevProbs').addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    toggleProblems(false);
    $('prevProblems').focus();
  });
  $('prevSuggestGo').addEventListener('click', acceptSuggestion);
  $('prevSuggestNo').addEventListener('click', () => dismissSuggestion(false));

  /* The injected shim posts here. Only the frame we put on screen, only from
     the origin we chose, and only the shape we defined — everything else is
     somebody else's message and is ignored. */
  window.addEventListener('message', e => {
    const data = e.data;
    if (!data || typeof data !== 'object' || data.__harnessStudio !== 'problems') return;
    const want = state.preview.origin || location.origin;
    if (e.origin !== want) return;
    // v10 — a check run carries the id we minted; it belongs to its own frame
    // and never touches the problems sheet of the page on screen.
    const id = String(data.checkId || '');
    if (id) {
      const run = checkRuns.get(id);
      if (!run || !run.frame || e.source !== run.frame.contentWindow) return;
      // v11 — the resilience pass posts once more before it is final: "loaded,
      // still 0x0, reveal me". That is the only non-final post we act on.
      if (!data.final && run.onProbe) run.onProbe(data);
      if (data.final) run.finish(reportFromProbe(data));
      return;
    }
    const frame = $('prevFrame');
    if (!frame || e.source !== frame.contentWindow) return;
    onPreviewProblems(data);
  });

  $('retryBtn').addEventListener('click', () => { backoff = 500; connect(); });
}
function toggleCtx() {
  const hidden = $('app').classList.toggle('ctx-hidden');
  $('ctxBtn').setAttribute('aria-pressed', hidden ? 'false' : 'true');
}
/* The hint line ships with ⌘ glyphs; swap them on non-Apple keyboards. */
function paintShortcutHints() {
  if (isMac) return;
  const map = { 'k-new': 'Ctrl+N', 'k-proj': 'Ctrl+P', 'k-set': 'Ctrl+,', 'k-ctx': 'Ctrl+B' };
  Object.keys(map).forEach(cls => {
    document.querySelectorAll('.' + cls).forEach(n => { n.textContent = map[cls]; });
  });
}

/* ── boot ─────────────────────────────────────────────────────── */
paintIcons();
initTheme();
wire();
paintShortcutHints();
renderApproval();
renderUsage();
renderFiles();
renderCodeChanges();
renderChip();
renderModelMenu();
renderSessions();
renderProjects();
paintPreview();
showEmptyThread();
connect();

/* exposed for smoke/manual testing: window.__hs.handleFrame({...}) */
window.__hs = { handleFrame, state, markdown, openSettings, openOnboarding, openViewer, switchSide,
                deployment: {
                  project: () => { const p = activeProjectObj(); return p ? { id: p.id, name: p.name } : null; },
                  busy: () => state.status === 'working',
                  open: onClose => openOverlay($('deployment'), { onClose }),
                  close: () => closeOverlay($('deployment')),
                  request: async (path, options = {}) => {
                    if (!/^\/api\/(?:projects\/[^/]+\/deployment(?:\/|$)|deployments\/vercel(?:\/|$))/.test(path)) throw new Error('Invalid deployment request.');
                    const response = await fetch(path, { ...options, headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json', 'content-type': 'application/json' }, signal: AbortSignal.timeout(30000), redirect: 'error' });
                    const data = await response.json().catch(() => ({}));
                    if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error.slice(0, 300) : 'The deployment request failed.');
                    return data;
                  }
                },
                openAddProject, toggleProjMenu, openBrowse, exitBrowse, loadCatalog, normModel,
                pullModel, renderSettings, setLocalOptions, localOptions,
                /* v8 */
                setPreview, setPreviewPath, reloadPreview, previewUrl, loadPreviewEntry,
                registerFile, setApprovalScope,
                /* v9 */
                previewApiUrl, adoptPreviewOrigin, onPreviewProblems, clearProblems,
                toggleProblems, sendProblemsToAgent, previewOnWrite, paintPreview,
                /* v10 */
                runPageCheck, checkUrl, reportFromProbe, auditProblems, checkRuns,
                /* v6 kept the old name working: Browse is now a Settings view */
                openCatalog: openBrowse };

})();
