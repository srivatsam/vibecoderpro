import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { runtimeFiles, forbidden } from './core-runtime.mjs';
const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' }).trim().split('\n');
for (const file of files) {
  if (forbidden.test(file) && file !== '.env.example') throw new Error(`Private file in community tree: ${file}`);
  if (/^desktop\/(?:notarize|build-mac)|\.(?:dmg|icns)$|^(?:commercial|billing|customers)\//i.test(file)) throw new Error(`Commercial asset in community tree: ${file}`);
}
const pkg = JSON.parse(await fs.readFile('package.json', 'utf8'));
if (pkg.license !== 'MIT') throw new Error('Community license changed');
if (pkg.scripts['desktop:mac'] && pkg.scripts['desktop:mac'] !== 'electron-builder --config desktop/electron-builder.mac.cjs --mac --universal --publish never') throw new Error('Unexpected community Mac build command');
await runtimeFiles(process.cwd());
console.log('Community release boundaries verified');
