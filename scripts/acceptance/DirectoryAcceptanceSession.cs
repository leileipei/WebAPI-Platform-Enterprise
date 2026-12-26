using System.Net;
using System.Net.Http.Json;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Http;
using Microsoft.Extensions.Logging;
using WebApi.ConsoleHost;
using WebApi.Gateway;
using WebApi.Gateway.Configuration;
using WebApi.Gateway.Observability;
using WebApi.Gateway.Tests.Support;
using WebApi.Gateway.Workers;
using WebApi.Infrastructure.Governance;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Routing;
using WebApi.Integration.Tests.Support;
using Xunit;

namespace WebApi.Gateway.Tests;

[SupportedOSPlatform("linux")]
public sealed class DirectoryAcceptanceSession
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) {WriteIndented = true};

    [Fact]
    public Task Run() => Start(null,null,null,null);

    internal static Task RunRemaining(string expectedScenario, Func<ApiFixture,IDictionary<string,object?>,List<object>,Task> prepare, Func<GatewayFixture,Task>? tick = null,
        Action<WebApplicationBuilder>? configureControl = null) => Start(expectedScenario,prepare,tick,configureControl);

    private static async Task Start(string? expectedScenario, Func<ApiFixture,IDictionary<string,object?>,List<object>,Task>? prepare, Func<GatewayFixture,Task>? tick,
        Action<WebApplicationBuilder>? configureControl)
    {
        var owner = Guid.Parse(Environment.GetEnvironmentVariable("WEBAPI_PRODUCT_ACCEPTANCE_OWNER")!).ToString();
        var scenario = Environment.GetEnvironmentVariable("WEBAPI_PRODUCT_ACCEPTANCE_SCENARIO");
        if (expectedScenario is null)
            Assert.Contains(scenario, new[] {"roles-directory", "api-catalog", "cluster-directory"});
        else
            Assert.Equal(expectedScenario,scenario);
        var directory = Path.Combine("/evidence", "product-counts-" + owner);
        await using var f = new GatewayFixture();
        var metrics = new HealthVectors(f);
        f.ConfigureGateway = builder => builder.Services.AddSingleton<GatewayHealthObserver>();
        f.ConfigureControl = builder =>
        {
            builder.Configuration["Observability:Enabled"] = "true";
            builder.Configuration["Upstream:RequireExplicitAllowedOrigins"] = "true";
            builder.Services.PostConfigure<HttpClientFactoryOptions>("observability", options =>
                options.HttpMessageHandlerBuilderActions.Add(builder => builder.PrimaryHandler = metrics));
            configureControl?.Invoke(builder);
        };
        await f.InitializeAsync();
        var api = f.Control;
        const string tag = "orders-directory";
        var group = new ApiGroup {ProjectId = api.Project.Id, Name = "订单服务"};
        await using (var db = api.Context())
        {
            var cluster = await db.Set<UpstreamCluster>().SingleAsync(c => c.Id == api.Cluster.Id);
            cluster.HealthCheckEnabled = true;
            cluster.HealthCheckIntervalSec = 5;
            var published = await db.Set<Api>().SingleAsync(a => a.Id == api.Api.Id);
            published.LifecycleStatus = "Active";
            published.GroupId = group.Id;
            db.Add(group);
            var version = await db.Set<ApiVersion>().SingleAsync(a => a.Id == api.Version.Id);
            version.OpenapiDocument = """{"openapi":"3.0.3","info":{"title":"Orders","version":"1.0.0"},"paths":{"/orders":{"get":{"tags":["orders-directory"],"responses":{"200":{"description":"OK"}}}}}}""";
            await db.SaveChangesAsync();
        }
        var target = await f.PublishAsync();
        await f.ApplyBothAsync(target);
        var info = new Dictionary<string,object?> {
            ["owner"] = owner, ["productRevision"] = Environment.GetEnvironmentVariable("WEBAPI_PRODUCT_REVISION"),
            ["organizationId"] = api.Organization.Id, ["projectId"] = api.Project.Id, ["environmentId"] = api.Environment.Id,
            ["apiId"] = api.Api.Id, ["apiVersionId"] = api.Version.Id, ["ownerUserId"] = api.User.Id, ["releaseId"] = target.Envelope.ReleaseId,
            ["groupId"] = group.Id, ["tag"] = tag, ["routeId"] = f.RouteId, ["clusterId"] = api.Cluster.Id,
            ["destinationId"] = api.Destination.Id, ["backendUrls"] = f.BackendUrls
        };
        var accounts = await SeedAccounts(api, info, scenario!);
        if (scenario == "api-catalog" || prepare != null)
            await SeedCatalogSamples(api, info, target.Envelope.ConfigVersion);
        if (prepare != null)
            {
            info["applicationId"] = api.Application.Id;
            await prepare(api,info,accounts);
            Directory.CreateDirectory(Path.Combine(directory, "commands"));
        }
        var nodes = f.Gateways.Select(g => g.Services.GetRequiredService<NodeClient>()).ToArray();
        var stores = f.Gateways.Select(g => g.Services.GetRequiredService<RuntimeGenerationStore>()).ToArray();
        async Task Heartbeat()
        {
            for (var i = 0; i < nodes.Length; i++) await nodes[i].HeartbeatAsync(stores[i], default);
        }
        await Heartbeat();
        var until = DateTimeOffset.UtcNow.AddSeconds(40);
        while (metrics.Observations().Count(o => o.ActiveHealth == "Healthy") < 2 && DateTimeOffset.UtcNow < until)
            await Task.Delay(250);
        var observations = metrics.Observations();
        Assert.Equal(2, observations.Length);
        Assert.All(observations, row => Assert.Equal("Healthy", row.ActiveHealth));
        await Heartbeat();
        info["healthSamples"] = observations;
        info["nodeIds"] = nodes.Select(n => n.NodeId).ToArray();
        using (var scope = api.Services())
            info["effectiveAllowedOrigins"] = UpstreamAddressPolicy.ReadAllowedOrigins(scope.ServiceProvider.GetRequiredService<IConfiguration>());

        await using var console = ConsoleHostApp.Build(["--environment","Development"], builder =>
        {
            builder.WebHost.UseUrls("http://0.0.0.0:18080");
            builder.Configuration["Console:DistDirectory"] = "/console-dist";
            builder.Configuration["Console:ControlPlaneUrl"] = api.Client.BaseAddress!.ToString();
            builder.Logging.ClearProviders();
        });
        await console.StartAsync();
        try
        {
            await Write(directory, "browser-private.json", new {owner, accounts});
            await Write(directory, "context.json", info);
            while (!File.Exists(Path.Combine(directory, "stop")))
            {
                await Heartbeat();
                if (tick != null) await tick(f);
                if (scenario == "cluster-directory")
                    foreach (var gateway in f.Gateways)
                        await gateway.Services.GetRequiredService<NodeMaintenanceWorker>().PollOnceAsync(default);
                await Task.Delay(1200);
            }
        }
        finally { await console.StopAsync(); }
    }

    private static async Task Write(string directory, string name, object data)
    {
        var dest = Path.Combine(directory, name);
        await using (var file = new FileStream(dest + ".tmp", new FileStreamOptions {Mode = FileMode.CreateNew,
            Access = FileAccess.Write, UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite}))
            await JsonSerializer.SerializeAsync(file, data, Json);
        File.Move(dest + ".tmp", dest);
    }

    private static async Task<List<object>> SeedAccounts(ApiFixture api, Dictionary<string,object?> info, string scenario)
    {
        await using var db = api.Context();
        await PermissionCatalog.SeedAsync(db);
        var permissions = await db.Set<Permission>().ToDictionaryAsync(p => p.Code, p => p.Id);
        var writerRole = await db.Set<UserRole>().Where(r => r.UserId == api.User.Id).Select(r => r.RoleId).SingleAsync();
        foreach (var code in new[] {"metrics.read","policy.read","policy.write","gateway.read","gateway.operate"})
            db.Add(new RolePermission {RoleId = writerRole, PermissionId = permissions[code]});
        var other = new Project {OrganizationId = api.Organization.Id, Code = "ZZ_OTHER", Name = "隔离项目"};
        var otherEnv = new EnvironmentRecord {ProjectId = other.Id, Code = "QA", Name = "隔离环境"};
        var hidden = new Api {OrganizationId = api.Organization.Id, ProjectId = other.Id, Code = "HIDDEN_ONLY",
            Name = "隔离项目 API", OwnerUserId = api.User.Id, LifecycleStatus = "Active"};
        db.AddRange(other, otherEnv, hidden);
        info["otherProjectId"] = other.Id;
        info["otherEnvironmentId"] = otherEnv.Id;
        info["otherApiId"] = hidden.Id;
        var accounts = new List<object> {new {name = "writer", api.User.Username, api.Password}};

        Role RoleWith(string code, string name, string[] codes, bool builtin = false)
        {
            var role = new Role {OrganizationId = api.Organization.Id, Code = code, Name = name, IsSystem = builtin};
            db.Add(role);
            foreach (var permission in codes) db.Add(new RolePermission {RoleId = role.Id, PermissionId = permissions[permission]});
            return role;
        }
        void Account(string name, Role role, Guid? project, string mode)
        {
            var password = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
            var user = new UserRecord {Username = "directory-" + name, DisplayName = "验收 " + name, SecurityStamp = Guid.NewGuid().ToString("N")};
            user.PasswordHash = new PasswordHasher<UserRecord>().HashPassword(user, password);
            db.AddRange(user, new UserRole {UserId = user.Id, RoleId = role.Id}, new UserProjectScope {OrganizationId = api.Organization.Id,
                UserId = user.Id, ProjectId = project, AccessMode = mode});
            accounts.Add(new {name,user.Username,password});
        }
        string[] scopeRead = ["organization.read","project.read","environment.read"];
        string[] catalogRead = [..scopeRead,"api.read","api.version.read","api.schema.read","route.read","cluster.read","metrics.read","release.read","policy.read","gateway.read"];
        Account("reader", RoleWith("DirectoryReader","目录只读",catalogRead), api.Project.Id, scenario == "api-catalog" ? "read_write" : "read");
        Account("noRead", RoleWith("DirectoryScopeOnly","项目成员",scopeRead), api.Project.Id, "read_write");
        Account("limited", RoleWith("DirectoryOther","隔离项目查看",catalogRead), other.Id, "read");
        Account("operator", await db.Set<Role>().SingleAsync(r => r.Code == "Operator" && r.OrganizationId == null), api.Project.Id, "read_write");
        if (scenario == "roles-directory")
        {
            var builtin = RoleWith("B05_BUILTIN","B05 内置样本",["api.read"],true);
            var referenced = RoleWith("B05_REFERENCED","B05 在用样本",["api.read"]);
            Account("witness", referenced, api.Project.Id, "read");
            info["builtinRoleId"] = builtin.Id;
            info["referencedRoleId"] = referenced.Id;
        }
        await db.SaveChangesAsync();
        return accounts;
    }

    private static async Task SeedCatalogSamples(ApiFixture api, Dictionary<string,object?> info, long baseline)
    {
        Api Sample(string code, string name, string lifecycle) => new() {OrganizationId = api.Organization.Id, ProjectId = api.Project.Id,
            OwnerUserId = api.User.Id, Code = code, Name = name, LifecycleStatus = lifecycle};
        ApiVersion Version(Api row, string version) => new() {ApiId = row.Id, Version = version, Status = "Draft", ChangeType = "compatible", CreatedBy = api.User.Id};
        var draft = Sample("DRAFT_ONLY","草稿目录样本","Draft");
        var draftVersion = Version(draft,"0.2.0");
        var review = Sample("REVIEW_ONLY","审核目录样本","Draft");
        var reviewVersion = Version(review,"1.1.0-review");
        var deprecated = Sample("DEPRECATED_ONLY","废弃目录样本","Deprecated");
        await using (var db = api.Context())
        {
            db.AddRange(draft,draftVersion,review,reviewVersion,deprecated);
            await db.SaveChangesAsync();
        }
        using var route = await api.WriteAsync(HttpMethod.Post, $"/api/v1/environments/{api.Environment.Id}/routes",
            new {apiVersionId = reviewVersion.Id,routeName = "待审路由",path = "/review-sample", methods = new[] {"GET"},
                clusterId = api.Cluster.Id,priority = 100,enabled = true,timeoutMs = 30000});
        route.EnsureSuccessStatusCode();
        using var release = await ApiFixture.CommandAsync(api.Client, $"/api/v1/environments/{api.Environment.Id}/releases",
            await api.PreviewReleaseRequestAsync(baseline, reviewVersion.Id));
        release.EnsureSuccessStatusCode();
        var releaseId = (await release.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        using var submit = await ApiFixture.CommandAsync(api.Client,$"/api/v1/releases/{releaseId}/submit");
        submit.EnsureSuccessStatusCode();
        info["draftApiId"] = draft.Id;
        info["draftVersionId"] = draftVersion.Id;
        info["reviewApiId"] = review.Id;
        info["reviewVersionId"] = reviewVersion.Id;
        info["reviewReleaseId"] = releaseId;
        info["deprecatedApiId"] = deprecated.Id;
    }

    // Only the Prometheus transport is adapted. Values, process identities, targets and timestamps come from live YARP.
    private sealed class HealthVectors(GatewayFixture fixture) : HttpMessageHandler
    {
        public DestinationObservation[] Observations() => fixture.Gateways.Where(g => g != null)
            .SelectMany(g => g.Services.GetRequiredService<GatewayHealthObserver>().Read()).ToArray();
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (request.RequestUri?.AbsolutePath != "/api/v1/query" ||
                !Uri.UnescapeDataString(request.RequestUri.Query).Contains("webapi_destination_health_component",StringComparison.Ordinal))
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.ServiceUnavailable));
            var rows = from g in fixture.Gateways where g != null
                       let instance = g.Services.GetRequiredService<GatewaySettings>().InstanceId
                       from row in g.Services.GetRequiredService<GatewayHealthObserver>().Read()
                       from component in new[] {("active", row.ActiveHealth), ("passive", row.PassiveHealth)}
                       select new {metric = new Dictionary<string,string> {
                           ["service_instance_id"] = row.NodeName, ["webapi_environment_id"] = row.EnvironmentId.ToString(),
                           ["webapi_node_instance"] = instance.ToString(), ["webapi_deployment_sequence"] = row.Sequence.ToString(),
                           ["webapi_cluster_id"] = row.ClusterId.ToString(), ["webapi_destination_id"] = row.DestinationId.ToString(),
                           ["webapi_health_target"] = row.TargetFingerprint, ["webapi_health_component"] = component.Item1},
                           value = new object[] {row.ObservedAt.ToUnixTimeSeconds(),component.Item2 switch {"Healthy"=>"1","Unhealthy"=>"0","Disabled"=>"-2",_=>"-1"}}};
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) {Content = JsonContent.Create(new {status="success",data=new {resultType="vector",result=rows.ToArray()}})});
        }
    }
}
