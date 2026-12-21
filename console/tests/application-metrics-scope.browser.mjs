import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {after, before, test} from 'node:test';

const {chromium} = createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const dist = process.env.WEBAPI_CONSOLE_DIST;
const app = '00000000-0000-4000-8000-000000000001';
const organizationId = 'org';
const projects = ['alpha', 'beta'].map(id => ({id, organizationId, name:id, status:'Active'}));
const environments = projects.flatMap(p => ['dev', 'qa'].map(code => ({
  id:p.id + '-' + code, projectId:p.id, name:p.name + ' ' + code, status:'Active'
})));
let browser;
before(async () => { browser = await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE}); });
after(async () => { await browser?.close(); });

async function metricsPage(t, projectId, environmentId, {logRead=true}={}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(6000);
  await page.addInitScript(({projectId, environmentId}) => {
    localStorage.setItem('core-organization', 'org');
    localStorage.setItem('core-project', projectId);
    localStorage.setItem('core-environment', environmentId);
  }, {projectId, environmentId});
  const envelope = data => ({sourceState:'NoData', observedAt:null, sampling:null,
    coverage:{complete:true, missingNodes:[], reason:null, truncated:false}, data});
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    const reply = json => route.fulfill({json});
    if (path.startsWith('/assets/')) return route.fulfill({path:join(dist, path.slice(1))});
    if (!path.startsWith('/api/v1/')) return route.fulfill({path:join(dist, 'index.html')});
    if (path === '/api/v1/auth/me') return reply({id:'reader', username:'reader', displayName:'测试用户',
      permissions:['app.read','metrics.read',...(logRead?['log.read']:[]),'trace.read'], scopes:[{scope:{organizationId}, accessMode:'read_only'}]});
    if (path === '/api/v1/scope-tree') return reply({organizations:[{id:organizationId, name:'组织', status:'Active'}], projects, environments});
    if (path === '/api/v1/applications/' + app) return reply({
      application:{id:app, organizationId, projectId:null, code:'SHARED', name:'组织共享应用', status:'Active', revision:1},
      credentials:[], permissions:[], runningConfigVersions:{}
    });
    if (path === '/api/v1/applications/' + app + '/credential-usage') return reply({
      coverage:{state:'Unknown', coverageStart:null, completeThrough:null, missingNodes:[], gaps:[], reason:'Fixture'},
      page:{items:[], total:0, page:1, pageSize:50}
    });
    if (path === '/api/v1/observability/metrics') return reply(envelope({kpis:[], trends:{}, groups:[]}));
    if (path === '/api/v1/observability/logs' || path === '/api/v1/observability/traces') return reply(envelope({items:[], nextCursor:null, truncated:false}));
    return reply({items:[], total:0, page:1, pageSize:50});
  });
  return page;
}

async function openMetrics(t, projectId, environmentId) {
  const page = await metricsPage(t, projectId, environmentId);
  await page.goto('http://127.0.0.1/applications/' + app);
  await page.getByLabel('当前项目').getByRole('option', {name:projectId, exact:true}).waitFor({state:'attached'});
  await page.getByRole('button', {name:'Metrics', exact:true}).click();
  return page;
}

test('shared application metrics open in the selected workspace project and environment', async t => {
  const page = await openMetrics(t, 'beta', 'beta-qa');
  assert.equal(await page.getByLabel('应用指标项目').inputValue(), 'beta');
  assert.equal(await page.getByLabel('应用指标环境').inputValue(), 'beta-qa');
});

test('opening access logs carries the project, environment and shared application from the metrics view', async t => {
  const page = await openMetrics(t, 'alpha', 'alpha-dev');
  await page.getByLabel('应用指标项目').selectOption('beta');
  await page.getByLabel('应用指标环境').selectOption('beta-qa');
  const [request] = await Promise.all([
    page.waitForRequest(req => new URL(req.url()).pathname === '/api/v1/observability/logs'),
    page.getByText('查看应用访问日志', {exact:false}).click()
  ]);
  const params = new URL(request.url()).searchParams;
  assert.deepEqual([params.get('projectId'), params.get('environmentId'), params.get('applicationId')],
    ['beta', 'beta-qa', app]);
});

const ordersApi = 'aaaaaaaa-0000-4000-8000-000000000001';
const billingApi = 'bbbbbbbb-0000-4000-8000-000000000002';
const destination = 'dddddddd-0000-4000-8000-000000000003';
const fixedRange = {start:'2026-11-01T00:00:00.000Z', end:'2026-11-01T06:00:00.000Z'};
const detail = '/observability/apis/' + ordersApi;
const overview = '/observability/metrics';

