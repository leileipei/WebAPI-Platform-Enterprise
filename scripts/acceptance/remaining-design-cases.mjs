import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import path from 'node:path';

const api='/api/v1';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const btn=(root,name)=>root.getByRole('button',{name,exact:typeof name==='string'});
const cell=(root,value)=>root.getByRole('row').filter({has:root.getByRole('cell',{name:value,exact:true})});
const allowed=r=>r.status>=200&&r.status<300;
const denied=r=>[401,403,404].includes(r.status);
const fact=r=>({http:r.status,code:r.body?.code??null});
const visible=async locator=>(await locator.count())>0&&await locator.first().isVisible();
async function setSelect(locator,value){
  await locator.locator('option[value="'+value+'"]').waitFor({state:'attached'});
  if(await locator.inputValue()!==value) await locator.selectOption(value);
}
async function scoped(page,i){
  for(const [label,id] of [['当前组织',i.organizationId],['当前项目',i.projectId],['当前环境',i.environmentId]])
    await setSelect(page.getByLabel(label,{exact:true}),id);
}
async function http(ctx,method,route,data,revision){
  assert.ok(route.startsWith('/')&&!route.startsWith('//'));
  const headers={};
  if(method!=='GET'){
    const response=await ctx.request.get(api+'/auth/csrf',{maxRedirects:0});
    assert.equal(response.status(),200);headers['X-CSRF-Token']=(await response.json()).token;
    headers['Idempotency-Key']=randomUUID();if(revision!=null)headers['If-Match']='"'+revision+'"';
  }
  const res=await ctx.request.fetch(api+route,{method,data,headers,maxRedirects:0});
  const raw=await res.body();let body;
  try{body=JSON.parse(raw);}catch{body=null;}
  return {status:res.status(),body,raw,etag:res.headers().etag};
}
async function tx(page,method,route,action){
  const [res]=await Promise.all([page.waitForResponse(r=>r.request().method()===method&&
    (typeof route==='string'?new URL(r.url()).pathname===api+route:route(new URL(r.url()))),{timeout:20000}),action()]);
  return {status:res.status(),body:await res.json().catch(()=>null),sent:res.request().postData()?res.request().postDataJSON():null};
}
async function takeDownload(page,click){
  const [download]=await Promise.all([page.waitForEvent('download'),click()]);
  const bytes=await readFile(await download.path());
  return {filename:download.suggestedFilename(),bytes,sha256:hash(bytes)};
}
function nativeReceipts(i){
  const cache=new Map();
  return async (suite,names)=>{
    if(!process.env.WEBAPI_ACCEPTANCE_NATIVE_DIR)return {verified:false,suite,names,reason:'native_receipt_unavailable'};
    if(!cache.has(suite)){
      const bytes=await readFile(path.join(process.env.WEBAPI_ACCEPTANCE_NATIVE_DIR,suite+'.json'));
      const row=JSON.parse(bytes);assert.equal(row.productRevision,i.productRevision);
      assert.equal(row.failed,0);assert.equal(row.skipped,0);assert.ok(Array.isArray(row.executed)&&row.executed.length===row.passed);
      cache.set(suite,{row,sha256:hash(bytes)});
    }
    const {row,sha256}=cache.get(suite);
    const matches=names.map(name=>({name,count:row.executed.filter(fqn=>typeof fqn==='string'&&
      (fqn===name||fqn.startsWith(name+'('))).length}));
    return {verified:matches.every(x=>x.count>0),suite,sha256,productRevision:row.productRevision,matches};
  };
}

export async function run(h){
  const i=h.info, owners=new Map(), seen=new Set(), errors=new Map(), native=nativeReceipts(i);
  const ledger=JSON.parse(await readFile(new URL('../../docs/deployment/requirements-acceptance-current.json',import.meta.url)));
  const fixed=ledger.batches.find(b => b.id === 'B10').requirementIds;
  const labels=Object.fromEntries(ledger.requirements.filter(x=>fixed.includes(x.id)).map(x=>[x.id,x.originalRequirement]));
  function record(id,ok,observation,facts){
    assert.ok(fixed.includes(id)&&!seen.has(id),id);h.record(id,ok===null?'pending':ok?'pass':'fail',observation,{requirement:labels[id],...facts});seen.add(id);
  }
  async function open(name,route){
    if(!owners.has(name))owners.set(name,await h.login(name,route));
    const actor=owners.get(name);await actor.page.goto(h.base+route);
    await scoped(actor.page,i);return actor;
  }
  const state={h,i,record,native,open,read:(ctx,route)=>h.get(ctx,api+route),snapshot:(page,name)=>h.shot(page,'design-'+name)};
  for(const [name,runCases] of [
    ['detail',details],['versions',versions],['wizard',wizard],
    ['routes',routes],['schema',schemas],['comparison',comparison],
    ['import',imports],['permissions',permissions],['openapi-sync',schemaSync]
  ]){
    try{await runCases(state);}
    catch(e){
      const failed={section:name,type:e.name,at:e.stack?.split('\n').filter(s=>s.includes('remaining-design-cases.mjs')).slice(0,3)
        .map(s=>s.match(/remaining-design-cases\.mjs:(\d+):(\d+)/)?.slice(1).map(Number))};
      if(process.env.WEBAPI_ACCEPTANCE_DIAGNOSTICS==='1')console.error('design',name,JSON.stringify(failed),
        String(e.message).split('\n').filter(s=>s.trim()&&!/token|cookie|password|authorization/i.test(s)).slice(0,5).join(' ').slice(0,340));
      const ownedIds=runCases.toString().match(/P\d\d-[ACPS]\d\d/g)??[];
      for(const id of ownedIds)if(!seen.has(id))errors.set(id,failed);
    }
  }
  for(const id of fixed)if(!seen.has(id))record(id,null,'该项的完整操作或独立回读尚缺实测结果。',{diagnostic:errors.get(id)??null});
}

