import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,copyFile,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

async function run(t,files){
 const root=await mkdtemp(join(tmpdir(),'console-report-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const reports=join(root,'reports'),dist=join(root,'console/dist');
 for(const folder of ['scripts','console/tests','console/dist/assets'])await mkdir(join(root,folder),{recursive:true});
 await copyFile(new URL('../../scripts/check-console-browser.mjs',import.meta.url),join(root,'scripts/check-console-browser.mjs'));
 await writeFile(join(dist,'index.html'),'<main></main>');
 for(const [index,text] of files.entries())await writeFile(join(root,'console/tests',index+'.browser.mjs'),text);
 const env={...process.env,WEBAPI_BROWSER_RESULTS:reports,WEBAPI_CONSOLE_DIST:dist,WEBAPI_PLAYWRIGHT_PACKAGE:'unused',WEBAPI_CHROMIUM_EXECUTABLE:'unused'};
 delete env.NODE_TEST_CONTEXT;
 const child=spawnSync(process.execPath,['scripts/check-console-browser.mjs'],{cwd:root,env,encoding:'utf8',timeout:15000});
 assert.ifError(child.error);
 const rows=JSON.parse(await readFile(join(reports,'browser-suites.json'),'utf8'));
 return {status:child.status,stdout:child.stdout,counts:rows.map(row=>row.passed)};
}

test('browser runner keeps completed cases in a failing suite and still fails the job',async t=>{
 const result=await run(t,[
  "import {test} from 'node:test';test('first',()=>{});",
  "import {test} from 'node:test';test('a',()=>{});test('b',()=>{});test('fails',()=>{throw Error('controlled failure')});"
 ]);
 assert.equal(result.status,1);
 assert.deepEqual(result.counts,[1,2]);
 assert.match(result.stdout,/2 browser suites, 3 passed/);
});

test('skips and invalid summaries fail without inflating completed counts',async t=>{
 const result=await run(t,[
  "import {test} from 'node:test';test('pass',()=>{});test.skip('later',()=>{});",
  "console.log(JSON.stringify({passed:2,results:[{}]}));",
  "console.log(JSON.stringify({passed:1,results:[{}]}));process.exitCode=1;"
 ]);
 assert.equal(result.status,1);
 assert.deepEqual(result.counts,[1,0,1]);
});
