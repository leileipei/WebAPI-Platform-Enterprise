import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { loadState } from '../runtime/state.mjs';
import { docker } from '../runtime/docker.mjs';
import { protectedTableChanges, readProtectedTableMultisets } from './fixtures.mjs';

const intervalMs = 300_000;

async function sample(directory) {
    const { ownerId, projectName, ports, binding, releaseId } = await loadState(directory);
    assert.equal(projectName, 'webapi-enterprise-local');
    assert.equal(ports.console, 4192);
    const identity = { ownerId, projectName, ports, binding, releaseId };
    const tables = await readProtectedTableMultisets(identity, (args, options) => {
        if (args[0] !== 'exec') return docker(args, options);
        // Bind the actual query to the container selected by the ownership check.
        const [, interactive, database, command] = args;
        assert(interactive === '-i' && database && command === 'psql');
        identity.database = database;
        return docker(['exec', '-e', 'PGOPTIONS=-c statement_timeout=30000 -c lock_timeout=2000', ...args.slice(1)], options);
    });
    assert(identity.database);
    return { identity, tables };
}

export async function checkProtectionWindow(snapshot, { now = () => performance.now(), wait = delay } = {}) {
    const before = await snapshot();
    const started = now();
    await wait(intervalMs);
    const elapsedMs = Math.floor(now() - started);
    assert(elapsedMs >= intervalMs, '保护窗口不足五分钟');
    const after = await snapshot();
    assert(isDeepStrictEqual(before.identity, after.identity), '原站或数据库实例发生变化');
    const changes = protectedTableChanges(before.tables, after.tables);
    return { formalAcceptance: false, elapsedMs, tableCount: Object.keys(before.tables).length,
        unchanged: changes.length === 0, changes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        assert.equal(process.argv.length, 3);
        const result = await checkProtectionWindow(() => sample(process.argv[2]));
        console.log(JSON.stringify(result));
        if (!result.unchanged) process.exitCode = 1;
    } catch {
        console.error('无法完成保护窗口检查。请核对原站目录、实例归属和只读快照。');
        process.exitCode = 2;
    }
}
