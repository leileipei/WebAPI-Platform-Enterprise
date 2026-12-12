using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using WebApi.Infrastructure.Contracts;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Integration.Tests.Support;
using Xunit;
using Xunit.Abstractions;

namespace WebApi.Integration.Tests;

public sealed class CatalogReleaseReviewTests(ITestOutputHelper output)
{
    [Fact]
    public async Task ReviewReadsRoutePolicyAndSchemaAndDistinguishesUnobservedHealth()
    {
        await using var scenario=new DeploymentScenario();
        await scenario.InitializeAsync(builder=>builder.Services.AddSingleton(new SchemaValidationSettings(Environment.GetEnvironmentVariable("WEBAPI_RUNTIME_TOOL_DLL")!)));
        var f=scenario.Api;
        var path=$"/api/v1/versions/{f.Version.Id}/wizard-review?environmentId={f.Environment.Id}";
        await using(var db=f.Context()){
            var role=await db.Set<UserRole>().Where(r=>r.UserId==f.User.Id).Select(r=>r.RoleId).SingleAsync();
            var permission=new Permission{Code="policy.read",Name="读取策略",Module="policy"};db.Add(permission);db.Add(new RolePermission{RoleId=role,PermissionId=permission.Id});
            db.Add(new ApiSchema{ApiVersionId=f.Version.Id,SchemaType="component",Name="Order",ContentType="application/json",SchemaJson="{\"type\":\"object\"}"});await db.SaveChangesAsync();
        }
        async Task<Dictionary<string,string>> Read(){var response=await f.Client.GetFromJsonAsync<JsonElement>(path);return response.GetProperty("checks").EnumerateArray().ToDictionary(row=>row.GetProperty("key").GetString()!,row=>row.GetProperty("state").GetString()!);}
        var initial=await Read();Assert.Equal("Passed",initial["route"]);Assert.Equal("Unknown",initial["cluster"]);Assert.Equal("Passed",initial["policy"]);Assert.Equal("Passed",initial["schema"]);
        await using(var db=f.Context()){
            var schema=await db.Set<ApiSchema>().SingleAsync(s=>s.Name=="Order");schema.SchemaJson="{\"type\":123}";
            var destination=await db.Set<UpstreamDestination>().FirstAsync(d=>d.ClusterId==f.Cluster.Id);destination.Enabled=false;
            var route=await db.Set<ApiRoute>().SingleAsync(r=>r.ApiVersionId==f.Version.Id);
            db.Add(new ApiRoute{ApiId=route.ApiId,ApiVersionId=route.ApiVersionId,EnvironmentId=route.EnvironmentId,RouteName="冲突对照",
                Path=route.Path,NormalizedPath=route.NormalizedPath,Methods=route.Methods,ClusterId=route.ClusterId,Enabled=true,TimeoutMs=route.TimeoutMs});
            var policy=new Policy{OrganizationId=f.Organization.Id,ProjectId=f.Project.Id,Name="无效超时对照",Type="timeout",Config="{\"timeoutMs\":0}"};
            db.Add(policy);db.Add(new RoutePolicyBinding{RouteId=route.Id,PolicyId=policy.Id});await db.SaveChangesAsync();
        }
        var changed=await Read();foreach(var key in new[]{"route","cluster","policy","schema"})Assert.Equal("Failed",changed[key]);
        await using(var db=f.Context()){
            var ids=await db.Set<Permission>().Where(p=>p.Code=="route.read"||p.Code=="api.schema.read").Select(p=>p.Id).ToArrayAsync();
            await db.Set<RolePermission>().Where(p=>ids.Contains(p.PermissionId)).ExecuteDeleteAsync();
        }
        var restricted=await Read();foreach(var key in new[]{"route","cluster","policy","schema"})Assert.Equal("Restricted",restricted[key]);
        output.WriteLine("CATALOG_P07 "+JsonSerializer.Serialize(new{version=f.Version.Id,initial,changed,restricted}));
    }

    [Fact]
    public async Task ResourceDiffReadsTheCompiledTargetAndMatchesPublishedContent()
    {
        await using var scenario=new DeploymentScenario();await scenario.InitializeAsync();
        var f=scenario.Api;var release=await scenario.ReadyAsync();var path=$"/api/v1/releases/{release}/resource-diff";
        var beforePublish=await f.Client.GetFromJsonAsync<JsonElement>(path);
        var baseline=beforePublish.GetProperty("baseline");var candidate=beforePublish.GetProperty("target");
        Assert.Empty(baseline.GetProperty("routes").EnumerateArray());Assert.NotEmpty(candidate.GetProperty("routes").EnumerateArray());
        Assert.DoesNotContain("secretHash",candidate.GetRawText(),StringComparison.OrdinalIgnoreCase);
        await scenario.BuildAsync(release);await scenario.AckAllAsync(release);
        var afterPublish=await f.Client.GetFromJsonAsync<JsonElement>(path);
        var published=await f.Client.GetFromJsonAsync<JsonElement>($"/api/v1/environments/{f.Environment.Id}/snapshots/1");
        foreach(var field in new[]{"routes","clusters","applications","policies"}){
            Assert.Equal(published.GetProperty(field).GetRawText(),candidate.GetProperty(field).GetRawText());
            Assert.Equal(published.GetProperty(field).GetRawText(),afterPublish.GetProperty("target").GetProperty(field).GetRawText());
        }
        output.WriteLine("CATALOG_P23 "+JsonSerializer.Serialize(new{release,baselineRoutes=0,targetRoutes=candidate.GetProperty("routes").GetArrayLength(),publishedMatches=true}));
    }
}