for (const {name, path, query, group, rowId, expectedApi} of [
  {name:'HTTP 503 on API detail with application and destination filters', path:detail,
    query:{api:billingApi, app, destination}, group:'Status', rowId:'503', expectedApi:ordersApi},
  {name:'HTTP 204 across authorized environments', path:overview, query:{api:billingApi, all:'true'},
    group:'Status', rowId:'204', expectedApi:billingApi},
  {name:'application on API detail', path:detail, group:'Application', rowId:app, expectedApi:ordersApi},
  {name:'destination on API detail with a different API in the URL query', path:detail, query:{api:billingApi},
    group:'Destination', rowId:destination, expectedApi:ordersApi},
  {name:'destination on the API-filtered overview', path:overview, query:{api:ordersApi, all:'true'},
    group:'Destination', rowId:destination, expectedApi:ordersApi},
  {name:'application on the unfiltered overview', path:overview, group:'Application', rowId:app, expectedApi:null},
  {name:'API on the unfiltered overview', path:overview, group:'Api', rowId:billingApi, expectedApi:billingApi}
]) {
  test('ranking row opens the matching access logs for ' + name, async t => {
    const page = await metricsPage(t, 'alpha', 'alpha-qa');
    const envelope = data => ({sourceState:'Available', range:fixedRange, observedAt:fixedRange.end, sampling:null,
      coverage:{complete:true, missingNodes:[], reason:null, truncated:false}, data});
    await page.route(url => url.pathname.startsWith('/api/v1/observability/') && url.pathname.endsWith('/metrics'),
      route => route.fulfill({json:envelope({kpis:[], trends:{}, nodeHealth:[], page:2, pageSize:50, totalGroups:51,
        groups:[{key:rowId, name:'所选资源', values:[]}]})}));

    const status = group==='Status'?rowId:null;
    const logs = [ordersApi, billingApi].map(apiId => ({
      id:apiId, time:fixedRange.end, environmentId:'alpha-qa', apiId, applicationKey:app, destinationId:destination,
      method:'GET', pathTemplate:apiId===ordersApi?'/orders':'/billing', status:status?Number(status):200, durationMs:5, outcome:'Success',
      requestId:apiId, traceId:null, maskedIp:'', nodeName:'qa', configVersion:1, deploymentSequence:1, policyDecisions:[]
    }));
    if (status) logs.push({...logs.find(row => row.apiId===expectedApi), id:'other-status', status:200});
    await page.route('**/api/v1/observability/logs?*', route => {
      const params = new URL(route.request().url()).searchParams;
      const items = logs.filter(row => (!params.has('apiId') || row.apiId===params.get('apiId')) &&
        (!params.has('status') || String(row.status)===params.get('status')));
      return route.fulfill({json:envelope({items, nextCursor:null, truncated:false})});
    });
    const search = new URLSearchParams({group, range:'6h', end:fixedRange.end, page:'2', cursor:'previous-page', ...query});
    const metricsRequests=[];
    page.on('request',req=>{
      const url=new URL(req.url());
      if(url.pathname.startsWith('/api/v1/observability/')&&url.pathname.endsWith('/metrics'))metricsRequests.push(url);
    });
    await page.goto('http://127.0.0.1' + path + '?' + search);
    if(path===detail && query?.api && query.api!==ordersApi){
      await page.getByRole('alert').filter({hasText:'不一致'}).waitFor();
      assert.equal(metricsRequests.length,0);
      await page.getByRole('button',{name:'清除冲突的 API 筛选'}).click();
      await page.getByRole('row').filter({hasText:'所选资源'}).waitFor();
      assert.equal(metricsRequests.length,1);
      assert.equal(metricsRequests[0].pathname,'/api/v1/observability/apis/'+ordersApi+'/metrics');
      assert.equal(metricsRequests[0].searchParams.get('apiId'),ordersApi);
      assert.equal(metricsRequests[0].searchParams.get('groupBy'),group);
    }
    const link = page.getByRole('row').filter({hasText:'所选资源'}).getByRole('link', {name:'访问日志', exact:true});
    const [request] = await Promise.all([
      page.waitForRequest(req => new URL(req.url()).pathname === '/api/v1/observability/logs'), link.click()
    ]);
    const params = new URL(request.url()).searchParams;
    assert.equal(params.get('apiId'), expectedApi);
    assert.equal(params.get('status'), status);
    assert.equal(params.get('applicationId'), group==='Application'?app:query?.app??null);
    assert.equal(params.get('destinationId'), group==='Destination'?destination:query?.destination??null);
    assert.equal(params.get('organizationId'), organizationId);
    assert.equal(params.get('projectId'), 'alpha');
    assert.equal(params.get('environmentId'), query?.all?null:'alpha-qa');
    assert.equal(params.get('allAccessibleEnvironments'), query?.all||'false');
    assert.deepEqual([params.get('start'), params.get('end')], [fixedRange.start, fixedRange.end]);
    assert.equal(params.get('cursor'), null);
    const location = new URL(page.url());
    assert.equal(location.searchParams.get('page'), '1');
    assert.equal(location.searchParams.get('api'), expectedApi);
    assert.equal(location.searchParams.get('status'), status);
    const rows = page.locator('.table-wrap tbody tr');
    await rows.first().waitFor();
    assert.deepEqual(await rows.locator('td:nth-child(3)').evaluateAll(cells => cells.map(cell => cell.title)),
      expectedApi ? [expectedApi] : [ordersApi, billingApi]);
  });
}

