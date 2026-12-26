const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {createRequire}=require('node:module');

async function main(){
  const [fixtureDirectory,output,revision,nativeDirectory]=process.argv.slice(2);
  const read=async file=>JSON.parse(await fs.readFile(file,'utf8'));
  const hash=data=>createHash('sha256').update(data).digest('hex');
  const {assertFixtureBinding,assertServedIdentity,claimEvidenceDirectory}=await import('./project-counts-guards.mjs');
  const {auditSettings}=await import('./remaining-governance-audit-settings.mjs');
  const {nativeEvidence}=await import('./remaining-governance-native.mjs');
  const {signin}=await import('./remaining-governance-browser.mjs');
  const fixture=await read(path.join(fixtureDirectory,'fixture.json')), info=await read(path.join(fixtureDirectory,'context.json'));
  const credentials=await read(path.join(fixtureDirectory,'browser-private.json')), base=new URL(fixture.url);
  assertFixtureBinding(base.href,fixtureDirectory,fixture,credentials,info);
  assert.equal(fixture.scenario,'remaining-governance');assert.equal(fixture.productRevision,revision);
  const identity=await fetch(new URL('/acceptance-identity.json',base),{redirect:'error'});assert.equal(identity.status,200);
  assertServedIdentity(fixture,await identity.json());
  for(const [asset,digest] of Object.entries(fixture.staticFiles)){
    const r=await fetch(new URL('/'+asset,base),{redirect:'error'});assert.equal(r.status,200);
    assert.equal(hash(Buffer.from(await r.arrayBuffer())),digest);
  }
  const native=(await nativeEvidence(revision,nativeDirectory))['P40-A02'];assert.ok(native.methods.length);
  const ledger=await read(path.join(__dirname,'../../docs/evidence/work-package4/requirements-closeout.json'));
  const item=ledger.requirements.find(r=>r.id==='P40-A02');assert.equal(item.originalRequirement,'测试配置');
  const caseNames=['remaining-governance-webhook.cjs','remaining-governance-audit-settings.mjs','remaining-governance-browser.mjs','remaining-governance-native.mjs','project-counts-guards.mjs'];
  const hashes=()=>Promise.all(caseNames.map(async name=>[name,hash(await fs.readFile(path.join(__dirname,name)))] )).then(Object.fromEntries);
  const caseFiles=await hashes();
  await claimEvidenceDirectory(output);
  const save=(file,value)=>fs.writeFile(path.join(output,file),JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
  const {chromium}=createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
  const browser=await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE});
  const startedAt=new Date().toISOString(), viewport={width:1440,height:960}, screenshots={}, pageErrors=[], polls=[], handlers=[];
  let stage='login';
  try{
    const ctx=await browser.newContext({baseURL:base.origin,viewport,locale:'zh-CN',timezoneId:'Asia/Shanghai',serviceWorkers:'block'});
    await ctx.route('**/*',r=>new URL(r.request().url()).origin===base.origin?r.continue():r.abort());
    const page=await ctx.newPage();page.setDefaultTimeout(15000);page.on('pageerror',e=>pageErrors.push(e.name));
    await page.goto('/login?returnPath=/settings/system');const user=credentials.accounts.find(a=>a.name==='platform');
    assert.equal((await signin(page,user)).status,200);
    await page.getByRole('button',{name:'登录',exact:true}).waitFor({state:'hidden'});
    const authenticated=await ctx.request.get('/api/v1/auth/me',{maxRedirects:0});assert.equal(authenticated.status(),200);assert.equal((await authenticated.json()).id,info.platformUserId);
    const getTest=/^\/api\/v1\/settings\/system\/notification\/tests\/([a-f\d-]{36})$/i;
    page.on('response',r=>{
      const u=new URL(r.url()), match=getTest.exec(u.pathname);
      if(r.request().method()!=='GET'||u.origin!==base.origin||!match)return;
      handlers.push(r.json().then(v=>polls.push({id:v.id,status:v.status,attemptCount:v.attemptCount,httpStatus:r.status(),at:new Date().toISOString()})).catch(()=>{}));
    });
    let sent,setupStatus,uiHeading,uiIdMatched,displayedAccepted=false;
    const actor={ctx,page};
    const h={base:base.origin,info,async shot(observed,name){
      assert.equal(observed,page);assert.equal(name,'gov-settings-webhook');assert.ok(sent);
      const ed=page.getByRole('dialog',{name:'发送 Webhook 测试'}), receipt=ed.locator('.notification-receipt');
      await receipt.waitFor();
      displayedAccepted=await receipt.getByRole('heading',{name:'服务已接受，仍需收件方确认',exact:true}).waitFor({timeout:20000}).then(()=>true).catch(()=>false);
      uiHeading=await receipt.getByRole('heading').innerText();uiIdMatched=await receipt.getByText(sent.deliveryId,{exact:true}).isVisible();
      const file='webhook-confirmed.png';screenshots[file]=hash(await page.screenshot({path:path.join(output,file),animations:'disabled'}));
    }};
    const scope={async section(name,ids,action){if(name==='settings-real-webhook-and-secret-reference')await action();},
      mark(id,ok,facts){
        if(id==='P40-C02'){setupStatus={commitStatus:facts.commit.status,maskedReplacement:facts.maskedReplacement};return;}
        assert.equal(id,'P40-A02');sent={...facts,remoteAcceptanceMatched:ok===true};
      }};
    stage='send-and-watch';await auditSettings(h,scope,actor);assert.ok(sent?.deliveryId);await Promise.all(handlers);
    stage='read-final';const result=await ctx.request.get('/api/v1/settings/system/notification/tests/'+sent.deliveryId,{maxRedirects:0});
    assert.equal(result.status(),200);const final=await result.json();
    const receipt=await read(path.join(fixtureDirectory,'governance-webhook-'+sent.deliveryId+'.json'));
    assert.equal(receipt.owner,fixture.owner);assert.equal(receipt.id,sent.deliveryId);
    const receiver={owner:receipt.owner,id:receipt.id,tls:receipt.tls,signatureValid:receipt.signatureValid,remoteAccepted:receipt.remoteAccepted,replyCode:receipt.replyCode,bodyHash:receipt.bodyHash};
    await save('receiver.json',receiver);
    const acceptedPoll=polls.some(p=>p.id===sent.deliveryId&&p.status==='Accepted'&&p.httpStatus===200);
    const matched=sent.remoteAcceptanceMatched&&displayedAccepted&&uiIdMatched&&acceptedPoll&&final.id===sent.deliveryId&&final.status==='Accepted'&&receiver.remoteAccepted&&receiver.tls&&receiver.signatureValid&&receiver.replyCode===202;
    const facts={requirement:item.originalRequirement,sourceParagraphZeroBased:item.originalParagraphIndexZeroBased,supportingNativeRegression:native,
      setup:setupStatus,submitStatus:sent.test.status,deliveryId:sent.deliveryId,browserPolls:polls,uiHeading,uiIdMatched,displayedAccepted,
      finalRead:{httpStatus:result.status(),id:final.id,status:final.status,attemptCount:final.attemptCount},receiver,
      receiverFileSha256:hash(await fs.readFile(path.join(output,'receiver.json')))};
    assert.deepEqual(pageErrors,[]);assert.deepEqual(await hashes(),caseFiles);
    await save('observations.json',{batch:'governance-webhook',scenario:'remaining-governance',owner:fixture.owner,productRevision:revision,sourceManifestSha256:fixture.sourceManifestSha256,
      caseModuleSha256:caseFiles[path.basename(__filename)],caseFiles,hostInputs:fixture.toolFiles,staticFiles:fixture.staticFiles,browser:browser.version(),viewport,
      startedAt,finishedAt:new Date().toISOString(),pageErrors,screenshots,checks:{'P40-A02':{status:matched?'pass':'fail',observation:matched?'设置页提交 Webhook 测试后，浏览器轮询取得 Accepted 并显示“服务已接受，仍需收件方确认”。同一任务的最终查询和签名 HTTPS 接收记录一致。':'已记录控制面、浏览器轮询和接收端回执，至少一项未匹配。',facts}}});
    console.log('P40-A02',matched?'pass':'fail','browser saw Accepted',displayedAccepted,'matching UI poll',acceptedPoll);
  }catch(e){const frame=String(e.stack??'').split('\n').map(s=>s.match(/remaining-governance-(?:webhook\.cjs|audit-settings\.mjs):(\d+):(\d+)/)).find(Boolean);
    await save('failure.json',{stage,type:e.name,line:frame?Number(frame[1]):null});throw Error('Webhook observation stopped at '+stage+(frame?' line '+frame[1]:''));
  }finally{await browser.close();}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
