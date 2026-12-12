using System.Text;
using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Catalog;
using WebApi.Contracts.Common;
using WebApi.Contracts.Releases;
using WebApi.Contracts.Runtime;
using WebApi.Domain.Runtime;
using WebApi.Infrastructure.Catalog;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Persistence.Migrations;
using WebApi.Infrastructure.Releases;
using WebApi.Infrastructure.Routing;
using Xunit;

namespace WebApi.Integration.Tests.Support;

internal sealed record HistoricalPublication(Guid First, Guid Second, Guid Rollback, Guid Retry, Guid Third, Guid Fourth, Guid SecondNode)
{
    internal static async Task<HistoricalPublication> SeedAsync(ApiFixture fixture)
    {
        await fixture.InitializeAsync(targetMigration: FormalRotationDecisionProjection.Id);
        await fixture.SeedCatalogAsync();
        await using var db = fixture.Context();
        Assert.Equal(FormalRotationDecisionProjection.Id, (await db.Database.GetAppliedMigrationsAsync()).Last());
        Assert.Equal(GovernanceSchemaFingerprints.Expected[FormalRotationDecisionProjection.Id],
            await db.Database.SqlQueryRaw<string>(GovernanceSchemaFingerprints.Query).SingleAsync());
        await using var transaction = await db.Database.BeginTransactionAsync();
        var environmentRow = await db.Set<EnvironmentRecord>().SingleAsync();
        var environment = environmentRow.Id;
        var at = DateTimeOffset.UtcNow;
        var nodes = Enumerable.Range(1, 2).Select(i => new GatewayNode
        {
            EnvironmentId = environment, NodeName = $"old-node-{i}", AppVersion = "fixture",
            InstanceId = Guid.NewGuid().ToString(), IdentityHash = new string((char)('a' + i), 64)
        }).ToArray();
        db.AddRange(nodes);
        var candidates = new Dictionary<int, (ApiVersion Version, FrozenReleaseCandidate Candidate, string Hash)>();
        var cluster = fixture.Cluster;
        var clusterDto = new ClusterDto(cluster.Id, cluster.ProjectId, environment, cluster.Name, cluster.LoadBalancingPolicy,
            cluster.HealthCheckEnabled, cluster.HealthCheckPath, cluster.HealthCheckIntervalSec, cluster.Status, cluster.Revision,
            [ClusterService.Dto(fixture.Destination)]);
        var routeId = Guid.NewGuid();
        var baseline = new RuntimeSnapshot("2.0", environment, 0, at, [], [], [], []);
        for (var number = 1; number <= 4; number++)
        {
            var version = number == 1 ? await db.Set<ApiVersion>().SingleAsync() : db.Add(new ApiVersion
            {
                ApiId = fixture.Api.Id, Version = $"{number}.0.0", ChangeType = "compatible", CreatedBy = fixture.User.Id, CreatedAt = at
            }).Entity;
            version.Status = "Publishing";
            version.SealedAt = at.AddMilliseconds(number);
            var route = new RouteDto(routeId, version.Id, environment, "orders", "/orders", "/orders", ["GET"],
                cluster.Id, 100, 0, true, 30000, true, number);
            var candidate = new FrozenReleaseCandidate(environment, fixture.Organization.Id, fixture.Project.Id, baseline.ConfigVersion,
                [version.Id], [new(CatalogService.Dto(fixture.Api), CatalogService.Dto(version), [], [])],
                [route], [clusterDto], [], [], [], [new("version", version.Id, version.Revision)]);
            var snapshot = new SnapshotCompiler().Compile(candidate, baseline, number, version.SealedAt.Value);
            var config = new GatewayConfigVersion { EnvironmentId = environment, VersionNo = number,
                Status = number switch { 3 => "Failed", 4 => "Publishing", _ => "Published" },
                SnapshotHash = snapshot.Hash, CreatedBy = fixture.User.Id, CreatedAt = version.SealedAt.Value,
                PublishedAt = number <= 2 ? version.SealedAt : null };
            db.AddRange(config, new GatewayConfigSnapshot { ConfigVersionId = config.Id,
                PayloadBytes = snapshot.Payload.ToArray(), Payload = Encoding.UTF8.GetString(snapshot.Payload.Span),
                SizeBytes = snapshot.Size, CreatedAt = config.CreatedAt });
            candidates.Add(number, (version, candidate, snapshot.Hash));
            // Version 3 follows the rollback to version 1. Version 4 follows the failed deployment of version 3.
            if (number is 1 or 3) baseline = SnapshotValidator.ParsePayload(snapshot.Payload.Span, environment);
        }
        await db.SaveChangesAsync();

        async Task<Guid> RecordAsync(int sequence, int fromVersion, int number, string type, string status, Guid? rollbackOf = null, Guid? recoveryOf = null)
        {
            var (version, candidate, hash) = candidates[number];
            var release = new ReleaseRecord { EnvironmentId = environment, ReleaseNo = $"OLD-{sequence}", ReleaseType = type,
                Status = status, BaselineConfigVersion = fromVersion, FromConfigVersion = fromVersion, ToConfigVersion = number,
                DeploymentSequence = sequence, CandidateBytes = CanonicalJson.Serialize(candidate with { BaselineConfigVersion = fromVersion }), ApprovalPolicy = "[]",
                RequestedBy = fixture.User.Id, PublishRequestedBy = fixture.User.Id, RollbackOf = rollbackOf, RecoveryOf = recoveryOf,
                CreatedAt = at.AddMilliseconds(sequence * 10), CompletedAt = status == "Publishing" ? null : at.AddMilliseconds(sequence * 10 + 1),
                FailureCode = status == "Failed" ? "ack_timeout" : null };
            db.Add(release);
            if (type != "retry")
                db.Add(new ReleaseItem { ReleaseId = release.Id, ResourceType = "version", ResourceId = version.Id, ChangeType = version.ChangeType });
            foreach (var node in nodes)
            {
                db.Add(new ReleaseTarget { ReleaseId = release.Id, NodeId = node.Id, InstanceId = node.InstanceId, CreatedAt = release.CreatedAt });
                if (status == "Succeeded")
                    db.Add(new GatewayAck { ReleaseId = release.Id, NodeId = node.Id, InstanceId = node.InstanceId, ConfigVersion = number,
                        DeploymentSequence = sequence, PayloadHash = hash, AppliedAt = release.CompletedAt!.Value, Success = true });
            }
            await db.SaveChangesAsync();
            return release.Id;
        }

        var first = await RecordAsync(1, 0, 1, "publish", "Succeeded");
        var second = await RecordAsync(2, 1, 2, "publish", "Succeeded");
        var rollback = await RecordAsync(3, 2, 1, "rollback", "Failed", rollbackOf: second);
        var retry = await RecordAsync(4, 1, 1, "retry", "Succeeded", recoveryOf: rollback);
        var third = await RecordAsync(5, 1, 3, "publish", "Failed");
        var fourth = await RecordAsync(6, 3, 4, "publish", "Publishing");
        environmentRow.DesiredConfigVersion = 4;
        environmentRow.DeploymentSequence = 6;
        await db.SaveChangesAsync();
        await transaction.CommitAsync();
        return new(first, second, rollback, retry, third, fourth, nodes[1].Id);
    }
}
