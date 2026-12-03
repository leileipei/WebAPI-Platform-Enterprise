using System.Data.Common;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using WebApi.Contracts.Applications;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Integration.Tests.Support;
using Xunit;

namespace WebApi.Integration.Tests;

public sealed class ApplicationTrafficProjectionTests
{
    private static async Task<ApiFixture> Fixture(DbCommandInterceptor? interceptor = null) => await ApiFixture.CreateAsync(async api =>
    {
        await api.InitializeAsync(builder =>
        {
            if (interceptor is not null)
                builder.Services.AddDbContext<WebApiDbContext>(options => options.AddInterceptors(interceptor));
        });
        await api.SeedConsumerAsync();
        using var login = await api.LoginAsync();
        login.EnsureSuccessStatusCode();
    });

    private static GatewayNode Node(Guid environment) =>
        new() { EnvironmentId = environment, NodeName = Guid.NewGuid().ToString("N"), InstanceId = Guid.NewGuid().ToString() };

    private static async Task<string> Activation(ApiFixture api, Guid id)
    {
        var detail = await api.Client.GetFromJsonAsync<JsonElement>($"/api/v1/applications/{id}");
        return detail.GetProperty("application").GetProperty("activation").GetString()!;
    }

    [Fact]
    public async Task OneApplicationDoesNotInheritAnUnrelatedPendingRevision()
    {
        await using var api = await Fixture();
        await using var db = api.Context();
        var other = new ApplicationRecord { OrganizationId = api.Organization.Id, ProjectId = api.Project.Id, Code = "OTHER_PENDING", Name = "Other", Owner = "Fixture", Status = "Disabled" };
        var node = Node(api.Environment.Id);
        node.Metadata = JsonSerializer.Serialize(new { trafficAdmission = new { revision = 8, appliedRevision = 7,
            appliedInstance = node.InstanceId, pendingApplications = new Dictionary<Guid,bool> { [other.Id] = true } } });
        db.AddRange(other, node);
        await db.SaveChangesAsync();
        Assert.Equal("GatewayPending", await Activation(api, other.Id));
        Assert.Equal("WorkingConfiguration", await Activation(api, api.Application.Id));
        var original = await db.Set<ApplicationRecord>().SingleAsync(a => a.Id == api.Application.Id);
        original.Status = "Disabled";
        await db.SaveChangesAsync();
        Assert.Equal("GatewayConfirmed", await Activation(api, original.Id));
    }

    [Fact]
    public async Task DisabledApplicationWaitsForInstanceHistoryAndExcludesOnlyFormallyRetiredNodes()
    {
        await using var api = await Fixture();
        await using var db = api.Context();
        var app = await db.Set<ApplicationRecord>().SingleAsync(a => a.Id == api.Application.Id);
        app.Status = "Disabled";
        var live = Node(api.Environment.Id);
        live.Metadata = JsonSerializer.Serialize(new { trafficAdmission = new { revision = 2, appliedRevision = 2, appliedInstance = live.InstanceId } });
        var offline = Node(api.Environment.Id);
        offline.Enabled = false;
        offline.LastHeartbeatAt = DateTimeOffset.UtcNow.AddDays(-1);
        db.AddRange(live, offline);
        await db.SaveChangesAsync();
        Assert.Equal("GatewayPending", await Activation(api, app.Id));
        live.Metadata = JsonSerializer.Serialize(new { trafficAdmission = new
            { revision = 2, appliedRevision = 2, appliedInstance = live.InstanceId, retiringInstances = new[]{Guid.NewGuid().ToString()} } });
        db.Add(new GatewayNodeEvent { GatewayNodeId = offline.Id, EventType = "environment_archive_retired", Message = "Fixture retirement" });
        await db.SaveChangesAsync();
        Assert.Equal("GatewayPending", await Activation(api, app.Id));
        live.Metadata = JsonSerializer.Serialize(new { trafficAdmission = new { revision = 2, appliedRevision = 2, appliedInstance = live.InstanceId } });
        await db.SaveChangesAsync();
        Assert.Equal("GatewayConfirmed", await Activation(api, app.Id));
        // Older receipts have no per-application record for a revision which was never confirmed.
        live.Metadata = JsonSerializer.Serialize(new { trafficAdmission = new { revision = 3, appliedRevision = 2, appliedInstance = live.InstanceId } });
        await db.SaveChangesAsync();
        Assert.Equal("GatewayPending", await Activation(api, app.Id));
        live.Metadata = JsonSerializer.Serialize(new { trafficAdmission = new { revision = 3, appliedRevision = 3, appliedInstance = live.InstanceId } });
        var newNode = Node(api.Environment.Id);
        db.Add(newNode);
        await db.SaveChangesAsync();
        Assert.Equal("GatewayPending", await Activation(api, app.Id));
    }

