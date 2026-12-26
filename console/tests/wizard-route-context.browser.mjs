// Run with a loopback console build and the same explicit browser paths as the other browser fixtures.
import {organizationPermissions} from './identity-fixture.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {test,after} from 'node:test';

const base = new URL(process.argv[2]);
assert.equal(base.protocol,'http:');
assert.equal(base.hostname,'127.0.0.1');
const {chromium} = createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const browser = await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE});
after(() => browser.close());

const apiA='api-a', apiB='api-b', env='staging', alt='qa', project='project', foreign='foreign-project';
const apis=[{id:apiA,name:'甲 API'},{id:apiB,name:'乙 API'}].map(a=>({...a,organizationId:'org',projectId:project}));
const versions=api=>['1.0','2.0'].map((version,i)=>({apiId:api,id:api+'-'+(i+1),version,status:'Draft',revision:1}));
const v1=apiB+'-1', v2=apiB+'-2';
const row=(id,apiVersionId,environmentId=env)=>({id,environmentId,apiVersionId,routeName:id,path:'/'+id,methods:['GET'],clusterId:environmentId+'-cluster',priority:100,enabled:true,timeoutMs:2500,revision:7,requireApiKey:true});
const cluster=(environmentId,id=environmentId+'-cluster',status='Active')=>({
  id,name:id,status,environmentId,projectId:environmentId==='foreign-env'?foreign:project
});
const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
const step=(page,n)=>page.locator('.wizard-steps button').nth(n-1);
const selection=page=>page.getByRole('combobox',{name:'向导 API 版本'});
const dialog=page=>page.getByRole('dialog');
const routeRow=(page,id)=>page.getByRole('row').filter({has:page.getByRole('cell',{name:id,exact:true})});

async function fixture(t) {
  const context=await browser.newContext(),page=await context.newPage(),requests=[],errors=[];
  t.after(()=>context.close());
  page.setDefaultTimeout(4500);
  page.on('pageerror',e=>errors.push(e.message));
  const state={versions:versions(apiB),frozen:null,rows:[row('other-api',apiA+'-1'),row('other-version',v1),row('selected-first',v2),row('selected-second',v2),row('other-environment',v2,alt)],delay:null};
  await page.route('**/api/v1/**',async r=>{
    const req=r.request(), url=new URL(req.url()), path=url.pathname.slice('/api/v1'.length);
    const method=req.method(), body=req.postData()?req.postDataJSON():undefined, etag=req.headers()['if-match'];
    requests.push({path,method,body,etag,query:url.searchParams});
    const reply=(value,status=200)=>r.fulfill({status,json:value});
    const paged=(items,size=50)=>{const n=Number(url.searchParams.get('page')||1);return reply({items:items.slice((n-1)*size,n*size),total:items.length,page:n,pageSize:size});};
    if(path==='/auth/me')return reply({id:'tester',username:'fixture',displayName:'向导测试',authSource:'local',...organizationPermissions('org',state.permissions||['api.read','api.version.read','api.version.write','environment.read','route.read','route.write','cluster.read','policy.write','release.read','release.create']),scopes:state.scopes??[{scope:{organizationId:'org'},accessMode:'read_write'}]});
    if(path==='/auth/csrf')return reply({token:'synthetic'});
    if(path==='/scope-tree')return reply({organizations:[{id:'org',name:'组织'}],projects:[{id:project,organizationId:'org',name:'选定项目'},{id:foreign,organizationId:'org',name:'其他项目'}],environments:state.noEnvironments?[]:[{id:env,projectId:project,name:'预发'},{id:alt,projectId:project,name:'联调'},{id:'foreign-env',projectId:foreign,name:'其他环境'}]});
    for(const api of apis){
      const vv=api.id===apiB?state.versions:versions(api.id);
      if(path==='/apis/'+api.id){
        const environment=url.searchParams.get('environmentId');
        if(state.detailDelay?.environment===environment){
          const delay=state.detailDelay;
          state.detailDelay=null;
          await delay.wait;
        }
        return reply({api,versions:vv,canReadSchemas:false,canWriteSchemas:false,canWriteVersions:true,runningConfigVersion:{},pendingReleaseId:state.pending?.[environment||'legacy']??null});
      }
      if(path==='/apis/'+api.id+'/versions'){
        if(method==='POST'){
          const created={id:'created-version',apiId:api.id,version:body.version,status:'Draft',revision:1};
          state.versions.push(created);
          return reply(created,201);
        }
        return reply(vv);
      }
    }
    if(path==='/projects/'+project+'/apis'){
      if(state.catalogDelay)await state.catalogDelay.promise;
      return state.catalogDenied?reply({detail:'项目目录不可读'},404):paged(apis,1);
    }
    if(path==='/projects/'+foreign+'/apis')return paged([]);
    if(path==='/projects/'+foreign+'/api-groups')return reply([]);
    if(path==='/projects/'+project+'/policies')return paged([{id:'selected-policy',type:'timeout',projectId:project,name:'超时策略',enabled:true}]);
    if(path.endsWith('/access-addresses'))return reply({configured:false,routes:[]});
    if(path==='/apis/'+apiB+'/overview')return reply({apiId:apiB,environmentId:url.searchParams.get('environmentId'),runningState:'Confirmed',configVersion:9,
      routePolicies:[],policies:[],clusters:[],releases:[{id:'catalog-release',releaseNo:'目录发布回执',status:'Succeeded',createdAt:'2026-12-12T01:00:00Z'}]});
    if(path==='/observability/apis/'+apiB+'/metrics'){
      const rate=state.rpsValue===undefined?1.5:state.rpsValue;
      const metricState=rate===null?'NoData':'Available';
      return reply({sourceState:'Available',range:{start:url.searchParams.get('start'),end:url.searchParams.get('end')},
      coverage:{complete:true,missingNodes:[],truncated:false},
      data:{nodeHealth:[],kpis:[{metric:'request_count',value:rate===null||rate===0?rate:37,unit:'requests',sampleCount:state.rpsSamples??37,state:metricState},
        {metric:'request_rps',value:rate,unit:'requests/s',sampleCount:state.rpsSamples??31,state:metricState}],
        trends:{request_rps:[{time:url.searchParams.get('end'),value:rate}]},
        groups:url.searchParams.get('groupBy')==='Application'?[{key:'erp',name:'ERP 调用应用',values:[{metric:'request_count',value:37}]}]:[],totalGroups:1}});
    }
    for(const e of [env,alt,'foreign-env']){
      const prefix='/environments/'+e;
      if(path===prefix)return reply({id:e,desiredConfigVersion:9});
      if(path===prefix+'/clusters'){
        if(state.clusterDelay)await state.clusterDelay.promise;
        return state.clusterStatus?reply({detail:'集群目录不可用'},state.clusterStatus):paged(state.clusters?.[e]??[cluster(e)]);
      }
      if(path===prefix+'/route-defaults')return state.defaultsUnavailable?reply({detail:'新建默认值暂不可用'},503):reply({timeoutMs:2500,source:'Saved'});
      if(path===prefix+'/routes'&&method==='GET'){
        const target=url.searchParams.get('apiVersionId');
        const items=state.rows.filter(item=>item.environmentId===e&&(!target||item.apiVersionId===target));
        if(state.delay?.version===target){const delay=state.delay;state.delay=null;await delay.wait;}
        return paged(items,1);
      }
      if(path===prefix+'/routes'&&method==='POST'){const saved={...row('new-route',body.apiVersionId,e),...body,id:'new-route'};state.rows.push(saved);return reply(saved);}
      if(path===prefix+'/releases/preview'||path===prefix+'/releases'){
        const selected=apis.flatMap(api=>versions(api.id).filter(v=>body.versionIds.includes(v.id)).map(version=>({api,version})));
        const routes=state.rows.filter(row=>row.environmentId===e&&body.versionIds.includes(row.apiVersionId));
        const candidate={versions:selected,routes,resourceRevisions:routes.map(({id,revision})=>({id,revision}))};
        if(path.endsWith('/preview'))return reply(candidate);
        state.frozen=structuredClone(candidate);
        return reply({id:'draft',environmentId:e});
      }
    }
    if(path==='/routes/selected-second'||path==='/routes/selected-second/policies'){
      const selected=state.rows.find(r=>r.id==='selected-second');
      if(method==='PUT'){
        if(etag!=='"'+selected.revision+'"')return reply({detail:'目标修订已变化'},412);
        if(path.endsWith('/policies'))selected.revision++;
        else Object.assign(selected,body,{revision:selected.revision+1});
      }
      return reply(path.endsWith('/policies')?{routeId:selected.id,bindings:[],revision:selected.revision}:selected);
    }
    if(path==='/releases/qa-pending')return reply({id:'qa-pending',releaseNo:'QA-待审批',environmentId:alt,state:'Ready',approvalSteps:[],targets:[],errors:[]});
    if(path==='/environments/'+alt+'/snapshots')return paged([]);
    if(path.endsWith('/wizard-review'))return reply({versionId:path.split('/')[2],environmentId:new URL(req.url()).searchParams.get('environmentId'),revision:1,checks:state.reviewChecks??[]});
    if(path==='/releases/draft/preview')return reply(state.previewOverride||state.frozen);
    if(path==='/releases/draft/submit')return reply({id:'draft'});
    return reply({detail:'Unexpected fixture request '+path},404);
  });
  async function openWizard(){
    await page.goto(new URL('/apis/'+apiB+'/wizard?step=review',base).href);
    await selection(page).selectOption(v2);
    await step(page,3).click();
  }
  const writes=()=>requests.filter(r=>['PUT','POST'].includes(r.method));
  return {page,requests,errors,state,writes,openWizard};
}

