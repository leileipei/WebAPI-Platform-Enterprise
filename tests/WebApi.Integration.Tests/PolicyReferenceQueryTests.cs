using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Common;
using WebApi.Contracts.Catalog;
using WebApi.Contracts.Policies;
using WebApi.Contracts.Releases;
using WebApi.Contracts.Runtime;
using WebApi.Contracts.Security;
using WebApi.Domain.Runtime;
using WebApi.Domain.Policies;
using WebApi.Infrastructure.Governance;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Policies;
using WebApi.Infrastructure.Releases;
using WebApi.Infrastructure.Routing;
using WebApi.Infrastructure.Security;
using WebApi.Integration.Tests.Support;
using WebApi.PerformanceHost;
using Xunit;
namespace WebApi.Integration.Tests;
public sealed class PolicyReferenceQueryTests
{
    private sealed class Fixture:IAsyncDisposable
    {
        internal readonly PostgresDatabase Database=new();internal readonly RequestSqlProbe Probe=new();
        private readonly string directory=Path.Combine(Path.GetTempPath(),"policy-reference-query-"+Guid.NewGuid().ToString("N"));
        internal ReferenceSceneManifest Manifest=null!;
        internal Guid Id(string kind,int index)=>PerformanceDataset.ResourceId(20261009,kind,index);
        internal ActorContext Admin=>new(Id("user",0),"reference-admin");
        internal WebApiDbContext Context()=>new(new DbContextOptionsBuilder<WebApiDbContext>().UseNpgsql(Database.ConnectionString).AddInterceptors(Probe).Options);
        internal PolicyReferenceService Service(WebApiDbContext db){var auth=new AuthorizationService(db);var scopes=new ScopeResolver(db);return new(db,new PolicyAccess(db,auth,scopes),new PolicyReferenceReader(db,new CollectionAuthorizationQuery(db)));}
        internal async Task InitializeAsync()
        {
            if(OperatingSystem.IsWindows())throw new PlatformNotSupportedException();Directory.CreateDirectory(directory,UnixFileMode.UserRead|UnixFileMode.UserWrite|UnixFileMode.UserExecute);
            await Database.InitializeAsync();await using var db=Database.Context();await db.Database.MigrateAsync();var now=DateTimeOffset.UtcNow;
            Manifest=await PerformanceDataset.CreateReferenceSceneAsync(db,new(100,20261009,now.AddMinutes(-1),now.AddHours(10)),directory,CancellationToken.None);
        }
        internal async Task<ActorContext> ActorAsync(params string[] permissions)
        {
            await using var db=Database.Context();var user=new UserRecord{Username=Guid.NewGuid().ToString("N"),DisplayName="引用读者",SecurityStamp=Guid.NewGuid().ToString("N")};var role=new Role{OrganizationId=Id("organization",0),Code=Guid.NewGuid().ToString("N"),Name="引用权限"};db.AddRange(user,role);db.Add(new UserRole{UserId=user.Id,RoleId=role.Id});
            foreach(var p in await db.Set<Permission>().Where(p=>permissions.Contains(p.Code)||p.Code=="policy.read").ToArrayAsync())db.Add(new RolePermission{RoleId=role.Id,PermissionId=p.Id});
            db.Add(new UserProjectScope{UserId=user.Id,OrganizationId=Id("organization",0),ProjectId=Id("project",0),EnvironmentId=Id("environment",0),AccessMode="read"});await db.SaveChangesAsync();return new(user.Id,"reference-reader");
        }
        public async ValueTask DisposeAsync(){await Database.DisposeAsync();if(Directory.Exists(directory))Directory.Delete(directory,true);}
    }
    [Theory]
    [InlineData(49)]
    [InlineData(50)]
    public async Task ReferenceSummaryIncludesVisibleRuntimeAcrossPageBoundaryAndRechecksPermissions(int frozenCount)
    {
        await using var f=await PolicyReleaseTests.Prepare();
        var preview=await PolicyReleaseTests.Preview(f);
        var policy=Assert.Single(preview.Policies!);
        var path=$"/api/v1/policies/{policy.Id}/references";
        var summaryPath=path+"?summary=true";
        await using var db=f.Context();
        var role=await db.Set<UserRole>().Where(r=>r.UserId==f.User.Id).Select(r=>r.RoleId).SingleAsync();
        var permission=new Permission {Code="gateway.config.read",Module="gateway",Name="网关配置"};
        db.Add(permission);
        db.Add(new RolePermission {RoleId=role,PermissionId=permission.Id});
        await db.Set<RoutePolicyBinding>().ExecuteDeleteAsync();
        var candidate=new FrozenReleaseCandidate(f.Environment.Id,f.Organization.Id,f.Project.Id,0,[f.Version.Id],
            preview.Versions,preview.Routes,preview.Clusters,preview.Policies!,preview.Bindings!,[],preview.ResourceRevisions);
        var bytes=CanonicalJson.Serialize(candidate);
        for(var i=0;i<frozenCount;i++)
            db.Add(new ReleaseRecord {EnvironmentId=f.Environment.Id,ReleaseNo="FROZEN-"+i,Status="WaitingApproval",
                ApprovalPolicy="[]",RequestedBy=f.User.Id,CandidateBytes=bytes});
        var version=new GatewayConfigVersion {EnvironmentId=f.Environment.Id,VersionNo=17,CreatedBy=f.User.Id};
        var snapshot=new GatewayConfigSnapshot {ConfigVersionId=version.Id,PayloadBytes=CanonicalJson.Serialize(new {
            policies=new[]{new {id=policy.Id,sourceRevision=4}}})};
        db.AddRange(version,snapshot);
        (await db.Set<EnvironmentRecord>().SingleAsync()).DesiredConfigVersion=17;
        await db.SaveChangesAsync();
        using var login=await f.LoginAsync();
        login.EnsureSuccessStatusCode();

        var page=await f.Client.GetFromJsonAsync<JsonElement>(path);
        Assert.Equal(frozenCount+1,page.GetProperty("total").GetInt32());
        Assert.Equal(50,page.GetProperty("items").GetArrayLength());
        Assert.Equal(frozenCount==49,page.GetProperty("items").EnumerateArray().Any(r=>r.GetProperty("referenceKind").GetString()=="Runtime"));
        var summary=await f.Client.GetFromJsonAsync<JsonElement>(summaryPath);
        Assert.Equal(frozenCount+1,summary.GetProperty("total").GetInt32());
        Assert.Equal(frozenCount,summary.GetProperty("frozenReleaseCount").GetInt32());
        Assert.Equal(0,summary.GetProperty("workingCount").GetInt32());
        Assert.Equal(1,summary.GetProperty("runtimeCount").GetInt32());
        Assert.Equal(4,summary.GetProperty("commonRuntimeRevision").GetInt64());
        var item=Assert.Single(summary.GetProperty("runtimePreview").EnumerateArray());
        Assert.Equal(f.Environment.Id,item.GetProperty("environmentId").GetGuid());
        Assert.Equal(17,item.GetProperty("configVersion").GetInt64());
        Assert.Equal(4,item.GetProperty("sourceRevision").GetInt64());
        Assert.DoesNotContain("FROZEN-",summary.GetRawText());

        // A disagreement beyond the preview must invalidate a match across all visible runtimes.
        for(var number=18;number<=21;number++)
        {
            var applied=new GatewayConfigVersion {EnvironmentId=f.Environment.Id,VersionNo=number,CreatedBy=f.User.Id};
            db.AddRange(applied,new GatewayConfigSnapshot {ConfigVersionId=applied.Id,
                PayloadBytes=CanonicalJson.Serialize(new {policies=new[]{new {id=policy.Id,sourceRevision=number==21?3:4}}})},
                new GatewayNode {EnvironmentId=f.Environment.Id,NodeName="node-"+number,InstanceId=Guid.NewGuid().ToString(),
                    Enabled=false,CurrentConfigVersion=number});
        }
        await db.SaveChangesAsync();
        var mixed=await f.Client.GetFromJsonAsync<PolicyReferenceSummaryDto>(summaryPath);
        Assert.NotNull(mixed);
        Assert.Equal(5,mixed.RuntimeCount);
        Assert.Equal(frozenCount+5,mixed.Total);
        Assert.Equal(new long?[]{17,18,19,20},mixed.RuntimePreview.Select(r=>r.ConfigVersion));
        Assert.All(mixed.RuntimePreview,r=>Assert.Equal(4,r.SourceRevision));
        Assert.Null(mixed.CommonRuntimeRevision);

        snapshot.PayloadBytes=Encoding.UTF8.GetBytes("{broken");
        await db.SaveChangesAsync();
        using var unavailable=await f.Client.GetAsync(summaryPath);
        Assert.Equal(HttpStatusCode.Conflict,unavailable.StatusCode);
        await db.Set<RolePermission>().Where(r=>r.PermissionId==permission.Id).ExecuteDeleteAsync();
        var hidden=await f.Client.GetFromJsonAsync<JsonElement>(summaryPath);
        Assert.Equal(frozenCount,hidden.GetProperty("total").GetInt32());
        Assert.Equal(0,hidden.GetProperty("runtimeCount").GetInt32());
        Assert.Empty(hidden.GetProperty("runtimePreview").EnumerateArray());
        var release=await db.Set<Permission>().Where(p=>p.Code=="release.read").Select(p=>p.Id).SingleAsync();
        await db.Set<RolePermission>().Where(r=>r.PermissionId==release).ExecuteDeleteAsync();
        var none=await f.Client.GetFromJsonAsync<JsonElement>(summaryPath);
        Assert.Equal(0,none.GetProperty("total").GetInt32());
        Assert.Empty(none.GetProperty("runtimePreview").EnumerateArray());
        var read=await db.Set<Permission>().Where(p=>p.Code=="policy.read").Select(p=>p.Id).SingleAsync();
        await db.Set<RolePermission>().Where(r=>r.PermissionId==read).ExecuteDeleteAsync();
        using var denied=await f.Client.GetAsync(summaryPath);
        Assert.Equal(HttpStatusCode.NotFound,denied.StatusCode);
    }

