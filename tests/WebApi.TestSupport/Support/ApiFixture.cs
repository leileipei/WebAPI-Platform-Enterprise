using System.Net;
using System.Net.Http.Json;
using System.Diagnostics;
using WebApi.Contracts.Releases;
using System.Security.Cryptography;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.AspNetCore.Http;
using WebApi.ControlPlane;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Security;
namespace WebApi.Integration.Tests.Support;
public sealed class ApiFixture : IAsyncDisposable
{
    private readonly HttpContextAccessor? diagnosticAccessor;
    private readonly LoginDiagnosticCollector? loginDiagnostics;
    private readonly Action<string>? diagnosticOutput;
    private int loginDiagnosticOrdinal;
    public ApiFixture() : this(ContractDatabaseGroup.Shared) { }
    internal ApiFixture(ContractDatabaseGroup group) => Database = new PostgresDatabase(group);
    private readonly MigratedDatabaseTemplate? databaseTemplate;
    private ApiFixture(MigratedDatabaseTemplate? template, ContractDatabaseGroup group) : this(group) => databaseTemplate = template;
    public ApiFixture(MigratedDatabaseTemplate template)
        : this(template ?? throw new ArgumentNullException(nameof(template)), ContractDatabaseGroup.Shared) { }
    public static Task<ApiFixture> CreateAsync(Func<ApiFixture, Task> initialize, MigratedDatabaseTemplate? template = null)
        => CreateAsync(initialize, template, ContractDatabaseGroup.Shared);
    internal static async Task<ApiFixture> CreateAsync(Func<ApiFixture, Task> initialize, MigratedDatabaseTemplate? template, ContractDatabaseGroup group)
    {
        var fixture = new ApiFixture(template, group);
        try { await initialize(fixture); return fixture; }
        catch (Exception failure)
        {
            try { await fixture.DisposeAsync(); }
            catch (Exception cleanup) { throw new AggregateException("Fixture initialization and cleanup failed.", failure, cleanup); }
            throw;
        }
    }
    public ApiFixture(bool enableLoginDiagnostics,Action<string>? diagnosticOutput=null) : this()
    {
        if(!enableLoginDiagnostics)return;
        diagnosticAccessor=new HttpContextAccessor();loginDiagnostics=new(diagnosticAccessor);
        this.diagnosticOutput=diagnosticOutput??(Action<string>)Console.WriteLine;
    }
    public PostgresDatabase Database { get; private set; }
    // Existing-account fixture. First-login tests explicitly set MustChangePassword and use real HTTP changes.
    public UserRecord User { get; } = new() { Username = "actor_"+Guid.NewGuid().ToString("N"), DisplayName="测试用户", SecurityStamp=Guid.NewGuid().ToString("N") };
    public string Password { get; } = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
    public string LoginProtectionDirectory { get; } = Path.Combine(Path.GetTempPath(),"webapi-login-"+Guid.NewGuid().ToString("N"));
    public string LoginProtectionDeploymentId { get; } = Guid.NewGuid().ToString("N");
    private WebApplication? app;
    private Action<WebApplicationBuilder>? serverConfiguration;
    public HttpClient Client { get; private set; } = null!;
    internal Action<DbContextOptionsBuilder>? ConfigureFixtureModel { get; init; }
    public WebApiDbContext Context()
    {
        if (ConfigureFixtureModel is null) return Database.Context();
        var options = new DbContextOptionsBuilder<WebApiDbContext>().UseNpgsql(Database.ConnectionString);
        ConfigureFixtureModel(options);
        return new WebApiDbContext(options.Options);
    }
    public IServiceScope Services() => app!.Services.CreateScope();
    public async Task InitializeAsync(Action<WebApplicationBuilder>? configure=null,string? targetMigration=null)
    {
        if(databaseTemplate is not null && targetMigration is not null)
            throw new ArgumentException("A historical migration requires a fresh fixture database.",nameof(targetMigration));
        if(databaseTemplate is null) await Database.InitializeAsync();
        else Database=await databaseTemplate.CreateDatabaseAsync();
        await using(var db=Database.Context())
        {
            if(databaseTemplate is null) await db.GetService<IMigrator>().MigrateAsync(targetMigration);
            User.PasswordHash=new PasswordHasher<UserRecord>().HashPassword(User,Password);
            db.Add(User);
            await db.SaveChangesAsync();
        }
        serverConfiguration=configure;
        await StartServerAsync();
    }
    private async Task StartServerAsync()
    {
        app=ControlPlaneApp.Build(["--environment","Development"],builder=>{
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            builder.Configuration["ConnectionStrings:WebApi"]=Database.ConnectionString;
            if (ConfigureFixtureModel is not null)
                builder.Services.AddDbContext<WebApiDbContext>(ConfigureFixtureModel);
            builder.Configuration["VerificationReports:Directory"]=Path.Combine(LoginProtectionDirectory,"verification-reports");
            builder.Logging.ClearProviders();
            if(loginDiagnostics is not null)
            {
                builder.Services.AddSingleton<IHttpContextAccessor>(diagnosticAccessor!);
                builder.Services.AddSingleton<IAuthenticationDiagnosticSink>(loginDiagnostics);
            }
            LoginProtectionTestConfiguration.Apply(builder,LoginProtectionDirectory,LoginProtectionDeploymentId);
            serverConfiguration?.Invoke(builder);
        });
        await app.StartAsync();
        var url=app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.Single();
        Client=new HttpClient(new HttpClientHandler { CookieContainer=new CookieContainer(), AllowAutoRedirect=false }) { BaseAddress=new Uri(url) };
    }
    public async Task RestartServerAsync()
    {
        await app!.StopAsync();await app.DisposeAsync();Client.Dispose();await StartServerAsync();using var login=await LoginAsync();login.EnsureSuccessStatusCode();
    }
    public async Task<string> CsrfAsync()
    {
        using var response=await Client.GetAsync("/api/v1/auth/csrf");
        if(!response.IsSuccessStatusCode) return "missing-token";
        var body=await response.Content.ReadFromJsonAsync<Dictionary<string,string>>(); return body!["token"];
    }
    public async Task<HttpResponseMessage> LoginAsync(string? password=null)
    {
        var started=loginDiagnostics is null?0:Stopwatch.GetTimestamp();
        var ordinal=loginDiagnostics is null?0:Interlocked.Increment(ref loginDiagnosticOrdinal);
        var token=await CsrfAsync();
        var csrfCompleted=loginDiagnostics is null?0:Stopwatch.GetTimestamp();
        using var request=new HttpRequestMessage(HttpMethod.Post,"/api/v1/auth/login") {Content=JsonContent.Create(new {username=User.Username,password=password??Password})};
        request.Headers.Add("X-CSRF-Token",token);
        var sending=loginDiagnostics is null?0:Stopwatch.GetTimestamp();
        var response=await Client.SendAsync(request);
        if(loginDiagnostics is not null)
        {
            var received=Stopwatch.GetTimestamp();
            try
            {
                var output=await loginDiagnostics.BuildFailureAsync(response,ordinal,
                    Stopwatch.GetElapsedTime(started,csrfCompleted).TotalMilliseconds,
                    Stopwatch.GetElapsedTime(sending,received).TotalMilliseconds,
                    Stopwatch.GetElapsedTime(started,received).TotalMilliseconds);
                if(output is not null)diagnosticOutput!("login-diagnostic="+output);
            }
            catch { /* Preserve the original response and its caller's assertions. */ }
        }
        return response;
    }
    public Organization Organization { get; } = new() {Code="ORG",Name="组织"};
    public Project Project { get; } = new() {Code="PROJECT",Name="项目"};
    public EnvironmentRecord Environment { get; } = new() {Code="TEST",Name="测试",SortOrder=0};
    public async Task SeedScopeAsync(string mode="read_write",bool platformAdmin=false,bool seedFreshEnvironment=false)
    {
        await using var db=Context();Project.OrganizationId=Organization.Id;Environment.ProjectId=Project.Id;
        db.AddRange(Organization,Project,Environment);
        if(seedFreshEnvironment) AddFreshEnvironmentOrigin(db,Environment);
        var role=new Role {Code=platformAdmin?"PlatformAdmin":"ProjectAdmin",Name="测试角色",IsSystem=platformAdmin,OrganizationId=platformAdmin?null:Organization.Id};db.Add(role);
        db.Add(new UserRole {UserId=User.Id,RoleId=role.Id});
        string[] codes=["organization.read","organization.write","project.read","project.write","environment.read","environment.write","user.manage","role.manage","scope.manage","audit.read"];
        foreach(var code in codes) {var permission=new Permission {Code=code,Module=code.Split('.')[0],Name=code};db.Add(permission);db.Add(new RolePermission {RoleId=role.Id,PermissionId=permission.Id});}
        db.Add(new UserProjectScope {UserId=User.Id,OrganizationId=Organization.Id,AccessMode=mode});await db.SaveChangesAsync();
    }
    public async Task<HttpResponseMessage> WriteAsync(HttpMethod method,string path,object? body=null,string? etag=null)
    {
        var token=await CsrfAsync();using var request=new HttpRequestMessage(method,path) {Content=body is null?null:JsonContent.Create(body)};
        request.Headers.Add("X-CSRF-Token",token);request.Headers.Add("Idempotency-Key",Guid.NewGuid().ToString("N"));if(etag is not null) request.Headers.Add("If-Match",etag);return await Client.SendAsync(request);
    }
    public Api Api { get; } = new() {Code="ORDERS",Name="订单",LifecycleStatus="Draft"};
    public ApiVersion Version { get; } = new() {Version="1.0.0",Status="Draft",ChangeType="compatible"};
    public UpstreamCluster Cluster { get; } = new() {Name="OrdersBackend",LoadBalancingPolicy="RoundRobin",HealthCheckPath="/health",HealthCheckIntervalSec=30};
    public UpstreamDestination Destination { get; } = new() {Name="backend",Address="http://test-backend:8080/",Weight=1};
    public async Task SeedCatalogAsync(bool seedFreshEnvironment=false)
    {
        await SeedScopeAsync(seedFreshEnvironment:seedFreshEnvironment);await using var db=Context();Api.OrganizationId=Organization.Id;Api.ProjectId=Project.Id;Api.OwnerUserId=User.Id;Version.ApiId=Api.Id;Version.CreatedBy=User.Id;Cluster.ProjectId=Project.Id;Cluster.EnvironmentId=Environment.Id;Destination.ClusterId=Cluster.Id;db.AddRange(Api,Version,Cluster,Destination);
        var roleId=await db.Set<UserRole>().Where(x=>x.UserId==User.Id).Select(x=>x.RoleId).SingleAsync();
        string[] codes=["api.read","api.create","api.edit","api.version.read","api.version.write","api.schema.read","api.schema.write","route.read","route.write","cluster.read","cluster.write"];
        foreach(var code in codes) {var p=new Permission {Code=code,Module=code.Split('.')[0],Name=code};db.Add(p);db.Add(new RolePermission {RoleId=roleId,PermissionId=p.Id});}await db.SaveChangesAsync();
    }
    public object RouteBody(string path,string method="GET",Guid? cluster=null,Guid? id=null)=>new {id,apiVersionId=Version.Id,routeName="Orders",path,methods=new[]{method},clusterId=cluster??Cluster.Id,priority=100,enabled=true,timeoutMs=30000};
    public ApplicationRecord Application { get; } = new() {Code="CONSUMER",Name="消费方",Owner="测试所有者"};
    public async Task SeedConsumerAsync(bool seedFreshEnvironment=false)
    {
        await SeedCatalogAsync(seedFreshEnvironment);await using var db=Context();Application.OrganizationId=Organization.Id;Application.ProjectId=Project.Id;db.Add(Application);
        var roleId=await db.Set<UserRole>().Where(x=>x.UserId==User.Id).Select(x=>x.RoleId).SingleAsync();string[] codes=["app.read","app.write","credential.manage","app.permission.manage"];
        foreach(var code in codes) {var p=new Permission {Code=code,Module=code.Split('.')[0],Name=code};db.Add(p);db.Add(new RolePermission {RoleId=roleId,PermissionId=p.Id});}await db.SaveChangesAsync();
    }
    public ApprovalFlow ApprovalFlow {get;}=new() {Name="生产两级审批",ScopeType="environment"};
    private readonly List<HttpClient> extraClients=[];
    public async Task SeedReleaseAsync(bool seedFreshEnvironment=true)
    {
        await SeedConsumerAsync(seedFreshEnvironment);await using var db=Context();ApprovalFlow.OrganizationId=Organization.Id;db.Add(ApprovalFlow);
        db.Add(new ApprovalStep {FlowId=ApprovalFlow.Id,StepOrder=1,RoleCode="ApiApprover",RequiredCount=1});db.Add(new ApprovalStep {FlowId=ApprovalFlow.Id,StepOrder=2,RoleCode="SecurityReviewer",RequiredCount=1});
        var env=await db.Set<EnvironmentRecord>().SingleAsync();env.IsProduction=true;env.ReleasePolicyId=ApprovalFlow.Id;
        var roleId=await db.Set<UserRole>().Where(x=>x.UserId==User.Id).Select(x=>x.RoleId).SingleAsync();string[] codes=["release.read","release.create","release.publish","release.rollback","approval.act","api.approve"];
        foreach(var code in codes) {var p=new Permission {Code=code,Module=code.Split('.')[0],Name=code};db.Add(p);db.Add(new RolePermission {RoleId=roleId,PermissionId=p.Id});}await db.SaveChangesAsync();
    }
    public void AddFreshEnvironmentOrigin(WebApiDbContext db,EnvironmentRecord environment) => db.Add(new EnvironmentSecurityInitialization
    {
        EnvironmentId=environment.Id,ProjectId=environment.ProjectId,OrganizationId=Organization.Id,
        State="FreshNonStrict",FreshProofId=Guid.NewGuid()
    });
    public async Task<(UserRecord User,HttpClient Client)> NewReviewerAsync(params string[] roleCodes)
    {
        var user=new UserRecord {Username="reviewer_"+Guid.NewGuid().ToString("N"),DisplayName="独立审核",SecurityStamp=Guid.NewGuid().ToString("N")};var password=Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));user.PasswordHash=new PasswordHasher<UserRecord>().HashPassword(user,password);
        await using(var db=Context()) {db.Add(user);db.Add(new UserProjectScope {UserId=user.Id,OrganizationId=Organization.Id,AccessMode="read_write"});foreach(var code in roleCodes) {var role=await db.Set<Role>().SingleOrDefaultAsync(r=>r.Code==code&&r.OrganizationId==Organization.Id);if(role is null) {role=new Role {Code=code,Name=code,OrganizationId=Organization.Id};db.Add(role);foreach(var permission in await db.Set<Permission>().Where(p=>p.Code=="approval.act"||p.Code=="api.approve"||p.Code=="release.read").ToArrayAsync()) db.Add(new RolePermission {RoleId=role.Id,PermissionId=permission.Id});}db.Add(new UserRole {UserId=user.Id,RoleId=role.Id});}await db.SaveChangesAsync();}
        var client=new HttpClient(new HttpClientHandler {CookieContainer=new CookieContainer(),AllowAutoRedirect=false}) {BaseAddress=Client.BaseAddress};extraClients.Add(client);
        var csrf=await client.GetFromJsonAsync<Dictionary<string,string>>("/api/v1/auth/csrf");using var req=new HttpRequestMessage(HttpMethod.Post,"/api/v1/auth/login") {Content=JsonContent.Create(new {username=user.Username,password})};req.Headers.Add("X-CSRF-Token",csrf!["token"]);using var login=await client.SendAsync(req);login.EnsureSuccessStatusCode();return (user,client);
    }
    public static async Task<HttpResponseMessage> CommandAsync(HttpClient client,string path,object? body=null,string? key=null)
    {
        var csrf=await client.GetFromJsonAsync<Dictionary<string,string>>("/api/v1/auth/csrf");using var req=new HttpRequestMessage(HttpMethod.Post,path) {Content=body is null?JsonContent.Create(new {}):JsonContent.Create(body)};req.Headers.Add("X-CSRF-Token",csrf!["token"]);req.Headers.Add("Idempotency-Key",key??Guid.NewGuid().ToString("N"));return await client.SendAsync(req);
    }
    public async Task<CreateReleaseRequest> PreviewReleaseRequestAsync(long baseline=0,Guid? versionId=null,Guid? environmentId=null)
    {
        var ids=new[]{versionId??Version.Id};using var response=await CommandAsync(Client,$"/api/v1/environments/{environmentId??Environment.Id}/releases/preview",new PreviewReleaseRequest(baseline,ids));response.EnsureSuccessStatusCode();
        var preview=(await response.Content.ReadFromJsonAsync<FrozenCandidateView>())!;return new(baseline,ids,preview.ResourceRevisions);
    }
    public async Task<Guid> CreateSubmittedReleaseAsync()
    {
        using var created=await CommandAsync(Client,$"/api/v1/environments/{Environment.Id}/releases",await PreviewReleaseRequestAsync());created.EnsureSuccessStatusCode();var value=await created.Content.ReadFromJsonAsync<System.Text.Json.JsonElement>();var id=value.GetProperty("id").GetGuid();using var submitted=await CommandAsync(Client,$"/api/v1/releases/{id}/submit");submitted.EnsureSuccessStatusCode();return id;
    }
    public async ValueTask DisposeAsync()
    {
        foreach(var client in extraClients) client.Dispose();Client?.Dispose(); if(app is not null) {await app.StopAsync(); await app.DisposeAsync();} await Database.DisposeAsync();if(Directory.Exists(LoginProtectionDirectory))Directory.Delete(LoginProtectionDirectory,true);
    }
    public Task StopServerAsync() => app!.StopAsync();
}