async function details({i,open,read,record,snapshot}){
  const target='/apis/'+i.apiId,{page,ctx}=await open('writer',target);
  const d=await read(ctx,target+'?environmentId='+i.environmentId);
  await page.getByRole('heading',{name:d.api.name,exact:true}).waitFor();
  const header=await page.locator('main .page-head').first().innerText();
  const cards=await page.locator('.metric-grid').first().innerText();
  const directory=await read(ctx,'/projects/'+i.projectId+'/apis?'+new URLSearchParams({directory:'true',q:d.api.code,environmentId:i.environmentId}));
  const owner=directory.items.find(row=>row.id===d.api.id&&row.ownerUserId===d.api.ownerUserId)?.ownerName;
  assert.ok(owner);
  const headerFields={name:header.includes(d.api.name),code:header.includes(d.api.code),owner:header.includes(owner),
    status:/已发布|Published/.test(header)};
  record('P09-C01',Object.values(headerFields).every(Boolean),
    '将原型头部要求的名称、编码、负责人和发布状态与当前详情逐字段对照。',{apiId:d.api.id,code:d.api.code,owner,workingRevision:d.workingRevision,headerFields,header,cards});
  const overview=await read(ctx,target+'/overview?environmentId='+i.environmentId);
  const summary=page.getByRole('region',{name:'API 运行总览'});await summary.getByRole('heading',{name:'最近发布'}).waitFor();
  const displayed=await summary.innerText(), route=overview.routePolicies?.find(r=>r.routeId===i.routeId);
  const health=overview.clusters?.find(c=>c.clusterId===i.clusterId), release=overview.releases?.find(r=>r.id===i.releaseId);
  record('P09-C04',!!route&&overview.runningState==='Confirmed'&&displayed.includes(route.path)&&displayed.includes(String(route.timeoutMs)),
    '运行路由摘要与当前环境已确认快照中的路径、认证和超时逐项核对。',{apiId:i.apiId,environmentId:i.environmentId,state:overview.runningState,route});
  record('P09-C05',!!route&&displayed.includes(route.authentication)&&displayed.includes(String(route.timeoutMs))&&
    (overview.policies.length?overview.policies.every(p=>displayed.includes(p.policyId)):displayed.includes('没有记录其他显式策略绑定')),
    '核对快照实际生效的认证与超时，以及显式策略绑定的显示。',{route,policies:overview.policies,configVersion:overview.configVersion});
  record('P09-C06',health?.health==='Healthy'&&displayed.includes('健康')&&i.healthSamples?.every(s=>s.clusterId===i.clusterId&&s.activeHealth==='Healthy'),
    '详情健康标签、运行总览与两台隔离网关的后端探测回执核对。',{cluster:health,samples:i.healthSamples?.map(x=>({node:x.nodeName,health:x.activeHealth}))});
  record('P09-C07',!!release&&release.status==='Succeeded'&&await visible(summary.locator('a[href="/releases/'+i.releaseId+'"]'))&&displayed.includes(release.releaseNo),
    '从运行总览核对真实成功发布的单号、状态和详情链接。',{release,apiId:i.apiId});
  const kpi=await tx(page,'GET',u=>u.pathname===api+'/observability/apis/'+i.apiId+'/metrics',()=>btn(summary,'刷新总览').click());
  const fields=await summary.locator('dl dt').allTextContents(),values=await summary.locator('dl dd').allTextContents();
  const kpis=kpi.body?.data?.kpis??[], numeric=kpis.filter(x=>typeof x.value==='number');
  const kpiTitle=await summary.getByRole('heading',{name:/运行 KPI/}).innerText();
  const requiredWindow=/24\s*(小时|h)/i.test(kpiTitle),has5xx=fields.some(x=>/5xx/i.test(x));
  record('P09-C03',requiredWindow&&has5xx?(numeric.length?allowed(kpi)&&values.some(x=>x!=='—'):null):false,
    '按原型 24 小时窗口与 RPS、成功率、P95、5xx 逐项核对，并记录隔离指标源的实际响应。',
    {sourceParagraph:300,http:kpi.status,sourceState:kpi.body?.sourceState,kpiTitle,has5xx,fields,values,kpis:kpis.map(x=>({metric:x.metric,value:x.value,unit:x.unit,sampleCount:x.sampleCount}))});
  const tabs=page.locator('main .tabs').first(),visited=[];
  const tabLabels=await tabs.getByRole('button').allTextContents(),requestedTabs=['总览','版本','路由','Schema','监控','调用方','发布记录'];
  for(const title of ['总览','路由','Schema','监控','调用方','发布记录','参数','OpenAPI','版本']){
    await btn(tabs,title).click();
    const region={'总览':'API 运行总览','监控':'API 监控','调用方':'API 调用方','发布记录':'API 发布记录','OpenAPI':'版本 OpenAPI 文档','版本':'版本时间线'}[title];
    if(region)await page.getByRole('region',{name:region,exact:true}).waitFor();
    if(title==='路由')await page.getByRole('heading',{name:'路由配置',exact:true}).waitFor();
    visited.push({title,active:await btn(tabs,title).evaluate(el=>el.classList.contains('active')),region:region??null});
  }
  record('P09-C02',visited.every(x=>x.active)&&requestedTabs.every(x=>tabLabels.includes(x)),'逐次打开实际标签并确认对应业务内容，核对总览、版本、路由、Schema、监控、调用方及发布记录。',{requestedTabs,tabLabels,visited,apiId:i.apiId});
  const timeline=page.getByRole('region',{name:'版本时间线'});await timeline.locator('time').first().waitFor();
  const events=await timeline.locator('time').evaluateAll(els=>els.map(x=>x.dateTime));
  const v=d.versions.find(x=>x.id===i.apiVersionId),row=cell(page,v.version);await row.waitFor();
  record('P10-C01',events.some(x=>Date.parse(x)===Date.parse(v.createdAt))&&events.some(x=>Date.parse(x)===Date.parse(v.sealedAt)),
    '版本时间线的创建与封存时间分别匹配真实版本的两个时间戳。',{versionId:v.id,createdAt:v.createdAt,sealedAt:v.sealedAt,events});
  record('P10-C02',await visible(row.getByRole('cell',{name:v.status,exact:true}))&&v.status==='Published',
    '在版本表匹配已封存版本的真实状态。',{version:v.version,status:v.status,apiId:i.apiId});
  record('P10-C03',await visible(row.getByRole('cell',{name:v.changeType,exact:true})),
    '版本变更类型与持久化元数据相符。',{versionId:v.id,changeType:v.changeType});
  const ro=await btn(row,'编辑').isDisabled(), immutable=await http(ctx,'PUT','/versions/'+v.id,{version:v.version,changeType:'unknown'},v.revision);
  const unchanged=(await read(ctx,'/versions/'+v.id)).revision===v.revision;
  for(const id of ['P07-S03','P09-S02','P10-S01'])record(id,ro&&immutable.status===409&&unchanged,
    '封存版本的编辑控件禁用，正常编辑请求得到不可修改响应，持久化修订不变。',{versionId:v.id,status:v.status,disabled:ro,unchanged,...fact(immutable)});
  await btn(row,'查看 OpenAPI').click();const panel=page.getByRole('region',{name:'版本 OpenAPI 文档'});
  const doc=await takeDownload(page,()=>btn(panel,'下载规范化 JSON').click());
  const direct=await http(ctx,'GET','/versions/'+v.id+'/openapi?representation=json');
  for(const id of ['P10-C05','P10-A04'])record(id,allowed(direct)&&doc.sha256===hash(direct.raw)&&JSON.parse(doc.bytes).paths['/orders']!==undefined,
    '实际下载版本 OpenAPI，下载内容哈希与接口回读一致并含对应操作。',{versionId:v.id,filename:doc.filename,sha256:doc.sha256,http:direct.status});
  await snapshot(page,'detail-overview');
  const monitorPath='/observability/apis/'+i.apiId,monitorLink=page.locator('main .page-head').first().getByRole('link',{name:'运行监控',exact:true});
  const targetHref=await monitorLink.getAttribute('href');
  const monitoring=await tx(page,'GET',u=>u.pathname===api+monitorPath+'/metrics'&&u.searchParams.get('environmentId')===i.environmentId,
    ()=>monitorLink.click());
  await page.waitForURL(url=>url.pathname===monitorPath);
  const monitoringTitle=page.getByRole('heading',{name:'API 监控详情',exact:true});await monitoringTitle.waitFor();
  record('P09-A04',targetHref===monitorPath&&new URL(page.url()).pathname===monitorPath&&await monitoringTitle.isVisible(),
    '实际从详情进入同一 API 的监控页，核实当前环境的指标请求及标题。',{apiId:i.apiId,path:new URL(page.url()).pathname,
      heading:await monitoringTitle.innerText(),href:targetHref,environmentId:i.environmentId,metricResponse:fact(monitoring)});
}

async function versions({i,open,read,record,snapshot}){
  const ap='/apis/'+i.designApiId,{page,ctx}=await open('writer',ap);
  const detail=await read(ctx,ap+'?environmentId='+i.environmentId);
  const baseline=detail.versions.find(v=>v.id===i.designBaseVersionId);
  await btn(cell(page,baseline.version),'编辑').click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('变更类型').selectOption('unknown');
  const edit=await tx(page,'PUT','/versions/'+baseline.id,()=>btn(dialog,'保存').click());
  const edited=await read(ctx,'/versions/'+baseline.id);
  record('P09-A01',allowed(edit)&&edited.changeType==='unknown'&&edited.revision===baseline.revision+1,
    '通过详情表单保存草稿版本变更类型，独立回读确认修订前进。',{versionId:baseline.id,before:baseline.revision,after:edited.revision,changeType:edited.changeType,...fact(edit)});
  await btn(page,/新建版本/).click();const create=page.getByRole('dialog',{name:'新建版本'});
  const name='5.0.0-'+randomUUID().slice(0,6);
  await create.getByLabel('版本号').fill(name);
  const added=await tx(page,'POST',ap+'/versions',()=>btn(create,'保存').click());
  const row=await read(ctx,'/versions/'+added.body.id);
  for(const id of ['P09-A02','P10-A01'])record(id,allowed(added)&&row.apiId===i.designApiId&&row.version===name&&row.status==='Draft',
    '实际新建 API 版本并通过版本详情确认工作状态和归属。',{apiId:row.apiId,id:row.id,version:row.version,state:row.status,...fact(added)});
  const duplicate=await http(ctx,'POST',ap+'/versions',{version:name});
  const versionList=await read(ctx,ap+'/versions');
  record('P10-S02',duplicate.status===409&&versionList.filter(v=>v.version===name).length===1,
    '在同一 API 再次提交相同版本号，核对冲突响应及唯一持久化记录。',{name,count:versionList.filter(v=>v.version===name).length,...fact(duplicate)});
  await btn(cell(page,name),'废弃版本').click();const retired=await tx(page,'POST','/versions/'+row.id+'/retire',()=>btn(page.getByRole('dialog'),'保存').click());
  const saved=await read(ctx,'/versions/'+row.id);
  record('P10-A03',allowed(retired)&&saved.status==='Retired'&&saved.revision===row.revision+1,
    '实际确认废弃并回读 Retired 状态与递增修订。',{versionId:row.id,revision:saved.revision,state:saved.status,...fact(retired)});
  const activeRow=cell(page,baseline.version);
  await btn(activeRow,'定义').click();await setSelect(page.locator('main .card .filter-bar').getByRole('combobox',{name:/^API 版本/}),i.designVersionId);
  const projectEnv=page.getByLabel('当前环境',{exact:true});
  const switchResult=await tx(page,'GET',u=>u.pathname===api+ap&&u.searchParams.get('environmentId')===i.designQaEnvId,()=>setSelect(projectEnv,i.designQaEnvId));
  const qaOverview=await read(ctx,ap+'/overview?environmentId='+i.designQaEnvId);
  record('P09-S01',switchResult.body?.api.id===i.designApiId&&Object.hasOwn(switchResult.body.runningConfigVersion,i.designQaEnvId)&&qaOverview.environmentId===i.designQaEnvId&&
    switchResult.body.versions.some(v=>v.id===i.designVersionId),'实际切换工作版本和环境，核对 API 归属、返回版本与当前环境的运行总览。',
    {fromVersionId:baseline.id,toVersionId:i.designVersionId,fromEnvironment:i.environmentId,toEnvironment:i.designQaEnvId,runningState:qaOverview.runningState,...fact(switchResult)});
  await setSelect(projectEnv,i.environmentId);await snapshot(page,'versions');
}

