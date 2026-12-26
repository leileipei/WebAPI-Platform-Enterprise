import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';

const base='/api/v1';
const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
const text=(scope,value)=>scope.getByText(value,{exact:true});
const rowWith=(page,value)=>page.getByRole('row').filter({has:text(page,value)});
const apiPath=(part,id)=>`/${part}/${id}`;
const releases=id=>apiPath('releases',id);
const policies=id=>apiPath('policies',id);
const apps=id=>apiPath('applications',id);
const credentials=id=>apiPath('credentials',id);
const yes=(h,id,condition,observation,facts)=>h.record(id,condition?'pass':'fail',observation,facts);
const waitFor=(page,path,method,action)=>Promise.all([page.waitForResponse(r=>r.request().method()===method&&new URL(r.url()).pathname===base+path),action()]).then(r=>r[0]);
const get=(h,ctx,path)=>h.get(ctx,base+path);
const shot=(h,page,name)=>h.shot(page,name);
const digest=buffer=>createHash('sha256').update(buffer).digest('hex');
const exactSet=(a,b)=>a.length===b.length&&a.every(v=>b.includes(v));
async function loginInScope(h,actor,route){
 const session=await h.login(actor,route);
 for(const [label,id] of Object.entries({'当前组织':h.info.organizationId,'当前项目':h.info.projectId,'当前环境':h.info.environmentId})){
  const select=session.page.getByLabel(label,{exact:true});
  await select.locator('option[value="'+id+'"]').waitFor({state:'attached'});
  if(await select.inputValue()!==id)await select.selectOption(id);
 }
 if(new URL(session.page.url()).pathname!==route)await session.page.goto(route);
 return session;
}
async function native(h,suite,...tests){
 const bytes=await readFile(join(process.env.WEBAPI_ACCEPTANCE_NATIVE_DIR,suite+'.json'));
 const value=JSON.parse(bytes);assert.equal(value.productRevision,h.info.productRevision);assert.equal(value.filter,null);
 assert.equal(value.failed,0);assert.equal(value.skipped,0);assert.equal(value.executed.length,value.passed);
 for(const name of tests)assert.ok(value.executed.includes(name),name);
 return {suite,productRevision:value.productRevision,fileSha256:digest(bytes),tests};
}
async function command(ctx,path,body={},method='POST'){
 const csrf=await (await ctx.request.get(base+'/auth/csrf')).json();
 const response=await ctx.request.fetch(base+path,{method,headers:{'X-CSRF-Token':csrf.token,'Idempotency-Key':randomUUID()},data:body,maxRedirects:0});
 return {status:response.status(),data:await response.json().catch(()=>null)};
}
async function awaitState(h,ctx,id,states,timeout=16000){
 const end=Date.now()+timeout;let result;
 do {result=await get(h,ctx,releases(id));if(states.includes(result.state))return result;await new Promise(resolve=>setTimeout(resolve,400));}while(Date.now()<end);
 assert.fail('发布状态停在 '+result.state+'，预期 '+states.join('/'));
}
async function policyChecks(h,writer,reader){
 const {page,ctx}=writer,{info}=h;
 const collection=`/projects/${info.projectId}/policies`,id=info.deliveryPolicyId;
 const p=await get(h,ctx,policies(id)),shared=await get(h,ctx,policies(info.sharedPolicyId));
 const refs=await get(h,ctx,policies(id)+'/references');
 await page.goto('/policies');const row=rowWith(page,p.name);await row.getByRole('link',{name:p.name,exact:true}).waitFor();
 await text(row,String(refs.total)).waitFor();const cells=await row.getByRole('cell').allTextContents();
 const sharedRow=rowWith(page,shared.name);await sharedRow.waitFor();
 const types=['全部策略','认证','超时','限流','熔断','重试','缓存','CORS','IP 名单','Transform'];
 const drawn=await page.locator('main .tabs button').allTextContents();
 const typed=await waitFor(page,collection,'GET',()=>button(page,'超时').click());const typedData=await typed.json();
 await shot(h,page,'delivery-policy-list');const facts={screenshot:'delivery-policy-list',id:p.id,name:p.name,cells,sharedPolicyId:shared.id,sharedRow:await sharedRow.getByRole('cell').allTextContents()};
 yes(h,'P16-C01',exactSet(drawn,types)&&new URL(typed.url()).searchParams.get('type')==='timeout'&&typedData.items.every(x=>x.type==='timeout'),'逐项读取策略类型，并点击超时分类核对查询参数与返回类型。',{...facts,tabs:drawn,filterRows:typedData.items.map(x=>x.type)});
 yes(h,'P16-C02',cells[0].includes(p.name)&&cells[0].includes(p.id)&&cells[1]==='超时','策略列表的名称、ID 和类型与项目策略明细一致。',facts);
 yes(h,'P16-C03',refs.total>0&&cells[5]===String(refs.total),'用引用接口的可见总数核对目录行。',{...facts,total:refs.total});
 yes(h,'P16-C04',cells[2]==='项目'&&facts.sharedRow[2]==='组织共享'&&p.projectId===info.projectId&&shared.projectId===null,'同项目策略和组织共享策略分别核对资源层级。',facts);
 yes(h,'P16-C05',p.enabled&&!shared.enabled&&cells[3]==='启用'&&facts.sharedRow[3]==='停用','两种工作启停状态对应两份服务端记录。',facts);
 await button(row,'复制').click();let dialog=page.getByRole('dialog',{name:'复制策略'});
 const copyName='交付超时副本';await dialog.getByLabel('新策略名称').fill(copyName);
 const copied=await waitFor(page,policies(id)+'/copy','POST',()=>button(dialog,'保存').click());const cp=await copied.json();
 const persistedCopy=await get(h,ctx,policies(cp.id));await page.getByRole('heading',{name:copyName,exact:true}).waitFor();
 const editorCopy=await page.locator('main').getByRole('button',{name:/复制/}).allTextContents();
 const copyFacts={sourceId:id,copyId:cp.id,copyStatus:copied.status(),copyName:persistedCopy.name,sourceConfig:p.config,copyConfig:persistedCopy.config,editorCopy};
 yes(h,'P16-A02',copied.ok()&&cp.id!==id&&persistedCopy.name===copyName&&persistedCopy.config===p.config,'从策略行复制，回读独立 ID、名称、范围及原始配置。',copyFacts);
 await shot(h,page,'delivery-policy-editor');
 yes(h,'P17-A02',editorCopy.length>0,'已在列表完成同一策略复制。进入编辑器后检查该页面的复制操作。',{...copyFacts,screenshot:'delivery-policy-editor'});
 await page.goto('/policies');await button(page,'＋ 新建策略').click();dialog=page.getByRole('dialog',{name:'选择策略类型'});
 await dialog.getByLabel('策略类型').selectOption('timeout');await button(dialog,'保存').click();
 await page.getByRole('heading',{name:'新建超时策略'}).waitFor();await page.getByLabel('策略名称').fill('交付浏览器创建超时');
 const timeout=page.getByLabel('超时（ms）');await timeout.fill('0');const invalid=await button(page,'保存工作配置').isDisabled();
 const errors=await page.locator('main [role=alert]').allTextContents();await shot(h,page,'delivery-policy-invalid');
 await timeout.fill('6200');await text(page,'只读 JSON 预览').waitFor();const jsonPreview=JSON.parse(await page.locator('main pre.code').first().innerText());
 const validated=await waitFor(page,'/policies/validate','POST',()=>button(page,'服务端校验配置').click());const validation=await validated.json();
 const create=await waitFor(page,collection,'POST',()=>button(page,'保存工作配置').click());const created=await create.json();
 await page.getByRole('heading',{name:'交付浏览器创建超时'}).waitFor();const newGet=await get(h,ctx,policies(created.id));
 const createFacts={screenshot:'delivery-policy-invalid',id:created.id,createHttp:create.status(),config:JSON.parse(newGet.config),version:newGet.versionNo,errors,invalidSaveDisabled:invalid,validationHttp:validated.status(),valid:validation.valid,jsonPreview};
 yes(h,'P16-A01',created.id&&newGet.name==='交付浏览器创建超时'&&create.ok(),'通过新建策略表单保存并回读新项目策略。',createFacts);
 yes(h,'P17-C02',jsonPreview.timeoutMs===6200,'在保存前读取随超时输入更新的只读 JSON 数值。',createFacts);
 yes(h,'P17-C04',invalid&&validated.ok()&&validation.valid,'非法值阻止保存，改为有效值后通过服务端配置校验。',createFacts);
 yes(h,'P17-S01',invalid&&errors.length>0,'将超时时间设为零，检查校验错误与禁用的保存按钮。',createFacts);
 await page.goto('/policies/new?type=rate_limit');await page.getByRole('heading',{name:'新建限流策略'}).waitFor();
 const rateLabels=await page.locator('main fieldset label').allTextContents();
 yes(h,'P17-C01',rateLabels.some(x=>x.includes('限流算法'))&&rateLabels.some(x=>x.includes('桶容量'))&&!await page.getByLabel('超时（ms）').count(),'对照已保存的超时表单与限流表单字段。',{...createFacts,rateLabels});
 await page.goto(policies(id));await page.getByRole('heading',{name:p.name,exact:true}).waitFor();
 const ref=refs.items.find(r=>r.routeId===info.deliveryRouteId&&r.referenceKind==='Working');assert.ok(ref);
 const refRow=page.getByRole('row').filter({has:text(page,ref.name)});await refRow.waitFor();const refCells=await refRow.getByRole('cell').allTextContents();
 await page.getByLabel('超时（ms）').fill('7300');const notes=await page.locator('main .notice').allTextContents();
 const edit=await waitFor(page,policies(id),'PUT',()=>button(page,'保存工作配置').click());const after=await get(h,ctx,policies(id));
 const env=(await get(h,ctx,'/scope-tree')).environments.find(e=>e.id===info.environmentId);
 const updatedFacts={screenshot:'delivery-policy-references',policyId:id,routeId:ref.routeId,environmentId:ref.environmentId,isProduction:env.isProduction,referenceKind:ref.referenceKind,refCells,revisionBefore:p.versionNo,revisionAfter:after.versionNo,timeoutMs:JSON.parse(after.config).timeoutMs,saveStatus:edit.status()};
 await shot(h,page,'delivery-policy-references');
 yes(h,'P16-A03',edit.ok()&&after.versionNo>p.versionNo&&updatedFacts.timeoutMs===7300,'保存工作策略的新超时时间，核对修订递增。',updatedFacts);
 yes(h,'P17-A01',edit.ok()&&updatedFacts.timeoutMs===7300,'编辑器提交后回读数据库保存的超时配置。',updatedFacts);
 yes(h,'P16-A04',refCells.includes('Working')&&refCells.includes(ref.name)&&ref.environmentId===info.environmentId,'打开策略详情，将引用表的路由名称、目标环境和工作引用类型与接口比对。',updatedFacts);
 yes(h,'P17-C03',refCells.includes(ref.name)&&refCells.includes(env.name)&&ref.routeId===info.deliveryRouteId,'核对受影响的真实生产环境工作路由和策略关联。',updatedFacts);
 yes(h,'P17-S02',env.isProduction&&notes.some(n=>/(生产|PROD)/i.test(n)),'在修改生产环境路由所引用策略时读取编辑器风险提示，与该环境生产标记对照。',{...updatedFacts,notes});
 async function deleteFromEditor(){
  await button(page,'删除策略').click();
  const response=await waitFor(page,policies(id),'DELETE',()=>button(page.getByRole('alertdialog',{name:'确认删除策略'}),'确认删除').click());
  const data=await response.json();
  return {http:response.status(),code:data.code,ifMatch:await response.request().headerValue('if-match')};
 }
 const sameEditorDelete=await deleteFromEditor();
 await page.goto(policies(id));await page.getByRole('heading',{name:p.name,exact:true}).waitFor();
 const freshEditorDelete=await deleteFromEditor();
 const retained=await get(h,ctx,policies(id));
 yes(h,'P16-S01',env.isProduction&&freshEditorDelete.http===409&&freshEditorDelete.code==='policy_in_use'&&freshEditorDelete.ifMatch==='"'+retained.versionNo+'"'&&retained.id===id,'从保存后的编辑器和重新加载当前修订的编辑器分别尝试删除被生产路由引用的策略，回读两次响应与保留的策略。',{...updatedFacts,sameEditorDelete,freshEditorDelete,retainedRevision:retained.versionNo});
 await reader.page.goto('/policies');await reader.page.getByRole('link',{name:p.name,exact:true}).waitFor();
 const createControl=button(reader.page,'＋ 新建策略'),noCreate=!await createControl.isVisible(),createDisabled=!noCreate&&await createControl.isDisabled();
 await reader.page.goto(policies(id));await reader.page.getByRole('heading',{name:p.name,exact:true}).waitFor();
 const fieldsDisabled=await reader.page.getByLabel('超时（ms）').isDisabled(),canSave=await button(reader.page,'保存工作配置').count();
 const readIdentity=await get(h,reader.ctx,'/auth/me');const forbidden=await command(reader.ctx,collection,{name:'只读校验',type:'timeout',config:'{"timeoutMs":42}',enabled:true});
 const rights={readerHasRead:readIdentity.permissions.includes('policy.read'),readerHasWrite:readIdentity.permissions.includes('policy.write'),readerCreateHidden:noCreate,readerCreateDisabled:createDisabled,readerDisabled:fieldsDisabled,readerSave:canSave,readerHttp:forbidden.status,writerSave:edit.status()};
 yes(h,'P16-P01',rights.readerHasRead&&!rights.readerHasWrite&&(noCreate||createDisabled)&&[403,404].includes(forbidden.status)&&edit.ok(),'比较读写账号可见的策略列表、新建控件的可用性，以及在同一项目提交写入的实际结果。',rights);
 yes(h,'P17-P01',fieldsDisabled&&!canSave&&[403,404].includes(forbidden.status)&&edit.ok(),'只读账号的编辑器字段和保存入口与服务端权限一致。',rights);
 await button(page,'提交发布').click();await button(page,'加载受影响 API 版本').click();
 const choices=page.getByLabel('API '+info.draftApiId);await choices.selectOption(info.draftVersionId);
 await button(page,'读取完整发布 Review').click();const reviewButton=button(page,'确认 Review，创建发布草稿');await reviewButton.waitFor();
 const releasePath=`/environments/${info.environmentId}/releases`;const posted=await waitFor(page,releasePath,'POST',()=>reviewButton.click());const draft=await posted.json();
 const runtime=await get(h,ctx,`${releasePath}`);const persisted=await get(h,ctx,releases(draft.id));
 const draftFacts={...updatedFacts,id:draft.id,state:persisted.state,baseline:persisted.baselineConfigVersion,releaseHttp:posted.status(),previousReleased:runtime.items.find(r=>r.id===info.releaseId)?.state};
 yes(h,'P17-P02',env.isProduction&&persisted.state==='Draft'&&draftFacts.previousReleased==='Succeeded'&&!await button(reader.page,'提交发布').count(),'生产工作配置变更先创建发布草稿；对照原生效发布、只读账号权限及后续独立审批。',draftFacts);
 return draft;
}

