using System.Net.Http.Json;
using System.Security.Cryptography;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using WebApi.ConsoleHost;
using WebApi.Contracts.Common;
using WebApi.Contracts.Gateway;
using WebApi.Contracts.Runtime;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Integration.Tests.Support;

internal static class SnapshotManagementFixture
{
    public static async Task RunAsync(string directory, string owner, string revision, Func<string, object, Task> write)
    {
        await using var deployment = new DeploymentScenario();
        await deployment.InitializeAsync();
        var api = deployment.Api;
        var accounts = await AccountsAsync(api);
        var snapshots = $"/api/v1/environments/{api.Environment.Id}/snapshots";
        var timeline = new List<object>();

        async Task ObserveAsync(string stage, Guid releaseId)
        {
            var list = await api.Client.GetFromJsonAsync<PageResult<SnapshotInfo>>(snapshots);
            await using var db = api.Context();
            var state = await db.Set<ReleaseRecord>().Where(row => row.Id == releaseId).Select(row => row.Status).SingleAsync();
            timeline.Add(new { stage, releaseId, releaseState = state, versions = list!.Items.Select(row => new { row.ConfigVersion, row.Status }).ToArray() });
        }

        var first = await deployment.ReadyAsync();
        using var queued = await ApiFixture.CommandAsync(api.Client, $"/api/v1/releases/{first}/publish");
        queued.EnsureSuccessStatusCode();
        await ObserveAsync("v1-queued", first);
        await deployment.BuildQueuedAsync();
        await ObserveAsync("v1-built", first);
        await deployment.AckAllAsync(first);
        await ObserveAsync("v1-acknowledged", first);
        var second = await deployment.PublishAsync();
        await ObserveAsync("v2-acknowledged", second);
        var original = await deployment.DesiredAsync(first);
        var replacement = await deployment.DesiredAsync(second);

        await using var console = ConsoleHostApp.Build(["--environment", "Development"], builder =>
        {
            builder.WebHost.UseUrls("http://0.0.0.0:18080");
            builder.Configuration["Console:DistDirectory"] = "/console-dist";
            builder.Configuration["Console:ControlPlaneUrl"] = api.Client.BaseAddress!.ToString();
            builder.Logging.ClearProviders();
        });
        await console.StartAsync();
        try
        {
            await write("browser-private.json", new { owner, accounts });
            await write("context.json", new { owner, productRevision = revision, environmentId = api.Environment.Id,
                classification = "isolated-real-http-postgres-production-console-simulated-gateway-acks",
                versions = new[] { Describe(original), Describe(replacement) } });

            // Only a draft created through the console in this fixture's environment can advance.
            var stop = Path.Combine(directory, "stop");
            var draftFile = Path.Combine(directory, "commands", "rollback-draft");
            while (!File.Exists(stop) && !File.Exists(draftFile)) await Task.Delay(100);
            if (!File.Exists(stop))
            {
                var draftId = Guid.Parse(await File.ReadAllTextAsync(draftFile));
                await using (var db = api.Context())
                {
                    var draft = await db.Set<ReleaseRecord>().SingleAsync(row => row.EnvironmentId == api.Environment.Id && row.ReleaseType == "rollback");
                    if (draft.Id != draftId || draft.RollbackOf != second || draft.ToConfigVersion != 1 || draft.Status != "Draft")
                        throw new InvalidOperationException("Unexpected rollback draft.");
                }
                using var submit = await ApiFixture.CommandAsync(api.Client, $"/api/v1/releases/{draftId}/submit");
                submit.EnsureSuccessStatusCode();
                await ObserveAsync("rollback-submitted", draftId);
                await deployment.ApproveAsync(draftId);
                // A browser review can outlast the normal node heartbeat grace period.
                for (var i = 0; i < deployment.NodeIds.Length; i++)
                {
                    using var beat = await deployment.NodeAsync(i, $"/internal/v1/nodes/{deployment.NodeIds[i]}/heartbeat",
                        new NodeHeartbeat(deployment.Instances[i], replacement.Envelope.ConfigVersion, replacement.Envelope.DeploymentSequence, "Ready"));
                    beat.EnsureSuccessStatusCode();
                }
                await deployment.BuildAsync(draftId);
                var restored = await deployment.DesiredAsync(draftId);
                await deployment.AckAllAsync(draftId);
                await ObserveAsync("rollback-acknowledged", draftId);

                var third = await deployment.PublishAsync(acknowledge: false);
                var envelope = (await deployment.DesiredAsync(third)).Envelope;
                using var rejected = await deployment.NodeAsync(0, $"/internal/v1/nodes/{deployment.NodeIds[0]}/ack",
                    new NodeAck(deployment.Instances[0], third, envelope.ConfigVersion, envelope.DeploymentSequence,
                        envelope.PayloadHash, DateTimeOffset.UtcNow, false, "invalid_snapshot"));
                rejected.EnsureSuccessStatusCode();
                await ObserveAsync("v3-node-rejected", third);
                await write("lifecycle.json", new { owner, timeline, restored = Describe(restored),
                    payloadBytesMatch = restored.Payload.AsSpan().SequenceEqual(original.Payload), enrolledTestNodes = deployment.NodeIds.Length });
                while (!File.Exists(stop)) await Task.Delay(100);
            }
        }
        finally { await console.StopAsync(); }
    }

    private static object Describe(DesiredConfigResponse desired) => new
    {
        desired.Envelope.ReleaseId, desired.Envelope.ConfigVersion, desired.Envelope.DeploymentSequence,
        payloadHash = Convert.ToHexStringLower(SHA256.HashData(desired.Payload)), sizeBytes = desired.Payload.LongLength
    };

    private static async Task<List<object>> AccountsAsync(ApiFixture api)
    {
        var accounts = new List<object> { new { name = "writer", api.User.Username, api.Password } };
        await using var db = api.Context();
        var permissions = await db.Set<Permission>().ToDictionaryAsync(row => row.Code);
        foreach (var name in new[] { "viewer", "read-scope", "no-config" })
        {
            var user = new UserRecord { Username = "snapshot-" + name, DisplayName = "快照验收 " + name, SecurityStamp = Guid.NewGuid().ToString("N") };
            var password = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
            user.PasswordHash = new PasswordHasher<UserRecord>().HashPassword(user, password);
            var role = new Role { Code = "snapshot-" + name, Name = "快照验收 " + name, OrganizationId = api.Organization.Id };
            db.AddRange(user, role, new UserRole { UserId = user.Id, RoleId = role.Id });
            var grants = new List<string> { "organization.read", "project.read", "environment.read" };
            if (name != "no-config") grants.Add("gateway.config.read");
            if (name != "viewer") grants.AddRange(["release.read", "release.rollback"]);
            foreach (var code in grants) db.Add(new RolePermission { RoleId = role.Id, PermissionId = permissions[code].Id });
            db.Add(new UserProjectScope { UserId = user.Id, OrganizationId = api.Organization.Id, ProjectId = api.Project.Id,
                EnvironmentId = api.Environment.Id, AccessMode = name == "read-scope" ? "read" : "read_write" });
            accounts.Add(new { name, user.Username, password });
        }
        await db.SaveChangesAsync();
        return accounts;
    }
}
