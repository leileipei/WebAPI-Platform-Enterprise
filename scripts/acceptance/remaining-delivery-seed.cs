using System.Net.Http.Json;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using WebApi.Contracts.Policies;
using WebApi.Gateway.Configuration;
using WebApi.Gateway.Tests.Support;
using WebApi.Gateway.Workers;
using WebApi.Infrastructure.Gateway;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Releases;
using WebApi.Integration.Tests.Support;
using Xunit;

namespace WebApi.Gateway.Tests;

[SupportedOSPlatform("linux")]
public sealed class RemainingDeliverySession
{
    [Fact]
    public Task Run() => DirectoryAcceptanceSession.RunRemaining("remaining-delivery", RemainingDeliverySeed.PrepareAsync, RemainingDeliverySeed.TickAsync);
}

[SupportedOSPlatform("linux")]
public static class RemainingDeliverySeed
{
    private static readonly string[] Commands = ["probe-active", "probe-disabled", "first-ack", "second-ack", "rollback-acks", "deadline-first-ack"];
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public static async Task PrepareAsync(ApiFixture api, IDictionary<string, object?> info, List<object> accounts)
    {
        info["commandNames"] = Commands;
        info["applicationId"] = api.Application.Id;
        await using (var db = api.Context())
        {
            var permissions = await db.Set<Permission>().ToDictionaryAsync(x => x.Code, x => x.Id);
            var actorRole = await db.Set<UserRole>().Where(x => x.UserId == api.User.Id).Select(x => x.RoleId).SingleAsync();
            if (!await db.Set<RolePermission>().AnyAsync(x => x.RoleId == actorRole && x.PermissionId == permissions["gateway.config.read"]))
                db.Add(new RolePermission {RoleId = actorRole, PermissionId = permissions["gateway.config.read"]});
            var readRole = new Role {OrganizationId = api.Organization.Id, Code = "DeliveryAcceptanceReader", Name = "交付查阅"};
            db.Add(readRole);
            foreach (var code in new[] {"organization.read","project.read","environment.read","policy.read","route.read","api.read","api.version.read","app.read","release.read","gateway.config.read"})
                db.Add(new RolePermission {RoleId = readRole.Id, PermissionId = permissions[code]});
            var roles = await db.Set<Role>().Where(x => x.OrganizationId == null && (x.Code == "ApiApprover" || x.Code == "SecurityReviewer")).ToDictionaryAsync(x => x.Code);
            void AddAccount(string name, Role role, string mode = "read_write")
            {
                var password = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
                var user = new UserRecord {Username = "delivery-" + name, DisplayName = "交付 " + name, SecurityStamp = Guid.NewGuid().ToString("N")};
                user.PasswordHash = new PasswordHasher<UserRecord>().HashPassword(user,password);
                db.AddRange(user,new UserRole {UserId = user.Id, RoleId = role.Id},new UserProjectScope {UserId = user.Id, OrganizationId = api.Organization.Id, ProjectId = api.Project.Id, AccessMode = mode});
                accounts.Add(new {name,user.Username,password});
            }
            AddAccount("deliveryReader",readRole);
            AddAccount("deliveryApprover",roles["ApiApprover"]);
            AddAccount("deliveryPeer",roles["ApiApprover"]);
            AddAccount("deliverySecurity",roles["SecurityReviewer"]);
            var primary = await db.Set<ApplicationCredential>().SingleAsync(x=>x.ApplicationId==api.Application.Id);
            info["originalCredentialId"] = primary.Id;
            await db.SaveChangesAsync();
        }
        using var projectPolicy = await api.WriteAsync(HttpMethod.Post,$"/api/v1/projects/{api.Project.Id}/policies",new SavePolicyRequest("交付生产超时","timeout","{\"timeoutMs\":4500}"));
        projectPolicy.EnsureSuccessStatusCode();
        var policy = (await projectPolicy.Content.ReadFromJsonAsync<PolicyDto>())!;
        info["deliveryPolicyId"] = policy.Id;
        using var sharedPolicy = await api.WriteAsync(HttpMethod.Post,$"/api/v1/organizations/{api.Organization.Id}/policies", new SavePolicyRequest("交付共享停用超时","timeout","{\"timeoutMs\":8500}",false));
        sharedPolicy.EnsureSuccessStatusCode();
        info["sharedPolicyId"] = (await sharedPolicy.Content.ReadFromJsonAsync<PolicyDto>())!.Id;
        using var addRoute = await api.WriteAsync(HttpMethod.Post,$"/api/v1/environments/{api.Environment.Id}/routes",new {apiVersionId = info["draftVersionId"],routeName = "交付策略路由",path = "/delivery-timeouts",methods = new[]{"GET"},clusterId = api.Cluster.Id,priority = 110,enabled = true,timeoutMs = 30000,requireApiKey = true});
        addRoute.EnsureSuccessStatusCode();
        var route = await addRoute.Content.ReadFromJsonAsync<JsonElement>();
        var routeId = route.GetProperty("id").GetGuid();
        info["deliveryRouteId"] = routeId;
        using var bind = await api.WriteAsync(HttpMethod.Put,$"/api/v1/routes/{routeId}/policies",new SaveRoutePoliciesRequest([new(policy.Id,0)]),$"\"{route.GetProperty("revision").GetInt64()}\"");
        bind.EnsureSuccessStatusCode();
        using var expired = await api.WriteAsync(HttpMethod.Post,$"/api/v1/applications/{api.Application.Id}/credentials",new {validFrom = DateTimeOffset.UtcNow.AddDays(-4),expiresAt = DateTimeOffset.UtcNow.AddDays(-1)});
        expired.EnsureSuccessStatusCode();
        info["expiredCredentialId"] = (await expired.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("credential").GetProperty("id").GetGuid();
        await PrepareRiskAsync(api,info);
    }

    private static async Task PrepareRiskAsync(ApiFixture api, IDictionary<string,object?> info)
    {
        var version = new ApiVersion {ApiId = api.Api.Id, Version = "2.0-risk", CreatedBy = api.User.Id, Status = "Draft", ChangeType = "breaking", SourceFormat = "json",
            OpenapiDocument = """{"openapi":"3.0.3","info":{"title":"Orders","version":"2.0-risk"},"paths":{}}"""};
        long fromRevision, baseline;
        await using (var db = api.Context())
        {
            fromRevision = await db.Set<ApiVersion>().Where(v=>v.Id==api.Version.Id).Select(v=>v.Revision).SingleAsync();
            baseline = (await db.Set<EnvironmentRecord>().SingleAsync(e=>e.Id==api.Environment.Id)).DesiredConfigVersion!.Value;
            db.Add(version);
            db.Add(new ApiParameter {ApiVersionId = version.Id,Location = "query",Name = "warehouse",DataType = "string",Required = true,Schema = """{"type":"string"}"""});
            await db.SaveChangesAsync();
        }
        using var compare = await ApiFixture.CommandAsync(api.Client,$"/api/v1/apis/{api.Api.Id}/version-comparisons",new {fromVersionId = api.Version.Id,toVersionId = version.Id,expectedFromRevision = fromRevision,expectedToRevision = version.Revision});
        compare.EnsureSuccessStatusCode();
        var report = await compare.Content.ReadFromJsonAsync<JsonElement>();
        var comparison = report.GetProperty("report");
        var coverage = comparison.GetProperty("coverage").GetString();
        var breaking = comparison.GetProperty("counts").GetProperty("breaking").GetInt32();
        var issueCodes = comparison.GetProperty("coverageIssues").EnumerateArray().Select(i=>i.GetProperty("code").GetString());
        Assert.True(coverage != "Invalid" && breaking > 0,
            $"Expected a reviewable breaking comparison; coverage={coverage}, breaking={breaking}, issues={string.Join(",",issueCodes)}.");
        using var risk = await ApiFixture.CommandAsync(api.Client,$"/api/v1/version-comparisons/{report.GetProperty("id").GetGuid()}/reviews",new {expectedReportHash = report.GetProperty("reportHash").GetString(),decision = "AcceptedRisk",comment = "隔离样本：订单契约移除操作，已登记兼容性影响",confirmRisk = true});
        risk.EnsureSuccessStatusCode();
        var riskId = (await risk.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var preview = await api.PreviewReleaseRequestAsync(baseline,version.Id);
        using var create = await ApiFixture.CommandAsync(api.Client,$"/api/v1/environments/{api.Environment.Id}/releases",new {preview.BaseConfigVersion,preview.VersionIds,preview.ResourceRevisions,riskReviewIds = new[]{riskId}});
        create.EnsureSuccessStatusCode();
        var id = (await create.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        using var submit = await ApiFixture.CommandAsync(api.Client,$"/api/v1/releases/{id}/submit");
        submit.EnsureSuccessStatusCode();
        info["deliveryRiskReleaseId"] = id;
        info["deliveryRiskReviewId"] = riskId;
    }

    public static async Task TickAsync(GatewayFixture fixture)
    {
        var owner = Guid.Parse(Environment.GetEnvironmentVariable("WEBAPI_PRODUCT_ACCEPTANCE_OWNER")!).ToString();
        var directory = Path.Combine("/evidence","product-counts-" + owner,"commands");
        foreach (var name in Commands)
        {
            var command = Path.Combine(directory,name);
            if (!File.Exists(command) || File.Exists(command + ".json")) continue;
            object result;
            if (name.StartsWith("probe-", StringComparison.Ordinal))
            {
                await using var db = fixture.Control.Context();
                var application = await db.Set<ApplicationRecord>().AsNoTracking().SingleAsync(a=>a.Id==fixture.Control.Application.Id);
                var probes = new List<object>();
                for (var i=0;i<fixture.Gateways.Length;i++)
                {
                    using var request = await fixture.RequestAsync(i);
                    using var anonymous = await fixture.Clients[i].GetAsync("/orders");
                    var generation = fixture.Gateways[i].Services.GetRequiredService<RuntimeGenerationStore>().Current!;
                    probes.Add(new {node = i, authenticatedStatus = (int)request.StatusCode, anonymousStatus = (int)anonymous.StatusCode, generation.Envelope.ConfigVersion, generation.Envelope.DeploymentSequence});
                }
                result = new {applicationId = application.Id, application.Status, application.Revision, probes};
            }
            else
            {
                using var scope = fixture.Control.Services();
                await scope.ServiceProvider.GetRequiredService<PublishCoordinator>().BuildNextAsync();
                var acknowledgements = new List<object>();
                foreach (var i in name switch {"first-ack" or "deadline-first-ack" => new[]{0}, "second-ack" => new[]{1}, _ => new[]{0,1}})
                {
                    var services = fixture.Gateways[i].Services;
                    var desired = await services.GetRequiredService<NodeClient>().DesiredAsync(default);
                    if (desired == null) throw new InvalidOperationException("No desired snapshot for requested delivery check");
                    var activation = await services.GetRequiredService<ConfigWatcher>().AcceptAsync(desired);
                    acknowledgements.Add(new {node = i, desired.Envelope.ReleaseId, desired.Envelope.ConfigVersion, desired.Envelope.DeploymentSequence, activation.Applied, activation.ErrorCode});
                }
                result = new {acknowledgements};
            }
            await File.WriteAllTextAsync(command + ".tmp", JsonSerializer.Serialize(new {owner,result},Json));
            File.Move(command + ".tmp",command + ".json");
        }
        if (File.Exists(Path.Combine(directory,"deadline-first-ack.json")))
        {
            using var cleanup = fixture.Control.Services();
            await cleanup.ServiceProvider.GetRequiredService<ReleaseTimeoutService>().ExpireAsync();
        }
    }
}
