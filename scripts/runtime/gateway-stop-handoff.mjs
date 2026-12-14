import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {docker,restoreVolumeIdentity} from './docker.mjs';
import {loadState,ownedDirectory,RuntimeError,safeFile,validGuid,withRuntimeLock,writePrivate} from './state.mjs';
import {syncDirectory} from './restore-target-lock.mjs';

const tool='/app/runtime-tool/WebApi.RuntimeTool.dll';
const hash=value=>createHash('sha256').update(value).digest('hex');
const mac=(key,message)=>createHmac('sha256',key).update(message).digest('hex');
const fail=reason=>{throw new RuntimeError('Gateway handoff pending: '+reason,3);};
const check=(ok,reason)=>{if(!ok)fail(reason);};
const same=(a,b)=>Object.keys(a).length===Object.keys(b).length && Object.keys(a).every(key=>a[key]===b[key]);
const digestPattern=/^[a-f0-9]{64}$/;
const imagePattern=/^sha256:[a-f0-9]{64}$/;
const legacyOrigin='http://control-plane:8080';
const secureOrigins=['https://control-plane:8444','https://control-plane:8080'];
function validMac(a,b){return typeof a==='string'&&digestPattern.test(a)&&timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));}

function transportBinding(env) {
  const url=env.Gateway__ControlPlaneUrl;
  const prefix='Gateway__HttpsHandoff__';
  const names=Object.keys(env).filter(k=>/^Gateway__HttpsHandoff(?:__|$)/i.test(k));
  if(!names.length){
    check(url===legacyOrigin||secureOrigins.includes(url),'unexpected control-plane endpoint.');
    // Existing signed HTTP preparations have no transport field.
    return {identity:url,fields:url===legacyOrigin?{}:{transport:url}};
  }
  const keys=['Source','Target','EnvironmentId','NodeName','CollectorId','CheckpointSha256','ServerCertificateSha256','StartBeforeUtc'];
  const values=keys.map(k=>env[prefix+k]);
  const [source,target,environment,node,collector,checkpoint,certificate,deadline]=values;
  check(names.length===keys.length&&values.every(Boolean)&&secureOrigins.includes(url)&&source===legacyOrigin&&target===url&&
    environment===env.Gateway__EnvironmentId.toLowerCase()&&node===env.Gateway__NodeName&&
    validGuid(collector)&&collector===collector.toLowerCase()&&digestPattern.test(checkpoint)&&digestPattern.test(certificate)&&
    /^(?:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d{1,7})?(?:Z|\+00:00)$/.test(deadline)&&Number.isFinite(Date.parse(deadline)),
    'incomplete or inconsistent HTTPS handoff.');
  // This deadline restricts startup, not the subsequent capture of an exit.
  const policy=['webapi/gateway-https-handoff/v1',...values].join('\n');
  return {identity:source,policy,fields:{transport:url,httpsHandoff:hash(policy)}};
}

function utcNanoseconds(value) {
  const parts=/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(?:Z|\+00:00)$/.exec(value);
  if (!parts) return null;
  const seconds=Date.parse(parts[1]+'Z');
  if (!Number.isFinite(seconds)) return null;
  return BigInt(seconds)*1_000_000n+BigInt((parts[2]??'').padEnd(9,'0'));
}

export function verifyContainerExit(prepared,observed) {
  check(same(prepared.process,observed.process),'host, original container, start generation, or private LKG differs.');
  const s=observed.state, stopped=utcNanoseconds(s.FinishedAt), bound=utcNanoseconds(prepared.observedAt);
  check(s.Status==='exited' && s.Running===false && s.Restarting===false && s.Dead===false && s.Pid===0 &&
    Number.isInteger(s.ExitCode) && stopped!==null && bound!==null && stopped>=bound,
  'no exit of the bound process has been verified.');
  return {finishedAt:s.FinishedAt,exitCode:s.ExitCode};
}

async function ownedResource(run,state,type,id) {
  const result=await run([type,'inspect',id],{maxOutputBytes:512*1024});
  const resources=JSON.parse(result.stdout);
  check(resources.length===1,'expected one Docker resource.');
  const r=resources[0],labels=r.Config?.Labels??r.Labels;
  check(labels?.['com.docker.compose.project']===state.projectName &&
    labels?.['com.webapi.runtime.owner']===state.ownerId,'Docker resource is outside this installation.');
  return r;
}

async function controlPlane(run,state) {
  const c=await ownedResource(run,state,'container',state.projectName+'-control-plane-1');
  check(c.Config.Labels['com.docker.compose.service']==='control-plane' && c.State?.Running===true &&
    c.Path==='dotnet' && c.Args?.length===1 && c.Args[0]==='/app/control-plane/WebApi.ControlPlane.dll' &&
    digestPattern.test(c.Id) && imagePattern.test(c.Image),'updated control-plane container is unavailable.');
  return c;
}

