import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {assertFixtureBinding, assertServedIdentity, claimEvidenceDirectory} from './project-counts-guards.mjs';

const [directoryArg, outputArg] = process.argv.slice(2);
const directory = path.resolve(directoryArg), output = path.resolve(outputArg);
const read = async file => JSON.parse(await fs.readFile(path.join(directory, file), 'utf8'));
const fixture = await read('fixture.json'), info = await read('context.json'), credentials = await read('browser-private.json');
assert.equal(fixture.scenario, 'node-operations');
const base = new URL(fixture.url);
assertFixtureBinding(base.href, directory, fixture, credentials, info);
const identity = await fetch(new URL('/acceptance-identity.json', base), {redirect:'error'});
assert.equal(identity.status, 200);
assertServedIdentity(fixture, await identity.json());
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
for (const [name, checksum] of Object.entries(fixture.staticFiles)) {
  const res = await fetch(new URL('/' + name, base), {redirect:'error'});
  assert.equal(res.status, 200);
  assert.equal(hash(Buffer.from(await res.arrayBuffer())), checksum);
}
await claimEvidenceDirectory(output);
const {chromium} = createRequire(process.env.WEBAPI_PLAYWRIGHT_PACKAGE)('playwright');
const browser = await chromium.launch({executablePath:process.env.WEBAPI_CHROMIUM_EXECUTABLE});
const viewport = {width:1440, height:960}, screenshots = {}, data = {}, errors = [];
const [id, peer] = info.nodeIds;
const list = '/api/v1/environments/' + info.environmentId + '/gateway-nodes', node = '/api/v1/gateway-nodes/' + id;
let stage = 'login';
async function login(name) {
  const account = credentials.accounts.find(a => a.name === name);
  const ctx = await browser.newContext({viewport, locale:'zh-CN', timezoneId:'Asia/Shanghai', baseURL:base.origin});
  await ctx.route('**/*', r => new URL(r.request().url()).origin === base.origin ? r.continue() : r.abort());
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', e => errors.push(e.name));
  await page.goto('/nodes');
  await page.getByRole('textbox', {name:'用户名',exact:true}).fill(account.username);
  await page.getByLabel('密码', {exact:true}).fill(account.password);
  const auth = page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/auth/login' && r.request().method() === 'POST');
  await page.getByRole('button', {name:'登录', exact:true}).click();
  assert.equal((await auth).status(),200);
  await page.getByRole('link',{name:'查看详情'}).first().waitFor();
  return {ctx,page};
}
async function get(ctx, url) {
  const res = await ctx.request.get(url);
  assert.equal(res.status(),200,url);
  return res.json();
}
async function command(name) {
  await fs.writeFile(path.join(directory,'commands',name),'1\n',{flag:'wx', mode:0o600});
  const until = Date.now()+45000;
  while (Date.now()<until) {
    try { const r = await read(name+'.json'); assert.equal(r.owner,fixture.owner); return r.result; }
    catch (error) { if (error.code!=='ENOENT') throw error; await delay(250); }
  }
  throw Error('Fixture did not complete '+name);
}
async function shot(page,name) {
  screenshots[name+'.png'] = hash(await page.screenshot({path:path.join(output,name+'.png'),animations:'disabled'}));
}
function nodeRow(page,name) {
  return page.getByRole('row').filter({has:page.getByRole('cell',{name,exact:true})});
}
async function cells(row) {return row.getByRole('cell').allTextContents();}
async function changeEnabled(page,enabled) {
  await page.getByRole('button',{name:'编辑身份状态'}).click();
  const dialog=page.getByRole('dialog',{name:'节点身份状态'});
  await dialog.getByRole('checkbox').setChecked(enabled);
  const put=page.waitForResponse(r=>new URL(r.url()).pathname===node+'/enabled' && r.request().method()==='PUT');
  await dialog.getByRole('button',{name:'保存',exact:true}).click();
  const response=await put;
  assert.equal(response.status(),200);
  assert.equal((await response.json()).enabled,enabled);
  await dialog.waitFor({state:'hidden'});
}
try {
  const {ctx,page}=await login('writer');
  const initial=await get(ctx,list);
  assert.equal(initial.total,2);
  assert.deepEqual(initial.items.map(n=>n.id),[id,peer]);
  const row=nodeRow(page,'gateway-0'), other=nodeRow(page,'gateway-1');
  const initialCells=await cells(row);
  assert.equal(initialCells[1],initial.items[0].appVersion);
  assert.deepEqual(initialCells.slice(5,8),['v1 / seq 1','v1 / seq 1','是']);
  assert.ok(Number.isFinite(Date.parse(initialCells[8])));
  const headers=await page.getByRole('columnheader').allTextContents();
  assert.ok(headers.includes('最后心跳') && headers.includes('与目标一致'));
  const listButtons=await row.getByRole('button').allTextContents();
  const listLinks=await row.getByRole('link').allTextContents();
  await shot(page,'nodes-online');
  data.initial={headers,initialCells,listButtons,listLinks,appVersions:initial.items.map(n=>n.appVersion)};

  stage='lag';
  const lag=await command('lag');
  const refresh=page.waitForResponse(r=>new URL(r.url()).pathname===list);
  await page.getByRole('button',{name:'刷新',exact:true}).click();
  assert.equal((await refresh).status(),200);
  await row.getByRole('cell',{name:'否',exact:true}).waitFor();
  assert.deepEqual((await cells(row)).slice(5,8),['v1 / seq 1','v2 / seq 2','否']);
  assert.deepEqual((await cells(other)).slice(5,8),['v2 / seq 2','v2 / seq 2','是']);
  await shot(page,'config-lag');
  await row.getByRole('link',{name:'查看详情'}).click();
  await page.waitForURL(new URL('/nodes/'+id,base).href);
  await page.locator('.card pre').waitFor();
  const sample=JSON.parse(await page.locator('.card pre').innerText());
  assert.equal(sample.id,id);
  assert.equal(sample.currentConfigVersion,1);assert.equal(sample.desiredConfigVersion,2);
  assert.equal(sample.diagnostics.lastKnownGoodVersion,lag.diskVersion);
  assert.equal(lag.diskVersion,1);assert.equal(lag.activeVersion,1);
  assert.ok(sample.diagnostics.cpuPercent>=0 && sample.diagnostics.cpuPercent<=100 && sample.diagnostics.workingSetBytes>0);
  const metrics=await page.locator('dl dt').allTextContents();
  assert.ok(metrics.includes('CPU 使用率')&&metrics.includes('驻留内存'));
  assert.equal(await page.locator('dl dd').nth(2).innerText(),'v1');
  await shot(page,'node-detail');
  data.lag={config:sample.currentConfigVersion,target:sample.desiredConfigVersion,lkg:sample.diagnostics.lastKnownGoodVersion,
    diskVersion:lag.diskVersion,peerCurrent:2,refreshHttpStatus:200,metrics,cpuPercent:sample.diagnostics.cpuPercent,workingSetBytes:sample.diagnostics.workingSetBytes};

  stage='diagnostic-archive';
  const [download]=await Promise.all([page.waitForEvent('download'),page.getByRole('link',{name:'下载诊断包'}).click()]);
  assert.equal(download.suggestedFilename(),'gateway-'+id+'-diagnostics.zip');
  const downloaded=await download.path();
  const archive=JSON.parse(execFileSync('python3',['-c',
    'import json,zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); n=json.loads(z.read("node.json")); e=json.loads(z.read("events.json")); print(json.dumps(dict(files=sorted(z.namelist()),nodeId=n["id"],current=n["currentConfigVersion"],diagnostics=sorted(n["diagnostics"]),events=sorted(set(r["eventType"] for r in e)),good=z.testzip() is None)))',downloaded],{encoding:'utf8'}));
  assert.deepEqual(archive.files,['events.json','node.json']);assert.ok(archive.good);
  assert.equal(archive.nodeId,id);assert.equal(archive.current,1);assert.ok(archive.events.includes('registered'));
  data.archive={...archive,sha256:hash(await fs.readFile(downloaded))};await download.delete();

  stage='reader';
  const reader=await login('reader');
  await nodeRow(reader.page,'gateway-0').getByRole('link',{name:'查看详情'}).click();
  await reader.page.getByRole('link',{name:'下载诊断包'}).waitFor();
  assert.equal(await reader.page.getByRole('button',{name:'编辑身份状态'}).isDisabled(),true);
  assert.equal(await reader.page.getByRole('button',{name:'重试当前配置'}).isDisabled(),true);
  const readerList=await reader.ctx.request.get(list), readerDetail=await reader.ctx.request.get(node);
  const readerZip=await reader.ctx.request.get(node+'/diagnostics');
  assert.deepEqual([readerList.status(),readerDetail.status(),readerZip.status()],[200,200,200]);
  data.reader={list:readerList.status(),detail:readerDetail.status(),diagnostics:readerZip.status(),retryDisabled:true,editDisabled:true,
    criterion:'gateway.read 可读授权环境详情与诊断，写操作继续要求 gateway.operate 及写范围。'};
  await reader.ctx.close();

  stage='retry';
  const queued=page.waitForResponse(r=>new URL(r.url()).pathname===node+'/retry'&&r.request().method()==='POST');
  await page.getByRole('button',{name:'重试当前配置'}).click();
  const queuedResponse=await queued;assert.equal(queuedResponse.status(),202);
  const operation=await queuedResponse.json();assert.equal(operation.nodeId,id);
  const applied=await command('retry');
  await page.getByText('配置已应用并确认',{exact:true}).waitFor();
  const receipt=await get(ctx,node+'/operations/'+operation.id);
  assert.equal(receipt.outcome,'applied');assert.equal(receipt.state,'Completed');
  assert.equal(applied.diskVersion,2);assert.equal(applied.activeVersion,2);
  data.retry={nodeId:id,operationId:operation.id,queued:202,state:receipt.state,outcome:receipt.outcome,diskVersion:applied.diskVersion};
  await shot(page,'reload-completed');

  stage='identity';
  await changeEnabled(page,false);
  const identityState=await command('identity');
  assert.equal(identityState.enabled,false);assert.equal(identityState.proxyStillRunning,true);
  await changeEnabled(page,true);
  data.identity={...identityState,reenabled:(await get(ctx,node)).enabled};
  stage='reload-failure';
  const failure=await command('failure');
  assert.equal(failure.errorCode,'lkg_write_denied');assert.equal(failure.observation.diskVersion,2);
  await page.getByRole('cell',{name:'apply_failed',exact:true}).first().waitFor();
  const events=await get(ctx,node+'/events');
  const problem=events.items.find(v=>v.eventType==='apply_failed');
  assert.ok(problem.detail.includes('lkg_write_denied'));
  data.failure={code:failure.errorCode,retainedDiskVersion:failure.observation.diskVersion,desired:failure.observation.node.desiredConfigVersion,
    event:problem.eventType,displayedEvent:true,events:[...new Set(events.items.map(v=>v.eventType))]};
  await page.getByRole('cell',{name:'apply_failed',exact:true}).first().scrollIntoViewIfNeeded();
  await shot(page,'reload-failure');

  stage='disconnected';
  const stopped=await command('disconnect');
  await page.goto('/nodes');
  await row.getByRole('cell',{name:'Offline',exact:true}).waitFor({timeout:148000});
  const final=await get(ctx,list);const down=final.items.find(n=>n.id===id);
  assert.equal(down.offline,true);assert.equal(final.items.find(n=>n.id===peer).offline,false);
  await shot(page,'offline');
  await row.getByRole('link',{name:'查看详情'}).click();
  await page.locator('.card pre').waitFor();
  assert.equal(JSON.parse(await page.locator('.card pre').innerText()).offline,true);
  assert.equal(await page.getByRole('button',{name:'重试当前配置'}).isDisabled(),true);
  data.disconnected={lastHeartbeatAt:stopped.lastHeartbeatAt,observedAt:new Date().toISOString(),
    currentOffline:down.offline,peerOffline:false,detailOffline:true,retryDisabled:true};
  assert.deepEqual(errors,[]);
  await fs.writeFile(path.join(output,'observations.json'),JSON.stringify({owner:fixture.owner,productRevision:fixture.productRevision,
    verifiedAt:new Date().toISOString(),sourceManifestSha256:fixture.sourceManifestSha256,servedFiles:fixture.staticFiles,
    sessionSource:fixture.toolFiles,viewport,browserVersion:browser.version(),pageErrors:errors,data,screenshots},null,2)+'\n',{flag:'wx'});
  console.log('Verified two real gateway instances, disk LKG, browser operations and disconnect.');
} catch(error) {console.error('Node acceptance stopped at',stage);throw error;}
finally {await browser.close();}
