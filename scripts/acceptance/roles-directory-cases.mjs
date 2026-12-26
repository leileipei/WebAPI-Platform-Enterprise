import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';

const roles = '/api/v1/roles';
const button = (root, name) => root.getByRole('button', {name, exact:true});
const row = (page, code) => page.getByRole('row').filter({has:page.getByRole('cell', {name:code, exact:true})});
const table = page => page.getByRole('table').filter({has:page.getByRole('columnheader', {name:'角色编码', exact:true})});

function state(role) {
  if (!role) return null;
  const {id, code, name, organizationId, isSystem, userCount, revision, permissions} = role;
  return {id, code, name, organizationId, isSystem, userCount, revision, permissions:[...permissions].sort()};
}

async function openDirectory(page, organizationId) {
  const editor = page.getByRole('dialog');
  if (await button(editor, '关闭').isVisible()) {
    await button(editor, '关闭').click();
    const discard = page.getByRole('alertdialog', {name:'放弃未保存的修改'});
    if (await discard.isVisible()) await button(discard, '确认放弃').click();
  }
  await page.goto(new URL('/roles', page.url()).href);
  await page.getByRole('heading', {name:'角色管理', exact:true}).waitFor();
  await page.getByRole('combobox', {name:'角色管理范围'}).selectOption(organizationId);
  // A completed empty directory is also an observable result.
  await page.waitForFunction(() => {
    const catalog = document.querySelector('main .card');
    return catalog && !catalog.querySelector('[role=status].empty') &&
      !!catalog.querySelector('tbody tr, button.primary:enabled, [role=alert]');
  });
}

async function snapshot(page) {
  return table(page).evaluate(node => {
    const headers = Array.from(node.tHead.rows[0].cells, cell => cell.innerText.trim());
    const rows = Array.from(node.tBodies[0].rows, item =>
      Object.fromEntries(Array.from(item.cells, (cell, i) => [headers[i], cell.innerText.trim()])));
    return {headers, rows};
  });
}

async function observeMutation(page, method, path, click) {
  const [response] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === path && res.request().method() === method),
    click(),
  ]);
  const body = response.status() === 204 ? null : await response.json();
  return {status:response.status(), roleId:body?.id ?? null, problemCode:body?.code && !response.ok() ? body.code : null};
}

async function submitRole(page, title, code, name, method, path) {
  const editor = page.getByRole('dialog', {name:title, exact:true});
  await editor.getByLabel('编码').fill(code);
  await editor.getByLabel('名称').fill(name);
  const response = await observeMutation(page, method, path, () => button(editor, '保存').click());
  if (response.status === 200) await editor.waitFor({state:'hidden'});
  return response;
}

async function problem(response) {
  const content = await response.json().catch(() => null);
  return {status:response.status(), problemCode:content?.code ?? null};
}

