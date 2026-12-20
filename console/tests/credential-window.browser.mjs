import {organizationPermissions} from './identity-fixture.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {after, before, test} from 'node:test';

const {chromium} = createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const dist = process.env.WEBAPI_CONSOLE_DIST;
const id = n => '10000000-0000-0000-0000-' + String(n).padStart(12, '0');
const org = id(1), project = id(2), applicationId = id(3);
const application = {id:applicationId, organizationId:org, projectId:project, code:'WINDOWS',
  name:'凭证窗口测试应用', owner:'测试负责人', status:'Active', revision:2, activation:'WorkingConfiguration'};
const detailPath = '/applications/' + applicationId;
const coverage = {state:'Unknown', coverageStart:null, completeThrough:null, freshness:null,
  missingNodes:[], gaps:[], reason:'BrowserFixture'};
const now = new Date('2026-11-22T04:00:00Z');
const past = '2026-11-21T04:00:00Z', future = '2026-11-23T04:00:00Z';
let browser;
before(async () => { browser = await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE}); });
after(async () => { await browser?.close(); });

function credential(n, validFrom, expiresAt, status = 'Active') {
  return {id:id(n), applicationId, accessKey:'fixture-access-' + String(n).padStart(4, '0'), secretLast4:'sX91',
    status, validFrom, expiresAt, lastUsedAt:null, revokedAt:status === 'Revoked' ? past : null,
    revision:1, activation:'WorkingConfiguration'};
}

async function openCredentials(t, credentials, {list = false, usageStatus = 200, readOnly = false, timezoneId, environments = [], usagePage, advanceClock = false, rotation = false, auditPage, auditRead = !!auditPage} = {}) {
  const page = await browser.newPage({timezoneId});
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // Keep rendering timers running while the lazy page and its data arrive.
  // Only the boundary test needs to advance time after the table is visible.
  if (advanceClock) await page.clock.install({time:new Date(now.getTime() - 60000)});
  else await page.clock.setFixedTime(now);
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    const reply = (json, status = 200) => route.fulfill({json,status});
    if (path.startsWith('/assets/')) return route.fulfill({path:join(dist,path.slice(1))});
    if (path === '/applications' || path === detailPath) return route.fulfill({path:join(dist,'index.html')});
    if (path === '/api/v1/auth/me') return reply({id:id(4), username:'fixture-user', displayName:'测试用户',
      authSource:'local', ...organizationPermissions(org,['app.read',...(readOnly ? [] : ['credential.manage']),
        ...(rotation ? ['release.read','release.create'] : []),...((typeof auditRead==='function'?auditRead():auditRead) ? ['audit.read'] : [])]),
      scopes:[{scope:{organizationId:org,projectId:project}, accessMode:readOnly ? 'read_only' : 'read_write'}]});
    if (path === '/api/v1/scope-tree') return reply({organizations:[{id:org,name:'测试组织',status:'Active'}],
      projects:[{id:project,organizationId:org,name:'测试项目',status:'Active'}], environments});
    if (path === '/api/v1/applications') return reply({items:[application],total:1,page:1,pageSize:50});
    if (path === '/api/v1' + detailPath) return reply({application,credentials,permissions:[],runningConfigVersions:{}});
    if (auditPage && path === '/api/v1' + detailPath + '/audit')
      return auditPage(new URL(route.request().url()).searchParams,reply);
    if (path === '/api/v1' + detailPath + '/credential-usage') {
      if (usageStatus !== 200) return reply({detail:'统计暂不可用'},usageStatus);
      if (usagePage) {
        const result = usagePage(new URL(route.request().url()).searchParams);
        return result ? reply(result) : reply({detail:'统计暂不可用'},503);
      }
      return reply({window:{from:past,to:now.toISOString()},visibleEnvironmentIds:[],coverage,
        page:{items:credentials.map(row => ({credentialId:row.id,accessKeyLast4:row.accessKey.slice(-4),
          count:null,lastObservedAt:null,visibleLastUsedAt:null,coverage})),total:credentials.length,page:1,pageSize:50}});
    }
    if (rotation && path.endsWith('/releases')) return reply({items:[], total:0, page:1, pageSize:50});
    if (rotation && path.endsWith('/credential-rollout')) return reply({detail:'No deployment'},409);
    if (rotation && path.endsWith('/formal-rotation-eligibility')) return reply({credentialIds:[], governedEnvironmentIds:[]});
    throw new Error('Unexpected fixture request: ' + route.request().method() + ' ' + path);
  });
  await page.goto('http://127.0.0.1' + (list ? '/applications' : detailPath));
  if (list) await page.getByRole('link',{name:'详情与接入'}).click();
  await page.getByRole('heading',{name:application.name}).waitFor();
  if (usageStatus === 200) await page.getByRole('status').filter({hasText:'尚无可用采集'}).waitFor();
  else await page.getByRole('alert').filter({hasText:'统计暂不可用'}).waitFor();
  if (advanceClock) await page.clock.pauseAt(now);
  const row = key => page.getByRole('row').filter({has:page.getByText('••••' + key.accessKey.slice(-4),{exact:true})});
  const status = key => row(key).getByRole('cell').nth(1);
  return {page,row,status,errors};
}