async function wizard({i,open,read,record,snapshot}){
  const ap='/apis/'+i.designApiId, route=ap+'/wizard',{page,ctx}=await open('writer',ap);
  await page.getByRole('link',{name:/配置与发布向导/}).click();await page.waitForURL('**'+route);
  const steps=page.locator('main .wizard-steps button');await steps.first().waitFor();
  const names=await steps.allTextContents();
  const phases=[/基本信息/,/版本|OpenAPI/,/Route|路由/,/Upstream|后端/,/Policy|策略/,/Review|评审/];
  record('P07-C01',names.length===6&&phases.every((pattern,j)=>pattern.test(names[j])),
    '逐步对照原型的基本信息、版本、Route、Upstream、Policy、Review 六步与实现。',{sourceParagraph:254,steps:names,apiId:i.designApiId});
  const initial=await read(ctx,ap);
  await btn(page,'编辑 API').click();const dialog=page.getByRole('dialog',{name:'编辑 API'});
  const name=dialog.getByLabel('API 名称',{exact:false});
  await name.fill('');const invalid=await name.evaluate(el=>({valid:el.checkValidity(),missing:el.validity.valueMissing}));
  await name.fill('目录设计验收草稿');const corrected=await name.evaluate(el=>el.checkValidity());
  record('P07-C02',!invalid.valid&&invalid.missing&&corrected,'实时清空必填名称并恢复，读取浏览器当前字段校验结果。',{invalid,corrected});
  await dialog.press('Escape');const discard=dialog.getByRole('alertdialog');await discard.waitFor();
  const unsaved=await discard.innerText();await btn(discard,'继续编辑').click();
  record('P07-S02',unsaved.includes('放弃')&&await name.inputValue()==='目录设计验收草稿','有修改时尝试离开，看到放弃提示；继续编辑保留输入。',{prompt:unsaved,retained:await name.inputValue()});
  const save=await tx(page,'PUT',ap,()=>btn(dialog,'保存').click());const updated=await read(ctx,ap);
  record('P07-A01',allowed(save)&&updated.api.name==='目录设计验收草稿'&&updated.workingRevision===initial.workingRevision+1,
    '向导第一步保存工作定义，按同一 API 回读名称与修订。',{apiId:i.designApiId,name:updated.api.name,revision:updated.workingRevision,...fact(save)});
  await btn(page,'下一步').click();const position=await page.locator('main .wizard-footer span').innerText();
  await setSelect(page.getByLabel('向导 API 版本'),i.designVersionId);
  record('P07-A02',position.includes('2 / 6')&&await steps.nth(1).evaluate(x=>x.classList.contains('active')),
    '由第一步实际进入第二步并选择当前 API 的版本。',{position,versionId:i.designVersionId});
  const review=await tx(page,'GET','/versions/'+i.designVersionId+'/wizard-review',()=>steps.nth(5).click());
  const reviewPanel=page.getByRole('region',{name:'发布前检查',exact:true});
  await reviewPanel.getByText(/路由冲突/).waitFor();
  const reviewReadback=await read(ctx,'/versions/'+i.designVersionId+'/wizard-review?environmentId='+i.environmentId);
  const create=await tx(page,'POST','/environments/'+i.environmentId+'/releases',()=>btn(page,'创建发布草稿并预览').click());
  assert.ok(allowed(create),'wizard creation returned '+create.status);
  const releaseId=create.body.id;
  await page.getByRole('cell',{name:i.designVersionId,exact:true}).waitFor();
  const preview=await read(ctx,'/releases/'+releaseId+'/preview');
  const reviewText=await reviewPanel.innerText(),states={Passed:'通过',Failed:'未通过',Unknown:'待确认',Restricted:'读取受限',NotApplicable:'不适用'};
  const checks=Object.entries({route:'路由冲突',cluster:'集群健康',policy:'策略合法性',schema:'Schema 校验'}).map(([key,label])=>{
    const returned=review.body?.checks?.find(row=>row.key===key),readback=reviewReadback.checks?.find(row=>row.key===key);
    return {key,label,state:returned?.state,detail:returned?.detail,verified:!!returned&&!!states[returned.state]&&
      returned.state===readback?.state&&returned.detail===readback?.detail&&reviewText.includes(label)&&
      reviewText.includes(states[returned.state]+' · '+returned.detail)};
  });
  record('P07-C06',allowed(review)&&review.body?.versionId===i.designVersionId&&review.body?.environmentId===i.environmentId&&
    preview.versions.some(v=>v.api.id===i.designApiId&&v.version.id===i.designVersionId)&&checks.every(row=>row.verified),
    '核对实际版本与预览，逐项将路由、集群、策略和 Schema 检查状态及说明与独立回读对照；未观测到健康状态时保留待确认。',
    {releaseId,versionId:i.designVersionId,routeIds:preview.routes.map(x=>x.id),resourceCount:preview.resourceRevisions.length,review:fact(review),checks});
  await snapshot(page,'wizard-review');
  const submit=await tx(page,'POST','/releases/'+releaseId+'/submit',()=>btn(page,'提交审批').click());
  const released=await read(ctx,'/releases/'+releaseId);
  for(const id of ['P07-A03','P09-A03'])record(id,allowed(submit)&&released.state==='WaitingApproval'&&released.environmentId===i.environmentId,
    '向导提交真实发布申请，独立回读同一环境的待审批状态。',{releaseId,environmentId:released.environmentId,state:released.state,...fact(submit)});
  const env=await read(ctx,'/environments/'+i.environmentId),request={baseConfigVersion:env.desiredConfigVersion,versionIds:[i.designVersionId]};
  const candidate=await http(ctx,'POST','/environments/'+i.environmentId+'/releases/preview',request);
  const preconditions=candidate.body.resourceRevisions.map(x=>x.type==='version'&&x.id===i.designVersionId?{...x,revision:x.revision+1}:x);
  const stale=await http(ctx,'POST','/environments/'+i.environmentId+'/releases',{...request,resourceRevisions:preconditions});
  record('P07-S01',[409,412].includes(stale.status)&&preconditions.some((x,j)=>x.revision!==candidate.body.resourceRevisions[j].revision),
    '使用相同版本的不同修订提交新申请，服务端重核并拒绝过期前提。',{versionId:i.designVersionId,changedPrecondition:'version',...fact(stale)});
}

