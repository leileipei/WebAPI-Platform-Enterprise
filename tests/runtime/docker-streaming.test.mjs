import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {docker} from '../../scripts/runtime/docker.mjs';
import {spawn} from 'node:child_process';
import * as backup from '../../scripts/runtime/acceptance-backup.mjs';

const pg = {Kind:'container', Id:'a'.repeat(64), State:{Running:true}, Config:{Labels:{
  'com.docker.compose.service':'postgres','com.docker.compose.oneoff':'False',
  'com.docker.compose.project':'example','com.webapi.runtime.owner':'owner'
}}};
const state = {projectName:'example',ownerId:'owner'};
async function target(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'webapi-pg-'));
  t.after(() => fs.rm(directory, {recursive:true,force:true}));
  return directory;
}

test('docker sends binary stdout directly to the supplied file, keeping diagnostics separate', async t => {
  const file = path.join(await target(t),'result');
  const out = await fs.open(file, 'wx', 0o600);
  try {
    const result = await docker([], {outputFd:out.fd, maxOutputBytes:16,
      spawnProcess:(_,args,options) => spawn(process.execPath,['-e',
        'process.stdout.write(Buffer.alloc(65537, 255)); process.stderr.write("notice")'],options)});
    assert.equal(result.stdout,'');
    assert.equal(result.stderr,'notice');
    assert.deepEqual(await fs.readFile(file),Buffer.alloc(65537,255));
  } finally { await out.close(); }
});

test('backup streams pg_dump from the owned postgres with no container file or text decoding', async t => {
  const directory = await target(t);
  const bytes = Buffer.from('PGDMP\x00\xff\x80','latin1');
  const run = async (args, options) => {
    assert.deepEqual(args,['exec',pg.Id,'pg_dump','-U','webapi','-d','webapi','--format=custom']);
    return docker(args,{...options,spawnProcess:(_,args,opts)=>spawn(process.execPath,
      ['-e','process.stdout.write(Buffer.from([80,71,68,77,80,0,255,128]))'],opts)});
  };
  await backup.dumpPostgres(state,directory,{inspect:async()=>[pg],run});
  const file=path.join(directory,'postgres.dump');
  assert.deepEqual(await fs.readFile(file),bytes);
  assert.equal((await fs.stat(file)).mode & 0o777,0o600);
  await assert.rejects(backup.dumpPostgres(state,directory,{inspect:async()=>[pg],run}),{code:'EEXIST'});
  assert.deepEqual(await fs.readFile(file),bytes);
});

test('failed or invalid dumps leave no partial file and never delete a replacement', async t => {
  const directory = await target(t);
  const file = path.join(directory,'postgres.dump');
  for (const failure of ['exit','bad-header','replacement']) {
    const run=async () => {
      await fs.writeFile(file,'partial');
      if (failure==='replacement') {
        await fs.unlink(file);
        await fs.writeFile(file,'other');
      }
      if(failure!=='bad-header') throw Error('dump failed');
      return {exitCode:0};
    };
    await assert.rejects(backup.dumpPostgres(state,directory,{inspect:async()=>[pg],run}),
      failure==='bad-header'?/invalid.*dump/i:/dump failed/i);
    if (failure==='replacement') assert.equal(await fs.readFile(file,'utf8'),'other');
    else assert.deepEqual(await fs.readdir(directory),[]);
  }
});

test('backup rejects foreign, absent, stopped and ambiguous database containers before writing',async t=>{
  const directory=await target(t);
  for (const resources of [[],[pg,pg],[{...pg,State:{Running:false}}],[{...pg,Config:{Labels:{}}}]]) {
    let called=false;
    await assert.rejects(backup.dumpPostgres(state,directory,{inspect:async()=>resources,run:async()=>{called=true;}}));
    assert.equal(called,false);
    assert.deepEqual(await fs.readdir(directory),[]);
  }
});

test('docker preserves UTF-8 characters split across stdout and stderr chunks', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'webapi-docker-stream-'));
  t.after(() => fs.rm(directory, {recursive: true, force: true}));
  const writer = path.join(directory, 'writer.mjs');
  await fs.writeFile(writer, `import fs from 'node:fs';
const stdout = Buffer.from('节点状态更新');
const stderr = Buffer.from('源文档平台功能权限');
fs.writeSync(1, stdout.subarray(0, 1));
fs.writeSync(2, stderr.subarray(0, 2));
setTimeout(() => {
  fs.writeSync(1, stdout.subarray(1));
  fs.writeSync(2, stderr.subarray(2));
}, 250);
`);
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  await fs.writeFile(path.join(directory, 'docker'),
    '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(writer) + '\n', {mode: 0o700});

  const result = await docker([], {env: {...process.env, PATH: directory + path.delimiter + process.env.PATH}});
  assert.deepEqual(result, {stdout: '节点状态更新', stderr: '源文档平台功能权限', exitCode: 0});
});
