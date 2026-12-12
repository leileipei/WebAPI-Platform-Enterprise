import test from'node:test';import assert from'node:assert/strict';import fs from'node:fs/promises';import path from'node:path';import os from'node:os';import net from'node:net';import{randomUUID,createHash}from'node:crypto';
import{initializeRuntime,operateRuntime,completeBootstrap,assertPorts,waitForRuntime}from'../../scripts/runtime/lifecycle.mjs';import{loadState}from'../../scripts/runtime/state.mjs';

function startupFixture(t, probe) {
 const clock = {ms:0};
 t.mock.method(globalThis,'fetch',async()=>Response.json({token:'fixture'}));
 const ctx = {state:{ports:{console:12345}},raw:async(args,options)=>{
  assert.equal(options.allowFailure,true);
  return {exitCode:await probe(new URL(args.at(-1)).hostname,args)};
 }};
 return {clock,wait:()=>waitForRuntime(ctx,{now:()=>clock.ms,pause:async ms=>{clock.ms+=ms;}})};
}

test('a slow collector does not delay the first Loki readiness check',async t=>{
 const started = new Set();
 let whileCollectorPending;
 const {wait} = startupFixture(t,async name=>{
  started.add(name);
  if(name==='collector'){
   await new Promise(resolve=>setImmediate(resolve));
   whileCollectorPending = [...started].sort();
  }
  return 0;
 });
 await wait();
 assert.deepEqual(whileCollectorPending,['collector','loki','prometheus','tempo']);
});

test('startup retries only the unavailable source through the running console',async t=>{
 const visits = [];
 const {wait} = startupFixture(t,async (name,args)=>{
  visits.push(name);
  assert.deepEqual(args.slice(0,4),['exec','-T','console','dotnet']);
  return name==='loki' && visits.filter(x=>x==='loki').length===1 ? 1 : 0;
 });
 await wait();
 assert.deepEqual(visits.sort(),['collector','loki','loki','prometheus','tempo']);
});

test('an unready Loki still fails at the common startup deadline',async t=>{
 const {clock,wait} = startupFixture(t,async name=>{
  if(name!=='loki')return 0;
  clock.ms+=90000;
  return 1;
 });
 await assert.rejects(wait(),/Observation source startup timed out: loki/);
 assert.ok(clock.ms>=180000 && clock.ms<181500);
});

test('a late success cannot turn a startup timeout into readiness',async t=>{
 const {clock,wait}=startupFixture(t,async name=>{
  if(name==='loki'){
   await new Promise(resolve=>setImmediate(resolve));
   clock.ms=180001;
  }
  return 0;
 });
 await assert.rejects(wait(),/Observation source startup timed out: loki/);
});

