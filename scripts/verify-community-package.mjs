import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const asar = require('@electron/asar');
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const MAIN_EXE = 'VibeCoderPro Community.exe';

export function inspectPeAuthenticode(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (bytes.length < 0x40 || bytes.toString('ascii', 0, 2) !== 'MZ') throw new Error('Invalid PE executable fixture.');
  const peOffset = bytes.readUInt32LE(0x3c);
  if (peOffset + 24 > bytes.length || bytes.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') throw new Error('Invalid PE executable header.');
  const optional = peOffset + 24;
  const magic = bytes.readUInt16LE(optional);
  const directoryStart = magic === 0x10b ? optional + 96 : magic === 0x20b ? optional + 112 : -1;
  if (directoryStart < 0 || directoryStart + 5 * 8 > bytes.length) throw new Error('Unsupported or truncated PE optional header.');
  const certOffset = bytes.readUInt32LE(directoryStart + 4 * 8);
  const certSize = bytes.readUInt32LE(directoryStart + 4 * 8 + 4);
  return { signed: certOffset !== 0 || certSize !== 0, certOffset, certSize };
}

export function assertPeUnsigned(input, label) {
  const signature = inspectPeAuthenticode(input);
  if (signature.signed) throw new Error(`${label} contains an Authenticode certificate table.`);
}

const sensitivePath = /(?:^|\/)(?:\.env(?:\..*)?|\.data|data|sessions|credentials\.json|secrets\.json|config\.json)(?:\/|$)|\.(?:enc|p8|p12|pfx|key|jks|keystore)$/i;
const privateKeyText = /-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/;

export function auditBundleEntries(entries) {
  const violations = [];
  for (const entry of entries) {
    const name = String(entry.path || entry.name || '').replace(/^\/+/, '').replaceAll('\\', '/');
    if (sensitivePath.test(name) || (!name.startsWith('node_modules/') && /\.(?:pem|cer|crt|der)$/i.test(name))) violations.push(`credential or local-data path: ${name}`);
    if (/desktop\/build-community\.cjs$|scripts\/verify-community-package\.mjs$|test-desktop-package\.cjs$/i.test(name)) violations.push(`build-only file: ${name}`);
    if (entry.data != null && privateKeyText.test(Buffer.isBuffer(entry.data) ? entry.data.toString('utf8') : String(entry.data))) {
      violations.push(`private key material: ${name}`);
    }
  }
  if (violations.length) throw new Error(`Packaged app audit failed: ${violations.join('; ')}`);
  return true;
}

export function readZipEntries(zipBytes) {
  const bytes = Buffer.isBuffer(zipBytes) ? zipBytes : fs.readFileSync(zipBytes);
  let eocd = -1;
  const lower = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= lower; i--) if (bytes.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Invalid portable ZIP: end record is missing.');
  const count = bytes.readUInt16LE(eocd + 10);
  let cursor = bytes.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    if (bytes.readUInt32LE(cursor) !== 0x02014b50) throw new Error('Invalid portable ZIP central directory.');
    const method = bytes.readUInt16LE(cursor + 10);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const uncompressedSize = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const localOffset = bytes.readUInt32LE(cursor + 42);
    const name = bytes.toString('utf8', cursor + 46, cursor + 46 + nameLength).replaceAll('\\', '/');
    cursor += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    if (bytes.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`Invalid ZIP entry: ${name}`);
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = zlib.inflateRawSync(compressed);
    else throw new Error(`Unsupported ZIP compression method ${method}.`);
    if (data.length !== uncompressedSize) throw new Error(`Invalid ZIP entry size: ${name}`);
    entries.set(name, data);
  }
  return entries;
}

function appAsarEntries(archivePath) {
  const listed = asar.listPackage(archivePath);
  return listed.filter((entry) => !entry.endsWith('/')).map((entry) => {
    const normalized = entry.replaceAll('\\', '/').replace(/^\/+/, '');
    let data;
    try { data = asar.extractFile(archivePath, normalized.split('/').join(path.sep)); } catch { /* directories are excluded above */ }
    return { path: normalized, data };
  });
}