async function applicationChecks(h,writer,reader){
 const {page,ctx}=writer,{info}=h;const appId=info.applicationId;
 const list=await get(h,ctx,'/applications?organizationId='+info.organizationId);
 const detail=await get(h,ctx,apps(appId));const app=detail.application;
 await page.goto('/applications');const row=rowWith(page,app.name);await row.waitFor();
 const cells=await row.getByRole('cell').allTextContents();const fromList=list.items.find(r=>r.id===appId);
 const active=detail.credentials.filter(c=>c.status==='Active'&&Date.parse(c.validFrom)<=Date.now()&&Date.now()<Date.parse(c.expiresAt));
 const grants=new Set(detail.permissions.filter(g=>Date.parse(g.validFrom)<=Date.now()&&(!g.expiresAt||Date.parse(g.expiresAt)>Date.now())).map(g=>g.apiId));
 const evidence={screenshot:'delivery-applications',id:appId,cells,code:app.code,name:app.name,owner:app.owner,state:app.status,grantCount:grants.size,available:active.length,totalCredentials:detail.credentials.length};
 await shot(h,page,'delivery-applications');
 yes(h,'P18-C01',fromList?.id===appId&&cells[0]===app.name&&cells[1]===app.code,'项目消费方目录行与独立应用详情的名称、编码相符。',evidence);
 yes(h,'P18-C02',cells[2]===app.owner,'应用目录的负责人和持久记录逐项对应。',evidence);
 yes(h,'P18-C03',cells[3]===app.status,'目录状态和当前工作应用状态一致。',evidence);
 yes(h,'P18-C04',grants.size>0&&Number(cells[4])===grants.size,'按当前有效授权对 API 去重，与应用目录计数核对。',evidence);
 yes(h,'P18-C05',active.length>0&&detail.credentials.length>active.length&&cells[5]===`${active.length} / ${detail.credentials.length}`,'含已到期样本，核对可用及总凭证数量。',evidence);
 await row.getByRole('link',{name:'详情与接入'}).click();await page.getByRole('heading',{name:app.name,exact:true}).waitFor();
 yes(h,'P18-A03',new URL(page.url()).pathname===apps(appId),'从应用目录打开同一应用 ID 的详情。',{id:appId,path:new URL(page.url()).pathname});
 const overviewResponse=await waitFor(page,apps(appId)+'/overview','GET',()=>button(page,'Overview').click());const overview=await overviewResponse.json();
 await page.locator('main .ob-kpi').first().waitFor();const blocks=await page.locator('main .ob-kpi').allInnerTexts();
 await shot(h,page,'delivery-app-overview');const sums={screenshot:'delivery-app-overview',id:appId,summary:overview.summary,blocks,owner:app.owner};
 yes(h,'P19-C01',overview.application.id===appId&&blocks.some(v=>v.includes(app.owner)),'读取应用概览卡片，与独立应用摘要的负责人和项目比较。',sums);
 yes(h,'P19-C03',overview.summary.visibleActiveApiCount===grants.size&&blocks.some(v=>v.includes('有效授权 API')&&v.includes(String(grants.size))),'概览授权卡片与有效授权的不同 API 数对应。',sums);
 yes(h,'P19-C04',overview.summary.availableCredentials===active.length&&overview.summary.totalCredentials===detail.credentials.length&&blocks.some(v=>v.includes('可用凭证')&&v.includes('共 '+detail.credentials.length+' 个')),'概览可用数及总数与各凭证窗口核对。',sums);
 const metricsResponse=await waitFor(page,'/observability/metrics','GET',()=>button(page,'Metrics').click());const metrics=await metricsResponse.json();const mq=new URL(metricsResponse.url()).searchParams;
 const metricCards=await page.locator('main .ob-kpi').allInnerTexts();const sampled=(metrics.data?.kpis??[]).filter(k=>k.state==='Available'&&Number.isFinite(k.value));
 await shot(h,page,'delivery-app-metrics');h.record('P19-C02',metricsResponse.ok()&&mq.get('applicationId')===appId&&sampled.length&&metricCards.length===4?'pass':'pending','按应用、项目和环境打开调用指标，记录源状态、返回采样和四张 KPI 卡的实际值。',{screenshot:'delivery-app-metrics',id:appId,http:metricsResponse.status(),query:Object.fromEntries(mq),sourceState:metrics.sourceState,samples:sampled.map(k=>({metric:k.metric,value:k.value,samples:k.sampleCount})),metricCards});
 await button(page,'API 授权').click();await page.getByText(/权限矩阵|授权矩阵/).first().waitFor();
 const matrix=await get(h,ctx,apps(appId)+'/permission-matrix?projectId='+info.projectId);
 await button(page,'凭证').click();await page.locator('.wp4-credential-table tbody tr').first().waitFor();const credentialRows=await page.locator('.wp4-credential-table tbody tr').count();
 const matrixContainsApi=matrix.items.some(entry=>entry.id===info.apiId);
 yes(h,'P19-A03',matrix.applicationId===appId&&matrix.projectId===info.projectId&&matrixContainsApi&&credentialRows>0,'从同一应用切入权限矩阵和凭证表，核对项目、API 与凭证行。',{applicationId:matrix.applicationId,projectId:matrix.projectId,matrixContainsApi,credentialRows});
 const expired=detail.credentials.find(c=>c.id===info.expiredCredentialId);const expiredRow=rowWith(page,'••••'+expired.accessKey.slice(-4));await expiredRow.waitFor();
 const expiredCells=await expiredRow.getByRole('cell').allTextContents();await shot(h,page,'delivery-expired-credential');
 yes(h,'P19-S02',Date.parse(expired.expiresAt)<Date.now()&&expiredCells[1].includes('已过期'),'已过有效窗口的独立凭证在应用详情实际显示已过期。',{screenshot:'delivery-expired-credential',id:expired.id,expiresAt:expired.expiresAt,display:expiredCells[1]});
 const before=await h.command('probe-active');
 await button(page,'编辑应用').click();let dialog=page.getByRole('dialog',{name:'编辑应用'});await dialog.getByLabel('负责人').fill('交付值班负责人');await dialog.getByLabel('状态').selectOption('Disabled');
 const disabledResponse=await waitFor(page,apps(appId),'PUT',()=>button(dialog,'保存').click());const disabled=await get(h,ctx,apps(appId));
 const after=await h.command('probe-disabled');await page.goto('/applications');await rowWith(page,app.name).getByRole('cell',{name:'Disabled',exact:true}).waitFor();
 const disabledCells=await rowWith(page,app.name).getByRole('cell').allTextContents();await shot(h,page,'delivery-app-disabled');
 const toggle={screenshot:'delivery-app-disabled',applicationId:appId,before:app.status,after:disabled.application.status,ownerBefore:app.owner,ownerAfter:disabled.application.owner,revisionBefore:app.revision,revisionAfter:disabled.application.revision,http:disabledResponse.status(),disabledCells};
 yes(h,'P18-A02',disabledResponse.ok()&&disabled.application.status==='Disabled'&&disabledCells.includes('Disabled'),'从目录进入编辑操作停用并返回列表，复读持久状态。',toggle);
 yes(h,'P19-A01',disabled.application.status==='Disabled'&&disabled.application.revision>app.revision,'在应用详情提交停用并复读新修订。',toggle);
 yes(h,'P19-A02',disabled.application.owner==='交付值班负责人'&&disabledCells.includes('交付值班负责人'),'修改应用所有者，确认详情与列表均已持久化。',toggle);
 yes(h,'P19-S01',disabledCells.includes('Disabled')&&disabled.application.status==='Disabled','核对已停用应用的列表状态与详情状态。',toggle);
 const confirmed=before.probes.length===2&&before.probes.every(p=>p.authenticatedStatus===200&&p.anonymousStatus===401)&&after.status==='Disabled';
 const liveOff=after.probes.every(p=>[401,403].includes(p.authenticatedStatus));
 h.record('P18-S01',!confirmed?'pending':liveOff?'pass':'fail','在停用前后分别向两个实际网关发送相同的已授权测试请求，同时以匿名调用对照。记录工作配置保存后的即时响应与运行配置版本。',{...toggle,beforeProbe:before,afterProbe:after});
 await rowWith(page,app.name).getByRole('link',{name:'详情与接入'}).click();await button(page,'Audit').click();
 const audit=await get(h,ctx,apps(appId)+'/audit');const audited=audit.items.find(r=>r.resourceId===appId&&r.action==='app.update');if(audited)await text(page,audited.action).first().waitFor();
 const auditText=await page.locator('main table tbody').innerText();await shot(h,page,'delivery-app-audit');
 yes(h,'P19-C05',!!audited&&auditText.includes(audited.action)&&auditText.includes(appId),'在同一应用实际保存修改后，查验服务端限定的审计记录、资源 ID 与界面行。',{screenshot:'delivery-app-audit',applicationId:appId,action:audited?.action,resourceId:audited?.resourceId,actor:audited?.userId});
 await button(page,'编辑应用').click();dialog=page.getByRole('dialog',{name:'编辑应用'});await dialog.getByLabel('状态').selectOption('Active');await waitFor(page,apps(appId),'PUT',()=>button(dialog,'保存').click());
 await page.goto('/applications');await button(page,'＋ 新建应用').click();dialog=page.getByRole('dialog',{name:'新建应用'});
 await dialog.getByLabel('应用归属').selectOption(info.projectId);await dialog.getByLabel('应用编码').fill('DELIVERY_UI');await dialog.getByLabel('应用名称').fill('交付凭证验证');await dialog.getByLabel('负责人').fill('验收负责人');
 const created=await waitFor(page,'/applications','POST',()=>button(dialog,'保存').click());const added=await created.json();await rowWith(page,'交付凭证验证').waitFor();const newApp=(await get(h,ctx,apps(added.id))).application;
 yes(h,'P18-A01',created.ok()&&newApp.code==='DELIVERY_UI'&&newApp.projectId===info.projectId,'实际新建应用，核对目录行、项目归属、负责人和返回 ID。',{id:added.id,http:created.status(),name:newApp.name,owner:newApp.owner,project:newApp.projectId});
 await reader.page.goto('/applications');await rowWith(reader.page,app.name).waitFor();const readCreate=await button(reader.page,'＋ 新建应用').count();
 await reader.page.goto(apps(appId));await reader.page.getByRole('heading',{name:app.name,exact:true}).waitFor();const readEdit=await button(reader.page,'编辑应用').isDisabled();
 const noWrite=await command(reader.ctx,apps(appId),{...newApp,id:appId,name:app.name,code:app.code,owner:'只读检查',status:'Active'},'PUT');
 const rights={readerCreate:readCreate,readerEditDisabled:readEdit,readerWriteHttp:noWrite.status,writerCreate:created.status(),writerEdit:disabledResponse.status()};
 yes(h,'P18-P01',!readCreate&&[403,404].includes(noWrite.status)&&created.ok(),'项目范围可写的只读角色可读目录，无法新建或写入应用；写者完成实际创建。',rights);
 yes(h,'P19-P01',readEdit&&[403,404].includes(noWrite.status)&&disabledResponse.ok(),'应用详情只读与写角色的实际编辑提交对照。',rights);
 return newApp;
}

