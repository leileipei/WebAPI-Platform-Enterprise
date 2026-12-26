import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';

const root = '/api/v1';
const healthText = {Healthy:'健康', Unhealthy:'异常', Disabled:'未启用', Unknown:'未知'};
const button = (container, name) => container.getByRole('button', {name, exact:true});
const clusterPath = id => root + '/clusters/' + id;
const destinationPath = id => root + '/destinations/' + id;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const targetHash = (address, path) => hash(address.replace(/\/+$/, '') + '\n' + path);

function tableWith(page, header) {
  return page.getByRole('table').filter({has:page.getByRole('columnheader', {name:header, exact:true})});
}

function namedRow(page, table, name) {
  return table.getByRole('row').filter({has:page.getByRole('cell', {name, exact:true})});
}

async function readRow(page, table, name) {
  const row = namedRow(page, table, name);
  await row.waitFor();
  const headers = await table.getByRole('columnheader').allTextContents();
  const cells = await row.getByRole('cell').allTextContents();
  return Object.fromEntries(headers.map((header, index) => [header, cells[index]]));
}

// Capture the prototype's controls separately from the 21 ledger assertions.
// The outer project/environment selectors are workspace navigation.
async function pageControls(page) {
  return page.getByRole('main').evaluate(main => Array.from(main.querySelectorAll(
    'input,select,textarea,button,a[href],summary,[role="tab"],[role="combobox"],[role="searchbox"],[role="textbox"]'
  )).filter(el => el.getClientRects().length).map(el => ({
    element:el.tagName.toLowerCase(), role:el.getAttribute('role'),
    name:(el.getAttribute('aria-label') || el.labels?.[0]?.textContent || el.getAttribute('placeholder') ||
      el.getAttribute('title') || el.textContent || '').trim(),
  })));
}

async function responseTo(page, method, path, action) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname === path),
    action(),
  ]);
  return {status:response.status(), data:await response.json(), ifMatch:response.request().headers()['if-match']};
}

async function saveForm(page, dialog, method, path, expected = 200) {
  const receipt = await responseTo(page, method, path, () => button(dialog, '保存').click());
  if (expected === 200) {
    assert.ok([200, 201].includes(receipt.status), path + ' 保存失败，HTTP ' + receipt.status + ' ' + (receipt.data.code ?? ''));
    await dialog.waitFor({state:'hidden'});
  }
  return receipt;
}

async function openDetail(page, name, id) {
  const row = namedRow(page, tableWith(page, '集群名称'), name);
  await row.getByRole('link', {name:'查看实例'}).click();
  await page.waitForURL(url => url.pathname === '/clusters/' + id);
  await page.getByRole('heading', {name, exact:true}).waitFor();
}

async function openList(page) {
  await page.locator('.breadcrumb').getByRole('link', {name:'后端集群'}).click();
  await page.waitForURL(url => url.pathname === '/clusters');
  await tableWith(page, '集群名称').waitFor();
}

async function allRoutes(h, ctx, path) {
  const routes = [];
  for (let page = 1; ; page++) {
    const batch = await h.get(ctx, path + '?page=' + page + '&pageSize=100');
    assert.equal(batch.page, page);
    routes.push(...batch.items);
    if (routes.length >= batch.total) return routes;
    assert.ok(batch.items.length, '路由分页未继续返回记录');
  }
}

// These ordinary same-origin commands cover protections without a delete button
// and confirm that a disabled control is backed by authorization on the server.
// Only the caller's bound fixture resources may be supplied.
async function browserCommand(page, method, path, revision, body) {
  return page.evaluate(async ({method, path, revision, body}) => {
    const csrf = await fetch('/api/v1/auth/csrf', {credentials:'same-origin', cache:'no-store'});
    if (!csrf.ok) throw Error('读取当前登录会话的防伪令牌失败');
    const {token} = await csrf.json();
    const headers = {'X-CSRF-Token':token, 'Idempotency-Key':crypto.randomUUID(), 'If-Match':'"' + revision + '"'};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(path, {method, headers, credentials:'same-origin', redirect:'error', cache:'no-store',
      body:body === undefined ? undefined : JSON.stringify(body)});
    const result = await response.json().catch(() => ({}));
    return {status:response.status, code:result.code ?? null, detail:result.detail ?? null};
  }, {method, path, revision, body});
}

function clusterFields(c) {
  return {name:c.name, loadBalancingPolicy:c.loadBalancingPolicy, healthCheckEnabled:c.healthCheckEnabled,
    healthCheckPath:c.healthCheckPath, healthCheckIntervalSec:c.healthCheckIntervalSec, status:c.status};
}

function destinationFields(d) {
  return {name:d.name, address:d.address, weight:d.weight, enabled:d.enabled, metadata:d.metadata};
}

function hasScope(identity, info, write) {
  return identity.scopes.some(({scope, accessMode}) => scope.organizationId === info.organizationId &&
    (!scope.projectId || scope.projectId === info.projectId) && (!scope.environmentId || scope.environmentId === info.environmentId) &&
    (!write || accessMode === 'read_write'));
}

