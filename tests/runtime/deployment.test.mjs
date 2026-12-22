import test from'node:test';import assert from'node:assert/strict';import {execFileSync}from'node:child_process';
import {readFileSync} from 'node:fs';

test('backend test SDK does not retain the shared compiler alongside the test host', () => {
  const owner = '11111111-1111-4111-8111-111111111111';
  const testEnv = {...process.env, UseSharedCompilation: 'true', MSBUILDDISABLENODEREUSE: '0'};
  for (const suite of ['CONTRACT', 'SSO', 'POLICY']) {
    testEnv[`WEBAPI_${suite}_TEST_OWNER`] = owner;
    testEnv[`WEBAPI_${suite}_TEST_DIRECTORY`] = '/tmp/webapi-test-config';
  }
  for (const overlays of [[], ['contracts-test'], ['contracts-test', 'contracts-postgres-groups'], ['sso-test'], ['policies-test']]) {
    const files = ['test', ...overlays].flatMap(name => ['-f', `deploy/compose.${name}.yml`]);
    const {services} = JSON.parse(execFileSync('docker', ['compose', ...files, 'config', '--format', 'json'],
      {env: testEnv, encoding: 'utf8'}));
    assert.equal(services.sdk.environment.UseSharedCompilation, 'false', files.join(' '));
    assert.equal(services.sdk.environment.MSBUILDDISABLENODEREUSE, '1', files.join(' '));
  }
});