for (const logRead of [true,false]) {
  test(logRead?'status rows without an exact HTTP code cannot open unfiltered logs'
    :'status rows require access log permission even for valid HTTP codes', async t => {
    const page = await metricsPage(t, 'alpha', 'alpha-qa', {logRead});
    const keys = ['100','503','599','0','None','Unknown','099','600','5xx','ClientAborted',destination];
    await page.route('**/api/v1/observability/metrics?*', route => route.fulfill({json:{
      sourceState:'Available', range:fixedRange, coverage:{complete:true, missingNodes:[], truncated:false},
      data:{kpis:[], trends:{}, nodeHealth:[], page:1, pageSize:50, totalGroups:keys.length,
        groups:keys.map(key => ({key, name:'HTTP '+key, values:[]}))}
    }}));
    await page.goto('http://127.0.0.1'+overview+'?group=Status&range=6h&end='+fixedRange.end);
    const rows = page.getByRole('row').filter({hasText:'HTTP '});
    await rows.first().waitFor();
    assert.equal(await rows.count(),keys.length);
    const links = rows.getByRole('link',{name:'访问日志',exact:true});
    assert.deepEqual(await links.evaluateAll(items => items.map(item => new URL(item.href).searchParams.get('status'))),
      logRead?['100','503','599']:[]);
  });
}

test('project-wide node health maps equal node names to their own environment and health', async t => {
  const page = await metricsPage(t, 'alpha', 'alpha-dev');
  const range = {start:'2026-11-01T01:00:00Z', end:'2026-11-01T02:00:00Z'};
  const missing = {nodeName:'node-0', environmentId:'alpha-qa'};
  const healthy = {nodeName:'node-0', environmentId:'alpha-dev'};
  await page.route('**/api/v1/observability/metrics?*', route => route.fulfill({json:{
    sourceState:'Partial', range, observedAt:range.end, sampling:null,
    coverage:{complete:false, missingNodes:['node-0'], missingNodeIdentities:[missing], reason:'missing_or_stale_nodes', truncated:false},
    data:{kpis:[], trends:{}, groups:[], totalGroups:0, page:1, pageSize:50, nodeHealth:[
      {...missing, health:'Stale', destinations:[]},
      {...healthy, health:'Available', destinations:[{clusterId:'cluster', destinationId:'dest', health:'Healthy'}]}
    ]}
  }}));
  await page.goto('http://127.0.0.1/observability/metrics?all=true&end=' + range.end);
  const rows = page.locator('.ob-nodes tbody tr');
  await rows.first().waitFor();
  assert.equal(await rows.count(), 2);
  assert.deepEqual(await rows.filter({hasText:'alpha dev'}).getByRole('cell').allTextContents(),
    ['node-0', 'alpha dev', '新鲜', '1', '0', '0']);
  assert.deepEqual(await rows.filter({hasText:'alpha qa'}).getByRole('cell').allTextContents(),
    ['node-0', 'alpha qa', '缺失 / 过期', '0', '0', '0']);
  const notice = await page.locator('.ob-source').textContent();
  assert.match(notice, /node-0.*alpha qa/);
  assert.doesNotMatch(notice, /alpha dev/);
});