function inspectedSamples(info, cluster, destination, nodes) {
  const fingerprint = targetHash(destination.address, cluster.healthCheckPath);
  const samples = (info.healthSamples ?? []).filter(s => s.environmentId === info.environmentId &&
    s.clusterId === cluster.id && s.destinationId === destination.id && s.targetFingerprint === fingerprint);
  const peers = nodes.filter(n => n.environmentId === info.environmentId && n.enabled && n.status === 'Ready');
  const matches = peers.length === 2 && new Set(peers.map(n => n.nodeName)).size === 2 && samples.length >= 2 &&
    peers.every(n => samples.some(s => s.nodeName === n.nodeName && s.sequence === n.currentDeploymentSequence &&
      s.sequence > 0 && Number.isFinite(Date.parse(s.observedAt)) && s.runtimeClusterId &&
      s.activeHealth === destination.activeHealth && s.passiveHealth === destination.passiveHealth));
  return {matches, source:'GatewayHealthObserver.Read() / 双 YARP 网关 / 进程内 Prometheus 即时向量适配器', fingerprint,
    nodes:peers.map(n => ({nodeId:n.id, nodeName:n.nodeName, instanceId:n.instanceId, sequence:n.currentDeploymentSequence})), samples};
}

async function addDestination(page, clusterId, name, address, weight, capture) {
  await button(page, '＋ 新增实例').click();
  const dialog = page.getByRole('dialog', {name:'Destination 配置'});
  await dialog.getByLabel(/^实例名称/).fill(name);
  await dialog.getByLabel(/^地址/).fill(address);
  await dialog.getByLabel(/^权重/).fill(String(weight));
  await dialog.getByLabel('元数据 JSON').fill(JSON.stringify({fixture:'b07', slot:name}));
  const policyHelp = await dialog.getByText('HTTP(S) 地址必须位于服务端允许的来源内', {exact:true}).isVisible();
  if (capture) await capture();
  const saved = await saveForm(page, dialog, 'POST', clusterPath(clusterId) + '/destinations');
  await namedRow(page, tableWith(page, '实例'), name).waitFor();
  return {saved, policyHelp};
}

async function editDestination(page, destination) {
  const row = namedRow(page, tableWith(page, '实例'), destination.name);
  await button(row, '编辑').click();
  return page.getByRole('dialog', {name:'Destination 配置'});
}

async function networkEvidence() {
  const log = 'docs/evidence/network-policies/2026-11-10-c946bbb/public/integration.log';
  const policy = 'src/WebApi.Infrastructure/Routing/UpstreamAddressPolicy.cs';
  const [logBytes, policyBytes] = await Promise.all([log, policy].map(file => readFile(new URL('../../' + file, import.meta.url))));
  const test = 'WebApi.Integration.Tests.PersistentSessionTests.ExplicitEmptyAllowlistRejectsTestBackend';
  const passed = logBytes.toString('utf8').split(/\r?\n/).some(line => line.includes('Passed ' + test + ' ['));
  return {test, passed, log, logSha256:hash(logBytes), revision:'c946bbb708bc9de8438cd96561ba085c08a103ae',
    policy, policySha256:hash(policyBytes), samePolicyAsHistoricalRevision:hash(policyBytes) === '75ac5c622855233555e1b7b07d1d9e7fc17ab95e7bffb3b002412af828f29a42'};
}