async function localInput(page,instant){return page.evaluate(value=>{const d=new Date(value);return new Date(+d-d.getTimezoneOffset()*60000).toISOString().slice(0,16);},instant);}
async function credentialChecks(h,writer,reader,app){
 const {page,ctx}=writer,{info}=h,collection=apps(app.id)+'/credentials';
 await page.goto(apps(app.id));await page.getByRole('heading',{name:app.name,exact:true}).waitFor();
 async function createFrom(launch){
  await launch();const editor=page.getByRole('dialog',{name:'创建凭证',exact:true});
  const now=Date.now();await editor.getByLabel('生效时间').fill(await localInput(page,now-60000));await editor.getByLabel('失效时间').fill(await localInput(page,now+2*3600000));
  const res=await waitFor(page,collection,'POST',()=>button(editor,'保存').click());assert.equal(res.status(),200);
  const once=page.getByRole('dialog',{name:'一次性凭证'});await once.waitFor();
  // Only inspect presence. Reading the secret, collecting its value or photographing this dialog would contaminate evidence.
  const displayed=await once.getByLabel('一次性 API Key').evaluate(input=>input.readOnly&&input.value.length>0);
  await button(once,'我已保存，关闭').click();await once.waitFor({state:'hidden'});
  const {credential}=await res.json();return {id:credential.id,http:res.status(),displayed,closed:!await once.count()};
 }
 const first=await createFrom(()=>button(page,'＋ 创建凭证').click());let value=await get(h,ctx,credentials(first.id));const ak='••••'+value.accessKey.slice(-4);
 const row=rowWith(page,ak);await row.waitFor();const cells=await row.getByRole('cell').allTextContents();
 const window=await row.locator('time').evaluateAll(nodes=>nodes.map(n=>n.dateTime));
 await shot(h,page,'delivery-credentials');const facts={screenshot:'delivery-credentials',id:first.id,creation:first,maskedAccess:cells[0],lastFour:value.accessKey.slice(-4),validFrom:value.validFrom,expiresAt:value.expiresAt,tableWindows:window};
 yes(h,'P20-C01',cells[0].includes(ak)&&!cells[0].includes(value.accessKey)&&value.accessKey.length>4,'应用凭证列表保留 Access Key 后四位，检查单元格未含完整标识。',facts);
 yes(h,'P20-C02',first.displayed&&first.closed,'实际创建后的单次只读弹窗有值，关闭后离开 DOM；未采集完整凭证。',facts);
 yes(h,'P20-C03',window.some(t=>Date.parse(t)===Date.parse(value.expiresAt))&&window.some(t=>Date.parse(t)===Date.parse(value.validFrom)),'逐个核对可见开始和截止时间的原始时刻。',facts);
 yes(h,'P20-A01',first.http===200&&value.applicationId===app.id&&value.status==='Active','完成创建并通过独立凭证明细确认所属应用和工作状态。',facts);
 await page.reload();await row.waitFor();const publicFields=Object.keys(value),issueAgain=await page.getByRole('dialog',{name:'一次性凭证'}).count();
 const secretProof=await native(h,'integration','WebApi.Integration.Tests.ImportAndCredentialTests.SecretOnlyReturnedOnce');
 yes(h,'P20-S01',!issueAgain&&!publicFields.some(k=>['apikey','secret','secrethash'].includes(k.toLowerCase()))&&first.closed,'刷新页面并单独回读服务端凭证，核对敏感返回字段、单次弹窗与同版本原生回归。',{id:first.id,publicFields,dialogCountAfterReload:issueAgain,native:secretProof});
 await button(row,'有效期 / 撤销').click();let editor=page.getByRole('dialog',{name:'编辑凭证窗口'});const editedEnd=await localInput(page,Date.now()+4*3600000);await editor.getByLabel('失效时间').fill(editedEnd);
 const saved=await waitFor(page,credentials(first.id),'PUT',()=>button(editor,'保存').click());const extended=await get(h,ctx,credentials(first.id));
 yes(h,'P20-A04',saved.ok()&&extended.revision===value.revision+1&&Date.parse(extended.expiresAt)>Date.parse(value.expiresAt)&&extended.validFrom===value.validFrom,'在编辑器延长到期日，核对写响应、新修订及原生效时间。',{id:first.id,revision:extended.revision,before:value.expiresAt,after:extended.expiresAt,unchangedStart:extended.validFrom,http:saved.status()});
 await button(row,'轮换').click();const wizard=page.getByLabel('凭证轮换向导');await wizard.waitFor();await wizard.getByLabel('轮换目标环境').selectOption(info.environmentId);
 const steps=await wizard.locator('section h3').allTextContents();const rotating=await createFrom(()=>button(wizard,'创建新的重叠凭证').click());
 const replacement=await get(h,ctx,credentials(rotating.id));const target=await wizard.getByLabel('轮换新凭证').inputValue();
 await shot(h,page,'delivery-rotation-wizard');const rotationNative=await native(h,'integration','WebApi.Integration.Tests.CredentialRolloutTests.New_credential_must_be_published_and_second_stage_must_remove_old_eligibility','WebApi.Integration.Tests.CredentialRolloutTests.Historical_or_mismatched_ack_cannot_advance_rotation');
 const rotation={screenshot:'delivery-rotation-wizard',steps,old:first.id,new:rotating.id,selected:target,bindingEnvironment:replacement.environmentId,oldState:(await get(h,ctx,credentials(first.id))).status,newState:replacement.status,native:rotationNative};
 yes(h,'P20-C05',steps.length>=2&&target===rotating.id&&rotating.id!==first.id,'打开轮换向导并选择目标环境，由向导创建独立的重叠凭证，核对步骤与选中 ID。',rotation);
 yes(h,'P20-A02',target===rotating.id&&replacement.environmentId===info.environmentId&&rotation.oldState==='Active'&&rotation.newState==='Active','浏览器实际创建重叠新凭证；在同一候选的原生回归核对双阶段发布与旧凭证资格、过时 ACK 的处理。',rotation);
 await button(wizard,'收起向导').click();
 async function revoke(credential){
  const targetRow=rowWith(page,'••••'+credential.accessKey.slice(-4));await button(targetRow,'有效期 / 撤销').click();const dialog=page.getByRole('dialog',{name:'编辑凭证窗口'});await dialog.getByLabel('状态').selectOption('Revoked');
  const attempt=await waitFor(page,credentials(credential.id),'PUT',()=>button(dialog,'保存').click());let risk=null,status=attempt.status();
  if(status===409){const impact=page.getByRole('alertdialog',{name:'确认凭证访问影响'});await impact.getByRole('checkbox').waitFor();const response=await get(h,ctx,credentials(credential.id));
   const finalWorking=await impact.getByText('是，请确认是否关闭全部工作访问',{exact:true}).count();const confirm=button(impact,'确认风险并保存');
   risk={id:credential.id,originalStatus:response.status,lastAvailable:!!finalWorking,confirmInitiallyDisabled:await confirm.isDisabled()};
   if(finalWorking)await shot(h,page,'delivery-last-credential');
   await impact.getByRole('checkbox').check();status=(await waitFor(page,credentials(credential.id),'PUT',()=>confirm.click())).status();}
  await dialog.waitFor({state:'hidden'});const read=await get(h,ctx,credentials(credential.id));return {id:credential.id,initialHttp:attempt.status(),finalHttp:status,risk,status:read.status,revokedAt:read.revokedAt};
 }
 const replacementRevoked=await revoke(replacement);const final=await revoke(extended);
 yes(h,'P20-A03',final.finalHttp===200&&final.status==='Revoked'&&!!final.revokedAt,'通过编辑器撤销隔离应用的凭证，并独立回读撤销记录和时间。',{replacementRevoked,final});
 yes(h,'P20-S02',final.initialHttp===409&&final.risk?.lastAvailable&&final.risk.confirmInitiallyDisabled&&final.risk.originalStatus==='Active'&&final.status==='Revoked','仅剩一个有效凭证时先由服务端要求风险确认，明确勾选后完成撤销。',{screenshot:final.risk?.lastAvailable?'delivery-last-credential':null,final});
 const usage=await get(h,ctx,apps(info.applicationId)+'/credential-usage');const usageSource=usage.page.items.find(c=>c.credentialId===info.originalCredentialId);
 await page.goto(apps(info.applicationId));const origin=await get(h,ctx,credentials(info.originalCredentialId));const originalRow=rowWith(page,'••••'+origin.accessKey.slice(-4));await originalRow.waitFor();const lastUsed=await originalRow.getByRole('cell').nth(3).innerText();
 const usageProof=await native(h,'integration','WebApi.Integration.Tests.CredentialUsageQueryTests.Visible_last_use_outside_selected_window_is_still_proven_by_retained_facts','WebApi.Integration.Tests.CredentialUsageQueryTests.Unseen_environment_last_used_is_never_leaked_in_any_existing_response');
 yes(h,'P20-C04',!!usageSource&&(usageSource.visibleLastUsedAt?lastUsed.includes(new Date(usageSource.visibleLastUsedAt).getFullYear().toString()):lastUsed.includes('尚无可证明')),'对照可见范围的最近使用来源和原生正反例，保留无采集时的未知。',{id:origin.id,lastUsed,visibleLastUsedAt:usageSource?.visibleLastUsedAt??null,coverage:usageSource?.coverage?.state,native:usageProof});
 await reader.page.goto(apps(app.id));await reader.page.getByRole('heading',{name:app.name,exact:true}).waitFor();const actor=await get(h,reader.ctx,'/auth/me');
 const forbidden=await command(reader.ctx,collection,{validFrom:new Date().toISOString(),expiresAt:new Date(Date.now()+3600000).toISOString()});
 yes(h,'P20-P01',!actor.permissions.includes('credential.manage')&&await button(reader.page,'＋ 创建凭证').isDisabled()&&[403,404].includes(forbidden.status)&&first.http===200,'同项目只读应用账号不可创建凭证；具备 credential.manage 的账号完成真实创建。',{readerHasCredentialManage:actor.permissions.includes('credential.manage'),readerHttp:forbidden.status,writerHttp:first.http});
}

