import {randomBytes,randomUUID} from 'node:crypto';
import {btn,byCell,go,scope,read,request,tx,ok,forbidden,idOK,shown,signin,responseFact} from './remaining-governance-browser.mjs';
import {auditSettings} from './remaining-governance-audit-settings.mjs';
import {openEditor} from './remaining-governance-directories.mjs';

export async function administration(h,b) {
  const i=h.info, admin=await h.login('platform','/users'), {page,ctx}=admin, salt=randomUUID().slice(0,8);
  const temp='Gh8!'+randomBytes(24).toString('base64url'), username='gov-created-'+salt;
  let created,initial='Gb9!'+randomBytes(24).toString('base64url');
  const atUsers=async()=>{await go(page,h.base,'/users','用户管理');await byCell(page,'gov-platform').waitFor();};
  await b.section('user-directory-and-creation',['P34-C01','P34-C02','P34-C03','P34-C04','P34-A01'],async()=>{
    await atUsers();const list=(await read(ctx,'/users')).items;
    const local=list.find(u=>u.id===i.viewerUserId), sso=list.find(u=>u.id===i.ssoUserId), row=byCell(page,local.username);
    const values=await row.locator('td').allInnerTexts(), ext=await byCell(page,sso.username).locator('td').allInnerTexts();
    const headers=await page.locator('main table').first().locator('th').allInnerTexts();
    await b.mark('P34-C01',[local.username,local.displayName].every(v=>values.includes(v))&&ext.includes(sso.username),
      {headers,localId:local.id,ssoId:sso.id,localRow:values.slice(0,-1),ssoRow:ext.slice(0,-1)});
    const catalog=await read(ctx,'/roles'), expected=local.roleIds.map(id=>catalog.find(r=>r.id===id)?.name??id);
    await b.mark('P34-C02',expected.length>0&&expected.every(name=>values[headers.indexOf('角色')].includes(name)),
      {expectedRoles:expected,shown:values[headers.indexOf('角色')]});
    const rules=await read(ctx,'/users/'+local.id+'/scopes'), writable=rules.filter(r=>r.accessMode==='read_write').length;
    await b.mark('P34-C03',values[headers.indexOf('数据范围')]===rules.length+' 条 · 可写 '+writable,
      {rules:rules.length,writable,shown:values[headers.indexOf('数据范围')]});
    await b.mark('P34-C04',values[headers.indexOf('认证来源')]==='local'&&ext[headers.indexOf('认证来源')]==='sso',
      {local:values[headers.indexOf('认证来源')],sso:ext[headers.indexOf('认证来源')]});
    await h.shot(page,'gov-user-directory');
    const ed=await openEditor(page);await ed.getByLabel(/^用户名/).fill(username);
    await ed.getByLabel(/^显示名称/).fill('新增本地账号 '+salt);await ed.getByLabel(/^初始密码/).fill(initial);
    const save=await tx(page,'POST','/users',()=>btn(ed,'保存').click());
    if(!idOK(save.body?.id))return;
    created=await read(ctx,'/users/'+save.body.id);
    await b.mark('P34-A01',ok(save)&&created.username===username&&created.mustChangePassword,
      {response:responseFact(save),id:created.id,username:created.username,mustChangePassword:created.mustChangePassword});
  });
  await b.section('user-roles-reset-disabled',['P34-A04','P34-A03','P34-A02','P34-C05'],async()=>{
    if(!created)return;
    await atUsers();const path='/users/'+created.id,row=byCell(page,username);
    await btn(row,'分配角色').click();
    let editor=page.getByRole('dialog');
    const choice=editor.getByRole('checkbox',{name:/Viewer/});await choice.check();
    const assigned=await tx(page,'PUT',path+'/roles',()=>btn(editor,'保存').click());
    const after=await read(ctx,path);
    await b.mark('P34-A04',ok(assigned)&&after.roleIds.includes(i.viewerRoleId),{response:responseFact(assigned),roleIds:after.roleIds,expected:i.viewerRoleId});
    const old=await h.anonymous();await go(old.page,h.base,'/login');
    const logged=await signin(old.page,{username,password:initial});
    await btn(row,'重置密码').click();editor=page.getByRole('dialog');
    await editor.getByLabel(/^临时密码/).fill(temp);await editor.getByLabel(/^再次输入临时密码/).fill(temp);
    const reset=await tx(page,'POST',path+'/password-reset',()=>btn(editor,'保存').click());
    const oldSession=await request(old.ctx,'GET','/auth/me');
    const current=await h.anonymous();await go(current.page,h.base,'/login');const admitted=await signin(current.page,{username,password:temp});
    await current.page.getByRole('heading',{name:'首次登录 · 修改密码'}).waitFor();
    await b.mark('P34-A03',ok(logged)&&ok(reset)&&forbidden(oldSession)&&ok(admitted)&&admitted.body?.mustChangePassword===true,
      {reset:responseFact(reset),oldSession:responseFact(oldSession),temporaryLogin:admitted.status,mustChangePassword:admitted.body?.mustChangePassword});
    h.govPasswordAudit={id:created.id,secret:temp};
    await old.ctx.close();await current.ctx.close();
    editor=await openEditor(page,username);await editor.getByLabel('状态').selectOption('Disabled');
    const disabled=await tx(page,'PUT',path,()=>btn(editor,'保存').click()), fresh=await read(ctx,path);
    const retry=await h.anonymous();await go(retry.page,h.base,'/login');const denial=await signin(retry.page,{username,password:temp});
    await b.mark('P34-A02',ok(disabled)&&fresh.status==='Disabled'&&forbidden(denial),
      {disable:responseFact(disabled),state:fresh.status,correctPasswordLogin:responseFact(denial)});
    await row.locator('.badge').filter({hasText:'Disabled'}).waitFor();
    const active=await byCell(page,'gov-viewer').locator('.badge').innerText(), inactive=await row.locator('.badge').innerText();
    await b.mark('P34-C05',active==='Active'&&inactive===fresh.status,{activeRow:active,disabledRow:inactive});
    await retry.ctx.close();
  });
  await b.section('user-platform-and-federated-guards',['P34-S01','P34-S02','P34-P01'],async()=>{
    await atUsers();
    let guard=h.govGuard;
    if(!guard){
      const ed=await openEditor(page,'gov-platform');await ed.getByLabel('状态').selectOption('Disabled');
      const res=await tx(page,'PUT','/users/'+i.platformUserId,()=>btn(ed,'保存').click());
      guard={response:responseFact(res),retainedStatus:(await read(ctx,'/users/'+i.platformUserId)).status};
      await atUsers();
    }
    await b.mark('P34-S01',guard.response.status===409&&guard.response.code==='last_platform_admin'&&guard.retainedStatus==='Active',guard);
    const ssoRow=byCell(page,'gov-sso');await ssoRow.waitFor();
    const target=await read(ctx,'/users/'+i.ssoUserId);
    const attempted=await request(ctx,'POST','/users/'+i.ssoUserId+'/password-reset',{temporaryPassword:temp},target.revision);
    const noReset=!await shown(btn(ssoRow,'重置密码'));
    await b.mark('P34-S02',noReset&&target.authSource==='sso'&&attempted.status===409&&attempted.body?.code==='local_password_reset_unavailable',
      {source:target.authSource,noReset,response:responseFact(attempted)});
    const low=await h.login('viewer','/users'), lowRead=await request(low.ctx,'GET','/users');
    const lowWrite=await request(low.ctx,'POST','/users',{username:'gov-perm-'+salt,displayName:'受限创建',password:temp});
    const entry=btn(low.page,'＋ 新建');
    await b.mark('P34-P01',!!created&&forbidden(lowRead)&&forbidden(lowWrite)&&(!await shown(entry)||await entry.isDisabled()),
      {platformCreate:created?.id,viewerRead:responseFact(lowRead),viewerWrite:responseFact(lowWrite),entryEnabled:await shown(entry)&&await entry.isEnabled()});
  });
  await b.section('permission-matrix',['P36-C01','P36-C02','P36-C03','P36-S01','P36-A01','P36-A02','P36-P01'],async()=>{
    const directory='/roles?organizationId='+i.organizationId;
    await go(page,h.base,'/roles','角色管理');
    await page.getByRole('combobox',{name:'角色管理范围'}).selectOption(i.organizationId);
    const row=byCell(page,'GOV_MATRIX');await btn(row,'配置权限').click();
    let ed=page.getByRole('dialog'), matrix=ed.getByRole('table',{name:'权限模块与功能矩阵'});
    await matrix.waitFor();
    const before=(await read(ctx,directory)).find(r=>r.id===i.matrixRoleId), grants=[...before.permissions].sort();
    const selected=await matrix.locator('input:checked').evaluateAll(els=>els.map(e=>e.getAttribute('aria-label').split(' · ').at(-1)).sort());
    const groups=await matrix.locator('th[scope=row]').allInnerTexts();
    await b.mark('P36-C01',selected.join()===grants.join()&&matrix&&await matrix.getByRole('checkbox').count()>grants.length,
      {role:i.matrixRoleId,initialGrants:grants,selected,choices:await matrix.getByRole('checkbox').count()});
    await b.mark('P36-C02',groups.length>3&&groups.some(x=>/api/i.test(x))&&groups.some(x=>/release/i.test(x)),{groups});
    const hint=matrix.getByRole('checkbox',{name:/ · api\.version\.read$/}).locator('xpath=parent::label');
    const target=matrix.getByRole('checkbox',{name:/ · api\.read$/});
    const beforeHint=await hint.innerText();
    const danger=matrix.getByRole('checkbox',{name:/ · release\.publish$/}).locator('xpath=parent::label');
    const dangerText=await danger.innerText();
    await b.mark('P36-S01',dangerText.includes('敏感操作')&&dangerText.includes('目标环境'),{permission:'release.publish',visibleGuidance:dangerText});
    await target.check();const selectedHint=await hint.innerText();await target.uncheck();const reversed=await hint.innerText();await target.check();
    const unsaved=(await read(ctx,directory)).find(r=>r.id===i.matrixRoleId);
    const changed=await matrix.locator('input:checked').evaluateAll(xs=>xs.map(e=>e.getAttribute('aria-label').split(' · ').at(-1)).sort());
    await b.mark('P36-C03',beforeHint.includes('api.read（本角色未选）')&&selectedHint.includes('api.read（本角色已选）')&&beforeHint===reversed,
      {before:beforeHint,after:selectedHint,cancelRestored:reversed===beforeHint});
    await b.mark('P36-A01',!grants.includes('api.read')&&changed.join()===[...grants,'api.read'].sort().join()&&
      unsaved.revision===before.revision&&!unsaved.permissions.includes('api.read'),{initial:grants,checked:changed,unchangedServerRevision:unsaved.revision});
    await h.shot(page,'gov-permission-matrix');
    const saved=await tx(page,'PUT','/roles/'+i.matrixRoleId+'/permissions',()=>btn(ed,'保存').click());
    const fresh=(await read(ctx,directory)).find(r=>r.id===i.matrixRoleId);
    await btn(row,'配置权限').click();ed=page.getByRole('dialog');const reopened=await ed.getByRole('checkbox',{name:/ · api\.read$/}).isChecked();
    await b.mark('P36-A02',ok(saved)&&reopened&&[...fresh.permissions].sort().join()===changed.join(),
      {response:responseFact(saved),newRevision:fresh.revision,persisted:[...fresh.permissions].sort(),reopened});
    await btn(ed,'关闭').click();
    const low=await h.login('viewer','/roles');
    const lowRead=await request(low.ctx,'GET',directory), denied=await request(low.ctx,'PUT','/roles/'+i.matrixRoleId+'/permissions',{permissions:fresh.permissions},fresh.revision);
    const noControls=!await shown(btn(low.page,'配置权限'));
    await b.mark('P36-P01',ok(saved)&&forbidden(lowRead)&&forbidden(denied)&&noControls,
      {allowed:responseFact(saved),viewerRead:responseFact(lowRead),viewerWrite:responseFact(denied),noControls});
  });
  await b.section('scope-matrix',['P37-C01','P37-C02','P37-C03','P37-A01','P37-S01','P37-P01'],async()=>{
    await go(page,h.base,'/scopes','数据权限');await scope(page,i);
    const path='/users/'+i.scopeuserUserId+'/scopes', row=byCell(page,'gov-scopeuser');
    const open=async()=>{await btn(row,'配置 Scope').click();const ed=page.getByRole('dialog');await btn(ed,'＋ 添加范围').waitFor();return ed;};
    const submit=async ed=>{await btn(ed,'检查变更并保存').click();return tx(page,'PUT',path,()=>btn(ed.getByRole('alertdialog'),/确认保存|确认撤销全部范围/).click());};
    let ed=await open();await btn(ed,'＋ 添加范围').click();
    const fields=['范围层级','组织','项目','环境','访问方式'];
    const matrix=await Promise.all(fields.map(f=>ed.getByLabel('规则 1'+f,{exact:true}).isVisible()));
    const initial=await read(ctx,path);
    await b.mark('P37-C01',matrix.every(Boolean)&&initial.length===0,{fields,allVisible:matrix.every(Boolean),initial:initial.length});
    await ed.getByLabel('规则 1范围层级').selectOption('environment');
    await ed.getByLabel('规则 1组织').selectOption(i.organizationId);
    await ed.getByLabel('规则 1项目').selectOption(i.projectId);
    await ed.getByLabel('规则 1环境').selectOption(i.environmentId);
    await ed.getByLabel('规则 1访问方式').selectOption('read');
    await h.shot(page,'gov-scope-rules');
    const added=await submit(ed), first=await read(ctx,path), grant=first.find(s=>s.scope?.environmentId===i.environmentId);
    await b.mark('P37-C02',ok(added)&&grant?.scope.organizationId===i.organizationId&&grant.scope.projectId===i.projectId,
      {response:responseFact(added),saved:grant?.scope,count:first.length});
    ed=await open();await ed.getByLabel('规则 1访问方式').selectOption('read_write');const changed=await submit(ed);
    const write=await read(ctx,path);
    await b.mark('P37-C03',ok(changed)&&grant?.accessMode==='read'&&write[0]?.accessMode==='read_write',
      {firstMode:grant?.accessMode,secondMode:write[0]?.accessMode,response:responseFact(changed)});
    const witness=await h.login('scopeuser','/environments');
    const yes=await request(witness.ctx,'GET','/environments/'+i.environmentId),
      other=await request(witness.ctx,'GET','/environments/'+i.otherEnvironmentId);
    const before=await read(ctx,'/environments/'+i.environmentId);
    const denied=await request(witness.ctx,'PUT','/environments/'+i.environmentId,
      {code:before.code,name:before.name,isProduction:before.isProduction,status:before.status,releasePolicyId:before.releasePolicyId,sortOrder:before.sortOrder},before.revision);
    const after=await read(ctx,'/environments/'+i.environmentId);
    await b.mark('P37-S01',ok(yes)&&forbidden(other)&&forbidden(denied)&&before.revision===after.revision,
      {actor:i.scopeuserUserId,within:responseFact(yes),outside:responseFact(other),withoutWritePermission:responseFact(denied),revisionUnchanged:before.revision===after.revision});
    ed=await open();await ed.getByLabel('移除规则 1').click();const removed=await submit(ed), end=await read(ctx,path);
    await b.mark('P37-A01',ok(added)&&ok(removed)&&first.length===1&&end.length===0,
      {grant:responseFact(added),remove:responseFact(removed),countAfterAdd:first.length,countAfterRemove:end.length});
    const low=await h.login('viewer','/scopes'), forbiddenRead=await request(low.ctx,'GET',path), user=await read(ctx,'/users/'+i.scopeuserUserId);
    const forbiddenSave=await request(low.ctx,'PUT',path,{scopes:[]},user.revision);
    await b.mark('P37-P01',ok(added)&&forbidden(forbiddenRead)&&forbidden(forbiddenSave)&&
      (!await shown(btn(low.page,'配置 Scope'))||await btn(low.page,'配置 Scope').first().isDisabled()),
      {admin:responseFact(added),viewerRead:responseFact(forbiddenRead),viewerWrite:responseFact(forbiddenSave)});
  });
  await auditSettings(h,b,admin);
}
