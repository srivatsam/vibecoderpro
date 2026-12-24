const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),fsp=fs.promises,path=require('node:path'),crypto=require('node:crypto'),os=require('node:os');
(async()=>{
const folder=await fsp.mkdtemp(path.join(os.tmpdir(),'vcp-picker-trust-'));
try{
for(const root of [__dirname]){
 const source=fs.readFileSync(path.join(root,'desktop/main.cjs'),'utf8');const start=source.indexOf('async function pickProjectFolder()');const end=source.indexOf('\nfunction allowedUrl',start);
 let response=1,selectionCanceled=false,prompts=0;
 const dialog={showOpenDialog:async()=>({canceled:selectionCanceled,filePaths:[folder]}),showMessageBox:async(_window,options)=>{prompts++;assert.equal(options.defaultId,1);assert.equal(options.cancelId,1);assert.ok(options.detail.includes(folder));return {response};}};
 const context=vm.createContext({app:{isPackaged:true},fsp,fs,path,crypto,dialog,mainWindow:{},projectCapability:'test-only-capability',process:{env:{}}});
 vm.runInContext(source.slice(start,end)+'\nglobalThis.pick=pickProjectFolder;',context);
 assert.equal((await context.pick()).canceled,true,'Declining trust adds no grant');
 context.process.env.HARNESS_DESKTOP_SMOKE='test-only';context.process.env.HARNESS_DESKTOP_SMOKE_PICKER_PATH=folder;
 assert.equal((await context.pick()).canceled,true,'Packaged apps must not bypass trust through smoke environment variables');
 response=0;const approved=await context.pick();assert.equal(approved.canceled,false);assert.equal(approved.authorization,crypto.createHmac('sha256','test-only-capability').update(await fsp.realpath(folder)).digest('hex'));
 selectionCanceled=true;const before=prompts;assert.equal((await context.pick()).canceled,true);assert.equal(prompts,before,'Picker cancellation opens no trust prompt');
 const uiPath=fs.existsSync(path.join(root,'public/app.js'))?path.join(root,'public/app.js'):path.join(root,'core/public/app.js');
 const ui=fs.readFileSync(uiPath,'utf8');
 let calls=0,added=[],picked={canceled:false,path:folder,name:'test',authorization:approved.authorization};
 const uiContext=vm.createContext({state:{nativeProjectPickerBusy:false},window:{harnessDesktop:{pickProjectFolder:async()=>{calls++;return picked;}}},closeProjMenu(){},addSelectedProject(...args){added.push(args);},toast(){},makePicker(){throw new Error('Desktop must not open an in-app picker');}});
 vm.runInContext(ui.slice(ui.indexOf('function openAddProject()'),ui.indexOf('function closeAddProject()'))+'\nglobalThis.open=openAddProject;',uiContext);
 uiContext.open();uiContext.open();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(calls,1,'Repeated clicks do not open duplicate native pickers');assert.equal(added.length,1);assert.equal(added[0][0],folder);assert.equal(uiContext.state.nativeProjectPickerBusy,false);
 picked={canceled:true};uiContext.open();await new Promise(resolve=>setImmediate(resolve));assert.equal(added.length,1,'Cancel adds no project');
 console.log('Native picker, trust and direct UI flow checks passed');
 // Exercise the secure-key IPC handler with a VM-backed Electron store. Invalid keys and unavailable
 // encryption must fail before any credential is written; a successful grant is bound to that key.
 const keyStart=source.indexOf('const secureStorageAvailable =');
 const keyEnd=source.indexOf('\nasync function migratePlaintextKey()',keyStart);
 const ipcStart=source.indexOf("ipcMain.handle('secure-provider-key'",keyEnd);
 const ipcEnd=source.indexOf("\nif (!app.requestSingleInstanceLock())",ipcStart);
 const writes=[];let encryptionAvailable=true,storageBackend='Keychain',authStatus=401,stored=[];
 const capability='native-key-test-capability';
 const ipcContext=vm.createContext({
   credentialSecrets:new Set(),
   app:{getPath:()=>folder},secureKeyFile:()=>path.join(folder,'openrouter-key.enc'),safeStorage:{isEncryptionAvailable:()=>encryptionAvailable,getSelectedStorageBackend:()=>storageBackend,encryptString:value=>{writes.push(value);return Buffer.from(`encrypted:${value}`);}},
   fsp:{...fsp,writeFile:async(file,data,options)=>{stored.push({file,data:Buffer.from(data).toString(),options});return fsp.writeFile(file,data,options);}},
   fs,path,crypto,process:{pid:123,env:{}},projectCapability:capability,studioPort:43123,
   trustedRenderer:event=>event.senderFrame.url==='http://127.0.0.1:43123/',
   fetch:async(_url,options)=>{stored.push({authorization:options.headers.Authorization});return {ok:authStatus===200,status:authStatus,json:async()=>({data:{label:'valid'}})};},
   AbortSignal,ipcHandlers:{},ipcMain:{handle:(name,handler)=>{ipcContext.ipcHandlers[name]=handler;}},
 });
 vm.runInContext(`${source.slice(keyStart,keyEnd)}\n${source.slice(ipcStart,ipcEnd)}`,ipcContext);
 const keyHandler=ipcContext.ipcHandlers['secure-provider-key'];
 const trustedEvent={senderFrame:{url:'http://127.0.0.1:43123/'}};
 await assert.rejects(()=>keyHandler(trustedEvent,'sk-or-v1-invalid'),/could not verify/);
 assert.equal(writes.length,0,'Rejected provider credentials never reach encrypted storage');
 assert.equal(fs.existsSync(path.join(folder,'openrouter-key.enc')),false,'Rejected credentials create no key file');
 authStatus=200;encryptionAvailable=false;
 await assert.rejects(()=>keyHandler(trustedEvent,'sk-or-v1-valid'),/secure credential store is unavailable/);
 assert.equal(writes.length,0,'Unavailable OS encryption never falls back to plaintext');
 encryptionAvailable=true;
 storageBackend='basic_text';
 await assert.rejects(()=>keyHandler(trustedEvent,'sk-or-v1-valid'),/secure credential store is unavailable/);
 assert.equal(writes.length,0,'Electron basic_text backend is rejected instead of storing credentials weakly');
 const configFile=path.join(folder,'config.json');
 const legacyConfig=JSON.stringify({openrouterKey:'legacy-plaintext-key',theme:'light'});
 await fsp.writeFile(configFile,legacyConfig);
 const migrateStart=source.indexOf('async function migratePlaintextKey()');
 const migrateEnd=source.indexOf('\napp.setName(',migrateStart);
 vm.runInContext(`${source.slice(migrateStart,migrateEnd)}\nglobalThis.migratePlaintextKey=migratePlaintextKey;`,ipcContext);
 await assert.rejects(()=>ipcContext.migratePlaintextKey(),/Remove the legacy plaintext OpenRouter key/);
 assert.equal(await fsp.readFile(configFile,'utf8'),legacyConfig,'Refused migration preserves the existing plaintext config for deliberate cleanup');
 storageBackend='Keychain';
 const exactKey='sk-or-v1-valid-exact';
 const grant=await keyHandler(trustedEvent,exactKey);
 assert.equal(writes.length,1);assert.equal(writes[0],exactKey);
 assert.equal(fs.readFileSync(path.join(folder,'openrouter-key.enc'),'utf8'),`encrypted:${exactKey}`);
 const expected=crypto.createHmac('sha256',capability).update(`key:set:${crypto.createHash('sha256').update(exactKey).digest('hex')}`).digest('hex');
 const otherKeyGrant=crypto.createHmac('sha256',capability).update(`key:set:${crypto.createHash('sha256').update('sk-or-v1-other').digest('hex')}`).digest('hex');
 assert.equal(grant,expected,'Grant authorizes the exact key that was securely saved');assert.notEqual(grant,otherKeyGrant,'Grant cannot authorize a different key');
 assert.ok(stored.some(item=>item.authorization===`Bearer ${exactKey}`),'Validation sends the submitted key only as the auth check');
 console.log('Native secure-key IPC validation, storage and exact-key grant checks passed');
}
}finally{await fsp.rm(folder,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1});
