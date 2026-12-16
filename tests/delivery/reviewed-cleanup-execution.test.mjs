import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, randomUUID, sign} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as cleanup from '../../scripts/delivery/reviewed-cleanup.mjs';
import {writeScenarioProof} from '../../scripts/delivery/scenario-evidence.mjs';
import {rememberRestoreResult,recordCloneAttempt} from '../../scripts/delivery/clone-attempt-evidence.mjs';
import {initializeState,saveState} from '../../scripts/runtime/state.mjs';
import {restoreVolumeIdentity} from '../../scripts/runtime/docker.mjs';
import {createRestoreIntent,writeRestoreReference,writeRestoreCompletion} from '../../scripts/runtime/restore-intent.mjs';
import {freezeRestoreInputs} from '../../scripts/runtime/restore-input-snapshot.mjs';
import {requireRestoreStorageProof,persistRestoreStorageProof} from '../../scripts/runtime/restore-storage-budget.mjs';
import {dataVolumes,deliveryServices,deliveryVolumeNames,restoreWritableVolumeNames} from '../../scripts/runtime/acceptance-backup.mjs';
import {validRetainedEvidence} from '../../scripts/runtime/evidence-retention.mjs';
import {pipelineFixture,promotionFixture} from './retained-proof-fixtures.mjs';

const json=value=>JSON.stringify(value)+'\n';
const hash=data=>createHash('sha256').update(data).digest('hex');
const keys=generateKeyPairSync('ed25519');
const quotaId=hash('dedicated');
const budget={maxTargetBytes:1000000,minTargetFreeBytes:100,maxSnapshotBytes:1000000,minHostFreeBytes:100};
async function write(root,name,bytes) {
 const file=path.join(root,name);
 await fs.mkdir(path.dirname(file),{recursive:true,mode:0o700});
 await fs.writeFile(file,bytes,{mode:0o600,flag:'wx'});
 return hash(bytes);
}

async function retained(root,projectName,release,volumes,resources,restoreIntent,restorePendingSourceOwnerId) {
 const directory=path.join(root,projectName);
 const state=await initializeState(directory,{projectName,bootstrapUsername:'synthetic',requireFresh:true,restoreIntent,restorePendingSourceOwnerId});
 state.initialized=true;
 state.releaseId=release.sourceRevision;
 await saveState(directory,state);
 const {ownerId}=state,nonce=hash(ownerId);
 await write(directory,'release.json',json(release));
 await write(directory,'migration-evidence-provision.json',json({
   schemaVersion:1,ownerId,projectName,volumeName:projectName+'_migration-evidence',nonce,phase:'Ready'
 }));
 await write(directory,'secrets/password','private-fixture-value');
 await write(directory,'delivery-private/node-a','private-fixture-value');
 const labels={'com.docker.compose.project':projectName,'com.webapi.runtime.owner':ownerId};
 const identities={};
 for(const name of volumes) {
   const full=projectName+'_'+name,Mountpoint=path.join(root,'store',full,'_data');
   await write(Mountpoint,'data','volume-contents');
   const volume={Kind:'volume',Name:full,Driver:'local',Scope:'local',CreatedAt:'2026-01-01T00:00:00Z',
     Options:null,Mountpoint,Labels:{...labels,'com.docker.compose.volume':name,
       [name==='migration-evidence'?'com.webapi.migration.evidence-nonce':'com.webapi.restore.creation-nonce']:nonce}};
   identities[name]=restoreVolumeIdentity(volume);
   resources.push(volume);
 }
 resources.push({Kind:'network',Id:hash(directory),Name:projectName+'_default',Driver:'bridge',Scope:'local',
     Labels:{...labels,'com.docker.compose.network':'default'},Containers:{}},
   {Kind:'container',Name:'/'+projectName+'-control-plane-1',Id:hash(projectName),Image:release.imageId,Mounts:[],
    State:{Status:'exited',Running:false,Pid:0,Paused:false,Restarting:false,Dead:false},
    Config:{Labels:{...labels,'com.docker.compose.service':'control-plane'}}});
 return {state,identities,record:{projectName,directory,ownerId,retainedForReview:true,ownerVerified:true,
   directoryRetained:true,remainingOwnedResources:volumes.length+2}};
}