    [Fact]
    public async Task CreatingAndDeletingDisabledApplicationMarksOnlyItsScopeAndRetainsOneDeletionPerEnvironment()
    {
        await using var api = await Fixture();
        await using var db = api.Context();
        var archivedEnv = new EnvironmentRecord { ProjectId = api.Project.Id, Code = "ARCHIVED", Name = "归档环境" };
        var otherProject = new Project { OrganizationId = api.Organization.Id, Code = "OTHER", Name = "其他项目" };
        var otherEnv = new EnvironmentRecord { ProjectId = otherProject.Id, Code = "OTHER", Name = "其他环境" };
        var nodes = new[] { Node(api.Environment.Id), Node(api.Environment.Id) };
        var retired = Node(archivedEnv.Id);
        var outside = Node(otherEnv.Id);
        db.AddRange(archivedEnv, otherProject, otherEnv, retired, outside,
            new GatewayNodeEvent { GatewayNodeId = retired.Id, EventType = "environment_archive_retired", Message = "Fixture retirement" });
        db.AddRange(nodes);
        await db.SaveChangesAsync();
        using var created = await api.WriteAsync(HttpMethod.Post, "/api/v1/applications", new {
            organizationId = api.Organization.Id, projectId = api.Project.Id, code = "DISABLED_APP", name = "Disabled", owner = "Fixture", status = "Disabled"
        });
        created.EnsureSuccessStatusCode();
        var record = (await created.Content.ReadFromJsonAsync<ApplicationDto>())!;
        Assert.Equal("GatewayPending", record.Activation);
        foreach (var node in await db.Set<GatewayNode>().AsNoTracking().Where(n => n.EnvironmentId == api.Environment.Id).ToArrayAsync())
        {
            using var metadata = JsonDocument.Parse(node.Metadata!);
            var traffic = metadata.RootElement.GetProperty("trafficAdmission");
            Assert.True(traffic.GetProperty("pendingApplications").GetProperty(record.Id.ToString()).GetBoolean());
            Assert.Equal(1, traffic.GetProperty("revision").GetInt64());
        }
        using var deleted = await api.WriteAsync(HttpMethod.Delete, "/api/v1/applications/"+record.Id, etag:created.Headers.ETag!.Tag);
        deleted.EnsureSuccessStatusCode();
        var tombstones = await db.Set<GatewayNodeEvent>().Where(e => e.EventType == "traffic.application.deleted").ToArrayAsync();
        Assert.Equal(2, tombstones.Length);
        Assert.Single(tombstones, t => nodes.Any(n => n.Id == t.GatewayNodeId));
        Assert.Single(tombstones, t => t.GatewayNodeId == retired.Id);
        foreach (var tombstone in tombstones)
        {
            using var detail = JsonDocument.Parse(tombstone.Detail);
            Assert.Equal(record.Id, detail.RootElement.GetProperty("applicationId").GetGuid());
        }
        Assert.All(await db.Set<GatewayNode>().AsNoTracking().Where(n => n.Id == outside.Id || n.Id == retired.Id).ToArrayAsync(),
            n => Assert.Null(n.Metadata));
        Assert.False(await db.Set<ApplicationRecord>().AnyAsync(a => a.Id == record.Id));
    }

    private sealed class PauseBeforeReceiptRead : DbCommandInterceptor
    {
        internal TaskCompletionSource Reached { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal TaskCompletionSource Resume { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override async ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(
            DbCommand command, CommandEventData data, InterceptionResult<DbDataReader> result, CancellationToken ct = default)
        {
            if (command.CommandText.Contains("'GatewayConfirmed'", StringComparison.Ordinal) && Reached.TrySetResult())
                await Resume.Task.WaitAsync(TimeSpan.FromSeconds(30), ct);
            return result;
        }
    }

    [Fact]
    public async Task ConcurrentEnableCannotAttachTheNewReceiptToTheOldDisabledDetail()
    {
        var pause = new PauseBeforeReceiptRead();
        await using var api = await Fixture(pause);
        await using var db = api.Context();
        var app = await db.Set<ApplicationRecord>().SingleAsync(a => a.Id == api.Application.Id);
        app.Status = "Disabled";
        var node = Node(api.Environment.Id);
        db.Add(node);
        await db.SaveChangesAsync();
        var path = $"/api/v1/applications/{app.Id}";
        var inFlight = api.Client.GetFromJsonAsync<ApplicationDetailDto>(path);
        try
        {
            await pause.Reached.Task.WaitAsync(TimeSpan.FromSeconds(30));
            app.Status = "Active";
            app.Revision++;
            node.Metadata = JsonSerializer.Serialize(new { trafficAdmission = new
                { revision = 2, appliedRevision = 2, appliedInstance = node.InstanceId } });
            await db.SaveChangesAsync();
        }
        finally
        {
            pause.Resume.TrySetResult();
        }
        var old = (await inFlight)!.Application;
        Assert.Equal(("Disabled", "GatewayPending"), (old.Status, old.Activation));
        var current = (await api.Client.GetFromJsonAsync<ApplicationDetailDto>(path))!.Application;
        Assert.Equal(("Active", "WorkingConfiguration"), (current.Status, current.Activation));
    }
}
