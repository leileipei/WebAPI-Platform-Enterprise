import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';

const root = path.resolve(import.meta.dirname, '../..');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-completion-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  return dir;
}
function run(command, args) {
  const env = {...process.env};
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(command, args, {env, cwd:root, encoding:'utf8', timeout:15000});
  assert.ifError(result.error);
  return result;
}

test('Node gate requires real tests in every file and zero skips, failures and todos', t => {
  const dir = fixture(t);
  const good = path.join(dir, 'good file.mjs'), other = path.join(dir, 'other.mjs');
  fs.writeFileSync(good, "import test from 'node:test'; test('real', () => {});");
  const runTests = (...files) => run(process.execPath, ['scripts/check-node-tests.mjs', ...files]);
  const positive = runTests(good);
  assert.equal(positive.status, 0, positive.stderr);
  assert.notEqual(runTests().status, 0);
  for (const source of ['', 'test.skip("skip", () => {});', 'test.todo("later");',
    'test("fails", () => { throw Error(); });', 'test("ok", () => {});test.skip("some");']) {
    fs.writeFileSync(other, "import test from 'node:test';" + source);
    assert.notEqual(runTests(good, other).status, 0, source);
  }
});

test('Python gate refuses empty, skipped, partially skipped and failed suites', t => {
  const dir = fixture(t);
  const runTests = body => {
    fs.writeFileSync(path.join(dir, 'test_example.py'), 'import unittest\nclass Example(unittest.TestCase):\n    pass\n' + body);
    return run('python3', ['-IB', 'scripts/check-python-tests.py', dir]);
  };
  const ok = '    def test_pass(self): pass\n';
  const skip = '    def test_skip(self): self.skipTest("not available")\n';
  const positive = runTests(ok);
  assert.equal(positive.status, 0, positive.stderr);
  for (const body of ['', skip, ok + skip, '    def test_error(self): self.fail()\n']) {
    assert.notEqual(runTests(body).status, 0, body);
  }
});
const scenarios = {
  loop: 'ObservabilityLoopTests.RealTwoGatewayCountersLogsAndServerClientSpans',
  faults: 'ObservabilityFaultTests.ActualContainerFaultEvidenceContainsRecoveryAndCoreContinuity',
  settings: 'SystemSettingsLoopTests.SettingsChangeRequiresNormalPublishToReachBothGateways',
  policies: 'TrafficPolicyLoopTests.RealDoubleGatewayAndThreeSources',
};
for (const [group, method] of Object.entries(scenarios)) {
  test(group + ' requires its own successful SDK case and a fresh completion', async t => {
    const {runEndToEnd} = await import('../../scripts/contracts/e2e.mjs');
    const directory = fixture(t);
    const receipt = path.join(directory, 'completion.json');
    let prior;
    const check = mode => runEndToEnd(directory, group, async (...args) => {
      const owner = args.find(a => a.startsWith('WEBAPI_CONTRACT_TEST_OWNER=')).split('=')[1];
      const passedTests = ['WebApi.EndToEnd.Tests.' + (mode === 'wrong' ? 'Other.Test' : method)];
      const row = {owner, passedTests, completed:true, executed:1, passed:1, failed:0, skipped:0};
      if (mode === 'missing') return;
      if (mode === 'skip') Object.assign(row, {skipped:1, executed:2});
      if (mode === 'mismatch') row.passedTests = [];
      fs.writeFileSync(receipt, JSON.stringify(mode === 'stale' ? prior : row));
      if (mode === 'ok') prior = row;
    });
    await check('ok');
    for (const mode of ['wrong','missing','skip','mismatch','stale']) {
      await assert.rejects(check(mode), /completion/i);
      assert.ok(!fs.existsSync(receipt));
    }
  });
}
