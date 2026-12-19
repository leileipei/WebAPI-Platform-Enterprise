import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {validateState, writePrivate, loadState} from '../../scripts/runtime/state.mjs';
import {prepareContext} from '../../scripts/runtime/context.mjs';
import {verifyRestoreRevisionIdentity} from '../../scripts/runtime/restore-release-capabilities.mjs';

const revision='1'.repeat(40), platform='sha256:'+'a'.repeat(64), image='sha256:'+'b'.repeat(64);
const host={'console-host/WebApi.ConsoleHost.dll':'c'.repeat(64)};
const release={schemaVersion:1,configVersion:1,sourceRevision:revision,imageId:platform,applications:host};
const ui={platformImageId:platform,imageId:image,sourceRevision:'2'.repeat(40),staticFiles:{'console/dist/index.html':'d'.repeat(64)}};
const manifest={sourceRevision:revision,consoleImageId:image};
function state(){
 return {schemaVersion:1,projectName:'webapi-enterprise-local-test-'+randomUUID(),ownerId:randomUUID(),
  ports:{console:5312,gatewayA:5316,gatewayB:5317},bootstrapUsername:'restore-admin',releaseId:revision,
  demoEnabled:false,initialized:true,binding:null,bindingPhase:null,pendingConfiguration:null};
}
test('restored Console pin survives state reload and repeated Compose generation without changing platform',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'restore-console-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const dir=await fs.realpath(root),current={...state(),consoleRelease:ui};
 const deploy=path.join(dir,'artifacts',revision,'deploy');
 await fs.mkdir(deploy,{recursive:true});
 await writePrivate(path.join(deploy,'compose.runtime.yml'),{services:{console:{image:platform}},volumes:{}});
 await writePrivate(path.join(dir,'owner.json'),{schemaVersion:1,ownerId:current.ownerId,projectName:current.projectName});
 await writePrivate(path.join(dir,'runtime.json'),current);
 for(const reload of [false,true]){
  const source=reload?await loadState(dir):current;
  const ctx=await prepareContext(dir,source,release);
  assert.equal(ctx.env.WEBAPI_RUNTIME_IMAGE,platform);
  const config=JSON.parse(await fs.readFile(path.join(dir,'runtime-config.json')));
  assert.deepEqual(config.services.console,{image,pull_policy:'never'});
  assert.equal(config.services.worker.image,undefined);
  assert.equal(config.services['control-plane'].image,undefined);
  assert.equal(config.services.console.networks,undefined);
 }
});
test('mixed backup cannot drop or change its Console binding during preflight',()=>{
 const current={...state(),consoleRelease:ui};
 assert.equal(verifyRestoreRevisionIdentity(manifest,release,current),revision);
 assert.throws(()=>verifyRestoreRevisionIdentity(manifest,release,state()),/console/i);
 assert.throws(()=>verifyRestoreRevisionIdentity({sourceRevision:revision},release,current),/console/i);
 assert.throws(()=>verifyRestoreRevisionIdentity({...manifest,consoleImageId:platform},release,current),/console/i);
 assert.throws(()=>verifyRestoreRevisionIdentity(manifest,{...release,imageId:image},current),/console/i);
});
test('legacy unmodified releases still use the platform image',()=>{
 const source=validateState(state());
 assert.equal(verifyRestoreRevisionIdentity({sourceRevision:revision},release,source),revision);
 assert.equal(verifyRestoreRevisionIdentity({...manifest,consoleImageId:platform},release,source),revision);
});

