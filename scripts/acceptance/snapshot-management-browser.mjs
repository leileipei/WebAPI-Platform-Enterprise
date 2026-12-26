import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {assertFixtureBinding, assertServedIdentity, claimEvidenceDirectory} from './project-counts-guards.mjs';

const [fixturePath, evidencePath] = process.argv.slice(2);
const directory = path.resolve(fixturePath), output = path.resolve(evidencePath);
const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fixture = await json(path.join(directory, 'fixture.json'));
const info = await json(path.join(directory, 'context.json'));
const credentials = await json(path.join(directory, 'browser-private.json'));
assert.equal(fixture.scenario, 'snapshot-management');
const base = new URL(fixture.url);
assertFixtureBinding(base.href, directory, fixture, credentials, info);
const identity = await fetch(new URL('/acceptance-identity.json', base), {redirect:'error'});
assert.equal(identity.status, 200);
assertServedIdentity(fixture, await identity.json());
for (const [file, expected] of Object.entries(fixture.staticFiles)) {
  const res = await fetch(new URL('/' + file, base), {redirect:'error'});
  assert.equal(res.status, 200);
  assert.equal(digest(Buffer.from(await res.arrayBuffer())), expected);
}
await claimEvidenceDirectory(output);
const viewport = {width:1440, height:960};
const {chromium} = createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const browser = await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE});
const snap = '/api/v1/environments/' + info.environmentId + '/snapshots';
const [first, second] = info.versions;
const observations = {}, permissions = [], screenshots = {};
let phase = 'setup';
const errors = [];

async function login(name) {
  const account = credentials.accounts.find(row => row.name === name);
  assert.ok(account);
  const context = await browser.newContext({viewport, locale:'zh-CN', timezoneId:'Asia/Shanghai', baseURL:base.origin});
  await context.route('**/*', route => new URL(route.request().url()).origin === base.origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.name));
  await page.goto('/snapshots');
  await page.getByRole('textbox', {name:'用户名', exact:true}).fill(account.username);
  await page.getByLabel('密码', {exact:true}).fill(account.password);
  const logged = page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/auth/login' && r.request().method() === 'POST');
  await page.getByRole('button', {name:'登录', exact:true}).click();
  assert.equal((await logged).status(), 200);
  await page.getByLabel('当前环境').waitFor();
  return {context, page};
}

async function get(context, url) {
  const response = await context.request.get(url);
  assert.equal(response.status(), 200, url);
  return response.json();
}
const row = (page, version) => page.locator('tbody tr').filter({has:page.locator('td:first-child').filter({hasText:new RegExp('^' + version + '$')})});
async function capture(page, name) {
  const file = name + '.png';
  const bytes = await page.screenshot({path:path.join(output, file), animations:'disabled'});
  screenshots[file] = digest(bytes);
}
async function checkPermissions(name) {
  const {context, page} = await login(name);
  try {
    const statuses = [];
    for (const suffix of ['', '/1', '/1/download', '/rollback-source']) {
      const response = await context.request.get(snap + suffix);
      statuses.push(response.status());
      if (name === 'no-config') assert.ok([403,404].includes(response.status()), name + suffix);
      else {
        assert.equal(response.status(), 200, name + suffix);
        if (suffix === '/rollback-source') assert.equal((await response.json()).source, null);
      }
    }
    const csrf = await get(context, '/api/v1/auth/csrf');
    const attempt = await context.request.post('/api/v1/releases/' + second.releaseId + '/rollback', {
      data:{targetConfigVersion:1}, headers:{'X-CSRF-Token':csrf.token, 'Idempotency-Key':randomUUID()}
    });
    assert.equal(attempt.status(), 403, 'Rollback permission ' + name);
    if (name === 'no-config') {
      await page.waitForFunction(() => document.querySelector('main')?.innerText.match(/无权|权限|不可访问|不存在/));
      assert.equal(await page.getByRole('link', {name:'下载 JSON'}).count(), 0);
    } else {
      await page.getByRole('link', {name:'下载 JSON'}).first().waitFor();
      assert.equal(await page.getByRole('link', {name:'关联发布'}).count(), name === 'viewer' ? 0 : 2);
    }
    assert.equal(await page.getByRole('button', {name:'回滚到此版本'}).count(), 0);
    if (name === 'viewer') await capture(page, 'read-only');
    permissions.push({role:name, list:statuses[0], detail:statuses[1], download:statuses[2], source:statuses[3],
      sourceVisible:false, create:attempt.status(), rollbackButtons:0});
  } finally { await context.close(); }
}

