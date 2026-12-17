import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {runConsoleRollback} from '../../scripts/delivery/console-rollback.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const image = text => 'sha256:' + hash(text);
const paths = ['docs/deployment/check.md', 'tests/Example.Tests/ExampleTests.cs'];

async function fixture(t) {
  const repository = await mkdtemp(path.join(tmpdir(), 'console-rollback-'));
  t.after(() => rm(repository, {recursive: true, force: true}));
  const git = (...args) => execFileSync('git', args, {cwd: repository, encoding: 'utf8'}).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'test@example.invalid');
  async function advance(files, text = 'changed') {
    for (const name of files) {
      await mkdir(path.dirname(path.join(repository, name)), {recursive: true});
      await writeFile(path.join(repository, name), text);
    }
    git('add', '--', ...files);
    git('-c', 'commit.gpgSign=false', 'commit', '-q', '-m', 'fixture');
    const main = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/remotes/origin/main', main);
    const tree = git('rev-parse', 'HEAD^{tree}');
    const reports = ['branch', 'pr', 'main'].map(stage =>
      ({stage, sha: main, checkout: main, tree, passed: 10, skipped: 0, failed: 0}));
    return {main, source: main, tree, reports, passed: 10, paths: files};
  }
  const deployment = await advance([...paths, 'console/main.js'], 'original');
  const current = {sourceRevision: deployment.source, imageId: image('new')};
  const target = {sourceRevision: 'a'.repeat(40), imageId: image('old')};
  const file = path.join(repository, 'images');
  await writeFile(file, 'archive');
  const archive = {file, sha256: hash('archive'), fileBytes: 7,
    imageIds: [target.imageId, current.imageId], sourceRevisions: [target.sourceRevision, current.sourceRevision]};
  const binding = {containerId: hash('console'), networkId: hash('network'), ipAddress: '10.0.0.2'};
  const live = {binding: {...binding}, currentImageId: current.imageId, targetImageId: target.imageId};
  const plan = {repository, deployment, current, target, archive, binding};
  const calls = [];
  const options = {plan, probe: async () => { calls.push('probe'); return live; },
    withLock: async fn => { calls.push('lock'); return fn(); },
    activate: async () => { calls.push('activate'); return 'switched'; }};
  const run = mode => runConsoleRollback({...options, mode});
  async function blocked(pattern) {
    for (const mode of ['check', 'execute']) await assert.rejects(run(mode), pattern);
    assert(!calls.includes('activate'));
  }
  return {advance, git, plan, live, options, calls, run, blocked};
}

test('check never activates and execute repeats the same probe under lock', async t => {
  const f = await fixture(t);
  assert.equal((await f.run('check')).main, f.plan.deployment.main);
  assert.deepEqual(f.calls, ['probe']);
  assert.equal(await f.run('execute'), 'switched');
  assert.deepEqual(f.calls, ['probe', 'probe', 'lock', 'probe', 'activate']);
});

test('both paths block an unreviewed main advance even for tests and docs', async t => {
  const f = await fixture(t);
  await f.advance(paths);
  await f.blocked(/review/i);
});

test('a pinned, tested, exact docs and tests delta qualifies without altering the deployment', async t => {
  const f = await fixture(t);
  const initial = structuredClone(f.plan.deployment);
  f.plan.review = await f.advance(paths);
  assert.equal((await f.run('check')).main, f.plan.review.main);
  assert.equal(await f.run('execute'), 'switched');
  assert.deepEqual(f.plan.deployment, initial);
});

test('a reviewed tree cannot hide runtime changes or unlisted files', async t => {
  const f = await fixture(t);
  f.plan.review = await f.advance([...paths, 'console/main.js']);
  await f.blocked(/delta/i);
  f.plan.review.paths = paths;
  await f.blocked(/delta/i);
});

test('a local main and origin/main mismatch cannot pass', async t => {
  const f = await fixture(t);
  f.plan.review = await f.advance(paths);
  f.git('update-ref', 'refs/remotes/origin/main', f.plan.deployment.main);
  await f.blocked(/origin\/main/);
});

test('a different history needs a new deployment handoff', async t => {
  const f = await fixture(t);
  f.git('checkout', '--orphan', 'separate', '-q');
  f.plan.review = await f.advance(paths);
  f.git('update-ref', 'refs/heads/main', f.plan.review.main);
  await f.blocked(/ancestor/i);
});

test('missing, skipped or mismatched CI evidence fails closed', async t => {
  const f = await fixture(t);
  f.plan.review = await f.advance(paths);
  f.plan.review.reports[1].skipped = 1;
  await f.blocked(/evidence/i);
  f.plan.review.reports[1].skipped = 0;
  f.plan.deployment.reports[0].sha = f.plan.review.source;
  await f.blocked(/evidence/i);
  f.plan.deployment.reports.pop();
  await f.blocked(/evidence/i);
});

test('Git trees and the deployed revision must match their receipts', async t => {
  const f = await fixture(t);
  f.plan.review = await f.advance(paths);
  f.plan.review.tree = f.plan.deployment.tree;
  await f.blocked(/tree/i);
  f.plan.current.sourceRevision = f.plan.review.source;
  await f.blocked(/revision/i);
});

test('a damaged archive of the same size blocks check and execution', async t => {
  const f = await fixture(t);
  await writeFile(f.plan.archive.file, 'corrupt');
  await f.blocked(/archive/i);
});

test('substituted images or a changed proxy binding are rejected', async t => {
  const f = await fixture(t);
  f.plan.archive.imageIds.reverse();
  await f.blocked(/archive/i);
  f.plan.archive.imageIds.reverse();
  f.live.targetImageId = image('other');
  await f.blocked(/image/i);
  f.live.targetImageId = f.plan.target.imageId;
  f.live.binding.ipAddress = '10.0.0.3';
  await f.blocked(/proxy/i);
});

test('drift while acquiring the lock never enters activation or fallback', async t => {
  const f = await fixture(t);
  f.options.withLock = async fn => { f.live.binding.containerId = hash('other'); return fn(); };
  await assert.rejects(f.run('execute'), /proxy/i);
  assert.deepEqual(f.calls, ['probe', 'probe']);
  f.options.withLock = async fn => { await f.advance(paths); return fn(); };
  f.live.binding = {...f.plan.binding};
  await assert.rejects(f.run('execute'), /review/i);
  assert(!f.calls.includes('activate'));
});

test('a change during the live probe invalidates success and unknown modes cannot execute', async t => {
  const f = await fixture(t);
  f.options.probe = async () => { await f.advance(paths); return f.live; };
  await assert.rejects(f.run('check'), /review/i);
  await assert.rejects(f.run('unsafe'), /mode/i);
  assert(!f.calls.includes('activate'));
});
