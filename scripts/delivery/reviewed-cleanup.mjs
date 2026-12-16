import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,verify} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {withRestoreTargetLock,syncDirectory} from '../runtime/restore-target-lock.mjs';
import {validRetainedEvidence} from '../runtime/evidence-retention.mjs';
import {reviewInputs,isHash,readRecord,requireReview as check} from './reviewed-cleanup-inputs.mjs';
import {inventory,reviewInventory,localReviewHost} from './reviewed-cleanup-engine.mjs';
import {pathToFileURL} from 'node:url';
import {readScenarioProof} from './scenario-evidence.mjs';
import {loadState} from '../runtime/state.mjs';
import {loadRelease} from '../runtime/lifecycle.mjs';
import {inspectResources,docker} from '../runtime/docker.mjs';
import {ownedResourceSnapshot,ownedResourceDigest} from '../runtime/owned-resource-snapshot.mjs';
import {cleanupDirectoryIdentity,assertTrustedRestoreParent} from '../runtime/restore-target-lock.mjs';
import {assertRestoreComplete} from '../account-credential/clone-restore.mjs';
import {readCompletedRestoreEvidence} from '../runtime/restore-intent.mjs';
import {prepareMigrationEvidenceVolume} from '../runtime/migration-evidence-volume.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const projectPattern=/^webapi-enterprise-local-test-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const ownerPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const digestReviewPlan=plan=>hash(plan);
export function localDockerEnvironment(input=process.env){const env={...input};for(const name of ['DOCKER_HOST','DOCKER_CONTEXT','DOCKER_TLS','DOCKER_TLS_VERIFY','DOCKER_CERT_PATH'])delete env[name];return env;}
async function explicitLocalInspection(socket){
 if(typeof socket!=='string'||!path.isAbsolute(socket)||/[\u0000\r\n]/.test(socket))throw Error('Explicit local Unix Docker socket is required');
 if(!/^\/[a-zA-Z0-9/._-]+$/.test(socket))throw Error('Unsafe local Docker socket path');
 let info;try{info=await fs.lstat(socket);}catch{throw Error('Explicit local Unix Docker socket is unavailable');}
 if(!info.isSocket()||info.isSymbolicLink()||![0,process.getuid()].includes(info.uid)||await fs.realpath(socket)!==socket)throw Error('Unsafe local Docker socket');
 await assertTrustedRestoreParent(path.dirname(socket));
 const assertSocket=async()=>{const current=await fs.lstat(socket);if(!current.isSocket()||current.dev!==info.dev||current.ino!==info.ino||current.uid!==info.uid)throw Error('Docker socket identity changed');};
 const env=localDockerEnvironment();
 const run=async(args,options={})=>{await assertSocket();const result=await docker(['--host','unix://'+socket,...args],{...options,env});await assertSocket();return result;};
 return {inspect:state=>inspectResources(state,run),transport:{kind:'UnixSocket',path:socket,dev:info.dev,ino:info.ino,uid:info.uid}};
}
async function validateTarget(record){
 const {directory,ownerId,projectName}=record??{};
 if(typeof directory!=='string'||!path.isAbsolute(directory)||path.basename(directory)!==projectName||!projectPattern.test(projectName??'')||!ownerPattern.test(ownerId??'')||record.retainedForReview!==true||record.ownerVerified!==true||record.directoryRetained!==true)throw Error('Reviewed fixture identity is incomplete');
 if(await fs.realpath(directory)!==directory)throw Error('Reviewed fixture path is not canonical');
}
async function observeTarget(record,revision,imageId,inspect){
 const {directory,ownerId,projectName}=record;
 const identity=await cleanupDirectoryIdentity(directory),state=await loadState(directory);
 if(!identity||state.ownerId!==ownerId||state.projectName!==projectName)throw Error('Reviewed fixture owner changed');
 await assertRestoreComplete(directory);
 const release=await loadRelease(path.join(directory,'release.json'));
 if(release.sourceRevision!==revision||release.imageId!==imageId)throw Error('Reviewed fixture release changed');
 const resources=await inspect(state),snapshot=ownedResourceSnapshot(state,resources),volumes=snapshot.filter(x=>x.kind==='volume').map(x=>x.id).sort();
 const evidence=snapshot.find(x=>x.kind==='volume'&&x.id===projectName+'_migration-evidence');
 if(!evidence||evidence.volumeKind!=='migration-evidence'||!/^[a-f0-9]{64}$/.test(evidence.evidenceNonce??''))throw Error('Migration evidence volume identity is required for reviewed cleanup');
 await prepareMigrationEvidenceVolume(state,{directory,inspect});
 const migrationPending=await fs.lstat(path.join(directory,'migration-attempt-pending.json')).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;});
 return {directory,projectName,ownerId,identity,stateSha256:hash(state),releaseSha256:hash(release),resourceSha256:ownedResourceDigest(state,resources),resources:snapshot,volumeNames:volumes,migrationPending,volumeContentQualification:'Unknown'};
}
async function verifiedProof(evidenceDirectory){
 if(typeof evidenceDirectory!=='string'||!path.isAbsolute(evidenceDirectory))throw Error('Absolute proof directory required');
 const root=await fs.realpath(evidenceDirectory);if(root!==evidenceDirectory)throw Error('Proof directory is not canonical');
 const proof=await readScenarioProof(root);
 if(proof?.evidencePersistence!=='verified'||proof.schemaVersion!==2||!['actual-isolated-cross-environment-promotion','actual-isolated-standard-pipeline'].includes(proof.classification)||proof.sourceVerified!==true||proof.executionPassed!==true||proof.isolatedAcceptance!==false||proof.phase!=='awaiting-retained-fixture-review'||proof.failure||proof.failureReason||proof.cleanupError||proof.secondaryFailures?.length||!/^[a-f0-9]{40}$/.test(proof.sourceRevision??'')||!/^sha256:[a-f0-9]{64}$/.test(proof.build?.imageId??'')||proof.build.sourceRevision!==proof.sourceRevision)throw Error('A complete, verified execution proof awaiting review is required');
 const backup=proof.backupRestore;
 if(backup?.passed!==true||backup.actual!==true||backup.sourceEvidenceSupported!==true||proof.cleanup?.projectName!==proof.projectName||backup.cloneCleanup?.projectName!==backup.cloneProjectName||backup.cloneCleanup?.directory!==backup.cloneDirectory||backup.sourceOwnerId!==proof.cleanup?.ownerId||backup.ownerId!==backup.cloneCleanup?.ownerId||backup.ownerId===backup.sourceOwnerId)throw Error('Source or restored clone proof is incomplete');
 await validateTarget(proof.cleanup);
 await validateTarget(backup.cloneCleanup);
 check(!proof.evidenceDirectory || proof.evidenceDirectory===root,'proof directory mismatch');
 const paths=[root,proof.cleanup.directory,backup.cloneDirectory];
 check(new Set(paths).size===3 && !paths.some(a=>paths.some(b=>a.startsWith(b+path.sep))),'overlapping fixtures or evidence');
 return proof;
}
export async function prepareReviewedCleanup({evidenceDirectory,dockerSocket},deps={}){
 const root=evidenceDirectory,proof=await verifiedProof(root),backup=proof.backupRestore;
 const local=deps.inspectResources?{inspect:deps.inspectResources,transport:{kind:'InjectedInspectionOnly'}}:await explicitLocalInspection(dockerSocket),inspect=local.inspect;
 const source=await observeTarget(proof.cleanup,proof.sourceRevision,proof.build.imageId,inspect),clone=await observeTarget(backup.cloneCleanup,proof.sourceRevision,proof.build.imageId,inspect);
 if(source.directory===clone.directory||source.ownerId===clone.ownerId)throw Error('Source and clone must be independent');
 let completion=null;try{completion=await readCompletedRestoreEvidence(clone.directory);if(completion.ownerId!==clone.ownerId||completion.projectName!==clone.projectName)completion=null;}catch{}
 return {schemaVersion:1,status:'Blocked',canExecute:false,formalAcceptance:false,evidenceDirectory:root,classification:proof.classification,sourceRevision:proof.sourceRevision,imageId:proof.build.imageId,proofSha256:hash(proof),proofIntegrity:'LocalReceiptOnly',executionQualification:'Unknown',cloneRestoreQualification:completion?'LocalEvidenceMatched':'Unknown',cloneRestoreEvidence:completion,transport:local.transport,daemonQualification:'Unknown',projectExclusivity:'Unknown',originalEnvironmentQualification:'Unknown',source,clone,
  blockers:['execution_provenance_unverified','positive_restore_chain_unverified','project_exclusivity_unverified','volume_contents_unverified','independent_review_required']};
}

