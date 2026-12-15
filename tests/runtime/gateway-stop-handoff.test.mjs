import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash, createHmac, randomUUID} from 'node:crypto';
import {gatewayStopHandoff,verifyContainerExit} from '../../scripts/runtime/gateway-stop-handoff.mjs';
import {initializeState,saveState,writePrivate} from '../../scripts/runtime/state.mjs';

const process = {
  engine:'engine-one', bootId:'df92f037-2452-460a-9053-8dd85e3cfa10',
  containerId:'a'.repeat(64), image:'sha256:'+'b'.repeat(64), owner:'owner', project:'project',
  service:'gateway-a', environmentId:'env', nodeName:'local-gateway-a', lkg:'volume-generation',
  startedAt:'2026-11-01T01:00:00.000000001Z', restarts:0
};
const prepared={process, observedAt:'2026-11-01T01:01:00.000Z'};
const exited={process:{...process}, state:{Status:'exited',Running:false,Restarting:false,Dead:false,Pid:0,
  ExitCode:0,FinishedAt:'2026-11-01T01:02:00.000000001Z'}};

test('a stopped Docker process retains its exact exit time and status as evidence',()=>{
  assert.deepEqual(verifyContainerExit(prepared,exited),{finishedAt:exited.state.FinishedAt,exitCode:0});
});
test('an active, restarted, cloned, or unobserved old gateway cannot be confirmed stopped',()=>{
  for(const changes of [{Status:'running',Running:true,Pid:123},{Status:'paused'},{Restarting:true},{Dead:true},
    {Pid:123},{FinishedAt:'0001-01-01T00:00:00Z'},{FinishedAt:'2026-11-01T01:00:20Z'}])
    assert.throws(()=>verifyContainerExit(prepared,{...exited,state:{...exited.state,...changes}}));
  for(const key of Object.keys(process))
    assert.throws(()=>verifyContainerExit(prepared,{...exited,process:{...process,[key]:String(process[key])+'-other'}}));
});
test('a nanosecond exit timestamp cannot precede binding within the same millisecond',()=>{
  const binding={...prepared,observedAt:'2026-11-01T01:02:00.0000002+00:00'};
  assert.throws(()=>verifyContainerExit(binding,exited));
});

