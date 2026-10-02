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
