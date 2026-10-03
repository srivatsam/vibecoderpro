const path = require('node:path');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');

const root = path.resolve(__dirname, '..');

function parseArgs(args = []) {
  const modes = args.filter((arg) => arg === '--installer' || arg === '--portable');
  const unknown = args.filter((arg) => !['--installer', '--portable'].includes(arg));
  if (unknown.length) throw new Error(`Unknown option: ${unknown[0]}`);
  if (modes.length > 1) throw new Error('Choose either --installer or --portable.');
  return modes.length ? [modes[0] === '--installer' ? 'installer' : 'portable'] : ['installer', 'portable'];
}

function sanitizeBuildEnv(env = process.env) {
  const safe = { ...env };
  const signerName = /^(CSC_|WIN_CSC_|SIGNTOOL_|AZURE_SIGNING_|ESRP_)/i;
  for (const key of Object.keys(safe)) if (signerName.test(key)) delete safe[key];
  safe.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
  return safe;
}

function buildCommunity(args = process.argv.slice(2)) {
  if (process.platform !== 'win32') throw new Error('Build community Windows packages on a Windows x64 runner.');
  const modes = parseArgs(args);
  const pkg = require(path.join(root, 'package.json'));
  const out = path.resolve(root, process.env.VIBECODERPRO_COMMUNITY_OUT || 'dist/community');
  fs.mkdirSync(out, { recursive: true });
  const artifacts = [];
  const cli = require.resolve('electron-builder/cli.js', { paths: [root] });

  for (const mode of modes) {
    const target = mode === 'installer' ? 'nsis' : 'zip';
    const kind = mode === 'installer' ? 'setup' : 'portable';
    const env = sanitizeBuildEnv({
      ...process.env,
      VIBECODERPRO_COMMUNITY_OUT: out,
      VIBECODERPRO_COMMUNITY_TARGET: target,
      VIBECODERPRO_COMMUNITY_ARTIFACT_KIND: kind,
    });
    const result = spawnSync(process.execPath, [cli, '--config', 'desktop/electron-builder.cjs', '--win', '--x64', '--publish', 'never'], {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`electron-builder failed for the ${kind} package.`);
    artifacts.push(path.join(out, `VibeCoderPro-Community-${pkg.version}-windows-x64-${kind}.${kind === 'setup' ? 'exe' : 'zip'}`));
  }

  const verifyCli = path.join(root, 'scripts', 'verify-community-package.mjs');
  const verify = spawnSync(process.execPath, [verifyCli, '--app-dir', path.join(out, 'win-unpacked'), ...artifacts.flatMap((file) => ['--artifact', file])], {
    cwd: root,
    stdio: 'inherit',
  });
  if (verify.error) throw verify.error;
  if (verify.status !== 0) throw new Error('Community package verification failed.');
  return artifacts;
}

if (require.main === module) {
  try {
    const artifacts = buildCommunity();
    for (const file of artifacts) console.log(`Verified unsigned package: ${path.basename(file)}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { parseArgs, sanitizeBuildEnv, buildCommunity };
