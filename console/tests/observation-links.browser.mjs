import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {after, before, test} from 'node:test';

const {chromium} = createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const dist = process.env.WEBAPI_CONSOLE_DIST;
const origin = 'http://127.0.0.1/observability/';
const api = 'caec1d01-a1cc-44ef-b495-19b8a6f5a9ba';
const end = '2026-11-01T02:00:00.000Z';
const trace = '1234567890abcdef1234567890abcdef';
const button = (page, name) => page.getByRole('button', {name, exact:true});
const params = page => new URL(page.url()).searchParams;
let browser;
before(async () => { browser = await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE}); });
after(async () => { await browser?.close(); });

async function fixture(t,{cursors,log,event,metricsStatus=200,metricsRead=true,historical=false,ranking}={}) {
  const page = await browser.newPage();
  const requests = [], errors = [];
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install();
  await page.route('**/*', route => {
    const {pathname, searchParams:q} = new URL(route.request().url());
    const reply = json => route.fulfill({json});
    if (!pathname.startsWith('/api/v1/')) return route.fulfill({path:join(dist, pathname.startsWith('/assets/') ? pathname.slice(1) : 'index.html')});
    if (pathname === '/api/v1/auth/csrf') return reply({token:'test'});
    if (pathname === '/api/v1/auth/me') return reply({id:'reader', username:'reader', displayName:'读者',
      permissions:[...(metricsRead?['metrics.read']:[]),'log.read','trace.read',...(event?['alert.read']:[])], scopes:[{scope:{organizationId:'org'}, accessMode:'read_only'}]});
    if (pathname === '/api/v1/scope-tree') return reply({organizations:[{id:'org', name:'组织'}],
      projects:[{id:'proj', organizationId:'org', name:'项目'}], environments:[{id:'dev', projectId:'proj', name:'测试'},
        ...(event?[{id:'qa',projectId:'proj',name:'验收'}]:[])]});
    if(event && pathname.endsWith('/notifications'))return reply({items:[],total:0,page:1,pageSize:20});
    if (!pathname.startsWith('/api/v1/observability/')) return route.fulfill({status:404});
    const path = pathname.slice('/api/v1/observability/'.length);
    const body=route.request().method()==='POST'?route.request().postDataJSON():undefined;
    requests.push({path, q, body});
    if(event && path==='alerts')return reply({items:[event],total:1,page:1,pageSize:20});
    if(event && path==='alerts/'+event.id)return reply(event);
    if(path==='metrics' && q.has('destinationId') && metricsStatus!==200)
      return route.fulfill({status:metricsStatus,json:{detail:'该资源不可访问'}});
    if (path === 'logs/export') return route.fulfill({body:'time\r\n', headers:{'Content-Type':'text/csv',
      'X-WebApi-Export-Rows':'0', 'X-WebApi-Export-Truncated':'false', 'X-WebApi-Source-State':'NoData'}});
    if (path.startsWith('traces/')) return route.fulfill({status:404, json:{detail:'NoTrace'}});
    const range = body?.range ?? {start:q.get('start'), end:q.get('end')};
    if (log && (path === 'logs' || path === 'logs/'+log.id)) {
      const data = path === 'logs' ? {items:[log], nextCursor:null, truncated:false} : log;
      return reply({data, range, observedAt:end, coverage:{complete:true, missingNodes:[]}, sourceState:'Available'});
    }
    const data = path.endsWith('metrics') ? {kpis:[], trends:{}, groups:[], totalGroups:0, page:1, pageSize:50, nodeHealth:[], destinationHistoricalOnly:historical && q.has('destinationId'), ...ranking?.(q)}
      : {items:[], nextCursor:cursors ? cursors.get(body?.filter?.cursor??q.get('cursor')) ?? null : q.has('cursor') ? null : 'next', truncated:false};
    return reply({data, range, observedAt:range.end, coverage:{complete:true, missingNodes:[], truncated:false}, sourceState:'Available', sampling:null});
  });
  async function expectRequest(path, action) {
    const waiting = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/observability/' + path);
    const [response] = await Promise.all([waiting, action()]);
    assert.equal(response.status(), 200);
    return new URL(response.url()).searchParams;
  }
  return {page, requests, expectRequest};
}