async function routes({i,open,read,record,snapshot,native}){
  const {page,ctx}=await open('writer','/apis/'+i.designApiId+'/wizard');
  await page.locator('main .wizard-steps button').nth(2).click();
  await setSelect(page.getByLabel('向导 API 版本'),i.designVersionId);
  const sourcePath='/environments/'+i.environmentId+'/routes',existing=await read(ctx,'/routes/'+i.designRouteId);
  await cell(page,existing.routeName).waitFor();
  await btn(page,/新建路由/).click();
  const dialog=page.getByRole('dialog'),name='路由验证 '+randomUUID().slice(0,6),testPath='/design-entry-'+randomUUID().slice(0,8);
  await dialog.getByLabel('路由名称').fill(name);
  await dialog.getByLabel('请求路径').fill('/orders');
  const cluster=dialog.getByLabel('后端集群');await setSelect(cluster,i.clusterId);
  const selected=await cluster.inputValue(),conflict=await tx(page,'POST',sourcePath,()=>btn(dialog,'保存').click());
  await dialog.getByRole('alert').waitFor();const feedback=await dialog.getByRole('alert').innerText();
  for(const id of ['P07-C03','P12-C06','P12-S01'])record(id,conflict.status===409&&conflict.body?.code==='route_conflict'&&/路径|冲突/.test(feedback),
    '尝试新建同环境已有的 GET /orders，核对 HTTP 冲突码与表单内的冲突反馈。',{method:'GET',path:'/orders',environmentId:i.environmentId,feedback,...fact(conflict)});
  await dialog.getByLabel('请求路径').fill(testPath);await dialog.getByRole('spinbutton',{name:/^优先级/}).fill('207');
  const created=await tx(page,'POST',sourcePath,()=>btn(dialog,'保存').click());
  const resource='/routes/'+created.body.id,saved=await read(ctx,resource);
  record('P07-C04',selected===i.clusterId&&saved.clusterId===selected&&saved.apiVersionId===i.designVersionId,
    '在向导选择实际目标集群，按新路由回读同一版本和集群标识。',{selected,savedCluster:saved.clusterId,routeId:saved.id,versionId:saved.apiVersionId});
  record('P12-A01',allowed(created)&&saved.path===testPath&&saved.enabled&&saved.priority===207,
    '创建指定路径、方法和优先级的工作路由并核对回读。',{routeId:saved.id,path:saved.path,methods:saved.methods,priority:saved.priority,enabled:saved.enabled,...fact(created)});
  await btn(cell(page,existing.routeName),'策略绑定').click();
  const policy=page.getByRole('dialog',{name:/路由策略绑定/});
  await setSelect(policy.getByLabel(/超时策略/),i.designPolicyId);
  const bound=await tx(page,'PUT','/routes/'+i.designRouteId+'/policies',()=>btn(policy,'保存').click());
  const bindings=await read(ctx,'/routes/'+i.designRouteId+'/policies');
  record('P07-C05',allowed(bound)&&bindings.bindings.some(b=>b.policyId===i.designPolicyId),
    '在向导为路由绑定超时策略并按同一路由回读真实策略标识。',{routeId:i.designRouteId,policyId:i.designPolicyId,bindingIds:bindings.bindings.map(b=>b.policyId),...fact(bound)});
  await page.goto('/routes');await scoped(page,i);await setSelect(page.getByLabel('路由所属 API'),i.designApiId);
  const row=cell(page,name);await row.waitFor();const values=await row.getByRole('cell').allTextContents();
  const headers=await row.locator('xpath=ancestor::table').getByRole('columnheader').allTextContents();
  const columns=Object.fromEntries(headers.map((h,j)=>[h,values[j]]));
  record('P12-C02',columns['路由']===name&&columns['路径']===saved.path&&columns['方法']===saved.methods.join('、'),
    '按正常入口读取 Route 表，与接口查询的环境、路径和方法逐行核对。',{environmentId:saved.environmentId,routeId:saved.id,columns});
  record('P12-C03',columns['优先级']===String(saved.priority),'路由表中优先级与数据库支持的路由接口回读相符。',{priority:saved.priority,display:columns['优先级']});
  record('P12-C05',columns['启用']==='是'&&saved.enabled,'核对已启用路由的表格状态，并随后再次核对禁用动作。',{routeId:saved.id,display:columns['启用'],enabled:saved.enabled});
  const actualCluster=await read(ctx,'/clusters/'+i.clusterId);
  record('P12-C04',values.some(s=>s===actualCluster.name||s===actualCluster.id),
    '按原型检查路由表行能否直接读到对应 Cluster，并保留编辑表单已核实的目标集群。',{sourceParagraph:369,headers,routeId:saved.id,clusterId:actualCluster.id,clusterName:actualCluster.name,formSelection:selected});
  await btn(row,'编辑').click();const editor=page.getByRole('dialog',{name:'编辑路由'});await editor.getByRole('spinbutton',{name:/^优先级/}).fill('301');
  const edit=await tx(page,'PUT',resource,()=>btn(editor,'保存').click());const changed=await read(ctx,resource);
  record('P12-A02',allowed(edit)&&changed.priority===301&&changed.revision>saved.revision,
    '通过列表编辑路由优先级，从资源端点确认修订和持久化的数值。',{id:saved.id,before:saved.priority,after:changed.priority,revision:changed.revision,...fact(edit)});
  await btn(row,'复制到环境').click();const copy=page.getByRole('dialog',{name:/复制到环境/});
  await setSelect(copy.getByLabel('目标环境',{exact:true}),i.designEmptyEnvId);
  await copy.getByText('目标环境没有可选的启用集群。').waitFor();
  record('P12-S02',await btn(copy,'保存').isDisabled()&&(await read(ctx,'/environments/'+i.designEmptyEnvId+'/clusters')).total===0,
    '实际切换至没有集群的环境，确认空状态、禁止提交和集群目录总数。',{environmentId:i.designEmptyEnvId,saveDisabled:await btn(copy,'保存').isDisabled(),clusterCount:0});
  await setSelect(copy.getByLabel('目标环境',{exact:true}),i.designQaEnvId);await setSelect(copy.getByLabel('目标集群',{exact:true}),i.designQaClusterId);
  const copied=await tx(page,'POST',resource+'/copy',()=>btn(copy,'保存').click());const newRoute=await read(ctx,'/routes/'+copied.body.id);
  record('P12-A04',allowed(copied)&&newRoute.id!==saved.id&&newRoute.path===changed.path&&newRoute.environmentId===i.designQaEnvId&&
    newRoute.clusterId===i.designQaClusterId&&newRoute.priority===changed.priority,
    '复制至同项目另一环境，回读新的路由标识、选中的目标集群及源优先级。',{sourceId:saved.id,newId:newRoute.id,targetEnv:newRoute.environmentId,targetCluster:newRoute.clusterId,priority:newRoute.priority,...fact(copied)});
  await btn(row,'编辑').click();await editor.getByLabel('启用路由').uncheck();
  const disabled=await tx(page,'PUT',resource,()=>btn(editor,'保存').click());const final=await read(ctx,resource);
  await row.getByRole('cell',{name:'否',exact:true}).waitFor();
  record('P12-A03',allowed(disabled)&&!final.enabled,'实际禁用工作路由，接口回读和表格启用状态均已更新。',{id:final.id,enabled:final.enabled,revision:final.revision,...fact(disabled)});
  const sourceEnv=await read(ctx,'/environments/'+i.environmentId);
  const confirmed=await read(ctx,'/apis/'+i.apiId+'/overview?environmentId='+i.environmentId);
  const newApi=await read(ctx,'/apis/'+i.designApiId+'/overview?environmentId='+i.environmentId);
  const proof=await native('integration',['WebApi.Integration.Tests.CatalogTests.EditingWorkingRouteLeavesPublishedSnapshotBytesUnchanged']);
  record('P12-S03',proof.verified?sourceEnv.isProduction&&confirmed.configVersion===1&&newApi.routePolicies?.length===0:null,
    '生产型隔离环境的工作路由已修改；运行快照仍为原发布配置，并以原生测试核实快照字节保持一致。',{isProduction:sourceEnv.isProduction,configVersion:confirmed.configVersion,newRunningRoutes:newApi.routePolicies?.length,proof});
  const switched=await tx(page,'GET',u=>u.pathname===api+'/environments/'+i.designQaEnvId+'/routes',()=>setSelect(page.getByLabel('当前环境',{exact:true}),i.designQaEnvId));
  await cell(page,name).waitFor();
  record('P12-C01',allowed(switched)&&switched.body.items.some(x=>x.id===newRoute.id)&&switched.body.items.every(x=>x.environmentId===i.designQaEnvId),
    '实际切换环境，路由集合含复制件且只含目标环境记录。',{from:i.environmentId,to:i.designQaEnvId,ids:switched.body.items.map(x=>x.id)});
  await snapshot(page,'route-copy-target');
}

