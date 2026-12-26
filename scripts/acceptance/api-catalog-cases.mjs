import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';

const base = '/api/v1';
const healthNames = {Healthy:'健康', Unhealthy:'异常', Unknown:'未知', Disabled:'未启用探测', NotRunning:'未运行'};
const statusWords = {
  draft: /^(草稿|Draft)$/i,
  review: /^(评审中?|待评审|审批中?|待审批|审核中?|待审核|InReview|UnderReview|WaitingApproval|PendingApproval)$/i,
  published: /^(已发布|Published)$/i,
  deprecated: /^(废弃|已废弃|弃用|已弃用|Deprecated|Retired)$/i,
};
const table = page => page.getByRole('table').filter({has:page.getByRole('columnheader', {name:'API 名称', exact:true})});
const row = (page, code) => table(page).getByRole('row').filter({has:page.getByRole('cell', {name:code, exact:true})});
const button = (root, name) => root.getByRole('button', {name, exact:true});
const byLabel = (root, name) => root.getByLabel(name, {exact:true});
const sameSet = (a, b) => a.length === b.length && new Set(a).size === a.length && a.every(x => b.includes(x));
const distinct = values => [...new Set(values)].sort();
const result = test => test ? 'pass' : 'fail';
const splitCell = value => value && value !== '—' ? value.split(/[、,，]/).map(s => s.trim()) : [];

async function setScope(page, info) {
  for (const [label, value] of [['当前组织', info.organizationId], ['当前项目', info.projectId], ['当前环境', info.environmentId]]) {
    if (!value) continue;
    const select = byLabel(page, label);
    await select.locator(`option[value="${value}"]`).waitFor({state:'attached'});
    if (await select.inputValue() !== value) await select.selectOption(value);
  }
}

async function directoryPage(page, listPath, action, matches = () => true) {
  const [response] = await Promise.all([
    page.waitForResponse(r => {
      const u = new URL(r.url());
      return r.request().method() === 'GET' && u.pathname === listPath &&
        u.searchParams.get('directory') === 'true' && matches(u.searchParams);
    }), action(),
  ]);
  assert.equal(response.status(), 200, '目录查询未成功');
  const listing = await response.json();
  // Wait for the response to reach the visible table, also when a query returns zero rows.
  await page.getByText(`共 ${listing.total} 条 · 每页 ${listing.pageSize} 条`, {exact:true}).waitFor();
  await page.waitForFunction(expected => {
    const t = Array.from(document.querySelectorAll('main table')).find(t =>
      Array.from(t.querySelectorAll('th')).some(c => c.textContent === 'API 名称'));
    if (!t) return false;
    const rows = Array.from(t.tBodies[0].rows);
    return rows.length === expected.length && rows.every((r, i) =>
      Array.from(r.cells).some(c => c.textContent === expected[i]));
  }, listing.items.map(item => item.code));
  return listing;
}

async function catalog(page, listPath, info) {
  await page.goto('/apis');
  await page.getByRole('heading', {name:'API 目录', exact:true}).waitFor();
  await setScope(page, info);
  await table(page).locator('tbody tr').first().waitFor();
  return directoryPage(page, listPath, () => button(page, '刷新').click(),
    params => !info.environmentId || params.get('environmentId') === info.environmentId);
}

function contractTags(versions) {
  const tags = [];
  for (const version of versions) {
    if (!version.openapiDocument) continue;
    const doc = typeof version.openapiDocument === 'string' ? JSON.parse(version.openapiDocument) : version.openapiDocument;
    for (const operations of Object.values(doc.paths ?? {})) {
      for (const [method, operation] of Object.entries(operations)) {
        if (/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE)$/i.test(method)) tags.push(...(operation.tags ?? []));
      }
    }
  }
  return distinct(tags);
}

