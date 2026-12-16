import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {checkPipelineExecution} from './pipeline-evidence.mjs';
import {checkPromotionExecution} from './promotion-evidence.mjs';
import {readCompletedRestoreEvidence} from '../runtime/restore-intent.mjs';
import {hashBackupFile,restoreInputNames} from '../runtime/restore-input-snapshot.mjs';
import {restoreWritableVolumeNames,pipelineServices} from '../runtime/acceptance-backup.mjs';
import {validateRestoreStorageBudget,hasRestoreQuotaCapacity} from '../runtime/restore-storage-budget.mjs';

export const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
export const digest=value=>sha256(JSON.stringify(value));
export const isHash=value=>typeof value==='string' && /^[0-9a-f]{64}$/.test(value);
export function requireReview(ok,reason) {
 if(!ok)throw Object.assign(Error('Reviewed cleanup blocked: '+reason),{code:'REVIEWED_CLEANUP_BLOCKED'});
}
const check=requireReview;
const stamp=s=>[s.dev,s.ino,s.mode,s.uid,s.gid,s.nlink,s.size,s.ctimeNs,s.mtimeNs].join(':');
const stat=file=>fs.lstat(file,{bigint:true});
export async function readRecord(file,limit=8*1024*1024){
 const before=await stat(file);
 check(before.isFile() && before.nlink===1n && before.size<=limit && await fs.realpath(file)===file,'unsafe evidence file');
 const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
   check(stamp(await handle.stat({bigint:true}))===stamp(before),'file replaced');
   const bytes=await handle.readFile();
   check(BigInt(bytes.length)===before.size && stamp(await stat(file))===stamp(before),'file changed');
   return bytes;
 }finally{await handle.close();}
}

// Hash the actual offline data, not Docker labels or an operator-provided checksum.
// Never follow links, cross filesystems, or include secret bytes in a plan.
export async function inspectContents(root){
 const top=await stat(root),hash=createHash('sha256');
 check(top.isDirectory() && await fs.realpath(root)===root,'volume path');
 let files=0;
 async function visit(file,relative,depth){
   const before=await stat(file);
   check(depth<=100 && before.dev===top.dev && (before.isDirectory()||before.isFile()&&before.nlink===1n),'unsafe volume entry');
   hash.update(JSON.stringify([relative,stamp(before)]));
   if(before.isDirectory()){
     for(const name of (await fs.readdir(file)).sort()){
       check(!name.includes('\uFFFD'),'unsupported filename');
       await visit(path.join(file,name),path.join(relative,name),depth+1);
     }
   }else{
     files++;
     hash.update(await hashBackupFile(file));
   }
   check(stamp(await stat(file))===stamp(before),'volume contents changed');
 }
 await visit(root,'',0);
 check(stamp(await stat(root))===stamp(top),'volume replaced');
 return {files,sha256:hash.digest('hex')};
}

async function checkBusiness(proof,root,pipeline){
 const b=proof.backupRestore;
 if(pipeline){
   const p=proof.originalPreservation;
   check(proof.cleanup.originalRuntimeUntouched===true && [p,p?.beforeClose,p?.afterClose]
     .every(r=>r?.passed===true && r.status==='Verified'),'original runtime not verified');
 }
 const screenshots=(pipeline?proof.browser:proof)?.screenshots??[];
 const names=pipeline?[b.reportPath,...(b.reports??[]).map(r=>r.reportPath)]:
   [b.restoredReportPath,...Object.keys(proof.build.applications??{})];
 const files=Object.create(null);
 for(const name of new Set([...names,...screenshots.map(s=>s.path)])){
   check(typeof name==='string' && name.length>0 && !path.isAbsolute(name) && !name.includes('\\') &&
     name.split('/').every(part=>part && part!=='.' && part!=='..'),'attachment path');
   files[name]=await readRecord(path.join(root,name),64*1024*1024);
 }
 check(screenshots.every(s=>sha256(files[s.path])===s.sha256),'screenshot changed');
 check((pipeline?checkPipelineExecution:checkPromotionExecution)(proof,files),'business evidence incomplete');
 return digest(Object.keys(files).sort().map(name=>[name,sha256(files[name])]));
}