function auditEvent(key,userId,revoke=false,app=applicationId) {
  const snapshot=Status=>JSON.stringify([{Type:'ApplicationCredential',Fields:{Id:key.id,ApplicationId:app,Status}}]);
  return {action:revoke?'credential.update':'credential.create',userId,beforeJson:revoke?snapshot('Active'):null,
    afterJson:snapshot(revoke?'Revoked':'Active')};
}

function revocationEvent(key,action,userId) {
  return {action,userId,resourceType:'credential',resourceId:key.id,createdAt:key.revokedAt,
    afterJson:JSON.stringify({OperationId:id(800),Epoch:2,EventHash:'fixture'})};
}

test('formal rotation shows the completion and abort actors only on the credentials they revoked',async t=>{
  const old=credential(41,past,future,'Revoked'),replacement=credential(42,past,future,'Revoked');
  const complete=revocationEvent(old,'credential.formal-rotation.complete','operator-complete');
  const abort=revocationEvent(replacement,'credential.formal-rotation.abort','rollback-operator');
  const items=[{...complete,resourceType:'credential-rotation',resourceId:id(811),userId:'schedule'},
    {...abort,action:'credential.formal-rotation.abort-confirm',userId:'confirmer'},abort,complete,
    auditEvent(old,'creator1'),auditEvent(replacement,'creator2')];
  const {row,errors}=await openCredentials(t,[old,replacement],{readOnly:true,auditPage:(_,reply)=>
    reply({page:1,pageSize:100,total:items.length,items})});
  await row(old).getByText('创建：creator1',{exact:true}).waitFor();
  assert.match(await row(old).innerText(),/撤销：operator/);
  assert.match(await row(replacement).innerText(),/撤销：rollback/);
  assert.deepEqual(errors,[]);
});

test('emergency revocation resolves across pages and ignores subsequent inheritance and another credential',async t=>{
  const key=credential(43,past,future,'Revoked'),other=credential(44,past,future);
  const event=revocationEvent(key,'credential.revoke','security-operator');
  const requests=[];
  const {row,errors}=await openCredentials(t,[key,other],{readOnly:true,auditPage(params,reply){
    const page=Number(params.get('page'));
    requests.push(page);
    const items=Array(100).fill({action:'app.update'});
    if(page===1){
      items[0]={...event,action:'credential.revoke.inherit',userId:'archiver'};
      items[1]={...event,resourceId:other.id};
      items[2]={...event,createdAt:'2026-11-21T04:00:00.000001Z',userId:'lateuser'};
    }
    if(page===2){
      items[0]=event;
      items[1]={...event,environmentId:id(801)};
      items[2]=auditEvent(key,'creator1');
      items[3]=auditEvent(other,'creator2');
    }
    return reply({page,pageSize:100,total:300,items});
  }});
  await row(key).getByText('创建：creator1',{exact:true}).waitFor();
  assert.match(await row(key).innerText(),/撤销：security/);
  assert.match(await row(other).innerText(),/撤销：未找到可见记录/);
  assert.deepEqual(requests,[1,2]);
  assert.deepEqual(errors,[]);
});

test('formal rotation deadline uses its recorded actor and leaves invisible revocations unknown',async t=>{
  const key=credential(45,past,future,'Revoked'),hidden=credential(46,past,future,'Revoked');
  const items=[revocationEvent(key,'credential.formal-rotation.deadline-revoke','deadline-actor'),
    revocationEvent(hidden,'credential.revoke',null),auditEvent(key,'creator1'),auditEvent(hidden,'creator2')];
  const {row,errors}=await openCredentials(t,[key,hidden],{readOnly:true,auditPage:(_,reply)=>
    reply({page:1,pageSize:100,total:items.length,items})});
  await row(key).getByText('创建：creator1',{exact:true}).waitFor();
  assert.match(await row(key).innerText(),/撤销：deadline/);
  assert.match(await row(hidden).innerText(),/撤销：未找到可见记录/);
  assert.deepEqual(errors,[]);
});

