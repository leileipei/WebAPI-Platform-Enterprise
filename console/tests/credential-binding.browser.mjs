// Product browser with controlled API responses; records the actual credential creation body.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import {organizationPermissions} from './identity-fixture.mjs';
const base=new URL(process.argv[2]),output=process.argv[3];
if(base.protocol!=='http:'||base.hostname!=='127.0.0.1'||!process.env.WEBAPI_PLAYWRIGHT_PACKAGE||!process.env.WEBAPI_CHROMIUM_EXECUTABLE)
 throw Error('Explicit loopback preview and installed browser paths are required');
if(output)await fs.mkdir(output,{recursive:true});
const {chromium}=createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const browser=await chromium.launch({headless:true,executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE});
const id=n=>'10000000-0000-0000-0000-'+String(n).padStart(12,'0'),organizationId=id(1),projectId=id(2),applicationId=id(3),environmentId=id(4),otherEnvironmentId=id(5),oldId=id(6),newId=id(7);
const coverage={state:'Unknown',coverageStart:null,completeThrough:null,freshness:null,missingNodes:[],gaps:[],reason:'BrowserFixture'};
const results=[];
try{
 for(const scenario of ['global-default','explicit-environment','existing-environment-binding']){
  const context=await browser.newContext({viewport:{width:1440,height:1050}}),page=await context.newPage();
  try{
   const errors=[],requests=[],old={id:oldId,applicationId,accessKey:'synthetic-old1234',status:'Active',bindingMode:scenario==='existing-environment-binding'?'EnvironmentBound':'LegacyGlobal',environmentId:scenario==='existing-environment-binding'?otherEnvironmentId:null,validFrom:'2026-01-01T00:00:00Z',expiresAt:'2027-12-31T00:00:00Z',revision:1};let created;
   page.on('pageerror',error=>errors.push(error.message));
   await page.route('**/api/v1/**',async route=>{
    const req=route.request(),url=new URL(req.url()),endpoint=url.pathname.slice('/api/v1'.length);
    const reply=(body,status=200)=>route.fulfill({status,contentType:'application/json',headers:{'Cache-Control':'no-store'},body:JSON.stringify(body)});
    if(endpoint==='/auth/me')return reply({id:id(9),username:'binding-review',displayName:'轮换绑定验证',authSource:'local',...organizationPermissions(organizationId,['app.read','credential.manage','release.read','release.create']),scopes:[{scope:{organizationId,projectId},accessMode:'read_write'}]});
    if(endpoint==='/auth/csrf')return reply({token:'synthetic-csrf'});
    if(endpoint==='/scope-tree')return reply({organizations:[{id:organizationId,name:'测试组织',status:'Active'}],projects:[{id:projectId,organizationId,name:'测试项目',status:'Active'}],environments:[{id:environmentId,projectId,name:'测试环境',code:'TEST',status:'Active'},{id:otherEnvironmentId,projectId,name:'独立环境',code:'OTHER',status:'Active'}]});
    if(endpoint===`/applications/${applicationId}`)return reply({application:{id:applicationId,organizationId,projectId,name:'普通轮换绑定',code:'BINDING',owner:'验证人员',status:'Active',revision:1},credentials:[old,...(created?[created]:[])],permissions:[],runningConfigVersions:{}});
    if(endpoint===`/applications/${applicationId}/formal-rotation-eligibility`)return reply({credentialIds:[],governedEnvironmentIds:[]});
    if(endpoint===`/applications/${applicationId}/credential-usage`)return reply({window:{from:url.searchParams.get('from'),to:url.searchParams.get('to')},visibleEnvironmentIds:[environmentId,otherEnvironmentId],page:{items:[old,...(created?[created]:[])].map(k=>({credentialId:k.id,count:null,coverage,lastObservedAt:null,visibleLastUsedAt:null})),total:created?2:1,page:1,pageSize:50},coverage});
    if(endpoint===`/environments/${environmentId}/releases`||endpoint===`/environments/${otherEnvironmentId}/releases`)return reply({items:[],total:0,page:1,pageSize:50});
    if(endpoint===`/applications/${applicationId}/credentials`&&req.method()==='POST'){
     const body=req.postDataJSON();requests.push(body);created={id:newId,applicationId,accessKey:'synthetic-new5678',status:'Active',bindingMode:body.environmentId?'EnvironmentBound':'LegacyGlobal',environmentId:body.environmentId??null,...body,revision:1};return reply({credential:created,secret:'synthetic-secret',apiKey:'synthetic-new5678.synthetic-secret',secretUnavailable:false});
    }
    errors.push(`Unexpected API: ${req.method()} ${endpoint}`);return reply({code:'unexpected_test_request'},500);
   });
   await page.goto(new URL(`/applications/${applicationId}?rotationOld=${oldId}&rotationEnvironment=${environmentId}`,base).href);
   const wizard=page.getByRole('region',{name:'凭证轮换向导'});await wizard.waitFor({state:'visible'});
   assert.equal(await wizard.getByLabel('轮换目标环境').inputValue(),environmentId);
   await wizard.getByRole('button',{name:'创建新的重叠凭证',exact:true}).click();
   const editor=page.getByRole('dialog',{name:'创建凭证',exact:true}),binding=editor.getByLabel('凭证使用范围');
   const expectedDefault=scenario==='existing-environment-binding'?otherEnvironmentId:'global';assert.equal(await binding.inputValue(),expectedDefault);
   if(scenario==='explicit-environment')await binding.selectOption(environmentId);
   if(output)await page.screenshot({path:path.join(output,scenario+'.png'),fullPage:true});
   await editor.getByRole('button',{name:'保存',exact:true}).click();
   const receipt=page.getByRole('dialog',{name:'一次性凭证',exact:true});await receipt.waitFor({state:'visible'});assert.equal(requests.length,1);
   if(scenario==='global-default')assert.equal(Object.hasOwn(requests[0],'environmentId'),false);
   else assert.equal(requests[0].environmentId,scenario==='explicit-environment'?environmentId:otherEnvironmentId);
   await receipt.getByRole('button',{name:'我已保存，关闭'}).click();assert.deepEqual(errors,[]);
   results.push({scenario,defaultBinding:expectedDefault,createdBinding:created.bindingMode,request:requests[0],passed:true});
  }finally{await context.close();}
 }
 const result={kind:'product-browser-with-controlled-api',passed:results.length,results};if(output)await fs.writeFile(path.join(output,'results.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result,null,2));
}finally{await browser.close();}