for (const [path, key, bad, label, good, field] of [
  ['traces','app','not-a-guid','筛选应用',api,'applicationId'],
  ['traces','destination','garbage','筛选后端目标',api,'destinationId'],
  ['logs','trace','1234','筛选 TraceId',trace,'traceId'],
  ['traces','trace','1234','筛选 TraceId',trace,'traceId'],
  ['logs','status','50x','筛选 HTTP 状态','5xx','status']
]) test(path + ' blocks malformed ' + key + ' across reload and history until explicitly corrected', async t => {
  const {page, requests, expectRequest} = await fixture(t);
  const input = page.getByLabel(label);
  const invalid = async () => {
    await page.locator('main h1').waitFor();
    await page.locator('main [role=alert]').waitFor();
    await page.clock.fastForward(31_000);
    await page.waitForLoadState('networkidle');
    assert.deepEqual(requests.map(r => r.path), []);
    assert.equal(params(page).get(key), bad);
    assert.equal(await input.inputValue(), bad);
    if (path === 'logs') assert.ok(await button(page, '导出当前查询').isDisabled());
  };
  await page.goto(origin + path + '?api=' + api + '&' + key + '=' + bad);
  await invalid();
  await page.reload();
  await invalid();
  await input.fill(good);
  if (path === 'logs') assert.ok(await button(page, '导出当前查询').isDisabled());
  const q = await expectRequest(path, () => button(page, path === 'logs' ? '查询日志' : '查询链路').click());
  assert.equal(q.get(field), good);
  assert.equal(q.get('apiId'), api);
  if (path === 'logs') {
    const exported = await expectRequest('logs/export', () => button(page, '导出当前查询').click());
    assert.equal(exported.get(field), good);
    assert.equal(exported.get('apiId'), api);
  } else if (key==='trace') {
    // A corrected trace automatically opens its detail after the list response.
    await page.getByText(/NoTrace · 未找到/).first().waitFor();
    assert.deepEqual(requests.map(r => r.path), ['traces', 'traces/' + trace]);
  }
  requests.length = 0;
  await page.goBack();
  await invalid();
  const forward = await expectRequest(path, () => page.goForward());
  assert.equal(forward.get(field), good);
});

for (const key of ['api', 'app', 'destination']) test('metrics blocks bad ' + key + ' until reset', async t => {
  const {page, requests, expectRequest} = await fixture(t);
  await page.goto(origin + 'metrics?range=6h&end=' + end + '&' + key + '=bad');
  await page.locator('main h1').waitFor();
  await page.clock.fastForward(31_000);
  await page.waitForLoadState('networkidle');
  assert.equal(requests.length, 0);
  assert.equal(params(page).get(key), 'bad');
  await page.locator('main [role=alert]').waitFor();
  const q = await expectRequest('metrics', () => button(page, '重置筛选').click());
  assert.equal(q.get('end'), end);
  assert.equal(params(page).has(key), false);
});

test('metrics keeps valid application and destination constraints on refresh', async t => {
  const {page, expectRequest} = await fixture(t);
  const destination = '4faffe6d-41bf-49f0-8577-451aa22d24be';
  const initial = await expectRequest('metrics', () => page.goto(origin + 'metrics?app=' + api + '&destination=' + destination));
  const refreshed = await expectRequest('metrics', () => button(page, '刷新窗口').click());
  for (const q of [initial, refreshed]) {
    assert.equal(q.get('applicationId'), api);
    assert.equal(q.get('destinationId'), destination);
  }
});

test('reset is required before querying with an unknown decision', async t => {
  const {page, requests, expectRequest} = await fixture(t);
  await page.goto(origin + 'logs?decision=Unlisted&end=' + end);
  await page.locator('main h1').waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal(requests.length, 0);
  assert.ok(await button(page, '导出当前查询').isDisabled());
  await page.locator('main [role=alert]').waitFor();
  const q = await expectRequest('logs', () => button(page, '重置筛选').click());
  assert.equal(q.has('policyDecision'), false);
  assert.equal(params(page).has('decision'), false);
  assert.equal(q.get('end'), end);
});