async function inspectFields(h, page, ctx, data) {
  const {info, listPath, initial, primary, routes, detail, writer} = data;
  const q = byLabel(page, '搜索 API');
  const setQuery = value => directoryPage(page, listPath, () => q.fill(value), p => p.get('q') === value);
  const byName = await setQuery(detail.api.name);
  const byCode = await setQuery(detail.api.code);
  const headers = await table(page).getByRole('columnheader').allTextContents();
  const primaryRow = row(page, primary.code);
  const cells = await primaryRow.getByRole('cell').allTextContents();
  const fields = Object.fromEntries(headers.map((title, n) => [title, cells[n]]));
  const paths = distinct(routes.map(route => route.path));
  const methods = distinct(routes.flatMap(route => route.methods));
  const versions = distinct(detail.versions.map(v => v.version));
  const tags = contractTags(detail.versions);
  const badges = await primaryRow.locator('.badge:visible').allTextContents();
  const group = (await h.get(ctx, `${base}/projects/${info.projectId}/api-groups`)).find(g => g.id === info.groupId);
  assert.ok(group && group.id === detail.api.groupId, '用于搜索的主 API 与分组应有真实关联');
  assert.ok(paths.length && methods.length && tags.includes(info.tag), '需提供有效路由与契约操作标签');
  assert.ok(versions.length && detail.api.ownerUserId === info.ownerUserId, '版本与负责人样本不匹配');
  const groupFilter = page.locator('main .filter-bar').getByRole('combobox', {name:/分组/});
  const filterGroups = await groupFilter.count();
  const fullPathDisplayed = paths.every(path => cells.some(cell => cell.includes(path)));
  const fieldsShot = 'catalog-list-fields';
  await h.shot(page, fieldsShot);

  const allLocal = initial.items.length > 0 && initial.items.every(x => x.organizationId === info.organizationId && x.projectId === info.projectId);
  await h.record('P06-C02', result(allLocal && fields['API 名称'] === detail.api.name && fullPathDisplayed),
    fullPathDisplayed ? '目录按当前项目显示 API 名称、编码及已有路由路径。' : '目录按项目列出 API 名称和编码。已有路由的 API 行未显示原型所列请求路径。',
    {screenshot:fieldsShot, total:initial.total, pageSize:initial.pageSize, allLocal, headers, row:fields, routePaths:paths, fullPathDisplayed});
  await h.record('P06-C03', result(sameSet(badges, methods)), '以所选环境的路由方法核对目录行内可见的方法徽标。',
    {screenshot:fieldsShot, apiId:primary.id, environmentId:info.environmentId, routeMethods:methods, visibleBadges:badges});
  await h.record('P06-C04', result(sameSet(splitCell(fields['版本']), versions)), '以该 API 的版本明细核对目录版本列。',
    {screenshot:fieldsShot, apiId:primary.id, versions, displayed:fields['版本']});
  await h.record('P06-C05', result(fields['生命周期'] === detail.api.lifecycleStatus), '以该 API 的工作定义核对目录的生命周期列。',
    {screenshot:fieldsShot, apiId:primary.id, definition:detail.api.lifecycleStatus, displayed:fields['生命周期']});

  const overview = await h.get(ctx, `${base}/apis/${primary.id}/overview?environmentId=${info.environmentId}`);
  const clusterStates = distinct((overview.clusters ?? []).map(x => x.health));
  const gatewaySamples = (info.healthSamples ?? [])
    .filter(x => x.environmentId === info.environmentId && x.clusterId === info.clusterId && x.destinationId === info.destinationId)
    .map(({nodeName, health, activeHealth, passiveHealth, observedAt, sequence}) =>
      ({nodeName, health, activeHealth, passiveHealth, observedAt, sequence}));
  const sourceStates = distinct(gatewaySamples.map(x => x.health));
  const completeSources = gatewaySamples.length > 0 &&
    distinct(gatewaySamples.map(x => x.nodeName)).length === info.nodeIds?.length;
  const verified = overview.runningState === 'Confirmed' && clusterStates.length === 1;
  const healthMatches = fields['后端健康'] === healthNames[primary.health] &&
    (!verified || primary.health === clusterStates[0]) && (!completeSources || sourceStates.length !== 1 || primary.health === sourceStates[0]);
  const actualHealth = verified && completeSources && sameSet(sourceStates, clusterStates) && ['Healthy','Unhealthy'].includes(clusterStates[0]);
  await h.record('P06-C06', healthMatches ? (actualHealth ? 'pass' : 'pending') : 'fail',
    !healthMatches ? '目录健康列与后端目录值或已确认快照的集群健康值不一致。' :
    actualHealth ? '目录后端健康标签与所选环境已确认运行快照的集群健康值一致。' :
      '已核对健康列与运行总览。当前样本没有可独立确认的健康或异常探测结果，保留待复验。',
    {screenshot:fieldsShot, apiId:primary.id, environmentId:info.environmentId, directoryHealth:primary.health,
      displayed:fields['后端健康'], runningState:overview.runningState, configVersion:overview.configVersion, clusterStates, gatewaySamples});
  const owner = writer.id === detail.api.ownerUserId ? writer :
    await h.get(ctx, `${base}/users/${detail.api.ownerUserId}`);
  await h.record('P06-C07', result(fields['负责人'] === owner.displayName && !!owner.displayName),
    '以 API 定义的负责人 ID 和对应账号的显示名核对目录负责人。',
    {screenshot:fieldsShot, ownerId:detail.api.ownerUserId, displayName:owner.displayName, displayed:fields['负责人']});
  await h.record('P06-C08', result(sameSet(splitCell(fields['标签']), tags)), '目录标签与该 API 版本的 OpenAPI Operation 标签逐项核对。',
    {screenshot:fieldsShot, tags, displayed:fields['标签'], apiVersionId:info.apiVersionId});

  const searchedPath = paths[0];
  const byPath = await setQuery(searchedPath);
  await h.shot(page, 'catalog-search-path');
  await setQuery(primary.code);
  const change = (name, key, value, select = false) => directoryPage(page, listPath,
    () => select ? page.getByLabel(name).selectOption(value) : byLabel(page, name).fill(value),
    params => params.get(key) === value && params.get('q') === primary.code);
  await change('方法', 'method', methods[0], true);
  await change('生命周期', 'lifecycle', detail.api.lifecycleStatus, true);
  await change('负责人', 'owner', owner.displayName);
  const combined = await change('OpenAPI 标签', 'tag', info.tag);
  await h.shot(page, 'catalog-combined-filters');
  const wrongOwner = await change('负责人', 'owner', 'B06-无此负责人');
  let groupMatches = false;
  if (filterGroups === 1) {
    await change('负责人', 'owner', owner.displayName);
    const groupResult = await directoryPage(page, listPath, () => groupFilter.selectOption(group.id));
    groupMatches = groupResult.items.some(x => x.id === primary.id);
  }
  const summaries = Object.fromEntries(Object.entries({name:byName, code:byCode, path:byPath, combined, wrongOwner})
    .map(([k, v]) => [k, {total:v.total, targetReturned:v.items.some(x => x.id === primary.id)}]));
  const searchOk = ['name','code','path','combined'].every(k => summaries[k].targetReturned) &&
    !summaries.wrongOwner.targetReturned && groupMatches;
  const gaps = [!summaries.path.targetReturned && '按真实路由路径未命中', !groupMatches && '缺少可验证的分组筛选'].filter(Boolean);
  await h.record('P06-C01', result(searchOk), gaps.length ? `名称、编码及多条件查询已实测。${gaps.join('，')}。` :
    '已核对名称、编码、路径、分组、状态、负责人、标签、方法及不匹配的组合条件。',
    {screenshots:['catalog-search-path','catalog-combined-filters'], apiId:primary.id, searchName:primary.name,
      searchCode:primary.code, searchedPath, method:methods[0], lifecycle:detail.api.lifecycleStatus, owner:owner.displayName,
      tag:info.tag, groupId:group.id, groupName:group.name, groupFilterControls:filterGroups, groupMatches, queries:summaries});
}

