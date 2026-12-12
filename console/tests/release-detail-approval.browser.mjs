// The built console uses only local assets and synthetic API responses.
import {organizationPermissions} from './identity-fixture.mjs';
import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {createRequire} from 'node:module';
import {join} from 'node:path';

const {chromium}=createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const origin='http://127.0.0.1',dist=process.env.WEBAPI_CONSOLE_DIST;
const hashA='a'.repeat(64),hashB='b'.repeat(64);
const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
let browser;
before(async()=>{browser=await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE});});
after(async()=>{await browser?.close();});

function release(id,candidateHash=hashA,stepOrder=1){
  return {id,environmentId:'env',releaseNo:'申请 '+id,state:'WaitingApproval',releaseType:'publish',requestedBy:'applicant',
    createdAt:'2026-11-01T00:00:00Z',baselineConfigVersion:0,targetConfigVersion:0,deploymentSequence:null,rollbackOf:null,
    frozenCandidate:{versions:[],routes:[],clusters:[],applications:[],resourceRevisions:[],policies:[],bindings:[]},
    candidateHash,approvalSteps:[1,2].map(step=>({id:'step-'+step,stepOrder:step,roleCode:'reviewer',
      status:step<stepOrder?'Approved':'Pending',actorId:null,comment:null,actedAt:null})),
    targets:[],errors:[],approvalEligibility:{canAct:true,currentStepOrder:stepOrder,reasonCode:null}};
}
async function fixture(t){
  const page=await browser.newPage(),errors=[],writes=[];
  const state={releases:{one:release('one')},writeResponse:null,permissions:['release.read','approval.act'],snapshotStatus:200,snapshotReads:[],snapshotItems:[],showEnvironments:true};
  t.after(()=>page.close());
  t.after(()=>assert.deepEqual(errors,[]));
  page.setDefaultTimeout(5500);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    const req=route.request(),path=new URL(req.url()).pathname;
    if(path.startsWith('/assets/'))return route.fulfill({path:join(dist,path.slice(1))});
    if(!path.startsWith('/api/v1/'))return route.fulfill({path:join(dist,'index.html')});
    const endpoint=path.slice('/api/v1'.length),reply=(json,status=200)=>route.fulfill({status,json});
    if(endpoint==='/auth/me')return reply({id:'reviewer',username:'reviewer',displayName:'测试审批人',authSource:'local',
      ...organizationPermissions('org',state.permissions),scopes:[{scope:{organizationId:'org'},accessMode:'read_write'}]});
    if(endpoint==='/auth/csrf')return reply({token:'fixture-csrf'});
    if(endpoint==='/scope-tree'){
      if(state.scopeGate)await state.scopeGate;
      return reply({organizations:[{id:'org',name:'组织'}],
        projects:[{id:'project',organizationId:'org',name:'项目'}],environments:state.showEnvironments?[{id:'env',projectId:'project',name:'环境'}]:[]});
    }
    if(endpoint==='/environments/env/snapshots'||endpoint==='/environments/env/snapshots/4'){
      state.snapshotReads.push(endpoint);
      if(state.snapshotStatus!==200)return reply({detail:'无法读取快照。'},state.snapshotStatus);
      return reply(endpoint.endsWith('/4')?{configVersion:4,policies:[]}:{items:state.snapshotItems,total:state.snapshotItems.length,page:1,pageSize:50});
    }
    if(endpoint==='/approvals'){
      const {id,releaseNo,state:status,releaseType,requestedBy,createdAt,approvalEligibility}=state.releases.one;
      const item={...state.sla,id,releaseNo,state:status,releaseType,requestedBy,createdAt,approvalEligibility,applicantDisplayName:'申请人',
        organization:{id:'org',name:'组织',code:'Org'},project:{id:'project',name:'项目',code:'Project'},
        environment:{id:'env',name:'环境',code:'Env'},approvedCount:0,requiredCount:2,
        risk:{visibility:'Visible',coverage:null,counts:null,reviewCount:0}};
      const expired=new URL(req.url()).searchParams.get('status')==='Expired';
      const items=approvalEligibility.canAct&&(!expired||item.isOverdue)?[item]:[];
      return reply({page:{items,total:items.length,page:1,pageSize:50},counts:{pendingMine:items.length,handledMine:0,allVisible:1}});
    }
    const [,resource,routeId,action]=endpoint.split('/'),id=routeId?.toLowerCase();
    if(resource==='releases'&&state.releases[id]){
      if(req.method()==='GET'&&!action){
        if(state.beforeDetail)await state.beforeDetail();
        if(state.detailStatus)return reply({detail:'暂时无法读取发布'},state.detailStatus);
        return reply(state.releases[id]);
      }
      if(req.method()==='GET'&&action==='resource-diff')return state.diffStatus?reply({detail:'发布差异读取失败'},state.diffStatus):reply(state.resourceDiff);
      if(req.method()==='POST'&&['approve','reject'].includes(action)){
        writes.push({id,action,body:req.postDataJSON(),key:req.headers()['idempotency-key']});
        if(state.writeResponse)return state.writeResponse(reply);
        const current=state.releases[id],step=current.approvalEligibility.currentStepOrder;
        const next=action==='approve'&&step===1?2:null;
        state.releases[id]={...current,state:next?'WaitingApproval':action==='approve'?'Ready':'Rejected',
          approvalEligibility:{canAct:false,currentStepOrder:next,reasonCode:'independent_approval_required'}};
        return reply(state.releases[id]);
      }
    }
    throw Error('Unexpected approval fixture request '+req.method()+' '+endpoint);
  });
  const openPage=async(id='one')=>{
    await page.goto(origin+'/releases/'+id);
    // The shell remounts the detail when the initial workspace resolves.
    // Let that read finish before a scenario can hold its next detail request.
    await page.getByRole('combobox',{name:'当前组织'}).getByRole('option',{name:'组织',exact:true,selected:true}).waitFor({state:'attached'});
    await button(page,'批准当前步骤').waitFor();
  };
  const open=async(action)=>{
    await button(page,action==='approve'?'批准当前步骤':'拒绝').click();
    const dialog=page.getByRole('dialog');
    await dialog.waitFor();
    return {dialog,comment:dialog.getByRole('textbox',{name:/审批意见/}),confirm:dialog.locator('footer button')};
  };
  return {page,state,writes,openPage,open};
}

