import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

// Supplemental evidence only. Presentation, actions, and negative results retain
// their own browser assertions even when a related native test passed.
const anchors=[
  ['GovernanceTests.EmailUsernameCanBeCreatedAndAuthenticated','P01-C01 P01-A01 P01-S01 P34-A01'],
  ['SsoPublicDiscoveryTests.PublicDtoHasOnlyThreeFieldsAndExplicitOrganizationEntry','P01-C02 P01-P01 P39-C01'],
  ['PasswordRequiredSessionTests.Restricted_cookie_cannot_read_or_export','P01-C03 P01-S05'],
  ['PasswordLifecycleTests.Successful_change_restores_permissions_and_never_persists_secrets','P01-A03'],
  ['LoginProtectionPipelineTests.TwoHostsShareAccountBudgetSuccessDoesNotResetAndDenialDoesNotHash','P01-C04 P01-S02 P01-S03'],
  ['OidcProtocolTests.LoginReturnsToRequestedConsolePage','P01-A02'],
  ['OidcProtocolTests.UnknownBindingReturnsSanitizedLoginRedirectAndMarksAttemptFailed','P01-S04'],
  ['GovernanceScopeTreeTests.TreeAndProjectsReadOnlyVisibleRowsAsUnrelatedCatalogGrows','P01-P02 P02-C01 P02-A01 P02-P01 P03-C01 P03-S01 P04-C01'],
  ['ApprovalInboxTests.RoleChangeMatchesA1Eligibility','P02-C07 P02-P02'],
  ['AlertListQueryTests.AlertListsKeepEnvironmentIsolationAndObserveGrantRevocation','P02-C08 P02-S01'],
  ['GovernanceDirectoryWorkflowTests.Administrator_handover_is_organization_local_and_keeps_the_last_ready_administrator','P03-C04 P03-S03'],
  ['GovernanceTests.ReadonlyScopeCannotWrite','P03-P01 P04-P01 P05-P01 P37-S01'],
  ['GovernanceDirectoryWorkflowTests.Platform_user_detail_summaries_and_project_handover_use_real_revisions','P04-C02 P04-A03 P34-C01 P34-C02 P34-C03'],
  ['EnvironmentApiAccessTests.DesiredSnapshotIsNotAdvertisedAsNodeConfirmedRunning','P05-C05'],
  ['GovernanceFreshEnvironmentTests.NewEnvironmentRecordsFreshOriginInItsCreationTransaction','P05-A01'],
  ['GovernanceTests.ActiveReleasePreventsDisablingProjectOrEnvironment','P05-S02'],
  ['GovernanceTests.LastActivePlatformAdminProtected','P34-S01'],
  ['SsoExternalIdentityTests.PasswordAndPermissionPayloadsAreRejectedAndSsoCannotUsePasswordLogin','P34-C04 P34-S02'],
  ['PasswordResetTests.Sso_disabled_and_self_resets_are_denied','P34-S02'],
  ['PasswordResetTests.Reset_invalidates_old_session_and_requires_temporary_login_change','P34-A03'],
  ['PasswordResetTests.Nonplatform_and_restricted_actors_cannot_reset','P34-P01'],
  ['SystemSettingsConsumerTests.LoginAndDisableShareConsistentLockOrder','P34-A02'],
  ['OrganizationRoleCatalogTests.PlatformCatalogIncludesAllRolesForUserAssignmentAndExplicitOrganizationStillFilters','P34-A04'],
  ['OrganizationRoleCatalogTests.OrganizationManagerCanReopenAndEditTheCompletePermissionSelection','P36-C01 P36-A01 P36-A02'],
  ['OrganizationRoleCatalogTests.OrganizationCatalogsEnforceCurrentRoleAndDataScope','P36-P01'],
  ['GovernanceTests.ScopeUnionAllowsEnvironmentWriteWithoutBroadeningOrganizationWrite','P37-C02 P37-C03 P37-S01'],
  ['GovernanceTests.RevokedScopeBlocksExistingSession','P37-A01'],
  ['GovernanceTests.AuditFiltersByExactTraceAndResourceWithinAuthorizedQuery','P38-C01 P38-C03 P38-C04 P38-A01'],
  ['SystemSettingsAuditExportTests.ExportMatchesListScopeUnion','P38-C05 P38-A02'],
  ['SystemSettingsAuditExportTests.ExportRequiresPermissionAndEnabledFlag','P38-P01'],
  ['PasswordLifecycleTests.Successful_change_restores_permissions_and_never_persists_secrets','P38-S01'],
  ['SsoProviderCommandTests.NameAndDefaultOnlyChangeRevision','P39-A01 P39-A02'],
  ['SsoIdentityAdmissionTests.ClaimsOnlySynchronizePresentProfileStringsAndReadActualTtl','P39-C03'],
  ['SsoProviderTestTests.TestCannotAuthorizeDifferentRevision','P39-C04 P39-A03 P39-A04'],
  ['SsoProviderTestTests.EnableRequiresAvailableLocalAdministrator','P39-S02'],
  ['SsoProviderCommandTests.GovernanceRequiresRealPlatformAuthority','P39-P01'],
  ['SystemSettingsCommandTests.ReferencesNeverLeaveReadPreviewProblemsOrAudit','P40-C02'],
  ['SystemSettingsCommandTests.PreviewAndValidateDoNotWriteOrConnect','P40-C03 P40-C04'],
  ['SystemSettingsPersistenceTests.SavedValuesSurviveNewServiceScope','P40-A01'],
  ['NotificationApiTests.WebhookTestUsesRealSignedTlsTransportAndReceiptsDoNotExposeBodyOrTarget','P40-A02'],
  ['SystemSettingsCommandTests.ConfirmationIsBoundAndExpires','P40-S01'],
  ['SystemSettingsCommandTests.AllEndpointsRequireRealPlatformPermission','P40-P01'],
];

export async function nativeEvidence(revision,directory) {
  if(!directory)return {};
  const bytes=await fs.readFile(path.join(directory,'integration.json')), receipt=JSON.parse(bytes);
  if(receipt.productRevision!==revision||receipt.failed!==0||receipt.skipped!==0||receipt.passed!==receipt.executed.length)
    throw Error('Unbound or incomplete integration regression receipt.');
  const sha256=createHash('sha256').update(bytes).digest('hex'), result={};
  for(const [short,ids] of anchors){
    const name='WebApi.Integration.Tests.'+short;
    const cases=receipt.executed.filter(test=>test===name||test.startsWith(name+'(')).length;
    if(!cases)continue;
    for(const id of ids.split(' ')){
      result[id]??={receipt:'integration.json',sha256,methods:[]};
      result[id].methods.push({name,passedCases:cases});
    }
  }
  return result;
}
