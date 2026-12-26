import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';

const [section, outputArg] = process.argv.slice(2);
const sections = {
  metrics:['./remaining-observability-metrics.mjs','metrics',[28,29]],
  investigation:['./remaining-observability-investigation.mjs','investigation',[30,31]],
  filters:['./remaining-observability-filters.mjs','filters',[]],
  alerts:['./remaining-observability-alerts.mjs','alerts',[32,33]],
  dashboard:['./remaining-observability-dashboard.mjs','dashboard',[]],
  application:['./remaining-observability-application.mjs','application',[]],
  'api-overview':['./remaining-observability-api-overview.mjs','apiOverview',[]],
  node:['./remaining-observability-node.mjs','nodeVersions',[26]],
};
assert.ok(Object.hasOwn(sections, section) && outputArg);
const out=path.resolve(outputArg), candidate=process.cwd(), root=process.env.WEBAPI_ACCEPTANCE_NATIVE_DIR;
const read=async file=>JSON.parse(await fs.readFile(file,'utf8'));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const revision=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
const native={};
for (const suite of ['integration','domain','gateway','console','linux']) {
  native[suite]=await read(path.join(root,suite+'.json'));
  assert.equal(native[suite].productRevision,revision);
  if(['integration','domain','gateway'].includes(suite)){
    assert.equal(native[suite].passed,native[suite].executed.length);
    assert.equal(native[suite].failed+native[suite].skipped,0);
  }
}
const {scenario,sleep}=await import(pathToFileURL(path.join(candidate,'scripts/observability-scenario.mjs')));
const s=await scenario(), runtime=await read(path.join(s.directory,'observability-context.json'));
assert.equal(runtime.sourceRevision,revision);
assert.equal(await fs.realpath(s.directory),path.join(await fs.realpath(candidate),'.runtime/e2e',s.project));
const base=new URL(s.endpoints.console);
assert.ok(['localhost','127.0.0.1'].includes(base.hostname));
const staticFiles={};
for(const file of ['index.html',...(await fs.readdir(path.join(candidate,'console/dist/assets'))).map(f=>'assets/'+f)]){
  const bytes=await fs.readFile(path.join(candidate,'console/dist',file));
  const r=await fetch(new URL('/'+file,base));assert.equal(r.status,200);
  const sha=hash(bytes);assert.equal(hash(Buffer.from(await r.arrayBuffer())),sha);staticFiles[file]=sha;
}
const ledger=await read(new URL('../../docs/deployment/requirements-acceptance-current.json',import.meta.url));
const observability=ledger.batches.find(b => b.id === 'B12').requirementIds;
const node=ledger.batches.find(b => b.id === 'B04').requirementIds.filter(id => id === 'P26-S03');
assert.deepEqual(node,['P26-S03']);
const [module,name,pages]=sections[section];
const expected=section==='dashboard'?['P02-C02','P02-C03','P02-C04','P02-A02','P02-S02','P02-S03']:section==='application'?['P19-C02']:section==='api-overview'?['P09-C03']:
  section==='filters'?['P30-C02','P30-A03','P31-C01','P31-A01']:
  [...observability,...node].filter(id=>pages.includes(Number(id.slice(1,3))));