test('startup propagates ownership checks and drains other in-flight probes before returning',async t=>{
 let finished=false;
 const failure=new Error('fixture ownership changed');
 const {wait}=startupFixture(t,async name=>{
  if(name==='collector')throw failure;
  if(name==='tempo'){
   await new Promise(resolve=>setImmediate(resolve));
   finished=true;
  }
  return 0;
 });
 await assert.rejects(wait(),error=>error===failure);
 assert.equal(finished,true);
});
async function fixture(t,{retain=false}={}){const base=retain?(process.env.WEBAPI_TEST_RETENTION_ROOT??path.resolve('.superpowers/sdd/2026-11-04-migration-budget-trace/lifecycle-fixtures')):os.tmpdir();if(retain)await fs.mkdir(base,{recursive:true,mode:0o700});const parent=await fs.mkdtemp(path.join(base,'webapi-life-'));if(retain)console.log('retained-lifecycle-fixture='+parent);else t.after(()=>fs.rm(parent,{recursive:true,force:true}));const calls=[],release={schemaVersion:1,sourceRevision:'a'.repeat(40),imageId:'sha256:'+'b'.repeat(64),configVersion:1};return{options:{directory:path.join(parent,'local'),projectName:'webapi-enterprise-local-test-'+randomUUID(),bootstrapUsername:'test-admin'},calls,deps:{assertPorts:async()=>{},loadRelease:async()=>release,prepareContext:async()=>({compose:async(...args)=>{calls.push(args);return{stdout:'',exitCode:0};}}),wait:async()=>{},removeBootstrapVolume:async()=>{}}};}
async function fingerprints(directory){const result={};for(const file of await fs.readdir(path.join(directory,'secrets')))result[file]=createHash('sha256').update(await fs.readFile(path.join(directory,'secrets',file))).digest('hex');return result;}
test('repeatedInitDoesNotRotateSecretsOrCreateAnotherAdmin',async t=>{const f=await fixture(t);await initializeRuntime(f.options,f.deps);const first=await fingerprints(f.options.directory);await initializeRuntime(f.options,f.deps);assert.deepEqual(await fingerprints(f.options.directory),first);assert.equal(f.calls.filter(a=>a.includes('--bootstrap')).length,1);await assert.rejects(initializeRuntime({...f.options,bootstrapUsername:'another-admin'},f.deps),/administrator/i);});
test('deletedBootstrapFileDoesNotRebootstrap',async t=>{const f=await fixture(t);await initializeRuntime(f.options,f.deps);await fs.unlink(path.join(f.options.directory,'secrets/bootstrap-password'));await initializeRuntime(f.options,f.deps);assert.equal(f.calls.filter(a=>a.includes('--bootstrap')).length,1);assert.equal((await loadState(f.options.directory)).initialized,true);});
test('foreignPortFailsBeforeMutation',async t=>{const f=await fixture(t),server=net.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));f.options.ports={console:server.address().port,gatewayA:4196,gatewayB:4197};f.deps.assertPorts=state=>assertPorts(state,{inspect:async()=>[]});await assert.rejects(initializeRuntime(f.options,f.deps),/port/i);assert.equal(f.calls.length,0);});
test('ownPortsAllowRepeatedUp',async t=>{
 const servers=[];
 t.after(()=>Promise.all(servers.map(server=>new Promise(resolve=>server.close(resolve)))));
 for(let i=0;i<3;i++){const server=net.createServer();servers.push(server);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));}
 const state={projectName:'webapi-enterprise-local-test-owned',ownerId:randomUUID(),ports:{console:servers[0].address().port,gatewayA:servers[1].address().port,gatewayB:servers[2].address().port}};
 const resources=Object.values(state.ports).map(port=>({Config:{Labels:{'com.docker.compose.project':state.projectName,'com.webapi.runtime.owner':state.ownerId}},NetworkSettings:{Ports:{'8080/tcp':[{HostIp:'127.0.0.1',HostPort:String(port)}]}}}));
 await assertPorts(state,{inspect:async()=>resources});
});
test('stopNeverDeletesVolumes',async t=>{const f=await fixture(t);await initializeRuntime(f.options,f.deps);f.calls.length=0;const before=await fingerprints(f.options.directory);await operateRuntime('stop',await loadState(f.options.directory),{...f.deps,directory:f.options.directory});assert.deepEqual(f.calls,[['stop']]);assert.deepEqual(await fingerprints(f.options.directory),before);});
test('failedMigrationDoesNotStartApplication',async t=>{const f=await fixture(t);f.deps.prepareContext=async()=>({compose:async(...args)=>{f.calls.push(args);if(args.includes('migrator'))throw Error('migration failed');return{stdout:'',exitCode:0};}});await assert.rejects(initializeRuntime(f.options,f.deps),/migration/);assert.ok(!f.calls.some(a=>a.includes('control-plane')));assert.equal((await loadState(f.options.directory)).initialized,false);});
test('completeBootstrapDeletesOnlyOwnedPasswordFile',async t=>{const f=await fixture(t);await initializeRuntime(f.options,f.deps);await assert.rejects(completeBootstrap(await loadState(f.options.directory),{directory:f.options.directory,credentialsSaved:false}),/saved/i);await completeBootstrap(await loadState(f.options.directory),{directory:f.options.directory,credentialsSaved:true});const names=await fs.readdir(path.join(f.options.directory,'secrets'));assert.ok(!names.includes('bootstrap-password'));assert.ok(names.includes('postgres-password'));});
test('invalidPasswordFileDoesNotLeaveIncompleteSecretSet',async t=>{const f=await fixture(t);const passwordFile=path.join(path.dirname(f.options.directory),'input-password');await fs.writeFile(passwordFile,'short',{mode:0o600});await assert.rejects(initializeRuntime({...f.options,passwordFile},f.deps),/password/i);await assert.rejects(fs.access(path.join(f.options.directory,'secrets')));await fs.writeFile(passwordFile,'valid-password-123456789',{mode:0o600});await initializeRuntime({...f.options,passwordFile},f.deps);assert.equal((await loadState(f.options.directory)).initialized,true);});
test('missingWholeInitializedSecretDirectoryNeverRegenerates',async t=>{const f=await fixture(t);await initializeRuntime(f.options,f.deps);await fs.rm(path.join(f.options.directory,'secrets'),{recursive:true});f.calls.length=0;await assert.rejects(initializeRuntime(f.options,f.deps),/secret|restore/i);await assert.rejects(fs.access(path.join(f.options.directory,'secrets')));assert.equal(f.calls.length,0);});
test('portConflictCanBeRetriedWithExplicitPortsBeforeResourcesExist',async t=>{const f=await fixture(t);const checked=[];f.deps.inspectResources=async()=>[];f.deps.assertPorts=async s=>{checked.push(s.ports.console);if(s.ports.console===4192)throw Error('occupied');};await assert.rejects(initializeRuntime(f.options,f.deps),/occupied/);const newPorts={console:14190,gatewayA:14196,gatewayB:14197};await initializeRuntime({...f.options,ports:newPorts},f.deps);assert.deepEqual(checked,[4192,14190]);assert.deepEqual((await loadState(f.options.directory)).ports,newPorts);await assert.rejects(initializeRuntime({...f.options,ports:{...newPorts,console:14191}},f.deps),/port.*change|change.*port/i);});
test('startReportsObservedFailureRatherThanConfiguredRegistration',async t=>{const f=await fixture(t);let state=await initializeRuntime(f.options,f.deps);const {saveState}=await import('../../scripts/runtime/state.mjs');state={...state,binding:{environmentId:randomUUID(),nodeNames:['local-gateway-a','local-gateway-b'],allowedOrigins:[]},bindingPhase:'Applied'};await saveState(f.options.directory,state);const observed={phase:'Degraded',services:[{name:'gateway-a',state:'Restarting'}],nodes:[]};const result=await operateRuntime('start',state,{...f.deps,directory:f.options.directory,getStatus:async()=>observed});assert.deepEqual(result,observed);});
test('cache volume preparation on start removes the transient bootstrap volume',async t=>{const f=await fixture(t);let removed=0;f.deps.removeBootstrapVolume=async()=>{removed++;};f.deps.prepareContext=async()=>({cacheSupported:true,compose:async(...args)=>{f.calls.push(args);return{stdout:'',exitCode:0};}});const state=await initializeRuntime(f.options,f.deps);assert.equal(removed,1);await operateRuntime('start',state,{...f.deps,directory:f.options.directory,getStatus:async()=>({phase:'Unconfigured'})});assert.equal(removed,2);assert.equal(f.calls.filter(a=>a.includes('--bootstrap')).length,1);});
test('supportedSecuritySynchronizesProxyAfterConsoleStartBeforeReadiness',async t=>{const f=await fixture(t);f.deps.prepareContext=async()=>({securitySupported:true,compose:async(...args)=>{f.calls.push(args);return{stdout:'',exitCode:0};}});f.deps.synchronizeProxy=async()=>f.calls.push(['security-proxy-sync']);f.deps.wait=async()=>f.calls.push(['readiness']);const state=await initializeRuntime(f.options,f.deps);let sync=f.calls.findIndex(a=>a[0]==='security-proxy-sync');assert.ok(sync>f.calls.findIndex(a=>a[0]==='up'&&a.includes('console')));assert.ok(sync<f.calls.findIndex(a=>a[0]==='readiness'));f.calls.length=0;await operateRuntime('restart',state,{...f.deps,directory:f.options.directory,getStatus:async()=>({phase:'Unconfigured'})});sync=f.calls.findIndex(a=>a[0]==='security-proxy-sync');assert.ok(sync>f.calls.findIndex(a=>a[0]==='restart'&&a.includes('console')));assert.ok(sync<f.calls.findIndex(a=>a[0]==='readiness'));});
test('incomplete restore blocks initialize and start but allows containment stop',async t=>{const f=await fixture(t),state=await initializeRuntime(f.options,f.deps);await fs.writeFile(path.join(f.options.directory,'restore-pending.json'),JSON.stringify({ownerId:state.ownerId,projectName:state.projectName}),{mode:0o600});f.calls.length=0;await assert.rejects(initializeRuntime(f.options,f.deps),/restore.*pending|restore.*incomplete/i);await assert.rejects(operateRuntime('start',state,{...f.deps,directory:f.options.directory}),/restore.*pending|restore.*incomplete/i);assert.equal(f.calls.length,0);await operateRuntime('stop',state,{...f.deps,directory:f.options.directory});assert.deepEqual(f.calls,[['stop']]);});
test('new evidence volume is attested only for its first initialization',async t=>{const f=await fixture(t);const checks=[];f.deps.prepareContext=async()=>({migrationEvidenceSupported:true,compose:async(...args)=>{f.calls.push(args);return{stdout:'',exitCode:0};}});f.deps.migrationEvidenceMayBeCreated=async()=>true;f.deps.prepareMigrationEvidenceVolume=async(_state,{allowCreate,directory})=>{assert.equal(directory,f.options.directory);checks.push(allowCreate);return true;};f.deps.markMigrationEvidenceVolumeReady=async()=>f.calls.push(['evidence-ready']);await initializeRuntime(f.options,f.deps);const init=f.calls.find(args=>args.includes('init-volumes'));assert.deepEqual(checks,[true]);assert.ok(init.includes('WEBAPI_MIGRATION_EVIDENCE_NEW_VOLUME=1'));assert.ok(f.calls.findIndex(a=>a[0]==='evidence-ready')<f.calls.findIndex(a=>a.includes('migrator')));});
test('missing retained evidence blocks start before any container operation',async t=>{const f=await fixture(t);f.deps.prepareContext=async()=>({migrationEvidenceSupported:true,compose:async(...args)=>{f.calls.push(args);return{stdout:'',exitCode:0};}});f.deps.migrationEvidenceMayBeCreated=async()=>true;f.deps.prepareMigrationEvidenceVolume=async(_state,{allowCreate})=>{if(!allowCreate)throw Error('evidence volume missing');return true;};f.deps.markMigrationEvidenceVolumeReady=async()=>{};const state=await initializeRuntime(f.options,f.deps);f.calls.length=0;await assert.rejects(operateRuntime('start',state,{...f.deps,directory:f.options.directory}),/evidence volume missing/);assert.deepEqual(f.calls,[]);});