async function schemas({i,open,read,record,snapshot}){
  const detail='/apis/'+i.designApiId,{page,ctx}=await open('writer',detail);
  const base='/versions/'+i.designVersionId;
  await btn(page.locator('main .tabs'),'参数').click();
  const versionSelect=page.getByRole('combobox',{name:/^API 版本/});
  await setSelect(versionSelect,i.designVersionId);
  const params=await read(ctx,base+'/parameters'),customer=params.find(p=>p.name==='customer');
  const parameterRow=cell(page,'customer');await parameterRow.waitFor();
  const paramValues=await parameterRow.getByRole('cell').allTextContents();
  record('P13-C01',paramValues.includes(customer.location)&&paramValues.includes(customer.name)&&paramValues.includes(customer.dataType)&&
    paramValues.includes(customer.required?'是':'否')&&paramValues.includes(customer.description),
    '参数表的位置、名称、类型、必填和说明与选中版本的参数定义逐项一致。',{versionId:i.designVersionId,values:paramValues,parameterId:customer.id});
  await btn(page.locator('main .tabs'),'Schema').click();await setSelect(versionSelect,i.designVersionId);
  const rows=await read(ctx,base+'/schemas'),group=page.getByRole('group',{name:'按用途、响应状态码与媒体类型查看'});
  const switched=[];
  for(const code of [404,200]){
    await btn(group,'response · '+code+' · application/json').click();
    const matching=rows.find(x=>x.statusCode===code);
    await cell(page,matching.name).waitFor();
    switched.push({code,match:await visible(cell(page,matching.name)),other:await visible(cell(page,rows.find(x=>x.statusCode!==code).name))});
  }
  record('P13-C04',switched.every(x=>x.match&&!x.other),'切换 404 与 200 响应，结果表只显示对应状态码和媒体类型的 Schema。',{switched,versionId:i.designVersionId});
  const originalVersion=await read(ctx,base),definition=rows.find(s=>s.id===i.designSchemaId);
  await btn(cell(page,definition.name),'结构 / 原文 / 验证').click();
  const work=page.getByRole('dialog'),raw=work.getByLabel('Schema 原文'),tree=work.getByRole('region',{name:'Schema 结构树'});
  const initialRaw=JSON.parse(await raw.inputValue());
  const unit=tree.getByRole('button',{name:'选择 Schema /properties/units',exact:true});await unit.click();
  record('P13-C02',await unit.getAttribute('aria-pressed')==='true'&&initialRaw.properties.units.type==='integer',
    '在实际结构树选中 units 节点，与服务端 Schema 中的字段和类型核对。',{schemaId:definition.id,pointer:'/properties/units',type:initialRaw.properties.units.type});
  record('P13-C03',JSON.stringify(initialRaw)===JSON.stringify(JSON.parse(definition.schemaJson)),
    '比较工作台可编辑原文和选中 Schema 记录的完整 JSON。',{schemaId:definition.id,rawSha256:hash(JSON.stringify(initialRaw))});
  const validation=work.getByRole('region',{name:'示例验证'}),vpath=base+'/schema-validation',example=validation.locator('textarea'),validate=btn(validation,'验证示例');
  const tests=[];
  for(const [sample,expected] of [[{units:2},'Valid'],[{units:0},'Invalid']]){
    await example.fill(JSON.stringify(sample));
    const result=await tx(page,'POST',vpath,()=>validate.click());
    const actual=result.body?.result?.status??null;
    if(actual)await work.getByText(actual==='Valid'?'验证通过':actual==='Invalid'?'验证不通过':'验证未完成',{exact:true}).waitFor();
    tests.push({sample,expected,actual,http:result.status,issues:result.body?.result?.issues?.map(v=>({pointer:v.instancePointer,keyword:v.keyword}))});
  }
  for(const id of ['P13-C05','P13-A03'])record(id,tests.every(t=>t.http===200&&t.actual===t.expected)&&tests[1].issues?.some(x=>x.keyword==='minimum'),
    '实际验证成功与违反 minimum 的两个本地样例，同时核对返回结果、关键字和界面反馈。',{schemaId:definition.id,tests});
  await raw.fill('{"type":');const parseError=work.locator('#schema-json-error[role="alert"]');await parseError.waitFor();
  const errorText=await parseError.innerText(),saveBlocked=await btn(work,'保存工作定义').isDisabled();
  record('P13-S02',saveBlocked&&!!errorText&&await parseError.getAttribute('role')==='alert',
    '输入未闭合的 JSON，工作台显示解析错误并禁止保存。',{error:errorText,saveBlocked,schemaId:definition.id});
  const amended={...initialRaw,description:'设计验收更新'};await raw.fill(JSON.stringify(amended));
  const save=await tx(page,'PUT',base+'/schemas',()=>btn(work,'保存工作定义').click());
  const versionAfter=await read(ctx,base),after=(await read(ctx,base+'/schemas')).find(s=>s.id===definition.id);
  record('P13-A01',allowed(save)&&JSON.parse(after.schemaJson).description===amended.description&&versionAfter.revision===originalVersion.revision+1,
    '真实保存草稿 Schema，回读定义正文和对应版本的新修订。',{schemaId:definition.id,before:originalVersion.revision,after:versionAfter.revision,description:JSON.parse(after.schemaJson).description,...fact(save)});
  await work.waitFor({state:'hidden'});
  await snapshot(page,'schema-editor');
  await page.goto('/apis/'+i.apiId);await scoped(page,i);await btn(page.locator('main .tabs'),'Schema').click();
  const published=await read(ctx,'/versions/'+i.apiVersionId);
  await page.getByText('此版本仅供查看和临时验证，请创建新版本后修改。').waitFor();
  const deniedEdit=await http(ctx,'PUT','/versions/'+i.apiVersionId+'/schemas',[],published.revision);
  record('P13-S01',published.status==='Published'&&await btn(page,/＋ 新增/).isDisabled()&&deniedEdit.status===409,
    '已发布版本的 Schema 编辑禁用，直接保存也被服务端拒绝。',{versionId:published.id,status:published.status,disabled:await btn(page,/＋ 新增/).isDisabled(),...fact(deniedEdit)});
}

async function schemaSync({i,open,read,record,snapshot}){
  const mark=(ok,message,details)=>record('P13-A02',ok,message,details);
  const ap='/apis/'+i.designApiId,version='/versions/'+i.designVersionId,{page,ctx}=await open('writer',ap);
  const before=await read(ctx,version),route=await read(ctx,'/routes/'+i.designRouteId);
  assert.equal(before.status,'Draft');assert.equal(route.apiVersionId,before.id);
  const token=randomUUID().slice(0,8),parameter='syncParam'+token,property='syncReceipt'+token,operationId='readDesign';
  const source=JSON.parse(before.openapiDocument);
  const operation=source.paths[route.path].get;
  operation.operationId=operationId;
  operation.parameters=[{in:'query',name:parameter,required:true,schema:{type:'integer'},description:'同步验收参数'}];
  operation.responses['200']={description:'同步验收响应',content:{'application/json':{schema:{type:'object',
    properties:{[property]:{type:'string'}},required:[property]}}}};
  delete operation.responses['404'];
  const changedDocument=JSON.stringify(source);
  async function definitions(){
    const [parameters,schemas]=await Promise.all([read(ctx,version+'/parameters'),read(ctx,version+'/schemas')]);
    return {parameterIds:parameters.map(x=>x.id),schemaIds:schemas.map(x=>x.id),responseCodes:schemas.filter(x=>x.schemaType==='response').map(x=>x.statusCode),
      retainedResponses:schemas.filter(x=>x.schemaType==='response'&&x.statusCode===404).map(x=>({id:x.id,statusCode:x.statusCode,contentType:x.contentType,schemaSha256:hash(x.schemaJson)})),
      parameterNames:parameters.map(x=>x.name),responseProperties:schemas.filter(x=>x.statusCode===200).flatMap(x=>Object.keys(JSON.parse(x.schemaJson).properties??{})),
      hasParameter:parameters.some(p=>p.apiVersionId===before.id&&p.location==='query'&&p.name===parameter&&p.dataType==='integer'&&p.required),
      hasSchema:schemas.some(s=>s.apiVersionId===before.id&&s.statusCode===200&&s.contentType==='application/json'&&
        JSON.parse(s.schemaJson).properties?.[property]?.type==='string'&&JSON.parse(s.schemaJson).required?.includes(property)),
      parameterSha256:hash(JSON.stringify(parameters)),schemaSha256:hash(JSON.stringify(schemas))};
  }
  const original=await definitions();assert.ok(!original.hasParameter&&!original.hasSchema);assert.ok(original.retainedResponses.length>0);
  await btn(cell(page,before.version),'编辑').click();const edit=page.getByRole('dialog',{name:'编辑版本'});
  await edit.getByLabel('OpenAPI 文档 JSON').fill(changedDocument);await edit.getByLabel('原始文档').fill(changedDocument);
  const save=await tx(page,'PUT',version,()=>btn(edit,'保存').click());
  const savedVersion=await read(ctx,version),saved=JSON.parse(savedVersion.openapiDocument).paths[route.path].get;
  const documentSaved=allowed(save)&&savedVersion.id===before.id&&savedVersion.revision===before.revision+1&&
    saved.parameters?.some(p=>p.name===parameter&&p.required)&&saved.responses['200'].content['application/json'].schema.properties[property]?.type==='string';
  const afterDocument=await definitions(),facts={sourceParagraph:392,prototype:'V1.4 Schema.jsx:23,26',
    apiId:i.designApiId,versionId:before.id,operationId,parameter,property,documentSaved,save:fact(save),revisionBefore:before.revision,
    revisionAfter:savedVersion.revision,documentBefore:hash(before.openapiDocument),documentAfter:hash(savedVersion.openapiDocument),original,afterDocument};
  if(!documentSaved){mark(false,'草稿版本编辑器未保存含新参数和新响应字段的 OpenAPI，已回读同一版本定位中断。',facts);return;}
  await edit.waitFor({state:'hidden'});
  const controls={};
  const sync=page.getByRole('button',{name:/同步.*OpenAPI|OpenAPI.*同步/i});
  const tabs=page.locator('main .tabs');let applied=false;
  for(const tab of ['参数','Schema']){
    await btn(tabs,tab).click();await setSelect(page.getByRole('combobox',{name:/^API 版本/}),before.id);
    await page.getByText(tab==='参数'?'参数定义':'请求 / 响应 / 组件 Schema',{exact:true}).waitFor();
    controls[tab]=await sync.count();
    if(!applied&&controls[tab]===1){
      const selection=page.getByRole('combobox',{name:'文档 Operation'});
      if(await selection.count())await setSelect(selection,operationId);
      const synced=await tx(page,'POST',version+'/sync-openapi',()=>sync.click());
      facts.sync={...fact(synced),versionId:synced.body?.versionId,revision:synced.body?.revision,
        parameterCount:synced.body?.parameterCount,schemaCount:synced.body?.schemaCount};
      applied=allowed(synced)&&synced.body?.versionId===before.id;
    }
  }
  facts.pageControls=controls;facts.pageSyncExecuted=applied;
  facts.afterPageSync=await definitions();await snapshot(page,'openapi-sync');
  const finalVersion=await read(ctx,version);
  facts.finalVersion={id:finalVersion.id,revision:finalVersion.revision,documentSha256:hash(finalVersion.openapiDocument)};
  facts.retained404=original.retainedResponses.every(previous=>facts.afterPageSync.retainedResponses.some(current=>
    current.id===previous.id&&current.contentType===previous.contentType&&current.schemaSha256===previous.schemaSha256));
  const ok=applied&&facts.afterPageSync.hasParameter&&facts.afterPageSync.hasSchema&&facts.retained404&&
    finalVersion.id===before.id&&finalVersion.revision===savedVersion.revision+1&&finalVersion.openapiDocument===savedVersion.openapiDocument;
  mark(ok,ok?'在同一草稿保存新 Query 参数和响应 Schema，同步后独立回读两类变更均生效；文档未包含的原 404 定义保持相同标识和内容。':
    '按同一草稿核对文档保存、同步回执、参数与 Schema 回读、404 保留以及版本修订，存在未满足的条件。',facts);
}