test('all Compose SDK images match the digest used to build the release', () => {
  const readDeployFile = name => readFileSync(new URL('../../deploy/' + name, import.meta.url), 'utf8');
  const {sdk} = JSON.parse(readDeployFile('images.lock.json'));
  assert.match(sdk, /^mcr\.microsoft\.com\/dotnet\/sdk@sha256:[a-f0-9]{64}$/);
  for (const name of ['test', 'local', 'e2e', 'runtime', 'notifications-demo']) {
    const file = 'compose.' + name + '.yml';
    const images = readDeployFile(file).match(/mcr\.microsoft\.com\/dotnet\/sdk[^"'\s,]*/g);
    assert.deepEqual(images, [sdk], file);
  }
});
const env={...process.env,WEBAPI_RUNTIME_PROJECT:'webapi-enterprise-local-test-11111111-1111-4111-8111-111111111111',WEBAPI_RUNTIME_OWNER:'22222222-2222-4222-8222-222222222222',WEBAPI_RUNTIME_IMAGE:'sha256:'+'a'.repeat(64),WEBAPI_RUNTIME_SECRET_DIRECTORY:'/tmp/webapi-runtime-test-input',WEBAPI_RUNTIME_BOOTSTRAP_USERNAME:'test-admin',WEBAPI_RUNTIME_ENVIRONMENT_ID:'33333333-3333-4333-8333-333333333333'};
function config(bound=true,tools=false,overrides={}){const files=['deploy/compose.runtime.yml',...(bound?['deploy/compose.runtime.gateways.yml']:[])];return JSON.parse(execFileSync('docker',['compose',...(tools?['--profile','tools']:[]),...files.flatMap(f=>['-f',f]),'config','--format','json'],{env:{...env,...overrides},encoding:'utf8'}));}
test('control plane and worker share the alert interval and query delay', () => {
  for (const [interval, delay] of [['', ''], ['2', '5']]) {
    const rendered = config(false, false, {Alerts__IntervalSeconds: interval, Alerts__QueryDelaySeconds: delay});
    for (const service of ['control-plane', 'worker']) {
      assert.equal(rendered.services[service].environment.Alerts__IntervalSeconds, interval || '15');
      assert.equal(rendered.services[service].environment.Alerts__QueryDelaySeconds, delay || '30');
    }
  }
});
test('onlyThreeLoopbackPortsPublished',()=>{const c=config();const ports=Object.values(c.services).flatMap(s=>s.ports??[]);assert.equal(ports.length,3);assert.deepEqual(ports.map(p=>Number(p.published)).sort(),[4192,4196,4197]);for(const p of ports)assert.equal(p.host_ip,'127.0.0.1');});
test('unconfiguredRenderHasNoGatewayIdRequirement',()=>{const c=config(false);assert.equal(c.services['gateway-a'],undefined);assert.equal(c.services['control-plane'].environment.Upstream__RequireExplicitAllowedOrigins,'true');});
test('runtimeSourcesUsePersistentVolumesNotTmpfs',()=>{const c=config();for(const name of ['loki-data','tempo-data','prometheus-data','pg','lkg-a','lkg-b','dp-keys'])assert.equal(c.volumes[name].driver_opts,undefined);});
test('allResourcesCarryOwnerId',()=>{const c=config();for(const r of [...Object.values(c.services),...Object.values(c.volumes),...Object.values(c.networks)])assert.equal(r.labels['com.webapi.runtime.owner'],env.WEBAPI_RUNTIME_OWNER);});
test('gatewayCannotReadDatabaseOrOtherNodeSecret',()=>{const c=config();for(const [name,volume]of [['gateway-a','secrets-gateway-a'],['gateway-b','secrets-gateway-b']]){const secretMount=c.services[name].volumes.filter(v=>v.target==='/run/secrets');assert.equal(secretMount.length,1);assert.equal(secretMount[0].source,volume);assert.equal(secretMount[0].read_only,true);assert.equal(c.services[name].user,'10001:10001');}});
test('cacheSecretSharedReadonlyOnlyByBothGateways',()=>{const c=config(true,true);const consumers=Object.entries(c.services).filter(([,s])=>s.volumes?.some(v=>v.source==='secrets-cache'&&v.target==='/run/cache'));assert.deepEqual(consumers.map(([n])=>n).sort(),['gateway-a','gateway-b']);for(const[,s]of consumers){assert.equal(s.volumes.find(v=>v.target==='/run/cache').read_only,true);assert.equal(s.environment.GatewayPolicies__Cache__HmacSecretFile,'/run/cache/cache-hmac');assert.equal(s.environment.GatewayPolicies__Cache__MaxTotalBytes,'67108864');}assert.ok(c.services['init-volumes'].volumes.some(v=>v.source==='secrets-cache'));assert.ok(c.volumes['secrets-cache']);});
test('migration evidence is private to migrator and its volume initializer',()=>{const c=config(true,true);const consumers=Object.entries(c.services).filter(([,s])=>s.volumes?.some(v=>v.source==='migration-evidence'));assert.deepEqual(consumers.map(([name])=>name).sort(),['init-volumes','migrator']);const migrator=c.services.migrator;assert.equal(migrator.user,'10001:10001');assert.equal(migrator.environment.WEBAPI_MIGRATION_EVIDENCE_DIR,'/var/lib/webapi/migration-evidence');for(const key of ['WEBAPI_MIGRATION_TRANSACTION_SECONDS','WEBAPI_MIGRATION_SETTINGS_MAX_BYTES','WEBAPI_MIGRATION_RULE_MAX_BYTES','WEBAPI_MIGRATION_RULE_MAX_COUNT','WEBAPI_MIGRATION_TOTAL_MAX_BYTES','WEBAPI_MIGRATION_RECEIPT_MAX_ROWS','WEBAPI_MIGRATION_EVIDENCE_RECORD_MAX_BYTES','WEBAPI_MIGRATION_EVIDENCE_QUOTA_BYTES','WEBAPI_MIGRATION_EVIDENCE_MIN_FREE_BYTES'])assert.equal(migrator.environment[key],'');});

function checkTempoBudget(services) {
  // Keep the tested Go target below the cgroup limit, including after overlay expansion.
  assert.equal(Number(services.tempo.mem_limit), 768 * 1024 * 1024);
  assert.equal(services.tempo.environment?.GOMEMLIMIT, '420MiB');
  for (const [name, service] of Object.entries(services)) {
    if (name !== 'tempo') assert.equal(service.environment?.GOMEMLIMIT, undefined, name);
  }
}

test('installed Tempo keeps its Go memory target before and after gateway binding', () => {
  for (const bound of [false, true]) {
    checkTempoBudget(config(bound, false, {GOMEMLIMIT: 'off'}).services);
  }
});

for (const [mode, overlays] of [
  ['smoke', ['observability']],
  ['E2E', ['e2e', 'observability', 'observability-e2e']],
]) {
  test(`${mode} renders a bounded Tempo even when the host disables Go memory limits`, () => {
    const files = overlays.flatMap(name => ['-f', `deploy/compose.${name}.yml`]);
    const testEnv = {
      ...process.env, GOMEMLIMIT: 'off', WEBAPI_E2E_PROJECT: 'webapi-test-tempo-config',
      WEBAPI_E2E_DIRECTORY: '/tmp/webapi-test-tempo', WEBAPI_E2E_RELATIVE_DIR: '.runtime/webapi-test-tempo',
      WEBAPI_ENVIRONMENT_ID: '33333333-3333-4333-8333-333333333333',
    };
    const rendered = execFileSync('docker', ['compose', ...files, 'config', '--format', 'json'],
      {env: testEnv, encoding: 'utf8'});
    checkTempoBudget(JSON.parse(rendered).services);
  });
}
