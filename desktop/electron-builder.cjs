module.exports = {
  appId: 'com.vibecoderpro.community',
  productName: 'VibeCoderPro Community',
  asar: true,
  extraMetadata: { main: 'desktop/main.cjs' },
  directories: { output: 'dist', buildResources: 'desktop' },
  files: ['server/**/*', 'public/**/*', 'desktop/main.cjs', 'desktop/preload.cjs', 'package.json', 'node_modules/**/*', '!**/.env', '!**/.env.*', '!**/.data/**', '!**/config.json', '!**/credentials.json', '!**/secrets.json', '!**/*.p8', '!**/*.p12', '!**/*.pfx', '!**/*.pem', '!**/*.key'],
  publish: { provider: 'github', owner: 'srivatsam', repo: 'vibecoderpro', releaseType: 'draft' },
  win: { icon: 'desktop/icon.png', artifactName: 'VibeCoderPro-Community-${version}-windows-${arch}-setup.${ext}', target: [{ target: 'nsis', arch: ['x64'] }] },
  nsis: { oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true, createDesktopShortcut: true },
};