// Keep the original, metadata-only preview strictly read-only. This second
// stage needs a pinned daemon and live verification of the original quota.
const scopes=['source','clone'];
const markers=['started','failed','completed'];
const journal=(root,stage)=>path.join(root,'reviewed-cleanup.'+stage+'.json');
async function noRecord(root,stage){
 const info=await fs.lstat(journal(root,stage)).catch(e=>{if(e.code!=='ENOENT')throw e;});
 check(!info,'existing cleanup record requires review');
}
async function record(root,stage,value){
 const handle=await fs.open(journal(root,stage),'wx',0o600);
 try{await handle.writeFile(JSON.stringify(value)+'\n');await handle.sync();}finally{await handle.close();}
 await syncDirectory(root);
}
async function locked(options,action){
 const root=options.evidenceDirectory,proof=await verifiedProof(root);
 const directories=[proof.cleanup.directory,proof.backupRestore.cloneDirectory].sort();
 for(const directory of directories){
   check(path.isAbsolute(directory) && projectPattern.test(path.basename(directory)) &&
     directory!==root && directories[0]!==directories[1],'untrusted fixture path');
   await assertTrustedRestoreParent(directory);
 }
 await assertTrustedRestoreParent(root);
 return withRestoreTargetLock(directories[0],()=>withRestoreTargetLock(directories[1],
   ()=>action(proof),{forceParent:true}),{forceParent:true});
}