for (const [path, search] of [
  ...['metrics','logs','traces'].flatMap(path => [[path,'end=2026-02-30T12:00:00Z'],[path,'end=0']]),
  ['logs','trace=' + '0'.repeat(32)], ['logs','duration=200&maxDuration=100'],
  ['traces','outcome=Failed'], ['logs','duration=oops'], ['metrics','end=invalid'],
  ['logs','status=200&status=50x'], ['logs','keyword=' + 'x'.repeat(257)]
]) test(path + ' requires correction or reset for ' + search.slice(0, 32), async t => {
  const {page, requests, expectRequest} = await fixture(t);
  await page.goto(origin + path + '?' + search);
  await page.locator('main h1').waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal(requests.length, 0);
  if (path === 'logs') assert.ok(await button(page, '导出当前查询').isDisabled());
  await page.locator('main [role=alert]').waitFor();
  const q = await expectRequest(path, () => button(page, '重置筛选').click());
  assert.ok(q.get('end'));
  for (const key of ['status','traceId','outcome','minDurationMs','maxDurationMs','keyword']) assert.ok(!q.has(key));
});

test('an invalid edit cannot export the previously applied query', async t => {
  const {page, expectRequest} = await fixture(t);
  await expectRequest('logs', () => page.goto(origin + 'logs?status=5xx&end=' + end));
  await page.waitForLoadState('networkidle');
  const exportButton = button(page, '导出当前查询');
  assert.ok(await exportButton.isEnabled());
  await page.getByLabel('筛选 HTTP 状态').fill('50x');
  assert.ok(await exportButton.isDisabled());
  await page.locator('main form [role=alert]').waitFor();
  await page.getByLabel('筛选 HTTP 状态').fill('503');
  await page.locator('main form [role=alert]').waitFor({state:'detached'});
});

for (const path of ['logs','traces']) test(path + ' retains every policy decision on navigation, paging and log export', async t => {
  const {page, expectRequest} = await fixture(t);
  const decisions = ['Allowed','Exceeded','StoreRejected','Bypass','HalfOpenProbe','OpenRejected','CacheSkipped',
    'Rejected','Preflight','Applied','Hit','Miss','Stored','Retried','Exhausted'];
  await page.goto(origin + path + '?decision=CacheSkipped&end=' + end);
  const select = page.getByLabel('策略决策');
  await select.waitFor();
  const values = await select.locator('option').evaluateAll(options => options.map(o => o.value).filter(Boolean));
  assert.deepEqual(values.sort(), [...decisions].sort());
  const first = await expectRequest(path, () => page.reload());
  assert.equal(first.get('policyDecision'), 'CacheSkipped');
  assert.equal(await select.inputValue(), 'CacheSkipped');
  for (const decision of decisions) {
    await select.selectOption(decision);
    const initial = await expectRequest(path, () => button(page, path === 'logs' ? '查询日志' : '查询链路').click());
    assert.equal(initial.get('policyDecision'), decision);
    assert.equal(params(page).get('decision'), decision);
    const next = await expectRequest(path, () => button(page, '下一页').click());
    assert.equal(next.get('policyDecision'), decision);
    assert.equal(next.get('cursor'), 'next');
    if (path === 'logs') {
      const exported = await expectRequest('logs/export', () => button(page, '导出当前查询').click());
      assert.equal(exported.get('policyDecision'), decision);
      assert.ok(!exported.has('cursor'));
    }
    const previous = await expectRequest(path, () => button(page, '上一页').click());
    assert.equal(previous.get('policyDecision'), decision);
    assert.ok(!previous.has('cursor'));
    assert.equal(await select.inputValue(), decision);
  }
});

for (const [app,destination] of [[true,false],[false,true],[true,true],[false,false]]) {
  test('Trace from API monitoring preserves the application '+app+' and destination '+destination+' through paging',async t=>{
    const {page,expectRequest}=await fixture(t);
    const appId='4faffe6d-41bf-49f0-8577-451aa22d24be', destId='1c0d0599-3b86-44dd-b354-95d35ddc9aac';
    const link=new URL(origin+'apis/'+api+'?range=6h&end='+end);
    if(app)link.searchParams.set('app',appId);
    if(destination)link.searchParams.set('destination',destId);
    const metrics=await expectRequest('apis/'+api+'/metrics',()=>page.goto(link.href));
    const list=await expectRequest('traces',()=>page.getByRole('link',{name:/查找调用链/}).click());
    for(const [name,id] of [['applicationId',app?appId:null],['destinationId',destination?destId:null]]) {
      assert.equal(metrics.get(name),id);
      assert.equal(list.get(name),id);
    }
    assert.equal(list.get('apiId'),api);
    assert.equal(list.get('environmentId'),'dev');
    assert.equal(list.get('end'),end);
    assert.equal(list.get('start'),metrics.get('start'));
    assert.equal(await page.getByLabel('筛选应用').inputValue(),app?appId:'');
    assert.equal(await page.getByLabel('筛选后端目标').inputValue(),destination?destId:'');
    const next=await expectRequest('traces',()=>button(page,'下一页').click());
    for(const key of ['applicationId','destinationId','apiId','environmentId','start','end'])
      assert.equal(next.get(key),list.get(key));
    assert.equal(next.get('cursor'),'next');
    const reset=await expectRequest('traces',()=>button(page,'重置筛选').click());
    for(const key of ['applicationId','destinationId','apiId','cursor'])assert.equal(reset.has(key),false);
  });
}