test('release resource summary displays additions, edits and removals while retaining the cluster source identity',async t=>{
  const {page,state,openPage}=await fixture(t);state.permissions.push('gateway.config.read');
  const baseline={schemaVersion:'2.4',environmentId:'env',routes:[{id:'removed',path:'/removed'},{id:'changed',path:'/old'},
    {id:'retained',clusterId:'old-runtime'}],clusters:[{id:'old-runtime',sourceId:'cluster-source',destinations:[{id:'dst',weight:1}]}],policies:[],applications:[]};
  const target={...baseline,routes:[{id:'added',path:'/added'},{id:'changed',path:'/new'},{id:'retained',clusterId:'new-runtime'}],
    clusters:[{id:'new-runtime',sourceId:'cluster-source',destinations:[{id:'dst',weight:2}]}]};
  state.resourceDiff={releaseId:'one',baseline,target};
  await openPage();await button(page,'基础资源比较').click();
  const summary=page.getByRole('region',{name:'基础资源差异摘要'});await summary.getByText('新增 1 项 · 修改 2 项 · 移除 1 项',{exact:true}).waitFor();
  const actual=[];
  for(const row of await summary.locator('tbody tr').all()){
    const cells=await row.getByRole('cell').allTextContents();actual.push(cells.slice(0,3));
    await row.locator('summary').click();assert.equal(await row.locator('pre').count(),cells[2]==='修改'?2:1);
  }
  assert.deepEqual(actual,[['路由','added','新增'],['路由','changed','修改'],['路由','removed','移除'],['后端集群','cluster-source','修改']]);
  assert.equal(await summary.getByRole('cell',{name:'retained',exact:true}).count(),0);
});

test('a failed resource comparison cannot be shown as an empty successful diff',async t=>{
  const {page,state,openPage}=await fixture(t);state.permissions.push('gateway.config.read');state.diffStatus=503;
  await openPage();await button(page,'基础资源比较').click();const summary=page.getByRole('region',{name:'基础资源差异摘要'});
  await summary.getByText('发布差异读取失败',{exact:false}).waitFor();
  assert.equal(await summary.locator('tbody tr').count(),0);assert.equal(await summary.getByText('基础资源内容相同。',{exact:true}).count(),0);
});

