using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Catalog;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Integration.Tests.Support;
using Xunit;

namespace WebApi.Integration.Tests;

public sealed class CatalogDirectoryProjectionTests(MigratedDatabaseTemplateFixture template) : IClassFixture<MigratedDatabaseTemplateFixture>
{
    [Fact]
    public async Task GroupAndWorkingPathFiltersApplyBeforePagingAndSelectedExport()
    {
        await using var f = await ImportSessionTests.Setup(template.Template);
        var group = new ApiGroup { ProjectId = f.Project.Id, Name = "Orders" };
        var other = new Api { ProjectId = f.Project.Id, OrganizationId = f.Organization.Id, OwnerUserId = f.User.Id,
            Code = "AAA", Name = "/work-directory", LifecycleStatus = "Draft" };
        await using (var db = f.Context())
        {
            db.AddRange(group, other);
            (await db.Set<Api>().SingleAsync(a => a.Id == f.Api.Id)).GroupId = group.Id;
            await db.SaveChangesAsync();
        }
        using var route = await f.WriteAsync(HttpMethod.Post, $"/api/v1/environments/{f.Environment.Id}/routes", f.RouteBody("/work-directory/orders", "PATCH"));
        route.EnsureSuccessStatusCode();

        var collection = $"/api/v1/projects/{f.Project.Id}/apis";
        var groupPage = await f.Client.GetFromJsonAsync<JsonElement>($"{collection}?groupId={group.Id}&pageSize=1");
        Assert.Equal(1, groupPage.GetProperty("total").GetInt32());
        Assert.Equal(f.Api.Id, OnlyRow(groupPage).GetProperty("id").GetGuid());

        var query = $"environmentId={f.Environment.Id}&groupId={group.Id}&q=%2FWORK-DIRECTORY&method=PATCH&version=1.0";
        var matches = await f.Client.GetFromJsonAsync<JsonElement>($"{collection}?{query}&pageSize=1");
        Assert.Equal(f.Api.Id, OnlyRow(matches).GetProperty("id").GetGuid());
        var next = await f.Client.GetFromJsonAsync<JsonElement>($"{collection}?{query}&pageSize=1&page=2");
        Assert.Equal(1, next.GetProperty("total").GetInt32());
        Assert.Empty(next.GetProperty("items").EnumerateArray());
        using var export = await f.WriteAsync(HttpMethod.Post, $"{collection}/export?{query}", new { ids = new[] { f.Api.Id } });
        export.EnsureSuccessStatusCode();
        var exported = Assert.Single((await export.Content.ReadFromJsonAsync<JsonElement>()).EnumerateArray());
        Assert.Equal(new[] { "/work-directory/orders" }, Strings(exported, "paths"));
        using var changed = await f.WriteAsync(HttpMethod.Post, $"{collection}/export?groupId={group.Id}", new { ids = new[] { f.Api.Id, other.Id } });
        Assert.Equal(HttpStatusCode.Conflict, changed.StatusCode);
    }

    [Fact]
    public async Task WorkingPathsAreDistinctAndSearchableOnlyInAReadableSelectedEnvironment()
    {
        await using var f = await ImportSessionTests.Setup(template.Template);
        var other = new EnvironmentRecord { ProjectId = f.Project.Id, Code = "OTHER", Name = "Other" };
        var cluster = new UpstreamCluster { ProjectId = f.Project.Id, EnvironmentId = other.Id, Name = "Other",
            LoadBalancingPolicy = "RoundRobin", HealthCheckPath = "/", HealthCheckIntervalSec = 30 };
        await using (var db = f.Context()) { db.AddRange(other, cluster); await db.SaveChangesAsync(); }
        foreach (var (env, upstream, path, method) in new[] {
            (f.Environment.Id, f.Cluster.Id, "/work/b", "GET"), (f.Environment.Id, f.Cluster.Id, "/work/a", "GET"),
            (f.Environment.Id, f.Cluster.Id, "/work/a", "POST"), (other.Id, cluster.Id, "/elsewhere", "GET") })
        {
            using var response = await f.WriteAsync(HttpMethod.Post, $"/api/v1/environments/{env}/routes", f.RouteBody(path, method, upstream));
            response.EnsureSuccessStatusCode();
        }

        var directory = $"/api/v1/projects/{f.Project.Id}/apis?directory=true";
        var selected = $"{directory}&environmentId={f.Environment.Id}";
        var row = OnlyRow(await f.Client.GetFromJsonAsync<JsonElement>(selected));
        Assert.Equal(new[] { "/work/a", "/work/b" }, Strings(row, "paths"));
        Assert.Equal(0, (await f.Client.GetFromJsonAsync<JsonElement>(selected + "&q=/elsewhere")).GetProperty("total").GetInt32());
        var otherRow = OnlyRow(await f.Client.GetFromJsonAsync<JsonElement>($"{directory}&environmentId={other.Id}&q=/elsewhere"));
        Assert.Equal(new[] { "/elsewhere" }, Strings(otherRow, "paths"));
        Assert.Equal(JsonValueKind.Null, OnlyRow(await f.Client.GetFromJsonAsync<JsonElement>(directory)).GetProperty("paths").ValueKind);

        await RevokeAsync(f, "route.read");
        Assert.Equal(0, (await f.Client.GetFromJsonAsync<JsonElement>(selected + "&q=/work/a")).GetProperty("total").GetInt32());
        var nameMatch = OnlyRow(await f.Client.GetFromJsonAsync<JsonElement>(selected + "&q=" + f.Api.Code));
        Assert.Equal(f.Api.Id, nameMatch.GetProperty("id").GetGuid());
        Assert.Equal(JsonValueKind.Null, nameMatch.GetProperty("paths").ValueKind);
        using var export = await f.WriteAsync(HttpMethod.Post, $"/api/v1/projects/{f.Project.Id}/apis/export?environmentId={f.Environment.Id}", new { ids = new[] { f.Api.Id } });
        export.EnsureSuccessStatusCode();
        Assert.Equal(JsonValueKind.Null, Assert.Single((await export.Content.ReadFromJsonAsync<JsonElement>()).EnumerateArray()).GetProperty("paths").ValueKind);
    }