test('credential actors are resolved across audit pages for all visible keys and stop when complete',async t=>{
  const old=credential(31,past,future,'Revoked'),current=credential(32,past,future);
  const requests=[];
  const {row,errors}=await openCredentials(t,[old,current],{readOnly:true,auditPage(params,reply){
    const page=Number(params.get('page'));
    requests.push([page,Number(params.get('pageSize'))]);
    const items=Array.from({length:100},()=>({action:'app.update'}));
    if(page===1){
      items[0]=auditEvent(old,'revoker1',true);
      items[1]=auditEvent(old,'outsider',false,id(999));
      items[2]=auditEvent(current,'creator2');
    }
    if(page===2)items[0]=auditEvent(old,'creator1');
    return reply({page,pageSize:100,total:300,items});
  }});
  await row(old).getByText('创建：creator1',{exact:true}).waitFor();
  assert.match(await row(old).innerText(),/撤销：revoker1/);
  assert.match(await row(current).innerText(),/创建：creator2/);
  assert.deepEqual(requests,[[1,100],[2,100]]);
  assert.deepEqual(errors,[]);
});

test('credential actors distinguish unavailable audit from a genuinely absent event',async t=>{
  const key=credential(34,past,future);
  let failing=true;
  const {row,page}=await openCredentials(t,[key],{auditPage(params,reply){
    const index=Number(params.get('page'));
    if(index===2&&failing)return reply({detail:'audit unavailable'},503);
    return reply({page:index,total:101,pageSize:100,items:Array(index===1?100:1).fill({action:'app.update'})});
  }});
  await row(key).getByText('创建：审计读取失败',{exact:true}).waitFor();
  failing=false;
  await page.locator('.filter-bar').getByRole('button',{name:'刷新',exact:true}).click();
  await row(key).getByText('创建：未找到可见记录',{exact:true}).waitFor();
});

test('credential actors do not fetch audit without audit permission',async t=>{
  const key=credential(35,past,future,'Revoked');
  let calls=0;
  const {row}=await openCredentials(t,[key],{auditRead:false,auditPage(params,reply){
    calls++;
    return reply({items:[revocationEvent(key,'credential.revoke','outsider')],total:1,page:1,pageSize:100});
  }});
  assert.match(await row(key).innerText(),/创建：无审计读取权限/);
  assert.match(await row(key).innerText(),/撤销：无审计读取权限/);
  assert.equal(calls,0);
});

test('credential actors never use a credential from a different application as an audit target',async t=>{
  const foreign={...credential(47,past,future,'Revoked'),applicationId:id(999)};
  let calls=0;
  const {row}=await openCredentials(t,[foreign],{readOnly:true,auditPage(_,reply){
    calls++;
    return reply({items:[revocationEvent(foreign,'credential.revoke','outsider')],total:1,page:1,pageSize:100});
  }});
  await row(foreign).getByText('撤销：未找到可见记录',{exact:true}).waitFor();
  assert.equal(calls,0);
});

test('credential actors discard a pending audit page when read access is removed',{timeout:15000},async t=>{
  const key=credential(36,past,future,'Revoked');
  const calls=[];
  let granted=true,started,release,finished;
  const pending=new Promise(resolve=>{started=resolve;});
  const held=new Promise(resolve=>{release=resolve;});
  const done=new Promise(resolve=>{finished=resolve;});
  const {row,page,errors}=await openCredentials(t,[key],{auditRead:()=>granted,async auditPage(params,reply){
    const page=Number(params.get('page'));
    calls.push(page);
    if(page===1)return reply({page,total:101,pageSize:100,
      items:[auditEvent(key,'revoker1',true),...Array(99).fill({action:'app.update'})]});
    started();
    await held;
    try{await reply({page,total:101,pageSize:100,items:[auditEvent(key,'creator1')]});}
    finally{finished();}
  }});
  try {
    await pending;
    granted=false;
    await page.evaluate(()=>window.dispatchEvent(new Event('permission-refresh')));
    await row(key).getByText('创建：无审计读取权限',{exact:true}).waitFor();
  } finally {release();}
  await done;
  await page.locator('.filter-bar').getByRole('button',{name:'刷新',exact:true}).click();
  await row(key).getByText('撤销：无审计读取权限',{exact:true}).waitFor();
  assert.doesNotMatch(await row(key).innerText(),/creator1|revoker1/);
  assert.deepEqual(calls,[1,2]);
  assert.deepEqual(errors,[]);
});