for(const access of ['not-granted','denied-by-server','granted'])test('optional snapshots preserve the release approval when '+access,async t=>{
  const {page,state,writes,openPage,open}=await fixture(t);
  state.releases.one.baselineConfigVersion=4;
  if(access!=='not-granted')state.permissions.push('gateway.config.read');
  if(access!=='granted')state.snapshotStatus=404;
  const expected=access==='not-granted'?[]:['/environments/env/snapshots','/environments/env/snapshots/4'];
  const [responses]=await Promise.all([
    Promise.all(expected.map(path=>page.waitForResponse(r=>new URL(r.url()).pathname==='/api/v1'+path))),
    openPage()
  ]);
  const {comment,confirm}=await open('approve');
  await comment.fill('核对第一步');
  await confirm.click();
  await page.getByRole('dialog').waitFor({state:'hidden'});
  assert.deepEqual(writes.map(x=>[x.body.expectedStepOrder,x.body.expectedCandidateHash]),[[1,hashA]]);
  assert.deepEqual([...new Set(state.snapshotReads)].sort(),expected);
  assert.ok(responses.every(response=>response.status()===state.snapshotStatus));
});

test('authorized rollback reads versions when the environment is absent from the workspace tree',async t=>{
  const {page,state}=await fixture(t);
  state.showEnvironments=false;
  state.permissions=['release.read','release.rollback','gateway.config.read'];
  state.releases.one={...state.releases.one,state:'Succeeded',targetConfigVersion:5,deploymentSequence:6,isCurrentDeployment:true};
  state.snapshotItems=[{configVersion:4}];
  await page.goto(origin+'/releases/one');
  await button(page,'申请历史回滚').click();
  const select=page.getByRole('dialog').getByLabel('历史配置版本',{exact:false});
  await select.getByRole('option',{name:'配置版本 4'}).waitFor({state:'attached'});
  await select.selectOption('4');
  assert.equal(await select.inputValue(),'4');
  assert.ok(state.snapshotReads.includes('/environments/env/snapshots'));
});

test('release detail defers decisions until workspace initialization can no longer discard a comment',async t=>{
  const {page,state,writes,open}=await fixture(t);
  const scope=Promise.withResolvers();
  state.scopeGate=scope.promise;
  state.showEnvironments=false; // The server can authorize a deep link outside the visible tree.
  await page.goto(origin+'/releases/one');
  try{
    await button(page,'批准当前步骤').waitFor();
    for(const name of ['批准当前步骤','拒绝'])assert.equal(await button(page,name).isDisabled(),true,name);
    assert.equal(await page.getByRole('dialog').count(),0);
    assert.deepEqual(writes,[]);
  }finally{scope.resolve();}
  const {dialog,comment,confirm}=await open('reject');
  await comment.fill('核对范围后拒绝');
  await confirm.click();
  await dialog.waitFor({state:'hidden'});
  assert.deepEqual(writes.map(({action,body})=>({action,body})),[
    {action:'reject',body:{comment:'核对范围后拒绝',expectedStepOrder:1,expectedCandidateHash:hashA}}]);
});

for(const action of ['approve','reject'])test('release detail binds '+action+' and sends it only once',async t=>{
  const {state,writes,openPage,open}=await fixture(t);
  await openPage();
  let finish,started;
  const hold=new Promise(resolve=>{finish=resolve;});
  const sent=new Promise(resolve=>{started=resolve;});
  t.after(finish);
  state.writeResponse=async reply=>{started();await hold;return reply(state.releases.one);};
  const {dialog,comment,confirm}=await open(action);
  await comment.fill('已核对第一步候选');
  await confirm.dblclick();
  await sent;
  assert.equal(await confirm.isDisabled(),true);
  assert.equal(writes.length,1);
  assert.deepEqual(writes[0].body,{comment:'已核对第一步候选',expectedStepOrder:1,expectedCandidateHash:hashA});
  assert.ok(writes[0].key);
  finish();
  await dialog.waitFor({state:'hidden'});
});

