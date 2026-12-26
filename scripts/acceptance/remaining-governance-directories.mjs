import {randomUUID} from 'node:crypto';
import {api,btn,byCell,go,scope,read,request,tx,ok,forbidden,idOK,shown,responseFact} from './remaining-governance-browser.mjs';

export async function openEditor(page,code) {
  await btn(code?byCell(page,code):page,code?'编辑':'＋ 新建').click();
  const editor=page.getByRole('dialog');await editor.waitFor();return editor;
}
async function fillName(editor,code,name) {
  if(code)await editor.getByLabel(/^编码/).fill(code);
  await editor.getByLabel(/^名称/).fill(name);
}
async function createDirectory(person,route,code,name,environment=false) {
  const {page}=person, editor=await openEditor(page);
  if(environment) {
    await editor.getByLabel(/^环境编码/).fill(code);
    await editor.getByLabel(/^环境名称/).fill(name);
  } else await fillName(editor,code,name);
  return tx(page,'POST',route,()=>btn(editor,'保存').click());
}
async function visit(h,entry,route,title,scoped=true){
  await go(entry.page,h.base,route,title);
  if(scoped)await scope(entry.page,h.info);
  await entry.page.waitForFunction(()=>document.querySelector('main table')&&
    !document.querySelector('main .filter-bar')?.parentElement?.innerText.includes('正在读取服务端数据'));
}
export async function organizations(h,b) {
  const i=h.info, admin=await h.login('platform','/organizations'), {page,ctx}=admin;
  const salt=randomUUID().slice(0,7), orgCode='GOVO-'+salt, projCode='GOVP-'+salt, envCode='GOVE-'+salt;
  const projectPath='/organizations/'+i.organizationId+'/projects', envPath='/projects/'+i.projectId+'/environments';
  let madeOrg, madeProject, madeEnv, orgCreated, projectCreated, envCreated;
  await b.section('organizations-create-edit-states',['P03-C01','P03-A01','P03-A02','P03-C03','P03-S02','P03-A03','P03-A04'],async()=>{
    await visit(h,admin,'/organizations','组织管理');
    const orgs=(await read(ctx,'/organizations')).items, orig=orgs.find(o=>o.id===i.organizationId);
    await byCell(page,orig.code).waitFor();
    const text=await byCell(page,orig.code).innerText();
    await b.mark('P03-C01',[orig.code,orig.name,orig.status].every(s=>text.includes(s)),{baselineId:orig.id,code:orig.code,name:orig.name,status:orig.status,row:text});
    orgCreated=await createDirectory(admin,'/organizations',orgCode,'组织 '+salt);
    madeOrg=orgCreated.body?.id;
    const record=idOK(madeOrg)?await read(ctx,'/organizations/'+madeOrg):null;
    await b.mark('P03-A01',ok(orgCreated)&&record?.code===orgCode&&record.name==='组织 '+salt,
      {response:responseFact(orgCreated),orgId:madeOrg,code:record?.code,name:record?.name});
    if(!record)return;
    let ed=await openEditor(page,orgCode);await fillName(ed,null,'组织新名 '+salt);
    const edit=await tx(page,'PUT','/organizations/'+madeOrg,()=>btn(ed,'保存').click());
    const edited=await read(ctx,'/organizations/'+madeOrg);
    await b.mark('P03-A02',ok(edit)&&edited.name==='组织新名 '+salt&&edited.revision>record.revision,
      {response:responseFact(edit),before:record.revision,after:edited.revision,name:edited.name});
    h.govAuditTarget=madeOrg;
    const row=byCell(page,orgCode);
    await btn(row,'组织详情').click();
    const panel=page.getByRole('region',{name:'组织详情'});await panel.getByText(madeOrg,{exact:true}).waitFor();
    const detail=await panel.innerText();
    await b.mark('P03-A04',[madeOrg,orgCode,edited.name,edited.status,String(edited.revision)].every(x=>detail.includes(x)),{orgId:madeOrg,detail});
    await btn(panel,'关闭').click();
    const statuses=[];
    for(const state of ['Disabled','Active']){
      ed=await openEditor(page,orgCode);await ed.getByLabel('状态').selectOption(state);
      const write=await tx(page,'PUT','/organizations/'+madeOrg,()=>btn(ed,'保存').click());
      const back=await read(ctx,'/organizations/'+madeOrg);
      await row.locator('.badge').filter({hasText:state}).waitFor();
      const badge=await row.locator('.badge').innerText();
      statuses.push({requested:state,actual:back.status,write:write.status,badge,style:await row.locator('.badge').getAttribute('class')});
      if(state==='Disabled'){await h.shot(page,'gov-organization-disabled');await b.mark('P03-S02',back.status==='Disabled'&&badge==='Disabled',statuses[0]);}
    }
    await b.mark('P03-C03',statuses.every(s=>s.badge===s.actual)&&statuses[0].style!==statuses[1].style,{statuses});
    await b.mark('P03-A03',statuses.every(s=>s.write===200&&s.requested===s.actual),{statuses});
  });
  await b.section('organization-handover',['P03-C04','P03-S03'],async()=>{
    await visit(h,admin,'/organizations','组织管理');const base='/organizations/'+i.organizationId+'/administrators';
    const org=await read(ctx,'/organizations/'+i.organizationId), row=byCell(page,org.code);
    const panel=page.getByRole('region',{name:'组织管理员设置'});
    async function change(mode, username, id){
      await btn(row,'管理员设置').click();await panel.waitFor();
      if(mode==='add')await btn(panel,'添加管理员').click();
      await panel.getByLabel('查找人员').fill(username);await btn(panel,'搜索').click();
      const person=byCell(page,username).filter({has:btn(page,mode==='add'?'指定为管理员':'移除管理员')});
      await btn(person,mode==='add'?'指定为管理员':'移除管理员').click();
      return tx(page,'PUT',base+'/'+id,()=>btn(panel,'确认变更').click());
    }
    const before=await read(ctx,base), only=before.items.length===1?before.items[0]:null;
    if(only){
      const refuse=await change('remove',only.username,only.id);const after=await read(ctx,base);
      await b.mark('P03-S03',refuse.status===409&&refuse.body?.code==='last_organization_admin'&&after.items.some(x=>x.id===only.id),
        {beforeIds:before.items.map(x=>x.id),response:responseFact(refuse),afterIds:after.items.map(x=>x.id)});
      await h.shot(page,'gov-organization-sole-admin');
      await btn(panel,'关闭').click();
    }else await b.mark('P03-S03',null,{currentAdminIds:before.items.map(x=>x.id)},'当前组织未形成恰好一个可履职管理员的前置状态。');
    const added=await change('add','gov-candidate',i.candidateUserId);
    if(!ok(added))return;
    const withMember=await read(ctx,base);
    const removed=await change('remove','gov-candidate',i.candidateUserId), without=await read(ctx,base);
    await b.mark('P03-C04',ok(added)&&ok(removed)&&withMember.items.some(x=>x.id===i.candidateUserId)&&!without.items.some(x=>x.id===i.candidateUserId),
      {candidate:i.candidateUserId,grant:responseFact(added),remove:responseFact(removed),before:before.total,afterGrant:withMember.total,afterRemove:without.total});
  });
  await b.section('organizations-empty-and-permissions',['P03-S01','P03-P01'],async()=>{
    const empty=await h.login('noscope','/organizations'), emptyList=await request(empty.ctx,'GET','/organizations');
    await empty.page.getByText('暂无记录',{exact:true}).first().waitFor();
    await b.mark('P03-S01',ok(emptyList)&&emptyList.body.total===0&&await empty.page.getByText('暂无记录',{exact:true}).isVisible(),
      {list:responseFact(emptyList),total:emptyList.body?.total,emptyState:'暂无记录'});
    const viewer=await h.login('viewer','/organizations'), entry=btn(viewer.page,'＋ 新建');
    const refusal=await request(viewer.ctx,'POST','/organizations',{code:'GOV-NO-'+salt,name:'受限组织',status:'Active'});
    const org=await h.login('orgadmin','/organizations'), path='/organizations/'+i.organizationId;
    const base=await read(ctx,path), row=byCell(org.page,base.code);await row.waitFor();
    const canEdit=await shown(btn(row,'编辑'))&&await btn(row,'编辑').isEnabled();
    let scopeWrite,scopeReadback;
    if(canEdit){
      const ed=await openEditor(org.page,base.code);
      await fillName(ed,null,base.name+' 权限验收');
      scopeWrite=await tx(org.page,'PUT',path,()=>btn(ed,'保存').click());
      if(ok(scopeWrite)){
        const current=await read(ctx,path);scopeReadback=current;
        const restored=await request(ctx,'PUT',path,{name:base.name,code:base.code,status:base.status},current.revision);
        if(!ok(restored))throw Error('Owned organization label restoration failed.');
      }
    }else scopeWrite=await request(org.ctx,'PUT',path,{name:base.name,code:base.code,status:base.status},base.revision);
    const foreign=await read(ctx,'/organizations/'+madeOrg);
    const foreignWrite=await request(org.ctx,'PUT','/organizations/'+madeOrg,{name:foreign.name,code:foreign.code,status:foreign.status},foreign.revision);
    await b.mark('P03-P01',ok(orgCreated)&&forbidden(refusal)&&canEdit&&ok(scopeWrite)&&scopeReadback?.name===base.name+' 权限验收'&&forbidden(foreignWrite)&&(!await shown(entry)||await entry.isDisabled()),
      {platform:responseFact(orgCreated),viewer:responseFact(refusal),visibleAction:await shown(entry),
        organizationAdminEditButton:canEdit,organizationAdminUpdate:responseFact(scopeWrite),organizationAdminReadback:scopeReadback,
        crossOrganizationUpdate:responseFact(foreignWrite),criterion:'组织管理员的写入权限限于获授权的本组织'});
  });
  await b.section('projects-roundtrip',['P04-C01','P04-C02','P04-A01','P04-A02','P04-A03','P04-A04','P04-S02'],async()=>{
    await visit(h,admin,'/projects','项目管理');
    const list=await read(ctx,projectPath), primary=list.items.find(p=>p.id===i.projectId);
    const targetRow=byCell(page,primary.code);await targetRow.waitFor();
    const primaryText=await targetRow.innerText();
    await b.mark('P04-C01',[primary.code,primary.name,primary.status].every(s=>primaryText.includes(s)),{id:primary.id,row:primaryText});
    projectCreated=await createDirectory(admin,projectPath,projCode,'项目 '+salt);madeProject=projectCreated.body?.id;
    if(!idOK(madeProject))return;
    const path='/projects/'+madeProject, created=await read(ctx,path);
    await b.mark('P04-A01',ok(projectCreated)&&created.code===projCode&&created.organizationId===i.organizationId,
      {response:responseFact(projectCreated),id:madeProject,organization:created.organizationId,code:created.code});
    let ed=await openEditor(page,projCode);await fillName(ed,null,'项目已编辑 '+salt);
    const saved=await tx(page,'PUT',path,()=>btn(ed,'保存').click()), renamed=await read(ctx,path);
    await b.mark('P04-A02',ok(saved)&&renamed.name==='项目已编辑 '+salt&&renamed.revision>created.revision,
      {response:responseFact(saved),name:renamed.name,revisions:[created.revision,renamed.revision]});
    const row=byCell(page,projCode);await btn(row,'设置负责人').click();
    const panel=page.getByRole('region',{name:'设置项目负责人'});await panel.getByLabel('查找人员').fill('gov-orgadmin');await btn(panel,'搜索').click();
    const person=byCell(page,'gov-orgadmin');await btn(person,'选为负责人').click();
    const handed=await tx(page,'PUT',path+'/owner',()=>btn(panel,'确认变更').click()), owner=await read(ctx,path);
    await b.mark('P04-A03',ok(handed)&&owner.ownerUserId===i.orgadminUserId,{response:responseFact(handed),selected:i.orgadminUserId,ownerAfter:owner.ownerUserId});
    await row.getByText('治理验收 orgadmin',{exact:true}).or(row.getByText(i.orgadminUserId,{exact:true})).first().waitFor();
    const ownerCell=await row.locator('td').nth(3).innerText();
    await b.mark('P04-C02',owner.ownerUserId===i.orgadminUserId&&[i.orgadminUserId,'治理验收 orgadmin'].includes(ownerCell),
      {ownerId:owner.ownerUserId,ownerCell});
    await h.shot(page,'gov-project-owner');
    const duplicate=await createDirectory(admin,projectPath,projCode,'同码检查 '+salt);
    const matching=(await read(ctx,projectPath)).items.filter(x=>x.code===projCode);
    await b.mark('P04-S02',[409,422].includes(duplicate.status)&&matching.length===1&&matching[0].id===madeProject,
      {duplicate:responseFact(duplicate),matchingIds:matching.map(x=>x.id)});
    await visit(h,admin,'/projects','项目管理');await btn(byCell(page,projCode),'进入项目').click();
    await page.getByRole('heading',{name:'企业工作台'}).waitFor();
    await b.mark('P04-A04',new URL(page.url()).pathname==='/dashboard'&&await page.getByLabel('当前项目',{exact:true}).inputValue()===madeProject,
      {expected:madeProject,selected:await page.getByLabel('当前项目',{exact:true}).inputValue(),route:new URL(page.url()).pathname});
  });
  await b.section('project-release-disabled',['P04-S01'],async()=>{
    await visit(h,admin,'/projects','项目管理');const row=byCell(page,'GOV_INACTIVE');
    await row.waitFor();
    const env='/environments/'+i.disabledEnvironmentId+'/releases', path='/projects/'+i.disabledProjectId;
    const initial=await read(ctx,path), badge=await row.locator('.badge').innerText();
    if(initial.code!=='GOV_INACTIVE'||initial.status!=='Disabled'||badge!=='Disabled')return;
    const changeStatus=async status=>{
      const current=await read(ctx,path);
      return request(ctx,'PUT',path,{name:current.name,code:current.code,status},current.revision);
    };
    let before,after,preview,create,inactiveRead,restored;
    try{
      if(!ok(await changeStatus('Active')))return;
      before=await request(ctx,'GET',env);
      if(!ok(await changeStatus('Disabled')))return;
      inactiveRead=await request(ctx,'GET',env);
      preview=await request(ctx,'POST',env+'/preview',{baseConfigVersion:0,versionIds:[i.disabledVersionId]});
      create=await request(ctx,'POST',env,{baseConfigVersion:0,versionIds:[i.disabledVersionId],resourceRevisions:[]});
      if(!ok(await changeStatus('Active')))return;
      after=await request(ctx,'GET',env);
    }finally{
      if((await read(ctx,path)).status==='Active')restored=await changeStatus('Disabled');
    }
    await b.mark('P04-S01',preview.body?.code==='inactive_scope'&&create.body?.code==='inactive_scope'&&
      ok(before)&&ok(after)&&before.body.total===after.body.total&&ok(restored),
      {project:i.disabledProjectId,environment:i.disabledEnvironmentId,preview:responseFact(preview),create:responseFact(create),
        before:{status:before.status,total:before.body?.total},after:{status:after.status,total:after.body?.total},
        duringInactive:responseFact(inactiveRead),projectBadge:badge,returnedToDisabled:responseFact(restored)});
  });
  await b.section('project-admin-rights',['P04-P01'],async()=>{
    const org=await h.login('orgadmin','/projects');await visit(h,org,'/projects','项目管理');
    const yes=await createDirectory(org,projectPath,'GOV-ORG-'+salt,'本组织管理员 '+salt);
    const low=await h.login('viewer','/projects');await visit(h,low,'/projects','项目管理');
    const entry=btn(low.page,'＋ 新建'), denied=await request(low.ctx,'POST',projectPath,{code:'GOV-NO-'+salt,name:'受限项目',status:'Active'});
    await b.mark('P04-P01',ok(projectCreated)&&ok(yes)&&forbidden(denied)&&(!await shown(entry)||await entry.isDisabled()),
      {platform:responseFact(projectCreated),organizationAdministrator:responseFact(yes),viewer:responseFact(denied)});
  });
  await b.section('environment-table-and-runtime',['P05-C01','P05-C02','P05-C03','P05-C05','P05-S02'],async()=>{
    await visit(h,admin,'/environments','环境管理');
    const env=await read(ctx,'/environments/'+i.environmentId), row=byCell(page,env.code);await row.waitFor();
    const headers=await page.locator('main table th').allTextContents();
    const cells=await row.locator('td').allInnerTexts();
    await b.mark('P05-C01',[env.name,env.code,env.status].every(v=>cells.includes(v)),{environment:env.id,headers,cells:cells.slice(0,-1)});
    const productionColumn=headers.indexOf('生产环境');
    await scope(page,i,i.otherProjectId);
    const other=await read(ctx,'/environments/'+i.otherEnvironmentId), otherRow=byCell(page,other.code);await otherRow.waitFor();
    const nonProd=await otherRow.locator('td').nth(productionColumn).innerText();
    await b.mark('P05-C02',productionColumn>=0&&env.isProduction===true&&cells[productionColumn]==='是'&&other.isProduction===false&&nonProd==='否',
      {environment:i.environmentId,production:env.isProduction,rendered:cells[productionColumn],nonProduction:i.otherEnvironmentId,nonProdField:other.isProduction,nonProdRendered:nonProd});
    await scope(page,i);
    await btn(row,'查看当前快照').click();const panel=page.getByRole('region',{name:new RegExp(env.name+' · 当前快照')});
    await panel.locator('pre').waitFor();
    const snapshot=JSON.parse(await panel.locator('pre').innerText()), current=await read(ctx,'/environments/'+env.id+'/snapshots/current');
    const nodeData=await read(ctx,'/environments/'+env.id+'/gateway-nodes');
    await b.mark('P05-C05',snapshot.configVersion===current.snapshot.configVersion&&snapshot.environmentId===env.id&&
      nodeData.items.some(n=>n.currentConfigVersion===snapshot.configVersion),{snapshotVersion:snapshot.configVersion,environment:env.id,
      deploymentSequence:current.deploymentSequence,nodeApplied:nodeData.items.map(n=>n.currentConfigVersion)});
    await btn(panel,'关闭').click();const ed=await openEditor(page,env.code);
    const field=ed.getByLabel(/^审批模板 ID/), policy=await field.inputValue();
    await b.mark('P05-C03',idOK(policy)&&policy===env.releasePolicyId,{rendered:policy,backend:env.releasePolicyId});
    const active=(await read(ctx,'/environments/'+env.id+'/releases')).items.filter(r=>['WaitingApproval','Ready','Building','Publishing'].includes(r.state));
    await ed.getByLabel('状态').selectOption('Disabled');
    const disabled=await tx(page,'PUT','/environments/'+env.id,()=>btn(ed,'保存').click());
    const back=await read(ctx,'/environments/'+env.id);
    await b.mark('P05-S02',active.length?disabled.status===409&&disabled.body?.code==='release_in_progress'&&back.status==='Active':null,
      {activeReleaseIds:active.map(r=>r.id),inactiveRequest:responseFact(disabled),stateAfter:back.status});
    await h.shot(page,'gov-environment-active-release');
  });
  await b.section('environment-state-edits',['P05-A01','P05-A02','P05-S01'],async()=>{
    await visit(h,admin,'/environments','环境管理');
    envCreated=await createDirectory(admin,envPath,envCode,'环境 '+salt,true);madeEnv=envCreated.body?.id;
    if(!idOK(madeEnv))return;
    const path='/environments/'+madeEnv, initial=await read(ctx,path);
    let ed=await openEditor(page,envCode);
    await ed.getByLabel(/^环境名称/).fill('新名环境 '+salt);
    await ed.getByLabel(/^审批模板 ID/).fill(i.policyId);
    const change=await tx(page,'PUT',path,()=>btn(ed,'保存').click());
    const after=await read(ctx,path);
    await b.mark('P05-A01',ok(envCreated)&&ok(change)&&initial.code===envCode&&after.name==='新名环境 '+salt&&after.revision>initial.revision,
      {id:madeEnv,create:responseFact(envCreated),edit:responseFact(change),revisions:[initial.revision,after.revision]});
    ed=await openEditor(page,envCode);
    await ed.getByLabel(/^审批模板 ID/).fill(i.alternatePolicyId);
    const adjust=await tx(page,'PUT',path,()=>btn(ed,'保存').click());
    const adjusted=await read(ctx,path);
    await b.mark('P05-A02',ok(adjust)&&after.releasePolicyId===i.policyId&&adjusted.releasePolicyId===i.alternatePolicyId,
      {response:responseFact(adjust),before:after.releasePolicyId,after:adjusted.releasePolicyId});
    ed=await openEditor(page,envCode);
    await ed.getByLabel('生产环境',{exact:true}).check();
    const publish=await tx(page,'PUT',path,()=>btn(ed,'保存').click());
    const prod=await read(ctx,path);
    if(!ok(publish)||!prod.isProduction){await b.mark('P05-S01',null,{prepareProduction:responseFact(publish),isProduction:prod.isProduction});return;}
    ed=await openEditor(page,envCode);
    await ed.getByLabel(/^审批模板 ID/).fill(i.policyId);
    const nativeDialogs=[];
    const handler=async dialog=>{nativeDialogs.push(dialog.type());await dialog.dismiss();};
    page.on('dialog',handler);
    const observed=await Promise.all([page.waitForResponse(r=>r.request().method()==='PUT'&&new URL(r.url()).pathname===api+path,{timeout:2000}).catch(()=>null),btn(ed,'保存').click()]);
    page.off('dialog',handler);
    const final=await read(ctx,path), confirm=page.getByRole('alertdialog');
    const second=await shown(confirm)||nativeDialogs.length>0;
    let confirmStatus=null, cancelledPolicy=null;
    if(second){
      if(await shown(confirm))await btn(confirm,/取消|返回编辑/).first().click();
      cancelledPolicy=(await read(ctx,path)).releasePolicyId;
      if(nativeDialogs.length){
        page.once('dialog',dialog=>dialog.accept());
        confirmStatus=(await tx(page,'PUT',path,()=>btn(ed,'保存').click())).status;
      }else{
        await btn(ed,'保存').click();
        confirmStatus=(await tx(page,'PUT',path,()=>btn(page.getByRole('alertdialog'),/确认|提交/).last().click())).status;
      }
    }
    const approved=(await read(ctx,path)).releasePolicyId;
    await b.mark('P05-S01',second?cancelledPolicy===prod.releasePolicyId&&confirmStatus===200&&approved===i.policyId:
      observed[0]?.ok()&&final.releasePolicyId===i.policyId?false:null,
      {alreadyProduction:prod.isProduction,firstClickHttp:observed[0]?.status()??null,secondConfirmation:second,
        beforePolicy:prod.releasePolicyId,afterFirstClickPolicy:final.releasePolicyId,cancelledPolicy,confirmStatus,afterConfirmationPolicy:approved},
      second?undefined:'本次专属生产标记环境的审批模板在首次点击保存后即写入，未出现二次确认。');
  });
  await b.section('environment-role-witnesses',['P05-P01'],async()=>{
    const project=await h.login('projectadmin','/environments');await visit(h,project,'/environments','环境管理');
    const yes=await createDirectory(project,envPath,'GOV-PA-'+salt,'项目管理员环境 '+salt,true);
    const low=await h.login('viewer','/environments');await visit(h,low,'/environments','环境管理');
    const entry=btn(low.page,'＋ 新建'), denied=await request(low.ctx,'POST',envPath,{code:'GOV-NO-'+salt,name:'受限环境',status:'Active',isProduction:false,sortOrder:0,basePath:'/'});
    await b.mark('P05-P01',ok(envCreated)&&ok(yes)&&forbidden(denied)&&(!await shown(entry)||await entry.isDisabled()),
      {platform:responseFact(envCreated),projectAdmin:responseFact(yes),viewer:responseFact(denied)});
  });
}
