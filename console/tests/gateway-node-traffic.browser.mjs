import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {after,before,test} from 'node:test';
import {organizationPermissions} from './identity-fixture.mjs';

const {chromium}=createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const dist=process.env.WEBAPI_CONSOLE_DIST, origin='http://127.0.0.1';
const id='a5200000-0000-4000-8000-000000000001', other='a5200000-0000-4000-8000-000000000002';
const button=(root,name)=>root.getByRole('button',{name,exact:true});
let browser;
before(async()=>{browser=await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE});});
after(async()=>{await browser?.close();});

async function fixture(t,detail=false,overrides={}){
 const page=await browser.newPage();
 t.after(()=>page.close());
 page.setDefaultTimeout(4000);
 await page.clock.install();
 const errors=[],writes=[];
 t.after(()=>assert.deepEqual(errors,[]));
 page.on('pageerror',e=>errors.push(e.message));
 const row={id,environmentId:'one',instanceId:'worker-a',nodeName:'网关 A',enabled:true,offline:false,status:'Ready',
  appVersion:'2.4',eTag:'"identity-a"',trafficETag:'"worker-a:3"',trafficIsolated:false,trafficConfirmed:true,
  currentConfigVersion:5,currentDeploymentSequence:5,desiredConfigVersion:5,desiredDeploymentSequence:5,...overrides};
 const peer={...row,id:other,nodeName:'网关 B',instanceId:'worker-b',eTag:'"identity-b"',trafficETag:'"worker-b:5"'};
 const tree={organizations:[{id:'org',name:'制造集团'}],projects:[{id:'project',organizationId:'org',name:'一厂'}],
  environments:[{id:'one',projectId:'project',name:'测试一'},{id:'two',projectId:'project',name:'测试二'}]};
 const state={permissions:['gateway.read','gateway.operate'],nextStatus:200};
 await page.route('**/*',async route=>{
  const req=route.request(),{pathname}=new URL(req.url()),reply=(json,status=200)=>route.fulfill({json,status});
  if(pathname.startsWith('/assets/'))return route.fulfill({path:join(dist,pathname.slice(1))});
  if(!pathname.startsWith('/api/v1/'))return route.fulfill({path:join(dist,'index.html')});
  const path=pathname.slice('/api/v1'.length);
  if(path==='/auth/me')return reply({id:'operator',username:'operator',displayName:'值班员',
   ...organizationPermissions('org',state.permissions),scopes:[{scope:{organizationId:'org'},accessMode:'read_write'}]});
  if(path==='/auth/csrf')return reply({token:'fixture-csrf'});
  if(path==='/scope-tree')return reply(tree);
  if(path.startsWith('/environments/')&&path.endsWith('/gateway-nodes')){
   const items=[row,peer].filter(n=>n.environmentId===path.split('/')[2]);
   return reply({items,total:items.length,page:1,pageSize:50});
  }
  if(path==='/gateway-nodes/'+id+'/events')return reply({items:[],total:0,page:1,pageSize:50});
  if(path==='/gateway-nodes/'+id&&req.method()==='GET')return reply(row);
  if(path==='/gateway-nodes/'+id+'/traffic-isolation' && req.method()==='PUT'){
   const etag=req.headers()['if-match'],body=req.postDataJSON();
   writes.push({id,body,etag,key:req.headers()['idempotency-key']});
   if(etag!==row.trafficETag)return reply({code:'stale_revision',detail:'节点流量修订已变化'},412);
   row.trafficIsolated=body.isolated;
   row.trafficConfirmed=state.nextStatus===200;
   row.trafficETag='"worker-a:'+String(writes.length+3)+'"';
   if(state.holdTraffic){
    const receipt={...row};
    state.holdTraffic.sent.resolve(req);
    await state.holdTraffic.release.promise;
    return reply(receipt,state.nextStatus);
   }
   return reply(row,state.nextStatus);
  }
  throw Error('Unexpected request '+req.method()+' '+path);
 });
 await page.goto(origin+(detail?'/nodes/'+id:'/nodes'));
 const target=detail?page.getByRole('main'):page.getByRole('row').filter({has:page.getByRole('cell',{name:row.nodeName,exact:true})});
 if(detail)await page.getByRole('heading',{name:row.nodeName}).waitFor();else await target.waitFor();
 return {page,row,peer,state,writes,target};
}