async function checkArchive(proof,completion,pipeline){
 const b=proof.backupRestore,source=proof.cleanup;
 const backup=path.join(source.directory,pipeline?'pipeline-backup':'backup');
 const bytes=await readRecord(path.join(backup,'backup-manifest.json'));
 const manifest=JSON.parse(bytes),files=manifest.files;
 const names=restoreInputNames(manifest),volumes=restoreWritableVolumeNames(manifest);
 check(manifest.sourceRevision===proof.sourceRevision && manifest.delivery && isHash(files['migration-evidence.tar']) &&
   isHash(files['verification-reports.tar']) && isHash(files['postgres.dump']) &&
   files['postgres.dump']===(pipeline?b.databaseSha256:b.databaseHash) &&
   files['verification-reports.tar']===(pipeline?b.reportsArchiveSha256:b.reportsArchiveHash) &&
   (pipeline?manifest.pipeline?.ownerId===source.ownerId && sha256(bytes)===b.manifestSha256:!manifest.pipeline),
   'backup identity or scope');
 const frozen=completion.snapshotDirectory;
 const indexBytes=await readRecord(path.join(frozen,'.webapi-restore-input-index.json'));
 const index=JSON.parse(indexBytes);
 check(index.schemaVersion===1 && isDeepStrictEqual(names,Object.keys(index.files).sort()),'restore input index');
 for(const name of names){
   const original=path.join(backup,name),copy=path.join(frozen,name);
   const before=await stat(original),after=await stat(copy);
   check(before.nlink===1n && after.nlink===1n && (after.mode&0o777n)===0o400n &&
     await fs.realpath(original)===original && await fs.realpath(copy)===copy &&
     index.files[name]?.sha256===files[name] && index.files[name].sourceMode===Number(before.mode&0o700n) &&
     await hashBackupFile(original)===files[name] && await hashBackupFile(copy)===files[name],'backup or frozen input changed');
 }
 const runtime=JSON.parse(await readRecord(path.join(frozen,'runtime.json')));
 const release=JSON.parse(await readRecord(path.join(frozen,'release.json')));
 check(runtime.ownerId===source.ownerId && runtime.projectName===source.projectName &&
   release.sourceRevision===proof.sourceRevision && release.imageId===proof.build.imageId,'restore source mismatch');
 check(runtime.initialized===true && runtime.releaseId===proof.sourceRevision &&
   Object.keys(release.applications??{}).length>0 && Object.keys(release.staticFiles??{}).length>0 &&
   isDeepStrictEqual(proof.build.packageDigests,release.applications) &&
   isDeepStrictEqual(proof.build.staticDigests,release.staticFiles) &&
   (pipeline||Object.entries(proof.build.applications).every(([name,h])=>release.applications[name.replace(/^binaries\//,'')]===h)),
   'observed build does not match backup release');
 return {manifestSha256:sha256(bytes),indexSha256:sha256(indexBytes),releaseSha256:digest(release),
   dependencies:release.dependencyImages,volumes,
   services:[...manifest.delivery.services,...(pipeline?pipelineServices({pipeline:manifest.pipeline}):[])]};
}

async function checkTrace(completion,volumes){
 let previous=null,preflight,identities;
 const chain=[];
 for(const phase of ['preflight','before-initialization','before-extraction']){
   const name='.webapi-restore-quota-'+phase+'.json';
   const bytes=await readRecord(path.join(completion.snapshotDirectory,name)),p=JSON.parse(bytes);
   if(!preflight)preflight=p;
   const budget=validateRestoreStorageBudget(p.budget);
   check(p.schemaVersion===1 && p.traceFormatVersion===2 && p.kind==='enforced-hard-quota' &&
     p.phase===phase && p.operationId===completion.operationId && p.directory===completion.directory &&
     p.projectName===completion.projectName && p.previousProofSha256===previous && isHash(p.evidenceDigest) &&
     isHash(p.quotaId) && p.quotaId===preflight.quotaId && p.quotaBytes===preflight.quotaBytes &&
     hasRestoreQuotaCapacity(p,budget) && isDeepStrictEqual(p.budget,preflight.budget) &&
     isHash(p.providerIdentity?.sourceSha256) && isDeepStrictEqual(p.providerIdentity,preflight.providerIdentity) &&
     isDeepStrictEqual(p.volumeNames,volumes),'quota trace mismatch');
   if(!previous)check(sha256(bytes)===completion.preflightSha256,'restore preflight mismatch');
   else{
     identities??=p.volumeIdentities;
     check(p.ownerId===completion.ownerId && isDeepStrictEqual(identities,p.volumeIdentities) &&
       isDeepStrictEqual(Object.keys(identities).sort(),volumes) &&
       (await readRecord(path.join(completion.directory,name))).equals(bytes),'target volume trace mismatch');
   }
   previous=sha256(bytes);
   chain.push(previous);
 }
 return {chain,identities,quotaId:preflight.quotaId,restoreBudget:preflight.budget};
}

export async function reviewInputs(proof,root){
 const pipeline=proof.classification==='actual-isolated-standard-pipeline';
 const completion=await readCompletedRestoreEvidence(proof.backupRestore.cloneDirectory);
 const attempt=pipeline?proof.backupRestoreAttempt:proof.cloneAttempt;
 check(attempt?.restoreOutcome==='Completed' && attempt.scenarioOutcome==='Completed' &&
   attempt.scope===(pipeline?'pipeline-cold-restore':'promotion') && attempt.directoryExists===true &&
   attempt.restoreInputsKind==='directory' && attempt.restoreInputsExist===true &&
   attempt.cloneDirectory===completion.directory && attempt.cloneProjectName===completion.projectName &&
   completion.ownerId===proof.backupRestore.ownerId && attempt.retainedRestoreInputs===completion.snapshotDirectory,
   'restore attempt and completion disagree');
 const businessSha256=await checkBusiness(proof,root,pipeline);
 const archive=await checkArchive(proof,completion,pipeline);
 const trace=await checkTrace(completion,archive.volumes);
 return {completion,businessSha256,archive,trace};
}
