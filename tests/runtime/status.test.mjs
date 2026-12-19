import test from 'node:test';
import assert from 'node:assert/strict';
import {deriveRuntimeStatus, getRuntimeStatus} from '../../scripts/runtime/status.mjs';
import {runtimeServices} from '../../scripts/runtime/lifecycle.mjs';
const names=['postgres','redis','collector','prometheus','loki','tempo','control-plane','worker','console','gateway-a','gateway-b'];const services=names.map(name=>({name,state:'Running',health:'healthy'}));const sources=['collector','prometheus','loki','tempo'].map(name=>({name,state:'Available'}));const state={schemaVersion:1,projectName:'webapi-enterprise-local',binding:{environmentId:'11111111-1111-4111-8111-111111111111'},releaseId:'a'.repeat(40)};const nodes=['a','b'].map(n=>({name:'local-gateway-'+n,instanceId:n,desiredVersion:2,currentVersion:2,desiredSequence:3,currentSequence:3,acknowledged:true,enabled:true,fresh:true,reportedStatus:'Ready'}));
test('statusSeparatesLiveRegisteredAndReady',()=>{assert.equal(deriveRuntimeStatus(state,{services,sources,nodes:nodes.map(n=>({...n,currentVersion:0,acknowledged:false})),environmentStatus:'Active'}).phase,'Registered');assert.equal(deriveRuntimeStatus(state,{services,sources,nodes,environmentStatus:'Active'}).phase,'Ready');assert.equal(deriveRuntimeStatus(state,{services,sources,nodes:nodes.map(n=>({...n,acknowledged:false})),environmentStatus:'Active'}).phase,'Degraded');assert.equal(deriveRuntimeStatus(state,{services,sources,nodes,environmentStatus:'Disabled'}).phase,'Degraded');});
test('missingNodeCannotClaimRegistered',()=>{assert.equal(deriveRuntimeStatus(state,{services,sources,nodes:[],environmentStatus:'Active'}).phase,'Degraded');});
test('missingSourcesOrStaleNodeCannotBeReady',()=>{assert.equal(deriveRuntimeStatus(state,{services,sources:sources.map(s=>({...s,state:'Unavailable'})),nodes,environmentStatus:'Active'}).phase,'Degraded');assert.equal(deriveRuntimeStatus(state,{services,sources,nodes:[{...nodes[0],fresh:false},nodes[1]],environmentStatus:'Active'}).phase,'Degraded');});
test('pendingConfigurationCannotBorrowOldHealthyAckToClaimReady',()=>{assert.equal(deriveRuntimeStatus({...state,bindingPhase:'Validated'},{services,sources,nodes,environmentStatus:'Active'}).phase,'Degraded');});
test('loginProtectionUnknownOrProxyDriftCannotClaimReady',()=>{for(const loginProtection of [{supported:true,state:'Unknown'},{supported:true,state:'Degraded'}])assert.equal(deriveRuntimeStatus(state,{services,sources,nodes,environmentStatus:'Active',loginProtection}).phase,'Degraded');assert.equal(deriveRuntimeStatus(state,{services,sources,nodes,environmentStatus:'Active',loginProtection:{supported:true,state:'Ready'}}).phase,'Ready');});

async function inspectStatus(changes) {
  const runtime = {...state, ownerId: '11111111-2222-4333-8444-555555555555'};
  const resources = runtimeServices(runtime).map(name => ({
    Kind: 'container', Id: name,
    State: {Running: true, Status: 'running', ...changes[name]},
    Config: {
      Labels: {'com.docker.compose.service': name, 'com.docker.compose.project': runtime.projectName,
        'com.webapi.runtime.owner': runtime.ownerId},
      Healthcheck: name === 'control-plane' ? {Test: ['CMD', 'probe']} : undefined,
    },
  }));
  const probes = [];
  const result = await getRuntimeStatus(runtime, {
    inspect: async () => resources,
    run: async ([, name, command]) => {
      probes.push(name);
      return {exitCode: 0, stdout: command === 'psql' ? JSON.stringify({environmentStatus: 'Active', nodes}) : ''};
    },
  });
  return {...result, probes};
}

const healthyPlane = {'control-plane': {Health: {Status: 'healthy'}}};
test('a running worker without a health check can be ready alongside healthy services', async () => {
  assert.equal((await inspectStatus(healthyPlane)).phase, 'Ready');
});
for (const status of ['starting', 'unhealthy', 'unknown', undefined]) {
  test('the configured control plane check must be healthy, got ' + status, async () => {
    const plane = status === undefined ? {} : {Health: {Status: status}};
    assert.equal((await inspectStatus({'control-plane': plane})).phase, 'Degraded');
  });
}
for (const [name, flags, expected] of [
  ['worker', {Paused: true, Status: 'paused'}, 'paused'],
  ['worker', {Restarting: true, Status: 'restarting'}, 'restarting'],
  ['worker', {Status: 'restarting'}, 'restarting'],
  ['console', {Paused: true, Health: {Status: 'healthy'}}, 'paused'],
  ['postgres', {Restarting: true}, 'restarting'],
]) {
  test(name + ' cannot pass as running while ' + JSON.stringify(flags), async () => {
    const result = await inspectStatus({...healthyPlane, [name]: flags});
    assert.equal(result.phase, 'Degraded');
    assert.equal(result.services.find(s => s.name === name).state, expected);
    assert.ok(!result.probes.includes(name));
  });
}
test('pausing all services does not imply a completed stop', async () => {
  const all = flags => Object.fromEntries(names.map(name => [name, flags]));
  assert.equal((await inspectStatus(all({Paused: true, Status: 'paused'}))).phase, 'Degraded');
  assert.equal((await inspectStatus(all({Running: false, Status: 'exited'}))).phase, 'Stopped');
});