test('the six wizard steps retain the chosen version and show separate route, backend and policy workspaces',async t=>{
  const {page,openWizard}=await fixture(t);await openWizard();
  assert.deepEqual(await page.locator('.wizard-steps button').allTextContents(),
    ['1基本信息','2API 版本 / OpenAPI','3路由配置','4后端集群','5策略绑定','6Review 与提交']);
  for(const [number,title] of [[3,'路由配置'],[4,'后端集群选择'],[5,'路由策略绑定']]){
    await step(page,number).click();await page.getByRole('heading',{name:title,exact:true}).waitFor();
    assert.equal(await selection(page).inputValue(),v2);
    assert.equal(await step(page,number).evaluate(el=>el.classList.contains('active')),true);
  }
});

test('wizard review displays all returned check states and preserves unknown and restricted results on refresh',async t=>{
  const {page,state,openWizard,requests}=await fixture(t);
  state.reviewChecks=[{key:'route',state:'Passed',detail:'工作路由与环境基线无冲突'},
    {key:'cluster',state:'Unknown',detail:'健康采样不足'},
    {key:'policy',state:'Failed',detail:'策略配置不合法'},
    {key:'schema',state:'Passed',detail:'维护图校验通过'}];
  await openWizard();await step(page,6).click();
  const review=page.getByRole('region',{name:'发布前检查'});
  for(const text of ['通过 · 工作路由与环境基线无冲突','待确认 · 健康采样不足','未通过 · 策略配置不合法','通过 · 维护图校验通过'])
    await review.getByText(text,{exact:true}).waitFor();
  state.reviewChecks[2]={key:'policy',state:'Restricted',detail:'缺少策略读取权限'};
  await button(review,'重新检查').click();await review.getByText('读取受限 · 缺少策略读取权限',{exact:true}).waitFor();
  assert.equal(await review.getByText('未通过 · 策略配置不合法',{exact:true}).count(),0);
  assert.ok(requests.filter(r=>r.path==='/versions/'+v2+'/wizard-review'&&r.query.get('environmentId')===env).length>=2);
});

