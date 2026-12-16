import fs from 'node:fs/promises';
import path from 'node:path';
import {createPublicKey} from 'node:crypto';
import {configureRestoreStorage} from '../runtime/restore-quota-provider.mjs';
import {docker,restoreVolumeIdentity} from '../runtime/docker.mjs';
import {digest,inspectContents,isHash,readRecord,requireReview as check} from './reviewed-cleanup-inputs.mjs';

// Trust is provisioned out of band. Neither the proof, the CLI nor the signer's
// envelope can nominate a key or override the daemon selected by the verifier.
export const localReviewHost={
 async readTrustedKey(){
   const file='/etc/webapi-enterprise/reviewed-cleanup.pub';
   for(const name of ['/','/etc',path.dirname(file),file]){
     const info=await fs.lstat(name);
     check(info.uid===0 && !(info.mode&0o022) && (name===file?info.isFile():info.isDirectory()),'review trust location');
   }
   return createPublicKey(await readRecord(file,4096));
 },
 async connect({dockerSocket,quotaSocket,restoreBudget}){
   const storage=await configureRestoreStorage({dockerSocket,quotaSocket,restoreBudget});
   return {
     quotaId:storage.quotaId,
     run:args=>storage.withDocker(()=>docker(args,{maxOutputBytes:8*1024*1024,signal:AbortSignal.timeout(30000)}))
   };
 }
};

const labels=r=>r.Kind==='container'?r.Config?.Labels:r.Labels;
const project=r=>labels(r)?.['com.docker.compose.project'];
const owner=r=>labels(r)?.['com.webapi.runtime.owner'];
const buildSeed=r=>r.Kind==='volume' && r.Name==='webapi-enterprise-core-test_nuget-test' && !owner(r) &&
 (!project(r)||project(r)==='webapi-enterprise-core-test' && labels(r)?.['com.docker.compose.volume']==='nuget-test');
const id=r=>r.Kind==='volume'?r.Name:r.Id;

// Inspect the entire dedicated daemon, including stopped and unlabelled
// containers. A project label filter alone misses foreign volume users.
export async function inventory(run,proof){
 const resources=[];
 for(const [kind,args] of [
   ['container',['ps','-aq','--no-trunc']],
   ['network',['network','ls','-q','--no-trunc','--filter','type=custom']],
   ['volume',['volume','ls','-q']]
 ]){
   const names=(await run(args)).stdout.trim().split(/\s+/).filter(Boolean).sort();
   if(!names.length)continue;
   check(names.length<=512 && new Set(names).size===names.length &&
     names.every(n=>kind==='volume'?/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(n):isHash(n)),'ambiguous inventory');
   const data=JSON.parse((await run([kind,'inspect',...names])).stdout);
   check(Array.isArray(data) && data.length===names.length,'incomplete inspection');
   const items=data.map(r=>({...r,Kind:kind})).sort((a,b)=>id(a)<id(b)?-1:1);
   for(const [i,r] of items.entries()){
     check(id(r)===names[i],'resource replaced');
     const known=[proof.cleanup,proof.backupRestore.cloneCleanup].some(s=>project(r)===s.projectName && owner(r)===s.ownerId);
     // Redis images can create an anonymous /data volume. It is never removed.
     const anonymous=kind==='volume' && isHash(r.Name) && !project(r) && !owner(r);
     check(known||anonymous||buildSeed(r),'foreign resource on dedicated engine');
     if(kind==='volume')check(r.Driver==='local' && r.Scope==='local' && !Object.keys(r.Options??{}).length &&
       typeof r.CreatedAt==='string' && path.isAbsolute(r.Mountpoint) && path.basename(r.Mountpoint)==='_data' &&
       path.basename(path.dirname(r.Mountpoint))===r.Name,'unsupported storage');
     resources.push(r);
   }
 }
 return {resources,inspectResources:async state=>resources.filter(r=>project(r)===state.projectName)};
}

