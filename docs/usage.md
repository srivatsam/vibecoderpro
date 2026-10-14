# VibeCoderPro usage and feature guide

[MIT License](../LICENSE)

An open-source coding agent you actually watch work. Chat on the left, tool cards
and diffs in the thread, approve or reject every file write before it lands.
Bring your own models — OpenRouter, a local Ollama, or the built-in offline mock.

## Platforms and editions

This repository contains the MIT-licensed agent engine, CLI, local browser workspace,
and native Windows community app. The CLI and local web workspace run on macOS,
Windows, and Linux. The paid Mac product and hosted commercial service are
maintained separately; no commercial Mac installers or signing credentials are
distributed from this repository. There is no official iOS or Android app yet;
see [mobile status](MOBILE.md).

Windows development: `npm run desktop`. Package the community Windows app with
`npm run desktop:win` on Windows. See [Windows desktop instructions](../desktop/README.md).

## Quickstart

Install [Node.js](https://nodejs.org/) 22.13 or newer, then run from source:

```bash
git clone https://github.com/srivatsam/vibecoderpro.git
cd vibecoderpro
npm ci
npm start
```

Open **http://127.0.0.1:4180**. First run walks you through three screens:

1. **Pick a folder** — browse your home directory and choose the project the agent
   works in. File tools stay inside it; approved shell commands run with your host permissions.
2. **Connect a model** — paste an OpenRouter key (tested live, stored on your
   machine) or let it find your local Ollama. Skip it entirely and you start on
   the free offline mock model.
3. **Choose a default model** — done.

Everything you set there is editable later from the settings gear. No config
files to hand-edit, no environment variables to export.

Working on the repo itself:

```bash
npm ci
npm start                 # open the local workspace
npm start ~/code/my-app   # open a chosen project folder
npm test                  # run the full test suite; no paid model account needed
```

## What it does

- **Streaming chat** with a real tool loop: read files, list dirs, grep, write files, run shell commands, and check a page it just built in a live browser.
- **Approval gates.** In `ask` mode every file write or targeted edit shows a line diff. Shell commands always ask for approval, including in auto mode. Flip to auto-approve for file edits when you trust it, or hit **Approve all in this turn** on any card to wave through the rest of that one task and go back to asking when it ends.
- **Preview.** A toggle in the top bar splits the thread and serves the project you are building on its own local origin — it opens the `index.html` you built most recently and reloads itself whenever the agent writes a file into that folder. Because the preview has its own port, the app you are building gets its own `localStorage` and cookies: it can call `localStorage.clear()` all it likes without touching your theme, your model or another project's data.
- **A verification loop.** The previewed page reports its own errors — uncaught exceptions, rejected promises, `console.error`, and scripts or images that failed to load — straight into the preview bar as a problems count. Open the list, hit **Send to the agent**, and they land in the composer as a ready-to-send fix request. No shim is ever written to your files; it only exists in the response.
- **The agent checks its own work.** After it writes a page, the agent calls `check_page` on it, and the page is loaded and inspected in your real browser. That catches what a stack trace cannot: a `<canvas>` sitting at 0×0 inside a 1280×669 container draws nothing at all while throwing no error and looking perfect in a screenshot. See [Checking the page](#checking-the-page).
- **And it checks the page nobody looked at.** If that comes back clean, the same page is loaded a second time with **no layout at all** and then revealed at 1280×800 — what a background tab, a collapsed panel or a lazily-shown route does to an app while it boots. An element that measured its container before layout and never recovered is caught there, along with the `InvalidStateError` its own `resize()` threw. See [The page that only breaks when nobody is looking](#the-page-that-only-breaks-when-nobody-is-looking).
- **A record of every edit.** "Files touched" lists what actually changed, with line counts, in both approval modes.
- **File tools restricted to one folder.** Path traversal and symlinks that point outside the project are rejected. Shell commands have host-machine access; they are not an OS sandbox.
- **Undo file edits.** Each successful file edit gets a private recovery checkpoint and an **Undo this edit** button. Undo refuses if the file has changed since that edit. Shell changes are not checkpointed.
- **Safer edits.** Paginated reads include a content hash. `edit_file` changes one exact match; approval hashes refuse stale writes. Existing file permissions are preserved.
- **Multiple projects.** Add as many folders as you like and switch between them from the project switcher in the sidebar. Each project keeps its own sessions and its own file tree, and a session that is mid-turn keeps writing into its own project even if you switch away.
- **File explorer** with a read-only viewer, next to the session list.
- **Sessions** persist, rename, and delete — reload one and the full transcript comes back.
- **Automatic fallback** when a model rate-limits.
- **Honest model list.** One list feeds the chat picker and Settings. Ollama's
  `:cloud` models are labelled cloud, not local, and a model you can't run right
  now says why instead of disappearing.
- **Live model discovery.** Browse OpenRouter's full public catalog (hundreds of
  tool-capable models, prices and free tiers included) without a key, and the
  Ollama library split into what you have, what runs on Ollama Cloud (one click,
  no download), and what you'd download to this machine.
- **Light + dark themes.**

## Your API key

In the free web workspace and community desktop app, choose **Connect OpenRouter**
(or Settings → Providers), paste your OpenRouter API key, and save. A successful
verification selects an available OpenRouter coding model. Invalid keys leave the
previous connection unchanged. OpenRouter bills usage separately; a free app does
not include model credits. You can change or remove the key in Settings → Providers.

Community desktop builds encrypt the key through the operating system secure
storage (macOS Keychain, Windows DPAPI, or the Linux secret store). If secure
storage is unavailable, saving fails instead of writing a plaintext key. The
local web/command-line app keeps it in its local mode-`600` config file. It is used only to call OpenRouter and
is **never returned to the browser**:
the UI only ever sees `openrouterKeySet` and the last four characters, so a shared
screen does not reveal the saved key. Remove it any time from
Settings → Providers.

## Cloud, local, and the difference

Ollama runs two kinds of model and VibeCoderPro never blurs them:

- **Run on Ollama Cloud** — a `:cloud` model. The weights stay on Ollama's
  servers; your machine keeps a few hundred bytes of manifest. Adding one is
  instant and costs no disk, so Settings → Models → Browse always offers these.
- **Download to this machine** — an ordinary pull. A few GB, runs offline
  afterwards. This section is opt-in behind **Show local model options** under
  Settings → Providers (off by default), so if you only use cloud models you
  never meet a download button or a disk-space warning.

Search in Browse spans whatever is on screen. If a match only exists in the
hidden download section, it says so and offers the switch — it never claims a
model doesn't exist when it does.

## Automatic fallback

Rate limits shouldn't end your session. Every request starts with the model you
picked, then walks the fallback chain from Settings → Models:

```json
{
  "projects": [
    { "id": "p_1a2b3c4d5e", "name": "my-app", "path": "/absolute/path/to/your/project", "addedAt": 1730000000000 }
  ],
  "activeProject": "p_1a2b3c4d5e",
  "fallbackChain": [
    "openrouter/deepseek/deepseek-chat",
    "openrouter/qwen/qwen3-coder"
  ],
  "approvalMode": "ask",
  "onboarded": true
}
```

An older `config.json` with a single `"workspace"` string is migrated to
`projects` automatically on the next start — your existing sessions come with it.
Local Ollama models enter the fallback chain only after Ollama reports their
exact installed tag; stale or missing local model ids are skipped.

If a model returns a 429 (or an `insufficient_quota` / `rate_limit_exceeded`
error), VibeCoderPro benches it for 60 seconds, replays the **same** messages
against the next model in the chain, and shows you a toast saying what switched
and why. Providers that are unreachable (no key, Ollama not running) are skipped
before the request is made. The mock model is an explicit demo option. It is not in the default fallback chain; add it yourself only when deterministic demo behavior is wanted.

## Advanced: environment variables

You never need these — the UI covers all of it — but they still work and take
precedence, which is handy for CI, shared boxes, and secret managers.

| Variable | Default | Purpose |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | _(unset)_ | Overrides the key saved in the UI. When set, the UI shows the key as env-managed. |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Local Ollama. Installed models are listed automatically, split into local and cloud; if it's not running, the chain says so instead of hiding them. |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | Point OpenRouter calls at a proxy or a stub (the smoke test uses this to stay offline). |
| `HARNESS_MAX_OUTPUT_TOKENS` | `4096` | Caps each model response to control OpenRouter credit reservations. Values are limited to 256–16384. |
| `OLLAMA_LIBRARY_URL` | `https://ollama.com/search?c=tools` | Where the "available to install" list is read from. |
| `PORT` | `4180` | HTTP + WebSocket port. |
| `PREVIEW_PORT` | `PORT + 1` | Second listener that serves the preview on its own origin. If the port is taken, any free port is used and the UI is told which. |
| `HOST` | `127.0.0.1` | Bind address. |
| `HARNESS_CONFIG_PATH` | `<project>/config.json` | Where settings are stored. |
| `HARNESS_AUTH_TOKEN` | _(random per launch)_ | Optional server-side token for deliberate CLI clients. Browser clients connect automatically; never put this token in project files. |
| `PROVIDER_FIRST_TOKEN_TIMEOUT_MS` | `15000` | Maximum wait for meaningful model output to begin. |
| `PROVIDER_ERROR_BODY_TIMEOUT_MS` | `2000` | Deadline for reading a provider error response. |
| `PROVIDER_FINISH_GRACE_MS` | `250` | Brief wait for final usage metadata after a model finishes. |
| `PROVIDER_IDLE_TIMEOUT_MS` | `30000` | Maximum gap between meaningful streaming updates. |
| `HARNESS_DATA_DIR` | `<project>/.data` | Where sessions are stored. |

Run from a checkout and state lives beside the code; installed through `npx` or
`npm i -g`, it lives in `~/.vibecoderpro/` instead.
Existing installations keep using `~/.harness-studio/` when that directory already
exists. The legacy `harness-studio` command and `HARNESS_*` environment variables
remain supported.

## HTTP API

| Endpoint | Returns |
| --- | --- |
| `GET /api/version` | `{version}` |
| `GET /api/models` | `{models: [...]}` — every usable model **plus** every id in your fallback chain (see below) |
| `GET /api/models/catalog?provider=` | `{provider, ok, models, detail}` — the full browsable list for `openrouter` or `ollama` (Ollama adds `installed` + `library`) |
| `POST /api/ollama/pull` | `{model}` in, streaming progress out — installs a model from the Ollama library |
| `GET /api/browse?path=` | `{path, parent, dirs}` — folders only, jailed to your home directory |
| `GET /api/tree?path=&projectId=` | `{entries: [{name, path, type, size}]}` — one level of a project (default: the active one) |
| `GET /api/file?path=&projectId=` | `{path, content, truncated}` — 200KB cap, binaries return `{binary: true}` |
| `GET /api/preview-entry?projectId=` | `{ok, path, candidates, root}` — every `index.html` in the project (searched three levels deep) ranked newest first, shallowest as the tie-break; `path: null` when there is none |
| `GET /api/preview/*` | The project's files over HTTP, with real content types. Directories resolve to their `index.html`, nothing is cached, and `../`, absolute paths and symlinks pointing outside the project are refused. Legacy main-port links redirect to the isolated preview origin. |
| `GET /api/health` | `{ok, workspace, activeProject, previewOrigin, previewPort}` |

### The preview's own origin

The pane itself points at a **second listener** on `PREVIEW_PORT` (`PORT + 1` by
default, `127.0.0.1` only). Same files, same jail, same content types — but a
different origin, so the app you are building cannot read the studio's storage,
clear its settings, or call the local API as same-origin. The port is announced
in the `config` frame as `previewOrigin` / `previewPort`; the client never
guesses it, and disables preview if the isolated listener could not start.

Two things ride along with that origin:

- **CORS for GET, for the studio only.** The pane `fetch`es a page before it
  shows it, so a missing path renders as an empty state instead of a JSON blob
  in an iframe. Only a loopback origin on the studio's own port gets the grant.
- **An error-capture shim** injected into HTML responses — and *only* HTML
  responses — as the first `<script>` in `<head>`, on a single line so the line
  numbers a page reports about itself stay true. It forwards `window.onerror`,
  `unhandledrejection`, `console.error` and — from a capture-phase listener, the
  only place they show up — subresource loads that 404'd, to the studio with
  `postMessage` targeted at the studio's exact origin. Your files are never
  modified: strip that one script tag from the response and you have the bytes
  on disk.

Everything live — chat, tools, approvals, settings — runs over the WebSocket at `/ws`.
The studio bootstraps a launch token through same-origin `GET /api/auth` and sends it
with API requests and the WebSocket handshake. Host and Origin are checked; preview
pages cannot bootstrap the token or connect to the control socket. CLI clients must
supply `Authorization: Bearer <HARNESS_AUTH_TOKEN>` using a token configured server-side.
Only health/version metadata and preview redirects are public API routes.

Preview excludes hidden paths, application state, `config.json`, credential files,
and private-key extensions, including symlink aliases. Keep other sensitive files
outside publicly previewed project assets. Generated HTML is never served on the
studio origin, even when the preview listener fails.

Model requests budget history against the selected model's advertised context size
(or a conservative default). Older complete turns are replaced with brief excerpts;
the stored transcript remains intact. Oversized current tasks produce a clear error.
A turn that reaches 20 tool-loop steps reports that it is incomplete and can be
continued with another message. Failed or unfinished streams are not accepted as
completed answers.

### Checking the page

`check_page {path, waitMs?}` is a tool like any other, except that it runs in
your browser. There is no headless browser here — the dependencies are `express`
and `ws` — so the one browser on the machine, the one already rendering the
preview, is the test harness. The server sends
`{type:"page_check", checkId, path, waitMs, projectId}`; the client loads that
page off-screen on the preview origin at a real 1280×800, lets it run, and
answers `{type:"page_check_result", checkId, report}`.

What comes back is what breaks silently in practice:

| | |
|---|---|
| `consoleErrors`, `pageErrors`, `rejections` | the same collectors the problems panel uses |
| `failedResources` | from the page's capture-phase listener **and** the preview server's own 404 log for that `checkId`, so a miss the browser never surfaced still shows up |
| `zeroSized` | `canvas`, `img`, `svg`, `video` that measure 0 — plus a `canvas` laid out at full size whose *drawing buffer* is 0×0, which measures perfectly and paints nothing. Each one is reported with its parent's size, because "canvas 0×0 inside a 1280×669 parent" is the sentence that turns a mystery into a fix |
| `emptyContainers` | id'd containers that rendered nothing. Informational, never counted as a problem: an empty list is normal on a fresh app |
| `counts`, `title`, `url` | elements, scripts, stylesheets, viewport, whether the body drew any text |

Anything inside a `display:none`, `visibility:hidden` or `[hidden]` ancestor is
excluded, and a frame with no layout is reported as unmeasured rather than as a
page full of broken elements. A closed menu is not a bug, and a panel that cries
wolf is one you stop reading.

**With no browser attached** — a closed tab, a scripted session — the check does
not hang the agent. It answers at once with *"No browser is connected… Open
VibeCoderPro in a browser to enable page checks"*, and a browser that hears the
request but never replies is given up on at `waitMs + 8s`.

### The page that only breaks when nobody is looking

A check at 1280×800 asks *does this page work?* It cannot ask the other question:
*does this page work when it loads with no layout at all?* A background tab, a
collapsed accordion, a hidden panel and a route revealed later all hand a page a
0×0 viewport while it boots. An app that measures its container once, at load,
wires itself to nothing — and stays that way after the layout finally arrives.

So when the sized pass comes back clean, `check_page` loads the same page a
second time in a frame with **no layout**, waits the same `waitMs`, reveals it at
1280×800, dispatches a `resize`, gives it ~400ms to settle, and measures again.
Anything still 0×0, and anything thrown during the reveal, is reported as
`lateLayout` / `revealErrors`:

```
Breaks when the page loads without layout (2) — the page was loaded in a
zero-size frame, then revealed at 1280x800:
- <canvas id="mainCanvas"> stays 0x0 after being revealed at 1280x800 inside
  <div id="canvas-container"> which is 1280x669 — it measured its container
  before layout and never recovered.
- Thrown while the page was being revealed at 1280x800: Uncaught
  InvalidStateError: Failed to execute 'drawImage' on
  'CanvasRenderingContext2D': The image argument is a canvas element with a
  width or height of 0. (/sketch/canvas.js:15:17)
Size it on the first resize/requestAnimationFrame after becoming visible, and
guard drawImage against a zero-size source.
```

That `InvalidStateError` is the whole diagnosis: the app's own `resize()` is
throwing, which is *why* it never recovers. Four rules keep the pass honest:

- It runs **only after a clean first pass**. A page that is already broken is
  reported once, not twice under two different names.
- `lateLayout` is kept **separate from `zeroSized`**. One element was never
  sized; the other sized itself against a container that had no layout yet.
  Different cause, different fix.
- Errors are **attributed to the phase** they happened in, and their message is
  carried through — that message is the actionable part.
- Both passes share **one deadline**, the same `waitMs + 8s` a check always had,
  so this never makes a check slower. If there is not enough left, or `waitMs` is
  already at its 5000ms maximum, the pass is skipped and the report says so
  rather than claiming a page survived something it was never put through.

A page that does survive is told so — *"It also survives loading without layout"*
— so the agent stops poking at it.

### Approvals over the socket

A `write_file` result always carries `fileChange: {path, additions, deletions}`,
counted against the file as it was a moment before the write — so the record of
what changed is the same whether you approved each edit or not.

Answering a card is `{type:"approve", sessionId, callId, approved}`. Add
`scope:"turn"` and the server stops asking for the rest of that turn, announcing
it with `{type:"approval_scope", active}` and clearing it when the turn goes idle
or you stop it. Turning auto-approve on while a file-edit card is still waiting resolves it
instead of stranding it; shell approvals remain explicit — the client learns about that through
`{type:"permission_resolved", callId, approved, reason}`. Both states are handed
back on `load_session`, so reloading mid-turn does not lose them.

### One list, no surprises

`/api/models` is the single source of truth: the chat picker and Settings → Models
render the same array, so they can never disagree. Every entry looks like this:

```json
{
  "id": "ollama/qwen2.5-coder:14b",
  "provider": "ollama",
  "name": "qwen2.5-coder:14b",
  "available": true,
  "kind": "local",
  "contextLength": 32768,
  "paramSize": "14.8B",
  "sizeBytes": 9000000000,
  "supportsTools": true,
  "pricing": null,
  "unavailableReason": null
}
```

- `kind` is `hosted` (OpenRouter), `local` (a model actually on your disk),
  `cloud` (an Ollama `:cloud` model — the tokens come from Ollama's servers, not
  your GPU), or `mock`.
- `supportsTools: false` means the model can't drive the agent loop.
- `pricing` is per **million** tokens, filled in from OpenRouter's live catalog
  when it's reachable and `null` when it isn't — entries never disappear because
  a lookup failed.
- Models in your fallback chain are always listed. If one can't run right now it
  arrives with `available: false` and a plain-English `unavailableReason`
  ("needs an OpenRouter key", "Ollama is not running", "not installed — run
  `ollama pull …`") instead of quietly vanishing from the picker.

### Browsing what's actually out there

`/api/models/catalog` is the "browse everything" view behind Settings → Models,
and it shows the **live** offering rather than what you already have configured.

**`?provider=openrouter`** reads OpenRouter's public model list — no key needed,
so the catalog is full before you've connected anything. Only tool-capable models
are kept (an agent has to be able to call tools), and they're sorted coding-first,
then cheapest first. Each row adds `description` (one trimmed line), `free: true`
when both prices are zero, plus the usual `contextLength` and `pricing`.

**`?provider=ollama`** answers in two groups: `installed` (everything your daemon
reports, same as before, still mirrored on `models`) and `library` — what you
could add, scraped from the public ollama.com model search. Every library row
carries `installed: true|false`, its capability chips, a description, and
`cloudCapable` — `true` when the model can run on Ollama Cloud, in which case
`cloudId` is the exact name to pull (`gemma4:cloud`). Roughly half the library is
cloud-capable, and adding one of those writes a ~310-byte manifest instead of
gigabytes, so Browse offers them to everyone. If
ollama.com can't be reached or its markup changes, `source` flips to `"builtin"`
and a short list of known coding models stands in — the browser never comes up
empty because a website was down. `ok` always tracks the local daemon.

Both are cached (10 minutes for OpenRouter, 30 for the Ollama library); add
`&refresh=1` to force a re-fetch. A keyless or unreachable provider answers
`{ok: false, detail: "…"}` with HTTP 200 — never an error page.

### Installing an Ollama model

`POST /api/ollama/pull` with `{"model": "qwen3-coder"}` proxies your local
daemon's pull and streams newline-delimited JSON back as it downloads:

```
{"status":"pulling aa11…","completed":5242880,"total":20971520,"percent":25}
{"done":true}
```

A failure — a name that doesn't exist, a daemon that stopped mid-download —
arrives as `{"error":"…"}` instead of `{"done":true}`. Model names must match
`^[a-z0-9][a-z0-9._:/-]{0,80}$` and are rejected with a 400 before anything is
called; a stopped daemon is a 503 that says so. When a pull finishes, the model
cache is dropped so `/api/models` lists the new model straight away.

The same endpoint adds a **cloud** model: post `{"model": "gemma4:cloud"}` and
the answer ends `{"done":true,"cloud":true}` — nothing was downloaded, only a
manifest was written, so the UI shows a brief "Adding…" instead of a progress
bar. If your Ollama account can't run that model the daemon answers **402** and
its own sentence ("this model requires an Ollama subscription") is passed
straight through, status and all, rather than being flattened into a generic
failure.

## How it's built

Node.js 22.13 or newer, Express, and `ws` power the local server. Native `fetch`
talks to providers, and the frontend is vanilla JS with no build step.
The desktop app also uses Electron and `electron-updater`.

```
server/index.js       http + static + REST + WebSocket at /ws
server/config.js      config.json, and the sanitized config sent to clients
server/agent.js       agent loop, approvals, transcript
server/router.js      fallback chain + rate-limit detection
server/providers.js   openrouter / ollama / mock completions
server/models.js      model catalog, provider truth, connection tests
server/tools.js       tool schemas, execution, path safety, diffs
server/sessions.js    persistence
public/               the UI
```

## Contributing

Bug reports, feature suggestions, documentation improvements, and pull requests
are welcome. Start with [CONTRIBUTING.md](../CONTRIBUTING.md) for setup, tests, and
the contribution workflow. No paid model access is needed to run the test suite.

Report vulnerabilities privately using [SECURITY.md](../SECURITY.md).

## License

MIT © 2026 VibeCoderPro contributors

## App distributions without the demo model

Set `VIBECODERPRO_DISABLE_MOCK=1` in the app host environment to remove the
demo provider from discovery, fallback routing and saved model selection.
Managed desktop hosts can use this without requiring customer provider keys.
With no managed account or local Ollama model connected, the app reports that
AI is unavailable instead of producing demo responses. Community installs and
tests keep the demo provider by default.

## Desktop project trust

Add project opens the native Mac/Windows folder picker directly, followed by a
Trust folder confirmation. Cancel leaves projects unchanged. Desktop hosts
require a path-bound grant issued only after confirmation, including for
folders inside the home directory. Saved projects remain available on restart.

Read, list and search tools stay inside the selected project, including symlink
checks. File edits ask by default; auto mode or an approved turn can permit
edits without another prompt. Terminal commands require approval (which can
cover an approved turn), start in the project, and inherit the app user’s OS
permissions. They are not confined by the file-tool boundary. Cloud models may
receive project excerpts. macOS privacy controls and Windows file permissions
still apply. Trust is not permission to bypass those controls.