async function comparison(state){
  const {i,open,read,record,snapshot}=state,ap='/apis/'+i.designApiId,{page,ctx}=await open('writer',ap);
  for(const [id,length] of [[i.designBaseVersionId,65],[i.designVersionId,64]]){
    const resource='/versions/'+id,current=await read(ctx,resource),parameters=await read(ctx,resource+'/parameters');
    const sample={location:'query',name:'proofPattern',dataType:'string',required:false,schema:JSON.stringify({type:'string',pattern:'^Z{'+length+'}$'})};
    const prepared=await http(ctx,'PUT',resource+'/parameters',[...parameters.filter(p=>p.name!==sample.name),sample],current.revision);
    assert.ok(allowed(prepared),'compatibility sample '+prepared.status);
  }
  const link=page.getByRole('link',{name:'版本比较与评审',exact:true});await link.click();
  await page.waitForURL('**'+ap+'/versions/compare');await setSelect(page.getByLabel('比较基线',{exact:true}),i.designBaseVersionId);
  await setSelect(page.getByLabel('目标版本',{exact:true}),i.designVersionId);
  const generated=await tx(page,'POST',ap+'/version-comparisons',()=>btn(page,'生成契约比较').click());
  assert.ok(allowed(generated),'comparison returned '+generated.status);
  const view=await read(ctx,'/version-comparisons/'+generated.body.id),report=view.report;
  state.comparisonId=view.id;state.reportHash=view.reportHash;
  await page.locator('.comparison-counts .metric').first().waitFor();
  const counts=Object.fromEntries(await page.locator('.comparison-counts .metric').evaluateAll(els=>els.map(e=>[e.querySelector('small').textContent,Number(e.querySelector('strong').textContent)])));
  for(const id of ['P10-C04','P10-A02'])record(id,view.from.id===i.designBaseVersionId&&view.to.id===i.designVersionId&&generated.body.reportHash===view.reportHash,
    '从版本详情进入比较，选择真实基线和目标版本，生成并按报告 ID 回读。',{comparisonId:view.id,from:view.from.id,to:view.to.id,reportHash:view.reportHash,...fact(generated)});
  record('P11-C01',Object.entries({新增:'added',修改:'changed',删除:'removed',兼容:'compatible',破坏性:'breaking',未知:'unknown'}).every(([k,v])=>counts[k]===report.counts[v]),
    '六项 Diff Summary 计数分别与同一不可变报告核对。',{comparisonId:view.id,page:counts,report:report.counts});
  const breaking=report.findings.filter(f=>f.risk==='Breaking'),unknown=report.findings.filter(f=>f.risk==='Unknown');
  const table=page.locator('.comparison-table table').filter({has:page.getByRole('columnheader',{name:'契约路径',exact:true})});
  const risk=page.getByRole('combobox',{name:/^风险/});
  await risk.selectOption('Breaking');const filtered=await table.locator('tbody tr').allInnerTexts();
  record('P11-C02',breaking.length>0&&breaking.every(f=>filtered.some(row=>row.includes(f.pointer)&&row.includes('Breaking'))),
    '读取每个 Breaking 的来源和指针，并与风险筛选后的实际列表核对。',{comparisonId:view.id,findings:breaking.map(f=>({pointer:f.pointer,source:f.source})),rowCount:filtered.length});
  record('P11-C04',breaking.length>0&&filtered.length===breaking.length&&filtered.every(row=>row.includes('Breaking')),
    '实际选取 Breaking 筛选，显示行数与后端报告同风险项数相同。',{filter:'Breaking',expected:breaking.length,actual:filtered.length,total:report.findings.length});
  const item=breaking[0];const sample=table.locator('tbody tr').filter({hasText:item.pointer}).first();
  await sample.locator('summary').click();const fragments=await sample.locator('details pre').allTextContents();
  const decoded=fragments.map(x=>JSON.parse(x));
  record('P11-C03',decoded.length===2&&JSON.stringify(decoded[0])===JSON.stringify(item.before??null)&&JSON.stringify(decoded[1])===JSON.stringify(item.after??null),
    '打开字段差异详情，验证对应指针的 Before 和 After 片段。',{pointer:item.pointer,change:item.changeKind,fragmentsSha256:hash(JSON.stringify(decoded))});
  await risk.selectOption('Unknown');const unknownRows=await table.locator('tbody tr').allInnerTexts();
  record('P11-S02',report.counts.unknown>0&&(unknown.some(f=>unknownRows.some(row=>row.includes(f.pointer)))||
    report.coverageIssues.some(f=>f.reason)&&await visible(page.locator('.comparison-coverage'))),
    '对未能自动判定的契约变化，使用 Unknown 筛选并核对来源和覆盖限制。',{unknownCount:report.counts.unknown,rows:unknownRows.length,issues:report.coverageIssues.map(x=>({pointer:x.pointer,source:x.source}))});
  const download=await takeDownload(page,()=>btn(page,'导出 JSON').click());
  const exported=await http(ctx,'GET','/version-comparisons/'+view.id+'/export?format=json');
  record('P11-A01',allowed(exported)&&download.sha256===hash(exported.raw)&&download.bytes.length>0,
    '真实导出比较报告并与同一报告的导出接口逐字节核对。',{comparisonId:view.id,filename:download.filename,sha256:download.sha256,size:download.bytes.length});
  await btn(page,'风险评审').click();const dialog=page.getByRole('dialog',{name:'确认接受契约风险'});
  const accept=btn(dialog,'确认并记录评审'),blank=await accept.isDisabled();await dialog.getByRole('textbox').fill('已逐项核对本地合成契约的变化与适用范围。');
  const noConfirmation=await accept.isDisabled();await dialog.getByRole('checkbox').check();
  const endpoint='/version-comparisons/'+view.id+'/reviews';
  const weak=await http(ctx,'POST',endpoint,{expectedReportHash:view.reportHash,decision:'AcceptedRisk',comment:'已逐项核对本地合成契约的变化与适用范围。',confirmRisk:false});
  const accepted=await tx(page,'POST',endpoint,()=>accept.click());const reviews=await read(ctx,endpoint);
  record('P11-S01',blank&&noConfirmation&&weak.status===422&&allowed(accepted),
    '留空和缺少确认时界面拒绝提交，服务端拒绝缺少确认的请求，明确确认后记录成功。',{blankDisabled:blank,unconfirmedDisabled:noConfirmation,weak:fact(weak),confirmed:fact(accepted)});
  const review=reviews.items.find(x=>x.id===accepted.body.id);
  record('P11-A02',!!review&&review.decision==='AcceptedRisk'&&review.reportHash===view.reportHash,
    '从真实评审回读核对接受风险决定、评审标识与不可变报告绑定。',{comparisonId:view.id,reviewId:accepted.body.id,decision:review?.decision,reportHash:review?.reportHash});
  await snapshot(page,'comparison-reviewed');
  await page.getByRole('link',{name:/携带评审进入发布向导/}).click();await page.waitForURL('**/wizard?reviewId='+accepted.body.id);
  const selected=page.getByLabel('向导 API 版本');await selected.locator('option[value="'+i.designVersionId+'"]').waitFor({state:'attached'});
  await page.waitForFunction(version=>document.querySelector('[aria-label="向导 API 版本"]')?.value===version,i.designVersionId);
  record('P11-A03',await selected.inputValue()===i.designVersionId&&await selected.isDisabled()&&new URL(page.url()).searchParams.get('reviewId')===accepted.body.id,
    '真实携带评审进入发布向导，核对目标版本锁定与评审标识。',{reviewId:accepted.body.id,versionId:await selected.inputValue(),locked:await selected.isDisabled()});
}