async function readGateway(run,state,service,containerId,bootId) {
  const c=await ownedResource(run,state,'container',containerId??state.projectName+'-'+service+'-1');
  const env=Object.fromEntries(c.Config.Env.map(entry=>{const i=entry.indexOf('=');return [entry.slice(0,i),entry.slice(i+1)];}));
  const name='local-'+service, volumeName=state.projectName+'_lkg-'+service.at(-1);
  check(c.Config.Labels['com.docker.compose.service']===service && c.Path==='dotnet' &&
    c.Args?.length===1 && c.Args[0]==='/app/gateway/WebApi.Gateway.dll' &&
    digestPattern.test(c.Id) && (!containerId||c.Id===containerId) && imagePattern.test(c.Image) &&
    state.binding?.nodeNames.includes(name) && validGuid(env.Gateway__EnvironmentId) &&
    env.Gateway__EnvironmentId.toLowerCase()===state.binding.environmentId.toLowerCase() &&
    env.Gateway__NodeName===name && env.Gateway__LkgDirectory==='/lkg','service configuration or process identity does not match.');
  const binding=transportBinding(env);
  const lkg=c.Mounts.filter(m=>m.Destination==='/lkg'||m.Destination.startsWith('/lkg/'));
  check(lkg.length===1 && lkg[0].Type==='volume' && lkg[0].RW===true && lkg[0].Name===volumeName,
    'each gateway requires its own writable LKG volume.');
  const vol=await ownedResource(run,state,'volume',volumeName);
  check(vol.Labels['com.docker.compose.volume']==='lkg-'+service.at(-1) && vol.Driver==='local' && vol.Scope==='local' && !Object.keys(vol.Options??{}).length,
    'LKG must be a dedicated local Docker volume.');
  const engine=(await run(['info','--format','{{.ID}}'],{maxOutputBytes:1024})).stdout.trim();
  check(engine.length>=16 && engine.length<=128 && !/\s/.test(engine) && validGuid(bootId),'Docker engine or Linux boot identity unavailable.');
  check(Number.isFinite(Date.parse(c.State.StartedAt)) && Number.isInteger(c.RestartCount),'container start identity unavailable.');
  return {process:{engine,bootId,containerId:c.Id,image:c.Image,owner:state.ownerId,project:state.projectName,service,
    environmentId:env.Gateway__EnvironmentId.toLowerCase(),nodeName:name,lkg:restoreVolumeIdentity(vol),startedAt:c.State.StartedAt,restarts:c.RestartCount,
    ...binding.fields},state:c.State,volumeName,binding};
}

async function uniqueWriter(run,observation) {
  const ids=(await run(['ps','-q','--no-trunc','--filter','volume='+observation.volumeName],{maxOutputBytes:64*1024})).stdout.trim().split(/\s+/);
  check(ids.length===1 && ids[0]===observation.process.containerId && observation.state.Status==='running' &&
    observation.state.Pid>0 && observation.state.Restarting===false,'the original gateway is not the sole live container using its LKG.');
}

const sandbox=['run','--rm','--pull=never','--network=none','--read-only','--user','10001:10001','--cap-drop=ALL','--security-opt','no-new-privileges','--memory=768m'];
async function boot(run,image){
  check(imagePattern.test(image),'unrecognized helper image.');
  return (await run([...sandbox,'--entrypoint','cat',image,'/proc/sys/kernel/random/boot_id'],{maxOutputBytes:1024})).stdout.trim();
}
async function callNode(run,cp,action,payload) {
  return JSON.parse((await run(['exec','-i',cp.Id,'dotnet',tool,'traffic-handoff-'+action],
    {input:JSON.stringify(payload),maxOutputBytes:8192})).stdout);
}
async function writeSigned(file,record,key) {
  const signature=mac(key,'webapi/managed-compose/evidence/v1\n'+JSON.stringify(record));
  await writePrivate(file,{record,mac:signature});
}
async function readSigned(file,key) {
  const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
  let raw;
  try {
    const stat=await handle.stat();
    check(stat.isFile()&&stat.uid===process.getuid()&&!(stat.mode&0o077)&&stat.size>0&&stat.size<=16384,'receipt must be a private, bounded file.');
    const buffer=Buffer.alloc(stat.size+1);
    const {bytesRead}=await handle.read(buffer,0,buffer.length,0);
    check(bytesRead===stat.size,'receipt size changed during verification.');
    raw=buffer.subarray(0,bytesRead);
  } finally {await handle.close();}
  const {record,mac:signature}=JSON.parse(raw);
  check(validMac(signature,mac(key,'webapi/managed-compose/evidence/v1\n'+JSON.stringify(record))),'receipt signature is invalid.');
  const encoding=JSON.stringify({record,mac:signature},null,2)+'\n';
  check(raw.equals(Buffer.from(encoding)),'receipt representation changed.');
  return {record,sha256:hash(raw)};
}