for(const mode of ['http','https','upgrade'])
test(`managed ${mode} handoff binds the live writer, persists an offline exit, and authenticates replay after source removal`,async t=>{
  const parent=await fs.mkdtemp(path.join(os.tmpdir(),'webapi-handoff-'));
  t.after(()=>fs.rm(parent,{recursive:true,force:true}));
  const directory=path.join(parent,'runtime'), project='webapi-enterprise-local-test-'+randomUUID();
  const state=await initializeState(directory,{bootstrapUsername:'test',projectName:project});
  const environmentId=randomUUID(),nodeId=randomUUID(),instanceId=randomUUID(),bootId=randomUUID();
  await saveState(directory,{...state,initialized:true,bindingPhase:'Applied',binding:{environmentId:environmentId.toUpperCase(),
    nodeNames:['local-gateway-a','local-gateway-b'],allowedOrigins:[]}});
  const keys=path.join(directory,'secrets'),key=randomUUID();
  await fs.mkdir(keys,{mode:0o700});await writePrivate(path.join(keys,'node-a'),key);
  const cpId='c'.repeat(64),gatewayId='d'.repeat(64),image='sha256:'+'e'.repeat(64);
  const labels={'com.docker.compose.project':project,'com.webapi.runtime.owner':state.ownerId};
  const started='2026-11-01T01:00:00Z',finished='2026-11-01T01:03:00Z';
  const volume=project+'_lkg-a',settings={service:'gateway-a',directory};
  const source='http://control-plane:8080',target='https://control-plane:8444';
  let transport=mode==='http'?source:target;
  const journal={environmentId,nodeName:'local-gateway-a',controlPlane:mode==='https'?target:source,instanceId,bootId,
    enrollmentHash:createHash('sha256').update(key).digest('hex'),firstWrite:'2026-11-01T01:01:00Z',
    lastWrite:'2026-11-01T01:01:01Z',observedAt:'2026-11-01T01:01:02Z'};
  const upgrade=[];
  if(mode==='upgrade'){
    const policy={Source:source,Target:target,EnvironmentId:environmentId,NodeName:journal.nodeName,CollectorId:randomUUID(),
      CheckpointSha256:'a'.repeat(64),ServerCertificateSha256:'b'.repeat(64),StartBeforeUtc:'2026-11-02T00:00:00Z'};
    for(const [k,v] of Object.entries(policy))upgrade.push('Gateway__HttpsHandoff__'+k+'='+v);
    journal.checksum='c'.repeat(64);
    journal.handoffMac=createHmac('sha256',key)
      .update(['webapi/gateway-https-handoff/v1',...Object.values(policy),journal.checksum].join('\n')).digest('hex');
  }
  let sourcePresent=true,cpOnline=true,running=true,activeReaders=1,enrolled=true,submitted;
  const out=value=>({stdout:typeof value==='string'?value:JSON.stringify(value)});
  const run=async(args,options={})=>{
    if(args[0]==='info')return out('0123456789abcdef');
    if(args[0]==='ps')return out([gatewayId,...(activeReaders>1?[cpId]:[])].join('\n'));
    if(args[0]==='run')return out(args.includes('traffic-handoff-journal')?journal:bootId);
    if(args[0]==='volume')return out([{Name:volume,Driver:'local',Scope:'local',CreatedAt:started,Mountpoint:'/data/lkg',
      Labels:{...labels,'com.docker.compose.volume':'lkg-a'}}]);
    if(args[0]==='exec'){
      const payload=JSON.parse(options.input);
      if(args.at(-1)==='traffic-handoff-read')return out({nodeId,instanceId:enrolled?instanceId:randomUUID(),environmentId,nodeName:journal.nodeName});
      submitted=payload;return out({reported:true});
    }
    if(args[0]==='container'){
      if(args.at(-1)===project+'-control-plane-1')return out([{Id:cpId,Image:image,Path:'dotnet',Args:['/app/control-plane/WebApi.ControlPlane.dll'],
        Config:{Labels:{...labels,'com.docker.compose.service':'control-plane'}},State:{Running:cpOnline}}]);
      assert.equal(sourcePresent,true,'the signed exit proof should survive removal of the original host/container');
      return out([{Id:gatewayId,Image:image,Path:'dotnet',Args:['/app/gateway/WebApi.Gateway.dll'],RestartCount:0,
        Config:{Labels:{...labels,'com.docker.compose.service':'gateway-a'},Env:['Gateway__EnvironmentId='+environmentId,
          'Gateway__NodeName=local-gateway-a','Gateway__LkgDirectory=/lkg','Gateway__ControlPlaneUrl='+transport,...upgrade]},
        State:{StartedAt:started,Status:running?'running':'exited',Pid:running?42:0,Running:running,Restarting:false,Dead:false,
          ExitCode:0,FinishedAt:finished},Mounts:[{Destination:'/lkg',Type:'volume',RW:true,Name:volume}]}]);
    }
    throw new Error('unexpected Docker operation '+args[0]);
  };
  const expectedTransport=transport,expectedIdentity=journal.controlPlane;
  transport='https://unrelated:8444';
  await assert.rejects(gatewayStopHandoff('prepare',{...settings,nodeId},run));
  transport=expectedTransport;
  journal.controlPlane=expectedIdentity===source?target:source;
  await assert.rejects(gatewayStopHandoff('prepare',{...settings,nodeId},run));
  journal.controlPlane=expectedIdentity;
  if(mode==='upgrade'){
    const signature=journal.handoffMac;
    journal.handoffMac='0'.repeat(64);
    await assert.rejects(gatewayStopHandoff('prepare',{...settings,nodeId},run));
    journal.handoffMac=signature;
  }
  activeReaders=2;
  await assert.rejects(gatewayStopHandoff('prepare',{...settings,nodeId},run),/sole live container/);
  activeReaders=1;enrolled=false;
  await assert.rejects(gatewayStopHandoff('prepare',{...settings,nodeId},run),/registration differs/);
  enrolled=true;
  const {handoffId}=await gatewayStopHandoff('prepare',{...settings,nodeId:nodeId.toUpperCase()},run);
  const confirm=()=>gatewayStopHandoff('confirm',{...settings,handoffId:handoffId.toUpperCase()},run);
  const stopped=path.join(directory,'gateway-stop-handoffs',handoffId,'stopped.json');
  await assert.rejects(confirm(),/no exit/);
  await assert.rejects(fs.stat(stopped),{code:'ENOENT'});
  running=false;
  transport=mode==='http'?target:source;
  await assert.rejects(confirm());
  await assert.rejects(fs.stat(stopped),{code:'ENOENT'});
  transport=expectedTransport;
  running=false;cpOnline=false;
  await assert.rejects(confirm(),/control-plane container is unavailable/);
  const proof=await fs.readFile(stopped),digest=createHash('sha256').update(proof).digest('hex');
  sourcePresent=false;cpOnline=true;
  await fs.writeFile(stopped,proof.toString().replace('"exitCode": 0','"exitCode": 1'));
  await assert.rejects(confirm(),/signature is invalid/);
  assert.equal(submitted,undefined);
  const changed=JSON.parse(proof);changed.unverified='test';
  await fs.writeFile(stopped,JSON.stringify(changed,null,2)+'\n');
  await assert.rejects(confirm(),/receipt representation changed/);
  assert.equal(submitted,undefined);
  await fs.writeFile(stopped,proof);
  const receipt=await confirm();
  assert.deepEqual(receipt,{source:'managed-compose',handoffId,nodeId,instanceId,evidenceSha256:digest,reported:true});
  assert.equal(submitted.evidenceSha256,digest);
  assert.match(submitted.mac,/^[0-9a-f]{64}$/);
  assert.deepEqual(await confirm(),receipt);
});
