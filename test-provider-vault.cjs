const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const vault=require('./server/provider-vault.cjs');
(async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'vcp-provider-vault-')),file=path.join(dir,'ai.enc'),secret='sentinel-provider-secret';
 const cipherKey=crypto.randomBytes(32);
 const storage={isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=> 'Keychain'};
 storage.encryptString=value=>{const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',cipherKey,iv),bytes=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);return Buffer.concat([iv,cipher.getAuthTag(),bytes]);};
 storage.decryptString=bytes=>{const decipher=crypto.createDecipheriv('aes-256-gcm',cipherKey,bytes.subarray(0,12));decipher.setAuthTag(bytes.subarray(12,28));return Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString();};
 try{
  assert.equal(await vault.read(file,storage),null);
  await vault.write(file,{key:secret,model:'test'},storage);
  assert.equal((await fs.readFile(file)).includes(Buffer.from(secret)),false);
  assert.equal((await fs.stat(file)).mode&0o777,0o600);
  assert.deepEqual(await vault.read(file,storage),{key:secret,model:'test'});
  await assert.rejects(vault.write(file,{key:'replacement'},{...storage,getSelectedStorageBackend:()=> 'basic_text'}),/unavailable/);
  await assert.rejects(vault.read(file,{...storage,isEncryptionAvailable:()=>false}),/unavailable/);
  assert.equal((await vault.read(file,storage)).key,secret);
  const damaged=await fs.readFile(file);damaged[30]^=1;await fs.writeFile(file,damaged);
  await assert.rejects(vault.read(file,storage),error=>!error.message.includes(secret));
  await vault.clear(file);assert.equal(await vault.read(file,storage),null);
  console.log('Provider vault encrypted storage, permissions and fail-closed checks passed');
 }finally{await fs.rm(dir,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