// The only Docker transport in these tests is this in-memory inventory.
function isolatedEngine(resources) {
 const calls=[];
 const host={readTrustedKey:async()=>keys.publicKey,quotaId,calls,
  async connect(){
   return {quotaId:host.quotaId,run:async args=>{
     const kind=args[0]==='ps'?'container':args[0];
     const items=resources.filter(r=>r.Kind===kind),id=r=>r.Id??r.Name;
     if(args[0]==='ps'||args[1]==='ls')return {stdout:items.map(id).join('\n')};
     if(args[1]==='inspect')return {stdout:JSON.stringify(items.filter(r=>args.includes(id(r))))};
     assert.deepEqual(args,[kind,'rm',args[2]]);
     assert(['container','network'].includes(kind)&&/^[a-f0-9]{64}$/.test(args[2]));
     const current=items.find(r=>r.Id===args[2]);
     assert(current);
     calls.push(args);
     if(host.failAt===calls.length)throw Error('synthetic remove failure');
     if(!host.ignore)resources.splice(resources.indexOf(current),1);
     await host.afterRemove?.();
     return {stdout:args[2]};
   }};
  }};
 return host;
}

async function fixture(t,{pipeline=false,change=()=>{}}={}) {
 const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'review-'));
 t.after(()=>fs.rm(root,{recursive:true}));
 const {proof,files}=pipeline?pipelineFixture():promotionFixture();
 const evidenceDirectory=path.join(root,'proof');
 for(const [name,bytes] of Object.entries(files))await write(evidenceDirectory,name,bytes);
 const options={evidenceDirectory,dockerSocket:'/sample/docker.sock',quotaSocket:'/sample/quota.sock'};
 const applications=proof.build.packageDigests??proof.build.applications;
 proof.build.packageDigests=applications;
 proof.build.staticDigests??={'console/dist/index.html':hash('index')};
 const release={schemaVersion:1,configVersion:1,sourceRevision:proof.sourceRevision,imageId:proof.build.imageId,
   applications,staticFiles:proof.build.staticDigests,dependencyImages:{redis:'redis@sha256:'+hash('redis')}};
 const delivery={services:deliveryServices,volumes:deliveryVolumeNames};
 const manifest={schemaVersion:1,sourceRevision:proof.sourceRevision,delivery,files:{}};
 const archives=[...dataVolumes,...deliveryVolumeNames,'verification-reports','migration-evidence'];
 const names=['runtime.json','release.json','delivery-runtime.json','secrets/postgres-password','postgres.dump',...archives.map(n=>n+'.tar')];
 if(pipeline){
   manifest.pipeline={stageGroups:[
     {type:'PipelineStageGroup',order:1,kind:'Source',environmentId:'test',services:['gateway-a','gateway-b'],volumes:['lkg-a','lkg-b']},
     {type:'PipelineStageGroup',order:2,kind:'Production',environmentId:'prod',...delivery}]};
   names.push('pipeline-runtime.json');
 }
 for(const n of names)manifest.files[n]=hash(n);
 const volumes=restoreWritableVolumeNames(manifest),resources=[];
 const name=()=>'webapi-enterprise-local-test-'+randomUUID();
 const source=await retained(root,name(),release,volumes,resources);
 const projectName=name(),directory=path.join(root,projectName);
 if(pipeline)manifest.pipeline.ownerId=source.state.ownerId;
 const backup=path.join(source.record.directory,pipeline?'pipeline-backup':'backup');
 const contents={'runtime.json':source.state,'release.json':release,'delivery-runtime.json':delivery,'pipeline-runtime.json':manifest.pipeline};
 for(const n of names)manifest.files[n]=await write(backup,n,contents[n]?json(contents[n]):n);
 const manifestSha256=await write(backup,'backup-manifest.json',json(manifest));
 const provider=async({budget,...data})=>({schemaVersion:1,kind:'enforced-hard-quota',quotaId,quotaBytes:900000,
   availableBytes:1000000,evidenceDigest:hash(data.phase),...data});
 const parameters={projectName,directory,budget,volumeNames:volumes,provider};
 let previous=await requireRestoreStorageProof({...parameters,phase:'preflight'});
 const intent=await createRestoreIntent(root,previous);
 const snapshot=await freezeRestoreInputs(backup,root,manifest,{budget,operationId:previous.operationId});
 await persistRestoreStorageProof(snapshot.directory,previous);
 const clone=await retained(root,projectName,release,volumes,resources,intent,source.state.ownerId);
 await writeRestoreReference(directory,clone.state,intent,snapshot.directory);
 for(const phase of ['before-initialization','before-extraction']){
   previous=await requireRestoreStorageProof({...parameters,ownerId:clone.state.ownerId,volumeIdentities:clone.identities,phase,previous});
   await persistRestoreStorageProof(snapshot.directory,previous);
   await persistRestoreStorageProof(directory,previous);
 }
 await writeRestoreCompletion(directory,clone.state,intent,snapshot.directory);
 await fs.unlink(path.join(directory,'restore-pending.json'));
 Object.assign(proof,{executionPassed:true,isolatedAcceptance:false,phase:'awaiting-retained-fixture-review',
   projectName:source.state.projectName,cleanup:source.record});
 const b=proof.backupRestore;
 Object.assign(b,{sourceOwnerId:source.state.ownerId,ownerId:clone.state.ownerId,cloneDirectory:directory,
   cloneProjectName:projectName,cloneCleanup:clone.record,sourceEvidenceSupported:true,
   [pipeline?'databaseSha256':'databaseHash']:manifest.files['postgres.dump'],
   [pipeline?'reportsArchiveSha256':'reportsArchiveHash']:manifest.files['verification-reports.tar']});
 if(pipeline){
   b.manifestSha256=manifestSha256;
   b.stageGroups.forEach(g=>g.ownerId=b.ownerId);
   const ok={passed:true,status:'Verified'};
   proof.originalPreservation={...ok,beforeClose:ok,afterClose:ok};
   proof.cleanup.originalRuntimeUntouched=true;
 }
 const attempt={scope:pipeline?'pipeline-cold-restore':'promotion',cloneDirectory:directory,cloneProjectName:projectName};
 rememberRestoreResult(attempt,{restoreComplete:true,restoreInputs:snapshot.directory});
 proof[pipeline?'backupRestoreAttempt':'cloneAttempt']=await recordCloneAttempt(attempt,{failed:false});
 for(const shot of (pipeline?proof.browser:proof).screenshots)shot.visuallyInspected=false;
 change(proof);
 await writeScenarioProof(evidenceDirectory,proof);
 const host=isolatedEngine(resources);
 return {root,source,clone,resources,options,host,proof,backup,snapshot};
}

