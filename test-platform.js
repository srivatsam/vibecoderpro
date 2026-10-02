// Windows portability tests. Run with: node test-platform.js
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  processTreeKillPlan,
  searchWorkspace,
  shellInvocation,
  shellName,
} from './server/tools.js';

assert.equal(shellName('win32', {}), 'powershell.exe');
assert.deepEqual(shellInvocation('Get-ChildItem', 'win32', {}), {
  file: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'Get-ChildItem'],
});
assert.equal(shellName('darwin', {}), 'bash');
assert.deepEqual(shellInvocation('printf ok', 'darwin', { HARNESS_SHELL: '/bin/zsh' }), {
  file: '/bin/zsh', args: ['-lc', 'printf ok'],
});
assert.deepEqual(processTreeKillPlan(42, 'win32'), { file: 'taskkill.exe', args: ['/pid', '42', '/T', '/F'] });
assert.deepEqual(processTreeKillPlan(42, 'darwin'), { signal: 'SIGKILL', processGroup: -42 });

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-platform-'));
try {
  await fs.mkdir(path.join(root, 'nested'));
  await fs.writeFile(path.join(root, 'nested', 'hit.txt'), 'needle here\n');
  await fs.writeFile(path.join(root, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-outside-'));
  await fs.writeFile(path.join(outside, 'secret.txt'), 'needle outside\n');
  try { await fs.symlink(outside, path.join(root, 'linked')); } catch {}

  const result = await searchWorkspace('needle', root, '.', undefined);
  assert.match(result, /nested[\\/]hit\.txt:1:needle here/);
  assert.doesNotMatch(result, /secret/);
  assert.doesNotMatch(result, /binary/);
  assert.match(await searchWorkspace('[', root), /Invalid regular expression/);
  await fs.rm(outside, { recursive: true, force: true });
} finally {
  await fs.rm(root, { recursive: true, force: true });
}

console.log('platform tests passed');
