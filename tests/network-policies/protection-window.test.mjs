import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { checkProtectionWindow } from '../../scripts/network-policies/check-protection-window.mjs';
import { assertProtectedTableMultisets, protectedTableChanges } from '../../scripts/network-policies/fixtures.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');

test('protection window reports all violations without leaking row hashes or exempting live usage', () => {
    const a = hash('first'), b = hash('other');
    const exact = (...rowHashes) => ({ mode: 'exact', rowHashes });
    const append = (...rowHashes) => ({ mode: 'append-preserve', rowHashes });
    const before = { credential_usage_batches: exact(a, a), credential_usage_collectors: exact(b), audit_logs: append(a, a) };
    const after = { credential_usage_batches: exact(b, a), credential_usage_collectors: exact(b, a), audit_logs: append(a, b, b) };
    assert.throws(() => assertProtectedTableMultisets(before, after), error => {
        assert.doesNotMatch(error.message, /[a-f0-9]{64}/);
        for (const name of Object.keys(before)) assert(error.message.includes(name));
        return true;
    });
    assert.deepEqual(protectedTableChanges(before, after), [
        { table: 'credential_usage_batches', mode: 'exact', before: 2, after: 2, missing: 1, added: 1 },
        { table: 'credential_usage_collectors', mode: 'exact', before: 1, after: 2, missing: 0, added: 1 },
        { table: 'audit_logs', mode: 'append-preserve', before: 2, after: 3, missing: 1, added: 2 }
    ]);
    assert.throws(() => protectedTableChanges(before, { ...after, new_table: exact() }));
    assert.throws(() => protectedTableChanges(before, { ...after, credential_usage_batches: append(a, a) }));
    assert.throws(() => protectedTableChanges(before, { ...after, audit_logs: append('invalid') }));
});

test('protection window waits five minutes between snapshots, rejects a replacement and never grants acceptance', async () => {
    const original = { identity: { ownerId: 'fixture', database: 'same' },
        tables: { credential_usage_coverage: { mode: 'exact', rowHashes: [hash('row')] } } };
    const run = async second => {
        let elapsed = 0;
        const snapshots = [original, second];
        const result = await checkProtectionWindow(async () => snapshots.shift(), {
            now: () => elapsed, wait: async ms => { assert.equal(ms, 300000); elapsed += ms; }
        });
        assert.equal(snapshots.length, 0);
        assert.equal(result.formalAcceptance, false);
        assert.equal(result.elapsedMs, 300000);
        assert.doesNotMatch(JSON.stringify(result), /fixture|[a-f0-9]{64}/);
        return result;
    };
    assert.equal((await run(original)).unchanged, true);
    const changed = structuredClone(original);
    changed.tables.credential_usage_coverage.rowHashes[0] = hash('replacement');
    assert.equal((await run(changed)).unchanged, false);
    await assert.rejects(run({ ...original, identity: { ...original.identity, database: 'new' } }));
    await assert.rejects(checkProtectionWindow(async () => original, { now: () => 0, wait: async () => {} }));
});