async function approval(f,{key=keys.privateKey,now=Date.now(),change=()=>{}}={}){
 const plan=await cleanup.reviewCleanup(f.options,f.host);
 assert.equal(plan.status,'AwaitingApproval');
 assert.equal(plan.canExecute,false);
 const approvedPlanSha256=cleanup.digestReviewPlan(plan);
 const statement=cleanup.cleanupStatement({approvedPlanSha256,recordSha256:hash('independent-observation'),
   issuedAt:now-10000,expiresAt:now+300000});
 change(statement);
 const signature=sign(null,Buffer.from(JSON.stringify(statement)),key).toString('base64');
 await write(f.root,'approval.json',json({statement,signature}));
 return {...f.options,approvedPlanSha256,approvalFile:path.join(f.root,'approval.json')};
}
const marker=(f,stage)=>path.join(f.options.evidenceDirectory,'reviewed-cleanup.'+stage+'.json');
const absent=file=>assert.rejects(fs.lstat(file),{code:'ENOENT'});

for(const pipeline of [false,true])test((pipeline?'pipeline':'promotion')+' verifies both stopped fixtures, preserves data and emits a separate receipt',async t=>{
 const f=await fixture(t,{pipeline}),original=await fs.readFile(path.join(f.options.evidenceDirectory,'proof.json'));
 const options=await approval(f);
 const result=await cleanup.executeReviewedCleanup(options,f.host);
 assert.equal(result.status,'Completed');
 assert.equal(result.formalAcceptance,false);
 assert.equal(result.cleanupVerified,true);
 assert.equal(f.host.calls.length,4);
 assert(f.resources.every(r=>r.Kind==='volume'));
 for(const name of ['source','clone']){
   const retained=result[name];
   assert(validRetainedEvidence(retained,f[name].state.projectName));
   assert.equal(retained.secretFilesRemaining,2);
   assert.equal(retained.remainingOwnedResources,retained.volumesRemaining);
 }
 assert(!JSON.stringify(result).includes('private-fixture-value'));
 assert.deepEqual(await fs.readFile(path.join(f.options.evidenceDirectory,'proof.json')),original);
 assert.deepEqual(JSON.parse(await fs.readFile(marker(f,'completed'))),result);
 assert.deepEqual(await cleanup.verifyReviewedCleanup(f.options,f.host),result);
 await assert.rejects(cleanup.executeReviewedCleanup(options,f.host));
 await fs.writeFile(path.join(f.resources[0].Mountpoint,'data'),'changed');
 await assert.rejects(cleanup.verifyReviewedCleanup(f.options,f.host));
 assert.equal(f.host.calls.length,4);
});