test('API business tabs load the selected API and environment with 24h metrics, callers and release records',async t=>{
  const {page,state,requests}=await fixture(t);
  state.permissions=['api.read','api.version.read','environment.read','route.read','cluster.read','metrics.read','release.read'];
  await page.goto(new URL('/apis/'+apiB,base).href);
  const tabs=page.locator('main .tabs').first();
  await button(tabs,'总览').waitFor();
  for(const title of ['总览','版本','路由','Schema','监控','调用方','发布记录'])assert.equal(await button(tabs,title).count(),1);
  await button(tabs,'路由').click();await page.getByRole('heading',{name:'路由配置',exact:true}).waitFor();
  await routeRow(page,'other-version').waitFor();
  assert.ok(requests.some(r=>r.path==='/environments/'+env+'/routes'&&r.query.get('apiVersionId')===v1));
  await button(tabs,'监控').click();const monitor=page.getByRole('region',{name:'API 监控',exact:true});
  await monitor.getByText('37',{exact:true}).waitFor();
  await button(tabs,'调用方').click();await page.getByRole('region',{name:'API 调用方',exact:true}).getByRole('cell',{name:'ERP 调用应用',exact:true}).waitFor();
  await button(tabs,'发布记录').click();await page.getByRole('region',{name:'API 发布记录',exact:true}).getByRole('cell',{name:'目录发布回执',exact:true}).waitFor();
  const metrics=requests.filter(r=>r.path==='/observability/apis/'+apiB+'/metrics');
  assert.ok(metrics.some(r=>r.query.get('groupBy')==='None'));assert.ok(metrics.some(r=>r.query.get('groupBy')==='Application'));
  assert.ok(metrics.every(r=>r.query.get('environmentId')===env&&Date.parse(r.query.get('end'))-Date.parse(r.query.get('start'))===86400000));
});

for(const refresh of [false,true])test('full API monitoring preserves the '+(refresh?'refreshed':'original')+' 24h window and environment',async t=>{
  const {page,state,errors}=await fixture(t);
  state.permissions=['api.read','api.version.read','environment.read','metrics.read'];
  const environment=refresh?alt:env;
  await page.addInitScript(id=>localStorage.setItem('core-environment',id),environment);
  const initial=Date.parse('2026-11-01T06:00:00.123Z');
  await page.clock.setFixedTime(initial);
  await page.goto(new URL('/apis/'+apiB,base).href);
  const monitor=page.getByRole('region',{name:'API 监控',exact:true});
  const readMetrics=async action=>{
    const [response]=await Promise.all([
      page.waitForResponse(r=>{
        const url=new URL(r.url());
        return url.pathname==='/api/v1/observability/apis/'+apiB+'/metrics'&&url.searchParams.has('groupBy');
      }),action()
    ]);
    return new URL(response.url()).searchParams;
  };
  let preview=await readMetrics(()=>button(page.locator('main .tabs').first(),'监控').click());
  async function checkSamples(chart,count){
    await chart.locator('svg').waitFor();
    assert.equal(await chart.locator('small').innerText(),'rps · 样本 '+count);
    assert.ok((await chart.locator('svg > title').textContent()).endsWith('样本量 '+count));
    assert.ok((await chart.locator('circle title').textContent()).endsWith('窗口样本 '+count));
    assert.ok((await chart.locator('caption').textContent()).endsWith('窗口样本量 '+count));
  }
  await monitor.getByText('37',{exact:true}).waitFor();
  await checkSamples(monitor.locator('.ob-trend'),31);
  if(refresh){
    state.rpsSamples=42;
    await page.clock.setFixedTime(initial+60000);
    preview=await readMetrics(()=>button(monitor,'刷新').click());
    await monitor.locator('.ob-trend circle title').filter({hasText:'窗口样本 42'}).waitFor({state:'attached',timeout:5000});
    await checkSamples(monitor.locator('.ob-trend'),42);
  }
  assert.equal(preview.get('environmentId'),environment);
  assert.equal(Date.parse(preview.get('end')),initial+(refresh?60000:0));
  assert.equal(Date.parse(preview.get('end'))-Date.parse(preview.get('start')),86400000);
  await page.clock.setFixedTime(initial+120000);
  const full=await readMetrics(()=>monitor.getByRole('link',{name:'打开完整监控'}).click());
  await page.getByRole('heading',{name:'API 监控详情',exact:true}).waitFor();
  const chart=page.locator('.ob-trend').first();
  await chart.locator('svg').waitFor();
  assert.equal(await chart.locator('small').innerText(),'requests/s · 样本 '+(refresh?42:31));
  const url=new URL(page.url());
  assert.equal(url.pathname,'/observability/apis/'+apiB);
  assert.equal(url.searchParams.get('range'),'24h');
  assert.equal(url.searchParams.get('end'),preview.get('end'));
  for(const key of ['organizationId','projectId','environmentId','allAccessibleEnvironments','start','end'])
    assert.equal(full.get(key),preview.get(key),key);
  assert.deepEqual(errors,[]);
});

test('the version definition opened in step two determines the route and release target',async t=>{
  const {page,requests,writes}=await fixture(t);
  await page.goto(new URL('/apis/'+apiB+'/wizard',base).href);
  await step(page,2).click();
  const versionRow=page.getByRole('row').filter({has:page.getByRole('cell',{name:'2.0',exact:true})});
  await button(versionRow,'定义').click();
  assert.equal(await selection(page).inputValue(),v2);
  await step(page,3).click();
  await routeRow(page,'selected-first').waitFor();
  assert.equal(await routeRow(page,'other-version').count(),0);
  assert.ok(requests.some(r=>r.path==='/environments/staging/routes'&&r.query.get('apiVersionId')===v2));
  await step(page,6).click();
  await button(page,'创建发布草稿并预览').click();
  await page.getByRole('cell',{name:v2,exact:true}).waitFor();
  assert.deepEqual(writes().find(r=>r.path.endsWith('/releases/preview')).body.versionIds,[v2]);
});

test('creating the first version immediately makes it the route target',async t=>{
  const {page,requests,state}=await fixture(t);
  state.versions=[];
  await page.goto(new URL('/apis/'+apiB+'/wizard',base).href);
  await step(page,2).click();
  await button(page,'＋ 新建版本').click();
  await dialog(page).getByLabel('版本号',{exact:false}).fill('3.0');
  await button(dialog(page),'保存').click();
  await dialog(page).waitFor({state:'hidden'});
  await selection(page).locator('option[value="created-version"]').waitFor({state:'attached'});
  assert.equal(await selection(page).inputValue(),'created-version');
  await step(page,3).click();
  await button(page,'＋ 新建路由').waitFor();
  assert.ok(requests.some(r=>r.path==='/environments/staging/routes'&&r.query.get('apiVersionId')==='created-version'));
});

