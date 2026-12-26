import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {assertFixtureBinding, assertServedIdentity, claimEvidenceDirectory, publicFailure} from './project-counts-guards.mjs';

const targets = {
  governance:{scenario:'remaining-governance', batch:'B09', module:'remaining-governance-cases.mjs', remaining:true},
  design:{scenario:'remaining-design', batch:'B10', module:'remaining-design-cases.mjs', remaining:true},
  delivery:{scenario:'remaining-delivery', batch:'B11', module:'remaining-delivery-cases.mjs', remaining:true},
  roles:{scenario:'roles-directory', batch:'B05', module:'roles-directory-cases.mjs'},
  catalog:{scenario:'api-catalog', batch:'B06', module:'api-catalog-cases.mjs'},
  clusters:{scenario:'cluster-directory', batch:'B07', module:'cluster-directory-cases.mjs'},
};
const [key, fixtureArg, outputArg] = process.argv.slice(2);
assert.ok(Object.hasOwn(targets,key) && fixtureArg && outputArg,'Expected one of '+Object.keys(targets).join(', ')+' followed by an owned fixture and a new evidence directory');
const target = targets[key], directory = path.resolve(fixtureArg), output = path.resolve(outputArg);
const readJson = async file => JSON.parse(await fs.readFile(file,'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fixture = await readJson(path.join(directory,'fixture.json'));
const info = await readJson(path.join(directory,'context.json'));
const credentials = await readJson(path.join(directory,'browser-private.json'));
const base = new URL(fixture.url);
assert.equal(fixture.scenario,target.scenario);
assertFixtureBinding(base.href,directory,fixture,credentials,info);
const identity = await fetch(new URL('/acceptance-identity.json',base),{redirect:'error'});
assert.equal(identity.status,200);
const served = await identity.json();
assertServedIdentity(fixture,served);
assert.equal(served.scenario,target.scenario);
for (const [name,digest] of Object.entries(fixture.staticFiles)) {
  const response = await fetch(new URL('/'+name,base),{redirect:'error'});
  assert.equal(response.status,200);
  assert.equal(hash(Buffer.from(await response.arrayBuffer())),digest);
}
const ledger = await readJson(new URL('../../docs/deployment/requirements-acceptance-current.json',import.meta.url));
const ids = ledger.batches.find(b => b.id === target.batch).requirementIds;
const moduleUrl = new URL('./'+target.module,import.meta.url);
const moduleHash = hash(await fs.readFile(moduleUrl));
async function remainingCaseFiles(){
  if(!target.remaining)return {};
  const dir=new URL('./',import.meta.url);
  const names=(await fs.readdir(dir)).filter(f=>f.startsWith('remaining-'+key+'-')&&f.endsWith('.mjs')).sort();
  return Object.fromEntries(await Promise.all(names.map(async name=>[name,hash(await fs.readFile(new URL(name,dir)))])));
}
const caseFiles=await remainingCaseFiles();
const {run} = await import(moduleUrl);
await claimEvidenceDirectory(output);
const {chromium} = createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const browser = await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE});
const viewport = {width:1440,height:960}, checks = {}, screenshots = {}, pageErrors = [];
const startedAt = new Date().toISOString();
let stage = 'initialization';
const allowedOrigins = new Set([base.origin]);
if (key === 'governance') {
  const idp = new URL(fixture.idp.idpOrigin);
  assert.equal(idp.hostname,'localhost');
  assert.equal(idp.protocol,'http:');
  assert.equal(idp.port,String(fixture.idp.keycloakPort));
  assert.equal(info.idpOrigin,idp.origin);
  allowedOrigins.add(idp.origin);
}
function account(name) {
  const item = credentials.accounts.find(item => item.name === name);
  assert.ok(item,'Missing isolated account '+name);
  return item;
}
async function anonymous() {
  const ctx = await browser.newContext({baseURL:base.origin,viewport,locale:'zh-CN',timezoneId:'Asia/Shanghai',serviceWorkers:'block'});
  await ctx.route('**/*',r => allowedOrigins.has(new URL(r.request().url()).origin) ? r.continue() : r.abort());
  const page = await ctx.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror',e => pageErrors.push(e.name));
  return {ctx,page};
}
async function login(name, route) {
  stage = 'login-'+name;
  assert.ok(route.startsWith('/') && new URL(route,base).origin === base.origin);
  const actor = account(name);
  const {ctx,page} = await anonymous();
  await page.goto(route);
  await page.getByRole('textbox',{name:'用户名',exact:true}).fill(actor.username);
  await page.getByLabel('密码',{exact:true}).fill(actor.password);
  const loginResult = page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/auth/login' && r.request().method() === 'POST');
  await page.getByRole('button',{name:'登录',exact:true}).click();
  assert.equal((await loginResult).status(),200);
  if (target.remaining) {
    await page.getByRole('button',{name:'登录',exact:true}).waitFor({state:'hidden'});
    stage = 'cases';
    return {ctx,page};
  }
  const project = page.getByLabel('当前项目',{exact:true}), expected = name === 'limited' ? info.otherProjectId : info.projectId;
  await project.locator('option[value="'+expected+'"]').waitFor({state:'attached'});
  if (await project.inputValue() !== expected) await project.selectOption(expected);
  assert.equal(await project.inputValue(),expected);
  stage = 'cases';
  return {ctx,page};
}
async function get(ctx, url) {
  assert.equal(new URL(url,base).origin,base.origin);
  const response = await ctx.request.get(url,{maxRedirects:0});
  assert.equal(response.status(),200,url);
  return response.json();
}
async function shot(page, name) {
  assert.match(name,/^[a-z0-9-]+$/);
  const file = name+'.png';
  assert.ok(!Object.hasOwn(screenshots,file));
  screenshots[file] = hash(await page.screenshot({path:path.join(output,file),animations:'disabled'}));
}
async function command(name) {
  assert.ok(target.remaining && info.commandNames?.includes(name));
  assert.match(name,/^[a-z0-9-]{1,60}$/);
  const cmd = path.join(directory,'commands',name);
  await fs.writeFile(cmd,'1\n',{flag:'wx',mode:0o600});
  const until = Date.now()+60000;
  while (Date.now()<until) {
    try {
      const receipt = await readJson(cmd+'.json');
      assert.equal(receipt.owner,fixture.owner);
      return receipt.result;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await new Promise(resolve=>setTimeout(resolve,200));
  }
  throw new Error('Isolated fixture command timed out: '+name);
}
function record(id,status,observation,facts) {
  assert.ok(ids.includes(id) && !Object.hasOwn(checks,id),id);
  assert.ok(['pass','fail','pending'].includes(status) && observation?.trim() && facts && typeof facts === 'object');
  checks[id] = {status,observation,facts};
}
const save = async (name,data) => {
  const json=JSON.stringify(data,null,2)+'\n';
  const privateValues=credentials.accounts.map(actor=>actor.password);
  if(key==='governance')for(const file of ['governance-client-secret','governance-idp-account'])
    privateValues.push((await fs.readFile(path.join(directory,file),'utf8')).trim());
  assert.ok(privateValues.every(secret=>typeof secret==='string'&&secret.length>0&&!json.includes(secret)),'The public receipt includes a private fixture value');
  await fs.writeFile(path.join(output,name),json,{flag:'wx',mode:0o600});
};
try {
  await run({login,get,shot,record,info,base:base.origin,...(target.remaining?{anonymous,account,command}: {})});
  assert.deepEqual(Object.keys(checks).sort(),[...ids].sort());
  assert.deepEqual(pageErrors,[]);
  assert.equal(hash(await fs.readFile(moduleUrl)),moduleHash,'Case module changed during this browser run');
  assert.deepEqual(await remainingCaseFiles(),caseFiles,'Case helpers changed during this browser run');
  await save('observations.json',{batch:target.batch,scenario:target.scenario,owner:fixture.owner,
    productRevision:fixture.productRevision,sourceManifestSha256:fixture.sourceManifestSha256,hostInputs:fixture.toolFiles,
    caseModuleSha256:moduleHash,...(target.remaining?{caseFiles}:{}),browserDriverSha256:hash(await fs.readFile(fileURLToPath(import.meta.url))),
    startedAt,finishedAt:new Date().toISOString(),browser:browser.version(),viewport,
    staticFiles:fixture.staticFiles,pageErrors,screenshots,checks:Object.fromEntries(ids.map(id => [id,checks[id]]))});
  console.log(target.batch, Object.values(checks).reduce((count,item) => {count[item.status]++; return count;},{pass:0,fail:0,pending:0}));
} catch (error) {
  await save('failure.json',{...publicFailure(error,stage,target.scenario),owner:fixture.owner,productRevision:fixture.productRevision,
    completedIds:Object.keys(checks),checks,screenshots});
  if (process.env.WEBAPI_ACCEPTANCE_DIAGNOSTICS === '1') {
    let diagnostic = String(error.stack ?? error.name);
    for (const account of credentials.accounts) diagnostic = diagnostic.replaceAll(account.password,'[redacted]');
    console.error(diagnostic.replace(/(csrf|cookie|password|authorization|token)[^\n]{0,200}/gi,'[private]').slice(0,3500));
  }
  process.exitCode = 1;
} finally { await browser.close(); }