try {
  for (const name of ['viewer','read-scope','no-config']) {
    phase = 'permission-' + name;
    await checkPermissions(name);
  }
  phase = 'list';
  const {context, page} = await login('writer');
  await page.getByRole('button', {name:'回滚到此版本'}).waitFor();
  const list = await get(context, snap);
  assert.deepEqual(list.items.map(item => item.configVersion), [2,1]);
  assert.equal(list.total, 2);
  for (const version of [first, second]) {
    const entry = list.items.find(item => item.configVersion === version.configVersion);
    assert.equal(entry.payloadHash, version.payloadHash);
    assert.equal(entry.sizeBytes, version.sizeBytes);
    assert.equal(entry.latestDeploymentSequence, version.deploymentSequence);
    assert.equal(entry.latestReleaseId, version.releaseId);
    const cells = row(page, version.configVersion).getByRole('cell');
    assert.deepEqual((await cells.allTextContents()).slice(0,6),
      [String(version.configVersion),'Published',version.payloadHash,String(version.sizeBytes),String(version.deploymentSequence),'Succeeded']);
  }
  for (const [index, expected] of [[1,[2]], [2,[1]], [3,[]]]) {
    const part = await get(context, snap + '?page=' + index + '&pageSize=1');
    assert.equal(part.total, 2);
    assert.deepEqual(part.items.map(x => x.configVersion), expected);
  }
  await capture(page, 'versions');
  observations['P25-C01'] = {versions:[2,1], oneRowPages:[[2],[1],[]], total:list.total};
  observations['P25-C02'] = {originalBytes:info.versions, displayMatchesBoth:true};

  phase = 'release';
  for (const version of [first, second]) {
    const link = row(page, version.configVersion).getByRole('link', {name:'关联发布'});
    const target = '/releases/' + version.releaseId;
    assert.equal(await link.getAttribute('href'), target);
    await link.click();
    await page.waitForURL(new URL(target, base).href);
    const detail = await get(context, '/api/v1' + target);
    assert.equal(detail.state, 'Succeeded');
    assert.equal(detail.deploymentSequence, version.deploymentSequence);
    await page.getByText(detail.releaseNo, {exact:true}).first().waitFor();
    if (version === second) await capture(page, 'release');
    await page.goto('/snapshots');
    await page.getByRole('button', {name:'回滚到此版本'}).waitFor();
  }
  observations['P25-C03'] = {links:info.versions.map(v => ({version:v.configVersion, releaseId:v.releaseId, sequence:v.deploymentSequence})), openedBothDetails:true};

  phase = 'view-and-download';
  const management = [];
  for (const version of [1,2]) {
    const item = row(page, version);
    await item.getByRole('button', {name:'查看管理视图'}).click();
    const view = await get(context, snap + '/' + version);
    await page.locator('section.details pre').waitFor();
    assert.deepEqual(JSON.parse(await page.locator('section.details pre').innerText()), view);
    assert.equal(view.exportType, 'ManagementViewNotRuntimePayload');
    assert.equal(view.environmentId, info.environmentId);
    assert.equal(view.configVersion, version);
    assert.ok(view.applications.some(a => a.credentials.length), 'Credential-bearing fixture required');
    for (const application of view.applications) for (const credential of application.credentials)
      assert.deepEqual(Object.keys(credential).sort(), ['accessKey','expiresAt','id','status','validFrom']);
    assert.doesNotMatch(JSON.stringify(view), /secretHash|passwordHash/i);
    const link = item.getByRole('link', {name:'下载 JSON'});
    const href = await link.getAttribute('href');
    assert.equal(href, snap + '/' + version + '/download');
    const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
    const response = await context.request.get(href);
    assert.equal(response.status(), 200);
    const filename = download.suggestedFilename();
    assert.equal(filename, 'snapshot-' + version + '-management.json');
    assert.match(response.headers()['content-type'], /application\/json/);
    assert.match(response.headers()['cache-control'], /no-store/);
    const bytes = await fs.readFile(await download.path());
    assert.equal(digest(bytes), digest(await response.body()));
    assert.deepEqual(JSON.parse(bytes.toString()), view);
    management.push({version, filename, downloadSha256:digest(bytes), sizeBytes:bytes.length,
      exportType:view.exportType, populatedCredentialCollection:true, redacted:true});
    await download.delete();
    await page.getByRole('button', {name:'关闭视图'}).click();
  }
  observations['P25-C05'] = {versions:[1,2], renderedJsonMatchesHttp:true, redacted:true};
  observations['P25-A01'] = {downloads:management};

  phase = 'compare';
  await row(page, 1).getByRole('button', {name:'设为基准'}).click();
  await row(page, 2).getByRole('button', {name:'与基准比较'}).click();
  const diff = page.locator('section.details').filter({has:page.getByRole('heading', {name:'版本 1 → 2 的配置差异'})});
  const originalView = await get(context, snap + '/1'), otherView = await get(context, snap + '/2');
  const [before] = originalView.routes, [after] = otherView.routes;
  assert.equal(before.id, after.id);
  assert.notEqual(before.clusterId, after.clusterId);
  assert.notEqual(before.apiVersionId, after.apiVersionId);
  const oldCluster = originalView.clusters.find(v => v.id === before.clusterId);
  const newCluster = otherView.clusters.find(v => v.id === after.clusterId);
  assert.equal(oldCluster.sourceId, newCluster.sourceId);
  assert.notDeepEqual(oldCluster.destinations, newCluster.destinations);
  async function checkChange(section, label, expected) {
    const item = section.locator('details').filter({has:page.getByText(label, {exact:true})});
    await item.locator('summary').click();
    assert.deepEqual((await item.locator('pre').allInnerTexts()).map(text => JSON.parse(text)), expected);
    await item.locator('summary').click();
  }
  const routeLabel = '修改 · 路由 · ' + before.id;
  await checkChange(diff, routeLabel, [before, after]);
  await checkChange(diff, '移除 · 后端集群 · ' + before.clusterId, [oldCluster]);
  await checkChange(diff, '新增 · 后端集群 · ' + after.clusterId, [newCluster]);
  await diff.scrollIntoViewIfNeeded();
  await capture(page, 'difference');
  const changeLabels = await diff.locator('summary').allTextContents();
  await page.getByRole('button', {name:'清除比较'}).click();
  assert.equal(await diff.count(), 0);
  await row(page, 2).getByRole('button', {name:'设为基准'}).click();
  await row(page, 1).getByRole('button', {name:'与基准比较'}).click();
  const reverse = page.locator('section.details').filter({has:page.getByRole('heading', {name:'版本 2 → 1 的配置差异'})});
  await checkChange(reverse, routeLabel, [after, before]);
  await checkChange(reverse, '移除 · 后端集群 · ' + after.clusterId, [newCluster]);
  await checkChange(reverse, '新增 · 后端集群 · ' + before.clusterId, [oldCluster]);
  await page.getByRole('button', {name:'清除比较'}).click();
  observations['P25-C04'] = {changeLabels, route:before.id, clusterSource:oldCluster.sourceId, bothSidesMatchHttp:true};
  observations['P25-A02'] = {directions:[[1,2],[2,1]], reversedValuesMatch:true, clearWorks:true};

  phase = 'rollback';
  assert.equal(await row(page, 2).getByRole('button', {name:'回滚到此版本'}).count(), 0);
  const rollback = row(page, 1).getByRole('button', {name:'回滚到此版本'});
  await rollback.click();
  await page.getByRole('button', {name:'取消', exact:true}).click();
  await rollback.click();
  await page.getByRole('heading', {name:'回滚到配置版本 1'}).waitFor();
  await capture(page, 'confirm-rollback');
  const command = page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/releases/' + second.releaseId + '/rollback' && r.request().method() === 'POST');
  await page.getByRole('button', {name:'创建回滚草稿'}).click();
  const result = await command;
  assert.equal(result.status(), 200);
  const draft = await result.json();
  assert.equal(draft.state, 'Draft');
  assert.equal(draft.rollbackOf, second.releaseId);
  assert.equal(draft.targetConfigVersion, 1);
  assert.ok(result.request().headers()['idempotency-key']);
  await page.waitForURL(new URL('/releases/' + draft.id, base).href);
  await page.getByText(draft.releaseNo, {exact:true}).first().waitFor();
  await capture(page, 'rollback-draft');
  const draftFile = path.join(directory, 'commands', 'rollback-draft');
  await fs.writeFile(draftFile + '.tmp', draft.id, {flag:'wx', mode:0o600});
  await fs.rename(draftFile + '.tmp', draftFile);
  phase = 'lifecycle';
  let lifecycle;
  for (let i = 0; i < 200; i++) {
    try { lifecycle = await json(path.join(directory, 'lifecycle.json')); break; }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; await delay(200); }
  }
  assert.equal(lifecycle?.owner, fixture.owner);
  assert.equal(lifecycle.payloadBytesMatch, true);
  assert.equal(lifecycle.enrolledTestNodes, 2);
  assert.deepEqual(lifecycle.restored, {...first, releaseId:draft.id, deploymentSequence:3});
  const restoredRelease = await get(context, '/api/v1/releases/' + draft.id);
  assert.equal(restoredRelease.state, 'Succeeded');
  assert.equal(restoredRelease.targets.filter(t => t.acknowledged).length, 2);
  const originalRelease = await get(context, '/api/v1/releases/' + second.releaseId);
  assert.equal(originalRelease.state, 'RolledBack');
  const byStage = Object.fromEntries(lifecycle.timeline.map(item => [item.stage,item]));
  assert.equal(byStage['rollback-submitted'].releaseState, 'WaitingApproval');
  observations['P25-A03'] = {sourceVersion:2, targetVersion:1, draftId:draft.id, submittedState:'WaitingApproval',
    restored:lifecycle.restored, identicalHistoricalBytes:true, acknowledgedTargets:2, originalReleaseState:originalRelease.state};
  permissions.push({role:'writer', list:200, detail:200, download:200, sourceVisible:true, create:result.status()});
  observations['P25-P01'] = {roles:permissions};
  const endList = await get(context, snap);
  await page.goto('/snapshots');
  await page.getByRole('cell', {name:'Failed', exact:true}).first().waitFor();
  assert.equal(endList.items[0].status, 'Failed');
  const restoredRow = endList.items.find(v => v.configVersion === 1);
  assert.equal(restoredRow.latestReleaseId, draft.id);
  assert.equal(restoredRow.latestDeploymentSequence, 3);
  await capture(page, 'snapshot-states');
  const required = ['Building','Validated','Published','Failed','Superseded'];
  const observed = [...new Set(lifecycle.timeline.flatMap(stage => stage.versions.map(v => v.status)))];
  observations['P25-S01'] = {required, observed, missing:required.filter(state => !observed.includes(state)), timeline:lifecycle.timeline};
  assert.deepEqual(errors, []);
  const receipt = {productRevision:fixture.productRevision, owner:fixture.owner, classification:info.classification,
    verifiedAt:new Date().toISOString(), sourceManifestSha256:fixture.sourceManifestSha256, staticFiles:fixture.staticFiles,
    fixtureSources:fixture.toolFiles, browserVersion:browser.version(), viewport, observations, screenshots, pageErrors:errors};
  await fs.writeFile(path.join(output, 'observations.json'), JSON.stringify(receipt,null,2)+'\n', {flag:'wx'});
  console.log('B03', Object.keys(observations).length, 'requirements checked; missing snapshot states:', observations['P25-S01'].missing.join(', '));
} catch (error) {
  console.error('Snapshot acceptance stopped at', phase);
  throw error;
} finally { await browser.close(); }