async function inspectStates(h, page, ctx, data) {
  const {info, listPath} = data;
  const samples = {draft:info.draftApiId, review:info.reviewApiId, published:info.apiId, deprecated:info.deprecatedApiId};
  const release = await h.get(ctx, `${base}/releases/${info.reviewReleaseId}`);
  const released = await h.get(ctx, `${base}/releases/${info.releaseId}`);
  const verified = {}, observed = {};
  await catalog(page, listPath, info);
  for (const [kind, id] of Object.entries(samples)) {
    const detail = await h.get(ctx, `${base}/apis/${id}?environmentId=${info.environmentId}`);
    const versions = detail.versions.map(v => ({id:v.id, version:v.version, status:v.status}));
    const code = detail.api.code;
    await directoryPage(page, listPath, () => byLabel(page, '搜索 API').fill(code), p => p.get('q') === code);
    const headers = await table(page).getByRole('columnheader').allTextContents();
    const cells = await row(page, code).getByRole('cell').allTextContents();
    const stateCells = cells.filter((cell, i) => /生命周期|状态|Lifecycle|Status/i.test(headers[i]) && !/健康/.test(headers[i]));
    if (kind === 'draft') verified[kind] = versions.some(v => v.id === info.draftVersionId && v.status === 'Draft');
    if (kind === 'review') verified[kind] = release.state === 'WaitingApproval' &&
      (detail.pendingReleaseId === release.id || release.frozenCandidate?.versions?.some(v => v.api?.id === id && v.version?.id === info.reviewVersionId));
    if (kind === 'published') verified[kind] = released.state === 'Succeeded' && versions.some(v => v.id === info.apiVersionId && v.status === 'Published');
    if (kind === 'deprecated') verified[kind] = statusWords.deprecated.test(detail.api.lifecycleStatus) || versions.some(v => statusWords.deprecated.test(v.status));
    observed[kind] = {id, code, apiLifecycle:detail.api.lifecycleStatus, versions, pendingReleaseId:detail.pendingReleaseId,
      directoryStateCells:stateCells, visible:stateCells.some(value => statusWords[kind].test(value)), screenshot:'catalog-state-'+kind};
    await h.shot(page, observed[kind].screenshot);
  }
  const failed = Object.keys(samples).filter(k => verified[k] && !observed[k].visible);
  const labels = {draft:'草稿', review:'评审', published:'已发布', deprecated:'废弃'};
  const status = failed.length ? 'fail' : Object.values(verified).every(Boolean) ? 'pass' : 'pending';
  await h.record('P06-S01', status, failed.length ?
    '目录状态列无法辨认的已核实样本为' + failed.map(k => labels[k]).join('、') + '。' :
    '按各样本的版本状态、发布记录与目录状态列核对草稿、评审、已发布和废弃。',
    {reviewReleaseId:release.id, reviewState:release.state, releasedId:released.id, releasedState:released.state, verified, observed});
}

