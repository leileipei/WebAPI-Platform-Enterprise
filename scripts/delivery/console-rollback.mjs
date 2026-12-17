import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants, open} from 'node:fs/promises';

const revision = /^[0-9a-f]{40}$/;
const image = /^sha256:[0-9a-f]{64}$/;
const digest = /^[0-9a-f]{64}$/;

function repositoryGit(cwd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return (...args) => execFileSync('git', ['--no-replace-objects', ...args], {
    cwd, env, timeout: 15000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  }).trimEnd();
}

function checkEvidence(git, proof) {
  const {main, source, tree, passed, reports} = proof;
  for (const id of [main, source, tree]) assert.match(id, revision, 'Invalid evidence revision');
  for (const id of [main, source]) {
    assert.equal(git('rev-parse', '--verify', id + '^{tree}'), tree, 'Receipt tree mismatch');
  }
  assert(Number.isSafeInteger(passed) && passed > 0 && reports?.length === 3, 'Incomplete CI evidence');
  for (const stage of ['branch', 'pr', 'main']) {
    const receipt = reports.find(item => item.stage === stage);
    const expected = stage === 'main' ? main : source;
    // A pull request runs against a synthetic merge, whose tree is recorded by CI.
    assert(receipt && receipt.sha === expected && revision.test(receipt.checkout)
      && (stage === 'pr' || receipt.checkout === expected) && receipt.tree === tree
      && receipt.passed === passed && receipt.failed === 0 && receipt.skipped === 0,
    'Invalid ' + stage + ' CI evidence');
  }
}

function checkRefs(git, pinned) {
  const main = git('rev-parse', '--verify', 'refs/heads/main');
  assert.equal(main, git('rev-parse', '--verify', 'refs/remotes/origin/main'), 'main differs from origin/main');
  assert.equal(main, pinned, 'Main changed. Review the rollback handoff again.');
}

function checkReview(git, deployment, review) {
  checkEvidence(git, review);
  try {
    git('merge-base', '--is-ancestor', deployment.main, review.main);
  } catch (cause) {
    throw new Error('Cannot prove deployment is an ancestor of reviewed main', {cause});
  }
  // No implicit exemptions for entire directories, renames, modes, or executable scripts.
  const raw = git('diff', '--raw', '-z', '--no-ext-diff', '--no-textconv', '--no-renames',
    deployment.main, review.main, '--').split('\0');
  assert.equal(raw.pop(), '', 'Malformed Git delta');
  const changed = [];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i + 1];
    assert.match(raw[i], /^:100644 100644 [0-9a-f]+ [0-9a-f]+ M$/, 'Unsupported rollback delta');
    assert.match(name, /^(?:docs\/[\w./-]+\.md|tests\/[\w./-]+Tests\.cs)$/, 'Runtime delta needs a new handoff');
    changed.push(name);
  }
  assert(changed.length && Array.isArray(review.paths), 'Missing reviewed delta');
  assert.deepEqual(changed.sort(), [...review.paths].sort(), 'Unreviewed rollback delta');
}

async function checkArchive({archive, current, target}) {
  assert.deepEqual(archive.imageIds, [target.imageId, current.imageId], 'Archive image mismatch');
  assert.deepEqual(archive.sourceRevisions, [target.sourceRevision, current.sourceRevision], 'Archive revision mismatch');
  assert.match(archive.sha256, digest, 'Invalid archive hash');
  const file = await open(archive.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    assert(stat.isFile() && stat.size > 0 && stat.size === archive.fileBytes, 'Invalid archive size');
    const hash = createHash('sha256');
    for await (const chunk of file.createReadStream({autoClose: false})) hash.update(chunk);
    assert.equal(hash.digest('hex'), archive.sha256, 'Archive hash mismatch');
  } finally {
    await file.close();
  }
}

// The caller pins the handoff and evidence files. Never derive the expected revision,
// image, or proxy from the live values that are being checked.
export async function runConsoleRollback({mode, plan, probe, withLock, activate}) {
  assert(mode === 'check' || mode === 'execute', 'Unknown rollback mode');
  const pinned = structuredClone(plan);
  const {repository, deployment, review, current, target, binding} = pinned;
  const git = repositoryGit(repository);
  const main = review ? review.main : deployment.main;
  async function preflight() {
    checkRefs(git, main);
    for (const release of [current, target]) {
      assert.match(release.sourceRevision, revision, 'Invalid console revision');
      assert.match(release.imageId, image, 'Invalid console image');
    }
    assert.notEqual(target.imageId, current.imageId, 'Identical console images');
    assert.equal(current.sourceRevision, deployment.source, 'Deployed revision mismatch');
    checkEvidence(git, deployment);
    if (review) checkReview(git, deployment, review);
    await checkArchive(pinned);
    assert.match(binding.containerId, digest, 'Invalid proxy container');
    assert.match(binding.networkId, digest, 'Invalid proxy network');
    assert(binding.ipAddress, 'Missing proxy address');
    const live = await probe();
    assert.deepEqual(live.binding, binding, 'Console proxy drift');
    assert.equal(live.currentImageId, current.imageId, 'Current image mismatch');
    assert.equal(live.targetImageId, target.imageId, 'Rollback image mismatch');
    checkRefs(git, main);
    return {main, from: current.sourceRevision, to: target.sourceRevision};
  }
  const result = await preflight();
  if (mode === 'check') return result;
  return withLock(async () => {
    const checked = await preflight();
    return activate(checked);
  });
}