test('the selected API version owns new routes, paged edits, bindings and the submitted release',async t=>{
  const {page,requests,errors,state,writes,openWizard}=await fixture(t);
  await openWizard();
  await button(page,'＋ 新建路由').click();
  const editor=dialog(page);
  await editor.getByLabel('路由名称',{exact:false}).fill('created');
  await editor.getByLabel('请求路径',{exact:false}).fill('/created');
  await button(editor,'保存').click();
  await editor.waitFor({state:'hidden'});
  const create=writes().find(r=>r.path==='/environments/staging/routes');
  assert.equal(create.body.apiVersionId,v2);
  assert.equal(create.body.clusterId,'staging-cluster');
  assert.deepEqual(create.body.methods,['GET']);
  assert.equal(create.body.timeoutMs,2500);
  assert.equal(await selection(page).inputValue(),v2);
  await routeRow(page,'selected-first').waitFor();
  assert.equal(await routeRow(page,'other-api').count(),0);
  assert.equal(await routeRow(page,'other-version').count(),0);
  await button(page,'下一页').click();
  const second=routeRow(page,'selected-second');
  await button(second,'编辑').click();
  await editor.getByLabel('路由名称',{exact:false}).fill('edited');
  await button(editor,'保存').click();
  await editor.waitFor({state:'hidden'});
  const update=writes().find(r=>r.path==='/routes/selected-second');
  assert.equal(update.body.apiVersionId,v2);
  assert.equal(update.body.routeName,'edited');
  assert.equal(update.etag,'"7"');
  await button(routeRow(page,'edited'),'策略绑定').click();
  await editor.getByRole('combobox').filter({has:page.getByRole('option',{name:'超时策略',exact:true})}).selectOption('selected-policy');
  await button(editor,'保存').click();
  await editor.waitFor({state:'hidden'});
  const bind=writes().find(r=>r.path==='/routes/selected-second/policies');
  assert.equal(bind.etag,'"8"');
  assert.deepEqual(bind.body,{bindings:[{policyId:'selected-policy',priority:100}]});
  await step(page,6).click();
  await button(page,'创建发布草稿并预览').click();
  await page.getByRole('cell',{name:v2,exact:true}).waitFor();
  await button(page,'提交审批').click();
  await page.waitForURL('**/releases/draft');
  const releaseWrites=writes().slice(-3);
  assert.deepEqual(releaseWrites.map(r=>r.path),['/environments/staging/releases/preview','/environments/staging/releases','/releases/draft/submit']);
  assert.deepEqual(releaseWrites[0].body,{baseConfigVersion:9,versionIds:[v2]});
  assert.deepEqual(releaseWrites[1].body,{baseConfigVersion:9,versionIds:[v2],resourceRevisions:[{id:'selected-first',revision:7},{id:'selected-second',revision:9},{id:'new-route',revision:7}]});
  assert.ok(requests.some(r=>r.path==='/environments/staging/apis/api-b/access-addresses'&&r.query.get('view')==='working'&&r.query.get('versionId')===v2));
  assert.equal(requests.some(r=>r.path==='/projects/project/apis'),false);
  assert.deepEqual(state.frozen.versions.map(v=>[v.api.id,v.version.id]),[[apiB,v2]]);
  assert.deepEqual(state.frozen.routes.map(r=>r.routeName),['selected-first','edited','created']);
  assert.deepEqual(errors,[]);
});

test('an empty or vanished version and an unrelated project cannot create routes or submit an old draft',async t=>{
  const {page,state,writes,openWizard}=await fixture(t);
  await openWizard();
  await selection(page).selectOption('');
  assert.equal(await button(page,'＋ 新建路由').count(),0);
  await step(page,6).click();
  assert.equal(await button(page,'创建发布草稿并预览').isDisabled(),true);
  await selection(page).selectOption(v2);
  await button(page,'创建发布草稿并预览').click();
  await button(page,'提交审批').waitFor();
  state.versions=versions(apiB).slice(0,1);
  await button(page,'刷新工作数据').click();
  await button(page,'提交审批').waitFor({state:'hidden'});
  assert.equal(await selection(page).inputValue(),'');
  assert.equal(await button(page,'创建发布草稿并预览').isDisabled(),true);
  await step(page,3).click();
  await page.getByRole('combobox',{name:'当前项目'}).selectOption(foreign);
  await page.getByRole('heading',{name:'API 目录',exact:true}).waitFor();
  assert.equal(new URL(page.url()).pathname,'/apis');
  assert.equal(await button(page,'＋ 新建路由').count(),0);
  assert.equal(writes().some(r=>r.path.endsWith('/submit')||r.path.endsWith('/routes')),false);
});

test('late version reads cannot restore old route actions after changing selection or environment',async t=>{
  const {page,state,openWizard}=await fixture(t);
  let finish;
  state.delay={version:v2,wait:new Promise(resolve=>finish=resolve)};
  t.after(()=>finish());
  const entered=page.waitForRequest(r=>r.url().includes('/routes?')&&new URL(r.url()).searchParams.get('apiVersionId')===v2);
  await Promise.all([entered,openWizard()]);
  await selection(page).selectOption(v1);
  await routeRow(page,'other-version').waitFor();
  finish();
  await page.waitForLoadState('networkidle');
  assert.equal(await routeRow(page,'selected-first').count(),0);
  await button(routeRow(page,'other-version'),'编辑').click();
  await page.getByRole('combobox',{name:'当前环境'}).selectOption(alt,{force:true});
  await dialog(page).waitFor({state:'hidden'});
  await step(page,3).click();
  await selection(page).selectOption(v2);
  await routeRow(page,'other-environment').waitFor();
  assert.equal(await routeRow(page,'other-version').count(),0);
});

test('standalone routes retain the API and version selectors and environment pagination',async t=>{
  const {page}=await fixture(t);
  await page.goto(new URL('/routes',base).href);
  await routeRow(page,'other-api').waitFor();
  await button(page,'下一页').click();
  await routeRow(page,'other-version').waitFor();
  await page.getByRole('combobox',{name:'路由所属 API'}).selectOption(apiB);
  await button(page,'＋ 新建路由').click();
  const version=dialog(page).getByLabel('API 版本',{exact:false});
  assert.equal(await version.inputValue(),v1);
  await version.selectOption(v2);
  assert.equal(await version.inputValue(),v2);
});

