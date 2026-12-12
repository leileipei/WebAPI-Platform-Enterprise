using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Common;
using WebApi.Contracts.Gateway;
using WebApi.Contracts.Releases;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Persistence.Migrations;
using WebApi.Integration.Tests.Support;
using Xunit;
using Xunit.Abstractions;

namespace WebApi.Integration.Tests;

public sealed class SnapshotLifecycleTests(ITestOutputHelper output)
{
    [Fact]
    public async Task DirectorySeparatesBuildValidationAndPublicationAcrossFailuresAndRollback()
    {
        await using var scenario = new DeploymentScenario();
        await scenario.InitializeAsync();
        var api = scenario.Api;
        var env = api.Environment.Id;
        var directory = $"/api/v1/environments/{env}/snapshots";
        async Task Observe(string stage, params string[] expected)
        {
            var page = await api.Client.GetFromJsonAsync<PageResult<SnapshotInfo>>(directory);
            var rows = page!.Items.OrderBy(v => v.ConfigVersion).ToArray();
            Assert.Equal(expected, rows.Select(v => v.Status));
            Assert.Equal(rows.Length, page.Total);
            await using var db = api.Context();
            var sql = await db.Database.SqlQuery<string>($"""
                SELECT status AS "Value" FROM (
                    SELECT version_no, status FROM gateway_config_versions WHERE environment_id={env}
                    UNION ALL SELECT snapshot_build_version, status FROM release_records
                    WHERE environment_id={env} AND snapshot_build_version IS NOT NULL AND COALESCE(deployment_sequence,0)=0
                    AND status IN ('Building','Failed')
                ) snapshots ORDER BY version_no
                """).ToArrayAsync();
            Assert.Equal(expected, sql);
            output.WriteLine(JsonSerializer.Serialize(new {stage, snapshots=rows.Select(v=>new {v.ConfigVersion,v.Status,v.LatestDeploymentState,v.SizeBytes}),sql}));
        }
        var first = await scenario.ReadyAsync();
        using (var queued = await ApiFixture.CommandAsync(api.Client,$"/api/v1/releases/{first}/publish")) queued.EnsureSuccessStatusCode();
        await Observe("queued","Building");
        using (var detail = await api.Client.GetAsync(directory + "/1")) Assert.Equal(HttpStatusCode.NotFound, detail.StatusCode);
        await scenario.BuildQueuedAsync();
        await Observe("validated","Validated");
        var firstEnvelope = (await scenario.DesiredAsync(first)).Envelope;
        await scenario.AckAsync(0, firstEnvelope);
        await Observe("one of two nodes","Validated");
        await scenario.AckAsync(1, firstEnvelope);
        await Observe("all nodes","Published");
        var second = await scenario.PublishAsync();
        await Observe("second publication","Superseded","Published");
        var third = await scenario.PublishAsync(acknowledge:false);
        var envelope = (await scenario.DesiredAsync(third)).Envelope;
        await scenario.AckAsync(0,envelope);
        var rejection = new NodeAck(scenario.Instances[1],third,envelope.ConfigVersion,envelope.DeploymentSequence,
            envelope.PayloadHash,DateTimeOffset.UtcNow,false,"invalid_snapshot");
        using (var response = await scenario.NodeAsync(1,$"/internal/v1/nodes/{scenario.NodeIds[1]}/ack",rejection))
            response.EnsureSuccessStatusCode();
        await Observe("partial deployment rejected","Superseded","Published","Failed");

        async Task<Guid> Rollback(Guid release)
        {
            using var created = await ApiFixture.CommandAsync(api.Client,$"/api/v1/releases/{release}/rollback", new CreateRollbackRequest(1));
            created.EnsureSuccessStatusCode();
            var id = (await created.Content.ReadFromJsonAsync<ReleaseDto>())!.Id;
            using var submitted = await ApiFixture.CommandAsync(api.Client,$"/api/v1/releases/{id}/submit");
            submitted.EnsureSuccessStatusCode();
            await scenario.ApproveAsync(id);
            await scenario.BuildAsync(id);
            return id;
        }
        var failedRollback = await Rollback(third);
        var rollbackEnvelope = (await scenario.DesiredAsync(failedRollback)).Envelope;
        Assert.Equal(firstEnvelope.PayloadHash,rollbackEnvelope.PayloadHash);
        using (var response = await scenario.NodeAsync(0,$"/internal/v1/nodes/{scenario.NodeIds[0]}/ack",
            new NodeAck(scenario.Instances[0],failedRollback,1,rollbackEnvelope.DeploymentSequence,
                rollbackEnvelope.PayloadHash,DateTimeOffset.UtcNow,false,"invalid_snapshot")))
            response.EnsureSuccessStatusCode();
        await Observe("failed rollback keeps publication history","Superseded","Published","Failed");
        using var retry = await ApiFixture.CommandAsync(api.Client,$"/api/v1/releases/{failedRollback}/retry");
        retry.EnsureSuccessStatusCode();
        var succeededRollback = (await retry.Content.ReadFromJsonAsync<ReleaseDto>())!.Id;
        await scenario.BuildQueuedAsync();
        await scenario.AckAllAsync(succeededRollback);
        await Observe("rollback republished exact historical bytes","Published","Superseded","Failed");
        var notBuilt = await scenario.ReadyAsync();
        using (var queued = await ApiFixture.CommandAsync(api.Client,$"/api/v1/releases/{notBuilt}/publish")) queued.EnsureSuccessStatusCode();
        await using (var db=api.Context())
            await db.Set<GatewayNode>().Where(node=>node.Id==scenario.NodeIds[0]).ExecuteUpdateAsync(set=>
                set.SetProperty(node=>node.LastHeartbeatAt,DateTimeOffset.UtcNow.AddHours(-1)));
        await scenario.BuildQueuedAsync();
        await Observe("build failed before issuing bytes","Published","Superseded","Failed","Failed");
        using var missing = await api.Client.GetAsync(directory + "/4");
        Assert.Equal(HttpStatusCode.NotFound,missing.StatusCode);
        using var history = await api.Client.GetAsync(directory + "/2");
        history.EnsureSuccessStatusCode();
    }
    [Fact]
    public async Task UpgradeUsesConfirmedDeploymentsToClassifyLegacyArchiveRowsAndPreservesTheirBytes()
    {
        await using var scenario = new DeploymentScenario();
        await scenario.InitializeAsync();
        await scenario.PublishAsync();
        await scenario.PublishAsync();
        var queued = await scenario.ReadyAsync();
        using (var publish = await ApiFixture.CommandAsync(scenario.Api.Client,$"/api/v1/releases/{queued}/publish")) publish.EnsureSuccessStatusCode();
        await using var db=scenario.Api.Context();
        var hashes=await db.Set<GatewayConfigVersion>().OrderBy(v=>v.VersionNo).Select(v=>v.SnapshotHash).ToArrayAsync();
        var env=scenario.Api.Environment.Id;
        await db.Database.ExecuteSqlInterpolatedAsync($"UPDATE gateway_config_versions SET status='Published' WHERE environment_id={env}");
        // Recreate the prior schema and EF history in this disposable database.
        await db.Database.ExecuteSqlRawAsync("ALTER TABLE release_records DROP COLUMN snapshot_build_version");
        await db.Database.ExecuteSqlInterpolatedAsync($"""DELETE FROM "__EFMigrationsHistory" WHERE "MigrationId"={SnapshotBuildLifecycle.Id}""");
        await db.Database.MigrateAsync();
        var page=await scenario.Api.Client.GetFromJsonAsync<PageResult<SnapshotInfo>>($"/api/v1/environments/{env}/snapshots");
        var rows=page!.Items.OrderBy(v=>v.ConfigVersion).ToArray();
        Assert.Equal(new[]{"Superseded","Published","Building"},rows.Select(v=>v.Status));
        Assert.Equal(hashes,rows.Take(2).Select(v=>v.PayloadHash));
        Assert.Null(rows[2].PayloadHash);
        Assert.Equal(3L,await db.Set<ReleaseRecord>().Where(r=>r.Id==queued).Select(r=>r.SnapshotBuildVersion).SingleAsync());
        output.WriteLine(JsonSerializer.Serialize(new {stage="legacy upgrade",statuses=rows.Select(v=>v.Status),preservedByteHashes=hashes}));
    }

}
