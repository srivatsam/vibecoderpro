import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const roots = ['server', 'public', 'LICENSE', 'CORE.contract.json'];
export const forbidden = /(?:^|\/)(?:\.env(?:\.|$)|\.data(?:\/|$)|config\.json$|credentials\.json$|secrets\.json$)|\.(?:p8|p12|pfx|pem|key)$/i;
export async function runtimeFiles(root) {
  const files = [];
  async function walk(rel) {
    const stat = await fs.lstat(path.join(root, rel));
    if (stat.isSymbolicLink()) throw new Error(`Runtime symlink is forbidden: ${rel}`);
    if (forbidden.test(rel)) throw new Error(`Private file in runtime: ${rel}`);
    if (stat.isDirectory()) for (const name of (await fs.readdir(path.join(root, rel))).sort()) await walk(`${rel}/${name}`);
    else if (stat.isFile()) files.push(rel);
    else throw new Error(`Unsupported runtime entry: ${rel}`);
  }
  for (const rel of roots) await walk(rel);
  return files.sort();
}
export function runtimePackage(pkg) {
  return { name: '@vibecoderpro/core', version: pkg.version, private: true, type: 'module', license: 'MIT', engines: pkg.engines,
    main: 'server/index.js', dependencies: { express: pkg.dependencies.express, ws: pkg.dependencies.ws } };
}
export const sha256 = data => createHash('sha256').update(data).digest('hex');
export async function exportRuntime(source, destination) {
  const pkg = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8'));
  const files = await runtimeFiles(source);
  const hashes = {};
  for (const rel of files) {
    const data = await fs.readFile(path.join(source, rel));
    if (/-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/.test(data.toString())) throw new Error(`Private key found in runtime: ${rel}`);
    await fs.mkdir(path.dirname(path.join(destination, rel)), { recursive: true });
    await fs.writeFile(path.join(destination, rel), data);
    hashes[rel] = sha256(data);
  }
  const metadata = JSON.stringify(runtimePackage(pkg), null, 2) + '\n';
  await fs.writeFile(path.join(destination, 'package.json'), metadata);
  hashes['package.json'] = sha256(metadata);
  return { version: pkg.version, contract: JSON.parse(await fs.readFile(path.join(source, 'CORE.contract.json'), 'utf8')), files: hashes };
}