function environmentEditor(state,{readClusters=false}={}){
  state.permissions=['environment.read','api.read','api.version.read','route.read','route.write',...(readClusters?['cluster.read']:[])];
  state.scopes=[{scope:{organizationId:'org',projectId:project,environmentId:env},accessMode:'read_write'},
    {scope:{organizationId:'org',projectId:project,environmentId:alt},accessMode:'read_only'}];
  state.catalogDenied=true;
  state.clusterStatus=readClusters?undefined:404;
  const selected={...row('selected-second',v2),effectiveAuthenticationMode:'JWT',requireApiKey:false};
  state.rows=[selected,row('other-environment',v2,alt)];
  return selected;
}

for(const readClusters of [true,false]){
  test('an environment route writer edits existing bindings with '+(readClusters?'only environment discovery':'no cluster discovery'),async t=>{
    const {page,requests,state,writes}=await fixture(t);
    const selected=environmentEditor(state,{readClusters});
    state.defaultsUnavailable=true;
    await page.goto(new URL('/routes',base).href);
    const route=routeRow(page,selected.id),editor=dialog(page);
    await route.waitFor();
    assert.equal(await button(route,'编辑').isEnabled(),true,'环境写权限应可编辑当前路由');
    assert.equal(await button(page,'＋ 新建路由').isDisabled(),true);
    assert.equal(await button(route,'策略绑定').isDisabled(),true);
    await button(route,'编辑').click();
    assert.equal(await editor.getByRole('combobox',{name:'API 版本'}).count(),0);
    assert.equal(await editor.getByRole('combobox',{name:'认证模式',exact:false}).count(),0);
    if(!readClusters)assert.equal(await editor.getByRole('combobox',{name:'后端集群'}).count(),0);
    await editor.getByLabel('基础超时',{exact:false}).fill('7100');
    await editor.getByRole('checkbox',{name:'启用路由'}).uncheck();
    await button(editor,'保存').click();
    await editor.waitFor({state:'hidden'});
    const [update]=writes();
    assert.equal(writes().length,1);
    assert.deepEqual([update.method,update.path,update.etag],['PUT','/routes/selected-second','"7"']);
    assert.deepEqual(update.body,{id:'selected-second',apiVersionId:v2,routeName:'selected-second',path:'/selected-second',
      methods:['GET'],clusterId:'staging-cluster',priority:100,enabled:false,timeoutMs:7100,requireApiKey:false});
    assert.equal(requests.some(r=>r.path==='/projects/project/apis'||r.path.endsWith('/versions')),false);
    assert.equal(requests.some(r=>r.path==='/environments/staging/clusters'),readClusters);
    await page.getByRole('combobox',{name:'当前环境'}).selectOption(alt);
    const other=routeRow(page,'other-environment');
    await other.waitFor();
    assert.equal(await button(other,'编辑').isDisabled(),true);
  });
}

for(const discovery of ['pending','503']){
  test('a route writer keeps the existing cluster while cluster discovery is '+discovery,async t=>{
    const {page,state,writes}=await fixture(t);
    const selected=environmentEditor(state,{readClusters:true});
    const delayed=Promise.withResolvers();
    if(discovery==='pending')state.clusterDelay=delayed;
    else state.clusterStatus=503;
    try{
      const inventory=discovery==='pending'?page.waitForRequest(r=>r.url().includes('/clusters?')):
        page.waitForResponse(r=>r.url().includes('/clusters?')&&r.status()===503);
      await page.goto(new URL('/routes',base).href,{waitUntil:'domcontentloaded'});
      await inventory;
      const editor=dialog(page);
      await button(routeRow(page,selected.id),'编辑').click();
      await editor.getByLabel('基础超时',{exact:false}).fill('4300');
      assert.equal(await button(editor,'保存').isEnabled(),true,'原绑定可直接交由服务端校验');
      assert.equal(await editor.getByRole('combobox',{name:'后端集群'}).count(),0);
      await button(editor,'保存').click();
      await editor.waitFor({state:'hidden'});
      const [update]=writes();
      assert.deepEqual([update.body.clusterId,update.body.timeoutMs,update.etag],['staging-cluster',4300,'"7"']);
      assert.equal(await button(page,'＋ 新建路由').isDisabled(),true);
    }finally{delayed.resolve();}
  });
}

for(const status of ['Disabled','missing']){
  test('late cluster discovery validates a '+status+' binding before saving the draft',async t=>{
    const {page,state,writes}=await fixture(t);
    const selected=environmentEditor(state,{readClusters:true}),delayed=Promise.withResolvers();
    state.clusterDelay=delayed;
    state.clusters={[env]:[cluster(env,'replacement'),...(status==='Disabled'?[cluster(env,selected.clusterId,status)]:[])]};
    try{
      await page.goto(new URL('/routes',base).href,{waitUntil:'domcontentloaded'});
      const editor=dialog(page),save=button(editor,'保存'),backend=editor.getByRole('combobox',{name:'后端集群'});
      await button(routeRow(page,selected.id),'编辑').click();
      await editor.getByLabel('基础超时',{exact:false}).fill('4400');
      assert.equal(await save.isEnabled(),true,'目录读取完成前只保留原集群');
      delayed.resolve();
      await backend.getByRole('option',{name:'replacement'}).waitFor({state:'attached'});
      assert.equal(await save.isDisabled(),true,'不能自动改用列表中的第一个启用集群');
      await editor.getByRole('checkbox',{name:'启用路由'}).uncheck();
      if(status==='missing'){
        assert.equal(await save.isDisabled(),true);
        await backend.selectOption('replacement');
      }
      await save.click();
      await editor.waitFor({state:'hidden'});
      assert.deepEqual(writes().map(r=>[r.body.clusterId,r.body.enabled,r.body.timeoutMs]),
        [[status==='Disabled'?'staging-cluster':'replacement',false,4400]]);
    }finally{delayed.resolve();}
  });
}

test('a late cluster directory cannot resurrect an old route binding on conflict',async t=>{
  const {page,state,writes}=await fixture(t);
  const selected=environmentEditor(state,{readClusters:true}),delayed=Promise.withResolvers();
  state.clusterDelay=delayed;
  state.clusters={[env]:[cluster(env),cluster(env,'replacement')]};
  try{
    await page.goto(new URL('/routes',base).href,{waitUntil:'domcontentloaded'});
    const editor=dialog(page);
    await button(routeRow(page,selected.id),'编辑').click();
    await editor.getByLabel('基础超时',{exact:false}).fill('4500');
    selected.clusterId='replacement';
    selected.revision=8;
    delayed.resolve();
    await editor.getByRole('option',{name:'replacement'}).waitFor({state:'attached'});
    await button(editor,'保存').click();
    await button(editor,'查看最新内容').click();
    await editor.getByRole('alert').filter({hasText:'请关闭并刷新列表'}).waitFor();
    assert.equal(await button(editor,'保持我的输入，采用最新修订').count(),0);
    assert.deepEqual(writes().map(r=>[r.etag,r.body.clusterId]),[['"7"','staging-cluster']]);
    assert.equal(selected.clusterId,'replacement');
  }finally{delayed.resolve();}
});