async function importApi(h, page, ctx, {info, listPath}) {
  const suffix = randomUUID().slice(0, 8);
  const code = 'B06-IMPORT-'+suffix, name = '目录导入 '+suffix, version = '1.2.0';
  const operationId = 'readCatalog'+suffix, routePath = '/b06-import/'+suffix;
  const source = JSON.stringify({openapi:'3.0.3', info:{title:name, version},
    paths:{[routePath]:{get:{operationId, summary:name, tags:['catalog-import'], responses:{'200':{description:'OK'}}}}}}, null, 2);
  const before = await catalog(page, listPath, info);
  const unmatched = await directoryPage(page, listPath, () => byLabel(page, '搜索 API').fill(code), q => q.get('q') === code);
  assert.equal(unmatched.total, 0, '导入测例需要尚未使用的 API 编码');
  const routeList = `${base}/environments/${info.environmentId}/routes`;
  const beforeRoutes = await h.get(ctx, routeList);
  assert.ok(!beforeRoutes.items.some(r => r.path === routePath), '导入路由路径须唯一');

  await page.getByRole('link', {name:'导入 OpenAPI', exact:true}).click();
  await page.getByRole('heading', {name:'OpenAPI 导入', exact:true}).waitFor();
  const importPath = new URL(page.url()).pathname;
  await byLabel(page, '导入目标集群').selectOption(info.clusterId);
  await page.getByLabel('OpenAPI JSON / YAML 原文').fill(source);
  await h.shot(page, 'catalog-import-entry');
  const facts = {screenshots:['catalog-import-entry'], importPath, projectId:info.projectId, environmentId:info.environmentId,
    clusterId:info.clusterId, code, name, version, operationId, routePath, sourceMode:'text',
    sourceSha256:createHash('sha256').update(source).digest('hex'), beforeDirectoryTotal:before.total,
    beforeCodeMatches:unmatched.total, beforeRouteTotal:beforeRoutes.total};
  const fail = async message => {
    facts.screenshots.push('catalog-import-failure');
    await h.shot(page, 'catalog-import-failure');
    await button(page, '清空导入草稿').click();
    await h.record('P06-A02', 'fail', message, facts);
  };
  const previewPath = base+'/openapi/import-previews';
  const [previewResponse] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === previewPath),
    button(page, '解析并固定预览').click(),
  ]);
  const preview = await previewResponse.json();
  facts.previewHttp = previewResponse.status();
  if (!previewResponse.ok()) {
    facts.errorCode = preview.code; return fail('目录导入页已提交本地 OpenAPI 文本，预览请求失败。');
  }
  const operation = preview.operations.find(o => o.operationId === operationId);
  facts.preview = {id:preview.previewId, sourceHash:preview.sourceHash, bundleHash:preview.bundleHash,
    operationId:operation?.operationId, method:operation?.method, path:operation?.path, supported:operation?.supported};
  if (!operation?.supported || operation.method !== 'GET' || operation.path !== routePath)
    return fail('已生成预览，但预览没有给出与本地文档一致的可导入操作。');
  const check = page.getByRole('checkbox', {name:'选择 Operation '+operationId, exact:true});
  await check.uncheck();
  facts.commitDisabledWithoutSelection = await button(page, '确认整批导入').isDisabled();
  await check.check();
  const previewRow = page.getByRole('row').filter({has:check});
  await button(previewRow, '映射目标').click();
  const editor = page.getByRole('dialog', {name:'导入映射 · '+operationId});
  await editor.getByLabel('新 API 编码').fill(code);
  await editor.getByLabel('新 API 名称').fill(name);
  await editor.getByLabel('新版本号').fill(version);
  await button(editor, '保存').click();
  await editor.waitFor({state:'hidden'});
  await previewRow.getByText(name+' · '+version, {exact:true}).waitFor();
  await previewRow.scrollIntoViewIfNeeded();
  facts.screenshots.push('catalog-import-preview');
  await h.shot(page, 'catalog-import-preview');
  const [committed] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === previewPath+'/'+preview.previewId+'/commit'),
    button(page, '确认整批导入').click(),
  ]);
  const receipt = await committed.json();
  facts.commitHttp = committed.status();
  const submitted = committed.request().postDataJSON();
  facts.submission = {bundleHash:submitted.expectedBundleHash, targets:submitted.targets.map(t =>
    ({operationId:t.operationId, newApiCode:t.newApiCode, newApiName:t.newApiName, version:t.version}))};
  if (!committed.ok()) {
    facts.errorCode = receipt.code; return fail('已预览、选择并提交导入操作，服务端未完成写入。');
  }
  const entry = receipt.operations.find(x => x.operationId === operationId);
  facts.receipt = {importId:receipt.importId, operations:receipt.operations};
  if (receipt.operations.length !== 1 || !entry?.apiId || !entry.versionId || !entry.routeId)
    return fail('已收到导入响应，但回执未列出所选操作的 API、版本和路由 ID。');
  const completed = page.getByRole('heading', {name:'已写入工作配置 · '+receipt.importId, exact:true});
  await completed.waitFor();
  await completed.scrollIntoViewIfNeeded();
  await page.getByRole('cell', {name:entry.routeId, exact:true}).waitFor();
  facts.screenshots.push('catalog-import-committed');
  await h.shot(page, 'catalog-import-committed');

  const after = await catalog(page, listPath, info);
  const filtered = await directoryPage(page, listPath, () => byLabel(page, '搜索 API').fill(code), q => q.get('q') === code);
  const imported = filtered.items.find(x => x.id === entry.apiId);
  const displayed = await row(page, code).allTextContents();
  const savedVersion = await h.get(ctx, `${base}/versions/${entry.versionId}`);
  const savedRoute = await h.get(ctx, `${base}/routes/${entry.routeId}`);
  const afterRoutes = await h.get(ctx, routeList);
  const savedOperation = JSON.parse(savedVersion.openapiDocument ?? '{}').paths?.[routePath]?.get?.operationId;
  facts.afterDirectoryTotal = after.total;
  facts.afterRouteTotal = afterRoutes.total;
  facts.directory = imported && {id:imported.id, projectId:imported.projectId, code:imported.code, name:imported.name,
    versions:imported.versions, methods:imported.methods, tags:imported.tags, displayed};
  facts.persistedVersion = {id:savedVersion.id, apiId:savedVersion.apiId, version:savedVersion.version,
    status:savedVersion.status, operationId:savedOperation};
  facts.persistedRoute = {id:savedRoute.id, apiVersionId:savedRoute.apiVersionId, environmentId:savedRoute.environmentId,
    clusterId:savedRoute.clusterId, path:savedRoute.path, methods:savedRoute.methods, enabled:savedRoute.enabled};
  facts.screenshots.push('catalog-import-directory');
  await h.shot(page, 'catalog-import-directory');
  const directoryMatches = after.total === before.total + 1 && filtered.total === 1 && imported?.projectId === info.projectId &&
    imported.code === code && imported.name === name && displayed.length === 1 && displayed[0].includes(name) && displayed[0].includes(version);
  const versionMatches = savedVersion.apiId === entry.apiId && savedVersion.version === version && savedVersion.status === 'Draft' &&
    savedOperation === operationId;
  const routeMatches = afterRoutes.total === beforeRoutes.total + 1 && savedRoute.apiVersionId === savedVersion.id &&
    savedRoute.environmentId === info.environmentId && savedRoute.clusterId === info.clusterId && savedRoute.path === routePath &&
    sameSet(savedRoute.methods, ['GET']) && savedRoute.enabled;
  const mapped = facts.submission.targets.length === 1 && submitted.expectedBundleHash === preview.bundleHash &&
    submitted.targets[0].operationId === operationId && submitted.targets[0].newApiCode === code;
  const matches = importPath === '/imports' && directoryMatches && versionMatches && routeMatches && mapped;
  await h.record('P06-A02', result(matches), matches ?
    '从目录粘贴一份本地 OpenAPI，预览并选中 GET 操作，保存新 API 映射后确认导入。目录新增一项，独立读取的草稿版本、契约操作及环境路由均与提交一致。' :
    '目录入口完成了预览、选择、映射和提交，目录、版本或路由回读与提交条件存在差异。', facts);
}

