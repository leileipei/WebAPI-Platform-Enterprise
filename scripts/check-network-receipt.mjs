// Exercise the receipt reader with generated fixtures only. Live acceptance uses the
// separate FixedImageIndependentNetworkPolicyEvidenceIsComplete test and private inputs.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {withTestCompletion} from './contracts/test-completion.mjs';

const source = execFileSync('git', ['archive', 'HEAD', '--', 'Directory.Build.props',
  'Directory.Packages.props', 'global.json', 'NuGet.config', 'src/WebApi.Contracts',
  'tests/WebApi.EndToEnd.Tests', 'scripts/contracts'], {maxBuffer: 32 << 20});
const name = 'WebApi.EndToEnd.Tests.NetworkPolicyLoopTests.ReceiptRequiresEverySectionToMatchItsOwnListedArtifact';
const {sdk} = JSON.parse(await readFile('deploy/images.lock.json'));
assert.match(sdk, /^mcr\.microsoft\.com\/dotnet\/sdk@sha256:[a-f0-9]{64}$/);
const directory = await mkdtemp(join(tmpdir(), 'network-policy-receipt-'));
try {
  await withTestCompletion(directory, randomUUID(), options => {
    execFileSync('docker', [
      'run', '--rm', ...options, '-e', 'WEBAPI_E2E_COMPLETION=1',
      '-i', sdk, 'bash', '-ec',
      `mkdir /work
       cd /work
       tar -xf -
       bash scripts/contracts/run-with-completion.sh \\
         tests/WebApi.EndToEnd.Tests/WebApi.EndToEnd.Tests.csproj -c Release \\
         -p:RestoreLockedMode=true --filter "FullyQualifiedName=$1"`,
      'network-receipt', name
    ], {input: source, stdio: ['pipe', 'inherit', 'inherit']});
  }, {requiredTests: [name]});
} finally {
  await rmdir(directory);
}
