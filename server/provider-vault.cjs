// MIT. Shared by community desktop and commercial derivatives.
// OS-backed encrypted provider credentials never enter renderer responses.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

function available(storage) {
  return storage?.isEncryptionAvailable?.() && storage.getSelectedStorageBackend?.() !== 'basic_text';
}
async function read(file, storage) {
  let bytes;
  try { bytes = await fs.readFile(file); } catch (error) { if(error.code==='ENOENT')return null; throw new Error('The saved AI connection could not be read.'); }
  if(!available(storage))throw new Error('Secure credential storage is unavailable.');
  try { return JSON.parse(storage.decryptString(bytes)); } catch { throw new Error('The saved AI connection could not be decrypted.'); }
}
async function write(file, value, storage) {
  if(!available(storage))throw new Error('Secure credential storage is unavailable.');
  await fs.mkdir(path.dirname(file),{recursive:true});
  const temporary=`${file}.${crypto.randomUUID()}.tmp`;
  try{
    await fs.writeFile(temporary,storage.encryptString(JSON.stringify(value)),{mode:0o600});
    await fs.chmod(temporary,0o600);await fs.rename(temporary,file);
  }finally{await fs.rm(temporary,{force:true}).catch(()=>{});}
}
async function clear(file) { await fs.rm(file,{force:true}); }
module.exports={available,read,write,clear};