test('application metrics opens logs at the exact displayed 24-hour window after changing environments', async t => {
  const page = await openMetrics(t,'alpha','alpha-dev');
  const [metrics] = await Promise.all([
    page.waitForRequest(r=>new URL(r.url()).pathname.endsWith('/observability/metrics') &&
      new URL(r.url()).searchParams.get('environmentId')==='alpha-qa'),
    page.getByLabel('应用指标环境').selectOption('alpha-qa')
  ]);
  const [logs] = await Promise.all([
    page.waitForRequest(r=>new URL(r.url()).pathname.endsWith('/observability/logs')),
    page.getByText('查看应用访问日志',{exact:false}).click()
  ]);
  const m=new URL(metrics.url()).searchParams, l=new URL(logs.url()).searchParams;
  assert.equal(Date.parse(m.get('end'))-Date.parse(m.get('start')),86400000);
  for(const field of ['environmentId','projectId','applicationId','start','end'])assert.equal(l.get(field),m.get(field),field);
});

async function investigation(t, kind, extra='') {
  const page=await metricsPage(t,'alpha','alpha-dev'), requests=[];
  const path='/observability/'+kind, endpoint='/api/v1'+path;
  const isList=req=>new URL(req.url()).pathname===endpoint;
  page.on('request',req=>{if(isList(req))requests.push(new URL(req.url()).searchParams);});
  await page.goto('http://127.0.0.1'+path+'?range=24h&end='+fixedRange.end+extra);
  const submit=page.locator('form .investigation-filter-actions button').first();
  const reset=page.getByRole('button',{name:'重置筛选'});
  await submit.waitFor();
  await page.waitForLoadState('networkidle');
  const query = async (button=submit) => {
    const [req]=await Promise.all([page.waitForRequest(isList),button.click()]);
    return new URL(req.url()).searchParams;
  };
  return {page,requests,submit,reset,query};
}

for (const [kind,label,param] of [
  ['logs','筛选应用','applicationId'],['logs','筛选后端目标','destinationId'],
  ['logs','筛选策略','policyId'],['traces','筛选策略','policyId']
]) test(kind+' rejects a malformed '+param+' before querying', async t=>{
  const {page,requests,submit,query}=await investigation(t,kind);
  const field=page.getByLabel(label,{exact:true});
  await field.fill('123456789012345678901234567890123456');
  await submit.click();
  assert.equal(await field.evaluate(el=>el.validity.patternMismatch),true);
  if(kind==='logs')assert.ok(await page.getByText('导出当前查询').isDisabled());
  assert.equal(requests.length,1);
  await field.fill(app);
  const corrected=await query();
  assert.equal(corrected.get(param),app);
  assert.equal(requests.length,2);
});

for(const kind of ['logs','traces']){
  test(kind+' refuses a bad policy in a bookmark before any list request and allows correction',async t=>{
    const {page,requests,query}=await investigation(t,kind,'&policy=not-an-id');
    assert.equal(requests.length,0);
    if(kind==='logs')assert.ok(await page.getByText('导出当前查询').isDisabled());
    const field=page.getByLabel('筛选策略');
    assert.equal(await field.inputValue(),'not-an-id');
    await field.fill(app);
    assert.equal((await query()).get('policyId'),app);
    assert.equal(requests.length,1);
  });

  test(kind+' resets an unapplied API draft even when the applied query is unchanged', async t=>{
    const {page,query,reset}=await investigation(t,kind);
    const field=page.getByLabel('筛选 API',{exact:true});
    await field.fill(ordersApi);
    if(kind==='logs')await page.getByLabel('精确 IP').fill('192.0.2.7');
    await query(reset);
    assert.equal(await field.inputValue(),'');
    if(kind==='logs')assert.equal(await page.getByLabel('精确 IP').inputValue(),'');
    const next=await query();
    assert.equal(next.has('apiId'),false);
    assert.equal(next.has('ip'),false);
    assert.equal(next.get('end'),fixedRange.end);
  });

  test(kind+' resets applied filters and cursor while preserving time and scope',async t=>{
    const {page,query,reset}=await investigation(t,kind,'&api='+ordersApi+'&cursor=after&page=2&all=true');
    const next=await query(reset);
    assert.equal(next.has('cursor'),false);
    assert.equal(next.has('apiId'),false);
    assert.equal(next.get('end'),fixedRange.end);
    assert.equal(next.get('allAccessibleEnvironments'),'true');
    assert.equal(await page.getByLabel('筛选 API',{exact:true}).inputValue(),'');
    assert.equal(new URL(page.url()).searchParams.get('page'),'1');
  });
}