async function observe(options,host,proof){
 const {evidenceDirectory:root,dockerSocket,quotaSocket}=options;
 const inputs=await reviewInputs(proof,root);
 const {quotaId,run}=await host.connect({dockerSocket,quotaSocket,restoreBudget:inputs.trace.restoreBudget});
 check(quotaId===inputs.trace.quotaId,'dedicated daemon or backing quota changed');
 const resources=await inventory(run,proof);
 const preview=await prepareReviewedCleanup(options,resources);
 check(hash(proof)===preview.proofSha256 && isDeepStrictEqual(inputs.completion,preview.cloneRestoreEvidence),
   'scenario changed during inspection');
 const state=await reviewInventory(preview,inputs,resources.resources);
 const plan={schemaVersion:2,status:'AwaitingApproval',formalAcceptance:false,canExecute:false,
   evidenceDirectory:root,evidenceIdentity:await cleanupDirectoryIdentity(root),classification:proof.classification,
   sourceRevision:proof.sourceRevision,imageId:proof.build.imageId,proofSha256:preview.proofSha256,
   restoreOperationId:inputs.completion.operationId,inputsSha256:hash(inputs),dockerSocket,quotaSocket,quotaId,...state};
 // Contents can take time to hash. Do not rely on an inventory taken before that scan.
 const fresh=await host.connect({dockerSocket,quotaSocket,restoreBudget:inputs.trace.restoreBudget});
 check(fresh.quotaId===quotaId && isDeepStrictEqual((await inventory(fresh.run,proof)).resources,resources.resources),
   'engine or inventory changed during review');
 return {plan,run:fresh.run};
}

function checkInitial(plan,proof){
 for(const scope of scopes){
   const initial=scope==='source'?proof.cleanup:proof.backupRestore.cloneCleanup;
   const targets=plan.actions.filter(a=>a.scope===scope);
   check(initial.remainingOwnedResources===plan[scope].volumes.length+targets.length &&
     targets.some(a=>a.kind==='container' && a.service==='control-plane') &&
     targets.filter(a=>a.kind==='network').length===1,'incomplete retained inventory');
 }
}
export async function reviewCleanup(options,host=localReviewHost){
 for(const name of markers)await noRecord(options.evidenceDirectory,name);
 const proof=await verifiedProof(options.evidenceDirectory);
 const {plan}=await observe(options,host,proof);
 checkInitial(plan,proof);
 return plan;
}

export function cleanupStatement({approvedPlanSha256,recordSha256,issuedAt,expiresAt}){
 return {purpose:'webapi.reviewed-cleanup.v1',approvedPlanSha256,recordSha256,issuedAt,expiresAt,
   confirmed:['execution-and-screenshots','source-backup-and-restore','original-runtime-isolated',
     'dedicated-engine-fenced-through-expiry','preserve-all-volumes-and-directories','remove-listed-stopped-resources-only']};
}
function approved(key,approval,expected,at){
 const {statement:s,signature}=approval;
 check(key.type==='public' && key.asymmetricKeyType==='ed25519' && isHash(s?.recordSha256) &&
   s.approvedPlanSha256===expected && isDeepStrictEqual(s,cleanupStatement(s)) &&
   Number.isSafeInteger(s.issuedAt) && Number.isSafeInteger(s.expiresAt) && Number.isSafeInteger(at) &&
   s.issuedAt<=at && at<s.expiresAt && s.expiresAt-s.issuedAt<=3600000 &&
   typeof signature==='string' && /^[A-Za-z0-9+/]{86}==$/.test(signature) &&
   verify(null,Buffer.from(JSON.stringify(s)),key,Buffer.from(signature,'base64')),'independent approval missing, expired or invalid');
}