function alertEvent(resourceType='Destination') {
  return {id:'476ead9a-2757-44c1-acec-de3276ff92f4',scope:{organizationId:'org',projectId:'proj',environmentId:'qa'},
    resourceType,resourceId:resourceType==='Environment'?null:api,status:'Open',severity:'Warning',revision:1,
    ruleSummary:'慢调用告警',message:'请检查告警对象',startedAt:end,evaluationState:'Known',transitions:[]};
}
for (const status of [200,404,403]) test('destination alert keeps the exact target and explicit environment fallback on '+status,async t=>{
  const {page,requests,expectRequest}=await fixture(t,{event:alertEvent(),metricsStatus:status});
  await page.goto(origin+'alerts');
  await button(page,'慢调用告警').click();
  await page.getByText('请检查告警对象',{exact:true}).waitFor();
  assert.ok((await page.locator('main').innerText()).includes(api));
  assert.ok(await page.getByRole('button',{name:/查看关联环境指标/}).isVisible());
  const wait=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/v1/observability/metrics');
  await page.getByRole('button',{name:/查看后端指标/}).click();
  const response=await wait;
  assert.equal(response.status(),status);
  const q=new URL(response.url()).searchParams;
  assert.equal(q.get('environmentId'),'qa');
  assert.equal(q.get('destinationId'),api);
  assert.equal(params(page).get('destination'),api);
  if(status!==200)await page.getByText(/后端.*退役.*可见/).first().waitFor();
  assert.equal(requests.filter(r=>r.path==='metrics'&&!r.q.has('destinationId')).length,0);
  const broad=await expectRequest('metrics',()=>button(page,'查看环境指标').click());
  assert.equal(broad.has('destinationId'),false);
  assert.equal(broad.get('environmentId'),'qa');
});
for(const type of ['Api','Environment'])test('alert navigation keeps the existing '+type+' scope',async t=>{
  const {page,expectRequest}=await fixture(t,{event:alertEvent(type)});
  await page.goto(origin+'alerts');
  await button(page,'慢调用告警').click();
  const isApi=type==='Api';
  const q=await expectRequest(isApi?'apis/'+api+'/metrics':'metrics',
    ()=>page.getByRole('button',{name:/查看关联环境指标/}).click());
  assert.equal(q.get('environmentId'),'qa');
  assert.equal(q.has('destinationId'),false);
  assert.equal(q.get('apiId'),isApi?api:null);
});
test('an alert reader without metrics permission cannot navigate to backend metrics',async t=>{
  const {page,requests}=await fixture(t,{event:alertEvent(),metricsRead:false});
  await page.goto(origin+'alerts');
  await button(page,'慢调用告警').click();
  await page.getByText('请检查告警对象',{exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:/查看.*指标/}).count(),0);
  assert.ok(!requests.some(r=>r.path.endsWith('metrics')));
});

test('retired backend alert labels historical metrics without implying current health',async t=>{
  const {page,expectRequest}=await fixture(t,{event:alertEvent(),historical:true});
  await page.goto(origin+'alerts');
  await button(page,'慢调用告警').click();
  const q=await expectRequest('metrics',()=>page.getByRole('button',{name:/查看后端指标/}).click());
  assert.equal(q.get('destinationId'),api);
  await page.getByText(/后端.*仅.*历史/).first().waitFor();
  await expectRequest('metrics',()=>button(page,'查看环境指标').click());
  assert.equal(await page.getByText(/后端.*仅.*历史/).count(),0);
});

