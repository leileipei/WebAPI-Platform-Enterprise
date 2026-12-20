import {randomUUID} from 'node:crypto';
import {withTestCompletion} from './test-completion.mjs';

// These cases must survive filter or trait changes. Leave new untagged cases in the core run.
const scenarios = {
  core: {
    filter: 'Scenario!=Observability&Scenario!=Sso&Scenario!=Settings&Scenario!=Policies&Scenario!=NetworkPolicies',
    env: ['WEBAPI_E2E_OWNER', 'WEBAPI_SOURCE_REVISION'],
    required: [
      'CoreLoopTests.RealApprovedReleaseChangesBothGatewayResponses',
      'CredentialRotationFlowTests.Real_dual_key_rotation_preserves_unrelated_resources_and_counts_authorized_calls',
      'PasswordLifecycleFlowTests.New_local_account_changes_before_business_and_keeps_assigned_scope',
      'SdkPublicationFixtureTests.Legacy_SDK_publish_uses_complete_frozen_preview_and_never_updates_an_unrelated_route',
    ],
  },
  loop: {
    filter: 'FullyQualifiedName~ObservabilityLoopTests',
    env: ['WEBAPI_OBS_EXPECT_EMPTY', 'WEBAPI_SOURCE_REVISION'],
    required: ['ObservabilityLoopTests.RealTwoGatewayCountersLogsAndServerClientSpans'],
  },
  faults: {
    filter: 'FullyQualifiedName~ObservabilityFaultTests',
    env: ['WEBAPI_SOURCE_REVISION'],
    required: ['ObservabilityFaultTests.ActualContainerFaultEvidenceContainsRecoveryAndCoreContinuity'],
  },
  settings: {
    filter: 'Scenario=Settings',
    env: ['WEBAPI_SETTINGS_RESULT_DIRECTORY=/settings-results'],
    required: ['SystemSettingsLoopTests.SettingsChangeRequiresNormalPublishToReachBothGateways'],
  },
  policies: {
    filter: 'Scenario=Policies',
    env: ['WEBAPI_POLICY_RESULT_DIRECTORY=/policy-results'],
    required: ['TrafficPolicyLoopTests.RealDoubleGatewayAndThreeSources'],
  },
};

export async function runEndToEnd(directory, group, compose) {
  if (!Object.hasOwn(scenarios, group)) throw Error('Unknown E2E suite');
  const {filter, env, required} = scenarios[group];
  const requiredTests = required.map(name => 'WebApi.EndToEnd.Tests.' + name);
  // Policy/settings snapshots contain application source only. Supply the logger read-only.
  const tools = group === 'settings' || group === 'policies'
    ? ['-v', import.meta.dirname + ':/workspace/scripts/contracts:ro'] : [];
  await withTestCompletion(directory, randomUUID(), options =>
    compose('run', '--rm', ...options, ...tools, '-e', 'WEBAPI_E2E_COMPLETION=1',
      ...env.flatMap(value => ['-e', value]), 'sdk', 'bash', 'scripts/contracts/run-with-completion.sh',
      'tests/WebApi.EndToEnd.Tests/WebApi.EndToEnd.Tests.csproj', '-c', 'Release', '--filter', filter,
      '--logger', 'console'), {requiredTests});
}
