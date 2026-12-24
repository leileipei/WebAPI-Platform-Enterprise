import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {verifyPolicyCapabilityGate} from '../../scripts/policies/scenario.mjs';

function capabilityProbe() {
  const calls = [];
  const options = {
    compose: async (command, service) => { calls.push(command + ' ' + service); },
    nodeCall: async (uri, body) => {
      calls.push(uri);
      assert.deepEqual(body, {instanceId:'current', configVersion:5, deploymentSequence:7,
        status:'Ready', supportedSnapshotSchemas:['2.0']});
      return {status:204};
    },
    instanceId:'current', release:{targetConfigVersion:5, deploymentSequence:7},
    environment:async () => ({desiredConfigVersion:5, deploymentSequence:7}),
    publish:async () => {
      calls.push('publish');
      throw Object.assign(Error('unsupported'), {status:409, code:'gateway_schema_unsupported'});
    },
  };
  return {calls, options};
}

test('policy gate reports limited capabilities while the current instance is paused and still registered', async () => {
  const {calls, options} = capabilityProbe();
  await verifyPolicyCapabilityGate(options);
  assert.deepEqual(calls, ['pause gateway-b', '/heartbeat', 'publish', 'unpause gateway-b']);
});

test('a retired heartbeat or unrelated conflict cannot satisfy the policy gate', async () => {
  const {calls, options} = capabilityProbe();
  await assert.rejects(verifyPolicyCapabilityGate({...options, nodeCall:async () => ({status:409})}), assert.AssertionError);
  assert.deepEqual(calls, ['pause gateway-b', 'unpause gateway-b']);
  const conflict = Object.assign(Error('other conflict'), {status:409, code:'baseline_changed'});
  await assert.rejects(verifyPolicyCapabilityGate({...options, publish:async () => {throw conflict;}}), assert.AssertionError);
  assert.equal(calls.at(-1), 'unpause gateway-b');
});

test('a blocked policy publish must preserve both pointers and release the paused gateway', async () => {
  for (const key of ['desiredConfigVersion', 'deploymentSequence']) {
    const {calls, options} = capabilityProbe();
    let reads = 0;
    await assert.rejects(verifyPolicyCapabilityGate({...options, environment:async () => {
      const current = await options.environment();
      if (reads++) current[key]++;
      return current;
    }}), assert.AssertionError);
    assert.equal(calls.at(-1), 'unpause gateway-b');
  }
});

test('the completion CLI rejects a missing result through a symlinked checkout',t=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'linked-vstest-cli-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const link=path.join(temp,'checkout');
  fs.symlinkSync(path.resolve(import.meta.dirname,'../..'),link,'dir');
  const result=spawnSync(process.execPath,[path.join(link,'scripts/contracts/check-completion.mjs'),path.join(temp,'missing'),'this-run'],{encoding:'utf8'});
  assert.equal(result.status,3,result.stderr);
  assert.match(result.stderr,/completion/i);
});

test('a completion without a run owner cannot be verified by omitting the expected owner',t=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'unbound-vstest-cli-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const file=path.join(temp,'completion.json');
  fs.writeFileSync(file,JSON.stringify({completed:true,passed:1,executed:1,skipped:0,failed:0}));
  const result=spawnSync(process.execPath,[path.resolve(import.meta.dirname,'../../scripts/contracts/check-completion.mjs'),file]);
  assert.equal(result.status,3);
});

function fixture(t, {mode='domain', wrapper='policies', fault='', productExit=0} = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'policy-test-cli-')));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  fs.cpSync(new URL('../../scripts/', import.meta.url), path.join(root,'scripts'), {recursive:true});
  const bin = path.join(root,'bin');
  fs.mkdirSync(bin);
  const log = path.join(bin,'calls.jsonl');
  const preload = path.join(bin,'after-write.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs'), promises = require('node:fs/promises'), path = require('node:path');
    for (const [api, key] of [[fs,'writeFileSync'],[promises,'writeFile']]) {
      const original = api[key];
      function fail(file) {
        if (path.basename(String(file)) === 'postgres-password') throw Error('private-fixture-write-failed');
      }
      api[key] = key === 'writeFileSync' ? function(file,...args) {
        const result=original.call(api,file,...args); fail(file); return result;
      } : async function(file,...args) {
        const result=await original.call(api,file,...args); fail(file); return result;
      };
    }
  `);
  fs.writeFileSync(path.join(bin,'docker'), `#!${process.execPath}