test('delayed project discovery preserves a standalone basic edit on a different API',async t=>{
  const {page,state,writes}=await fixture(t);
  state.rows=[row('selected-second',v2)];
  const catalog=Promise.withResolvers();
  state.catalogDelay=catalog;
  try{
    await page.goto(new URL('/routes',base).href,{waitUntil:'domcontentloaded'});
    const route=routeRow(page,'selected-second'),editor=dialog(page);
    await route.waitFor();
    assert.equal(await button(route,'编辑').isEnabled(),true,'已读的路由可先编辑基本字段');
    await button(route,'编辑').click();
    await editor.getByLabel('路由名称',{exact:false}).fill('保留输入');
    catalog.resolve();
    await page.getByRole('combobox',{name:'路由所属 API'}).getByRole('option',{name:'乙 API'}).waitFor({state:'attached'});
    await page.waitForLoadState('networkidle');
    assert.equal(await editor.getByLabel('路由名称',{exact:false}).inputValue(),'保留输入');
    assert.equal(await editor.getByRole('combobox',{name:'API 版本'}).count(),0);
    await button(editor,'保存').click();
    await editor.waitFor({state:'hidden'});
    assert.equal(writes()[0].body.apiVersionId,v2);
  }finally{catalog.resolve();}
});

test('an environment edit reviews a conflict and cannot reapply a replaced binding using a newer revision',async t=>{
  const {page,state,writes}=await fixture(t);
  const selected=environmentEditor(state);
  await page.goto(new URL('/routes',base).href);
  const route=routeRow(page,selected.id),editor=dialog(page);
  await route.waitFor();
  assert.equal(await button(route,'编辑').isEnabled(),true,'可在环境中打开已有路由');
  await button(route,'编辑').click();
  await editor.getByLabel('基础超时',{exact:false}).fill('9800');
  selected.revision=8;
  await button(editor,'保存').click();
  await button(editor,'查看最新内容').click();
  await button(editor,'保持我的输入，采用最新修订').click();
  selected.apiVersionId=v1;
  selected.revision=9;
  await button(editor,'保存').click();
  await button(editor,'查看最新内容').click();
  await editor.getByRole('alert').filter({hasText:'请关闭并刷新列表'}).waitFor();
  assert.equal(await button(editor,'保持我的输入，采用最新修订').count(),0);
  assert.equal(await button(editor,'保存').isDisabled(),true);
  assert.deepEqual(writes().map(r=>[r.etag,r.body.apiVersionId,r.body.timeoutMs]),[['"7"',v2,9800],['"8"',v2,9800]]);
  assert.equal(selected.apiVersionId,v1);
});

test('backend-only editing merges two newer revisions without restoring hidden route or authentication fields',async t=>{
  const {page,state,writes,openWizard}=await fixture(t),selected=row('selected-second',v2);
  state.rows=[selected];state.clusters={[env]:[cluster(env),cluster(env,'replacement')]};
  await openWizard();await step(page,4).click();await button(routeRow(page,selected.id),'选择后端集群').click();
  const editor=dialog(page);assert.equal(await editor.getByLabel('请求路径',{exact:false}).count(),0);
  assert.equal(await editor.getByRole('combobox',{name:/认证模式/}).count(),0);
  await editor.getByLabel('后端集群',{exact:false}).selectOption('replacement');
  Object.assign(selected,{path:'/new',methods:['POST'],priority:201,timeoutMs:4100,revision:8});
  await button(editor,'保存').click();await button(editor,'查看最新内容').click();await button(editor,'保持我的输入，采用最新修订').click();
  Object.assign(selected,{routeName:'并发更新后的名称',path:'/newer',methods:['PATCH'],priority:302,timeoutMs:6200,enabled:false,requireApiKey:false,revision:9});
  await button(editor,'保存').click();await button(editor,'查看最新内容').waitFor();
  assert.deepEqual([writes()[1].etag,writes()[1].body.path,writes()[1].body.methods],['"8"','/new',['POST']]);
  await button(editor,'查看最新内容').click();await button(editor,'保持我的输入，采用最新修订').click();
  assert.equal(await editor.getByLabel('后端集群',{exact:false}).inputValue(),'replacement');
  await button(editor,'保存').click();await editor.waitFor({state:'hidden'});
  assert.deepEqual(writes().map(r=>r.etag),['"7"','"8"','"9"']);
  assert.deepEqual(writes().at(-1).body,{id:selected.id,apiVersionId:v2,routeName:'并发更新后的名称',path:'/newer',methods:['PATCH'],
    clusterId:'replacement',priority:302,timeoutMs:6200,enabled:false,requireApiKey:false});
  assert.deepEqual([selected.path,selected.methods,selected.requireApiKey,selected.clusterId,selected.revision],['/newer',['PATCH'],false,'replacement',10]);
});

test('full route editing keeps changed inputs while adopting untouched fields through two conflicts',async t=>{
  const {page,state,writes,openWizard}=await fixture(t),selected=row('selected-second',v2);state.rows=[selected];
  await openWizard();await button(routeRow(page,selected.id),'编辑').click();const editor=dialog(page);
  await editor.getByLabel('请求路径',{exact:false}).fill('/mine');await editor.getByLabel('基础超时',{exact:false}).fill('9800');
  Object.assign(selected,{routeName:'第一轮名称',path:'/new',methods:['POST'],priority:201,revision:8});
  await button(editor,'保存').click();await button(editor,'查看最新内容').click();await button(editor,'保持我的输入，采用最新修订').click();
  Object.assign(selected,{routeName:'第二轮名称',path:'/newer',methods:['PATCH'],priority:302,revision:9});
  await button(editor,'保存').click();await button(editor,'查看最新内容').click();await button(editor,'保持我的输入，采用最新修订').click();
  assert.equal(await editor.getByLabel('请求路径',{exact:false}).inputValue(),'/mine');
  assert.equal(await editor.getByLabel('HTTP 方法',{exact:false}).inputValue(),'PATCH');
  assert.equal(await editor.getByLabel('路由名称',{exact:false}).inputValue(),'第二轮名称');
  await button(editor,'保存').click();await editor.waitFor({state:'hidden'});
  assert.deepEqual(writes().map(r=>r.etag),['"7"','"8"','"9"']);
  assert.deepEqual([selected.path,selected.methods,selected.routeName,selected.priority,selected.timeoutMs],['/mine',['PATCH'],'第二轮名称',302,9800]);
});

