# Build to preview

The deployment workflow is shared MIT code used by the community app, local
web workspace, and paid Mac app. Platform accounts and bills belong to the
user. The software license is independent of hosting and database usage.

## Delivery plan

1. **Project settings and readiness — implemented.** Save a hosting target,
   optional Supabase backend, framework, app root, build/output settings, and
   environment-variable names per project. Inspect bounded package metadata
   and `.env.example` names. Feed only public preferences into the coding
   agent, captured from the session's own project at turn start.
2. **Vercel previews — implemented, awaiting a live customer-account test.**
   Connect a user-owned access token, choose an existing project, review the
   actual upload, explicitly confirm, and track the preview URL and status.
   This version uses the [Vercel deployment API](https://vercel.com/docs/rest-api/deployments/create-a-new-deployment).
3. **Easier account connections and deployment recovery — next.** Register
   provider OAuth integrations, add account/team selection, show sanitized build
   diagnostics, and offer reviewable configuration fixes. Keep tokens out of
   project files and model context. Never embed an OAuth client secret in a
   desktop bundle.
4. **Railway automation and Supabase connections — next.** Railway hosting and
   Supabase references currently guide the AI and link to the provider
   dashboards. Add narrowly scoped account connections before service creation,
   environment changes, or database actions. Use the official
   [Railway API](https://docs.railway.com/integrations/api) and
   [Supabase integration flow](https://supabase.com/docs/guides/integrations/build-a-supabase-oauth-integration).
5. **Production publishing — later.** Add a separate reviewed production action,
   with its target, environment, expected changes and possible charges shown.
   Keep preview deployment and production promotion distinct.

**Summary:** the first milestone is a reviewed Vercel preview workflow with
portable project settings. Railway/Supabase automation and OAuth are subsequent
milestones; they are not represented as connected services in this version.

## Use the first milestone

Open a project and click **Deploy** in the top bar. Choose Vercel, connect an
access token with the needed project/deployment permissions, and select an
existing Vercel project. An optional team ID scopes requests to that team.
Set the framework and build settings, or keep the existing Vercel settings.
For a subfolder app, the local root and existing Vercel root must match;
files retain that root prefix. Dependencies outside that root are not included.

Set secret environment **values in Vercel's Preview environment**. The IDE
stores names only in project settings. Readiness checks do not verify remote
environment values; the user confirms that setup before deploying. Build code
can access those remote values, so review scripts and use appropriately scoped
preview credentials. A preview build can still contact external services.

Click **Review preview upload**, inspect the included paths and warnings, and
select files to read the exact saved upload snapshot. Confirm source inspection
before clicking **Deploy preview**. Desktop builds additionally show
an operating-system confirmation using authoritative review metadata. Changes
to source, profile, project root, or connection require a new review. A review
expires after five minutes and is consumed before the deployment request;
repeated clicks cannot reuse it. No automatic retry creates cloud deployments.

## Credentials and upload boundary

- Desktop credentials use Electron OS-backed encryption. Plaintext test storage
  is refused. Web/CLI credentials use owner-only local application state; keep
  a customized data directory outside project source. Disconnect removes the
  local credential copy; revoke the token in Vercel to invalidate it remotely.
- The AI sees hosting/framework/backend preferences and environment names,
  never deployment credentials or free-form build commands. Deployment is not
  exposed as an autonomous agent tool.
- Upload review excludes hidden files, environment files, dependencies, build
  output, credential/key/certificate paths, and ignored paths. It scans included
  bytes for credential/private-key patterns, generic token/password literals,
  database credentials, and private JWTs. This is a safeguard, not a
  guarantee that source contains no secrets; inspect the upload list and code.
- Symlinks and unsupported ignore syntax are refused. Basic nested ignore
  patterns are supported; negation rules do not re-include excluded files.
- Starter-project bounds: 500 files, 8 MiB total, 2 MiB per file. Larger projects
  should use their platform's normal deployment tools until streaming uploads
  are added. Unsupported source/asset extensions are excluded and counted.
- Vercel configuration containing environment values, production targets,
  scheduled jobs, or legacy custom builds is refused in this initial workflow.
  Production deployment and new cloud resources are not offered.
- Provider errors are sanitized. API origins are fixed and authenticated
  requests do not follow redirects. Platform keys never enter the software
  licensing service or a shared VibeCoderPro cloud account.

## Validation

Run `npm test`, `npm run verify:release`, and `npm run export:core`.
Tests use a fake provider and local HTTP server; they create no live cloud
resources. They cover profile persistence, secret and ignore exclusions,
symlink/size guards, changed snapshot rejection, project/credential binding,
native confirmation, duplicate requests, cancellation, and preview-only payloads.

A real token/account smoke test is still required before advertising the flow
as production-validated. Project creation, OAuth, streamed build logs, automatic
database migrations, and direct Railway/Supabase account actions are not part
of this milestone.