async function inspectActions(h, page, ctx, data) {
  const {info, listPath, primary, detail} = data;
  const initial = await catalog(page, listPath, info);
  const first = initial.items[0], hasSecondPage = initial.total > initial.pageSize;
  await byLabel(page, '选择 '+first.code).check();
  let second = initial.items[1];
  if (hasSecondPage) {
    const secondPage = await directoryPage(page, listPath, () => button(page, '下一页').click(), p => p.get('page') === '2');
    second = secondPage.items[0];
  }
  assert.ok(second && first.id !== second.id, '批量导出需要两个不同样本');
  await byLabel(page, '选择 '+second.code).check();
  const selectionBar = page.locator('main .actions').filter({has:button(page, '批量导出（2）')});
  const selectedControls = await selectionBar.locator('button, a, select, label').allTextContents();
  const batchControls = {selectedCount:2, controls:selectedControls, hasTagAction:selectedControls.some(s => /标签|tag/i.test(s)),
    hasOwnerAction:selectedControls.some(s => /负责人|owner/i.test(s)), scope:'原型线框补充观察'};
  const [download, response] = await Promise.all([
    page.waitForEvent('download'),
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === listPath+'/export'),
    button(page, '批量导出（2）').click(),
  ]);
  const bytes = await readFile(await download.path());
  const exported = JSON.parse(bytes);
  const selected = [first, second];
  const exact = exported.length === 2 && selected.every(s => exported.some(v => v.id === s.id &&
    v.projectId === info.projectId && v.code === s.code && v.name === s.name));
  await page.getByRole('status').filter({hasText:'已导出 2 条'}).waitFor();
  await h.shot(page, 'catalog-export');
  await h.record('P06-A05', result(exact && response.ok()), '实际勾选两条目录记录并下载 JSON，逐条核对项目、ID、名称与编码。',
    {screenshot:'catalog-export', httpStatus:response.status(), selectedIds:selected.map(x => x.id), crossPage:hasSecondPage, batchControls,
      filename:download.suggestedFilename(), sha256:createHash('sha256').update(bytes).digest('hex'),
      exported:exported.map(({id, projectId, code, name}) => ({id, projectId, code, name}))});

  await importApi(h, page, ctx, data);

  await catalog(page, listPath, info);
  const openApi = async api => {
    await directoryPage(page, listPath, () => byLabel(page, '搜索 API').fill(api.code), p => p.get('q') === api.code);
    await row(page, api.code).getByRole('link', {name:'查看详情', exact:true}).click();
    await page.getByRole('heading', {name:api.name, exact:true}).waitFor();
  };
  await openApi(primary);
  const displayedVersion = page.getByRole('cell', {name:detail.versions.find(v => v.id === info.apiVersionId).version, exact:true});
  await displayedVersion.first().waitFor();
  await h.shot(page, 'catalog-detail');
  await h.record('P06-A03', result(new URL(page.url()).pathname === '/apis/'+info.apiId),
    '从目标目录行打开详情，页面名称、URL 中的 API ID 与版本行对应同一条记录。',
    {screenshot:'catalog-detail', id:info.apiId, name:primary.name, code:primary.code, path:new URL(page.url()).pathname, versionId:info.apiVersionId});

  await catalog(page, listPath, info);
  const draft = await h.get(ctx, `${base}/apis/${info.draftApiId}`);
  const before = draft.versions.find(v => v.id === info.draftVersionId);
  assert.equal(before?.status, 'Draft', '指定版本应为可编辑草稿');
  await openApi(draft.api);
  const versionRow = page.getByRole('row').filter({has:page.getByRole('cell', {name:before.version, exact:true})});
  await button(versionRow, '编辑').click();
  const edit = page.getByRole('dialog', {name:'编辑版本'});
  const changeType = before.changeType === 'compatible' ? 'unknown' : 'compatible';
  await edit.getByLabel('变更类型').selectOption(changeType);
  const versionPath = `${base}/versions/${before.id}`;
  const [saved] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'PUT' && new URL(r.url()).pathname === versionPath),
    button(edit, '保存').click(),
  ]);
  const after = await h.get(ctx, versionPath);
  const persisted = saved.ok() && after.status === 'Draft' && after.revision > before.revision && after.changeType === changeType;
  if (persisted) await versionRow.getByRole('cell', {name:changeType, exact:true}).waitFor();
  await h.shot(page, 'catalog-draft-edited');
  await h.record('P06-A04', result(persisted), '从目录详情编辑 Draft 版本的变更类型，以保存响应和版本回读核对修订。',
    {screenshot:'catalog-draft-edited', apiId:draft.api.id, versionId:before.id, httpStatus:saved.status(),
      before:{revision:before.revision, changeType:before.changeType}, after:{revision:after.revision, changeType:after.changeType, status:after.status}});

  await catalog(page, listPath, info);
  const create = page.getByRole('button', {name:/新建 API/});
  const writerCanCreate = await create.isEnabled();
  await create.click();
  const editor = page.getByRole('dialog', {name:'新建 API'});
  const code = 'B06-UI-'+randomUUID().slice(0, 8);
  const name = '目录验收新建 '+code;
  await editor.getByLabel(/API 编码/).fill(code);
  await editor.getByLabel(/API 名称/).fill(name);
  const [created] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === listPath),
    button(editor, '保存').click(),
  ]);
  const createdBody = await created.json();
  let confirmed = false;
  if (created.ok()) {
    await page.getByRole('heading', {name, exact:true}).waitFor();
    const savedApi = (await h.get(ctx, `${base}/apis/${createdBody.id}`)).api;
    confirmed = savedApi.code === code && savedApi.name === name && savedApi.projectId === info.projectId && savedApi.lifecycleStatus === 'Draft';
  }
  await h.shot(page, 'catalog-created');
  await h.record('P06-A01', result(confirmed), '目录新建操作已提交，以同一 API 的详情和持久化回读核对编码、名称、项目及草稿状态。',
    {screenshot:'catalog-created', httpStatus:created.status(), id:createdBody.id, code, name, projectId:info.projectId, confirmed});
  return {writerCanCreate, writerCreated:confirmed};
}

