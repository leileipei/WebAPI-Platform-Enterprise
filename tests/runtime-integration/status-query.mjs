// Exercise the real maintenance SQL in a fresh, network-isolated PostgreSQL database.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {after, before, beforeEach, test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import images from '../../deploy/images.lock.json' with {type:'json'};
import {assertOwnership, docker, inspectResources} from '../../scripts/runtime/docker.mjs';
import {boundEnvironmentQuery, gatewayPhase, getRuntimeStatus} from '../../scripts/runtime/status.mjs';

const environment = randomUUID(), release = randomUUID(), owner = randomUUID();
const state = {
  schemaVersion:1, projectName:'webapi-enterprise-local-test-'+owner, ownerId:owner,
  binding:{environmentId:environment}, releaseId:'a'.repeat(40),
};
let postgres;
const sql = text => docker(['exec',postgres.Id,'psql','-U','webapi','-d','webapi','-At','-v','ON_ERROR_STOP=1','-c',text]);

after(async () => {
  const resources = await inspectResources(state);
  assertOwnership(state, resources);
  for (const item of resources) {
    assert.equal(item.Kind, 'container');
    assert.equal(item.Config.Labels['com.docker.compose.service'], 'postgres');
    if (postgres) assert.equal(item.Id, postgres.Id);
    await docker(['rm','-fv',item.Id]);
  }
  assert.deepEqual(await inspectResources(state), []);
});

before(async () => {
  const result = await docker([
    'run','-d','--network','none','--name',state.projectName+'-postgres-1',
    '--label','com.docker.compose.project='+state.projectName,
    '--label','com.webapi.runtime.owner='+owner,'--label','com.docker.compose.service=postgres',
    '--tmpfs','/var/lib/postgresql:rw,size=268435456',
    '-e','POSTGRES_USER=webapi','-e','POSTGRES_HOST_AUTH_METHOD=trust',images.postgres,
  ]);
  const resources = await inspectResources(state);
  assertOwnership(state, resources);
  assert.equal(resources.length, 1);
  [postgres] = resources;
  assert.equal(postgres.Id, result.stdout.trim());
  assert.equal(postgres.State.Status, 'running');
  for (let i=0; i<60; i++) {
    const ready = await docker(['exec',postgres.Id,'pg_isready','-h','127.0.0.1','-U','webapi'],{allowFailure:true});
    if (ready.exitCode===0) break;
    if (i===59) assert.fail('Isolated PostgreSQL did not become ready');
    await delay(500);
  }
  await sql(`
    CREATE TABLE environments(id uuid,status text,desired_config_version bigint,deployment_sequence bigint);
    CREATE TABLE gateway_nodes(id uuid,environment_id uuid,node_name text,instance_id text,enabled boolean,status text,
      last_heartbeat_at timestamptz,current_config_version bigint,current_deployment_sequence bigint,metadata jsonb);
    CREATE TABLE release_records(id uuid,environment_id uuid,to_config_version bigint,deployment_sequence bigint,status text);
    CREATE TABLE gateway_config_versions(environment_id uuid,version_no bigint,snapshot_hash text,status text);
    CREATE TABLE release_targets(release_id uuid,node_id uuid,instance_id text);
    CREATE TABLE gateway_acks(node_id uuid,release_id uuid,instance_id text,config_version bigint,deployment_sequence bigint,
      success boolean,payload_hash text);
  `);
});

beforeEach(async () => {
  await sql(`
    TRUNCATE environments, gateway_nodes, release_records, gateway_config_versions, release_targets, gateway_acks;
    INSERT INTO environments VALUES('${environment}','Active',4,7);
    INSERT INTO release_records VALUES('${release}','${environment}',4,7,'Succeeded');
    INSERT INTO gateway_config_versions VALUES('${environment}',4,repeat('a',64),'Published');
    INSERT INTO gateway_nodes
      SELECT gen_random_uuid(),'${environment}','local-gateway-'||suffix,'instance-'||suffix,true,'Ready',now(),4,7,
        jsonb_build_object('runtimeApplication',jsonb_build_object('schemaVersion',1,'instanceId','instance-'||suffix,
          'releaseId','${release}','configVersion',4,'deploymentSequence',7,'payloadHash',repeat('a',64)))
      FROM (VALUES ('a'),('b')) AS names(suffix);
  `);
});