test('a failed evidence-enabled migration leaves a durable pending barrier and is not rerun',async t=>{
 const f=await fixture(t,{retain:true});let attempts=0;
 f.deps.prepareContext=async()=>({migrationEvidenceSupported:true,compose:async(...args)=>{f.calls.push(args);if(args.includes('migrator')){attempts++;throw Error('synthetic migration interruption');}return{stdout:'',exitCode:0};}});
 f.deps.migrationEvidenceMayBeCreated=async()=>true;f.deps.prepareMigrationEvidenceVolume=async()=>true;f.deps.markMigrationEvidenceVolumeReady=async()=>{};
 await assert.rejects(initializeRuntime(f.options,f.deps),/interruption/);
 const pending=path.join(f.options.directory,'migration-attempt-pending.json');assert.ok((await fs.stat(pending)).isFile());
 const before=await fs.readFile(pending,'utf8');f.calls.length=0;
 await assert.rejects(initializeRuntime(f.options,f.deps),/pending|review/i);
 assert.equal(attempts,1);assert.deepEqual(f.calls,[]);assert.equal(await fs.readFile(pending,'utf8'),before);
});

test('a modified pending marker is retained and never cleared after migration',async t=>{
 const f=await fixture(t,{retain:true});
 f.deps.prepareContext=async()=>({migrationEvidenceSupported:true,compose:async(...args)=>{
  f.calls.push(args);
  if(args.includes('migrator')){
   const marker=path.join(f.options.directory,'migration-attempt-pending.json');
   const content=await fs.readFile(marker,'utf8');await fs.writeFile(marker,content.replace('"schemaVersion":1','"schemaVersion":2'));
   const future=new Date(Date.now()+10000);await fs.utimes(marker,future,future);
  }
  return{stdout:'',exitCode:0};
 }});
 f.deps.migrationEvidenceMayBeCreated=async()=>true;f.deps.prepareMigrationEvidenceVolume=async()=>true;f.deps.markMigrationEvidenceVolumeReady=async()=>{};
 await assert.rejects(initializeRuntime(f.options,f.deps),/identity changed/i);
 const pending=path.join(f.options.directory,'migration-attempt-pending.json');assert.match(await fs.readFile(pending,'utf8'),/"schemaVersion":2/);
 assert.ok(!f.calls.some(args=>args[0]==='up'&&args.includes('control-plane')));
});

