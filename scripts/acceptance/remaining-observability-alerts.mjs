import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';

const rules='/observability/alert-rules', events='/observability/alerts';
const states={Open:'待处理',Ack:'已确认',Silenced:'静默中',Resolved:'已解决'};
const buttons=(root,name)=>root.getByRole('button',{name,exact:true});
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const rowFor=(page,name)=>page.getByRole('row').filter({has:buttons(page,name)});
const selectField=(form,title)=>form.locator('label').filter({hasText:new RegExp('^'+title)}).locator('select');
const denied=status=>status===403||status===404;
const scopeFields=scope=>({organizationId:scope.organizationId,projectId:scope.projectId,environmentId:scope.environmentId});
const eventFacts=e=>({id:e.id,ruleId:e.ruleId,ruleRevision:e.ruleRevision,logicRevision:e.logicRevision,scope:scopeFields(e.scope),
  resourceType:e.resourceType,resourceId:e.resourceId,occurrenceNo:e.occurrenceNo,status:e.status,severity:e.severity,
  conditionStartedAt:e.conditionStartedAt,startedAt:e.startedAt,lastObservedAt:e.lastObservedAt,lastValue:e.lastValue,revision:e.revision});

async function observe(client,path,options){
  try{return {status:200,data:await client.request(path,options)};}
  catch(error){if(!Number.isInteger(error.status))throw error;return {status:error.status,code:error.code};}
}
async function browserWrite(page,method,path,action){
  const [res]=await Promise.all([page.waitForResponse(r=>r.request().method()===method&&new URL(r.url()).pathname==='/api/v1'+path,{timeout:20000}),action()]);
  return {status:res.status(),data:await res.json()};
}
async function until(read,match,seconds){
  const end=Date.now()+seconds*1000;
  let result;
  do{result=await read();if(match(result))break;await sleep(900);}while(Date.now()<end);
  return result;
}
async function browserRuleToggle(page,name,id,enabled){
  const label=enabled?'启用':'禁用';
  await buttons(rowFor(page,name),label).click();
  const editor=dialog(page,label+'告警规则');
  const result=await browserWrite(page,'POST',rules+'/'+id+'/'+(enabled?'enable':'disable'),()=>buttons(editor,'保存').click());
  await editor.waitFor({state:'hidden'});
  return result;
}
function digestTransition(t){
  return {from:t.fromStatus,to:t.toStatus,actorId:t.actorId,reason:t.reason,occurredAt:t.occurredAt,correlationId:t.correlationId};
}
async function changeEvent(h,event,label,kind,reason){
  const {page,s}=h;
  await buttons(rowFor(page,event.ruleSummary),label).click();
  const editor=dialog(page,label+'告警');
  if(reason)await editor.getByLabel('处理原因').fill(reason);
  if(kind==='Silence')await editor.getByLabel('静默时长').selectOption('900');
  const reply=await browserWrite(page,'POST',events+'/'+event.id+'/'+kind.toLowerCase(),()=>buttons(editor,'保存').click());
  assert.ok(reply.status>=200&&reply.status<300,'告警操作 HTTP '+reply.status);
  await editor.waitFor({state:'hidden'});
  const saved=await s.admin.request(events+'/'+event.id);
  const row=rowFor(page,event.ruleSummary);
  await row.getByText(states[saved.status],{exact:true}).waitFor();
  return {saved,replyStatus:reply.status,visibleStatus:states[saved.status]};
}