export async function run(h) {
  const {organizationId, builtinRoleId, referencedRoleId} = h.info;
  const directory = roles + '?' + new URLSearchParams({organizationId});
  const tag = randomUUID().slice(0, 8);
  const writer = await h.login('writer', '/roles');
  const {ctx, page} = writer;
  const list = () => h.get(ctx, directory);
  const byId = async id => state((await list()).find(role => role.id === id));
  let created, copied;

  async function verify(id, passed, failed, check) {
    const facts = {};
    let verdict, observation;
    try {
      const result = await check(facts);
      verdict = result == null ? 'pending' : result ? 'pass' : 'fail';
      observation = result == null ? '本项的合成资源或依赖操作未就绪，已保留执行到的观察。' : result ? passed : failed;
    } catch (error) {
      verdict = 'pending';
      observation = '本项未取得完整的浏览器与服务端观察，已保留取得的事实。';
      facts.errorType = error.name;
      facts.browserOperation = error.message?.match(/^(?:locator|page|frame|apiRequestContext)\.[A-Za-z]+/)?.[0] ?? null;
    }
    await h.record('P35-' + id, verdict, observation, facts);
  }

  // The only API deletion probes are the two disposable seeds bound to this batch.
  async function protectSeed(id, code, isSystem, facts) {
    const expectedId = isSystem ? builtinRoleId : referencedRoleId;
    const expectedCode = isSystem ? 'B05_BUILTIN' : 'B05_REFERENCED';
    const before = await byId(id);
    facts.before = before;
    if (!before || id !== expectedId || code !== expectedCode || before.code !== expectedCode ||
        before.organizationId !== organizationId || before.isSystem !== isSystem ||
        before.userCount !== (isSystem ? 0 : 1)) return null;
    const control = button(row(page, code), '删除角色');
    facts.uiDeleteDisabled = await control.isVisible() && await control.isDisabled();
    const {token} = await h.get(ctx, '/api/v1/auth/csrf');
    const response = await ctx.request.delete(new URL(roles + '/' + id, page.url()).href, {
      maxRedirects:0, headers:{'X-CSRF-Token':token, 'Idempotency-Key':randomUUID(), 'If-Match':'"' + before.revision + '"'},
    });
    facts.serverDelete = await problem(response);
    facts.after = await byId(id);
    return facts.uiDeleteDisabled && facts.serverDelete.status === 409 && facts.serverDelete.problemCode === 'role_in_use' &&
      equal(before, facts.after);
  }

  try {
    await verify('A01', '管理员从角色目录新建角色，列表和服务端回读均显示新的未分配自定义角色。',
      '新建角色的页面操作、目录显示或服务端回读与提交内容不一致。', async facts => {
        await openDirectory(page, organizationId);
        const code = 'B05_NEW_' + tag, name = 'B05 新建角色 ' + tag;
        const create = button(page, '＋ 新建');
        facts.uiCreateEnabled = await create.isVisible() && await create.isEnabled();
        facts.preexisting = (await list()).some(role => role.code === code);
        if (!facts.uiCreateEnabled || facts.preexisting) return false;
        await create.click();
        facts.submission = await submitRole(page, '新建角色', code, name, 'POST', roles);
        facts.readback = state((await list()).find(role => role.code === code));
        if (!facts.readback || facts.submission.status !== 200 || facts.submission.roleId !== facts.readback.id ||
            facts.readback.isSystem || facts.readback.organizationId !== organizationId) return false;
        created = facts.readback;
        await openDirectory(page, organizationId);
        facts.uiName = await row(page, code).getByRole('cell', {name, exact:true}).isVisible();
        return facts.uiName && created.name === name && created.organizationId === organizationId &&
          created.isSystem === false && created.userCount === 0 && equal(created.permissions, []);
      });

    await openDirectory(page, organizationId);
    const catalog = await list(), view = await snapshot(page);
    const cell = (code, column) => view.rows.find(item => item['角色编码'] === code)?.[column] ?? null;
    const seed = catalog.find(item => item.id === builtinRoleId);
    const referenced = catalog.find(item => item.id === referencedRoleId);
    await h.shot(page, 'b05-role-directory');

    await verify('C01', '组织角色表中的全部编码、名称和行数与已登录管理员回读的角色目录相符。',
      '角色表的编码、名称或行数与服务端目录不符。', async facts => {
        facts.organizationId = organizationId;
        facts.headers = view.headers;
        facts.displayed = view.rows.map(item => [item['角色编码'], item['角色名称']]);
        facts.server = catalog.map(item => [item.code, item.name]);
        return catalog.length > 0 && catalog.every(item => item.organizationId === organizationId) &&
          facts.displayed.length === facts.server.length && facts.server.every(([code, name]) => cell(code, '角色名称') === name);
      });

    await verify('C02', '同一目录以“系统角色”列区分内置和自定义角色，逐行结果符合服务端角色类型。',
      '系统角色列未正确区分内置和自定义角色。', async facts => {
        facts.flags = catalog.map(item => ({code:item.code, expected:item.isSystem, displayed:cell(item.code, '系统角色')}));
        if (!seed || !referenced) return null;
        return seed.isSystem === true && referenced.isSystem === false &&
          facts.flags.every(item => item.displayed === (item.expected ? '是' : '否'));
      });

    await verify('C03', '角色表的权限数与逐角色授权集合相符，打开内置角色权限详情后也能核对已勾选的具体权限。',
      '角色表的权限数或内置角色权限详情与服务端授权集合不符。', async facts => {
        facts.counts = catalog.map(item => ({code:item.code, expected:item.permissions.length, displayed:cell(item.code, '权限数')}));
        if (!seed || !equal([...seed.permissions].sort(), ['api.read'])) return null;
        const preview = button(row(page, seed.code), '查看权限');
        if (!await preview.isVisible() || !await preview.isEnabled()) return false;
        await preview.click();
        const detail = page.getByRole('region', {name:'角色权限详情'});
        await detail.waitFor();
        facts.checked = await detail.locator('input:checked').evaluateAll(nodes =>
          nodes.map(input => ({code:input.getAttribute('aria-label').split(' · ').pop(), readOnly:input.disabled})));
        await h.shot(page, 'b05-role-permission-count');
        await button(detail, '关闭权限详情').click();
        return facts.counts.every(item => item.displayed === String(item.expected)) &&
          equal(facts.checked, [{code:'api.read', readOnly:true}]);
      });

    await verify('C04', '角色表与服务端用户数逐行相符，独立合成用户所引用的角色为 1，未分配的内置角色为 0。',
      '角色表的用户数与服务端计数或专用用户绑定不符。', async facts => {
        facts.counts = catalog.map(item => ({code:item.code, expected:item.userCount, displayed:cell(item.code, '用户数')}));
        if (!seed || !referenced) return null;
        return seed.userCount === 0 && referenced.userCount === 1 &&
          facts.counts.every(item => Number.isInteger(item.expected) && item.displayed === String(item.expected));
      });

    await verify('P01', '持有 role.manage 的管理员可见目录及新建入口。同组织无该权限的账号看不到角色行，查询及新建均被服务端拒绝。',
      '管理员入口、只读账号页面或服务端权限结果与 role.manage 要求不符。', async facts => {
        const reader = await h.login('reader', '/roles');
        try {
          const me = '/api/v1/auth/me', direct = '/api/v1/role-directories';
          facts.writerHasPermission = (await h.get(ctx, me)).permissions.includes('role.manage');
          facts.writerHasDirectory = (await h.get(ctx, direct)).organizations.some(org => org.id === organizationId);
          facts.writerCreateEnabled = await button(page, '＋ 新建').isEnabled();
          facts.readerHasPermission = (await h.get(reader.ctx, me)).permissions.includes('role.manage');
          facts.readerHasDirectory = (await h.get(reader.ctx, direct)).organizations.some(org => org.id === organizationId);
          await reader.page.getByRole('heading', {name:'角色管理', exact:true}).waitFor();
          await reader.page.waitForFunction(() => {
            const main = document.querySelector('main');
            return main?.innerText.includes('当前没有可管理的角色目录。') || !!main?.querySelector('tbody tr, button.primary:enabled');
          });
          facts.noDirectoryNotice = await reader.page.getByText('当前没有可管理的角色目录。', {exact:true}).isVisible();
          facts.readerCreateDisabled = await button(reader.page, '＋ 新建').isDisabled();
          facts.readerRows = await table(reader.page).locator('tbody tr').count();
          facts.readerGet = await problem(await reader.ctx.request.get(new URL(directory, reader.page.url()).href, {maxRedirects:0}));
          const {token} = await h.get(reader.ctx, '/api/v1/auth/csrf');
          const code = 'B05_DENY_' + tag;
          facts.deniedCreateTarget = {organizationId, code};
          facts.readerCreate = await problem(await reader.ctx.request.post(new URL(roles, reader.page.url()).href, {
            maxRedirects:0, headers:{'X-CSRF-Token':token, 'Idempotency-Key':randomUUID()},
            data:{code, name:'B05 权限对照 ' + tag, organizationId},
          }));
          facts.deniedRoleReadback = state((await list()).find(item => item.code === code));
          await h.shot(reader.page, 'b05-role-reader');
          return facts.writerHasPermission && facts.writerHasDirectory && facts.writerCreateEnabled &&
            !facts.readerHasPermission && !facts.readerHasDirectory && facts.noDirectoryNotice && facts.readerCreateDisabled &&
            facts.readerRows === 0 && facts.readerGet.status === 403 && facts.readerCreate.status === 403 &&
            facts.readerGet.problemCode === 'permission_denied' && facts.readerCreate.problemCode === 'permission_denied' &&
            facts.deniedRoleReadback === null;
        } finally { await reader.ctx.close(); }
      });

    await verify('S01', '已由一名用户引用的自定义角色在页面禁用删除。管理员按当前修订请求删除收到 409，回读显示角色及用户数均保留。',
      '已分配自定义角色的页面保护、服务端拒绝或删除后回读不符。', async facts => {
        await openDirectory(page, organizationId);
        await page.getByLabel('搜索当前页').fill('B05_REFERENCED');
        await h.shot(page, 'b05-role-referenced');
        return protectSeed(referencedRoleId, 'B05_REFERENCED', false, facts);
      });

    await verify('A02', '在页面复制内置角色后，服务端产生新的自定义角色，继承源角色的权限且未分配用户，源角色保持原状。',
      '内置角色的复制入口、独立副本、权限、用户数或源角色回读不符。', async facts => {
        await openDirectory(page, organizationId);
        const source = await byId(builtinRoleId);
        facts.sourceBefore = source;
        if (!source || !source.isSystem || source.code !== 'B05_BUILTIN' || source.organizationId !== organizationId) return null;
        const copyButton = button(row(page, source.code), '复制角色');
        if (!await copyButton.isVisible() || !await copyButton.isEnabled()) return false;
        await copyButton.click();
        await h.shot(page, 'b05-role-copy-builtin');
        const code = 'B05_COPY_' + tag, name = 'B05 内置角色副本 ' + tag;
        facts.submission = await submitRole(page, '复制角色', code, name, 'POST', roles + '/' + source.id + '/copy');
        facts.copy = state((await list()).find(item => item.code === code));
        facts.sourceAfter = await byId(builtinRoleId);
        if (!facts.copy || facts.submission.status !== 200 || facts.submission.roleId !== facts.copy.id ||
            facts.copy.id === source.id || facts.copy.isSystem || facts.copy.organizationId !== organizationId) return false;
        copied = facts.copy;
        await openDirectory(page, organizationId);
        facts.uiCopy = await row(page, code).getByRole('cell', {name, exact:true}).isVisible();
        return facts.uiCopy && copied.id !== source.id && copied.name === name && copied.isSystem === false &&
          copied.organizationId === source.organizationId && copied.userCount === 0 && source.permissions.length > 0 &&
          equal(copied.permissions, source.permissions) && equal(facts.sourceAfter, source);
      });

    await verify('A03', '管理员从目录编辑自定义角色的编码和名称，刷新后仍可看到新值，服务端回读保持同一角色 ID 并递增修订。',
      '自定义角色编辑的入口、显示值、修订或持久化数据不符。', async facts => {
        await openDirectory(page, organizationId);
        const target = created ?? copied;
        if (!target) return null;
        facts.before = await byId(target.id);
        if (!facts.before || facts.before.isSystem || facts.before.organizationId !== organizationId) return null;
        const edit = button(row(page, facts.before.code), '编辑');
        if (!await edit.isVisible() || !await edit.isEnabled()) return false;
        await edit.click();
        const code = 'B05_EDIT_' + tag, name = 'B05 已编辑角色 ' + tag;
        facts.submission = await submitRole(page, '编辑角色', code, name, 'PUT', roles + '/' + target.id);
        facts.after = await byId(target.id);
        if (facts.submission.status !== 200 || facts.submission.roleId !== target.id || !facts.after) return false;
        await openDirectory(page, organizationId);
        facts.uiNewValue = await row(page, code).getByRole('cell', {name, exact:true}).isVisible();
        facts.oldRowCount = await row(page, facts.before.code).count();
        await h.shot(page, 'b05-role-edited');
        return facts.uiNewValue && facts.oldRowCount === 0 && facts.after.code === code && facts.after.name === name &&
          facts.after.revision > facts.before.revision && facts.after.organizationId === organizationId &&
          equal(facts.before.permissions, facts.after.permissions) && facts.after.userCount === facts.before.userCount;
      });

    await verify('A04', '未分配的自定义角色经页面取消后仍在，确认删除返回 204 并从目录消失。内置角色删除按钮禁用，服务端返回 409，角色仍在。',
      '自定义角色取消或确认删除的结果、内置角色保护或服务端回读不符。', async facts => {
        await openDirectory(page, organizationId);
        facts.builtinProtection = {};
        const protectedBuiltin = await protectSeed(builtinRoleId, 'B05_BUILTIN', true, facts.builtinProtection);
        const target = copied ?? created;
        if (!target) return protectedBuiltin === false ? false : null;
        const before = await byId(target.id);
        facts.before = before;
        if (!before || before.organizationId !== organizationId || before.isSystem || before.userCount !== 0) return null;
        const remove = button(row(page, before.code), '删除角色');
        if (!await remove.isVisible() || !await remove.isEnabled()) return false;
        await remove.click();
        const confirmation = page.getByRole('alertdialog', {name:'删除角色'});
        facts.confirmationNamesTarget = (await confirmation.innerText()).includes(before.name);
        await h.shot(page, 'b05-role-delete-confirm');
        await button(confirmation, '取消').click();
        await confirmation.waitFor({state:'hidden'});
        facts.afterCancel = await byId(target.id);
        if (!equal(facts.afterCancel, before) || !facts.confirmationNamesTarget) return false;
        await remove.click();
        facts.submission = await observeMutation(page, 'DELETE', roles + '/' + target.id, () => button(confirmation, '确认删除').click());
        facts.afterDelete = await byId(target.id);
        await openDirectory(page, organizationId);
        facts.remainingUiRows = await row(page, before.code).count();
        const removed = facts.submission.status === 204 && facts.afterDelete === null && facts.remainingUiRows === 0;
        return removed ? protectedBuiltin : false;
      });
  } finally { await ctx.close(); }
}