test('a missing destination keeps the environment option without opening a broad query',async t=>{
  const {page,requests}=await fixture(t,{event:{...alertEvent(),resourceId:null}});
  await page.goto(origin+'alerts');
  await button(page,'慢调用告警').click();
  await page.getByText('请检查告警对象',{exact:true}).waitFor();
  assert.match(await page.locator('main').innerText(),/后端.*不可见/);
  assert.equal(await page.getByRole('button',{name:/查看后端指标/}).count(),0);
  assert.ok(await page.getByRole('button',{name:/查看关联环境指标/}).isVisible());
  assert.ok(!requests.some(r=>r.path.endsWith('metrics')));
});

for (const via of ['row','drawer']) {
  for (const scope of ['application','destination','both','neither']) {
    test('log '+via+' keeps '+scope+' filter in trace search and detail', async t => {
      const app = '4faffe6d-41bf-49f0-8577-451aa22d24be', destination = '1c0d0599-3b86-44dd-b354-95d35ddc9aac';
      const log = {id:'ee66d536-3f14-403a-a3f4-caa3b53760ee', apiId:api, traceId:trace, environmentId:'dev',
        applicationKey:app, destinationId:destination, time:end, status:503, durationMs:3,
        method:'GET', pathTemplate:'/orders', outcome:'Completed', policyDecisions:[]};
      const {page, requests, expectRequest} = await fixture(t,{log});
      const link = new URL(origin+'logs?range=6h&end='+end+'&api='+api+'&cursor=next&page=2&status=503&keyword=orders&maxDuration=90');
      if (scope==='application' || scope==='both') link.searchParams.set('app',app);
      if (scope==='destination' || scope==='both') link.searchParams.set('destination',destination);
      const logs = await expectRequest('logs',()=>page.goto(link.href));
      if (via==='drawer') await expectRequest('logs/'+log.id,()=>button(page,'查看详情').click());
      const target = via==='drawer' ? page.getByRole('link',{name:/打开此请求调用链/}) : page.locator('td a[href*="observability/traces"]');
      const list = await expectRequest('traces',()=>target.click());
      await page.getByText(/NoTrace · 未找到/).first().waitFor();
      const detail = requests.find(r=>r.path==='traces/'+trace).q;
      assert.equal(list.get('traceId'),trace);
      for (const q of [logs,list,detail]) {
        assert.equal(q.get('applicationId'),link.searchParams.get('app'));
        assert.equal(q.get('destinationId'),link.searchParams.get('destination'));
        assert.equal(q.get('apiId'),api);
        assert.equal(q.get('environmentId'),'dev');
        assert.equal(q.get('start'),logs.get('start'));
        assert.equal(q.get('end'),end);
      }
      for (const key of ['cursor','status','keyword','maxDuration']) {
        assert.equal(params(page).has(key),false);
        assert.equal(list.has(key),false);
      }
    });
  }
}

for (const path of ['logs','traces']) {
  for (const route of ['back','forward','first','buttons']) {
    test(path+' cursor navigation after '+route, async t => {
      const cursors = new Map([[null,'second'],['second','third']]);
      const {page,expectRequest} = await fixture(t,{cursors});
      const prev = button(page,'上一页');
      async function go(action,cursor) {
        const q = await expectRequest(path,action);
        assert.equal(q.get('cursor'),cursor);
        assert.equal(q.get('end'),end);
        assert.equal(q.get('apiId'),api);
      }
      const next = () => button(page,'下一页').click();
      const previous = () => prev.click();
      await go(()=>page.goto(origin+path+'?api='+api+'&range=6h&end='+end),null);
      await go(next,'second');
      if (route==='first') {
        await go(()=>page.goBack(),null);
      } else {
        await go(next,'third');
        if (route==='back') await go(()=>page.goBack(),'second');
        else {
          if (route==='forward') {
            await go(()=>page.goBack(),'second');
            await go(()=>page.goBack(),null);
            await go(()=>page.goForward(),'second');
            await go(()=>page.goForward(),'third');
          }
          await go(previous,'second');
        }
        await go(previous,null);
      }
      await page.getByRole('button',{name:'下一页',disabled:false}).waitFor();
      assert.equal(await prev.isDisabled(),true);
    });
  }
}

const otherApi = 'bb4e44bc-86fa-4bcc-bcce-6df780a6e8c5';