function verifyCommunityAsar(archivePath) {
  const entries = appAsarEntries(archivePath);
  auditBundleEntries(entries);
  const license = entries.find((entry) => entry.path.toLowerCase() === 'license');
  if (!license?.data || license.data.length === 0) throw new Error('Packaged app is missing the MIT LICENSE file.');
  const packageJson = entries.find((entry) => entry.path.toLowerCase() === 'package.json');
  if (!packageJson?.data) throw new Error('Packaged app is missing package.json metadata.');
  let metadata;
  try { metadata = JSON.parse(packageJson.data.toString('utf8')); } catch { throw new Error('Packaged app package.json is invalid.'); }
  if (metadata.communityUnsigned !== true) throw new Error('Packaged app is missing the communityUnsigned updater safety flag.');
}

export function verifyAppDirectory(appDir) {
  const exe = path.join(appDir, MAIN_EXE);
  const archive = path.join(appDir, 'resources', 'app.asar');
  if (!fs.existsSync(exe)) throw new Error(`Missing packaged application executable: ${MAIN_EXE}`);
  if (!fs.existsSync(archive)) throw new Error('Missing packaged resources/app.asar.');
  assertPeUnsigned(fs.readFileSync(exe), MAIN_EXE);
  verifyCommunityAsar(archive);
}

export function verifyArtifact(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.exe') {
    assertPeUnsigned(fs.readFileSync(file), path.basename(file));
    return;
  }
  if (ext !== '.zip') throw new Error(`Unsupported package artifact: ${path.basename(file)}`);
  const entries = readZipEntries(file);
  const exeEntry = [...entries.keys()].find((name) => path.posix.basename(name).toLowerCase() === MAIN_EXE.toLowerCase());
  const asarEntry = [...entries.keys()].find((name) => /(?:^|\/)resources\/app\.asar$/i.test(name));
  if (!exeEntry || !asarEntry) throw new Error('Portable ZIP is missing the main executable or resources/app.asar.');
  assertPeUnsigned(entries.get(exeEntry), MAIN_EXE);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-community-audit-'));
  try {
    const archivePath = path.join(tempDir, 'app.asar');
    fs.writeFileSync(archivePath, entries.get(asarEntry));
    verifyCommunityAsar(archivePath);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function parseArgs(args) {
  const artifacts = [];
  let appDir;
  let outputDir;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--artifact' && args[i + 1]) artifacts.push(args[++i]);
    else if (args[i] === '--app-dir' && args[i + 1]) appDir = args[++i];
    else if (args[i] === '--output-dir' && args[i + 1]) outputDir = args[++i];
    else throw new Error(`Unknown or incomplete option: ${args[i]}`);
  }
  return { artifacts, appDir, outputDir };
}

export function verifyCommunityPackage(options = {}) {
  const out = path.resolve(options.outputDir || 'dist/community');
  const appDir = options.appDir ? path.resolve(options.appDir) : path.join(out, 'win-unpacked');
  const artifacts = options.artifacts?.length ? options.artifacts.map((file) => path.resolve(file)) : [
    path.join(out, `VibeCoderPro-Community-${pkg.version}-windows-x64-setup.exe`),
    path.join(out, `VibeCoderPro-Community-${pkg.version}-windows-x64-portable.zip`),
  ];
  verifyAppDirectory(appDir);
  for (const artifact of artifacts) {
    if (!fs.existsSync(artifact)) throw new Error(`Missing package artifact: ${path.basename(artifact)}`);
    verifyArtifact(artifact);
  }
  return artifacts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const artifacts = verifyCommunityPackage(options);
    console.log(`Verified unsigned community packages (${artifacts.length} artifact${artifacts.length === 1 ? '' : 's'}).`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

import { fileURLToPath } from 'node:url';