async function expectStatus(phase, errors=[]) {
  const services = ['redis','collector','prometheus','loki','tempo','control-plane','worker','console','gateway-a','gateway-b'];
  const resources = services.map(name => ({
    Kind:'container', Id:name,
    Config:{Labels:{'com.docker.compose.project':state.projectName,'com.webapi.runtime.owner':owner,'com.docker.compose.service':name}},
    State:{Running:true,Status:'running',Health:{Status:'healthy'}},
  }));
  const result = await getRuntimeStatus(state,{
    inspect:async () => [postgres,...resources],
    run:async args => {
      if (args[1]===postgres.Id) return docker(args);
      assert.deepEqual(args.slice(0,3), ['exec','console','dotnet']);
      return {exitCode:0,stdout:'',stderr:''};
    },
  });
  assert.deepEqual(result.errors, errors);
  assert.equal(result.phase, phase);
  assert.equal(result.nodes.length, errors.length ? 0 : 2);
  return result.nodes;
}

test('current instances can confirm the current successful snapshot after restart', async () => {
  const nodes = await expectStatus('Ready');
  assert.ok(nodes.every(n=>n.runtimeConfirmed && !n.publicationAcknowledged && n.acknowledged));
});

for (const [key,value] of [
  ['instanceId','old'], ['releaseId','99999999-9999-4999-8999-999999999999'], ['configVersion',3], ['deploymentSequence',6],
  ['payloadHash','wrong'], ['schemaVersion',2], ['schemaVersion','1'], ['configVersion','4'],
  ['deploymentSequence','7'], ['configVersion',null], ['schemaVersion',[]],
]) {
  test('invalid runtime receipt '+key+'='+JSON.stringify(value)+' is not evidence', async () => {
    await sql(`UPDATE gateway_nodes SET metadata=jsonb_set(metadata,'{runtimeApplication,${key}}','${JSON.stringify(value)}'::jsonb)
      WHERE node_name='local-gateway-a'`);
    await expectStatus('Degraded');
  });
}
for (const [name,change] of [
  ['missing receipt digest', "UPDATE gateway_nodes SET metadata=metadata #- '{runtimeApplication,payloadHash}' WHERE node_name='local-gateway-a'"],
  ['stale heartbeat', "UPDATE gateway_nodes SET last_heartbeat_at=now()-interval '121 seconds' WHERE node_name='local-gateway-a'"],
  ['disabled node', "UPDATE gateway_nodes SET enabled=false WHERE node_name='local-gateway-a'"],
  ['failed release', "UPDATE release_records SET status='Failed'"],
  ['changed snapshot', "UPDATE gateway_config_versions SET snapshot_hash=repeat('b',64)"],
  ['new deployment sequence', 'UPDATE environments SET deployment_sequence=8'],
]) {
  test('runtime receipts cannot override '+name, async () => {
    await sql(change);
    await expectStatus('Degraded');
  });
}

const publication = `
  UPDATE gateway_nodes SET metadata='{}';
  INSERT INTO release_targets SELECT '${release}',id,instance_id FROM gateway_nodes;
  INSERT INTO gateway_acks SELECT node_id,release_id,instance_id,4,7,true,repeat('a',64) FROM release_targets;
`;

test('both frozen targets acknowledged the current successful publication', async () => {
  await sql(publication);
  const nodes = await expectStatus('Ready');
  assert.ok(nodes.every(n=>n.publicationAcknowledged && !n.runtimeConfirmed && n.acknowledged && n.confirmationIssue===null));
});

test('a late second ACK cannot turn a timed-out pipeline publication into Ready', async () => {
  await sql(publication+`
    UPDATE release_records SET status='Failed';
    UPDATE gateway_config_versions SET status='Failed';
    DELETE FROM gateway_acks WHERE instance_id='instance-b';
  `);
  await expectStatus('Degraded');
  await sql(`INSERT INTO gateway_acks SELECT node_id,release_id,instance_id,4,7,true,repeat('a',64)
    FROM release_targets WHERE instance_id='instance-b'`);
  const nodes = await expectStatus('Degraded');
  assert.ok(nodes.every(n=>!n.publicationAcknowledged && !n.acknowledged));
  assert.ok(nodes.every(n=>n.confirmationIssue==='NoSuccessfulRelease'));
});

