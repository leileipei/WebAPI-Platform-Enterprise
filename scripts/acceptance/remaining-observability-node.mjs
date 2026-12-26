import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {wait} from '../observability-scenario.mjs';

const ownerPattern=/^webapi-enterprise-e2e-observability-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const containerPattern=/^[0-9a-f]{64}$/;
const sourceFacts={
  archive:'V1.4',sha256:'cc61148914306cca3f6dbe1bdc96d49677c7010932e1f5756c25622b8677f221',
  manifest:'prototype/src/data/manifest.json:309-311',
  example:'prototype/src/data/catalog.mjs:27',applicationVersions:['v2.0.0','v2.0.0','v2.0.0'],
  consistency:['一致','一致','Config Lag'],appComparisonReference:null
};
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const mismatchPattern=/version\s*mismatch|(?:应用|软件|程序)?版本(?:不一致|不匹配|失配)/i;
const expectedKey=key=>/^(?=.*(?:app|software|program|gateway))(?=.*(?:expected|desired|target|approved|required))(?=.*version)/i.test(key)&&!/config/i.test(key);
const expectedLabel=label=>!/(配置|Config)/i.test(label)&&/(?:目标|期望|指定|要求|应部署).*(?:应用|软件|程序|网关|gateway).*版本|(?:应用|软件|程序|网关|gateway).*(?:目标|期望|指定|要求).*版本/i.test(label);
function command(program,args,options={}){
  try{
    return execFileSync(program,args,{stdio:['ignore','pipe','pipe'],encoding:'utf8',maxBuffer:4*1024*1024,timeout:180_000,...options}).trim();
  }catch(error){
    if(program==='docker'){
      const text=String(error.stderr??'');
      error.docker={command:args.slice(0,args[0]==='container'?2:1).join(' '),exitCode:error.status??null,
        reason:/removal of container .* already in progress|already being removed/i.test(text)?'removal_in_progress':
          /no such container/i.test(text)?'not_found':/port is already allocated|address already in use/i.test(text)?'port_in_use':'other'};
    }
    throw error;
  }
}
function inspect(id){
  assert.match(id,containerPattern);
  return JSON.parse(command('docker',['container','inspect',id]))[0];
}
function owned(project,service){
  const ids=command('docker',['container','ls','--no-trunc','--quiet','--filter','label=com.docker.compose.project='+project,
    '--filter','label=com.docker.compose.service='+service,'--filter','label=com.docker.compose.oneoff=False']).split('\n').filter(Boolean);
  assert.equal(ids.length,1,'Expected one running original '+service);
  const row=inspect(ids[0]);
  assert.equal(row.Config.Labels['com.docker.compose.project'],project);
  assert.equal(row.Config.Labels['com.docker.compose.service'],service);
  return row;
}
function assembly(row){
  const cmd=row.Config.Cmd;
  assert.ok(cmd.length===2&&cmd[0]==='dotnet'&&path.posix.basename(cmd[1])==='WebApi.Gateway.dll');
  return path.posix.resolve(row.Config.WorkingDir,cmd[1]);
}
function binaryHash(row){
  const result=command('docker',['exec',row.Id,'sha256sum',assembly(row)]).split(/\s+/)[0];
  assert.match(result,/^[a-f0-9]{64}$/);return result;
}
function localEndpoint(row,url){
  const address=new URL(url),bindings=row.NetworkSettings.Ports['8080/tcp'];
  assert.equal(address.protocol,'http:');assert.equal(address.hostname,'127.0.0.1');
  assert.deepEqual(bindings,[{HostIp:'127.0.0.1',HostPort:address.port}]);
  return '127.0.0.1:'+address.port+':8080';
}
const nodeFields=n=>({id:n.id,instanceId:n.instanceId,nodeName:n.nodeName,environmentId:n.environmentId,appVersion:n.appVersion,
  currentConfigVersion:n.currentConfigVersion,currentDeploymentSequence:n.currentDeploymentSequence,desiredConfigVersion:n.desiredConfigVersion,
  desiredDeploymentSequence:n.desiredDeploymentSequence,status:n.status,offline:n.offline,lastHeartbeatAt:n.lastHeartbeatAt});
