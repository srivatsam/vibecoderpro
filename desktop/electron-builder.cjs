const output = process.env.VIBECODERPRO_COMMUNITY_OUT || 'dist/community';
const target = process.env.VIBECODERPRO_COMMUNITY_TARGET || 'nsis';
const artifactKind = process.env.VIBECODERPRO_COMMUNITY_ARTIFACT_KIND || 'setup';

if (!['nsis', 'zip'].includes(target)) throw new Error('Community packaging supports only the Windows NSIS installer and portable ZIP.');
if (!['setup', 'portable'].includes(artifactKind)) throw new Error('Invalid community artifact name.');

module.exports = {
  appId: 'com.vibecoderpro.community',
  productName: 'VibeCoderPro Community',
  asar: true,
  extraMetadata: { main: 'desktop/main.cjs', communityUnsigned: true },
  directories: { output, buildResources: 'desktop' },
  files: [
    'server/**/*',
    'public/**/*',
    'desktop/main.cjs',
    'desktop/preload.cjs',
    'package.json',
    'LICENSE',
    'node_modules/**/*',
    '!desktop/build-community.cjs',
    '!scripts/**',
    '!test-*.cjs',
    '!**/.env',
    '!**/.env.*',
    '!.data/**',
    '!data/**',
    '!config/**',
    '!sessions/**',
    '!**/config.json',
    '!**/credentials.json',
    '!**/secrets.json',
    '!**/*.enc',
    '!**/*.p8',
    '!**/*.p12',
    '!**/*.pfx',
    '!**/*.key',
    '!**/*.pem',
    '!**/*.cer',
    '!**/*.crt',
    '!**/*.der',
    '!**/*.jks',
    '!**/*.keystore',
  ],
  forceCodeSigning: false,
  win: {
    icon: 'desktop/icon.png',
    target: [{ target, arch: ['x64'] }],
    artifactName: 'VibeCoderPro-Community-${version}-windows-${arch}-' + artifactKind + '.${ext}',
    signExecutable: false,
    signAndEditExecutable: true,
    signtoolOptions: null,
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
  },
};