    [Fact]
    public void ReferenceBatchesRespectIdsAndBytesAndOversizeSingleton()
    {
        var environment=Guid.NewGuid();var small=Enumerable.Range(0,201).Select(_=>new ReferencePayloadDescriptor(Guid.NewGuid(),"FrozenRelease",environment,100)).ToArray();
        var smallBatches=PolicyReferenceReader.PlanBatches(small);Assert.Equal(2,smallBatches.Count);Assert.Equal(new[]{200,1},smallBatches.Select(b=>b.Count));
        var oversized=Guid.NewGuid();var sources=small.Concat(new[]{new ReferencePayloadDescriptor(Guid.NewGuid(),"FrozenRelease",environment,5*1024*1024),new ReferencePayloadDescriptor(Guid.NewGuid(),"FrozenRelease",environment,5*1024*1024),new ReferencePayloadDescriptor(oversized,"FrozenRelease",environment,9*1024*1024)}).ToArray();
        var batches=PolicyReferenceReader.PlanBatches(sources);Assert.Equal(sources,batches.SelectMany(b=>b));Assert.All(batches,b=>{Assert.InRange(b.Count,1,200);Assert.True(b.Count==1||b.Sum(x=>x.SizeBytes)<=8*1024*1024);});Assert.Single(batches.Single(b=>b.Any(x=>x.Id==oversized)));
    }
    [Fact]
    public async Task VisibleTotalIncludesAllThreeSourcesAndRuntimeIsDistinct()
    {
        await using var f=new Fixture();await f.InitializeAsync();await using var db=f.Context();var service=f.Service(db);var expected=f.Manifest.Actors!.Single(a=>a.Kind=="platform-role").Expected;
        int? sql=null;
        foreach(var size in new[]{1,50,100})foreach(var page in new[]{1,2,3,9999999})
        {
            var key=Guid.NewGuid().ToString("N");using var probe=f.Probe.Begin(key);var result=await service.ListAsync(f.Manifest.PolicyId,f.Admin,page,size);
            Assert.Equal(219,result.Total);Assert.Equal(expected.Skip((Math.Clamp(page,1,1000000)-1)*size).Take(size),result.Items);
            var stats=f.Probe.Read(key);Assert.True(stats.Total<=30,$"SQL {stats.Total} > 30");Assert.Equal(f.Manifest.CandidateBytes+f.Manifest.RuntimeBytes,stats.BinaryColumnBytes);sql??=stats.Total;Assert.Equal(sql,stats.Total);
        }
        var summaryKey=Guid.NewGuid().ToString("N");
        using(f.Probe.Begin(summaryKey))
        {
            var summary=await service.SummarizeAsync(f.Manifest.PolicyId,f.Admin);
            Assert.Equal((219,116,100,3),(summary.Total,summary.WorkingCount,summary.FrozenReleaseCount,summary.RuntimeCount));
            Assert.Equal(expected.Where(r=>r.ReferenceKind=="Runtime"),summary.RuntimePreview);
            Assert.Equal(sql,f.Probe.Read(summaryKey).Total);
            Assert.Equal(f.Manifest.CandidateBytes+f.Manifest.RuntimeBytes,f.Probe.Read(summaryKey).BinaryColumnBytes);
        }
        var all=await service.FindProtectedAsync(f.Manifest.PolicyId);Assert.Equal(116,all.Count(x=>x.ReferenceKind=="Working"));Assert.Equal(100,all.Count(x=>x.ReferenceKind=="FrozenRelease"));Assert.Equal(3,all.Count(x=>x.ReferenceKind=="Runtime"));
    }
    [Fact]
    public async Task RepeatedNamesUseStableSourceIdsAcrossPages()
    {
        await using var f=new Fixture();await f.InitializeAsync();var renamed=Enumerable.Range(0,66).Select(i=>f.Id("route",i)).ToArray();
        await using(var db=f.Database.Context())
        {
            await db.Set<ApiRoute>().Where(r=>renamed.Contains(r.Id)).ExecuteUpdateAsync(s=>s.SetProperty(r=>r.RouteName,"同名引用"));
            await db.Database.ExecuteSqlRawAsync("CREATE INDEX test_reference_route_desc ON api_routes(id DESC); CLUSTER api_routes USING test_reference_route_desc; CREATE INDEX test_reference_binding_desc ON route_policy_bindings(route_id DESC); CLUSTER route_policy_bindings USING test_reference_binding_desc; ANALYZE api_routes; ANALYZE route_policy_bindings;");
        }
        var expected=f.Manifest.Actors!.Single(a=>a.Kind=="platform-role").Expected.Select(r=>r.RouteId is Guid id&&renamed.Contains(id)?r with{Name="同名引用"}:r).OrderBy(r=>r.ReferenceKind).ThenBy(r=>r.EnvironmentId).ThenBy(r=>r.Name).ThenBy(r=>r.RouteId).ToArray();
        await using var context=f.Context();await using var transaction=await context.Database.BeginTransactionAsync();
        await context.Database.ExecuteSqlRawAsync("SET LOCAL enable_hashjoin=off; SET LOCAL enable_mergejoin=off; SET LOCAL enable_indexscan=off; SET LOCAL enable_indexonlyscan=off; SET LOCAL enable_bitmapscan=off;");
        var service=f.Service(context);var observed=new List<PolicyReferenceDto>();
        for(var page=1;page<=5;page++){var result=await service.ListAsync(f.Manifest.PolicyId,f.Admin,page,50);Assert.Equal(219,result.Total);Assert.Equal(expected.Skip((page-1)*50).Take(50),result.Items);observed.AddRange(result.Items);}
        Assert.Equal(expected,observed);
    }
    [Theory]
    [InlineData("route.read",100,"Working")][InlineData("release.read",100,"FrozenRelease")][InlineData("gateway.config.read",1,"Runtime")]
    public async Task ReferenceSourcesRequireIndependentPermissions(string permission,int count,string kind)
    {
        await using var f=new Fixture();await f.InitializeAsync();var actor=await f.ActorAsync(permission);await using var db=f.Context();var key=Guid.NewGuid().ToString("N");using var probe=f.Probe.Begin(key);var result=await f.Service(db).ListAsync(f.Manifest.PolicyId,actor,1,100);
        Assert.Equal(count,result.Total);Assert.All(result.Items,r=>{Assert.Equal(kind,r.ReferenceKind);Assert.Equal(f.Id("environment",0),r.EnvironmentId);});Assert.True(f.Probe.Read(key).Total<=35,$"SQL {f.Probe.Read(key).Total} > 35");
        if(kind=="Working")Assert.Equal(0,f.Probe.Read(key).BinaryColumnBytes);
        var summary=await f.Service(db).SummarizeAsync(f.Manifest.PolicyId,actor);
        Assert.Equal(count,summary.Total);
        Assert.Equal(kind=="Working"?count:0,summary.WorkingCount);
        Assert.Equal(kind=="FrozenRelease"?count:0,summary.FrozenReleaseCount);
        Assert.Equal(kind=="Runtime"?count:0,summary.RuntimeCount);
        Assert.Equal(result.Items.Where(r=>r.ReferenceKind=="Runtime"),summary.RuntimePreview);
    }
    [Theory]
    [InlineData(false)][InlineData(true)]
    public async Task VisibleCorruptSnapshotFailsClosed(bool runtime)
    {
        await using var f=new Fixture();await f.InitializeAsync();await using(var db=f.Database.Context())
        {
            if(runtime){var id=await db.Set<GatewayConfigVersion>().Where(v=>v.EnvironmentId==f.Id("environment",0)&&v.VersionNo==100).Select(v=>v.Id).SingleAsync();var snapshot=await db.Set<GatewayConfigSnapshot>().SingleAsync(s=>s.ConfigVersionId==id);snapshot.PayloadBytes=Encoding.UTF8.GetBytes("{broken");}
            else{var release=await db.Set<ReleaseRecord>().Where(r=>r.Status=="WaitingApproval").FirstAsync();release.CandidateBytes=Encoding.UTF8.GetBytes("{broken");}await db.SaveChangesAsync();
        }
        var hidden=await f.ActorAsync("route.read");await using var context=f.Context();var reader=f.Service(context);
        Assert.Equal(100,(await reader.ListAsync(f.Manifest.PolicyId,hidden,1,100)).Total);
        var error=await Assert.ThrowsAsync<ApiException>(()=>reader.ListAsync(f.Manifest.PolicyId,f.Admin,1,100));Assert.Equal(409,error.Status);Assert.Equal("policy_reference_unavailable",error.Code);
        Assert.Equal(409,(await Assert.ThrowsAsync<ApiException>(()=>reader.FindProtectedAsync(f.Manifest.PolicyId))).Status);
    }
    [Theory]
    [InlineData("2.0")][InlineData("2.1")][InlineData("2.2")]
    public async Task RuntimeSourceIdentityUsesHistoricalSchemaSemantics(string schema)
    {
        await using var f=new Fixture();await f.InitializeAsync();await using(var db=f.Database.Context())
        {
            var id=await db.Set<GatewayConfigVersion>().Where(v=>v.EnvironmentId==f.Id("environment",0)&&v.VersionNo==100).Select(v=>v.Id).SingleAsync();var row=await db.Set<GatewayConfigSnapshot>().SingleAsync(s=>s.ConfigVersionId==id);var snapshot=SnapshotValidator.ParsePayload(row.PayloadBytes,f.Id("environment",0));
            snapshot=snapshot with{SchemaVersion=schema,Policies=snapshot.Policies.Select(p=>schema=="2.0"?p:p with{Id=RuntimePolicyIdentity.Create(f.Manifest.PolicyId,7,p.Type,PolicyConfigurationValidator.Normalize(p.Type,p.Config)),SourcePolicyId=f.Manifest.PolicyId,SourceRevision=7}).ToArray()};row.PayloadBytes=CanonicalJson.Serialize(snapshot);SnapshotValidator.ParsePayload(row.PayloadBytes,f.Id("environment",0));await db.SaveChangesAsync();
        }
        var actor=await f.ActorAsync("gateway.config.read");await using var context=f.Context();var result=await f.Service(context).ListAsync(f.Manifest.PolicyId,actor,1,100);var reference=Assert.Single(result.Items);Assert.Equal(schema=="2.0"?null:(long?)7,reference.SourceRevision);Assert.Equal(100,reference.ConfigVersion);
        var summary=await f.Service(context).SummarizeAsync(f.Manifest.PolicyId,actor);
        Assert.Equal(reference.SourceRevision,summary.CommonRuntimeRevision);
    }
    [Theory]
    [InlineData(false)][InlineData(true)]
    public async Task MissingOrEmptyVisibleRuntimeFailsClosed(bool empty)
    {
        await using var f=new Fixture();await f.InitializeAsync();await using(var db=f.Database.Context())
        {
            var id=await db.Set<GatewayConfigVersion>().Where(v=>v.EnvironmentId==f.Id("environment",0)&&v.VersionNo==100).Select(v=>v.Id).SingleAsync();var row=await db.Set<GatewayConfigSnapshot>().SingleAsync(s=>s.ConfigVersionId==id);if(empty)row.PayloadBytes=[];else db.Remove(row);await db.SaveChangesAsync();
        }
        var hidden=await f.ActorAsync("route.read");await using var context=f.Context();var service=f.Service(context);Assert.Equal(100,(await service.ListAsync(f.Manifest.PolicyId,hidden,1,100)).Total);Assert.Equal(409,(await Assert.ThrowsAsync<ApiException>(()=>service.ListAsync(f.Manifest.PolicyId,f.Admin,1,100))).Status);
    }
    [Fact]
    public async Task PolicyEditorReportsProductionUsageWithoutEnumeratingRoutes()
    {
        await using var f=await PolicyReleaseTests.Prepare();
        var policy=Assert.Single((await PolicyReleaseTests.Preview(f)).Policies!);
        await using var db=f.Context();
        foreach(var production in new[]{false,true,false})
        {
            await db.Set<EnvironmentRecord>().Where(e=>e.Id==f.Environment.Id)
                .ExecuteUpdateAsync(set=>set.SetProperty(e=>e.IsProduction,production));
            var detail=await f.Client.GetFromJsonAsync<PolicyDto>($"/api/v1/policies/{policy.Id}");
            Assert.Equal(production,detail!.HasProductionRoutes);
        }
    }

