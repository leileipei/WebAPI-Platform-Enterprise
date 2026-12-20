import {resolve} from 'node:path';
import {run} from 'node:test';
import {spec} from 'node:test/reporters';

// The CLI counts a file which never registered a test as a passing subprocess.
// Require the test runner's per-file events as well as the aggregate result.
const serial = process.argv[2] === '--serial';
const files = process.argv.slice(serial ? 3 : 2).map(file => resolve(file));
const pending = new Set(files);
if (!pending.size || files.length !== pending.size) throw Error('Expected a nonempty list of distinct test files');

process.exitCode = 1;
const tests = run({files, concurrency: serial ? 1 : undefined});
let passed = 0;
let valid = true;
tests.on('test:summary', ({file, success, counts}) => {
  const complete = success && counts.passed > 0 && counts.tests === counts.passed &&
    counts.failed === 0 && counts.skipped === 0 && counts.todo === 0 && counts.cancelled === 0;
  if (file) {
    if (!pending.delete(resolve(file)) || !complete) {
      console.error('Empty, incomplete or unexpected test file:', file);
      valid = false;
    }
    passed += counts.passed;
  } else {
    for (const name of pending) console.error('Missing test completion:', name);
    if (valid && !pending.size && complete && counts.passed === passed) process.exitCode = 0;
  }
});
tests.compose(spec).pipe(process.stdout);