test('ordinary rotation reads the selected pair beyond 100 and refreshes their usage when the key or environment changes', async t => {
  const credentials = Array.from({length:105}, (_, i) => credential(1000+i,past,future));
  const [old,replacement,another] = credentials.slice(100);
  const counts = new Map([[old.id,'107'],[replacement.id,'108'],[another.id,'109']]);
  const environments = ['A','B'].map((name, i) => ({id:id(201+i), projectId:project, name, status:'Active'}));
  function usagePage(params) {
    const page = Number(params.get('page') ?? 1), pageSize = Number(params.get('pageSize') ?? 50);
    const selected = params.getAll('credentialId'), environment = params.get('environmentId');
    const keys = selected.length ? credentials.filter(key => selected.includes(key.id)) : credentials;
    const source = environment === environments[0].id ? {...coverage,state:'Partial'} : coverage;
    const items = keys.slice((page-1)*pageSize, page*pageSize).map(key => ({credentialId:key.id,
      count:source.state === 'Partial' ? counts.get(key.id) ?? '0' : null, coverage:source}));
    return {window:{from:params.get('from'),to:params.get('to')},visibleEnvironmentIds:environment ? [environment] : [],
      coverage:source,page:{items,total:keys.length,page,pageSize}};
  }
  const {page,row,errors} = await openCredentials(t,credentials,{environments,usagePage});
  const next = page.getByRole('button',{name:'下一页'});
  await next.click();
  await row(credentials[50]).waitFor();
  await next.click();
  await row(old).getByRole('button',{name:'轮换',exact:true}).click();
  const wizard = page.getByRole('region',{name:'凭证轮换向导'});
  const environment = wizard.getByRole('combobox',{name:'轮换目标环境'});
  const newKey = wizard.getByRole('combobox',{name:'轮换新凭证'});
  const values = wizard.locator('dd');
  await environment.selectOption(environments[0].id);
  await values.nth(0).filter({hasText:'至少 107（已采集，数据不完整）'}).waitFor();
  await newKey.selectOption(replacement.id);
  await values.nth(1).filter({hasText:'至少 108（已采集，数据不完整）'}).waitFor();
  await newKey.selectOption(another.id);
  await values.nth(1).filter({hasText:'至少 109（已采集，数据不完整）'}).waitFor();
  const nextUsage = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname.endsWith('/credential-usage') && url.searchParams.get('environmentId') === environments[1].id;
  });
  await environment.selectOption(environments[1].id);
  const requested = new URL((await nextUsage).url()).searchParams;
  assert.deepEqual(requested.getAll('credentialId').sort(), [old.id,another.id].sort());
  await values.nth(0).filter({hasText:'尚无可用采集（来源未知）'}).waitFor();
  assert.deepEqual(await values.allTextContents(),Array(2).fill('尚无可用采集（来源未知）'));
  assert.deepEqual(errors,[]);
});

test('application list opens distinguishable credential windows while keeping edit, revoke and key masking semantics', async t => {
  const pending = credential(11,future,'2026-11-24T04:00:00Z');
  const active = credential(12,past,future);
  const expired = credential(13,past,now.toISOString());
  const revoked = credential(14,past,now.toISOString(),'Revoked');
  const credentials = [pending,active,expired,revoked];
  const {page,row,status,errors} = await openCredentials(t,credentials,{list:true});
  assert.deepEqual(await Promise.all(credentials.map(key => status(key).innerText())),['待生效','有效期内','已过期','已撤销']);
  await page.getByRole('columnheader',{name:/工作配置.*浏览器时间/}).waitFor();
  const admissionNotice = page.getByText(/停用应用后，网关逐台确认/);
  assert.match(await admissionNotice.innerText(), /按已发布配置中的凭证、有效期与授权校验/);
  assert.equal(await row(expired).getByRole('button',{name:'轮换',exact:true}).isEnabled(),true);
  assert.equal(await row(revoked).getByRole('button',{name:'轮换',exact:true}).isDisabled(),true);
  const table = await page.getByRole('table').innerText();
  for (const key of credentials) assert.ok(!table.includes(key.accessKey));
  assert.ok(!table.includes('sX91'));
  await row(expired).getByRole('button',{name:'有效期 / 撤销'}).click();
  const editor = page.getByRole('dialog',{name:'编辑凭证窗口'});
  assert.equal(await editor.getByLabel('状态').inputValue(),'Active');
  await editor.getByRole('button',{name:'关闭',exact:true}).click();
  assert.deepEqual(errors,[]);
});

