import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {after, before, test} from 'node:test';
import {organizationPermissions} from './identity-fixture.mjs';

const {chromium} = createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const dist = process.env.WEBAPI_CONSOLE_DIST;
const policyA = '497487fe-b0e2-4a50-b47d-a5edf075d67d';
const policyB = '249d8d90-7b48-4294-9c96-089f9c65d104';
const button = (root, name) => root.getByRole('button', {name, exact:true});
let browser;
before(async () => { browser = await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE}); });
after(async () => { await browser?.close(); });

async function fixture(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(4000);
  const project = {id:'project', organizationId:'org', name:'一厂'};
  const secondProject = {...project, id:'second-project', name:'二厂'};
  const production = {id:'prod', projectId:project.id, code:'PROD', name:'生产一', isProduction:true,
    status:'Active', sortOrder:1, releasePolicyId:policyA, gatewayPublicUrl:'https://api.example.test',
    gatewayInternalUrl:null, basePath:'/', accessAddressRevision:1, revision:3};
  const records = {prod:production, dev:{...production, id:'dev', code:'DEV', name:'测试', isProduction:false},
    second:{...production, id:'second', projectId:secondProject.id, code:'SECOND', name:'生产二'}};
  const tree = {organizations:[{id:'org', name:'企业'}], projects:[project, secondProject]};
  const writes = [];
  await page.route('**/*', async route => {
    const request = route.request(), {pathname} = new URL(request.url());
    const reply = (json, status = 200) => route.fulfill({json, status});
    if (pathname.startsWith('/assets/')) return route.fulfill({path:join(dist, pathname.slice(1))});
    if (pathname === '/environments') return route.fulfill({path:join(dist, 'index.html')});
    const path = pathname.slice('/api/v1'.length);
    if (path === '/auth/me') return reply({id:'operator', username:'operator', displayName:'环境管理员',
      ...organizationPermissions('org', ['environment.read','environment.write']),
      scopes:[{scope:{organizationId:'org'}, accessMode:'read_write'}]});
    if (path === '/auth/csrf') return reply({token:'test-csrf'});
    if (path === '/scope-tree') return reply({...tree, environments:Object.values(records)});
    if (path.startsWith('/projects/') && path.endsWith('/environments')) {
      const projectId=path.split('/')[2];
      if (request.method()==='POST') {
        const body=request.postDataJSON();
        const created={...production,...body,id:'created',projectId,revision:1};
        records.created=created;
        writes.push({id:created.id,body,method:'POST'});
        return reply(created,201);
      }
      const items = Object.values(records).filter(row => row.projectId === projectId);
      return reply({items, total:items.length, page:1, pageSize:50});
    }
    const row = records[path.split('/')[2]];
    if (path.startsWith('/environments/') && row) {
      if (request.method() === 'GET') return reply(row);
      assert.equal(request.method(),'PUT');
      const body = request.postDataJSON(), headers = request.headers();
      writes.push({id:row.id, body, revision:headers['if-match'], key:headers['idempotency-key']});
      if (headers['if-match'] !== '"'+row.revision+'"') return reply({code:'stale_revision', detail:'修订已变更'}, 412);
      Object.assign(row, body, {revision:row.revision+1});
      return reply(row);
    }
    throw Error('Unexpected fixture request '+request.method()+' '+pathname);
  });
  await page.goto('http://127.0.0.1/environments');
  const editor = page.getByRole('dialog', {name:/编辑环境/});
  const confirmation = editor.getByRole('alertdialog');
  async function edit(row) {
    const tableRow = page.getByRole('row').filter({has:page.getByRole('cell',{name:row.code,exact:true})});
    await button(tableRow,'编辑').click();
    await editor.getByLabel(/^环境编码/).waitFor();
  }
  async function review() {
    const first = Promise.race([
      confirmation.waitFor().then(() => 'confirmation'),
      page.waitForResponse(r => r.request().method()==='PUT', {timeout:4000}).then(() => 'write'),
    ]);
    await button(editor,'保存').click();
    assert.equal(await first,'confirmation','first save must request confirmation before writing');
  }
  return {page, records, writes, tree, editor, confirmation, edit, review};
}

