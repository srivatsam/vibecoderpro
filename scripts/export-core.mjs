import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { exportRuntime } from './core-runtime.mjs';
const root = process.cwd();
const output = path.join(root, 'dist', 'core');
await fs.rm(output, { recursive: true, force: true });
await fs.mkdir(output, { recursive: true });
const manifest = await exportRuntime(root, output);
let sourceCommit = null;
try { sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
await fs.writeFile(path.join(output, 'SOURCE.json'), JSON.stringify({ repository: 'srivatsam/vibecoderpro', sourceCommit, ...manifest }, null, 2) + '\n');
execFileSync('tar', ['-czf', path.join(root, 'dist', `vibecoderpro-core-${manifest.version}.tgz`), '-C', output, '.']);
console.log(`Exported ${Object.keys(manifest.files).length} reviewed runtime files (${manifest.version})`);