import fs from 'node:fs';import path from 'node:path';
const a=process.argv.slice(2),dir=process.env.WEBAPI_POLICY_TEST_DIRECTORY,project=process.env.WEBAPI_POLICY_TEST_PROJECT,owner=process.env.WEBAPI_POLICY_TEST_OWNER;
const fault=process.env.POLICY_FIXTURE_FAULT,bin=process.env.POLICY_FIXTURE_BIN;
const state=name=>path.join(bin,name),secret=path.join(dir,'postgres-password');
const present=()=>fs.existsSync(state('started'))&&!fs.existsSync(state('down'));
fs.appendFileSync(state('calls.jsonl'),JSON.stringify({args:a,dir,project,owner,secretMode:fs.existsSync(secret)?fs.lstatSync(secret).mode&511:null})+'\\n');
if(a[0]==='volume'&&a[1]==='inspect'&&!a.includes('--format')){
  if(fault==='seed-inspect'){console.error('Docker daemon unavailable');process.exit(25);}
  if(fault==='seed-missing'){console.error('Error: No such volume: local-cache');process.exit(1);}
  process.exit(0);
}
if(a.includes('up')){fs.writeFileSync(state('started'),'');process.exit(fault==='up'?9:0);}
if(a.includes('run')) {
  const mount=a.find(s=>s.endsWith(':/contract-completion.json'));
  if(mount && fault!=='missing-completion') {
    const file=mount.slice(0,-':/contract-completion.json'.length);
    const passed=fault==='zero-matches'?0:1;
    fs.writeFileSync(file,JSON.stringify({owner,completed:true,executed:passed,passed,failed:0,skipped:0}));
  }
  if(fault==='signal'){
    process.once('SIGTERM',()=>{fs.writeFileSync(state('child-stopped'),'');process.exit(0);});
    process.kill(process.ppid,'SIGTERM'); setTimeout(()=>process.exit(0),750);
  }else process.exit(Number(process.env.POLICY_FIXTURE_PRODUCT_EXIT));
} else if(a.includes('ps')||['volume','network'].includes(a[0])&&a[1]==='ls'){
  if(fault==='inventory')process.exit(25);
  if(present())console.log(a.includes('ps')?'container':a[0]==='volume'?project+'_pg-test':project+'_default');
} else if(a.includes('inspect')){
  if(fault==='inspect')process.exit(24);
  const foreign=fault==='foreign'||fault==='foreign-volume'&&a[0]==='volume'||fault==='foreign-network'&&a[0]==='network';
  console.log(JSON.stringify({'com.docker.compose.project':project,'com.webapi.policies.owner':foreign?'another-owner':owner}));
} else if(a.includes('down')){
  if(fault==='down')process.exit(26);
  if(fault==='secret-stuck'){fs.unlinkSync(secret);fs.mkdirSync(secret);}
  if(fault==='replaced'){
    fs.renameSync(dir,dir+'-original');fs.mkdirSync(dir,{mode:0o700});fs.writeFileSync(secret,'foreign sentinel');
  }
  fs.writeFileSync(state('down'),'');
}
`, {mode:0o700});
  const env = {...process.env, PATH:bin+path.delimiter+process.env.PATH, WEBAPI_NODE:process.execPath,
    COMPOSE_PROJECT_NAME:'webapi-enterprise-local', POLICY_FIXTURE_BIN:bin, POLICY_FIXTURE_FAULT:fault, POLICY_FIXTURE_PRODUCT_EXIT:String(productExit)};
  if(fault==='setup') env.NODE_OPTIONS='--require='+preload;
  const result=spawnSync('bash',['scripts/check-'+wrapper+'.sh',mode,'--filter','FullyQualifiedName~PolicyConfigurationTests'],
    {cwd:root,env,encoding:'utf8',timeout:12000});
  assert.ifError(result.error);
  const rows=fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse):[];
  const receipt=(result.stdout||'').split('\n').filter(line=>line.startsWith('{"kind":"policy-test-cleanup"')).map(JSON.parse).at(-1);
  const runtime=path.join(root,'.runtime');
  const directory=rows[0]?.dir || (receipt?.project && path.join(runtime,receipt.project)) ||
    (fs.existsSync(runtime) && path.join(runtime,fs.readdirSync(runtime)[0]||''));
  return {root,result,rows,receipt,directory,secret:directory && path.join(directory,'postgres-password'),state:name=>path.join(bin,name)};
}

test('policy domain runner isolates its project and measures credentials and Docker after success', t => {
  const f=fixture(t);assert.equal(f.result.status,0,f.result.stderr);
  for(const row of f.rows.filter(r=>r.args.includes('up')||r.args.includes('run')||r.args.includes('down'))){
    assert.match(row.project,/^webapi-policies-test-/);assert.equal(row.args[row.args.indexOf('-p')+1],row.project);
    assert.equal(row.secretMode,0o600);
  }
  assert.ok(f.rows.some(r=>r.args.includes('FullyQualifiedName~PolicyConfigurationTests')));
  assert.ok(f.rows.some(r=>r.args.includes('down')));
  assert.equal(fs.existsSync(f.secret),false);
  assert.equal(f.receipt?.secretsRemaining,0);
  assert.equal(f.receipt.containersRemaining,0);assert.equal(f.receipt.volumesRemaining,0);
  assert.equal(f.receipt.networksRemaining,0);
  assert.ok(f.rows.find(r=>r.args.includes('run')).args.some(a=>a.includes('/nuget-seed/')));
});

for (const wrapper of ['policies','settings']) {
  for (const fault of ['zero-matches','missing-completion']) {
    test(wrapper+' rejects '+fault+' even when the SDK exits zero',t=>{
      const f=fixture(t,{wrapper,fault});
      assert.equal(f.result.status,3,f.result.stderr);
      assert.match(f.result.stderr,/completion/i);
      assert.equal(f.receipt?.secretsRemaining,0);
      assert.equal(fs.existsSync(f.directory),false);
    });
  }
}

test('the optional absent cache uses direct restore and preserves a product failure',t=>{
  const f=fixture(t,{fault:'seed-missing',productExit:7});
  assert.equal(f.result.status,7);
  assert.ok(!f.rows.find(r=>r.args.includes('run')).args.some(a=>a.includes('/nuget-seed/')));
  assert.equal(fs.existsSync(f.secret),false);
  assert.equal(f.receipt.secretsRemaining,0);
});

test('a Docker seed inspection error before Compose starts still revokes its credential',t=>{
  const f=fixture(t,{fault:'seed-inspect'});
  assert.notEqual(f.result.status,0);
  assert.equal(f.rows.some(r=>r.args.includes('up')),false);
  assert.equal(fs.existsSync(f.secret),false);
  assert.equal(f.receipt.secretsRemaining,0);
  assert.equal(f.receipt.containersRemaining,null);
});

test('a partial Compose startup preserves its failure and measures Docker and credentials after down',t=>{
  const f=fixture(t,{fault:'up'});
  assert.equal(f.result.status,9);
  assert.equal(f.rows.some(r=>r.args.includes('run')),false);
  assert.ok(f.rows.some(r=>r.args.includes('down')));
  assert.equal(fs.existsSync(f.secret),false);
  assert.equal(f.receipt.secretsRemaining,0);
  assert.equal(f.receipt.containersRemaining,0);
});

for(const fault of ['foreign','foreign-volume','foreign-network','inspect','inventory','down']){
  test('policy runner records '+fault+' failure and still unlinks only its own credential', t=>{
    const f=fixture(t,{fault});
    assert.notEqual(f.result.status,0);
    assert.equal(fs.existsSync(f.secret),false);
    assert.equal(f.rows.some(r=>r.args.includes('down')),fault==='down');
    assert.equal(f.receipt?.failed,true);
    assert.equal(f.receipt.secretsRemaining,0);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.directory,'cleanup.json'),'utf8')),f.receipt);
    if(fault==='inventory')assert.equal(f.receipt.containersRemaining,null);
    if(fault==='down')assert.equal(f.receipt.containersRemaining,1);
    if(fault.startsWith('foreign'))assert.match(f.result.stderr,/ownership/i);
  });
}

test('failed settings gateway tests preserve their exit code even when Docker down also fails',t=>{
  const f=fixture(t,{wrapper:'settings',mode:'gateway',productExit:7,fault:'down'});
  assert.equal(f.result.status,7);
  assert.ok(f.rows.some(r=>r.args.includes('-p:RestoreLockedMode=true')));
  assert.equal(fs.existsSync(f.secret),false);
  assert.equal(f.receipt?.failed,true);
});

test('credential initialization failure runs file cleanup before Compose exists',t=>{
  const f=fixture(t,{fault:'setup'});
  assert.notEqual(f.result.status,0);
  assert.equal(f.rows.length,0);
  assert.equal(fs.existsSync(f.secret),false);
  assert.equal(f.receipt?.secretsRemaining,0);
  assert.equal(f.receipt.containersRemaining,null);
});

test('domain runner reports an unremovable credential entry from the actual directory',t=>{
  const f=fixture(t,{fault:'secret-stuck'});
  assert.notEqual(f.result.status,0);
  assert.equal(fs.lstatSync(f.secret).isDirectory(),true);
  assert.equal(f.receipt?.secretsRemaining,1);
  assert.equal(f.receipt.failed,true);
});

test('domain runner never unlinks a replacement project and reports an unknown named count',t=>{
  const f=fixture(t,{fault:'replaced'});
  assert.notEqual(f.result.status,0);
  assert.equal(fs.readFileSync(f.secret,'utf8'),'foreign sentinel');
  assert.equal(fs.existsSync(path.join(f.directory+'-original','postgres-password')),false);
  assert.equal(f.receipt?.secretsRemaining,null);
  assert.equal(f.receipt.failed,true);
});

test('a real SIGTERM closes the active Docker child and exits 143 after measured cleanup',t=>{
  const f=fixture(t,{mode:'integration',fault:'signal'});
  assert.equal(f.result.status,143);
  assert.equal(fs.existsSync(f.state('child-stopped')),true);
  assert.equal(fs.existsSync(f.secret),false);
  assert.equal(f.receipt?.secretsRemaining,0);
});

test('unsupported mode does not invoke Docker',t=>{
  const f=fixture(t,{mode:'not-a-mode'});assert.equal(f.result.status,2);assert.equal(f.rows.length,0);
});

test('shared burst counts all 20 responses, fails on storage errors and rejects extra grants', async () => {
  const {verifySharedBurst} = await import('../../scripts/policies/scenario.mjs');
  const burst = Array.from({length:20}, (_,i) => i < 3 ? {status:200} : {status:429,retryAfter:'60'});
  assert.deepEqual(verifySharedBurst(burst), {accepted:3,rejected:17});
  assert.throws(() => verifySharedBurst(burst.slice(1)));
  assert.throws(() => verifySharedBurst(burst.with(4,{status:503,body:{secret:'hidden'}})),
    e => e.message.includes('503') && !e.message.includes('hidden'));
  assert.throws(() => verifySharedBurst(burst.with(4,{status:200})));
  assert.throws(() => verifySharedBurst(burst.with(4,{status:429})));
});