test('port selection survives a resource-producing failed installation and retry',async t=>{
 const f=await fixture(t), owned=[];
 f.deps.inspectResources=async()=>owned;
 f.deps.assertPorts=async()=>{throw Error('original port occupied');};
 await assert.rejects(initializeRuntime(f.options,f.deps),/original port occupied/);
 const proposed={...f.options,ports:{console:16432}};
 f.deps.assertPorts=async()=>{};
 const compose=f.deps.prepareContext;
 let interrupt=true;
 f.deps.prepareContext=async(directory,state,release)=>{
  const ctx=await compose(directory,state,release);
  return {...ctx,compose:async(...args)=>{
   if(args.at(-1)==='init-volumes'&&!owned.length)owned.push({Kind:'volume',Name:state.projectName+'_pg',Labels:{'com.docker.compose.project':state.projectName,'com.webapi.runtime.owner':state.ownerId}});
   if(interrupt&&args.includes('postgres')){interrupt=false;throw Error('database offline');}
   return ctx.compose(...args);
  }};
 };
 await assert.rejects(initializeRuntime(proposed,f.deps),/database offline/);
 assert.equal((await loadState(f.options.directory)).ports.console,16432);
 await assert.rejects(initializeRuntime({...proposed,ports:{console:16433}},f.deps),/Cannot change runtime ports/);
 const recovered=await initializeRuntime(proposed,f.deps);
 assert.equal(recovered.initialized,true);assert.equal(recovered.ports.console,16432);
 assert.equal(owned.length,1);
});
