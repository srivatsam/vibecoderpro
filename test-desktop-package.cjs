const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const asar = require('@electron/asar');
const pkg = require('./package.json');
const builder = require('./desktop/electron-builder.cjs');
const helper = require('./desktop/build-community.cjs');

function peFixture(signed = false) {
  const bytes = Buffer.alloc(0x300);
  bytes.write('MZ', 0, 'ascii');
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write('PE\0\0', 0x80, 'binary');
  const optional = 0x98;
  bytes.writeUInt16LE(0x20b, optional);
  const securityDirectory = optional + 112 + 4 * 8;
  if (signed) {
    bytes.writeUInt32LE(0x280, securityDirectory);
    bytes.writeUInt32LE(0x40, securityDirectory + 4);
  }
  return bytes;
}

function zipStored(entries) {
  const locals = [];
  const centrals = [];
  let localOffset = 0;
  for (const [name, contents] of entries) {
    const fileName = Buffer.from(name);
    const data = Buffer.from(contents);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(fileName.length, 26);
    locals.push(local, fileName, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(fileName.length, 28);
    central.writeUInt32LE(localOffset, 42);
    centrals.push(central, fileName);
    localOffset += local.length + fileName.length + data.length;
  }
  const centralSize = centrals.reduce((total, item) => total + item.length, 0);
  const count = entries.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

async function main() {
  assert.deepEqual(helper.parseArgs([]), ['installer', 'portable']);
  assert.deepEqual(helper.parseArgs(['--installer']), ['installer']);
  assert.deepEqual(helper.parseArgs(['--portable']), ['portable']);
  assert.throws(() => helper.parseArgs(['--installer', '--portable']), /Choose either/);
  const signerEnv = helper.sanitizeBuildEnv({ CSC_LINK: 'fixture', WIN_CSC_NAME: 'fixture', PATH: 'safe' });
  assert.equal(signerEnv.CSC_LINK, undefined);
  assert.equal(signerEnv.WIN_CSC_NAME, undefined);
  assert.equal(signerEnv.PATH, 'safe');
  assert.equal(signerEnv.CSC_IDENTITY_AUTO_DISCOVERY, 'false');

  assert.equal(builder.productName, 'VibeCoderPro Community');
  assert.equal(builder.extraMetadata.communityUnsigned, true);
  assert.equal(builder.forceCodeSigning, false);
  assert.equal(builder.win.signExecutable, false);
  assert.equal(builder.win.target[0].arch[0], 'x64');
  assert.equal(builder.files.includes('LICENSE'), true);
  for (const excluded of ['!**/.env', '!**/.env.*', '!sessions/**', '!config/**', '!data/**', '!.data/**', '!**/config.json', '!**/*.enc', '!**/*.p12', '!**/*.key']) {
    assert.ok(builder.files.includes(excluded), `missing exclusion ${excluded}`);
  }
  assert.equal(builder.publish, undefined);

  const verifier = await import('./scripts/verify-community-package.mjs');
  assert.equal(verifier.inspectPeAuthenticode(peFixture()).signed, false);
  assert.throws(() => verifier.assertPeUnsigned(peFixture(true), 'fixture.exe'), /Authenticode/);
  assert.equal(verifier.auditBundleEntries([
    { path: 'LICENSE', data: Buffer.from('MIT') },
    { path: 'node_modules/vendor/ca.pem', data: Buffer.from('-----BEGIN CERTIFICATE-----') },
  ]), true);
  assert.throws(() => verifier.auditBundleEntries([{ path: 'config/credentials.json' }]), /credential or local-data path/);
  assert.throws(() => verifier.auditBundleEntries([{ path: 'public/signing-certificate.pem', data: Buffer.from('-----BEGIN CERTIFICATE-----') }]), /credential or local-data path/);
  assert.throws(() => verifier.auditBundleEntries([{ path: 'node_modules/vendor/private.pem', data: Buffer.from('-----BEGIN PRIVATE KEY-----') }]), /private key material/);
  assert.throws(() => verifier.auditBundleEntries([{ path: 'desktop/build-community.cjs' }]), /build-only file/);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-package-fixture-'));
  try {
    const source = path.join(temp, 'app');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'LICENSE'), 'MIT License fixture');
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'fixture', communityUnsigned: true }));
    const archive = path.join(temp, 'app.asar');
    await asar.createPackage(source, archive);
    const portableZip = path.join(temp, 'portable.zip');
    fs.writeFileSync(portableZip, zipStored([
      ['VibeCoderPro Community.exe', peFixture()],
      ['resources/app.asar', fs.readFileSync(archive)],
    ]));
    assert.doesNotThrow(() => verifier.verifyArtifact(portableZip));
    const listPackage = asar.listPackage;
    try {
      asar.listPackage = (...args) => listPackage(...args).map(name => name.replaceAll('/', '\\'));
      assert.doesNotThrow(() => verifier.verifyArtifact(portableZip));
    } finally { asar.listPackage = listPackage; }

    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'fixture' }));
    await asar.createPackage(source, archive);
    fs.writeFileSync(portableZip, zipStored([
      ['VibeCoderPro Community.exe', peFixture()],
      ['resources/app.asar', fs.readFileSync(archive)],
    ]));
    assert.throws(() => verifier.verifyArtifact(portableZip), /communityUnsigned/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }

  const buildSource = fs.readFileSync(path.join(__dirname, 'desktop/build-community.cjs'), 'utf8');
  assert.match(buildSource, /--win/);
  assert.match(buildSource, /--x64/);
  assert.match(buildSource, /verify-community-package\.mjs/);
  assert.ok(pkg.version);
  console.log('PASS desktop package contract, credential audit, and unsigned PE fixtures');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
