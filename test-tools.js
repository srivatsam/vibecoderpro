import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { executeTool, buildPermissionDetail, contentHash, needsApproval } from './server/tools.js';

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-tools-'));
const run = (name, args, opts = {}) => executeTool(name, args, { workspace, ...opts });

try {
  await fs.writeFile(path.join(workspace, 'large.txt'), Array.from({ length: 2300 }, (_, i) => `line-${i}`).join('\n'));
  const page = await run('read_file', { path: 'large.txt', offset: 2000, limit: 200 });
  assert.match(page.output, /line-2000/);
  assert.match(page.output, /next offset: 2200/);
  assert.match(page.output, /file hash: [a-f0-9]{64}/);
  const pagedText = Array.from({ length: 1200 }, (_, i) => `row-${i}-${'z'.repeat(12)}`).join('\n');
  await fs.writeFile(path.join(workspace, 'paged.txt'), pagedText);
  const firstPage = await run('read_file', { path: 'paged.txt', offset: 0, limit: 100 });
  assert.match(firstPage.output, /next offset: 100/);
  const firstBody = firstPage.output.replace(/\n\n\[file hash:[\s\S]*$/, '');
  assert.equal(firstBody.split('\n').length, 100);
  await fs.writeFile(path.join(workspace, 'long.txt'), 'x'.repeat(10000));
  const charPage = await run('read_file', { path: 'long.txt', charOffset: 5000 });
  assert.ok(charPage.output.length <= 4000);
  assert.match(charPage.output, /char offset/);
  const long = await run('read_file', { path: 'long.txt' });
  assert.ok(long.output.length <= 4000);
  assert.match(long.output, /next char offset/);

  await fs.writeFile(path.join(workspace, 'edit.txt'), 'alpha\nbeta\ngamma\n');
  const hash = contentHash(await fs.readFile(path.join(workspace, 'edit.txt'), 'utf8'));
  const edited = await run('edit_file', { path: 'edit.txt', oldText: 'beta', newText: 'BETA', expectedHash: hash });
  assert.equal(edited.isError, false);
  assert.equal(await fs.readFile(path.join(workspace, 'edit.txt'), 'utf8'), 'alpha\nBETA\ngamma\n');
  await fs.symlink(path.join(workspace, 'edit.txt'), path.join(workspace, 'alias.txt'));
  const aliasWrite = await run('write_file', { path: 'alias.txt', content: 'through alias' });
  assert.equal(aliasWrite.isError, false);
  assert.equal(await fs.readFile(path.join(workspace, 'edit.txt'), 'utf8'), 'through alias');
  const concurrentHash = contentHash('through alias');
  const concurrent = await Promise.all([
    run('write_file', { path: 'edit.txt', content: 'one', expectedHash: concurrentHash }),
    run('write_file', { path: 'alias.txt', content: 'two', expectedHash: concurrentHash }),
  ]);
  assert.equal(concurrent.filter((r) => !r.isError).length, 1);
  assert.equal(concurrent.filter((r) => r.isError).length, 1);
  assert.match(concurrent.find((r) => r.isError).output, /Conflict/);
  const conflict = await run('edit_file', { path: 'edit.txt', oldText: 'gamma', newText: 'GAMMA', expectedHash: hash });
  assert.equal(conflict.isError, true);
  assert.match(conflict.output, /Conflict/);
  const emptyEdit = await run('edit_file', { path: 'edit.txt', oldText: '', newText: 'x' });
  assert.equal(emptyEdit.isError, true);

  await fs.writeFile(path.join(workspace, 'mode.sh'), 'echo hi', { mode: 0o755 });
  await run('write_file', { path: 'mode.sh', content: 'echo changed' });
  assert.equal((await fs.stat(path.join(workspace, 'mode.sh'))).mode & 0o777, 0o755);

  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-outside-'));
  await fs.writeFile(path.join(outside, 'secret.txt'), 'private');
  await fs.symlink(path.join(outside, 'secret.txt'), path.join(workspace, 'link.txt'));
  const deniedWrite = await run('write_file', { path: 'link.txt', content: 'must stay private' });
  assert.equal(deniedWrite.isError, true);
  assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'private');
  const denied = await run('read_file', { path: 'link.txt' });
  assert.equal(denied.isError, true);
  await fs.symlink(outside, path.join(workspace, 'outside-dir'));
  const deniedDir = await run('list_dir', { path: 'outside-dir' });
  assert.equal(deniedDir.isError, true);
  const deniedChild = await run('write_file', { path: 'outside-dir/new.txt', content: 'nope' });
  assert.equal(deniedChild.isError, true);
  await fs.symlink(path.join(outside, 'missing'), path.join(workspace, 'dangling.txt'));
  assert.equal((await run('read_file', { path: 'dangling.txt' })).isError, true);
  await fs.rm(outside, { recursive: true, force: true });

  const failed = await run('bash', { command: 'exit 7' });
  assert.equal(failed.isError, true);
  assert.equal(failed.shell.exitCode, 7);
  const priorManagedToken = process.env.VIBECODERPRO_MANAGED_TOKEN;
  process.env.VIBECODERPRO_MANAGED_TOKEN = 'test-only-bearer-secret';
  try {
    const scrubbed = await run('bash', { command: 'printenv VIBECODERPRO_MANAGED_TOKEN || true' });
    assert.doesNotMatch(scrubbed.output, /test-only-bearer-secret/, 'managed account bearer tokens must not enter tool subprocesses');
  } finally {
    if (priorManagedToken === undefined) delete process.env.VIBECODERPRO_MANAGED_TOKEN;
    else process.env.VIBECODERPRO_MANAGED_TOKEN = priorManagedToken;
  }
  assert.equal(needsApproval('bash', 'auto'), true);
  const mismatch = await run('write_file', { path: 'edit.txt', content: 'blocked', expectedHash: 'a'.repeat(64) }, { expectedHash: 'b'.repeat(64) });
  assert.equal(mismatch.isError, true);
  assert.match(mismatch.output, /approval snapshot/);
  const abort = new AbortController(); abort.abort();
  const cancelled = await run('bash', { command: 'echo should-not-run' }, { signal: abort.signal });
  assert.equal(cancelled.isError, true);
  assert.equal(cancelled.shell.cancelled, true);
  const sentinel = path.join(workspace, 'sentinel.txt');
  const descendantAbort = new AbortController();
  const descendant = run('bash', { command: `sleep 0.25; echo sentinel > ${sentinel}` }, { signal: descendantAbort.signal });
  setTimeout(() => descendantAbort.abort(), 30);
  const descendantResult = await descendant;
  assert.equal(descendantResult.isError, true);
  await new Promise((resolve) => setTimeout(resolve, 350));
  await assert.rejects(fs.access(sentinel));
  const noisy = await run('bash', { command: 'yes output | head -c 10000; exit 9' });
  assert.equal(noisy.isError, true);
  assert.equal(noisy.shell.exitCode, 9);
  assert.ok(noisy.output.length <= 4000);
  assert.match(noisy.output, /exit code 9/);

  const detail = await buildPermissionDetail('write_file', { path: 'edit.txt', content: 'new' }, workspace);
  assert.match(detail.baseHash, /^[a-f0-9]{64}$/);
  console.log('tool tests passed');
} finally {
  await fs.rm(workspace, { recursive: true, force: true });
}
