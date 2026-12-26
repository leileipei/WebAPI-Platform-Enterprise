import {randomBytes} from 'node:crypto';
import {api, btn, go, request, read, signin, tx, ok, forbidden, shown, idOK, bodyHash, responseFact} from './remaining-governance-browser.mjs';

export async function identity(h,b) {
  const info=h.info, anon=async (route='/login')=>{
    const entry=await h.anonymous();
    await go(entry.page,h.base,route);
    return entry;
  };
  const getPublic = (ctx,org) => read(ctx,'/auth/sso/providers' + (org ? '?organizationId='+org : ''));
  await b.section('anonymous-local-session',['P01-C01','P01-P01','P01-A01','P01-S01','P01-P02'],async()=>{
    const {ctx,page}=await anon('/login?returnPath=/dashboard');
    const user=page.getByRole('textbox',{name:'用户名',exact:true}), pw=page.getByLabel('密码',{exact:true});
    await user.waitFor();
    const session=await request(ctx,'GET','/auth/me'), providers=await getPublic(ctx);
    const fields={userVisible:await user.isVisible(),type:await pw.getAttribute('type')};
    await b.mark('P01-C01',fields.userVisible&&fields.type==='password',fields);
    await b.mark('P01-P01',forbidden(session)&&await btn(page,'登录').isVisible()&&Array.isArray(providers),
      {me:responseFact(session),providersStatus:200,providerCount:providers.length});
    await h.shot(page,'gov-login-anonymous');
    const login=await signin(page,h.account('limited'));
    await page.getByLabel('当前项目',{exact:true}).locator('option[value="'+info.otherProjectId+'"]').waitFor({state:'attached'});
    const project=page.getByLabel('当前项目',{exact:true});
    const selected=await project.inputValue(), values=await project.locator('option').evaluateAll(rows=>rows.map(r=>r.value));
    const sessionInfo=await read(ctx,'/auth/me');
    await b.mark('P01-P02',selected===info.otherProjectId&&!values.includes(info.projectId),
      {selected,options:values,allowed:info.otherProjectId,excluded:info.projectId});
    await page.reload();
    await page.getByRole('heading',{name:'企业工作台'}).waitFor();
    const after=await read(ctx,'/auth/me');
    const facts={postStatus:login.status,userId:after.id,retained:after.id===sessionInfo.id,route:new URL(page.url()).pathname};
    await b.mark('P01-A01',ok(login)&&facts.retained&&idOK(after.id),facts);
    await b.mark('P01-S01',facts.retained&&facts.route==='/dashboard'&&after.username===h.account('limited').username,facts);
    await h.shot(page,'gov-login-dashboard');
    await ctx.close();
  });
  await b.section('password-incorrect-and-known-account-limit',['P01-S02','P01-C04','P01-S03'],async()=>{
    const {ctx,page}=await anon();
    const account=h.account('badlogin');
    const response=await signin(page,account,account.password+'!');
    const alert=page.getByRole('alert').first();
    await alert.waitFor();
    const first=await alert.innerText();
    const noSession=await request(ctx,'GET','/auth/me');
    await b.mark('P01-S02',response.status===401&&forbidden(noSession)&&!!first,
      {login:responseFact(response),me:noSession.status,message:first});
    let limited, attempts=1;
    // Exactly one owned account and one deliberately incorrect value. Stop at
    // the actual budget response or the configured ten-attempt default.
    for (;attempts<11;attempts++) {
      limited=await signin(page,account,account.password+'!');
      if(limited.status===429)break;
    }
    const final=await signin(page,account);
    await alert.waitFor();
    const lockText=await alert.innerText();
    if(final.status===429)await h.shot(page,'gov-login-protection');
    const counts=/(已错|失败次数|剩余|[0-9]+\s*次)/.test(first);
    await b.mark('P01-C04',!!counts&&limited?.status===429,
      {firstMessage:first,afterBudget:lockText,limitedStatus:limited?.status,firstMessageHasCount:counts},
      counts?'已观察到错误次数与达到上限后的提示。':'首次密码错误未显示已错或剩余次数；另外记录了达到限额后的提示。');
    const boundary=await anon('/login?returnPath=/dashboard'), separate=h.account('lockboundary'), firstFive=[];
    for(let n=0;n<5;n++)firstFive.push((await signin(boundary.page,separate,separate.password+'!')).status);
    const afterFive=await signin(boundary.page,separate);
    await b.mark('P01-S03',null,{correctPasswordStatusAtBudget:final.status,windowOnly:final.body?.code==='login_rate_limited',
      message:lockText,boundedInvalidSubmissions:attempts+1,firstFiveFailuresOnSeparateOwnedAccount:firstFive,
      correctPasswordImmediatelyAfterFive:responseFact(afterFive),prototypeMemberSha256:'83350a80797f22a4da17e52e72b7165bab9c0f82ff312a38587499e80b2b2e59'},
      '已分别检查第五次错误和服务端账号预算上限。V1.4 演示提示重置演示，Word 未指定实际管理员解锁和时限，待确认真实账户锁定验收规则。');
    await boundary.ctx.close();
    await ctx.close();
  });
  await b.section('first-password-change',['P01-C03','P01-S05','P01-A03'],async()=>{
    const {ctx,page}=await anon('/dashboard');
    const account=h.account('first'), next='Gc8!'+randomBytes(22).toString('base64url');
    const logged=await signin(page,account);
    const heading=page.getByRole('heading',{name:'首次登录 · 修改密码'});
    await heading.waitFor();
    const restricted=await request(ctx,'GET','/users');
    await b.mark('P01-C03',ok(logged)&&logged.body?.mustChangePassword&&forbidden(restricted),
      {login:logged.status,mustChange:logged.body?.mustChangePassword,protectedRead:responseFact(restricted)});
    await go(page,h.base,'/projects');
    await heading.waitFor();
    await b.mark('P01-S05',await heading.isVisible()&&await page.getByLabel('当前密码').isVisible(),
      {deepLink:'/projects',heading:await heading.innerText(),forcedForm:true});
    await h.shot(page,'gov-first-login');
    await page.getByLabel('当前密码').fill(account.password);
    await page.locator('input[autocomplete="new-password"]').nth(0).fill(next);
    await page.locator('input[autocomplete="new-password"]').nth(1).fill(next);
    const changed=await tx(page,'POST','/auth/change-password',()=>btn(page,'确认修改并继续').click());
    const tree=await request(ctx,'GET','/scope-tree');
    const again=await anon('/dashboard'), relog=await signin(again.page,account,next);
    await b.mark('P01-A03',ok(changed)&&changed.body?.mustChangePassword===false&&ok(tree)&&ok(relog),
      {change:responseFact(changed),mustChange:changed.body?.mustChangePassword,scopeTree:tree.status,newLogin:relog.status});
    await Promise.all([ctx.close(),again.ctx.close()]);
  });

  const base='/settings/sso/providers', working='治理验收 HTTP OIDC', edited='治理验收已更新 OIDC';
  const admin=await h.login('platform','/settings/sso'), {ctx,page}=admin;
  await page.getByRole('heading',{name:/SSO 身份源/}).waitFor();
  let provider, testResult, on, enabledId, protectedLocal=false;
  await b.section('sso-provider-create-edit-connect',['P39-C01','P39-C02','P39-C03','P39-C04','P39-A01','P39-A02','P39-A03','P39-S01'],async()=>{
    const before=await read(ctx,base), dormant=before.items.find(r=>r.id===info.dormantProviderId);
    await page.getByRole('button',{name:dormant.name,exact:true}).waitFor();
    const line=page.getByRole('row').filter({has:btn(page,dormant.name)});
    await b.mark('P39-C01',(await line.innerText()).includes(dormant.issuer)&&(await line.innerText()).includes('已启用'),
      {row:dormant.id,issuer:dormant.issuer,enabled:dormant.enabled,organizationId:dormant.organizationId,text:await line.innerText()});
    await btn(page,'新增身份源').click();
    const dialog=page.getByRole('dialog');
    await dialog.getByLabel(/^显示名称/).fill(working);
    await dialog.getByLabel(/^所属范围/).selectOption(info.organizationId);
    await dialog.getByLabel(/^Issuer/).fill(info.idpIssuer);
    await dialog.getByLabel(/^Client ID/).fill('governance-console');
    await dialog.getByLabel(/^Client Secret 引用/).fill('file://sso/governance');
    const saved=await tx(page,'POST',base,()=>btn(dialog,'保存配置').click());
    provider=saved.body;
    await b.mark('P39-A01',ok(saved)&&idOK(provider?.id)&&provider.enabled===false&&provider.organizationId===info.organizationId,
      {response:responseFact(saved),id:provider?.id,organizationId:provider?.organizationId,enabled:provider?.enabled});
    if(!idOK(provider?.id))return;
    const path=base+'/'+provider.id, live=await read(ctx,path);
    await b.mark('P39-C02',(await dialog.getByLabel(/^Issuer/).inputValue())===live.issuer&&
      (await dialog.getByLabel(/^Client ID/).inputValue())===live.clientId&&
      (await dialog.getByLabel(/^Scopes/).inputValue()).split(' ').join(' ')===live.scopes.join(' '),
      {issuer:live.issuer,client:live.clientId,scopeNames:live.scopes,referenceOnly:live.secretRef==='file://sso/governance'});
    await dialog.getByLabel(/^显示名称/).fill(edited);
    await dialog.getByLabel('Display Name Claim').fill('preferred_username');
    await dialog.getByLabel('Email Claim').fill('email');
    const updated=await tx(page,'PUT',path,()=>btn(dialog,'保存配置').click());
    const loaded=await read(ctx,path);
    await b.mark('P39-A02',ok(updated)&&loaded.name===edited&&loaded.revision>live.revision,
      {response:responseFact(updated),beforeRevision:live.revision,afterRevision:loaded.revision,name:loaded.name});
    await btn(dialog,'关闭').click();
    await btn(page,edited).click();
    await dialog.getByLabel('Display Name Claim').waitFor();
    await b.mark('P39-C03',loaded.claimMapping.displayName==='preferred_username'&&loaded.claimMapping.email==='email'&&
      await dialog.getByLabel('Display Name Claim').inputValue()==='preferred_username'&&await dialog.getByLabel('Email Claim').inputValue()==='email',
      {mapping:loaded.claimMapping,reopened:true});
    const tested=await tx(page,'POST',path+'/test',()=>btn(dialog,'测试连接').click());
    testResult=(await read(ctx,path)).lastTest;
    await dialog.locator('.sso-tests li').first().waitFor();
    const stages=testResult?.stages?.map(s=>({code:s.code,passed:s.passed}))??[];
    const good=stages.some(s=>s.code==='discovery'&&s.passed)&&stages.some(s=>s.code==='pkce'&&s.passed);
    await b.mark('P39-C04',good&&await dialog.locator('.sso-tests li').count()===stages.length,
      {status:testResult?.status,stages,rendered:await dialog.locator('.sso-tests li').count()});
    await b.mark('P39-A03',ok(tested)&&testResult?.status==='Passed'&&testResult.providerRevision===loaded.revision&&good,
      {response:responseFact(tested),testedAt:testResult.testedAt,testedRevision:testResult.providerRevision,stages});
    const exported=await request(ctx,'GET','/audit-logs/export?resourceId='+provider.id);
    const dump=[await dialog.innerText(),await dialog.getByLabel(/^Client Secret 引用/).inputValue(),JSON.stringify(loaded),exported.bytes.toString()].join('\n');
    const secretPresent=(dump.match(/[A-Za-z0-9_-]{43}/g)??[]).some(s=>bodyHash(s)===info.idpSecretSha256);
    await b.mark('P39-S01',!secretPresent&&loaded.secretRef==='file://sso/governance'&&ok(exported),
      {knownSecretPresent:secretPresent,referenceOnly:true,checkedSurfaces:['dialog','detail','filteredAuditCsv'],exportStatus:exported.status});
    await h.shot(page,'gov-sso-connection');
  });
  await b.section('sso-enabled-organization-and-login',['P01-C02','P01-A02','P39-A04','P39-S02'],async()=>{
    if(!provider?.id||testResult?.status!=='Passed')return;
    const dialog=page.getByRole('dialog'), resource=base+'/'+provider.id;
    await btn(dialog,'启用身份源').click();
    on=await tx(page,'POST',resource+'/enable',()=>btn(dialog,'确认启用').click());
    enabledId=(await read(ctx,resource)).enabled?provider.id:null;
    const primary=await anon('/login?organizationId='+info.organizationId), other=await anon('/login?organizationId='+info.secondOrganizationId);
    await btn(primary.page,new RegExp(edited)).waitFor();
    await btn(other.page,/隔离不可用身份源/).waitFor();
    const a=(await getPublic(primary.ctx,info.organizationId)).map(r=>r.id);
    const o=(await getPublic(other.ctx,info.secondOrganizationId)).map(r=>r.id);
    await b.mark('P01-C02',a.includes(provider.id)&&!o.includes(provider.id)&&o.includes(info.dormantProviderId)&&!a.includes(info.dormantProviderId)
      &&!await shown(btn(other.page,new RegExp(edited)))&&!await shown(btn(primary.page,/隔离不可用身份源/)),
      {primaryOrganization:info.organizationId,otherOrganization:info.secondOrganizationId,primaryProviders:a,otherProviders:o});
    const start=primary.page.waitForResponse(r=>new URL(r.url()).pathname===api+'/auth/sso/'+provider.id+'/start');
    await btn(primary.page,new RegExp(edited)).click();
    const startResponse=await start;
    await primary.page.locator('#kc-form-login').waitFor();
    const idpAddress=new URL(primary.page.url());
    const reached=idpAddress.origin===info.idpOrigin&&await primary.page.locator('#username').isVisible();
    await h.shot(primary.page,'gov-local-keycloak');
    const protocol={};
    try {
      const local=await request(ctx,'POST','/users/sso',{username:'gov-fed-'+provider.id.slice(0,8),displayName:'隔离企业登录账号',
        email:null,providerId:provider.id,subject:info.idpSubject});
      protocol.provisioned=local.status;
      if(idOK(local.body?.id)){
        const userPath='/users/'+local.body.id, before=await read(ctx,userPath);
        const role=await request(ctx,'PUT',userPath+'/roles',{roleIds:[info.viewerRoleId]},before.revision);
        const reread=await read(ctx,userPath);
        const assigned=await request(ctx,'PUT',userPath+'/scopes',{scopes:[{scope:{organizationId:info.organizationId,projectId:info.projectId},
          accessMode:'read'}]},reread.revision);
        protocol.role=role.status;protocol.scope=assigned.status;
        if(ok(role)&&ok(assigned)){
          const idp=h.account('idp');
          await primary.page.locator('#username').fill(idp.username);
          await primary.page.locator('#password').fill(idp.password);
          await primary.page.locator('#kc-login').click();
          await primary.page.waitForURL(url=>url.origin===h.base&&!url.pathname.startsWith('/auth/'),{timeout:12000});
          const actual=await request(primary.ctx,'GET','/auth/me');
          protocol.platformMe=actual.status;protocol.authSource=actual.body?.authSource;
          protocol.matchedBoundUser=actual.body?.id===local.body.id;
          if(protocol.matchedBoundUser)await h.shot(primary.page,'gov-sso-login-complete');
        }
      }
    }catch(e){protocol.verificationInterrupted=e.name;}
    await b.mark('P01-A02',[302,303].includes(startResponse.status())&&reached,
      {startStatus:startResponse.status(),idpOrigin:idpAddress.origin,idpPath:idpAddress.pathname,loginForm:reached,fullExchange:protocol});
    await Promise.all([primary.ctx.close(),other.ctx.close()]);
    const guardPage=await anon('/users');
    const authenticated=await signin(guardPage.page,h.account('platform'));
    const item=guardPage.page.getByRole('row').filter({has:guardPage.page.getByRole('cell',{name:'gov-platform',exact:true})});
    await btn(item,'编辑').click();
    const editor=guardPage.page.getByRole('dialog');
    await editor.getByLabel('状态').selectOption('Disabled');
    const refused=await tx(guardPage.page,'PUT','/users/'+info.platformUserId,()=>btn(editor,'保存').click());
    const current=await read(ctx,'/users/'+info.platformUserId);
    const guard={response:responseFact(refused),retainedStatus:current.status,localLogin:authenticated.status,enabledProvider:enabledId};
    h.govGuard=guard;
    // Obtain a new session after the denial as a separate recovery witness.
    const fresh=await anon('/dashboard');
    const recovery=await signin(fresh.page,h.account('platform'));
    protectedLocal=ok(recovery)&&['last_platform_admin','last_local_admin','last_local_administrator'].includes(refused.body?.code);
    await b.mark('P39-S02',protectedLocal&&current.status==='Active'&&enabledId===provider.id,{...guard,freshLocalLogin:recovery.status});
    await Promise.all([guardPage.ctx.close(),fresh.ctx.close()]);
    await btn(dialog,'停用身份源').click();
    const disabled=await tx(page,'POST',resource+'/disable',()=>btn(dialog,'确认停用').click());
    const gone=await anon('/login?organizationId='+info.organizationId);
    const final=await getPublic(gone.ctx,info.organizationId);
    await gone.page.waitForFunction(()=>!document.querySelector('.sso-login-options [role=status]'));
    await b.mark('P39-A04',ok(on)&&ok(disabled)&&!final.some(p=>p.id===provider.id)&&!await shown(btn(gone.page,new RegExp(edited))),
      {enable:responseFact(on),disable:responseFact(disabled),visibleAfterEnable:true,publicIdsAfterDisable:final.map(p=>p.id)});
    await gone.ctx.close();
  });
  await b.section('sso-error',['P01-S04'],async()=>{
    const {ctx:other,page:login}=await anon('/login?organizationId='+info.secondOrganizationId);
    const started=login.waitForResponse(r=>new URL(r.url()).pathname===api+'/auth/sso/'+info.dormantProviderId+'/start');
    await btn(login,/隔离不可用身份源/).click();
    const reply=await started;
    const problem=await reply.json().catch(()=>null);
    const alert=login.getByRole('alert').first();
    const hasAlert=await alert.waitFor({timeout:5500}).then(()=>true).catch(()=>false);
    const text=hasAlert?await alert.innerText():'';
    const local=await shown(btn(login,'登录'))&&await btn(login,'登录').isEnabled();
    const displayed=await login.locator('body').innerText(), finalPath=new URL(login.url()).pathname;
    const embeddedProblem=!!problem?.code&&displayed.includes(problem.code);
    await b.mark('P01-S04',/企业.*(不可用|未完成)/.test(text)&&local,
      {startStatus:reply.status(),finalPath,visibleError:hasAlert,errorText:text,localLoginAvailable:local,
        contentType:reply.headers()['content-type'],problemCode:problem?.code,problemVisibleInBody:embeddedProblem},
      !local&&embeddedProblem?'受控身份源不可用时，按钮打开 API 的原始错误响应；当前页面没有企业登录错误界面和本地登录表单。':undefined);
    await h.shot(login,'gov-sso-unavailable');
    await other.close();
  });
  await b.section('sso-rights',['P39-P01'],async()=>{
    const low=await h.login('viewer','/settings/sso'), denied=await request(low.ctx,'GET',base);
    const write=await request(low.ctx,'POST',base,{organizationId:null,name:'guarded',issuer:info.idpIssuer,clientId:'guarded',
      secretRef:'file://sso/governance',scopes:['openid'],claimMapping:{displayName:'name',email:'email'}});
    const entry=btn(low.page,'新增身份源'), unavailable=!await shown(entry)||await entry.isDisabled();
    await b.mark('P39-P01',idOK(provider?.id)&&forbidden(denied)&&forbidden(write)&&unavailable,
      {allowedId:provider?.id,viewerRead:responseFact(denied),viewerWrite:responseFact(write),unavailable});
  });
}