for(const change of ['step','candidate'])test('release detail keeps its opening '+change+' across a recheck',async t=>{
  const {page,state,writes,openPage,open}=await fixture(t);
  await openPage();
  const changeRelease=()=>{state.releases.one=change==='step'?release('one',hashA,2):release('one',hashB,1);};
  // Keep A on screen until the dialog has captured it. Hold all fresh responses,
  // including any overlapping page poll, until the operator has entered a comment.
  let resume;
  if(change==='candidate'){
    const gate=new Promise(resolve=>{resume=resolve;});
    t.after(resume);
    state.beforeDetail=()=>gate;
  }
  const {dialog,comment,confirm}=await open(change==='step'?'approve':'reject');
  await comment.fill('保留给原候选的意见');
  if(change==='candidate'){
    await dialog.getByText(hashA.slice(0,16),{exact:false}).waitFor();
    changeRelease();resume();
  }else{
    await page.waitForFunction(()=>!document.querySelector('[role=dialog] footer button')?.disabled);
    changeRelease(); // The detail page polls every three seconds.
    await page.getByRole('cell',{name:'Approved',exact:true}).waitFor();
  }
  await dialog.getByText(/批注已保留/).waitFor();
  assert.equal(await confirm.isDisabled(),true);
  assert.equal(await comment.inputValue(),'保留给原候选的意见');
  await dialog.getByText(/步骤 1/).waitFor();
  await dialog.getByText(hashA.slice(0,16),{exact:false}).waitFor();
  assert.deepEqual(writes,[]);
});

test('a 409 retains the draft and requires a fresh release detail decision',async t=>{
  const {page,state,writes,openPage,open}=await fixture(t);
  await openPage();
  state.writeResponse=reply=>{
    state.releases.one=release('one',hashB,2);
    state.writeResponse=null;
    return reply({code:'approval_step_changed',detail:'服务端步骤已变化'},409);
  };
  const {dialog,comment,confirm}=await open('reject');
  await comment.fill('原步骤意见');
  await confirm.click();
  await dialog.getByRole('alert').filter({hasText:'服务端步骤已变化'}).waitFor();
  assert.equal(await comment.inputValue(),'原步骤意见');
  await comment.fill('仍属于原步骤');
  assert.equal(await confirm.isDisabled(),true);
  await button(dialog,'关闭').click();
  await button(dialog,'确认放弃').click();
  await page.getByRole('cell',{name:'Approved',exact:true}).waitFor();
  const next=await open('reject');
  assert.equal(await next.comment.inputValue(),'');
  await next.comment.fill('重新核对第二步');
  await next.confirm.click();
  await next.dialog.waitFor({state:'hidden'});
  assert.deepEqual(writes.map(w=>w.body),[
    {comment:'原步骤意见',expectedStepOrder:1,expectedCandidateHash:hashA},
    {comment:'重新核对第二步',expectedStepOrder:2,expectedCandidateHash:hashB}]);
  assert.notEqual(writes[0].key,writes[1].key);
});

test('switching releases drops the old dialog before an approval can target another release',async t=>{
  const {page,state,writes,openPage,open}=await fixture(t);
  const secondId='aaffffee-0000-4000-8000-000000000002';
  state.releases[secondId]={...release(secondId,hashB,2),rollbackOf:'one'};
  await openPage(secondId.toUpperCase());
  await page.getByRole('link',{name:'原发布'}).click();
  await page.getByText('申请 one',{exact:true}).waitFor();
  const old=await open('approve');
  await page.goBack();
  await page.getByText('申请 '+secondId,{exact:true}).waitFor();
  await old.dialog.waitFor({state:'hidden'});
  const next=await open('approve');
  await next.comment.fill('第二个申请的意见');
  await next.confirm.click();
  await next.dialog.waitFor({state:'hidden'});
  assert.deepEqual(writes.map(({id,body})=>({id,body})),[
    {id:secondId,body:{comment:'第二个申请的意见',expectedStepOrder:2,expectedCandidateHash:hashB}}]);
});

test('an incomplete release detail cannot open either approval action',async t=>{
  const {page,state,writes,openPage}=await fixture(t);
  state.releases.one.candidateHash=null;
  await openPage();
  for(const name of ['批准当前步骤','拒绝'])assert.equal(await button(page,name).isDisabled(),true);
  assert.deepEqual(writes,[]);
});

test('the inbox resolves its candidate from detail and retries the same operation after a transient error',async t=>{
  const {page,state,writes}=await fixture(t);
  state.writeResponse=reply=>{state.writeResponse=null;return reply({detail:'审批服务暂不可用'},503);};
  await page.goto(origin+'/approvals');
  await button(page.getByRole('row').filter({hasText:'申请 one'}),'批准').click();
  const dialog=page.getByRole('dialog');
  await dialog.getByText(hashA.slice(0,16)).waitFor();
  await dialog.getByRole('textbox',{name:/审批意见/}).fill('审批中心复核');
  const confirm=button(dialog,'确认批准');
  await confirm.click();
  await dialog.getByRole('alert').filter({hasText:'审批服务暂不可用'}).waitFor();
  await confirm.click();
  await dialog.waitFor({state:'hidden'});
  assert.equal(writes.length,2);
  assert.deepEqual(writes[0].body,{comment:'审批中心复核',expectedStepOrder:1,expectedCandidateHash:hashA});
  assert.deepEqual(writes[1],writes[0]);
});

