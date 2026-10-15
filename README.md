# VibeCoderPro

![VibeCoderPro web workspace](docs/images/web-workspace.png)

[![License: MIT](https://img.shields.io/badge/License-MIT-black.svg)](LICENSE)

VibeCoderPro is an open-source coding agent with streaming chat, project tools,
and a live page preview. Review each proposed edit before it lands.

## What you can do

- Chat with an agent that reads, searches, and edits project files.
- Review diffs and approve or reject proposed changes.
- Preview pages, manage sessions, and recover edits.
- Connect OpenRouter, an OpenAI-compatible gateway, or use local and Ollama Cloud models.
- Set deployment preferences and review Vercel preview uploads. [Plan and setup](docs/DEPLOYMENT-WORKFLOWS.md).

## Platforms

- **Local web workspace and CLI:** macOS, Windows, and Linux.
- **Desktop downloads:** Windows x64 candidates. The x64 installer and
  portable ZIP are unsigned and include checksums.
  [Downloads](https://github.com/srivatsam/vibecoderpro/releases) ·
  [Build and signing guide](desktop/SIGNING.md). Downloads remain in draft until publication.
  Community Mac source builds are available; no community Mac download is published.
- **Paid Mac app:** maintained separately; this repository has no Mac installers
  or signing credentials.
- **iOS and Android:** no official mobile app is currently available. See
  [mobile status](docs/MOBILE.md).

## Quickstart

Install [Node.js 22.13 or newer](https://nodejs.org/), then run:

```sh
git clone https://github.com/srivatsam/vibecoderpro.git
cd vibecoderpro
npm ci
npm start
```

Open [http://127.0.0.1:4180](http://127.0.0.1:4180). Choose a project and model.
Click **Connect OpenRouter**, paste your key, and save. The app verifies the key
and selects an available coding model. OpenRouter bills model usage separately.
You can also use Ollama locally or in the cloud.

To connect another AI service, open **Settings → Providers → Connect your AI**.
Enter an OpenAI-compatible API endpoint, its model ID, and an API key. Self-hosted
Portkey and LiteLLM endpoints are supported. The key is held by the local backend
(or desktop secure storage when available); usage is billed by the provider
directly. Model availability depends on the endpoint. Consumer ChatGPT and Claude
subscriptions may not include API access. See [Bring your own AI](docs/BYO-AI.md).

See the [usage guide](docs/usage.md) for setup, privacy, API routes, and details.
The hosted commercial service is maintained separately.

File tools stay within the selected project, and edits ask for approval by
default. Approved shell commands use your operating-system permissions; they
are not an OS sandbox.

## Contribute

Run `npm test` before a pull request; paid model access is not needed. See
[contributing](CONTRIBUTING.md) and the [security policy](SECURITY.md).

## License

VibeCoderPro is released under the [MIT License](LICENSE).