test('a middle stage stays degraded until a successful retry confirms the next sequence', async () => {
  const query=boundEnvironmentQuery(environment,2);
  const read=async () => JSON.parse((await sql(query)).stdout);
  await sql(publication+`
    UPDATE gateway_nodes SET node_name=replace(node_name,'local','pipeline-stage-2');
    UPDATE release_records SET status='Failed';
    UPDATE gateway_config_versions SET status='Failed';
  `);
  const late=await read();
  assert.equal(late.nodes.length,2);
  assert.equal(gatewayPhase(late),'Degraded');
  assert.ok(late.nodes.every(n=>n.confirmationIssue==='NoSuccessfulRelease'));
  const retry=randomUUID();
  await sql(`
    UPDATE gateway_config_versions SET status='Published';
    UPDATE environments SET deployment_sequence=8;
    UPDATE gateway_nodes SET current_deployment_sequence=8;
    INSERT INTO release_records VALUES('${retry}','${environment}',4,8,'Succeeded');
    INSERT INTO release_targets SELECT '${retry}',id,instance_id FROM gateway_nodes;
  `);
  assert.ok((await read()).nodes.every(n=>n.confirmationIssue==='NoMatchingConfirmation'));
  await sql(`INSERT INTO gateway_acks SELECT node_id,release_id,instance_id,4,8,true,repeat('a',64)
    FROM release_targets WHERE release_id='${retry}'`);
  assert.equal(gatewayPhase(await read()),'Ready');
});

test('missing historical evidence is explained without trusting the ACK alone', async () => {
  await sql(publication+"DELETE FROM gateway_config_versions");
  const nodes=await expectStatus('Degraded');
  assert.ok(nodes.every(n=>n.confirmationIssue==='NoPublishedSnapshot'));
  await sql('ALTER TABLE release_targets RENAME TO old_targets');
  try {
    await expectStatus('Degraded',['Deployment evidence table or column missing; verify runtime schema before inferring readiness']);
  } finally {
    await sql('ALTER TABLE old_targets RENAME TO release_targets');
  }
});

test('a restarted instance and an original target can confirm the same release independently', async () => {
  await sql(`
    INSERT INTO release_targets SELECT '${release}',id,'instance-a' FROM gateway_nodes WHERE instance_id='instance-a';
    INSERT INTO release_targets SELECT '${release}',id,'previous-b' FROM gateway_nodes WHERE instance_id='instance-b';
    INSERT INTO gateway_acks SELECT node_id,release_id,instance_id,4,7,true,repeat('a',64) FROM release_targets;
    UPDATE gateway_nodes SET metadata='{}' WHERE instance_id='instance-a';
  `);
  const nodes = await expectStatus('Ready');
  const a=nodes.find(n=>n.instanceId==='instance-a'), b=nodes.find(n=>n.instanceId==='instance-b');
  assert.ok(a.publicationAcknowledged && !a.runtimeConfirmed);
  assert.ok(!b.publicationAcknowledged && b.runtimeConfirmed);
});

for (const [name,change] of [
  ['instance changed', "UPDATE gateway_acks SET instance_id='old-instance'"],
  ['target missing', "DELETE FROM release_targets WHERE instance_id='instance-b'"],
  ['target instance changed', "UPDATE release_targets SET instance_id='old-instance'"],
  ['ACK failed', 'UPDATE gateway_acks SET success=false'],
  ['ACK is for a different version', 'UPDATE gateway_acks SET config_version=3'],
  ['ACK is for a different sequence', 'UPDATE gateway_acks SET deployment_sequence=6'],
  ['ACK belongs to a different release', 'UPDATE gateway_acks SET release_id=gen_random_uuid()'],
  ['ACK digest mismatch', "UPDATE gateway_acks SET payload_hash=repeat('b',64)"],
  ['release failed, snapshot still published', "UPDATE release_records SET status='Failed'"],
  ['release still publishing', "UPDATE release_records SET status='Publishing'"],
  ['release belongs to another environment', 'UPDATE release_records SET environment_id=gen_random_uuid()'],
  ['release has a different sequence', 'UPDATE release_records SET deployment_sequence=6'],
  ['release has a different version', 'UPDATE release_records SET to_config_version=3'],
  ['snapshot not published', "UPDATE gateway_config_versions SET status='Failed'"],
  ['snapshot belongs to another environment', 'UPDATE gateway_config_versions SET environment_id=gen_random_uuid()'],
  ['missing snapshot digest', 'UPDATE gateway_config_versions SET snapshot_hash=NULL'],
  ['empty digests agree', "UPDATE gateway_config_versions SET snapshot_hash=''; UPDATE gateway_acks SET payload_hash=''"],
]) {
  test('publication cannot confirm readiness when '+name, async () => {
    await sql(publication+change);
    const nodes = await expectStatus('Degraded');
    assert.ok(nodes.some(n=>!n.acknowledged && !n.publicationAcknowledged));
  });
}
