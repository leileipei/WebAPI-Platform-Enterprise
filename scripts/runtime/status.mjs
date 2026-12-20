import {assertRunningConsole} from './console-release.mjs';
import {assertLoginProtectionSecret,loginProtectionReceiptName} from '../security/runtime-secrets.mjs';
import {verifyConsoleProxyTrust,consoleProxyReceiptName} from '../security/proxy-trust.mjs';
import {loadNotificationRuntime} from '../notifications/runtime-secrets.mjs';
import {deriveNotificationStatus,fixtureRequest} from '../notifications/fixture.mjs';
import fs from'node:fs/promises';import path from'node:path';import{inspectResources,assertOwnership,docker}from'./docker.mjs';import{runtimeServices,loadRelease}from'./lifecycle.mjs';import{validGuid,RuntimeError,deploymentState}from'./state.mjs';
// Docker keeps Running=true while a container is paused or restarting.
function processState(container) {
 const state=container?.State;
 if(state?.Paused)return 'paused';
 if(state?.Restarting)return 'restarting';
 if(state?.Dead)return 'dead';
 if(state?.Running===true && state.Status==='running')return 'Running';
 return state?.Status??'Missing';
}
function serviceStatus(name,container) {
 const check=container?.Config?.Healthcheck?.Test;
 const health=container?.State?.Health;
 const expected=check?.length>0 && check[0]!=='NONE';
 return {name,state:processState(container),health:health?.Status??(health||expected?'unknown':null)};
}
export function deriveRuntimeStatus(state,{services,sources,nodes,storage=[],environmentStatus=null,errors=[],loginProtection={supported:false,state:'Legacy'}}){
 const base={schemaVersion:1,projectName:state.projectName,sourceRevision:state.releaseId,bindingPhase:state.bindingPhase??null,pendingConfiguration:state.pendingConfiguration??null,services,sources,nodes,storage,environmentStatus,errors,loginProtection};
 const running=services.every(s=>s.state==='Running'&&(s.health==null||s.health==='healthy'));
 if(!services.some(s=>['Running','paused','restarting'].includes(s.state)))return{...base,phase:'Stopped'};
 if(!running||sources.some(s=>s.state!=='Available'))return{...base,phase:'Degraded'};
 if(state.pendingConfiguration||state.bindingPhase==='Validated')return{...base,phase:'Degraded'};
 if(loginProtection.supported&&loginProtection.state!=='Ready')return{...base,phase:'Degraded'};
 if(!state.binding)return{...base,phase:'Unconfigured'};
 return{...base,phase:gatewayPhase(base)};
}
export function gatewayPhase({environmentStatus,nodes}){
 if(environmentStatus!=='Active'||nodes.length!==2)return 'Degraded';
 if(nodes.every(n=>n.currentVersion===0&&n.enabled&&n.fresh))return 'Registered';
 const ready=nodes.every(n=>n.instanceId&&n.enabled&&n.fresh&&n.reportedStatus==='Ready'&&n.desiredVersion>0&&n.currentVersion===n.desiredVersion&&n.currentSequence===n.desiredSequence&&n.acknowledged);
 return ready?'Ready':'Degraded';
}
// A pipeline may accept a late ACK after it has failed. Both kinds of evidence
// must belong to the successful release of the current published snapshot.
export function boundEnvironmentQuery(id, middleStage) {
  if (!validGuid(id)) throw new RuntimeError('Invalid bound environment.');
  if (middleStage!==undefined && (!Number.isSafeInteger(middleStage)||middleStage<2)) throw new RuntimeError('Invalid middle stage.');
  const prefix=middleStage===undefined?'local':`pipeline-stage-${middleStage}`;
  return `
    WITH bound AS (
      SELECT id, status, desired_config_version, deployment_sequence FROM environments WHERE id='${id}'::uuid
    ), successful_release AS (
      SELECT r.id, r.environment_id, r.to_config_version, r.deployment_sequence
      FROM bound e
      JOIN release_records r ON r.environment_id=e.id AND r.to_config_version=e.desired_config_version
        AND r.deployment_sequence=e.deployment_sequence AND r.status='Succeeded'
      WHERE e.deployment_sequence>0
    ), current_release AS (
      SELECT r.*, v.snapshot_hash FROM successful_release r
      JOIN gateway_config_versions v ON v.environment_id=r.environment_id AND v.version_no=r.to_config_version
        AND v.status='Published' AND v.snapshot_hash ~ '^[0-9a-f]{64}$'
    ), nodes AS (
      SELECT n.*,
        EXISTS (
          SELECT 1 FROM current_release r
          JOIN release_targets t ON t.release_id=r.id
          JOIN gateway_acks a ON a.release_id=t.release_id AND a.node_id=t.node_id AND a.instance_id=t.instance_id
          WHERE t.node_id=n.id AND t.instance_id=n.instance_id AND a.success
            AND a.config_version=r.to_config_version AND a.deployment_sequence=r.deployment_sequence
            AND a.payload_hash=r.snapshot_hash
        ) AS publication_ack,
        EXISTS (
          SELECT 1 FROM current_release r
          WHERE n.metadata->'runtimeApplication'->'schemaVersion'='1'::jsonb
            AND n.metadata->'runtimeApplication'->'instanceId'=to_jsonb(n.instance_id)
            AND n.metadata->'runtimeApplication'->'releaseId'=to_jsonb(r.id::text)
            AND n.metadata->'runtimeApplication'->'configVersion'=to_jsonb(r.to_config_version)
            AND n.metadata->'runtimeApplication'->'deploymentSequence'=to_jsonb(r.deployment_sequence)
            AND n.metadata->'runtimeApplication'->'payloadHash'=to_jsonb(r.snapshot_hash)
        ) AS runtime_confirmed
      FROM gateway_nodes n JOIN bound e ON n.environment_id=e.id
      WHERE n.node_name IN ('${prefix}-gateway-a','${prefix}-gateway-b')
    )
    SELECT json_build_object('environmentStatus',e.status,'nodes',coalesce((
      SELECT json_agg(json_build_object(
        'name',n.node_name,'instanceId',n.instance_id,'enabled',n.enabled,'reportedStatus',n.status,
        'lastHeartbeatAt',n.last_heartbeat_at,'fresh',coalesce(n.last_heartbeat_at>now()-interval '120 seconds',false),
        'currentVersion',n.current_config_version,'currentSequence',n.current_deployment_sequence,
        'desiredVersion',e.desired_config_version,'desiredSequence',e.deployment_sequence,
        'publicationAcknowledged',n.publication_ack,'runtimeConfirmed',n.runtime_confirmed,
        'acknowledged',n.publication_ack OR n.runtime_confirmed,
        'confirmationIssue',CASE
          WHEN n.publication_ack OR n.runtime_confirmed OR e.desired_config_version IS NULL OR e.desired_config_version=0 THEN NULL
          WHEN NOT EXISTS (SELECT FROM successful_release) THEN 'NoSuccessfulRelease'
          WHEN NOT EXISTS (SELECT FROM current_release) THEN 'NoPublishedSnapshot'
          ELSE 'NoMatchingConfirmation' END
      ) ORDER BY n.node_name) FROM nodes n
    ),'[]'::json)) FROM bound e`;
}