export async function gatewayStopHandoff(action,{directory,service,nodeId,handoffId},run=docker) {
  check(['prepare','confirm'].includes(action) && ['gateway-a','gateway-b'].includes(service),'select gateway-a or gateway-b.');
  check(action==='prepare'?validGuid(nodeId)&&!handoffId:validGuid(handoffId)&&!nodeId,'invalid handoff or node locator.');
  nodeId=nodeId?.toLowerCase();handoffId=handoffId?.toLowerCase();
  return withRuntimeLock(directory,async()=>{
    const state=await loadState(directory);
    check(state.initialized && state.binding,'configured installation required.');
    const keys=await ownedDirectory(path.join(directory,'secrets')),keyFile=path.join(keys,'node-'+service.at(-1));
    await safeFile(keyFile);
    const key=(await fs.readFile(keyFile,'utf8')).trim();
    check(key.length>=32 && key.length<=1024 && !/\s/.test(key),'invalid local node enrollment.');
    const root=path.join(directory,'gateway-stop-handoffs');
    await fs.mkdir(root,{recursive:true,mode:0o700});await ownedDirectory(root);await syncDirectory(directory);
    if(action==='prepare') {
      const cp=await controlPlane(run,state);
      const bootId=await boot(run,cp.Image);
      const first=await readGateway(run,state,service,null,bootId);
      await uniqueWriter(run,first);
      const mount='type=volume,source='+first.volumeName+',target=/evidence,readonly,volume-nocopy';
      const journal=JSON.parse((await run([...sandbox,'--mount',mount,'--entrypoint','dotnet',cp.Image,tool,'traffic-handoff-journal'],
        {maxOutputBytes:8192})).stdout);
      check(journal.bootId===bootId && journal.nodeName===first.process.nodeName && journal.environmentId===first.process.environmentId &&
        journal.controlPlane===first.binding.identity && journal.enrollmentHash===hash(key) && validGuid(journal.instanceId) &&
        (first.binding.policy ? digestPattern.test(journal.checksum) &&
          validMac(journal.handoffMac,mac(key,first.binding.policy+'\n'+journal.checksum)) : journal.handoffMac==null) &&
        Date.parse(journal.lastWrite)>Date.parse(journal.firstWrite) &&
        Date.parse(journal.firstWrite)>=Date.parse(first.process.startedAt)-1000,'live journal has a different writer or enrollment.');
      const current=await callNode(run,cp,'read',{service,nodeId,instanceId:journal.instanceId});
      check(current.nodeId===nodeId && current.instanceId===journal.instanceId && current.environmentId===journal.environmentId &&
        current.nodeName===journal.nodeName,'control-plane registration differs from the live process.');
      const last=await readGateway(run,state,service,first.process.containerId,await boot(run,cp.Image));
      await uniqueWriter(run,last);
      check(same(first.process,last.process)&&first.state.Pid===last.state.Pid,'gateway changed during capture.');
      const id=randomUUID(),dir=path.join(root,id);await fs.mkdir(dir,{mode:0o700});await syncDirectory(root);
      const record={version:1,handoffId:id,source:'managed-compose',nodeId,instanceId:current.instanceId,
        observedAt:journal.observedAt,helperImage:cp.Image,process:first.process,
        firstWrite:journal.firstWrite,lastWrite:journal.lastWrite};
      await writeSigned(path.join(dir,'prepared.json'),record,key);
      return {handoffId:id,nodeId,instanceId:current.instanceId,containerId:first.process.containerId,prepared:true};
    }
    const dir=await ownedDirectory(path.join(root,handoffId));
    const {record:prepared}=await readSigned(path.join(dir,'prepared.json'),key);
    check(prepared.version===1 && prepared.handoffId===handoffId && prepared.process.project===state.projectName &&
      prepared.process.owner===state.ownerId && prepared.process.environmentId===state.binding.environmentId.toLowerCase() &&
      prepared.process.service===service,'receipt belongs to another gateway or installation.');
    const file=path.join(dir,'stopped.json');
    let verified;
    try{verified=await readSigned(file,key);}catch(e){if(e.code!=='ENOENT')throw e;}
    const preparedSha256=hash(JSON.stringify(prepared));
    if(!verified){
      const observed=await readGateway(run,state,service,prepared.process.containerId,await boot(run,prepared.helperImage));
      const exit=verifyContainerExit(prepared,observed);
      const stopped={version:1,source:'managed-compose',handoffId,preparedSha256,nodeId:prepared.nodeId,instanceId:prepared.instanceId,...exit};
      await writeSigned(file,stopped,key);
      verified=await readSigned(file,key);
    }
    const {record:stopped,sha256:evidenceSha256}=verified;
    check(stopped.preparedSha256===preparedSha256 && stopped.handoffId===handoffId && stopped.nodeId===prepared.nodeId &&
      stopped.instanceId===prepared.instanceId,'stop receipt differs from the prepared instance.');
    const cp=await controlPlane(run,state);
    const attestation=mac(key,['webapi/managed-compose/stopped/v1',prepared.nodeId,prepared.instanceId,evidenceSha256].join('\n'));
    const result=await callNode(run,cp,'submit',{service,nodeId:prepared.nodeId,instanceId:prepared.instanceId,evidenceSha256,mac:attestation});
    check(result.reported===true,'control plane did not acknowledge the exit.');
    const response={source:'managed-compose',handoffId,nodeId:prepared.nodeId,instanceId:prepared.instanceId,evidenceSha256,reported:true};
    await writePrivate(path.join(dir,'delivered.json'),response);return response;
  });
}