test('an environment route editor adopts changed hidden authentication without requesting an authentication replacement',async t=>{
  const {page,state,writes}=await fixture(t),selected=environmentEditor(state);state.rows=[selected];
  await page.goto(new URL('/routes',base).href);await button(routeRow(page,selected.id),'编辑').click();const editor=dialog(page);
  await editor.getByLabel('基础超时',{exact:false}).fill('9800');
  Object.assign(selected,{effectiveAuthenticationMode:null,requireApiKey:true,revision:8});
  await button(editor,'保存').click();await button(editor,'查看最新内容').click();await button(editor,'保持我的输入，采用最新修订').click();
  await button(editor,'保存').click();await editor.waitFor({state:'hidden'});
  assert.equal(writes().at(-1).etag,'"8"');assert.equal(writes().at(-1).body.requireApiKey,true);
  assert.equal(Object.hasOwn(writes().at(-1).body,'authenticationChange'),false);assert.equal(selected.timeoutMs,9800);
});

test('a standalone editor with the owning API selected can replace its version, active cluster and authentication',async t=>{
  const {page,state,writes}=await fixture(t);
  state.rows=[row('selected-second',v2)];
  state.clusters={[env]:[cluster(env),cluster(env,'replacement')]};
  await page.goto(new URL('/routes',base).href);
  await page.getByRole('combobox',{name:'路由所属 API'}).selectOption(apiB);
  await page.waitForLoadState('networkidle');
  await button(routeRow(page,'selected-second'),'编辑').click();
  const editor=dialog(page);
  await editor.getByLabel('API 版本',{exact:false}).selectOption(v1);
  await editor.getByLabel('后端集群',{exact:false}).selectOption('replacement');
  await editor.getByLabel('认证模式',{exact:false}).selectOption('Anonymous');
  await button(editor,'保存').click();
  await editor.waitFor({state:'hidden'});
  const [update]=writes();
  assert.deepEqual([update.etag,update.body.apiVersionId,update.body.clusterId,update.body.authenticationChange,update.body.requireApiKey],
    ['"7"',v1,'replacement','Anonymous',false]);
});

test('a route on a disabled cluster can be switched off in place and needs an active cluster to restart',async t=>{
  const {page,state,writes,openWizard}=await fixture(t);
  const original=cluster(env,env+'-cluster','Disabled'),replacement=cluster(env,'replacement');
  state.clusters={[env]:[original,cluster(env,'another-disabled','Disabled'),replacement]};
  await openWizard();
  await routeRow(page,'selected-first').waitFor();
  await button(page,'下一页').click();
  const route=routeRow(page,'selected-second'),editor=dialog(page);
  await button(route,'编辑').click();
  const backend=editor.getByRole('combobox',{name:'后端集群'}),enabled=editor.getByRole('checkbox',{name:'启用路由'});
  const save=button(editor,'保存');
  assert.equal(await backend.inputValue(),original.id);
  assert.equal(await save.isDisabled(),true);
  assert.equal(await backend.locator('option[value="another-disabled"]').count(),0);
  await enabled.uncheck();
  await save.click();
  await editor.waitFor({state:'hidden'});
  const [update]=writes().filter(r=>r.path==='/routes/selected-second');
  assert.deepEqual([update.etag,update.body.clusterId,update.body.enabled],['"7"',original.id,false]);
  await route.getByRole('cell',{name:'否',exact:true}).waitFor();
  await button(route,'编辑').click();
  assert.equal(await save.isDisabled(),true);
  await enabled.check();
  assert.equal(await save.isDisabled(),true);
  await backend.selectOption(replacement.id);
  await save.click();
  await editor.waitFor({state:'hidden'});
  const restarted=writes().filter(r=>r.path==='/routes/selected-second').at(-1);
  assert.deepEqual([restarted.etag,restarted.body.clusterId,restarted.body.enabled],['"8"',replacement.id,true]);
});

test('route creation selects an active local cluster and is unavailable when there are none',async t=>{
  const {page,state,openWizard}=await fixture(t);
  const disabled=cluster(env,'first-disabled','Disabled'),active=cluster(env,'active');
  const otherEnvironment=cluster(alt),otherProject={...cluster(env,'other-project'),projectId:foreign};
  state.clusters={[env]:[disabled,otherEnvironment,otherProject,active]};
  await openWizard();
  const create=button(page,'＋ 新建路由'),editor=dialog(page);
  await create.click();
  const backend=editor.getByRole('combobox',{name:'后端集群'});
  assert.equal(await backend.inputValue(),active.id);
  assert.deepEqual(await backend.locator('option').evaluateAll(options=>options.map(option=>option.value)),['',active.id]);
  await button(editor,'关闭').click();
  state.clusters[env]=[disabled,otherEnvironment,otherProject];
  await openWizard();
  await routeRow(page,'selected-first').waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal(await create.isDisabled(),true);
});

test('a route moved after opening the editor cannot be rebound or restored with a newer ETag',async t=>{
  const {page,state,writes,openWizard}=await fixture(t);
  await openWizard();
  await routeRow(page,'selected-first').waitFor();
  await button(page,'下一页').click();
  const second=routeRow(page,'selected-second'), editor=dialog(page), selected=state.rows.find(r=>r.id==='selected-second');
  await button(second,'策略绑定').click();
  await editor.waitFor();
  selected.apiVersionId=v1;
  selected.revision++;
  await button(editor,'保存').click();
  await editor.getByRole('alert').waitFor();
  assert.equal(writes().filter(r=>r.path.endsWith('/policies')).length,0);
  await button(editor,'关闭').click();
  await button(second,'编辑').click();
  await editor.getByLabel('路由名称',{exact:false}).fill('stale');
  await button(editor,'保存').click();
  await button(editor,'查看最新内容').click();
  await editor.getByRole('alert').filter({hasText:'路由所属环境或 API 版本已变化'}).waitFor();
  assert.equal(await button(editor,'保持我的输入，采用最新修订').count(),0);
  assert.deepEqual(writes().filter(r=>r.path==='/routes/selected-second').map(r=>r.etag),['"7"']);
  assert.equal(selected.apiVersionId,v1);
});