test('an open detail table crosses its exact start and expiry without a refresh or a usage poll', async t => {
  const key = credential(15,'2026-11-22T12:00:01+08:00','2026-11-22T04:00:02.0000001Z');
  const {page,status,errors} = await openCredentials(t,[key],{advanceClock:true});
  assert.equal(await status(key).innerText(),'待生效');
  await page.clock.runFor(999);
  assert.equal(await status(key).innerText(),'待生效');
  await page.clock.runFor(1);
  await status(key).getByText('有效期内',{exact:true}).waitFor();
  await page.clock.runFor(1000);
  assert.equal(await status(key).innerText(),'有效期内');
  await page.clock.runFor(1);
  await status(key).getByText('已过期',{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
});

test('missing or invalid historic window data stays unknown when usage is unavailable', async t => {
  const missing = credential(16,past,null);
  const malformed = credential(17,'2026-02-30T04:00:00Z',future);
  const revoked = credential(18,'not a date',null,'Revoked');
  const {page,row,status,errors} = await openCredentials(t,[missing,malformed,revoked],{usageStatus:503,readOnly:true});
  assert.deepEqual(await Promise.all([missing,malformed,revoked].map(key => status(key).innerText())),
    ['状态未知','状态未知','已撤销']);
  assert.match(await row(missing).getByRole('cell').nth(2).innerText(), /未知/);
  assert.match(await row(malformed).getByRole('cell').nth(2).innerText(), /未知/);
  assert.doesNotMatch(await page.getByRole('table').innerText(), /1970|Invalid Date/);
  assert.equal(await row(missing).getByRole('button',{name:'有效期 / 撤销'}).isDisabled(),true);
  assert.deepEqual(errors,[]);
});

test('an operator can open a malformed historic window to correct its missing date', async t => {
  const key = credential(19,'not a date',future);
  const {page,row,errors} = await openCredentials(t,[key]);
  await row(key).getByRole('button',{name:'有效期 / 撤销'}).click();
  assert.deepEqual(errors,[]);
  const editor = page.getByRole('dialog',{name:'编辑凭证窗口'});
  assert.equal(await editor.getByLabel('生效时间').inputValue(),'');
  assert.notEqual(await editor.getByLabel('失效时间').inputValue(),'');
  assert.equal(await editor.getByLabel('状态').inputValue(),'Active');
});

async function editWindow(t, key, {confirmImpact = false, timezoneId = 'Asia/Shanghai'} = {}) {
  const {page,row,errors} = await openCredentials(t,[key],{timezoneId});
  const writes = [], previews = [];
  const state = {current:{...key}, failNext:false};
  t.after(() => assert.deepEqual(errors,[]));
  const path = '**/api/v1/credentials/' + key.id;
  await page.route('**/api/v1/auth/csrf', route => route.fulfill({json:{token:'fixture-csrf'}}));
  await page.route(path + '/impact', route => {
    previews.push(route.request().postDataJSON());
    return route.fulfill({json:{impactHash:'fixture-impact',lastWorkingCredential:true,
      atRiskVisibleEnvironmentIds:[],publishedImpactUnknown:true}});
  });
  await page.route(path, route => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({json:state.current});
    assert.equal(request.method(),'PUT');
    const body = request.postDataJSON(), etag = request.headers()['if-match'];
    writes.push({body,etag,key:request.headers()['idempotency-key']});
    if (etag !== '"' + state.current.revision + '"') {
      return route.fulfill({status:412,json:{code:'stale_revision',detail:'凭证已更新。'}});
    }
    if (state.failNext) {
      state.failNext = false;
      return route.fulfill({status:503,json:{detail:'请重试本次保存。'}});
    }
    if (confirmImpact && !body.impactConfirmation) return route.fulfill({status:409,
      json:{code:'credential_impact_confirmation_required',detail:'请确认影响。'}});
    const {validFrom,expiresAt,status} = body;
    state.current = {...state.current,validFrom,expiresAt,status,revision:state.current.revision + 1};
    Object.assign(key,state.current);
    return route.fulfill({json:state.current});
  });
  await row(key).getByRole('button',{name:'有效期 / 撤销'}).click();
  const editor = page.getByRole('dialog',{name:'编辑凭证窗口'}), save = editor.getByRole('button',{name:'保存',exact:true});
  return {page,editor,save,state,writes,previews};
}

const preciseStart = '2026-11-21T12:00:37.123456+08:00';
const preciseEnd = '2026-11-23T09:30:42.654321-02:30';

test('changing expiry preserves the complete effective timestamp and its original offset', async t => {
  const {editor,save,writes} = await editWindow(t,credential(20,preciseStart,preciseEnd));
  await editor.getByLabel('失效时间').fill('2026-11-23T20:01');
  await save.click();
  await editor.waitFor({state:'hidden'});
  assert.deepEqual(writes.map(write => write.body),[
    {validFrom:preciseStart,expiresAt:'2026-11-23T12:01:00.000Z',status:'Active'}
  ]);
});

test('retrying a start change keeps the exact restored expiry, payload and idempotency key', async t => {
  const {editor,save,writes,state} = await editWindow(t,credential(21,preciseStart,preciseEnd));
  const expiry = editor.getByLabel('失效时间');
  await expiry.fill('2026-11-23T21:05');
  await expiry.fill('2026-11-23T20:00');
  await editor.getByLabel('生效时间').fill('2026-11-21T12:05');
  state.failNext = true;
  await save.click();
  await editor.getByRole('alert').filter({hasText:'请重试本次保存'}).waitFor();
  await save.click();
  await editor.waitFor({state:'hidden'});
  assert.equal(writes.length,2);
  assert.deepEqual(writes[0].body,{validFrom:'2026-11-21T04:05:00.000Z',expiresAt:preciseEnd,status:'Active'});
  assert.ok(writes[0].key);
  assert.deepEqual(writes[1],writes[0]);
});

test('the untouched expiry stays in the second occurrence of a repeated local hour', async t => {
  const from = '2026-11-01T01:30:37.123456-04:00', end = '2026-11-01T01:30:42.654321-05:00';
  const {editor,save,writes} = await editWindow(t,credential(25,from,end),{timezoneId:'America/New_York'});
  assert.equal(await editor.getByLabel('失效时间').inputValue(),'2026-11-01T01:30');
  await editor.getByLabel('生效时间').fill('2026-11-01T01:45');
  await save.click();
  await editor.waitFor({state:'hidden'});
  assert.deepEqual(writes.map(write => write.body),[
    {validFrom:'2026-11-01T05:45:00.000Z',expiresAt:end,status:'Active'}
  ]);
});

test('revocation retains a one-tick window through impact preview and confirmation', async t => {
  const validFrom = '2026-11-22T12:00:00.0000001+08:00', expiresAt = '2026-11-22T04:00:00.0000002Z';
  const {page,editor,save,writes,previews} = await editWindow(t,credential(22,validFrom,expiresAt),{confirmImpact:true});
  await editor.getByLabel('状态').selectOption('Revoked');
  await save.click();
  const impact = page.getByRole('alertdialog',{name:'确认凭证访问影响'});
  await impact.getByRole('checkbox').check();
  await impact.getByRole('button',{name:'确认风险并保存'}).click();
  await editor.waitFor({state:'hidden'});
  const body = {validFrom,expiresAt,status:'Revoked'};
  assert.deepEqual(previews,[body]);
  assert.deepEqual(writes.map(write => write.body),[body,{...body,
    impactConfirmation:{impactHash:'fixture-impact',confirmCloseAllAccess:true}}]);
});

test('each adopted revision supplies its untouched expiry while keeping the edited local minute', async t => {
  const {editor,save,state,writes} = await editWindow(t,credential(23,preciseStart,preciseEnd));
  await editor.getByLabel('生效时间').fill('2026-11-21T12:05');
  const intermediateEnd = '2026-11-23T11:11:03.012345+01:00';
  const latestEnd = '2026-11-23T04:11:59.7654321-06:00';
  for (const [revision,expiresAt] of [[2,intermediateEnd],[3,latestEnd]]) {
    state.current = {...state.current,revision,expiresAt,validFrom:'2026-11-21T04:05:32.100007Z'};
    await save.click();
    await editor.getByRole('button',{name:'查看最新内容'}).click();
    await editor.locator('pre').filter({hasText:expiresAt}).waitFor();
    await editor.getByRole('button',{name:'保持我的输入，采用最新修订'}).click();
  }
  assert.equal(await editor.getByLabel('生效时间').inputValue(),'2026-11-21T12:05');
  assert.equal(await editor.getByLabel('失效时间').inputValue(),'2026-11-23T18:11');
  await save.click();
  await editor.waitFor({state:'hidden'});
  assert.deepEqual(writes.map(({etag,body}) => [etag,body]),[preciseEnd,intermediateEnd,latestEnd].map((expiresAt,index) =>
    ['"' + (index + 1) + '"',{validFrom:'2026-11-21T04:05:00.000Z',expiresAt,status:'Active'}]));
  assert.ok(writes.every(write => write.key));
  assert.equal(new Set(writes.map(write => write.key)).size,3);
});

test('an edited minute may start a window ending one tick later but cannot end at or before its stored start', async t => {
  const from = '2026-11-22T12:00:00.0000001+08:00', end = '2026-11-22T04:02:00.0000001Z';
  const {page,editor,save,writes} = await editWindow(t,credential(24,from,end));
  const expiry = editor.getByLabel('失效时间');
  await expiry.fill('2026-11-22T12:00');
  await save.click();
  await page.waitForLoadState('networkidle');
  assert.deepEqual(writes,[]);
  await editor.getByRole('alert').filter({hasText:'有效期结束必须晚于开始时间'}).waitFor();
  await expiry.fill('2026-11-22T12:02');
  await editor.getByLabel('生效时间').fill('2026-11-22T12:02');
  await save.click();
  await editor.waitFor({state:'hidden'});
  assert.deepEqual(writes.map(write => write.body),[
    {validFrom:'2026-11-22T04:02:00.000Z',expiresAt:end,status:'Active'}
  ]);
});

async function rotationFixture(t, options = {}) {
  const environments = ['QA','PROD'].map((name,i) => ({id:id(301+i),projectId:project,name,status:'Active'}));
  const old = credential(4001,past,future);
  const global = credential(4002,past,future);
  const bound = {...credential(4003,past,future), bindingMode:'EnvironmentBound', environmentId:environments[0].id};
  const keys = [old,global,bound,credential(4004,'2026-11-15T00:00:00Z',now.toISOString()),
    credential(4005,future,'2026-11-30T00:00:00Z'),credential(4006,past,future,'Revoked'),
    credential(4007,past,'2026-11-22T04:00:02Z')];
  const {page,row,errors} = await openCredentials(t,keys,{environments,rotation:true,...options});
  t.after(() => assert.deepEqual(errors,[]));
  await row(old).getByRole('button',{name:'轮换',exact:true}).click();
  const panel = page.getByRole('region',{name:'凭证轮换向导'});
  const target = panel.getByLabel('轮换目标环境');
  await target.selectOption(environments[0].id);
  return {page,target,old,global,bound,env:environments[1].id,
    next:panel.getByLabel('轮换新凭证'),publish:panel.getByRole('button',{name:'在所选环境打开发布流程'})};
}

test('ordinary rotation excludes expired, non-overlapping and revoked replacements', async t => {
  const {next} = await rotationFixture(t);
  assert.deepEqual(await next.locator('option').evaluateAll(all => all.map(x => x.value)),
    ['',id(4002),id(4003),id(4007)]);
});

test('changing rotation environment drops only incompatible keys and clears URL and release state', async t => {
  const {page,target,next,publish,env,bound,global} = await rotationFixture(t);
  await next.selectOption(bound.id);
  assert.ok(await publish.isEnabled());
  await target.selectOption(env);
  assert.equal(await next.inputValue(),'');
  assert.ok(await publish.isDisabled());
  assert.equal(await next.locator('option[value="'+bound.id+'"]').count(),0);
  assert.equal(new URL(page.url()).searchParams.has('rotationNew'),false);
  await next.selectOption(global.id);
  await target.selectOption(bound.environmentId);
  assert.equal(await next.inputValue(),global.id);
  assert.ok(await publish.isEnabled());
});

test('a stale rotation bookmark never requests rollout evidence for a different environment', async t => {
  const {page,next,publish,old,env,bound} = await rotationFixture(t);
  const proofs=[];
  page.on('request',req=>{if(new URL(req.url()).pathname.endsWith('/credential-rollout'))proofs.push(req.url());});
  const q = new URLSearchParams({rotationOld:old.id,rotationNew:bound.id,rotationEnvironment:env,
    rotationFirst:id(11),rotationSecond:id(12)});
  await page.goto('http://127.0.0.1'+detailPath+'?'+q);
  await next.waitFor();
  await page.waitForLoadState('networkidle');
  assert.ok(await publish.isDisabled());
  assert.deepEqual(proofs,[]);
  assert.deepEqual([...new URL(page.url()).searchParams.keys()].sort(),['rotationEnvironment','rotationOld']);
});

test('ordinary rotation invalidates a selected replacement at the exact expiration boundary', async t => {
  const {page,next,publish} = await rotationFixture(t,{advanceClock:true});
  await next.selectOption(id(4007));
  await page.clock.fastForward(1999);
  assert.ok(await publish.isEnabled());
  await page.clock.fastForward(1);
  assert.equal(await next.inputValue(),'');
  assert.ok(await publish.isDisabled());
});

test('resuming an ordinary rotation retains the historically overlapping key after the old one expired',async t=>{
  const old=credential(5011,'2026-11-01T00:00:00Z',past,'Revoked');
  const current=credential(5012,'2026-11-20T00:00:00Z',future);
  const startsAtEnd=credential(5013,past,future);
  const env={id:id(201),projectId:project,name:'QA',status:'Active'};
  const {page}=await openCredentials(t,[old,current,startsAtEnd],{environments:[env],rotation:true});
  const q=new URLSearchParams({rotationOld:old.id,rotationNew:current.id,rotationEnvironment:env.id,rotationFirst:id(42)});
  const [proof]=await Promise.all([
    page.waitForRequest(req=>new URL(req.url()).pathname.endsWith('/credential-rollout')),
    page.goto('http://127.0.0.1'+detailPath+'?'+q)
  ]);
  const params=new URL(proof.url()).searchParams;
  assert.equal(params.get('newCredentialId'),current.id);
  assert.equal(params.get('stage'),'Overlap');
  const next=page.getByLabel('轮换新凭证');
  assert.equal(await next.inputValue(),current.id);
  assert.equal(await next.locator('option[value="'+startsAtEnd.id+'"]').count(),0);
});

function usageFor(keys, params) {
  const page = Number(params.get('page')), pageSize = Number(params.get('pageSize'));
  const items = keys.slice((page-1)*pageSize,page*pageSize).map(key => ({
    credentialId:key.id, accessKeyLast4:key.accessKey.slice(-4), count:null, coverage
  }));
  return {window:{from:past,to:now.toISOString()}, visibleEnvironmentIds:[], coverage,
    page:{items,total:keys.length,page,pageSize}};
}

for (const count of [50,51,101]) test('credential pages stay distinct with reversed details and failed statistics at '+count, async t => {
  const keys = Array.from({length:count}, (_,i) => credential(100+i,past,future));
  let failing = true;
  const {page,row,errors} = await openCredentials(t,[...keys].reverse(),{
    usagePage:params=>failing && params.get('page')==='2' ? null : usageFor(keys,params)
  });
  const labels = () => page.locator('.wp4-credential-table tbody tr td:first-child code').allTextContents();
  const next = page.getByRole('button',{name:'下一页',exact:true});
  const seen = await labels();
  for (let start=50; start<count; start+=50) {
    const r = page.waitForResponse(res => new URL(res.url()).pathname.endsWith('/credential-usage')
      && new URL(res.url()).searchParams.get('page')===String(start/50+1));
    await next.click();
    await (await r).finished();
    if (start===50) await page.getByRole('alert').filter({hasText:'统计暂不可用'}).waitFor();
    await row(keys[start]).waitFor();
    const current = await labels();
    assert.deepEqual(current,keys.slice(start,start+50).map(k=>'••••'+k.accessKey.slice(-4)));
    seen.push(...current);
    if (start===50) {
      failing=false;
      const table = page.locator('.wp4-credential-table');
      await table.locator('..').locator('..').getByRole('button',{name:'刷新',exact:true}).last().click();
      await page.getByRole('status').filter({hasText:'尚无可用采集'}).waitFor();
      assert.deepEqual(await labels(),current);
    }
  }
  assert.ok(await next.isDisabled());
  assert.deepEqual(seen,keys.map(k=>'••••'+k.accessKey.slice(-4)));
  const last = keys.at(-1);
  const saves=[];
  await page.route('**/api/v1/auth/csrf',r=>r.fulfill({json:{token:'fixture-csrf'}}));
  await page.route('**/api/v1/credentials/*',route=>{
    const req=route.request();
    if(req.method()==='PUT')saves.push(new URL(req.url()).pathname);
    return route.fulfill({json:last});
  });
  await row(last).getByRole('button',{name:'有效期 / 撤销'}).click();
  const editor=page.getByRole('dialog',{name:'编辑凭证窗口'});
  await editor.getByLabel('状态').selectOption('Revoked');
  await editor.getByRole('button',{name:'保存',exact:true}).click();
  await editor.waitFor({state:'hidden'});
  assert.deepEqual(saves,['/api/v1/credentials/'+last.id]);
  assert.deepEqual(errors,[]);
});

for (const mode of ['insert','replace']) test('credential membership change requires refresh without showing an empty page: '+mode,async t=>{
  const keys=Array.from({length:51},(_,i)=>credential(200+i,past,future));
  const rows=keys.slice(0,50);
  if(mode==='replace')rows.push(credential(999,past,future));
  const {page,row,errors}=await openCredentials(t,rows,{usagePage:params=>usageFor(keys,params)});
  if(mode==='replace')await page.getByRole('button',{name:'下一页'}).click();
  await page.getByRole('alert').filter({hasText:/凭证.*刷新/}).waitFor();
  assert.equal(await page.getByText('当前页暂无凭证').count(),0);
  rows.splice(0,rows.length,...keys);
  rows[50]={...rows[50],status:'Revoked',revokedAt:past,revision:2};
  await page.locator('.wp4-credential-table').locator('..').locator('..').getByRole('button',{name:'刷新',exact:true}).last().click();
  await page.getByRole('alert').filter({hasText:/凭证.*刷新/}).waitFor({state:'hidden'});
  if(mode==='insert')await page.getByRole('button',{name:'下一页'}).click();
  await row(keys[50]).waitFor();
  assert.equal(await row(keys[50]).getByRole('button',{name:'轮换',exact:true}).isDisabled(),true);
  assert.deepEqual(errors,[]);
});
