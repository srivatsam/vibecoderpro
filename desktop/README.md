# Windows community app

The free Windows app uses the same MIT-licensed engine and UI as the local browser
workspace. It is not the separately distributed commercial Mac app.

## Development

Use Node.js 22 or newer. From the repository root:

```sh
npm ci
npm run desktop
```

## Build on Windows

```sh
npm run desktop:win
```

The x64 installer is written to `dist/` and is not published automatically.
Provider credentials stay in local application data, encrypted with Windows DPAPI.
Signing credentials belong in protected operator secrets, never in source files.
The source checkout and `npm start` also work on macOS and Linux.

## Unsigned builds

Windows installers built without a signing certificate are unsigned and may
show an unknown-publisher or SmartScreen warning. This is separate from the
MIT license: open source does not mean an installer is signed or verified.
Label unsigned downloads clearly and provide SHA-256 checksums with release
assets. Prefer signed installers when distributing stable releases broadly.

Native Android and iOS apps are not included. Their installable device builds
require signing; see [mobile platform status](../docs/MOBILE.md).