test('API path conflict blocks queries across reload until the conflicting filter is cleared', async t => {
  const {page,requests,expectRequest} = await fixture(t);
  await page.goto(origin+'apis/'+api+'?api='+otherApi+'&app='+api+'&end='+end);
  for (const reload of [false,true]) {
    if (reload) await page.reload();
    await page.waitForLoadState('networkidle');
    assert.equal(requests.length,0);
    assert.match(await page.getByRole('alert').innerText(),/API.*不一致/);
  }
  const q = await expectRequest('apis/'+api+'/metrics',()=>button(page,'清除冲突的 API 筛选').click());
  assert.equal(params(page).has('api'),false);
  assert.equal(q.get('apiId'),api);
  assert.equal(q.get('applicationId'),api);
  assert.equal(q.get('end'),end);
});

test('API path accepts matching IDs regardless of case and links without a query ID', async t => {
  const {page,expectRequest} = await fixture(t);
  for (const suffix of ['', '&api='+api, '&api='+api.toUpperCase()]) {
    const q = await expectRequest('apis/'+api+'/metrics',()=>page.goto(origin+'apis/'+api+'?end='+end+suffix));
    assert.equal(q.get('apiId'),api);
  }
});

test('metrics drill-down keeps supported scope without hidden log or trace filters', async t => {
  const {page,expectRequest} = await fixture(t);
  const url=origin+'metrics?range=6h&end='+end+'&app='+api+'&destination='+otherApi+
    '&status=503&keyword=orders&policy='+api+'&decision=Hit&trace='+trace+'&outcome=Error&duration=10&maxDuration=80';
  for (const path of ['logs','traces']) {
    await expectRequest('metrics',()=>page.goto(url));
    const q=await expectRequest(path,()=>page.locator('.ob-footer-links a[href*="/observability/'+path+'"]').click());
    assert.equal(q.get('applicationId'),api);
    assert.equal(q.get('destinationId'),otherApi);
    assert.equal(q.get('end'),end);
    for (const key of ['status','keyword','policyId','policyDecision','traceId','outcome','minDurationMs','maxDurationMs'])
      assert.equal(q.has(key),false,key);
  }
});

test('reset on metrics removes invalid filters including foreign duration bounds', async t => {
  const {page,requests,expectRequest} = await fixture(t);
  await page.goto(origin+'metrics?app=invalid&duration=200&maxDuration=100&end='+end);
  await page.getByRole('alert').waitFor();
  assert.equal(requests.length,0);
  const q=await expectRequest('metrics',()=>button(page,'重置筛选').click());
  assert.equal(q.get('end'),end);
  for(const key of ['app','duration','maxDuration']) assert.ok(!params(page).has(key));
  await expectRequest('metrics',()=>page.reload());
});

for (const path of ['logs','traces']) {
  test(path+' reload on page three retains the actual predecessor', async t => {
    const cursors = new Map([[null,'second'],['second','third']]);
    const {page,expectRequest} = await fixture(t,{cursors});
    await expectRequest(path,()=>page.goto(origin+path+'?end='+end+'&api='+api));
    for(const cursor of ['second','third']){
      const q=await expectRequest(path,()=>button(page,'下一页').click());
      assert.equal(q.get('cursor'),cursor);
    }
    await expectRequest(path,()=>page.reload());
    for(const cursor of ['second',null]){
      const q=await expectRequest(path,()=>button(page,'上一页').click());
      assert.equal(q.get('cursor'),cursor);
      assert.equal(q.get('apiId'),api);
      assert.equal(q.get('end'),end);
    }
  });

  test(path+' direct cursor link explicitly offers first page without known history',async t=>{
    const {page,expectRequest}=await fixture(t);
    await expectRequest(path,()=>page.goto(origin+path+'?cursor=third&page=3&api='+api+'&end='+end));
    assert.equal(await button(page,'上一页').count(),0);
    const q=await expectRequest(path,()=>button(page,'回到首页').click());
    assert.equal(q.has('cursor'),false);
    assert.equal(q.get('apiId'),api);
    assert.equal(q.get('end'),end);
  });
}

test('direct cursor link cannot reuse a different query after history replacement',async t=>{
  const {page,expectRequest}=await fixture(t,{cursors:new Map([[null,'second'],['second','third']])});
  await expectRequest('logs',()=>page.goto(origin+'logs?end='+end));
  for(let i=0;i<2;i++) await expectRequest('logs',()=>button(page,'下一页').click());
  await page.evaluate(()=>history.replaceState(history.state,'',location.href+'&status=503'));
  await expectRequest('logs',()=>page.reload());
  const q=await expectRequest('logs',()=>button(page,'回到首页').click());
  assert.equal(q.get('status'),'503');
  assert.ok(!q.has('cursor'));
});