for(const [reason,damage] of Object.entries({
 'a forged signature':{key:generateKeyPairSync('ed25519').privateKey},
 'a stale approval':{now:Date.now()-400000},
 'an unrelated plan':{change:s=>s.approvedPlanSha256=hash('other')},
 'an incomplete review':{change:s=>delete s.recordSha256}
}))test('rejects '+reason+' before journaling',async t=>{
 const f=await fixture(t),options=await approval(f,damage);
 await assert.rejects(cleanup.executeReviewedCleanup(options,f.host));
 await absent(marker(f,'started'));
 assert.equal(f.host.calls.length,0);
});

test('an unsupported business claim, changed original runtime or reversed snapshot never qualifies',async t=>{
 for(const change of [p=>p.source.nodes[0].acknowledged=false,p=>p.cloneAttempt.retainedRestoreInputs='/other',
   p=>p.backupRestore.databaseHash=hash('different')]){
   const f=await fixture(t,{change});
   await assert.rejects(cleanup.reviewCleanup(f.options,f.host));
   assert.equal(f.host.calls.length,0);
 }
 const f=await fixture(t,{pipeline:true,change:p=>p.originalPreservation.beforeClose.status='Unknown'});
 await assert.rejects(cleanup.reviewCleanup(f.options,f.host));
});

for(const [reason,change] of Object.entries({
 'a conflicting release manifest':async f=>{
   const file=path.join(f.clone.record.directory,'release.json');
   const release=JSON.parse(await fs.readFile(file));
   release.applications={unexpected:hash('another')};
   await fs.writeFile(file,json(release));
   await assert.rejects(cleanup.reviewCleanup(f.options,f.host));
 },
 'foreign workload':f=>f.resources.push({Kind:'container',Id:hash('alien'),Config:{Labels:{}}}),
 'running service':f=>f.resources.find(r=>r.Kind==='container').State.Running=true,
 'an extra writable bind':f=>f.resources.find(r=>r.Kind==='container').Mounts.push({Type:'bind',RW:true,Source:'/private'}),
 'migration pending':f=>write(f.clone.record.directory,'migration-attempt-pending.json','{}'),
 'unverified mount':f=>f.resources.find(r=>r.Kind==='container').Mounts.push({Type:'volume',Name:'foreign'}),
 'daemon drift':f=>f.host.quotaId=hash('other'),
 'volume content drift':f=>fs.writeFile(path.join(f.resources[0].Mountpoint,'data'),'changed'),
 'source archive drift':f=>fs.writeFile(path.join(f.backup,'pg.tar'),'changed'),
 'quota evidence drift':f=>fs.writeFile(path.join(f.snapshot.directory,'.webapi-restore-quota-before-extraction.json'),'{}'),
 'a symlink':f=>fs.symlink(f.backup,path.join(f.resources[0].Mountpoint,'other')),
 'an altered binary':f=>fs.writeFile(path.join(f.options.evidenceDirectory,'gateway.dll'),'changed'),
 'restore linkage loss':f=>fs.unlink(path.join(f.snapshot.directory,'restore-destination-reference.json'))
}))test('no deletion after '+reason,async t=>{
 const f=await fixture(t),options=await approval(f);
 await change(f);
 await assert.rejects(cleanup.executeReviewedCleanup(options,f.host));
 await absent(marker(f,'started'));
 assert.equal(f.host.calls.length,0);
});

for(const mode of ['ignore','drift','failure'])test('partial cleanup is held without retry on '+mode,async t=>{
 const f=await fixture(t),options=await approval(f);
 if(mode==='ignore')f.host.ignore=true;
 if(mode==='drift')f.host.afterRemove=()=>fs.writeFile(path.join(f.resources[0].Mountpoint,'data'),'modified');
 if(mode==='failure')f.host.failAt=2;
 await assert.rejects(cleanup.executeReviewedCleanup(options,f.host));
 await fs.access(marker(f,'started'));
 assert.equal(JSON.parse(await fs.readFile(marker(f,'failed'))).cleanupVerified,false);
 await absent(marker(f,'completed'));
 await assert.rejects(cleanup.verifyReviewedCleanup(f.options,f.host));
 await assert.rejects(cleanup.executeReviewedCleanup(options,f.host));
 assert.equal(f.host.calls.length,mode==='failure'?2:1);
});

test('concurrent executions have a single winner',async t=>{
 const f=await fixture(t),options=await approval(f);
 const results=await Promise.allSettled([0,1].map(()=>cleanup.executeReviewedCleanup(options,f.host)));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 assert.equal(f.host.calls.length,4);
});

