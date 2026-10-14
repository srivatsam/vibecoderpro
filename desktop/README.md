# Community desktop apps

Published community download candidates are Windows x64. Community Mac source
builds are also supported. Both use the MIT engine and local web workspace.
The paid Mac product is maintained separately.

See [Mac builds and Mac/Windows signing](SIGNING.md) for commands, publisher
requirements, and release verification.

## Build from source

Use Node.js 22.13 or newer on a Windows x64 machine:

```powershell
npm ci
npm run desktop
npm run desktop:win
npm run verify:package
```

`npm run desktop:win` creates two unsigned packages in `dist/community/`:

- `VibeCoderPro-Community-<version>-windows-x64-setup.exe` — NSIS installer.
- `VibeCoderPro-Community-<version>-windows-x64-portable.zip` — portable app.

The build deliberately disables certificate auto-discovery and strips signing
variables before packaging. It does not need a personal signing certificate,
private key, or paid certificate authority. `npm run verify:package` checks the
installer, portable archive, unpacked app, and that the PE binaries are unsigned.

## Download and verify

Get the installer or portable ZIP from [GitHub Releases](https://github.com/srivatsam/vibecoderpro/releases).
The first candidate remains a private draft until publication.

The `Community release` workflow has a manual run option for building and
downloading the runtime and Windows artifacts from GitHub Actions. A `v*` tag
runs the same checks and creates one **draft** GitHub release after both the
runtime and Windows jobs pass. Drafts are not public releases until an owner
publishes them.

The Windows release includes `SHA256SUMS.txt`. Compare the listed hash before
running an installer, for example:

```powershell
Get-FileHash .\VibeCoderPro-Community-<version>-windows-x64-setup.exe -Algorithm SHA256
```

These packages are unsigned, so Windows may show an unknown-publisher or
SmartScreen warning. A matching checksum verifies file integrity; it does not
identify the publisher. Community downloads use manual installation; the
unsigned candidate does not advertise an authenticated auto-update feed.
Provider credentials stay in local application data, encrypted with Windows
DPAPI.

The local web workspace and CLI also run on macOS and Linux. See the
[mobile status](../docs/MOBILE.md) for iOS and Android availability.