const dependencies=new Set(['postgres','redis','collector','prometheus','loki','tempo']);
const applications=['control-plane','worker','console','gateway-a','gateway-b','backend-a','backend-b','migrator'];
function inspectAction(r,scope,inputs,resources,imageId){
 const network=r.Kind==='network';
 const service=labels(r)[network?'com.docker.compose.network':'com.docker.compose.service'];
 if(network){
   check(service==='default' && r.Name===project(r)+'_default' && r.Scope==='local' && r.Driver==='bridge' &&
     r.Containers && Object.keys(r.Containers).length===0,'network still attached or outside scope');
 }else{
   const s=r.State;
   check(s?.Running===false && s.Pid===0 && s.Paused===false && s.Dead===false && s.Restarting===false &&
     ['exited','created'].includes(s.Status) && !r.HostConfig?.AutoRemove,'stop and fence all fixture services first');
   check(r.Name==='/'+project(r)+'-'+service+'-1' && /^sha256:[0-9a-f]{64}$/.test(r.Image) &&
     (dependencies.has(service)
       ? typeof r.Config?.Image==='string' && r.Config.Image===inputs.archive.dependencies?.[service]
       : [...applications,...inputs.archive.services].includes(service) && r.Image===imageId),
     'unexpected service or image');
   check(Array.isArray(r.Mounts),'mounts unavailable');
   for(const mount of r.Mounts){
     if(mount.Type==='bind' && mount.RW===false && path.isAbsolute(mount.Source))continue;
     if(mount.Type==='tmpfs')continue;
     const volume=resources.find(v=>v.Kind==='volume' && v.Name===mount.Name);
     check(mount.Type==='volume' && volume && volume.Mountpoint===mount.Source &&
       (project(volume)===project(r)||service==='redis' && !project(volume) && isHash(volume.Name) && mount.Destination==='/data'),
       'shared or foreign mount');
   }
 }
 return {scope,kind:r.Kind,id:r.Id,service,metadataSha256:digest([r.Name,r.Created,labels(r),r.Image,r.Config?.Image,r.Mounts,r.State,r.Options])};
}

export async function reviewInventory(preview,inputs,resources){
 const actions=[],fixed={},anonymous=[];
 for(const scope of ['source','clone']){
   const target=preview[scope];
   check(!target.migrationPending,'migration pending');
   const {directory,projectName,ownerId,identity,stateSha256,releaseSha256}=target;
   check(releaseSha256===inputs.archive.releaseSha256,'fixture release differs from backup');
   const volumes=[];
   for(const r of resources.filter(r=>project(r)===projectName)){
     if(r.Kind!=='volume'){
       actions.push(inspectAction(r,scope,inputs,resources,preview.imageId));
       continue;
     }
     const kind=labels(r)['com.docker.compose.volume'],volumeId=restoreVolumeIdentity(r);
     check(inputs.archive.volumes.includes(kind) && r.Name===projectName+'_'+kind,'volume outside backup scope');
     if(scope==='clone')check(inputs.trace.identities[kind]===volumeId,'restored volume identity changed');
     volumes.push({name:r.Name,volumeId,contents:await inspectContents(r.Mountpoint)});
   }
   check(volumes.length===inputs.archive.volumes.length,'missing retained volume');
   const areas={};
   for(const name of ['secrets','delivery-private','pipeline-private','notification-secrets','demo','pipeline-idp']){
     const area=path.join(directory,name);
     if(name!=='secrets' && !await fs.lstat(area).catch(e=>{if(e.code!=='ENOENT')throw e;}))continue;
     areas[name]=await inspectContents(area);
   }
   const secrets={areas,files:Object.values(areas).reduce((total,entry)=>total+entry.files,0)};
   fixed[scope]={directory,projectName,ownerId,identity,stateSha256,releaseSha256,volumes,secrets};
 }
 // The build runner may have used a dedicated, read-only NuGet seed.
 // It is neither a fixture mount nor part of either project's cleanup.
 let seed=null;
 for(const r of resources.filter(r=>r.Kind==='volume' && (!project(r)||buildSeed(r)))){
   const retained={name:r.Name,volumeId:restoreVolumeIdentity(r),contents:await inspectContents(r.Mountpoint)};
   if(buildSeed(r))seed=retained;
   else anonymous.push(retained);
 }
 return {...fixed,anonymous,seed,actions};
}