    [Theory]
    [InlineData(false)][InlineData(true)]
    public async Task HiddenProtectedReferenceStillBlocksWrite(bool corrupt)
    {
        await using var f=await PolicyReleaseTests.Prepare();var preview=await PolicyReleaseTests.Preview(f);var policy=Assert.Single(preview.Policies!);
        await using(var db=f.Context())
        {
            await db.Set<RoutePolicyBinding>().ExecuteDeleteAsync();var candidate=new FrozenReleaseCandidate(f.Environment.Id,f.Organization.Id,f.Project.Id,0,[f.Version.Id],preview.Versions,preview.Routes,preview.Clusters,preview.Policies!,preview.Bindings!,[],preview.ResourceRevisions);
            db.Add(new ReleaseRecord{EnvironmentId=f.Environment.Id,ReleaseNo="隐藏保护发布",Status="WaitingApproval",ApprovalPolicy="[]",RequestedBy=f.User.Id,CandidateBytes=corrupt?Encoding.UTF8.GetBytes("{broken"):CanonicalJson.Serialize(candidate)});
            var permission=await db.Set<Permission>().Where(p=>p.Code=="release.read").Select(p=>p.Id).SingleAsync();await db.Set<RolePermission>().Where(r=>r.PermissionId==permission).ExecuteDeleteAsync();await db.SaveChangesAsync();
        }
        using var read=await f.Client.GetAsync($"/api/v1/policies/{policy.Id}/references");Assert.Equal(HttpStatusCode.OK,read.StatusCode);using var json=JsonDocument.Parse(await read.Content.ReadAsStringAsync());Assert.Equal(0,json.RootElement.GetProperty("total").GetInt32());
        using var write=await f.WriteAsync(HttpMethod.Delete,$"/api/v1/policies/{policy.Id}",etag:"\"1\"");Assert.Equal(HttpStatusCode.Conflict,write.StatusCode);Assert.DoesNotContain("隐藏保护发布",await write.Content.ReadAsStringAsync());
    }
    [Fact]
    public async Task ValidOversizeAndMultibytePayloadsUseActualSqlByteDescriptors()
    {
        await using var f=new Fixture();await f.InitializeAsync();long expectedBytes;long largeBytes;Guid largeId;
        await using(var db=f.Database.Context())
        {
            var template=await db.Set<ReleaseRecord>().AsNoTracking().FirstAsync(r=>r.Status=="WaitingApproval");var candidate=JsonSerializer.Deserialize<FrozenReleaseCandidate>(template.CandidateBytes!,CanonicalJson.Options)!;
            var current=await (from v in db.Set<GatewayConfigVersion>() join s in db.Set<GatewayConfigSnapshot>() on v.Id equals s.ConfigVersionId where v.EnvironmentId==template.EnvironmentId&&v.VersionNo==100 select s.PayloadBytes).SingleAsync();
            var compiler=new SnapshotCompiler(new UpstreamAddressPolicy(["http://backend:8080"]));var baseline=SnapshotValidator.ParsePayload(current,template.EnvironmentId);
            for(var i=100;i<201;i++)db.Add(new ReleaseRecord{EnvironmentId=template.EnvironmentId,ReleaseNo="BATCH-"+i,Status="Ready",RequestedBy=f.Admin.UserId,ApprovalPolicy=template.ApprovalPolicy,CandidateBytes=template.CandidateBytes});
            var schema=JsonSerializer.Serialize(new{type="string",description=new string('x',72000)+new string('中',2000)},CanonicalJson.Options);SnapshotValidator.ValidateSchema(schema);
            var versions=candidate.Versions.Select((v,i)=>i>=2?v:v with{Schemas=Enumerable.Range(0,64).Select(n=>new SchemaDto(Guid.NewGuid(),v.Version.Id,"component","BatchSchema"+n,null,"application/json",schema,null,null)).ToArray()}).ToArray();
            var large=candidate with{Versions=versions};compiler.Compile(large,baseline,101,DateTimeOffset.UtcNow);var largePayload=CanonicalJson.Serialize(large);largeBytes=largePayload.LongLength;Assert.InRange(largeBytes,8*1024*1024+1,16*1024*1024);
            largeId=Guid.NewGuid();db.Add(new ReleaseRecord{Id=largeId,EnvironmentId=template.EnvironmentId,ReleaseNo="BATCH-OVERSIZE",Status="Ready",RequestedBy=f.Admin.UserId,ApprovalPolicy=template.ApprovalPolicy,CandidateBytes=largePayload});
            var half=large with{Versions=versions.Select((v,i)=>i==1?v with{Schemas=[]}:v).ToArray()};var halfPayload=CanonicalJson.Serialize(half);Assert.InRange(halfPayload.Length,4*1024*1024+1,8*1024*1024);
            for(var i=0;i<2;i++)db.Add(new ReleaseRecord{EnvironmentId=template.EnvironmentId,ReleaseNo="BATCH-MULTIBYTE-"+i,Status="Ready",RequestedBy=f.Admin.UserId,ApprovalPolicy=template.ApprovalPolicy,CandidateBytes=halfPayload});
            await db.SaveChangesAsync();expectedBytes=f.Manifest.RuntimeBytes+await db.Set<ReleaseRecord>().Where(r=>r.CandidateBytes!=null&&r.Status=="WaitingApproval"||r.Status=="Ready").SumAsync(r=>(long)r.CandidateBytes!.Length);
            // Metadata is intentionally stale: descriptors must use octet_length of the bytea column.
            await db.Set<GatewayConfigSnapshot>().ExecuteUpdateAsync(s=>s.SetProperty(x=>x.SizeBytes,1));
            var descriptors=await db.Set<ReleaseRecord>().Where(r=>r.Status=="WaitingApproval"||r.Status=="Ready").OrderBy(r=>r.Id).Select(r=>new ReferencePayloadDescriptor(r.Id,"FrozenRelease",r.EnvironmentId,(long)r.CandidateBytes!.Length)).ToArrayAsync();
            var batches=PolicyReferenceReader.PlanBatches(descriptors);Assert.Equal(204,descriptors.Length);Assert.Single(batches.Single(b=>b.Any(x=>x.Id==largeId)));Assert.Equal(largeBytes,descriptors.Single(x=>x.Id==largeId).SizeBytes);Assert.All(batches,b=>{Assert.InRange(b.Count,1,200);Assert.True(b.Count==1||b.Sum(x=>x.SizeBytes)<=8*1024*1024);});
        }
        await using var context=f.Context();using var probe=f.Probe.Begin("large");var result=await f.Service(context).ListAsync(f.Manifest.PolicyId,f.Admin,1,100);Assert.Equal(323,result.Total);var stats=f.Probe.Read("large");Assert.Equal(expectedBytes,stats.BinaryColumnBytes);Assert.True(stats.Total<=35,$"SQL {stats.Total} > 35");
    }
}
