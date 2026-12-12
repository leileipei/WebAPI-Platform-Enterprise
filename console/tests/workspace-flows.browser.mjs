import {after,before,test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {organizationPermissions} from './identity-fixture.mjs';

const {chromium}=createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const dist=process.env.WEBAPI_CONSOLE_DIST,origin='http://127.0.0.1';
let browser;
before(async()=>{browser=await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE});});
after(async()=>{await browser?.close();});

const id=n=>'54e10000-0000-4000-8000-'+String(n).padStart(12,'0');
const org=id(1),project=id(2),env=id(3),other=id(4),api=id(5);
const tree={
 organizations:[{id:org,name:'测试组织'}],
 projects:[{id:project,organizationId:org,name:'订单'},{id:other,organizationId:org,name:'库存'}],
 environments:[{id:env,projectId:project,name:'测试'},{id:id(6),projectId:project,name:'预发'},{id:id(7),projectId:other,name:'库存测试'}]
};
const pageOf=items=>({items,total:items.length,page:1,pageSize:50});
const button=(page,name)=>page.getByRole('button',{name,exact:true});

async function visit(t,entry,permissions,handle,accessMode='read_write'){
 const page=await browser.newPage(),errors=[],requests=[];
 t.after(async()=>{await page.close();assert.deepEqual(errors,[]);});
 page.on('pageerror',err=>errors.push(err.message));
 page.setDefaultTimeout(6000);
 await page.route('**/*',async route=>{
  const req=route.request(),url=new URL(req.url()),path=url.pathname;
  if(url.origin!==origin){errors.push('Unexpected origin');return route.abort();}
  if(path.startsWith('/assets/'))return route.fulfill({path:join(dist,path.slice(1))});
  if(!path.startsWith('/api/v1/'))return route.fulfill({path:join(dist,'index.html')});
  const endpoint=path.slice('/api/v1'.length),reply=(json,status=200)=>route.fulfill({status,json});
  requests.push({endpoint,url,method:req.method()});
  if(endpoint==='/auth/csrf')return reply({token:'fixture'});
  if(endpoint==='/scope-tree')return reply(tree);
  if(endpoint==='/auth/me')return permissions?reply({id:'actor',username:'actor',displayName:'操作员',authSource:'local',
    ...organizationPermissions(org,permissions),scopes:[{scope:{organizationId:org},accessMode}]}):reply({},401);
  const result=handle(endpoint,req,url);
  if(result===undefined){errors.push('Unexpected '+req.method()+' '+endpoint);return reply({},500);}
  return reply(result.body??result,result.httpStatus);
 });
 await page.goto(origin+entry);
 return {page,requests};
}

for(const access of ['viewer','read-only','approver'])test('workbench rights and alert drill-down for '+access,async t=>{
 const permissions=['release.read','alert.read'];
 if(access!=='viewer')permissions.push('approval.act');
 const alert={id:id(8),severity:'Warning',status:'Open',message:'订单延迟',ruleSummary:'响应时间',occurrenceNo:1,
  startedAt:new Date().toISOString(),transitions:[],scope:{organizationId:org,projectId:project,environmentId:env}};
 const {page,requests}=await visit(t,'/dashboard',permissions,path=>{
  if(path==='/approvals')return {page:pageOf([]),counts:{pendingMine:0}};
  if(path.endsWith('/releases')||path.endsWith('/notifications'))return pageOf([]);
  if(path==='/observability/alerts')return pageOf([alert]);
  if(path==='/observability/alerts/'+alert.id)return alert;
 },access==='read-only'?'read':'read_write');
 const link=page.getByRole('link',{name:alert.message});
 await link.waitFor();
 assert.equal(await page.getByRole('heading',{name:'待我审批'}).count(),access==='approver'?1:0);
 assert.equal(requests.some(r=>r.endpoint==='/approvals'),access==='approver');
 assert.equal(await page.locator('main').getByText(/Gateway 运行状态|网关节点/).count(),0);
 assert.equal(requests.some(r=>r.endpoint.endsWith('/gateway-nodes')),false);
 await link.click();
 await page.locator('.alert-detail-head').getByText(alert.message).waitFor();
 assert.equal(new URL(page.url()).searchParams.get('eventId'),alert.id);
});

test('login counts rejected credentials for this account and this page only',async t=>{
 let posted=0;
 const {page}=await visit(t,'/login',null,path=>{
  if(path==='/auth/deployment')return {environment:'Test'};
  if(path==='/auth/sso/providers')return [];
  if(path==='/auth/login')return ++posted===3?{httpStatus:429,body:{code:'login_rate_limited'}}:
    {httpStatus:401,body:{code:'invalid_credentials',detail:'用户名或密码错误。'}};
 });
 async function login(name,expected){
  await page.getByLabel('用户名',{exact:true}).fill(name);
  await page.getByLabel('密码',{exact:true}).fill('invalid-example');
  await button(page,'登录').click();
  await page.getByRole('alert').filter({hasText:expected}).waitFor();
 }
 await login('one','连续登录失败 1 次');
 await login('two','连续登录失败 1 次');
 await login('one','登录尝试过于频繁');
 assert.doesNotMatch(await page.getByRole('alert').innerText(),/失败|剩余/);
 await login('one','连续登录失败 2 次');
 await page.reload();await login('one','连续登录失败 1 次');
 assert.equal(posted,5);
});

