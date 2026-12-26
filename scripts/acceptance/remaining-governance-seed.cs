using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Net;
using System.Text.Json;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using WebApi.Infrastructure.Notifications;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Integration.Tests.Support;
using Xunit;

namespace WebApi.Gateway.Tests;

[SupportedOSPlatform("linux")]
public sealed class RemainingGovernanceSession
{
    private sealed class ReceiverDns : INotificationDnsResolver
    {
        public Task<IPAddress[]> ResolveAsync(string host, CancellationToken ct) =>
            Task.FromResult(host is "hook.fixture.test" or "smtp.fixture.test" ? new[] {IPAddress.Loopback} : Array.Empty<IPAddress>());
    }

    [Fact]
    public async Task Run()
    {
        await using var receiver = new NotificationTransportFixture();
        await receiver.InitializeAsync();
        var owner = Guid.Parse(Environment.GetEnvironmentVariable("WEBAPI_PRODUCT_ACCEPTANCE_OWNER")!).ToString();
        var directory = Path.Combine("/evidence", "product-counts-" + owner);
        var written = new HashSet<Guid>();
        await DirectoryAcceptanceSession.RunRemaining("remaining-governance", async (api, info, accounts) =>
        {
            await RemainingGovernanceSeed.PrepareAsync(api, info, accounts);
            info["webhookUrl"] = receiver.WebhookUrl.AbsoluteUri;
        }, async fixture =>
        {
            using var scope = fixture.Control.Services();
            await scope.ServiceProvider.GetRequiredService<NotificationDispatcher>().DispatchNextAsync("gov-" + owner);
            foreach (var receipt in receiver.WebhookJournal.Webhook)
            {
                if (receipt.DeliveryId is not Guid id || !written.Add(id)) continue;
                var dest = Path.Combine(directory, "governance-webhook-" + id + ".json");
                await using (var file = new FileStream(dest + ".tmp", new FileStreamOptions {Mode = FileMode.CreateNew,
                    Access = FileAccess.Write, UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite}))
                    await JsonSerializer.SerializeAsync(file, new {owner, id, receipt.Tls, receipt.SignatureValid,
                        receipt.ReplyCode, receipt.RemoteAccepted, receipt.BodyHash}, new JsonSerializerOptions(JsonSerializerDefaults.Web));
                File.Move(dest + ".tmp", dest);
            }
        }, builder =>
        {
            receiver.ConfigureNotifications(builder.Configuration);
            builder.Configuration["DataProtection:KeysDirectory"] = Path.Combine(Path.GetDirectoryName(receiver.RootCertificatePath)!, "keys");
            builder.Configuration["DataProtection:ApplicationName"] = "GovernanceAcceptance-" + owner;
            builder.Services.AddSingleton<INotificationDnsResolver, ReceiverDns>();
        });
    }
}

