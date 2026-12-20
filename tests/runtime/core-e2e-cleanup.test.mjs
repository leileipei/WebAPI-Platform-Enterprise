import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const actors = ['admin', 'reader', 'approver', 'security'];
const bootstrapFiles = ['password', 'postgres-password', 'node-a', 'node-b', 'login-hmac'];

function runFixture(t, {rotated = actors.length, runExit = 0, downExit = 0, receipt = 'ok', expectedExit}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webapi-core-cleanup-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const scripts = path.join(root, 'scripts');
  const bin = path.join(root, 'bin');
  const fixtures = path.join(root, '.runtime', 'e2e');
  const other = path.join(fixtures, 'other-project');
  for (const dir of [scripts, bin, other, path.join(root, 'console', 'dist')]) {
    fs.mkdirSync(dir, {recursive: true});
  }
  fs.writeFileSync(path.join(other, 'password-e2e-admin'), 'other fixture');
  fs.writeFileSync(path.join(root, 'console', 'dist', 'index.html'), '');
  fs.copyFileSync(new URL('../../scripts/e2e.sh', import.meta.url), path.join(scripts, 'e2e.sh'));
  fs.cpSync(new URL('../../scripts/contracts', import.meta.url), path.join(scripts, 'contracts'), {recursive:true});
  fs.writeFileSync(path.join(bin, 'docker'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('down')) {
  fs.writeFileSync(process.env.WEBAPI_E2E_DIRECTORY + '/down-attempted', '');
  process.exit(Number(process.env.FIXTURE_DOWN_EXIT));
}
if (args.includes('--filter')) {
  const file = args.find(s => s.endsWith(':/contract-completion.json'));
  const owner = args.find(s => s.startsWith('WEBAPI_CONTRACT_TEST_OWNER='))?.split('=')[1];
  const mode = process.env.FIXTURE_RECEIPT;
  if (mode === 'error') process.exit(45);
  if (file && mode !== 'missing') {
    const passedTests = [
      'CoreLoopTests.RealApprovedReleaseChangesBothGatewayResponses',
      'CredentialRotationFlowTests.Real_dual_key_rotation_preserves_unrelated_resources_and_counts_authorized_calls',
      'PasswordLifecycleFlowTests.New_local_account_changes_before_business_and_keeps_assigned_scope',
      'SdkPublicationFixtureTests.Legacy_SDK_publish_uses_complete_frozen_preview_and_never_updates_an_unrelated_route'
    ].map(test => 'WebApi.EndToEnd.Tests.' + test);
    if (mode === 'wrong') passedTests[1] = 'Other.Unrelated';
    if (mode === 'empty') passedTests.length = 0;
    if (mode === 'extra') passedTests.push('WebApi.EndToEnd.Tests.NewCore.Test');
    const passed = passedTests.length, skipped = Number(mode === 'skipped');
    fs.writeFileSync(file.split(':')[0], JSON.stringify({
      owner: mode === 'stale' ? 'previous' : owner, completed:true,
      executed:passed + skipped, passed, skipped, failed:0, passedTests
    }));
  }
}
`, {mode: 0o700});
  for (const name of ['wait-http', 'wait-nodes']) fs.writeFileSync(path.join(scripts, name + '.mjs'), '');
  fs.writeFileSync(path.join(scripts, 'prepare-e2e.mjs'), `
    import {writeFileSync} from 'node:fs';
    import {join} from 'node:path';
    const save = (name, value) => writeFileSync(join(process.env.WEBAPI_E2E_DIRECTORY, name), value);
    const created = ${JSON.stringify(actors.slice(0, rotated))}.map(actor => 'password-e2e-' + actor);
    for (const name of created) save(name, 'synthetic');
    save('created.json', JSON.stringify(created));
    save('password-e2e-unrelated', 'unrelated fixture file');
    if (created.length < 4) process.exit(${runExit});
    save('credential', 'synthetic');
    save('context.json', JSON.stringify({environmentId: 'fixture'}));
  `);
  fs.writeFileSync(path.join(scripts, 'e2e-faults.mjs'), `process.exit(${runExit});`);
  execFileSync('git', ['init', '-q'], {cwd: root});
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost',
    'commit', '-qm', 'fixture', '--allow-empty'], {cwd: root});

  const result = spawnSync('bash', ['scripts/e2e.sh'], {cwd: root, encoding: 'utf8', env: {
    ...process.env, PATH: bin + path.delimiter + process.env.PATH, WEBAPI_NODE: process.execPath,
    FIXTURE_DOWN_EXIT: String(downExit), FIXTURE_RECEIPT: receipt,
  }});
  assert.ifError(result.error);
  const runs = fs.readdirSync(fixtures).filter(name => name !== 'other-project');
  assert.equal(runs.length, 1);
  const run = path.join(fixtures, runs[0]);
  const created = JSON.parse(fs.readFileSync(path.join(run, 'created.json'), 'utf8'));
  assert.equal(created.length, rotated);
  assert.equal(fs.existsSync(path.join(run, 'down-attempted')), true);
  assert.deepEqual([...bootstrapFiles, 'credential', ...created].filter(name => fs.existsSync(path.join(run, name))), []);
  assert.equal(fs.readFileSync(path.join(run, 'password-e2e-unrelated'), 'utf8'), 'unrelated fixture file');
  assert.equal(fs.readFileSync(path.join(other, 'password-e2e-admin'), 'utf8'), 'other fixture');
  assert.equal(result.status, expectedExit ?? (runExit || downExit), result.stderr);
  assert.equal(fs.existsSync(path.join(run, 'completion.json')), false);
}

test('successful core E2E removes all four rotated passwords', t => runFixture(t, {}));
test('partial first password changes are cleaned on setup failure', t => runFixture(t, {rotated: 2, runExit: 37}));
test('a failed run keeps its exit code and cleans passwords even if Compose down fails',
  t => runFixture(t, {runExit: 23, downExit: 19}));
test('a successful run cleans passwords and reports a Compose down failure', t => runFixture(t, {downExit: 19}));

for (const receipt of ['missing', 'empty', 'wrong', 'skipped', 'stale']) {
  test('core E2E rejects ' + receipt + ' SDK completion and cleans up',
    t => runFixture(t, {receipt, expectedExit: 3}));
}
test('core E2E preserves a nonzero SDK exit over teardown failure',
  t => runFixture(t, {receipt: 'error', downExit: 19, expectedExit: 45}));
test('core E2E allows additional passing untagged tests', t => runFixture(t, {receipt: 'extra'}));
