# Build and sign community apps

These commands package the MIT community source. They do not include the paid
Mac product, accounts, billing, or commercial release assets. Current downloads
are unsigned Windows candidates; no signed community release is published yet.
Signing identifies a binary's publisher. It does not change its source license.

## Before building

Use Node.js 22.13 or newer. Build Mac packages on macOS with Xcode command-line
tools; build Windows packages on Windows x64 with the Windows SDK for signing.

```sh
npm ci
npm run test:platform
npm run test:desktop-package
npm run verify:release
npm run desktop
```

Test the app's startup, project picker, local chat and file approvals before
packaging. A clean checkout includes `desktop/icon.png`; restore that tracked
file if your local copy is missing. Keep `LICENSE` inside every shipped app.

## Mac development build

```sh
npm run desktop:mac
```

Produces a universal Intel/Apple Silicon DMG and ZIP in `dist/community-mac/`.
Development builds use an ad-hoc signature, with no Apple identity or
notarization. They may trigger Gatekeeper warnings and are not official signed
releases. This config explicitly avoids discovering your personal certificate.

## Mac signed release

The publisher needs a Developer ID Application certificate with its private key
in their macOS Keychain, plus their own Apple notarization credentials. Protect
the certificate outside this repository. Importing it on a CI runner is a
separate protected release operation, never a pull-request build step.

Supply these environment values privately through your local release session
or protected CI secrets; do not commit an environment file or literal values:

| Variable | Value |
| --- | --- |
| `VIBECODERPRO_SIGN_MAC` | `1` to require signing and notarization |
| `CSC_NAME` | Your Developer ID Application certificate identity |
| `APPLE_API_KEY` | Absolute path to your private App Store Connect `.p8` key outside this repo |
| `APPLE_API_KEY_ID` | Your Apple API key ID |
| `APPLE_API_ISSUER` | Your Apple API issuer ID |

With those supplied, run:

```sh
npm run desktop:mac
codesign --verify --deep --strict --verbose=2 'dist/community-mac/mac-universal/VibeCoderPro Community.app'
spctl --assess --type execute --verbose=2 'dist/community-mac/mac-universal/VibeCoderPro Community.app'
```

The signed config requires credentials, enables hardened runtime and notarizes
the app. Verify the distributable DMG separately (replace `<version>`):

```sh
xcrun notarytool submit "dist/community-mac/VibeCoderPro-Community-<version>-mac-universal.dmg" \
  --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" --wait
xcrun stapler staple "dist/community-mac/VibeCoderPro-Community-<version>-mac-universal.dmg"
xcrun stapler validate "dist/community-mac/VibeCoderPro-Community-<version>-mac-universal.dmg"
codesign --verify --verbose=2 "dist/community-mac/VibeCoderPro-Community-<version>-mac-universal.dmg"
spctl --assess --type open --context context:primary-signature --verbose=2 \
  "dist/community-mac/VibeCoderPro-Community-<version>-mac-universal.dmg"
```

Require notarization status **Accepted**, successful signature/ticket checks,
and a launch test after installing the actual DMG on a clean Mac. Generate
SHA-256 checksums after stapling, since stapling changes the file:

```sh
(cd dist/community-mac && shasum -a 256 *.dmg *.zip > SHA256SUMS.txt)
```

See [Electron signing](https://www.electronjs.org/docs/latest/tutorial/code-signing)
and the [pinned builder's Mac options](https://www.electron.build/v26/docs/mac/).

## Windows unsigned build

```powershell
npm run desktop:win
npm run verify:package
```

Creates the x64 installer and portable ZIP in `dist/community/`. The helper
strips signing variables and verifies that the app and installer are unsigned.
Keep this workflow available to contributors who have no signing identity.

## Windows signed release

Use your own trusted code-signing certificate accessible through the Windows
certificate store, including its hardware-token/HSM provider if required by the
issuer. Have the Windows SDK's SignTool installed. Supply
`VIBECODERPRO_WINDOWS_CERT_SUBJECT` privately with your certificate's exact
subject name; no certificate or key belongs in the checkout.

```powershell
npm run desktop:win:signed
$app = 'dist/community-windows-signed/win-unpacked/VibeCoderPro Community.exe'
$installer = Get-ChildItem dist/community-windows-signed/*-setup.exe
foreach ($file in @($app, $installer.FullName)) {
  $signature = Get-AuthenticodeSignature -LiteralPath $file
  if ($signature.Status -ne 'Valid') { throw "Signature failed: $file" }
  if (-not $signature.TimeStamperCertificate) { throw "Timestamp missing: $file" }
  $signature.SignerCertificate.Subject
}
```

Confirm the displayed publisher is your expected identity. This config requires
signing and uses SHA-256 with the builder's timestamp service. It builds an NSIS
installer; install it in a clean Windows VM and test startup and the project
picker. Signing does not guarantee that SmartScreen immediately trusts a new
publisher. For cloud signing, use a provider supported by the pinned builder
instead of exporting a private key; see
[Windows signing options](https://www.electron.build/v26/docs/win/).

Do not run `verify:package` on signed Windows artifacts: that command deliberately
rejects signatures. Use the signature checks above and installation tests.
Generate a checksum for the final installer:

```powershell
Get-ChildItem dist/community-windows-signed/*-setup.exe | ForEach-Object {
  $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash.ToLowerInvariant()
  "$hash  $($_.Name)"
} | Set-Content -Encoding ascii dist/community-windows-signed/SHA256SUMS.txt
```

## Release boundaries

- Build/sign only reviewed commits on protected release runners. Forks and
  pull requests must not receive signing or payment secrets.
- Upload only final installers/archives, checksums and release notes. Never
  upload certificates, private keys, operator env files or debug output.
- These configs reuse the community package file allowlist and credential
  exclusions. Review packaged contents as well as signatures before release.
- Updates remain manual GitHub downloads in these configs. The historical
  `communityUnsigned` metadata flag selects that behavior even for signed
  builds; it is not evidence of whether a file has a valid signature.
- Signing configs and this guide do not activate sales, publish releases, or
  change repository visibility. The paid Mac release channel stays private.