test('a production policy edit is written exactly once after explicit confirmation', async t => {
  const {records, writes, editor, confirmation, edit, review} = await fixture(t);
  await edit(records.prod);
  await editor.getByLabel(/^审批模板 ID/).fill(policyB);
  await review();
  assert.match(await confirmation.innerText(), /PROD/);
  assert.match(await confirmation.innerText(), /审批模板/);
  assert.equal(writes.length, 0);
  await button(confirmation,'取消').click();
  assert.equal(records.prod.releasePolicyId, policyA);
  assert.equal(records.prod.revision, 3);
  await editor.getByLabel(/^环境名称/).fill('改名生产');
  await review();
  assert.equal(writes.length, 0);
  const commit = button(confirmation,'确认保存');
  await commit.evaluate(control => { control.click(); control.click(); });
  await editor.waitFor({state:'hidden'});
  assert.equal(writes.length, 1);
  assert.equal(writes[0].id,'prod');
  assert.equal(writes[0].revision,'"3"');
  assert.ok(writes[0].key);
  assert.equal(records.prod.releasePolicyId,policyB);
  assert.equal(records.prod.name,'改名生产');
  assert.equal(records.prod.revision,4);
});

test('changing the scope or edited environment invalidates the pending production confirmation', async t => {
  const {page, records, writes, tree, editor, confirmation, edit, review} = await fixture(t);
  await edit(records.prod);
  await editor.getByLabel(/^审批模板 ID/).fill(policyB);
  await review();
  const oldConfirm = await button(confirmation,'确认保存').elementHandle();
  tree.projects = tree.projects.filter(p => p.id === 'second-project');
  await page.getByRole('button',{name:'刷新会话与权限'}).dispatchEvent('click');
  await editor.waitFor({state:'hidden'});
  await edit(records.second);
  await oldConfirm.evaluate(button => button.click());
  assert.equal(writes.length,0);
  assert.equal(await confirmation.count(),0);
  await editor.getByLabel(/^审批模板 ID/).fill(policyB);
  await review();
  await button(confirmation,'确认保存').click();
  await editor.waitFor({state:'hidden'});
  assert.deepEqual(writes.map(write => write.id),['second']);
  assert.equal(records.prod.releasePolicyId,policyA);
});

test('production status, classification and access changes each need confirmation', async t => {
  const {records, writes, editor, confirmation, edit, review} = await fixture(t);
  await edit(records.prod);
  for (const [field, value, kind] of [
    [/^状态/,'Disabled','select'],['生产环境',false,'check'],[/^Gateway 对外访问地址/,'https://new.example.test'],
    [/^Gateway 内网访问地址/,'https://inside.example.test'],[/^API 外部路径前缀/,'/v2'],
  ]) {
    const input = editor.getByLabel(field, {exact:typeof field==='string'});
    const original = kind==='check' ? await input.isChecked() : await input.inputValue();
    const set = next => kind==='check' ? input.setChecked(next) : kind==='select' ? input.selectOption(next) : input.fill(next);
    await set(value);
    await review();
    await button(confirmation,'取消').click();
    await set(original);
  }
  assert.equal(writes.length,0);
});

test('a scope change before the confirmed write is sent cancels the old environment request', async t => {
  const {page, records, writes, tree, editor, confirmation, edit, review} = await fixture(t);
  await edit(records.prod);
  await editor.getByLabel(/^审批模板 ID/).fill(policyB);
  await review();
  const paused = Promise.withResolvers();
  await page.route('**/api/v1/auth/csrf', route => paused.resolve(route), {times:1});
  await button(confirmation,'确认保存').click();
  const csrf = await paused.promise;
  tree.projects = tree.projects.filter(project => project.id === 'second-project');
  await page.getByRole('button',{name:'刷新会话与权限'}).dispatchEvent('click');
  await editor.waitFor({state:'hidden'});
  await csrf.fulfill({json:{token:'fixture-csrf'}});
  await (await csrf.request().response())?.finished();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(writes.length,0,'the old environment must receive no write after the scope changes');
  assert.equal(records.prod.releasePolicyId,policyA);
});

