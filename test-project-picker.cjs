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
}
}finally{await fsp.rm(folder,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1});