async function imports({i,open,read,record,snapshot,native}){
  const {page,ctx}=await open('writer','/imports');
  const controls=page.getByLabel('来源方式'),parse=btn(page,'解析并固定预览'),commit=btn(page,'确认整批导入'),endpoint='/openapi/import-previews';
  await controls.selectOption('url');
  const url=page.getByLabel('来源 URL');await url.fill('https://contracts.test/contracts/openapi.json');
  const urlNative=await native('integration',['WebApi.Integration.Tests.ImportSessionTests.CommitUsesPreviewBytesAfterUrlChanges']);
  record('P08-C02',urlNative.verified?await url.inputValue()==='https://contracts.test/contracts/openapi.json':null,
    '浏览器选取 URL 来源；同一候选的原生 HTTP 用例通过获准合成来源完成抓取、预览和提交，并核对抓取仅一次。',{urlMode:await controls.inputValue(),native:urlNative});
  const protection=await native('domain',['WebApi.Domain.Tests.ImportSourceFetcherTests.AllowedFixtureUsesPinnedIpAndPreservesOriginalHost',
    'WebApi.Domain.Tests.ImportSourceFetcherTests.HttpPrivateAddressRequiresBothDeploymentAndProjectRules',
    'WebApi.Domain.Tests.ImportSourceFetcherTests.RedirectAndOversizedCompressedBodyAreRejected']);
  record('P08-S04',protection.verified||null,'核对同一候选现有的 URL 来源准入、固定解析及重定向防护原生断言回执。该浏览器会话只选择受控来源。',{native:protection});
  await controls.selectOption('text');await page.getByLabel('OpenAPI JSON / YAML 原文').fill('{"openapi":');
  const invalid=await tx(page,'POST',endpoint,()=>parse.click());
  await page.getByRole('alert').first().waitFor();
  record('P08-S01',invalid.status===422&&await page.getByLabel('OpenAPI JSON / YAML 原文').inputValue()==='{"openapi":',
    '向解析器提交不完整 OpenAPI，核对错误与表单保留的输入。',{...fact(invalid),inputRetained:true});
  const part=randomUUID().slice(0,8),newOp='new'+part,versionOp='next'+part,warningOp='unsupported'+part;
  const first='/design-import/'+part,second=first+'/new',summary='设计导入验收',version='5.1.'+Math.floor(Math.random()*100000);
  const source=JSON.stringify({openapi:'3.0.3',info:{title:summary,version:'1.0.0'},paths:{
    [first]:{get:{operationId:newOp,summary:'查询',responses:{'200':{description:'ok'}}},trace:{operationId:warningOp,responses:{'200':{description:'ok'}}}},
    [second]:{post:{operationId:versionOp,summary:'新版本',responses:{'201':{description:'ok'}}}}}});
  await controls.selectOption('file');await page.getByLabel('根 OpenAPI 文件').setInputFiles({name:'design-import.json',mimeType:'application/json',buffer:Buffer.from(source)});
  await page.waitForFunction(expected=>[...document.querySelectorAll('textarea')].some(t=>t.value===expected),source);
  const original=await read(ctx,'/environments/'+i.environmentId);
  const response=await tx(page,'POST',endpoint,()=>parse.click());assert.ok(allowed(response),'file preview returned '+response.status);
  const preview=response.body,ids=preview.operations.map(o=>o.operationId),summaryBox=page.locator('.import-preview-meta');
  await summaryBox.waitFor();
  const info={id:preview.previewId,dialect:preview.dialect,sourceFormat:preview.sourceFormat,sourceHash:preview.sourceHash,
    bundleHash:preview.bundleHash,operations:preview.operations.map(o=>({id:o.operationId,method:o.method,path:o.path,supported:o.supported,warnings:o.warnings}))};
  record('P08-C01',ids.includes(newOp)&&ids.includes(versionOp)&&await page.getByLabel('OpenAPI JSON / YAML 原文').inputValue()===source,
    '浏览器上传本地 JSON 文件，原文逐字保留，并与固定预览中的操作对应。',{name:'design-import.json',fileSha256:hash(source),previewId:preview.previewId});
  record('P08-A01',allowed(response)&&ids.includes(warningOp)&&ids.includes(newOp)&&ids.includes(versionOp),
    '实际解析固定的 OpenAPI，服务端回执含三个指定操作及包摘要。',{preview:info,...fact(response)});
  const summaryText=await summaryBox.locator('..').innerText(), pathCount=Object.keys(JSON.parse(source).paths).length;
  record('P08-C03',summaryText.includes('3.0.3')&&new RegExp(pathCount+'\\s*(paths|条路径|个路径)','i').test(summaryText)&&
    new RegExp('3\\s*(个\\s*)?Operation','i').test(summaryText),'按原型核对解析摘要的精确 OpenAPI 版本、path 数和 operation 数。',
    {dialect:preview.dialect,expectedVersion:'3.0.3',expectedPaths:pathCount,operations:ids.length,visibleMeta:await summaryBox.innerText(),visibleHeading:await page.getByRole('heading',{name:/固定预览/}).innerText()});
  const checkbox=id=>page.getByRole('checkbox',{name:'选择 Operation '+id,exact:true}),warning=preview.operations.find(o=>o.operationId===warningOp);
  const warnText=await checkbox(warningOp).locator('xpath=ancestor::tr').innerText();
  record('P08-S03',warning.supported===false&&warning.warnings?.length>0&&warning.warnings.some(w=>warnText.includes(w))&&await checkbox(warningOp).isDisabled(),
    '解析不受支持的操作声明后，预览显示具体警告并阻止选择该操作。',{operation:warningOp,supported:warning.supported,warnings:warning.warnings,disabled:await checkbox(warningOp).isDisabled()});
  await checkbox(newOp).uncheck();await checkbox(versionOp).uncheck();const noSelection=await commit.isDisabled();
  await checkbox(newOp).check();await checkbox(versionOp).check();
  for(const id of ['P08-C04','P08-A02'])record(id,noSelection&&await checkbox(newOp).isChecked()&&await checkbox(versionOp).isChecked()&&!await checkbox(warningOp).isChecked(),
    '逐个取消并重新选择两个可导入操作，未选时不能提交，警告项始终未选。',{selected:[newOp,versionOp],unselected:warningOp,noSelectionDisabled:noSelection});
  const newCode='DIMPORT_'+part;
  for(const [id,mode] of [[newOp,'new'],[versionOp,'api']]){
    await btn(checkbox(id).locator('xpath=ancestor::tr'),'映射目标').click();const edit=page.getByRole('dialog');
    await edit.getByLabel('目标模式').selectOption(mode);
    if(mode==='new'){await edit.getByLabel('新 API 编码').fill(newCode);await edit.getByLabel('新 API 名称').fill(summary);}
    else await edit.getByLabel('已有 API ID').fill(i.designApiId);
    await edit.getByLabel('新版本号').fill(version);await btn(edit,'保存').click();await edit.waitFor({state:'hidden'});
  }
  await snapshot(page,'import-mapping');
  const submitted=await tx(page,'POST',endpoint+'/'+preview.previewId+'/commit',()=>commit.click());
  assert.ok(allowed(submitted),'import commit returned '+submitted.status);
  const newApi=submitted.body.operations.find(o=>o.operationId===newOp),next=submitted.body.operations.find(o=>o.operationId===versionOp);
  const storedNew=await read(ctx,'/apis/'+newApi.apiId),storedVersion=await read(ctx,'/versions/'+next.versionId),newRoute=await read(ctx,'/routes/'+newApi.routeId);
  record('P08-C06',submitted.sent.targets.some(t=>t.newApiCode===newCode)&&submitted.sent.targets.some(t=>t.apiId===i.designApiId)&&
    storedNew.api.id===newApi.apiId&&next.apiId===i.designApiId,'分别配置新 API 与已有 API 的新版本，对照实际提交目标和持久化归属。',{previewId:preview.previewId,importId:submitted.body.importId,newCode,existingTarget:next.apiId});
  record('P08-A03',storedNew.api.code===newCode&&storedNew.versions.some(v=>v.id===newApi.versionId&&v.status==='Draft')&&newRoute.path===first,
    '真实导入创建新 API，按返回标识回读 API、草稿版本与工作路由。',{apiId:newApi.apiId,code:storedNew.api.code,versionId:newApi.versionId,routeId:newRoute.id,path:newRoute.path});
  record('P08-A04',storedVersion.apiId===i.designApiId&&storedVersion.version===version&&storedVersion.status==='Draft',
    '第二个操作导入到已有 API 并创建新版本，版本名称和归属均已回读。',{apiId:storedVersion.apiId,versionId:storedVersion.id,version:storedVersion.version,status:storedVersion.status});
  const after=await read(ctx,'/environments/'+i.environmentId),ov=await read(ctx,'/apis/'+newApi.apiId+'/overview?environmentId='+i.environmentId);
  record('P08-P02',original.isProduction&&original.desiredConfigVersion===after.desiredConfigVersion&&ov.configVersion===original.desiredConfigVersion&&
    ov.routePolicies?.length===0&&ov.releases?.length===0,'在生产型隔离环境完成真实导入；前后目标配置版本相同，新 API 没有运行路由或发布记录。',
    {environmentId:i.environmentId,isProduction:original.isProduction,before:original.desiredConfigVersion,after:after.desiredConfigVersion,newApiId:newApi.apiId,runningState:ov.runningState,releaseCount:ov.releases?.length});
  await controls.selectOption('text');await page.getByLabel('OpenAPI JSON / YAML 原文').fill(source);
  const dupPreview=await tx(page,'POST',endpoint,()=>parse.click());assert.ok(allowed(dupPreview));
  const warningRows=dupPreview.body.operations.map(o=>({operation:o.operationId,warnings:o.warnings}));
  await checkbox(versionOp).uncheck();await checkbox(newOp).check();
  await btn(checkbox(newOp).locator('xpath=ancestor::tr'),'映射目标').click();const dg=page.getByRole('dialog');
  await dg.getByLabel('新 API 编码').fill('DSECOND_'+part);await dg.getByLabel('新 API 名称').fill('冲突对照');await dg.getByLabel('新版本号').fill('1.0.0');await btn(dg,'保存').click();
  const dup=await tx(page,'POST',endpoint+'/'+dupPreview.body.previewId+'/commit',()=>commit.click());
  await page.getByRole('alert').first().waitFor();
  const existing=(await read(ctx,'/projects/'+i.projectId+'/apis?directory=true&q=DSECOND_'+part)).total;
  record('P08-S02',dup.status===409&&existing===0,'提交会撞上刚导入的同形方法和路径，服务端拒绝整批事务且未残留新 API。',{path:first,method:'GET',uncommittedApiCount:existing,...fact(dup)});
  const conflicts=warningRows.some(op=>op.warnings?.some(w=>/冲突|重复|conflict/i.test(w)));
  record('P08-C05',conflicts&&warning.warnings?.length>0,'分别核对固定预览中的冲突与警告，以及确认导入时的冲突回执。',{previewId:dupPreview.body.previewId,previewConflicts:conflicts,warningRows,commitConflict:fact(dup)});
}