test('valid unapplied log edits block export until applied or reverted', async t=>{
  const {page,expectRequest,requests}=await fixture(t);
  await expectRequest('logs',()=>page.goto(origin+'logs?end='+end));
  const field=page.getByLabel('筛选 HTTP 状态'), download=button(page,'导出当前查询');
  await field.fill('503');
  assert.ok(await download.isDisabled());
  await page.getByText(/筛选条件尚未应用/).waitFor();
  await field.fill('');
  assert.ok(await download.isEnabled());
  await field.fill('503');
  await expectRequest('logs',()=>button(page,'查询日志').click());
  const q=await expectRequest('logs/export',()=>download.click());
  assert.equal(q.get('status'),'503');
  await field.fill('');
  assert.ok(await download.isDisabled());
  await expectRequest('logs',()=>button(page,'重置筛选').click());
  assert.ok(!(await expectRequest('logs/export',()=>download.click())).has('status'));
  assert.equal(requests.filter(r=>r.path==='logs/export').length,2);
});

test('unapplied IP changes cannot export old results and never enter navigation state',async t=>{
  const {page,expectRequest,requests}=await fixture(t,{cursors:new Map([[null,'second'],['second','third']])});
  await expectRequest('logs',()=>page.goto(origin+'logs?end='+end));
  const field=page.getByLabel('精确 IP'),download=button(page,'导出当前查询');
  const ip='192.0.2.4';
  await field.fill(ip);
  assert.ok(await download.isDisabled());
  await expectRequest('logs/query',()=>button(page,'查询日志').click());
  await expectRequest('logs/export',()=>download.click());
  assert.equal(requests.at(-1).body.filter.ip,ip);
  await field.fill('');
  assert.ok(await download.isDisabled());
  await field.fill(ip);
  for(let i=0;i<2;i++) await expectRequest('logs/query',()=>button(page,'下一页').click());
  assert.ok(!page.url().includes(ip));
  assert.ok(!(await page.evaluate(()=>JSON.stringify(history.state))).includes(ip));
  assert.ok(await page.evaluate(()=>history.state.webapiPage===undefined));
});

test('ranking links keep the requested sortable metric visible and omit policy-only sorts', async t=>{
  const {page,expectRequest}=await fixture(t);
  const sort=page.getByLabel('指标排序',{exact:true});
  for(const key of ['success_ratio','request_rps','latency_p50_ms','error_4xx_ratio','circuit_rejected_count','rate_limit_store_unavailable_count']){
    const q=await expectRequest('metrics',()=>page.goto(origin+'metrics?sort='+key+'&end='+end));
    const expected=key.endsWith('_count')?'request_count':key;
    assert.equal(q.get('sortBy'),expected);
    assert.equal(await sort.inputValue(),expected);
    assert.equal(params(page).get('sort'),expected);
    const heading={latency_p50_ms:'P50 延迟',error_4xx_ratio:'4xx 占比'}[key];
    if(heading)assert.equal(await page.getByRole('columnheader',{name:heading,exact:true}).count(),1);
    if(expected!==key)assert.equal(await sort.locator('option[value="'+key+'"]').count(),0);
  }
});
test('ranking status links and group switches never request a missing histogram',async t=>{
  const {page,expectRequest}=await fixture(t);
  const group=page.getByLabel('指标分组',{exact:true});
  const sort=page.getByLabel('指标排序',{exact:true});
  for(const key of ['latency_p95_ms','latency_p99_ms']){
    const start=await expectRequest('metrics',()=>page.goto(origin+'metrics?group=Application&sort='+key+'&end='+end));
    assert.equal(start.get('sortBy'),key);
    const changed=await expectRequest('metrics',()=>group.selectOption('Status'));
    assert.equal(changed.get('sortBy'),'request_count');
    assert.equal(params(page).get('sort'),'request_count');
    assert.equal(await sort.locator('option[value^="latency"]').count(),0);
    assert.equal(await page.getByText(/慢调用排序/).count(),0);
    const direct=await expectRequest('metrics',()=>page.goto(origin+'metrics?group=Status&sort='+key+'&end='+end));
    assert.equal(direct.get('sortBy'),'request_count');
    assert.equal(await sort.inputValue(),'request_count');
    assert.equal(params(page).get('sort'),'request_count');
  }
});
test('ranking scope shows and independently clears API and application while preserving destination and range',async t=>{
  const {page,expectRequest}=await fixture(t);
  const app='4faffe6d-41bf-49f0-8577-451aa22d24be',dest='1c0d0599-3b86-44dd-b354-95d35ddc9aac';
  await expectRequest('apis/'+api+'/metrics',()=>page.goto(origin+'metrics?range=6h&page=3&api='+api+'&app='+app+'&destination='+dest+'&end='+end));
  for(const id of [api,app])assert.equal(await page.getByText(id,{exact:true}).isVisible(),true);
  const q=await expectRequest('metrics',()=>button(page,'清除 API 筛选').click());
  assert.equal(q.has('apiId'),false);
  assert.equal(q.get('applicationId'),app);
  const cleared=await expectRequest('metrics',()=>button(page,'清除应用筛选').click());
  assert.equal(cleared.has('applicationId'),false);
  assert.equal(cleared.has('apiId'),false);
  for(const result of [q,cleared]){
    assert.equal(result.get('page'),'1');
    assert.equal(result.get('destinationId'),dest);
    assert.equal(Date.parse(result.get('end')),Date.parse(end));
    assert.equal(Date.parse(result.get('start')),Date.parse(end)-6*3600000);
  }
});
test('ranking fractional page gets replaced before requesting metrics', async t=>{
  const {page,expectRequest}=await fixture(t);
  const result=await expectRequest('metrics',()=>page.goto(origin+'metrics?page=1.5&end='+end));
  assert.equal(result.get('page'),'1');
  assert.equal(params(page).get('page'),'1');
});

