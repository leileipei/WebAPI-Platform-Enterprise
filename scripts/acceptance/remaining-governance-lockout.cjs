const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {createRequire} = require('node:module');
const {setTimeout: delay} = require('node:timers/promises');

async function main() {
  const {assertFixtureBinding,assertServedIdentity,claimEvidenceDirectory}=await import('./project-counts-guards.mjs');
  const [fixtureDir,dest,expectedRevision,nativeDir,rule='awaiting-decision']=process.argv.slice(2);
  assert.match(expectedRevision,/^[0-9a-f]{40}$/);assert.ok(['awaiting-decision','configured-window'].includes(rule));
  const json=async file=>JSON.parse(await fs.readFile(file,'utf8'));
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
  const fixture=await json(path.join(fixtureDir,'fixture.json')), info=await json(path.join(fixtureDir,'context.json'));
  const accounts=await json(path.join(fixtureDir,'browser-private.json'));
  assertFixtureBinding(fixture.url,fixtureDir,fixture,accounts,info);
  assert.equal(fixture.productRevision,expectedRevision);assert.equal(fixture.scenario,'remaining-governance');
  const base=new URL(fixture.url);
  const identity=await fetch(new URL('/acceptance-identity.json',base),{redirect:'error'});
  assert.equal(identity.status,200);assertServedIdentity(fixture,await identity.json());
  for(const [asset,digest] of Object.entries(fixture.staticFiles)){
    const response=await fetch(new URL('/'+asset,base),{redirect:'error'});assert.equal(response.status,200);
    assert.equal(hash(Buffer.from(await response.arrayBuffer())),digest);
  }
  const nativeBytes=await fs.readFile(path.join(nativeDir,'integration.json')), native=JSON.parse(nativeBytes);
  assert.equal(native.productRevision,expectedRevision);assert.equal(native.failed+native.skipped,0);
  assert.equal(native.filter,null);assert.equal(native.passed,native.executed.length);
  const supported=native.executed.filter(n=>/^WebApi\.Integration\.Tests\.LoginProtectionPipelineTests\.TwoHostsShareAccountBudgetSuccessDoesNotResetAndDenialDoesNotHash(?:\(|$)/.test(n));
  assert.ok(supported.length>0);
  const tool=hash(await fs.readFile(__filename));
  const ledger=await json(path.join(__dirname,'../../docs/evidence/work-package4/requirements-closeout.json'));
  const item=ledger.requirements.find(r=>r.id==='P01-S03');assert.equal(item.originalRequirement,'账号锁定');
  await claimEvidenceDirectory(dest);
  const store=(name,value)=>fs.writeFile(path.join(dest,name),JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
  const {chromium}=createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright'), browsers=[];
  const screenshots={},pageErrors=[],viewport={width:1440,height:960};
  const launch=async()=>{const b=await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE});browsers.push(b);return b;};
  const startedAt=new Date().toISOString();let stage='launch';
  try {
    const firstBrowser=await launch(), secondBrowser=await launch();
    async function entry(browser){
      const ctx=await browser.newContext({baseURL:base.origin,viewport,locale:'zh-CN',timezoneId:'Asia/Shanghai',serviceWorkers:'block'});
      await ctx.route('**/*',r=>new URL(r.request().url()).origin===base.origin?r.continue():r.abort());
      const page=await ctx.newPage();page.setDefaultTimeout(12000);page.on('pageerror',error=>pageErrors.push(error.name));
      await page.goto('/login?returnPath=/dashboard');await page.getByRole('textbox',{name:'用户名',exact:true}).waitFor();
      return {ctx,page};
    }
    const credential=alias=>{const a=accounts.accounts.find(v=>v.name===alias);assert.ok(a?.password);return a;};
    async function sign(actor,account,valid){
      await actor.page.getByRole('textbox',{name:'用户名',exact:true}).fill(account.username);
      await actor.page.getByLabel('密码',{exact:true}).fill(valid?account.password:account.password+'!');
      const [res]=await Promise.all([actor.page.waitForResponse(r=>new URL(r.url()).pathname==='/api/v1/auth/login'&&r.request().method()==='POST'),
        actor.page.getByRole('button',{name:'登录',exact:true}).click()]);
      const observedAt=new Date().toISOString(), data=await res.json().catch(()=>null), retry=res.headers()['retry-after'];
      return {status:res.status(),code:data?.code??null,retryAfterSeconds:retry===undefined?null:Number(retry),observedAt};
    }
    async function me(actor){
      const res=await actor.ctx.request.get('/api/v1/auth/me',{maxRedirects:0}), data=await res.json().catch(()=>null);
      return {status:res.status(),id:data?.id??null,username:data?.username??null};
    }
    const shot=async(p,name)=>{screenshots[name]=hash(await p.screenshot({path:path.join(dest,name),animations:'disabled'}));};
    stage='read-policy';
    const admin=await entry(firstBrowser), primary=await entry(firstBrowser), independent=await entry(secondBrowser), control=await entry(secondBrowser);
    const subject=credential('lockboundary'), other=credential('badlogin');assert.notEqual(subject.username,other.username);
    assert.equal((await sign(admin,credential('platform'),true)).status,200);
    const config=await admin.ctx.request.get('/api/v1/settings/system/security',{maxRedirects:0});assert.equal(config.status(),200);
    const fields=(await config.json()).values;const policy={max:fields.loginAccountMaxAttempts,windowSeconds:fields.loginAccountWindowSeconds,ipMax:fields.loginIpMaxAttempts,ipWindowSeconds:fields.loginIpWindowSeconds};
    assert.ok(Number.isInteger(policy.max)&&policy.max>=3&&policy.max<=12&&Number.isInteger(policy.windowSeconds)&&policy.windowSeconds>=5&&policy.windowSeconds<=360);
    assert.ok(policy.ipMax>policy.max+4);
    const profile=async()=>{
      const resp=await admin.ctx.request.get('/api/v1/users/'+info.lockboundaryUserId,{maxRedirects:0});assert.equal(resp.status(),200);
      const dto=await resp.json();assert.equal(dto.username,subject.username);
      return {id:dto.id,status:dto.status,revision:dto.revision,mustChangePassword:dto.mustChangePassword};
    };
    const before=await profile(), anonymousBefore=await me(independent);
    assert.ok([401,403].includes(anonymousBefore.status));assert.equal(before.status,'Active');
    stage='configured-account-window';
    const attempts=[];
    for(let i=0;i<policy.max;i++){
      const failure=await sign(primary,subject,false);attempts.push(failure);
      if(failure.status!==401)break;
    }
    const first=await sign(primary,subject,true), primaryMe=await me(primary);
    const second=await sign(independent,subject,true), secondMe=await me(independent);
    const deniedAt=Date.parse(second.observedAt), retry=second.retryAfterSeconds;
    const limited=second.status===429&&second.code==='login_rate_limited';
    let message='',recovered=null,recoveredMe=null,activeDuring=null,after=null,otherLogin=null,otherMe=null;
    if(limited){
      await independent.page.getByRole('alert').first().waitFor();message=await independent.page.getByRole('alert').first().innerText();
      await shot(independent.page,'account-window-denied.png');
    }
    stage='other-account-during-same-window';
    otherLogin=await sign(control,other,true);otherMe=await me(control);
    if(otherMe.status===200){await control.page.getByRole('heading',{name:'企业工作台',exact:true}).waitFor();await shot(control.page,'other-account-admitted.png');}
    activeDuring=await profile();
    if(limited&&Number.isInteger(retry)&&retry>0&&retry<=policy.windowSeconds){
      stage='await-retry-after';
      const allowAfter=Math.max(deniedAt+retry*1000,Date.parse(first.observedAt)+(first.retryAfterSeconds??0)*1000)+1600;
      console.log('Observed independent account denial and control status',second.status,otherMe.status,'waiting',retry,'seconds.');
      while(Date.now()<allowAfter)await delay(Math.min(30000,allowAfter-Date.now()));
      stage='recover-with-original-password';
      recovered=await sign(independent,subject,true);recoveredMe=await me(independent);
      if(recoveredMe.status===200){await independent.page.getByRole('heading',{name:'企业工作台',exact:true}).waitFor();await shot(independent.page,'account-window-recovered.png');}
      after=await profile();
    }
    const elapsed=recovered?Date.parse(recovered.observedAt)-deniedAt:null;
    const matched=attempts.length===policy.max&&attempts.every(r=>r.status===401)&&first.status===429&&[401,403].includes(primaryMe.status)&&limited&&[401,403].includes(secondMe.status)&&
      otherLogin.status===200&&otherMe.status===200&&otherMe.id===info.badloginUserId&&Date.parse(otherLogin.observedAt)<deniedAt+retry*1000&&
      recovered?.status===200&&recoveredMe?.id===info.lockboundaryUserId&&after?.status==='Active'&&activeDuring.status==='Active'&&after.revision===before.revision&&elapsed>=retry*1000;
    const facts={requirement:item.originalRequirement,sourceParagraphZeroBased:item.originalParagraphIndexZeroBased,acceptanceRule:rule,
      configuredTemporaryLockMatched:matched,policy,accountBefore:before,accountDuring:activeDuring,accountAfter:after,subjectId:info.lockboundaryUserId,independentControlId:info.badloginUserId,
      separateBrowserProcesses:2,independentBefore:anonymousBefore,failedAttempts:attempts,originalCorrectPasswordInFirstBrowser:first,firstBrowserMe:primaryMe,
      originalCorrectPasswordInSecondBrowser:second,secondBrowserMeDuringLock:secondMe,visibleMessage:message,
      differentAccountLogin:otherLogin,differentAccountMe:otherMe,recoveryElapsedMilliseconds:elapsed,originalPasswordAfterWindow:recovered,recoveredMe,
      adminUnlockOrPasswordChangePerformed:false,regression:{receipt:'integration.json',sha256:hash(nativeBytes),methods:[...new Set(supported)]}};
    assert.deepEqual(pageErrors,[]);assert.equal(hash(await fs.readFile(__filename)),tool);
    const outcome=rule==='configured-window'?(matched?'pass':'fail'):'pending';
    const note=matched?'已实测账号限额跨独立浏览器生效，同期另一账号能正常登录；Retry-After 到期后，原账号以原密码进入工作台并取得本人会话。':'已保留下列原生回执，未完整达到可配置临时锁定和恢复判据。';
    await store('observations.json',{batch:'governance-account-lock',scenario:'remaining-governance',owner:fixture.owner,productRevision:expectedRevision,sourceManifestSha256:fixture.sourceManifestSha256,
      caseModuleSha256:tool,caseFiles:{[path.basename(__filename)]:tool},hostInputs:fixture.toolFiles,staticFiles:fixture.staticFiles,browser:firstBrowser.version(),viewport,startedAt,finishedAt:new Date().toISOString(),
      pageErrors,screenshots,checks:{'P01-S03':{status:outcome,observation:note,facts}}});
    console.log('P01-S03',outcome,'configured temporary lock matched',matched);
  }catch(error){
    const frame=String(error.stack??'').split('\n').map(s=>s.match(/remaining-governance-lockout\.cjs:(\d+):(\d+)/)).find(Boolean);
    await store('failure.json',{stage,type:error.name,line:frame?Number(frame[1]):null});throw Error('Lock observation stopped at '+stage+(frame?' line '+frame[1]:''));
  }finally{await Promise.all(browsers.map(b=>b.close()));}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