export async function alerts(h){
  const {page,s,go,shot,record,checkNative}=h, scope=scopeFields(s.scope), apiId=s.context.apiId;
  assert.match(s.project,/^webapi-enterprise-e2e-observability-[a-z0-9-]+$/);
  assert.equal(scope.environmentId,s.context.environmentId);
  assert.ok(apiId);
  const name='验收订单告警 '+randomUUID().slice(0,8), edited=name+' 已编辑';
  const metric='request_rps', expression='request_rps > 0.05', duration=4;
  const intent={inConsole:true,externalEnabled:false,requestedChannels:['Email','Webhook','EnterpriseIm']};
  const definition={...scope,name,metric,expression,severity:'Critical',enabled:false,forSeconds:duration,targetType:'Api',targetId:apiId,windowSeconds:60,notification:intent};
  const expected=['P32-C01','P32-C02','P32-C03','P32-C04','P32-C05','P32-A01','P32-A02','P32-A03','P32-S01','P32-P01',
    'P33-C01','P33-C02','P33-C03','P33-C04','P33-C05','P33-A01','P33-A02','P33-A03','P33-A04','P33-S01','P33-P01'];
  const completed=new Set();
  async function write(id,status,message,facts){
    assert.ok(expected.includes(id)&&!completed.has(id));
    await record(id,status,message,{collectorProject:s.project,environmentId:scope.environmentId,...facts});
    completed.add(id);
  }
  const verdict=(id,ok,message,facts)=>write(id,ok?'pass':'fail',message,facts);
  async function native(expression){
    return await checkNative('integration',expression);
  }
  async function attempt(ids,work){
    try{await work();}
    catch(error){
      const line=error.stack?.split('\n').find(l=>l.includes('remaining-observability-alerts.mjs'))?.match(/:(\d+):\d+\)?$/)?.[1];
      const first=String(error.message||'').split('\n')[0].slice(0,230);
      for(const id of ids)if(!completed.has(id))await write(id,'pending','本次未取得完整的操作和读回证据。',{stage:ids,diagnostic:first,line});
    }
  }
  const traffic=[{node:'A',http200:0,other:{}},{node:'B',http200:0,other:{}}];
  let pumping=true,rule,enabled,event,reader,listText,ruleView,testResult,openDetail,acked,silenced,resolved;
  const pump=(async()=>{
    while(pumping){
      await Promise.all(traffic.map(async (stats,i)=>{
        try{const r=await s.request(i,'/orders');if(r.status===200)stats.http200++;else stats.other[r.status]=(stats.other[r.status]||0)+1;}
        catch{stats.other.transport=(stats.other.transport||0)+1;}
      }));
      if(pumping)await sleep(650);
    }
  })();
  try{
    await attempt(['P33-S01','P33-C04','P33-A04','P33-A01'],async()=>{
      await go(rules);
      await buttons(page,'新建规则').click();
      const editor=dialog(page,'新建告警规则');
      await editor.getByRole('textbox',{name:/规则名称/}).fill(name);
      await selectField(editor,'级别').selectOption('Critical');
      await selectField(editor,'规则范围').selectOption('Environment');
      await selectField(editor,'观测指标').selectOption(metric);
      await selectField(editor,'监控目标').selectOption('Api');
      await selectField(editor,'目标资源').selectOption(apiId);
      await editor.getByLabel(/条件持续/).fill(String(duration));
      await editor.getByLabel('保存后启用规则').uncheck();
      for(const channel of [/Email/,/Webhook/,/企业 IM/])await editor.getByRole('checkbox',{name:channel}).check();
      const expressionInput=editor.getByLabel(/比较表达式/);
      await expressionInput.fill('request_rps + 0.05');
      await buttons(editor,'保存规则').click();
      const errorText=await editor.getByRole('alert').filter({hasText:'表达式'}).innerText();
      const invalid=await observe(s.admin,rules,{method:'POST',body:{...definition,expression:'request_rps + 0.05'}});
      const original=await s.query('alert-rules',{pageSize:100});
      const absent=!original.items.some(r=>r.definition.name===name);
      await verdict('P33-S01',errorText.includes('比较符')&&invalid.status===422&&absent,'非法加法表达式在编辑器显示校验错误，另向保存接口提交同一定义并检查规则列表。',{errorText,status:invalid.status,code:invalid.code,nameAbsent:absent,screenshot:await shot('p33-invalid-expression')});
      await expressionInput.fill(expression);
      const preview=await browserWrite(page,'POST',rules+'/preview',()=>buttons(editor,'预览范围').click());
      const previewText=await editor.getByText(/Scope 预览/).innerText();
      const selectedEnvironment=await selectField(editor,'规则环境').inputValue();
      await verdict('P33-C04',preview.status===200&&preview.data.environmentIds?.length===1&&preview.data.environmentIds[0]===scope.environmentId&&selectedEnvironment===scope.environmentId&&preview.data.includesFutureActiveEnvironments===false,'预览指定 API 所在的当前环境，核对选择框、HTTP 返回的环境集合和未来环境策略。',{apiId,selectedEnvironment,preview:preview.data,previewText});
      await until(()=>s.admin.request(rules+'/test',{method:'POST',body:definition}),r=>r.condition===true&&r.evaluationState==='Known',85);
      const tested=await browserWrite(page,'POST',rules+'/test',()=>buttons(editor,'只读测试').click());
      testResult=tested.data;
      const known=testResult.matches?.flatMap(m=>m.values).find(v=>v.metric===metric&&Number.isFinite(v.value)&&v.value>0.05);
      const testText=await editor.getByRole('status').innerText();
      const after=await s.query('alert-rules',{pageSize:100});
      const tests=await native(/^WebApi\.Integration\.Tests\.AlertRuleTests\.RuleTestDoesNotPersistOrNotify$/);
      await verdict('P33-A04',tested.status===200&&testResult.evaluationState==='Known'&&testResult.condition===true&&known&&testText.includes('当前条件成立')&&!after.items.some(r=>r.definition.name===name)&&traffic.every(g=>g.http200>0)&&tests.length>0,'在两台网关持续访问订单 API 后，编辑器运行只读测试，核对条件、Prometheus 数值、界面结果和保存前列表。',{traffic,metric:known??null,testState:testResult.evaluationState,condition:testResult.condition,ruleAbsent:!after.items.some(r=>r.definition.name===name),native:tests,screenshot:await shot('p33-preview-and-live-test')});
      const created=await browserWrite(page,'POST',rules,()=>buttons(editor,'保存规则').click());
      assert.ok(created.data.id,'创建规则缺少 ID，HTTP '+created.status);
      rule=await s.admin.request(rules+'/'+created.data.id);
      await editor.waitFor({state:'hidden'});
      await buttons(page,name).waitFor();
      await verdict('P33-A01',[200,201].includes(created.status)&&rule.id===created.data.id&&rule.definition.name===name&&rule.definition.enabled===false&&rule.definition.targetId===apiId,'从新建规则表单保存草案，并通过规则 ID 重新读取名称、目标资源和启用状态。',{id:rule.id,revision:rule.revision,logicRevision:rule.logicRevision,status:created.status,enabled:rule.definition.enabled,targetId:rule.definition.targetId});
    });
    await attempt(['P33-C01','P33-C02','P33-A02'],async()=>{
      assert.ok(rule?.id,'未获得已持久化的规则 ID');
      await go(rules);
      const row=rowFor(page,name);
      await buttons(row,'编辑').waitFor();
      listText=await row.innerText();
      const loaded=await s.query('alert-rules',{pageSize:100}),listed=loaded.items.find(r=>r.id===rule.id);
      await verdict('P33-C01',listed?.id===rule.id&&listText.includes(name)&&listText.includes('严重')&&listText.includes('禁用')&&listText.includes('修订 '+rule.revision),'重新进入规则列表，按新建名称定位真实记录，核对级别、启用状态和修订。',{id:rule.id,total:loaded.total,revision:rule.revision,severity:listed?.definition.severity,row:listText,screenshot:await shot('p33-rule-list')});
      await verdict('P33-C02',listed?.definition.metric===metric&&listed.definition.expression===expression&&listText.includes(expression),'逐字核对列表比较表达式与保存后的规则定义。',{metric:listed?.definition.metric,expression:listed?.definition.expression,display:listText});
      await buttons(row,'编辑').click();
      const editor=dialog(page,'编辑告警规则');
      await editor.getByRole('textbox',{name:/规则名称/}).fill(edited);
      const saved=await browserWrite(page,'PUT',rules+'/'+rule.id,()=>buttons(editor,'保存规则').click());
      await editor.waitFor({state:'hidden'});
      const read=await s.admin.request(rules+'/'+rule.id);
      await buttons(page,edited).waitFor();
      await verdict('P33-A02',saved.status===200&&read.definition.name===edited&&read.revision>rule.revision&&read.logicRevision===rule.logicRevision,'在同一规则上修改名称并重新读取。核对 ID、定义修订增长及逻辑修订。',{id:rule.id,previousName:name,newName:read.definition.name,fromRevision:rule.revision,toRevision:read.revision,fromLogic:rule.logicRevision,toLogic:read.logicRevision});
      rule=read;
    });
    await attempt(['P33-P01'],async()=>{
      assert.ok(rule?.id,'未获得规则 ID');
      reader=await s.loginActor('e2e-reader');
      const before=await s.admin.request(rules+'/'+rule.id);
      const read=await observe(reader,rules+'/'+rule.id);
      const writeBack=await observe(reader,rules+'/'+rule.id,{method:'PUT',body:before.definition,headers:{'If-Match':'"'+before.revision+'"'}});
      const after=await s.admin.request(rules+'/'+rule.id);
      const tests=await native(/^WebApi\.Integration\.Tests\.AlertRuleTests\.RevocationDeniesEditsButKeepsPersistedRule$/);
      await verdict('P33-P01',denied(read.status)&&denied(writeBack.status)&&after.revision===before.revision&&tests.length>0,'管理员已成功保存规则。只读开发账号请求同一规则详情并尝试按当前 ETag 更新，随后管理员核对持久化修订。',{id:rule.id,reader:'e2e-reader',readerGet:read.status,readerPut:writeBack.status,readerWriteCode:writeBack.code,before:before.revision,after:after.revision,native:tests});
    });
    await attempt([],async()=>{
      assert.ok(rule?.id,'未获得规则 ID');
      await go(rules);
      const active=await browserRuleToggle(page,rule.definition.name,rule.id,true);
      assert.ok(active.status===200&&active.data.definition.enabled,'启用规则未成功');
      enabled=await s.admin.request(rules+'/'+rule.id);
      ruleView=await rowFor(page,enabled.definition.name).innerText();
      const occurrence=await until(()=>s.eventFor(enabled),v=>!!v,115);
      if(occurrence)event=await s.admin.request(events+'/'+occurrence.id);
    });
    await attempt(['P33-C03','P33-C05'],async()=>{
      assert.ok(rule?.id,'未获得规则 ID');
      const current=await s.admin.request(rules+'/'+rule.id);
      const row=ruleView??listText??'';
      const elapsed=event?(Date.parse(event.startedAt)-Date.parse(event.conditionStartedAt))/1000:null;
      await verdict('P33-C03',current.definition.forSeconds===duration&&current.definition.windowSeconds===60&&row.includes('60s / '+duration+'s')&&elapsed!==null&&elapsed>=duration,'核对查询窗口与持续秒数，并从真实事件的条件起始和触发时间计算持续时间。',{ruleId:rule.id,windowSeconds:current.definition.windowSeconds,forSeconds:current.definition.forSeconds,elapsedSeconds:elapsed,occurrence:event&&eventFacts(event)});
      const notification=current.definition.notification, lists=['Email','Webhook','EnterpriseIm'];
      const tests=await native(/^WebApi\.Integration\.Tests\.NotificationFixtureTests\.ActualTlsAuthAndIndependentSignedWebhookFixtureAreOperational$/);
      const stored=notification?.requestedChannels??[];
      const notifications=event?await observe(s.admin,'/alerts/'+event.id+'/notifications?page=1&pageSize=20'):{status:null};
      await verdict('P33-C05',lists.every(ch=>stored.includes(ch))&&notification.inConsole&&notification.externalEnabled===false&&row.includes('邮件')&&row.includes('Webhook')&&row.includes('企业 IM')&&!!event&&notifications.status===200&&tests.length>0,'规则保存 Email、Webhook 与后续企业 IM 渠道意向，本次显式关闭外发。核对列表与控制台事件，另附独占原生 SMTP/TLS 与签名 Webhook 收发测试。',{ruleId:rule.id,requestedChannels:stored,inConsole:notification.inConsole,externalEnabled:notification.externalEnabled,persistedEvent:event?.id,externalReceipts:notifications.data?.total,notificationReadStatus:notifications.status,native:tests});
    });
    await attempt(['P32-C01','P32-C02','P32-C03','P32-C05','P32-C04'],async()=>{
      assert.ok(event?.id,'此轮持续条件没有生成可读的真实事件');
      await go(events);
      const row=rowFor(page,event.ruleSummary);
      await buttons(row,event.ruleSummary).waitFor();
      const list=await s.query('alerts',{pageSize:100}),text=await row.innerText();
      await verdict('P32-C01',list.items.some(e=>e.id===event.id)&&text.includes(enabled.definition.name)&&event.occurrenceNo>0&&traffic.every(g=>g.http200>0),'指定 API 的流量触发真实告警。用列表、规则逻辑修订和发生序号核对同一条记录。',{...eventFacts(event),summary:event.ruleSummary,traffic,total:list.total,screenshot:await shot('p32-open-events')});
      await page.getByLabel('告警级别').selectOption('Warning');
      await row.waitFor({state:'hidden'});
      const warnings=await s.query('alerts',{severity:'Warning',pageSize:100});
      await page.getByLabel('告警级别').selectOption('Critical');
      await row.waitFor();
      const critical=await s.query('alerts',{severity:'Critical',pageSize:100});
      await verdict('P32-C02',event.severity==='Critical'&&text.includes('严重')&&!warnings.items.some(e=>e.id===event.id)&&critical.items.some(e=>e.id===event.id)&&await row.getByText('严重',{exact:true}).isVisible(),'分别以警告和严重筛选同一事件，核对界面级别、筛选结果及两次真实 API 回读。',{id:event.id,severity:event.severity,warnings:warnings.total,critical:critical.total,display:'严重'});
      await page.getByLabel('告警状态').selectOption('Open');
      await row.waitFor();
      const result=await s.query('alerts',{status:'Open',severity:'Critical',pageSize:100});
      await verdict('P32-C03',event.status==='Open'&&await row.getByText('待处理',{exact:true}).isVisible()&&result.items.some(e=>e.id===event.id),'按待处理与严重组合筛选，核对事件的界面状态和服务端筛选结果。',{id:event.id,filter:{severity:'Critical',status:'Open'},matching:result.total});
      await buttons(row,event.ruleSummary).click();
      const drawer=dialog(page,'告警事件详情');
      await drawer.getByText(event.id,{exact:true}).waitFor();
      openDetail=await drawer.innerText();
      const displayedTime=await page.evaluate(at=>new Date(at).toLocaleString('zh-CN',{hour12:false}),event.startedAt);
      const triggered=event.transitions.find(t=>t.toStatus==='Open');
      await verdict('P32-C05',text.includes(displayedTime)&&openDetail.includes('条件起始 / 触发')&&Number.isFinite(Date.parse(event.lastObservedAt))&&Date.parse(event.startedAt)>=Date.parse(event.conditionStartedAt)&&!!triggered?.occurredAt,'对照触发时间的浏览器本地格式，读取持续条件起始、最近有效观测和首次时间线事件。',{id:event.id,displayedTime,conditionStartedAt:event.conditionStartedAt,startedAt:event.startedAt,lastObservedAt:event.lastObservedAt,triggered:triggered&&digestTransition(triggered),screenshot:await shot('p32-event-detail')});
      const linked=drawer.getByRole('button',{name:/查看关联环境指标/});
      await linked.click();
      await page.waitForURL(u=>u.pathname.startsWith('/observability/apis/'));
      const linkedApi=new URL(page.url()).pathname;
      await verdict('P32-C04',event.resourceType==='Api'&&event.resourceId===apiId&&linkedApi==='/observability/apis/'+apiId&&await page.getByLabel('当前环境',{exact:true}).inputValue()===scope.environmentId,'从事件详情打开关联指标，核对当前环境和落地页面的 API ID 与事件冻结的资源对象。',{eventId:event.id,resourceType:event.resourceType,resourceId:event.resourceId,linkedApi,sourceFilter:'Metrics',screenshot:await shot('p32-linked-api')});
    });
    await attempt(['P32-P01'],async()=>{
      assert.ok(event?.id,'缺少可核对权限的事件');
      reader??=await s.loginActor('e2e-reader');
      const read=await observe(reader,events+'/'+event.id);
      const rejected=await observe(reader,events+'/'+event.id+'/ack',{method:'POST',body:{kind:'Ack',reason:null},headers:{'If-Match':'"'+event.revision+'"'}});
      const after=await s.admin.request(events+'/'+event.id);
      const tests=await native(/^WebApi\.Integration\.Tests\.AlertActionTests\.ReadOnlyScopeCanInspectButCannotOperate$/);
      await verdict('P32-P01',read.status===200&&read.data.id===event.id&&denied(rejected.status)&&!after.ackedBy&&after.revision===event.revision&&tests.length>0,'同一只读账号先读取真实事件，再用当前修订发起确认。回读事件状态、首位确认人与修订。',{eventId:event.id,actor:'e2e-reader',get:read.status,ack:rejected.status,code:rejected.code,statusAfter:after.status,revisionAfter:after.revision,native:tests});
    });
    await attempt(['P32-A01','P32-A03','P32-A02','P32-S01'],async()=>{
      assert.ok(event?.id,'未获得可操作的真实事件');
      await go(events);
      const who=await s.admin.request('/auth/me'),actor=who.id??who.userId;
      const timeline=[];
      acked=await changeEvent(h,event,'确认','Ack');
      const ackTransition=acked.saved.transitions.find(t=>t.fromStatus==='Open'&&t.toStatus==='Ack');
      await verdict('P32-A01',acked.saved.status==='Ack'&&acked.saved.ackedBy===actor&&!!acked.saved.ackedAt&&ackTransition?.actorId===actor&&!!actor,'在告警中心确认待处理事件，并从服务端核对首位确认人、确认时间及状态转换。',{eventId:event.id,http:acked.replyStatus,operator:actor,ackedBy:acked.saved.ackedBy,ackedAt:acked.saved.ackedAt,transition:ackTransition&&digestTransition(ackTransition)});
      const silenceReason='本轮验收，静默订单告警十五分钟';
      silenced=await changeEvent(h,acked.saved,'静默','Silence',silenceReason);
      const silenceTransition=silenced.saved.transitions.find(t=>t.fromStatus==='Ack'&&t.toStatus==='Silenced');
      const seconds=(Date.parse(silenced.saved.silencedUntil)-Date.parse(silenceTransition?.occurredAt))/1000;
      await verdict('P32-A03',silenced.saved.status==='Silenced'&&silenced.saved.silencedBy===actor&&silenced.saved.silenceReason===silenceReason&&Math.abs(seconds-900)<=1,'提交十五分钟静默及原因，从持久化转换提交时刻和静默截止计算实际时长。',{eventId:event.id,http:silenced.replyStatus,operator:silenced.saved.silencedBy,until:silenced.saved.silencedUntil,seconds,transition:silenceTransition&&digestTransition(silenceTransition),screenshot:await shot('p32-silenced')});
      const resolveReason='本轮人工关闭，并保留持续故障抑制记录';
      resolved=await changeEvent(h,silenced.saved,'解决','Resolve',resolveReason);
      const final=resolved.saved;
      const finalTransition=final.transitions.find(t=>t.fromStatus==='Silenced'&&t.toStatus==='Resolved');
      await verdict('P32-A02',final.status==='Resolved'&&final.resolvedBy===actor&&final.resolveReason===resolveReason&&!!final.resolvedAt&&finalTransition?.actorId===actor,'在静默事件上提交人工解决，核对持久化解决人、时间、原因与转换。',{eventId:event.id,http:resolved.replyStatus,resolvedBy:final.resolvedBy,resolvedAt:final.resolvedAt,reason:final.resolveReason,transition:finalTransition&&digestTransition(finalTransition)});
      await buttons(rowFor(page,final.ruleSummary),final.ruleSummary).click();
      const drawer=dialog(page,'告警事件详情');
      await drawer.getByText(final.id,{exact:true}).waitFor();
      for(const t of final.transitions)timeline.push(digestTransition(t));
      const ordered=[...timeline].sort((a,b)=>Date.parse(a.occurredAt)-Date.parse(b.occurredAt)).map(t=>t.to);
      const ui=await drawer.innerText();
      const rowStatuses=[states[event.status],acked.visibleStatus,silenced.visibleStatus,resolved.visibleStatus];
      await verdict('P32-S01',ordered.join(',')==='Open,Ack,Silenced,Resolved'&&rowStatuses.every(x=>ui.includes(x))&&timeline.every(t=>t.correlationId&&Number.isFinite(Date.parse(t.occurredAt)))&&await buttons(drawer,'解决').isDisabled(),'同一事件按待处理、已确认、静默中、已解决流转。核对每次页面状态、详情时间线的关联 ID 与终态操作。',{eventId:event.id,rowStatuses,timeline,screenshot:await shot('p32-complete-timeline')});
    });
    await attempt(['P33-A03'],async()=>{
      assert.ok(enabled?.definition.enabled,'启用步骤缺少成功回读');
      await go(rules);
      const disabled=await browserRuleToggle(page,enabled.definition.name,enabled.id,false);
      const read=await s.admin.request(rules+'/'+enabled.id);
      const row=rowFor(page,read.definition.name);
      await buttons(row,'启用').waitFor();
      await verdict('P33-A03',disabled.status===200&&enabled.revision>rule.revision&&read.revision>enabled.revision&&!read.definition.enabled&&await row.getByText('禁用',{exact:true}).isVisible(),'先由管理员在列表启用规则，待测事件处理完毕后在同一行禁用，核对两次回读的状态与修订。',{id:read.id,createdDisabled:!rule.definition.enabled,enabled:enabled.definition.enabled,enabledRevision:enabled.revision,activeOccurrence:event?.id??null,finalEnabled:read.definition.enabled,finalRevision:read.revision,screenshot:await shot('p33-rule-toggled')});
    });
  }finally{
    pumping=false;await pump;
    if(rule?.id){
      const latest=await s.admin.request(rules+'/'+rule.id);
      if(latest.definition.enabled){
        await s.admin.request(rules+'/'+rule.id+'/disable',{method:'POST',headers:{'If-Match':'"'+latest.revision+'"'}});
      }
      assert.equal((await s.admin.request(rules+'/'+rule.id)).definition.enabled,false);
    }
  }
  assert.deepEqual([...completed].sort(),[...expected].sort());
}