test('approval SLA deadline and expired filter use the server assessment',async t=>{
 const {page,state}=await fixture(t);
 state.sla={approvalStartedAt:'2026-11-01T00:00:00Z',approvalDueAt:'2026-11-02T00:00:00Z',isOverdue:true};
 await page.goto(origin+'/approvals?view=AllVisible');
 const row=page.getByRole('row').filter({hasText:'申请 one'});
 await row.getByText('办理时限 24 小时').waitFor();
 await row.getByText('SLA 截止',{exact:false}).waitFor();
 await row.getByText('已过期',{exact:true}).waitFor();
 await page.getByLabel('当前列表状态').selectOption('Expired');
 await page.waitForURL(url=>url.searchParams.get('status')==='Expired');
 await row.waitFor();
 state.sla.isOverdue=false;
 await button(page,'刷新待办').click();
 await row.waitFor({state:'hidden'});
});

test('candidate refreshed before click opens a fresh dialog and sends nothing',async t=>{
 const {page,state,writes,openPage,open}=await fixture(t);
 await openPage();
 state.releases.one={...release('one',hashB),releaseNo:'候选 B'};
 await page.locator('.page-head').getByText('候选 B',{exact:true}).waitFor();
 const {dialog,comment,confirm}=await open('reject');
 await dialog.getByText(hashB.slice(0,16),{exact:false}).waitFor();
 await comment.fill('仅针对新候选');
 await page.waitForFunction(()=>document.querySelector('[role=dialog] footer button:enabled'));
 assert.equal(await confirm.isEnabled(),true);
 assert.equal(await dialog.getByText(/批注已保留/).count(),0);
 assert.deepEqual(writes,[]);
});

test('a later deployment closes an open recovery action and updates last read time',async t=>{
 const {page,state,writes}=await fixture(t);
 state.permissions=['release.read','release.publish','release.rollback','gateway.config.read'];
 const failed={...release('one'),state:'Failed',targetConfigVersion:5,deploymentSequence:6,isCurrentDeployment:true};
 state.releases.one=failed;
 await page.goto(origin+'/releases/one');
 const retry=button(page,'创建恢复重试'),rollback=button(page,'申请历史回滚');
 await retry.waitFor();await rollback.waitFor();
 const marker=page.getByText(/最近读取/).last(),first=await marker.innerText();
 assert.doesNotMatch(first,/最近读取\s*—/);
 await retry.click();await page.getByRole('dialog').waitFor();
 state.releases.one={...failed,isCurrentDeployment:false,releaseNo:'历史发布'};
 await page.locator('.page-head').getByText('历史发布',{exact:true}).waitFor();
 await page.getByRole('dialog').waitFor({state:'hidden'});
 assert.equal(await retry.count(),0);assert.equal(await rollback.count(),0);
 assert.notEqual(await marker.innerText(),first);
 assert.deepEqual(writes,[]);
});

test('a failed refresh suspends recovery until a fresh deployment check, keeping last read time',async t=>{
 const {page,state,writes}=await fixture(t);
 state.permissions=['release.read','release.publish','release.rollback','gateway.config.read'];
 state.releases.one={...release('one'),state:'Failed',targetConfigVersion:5,deploymentSequence:6,isCurrentDeployment:true};
 await page.goto(origin+'/releases/one');
 const retry=button(page,'创建恢复重试'),rollback=button(page,'申请历史回滚');
 await retry.waitFor();await rollback.waitFor();
 const marker=page.getByText(/最近读取/).last(),first=await marker.innerText();
 state.detailStatus=503;
 await retry.waitFor({state:'hidden',timeout:7500});
 assert.equal(await rollback.count(),0);
 assert.equal(await marker.innerText(),first);
 state.detailStatus=0;
 await retry.waitFor({timeout:7500});await rollback.waitFor();
 assert.notEqual(await marker.innerText(),first);
 assert.deepEqual(writes,[]);
});
