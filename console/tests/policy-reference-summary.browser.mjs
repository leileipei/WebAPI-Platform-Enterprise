import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {after, before, test} from 'node:test';

const {chromium}=createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const dist=process.env.WEBAPI_CONSOLE_DIST;
const path='/policies/policy/references';
const policy={id:'policy',name:'订单熔断',organizationId:'org',projectId:'project',enabled:true,versionNo:5,type:'circuit_breaker',config:'{}'};
const runtime=(environmentId='qa',configVersion=17,sourceRevision=4)=>({
  referenceKind:'Runtime',environmentId,configVersion,sourceRevision,name:'配置 v'+configVersion
});
const frozen={referenceKind:'FrozenRelease',environmentId:'qa',name:'等待审批',sourceRevision:4};
let browser;
before(async()=>{browser=await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE});});
after(async()=>browser?.close());

async function fixture(t,refs,{legacy=false,omitPreview=false}={}){
  const page=await browser.newPage();
  const state={refs,legacy,requests:[],status:200,allowed:true};
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(5000);
  t.after(async()=>{await page.close();assert.deepEqual(errors,[]);});
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    const reply=json=>route.fulfill({json});
    if(!url.pathname.startsWith('/api/v1/'))
      return route.fulfill({path:join(dist,url.pathname.startsWith('/assets/')?url.pathname.slice(1):'index.html')});
    const endpoint=url.pathname.slice(7);
    if(endpoint==='/auth/me')return reply({id:'reader',username:'reader',displayName:'读者',
      permissions:['policy.read','release.read',...(state.allowed?['gateway.config.read']:[])],
      scopes:[{scope:{organizationId:'org'},accessMode:'read_only'}]});
    if(endpoint==='/scope-tree')return reply({organizations:[{id:'org',name:'组织'}],
      projects:[{id:'project',organizationId:'org',name:'订单'}],
      environments:[{id:'qa',projectId:'project',name:'测试环境'},{id:'prod',projectId:'project',name:'正式环境'}]});
    if(endpoint==='/projects/project/policies')return reply({items:[policy],total:1,page:1,pageSize:50});
    if(endpoint==='/policies/policy')return reply(policy);
    if(endpoint==='/policies/limits')return reply({maxEntryBytes:1024,allowedVaryHeaders:[],transformMaxBodyBytes:1024});
    if(endpoint!==path)return route.fulfill({status:404});
    const summary=url.searchParams.get('summary')==='true', number=Number(url.searchParams.get('page')||1);
    state.requests.push({summary,number});
    if(state.pending)await state.pending;
    if(state.status!==200||number>1)return route.fulfill({status:state.status===200?503:state.status,json:{detail:'读取失败'}});
    const visible=state.refs.filter(r=>state.allowed||r.referenceKind!=='Runtime');
    if(!summary||state.legacy)return reply({items:visible.slice(0,50),total:visible.length,page:1,pageSize:50});
    const live=visible.filter(r=>r.referenceKind==='Runtime');
    return reply({total:visible.length,workingCount:0,frozenReleaseCount:visible.length-live.length,runtimeCount:live.length,
      commonRuntimeRevision:live.length&&live.every(r=>r.sourceRevision===live[0].sourceRevision)?live[0].sourceRevision:null,
      runtimePreview:omitPreview?[]:live.slice(0,4)});
  });
  await page.goto('http://127.0.0.1/policies');
  const row=page.getByRole('row').filter({hasText:policy.name});
  await row.waitFor();
  await page.waitForLoadState('networkidle');
  return {page,row,state};
}

for(const count of [49,50])test('policy list finds the visible runtime after '+count+' frozen releases in one read',async t=>{
  const {row,state}=await fixture(t,[...Array(count).fill(frozen),runtime()]);
  const text=await row.innerText();
  assert.match(text,/v17 \/ r4/);
  assert.doesNotMatch(text,/无可见运行引用|可见运行修订一致/);
  assert.equal(await row.getByRole('cell').nth(5).innerText(),String(count+1));
  assert.deepEqual(state.requests,[{summary:true,number:1}]);
});

test('only a complete empty read may report no visible runtime',async t=>{
  const {row}=await fixture(t,[]);
  assert.match(await row.innerText(),/无可见运行引用/);
  assert.doesNotMatch(await row.innerText(),/可见运行修订一致/);
});