test('review rejects a build different from the restored release even if observations agree',async t=>{
 const f=await fixture(t,{pipeline:true,change:p=>{
   p.build.packageDigests=p.build.observedPackageDigests={'different':hash('other')};
 }});
 await assert.rejects(cleanup.reviewCleanup(f.options,f.host));
 assert.deepEqual(f.host.calls,[]);
});

test('a stopped redis service may keep its anonymous data volume, which must survive verification',async t=>{
 const f=await fixture(t);
 const container=structuredClone(f.resources.find(r=>r.Kind==='container'));
 const volume=structuredClone(f.resources.find(r=>r.Kind==='volume'));
 volume.Labels={};
 volume.Name=hash('redis-anonymous');
 volume.Mountpoint=path.join(f.root,'store',volume.Name,'_data');
 await write(volume.Mountpoint,'example','retained');
 container.Id=hash('redis-container');
 container.Image='sha256:'+hash('redis-image');
 container.Name=container.Name.replace('-control-plane-','-redis-');
 container.Config.Labels['com.docker.compose.service']='redis';
 container.Config.Image='redis@sha256:'+hash('redis');
 container.Mounts=[{Type:'volume',Name:volume.Name,Source:volume.Mountpoint,Destination:'/data',RW:true}];
 f.resources.push(volume,container);
 // Retained resource counts are part of the original evidence.
 const evidenceDirectory=path.join(f.root,'redis-proof');
 await fs.cp(f.options.evidenceDirectory,evidenceDirectory,{recursive:true,filter:file=>!file.endsWith('.json')});
 f.options.evidenceDirectory=evidenceDirectory;
 f.proof.cleanup.remainingOwnedResources++;
 await writeScenarioProof(evidenceDirectory,f.proof);
 const result=await cleanup.executeReviewedCleanup(await approval(f),f.host);
 assert.equal(result.anonymousVolumesRemaining,1);
 assert.equal(f.host.calls.length,5);
 assert.equal(await fs.readFile(path.join(volume.Mountpoint,'example'),'utf8'),'retained');
 assert.deepEqual(await cleanup.verifyReviewedCleanup(f.options,f.host),result);
});

test('a changed engine on the last inventory check blocks the next command',async t=>{
 const f=await fixture(t),options=await approval(f);
 const connect=f.host.connect;
 let scans=0;
 f.host.connect=async()=>{
   const engine=await connect();
   if(++scans===4)return {...engine,quotaId:hash('replaced during scan')};
   return engine;
 };
 await assert.rejects(cleanup.executeReviewedCleanup(options,f.host),/engine or inventory/);
 assert.equal(f.host.calls.length,0);
 await fs.access(marker(f,'failed'));
});

test('an edited final receipt cannot replace an observed remaining count',async t=>{
 const f=await fixture(t);
 const result=await cleanup.executeReviewedCleanup(await approval(f),f.host);
 result.clone.secretFilesRemaining=0;
 await fs.writeFile(marker(f,'completed'),json(result));
 await assert.rejects(cleanup.verifyReviewedCleanup(f.options,f.host),/receipt/);
 assert.equal(f.host.calls.length,4);
});

test('the isolated build seed is only preserved, and cannot serve a running or stopped fixture',async t=>{
 const f=await fixture(t),Name='webapi-enterprise-core-test_nuget-test';
 const Mountpoint=path.join(f.root,'store',Name,'_data');
 await write(Mountpoint,'package','unchanged');
 const seed={Kind:'volume',Name,Mountpoint,Driver:'local',Scope:'local',Options:null,Labels:{},CreatedAt:'2026-01-01T00:00:00Z'};
 f.resources.push(seed);
 const container=f.resources.find(r=>r.Kind==='container');
 container.Mounts.push({Type:'volume',Source:Mountpoint,Name,Destination:'/data',RW:false});
 await assert.rejects(cleanup.reviewCleanup(f.options,f.host));
 container.Mounts=[];
 const result=await cleanup.executeReviewedCleanup(await approval(f),f.host);
 assert.equal(result.retainedBuildSeed,Name);
 assert.equal(result.anonymousVolumesRemaining,0);
 assert.equal(f.host.calls.length,4);
 assert.equal(await fs.readFile(path.join(Mountpoint,'package'),'utf8'),'unchanged');
 assert.deepEqual(await cleanup.verifyReviewedCleanup(f.options,f.host),result);
});