    [Fact]
    public async Task DirectoryFollowsReviewAndTheLastSuccessfulSnapshotThroughRemovalAndRollback()
    {
        await using var scenario = new DeploymentScenario();
        await scenario.InitializeAsync();
        var f = scenario.Api;
        var other = new EnvironmentRecord { ProjectId = f.Project.Id, Code = "OTHER", Name = "Other" };
        await using (var db = f.Context())
        {
            db.Add(other);
            (await db.Set<Api>().SingleAsync()).LifecycleStatus = "Active";
            await db.SaveChangesAsync();
        }
        Assert.Equal("Draft", await ReleaseStateAsync(f, f.Environment.Id));
        var first = await f.CreateSubmittedReleaseAsync();
        Assert.Equal("InReview", await ReleaseStateAsync(f, f.Environment.Id));
        Assert.Equal("Draft", await ReleaseStateAsync(f, other.Id));
        await AcknowledgeAsync(scenario, first);
        Assert.Equal("Published", await ReleaseStateAsync(f, f.Environment.Id));
        Assert.Null(await ReleaseStateAsync(f, other.Id));
        Assert.Null(await ReleaseStateAsync(f, null));

        using var version = await f.WriteAsync(HttpMethod.Post, $"/api/v1/apis/{f.Api.Id}/versions", new { version = "2.0.0" });
        version.EnsureSuccessStatusCode();
        var noRoutes = (await version.Content.ReadFromJsonAsync<VersionDto>())!;
        using var withdrawal = await ApiFixture.CommandAsync(f.Client, $"/api/v1/environments/{f.Environment.Id}/releases",
            await f.PreviewReleaseRequestAsync(1, noRoutes.Id));
        withdrawal.EnsureSuccessStatusCode();
        var withdrawalId = (await withdrawal.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await SubmitAsync(f, withdrawalId);
        Assert.Equal("InReview", await ReleaseStateAsync(f, f.Environment.Id));
        await AcknowledgeAsync(scenario, withdrawalId);
        Assert.Null(await ReleaseStateAsync(f, f.Environment.Id));

        using var rollback = await ApiFixture.CommandAsync(f.Client, $"/api/v1/releases/{withdrawalId}/rollback", new { targetConfigVersion = 1 });
        rollback.EnsureSuccessStatusCode();
        var rollbackId = (await rollback.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await SubmitAsync(f, rollbackId);
        await AcknowledgeAsync(scenario, rollbackId);
        await using (var db = f.Context())
            await db.Set<GatewayNode>().ExecuteUpdateAsync(set => set.SetProperty(n => n.LastHeartbeatAt, DateTimeOffset.UtcNow.AddHours(-1)));
        Assert.Equal("Published", await ReleaseStateAsync(f, f.Environment.Id));
        await RevokeAsync(f, "release.read");
        Assert.Null(await ReleaseStateAsync(f, f.Environment.Id));
    }

    [Fact]
    public async Task DeprecationTakesPrecedenceOverReviewWithoutRetiringSiblingVersions()
    {
        await using var f = new ApiFixture(template.Template);
        await f.InitializeAsync();
        await f.SeedReleaseAsync();
        using var login = await f.LoginAsync();
        login.EnsureSuccessStatusCode();
        var reviewId = await f.CreateSubmittedReleaseAsync();
        using var deprecated = await f.WriteAsync(HttpMethod.Put, $"/api/v1/apis/{f.Api.Id}",
            new SaveApiRequest(f.Api.Code, f.Api.Name, LifecycleStatus: "Deprecated"), "\"1\"");
        deprecated.EnsureSuccessStatusCode();
        Assert.Equal("Deprecated", await ReleaseStateAsync(f, f.Environment.Id));
        using var activate = await f.WriteAsync(HttpMethod.Put, $"/api/v1/apis/{f.Api.Id}",
            new SaveApiRequest(f.Api.Code, f.Api.Name, LifecycleStatus: "Active"), deprecated.Headers.ETag!.Tag);
        activate.EnsureSuccessStatusCode();
        using var retired = await f.WriteAsync(HttpMethod.Post, $"/api/v1/versions/{f.Version.Id}/retire", new { }, "\"1\"");
        retired.EnsureSuccessStatusCode();
        Assert.Equal("Deprecated", await ReleaseStateAsync(f, f.Environment.Id));
        using var cancel = await ApiFixture.CommandAsync(f.Client, $"/api/v1/releases/{reviewId}/cancel");
        cancel.EnsureSuccessStatusCode();
        using var other = await f.WriteAsync(HttpMethod.Post, $"/api/v1/apis/{f.Api.Id}/versions", new { version = "2.0.0" });
        other.EnsureSuccessStatusCode();
        Assert.Equal("Draft", await ReleaseStateAsync(f, f.Environment.Id));
    }

    [Fact]
    public async Task FrozenApprovalMembershipSurvivesADeletedVersionAndMissingLegacyItems()
    {
        await using var f = new ApiFixture(template.Template);
        await f.InitializeAsync();
        await f.SeedReleaseAsync();
        using var login = await f.LoginAsync();
        login.EnsureSuccessStatusCode();
        var releaseId = await f.CreateSubmittedReleaseAsync();
        using var delete = await f.WriteAsync(HttpMethod.Delete, $"/api/v1/versions/{f.Version.Id}", etag: "\"1\"");
        delete.EnsureSuccessStatusCode();
        Assert.Equal("InReview", await ReleaseStateAsync(f, f.Environment.Id));
        await using var db = f.Context();
        await db.Set<ReleaseItem>().Where(i => i.ReleaseId == releaseId).ExecuteDeleteAsync();
        Assert.Equal("InReview", await ReleaseStateAsync(f, f.Environment.Id));
    }

    private static JsonElement OnlyRow(JsonElement page) => Assert.Single(page.GetProperty("items").EnumerateArray());
    private static string?[] Strings(JsonElement row, string field) =>
        row.GetProperty(field).EnumerateArray().Select(value => value.GetString()).ToArray();

    private static async Task<string?> ReleaseStateAsync(ApiFixture f, Guid? environmentId)
    {
        var query = $"/api/v1/projects/{f.Project.Id}/apis?directory=true&q={f.Api.Code}";
        if (environmentId.HasValue) query += $"&environmentId={environmentId}";
        var row = OnlyRow(await f.Client.GetFromJsonAsync<JsonElement>(query));
        var detailUrl = $"/api/v1/apis/{f.Api.Id}" + (environmentId.HasValue ? $"?environmentId={environmentId}" : "");
        var detail = await f.Client.GetFromJsonAsync<JsonElement>(detailUrl);
        Assert.Equal(row.GetProperty("ownerName").GetString(), detail.GetProperty("ownerName").GetString());
        Assert.Equal(row.GetProperty("releaseState").GetString(), detail.GetProperty("releaseState").GetString());
        return row.GetProperty("releaseState").GetString();
    }

    private static async Task SubmitAsync(ApiFixture f, Guid releaseId)
    {
        using var response = await ApiFixture.CommandAsync(f.Client, $"/api/v1/releases/{releaseId}/submit");
        response.EnsureSuccessStatusCode();
    }

    private static async Task AcknowledgeAsync(DeploymentScenario scenario, Guid releaseId)
    {
        await scenario.ApproveAsync(releaseId);
        await scenario.BuildAsync(releaseId);
        await scenario.AckAllAsync(releaseId);
    }

    private static async Task RevokeAsync(ApiFixture f, string permission)
    {
        await using var db = f.Context();
        var grantIds = db.Set<Permission>().Where(p => p.Code == permission).Select(p => p.Id);
        var roleIds = db.Set<UserRole>().Where(r => r.UserId == f.User.Id).Select(r => r.RoleId);
        await db.Set<RolePermission>().Where(p => grantIds.Contains(p.PermissionId) && roleIds.Contains(p.RoleId)).ExecuteDeleteAsync();
    }
}