test('legacy partial pages direct users to details without claiming missing or matching runtime',async t=>{
  const {row}=await fixture(t,[...Array(50).fill(frozen),runtime()],{legacy:true});
  assert.match(await row.innerText(),/未查全/);
  assert.doesNotMatch(await row.innerText(),/无可见运行引用|可见运行修订一致/);
  assert.equal(await row.getByRole('link',{name:'详情 / 引用'}).getAttribute('href'),'/policies/policy');
});

test('a different revision outside the preview prevents a match and environments remain identifiable',async t=>{
  const refs=[runtime('qa',17,5),runtime('prod',17,5),runtime('qa',18,5),runtime('prod',19,5),runtime('qa',20,4)];
  const {row}=await fixture(t,refs);
  const text=await row.innerText();
  assert.match(text,/测试环境/);
  assert.match(text,/正式环境/);
  assert.match(text,/共 5 条/);
  assert.doesNotMatch(text,/可见运行修订一致/);
});

test('refresh drops stale success if the next reference read fails and allows recovery',async t=>{
  const {page,row,state}=await fixture(t,[runtime('qa',17,5)]);
  assert.match(await row.innerText(),/可见运行修订一致/);
  const refresh=page.getByRole('button',{name:'刷新',exact:true});
  state.status=503;
  await refresh.click();
  await row.getByText('不可读取',{exact:true}).waitFor();
  assert.doesNotMatch(await row.innerText(),/无可见运行引用|可见运行修订一致|v17/);
  state.status=200;
  state.refs=[runtime()];
  await refresh.click();
  await row.getByText(/v17 \/ r4/).waitFor();
});

test('a session change clears prior runtime details while permissions are being rechecked',async t=>{
  const {page,row,state}=await fixture(t,[runtime('prod',17,5)]);
  assert.match(await row.innerText(),/可见运行修订一致/);
  let release;
  state.pending=new Promise(ok=>{release=ok;});
  state.allowed=false;
  try{
    await Promise.all([page.waitForRequest(r=>new URL(r.url()).pathname==='/api/v1'+path),
      page.evaluate(()=>window.dispatchEvent(new Event('permission-refresh')))]);
    assert.doesNotMatch(await row.innerText(),/v17|可见运行修订一致|无可见运行引用/);
  }finally{release();}
  await row.getByText('无可见运行引用').waitFor();
  assert.doesNotMatch(await row.innerText(),/v17|可见运行修订一致/);
});

test('the list stays inconclusive when a legacy detail page cannot be loaded',async t=>{
  const {page,row,state}=await fixture(t,[...Array(50).fill(frozen),runtime()],{legacy:true});
  await row.getByRole('link',{name:'详情 / 引用'}).click();
  const card=page.locator('.card').filter({has:page.getByRole('heading',{name:'引用与运行修订'})});
  await card.getByRole('button',{name:'下一页'}).click();
  await card.getByRole('alert').waitFor();
  assert.deepEqual(state.requests.at(-1),{summary:false,number:2});
  await page.goBack();
  await row.getByText(/未查全/).waitFor();
  assert.doesNotMatch(await row.innerText(),/无可见运行引用|可见运行修订一致/);
});

test('an unknown source revision cannot establish a match',async t=>{
  const {row}=await fixture(t,[runtime('qa',17,null)]);
  assert.match(await row.innerText(),/v17 \/ r未知/);
  assert.doesNotMatch(await row.innerText(),/无可见运行引用|可见运行修订一致/);
});

test('a complete legacy page retains its runtime and revision comparison',async t=>{
  const {row}=await fixture(t,[runtime('qa',17,5)],{legacy:true});
  assert.match(await row.innerText(),/v17 \/ r5/);
  assert.match(await row.innerText(),/可见运行修订一致/);
});

test('a runtime count without the promised preview is not a complete read',async t=>{
  const {row}=await fixture(t,[runtime('qa',17,5)],{omitPreview:true});
  assert.match(await row.innerText(),/未查全|不可读取/);
  assert.doesNotMatch(await row.innerText(),/无可见运行引用|可见运行修订一致/);
});