async function inspectPermissions(h, data, created) {
  const {info, primary, listPath, writer} = data;
  const reader = await h.login('reader', '/apis');
  const readList = await catalog(reader.page, listPath, info);
  const readerTarget = await directoryPage(reader.page, listPath, () => byLabel(reader.page, '搜索 API').fill(primary.code),
    p => p.get('q') === primary.code);
  const readMe = await h.get(reader.ctx, base+'/auth/me');
  const writerScopeReader = readMe.scopes.some(s => s.scope.organizationId === info.organizationId &&
    s.scope.projectId === info.projectId && !s.scope.environmentId && s.accessMode === 'read_write');
  const readOnlyButton = await reader.page.getByRole('button', {name:/新建 API/}).isDisabled();
  await h.shot(reader.page, 'catalog-reader');
  await h.record('P06-P02', result(writer.permissions.includes('api.create') && created.writerCanCreate && created.writerCreated &&
    writerScopeReader && !readMe.permissions.includes('api.create') && readOnlyButton), '有 api.create 的账号通过目录新建成功。同项目范围可写的目录读者缺少该角色权限，新建按钮禁用。',
    {screenshots:['catalog-created','catalog-reader'], writerHasCreate:writer.permissions.includes('api.create'), ...created,
      readerHasCreate:readMe.permissions.includes('api.create'), readerCreateDisabled:readOnlyButton,
      readerProjectScopeWritable:writerScopeReader, readerAccessModes:distinct(readMe.scopes.map(s => s.accessMode))});
  const noRead = await h.login('noRead', '/apis');
  await setScope(noRead.page, info);
  const noReadMe = await h.get(noRead.ctx, base+'/auth/me');
  await noRead.page.getByText('共 0 条 · 每页 50 条', {exact:true}).waitFor();
  const denied = await noRead.ctx.request.get(listPath+'?directory=true&environmentId='+info.environmentId);
  const displayed = await table(noRead.page).locator('tbody tr').count();
  const selectsProject = await byLabel(noRead.page, '当前项目').inputValue() === info.projectId;
  await h.shot(noRead.page, 'catalog-no-read');
  await h.record('P06-P01', result(readMe.permissions.includes('api.read') && readerTarget.items.some(v => v.id === primary.id) &&
    selectsProject && !noReadMe.permissions.includes('api.read') && [403,404].includes(denied.status()) && displayed === 0),
    '同项目成员按 api.read 对照。目录读者取得项目数据，缺少 api.read 的成员可见项目但目录无数据，常规只读集合请求未获授权。',
    {screenshots:['catalog-reader','catalog-no-read'], readerTotal:readList.total, readerTargetIds:readerTarget.items.map(v => v.id), readerHasRead:readMe.permissions.includes('api.read'),
      noReadHasRead:noReadMe.permissions.includes('api.read'), projectSelectable:selectsProject, noReadRows:displayed, noReadHttp:denied.status()});
  const limited = await h.login('limited', '/apis');
  const scopes = await h.get(limited.ctx, base+'/scope-tree');
  const other = scopes.projects.find(v => v.id === info.otherProjectId);
  assert.ok(other, '限域账号需有可见的对照项目');
  const env = scopes.environments.find(v => v.projectId === other.id);
  const otherInfo = {organizationId:other.organizationId, projectId:other.id, environmentId:env?.id};
  const otherList = await catalog(limited.page, `${base}/projects/${other.id}/apis`, otherInfo);
  const options = await byLabel(limited.page, '当前项目').locator('option').evaluateAll(nodes => nodes.map(n => n.value).filter(Boolean));
  await h.shot(limited.page, 'catalog-project-scope');
  const foreignSearch = await directoryPage(limited.page, `${base}/projects/${other.id}/apis`,
    () => byLabel(limited.page, '搜索 API').fill(primary.code), p => p.get('q') === primary.code);
  const isolated = !options.includes(info.projectId) && !scopes.projects.some(p => p.id === info.projectId) &&
    otherList.items.some(v => v.id === info.otherApiId) && otherList.items.every(v => v.projectId === other.id) &&
    !foreignSearch.items.some(v => v.id === primary.id);
  await h.record('P06-S02', result(isolated), '对照账号在项目选择器和范围树中只见授权项目。其目录显示本项目 API，搜索主项目编码后未返回主项目样本。',
    {screenshot:'catalog-project-scope', primaryProjectId:info.projectId, allowedProjectId:other.id,
      visibleProjectOptions:options, treeProjects:scopes.projects.map(v => v.id), visibleApis:otherList.items.map(v => ({id:v.id, projectId:v.projectId})),
      searchedCode:primary.code, foreignMatches:foreignSearch.total});
}

export async function run(h) {
  const info = h.info;
  const {page, ctx} = await h.login('writer', '/apis');
  const listPath = `${base}/projects/${info.projectId}/apis`;
  const initial = await catalog(page, listPath, info);
  const detail = await h.get(ctx, `${base}/apis/${info.apiId}?environmentId=${info.environmentId}`);
  const directory = await h.get(ctx, listPath+'?'+new URLSearchParams({directory:'true', environmentId:info.environmentId, q:detail.api.code}));
  const primary = directory.items.find(item => item.id === info.apiId);
  assert.ok(primary, '目录应包含夹具的已发布 API');
  const routes = [];
  for (const version of detail.versions) {
    const page = await h.get(ctx, `${base}/environments/${info.environmentId}/routes?apiVersionId=${version.id}`);
    routes.push(...page.items);
  }
  assert.ok(routes.some(route => route.id === info.routeId), '需有归属于样本的真实路由');
  const writer = await h.get(ctx, base+'/auth/me');
  const data = {info, listPath, initial, detail, primary, routes, writer};
  await inspectFields(h, page, ctx, data);
  await inspectStates(h, page, ctx, data);
  const created = await inspectActions(h, page, ctx, data);
  await inspectPermissions(h, data, created);
}
