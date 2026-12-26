import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import {criteria} from './remaining-governance-criteria.mjs';
import {identity} from './remaining-governance-identity.mjs';
import {organizations} from './remaining-governance-directories.mjs';
import {administration} from './remaining-governance-admin.mjs';
import {workbench} from './remaining-governance-workbench.mjs';
import {nativeEvidence} from './remaining-governance-native.mjs';

export const api = '/api/v1';
export const btn = (root,name) => root.getByRole('button',{name,exact:typeof name === 'string'});
export const byCell = (page,value) => page.getByRole('row').filter({has:page.getByRole('cell',{name:value,exact:true})});
export const bodyHash = value => createHash('sha256').update(value).digest('hex');
export const shown = async locator => (await locator.count()) > 0 && await locator.first().isVisible();
export const tx = async (page, method, route, click) => {
  const [res] = await Promise.all([page.waitForResponse(res => res.request().method() === method &&
    new URL(res.url()).pathname === api + route, {timeout:10000}), click()]);
  return {status:res.status(), body:await res.json().catch(() => null)};
};
export async function request(ctx, method, route, data, revision) {
  assert.ok(route.startsWith('/') && !route.startsWith('//'));
  const headers = {};
  if (method !== 'GET') {
    const csrf = await ctx.request.get(api + '/auth/csrf',{maxRedirects:0});
    headers['X-CSRF-Token'] = (await csrf.json()).token;
    headers['Idempotency-Key'] = randomUUID();
    if (revision != null) headers['If-Match'] = '"' + revision + '"';
  }
  const res = await ctx.request.fetch(api + route,{method,data,headers,maxRedirects:0});
  const value = await res.body();
  let body;
  try { body = JSON.parse(value); } catch { body = null; }
  return {status:res.status(), body, bytes:value, type:res.headers()['content-type']};
}
export async function read(ctx,route) {
  const result = await request(ctx,'GET',route);
  assert.equal(result.status,200,'GET returned ' + result.status);
  return result.body;
}
export const idOK = x => typeof x === 'string' && /^[a-f\d-]{36}$/i.test(x);
export const forbidden = r => [401,403,404].includes(r.status);
export const ok = r => r.status >= 200 && r.status < 300;
export const responseFact = r => ({status:r.status, code:ok(r) ? null : r.body?.code || null});
export async function scope(page, info, project = info.projectId) {
  const org = page.getByLabel('当前组织',{exact:true});
  await org.locator('option[value="'+info.organizationId+'"]').waitFor({state:'attached'});
  if (await org.inputValue() !== info.organizationId) await org.selectOption(info.organizationId);
  const field = page.getByLabel('当前项目',{exact:true});
  await field.locator('option[value="'+project+'"]').waitFor({state:'attached'});
  if (await field.inputValue() !== project) await field.selectOption(project);
}
export async function go(page, base, route, heading) {
  await page.goto(new URL(route,base).href);
  if (heading) await page.getByRole('heading',{name:heading,exact:true}).waitFor();
}
export async function signin(page, account, override) {
  await page.getByRole('textbox',{name:'用户名',exact:true}).fill(account.username);
  await page.getByLabel('密码',{exact:true}).fill(override ?? account.password);
  return tx(page,'POST','/auth/login',() => btn(page,'登录').click());
}
export function errorFacts(error) {
  const frame=error?.stack?.split('\n').map(line=>line.match(/(remaining-governance-[a-z-]+\.mjs):(\d+):(\d+)/)).find(Boolean);
  return {type:error?.name, operation:error?.message?.match(/^(?:locator|page|frame|apiRequestContext)\.[A-Za-z]+/)?.[0] || null,
    assertion:error?.code === 'ERR_ASSERTION' && ['number','boolean'].includes(typeof error.actual) ? error.actual : null,
    source:frame?frame[1]+':'+frame[2]+':'+frame[3]:null};
}
async function scriptManifest() {
  const names=['cases','browser','criteria','native','identity','workbench','directories','admin','audit-settings'];
  const files=await Promise.all(names.map(async name=>{
    const file='remaining-governance-'+name+'.mjs';
    return [file,bodyHash(await fs.readFile(new URL('./'+file,import.meta.url)))];
  }));
  return Object.fromEntries(files);
}
export async function run(h) {
  const contexts = new Map();
  const driver = h;
  h = {...driver, async login(name, route) {
    if (!contexts.has(name)) contexts.set(name, await driver.login(name, route));
    const entry = contexts.get(name);
    await go(entry.page,driver.base,route);
    return entry;
  }};
  const ledger = JSON.parse(await fs.readFile(new URL('../../docs/evidence/work-package4/requirements-closeout.json',import.meta.url)));
  const indexed = Object.fromEntries(ledger.requirements.map(r => [r.id,r]));
  const scripts=await scriptManifest(), scriptsSha256=bodyHash(JSON.stringify(scripts));
  const native=await nativeEvidence(h.info.productRevision,process.env.WEBAPI_GOVERNANCE_REGRESSION_DIR);
  const seen = new Set(), diagnostics = new Map();
  const b = {
    async mark(id, satisfied, facts, reason) {
      assert.ok(Object.hasOwn(criteria,id) && !seen.has(id),id);
      assert.ok(facts && Object.keys(facts).length);
      const status = satisfied == null ? 'pending' : satisfied ? 'pass' : 'fail';
      const text = reason || (satisfied ? criteria[id] : '本轮实测未满足本项完整判据。');
      await h.record(id,status,text,{requirement:indexed[id].originalRequirement,expected:criteria[id],sourceParagraphZeroBased:indexed[id].originalParagraphIndexZeroBased,
        scriptsSha256,...(id==='P01-C01'?{scripts}:{}),
        ...(native[id]?{supportingNativeRegression:native[id]}:{}),...facts});
      seen.add(id);
    },
    async section(name, ids, task) {
      try { await task(); }
      catch (error) {
        if (process.env.WEBAPI_ACCEPTANCE_DIAGNOSTICS === '1')
          console.error(name,JSON.stringify(errorFacts(error)),error.stack?.split('\n').filter(line=>line.includes('remaining-governance-')).slice(0,3).join('\n'));
        for (const id of ids) if (!seen.has(id)) diagnostics.set(id,{section:name,...errorFacts(error)});
      }
    },
    done:id=>seen.has(id),
  };
  for (const [task,pages] of [[identity,[1,39]],[workbench,[2]],[organizations,[3,4,5]],[administration,[34,36,37,38,40]]]) {
    const ids = Object.keys(criteria).filter(id => pages.includes(Number(id.slice(1,3))));
    await b.section(task.name,ids,() => task(h,b));
  }
  for (const id of Object.keys(criteria)) if (!seen.has(id)) {
    const failure = diagnostics.get(id);
    await b.mark(id,null,failure || {requiredEvidence:criteria[id]},failure
      ? '操作被隔离夹具或浏览器步骤中断，尚缺本 ID 要求的完整观察。'
      : '本次运行尚缺列出的操作回执或独立运行证据。');
  }
  assert.deepEqual(await scriptManifest(),scripts,'Governance case modules changed during this browser run');
}