export async function run(h) {
  const info = h.info;
  const listPath = root + '/environments/' + info.environmentId + '/clusters';
  const routesPath = root + '/environments/' + info.environmentId + '/routes';
  const nodesPath = root + '/environments/' + info.environmentId + '/gateway-nodes';
  const seedPath = clusterPath(info.clusterId);
  const targetUrls = info.backendUrls.map(value => new URL(value));
  assert.equal(targetUrls.length, 2);
  assert.equal(new Set(targetUrls.map(url => url.origin)).size, 2);
  assert.ok(targetUrls.every(url => ['127.0.0.1','[::1]','localhost'].includes(url.hostname) &&
    url.protocol === 'http:' && !url.username && !url.password && !url.search && !url.hash));
  const {page, ctx} = await h.login('writer', '/clusters');
  const contexts = [ctx];
  const pictures = (...names) => names.map(n => 'b07-' + n + '.png');
  const shot = (p, n) => h.shot(p, 'b07-' + n);
  const record = (id, ok, observed, facts, screenshots, missing) => h.record(id, ok ? 'pass' : 'fail',
    ok ? observed : missing ?? '实际结果与原需求不符，见界面和服务端记录。', {...facts, screenshots});
  try {
    const seed = await h.get(ctx, seedPath);
    assert.equal(seed.projectId, info.projectId);
    assert.equal(seed.environmentId, info.environmentId);
    assert.equal(seed.id, info.clusterId);
    const primary = seed.destinations.find(d => d.id === info.destinationId);
    assert.ok(primary && primary.clusterId === info.clusterId && primary.enabled);
    assert.equal(new URL(primary.address).origin, targetUrls[0].origin);
    const [routes, nodePage, writer] = await Promise.all([
      allRoutes(h, ctx, routesPath), h.get(ctx, nodesPath), h.get(ctx, root + '/auth/me'),
    ]);
    const refs = routes.filter(r => r.clusterId === seed.id && r.environmentId === info.environmentId);
    assert.ok(refs.length && refs.some(r => r.enabled && r.apiVersionId === info.apiVersionId), '种子集群缺少本环境的真实路由引用');
    const listReceipt = await responseTo(page, 'GET', listPath, () => button(page, '刷新').click());
    assert.equal(listReceipt.status, 200);
    const cluster = listReceipt.data.items.find(c => c.id === seed.id);
    assert.ok(cluster);
    const listTable = tableWith(page, '集群名称');
    const listRow = await readRow(page, listTable, seed.name);
    const listControls = await pageControls(page);
    const matchingFilters = pattern => listControls.filter(control => pattern.test(control.name));
    const listPrototype = {source:'Word 4.14 低保真原型', scope:'当前环境的集群列表内容区', visibleControls:listControls,
      tableColumns:Object.keys(listRow), healthyCountRendered:listRow['健康实例数'], ownedDestinationCount:cluster.destinations.length,
      filters:{health:matchingFilters(/健康|healthy|degraded|down/i), loadBalancing:matchingFilters(/负载均衡|策略|LB|RoundRobin|LeastRequests/i),
        keyword:matchingFilters(/关键[字词]|搜索|查询|search/i)}};
    await shot(page, 'cluster-list');
    await record('P14-C01', listRow['集群名称'] === seed.name && listRow['状态'] === seed.status &&
      listRow['修订'] === String(seed.revision), '集群表显示当前环境的种子集群名称、状态和修订。',
      {clusterId:seed.id, environmentId:seed.environmentId, row:listRow, prototypeSupplement:listPrototype}, pictures('cluster-list'));
    await record('P14-C02', listRow['负载均衡'] === cluster.loadBalancingPolicy && !!cluster.loadBalancingPolicy,
      '列表负载均衡列与当前集群配置一致。', {policy:cluster.loadBalancingPolicy, rendered:listRow['负载均衡']}, pictures('cluster-list'));
    await record('P14-C04', listRow['引用路由数'] === String(refs.length) && cluster.routeCount === refs.length,
      '列表引用数与独立读取的同环境路由逐条匹配。', {rendered:listRow['引用路由数'], routeCount:cluster.routeCount,
        referencedRouteIds:refs.map(r => r.id)}, pictures('cluster-list'));

    await openDetail(page, seed.name, seed.id);
    const destTable = tableWith(page, '实例');
    const destRow = await readRow(page, destTable, primary.name);
    const routeTable = tableWith(page, '路由名称');
    const shownRoutes = [];
    for (const route of refs) shownRoutes.push(await readRow(page, routeTable, route.routeName));
    const destinationRead = await h.get(ctx, seedPath + '/destinations');
    const current = destinationRead.find(d => d.id === primary.id);
    assert.ok(current);
    const detailControls = await pageControls(page);
    const detailPrototype = {source:'Word 4.15 低保真原型', scope:'集群详情内容区', visibleControls:detailControls,
      sectionHeadings:await page.getByRole('main').getByRole('heading').allTextContents(),
      tabLists:await page.getByRole('main').getByRole('tablist').count(),
      navigation:Object.fromEntries(Object.entries({destinations:/^(Destinations|实例|节点)$/, healthCheck:/^(Health Check|健康检查)$/,
        routes:/^(Routes|引用路由|路由)$/, events:/^(Events|事件)$/}).map(([key,pattern]) =>
        [key,detailControls.filter(control => pattern.test(control.name))])),
      inlineTables:{destinations:await destTable.locator('tbody tr').count(), referenceRoutes:await routeTable.locator('tbody tr').count()}};
    await shot(page, 'cluster-detail');
    await button(page, '编辑集群').click();
    const healthEditor = page.getByRole('dialog', {name:'集群配置'});
    detailPrototype.healthConfiguration = {entry:'编辑集群', enabled:await healthEditor.getByLabel('启用主动健康检查').isChecked(),
      path:await healthEditor.getByLabel(/^健康路径/).inputValue(), intervalSeconds:await healthEditor.getByLabel(/^检查间隔/).inputValue()};
    await shot(page, 'cluster-health-settings');
    await button(healthEditor, '关闭').click();
    await healthEditor.waitFor({state:'hidden'});
    await record('P14-A02', new URL(page.url()).pathname === '/clusters/' + seed.id &&
      await page.getByRole('heading', {name:seed.name, exact:true}).isVisible(),
      '从列表点击查看实例后进入对应集群详情，并看到该集群的实例。', {clusterId:seed.id, destinationId:current.id,
        pathname:new URL(page.url()).pathname}, pictures('cluster-list','cluster-detail'));
    await record('P15-C01', destRow['实例'] === current.name && destRow['启用'] === (current.enabled ? '是' : '否') &&
      await destTable.locator('tbody tr').count() === destinationRead.length,
      '实例表的记录数量、名称及启用状态与集群实例接口一致。',
      {clusterId:seed.id, ids:destinationRead.map(d => d.id), sample:destRow, prototypeSupplement:detailPrototype},
      pictures('cluster-detail','cluster-health-settings'));
    await record('P15-C02', destRow['地址'] === current.address && new URL(current.address).origin === targetUrls[0].origin,
      '实例地址列与已配置的第一个测试上游一致。', {destinationId:current.id, stored:current.address, rendered:destRow['地址']}, pictures('cluster-detail'));
    await record('P15-C03', destRow['权重'] === String(current.weight) && current.weight > 0,
      '实例表显示服务端保存的权重。', {destinationId:current.id, stored:current.weight, rendered:destRow['权重']}, pictures('cluster-detail'));
    await record('P15-C05', shownRoutes.length === seed.routes?.length && shownRoutes.length === await routeTable.locator('tbody tr').count() &&
      refs.every((r, i) => seed.routes.some(sr => sr.id === r.id && sr.path === r.path) && shownRoutes[i]['路由名称'] === r.routeName &&
        shownRoutes[i]['路径'] === r.path && shownRoutes[i]['启用'] === (r.enabled ? '是' : '否')),
      '详情逐条列出真实引用路由的名称、路径和启用状态，与独立路由清单一致。',
      {clusterId:seed.id, routes:refs.map(r => ({id:r.id, name:r.routeName, path:r.path, enabled:r.enabled})), rendered:shownRoutes}, pictures('cluster-detail'));

    const health = inspectedSamples(info, seed, current, nodePage.items);
    const listDestination = cluster.destinations.find(d => d.id === current.id);
    const allHealthy = cluster.destinations.filter(d => d.enabled).every(d => d.activeHealth === 'Healthy' && d.passiveHealth !== 'Unhealthy');
    const healthyCount = cluster.destinations.filter(d => d.enabled).length;
    const healthInputs = health.matches && current.activeHealth === 'Healthy' && ['Disabled','Healthy','Unhealthy'].includes(current.passiveHealth);
    const healthPictures = pictures('cluster-list','cluster-detail');
    if (!healthInputs) {
      const fact = {health, activeHealth:current.activeHealth ?? null, passiveHealth:current.passiveHealth ?? null,
        rendered:destRow, healthyCount:cluster.healthyDestinationCount ?? null, screenshots:healthPictures};
      await h.record('P14-C03', 'pending', '尚未取得可与此部署序号、目标指纹及两台网关匹配的已知健康样本。', fact);
      await h.record('P15-C04', 'pending', '双网关主动或被动样本尚未与当前实例读数匹配。', fact);
    } else {
      await record('P14-C03', allHealthy && listDestination?.activeHealth === current.activeHealth &&
        cluster.healthyDestinationCount === healthyCount && listRow['健康实例数'] === String(healthyCount),
        '两台网关均报告当前上游主动健康，列表健康实例数与启用实例及服务端汇总一致。',
        {clusterId:seed.id, healthyCount:cluster.healthyDestinationCount, enabledCount:healthyCount, rendered:listRow['健康实例数'], health}, healthPictures);
      await record('P15-C04', destRow['主动健康'] === healthText[current.activeHealth] && destRow['被动健康'] === healthText[current.passiveHealth],
        '详情分列显示主动和被动健康，与两台网关相同部署和目标指纹的实际读数一致。',
        {destinationId:current.id, activeHealth:current.activeHealth, passiveHealth:current.passiveHealth, rendered:destRow, health}, healthPictures);
    }

    const operator = await h.login('operator', '/clusters');
    contexts.push(operator.ctx);
    const operatorIdentity = await h.get(operator.ctx, root + '/auth/me');
    await openDetail(operator.page, seed.name, seed.id);
    const opRow = namedRow(operator.page, tableWith(operator.page, '实例'), current.name);
    const operatorControls = {
      add:await button(operator.page, '＋ 新增实例').isEnabled(), edit:await button(opRow, '编辑').isEnabled(),
      probe:await button(opRow, '立即探测').isEnabled(),
    };
    const queued = await responseTo(operator.page, 'POST', seedPath + '/destinations/' + current.id + '/probe',
      () => button(opRow, '立即探测').click());
    let probe = queued.data;
    if (queued.status === 202) {
      const until = Date.now() + 45000;
      while (['Queued','Running'].includes(probe.state) && Date.now() < until) {
        await delay(500);
        probe = await h.get(operator.ctx, seedPath + '/probes/' + queued.data.id);
      }
    }
    const probeNode = nodePage.items.find(n => n.id === probe.nodeId && n.instanceId === probe.instanceId);
    const receiptValid = queued.status === 202 && probe.action === 'Probe' && probe.state === 'Completed' && probe.outcome === 'healthy' &&
      probe.httpStatus >= 200 && probe.httpStatus < 300 && Number.isInteger(probe.durationMs) && probe.durationMs >= 0 &&
      probe.clusterId === seed.id && probe.destinationId === current.id && !!probeNode && probe.targetFingerprint === targetHash(current.address, seed.healthCheckPath);
    if (receiptValid) await operator.page.getByRole('status').filter({hasText:'探测成功 · HTTP ' + probe.httpStatus}).waitFor();
    await shot(operator.page, 'operator-probe');
    await record('P15-A03', receiptValid, '运维用户在目标实例行触发立即探测，真实网关返回上游 HTTP 状态与耗时，界面显示终态。',
      {queuedHttp:queued.status, ifMatch:queued.ifMatch, receipt:probe, nodeName:probeNode?.nodeName ?? null}, pictures('operator-probe'));

    await openList(page);
    const prefix = 'B07-' + randomUUID().slice(0, 8);
    await button(page, '＋ 新建集群').click();
    let dialog = page.getByRole('dialog', {name:'集群配置'});
    await dialog.getByLabel(/^集群名称/).fill(prefix);
    await dialog.getByLabel(/^负载均衡/).selectOption('LeastRequests');
    await dialog.getByLabel('启用主动健康检查').check();
    await dialog.getByLabel(/^检查间隔/).fill('7');
    const created = await saveForm(page, dialog, 'POST', listPath);
    assert.ok(created.data.id && created.data.id !== seed.id);
    const draftPath = clusterPath(created.data.id);
    const initial = await h.get(ctx, draftPath);
    assert.equal(initial.environmentId, info.environmentId);
    assert.equal(initial.projectId, info.projectId);
    await namedRow(page, listTable, prefix).waitFor();
    await shot(page, 'cluster-created');
    await record('P14-A01', initial.name === prefix && initial.loadBalancingPolicy === 'LeastRequests' &&
      initial.healthCheckEnabled && initial.healthCheckIntervalSec === 7 && initial.destinations.length === 0,
      '通过新建表单保存独立集群，列表出现新行，回读确认归属、负载均衡和健康配置。',
      {http:created.status, clusterId:initial.id, projectId:initial.projectId, environmentId:initial.environmentId, config:clusterFields(initial)}, pictures('cluster-created'));
    await button(namedRow(page, listTable, prefix), '编辑').click();
    dialog = page.getByRole('dialog', {name:'集群配置'});
    const revisedName = prefix + '-编辑';
    await dialog.getByLabel(/^集群名称/).fill(revisedName);
    await dialog.getByLabel(/^负载均衡/).selectOption('Random');
    await dialog.getByLabel(/^检查间隔/).fill('11');
    const updated = await saveForm(page, dialog, 'PUT', draftPath);
    const revised = await h.get(ctx, draftPath);
    const revisedRow = await readRow(page, listTable, revisedName);
    await shot(page, 'cluster-edited');
    await record('P14-A03', revised.id === initial.id && updated.ifMatch === '"' + initial.revision + '"' &&
      revised.revision > initial.revision && revised.name === revisedName && revised.loadBalancingPolicy === 'Random' &&
      revised.healthCheckIntervalSec === 11 && revisedRow['负载均衡'] === 'Random',
      '编辑名称、策略和检查间隔后，原集群修订递增，回读和界面都显示新值。',
      {clusterId:revised.id, http:updated.status, ifMatch:updated.ifMatch, before:clusterFields(initial), after:clusterFields(revised),
        revisions:[initial.revision,revised.revision]}, pictures('cluster-created','cluster-edited'));

    await openDetail(page, revised.name, revised.id);
    const first = await addDestination(page, revised.id, prefix + '-甲', targetUrls[0].origin, 17,
      () => shot(page, 'allowed-upstream-form'));
    const second = await addDestination(page, revised.id, prefix + '-乙', targetUrls[1].origin, 29);
    const firstSaved = first.saved.data, secondSaved = second.saved.data;
    assert.ok(firstSaved.id !== secondSaved.id && [firstSaved,secondSaved].every(d => d.clusterId === revised.id));
    dialog = await editDestination(page, firstSaved);
    const firstName = prefix + '-甲修订';
    await dialog.getByLabel(/^实例名称/).fill(firstName);
    await dialog.getByLabel(/^权重/).fill('41');
    const changed = await saveForm(page, dialog, 'PUT', destinationPath(firstSaved.id));
    const afterEdit = await h.get(ctx, draftPath);
    const firstAfter = afterEdit.destinations.find(d => d.id === firstSaved.id);
    const editedRow = await readRow(page, destTable, firstName);
    await shot(page, 'destinations-edited');
    await record('P15-A01', afterEdit.destinations.length === 2 && firstAfter?.revision > firstSaved.revision && firstAfter.name === firstName &&
      firstAfter.weight === 41 && editedRow['权重'] === '41' && firstAfter.address === targetUrls[0].href &&
      afterEdit.destinations.some(d => d.id === secondSaved.id && d.weight === 29 && d.address === targetUrls[1].href),
      '通过实例表单新增两个允许的测试上游，再修改第一个实例的名称与权重，界面和独立回读均更新。',
      {clusterId:revised.id, createdHttp:[first.saved.status,second.saved.status], editHttp:changed.status, ifMatch:changed.ifMatch,
        before:firstSaved, after:firstAfter, sibling:secondSaved, row:editedRow}, pictures('destinations-edited'));
    const origins = info.effectiveAllowedOrigins ?? [];
    const defensive = await networkEvidence();
    const networkOk = origins.length === 2 && targetUrls.every(u => origins.includes(u.origin)) &&
      first.policyHelp && second.policyHelp && firstAfter.address === targetUrls[0].href && secondSaved.address === targetUrls[1].href &&
      defensive.passed && defensive.samePolicyAsHistoricalRevision;
    await record('P15-S02', networkOk, '核对控制面的有效允许来源，表单提示限制，并能保存两个指定上游。显式空允许列表的拒绝路径另有同一策略实现的历史测试记录。',
      {effectiveAllowedOrigins:origins, acceptedAddresses:[firstAfter.address, secondSaved.address], changedResources:[firstAfter.id,secondSaved.id],
        addressHelpVisible:first.policyHelp && second.policyHelp, currentRun:'仅使用两个允许来源正常保存', historicalDefense:defensive},
      pictures('allowed-upstream-form','destinations-edited'));
    dialog = await editDestination(page, secondSaved);
    await dialog.getByLabel('启用', {exact:true}).uncheck();
    const disabled = await saveForm(page, dialog, 'PUT', destinationPath(secondSaved.id));
    const afterDisable = await h.get(ctx, draftPath);
    const disabledRow = await readRow(page, destTable, secondSaved.name);
    const inactive = afterDisable.destinations.find(d => d.id === secondSaved.id);
    const rowOfInactive = namedRow(page, destTable, secondSaved.name);
    await shot(page, 'destination-disabled');
    await record('P15-A02', inactive?.enabled === false && inactive.revision > secondSaved.revision && disabledRow['启用'] === '否' &&
      await button(rowOfInactive, '立即探测').isDisabled() && afterDisable.destinations.some(d => d.id === firstAfter.id && d.enabled),
      '禁用第二个实例后，回读确认仅该节点停用；实例表同步显示禁用并关闭它的探测入口。',
      {clusterId:revised.id, destinationId:secondSaved.id, http:disabled.status, revision:inactive.revision, row:disabledRow}, pictures('destination-disabled'));

    assert.deepEqual(afterDisable.destinations.filter(d => d.enabled).map(d => d.id), [firstAfter.id]);
    dialog = await editDestination(page, firstAfter);
    await dialog.getByLabel('启用', {exact:true}).uncheck();
    const blockedDisable = await saveForm(page, dialog, 'PUT', destinationPath(firstAfter.id), 409);
    let errorText = null;
    if (blockedDisable.status === 409) errorText = await dialog.getByRole('alert').innerText();
    await shot(page, 'last-destination');
    if (await dialog.isVisible()) {
      await button(dialog, '关闭').click();
      const discard = dialog.getByRole('alertdialog');
      if (await discard.isVisible()) await button(discard, '确认放弃').click();
      await dialog.waitFor({state:'hidden'});
    }
    const afterAttempt = await h.get(ctx, draftPath);
    const remaining = afterAttempt.destinations.filter(d => d.enabled);
    let blockedDelete = null;
    if (remaining.length === 1 && remaining[0].id === firstAfter.id) {
      blockedDelete = await browserCommand(page, 'DELETE', destinationPath(firstAfter.id), remaining[0].revision);
    }
    const afterProtect = await h.get(ctx, draftPath);
    await record('P15-S01', blockedDisable.status === 409 && blockedDisable.data.code === 'last_destination' && !!errorText?.includes('最后一个') &&
      blockedDelete?.status === 409 && blockedDelete.code === 'last_destination' &&
      afterProtect.destinations.some(d => d.id === firstAfter.id && d.enabled && d.revision === firstAfter.revision),
      '表单禁用最后一个启用节点显示保护原因，同一浏览器会话的删除也收到 409。节点仍启用且修订一致。',
      {clusterId:revised.id, destinationId:firstAfter.id, disable:{status:blockedDisable.status, code:blockedDisable.data.code},
        delete:blockedDelete, message:errorText, enabledAfter:afterProtect.destinations.filter(d => d.enabled).map(d => d.id)}, pictures('last-destination','destination-disabled'));

    await openList(page);
    await button(namedRow(page, listTable, revised.name), '复制').click();
    dialog = page.getByRole('dialog', {name:'复制集群'});
    const copiedName = prefix + '-副本';
    await dialog.getByLabel(/^新集群名称/).fill(copiedName);
    const copied = await saveForm(page, dialog, 'POST', draftPath + '/copy');
    assert.ok(copied.data.id && copied.data.id !== revised.id && copied.data.id !== seed.id);
    const copy = await h.get(ctx, clusterPath(copied.data.id));
    await readRow(page, listTable, copiedName);
    await openDetail(page, copiedName, copy.id);
    const copiedChildren = [];
    for (const d of copy.destinations) copiedChildren.push(await readRow(page, destTable, d.name));
    await shot(page, 'copied-cluster');
    const copyChild = copy.destinations.find(d => d.name === firstAfter.name);
    assert.ok(copyChild && copyChild.id !== firstAfter.id && copyChild.clusterId === copy.id);
    await openList(operator.page);
    await openDetail(operator.page, copy.name, copy.id);
    const copyEditor = await editDestination(operator.page, copyChild);
    await copyEditor.getByLabel(/^权重/).fill('53');
    const operatorSave = await saveForm(operator.page, copyEditor, 'PUT', destinationPath(copyChild.id));
    const copyRow = await readRow(operator.page, tableWith(operator.page, '实例'), copyChild.name);
    const copyReadback = await h.get(operator.ctx, clusterPath(copy.id));
    const changedCopyChild = copyReadback.destinations.find(d => d.id === copyChild.id);
    const copiedSource = await h.get(ctx, draftPath);
    const sourceChild = copiedSource.destinations.find(d => d.id === firstAfter.id);
    const independentEdit = operatorSave.ifMatch === '"' + copyChild.revision + '"' && copyRow['权重'] === '53' &&
      changedCopyChild?.weight === 53 && changedCopyChild.revision > copyChild.revision &&
      sourceChild?.weight === 41 && sourceChild.revision === firstAfter.revision;
    await shot(operator.page, 'operator-edited-copy');
    const operatorEdit = {clusterId:copy.id, destinationId:copyChild.id, userId:operatorIdentity.id, http:operatorSave.status,
      ifMatch:operatorSave.ifMatch, weightBefore:copyChild.weight, weightAfter:changedCopyChild?.weight ?? null,
      rendered:copyRow['权重'], originalDestinationId:firstAfter.id, originalWeightAfter:sourceChild?.weight ?? null};
    const sameChild = d => copy.destinations.some(c => c.id !== d.id && c.clusterId === copy.id &&
      Object.entries(destinationFields(d)).every(([k,v]) => c[k] === v));
    await record('P14-A04', copy.name === copiedName && copy.environmentId === revised.environmentId && copy.projectId === revised.projectId &&
      Object.entries(clusterFields(copiedSource)).every(([k,v]) => k === 'name' || copy[k] === v) &&
      copiedSource.destinations.length === 2 && copy.destinations.length === 2 && copiedSource.destinations.every(sameChild) &&
      copied.ifMatch === '"' + copiedSource.revision + '"' && copy.routeCount === 0 && independentEdit,
      '复制保留了集群配置和两个实例的属性，并生成独立标识。将副本实例权重从 41 改为 53 后，原实例仍为 41。',
      {http:copied.status, ifMatch:copied.ifMatch, sourceId:revised.id, copiedId:copy.id, config:clusterFields(copy),
        sourceDestinationIds:copiedSource.destinations.map(d => d.id), copiedDestinations:copy.destinations, displayed:copiedChildren,
        independentEdit:operatorEdit}, pictures('copied-cluster','operator-edited-copy'));

    const reader = await h.login('reader', '/clusters');
    contexts.push(reader.ctx);
    const readerIdentity = await h.get(reader.ctx, root + '/auth/me');
    const readList = await h.get(reader.ctx, listPath);
    const readerRow = namedRow(reader.page, tableWith(reader.page, '集群名称'), revised.name);
    await readerRow.waitFor();
    const listDisabled = {create:await button(reader.page, '＋ 新建集群').isDisabled(),
      edit:await button(readerRow, '编辑').isDisabled(), copy:await button(readerRow, '复制').isDisabled()};
    await shot(reader.page, 'reader-list');
    await openDetail(reader.page, revised.name, revised.id);
    const readerDetail = await h.get(reader.ctx, draftPath);
    const visible = namedRow(reader.page, tableWith(reader.page, '实例'), firstAfter.name);
    await visible.waitFor();
    const detailDisabled = {create:await button(reader.page, '＋ 新增实例').isDisabled(),
      edit:await button(visible, '编辑').isDisabled(), probe:await button(visible, '立即探测').isDisabled()};
    await shot(reader.page, 'reader-detail');
    const deniedEdit = await browserCommand(reader.page, 'PUT', draftPath, readerDetail.revision, clusterFields(readerDetail));
    const deniedProbe = await browserCommand(reader.page, 'POST', draftPath + '/destinations/' + firstAfter.id + '/probe', firstAfter.revision);
    const denialsAreAuthorization = r => r.status === 403 && ['scope_denied','permission_denied'].includes(r.code);
    const noRead = await h.login('noRead', '/clusters');
    contexts.push(noRead.ctx);
    const noReadIdentity = await h.get(noRead.ctx, root + '/auth/me');
    const noReadList = await noRead.ctx.request.get(listPath);
    const noReadDetail = await noRead.ctx.request.get(seedPath);
    await noRead.page.goto('/clusters/' + seed.id);
    await noRead.page.getByRole('heading', {name:'集群详情', exact:true}).waitFor();
    await noRead.page.getByLabel('当前项目', {exact:true}).locator('option[value="' + info.projectId + '"]').waitFor({state:'attached'});
    const noReadRows = await tableWith(noRead.page, '实例').locator('tbody tr').count();
    const missingFunction = !noReadIdentity.permissions.includes('cluster.read') && hasScope(noReadIdentity, info, true) &&
      [403,404].includes(noReadList.status()) && [403,404].includes(noReadDetail.status()) && noReadRows === 0;
    await shot(noRead.page, 'same-project-no-read');
    const limited = await h.login('limited', '/clusters');
    contexts.push(limited.ctx);
    const limitedIdentity = await h.get(limited.ctx, root + '/auth/me');
    const forbiddenList = await limited.ctx.request.get(listPath);
    const forbiddenDetail = await limited.ctx.request.get(seedPath);
    await limited.page.goto('/clusters/' + seed.id);
    await limited.page.getByRole('alert').first().waitFor();
    const forbiddenUi = await limited.page.getByRole('alert').first().innerText();
    const noForeignData = await limited.page.getByRole('cell', {name:primary.name, exact:true}).count() === 0;
    await shot(limited.page, 'limited-cluster');
    const permissionsOk = readList.items.some(c => c.id === revised.id) && readerDetail.id === revised.id &&
      readerIdentity.permissions.includes('cluster.read') && hasScope(readerIdentity, info, false) &&
      writer.permissions.includes('cluster.write') && hasScope(writer, info, true) && Object.values(listDisabled).every(Boolean) &&
      denialsAreAuthorization(deniedEdit) && missingFunction && !hasScope(limitedIdentity, info, false) && noForeignData &&
      [403,404].includes(forbiddenList.status()) && [403,404].includes(forbiddenDetail.status());
    await record('P14-P01', permissionsOk, '写用户完成新增、编辑和复制，只读用户可查且被拒写。同项目缺少 cluster.read 的用户、仅获另一项目权限的用户均无法读取本集群。',
      {writerId:writer.id, readerId:readerIdentity.id, limitedId:limitedIdentity.id, listDisabled, readerEdit:deniedEdit,
        missingFunction:{userId:noReadIdentity.id, hasClusterRead:noReadIdentity.permissions.includes('cluster.read'),
          hasScope:hasScope(noReadIdentity, info, true), list:noReadList.status(), detail:noReadDetail.status(), displayedRows:noReadRows},
        foreignList:forbiddenList.status(), foreignDetail:forbiddenDetail.status(), foreignUi:forbiddenUi, noForeignData},
      pictures('cluster-created','cluster-edited','copied-cluster','reader-list','same-project-no-read','limited-cluster'));
    await record('P15-P01', operatorIdentity.id !== writer.id && operatorIdentity.permissions.includes('gateway.operate') &&
      operatorIdentity.permissions.includes('cluster.write') && hasScope(operatorIdentity, info, true) &&
      Object.values(operatorControls).every(Boolean) && queued.status === 202 && independentEdit &&
      Object.values(detailDisabled).every(Boolean) && denialsAreAuthorization(deniedProbe),
      '独立运维角色实际修改了副本节点权重，并发起网关探测。只读账号的写操作控件被禁用，服务端拒绝其探测。',
      {operatorId:operatorIdentity.id, hasClusterWrite:operatorIdentity.permissions.includes('cluster.write'), operatorControls,
        edit:operatorEdit, operatorProbeHttp:queued.status, readerId:readerIdentity.id, readerControlsDisabled:detailDisabled,
        deniedProbe}, pictures('operator-probe','operator-edited-copy','reader-detail'));

    // Use the original route-bound cluster only after all other checks and
    // re-read its ownership, current revision and nonempty references first.
    await page.goto('/clusters/' + seed.id);
    await page.getByRole('heading', {name:seed.name, exact:true}).waitFor();
    const beforeDelete = await h.get(ctx, seedPath);
    assert.equal(beforeDelete.id, info.clusterId);
    assert.equal(beforeDelete.environmentId, info.environmentId);
    assert.equal(beforeDelete.projectId, info.projectId);
    assert.ok(beforeDelete.routes?.some(r => refs.some(ref => ref.id === r.id && ref.apiVersionId === info.apiVersionId)));
    const protectedDelete = await browserCommand(page, 'DELETE', seedPath, beforeDelete.revision);
    const preserved = await ctx.request.get(seedPath);
    const afterDelete = preserved.ok() ? await preserved.json() : null;
    const sameRefs = afterDelete && beforeDelete.routes.length === afterDelete.routes?.length &&
      beforeDelete.routes.every(r => afterDelete.routes.some(x => x.id === r.id));
    await shot(page, 'referenced-cluster');
    await record('P14-S01', protectedDelete.status === 409 && protectedDelete.code === 'cluster_in_use' &&
      afterDelete?.revision === beforeDelete.revision && !!sameRefs,
      '当前详情提供引用路由。由同一写用户的浏览器提交带当前修订的删除，收到 409 cluster_in_use，回读确认集群和引用均在。',
      {clusterId:seed.id, attemptedBy:'同源浏览器 API', revision:beforeDelete.revision, routes:beforeDelete.routes.map(r => r.id),
        delete:protectedDelete, readback:preserved.status(), preservedRevision:afterDelete?.revision ?? null},
      pictures('referenced-cluster','cluster-list'));
  } finally {
    for (const context of contexts.reverse()) await context.close();
  }
}