test('the wizard blocks submission when the draft preview identifies another version or stale revisions',async t=>{
  const {page,state,writes,openWizard}=await fixture(t);
  await openWizard();
  await step(page,6).click();
  state.previewOverride={versions:[{api:apis[1],version:versions(apiB)[0]}],routes:[]};
  await button(page,'创建发布草稿并预览').click();
  await page.getByRole('alert').filter({hasText:'候选与当前 API、版本或环境不一致'}).waitFor();
  assert.equal(await button(page,'提交审批').isDisabled(),true);
  await selection(page).selectOption(v1);
  state.previewOverride={versions:[{api:apis[1],version:versions(apiB)[0]}],routes:[],preconditionsCurrent:false};
  await button(page,'创建发布草稿并预览').click();
  await page.getByRole('alert').filter({hasText:'工作修订已变化'}).waitFor();
  assert.equal(await button(page,'提交审批').isDisabled(),true);
  assert.equal(writes().some(r=>r.path.endsWith('/submit')),false);
});

test('saving a route after returning from review invalidates the previous draft',async t=>{
  const {page,writes,openWizard}=await fixture(t);
  await openWizard();
  await step(page,6).click();
  await button(page,'创建发布草稿并预览').click();
  await page.getByRole('cell',{name:v2,exact:true}).waitFor();
  await step(page,3).click();
  await button(page,'＋ 新建路由').click();
  const editor=dialog(page);
  await editor.getByLabel('路由名称',{exact:false}).fill('after-preview');
  await editor.getByLabel('请求路径',{exact:false}).fill('/after-preview');
  await button(editor,'保存').click();
  await editor.waitFor({state:'hidden'});
  await step(page,6).click();
  assert.equal(await button(page,'提交审批').count(),0);
  assert.equal(await button(page,'创建发布草稿并预览').isEnabled(),true);
  assert.equal(writes().some(r=>r.path.endsWith('/submit')),false);
});

test('a read-only user cannot open route or policy editors or create a release',async t=>{
  const {page,state,writes,openWizard}=await fixture(t);
  state.permissions=['api.read','api.version.read','environment.read','route.read','release.read'];
  await openWizard();
  const first=routeRow(page,'selected-first');
  await first.waitFor();
  for(const control of [button(page,'＋ 新建路由'),button(first,'编辑'),button(first,'策略绑定')])assert.equal(await control.isDisabled(),true);
  await step(page,6).click();
  assert.equal(await button(page,'创建发布草稿并预览').isDisabled(),true);
  assert.deepEqual(writes(),[]);
});

test('API details follow the workspace through delayed environment switches and open the selected release',async t=>{
  const {page,state}=await fixture(t);
  state.pending={legacy:'global-latest',[env]:'staging-pending',[alt]:'qa-pending'};
  await page.goto(new URL('/apis/'+apiB,base).href);
  const environment=page.getByRole('combobox',{name:'当前环境'});
  const link=page.getByRole('link',{name:'查看发布',exact:true});
  await link.waitFor();
  assert.equal(await link.getAttribute('href'),'/releases/staging-pending');
  let resume;
  const waiting=page.waitForRequest(req=>{
    const url=new URL(req.url());
    return url.pathname==='/api/v1/apis/'+apiB&&url.searchParams.get('environmentId')===alt;
  },{timeout:4500});
  state.detailDelay={environment:alt,wait:new Promise(resolve=>{resume=resolve;})};
  try{
    await environment.selectOption(alt);
    await waiting;
    assert.equal(await link.count(),0);
    state.pending[env]=null;
    await environment.selectOption(env);
    await page.getByText('待处理发布',{exact:true}).waitFor();
  }finally{resume();}
  await page.waitForLoadState('networkidle');
  assert.equal(await link.count(),0);
  await environment.selectOption(alt);
  await link.click();
  await page.getByText('QA-待审批',{exact:true}).waitFor();
  assert.equal(new URL(page.url()).pathname,'/releases/qa-pending');
});

test('API details without a selected environment or release read access keep versions and omit the release link',async t=>{
  const {page,state}=await fixture(t);
  state.pending={legacy:'global-latest',[env]:'staging-pending'};
  state.noEnvironments=true;
  await page.goto(new URL('/apis/'+apiB,base).href);
  await page.getByRole('cell',{name:'2.0',exact:true}).waitFor();
  const link=page.getByRole('link',{name:'查看发布',exact:true});
  assert.equal(await link.count(),0);
  state.noEnvironments=false;
  state.permissions=['api.read','api.version.read'];
  await page.reload();
  await page.getByRole('cell',{name:'2.0',exact:true}).waitFor();
  assert.equal(await link.count(),0);
});

for(const rate of [0,null])test('full API monitoring distinguishes '+(rate===0?'zero requests':'missing samples'),async t=>{
  const {page,state}=await fixture(t);
  state.permissions=['api.read','api.version.read','environment.read','metrics.read'];
  state.rpsSamples=0;
  state.rpsValue=rate;
  await page.goto(new URL('/apis/'+apiB,base).href);
  await button(page.locator('main .tabs').first(),'监控').click();
  const monitor=page.getByRole('region',{name:'API 监控',exact:true});
  const sampleLabel='样本 '+(rate===0?'0':'—');
  async function checkTrend(chart){
    await chart.locator(rate===0?'circle':'.ob-chart-empty').waitFor();
    assert.ok((await chart.locator('small').innerText()).endsWith(sampleLabel));
    assert.equal(await chart.locator('circle').count(),rate===0?1:0);
  }
  await checkTrend(monitor.locator('.ob-trend'));
  await monitor.getByRole('link',{name:'打开完整监控'}).click();
  await page.getByRole('heading',{name:'API 监控详情',exact:true}).waitFor();
  await page.locator('.pagination button').first().waitFor();
  await checkTrend(page.locator('.ob-trend').first());
});