for(const detail of [false,true]){
 test((detail?'node detail':'node list')+' keeps a submitted restore alive when polling sees the new traffic revision first',async t=>{
  const {page,state,target,writes}=await fixture(t,detail,{trafficIsolated:true});
  const sent=Promise.withResolvers(),release=Promise.withResolvers();
  state.holdTraffic={sent,release};
  await button(target,'恢复流量').click();
  const req=await sent.promise;
  try{
   // The gateway has applied the command. The next GET arrives before the PUT response.
   await page.clock.fastForward(5100);
   await target.getByText('接流已生效',{exact:true}).first().waitFor();
   assert.ok(await button(target,'隔离流量').isDisabled(),'only one traffic command may be in flight');
  }finally{release.resolve();}
  const response=await req.response();
  assert.ok(response,req.failure()?.errorText||'missing traffic response');
  assert.equal(response.status(),200);
  assert.equal(await response.finished(),null);
  assert.deepEqual(writes.map(w=>[w.body.isolated,w.etag]),[[false,'"worker-a:3"']]);
 });

 test((detail?'node detail':'node list')+' removes and restores only the selected instance, and waits for its acknowledgement',async t=>{
  const {page,row,peer,state,writes,target}=await fixture(t,detail);
  assert.ok(await button(target,'隔离流量').isVisible(),'selected node must offer traffic isolation');
  await target.getByText('接流已生效',{exact:true}).first().waitFor();
  state.nextStatus=202;
  await button(target,'隔离流量').click();
  await target.getByText('摘流待确认',{exact:true}).waitFor();
  assert.equal(await target.getByText('摘流已生效',{exact:true}).count(),0);
  assert.equal(writes.length,1);
  assert.deepEqual(writes[0].body,{isolated:true});
  assert.equal(writes[0].etag,'"worker-a:3"');
  assert.ok(writes[0].key);
  assert.equal(peer.trafficIsolated,false);
  row.trafficConfirmed=true;
  await page.clock.fastForward(5100);
  await target.getByText('摘流已生效',{exact:true}).waitFor();
  state.nextStatus=detail?200:202;
  await button(target,'恢复流量').click();
  if(state.nextStatus===202){
   await target.getByText('恢复待确认',{exact:true}).waitFor();
   assert.equal(await target.getByText('接流已生效',{exact:true}).count(),0);
   row.trafficConfirmed=true;
   await page.clock.fastForward(5100);
  }
  await target.getByText('接流已生效',{exact:true}).first().waitFor();
  assert.equal(writes.length,2);
  assert.deepEqual(writes[1].body,{isolated:false});
  assert.equal(writes[1].etag,'"worker-a:4"');
  assert.notEqual(writes[1].key,writes[0].key);
  assert.equal(row.enabled,true);
  if(detail)assert.ok(await button(page,'编辑身份状态').isEnabled());
 });

 test((detail?'node detail':'node list')+' shows an offline acknowledgement as historical and a new restore as pending',async t=>{
  const {state,writes,target}=await fixture(t,detail,{offline:true,trafficIsolated:true});
  assert.ok(await target.getByText('节点离线 · 上次确认已摘流',{exact:true}).isVisible(),'offline acknowledgements must be labelled as historical');
  assert.equal(await target.getByText('摘流已生效',{exact:true}).count(),0);
  state.nextStatus=202;
  await button(target,'恢复流量').click();
  await target.getByText('节点离线 · 恢复待确认',{exact:true}).waitFor();
  assert.equal(await target.getByText('接流已生效',{exact:true}).count(),0);
  assert.deepEqual(writes.map(w=>w.body),[{isolated:false}]);
 });

 test((detail?'node detail':'node list')+' distinguishes confirmed admission from a NotReady gateway and keeps isolation effective',async t=>{
  const {page,row,target}=await fixture(t,detail,{status:'NotReady'});
  const label='准入已允许 · 网关未就绪';
  assert.ok(await target.getByText(label,{exact:true}).isVisible(),'an admission acknowledgement alone cannot make a NotReady node serve traffic');
  assert.equal(await target.getByText('接流已生效',{exact:true}).count(),0);
  await button(target,'隔离流量').click();
  await target.getByText('摘流已生效',{exact:true}).waitFor();
  assert.equal(await target.getByText(label,{exact:true}).count(),0);
  await button(target,'恢复流量').click();
  await target.getByText(label,{exact:true}).waitFor();
  row.status='Ready';
  await page.clock.fastForward(5100);
  await target.getByText('接流已生效',{exact:true}).waitFor();
  row.status='Degraded';
  await page.clock.fastForward(5100);
  await target.getByText('准入已允许 · 网关已降级',{exact:true}).waitFor();
 });

 test((detail?'node detail':'node list')+' waits for overlapping old instances to confirm they have stopped',async t=>{
  const {page,row,target}=await fixture(t,detail,{trafficConfirmed:false,pendingTrafficRetirements:1});
  await target.getByText('流量策略待确认 · 1 个旧实例尚未确认停流',{exact:true}).waitFor();
  row.pendingTrafficRetirements=0;
  row.trafficConfirmed=true;
  await page.clock.fastForward(5100);
  await target.getByText('接流已生效',{exact:true}).waitFor();
 });

 test((detail?'node detail':'node list')+' keeps the stored policy visible while a disabled identity cannot change it',async t=>{
  const {page,row,writes,target}=await fixture(t,detail,{enabled:false,trafficIsolated:false});
  const isolate=button(target,'隔离流量');
  assert.ok(await isolate.isDisabled(),'the disabled identity cannot accept a new traffic policy');
  await target.getByText('身份停用 · 上次确认可接流',{exact:true}).waitFor();
  await isolate.evaluate(control=>control.click());
  assert.equal(writes.length,0);
  assert.equal(row.trafficIsolated,false);
  if(detail)assert.ok(await button(page,'编辑身份状态').isEnabled());
 });
}