test('a confirmed production write stops while the scope tree is still refreshing even when CSRF returns first', async t => {
  const {page, records, writes, editor, confirmation, edit, review} = await fixture(t);
  await edit(records.prod);
  await editor.getByLabel(/^审批模板 ID/).fill(policyB);
  await review();
  const waitingCsrf=Promise.withResolvers(),waitingTree=Promise.withResolvers();
  await page.route('**/api/v1/auth/csrf',route=>waitingCsrf.resolve(route),{times:1});
  await button(confirmation,'确认保存').click();
  const csrf=await waitingCsrf.promise;
  await page.route('**/api/v1/scope-tree',route=>waitingTree.resolve(route),{times:1});
  await button(page,'刷新会话与权限').dispatchEvent('click');
  const scopeTree=await waitingTree.promise;
  try {
    assert.equal(await page.getByLabel('当前项目',{exact:true}).inputValue(),'project');
    await csrf.fulfill({json:{token:'fixture-csrf'}});
    await (await csrf.request().response())?.finished();
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    assert.equal(writes.length,0,'the pending scope tree must invalidate the write before CSRF returns');
    assert.equal(records.prod.releasePolicyId,policyA);
    assert.equal(await editor.isVisible(),false);
  } finally { await scopeTree.fallback(); }
});

test('the initial scope load permits normal environment creation and editing', async t => {
  const {page, records, writes, editor, edit}=await fixture(t);
  await button(page,'＋ 新建').click();
  const create=page.getByRole('dialog',{name:'新建环境',exact:true});
  await create.getByLabel(/^环境编码/).fill('NEW');
  await create.getByLabel(/^环境名称/).fill('新建环境');
  await button(create,'保存').click();
  await create.waitFor({state:'hidden'});
  assert.equal(writes[0].method,'POST');
  assert.equal(records.created.projectId,'project');
  await edit(records.created);
  await editor.getByLabel(/^环境名称/).fill('已编辑环境');
  await button(editor,'保存').click();
  await editor.waitFor({state:'hidden'});
  assert.equal(writes.length,2);
  assert.equal(records.created.name,'已编辑环境');
  assert.equal(records.created.revision,2);
});

test('a nonproduction policy edit and production display-only changes keep single-step save', async t => {
  const {records, writes, editor, edit} = await fixture(t);
  await edit(records.dev);
  await editor.getByLabel(/^审批模板 ID/).fill(policyB);
  await button(editor,'保存').click();
  await editor.waitFor({state:'hidden'});
  await edit(records.prod);
  await editor.getByLabel(/^环境名称/).fill('生产一改名');
  await editor.getByLabel(/^Gateway 对外访问地址/).fill('https://api.example.test/');
  await button(editor,'保存').click();
  await editor.waitFor({state:'hidden'});
  assert.deepEqual(writes.map(write => write.id),['dev','prod']);
  assert.equal(records.dev.releasePolicyId,policyB);
  assert.equal(records.prod.name,'生产一改名');
});

test('adopting a concurrent production revision requires confirmation against the newly read environment', async t => {
  const {records, writes, editor, confirmation, edit, review} = await fixture(t);
  await edit(records.dev);
  await editor.getByLabel(/^环境名称/).fill('保留草稿');
  Object.assign(records.dev,{isProduction:true,revision:4});
  await button(editor,'保存').click();
  await button(editor,'查看最新内容').click();
  await button(editor,'保持我的输入，采用最新修订').click();
  await review();
  assert.equal(writes.length,1);
  assert.equal(records.dev.isProduction,true);
  await button(confirmation,'确认保存').click();
  await editor.waitFor({state:'hidden'});
  assert.equal(writes.length,2);
  assert.equal(writes[1].revision,'"4"');
  assert.equal(records.dev.isProduction,false);
});
