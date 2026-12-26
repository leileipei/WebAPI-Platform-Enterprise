import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
const out=path.resolve(process.argv[2]),meta=JSON.parse(await fs.readFile(path.join(out,'endpoints.json'))),dir=process.env.WEBAPI_E2E_DIRECTORY;
const context=JSON.parse(await fs.readFile(path.join(dir,'context.json')));
assert.equal(meta.productRevision,execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim());
assert.equal(meta.project,process.env.WEBAPI_E2E_PROJECT);assert.equal(meta.environmentId,context.environmentId);
const base=new URL(meta.console);assert.equal(base.hostname,'127.0.0.1');
const registered=context.passwordFiles['e2e-admin'];
assert.equal(path.posix.dirname(registered),'/workspace/.runtime/e2e/'+meta.project);
assert.ok(['password','password-e2e-admin'].includes(path.posix.basename(registered)));
const {chromium}=createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const browser=await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE});
const hash=b=>createHash('sha256').update(b).digest('hex');
const checks={},screenshots={},pageErrors=[],staticFiles={},viewport={width:1440,height:960};
function display(value,unit){
  if(!Number.isFinite(value))return '—';
  if(unit==='ratio')return (100*value).toFixed(2)+'%';
  return new Intl.NumberFormat('zh-CN',{maximumFractionDigits:unit==='requests'?0:2}).format(value)+(unit==='ms'?' ms':unit==='requests/s'?' /s':'');
}
async function observed(page,patterns,action){
  const all=Object.entries(patterns).map(async ([name,predicate])=>{
    const res=await page.waitForResponse(r=>predicate(new URL(r.url()))&&r.request().method()==='GET'&&r.status()===200,{timeout:30000});
    const bytes=await res.body();return [name,{body:JSON.parse(bytes.toString()),digest:hash(bytes)}];
  });
  const [matched]=await Promise.all([Promise.all(all),action()]);return Object.fromEntries(matched);
}
const time=new Date(meta.endEpoch*1000),startedAt=new Date().toISOString();
try{
  for(const file of ['index.html',...(await fs.readdir('console/dist/assets')).map(f=>'assets/'+f)]){
    const bytes=await fs.readFile(path.join('console/dist',file));staticFiles[file]=hash(bytes);
    assert.equal(hash(Buffer.from(await (await fetch(new URL(file,base))).arrayBuffer())),staticFiles[file]);
  }
  const browserCtx=await browser.newContext({baseURL:base.origin,viewport,locale:'zh-CN',timezoneId:'Asia/Shanghai',serviceWorkers:'block'});
  await browserCtx.route('**/*',r=>new URL(r.request().url()).origin===base.origin?r.continue():r.abort());
  const page=await browserCtx.newPage();page.setDefaultTimeout(20000);page.on('pageerror',e=>pageErrors.push(e.name));
  await page.goto('/dashboard');
  await page.getByRole('textbox',{name:'用户名',exact:true}).fill('e2e-admin');
  await page.getByLabel('密码',{exact:true}).fill(await fs.readFile(path.join(dir,path.posix.basename(registered)),'utf8'));
  await page.getByRole('button',{name:'登录',exact:true}).click();
  for(const [label,id] of [['当前组织',context.organizationId],['当前项目',context.projectId],['当前环境',context.environmentId]]){
    const control=page.getByLabel(label,{exact:true});await control.locator('option[value="'+id+'"]').waitFor({state:'attached'});
    if(await control.inputValue()!==id)await control.selectOption(id);
  }
  await page.clock.setFixedTime(time);
  const sameEnv=u=>u.searchParams.get('environmentId')===context.environmentId;
  const found=await observed(page,{
    metrics:u=>u.pathname==='/api/v1/observability/metrics'&&sameEnv(u)&&u.searchParams.get('end')===time.toISOString(),
    apis:u=>u.pathname==='/api/v1/projects/'+context.projectId+'/apis',
    alerts:u=>u.pathname==='/api/v1/observability/alerts'&&sameEnv(u)&&u.searchParams.get('status')==='Open',
    nodes:u=>u.pathname==='/api/v1/gateway-nodes'&&sameEnv(u)||u.pathname==='/api/v1/environments/'+context.environmentId+'/gateway-nodes',
  },()=>page.goto('/dashboard'));
  await page.waitForFunction(()=>document.querySelector('.wb-layout')&&!document.querySelector('.wb-layout').innerText.includes('正在读取真实数据'));
  const m=found.metrics.body,record=(id,condition,observation,facts)=>{checks[id]={status:condition?'pass':'fail',observation,facts:{sourceKind:meta.sourceKind,inputSha256:meta.inputSha256,metricsResponseSha256:found.metrics.digest,...facts}};};
  assert.equal(m.sourceState,'Available','Declared historical data did not satisfy full query coverage');
  assert.equal(m.coverage.complete,true);assert.equal(Date.parse(m.range.end)-Date.parse(m.range.start),86400000);
  const labels=await page.locator('.wb-kpis section').evaluateAll(all=>Object.fromEntries(all.map(n=>[n.querySelector('span').innerText,n.querySelector('strong').innerText])));
  const expected={'API 总数':String(found.apis.body.total),'未确认告警':String(found.alerts.body.total),'网关节点':String(found.nodes.body.total)};
  for(const [name,key] of [['请求量 · 24h','request_count'],['成功率 · 24h','success_ratio'],['P95 延迟 · 24h','latency_p95_ms']]){
    const value=m.data.kpis.find(k=>k.metric===key);assert.ok(Number.isFinite(value.value)&&value.sampleCount>0,key);expected[name]=display(value.value,value.unit);
  }
  const counts=Object.fromEntries(Object.entries(found).map(([key,value])=>[key,value.digest]));
  record('P02-C02',Object.entries(expected).every(([k,v])=>labels[k]===v),'用独立 Prometheus 的受控历史样本复验完整 24 小时窗口，将六项 KPI 与同次控制面记录逐项比对。',{expected,rendered:labels,range:m.range,httpDigests:counts});
  const points=m.data.trends.request_rps.slice(0,600),valid=points.filter(p=>Number.isFinite(p.value)),trend=page.locator('.wb-trend');
  const dots=await trend.locator('svg circle title').allTextContents(),table=await trend.locator('details tbody tr').evaluateAll(rows=>rows.map(r=>r.cells[1].textContent));
  assert.ok(valid.length>=2,'Insufficient historical trend samples');
  record('P02-C03',dots.length===valid.length&&table.length===points.length&&points.every((p,i)=>table[i]===display(p.value,'requests/s')),'比较受控 24 小时序列的全部非空图点与同源表格每一行。',{valid:valid.length,svg:dots.length,tableRows:table.length,first:valid[0],last:valid.at(-1)});
  const ranking=page.locator('section.card').filter({has:page.getByRole('heading',{name:'Top API · 请求量',exact:true})});
  const rows=await ranking.locator('tbody tr').evaluateAll(list=>list.map(r=>Array.from(r.cells,td=>td.innerText)));
  const groups=m.data.groups.filter(g=>Number.isFinite(g.values.find(v=>v.metric==='request_count')?.value)).slice(0,5);
  assert.ok(groups.some(g=>g.key===context.apiId),'No known API group in historical sample');
  record('P02-C04',groups.length===rows.length&&groups.every((g,i)=>rows[i].includes(g.name)&&rows[i].includes(display(g.values.find(v=>v.metric==='request_count').value,'requests'))),'将真实列表组件的 Top API、请求量和顺序与独立样本库计算的分组逐行比对。',{groups:groups.map(g=>({api:g.key,name:g.name,count:g.values.find(v=>v.metric==='request_count').value})),rows});
  screenshots['historical-dashboard.png']=hash(await page.screenshot({path:path.join(out,'historical-dashboard.png'),animations:'disabled'}));
  assert.deepEqual(pageErrors,[]);await fs.writeFile(path.join(out,'observations.json'),JSON.stringify({scenario:'historical-dashboard',owner:meta.owner,productRevision:meta.productRevision,startedAt,finishedAt:new Date().toISOString(),caseModuleSha256:hash(await fs.readFile(new URL(import.meta.url))),staticFiles,browser:browser.version(),viewport,pageErrors,screenshots,checks},null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Historical dashboard:',Object.fromEntries(Object.entries(checks).map(([k,v])=>[k,v.status])));
}finally{await browser.close();}
