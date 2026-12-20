import {spawnSync} from 'node:child_process';
import {runEndToEnd} from './e2e.mjs';

const [group, ...options] = process.argv.slice(2);
try {
  await runEndToEnd(process.env.WEBAPI_E2E_DIRECTORY, group, (...args) => {
    const result = spawnSync('docker', ['compose', ...options, ...args], {stdio: 'inherit'});
    if (result.error) throw result.error;
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      throw Error('E2E SDK run failed');
    }
  });
} catch (error) {
  console.error(group, error.message);
  process.exitCode ||= 3;
}