const checks={},screenshots={},pageErrors=[],startedAt=new Date().toISOString();
await fs.mkdir(out,{mode:0o700});
const {chromium}=createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const browser=await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE});
const viewport={width:1440,height:960};
async function openActor(client) {
  const ctx=await browser.newContext({baseURL:base.origin,viewport,locale:'zh-CN',timezoneId:'Asia/Shanghai',serviceWorkers:'block',permissions:['clipboard-read','clipboard-write']});
  const cookie=client.cookies.get('WebApi.Session');assert.ok(cookie);
  await ctx.addCookies([{name:'WebApi.Session',value:cookie,url:base.origin,httpOnly:true,sameSite:'Lax'}]);
  await ctx.route('**/*',r=>new URL(r.request().url()).origin===base.origin?r.continue():r.abort());
  const page=await ctx.newPage();
  const go=async route=>{assert.equal(new URL(route,base).origin,base.origin);await page.goto(route,{waitUntil:'domcontentloaded'});return page;};
  page.setDefaultTimeout(20000);page.on('pageerror',e=>pageErrors.push(e.name));
  await go('/dashboard');
  for(const [label,id] of [['当前组织',s.context.organizationId],['当前项目',s.context.projectId],['当前环境',s.context.environmentId]]){
    const control=page.getByLabel(label,{exact:true});await control.locator('option[value="'+id+'"]').waitFor({state:'attached'});
    if(await control.inputValue()!==id) await control.selectOption(id);
    assert.equal(await control.inputValue(),id);
  }
  return {ctx,page,go};
}
function checkNative(suite,pattern) {assert.ok(pattern instanceof RegExp && !pattern.global);return [...new Set(native[suite].executed.filter(n=>pattern.test(n)))];}
const record=(id,status,observation,facts)=>{
  assert.ok(expected.includes(id)&&!Object.hasOwn(checks,id),id);assert.ok(['pass','fail','pending'].includes(status)&&observation?.trim()&&facts);
  checks[id]={status,observation,facts};
};
const save=(name,value)=>fs.writeFile(path.join(out,name),JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
try {
  const {ctx,page,go}=await openActor(s.admin);
  const shot=async name=>{
    assert.match(name,/^[a-z0-9-]+$/);const file=name+'.png';assert.ok(!Object.hasOwn(screenshots,file));
    screenshots[file]=hash(await page.screenshot({path:path.join(out,file),animations:'disabled'}));return name;
  };
  const mark=(id,ok,observation,facts)=>record(id,ok==null?'pending':ok?'pass':'fail',observation,facts);
  const api='/api/v1/observability/';
  async function observe(endpoint,act,source=page,matches=()=>true){
    const [response]=await Promise.all([source.waitForResponse(r=>new URL(r.url()).pathname===api+endpoint&&r.request().method()==='GET'&&r.status()===200&&matches(new URL(r.url()).searchParams)),act()]);
    const body=await response.json(),query=Object.fromEntries(new URL(response.url()).searchParams);
    if(!['alerts','alert-rules'].includes(endpoint))assert.ok(body.sourceState,endpoint);
    if(query.environmentId)assert.equal(query.environmentId,s.context.environmentId);
    return {body,query};
  }
  async function observeFault(endpoint,act){
    const [r]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname===api+endpoint&&r.request().method()==='GET'),act()]);
    const body=await r.json();
    return {http:r.status(),source:body.sourceState??body.sourceType??null,retryAfter:await r.headerValue('retry-after'),unavailable:r.status()===503||body.sourceState==='Unavailable'};
  }
  const localModule=new URL(module,import.meta.url);const sha=hash(await fs.readFile(localModule));
  await (await import(localModule))[name]({s,page,ctx,go,shot,record,mark,observe,observeFault,checkNative,sleep,out,openActor});
  assert.equal(hash(await fs.readFile(localModule)),sha);
  assert.deepEqual(Object.keys(checks).sort(),expected.sort());assert.deepEqual(pageErrors,[]);
  await save('observations.json',{scenario:'remaining-observability-'+section,owner:s.project,productRevision:revision,
    startedAt,finishedAt:new Date().toISOString(),browser:browser.version(),viewport,staticFiles,pageErrors,screenshots,caseModuleSha256:sha,
    browserDriverSha256:hash(await fs.readFile(new URL(import.meta.url))),checks});
  console.log(section,Object.values(checks).reduce((a,c)=>(a[c.status]++,a),{pass:0,fail:0,pending:0}));
} catch(e){
  await save('incomplete.json',{scenario:section,owner:s.project,productRevision:revision,completedIds:Object.keys(checks),checks,screenshots,errorType:e.name});
  console.error(String(e.stack).replace(/(csrf|cookie|password|authorization|token)[^\n]{0,200}/gi,'[private]').slice(0,2700));process.exitCode=1;
} finally {await browser.close();}