function ready(rows,environmentId){
  return rows.length===2&&rows.every((r,j)=>r.environmentId===environmentId&&r.nodeName===['gateway-a','gateway-b'][j]&&r.enabled&&!r.offline&&
    r.status==='Ready'&&r.currentConfigVersion>0&&r.currentDeploymentSequence>0&&r.currentConfigVersion===r.desiredConfigVersion&&
    r.currentDeploymentSequence===r.desiredDeploymentSequence&&r.currentConfigVersion===rows[0].currentConfigVersion&&
    r.currentDeploymentSequence===rows[0].currentDeploymentSequence&&Number.isFinite(Date.parse(r.lastHeartbeatAt)));
}
async function proxy(s,nodes){
  const pair=await Promise.all([s.request(0),s.request(1)]);
  const facts=pair.map(r=>({http:r.status,backend:r.value?.backendId??null,method:r.value?.method,path:r.value?.path,
    deploymentSequence:r.value?.deploymentSequence}));
  assert.ok(facts.every((f,j)=>f.http===200&&['A','B'].includes(f.backend)&&f.method==='GET'&&f.path==='/orders'&&
    f.deploymentSequence===nodes[j].currentDeploymentSequence),'Business responses must come from the confirmed deployment');
  return facts;
}
async function selectScope(s,page){
  for(const [label,id] of [['当前组织',s.context.organizationId],['当前项目',s.context.projectId],['当前环境',s.context.environmentId]]){
    const select=page.getByLabel(label,{exact:true});
    await select.locator('option[value="'+id+'"]').waitFor({state:'attached'});
    if(await select.inputValue()!==id)await select.selectOption(id);
  }
}
async function targetEditor({s,page,go},env){
  await go('/environments');await selectScope(s,page);
  const row=page.getByRole('row').filter({has:page.getByRole('cell',{name:env.code,exact:true})});
  await row.getByRole('button',{name:'编辑',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('环境名称').waitFor();
  return dialog;
}
async function environmentTarget(h,env,desired){
  const dialog=await targetEditor(h,env),labels=await dialog.locator('label').evaluateAll(els=>els.map(e=>
    [...e.childNodes].filter(n=>n.nodeType===Node.TEXT_NODE).map(n=>n.textContent.trim()).join('').trim()).filter(Boolean));
  const fields=Object.keys(env),ui=labels.filter(expectedLabel),api=fields.filter(expectedKey);
  const record={environmentId:env.id,readEndpoint:'/api/v1/environments/'+env.id,declaredWriteContract:'GovernanceContracts.UpdateEnvironmentRequest',
    readFields:fields,editorLabels:labels,targetFields:api,targetControls:ui,plannedAppVersion:desired,persistedTarget:null,
    plannedValueOnly:true,settingVerified:false};
  await h.shot('remaining-node-versions-environment-editor');
  await dialog.press('Escape');await dialog.waitFor({state:'hidden'});
  return record;
}
async function setTarget(h,env,label,value){
  const dialog=await targetEditor(h,env),field=dialog.getByLabel(label,{exact:false});
  if(await field.evaluate(el=>el.tagName==='SELECT'))await field.selectOption(value??'');else await field.fill(value??'');
  const [response]=await Promise.all([h.page.waitForResponse(r=>r.request().method()==='PUT'&&new URL(r.url()).pathname==='/api/v1/environments/'+env.id),
    dialog.getByRole('button',{name:'保存',exact:true}).click()]);
  assert.ok(response.ok());await dialog.waitFor({state:'hidden'});
  return h.s.admin.request('/environments/'+env.id);
}
async function browserRows({s,page,go,shot},nodes,name,expected){
  await go('/nodes');await selectScope(s,page);
  const endpoint='/api/v1/environments/'+s.context.environmentId+'/gateway-nodes';
  const [response]=await Promise.all([page.waitForResponse(r=>r.request().method()==='GET'&&new URL(r.url()).pathname===endpoint),
    page.getByRole('button',{name:'刷新',exact:true}).click()]);
  assert.equal(response.status(),200);const collection=await response.json();assert.equal(collection.total,2);
  const headers=await page.getByRole('columnheader').allTextContents();
  const rows=[];
  for(const node of nodes){
    const row=page.getByRole('row').filter({has:page.getByRole('cell',{name:node.nodeName,exact:true})});
    await row.getByRole('cell',{name:node.appVersion,exact:true}).waitFor();
    const actual=collection.items.find(n=>n.id===node.id);assert.equal(actual?.instanceId,node.instanceId);
    assert.equal(actual.appVersion,node.appVersion);
    const cells=await row.getByRole('cell').allTextContents();
    assert.equal(cells[headers.indexOf('应用版本')],actual.appVersion);
    const stateColumn=headers.findIndex(x=>/(?:程序|应用|软件)版本/.test(x)&&/(?:匹配|一致|状态)/.test(x));
    const marker=mismatchPattern.test(cells.join(' '))||(stateColumn>=0&&/^(?:否|不一致|不匹配|异常)$/.test(cells[stateColumn]));
    rows.push({node:node.nodeName,applicationVersion:actual.appVersion,expectedAppVersion:expected,expectedMismatch:actual.appVersion!==expected,
      displayedMismatch:marker,status:cells[headers.indexOf('报告状态')],current:cells[headers.indexOf('实际配置 / 序列')],
      desired:cells[headers.indexOf('目标配置 / 序列')],consistent:cells[headers.indexOf('与目标一致')],cells:cells.slice(0,9)});
  }
  const signals=await page.locator('main').innerText();
  const explicitMismatch=mismatchPattern.test(signals);
  await shot('remaining-node-versions-'+name);
  return {headers,rows,explicitMismatch};
}
async function prepareBinary(s,base,revision,variant){
  const project=s.project,directory=await fs.realpath(s.directory);
  const workspace=base.Mounts.find(m=>m.Destination==='/workspace'&&m.Type==='bind');
  assert.ok(workspace,'Gateway source workspace mount is required');
  const root=await fs.realpath(workspace.Source);
  assert.equal(path.dirname(directory),path.join(root,'.runtime','e2e'));
  assert.equal(path.basename(directory),project);
  const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
  const sources=['src/WebApi.Gateway','src/WebApi.HttpSecurity','src/WebApi.Infrastructure','src/WebApi.Domain','src/WebApi.Contracts',
    'third_party','Directory.Build.props','Directory.Packages.props','global.json','NuGet.config'];
  const tree=command('git',['-C',repo,'ls-tree','-rz',revision,...sources]).split('\0').filter(Boolean);
  assert.ok(tree.length>0);
  for(const entry of tree){
    const match=/^(\d+) blob ([a-f0-9]{40})\t(.+)$/.exec(entry);
    assert.ok(match&&match[3]&&!match[3].split('/').includes('..'));
    const file=path.join(root,match[3]),bytes=match[1]==='120000'?Buffer.from(await fs.readlink(file)):await fs.readFile(file);
    const blob=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
    assert.equal(blob,match[2],'Served checkout differs from the candidate source');
  }
  const labels=base.Config.Labels,files=labels['com.docker.compose.project.config_files'].split(',');
  for(const file of files){
    const checked=await fs.realpath(file);
    if(checked.startsWith(root+path.sep))continue;
    const topology=JSON.parse(await fs.readFile(checked,'utf8'));
    assert.deepEqual(Object.keys(topology.services??{}),['sdk']);
    assert.deepEqual(Object.keys(topology.networks??{}),['default']);
    const network=base.NetworkSettings.Networks[project+'_default'];assert.ok(network);
    const [live]=JSON.parse(command('docker',['network','inspect',network.NetworkID]));
    assert.equal(live.Labels['com.docker.compose.project'],project);
    assert.ok(live.IPAM.Config.some(c=>c.Subnet===topology.networks.default.ipam.config[0].subnet),'External topology must match the actual isolated owner network');
  }
  const relative=path.relative(root,directory);
  const portLines=(await fs.readFile(path.join(directory,'ports.env'),'utf8')).trim().split(/\r?\n/);
  const environment={...process.env,WEBAPI_E2E_PROJECT:project,WEBAPI_E2E_DIRECTORY:directory,WEBAPI_E2E_RELATIVE_DIR:relative,
    WEBAPI_ENVIRONMENT_ID:s.context.environmentId};
  for(const line of portLines){
    const match=/^(WEBAPI_OBS_(?:CP|COLLECTOR|PROMETHEUS|LOKI|TEMPO|CONSOLE|GATEWAY_A|GATEWAY_B|BACKEND_A|BACKEND_B)_PORT)=([0-9]+)$/.exec(line);
    assert.ok(match&&Number(match[2])>0&&Number(match[2])<=65535);environment[match[1]]=match[2];
  }
  const compose=(...args)=>command('docker',['compose','-p',project,...files.flatMap(f=>['-f',f]),...args],{cwd:root,env:environment});
  const temp=await fs.mkdtemp(path.join(directory,'p26-version-')),archive=path.join(temp,'source.tar');
  const inside='/workspace/'+path.relative(root,temp).split(path.sep).join('/');
  const assemblyPath=path.join(temp,'WebApi.Gateway.dll');
  try{
    command('git',['-C',repo,'archive','--format=tar','--output='+archive,revision,...sources]);
    // The isolated SDK already restored this locked dependency graph for the original gateways.
    // Use only that owner's package cache; compile into the private fixture, keeping the served files intact.
    compose('run','--rm','--no-deps','-T','--pull','never','sdk','sh','-ec',[
      'work=$(mktemp -d)',
      'mkdir "$work/src-copy" "$work/offline-feed"',
      'tar -xf "$1/source.tar" -C "$work/src-copy"',
      'cd "$work/src-copy"',
      'dotnet restore src/WebApi.Gateway/WebApi.Gateway.csproj --locked-mode --source "$work/offline-feed" -p:NuGetAudit=false',
      'dotnet build src/WebApi.Gateway/WebApi.Gateway.csproj -c Release --no-restore -p:InformationalVersion="$2" -p:IncludeSourceRevisionInInformationalVersion=false',
      'cp src/WebApi.Gateway/bin/Release/net10.0/WebApi.Gateway.dll "$1/WebApi.Gateway.dll"'
    ].join('\n'),'p26-build',inside,variant);
    const sha256=digest(await fs.readFile(assemblyPath));
    return {temp,assemblyPath,archiveSha256:digest(await fs.readFile(archive)),sha256,compose,sourceFilesChecked:tree.length};
  }catch(e){await fs.rm(temp,{recursive:true,force:true});throw e;}
}

export async function nodeVersions(h){
  const {s,record}=h,env=s.context.environmentId,owner=s.project;
  assert.match(owner,ownerPattern);assert.equal(process.env.WEBAPI_E2E_PROJECT,owner);
  const manifest=JSON.parse(await fs.readFile(path.join(s.directory,'observability-context.json'),'utf8'));
  assert.equal(manifest.project,owner);assert.match(manifest.sourceRevision,/^[a-f0-9]{40}$/);
  const facts={project:owner,sourceRevision:manifest.sourceRevision,environmentId:env,prototype:sourceFacts,
    confirmedCriterion:'每个节点的实际程序版本对环境指定程序版本，两台均旧应分别标记'};
  const collection='/environments/'+env+'/gateway-nodes';
  const getNodes=async()=>[...(await s.list(collection))].sort((a,b)=>a.nodeName.localeCompare(b.nodeName));
  let stage='原始节点',built,base,originalA,nodes,business,attemptedStop=false,restored=false,failure,restoreFailure;
  let mixedInstanceId,alternateId,restoreStage;
  let environment,variant,oldSetting,targetMutation=false,targetRestoreFailure;
  const alternateName=owner+'-p26-'+randomUUID().slice(0,8);
  const lookupAlternate=()=>command('docker',['container','ls','--all','--no-trunc','--quiet','--filter','label=com.docker.compose.project='+owner,'--filter','name=^/'+alternateName+'$']);
  function removeAlternate(){
    const id=lookupAlternate();
    if(!id)return;
    const found=inspect(id),labels=found.Config.Labels;
    assert.equal(found.Name,'/'+alternateName);assert.equal(labels['com.docker.compose.project'],owner);
    assert.equal(labels['com.docker.compose.service'],'gateway-b');assert.equal(labels['com.docker.compose.oneoff']?.toLowerCase(),'true');
    assert.notEqual(id,base.Id);
    if(alternateId)assert.equal(id,alternateId);
    assert.equal(found.HostConfig.AutoRemove,false);
    if(found.State.Running)command('docker',['container','stop','--time','8',id]);
    command('docker',['container','rm',id]);
    assert.equal(lookupAlternate(),'');
  }
  try{
    originalA=owned(owner,'gateway-a');base=owned(owner,'gateway-b');
    assert.equal(originalA.Config.Labels['com.docker.compose.project.config_files'],base.Config.Labels['com.docker.compose.project.config_files']);
    localEndpoint(originalA,s.endpoints.gateway_a);const publish=localEndpoint(base,s.endpoints.gateway_b);
    nodes=await wait(getNodes,rows=>ready(rows,env),65);
    assert.equal(nodes[0].appVersion,nodes[1].appVersion);
    const semver=/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(nodes[0].appVersion);assert.ok(semver);
    variant=semver[1]+'.'+semver[2]+'.'+(Number(semver[3])+1)+'-p26.'+manifest.sourceRevision.slice(0,12);
    stage='读取环境指定程序版本';environment=await s.admin.request('/environments/'+env);
    assert.equal(environment.projectId,s.context.projectId);
    facts.target=await environmentTarget(h,environment,variant);
    if(facts.target.targetFields.length===1&&facts.target.targetControls.length===1){
      const key=facts.target.targetFields[0],label=facts.target.targetControls[0];
      oldSetting=environment[key];targetMutation=true;
      const updated=await setTarget(h,environment,label,variant);
      assert.equal(updated[key],variant);
      Object.assign(facts.target,{settingVerified:true,persistedTarget:updated[key],plannedValueOnly:false});
    }
    stage='两台同旧';
    business=await proxy(s,nodes);
    facts.original={containers:{gatewayA:originalA.Id,gatewayB:base.Id},binarySha256:binaryHash(base),image:base.Image,configHash:base.Config.Labels['com.docker.compose.config-hash'],
      nodes:nodes.map(nodeFields),business,screen:await browserRows(h,nodes,'original',variant)};
    assert.equal(binaryHash(originalA),facts.original.binarySha256);
    assert.notEqual(variant,nodes[0].appVersion);
    stage='构建不同程序版本';built=await prepareBinary(s,base,manifest.sourceRevision,variant);
    assert.notEqual(built.sha256,facts.original.binarySha256);
    facts.variantBuild={informationalVersion:variant,archiveSha256:built.archiveSha256,binarySha256:built.sha256,
      sourceFilesChecked:built.sourceFilesChecked,lockedRestore:true};
    stage='切换 B 进程';attemptedStop=true;
    command('docker',['container','stop','--time','8',base.Id]);
    // Keep this named one-off until the explicit stop and remove complete. An
    // automatically removed container can vanish between those two operations.
    built.compose('run','--detach','--no-deps','--pull','never','--name',alternateName,
      '--publish',publish,'--volume',built.assemblyPath+':'+assembly(base)+':ro','gateway-b');
    const alt=inspect(command('docker',['container','inspect','--format','{{.Id}}',alternateName]));
    alternateId=alt.Id;assert.equal(alt.HostConfig.AutoRemove,false);
    assert.equal(alt.Name,'/'+alternateName);assert.equal(alt.Config.Labels['com.docker.compose.project'],owner);
    assert.equal(alt.Config.Labels['com.docker.compose.service'],'gateway-b');assert.equal(alt.Image,base.Image);
    assert.equal(localEndpoint(alt,s.endpoints.gateway_b),publish);
    assert.equal(binaryHash(alt),built.sha256);assert.equal(owned(owner,'gateway-a').Id,originalA.Id);
    stage='不同应用版本、相同发布';
    const current=await wait(getNodes,rows=>ready(rows,env)&&rows[0].instanceId===nodes[0].instanceId&&rows[1].instanceId!==nodes[1].instanceId&&
      rows[1].appVersion===variant&&rows[0].appVersion===nodes[0].appVersion&&rows.every((r,j)=>r.id===nodes[j].id&&
        r.currentConfigVersion===nodes[j].currentConfigVersion&&r.currentDeploymentSequence===nodes[j].currentDeploymentSequence),75);
    const live=await proxy(s,current);assert.deepEqual(live,business);
    mixedInstanceId=current[1].instanceId;
    facts.mixed={containers:{gatewayA:originalA.Id,gatewayB:alt.Id},nodes:current.map(nodeFields),business:live,screen:await browserRows(h,current,'mixed',variant)};
  }catch(e){failure={stage,type:e.name,docker:e.docker,line:e.stack?.match(/remaining-observability-node\.mjs:(\d+)/)?.[1]};}
  finally{
    if(attemptedStop){
      try{
        restoreStage='移除本次替代容器';
        removeAlternate();
        restoreStage='启动原 gateway-b';
        if(!inspect(base.Id).State.Running)command('docker',['container','start',base.Id]);
        restoreStage='核对原进程心跳和已发布配置';
        const recovered=await wait(getNodes,rows=>ready(rows,env)&&rows.every((n,j)=>n.id===nodes[j].id&&n.appVersion===nodes[j].appVersion&&
          n.currentConfigVersion===nodes[j].currentConfigVersion&&n.currentDeploymentSequence===nodes[j].currentDeploymentSequence)&&
          rows[0].instanceId===nodes[0].instanceId&&rows[1].instanceId!==nodes[1].instanceId&&rows[1].instanceId!==mixedInstanceId,75);
        restoreStage='核对两个原容器、镜像、程序集、配置及业务';
        const recoveredB=owned(owner,'gateway-b');
        assert.equal(recoveredB.Id,base.Id);assert.equal(owned(owner,'gateway-a').Id,originalA.Id);
        assert.equal(binaryHash(recoveredB),facts.original.binarySha256);assert.equal(recoveredB.Image,base.Image);
        assert.equal(recoveredB.Config.Labels['com.docker.compose.config-hash'],facts.original.configHash);
        localEndpoint(recoveredB,s.endpoints.gateway_b);
        const live=await wait(()=>proxy(s,recovered),p=>p.every(r=>r.http===200),20);assert.deepEqual(live,business);
        facts.restoration={containers:{gatewayA:originalA.Id,gatewayB:recoveredB.Id},alternateRemoved:lookupAlternate()==='',originalContainers:true,
          originalBinary:true,originalComposeConfig:true,nodes:recovered.map(nodeFields),business:live};
        restoreStage='核对恢复后的节点表';
        restored=true;facts.restoration.screen=await browserRows(h,recovered,'restored',variant);
      }catch(e){restoreFailure={stage:restoreStage,type:e.name,docker:e.docker,line:e.stack?.match(/remaining-observability-node\.mjs:(\d+)/)?.[1]};}
    }
    if(targetMutation){
      try{
        const reset=await setTarget(h,environment,facts.target.targetControls[0],oldSetting);
        assert.equal(reset[facts.target.targetFields[0]]??null,oldSetting??null);facts.target.originalSettingRestored=true;
      }catch(e){targetRestoreFailure={type:e.name,line:e.stack?.match(/remaining-observability-node\.mjs:(\d+)/)?.[1]};}
    }
    if(built&&(!attemptedStop||restored))await fs.rm(built.temp,{recursive:true,force:true});
  }
  facts.interrupted=failure??null;facts.restorationIssue=restoreFailure??null;facts.environmentRestoreIssue=targetRestoreFailure??null;
  let status='pending',observation='尚缺每个节点实际程序版本与环境指定版本的完整对照，已记录中断阶段。';
  if(facts.target&&facts.target.targetFields.length===0&&facts.target.targetControls.length===0){
    status='fail';observation='正式环境详情和可写编辑器均没有指定网关程序版本的字段。目标值取自验收计划。';
    if(facts.mixed&&facts.restoration?.screen){
      const displayed=screen=>screen.rows.filter(row=>row.displayedMismatch).map(row=>row.node).join('、')||'无';
      observation+=' 两台同旧时页面提示异常的节点为“'+displayed(facts.original.screen)+'”，一新一旧时为“'+displayed(facts.mixed.screen)+'”。原网关恢复后两条业务请求均返回 200。';
    }
  }else if(facts.target?.settingVerified&&facts.mixed&&restored&&!failure&&!restoreFailure&&!targetRestoreFailure){
    const screens=[facts.original.screen,facts.mixed.screen,facts.restoration.screen];
    const matched=screens.every(screen=>screen.rows.every(r=>r.displayedMismatch===r.expectedMismatch));
    status=matched?'pass':'fail';observation=matched?'已在环境登记程序版本；两台同旧及一新一旧时，每台节点的匹配状态均正确，原环境设置和两个节点已恢复。':
      '已登记并回读环境目标程序版本，节点在同旧或混合样例中的异常标记与实际版本不符。';
  }
  await record('P26-S03',status,observation,facts);
  if(attemptedStop&&(!restored||restoreFailure)||targetRestoreFailure)throw Error('P26 owner gateway or environment restoration could not be verified');
}
