# Contributing to VibeCoderPro

Thanks for helping improve VibeCoderPro. Small, focused contributions are welcome.

## Run locally

Use Node.js 22 or newer and npm. Fork the repository, clone your fork, then run:

```sh
cd vibecoderpro
npm ci
npm start
```

Open `http://127.0.0.1:4180`. The offline mock model lets you try the app without
an external provider account. To work on a different project:

```sh
npm start /absolute/path/to/project
```

For the desktop app, run `npm run desktop`. Windows packaging instructions
are in [desktop/README.md](desktop/README.md).

## Before opening a pull request

1. Check existing issues and pull requests. For a large change, open an issue
   describing the problem and proposed behavior first.
2. Create a branch in your fork and keep the change focused.
3. Run `npm test`. The suite uses temporary workspaces and mock or stub providers;
   it does not need paid model access. CI also runs on Node.js 22 and 24.
4. Explain what changed and how you checked it. Include screenshots for UI changes
   and update documentation when setup or behavior changes.

Use the existing JavaScript style and avoid dependencies unless they solve a
clear need. Add regression coverage for behavior changes, especially approval,
file access, provider streaming, and session persistence.

## Keep local data private

Never commit provider credentials, signing certificates, `.env` files,
`config.json`, session data, or diagnostics containing private project content.
Use dummy values in examples and tests. Redact private paths and transcripts
before attaching logs to an issue.

File tools are restricted to the selected workspace, but approved shell commands
run with your operating-system permissions. Use a disposable project when trying
unfamiliar agent tasks.

## Reporting problems

Use [GitHub issues](https://github.com/srivatsam/vibecoderpro/issues) for bugs and
feature requests. Include your operating system, app and Node.js versions,
reproduction steps, expected behavior, and relevant redacted logs.

For vulnerabilities, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## License

Contributions are provided under the repository's [MIT license](LICENSE).