export async function getRuntimeStatus(state,{directory,inspect=inspectResources,run=docker}={}){
 state=deploymentState(state);const resources=await inspect(state,run);assertOwnership(state,resources);const containers=resources.filter(r=>r.Kind==='container'&&r.Config?.Labels?.['com.docker.compose.oneoff']!=='True');const get=name=>containers.find(r=>r.Config?.Labels?.['com.docker.compose.service']===name);
 const notification=directory?await loadNotificationRuntime(directory,state):null;
 const services=runtimeServices(state,notification).map(name=>serviceStatus(name,get(name)));
 const console=get('console'),pg=get('postgres');const errors=[];
 const consoleRunning=processState(console)==='Running',postgresRunning=processState(pg)==='Running';
 if(state.consoleRelease && consoleRunning){
  try{assertRunningConsole(state,resources);}
  catch(error){
   errors.push(error.message);
   services.find(service=>service.name==='console').health='unhealthy';
  }
 }
 const sources=await Promise.all([['collector','http://collector:13133'],['prometheus','http://prometheus:9090/-/ready'],['loki','http://loki:3100/ready'],['tempo','http://tempo:3200/ready']].map(async([name,url])=>{if(!consoleRunning)return{name,state:'Unknown',checkedAt:new Date().toISOString(),reason:'Console diagnostic process unavailable'};try{const result=await run(['exec',console.Id,'dotnet','/app/runtime-tool/WebApi.RuntimeTool.dll','probe',url],{allowFailure:true});return{name,state:result.exitCode===0?'Available':'Unavailable',checkedAt:new Date().toISOString()};}catch{return{name,state:'Unknown',checkedAt:new Date().toISOString(),reason:'Diagnostic request failed'};}}));
 let nodes=[],environmentStatus=null;
 if(state.binding&&postgresRunning){
 const sql=boundEnvironmentQuery(state.binding.environmentId);
 try{
  const result=await run(['exec',pg.Id,'psql','-U','webapi','-d','webapi','-At','-v','ON_ERROR_STOP=1','-v','VERBOSITY=sqlstate','-c',sql]);
  if(result.stdout.trim()){
   const body=JSON.parse(result.stdout.trim());
   nodes=body.nodes;environmentStatus=body.environmentStatus;
  }else errors.push('Bound environment is missing');
 }catch(error){
  const legacy=/\b(?:42P01|42703)\b/.test(error?.result?.stderr??'');
  errors.push(legacy?'Deployment evidence table or column missing; verify runtime schema before inferring readiness':'Node state unavailable; no readiness inferred');
 }}
 const storage=await Promise.all(resources.filter(r=>r.Kind==='volume'&&['pg','lkg-a','lkg-b','dp-keys','prometheus-data','loki-data','tempo-data'].some(v=>r.Name===state.projectName+'_'+v)).map(async r=>{const mounted=containers.find(c=>processState(c)==='Running'&&c.Mounts?.some(m=>m.Name===r.Name));const mount=mounted?.Mounts.find(m=>m.Name===r.Name);let bytesUsed=null,reason=null;try{if(!mounted||!mount)throw Error();const result=await run(['exec',mounted.Id,'du','-sb',mount.Destination],{allowFailure:true});if(result.exitCode!==0)throw Error();bytesUsed=Number(result.stdout.trim().split(/\s+/)[0]);if(!Number.isFinite(bytesUsed))throw Error();}catch{reason='Volume usage unavailable for this service image/state';bytesUsed=null;}return{name:r.Name,volumeId:r.Name,bytesUsed,reason};}));
 let notificationStatus=deriveNotificationStatus(notification);if(notification){let fixture=null,channels=[];try{fixture=await fixtureRequest(directory,state,'/owner/observations');}catch{errors.push('Notification fixture identity unavailable; no send success inferred');}if(postgresRunning)try{const rows=await run(['exec',pg.Id,'psql','-U','webapi','-d','webapi','-At','-v','ON_ERROR_STOP=1','-c',"select coalesce(json_agg(json_build_object('channel',channel,'configured',profile_id is not null,'enabled',enabled)),'[]'::json) from notification_channel_states"]);channels=JSON.parse(rows.stdout.trim());}catch{errors.push('Notification channel configuration unavailable');}notificationStatus=deriveNotificationStatus(notification,{fixture,channels});}
 let loginProtection={supported:false,state:'Legacy'};
 if(directory){try{const release=await loadRelease(path.join(directory,'release.json'));const definition=JSON.parse(await fs.readFile(path.join(directory,'artifacts',release.sourceRevision,'deploy/compose.runtime.yml'),'utf8'));if(definition.services?.['control-plane']?.environment?.Authentication__LoginProtection__HmacSecretFile){loginProtection={supported:true,state:'Unknown'};const secret=await assertLoginProtectionSecret(directory,state),receipt=JSON.parse(await fs.readFile(path.join(directory,consoleProxyReceiptName),'utf8')),cp=get('control-plane');const trust=receipt.ownerId===state.ownerId&&receipt.projectName===state.projectName&&await verifyConsoleProxyTrust(state,receipt,{inspect:async()=>resources});let mounted=false;if(processState(cp)==='Running'){const result=await run(['exec',cp.Id,'sha256sum','/run/secrets/login-protection-hmac'],{allowFailure:true});mounted=result.exitCode===0&&result.stdout.trim().split(/\s+/)[0]===secret.receipt.sha256;}loginProtection={supported:true,state:trust&&mounted?'Ready':'Degraded',proxyTrusted:trust,secretMounted:mounted};}}catch{loginProtection={supported:true,state:'Unknown'};errors.push('Login protection state unavailable; no readiness inferred');}}
 return {...deriveRuntimeStatus(state,{services,sources,nodes,storage,environmentStatus,errors,loginProtection}),notifications:notificationStatus};
}