function receipt(plan,started,completedAt){
 const result={schemaVersion:1,status:'Completed',cleanupVerified:true,formalAcceptance:false,
   planSha256:digestReviewPlan(plan),proofSha256:plan.proofSha256,startedSha256:hash(started),
   completedAt,removed:plan.actions,anonymousVolumesRemaining:plan.anonymous.length,retainedBuildSeed:plan.seed?.name??null};
 for(const scope of scopes){
   const {directory,projectName,ownerId,volumes,secrets}=plan[scope];
   result[scope]={directory,projectName,ownerId,retainedForEvidence:true,ownerVerified:true,
     directoryRetained:true,identityVerified:true,containersRemaining:0,networksRemaining:0,
     retainedVolumeNames:volumes.map(v=>v.name),volumesRemaining:volumes.length,
     remainingOwnedResources:volumes.length,secretFilesRemaining:secrets.files,volumeContentsSha256:hash(volumes)};
   check(validRetainedEvidence(result[scope],projectName),'invalid post-cleanup retention');
 }
 return result;
}

export async function executeReviewedCleanup(options={},host=localReviewHost){
 const {approvedPlanSha256:expected,approvalFile,evidenceDirectory:root}=options;
 check(isHash(expected) && path.isAbsolute(approvalFile??'') && options.dockerSocket && options.quotaSocket,
   'reviewed plan digest alone is not approval');
 const approval=JSON.parse(await readRecord(approvalFile,16384));
 const key=await host.readTrustedKey();
 approved(key,approval,expected,Date.now());
 return locked(options,async proof=>{
   for(const stage of markers)await noRecord(root,stage);
   const {plan}=await observe(options,host,proof);
   checkInitial(plan,proof);
   check(digestReviewPlan(plan)===expected,'plan changed');
   const started={schemaVersion:1,plan,approval,startedAt:Date.now()};
   approved(key,approval,expected,started.startedAt);
   await record(root,'started',started);
   let confirmed=0;
   try{
     // Recompute the whole expected remainder before each command and after
     // the last one. Never use Compose down, names, force, or volume deletion.
     for(let i=0;i<=plan.actions.length;i++){
       const current=await observe(options,host,proof);
       check(isDeepStrictEqual(current.plan,{...plan,actions:plan.actions.slice(i)}),'postcondition or resource identity changed');
       confirmed=i;
       check(isDeepStrictEqual(JSON.parse(await readRecord(journal(root,'started'))),started),'journal changed');
       approved(await host.readTrustedKey(),approval,expected,Date.now());
       if(i===plan.actions.length)break;
       const {kind,id}=plan.actions[i];
       check(['container','network'].includes(kind) && isHash(id),'invalid removal target');
       await current.run([kind,'rm',id]);
     }
     const result=receipt(plan,started,Date.now());
     approved(key,approval,expected,result.completedAt);
     await record(root,'completed',result);
     return result;
   }catch(error){
     await record(root,'failed',{status:'ReviewRequired',cleanupVerified:false,formalAcceptance:false,
       planSha256:expected,confirmedRemovals:confirmed,at:Date.now()});
     throw error;
   }
 });
}

export async function verifyReviewedCleanup(options,host=localReviewHost){
 const root=options.evidenceDirectory;
 return locked(options,async proof=>{
   await noRecord(root,'failed');
   const started=JSON.parse(await readRecord(journal(root,'started')));
   const completed=JSON.parse(await readRecord(journal(root,'completed')));
   const {plan,approval,startedAt}=started,key=await host.readTrustedKey();
   checkInitial(plan,proof);
   approved(key,approval,digestReviewPlan(plan),startedAt);
   approved(key,approval,digestReviewPlan(plan),completed.completedAt);
   const current=await observe(options,host,proof);
   check(completed.completedAt>=startedAt && completed.completedAt<=Date.now() &&
     isDeepStrictEqual(current.plan,{...plan,actions:[]}) &&
     isDeepStrictEqual(completed,receipt(plan,started,completed.completedAt)),'receipt or retained resources changed');
   return completed;
 });
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
   const [mode,evidenceDirectory,dockerSocket,quotaSocket,approvedPlanSha256,approvalFile]=process.argv.slice(2);
   const options={evidenceDirectory,dockerSocket,quotaSocket,approvedPlanSha256,approvalFile};
   let result;
   const count=process.argv.length-2;
   if(mode==='plan' && count===3)result=await prepareReviewedCleanup(options);
   else if(mode==='review' && count===4)result=await reviewCleanup(options);
   else if(mode==='execute' && (count===6 || count===3))result=await executeReviewedCleanup(options);
   else if(mode==='verify' && count===4)result=await verifyReviewedCleanup(options);
   else throw Error('Use plan <proof> <docker> or review|verify <proof> <docker> <quota> or execute <proof> <docker> <quota> <plan-sha256> <approval>');
   const preview=mode==='plan'||mode==='review';
   console.log(JSON.stringify(preview?{plan:result,planSha256:digestReviewPlan(result)}:result,null,2));
 }catch(error){console.error(error.message);process.exitCode=1;}
}
