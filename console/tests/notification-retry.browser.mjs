import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {organizationPermissions} from './identity-fixture.mjs';

const {chromium}=createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const dist=process.env.WEBAPI_CONSOLE_DIST;
const eventId='a1010000-0000-4000-8000-000000000001';
let browser;
before(async()=>{browser=await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE});});
after(async()=>{await browser?.close();});

for(const resultStatus of [200,412])test('notification retry settles after switching attempts with HTTP '+resultStatus,async t=>{
 const page=await browser.newPage();
 page.setDefaultTimeout(5000);
 let finish;
 const delayed=new Promise(resolve=>{finish=resolve;});
 t.after(async()=>{finish();await page.close();});
 const errors=[],writes=[];
 page.on('pageerror',e=>errors.push(e.message));
 const scope={organizationId:'org',projectId:'project',environmentId:'env'};
 const event={id:eventId,scope,status:'Open',severity:'Warning',ruleSummary:'投递测试',message:'隔离事件',revision:1,transitions:[],startedAt:new Date().toISOString(),evaluationState:'Known'};
 const rows=['first','second'].map(id=>({id,channel:'Email',maskedTarget:id+'@***',kind:'Alert',eventId,revision:1,status:'RetryScheduled',canRetry:true,attemptCount:1,maxAttempts:5,expiresAt:'2099-01-01T00:00:00Z'}));
 const list=(items,total=items.length,page=1)=>({items,total,page,pageSize:20});
 await page.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url()),path=url.pathname;
  if(path.startsWith('/assets/'))return route.fulfill({path:join(dist,path.slice(1))});
  if(!path.startsWith('/api/v1/'))return route.fulfill({path:join(dist,'index.html')});
  const endpoint=path.slice(7),reply=(json,status=200)=>route.fulfill({json,status});
  if(endpoint==='/auth/me')return reply({id:'operator',username:'operator',displayName:'通知操作员',...organizationPermissions('org',['alert.read','alert.operate']),scopes:[{scope:{organizationId:'org'},accessMode:'read_write'}]});
  if(endpoint==='/auth/csrf')return reply({token:'fixture'});
  if(endpoint==='/scope-tree')return reply({organizations:[{id:'org',name:'组织'}],projects:[{id:'project',organizationId:'org',name:'项目'}],environments:[{id:'env',projectId:'project',name:'环境'}]});
  if(endpoint==='/observability/alerts')return reply(list([event]));
  if(endpoint==='/observability/alerts/'+eventId)return reply(event);
  if(endpoint==='/alerts/'+eventId+'/notifications')return reply(list(rows));
  if(endpoint.endsWith('/attempts'))return reply(list([],25,Number(url.searchParams.get('page'))));
  if(endpoint.endsWith('/retry')){
   const id=endpoint.split('/')[2];writes.push(id);
   if(id==='first'){
    await delayed;
    if(resultStatus!==200)return reply({detail:'修订已更新'},resultStatus);
   }
   const row=rows.find(item=>item.id===id);row.revision++;
   return reply(row);
  }
  throw Error('Unexpected request '+endpoint);
 });
 await page.goto('http://127.0.0.1/observability/alerts');
 await page.getByRole('button',{name:'投递测试',exact:true}).click();
 const panel=page.getByRole('region',{name:'外部通知投递记录'});
 const first=panel.getByRole('row',{name:/first@/}),second=panel.getByRole('row',{name:/second@/});
 await first.getByRole('button',{name:'重试原任务'}).click();
 await second.getByRole('button',{name:'查看尝试'}).click();
 await panel.getByRole('button',{name:'下一页尝试'}).click();
 assert.equal(await second.getByRole('button',{name:'重试原任务'}).isDisabled(),true);
 finish();
 await page.waitForFunction(()=>[...document.querySelectorAll('tr')].some(row=>row.textContent.includes('second@')&&[...row.querySelectorAll('button')].some(button=>button.textContent==='重试原任务'&&!button.disabled)));
 await Promise.all([
  page.waitForResponse(response=>response.url().endsWith('/notification-deliveries/second/retry')),
  second.getByRole('button',{name:'重试原任务'}).click()
 ]);
 assert.deepEqual(writes,['first','second']);
 assert.ok((await panel.locator('.notification-attempts h4').innerText()).includes('second@'));
 assert.deepEqual(errors,[]);
});
