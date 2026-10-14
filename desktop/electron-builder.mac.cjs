// Community source only; commercial Mac packaging stays in the private repo.
const base = require('./electron-builder.cjs');
const signed = process.env.VIBECODERPRO_SIGN_MAC === '1';
if (signed && !process.env.CSC_NAME) throw new Error('Set CSC_NAME to your own Developer ID Application identity.');
if (signed && !(process.env.APPLE_API_KEY && process.env.APPLE_API_KEY_ID && process.env.APPLE_API_ISSUER)) {
  throw new Error('Signed Mac builds require private Apple notarization credentials.');
}
const { win, nsis, ...shared } = base;
module.exports = {
  ...shared,
  directories: { ...base.directories, output: 'dist/community-mac' },
  forceCodeSigning: signed,
  mac: {
    target: [{ target: 'dmg', arch: ['universal'] }, { target: 'zip', arch: ['universal'] }],
    artifactName: 'VibeCoderPro-Community-${version}-mac-${arch}.${ext}',
    category: 'public.app-category.developer-tools',
    icon: 'desktop/icon.png',
    identity: signed ? process.env.CSC_NAME : '-',
    hardenedRuntime: signed,
    notarize: signed,
    ...(signed ? {
      entitlements: 'desktop/entitlements.community.mac.plist',
      entitlementsInherit: 'desktop/entitlements.community.mac.plist',
    } : {}),
  },
  dmg: { sign: signed },
};