function container(s,imageId=image){
 return {Kind:'container',Id:'9'.repeat(64),Image:imageId,State:{Running:false,Status:'exited'},Config:{Labels:{
  'com.docker.compose.project':s.projectName,'com.webapi.runtime.owner':s.ownerId,'com.docker.compose.service':'console',
  'com.docker.compose.oneoff':'False','org.opencontainers.image.revision':ui.sourceRevision}}};
}
function reader({imageId=image,revision=ui.sourceRevision,applications=host,staticFiles=ui.staticFiles}={}){
 return async args=>{
  if(args[0]==='image'){
   assert.deepEqual(args,['image','inspect',image]);
   return {stdout:JSON.stringify([{Id:imageId,Config:{User:'10001:10001',Labels:{'org.opencontainers.image.revision':revision}}}])};
  }
  assert.equal(args[0],'run');
  assert.equal(args[args.indexOf('--network')+1],'none');
  assert.ok(args.includes('--read-only'));
  assert.deepEqual(args.slice(-2),[image,'/app/build-identity.json']);
  return {stdout:JSON.stringify({schemaVersion:1,sourceRevision:ui.sourceRevision,applications,staticFiles})};
 };
}
test('backup resolves the installed immutable image even for a stopped Console and leaves the source alone',async()=>{
 const {backupConsoleState}=await import('../../scripts/runtime/console-release.mjs');
 const s=state(),service=container(s);
 const copy=await backupConsoleState(s,release,[service],reader());
 assert.deepEqual(copy,{...s,consoleRelease:ui});
 assert.ok(!Object.hasOwn(s,'consoleRelease'));
 assert.deepEqual(await backupConsoleState(copy,release,[service],reader()),copy);
 assert.deepEqual(await backupConsoleState(s,release,[container(s,platform)],()=>assert.fail('no overlay lookup')),s);
});
test('missing, ambiguous, one-off, foreign or changed Console cannot become the backup source',async()=>{
 const {backupConsoleState}=await import('../../scripts/runtime/console-release.mjs');
 const s=state(),one=container(s),temporary=container(s);
 temporary.Config.Labels['com.docker.compose.oneoff']='True';
 for(const resources of [[],[temporary],[one,one],[container(state())],[{...one,Image:'web:latest'}]]){
  await assert.rejects(backupConsoleState(s,release,resources,reader()));
 }
 await assert.rejects(backupConsoleState({...s,consoleRelease:ui},release,[container(s,platform)],reader()));
});
test('mixed image preflight requires a local image with matching host, revision and exact asset set',async()=>{
 const {checkConsoleImage}=await import('../../scripts/runtime/console-release.mjs');
 await checkConsoleImage(ui,release,reader());
 for(const changes of [{imageId:platform},{revision},{applications:{}},{applications:{'console-host/WebApi.ConsoleHost.dll':'3'.repeat(64)}},
   {staticFiles:{...ui.staticFiles,'console/dist/other.js':'f'.repeat(64)}}]){
  await assert.rejects(checkConsoleImage(ui,release,reader(changes)),/console/i);
 }
 await assert.rejects(checkConsoleImage(ui,release,async()=>{throw Error('image missing');}),/missing/);
});
test('invalid Console state never silently falls back to the platform image',()=>{
 for(const invalid of [null,{},'latest',{...ui,imageId:platform},{...ui,platformImageId:'latest'},
  {...ui,sourceRevision:null},{...ui,staticFiles:{}},{...ui,staticFiles:{...ui.staticFiles,'console/dist/../oops':'0'.repeat(64)}},
  {...ui,ports:[4192]}]) assert.throws(()=>validateState({...state(),consoleRelease:invalid}));
});

test('a healthy but different Console cannot report a restored runtime as ready',async()=>{
 const {getRuntimeStatus}=await import('../../scripts/runtime/status.mjs');
 const {runtimeServices}=await import('../../scripts/runtime/lifecycle.mjs');
 const s={...state(),consoleRelease:ui};
 const resources=runtimeServices(s).map(name=>{
  const row=container(s,platform);
  row.Config.Labels['com.docker.compose.service']=name;
  row.State={Running:true,Status:'running',Health:{Status:'healthy'}};
  return row;
 });
 const options={inspect:async()=>resources,run:async()=>({exitCode:0})};
 const status=await getRuntimeStatus(s,options);
 assert.equal(status.phase,'Degraded');
 assert.ok(status.errors.some(reason=>/console.*image/i.test(reason)));
 resources.find(r=>r.Config.Labels['com.docker.compose.service']==='console').Image=image;
 const healthy=await getRuntimeStatus(s,options);
 assert.equal(healthy.phase,'Unconfigured');
});
test('manifest and Console pin are compared before provisioning or copying any restore inputs',async t=>{
 const {restoreColdBackup,dataVolumes}=await import('../../scripts/runtime/acceptance-backup.mjs');
 const {createHash}=await import('node:crypto');
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'console-preflight-')));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const target=path.join(root,'backup');
 const next=state(),directory=path.join(root,next.projectName);
 await fs.mkdir(path.join(target,'secrets'),{recursive:true,mode:0o700});
 const data={'runtime.json':JSON.stringify({...state(),consoleRelease:ui}),'release.json':JSON.stringify(release),'secrets/postgres-password':'fixture'};
 const files=Object.fromEntries(dataVolumes.map(k=>[k+'.tar','a'.repeat(64)]));
 for(const [name,value]of Object.entries(data)){
  await writePrivate(path.join(target,name),value);
  files[name]=createHash('sha256').update(value).digest('hex');
 }
 await writePrivate(path.join(target,'backup-manifest.json'),{schemaVersion:1,...manifest,consoleImageId:platform,files});
 await assert.rejects(restoreColdBackup({target,directory,projectName:next.projectName,ports:next.ports,
  capabilityResolver:()=>assert.fail('release must fail before provisioning')}),/console/i);
 assert.deepEqual(await fs.readdir(root),['backup']);
});

test('expanded Compose must preserve the manifest Console image and forbid pulling a substitute',async()=>{
 const {validateRestoreInitializerConfiguration:check}=await import('../../scripts/runtime/acceptance-backup.mjs');
 const s=state(),current={...s,consoleRelease:ui};
 const ctx={directory:path.resolve('fixture'),state:current,release:{...release,dependencyImages:{sdk:'sdk'}}};
 const config=console=>({name:s.projectName,services:{console},volumes:{}});
 for(const service of [undefined,{image:platform,pull_policy:'never'},{image,pull_policy:'always'}])
  assert.throws(()=>check(ctx,manifest,null,[],config(service)),/console/i);
 assert.throws(()=>check({...ctx,state:s},manifest,null,[],config({image:platform})),/console/i);
});