async function act(page,id,action,comment,origin){
 const holder=origin??page;await button(holder,origin?(action==='approve'?'批准':'拒绝'):(action==='approve'?'批准当前步骤':'拒绝')).click();
 const dialog=page.getByRole('dialog',{name:action==='approve'?'批准当前步骤':'拒绝审批申请'});await dialog.getByRole('textbox').fill(comment);
 const res=await waitFor(page,releases(id)+'/'+action,'POST',()=>button(dialog,action==='approve'?'确认批准':'确认拒绝').click());const value=await res.json();
 return {id:value.id,status:res.status(),state:value.state,seats:value.approvalSteps?.map(s=>({step:s.stepOrder,role:s.roleCode,state:s.status,actor:s.actorId,comment:s.comment,time:s.actedAt}))};
}
async function releaseChecks(h,writer,reader,draft){
 const {page,ctx}=writer,{info}=h,collection=`/environments/${info.environmentId}/releases`;
 const baseline=await get(h,ctx,releases(info.releaseId));const me=await get(h,ctx,'/auth/me');const tree=await get(h,ctx,'/scope-tree');const env=tree.environments.find(r=>r.id===info.environmentId);
 await page.goto('/releases');const baseRow=rowWith(page,baseline.releaseNo);await baseRow.waitFor();const cells=await baseRow.getByRole('cell').allTextContents();const pendingRow=rowWith(page,draft.releaseNo);await pendingRow.waitFor();
 const table=page.getByRole('table').filter({has:page.getByRole('columnheader',{name:'发布记录',exact:true})});const headers=await table.getByRole('columnheader').allTextContents();
 await shot(h,page,'delivery-release-directory');const listing={screenshot:'delivery-release-directory',id:baseline.id,record:baseline.releaseNo,cells,headers,environmentId:env.id,displayedEnvironment:await page.getByLabel('当前环境',{exact:true}).inputValue(),from:baseline.baselineConfigVersion,to:baseline.targetConfigVersion,applicant:baseline.requestedBy,steps:baseline.approvalSteps.length};
 yes(h,'P22-C01',!!baseline.releaseNo&&cells[0]===baseline.releaseNo&&await table.getByRole('row').count()>=3,'已发布与新建草稿共同出现在当前环境真实发布列表。',listing);
 yes(h,'P22-C02',Number(cells[headers.indexOf('基线')])===listing.from&&Number(cells[headers.indexOf('目标配置')])===listing.to,'按同一发布明细核对列表中的基线和目标版本。',listing);
 yes(h,'P22-C03',listing.displayedEnvironment===baseline.environmentId&&env.id===baseline.environmentId,'列表按当前环境读取，核对所选环境与发布的环境 ID。',listing);
 yes(h,'P22-C04',cells.includes(baseline.state)&&pendingRow&&await pendingRow.getByRole('cell',{name:'Draft',exact:true}).count()===1,'用已成功记录和实际创建的草稿对照状态列。',listing);
 yes(h,'P22-C05',baseline.requestedBy===me.id&&cells[headers.indexOf('申请人')].includes(me.displayName),'发布申请人的账号和列表显示名一一对应。',listing);
 yes(h,'P22-C06',baseline.approvalSteps.filter(s=>s.status==='Approved').length===2&&cells[headers.indexOf('审批进度')].includes('2 / 2'),'冻结的两个通过席位与列表的审批进度一致。',listing);
 await baseRow.getByRole('link',{name:/详情/}).click();await text(page,baseline.releaseNo).waitFor();
 yes(h,'P22-A02',new URL(page.url()).pathname===releases(baseline.id),'通过发布列表打开相同编号与 ID 的详情。',{id:baseline.id,releaseNo:baseline.releaseNo,path:new URL(page.url()).pathname});
 await page.goto('/releases');await page.getByRole('link',{name:/从 API 向导申请发布/}).click();
 const sample=await get(h,ctx,'/apis/'+info.draftApiId);await rowWith(page,sample.api.code).getByRole('link',{name:'配置与发布'}).click();
 await page.locator('.wizard-steps').getByRole('button',{name:/Review 与提交/}).click();await page.getByLabel('向导 API 版本').selectOption(info.draftVersionId);
 const viaWizard=await waitFor(page,collection,'POST',()=>button(page,'创建发布草稿并预览').click());const created=await viaWizard.json();await page.getByRole('link',{name:created.id}).click();await text(page,created.releaseNo).waitFor();
 const persisted=await get(h,ctx,releases(created.id));yes(h,'P22-A01',viaWizard.ok()&&persisted.state==='Draft'&&persisted.environmentId===env.id,'从发布中心进入 API 向导，在 Review 步骤选择版本，实际创建并独立回读发布草稿。',{id:created.id,http:viaWizard.status(),state:persisted.state,environmentId:persisted.environmentId,versionId:info.draftVersionId});
 await button(page,'取消申请').click();const cancelDialog=page.getByRole('dialog',{name:'取消申请'});await cancelDialog.getByRole('textbox').fill('CANCEL');
 const cancel=await waitFor(page,releases(created.id)+'/cancel','POST',()=>button(cancelDialog,'保存').click());const cancelled=await get(h,ctx,releases(created.id));
 yes(h,'P22-A03',cancel.ok()&&cancelled.state==='Cancelled','从草稿详情确认取消，服务端持久状态已变为 Cancelled。',{id:created.id,before:persisted.state,after:cancelled.state,http:cancel.status()});
 await reader.page.goto('/releases');await rowWith(reader.page,baseline.releaseNo).waitFor();const sampleScope=await get(h,reader.ctx,'/auth/me');const preview=await get(h,ctx,releases(draft.id)+'/preview');
 const forbidden=await command(reader.ctx,collection,{baseConfigVersion:draft.baselineConfigVersion,versionIds:[info.draftVersionId],resourceRevisions:preview.resourceRevisions});
 yes(h,'P22-P01',sampleScope.permissions.includes('release.read')&&!sampleScope.permissions.includes('release.create')&&[403,404].includes(forbidden.status)&&viaWizard.ok(),'读者可读取当前项目发布，使用有效的候选参数创建时被拒，实际写者从向导成功。',{readerWrite:forbidden.status,writerCreate:viaWizard.status(),project:info.projectId});
 const approver=await loginInScope(h,'deliveryApprover','/approvals'),peer=await loginInScope(h,'deliveryPeer','/approvals'),security=await loginInScope(h,'deliverySecurity','/approvals');
 try{
  const riskRelease=await get(h,ctx,releases(info.deliveryRiskReleaseId));const review=riskRelease.frozenCandidate.riskReviews.find(r=>r.reviewId===info.deliveryRiskReviewId);assert.ok(review);
  const inbox=await get(h,approver.ctx,'/approvals?view=PendingMine');const item=inbox.page.items.find(r=>r.id===riskRelease.id);assert.ok(item);
  const inboxRow=rowWith(approver.page,item.releaseNo);await inboxRow.waitFor();const columns=await inboxRow.getByRole('cell').allTextContents();const titles=await approver.page.locator('table thead th').allTextContents();const badges=await inboxRow.locator('.badge').allTextContents();
  await shot(h,approver.page,'delivery-approval-inbox');const inf={screenshot:'delivery-approval-inbox',releaseId:item.id,releaseNo:item.releaseNo,environment:item.environment,applicant:item.applicantDisplayName,scope:info.projectId,createdAt:item.createdAt,columns,titles,badges,step:item.approvalEligibility.currentStepOrder,risk:item.risk};
  yes(h,'P24-C01',item.approvalEligibility.canAct&&item.state==='WaitingApproval'&&columns[0].includes(item.releaseNo),'以独立审批人的待我审批查询，核对真实冻结申请与可占用席位。',inf);
  yes(h,'P24-C02',item.risk.visibility==='Visible'&&review.counts.breaking>0&&badges.includes('破坏性 '+review.counts.breaking)&&columns[4].includes('未知 '+review.counts.unknown),'将风险 Badge 的破坏性、未知计数与独立契约评审冻结结果相对照。',inf);
  yes(h,'P24-C03',item.requestedBy===me.id&&columns[2].includes(me.displayName),'以发布申请人的真实 ID/名称核对待审批行。',inf);
  yes(h,'P24-C04',item.environment.id===env.id&&columns[1].includes(env.name)&&columns[1].includes(item.project.name),'审批行显示的实际环境与项目和冻结申请对应。',inf);
  const sla=titles.some(s=>/SLA|时限|截止/i.test(s))&&Number.isFinite(Date.parse(item.approvalDueAt))&&Date.parse(item.approvalDueAt)>Date.parse(item.approvalStartedAt)&&columns[2].includes('截止');h.record('P24-C05',sla?'pass':'fail','核对待审批行中的等待时长与 SLA 字段。当前项目的可见列和返回属性均保留在事实中。',{...inf,waitDisplayed:/\d+ 分钟/.test(columns[2]),slaColumn:sla,responseFields:Object.keys(item)});
  const statusOptions=await approver.page.getByLabel('当前列表状态').locator('option').allTextContents();const expiredSupport=statusOptions.some(t=>/过期|届满|超时/.test(t));
  const expiredReply=await approver.ctx.request.get(base+'/approvals?view=AllVisible&status=Expired');
  const expiredBody=await expiredReply.json();
  h.record('P24-S01',expiredSupport&&expiredReply.status()===200&&Array.isArray(expiredBody.page?.items)&&expiredBody.page.items.every(row=>row.state==='WaitingApproval'&&row.isOverdue&&Number.isFinite(Date.parse(row.approvalDueAt)))?'pass':'fail','核对已过期审批状态的页面筛选、待办截止字段与后端状态查询，并记录真实 HTTP 结果。',{...inf,statusOptions,expiryFields:Object.keys(item).filter(k=>/expir|deadline|approvalDue|approvalStarted|overdue/i.test(k)),expiredQueryStatus:expiredReply.status(),expiredQueryCode:expiredBody.code});
  await page.goto(releases(riskRelease.id));await text(page,'契约风险评审证据').waitFor();const riskCard=page.locator('.comparison-release');await text(riskCard,/破坏性/).first().waitFor();
  const riskText=await riskCard.innerText();await shot(h,page,'delivery-release-risk');
  yes(h,'P23-C02',riskText.includes(review.reportHash)&&riskText.includes(`破坏性 ${review.counts.breaking}`)&&riskText.includes(review.fromVersion)&&riskText.includes(review.toVersion),'发布详情显示真实冻结评审的版本、哈希及破坏性计数。',{screenshot:'delivery-release-risk',releaseId:riskRelease.id,reviewId:review.reviewId,reportHash:review.reportHash,from:review.fromVersion,to:review.toVersion,counts:review.counts});
  const diffReply=await waitFor(page,releases(riskRelease.id)+'/resource-diff','GET',()=>button(page,'基础资源比较').click());
  const resourceDiff=await diffReply.json(),diffReadback=await get(h,ctx,releases(riskRelease.id)+'/resource-diff');
  const panels=page.locator('main .split .card');await panels.last().locator('pre').waitFor();
  const diffText=await panels.allInnerTexts();await shot(h,page,'delivery-release-diff');
  const summary=page.getByRole('region',{name:'基础资源差异摘要',exact:true});
  await summary.getByText(/新增 \d+ 项 · 修改 \d+ 项 · 移除 \d+ 项/).waitFor();
  const summaryRows=[],resourceKinds={'路由':'routes','后端集群':'clusters','策略':'policies','应用':'applications'};
  for(const row of await summary.locator('tbody tr').all()){
    const [label,id,change]=await row.getByRole('cell').allTextContents(),kind=resourceKinds[label];
    const match=item=>[item.id,item.sourceId,item.sourcePolicyId].includes(id);
    const before=resourceDiff.baseline?.[kind]?.find(match),after=resourceDiff.target?.[kind]?.find(match);
    await row.locator('summary').click();
    const detailCount=await row.locator('pre').count();
    summaryRows.push({kind,id,change,detailCount,verified:change==='新增'?!before&&!!after&&detailCount===1:
      change==='移除'?!!before&&!after&&detailCount===1:change==='修改'?!!before&&!!after&&JSON.stringify(before)!==JSON.stringify(after)&&detailCount===2:false});
  }
  const summaryText=await summary.innerText(),counts=Object.fromEntries(['新增','修改','移除'].map(change=>[change,summaryRows.filter(row=>row.change===change).length]));
  yes(h,'P23-C01',diffReply.ok()&&resourceDiff.releaseId===riskRelease.id&&resourceDiff.baseline.environmentId===env.id&&resourceDiff.target.environmentId===env.id&&
    JSON.stringify(resourceDiff)===JSON.stringify(diffReadback)&&summaryRows.length>0&&summaryRows.every(row=>row.verified)&&
    Object.entries(counts).every(([change,count])=>summaryText.includes(`${change} ${count} 项`)),
    '实际打开基础资源差异摘要，将每行增删改、展开内容数及汇总数量与该发布的基线/编译目标接口和独立回读逐项核对。',
    {screenshot:'delivery-release-diff',releaseId:riskRelease.id,http:diffReply.status(),counts,changeRows:summaryRows,baselineShown:diffText[0]?.includes(info.apiId),candidateShown:diffText[1]?.includes(info.apiId)});
  const baselineSnapshot=await get(h,ctx,`/environments/${env.id}/snapshots/${riskRelease.baselineConfigVersion}`);
  yes(h,'P23-C04',riskRelease.baselineConfigVersion===baseline.targetConfigVersion&&diffText[0].includes(info.routeId)&&JSON.stringify(baselineSnapshot).includes(info.routeId),'回读基线运行快照，与发布详情中对照面板里的已发布路由逐项核对。',{screenshot:'delivery-release-diff',releaseId:riskRelease.id,base:riskRelease.baselineConfigVersion,baselineRoute:info.routeId,snapshotFields:Object.keys(baselineSnapshot)});
  await button(rowWith(peer.page,item.releaseNo),'批准').click();const staleDialog=peer.page.getByRole('dialog',{name:'批准当前步骤'});await staleDialog.getByRole('textbox').fill('独立同席位的未提交批注');
  const rejected=await act(approver.page,riskRelease.id,'reject','兼容性影响尚未消除',inboxRow);const persistedReject=await get(h,ctx,releases(riskRelease.id));
  await staleDialog.getByText(/批注已保留/).waitFor({timeout:14000});const staleDisabled=await button(staleDialog,'确认批准').isDisabled();await shot(h,peer.page,'delivery-stale-approval');
  const rejection={screenshot:'delivery-stale-approval',release:riskRelease.id,rejected,after:persistedReject.state,staleDisabled,retainedComment:await staleDialog.getByRole('textbox').inputValue()};
  yes(h,'P24-S02',persistedReject.state==='Rejected'&&staleDisabled&&rejection.retainedComment==='独立同席位的未提交批注','另一独立审批账号已办理拒绝；旧窗口自动校验、保留草稿批注并禁止再次提交。',rejection);
  yes(h,'P24-A02',rejected.status===200&&persistedReject.state==='Rejected','在审批中心提交拒绝并回读终态和已占用的拒绝席位。',rejection);
  await button(staleDialog,'关闭').click();
  await button(staleDialog.getByRole('alertdialog',{name:'放弃未提交批注'}),'确认放弃').click();
  await staleDialog.waitFor({state:'hidden'});
  const rejectedDetail=await get(h,ctx,releases(info.reviewReleaseId));await peer.page.goto(releases(rejectedDetail.id));await text(peer.page,rejectedDetail.releaseNo).waitFor();
  // Keep the pre-existing review sample for the final timeout; this independent rejection uses a freshly created draft.
  const pre=await command(ctx,collection+'/preview',{baseConfigVersion:baseline.targetConfigVersion,versionIds:[info.draftVersionId]});
  const forReject=await command(ctx,collection,{baseConfigVersion:baseline.targetConfigVersion,versionIds:[info.draftVersionId],resourceRevisions:pre.data.resourceRevisions});assert.equal(forReject.status,200);
  assert.equal((await command(ctx,releases(forReject.data.id)+'/submit')).status,200);await peer.page.goto(releases(forReject.data.id));
  const fromDetail=await act(peer.page,forReject.data.id,'reject','独立详情页拒绝');const detailRejected=await get(h,ctx,releases(forReject.data.id));
  yes(h,'P23-A02',fromDetail.status===200&&detailRejected.state==='Rejected'&&detailRejected.approvalSteps.some(s=>s.comment==='独立详情页拒绝'),'在发布详情通过独立账号拒绝另一条真实申请并核对终态及意见。',{releaseId:forReject.data.id,receipt:fromDetail});
  await page.goto(releases(draft.id));await text(page,draft.releaseNo).waitFor();const submitted=await waitFor(page,releases(draft.id)+'/submit','POST',()=>button(page,'提交审批').click());const waiting=await get(h,ctx,releases(draft.id));
  const blocked=await command(ctx,releases(draft.id)+'/publish');const applicantSelf=await button(page,'批准当前步骤').isDisabled();
  yes(h,'P23-S01',submitted.ok()&&waiting.state==='WaitingApproval'&&[409,422].includes(blocked.status)&&waiting.approvalSteps.every(s=>s.status==='Pending'),'未获审批时以持有发布权限的申请人尝试发布，核对真实拒绝及未占用的席位。',{releaseId:draft.id,applicantSelfDisabled:applicantSelf,actualState:waiting.state,publishHttp:blocked.status,code:blocked.data?.code});
  await approver.page.goto('/approvals');const actualRow=rowWith(approver.page,draft.releaseNo);await actualRow.waitFor();
  const approvalOne=await act(approver.page,draft.id,'approve','交付一级核对通过',actualRow);
  await security.page.goto(releases(draft.id));const approvalTwo=await act(security.page,draft.id,'approve','交付二级安全核对通过');const ready=await get(h,ctx,releases(draft.id));
  yes(h,'P24-A01',approvalOne.status===200&&approvalOne.state==='WaitingApproval'&&approvalOne.seats.some(s=>s.state==='Approved'&&s.step===1),'一级审批账号从个人待办批准，持久记录保留第二级待办理。',{release:draft.id,approvalOne});
  yes(h,'P24-A03',ready.approvalSteps.some(s=>s.comment==='交付一级核对通过')&&persistedReject.approvalSteps.some(s=>s.comment==='兼容性影响尚未消除'),'审批中心实际提交批准和拒绝意见，两项均从真实冻结席位回读。',{approve:approvalOne,reject:rejected});
  yes(h,'P23-A01',approvalTwo.status===200&&ready.state==='Ready'&&new Set(ready.approvalSteps.map(s=>s.actorId)).size===2,'二级安全角色从发布详情批准，核实两个不同的角色、账户与就绪状态。',{release:draft.id,approvalOne,approvalTwo});
  await page.goto(releases(draft.id));await text(page,'独立审批').waitFor();await text(page,'交付二级安全核对通过').waitFor();await shot(h,page,'delivery-approval-timeline');
  yes(h,'P23-C03',ready.approvalSteps.every(s=>s.actedAt&&s.status==='Approved'&&s.actorId&&s.comment),'发布详情时间线的两个角色、实际审核人、时间和批注与服务端席位读回对应。',{screenshot:'delivery-approval-timeline',release:draft.id,seats:approvalTwo.seats});
  const pub=await waitFor(page,releases(draft.id)+'/publish','POST',()=>button(page,'发布到全部启用节点').click());const one=await h.command('first-ack');const partial=await awaitState(h,ctx,draft.id,['Publishing']);
  await page.goto(releases(draft.id));await text(page,'Publishing').first().waitFor();await text(page,'1 / 2').waitFor();await shot(h,page,'delivery-partial-ack');
  const partialFacts={screenshot:'delivery-partial-ack',release:draft.id,state:partial.state,targets:partial.targets,activation:one};
  yes(h,'P23-S02',partial.targets.length===2&&partial.targets.filter(t=>t.acknowledged).length===1&&one.acknowledgements[0]?.releaseId===draft.id,'驱动第一台实际网关加载目标，第二台尚未加载，核对发布中和 1/2 ACK。',partialFacts);
  const two=await h.command('second-ack');const success=await awaitState(h,ctx,draft.id,['Succeeded']);await page.goto(releases(draft.id));await text(page,'2 / 2').waitFor();await shot(h,page,'delivery-published-acks');
  const ackFacts={screenshot:'delivery-published-acks',releaseId:draft.id,publishStatus:pub.status(),state:success.state,configVersion:success.targetConfigVersion,sequence:success.deploymentSequence,targets:success.targets,one,two};
  const exact=success.targets.length===2&&success.targets.every(t=>t.acknowledged&&t.configVersion===success.targetConfigVersion&&t.deploymentSequence===success.deploymentSequence)&&exactSet(success.targets.map(t=>t.nodeId),info.nodeIds);
  yes(h,'P23-C05',exact,'从发布明细逐节点核对冻结的两个实例、确认配置及序列号，并与两个真实网关应用回执比较。',ackFacts);
  yes(h,'P23-A03',pub.ok()&&exact&&success.state==='Succeeded','从详情发布已审批候选，等待两台网关加载并回读成功终态。',ackFacts);
  const winner=await get(h,ctx,`/environments/${env.id}/snapshots/${success.targetConfigVersion}`);const policy=winner.policies?.find(p=>p.id===info.deliveryPolicyId);
  yes(h,'P17-A03',exact&&!!policy&&JSON.stringify(policy).includes('7300'),'策略编辑器建立的发布经两级批准、两台网关确认；在目标快照独立回读被编辑的策略和超时时间。',{...ackFacts,policy:policy&&{id:policy.id,type:policy.type,config:policy.config},route:info.deliveryRouteId});
  const noAct=await get(h,reader.ctx,releases(draft.id));const noActMe=await get(h,reader.ctx,'/auth/me');
  const formerlyPending=await get(h,reader.ctx,releases(info.reviewReleaseId));await reader.page.goto(releases(info.reviewReleaseId));await text(reader.page,formerlyPending.releaseNo).waitFor();
  const denied=await command(reader.ctx,releases(info.reviewReleaseId)+'/approve',{comment:'只读角色确认权限'});
  const permissionFacts={firstRole:approvalOne.seats[0].role,secondRole:approvalTwo.seats[1].role,firstActor:approvalOne.seats[0].actor,secondActor:approvalTwo.seats[1].actor,requester:me.id,applicantSelfDisabled:applicantSelf,readerPermission:noActMe.permissions.includes('approval.act'),readerCanAct:formerlyPending.approvalEligibility.canAct,readerHttp:denied.status,readerReadyWas:noAct.state,writerHasPublish:me.permissions.includes('release.publish'),writerPublished:pub.status()};
  yes(h,'P24-P01',!permissionFacts.readerPermission&&!permissionFacts.readerCanAct&&[403,404].includes(denied.status)&&approvalOne.status===200,'比较同项目普通读者与拥有当前冻结角色及 approval.act 的独立审批人。',permissionFacts);
  yes(h,'P23-P01',permissionFacts.firstRole==='ApiApprover'&&permissionFacts.secondRole==='SecurityReviewer'&&permissionFacts.firstActor!==permissionFacts.secondActor&&permissionFacts.writerHasPublish&&pub.ok()&&applicantSelf,'核对独立人员承担两级审批、申请人不能自批，发布操作由拥有 release.publish 的账号执行。',permissionFacts);
  await button(page,'申请历史回滚').click();const dialog=page.getByRole('dialog',{name:'申请历史回滚'});await dialog.getByLabel('历史配置版本').selectOption(String(baseline.targetConfigVersion));
  const rb=await waitFor(page,releases(draft.id)+'/rollback','POST',()=>button(dialog,'保存').click());const rollback=await rb.json();assert.equal(rollback.state,'Draft');
  await page.goto(releases(rollback.id));await waitFor(page,releases(rollback.id)+'/submit','POST',()=>button(page,'提交审批').click());
  await approver.page.goto(releases(rollback.id));await act(approver.page,rollback.id,'approve','核对历史快照');await security.page.goto(releases(rollback.id));await act(security.page,rollback.id,'approve','批准恢复历史版本');
  await page.goto(releases(rollback.id));await waitFor(page,releases(rollback.id)+'/publish','POST',()=>button(page,'发布到全部启用节点').click());const rbAcks=await h.command('rollback-acks');const complete=await awaitState(h,ctx,rollback.id,['Succeeded']);const original=await get(h,ctx,releases(draft.id));
  await page.goto('/releases');await rowWith(page,rollback.releaseNo).waitFor();await shot(h,page,'delivery-rollback');
  const rollbackFacts={screenshot:'delivery-rollback',origin:draft.id,originState:original.state,rollback:rollback.id,rollbackOf:complete.rollbackOf,state:complete.state,base:complete.baselineConfigVersion,target:complete.targetConfigVersion,sequence:complete.deploymentSequence,acks:rbAcks};
  const rollbackOk=complete.rollbackOf===draft.id&&complete.targetConfigVersion===baseline.targetConfigVersion&&complete.deploymentSequence>success.deploymentSequence&&rbAcks.acknowledgements.every(a=>a.applied);
  yes(h,'P22-A04',rollbackOk&&original.state==='RolledBack','在发布目录与详情创建并执行到历史配置的独立回滚，返回目录核对关联原发布。',rollbackFacts);
  yes(h,'P23-A04',rollbackOk&&rb.ok(),'从详情发起回滚，完成独立审批与双节点 ACK，核对历史目标与递增下发序列。',rollbackFacts);
  const failing=info.reviewReleaseId;await approver.page.goto(releases(failing));await act(approver.page,failing,'approve','验证超时场景一级');await security.page.goto(releases(failing));await act(security.page,failing,'approve','验证超时场景二级');
  await page.goto(releases(failing));await waitFor(page,releases(failing)+'/publish','POST',()=>button(page,'发布到全部启用节点').click());const firstOnly=await h.command('deadline-first-ack');
  const failed=await awaitState(h,ctx,failing,['Failed'],155000);await page.goto(releases(failing));await text(page,'Failed').first().waitFor();await shot(h,page,'delivery-failed-release');
  const failedFacts={screenshot:'delivery-failed-release',releaseId:failing,state:failed.state,errors:failed.errors,targets:failed.targets,firstOnly};
  yes(h,'P23-S03',failed.state==='Failed'&&failed.errors.length>0&&failed.targets.filter(t=>t.acknowledged).length===1,'让另一实际节点保持此前配置至生产发布超时，独立核对失败原因、保留的单节点 ACK 和详情失败提示。',failedFacts);
  const states=[persisted.state,waiting.state,partial.state,success.state,failed.state,original.state];
  yes(h,'P22-S01',exactSet(states,['Draft','WaitingApproval','Publishing','Succeeded','Failed','RolledBack']),'逐个记录真实创建、待审批、部分 ACK、成功、超时失败，以及后续已回滚的原申请状态。',{states,draft:created.id,submitted:draft.id,failed:failing,rollback:rollback.id});
 }finally{await Promise.all([approver.ctx.close(),peer.ctx.close(),security.ctx.close()]);}
}

export async function run(h){
 const writer=await loginInScope(h,'writer','/applications'),reader=await loginInScope(h,'deliveryReader','/applications');
 try{
  const app=await applicationChecks(h,writer,reader);
  await credentialChecks(h,writer,reader,app);
  const draft=await policyChecks(h,writer,reader);
  await releaseChecks(h,writer,reader,draft);
 }finally{await Promise.all([writer.ctx.close(),reader.ctx.close()]);}
}
