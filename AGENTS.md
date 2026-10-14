# Community repository rules

- This repo is the MIT upstream for VibeCoderPro's engine, CLI, local UI, and community desktop builds.
- Community Mac build/signing instructions are allowed; paid Mac source and release artifacts remain private.
- Engine, tools, providers, protocol, file safety, session, and recovery improvements belong here first.
- Do not add paid checkout, customer accounts, license enforcement, signing credentials, proprietary features, or commercial Mac release artifacts here.
- Preserve MIT notices in every runtime export and derivative distribution.
- Keep `CORE.contract.json` accurate. Compatible additions bump a minor version; breaking exported interfaces require a major contract/version change and a documented migration.
- Run `npm test`, `npm run verify:release`, and `npm run export:core` for changes that affect the runtime export.
- Never copy changes from a private commercial repo automatically. Propose an explicit public-source change and review it first.
- Never ask customers of a managed product for provider API keys. Self-host operator configuration remains optional; the offline mock must always work without keys.
- No browser use unless the owner authorizes it. Keep progress reports short and actionable.