public static class RemainingGovernanceSeed
{
    public static async Task PrepareAsync(ApiFixture api, IDictionary<string, object?> info, List<object> accounts)
    {
        var idpOrigin = Environment.GetEnvironmentVariable("WEBAPI_GOV_IDP_ORIGIN")!;
        var issuer = Environment.GetEnvironmentVariable("WEBAPI_GOV_IDP_ISSUER")!;
        Assert.Equal("localhost", new Uri(idpOrigin).Host);
        Assert.Equal(idpOrigin + "/realms/remaining-governance", issuer);
        Assert.True(Guid.TryParse(Environment.GetEnvironmentVariable("WEBAPI_GOV_IDP_SUBJECT"), out var subject));
        info["idpOrigin"] = idpOrigin;
        info["idpIssuer"] = issuer;
        info["idpSubject"] = subject;
        info["idpSecretSha256"] = Convert.ToHexStringLower(SHA256.HashData(
            await File.ReadAllBytesAsync("/run/governance/client-secret")));
        var idpPassword = await File.ReadAllTextAsync("/run/governance/idp-account");
        accounts.Add(new {name = "idp", username = "governance-idp", password = idpPassword});
        await using var db = api.Context();
        var builtins = await db.Set<Role>().Where(r => r.OrganizationId == null && r.IsSystem).ToDictionaryAsync(r => r.Code);
        var permissionIds = await db.Set<Permission>().ToDictionaryAsync(p => p.Code, p => p.Id);
        var custom = new Role {Code = "GOV_MATRIX", Name = "验收矩阵角色", OrganizationId = api.Organization.Id};
        db.Add(custom);
        foreach (var code in new[] {"organization.read", "project.read", "environment.read", "api.version.read"})
            db.Add(new RolePermission {RoleId = custom.Id, PermissionId = permissionIds[code]});
        info["matrixRoleId"] = custom.Id;
        info["viewerRoleId"] = builtins["Viewer"].Id;
        info["policyId"] = api.ApprovalFlow.Id;
        var alternatePolicy = new ApprovalFlow {OrganizationId = api.Organization.Id, Name = "隔离第二审批模板", ScopeType = "environment"};
        db.Add(alternatePolicy);
        db.AddRange(new ApprovalStep {FlowId = alternatePolicy.Id, StepOrder = 1, RoleCode = "ApiApprover", RequiredCount = 1},
            new ApprovalStep {FlowId = alternatePolicy.Id, StepOrder = 2, RoleCode = "SecurityReviewer", RequiredCount = 1});
        info["alternatePolicyId"] = alternatePolicy.Id;

        UserRecord Account(string name, Role? role, Guid? project = null, bool grant = true, string mode = "read", bool first = false)
        {
            var user = new UserRecord {Username = "gov-" + name, DisplayName = "治理验收 " + name,
                SecurityStamp = Guid.NewGuid().ToString("N"), MustChangePassword = first};
            var password = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
            user.PasswordHash = new PasswordHasher<UserRecord>().HashPassword(user, password);
            db.Add(user);
            if (role != null) db.Add(new UserRole {RoleId = role.Id, UserId = user.Id});
            if (grant) db.Add(new UserProjectScope {UserId = user.Id, OrganizationId = api.Organization.Id, ProjectId = project, AccessMode = mode});
            accounts.Add(new {name, user.Username, password});
            info[name + "UserId"] = user.Id;
            return user;
        }
        Account("platform", builtins["PlatformAdmin"], mode:"read_write");
        Account("orgadmin", builtins["OrganizationAdmin"], mode:"read_write");
        Account("projectadmin", builtins["ProjectAdmin"], api.Project.Id, mode:"read_write");
        Account("viewer", builtins["Viewer"], api.Project.Id);
        Account("approver", builtins["ApiApprover"], api.Project.Id, mode:"read_write");
        Account("noscope", builtins["Viewer"], grant:false);
        Account("first", builtins["Viewer"], api.Project.Id, first:true);
        Account("badlogin", builtins["Viewer"], api.Project.Id);
        Account("lockboundary", builtins["Viewer"], api.Project.Id);
        Account("scopeuser", custom, grant:false);
        var candidate = Account("candidate", builtins["Viewer"], api.Project.Id);
        var otherOrg = new Organization {Code = "GOV_OTHER", Name = "隔离第二组织"};
        var disabled = new Project {OrganizationId = api.Organization.Id, Code = "GOV_INACTIVE", Name = "验收停用项目", OwnerUserId = candidate.Id, Status = "Disabled"};
        var env = new EnvironmentRecord {ProjectId = disabled.Id, Code = "TEST", Name = "停用项目测试环境"};
        var disabledApi = new Api {OrganizationId = api.Organization.Id, ProjectId = disabled.Id,
            Code = "GOV_DISABLED", Name = "停用项目 API", OwnerUserId = candidate.Id};
        var disabledVersion = new ApiVersion {ApiId = disabledApi.Id, Version = "1.0", Status = "Draft", ChangeType = "compatible", CreatedBy = candidate.Id};
        db.AddRange(otherOrg, disabled, env, disabledApi, disabledVersion);
        info["secondOrganizationId"] = otherOrg.Id;
        info["disabledProjectId"] = disabled.Id;
        info["disabledEnvironmentId"] = env.Id;
        info["disabledVersionId"] = disabledVersion.Id;

        // This separate, explicitly enabled provider lacks its deployment alias. It
        // supplies an unavailability case without changing the working IdP or DNS.
        var dormant = new SsoProvider {Name = "隔离不可用身份源", OrganizationId = otherOrg.Id, Issuer = issuer,
            ClientId = "offline-client", SecretRef = "file://sso/unconfigured", Enabled = true, IsDefault = true};
        var ssoUser = new UserRecord {Username = "gov-sso", DisplayName = "治理验收 SSO", AuthSource = "sso", SecurityStamp = Guid.NewGuid().ToString("N")};
        db.AddRange(dormant, ssoUser, new UserExternalIdentity {UserId = ssoUser.Id, ProviderId = dormant.Id,
            Issuer = issuer, Subject = Guid.NewGuid().ToString()});
        info["dormantProviderId"] = dormant.Id;
        info["ssoUserId"] = ssoUser.Id;
        var alertRule = new AlertRule {OrganizationId = api.Organization.Id, ProjectId = api.Project.Id, EnvironmentId = api.Environment.Id,
            Name = "治理工作台样本", NormalizedName = "治理工作台样本", Metric = "request_rps", Expression = "> 1",
            TargetType = "Environment", CreatedBy = api.User.Id, UpdatedBy = api.User.Id};
        var alert = new AlertEvent {RuleId = alertRule.Id, RuleRevision = 1, LogicRevision = 1, OrganizationId = api.Organization.Id,
            ProjectId = api.Project.Id, EnvironmentId = api.Environment.Id, ResourceKey = "environment", ResourceType = "Environment",
            OccurrenceNo = 1, Message = "隔离验收工作台告警", RuleSummary = "受控样本", EvaluationState = "Known"};
        db.AddRange(alertRule, alert);
        info["workbenchAlertId"] = alert.Id;
        await db.SaveChangesAsync();
    }
}
