# Security policy

## Supported versions

Security fixes target the latest released version. Update before reporting an issue.

## Report a vulnerability privately

Use [GitHub's private vulnerability reporting form](https://github.com/srivatsam/vibecoderpro/security/advisories/new).
Do not include vulnerability details or credentials in a public issue or pull request.

Include the affected version, operating system, reproduction steps, expected and
actual behavior, and potential impact. A minimal example using dummy credentials
or a disposable workspace is helpful. Never attach real provider keys, signing
credentials, private source files, or full session transcripts.

The maintainer will review the report and coordinate any fix and disclosure through
the private advisory. There is no guaranteed response time or bug bounty program.

## Runtime boundaries

- VibeCoderPro is a local application and binds to loopback by default.
  Do not expose its server directly to the internet.
- File tools enforce workspace boundaries. Approved shell commands run with
  the host user's permissions and are not an operating-system sandbox.
- Project previews use a separate local origin. Keep sensitive files outside
  preview assets even though common credential and state files are excluded.
- Model providers receive the content sent in a model request. Use the offline
  mock or a local model when external processing is unsuitable for your project.

See the [README](README.md) for approval behavior, credential storage, and recovery limits.