for(const releaseRead of [true,false])test('API header uses release.read '+releaseRead,async t=>{
 const permissions=['api.read',...(releaseRead?['release.read']:[])];
 const {page}=await visit(t,'/apis/'+api,permissions,path=>{
  if(path==='/apis/'+api)return {api:{id:api,projectId:project,organizationId:org,code:'ORDERS',name:'订单查询',ownerUserId:id(9),lifecycleStatus:'Active'},
    ownerName:'订单负责人',releaseState:'Published',versions:[],workingRevision:7,runningConfigVersion:{[env]:6}};
  if(path.endsWith('/overview'))return {apiId:api,environmentId:env,runningState:'Unknown',releases:[]};
  if(path.endsWith('/access-addresses'))return {configured:false,routes:[]};
 },'read');
 const head=page.locator('.page-head').filter({has:page.getByRole('heading',{name:'订单查询'})});
 await head.getByText(/订单负责人/).waitFor();
 const text=await head.innerText();
 assert.match(text,/ORDERS/);assert.match(text,/工作修订 7/);assert.match(text,/生命周期 Active/);
 assert.equal(text.includes('当前环境发布状态 已发布'),releaseRead);
});

test('fixed preview displays the source version, path and operation totals independently',async t=>{
 const op=operationId=>({operationId,responses:{200:{description:'ok'}}});
 const doc={openapi:'3.0.3',info:{title:'示例',version:'1'},paths:{'/orders':{get:op('list'),post:op('add')},'/stock':{get:op('stock')}}};
 let submitted;
 const {page}=await visit(t,'/imports',['api.create','route.write','cluster.read'],(path,req)=>{
  if(path.endsWith('/clusters'))return pageOf([{id:id(10),status:'Active',name:'集群'}]);
  if(path==='/openapi/import-previews'){
   if(req.method()==='GET')return [];
   submitted=JSON.parse(req.postDataJSON().sourceText);
   const operations=Object.entries(doc.paths).flatMap(([path,verbs])=>Object.entries(verbs).map(([method,{operationId}])=>({
    operationId,path,method:method.toUpperCase(),supported:true,warnings:[],suggestedCode:operationId,parameterCount:0,schemaCount:0
   })));
   return {previewId:id(11),sourceHash:'a'.repeat(64),bundleHash:'b'.repeat(64),sourcePolicyRevision:1,
    expiresAt:new Date(Date.now()+600000).toISOString(),operations,issues:[],sourceFormat:'json',dialect:'Oas30',openapiVersion:doc.openapi,pathCount:2};
  }
 });
 await page.getByLabel('OpenAPI JSON / YAML 原文').fill(JSON.stringify(doc));
 await button(page,'解析并固定预览').click();
 const meta=page.locator('.import-preview-meta');await meta.waitFor();
 assert.deepEqual(submitted,doc);assert.match(await meta.innerText(),/3\.0\.3/);assert.match(await meta.innerText(),/路径 2 条 · 操作 3 个/);
});

test('policy details copy a saved policy to a new ID using the selected target',async t=>{
 const policy={id:id(12),name:'订单超时',organizationId:org,projectId:project,type:'timeout',config:'{"timeoutMs":5000}',enabled:true,versionNo:1};
 const copy={...policy,id:id(13),name:'新超时'};const writes=[];
 const {page}=await visit(t,'/policies',['policy.read','policy.write'],(path,req)=>{
  if(path==='/projects/'+project+'/policies')return pageOf([policy]);
  if(path==='/policies/'+policy.id)return policy;
  if(path==='/policies/'+copy.id)return copy;
  if(path==='/policies/'+policy.id+'/copy'){writes.push([req.method(),req.postDataJSON()]);return copy;}
  if(path.endsWith('/references')||path==='/organizations')return pageOf([]);
  if(path==='/policies/limits')return {maxEntryBytes:262144,allowedVaryHeaders:['Accept'],transformMaxBodyBytes:65536};
 });
 const row=page.getByRole('row').filter({hasText:policy.name});
 await button(row,'复制').waitFor();
 await row.getByRole('link',{name:policy.name}).click();
 await button(page.locator('main'),'复制').click();
 const dialog=page.getByRole('dialog');
 await dialog.getByLabel(/新策略名称/).fill(copy.name);await button(dialog,'保存').click();
 await page.waitForURL('**/policies/'+copy.id);
 await page.getByRole('heading',{name:copy.name,exact:true}).waitFor();
 assert.deepEqual(writes,[['POST',{name:copy.name,targetProjectId:project}]]);
});

test('API monitoring follows environments in its project and clears the API when projects change',async t=>{
 const detail='/observability/apis/'+api;
 const {page,requests}=await visit(t,detail+'?range=24h',['metrics.read'],(path,req,url)=>{
  if(path.endsWith('/metrics'))return {sourceState:'Available',observedAt:new Date().toISOString(),
    range:{start:url.searchParams.get('start'),end:url.searchParams.get('end')},coverage:{complete:true,missingNodes:[],truncated:false},
    data:{kpis:[],trends:{},groups:[],totalGroups:0,page:1,pageSize:50,nodeHealth:[]}};
 },'read');
 const change=async(label,value,endpoint,environment)=>{
  const response=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/v1'+endpoint&&new URL(r.url()).searchParams.get('environmentId')===environment);
  await page.getByLabel(label).selectOption(value);await response;
 };
 await change('当前环境',id(6),detail+'/metrics',id(6));
 await change('当前项目',other,'/observability/metrics',id(7));
 const url=new URL(page.url());assert.equal(url.pathname,'/observability/metrics');assert.equal(url.searchParams.get('range'),'24h');
 const after=requests.filter(r=>r.url.searchParams.get('projectId')===other);
 assert.ok(after.length>0);assert.ok(after.every(r=>r.endpoint==='/observability/metrics'&&!r.url.searchParams.has('apiId')));
});