for(const change of ['environment','instance','revision','permission']){
 test('a pending CSRF read cannot send a traffic command after '+change+' changes',async t=>{
  const {page,row,state,writes,target}=await fixture(t,change==='permission');
  assert.ok(await button(target,'隔离流量').isVisible(),'selected node must offer traffic isolation');
  const paused=Promise.withResolvers();
  await page.route('**/api/v1/auth/csrf',route=>paused.resolve(route),{times:1});
  await button(target,'隔离流量').click();
  const csrf=await paused.promise;
  if(change==='environment'){
   await page.getByLabel('当前环境',{exact:true}).selectOption('two');
   await target.waitFor({state:'hidden'});
  }else if(change==='instance'){
   row.instanceId='replacement';row.trafficETag='"replacement:1"';row.nodeName='新实例';
   await button(page,'刷新').click();
   await page.getByRole('cell',{name:'新实例',exact:true}).waitFor();
  }else if(change==='revision'){
   row.trafficETag='"worker-a:4"';
   row.trafficConfirmed=false;
   await page.clock.fastForward(5100);
   await target.getByText('恢复待确认',{exact:true}).waitFor();
  }else{
   state.permissions=['gateway.read'];
   await button(page,'刷新会话与权限').click();
   await page.waitForFunction(()=>[...document.querySelectorAll('button')].filter(b=>b.textContent==='隔离流量').every(b=>b.disabled));
  }
  await csrf.fulfill({json:{token:'fixture-csrf'}});
  await (await csrf.request().response())?.finished();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(writes.length,0);
  assert.equal(row.trafficIsolated,false);
 });
}

test('a late restore cannot supersede a newer isolation observed by polling',async t=>{
 const {page,state,target,row,writes}=await fixture(t,true,{trafficIsolated:true});
 const sent=Promise.withResolvers(),release=Promise.withResolvers();
 state.holdTraffic={sent,release};
 await button(target,'恢复流量').click();
 const req=await sent.promise;
 try{
  row.trafficETag='"worker-a:5"';
  row.trafficIsolated=true;
  row.trafficConfirmed=false;
  await page.clock.fastForward(5100);
  await target.getByText('摘流待确认',{exact:true}).waitFor();
 }finally{release.resolve();}
 const res=await req.response();
 assert.ok(res,req.failure()?.errorText);
 assert.equal((await res.json()).trafficIsolated,false);
 await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(b=>b.textContent==='恢复流量'&&!b.disabled));
 assert.ok(await target.getByText('摘流待确认',{exact:true}).isVisible());
 assert.equal(writes.length,1);
});

test('a stale traffic revision is rejected and requires a new action with the refreshed traffic tag',async t=>{
 const {page,row,writes,target}=await fixture(t,true);
 const isolate=button(target,'隔离流量');
 assert.ok(await isolate.isVisible(),'node detail must offer traffic isolation');
 row.trafficETag='"worker-a:10"';
 const rejected=page.waitForResponse(r=>r.request().method()==='PUT'&&r.status()===412);
 await isolate.click();await rejected;
 assert.equal(row.trafficIsolated,false);assert.equal(writes.length,1);
 await page.clock.fastForward(5100);
 await isolate.click();
 await target.getByText('摘流已生效',{exact:true}).waitFor();
 assert.deepEqual(writes.map(x=>x.etag),['"worker-a:3"','"worker-a:10"']);
});