for(const [path,total,requested,last] of [
  ['metrics',51,999999,2],['apis/'+api,0,8,1],['metrics',100,2,2]
])test('ranking page respects returned group count on '+path+' total '+total,async t=>{
  const {page,requests}=await fixture(t,{ranking:q=>{
    const page=Number(q.get('page'));
    return {page,totalGroups:total,groups:total&&page===last?[{key:'200',name:'HTTP 200',values:[{metric:'request_count',value:17}]}]:[]};
  }});
  const query=new URLSearchParams({range:'6h',end,group:'Status',sort:'request_count',app:api,page:String(requested)});
  await page.goto(origin+path+'?'+query);
  await page.waitForLoadState('networkidle');
  assert.equal(params(page).get('page'),String(last));
  assert.equal(new URL(page.url()).pathname,'/observability/'+path);
  const calls=requests.filter(r=>r.path=== (path==='metrics'?'metrics':path+'/metrics'));
  assert.deepEqual(calls.map(r=>r.q.get('page')),requested===last?[String(last)]:[String(requested),String(last)]);
  for(const {q} of calls){
    assert.equal(q.get('applicationId'),api);
    assert.equal(q.get('end'),end);
    assert.equal(q.get('groupBy'),'Status');
    assert.equal(q.get('sortBy'),'request_count');
  }
  assert.equal(await page.locator('.pagination div span').innerText(),String(last));
  assert.equal(await button(page,'下一页').isDisabled(),true);
  assert.equal(await button(page,'上一页').isDisabled(),last===1);
  assert.equal(await page.getByRole('table').filter({has:page.getByRole('columnheader',{name:'资源',exact:true})}).locator('tbody tr').count(),total?1:0);
  assert.equal(await page.evaluate(()=>history.state.webapiIndex),0);
});

test('ranking page respects a shrinking result on automatic refresh without a history loop',async t=>{
  let totalGroups=101;
  const {page,requests}=await fixture(t,{ranking:q=>({page:Number(q.get('page')),totalGroups})});
  await page.goto(origin+'metrics?api='+api+'&page=3&group=Application&end='+end);
  await page.locator('.pagination div span').filter({hasText:'3'}).waitFor();
  const path='apis/'+api+'/metrics';
  totalGroups=51;
  await page.clock.fastForward(30001);
  await page.waitForURL(url=>url.searchParams.get('page')==='2');
  await page.locator('.pagination div span').filter({hasText:'2'}).waitFor();
  assert.equal(params(page).get('api'),api);
  assert.equal(params(page).get('group'),'Application');
  assert.deepEqual(requests.filter(r=>r.path===path).map(r=>r.q.get('page')),['3','3','2']);
  assert.equal(await page.evaluate(()=>history.state.webapiIndex),0);
});