async function permissions({i,open,read,record,comparisonId,reportHash,snapshot}){
  const {page,ctx}=await open('designReader','/apis/'+i.designApiId),writer=(await open('writer','/apis/'+i.designApiId)).ctx;
  const deniedUser=(await open('noRead','/apis')).ctx,ap='/apis/'+i.designApiId,versions=ap+'/versions',ver='/versions/'+i.designVersionId;
  const me=await read(ctx,'/auth/me'),author=await read(writer,'/auth/me');
  const scope=me.scopes.find(s=>s.scope?.projectId===i.projectId&&s.scope?.organizationId===i.organizationId);
  assert.equal(scope?.accessMode,'read_write');
  const detail=await http(ctx,'GET',ap),hidden=await http(deniedUser,'GET',ap);
  await page.getByRole('heading',{name:detail.body.api.name,exact:true}).waitFor();
  record('P09-P01',allowed(detail)&&denied(hidden)&&me.permissions.includes('api.read')&&detail.body.api.id===i.designApiId,
    '相同项目中有 api.read 的账号打开实际详情，只有项目范围的账号读取同一资源被拒绝。',{apiId:i.designApiId,reader:fact(detail),withoutRead:fact(hidden),accessMode:scope.accessMode});
  const canModify=await btn(page,'编辑 API').isEnabled(),canCreateVersion=await btn(page,/新建版本/).isEnabled();
  const create=await http(ctx,'POST','/projects/'+i.projectId+'/apis',{code:'DESIGN_PERMISSION',name:'设计权限检查',lifecycleStatus:'Draft'});
  const apiData=detail.body.api;
  const edit=await http(ctx,'PUT',ap,{code:apiData.code,name:apiData.name,lifecycleStatus:apiData.lifecycleStatus},detail.body.workingRevision);
  const authorCreate=await http(writer,'POST','/projects/'+i.projectId+'/apis',{code:'AUTH_'+randomUUID().slice(0,6),name:'设计权限对照',lifecycleStatus:'Draft'});
  const authorDetails=allowed(authorCreate)?await read(writer,'/apis/'+authorCreate.body.id):null;
  const authorEdit=authorDetails?await http(writer,'PUT','/apis/'+authorDetails.api.id,{code:authorDetails.api.code,name:'设计权限对照已更新',
    lifecycleStatus:'Draft'},authorDetails.workingRevision):{status:0};
  const persisted=allowed(authorEdit)?await read(writer,'/apis/'+authorDetails.api.id):null;
  record('P07-P01',denied(create)&&denied(edit)&&!canModify&&allowed(authorCreate)&&allowed(authorEdit)&&persisted?.api.name==='设计权限对照已更新'&&author.permissions.includes('api.create')&&author.permissions.includes('api.edit')&&
    !me.permissions.includes('api.create')&&!me.permissions.includes('api.edit'),
    '同一项目中，读者的创建、编辑命令均被拒；作者实际创建并更新独立草稿，回读核对名称及修订。',{projectId:i.projectId,accessMode:scope.accessMode,editorEnabled:canModify,
      create:fact(create),edit:fact(edit),authorCreate:fact(authorCreate),authorEdit:fact(authorEdit),createdId:persisted?.api.id,revision:persisted?.workingRevision});
  const readVersions=await http(ctx,'GET',versions),blockVersionRead=await http(deniedUser,'GET',versions);
  const writeVersion=await http(ctx,'POST',versions,{version:'blocked-permission'});
  record('P10-P01',allowed(readVersions)&&denied(blockVersionRead)&&denied(writeVersion)&&!canCreateVersion&&me.permissions.includes('api.version.read')&&!me.permissions.includes('api.version.write'),
    '对同一版本集执行读取与新建，分别检查版本阅读、缺少阅读和缺少写入权限。',{versionCount:readVersions.body.length,read:fact(readVersions),withoutRead:fact(blockVersionRead),create:fact(writeVersion),createEnabled:canCreateVersion});
  record('P09-P02',allowed(detail)&&!canModify&&!canCreateVersion&&denied(edit)&&denied(writeVersion),
    '读取详情后，分别核对 API 编辑及版本新建的禁用控件与服务端授权。',{editEnabled:canModify,versionEnabled:canCreateVersion,edit:fact(edit),newVersion:fact(writeVersion)});
  await page.goto('/imports');await scoped(page,i);
  await page.getByText('请选定有创建 API 与写入路由权限的项目和环境。').waitFor();
  const importAllowed=await btn(page,'解析并固定预览').isEnabled(),source=JSON.stringify({openapi:'3.0.3',info:{title:'权限验证',version:'1'},paths:{}});
  const importDenied=await http(ctx,'POST','/openapi/import-previews',{projectId:i.projectId,environmentId:i.environmentId,clusterId:i.clusterId,sourceText:source,format:'json'});
  record('P08-P01',!importAllowed&&denied(importDenied)&&!me.permissions.includes('api.create'),
    '同项目只读角色的导入控件禁用；向同一项目提交常规预览请求也被拒绝。',{accessMode:scope.accessMode,enabled:importAllowed,apiCreate:me.permissions.includes('api.create'),...fact(importDenied)});
  await page.goto('/routes');await scoped(page,i);const route=await read(ctx,'/routes/'+i.designRouteId);
  const routeRow=cell(page,route.routeName);await routeRow.waitFor();
  const routeCreate=await btn(page,/新建路由/).isEnabled(),routeEdit=await btn(routeRow,'编辑').isEnabled();
  const noRoutes=await http(deniedUser,'GET','/environments/'+i.environmentId+'/routes'),writeRoute=await http(ctx,'POST','/environments/'+i.environmentId+'/routes',
    {apiVersionId:i.designVersionId,routeName:'权限检查',path:'/design-permission-check',methods:['GET'],clusterId:i.clusterId,priority:100,enabled:true,timeoutMs:5000});
  record('P12-P01',!routeCreate&&!routeEdit&&denied(noRoutes)&&denied(writeRoute)&&me.permissions.includes('route.read')&&!me.permissions.includes('route.write'),
    '读者能核对已有路由，无法新建或编辑；缺少路由读取权限的账号请求集合被拒绝。',{routeId:route.id,accessMode:scope.accessMode,routeCreate,routeEdit,deniedRead:fact(noRoutes),deniedWrite:fact(writeRoute)});
  await page.goto(ap);await scoped(page,i);await btn(page.locator('main .tabs'),'Schema').click();await setSelect(page.getByRole('combobox',{name:/^API 版本/}),i.designVersionId);
  const schemas=await http(ctx,'GET',ver+'/schemas'),noSchemas=await http(deniedUser,'GET',ver+'/schemas');
  await cell(page,schemas.body[0].name).waitFor();
  const noWrite=await http(ctx,'PUT',ver+'/schemas',[],(await read(ctx,ver)).revision);
  record('P13-P01',allowed(schemas)&&denied(noSchemas)&&denied(noWrite)&&await btn(page,/＋ 新增/).isDisabled()&&
    me.permissions.includes('api.schema.read')&&!me.permissions.includes('api.schema.write'),
    '使用相同 Schema 资源核对读、写角色权限与工作台编辑控件。',{read:fact(schemas),noRead:fact(noSchemas),noWrite:fact(noWrite),recordIds:schemas.body.map(x=>x.id),accessMode:scope.accessMode});
  if(comparisonId){
    const url='/version-comparisons/'+comparisonId,yes=await http(ctx,'GET',url),no=await http(deniedUser,'GET',url);
    record('P11-P01',allowed(yes)&&yes.body.apiId===i.designApiId&&denied(no),'按同一真实比较报告回读验证授权项目内的 api.read 与无权账号差异。',{comparisonId,allowed:fact(yes),denied:fact(no)});
    const reject=await http(ctx,'POST',url+'/reviews',{expectedReportHash:reportHash,decision:'AcceptedRisk',confirmRisk:true,comment:'已理解本地隔离样本的兼容性风险。'});
    record('P11-P02',allowed(yes)&&denied(reject)&&!me.permissions.includes('api.approve')&&author.permissions.includes('api.approve'),
      '有全部契约读取权限和可写范围的读者尝试明确接受风险，服务端仅允许有 api.approve 的作者。',{comparisonId,read:fact(yes),withoutApprove:fact(reject),accessMode:scope.accessMode});
  }
  await snapshot(page,'reader-schema');
}
