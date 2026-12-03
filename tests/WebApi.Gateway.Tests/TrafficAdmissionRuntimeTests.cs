using System.Net.Http.Json;
using System.Net;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Logging;
using WebApi.Contracts.Gateway;
using WebApi.Gateway.Configuration;
using WebApi.Gateway.Storage;
using WebApi.Gateway.Tests.Support;
using WebApi.Gateway.Workers;
using WebApi.Infrastructure.Persistence.Entities;
using Xunit;
using Xunit.Abstractions;

namespace WebApi.Gateway.Tests;

public sealed class TrafficAdmissionRuntimeTests(ITestOutputHelper output)
{
    [Theory]
    [InlineData(412, 1, 2, true)]
    [InlineData(412, 4, 3, false)]
    [InlineData(409, 1, 1, false)]
    public async Task RegistrationRetriesAChangedPolicyButNeverConfirmsAnObsoleteInstance(
        int rejectionStatus, int rejectedReceipts, int expectedReads, bool succeeds)
    {
        var dir = Directory.CreateTempSubdirectory();
        try
        {
            var node = Guid.NewGuid();
            var environment = Guid.NewGuid();
            var instance = Guid.NewGuid();
            var reads = 0;
            var receipts = 0;
            var builder = WebApplication.CreateBuilder();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            builder.Logging.ClearProviders();
            await using var server = builder.Build();
            server.MapPost("/internal/v1/nodes/register", () => Results.Ok(new RegisteredNode(node, environment, instance)));
            var path = "/internal/v1/nodes/" + node + "/traffic-admission";
            server.MapGet(path, () => Results.Ok(new TrafficAdmissionPolicy(node, environment, "node",
                Interlocked.Increment(ref reads), true, [])));
            server.MapPost(path + "/ack", (TrafficAdmissionAck ack) =>
            {
                Assert.Equal(instance, ack.InstanceId);
                Assert.Equal(reads, ack.Revision);
                return Interlocked.Increment(ref receipts) <= rejectedReceipts ? Results.StatusCode(rejectionStatus) : Results.NoContent();
            });
            await server.StartAsync();
            var secret = Path.Combine(dir.FullName, "node.secret");
            await File.WriteAllTextAsync(secret, Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)));
            var settings = new GatewaySettings(environment, "node", secret, dir.FullName, new Uri(GatewayFixture.Url(server)), false, instance);
            using var client = new NodeClient(settings, traffic: new TrafficAdmissionStore(settings, NullLogger<TrafficAdmissionStore>.Instance));
            if (succeeds)
            {
                await client.RegisterAsync();
                Assert.Equal(node, client.NodeId);
            }
            else
            {
                var error = await Assert.ThrowsAsync<HttpRequestException>(() => client.RegisterAsync());
                Assert.Equal((HttpStatusCode)rejectionStatus, error.StatusCode);
                Assert.Null(client.NodeId);
            }
            Assert.Equal(expectedReads, reads);
            Assert.Equal(reads, receipts);
        }
        finally { dir.Delete(true); }
    }

    [Fact]
    public void OnlyTheSameExclusivelyOwnedLinuxVolumeCanConfirmAnUncleanLocalPredecessor()
    {
        if (!OperatingSystem.IsLinux()) return;
        var dir = Directory.CreateTempSubdirectory();
        try
        {
            var settings = new GatewaySettings(Guid.NewGuid(), "gateway", "", dir.FullName, new Uri("http://localhost"), false, Guid.NewGuid());
            using (var process = new TrafficProcessOwner(settings))
            {
                process.Open();
                Assert.Null(process.PreviousStoppedInstance);
                process.Registered(Guid.NewGuid());
                using var concurrent = new TrafficProcessOwner(settings);
                Assert.Throws<IOException>(() => concurrent.Open());
            }
            var state = Path.Combine(dir.FullName, "traffic-state");
            Assert.True(Directory.Exists(state));
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute, File.GetUnixFileMode(state));
            var clone = Directory.CreateDirectory(Path.Combine(dir.FullName, "clone"));
            var copiedState = Directory.CreateDirectory(Path.Combine(clone.FullName, "traffic-state"),
                UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            File.Copy(Path.Combine(state, "owner.json"), Path.Combine(copiedState.FullName, "owner.json"));
            using var copied = new TrafficProcessOwner(settings with { LkgDirectory = clone.FullName, InstanceId = Guid.NewGuid() });
            copied.Open();
            Assert.Null(copied.PreviousStoppedInstance);
            using var next = new TrafficProcessOwner(settings with { InstanceId = Guid.NewGuid() });
            next.Open();
            Assert.Equal(settings.InstanceId, next.PreviousStoppedInstance);
        }
        finally { dir.Delete(true); }
    }

    [Fact]
    public async Task ExplicitStopSurvivesHostBootChangeAndIsDeliveredOnlyForItsRegisteredNode()
    {
        var dir = Directory.CreateTempSubdirectory();
        try
        {
            var node = Guid.NewGuid();
            var environment = Guid.NewGuid();
            var received = new List<Guid>();
            var online = false;
            var builder = WebApplication.CreateBuilder();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            builder.Logging.ClearProviders();
            await using var server = builder.Build();
            server.MapPost("/internal/v1/nodes/register", (RegisterNodeRequest request) =>
                Results.Ok(new RegisteredNode(node, environment, request.InstanceId)));
            var route = $"/internal/v1/nodes/{node}/traffic-admission";
            server.MapGet(route, () => Results.Ok(new TrafficAdmissionPolicy(node, environment, "gateway", 1, false, [])));
            server.MapPost(route + "/ack", () => Results.NoContent());
            server.MapPost(route + "/stopped", (TrafficInstanceStopped stop) =>
            {
                received.Add(stop.InstanceId);
                return online ? Results.NoContent() : Results.StatusCode(503);
            });
            await server.StartAsync();
            var secret = Path.Combine(dir.FullName, "node.secret");
            await File.WriteAllTextAsync(secret, Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)));
            var settings = new GatewaySettings(environment, "gateway", secret, dir.FullName, new Uri(GatewayFixture.Url(server)), false, Guid.NewGuid());
            var oldBoot = Guid.NewGuid();
            var newBoot = Guid.NewGuid();
            using (var owner = new TrafficProcessOwner(settings, () => oldBoot))
            using (var client = new NodeClient(settings, traffic: new(settings, NullLogger<TrafficAdmissionStore>.Instance, owner), trafficOwner: owner))
            {
                await client.RegisterAsync();
                await Assert.ThrowsAsync<HttpRequestException>(() => client.StopTrafficAsync(default));
                Assert.Empty(owner.Pending(Guid.NewGuid()));
                var receipt = Assert.Single(owner.Pending(node));
                var file = Path.Combine(dir.FullName, "traffic-state", receipt.Name);
                if (!OperatingSystem.IsWindows())
                    Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(file));
                using var data = JsonDocument.Parse(await File.ReadAllBytesAsync(file));
                Assert.Equal(node, data.RootElement.GetProperty("nodeId").GetGuid());
                Assert.Equal(settings.InstanceId, data.RootElement.GetProperty("instanceId").GetGuid());
            }
            online = true;
            var next = settings with { InstanceId = Guid.NewGuid() };
            using var replacement = new TrafficProcessOwner(next, () => newBoot);
            using var nextClient = new NodeClient(next, traffic: new(next, NullLogger<TrafficAdmissionStore>.Instance, replacement), trafficOwner: replacement);
            await nextClient.RegisterAsync();
            Assert.Null(replacement.PreviousStoppedInstance);
            Assert.Equal(new[] { settings.InstanceId, settings.InstanceId }, received);
            Assert.Empty(replacement.Pending(node));
        }
        finally { dir.Delete(true); }
    }

    [Fact]
    public async Task CancelledShutdownPersistsTheRegisteredStopBeforeNetworkDelivery()
        => await CheckInterruptedStopAsync(registrationInFlight: false);

    [Fact]
    public async Task ARegistrationReceiptArrivingAfterShutdownPersistsTheStoppedInstance()
        => await CheckInterruptedStopAsync(registrationInFlight: true);

    private static async Task CheckInterruptedStopAsync(bool registrationInFlight)
    {
        var dir = Directory.CreateTempSubdirectory();
        var registerArrived = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var returnRegistration = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        try
        {
            var node = Guid.NewGuid();
            var environment = Guid.NewGuid();
            var old = Guid.NewGuid();
            var delivered = new List<Guid>();
            var applied = new List<Guid>();
            var builder = WebApplication.CreateBuilder();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            builder.Logging.ClearProviders();
            await using var server = builder.Build();
            server.MapPost("/internal/v1/nodes/register", async (RegisterNodeRequest request) => {
                if (registrationInFlight && request.InstanceId == old)
                {
                    registerArrived.TrySetResult();
                    await returnRegistration.Task.WaitAsync(TimeSpan.FromSeconds(10));
                }
                return Results.Ok(new RegisteredNode(node, environment, request.InstanceId));
            });
            var route = $"/internal/v1/nodes/{node}/traffic-admission";
            server.MapGet(route, () => Results.Ok(new TrafficAdmissionPolicy(node, environment, "gateway", 1, false, [])));
            server.MapPost(route + "/ack", (TrafficAdmissionAck ack) => { applied.Add(ack.InstanceId); return Results.NoContent(); });
            server.MapPost(route + "/stopped", (TrafficInstanceStopped stop) => { delivered.Add(stop.InstanceId); return Results.NoContent(); });
            await server.StartAsync();
            var secret = Path.Combine(dir.FullName, "node.secret");
            await File.WriteAllTextAsync(secret, Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)));
            var settings = new GatewaySettings(environment, "gateway", secret, dir.FullName, new Uri(GatewayFixture.Url(server)), false, old);
            using (var owner = new TrafficProcessOwner(settings))
            using (var client = new NodeClient(settings, traffic: new(settings, NullLogger<TrafficAdmissionStore>.Instance, owner), trafficOwner: owner))
            {
                var registration = client.RegisterAsync();
                if (registrationInFlight)
                {
                    await registerArrived.Task.WaitAsync(TimeSpan.FromSeconds(10));
                    await client.StopTrafficAsync(new CancellationToken(canceled: true));
                    returnRegistration.TrySetResult();
                    await Assert.ThrowsAsync<InvalidOperationException>(() => registration);
                    Assert.Null(client.NodeId);
                }
                else
                {
                    await registration;
                    await Assert.ThrowsAnyAsync<OperationCanceledException>(() => client.StopTrafficAsync(new CancellationToken(canceled: true)));
                }
                Assert.Equal(old, Assert.Single(owner.Pending(node)).Instance);
                Assert.Empty(delivered);
            }
            var next = settings with { InstanceId = Guid.NewGuid() };
            using var replacement = new TrafficProcessOwner(next);
            using var nextClient = new NodeClient(next, traffic: new(next, NullLogger<TrafficAdmissionStore>.Instance, replacement), trafficOwner: replacement);
            await nextClient.RegisterAsync();
            Assert.Equal(registrationInFlight ? new[] { next.InstanceId } : new[] { old, next.InstanceId }, applied);
            Assert.Equal(old, Assert.Single(delivered));
            Assert.Empty(replacement.Pending(node));
        }
        finally { returnRegistration.TrySetResult(); dir.Delete(true); }
    }

    [Fact]
    public void ARestoredSignedStopRequiresTheRecordedEnrollmentWithoutInferringTheVolumesLastOwner()
    {
        var dir = Directory.CreateTempSubdirectory();
        try
        {
            var node = Guid.NewGuid();
            var settings = new GatewaySettings(Guid.NewGuid(), "gateway", Path.Combine(dir.FullName, "node.secret"),
                Path.Combine(dir.FullName, "original"), new Uri("http://localhost"), false, Guid.NewGuid());
            File.WriteAllText(settings.SecretFile, Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)));
            using (var owner = new TrafficProcessOwner(settings))
            {
                owner.Open(); owner.Registered(node); Assert.True(owner.SaveStop(node));
            }
            foreach (var correctEnrollment in new[] { true, false })
            {
                var disk = Path.Combine(dir.FullName, correctEnrollment ? "restored" : "other-enrollment");
                var target = Path.Combine(disk, "traffic-state");
                if (OperatingSystem.IsWindows()) Directory.CreateDirectory(target);
                else Directory.CreateDirectory(target, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
                foreach (var file in Directory.GetFiles(Path.Combine(settings.LkgDirectory, "traffic-state"), "*.json"))
                    File.Copy(file, Path.Combine(target, Path.GetFileName(file)));
                var secret = settings.SecretFile;
                if (!correctEnrollment)
                {
                    secret = Path.Combine(disk,"node.secret");
                    File.WriteAllText(secret, Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)));
                }
                using var restored = new TrafficProcessOwner(settings with { LkgDirectory = disk, SecretFile = secret, InstanceId = Guid.NewGuid() });
                restored.Open(); Assert.Null(restored.PreviousStoppedInstance);
                restored.Registered(node);
                if (correctEnrollment) Assert.Equal(settings.InstanceId, Assert.Single(restored.Pending(node)).Instance);
                else Assert.Empty(restored.Pending(node));
                Assert.Single(Directory.GetFiles(target,"stopped-*.json"));
            }
        }
        finally { dir.Delete(true); }
    }

    [Fact]
    public async Task AnUnknownHistoricalStopDoesNotDelayIsolationOrAnotherRegisteredStop()
    {
        await using var fixture = new GatewayFixture();
        var requests = new StopRequestCounter();
        fixture.ConfigureControl = builder => builder.Services.AddSingleton<IStartupFilter>(requests);
        await fixture.InitializeAsync();
        var release = await fixture.PublishAsync();
        await fixture.ApplyBothAsync(release);
        var current = fixture.Gateways[0].Services;
        var settings = current.GetRequiredService<GatewaySettings>();
        var node = current.GetRequiredService<NodeClient>().NodeId!.Value;
        var unknownAfterRestore = Guid.NewGuid();
        var disk = Path.Combine(fixture.Directory, "restored-node");
        foreach (var stopped in new[] { unknownAfterRestore, settings.InstanceId })
        {
            var historical = settings with { LkgDirectory = disk, InstanceId = stopped };
            using var history = new TrafficProcessOwner(historical);
            history.Open();
            history.Registered(node);
            Assert.True(history.SaveStop(node));
        }
        await using (var db = fixture.Control.Context())
        {
            var record = await db.Set<GatewayNode>().SingleAsync(n => n.Id == node);
            var metadata = System.Text.Json.Nodes.JsonNode.Parse(record.Metadata!)!;
            var admission = metadata["trafficAdmission"]!;
            admission["revision"] = admission["revision"]!.GetValue<long>() + 1;
            admission["isolated"] = true;
            record.Metadata = metadata.ToJsonString();
            await db.SaveChangesAsync();
        }
        fixture.ConfigureGateway = builder => builder.Configuration["Gateway:LkgDirectory"] = disk;
        await fixture.RestartAsync(0, register:false);
        var replacement = fixture.Gateways[0].Services;
        await replacement.GetRequiredService<NodeClient>().RegisterAsync();
        Assert.True((await replacement.GetRequiredService<ConfigWatcher>().AcceptAsync(release)).Applied);
        using var blocked = await fixture.RequestAsync(0);
        using var ready = await fixture.Clients[0].GetAsync("/health/ready");
        using var live = await fixture.Clients[0].GetAsync("/health/live");
        using var peer = await fixture.RequestAsync(1);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, blocked.StatusCode);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, ready.StatusCode);
        Assert.Equal(HttpStatusCode.OK, live.StatusCode);
        Assert.Equal(HttpStatusCode.OK, peer.StatusCode);
        var remaining = Assert.Single(replacement.GetRequiredService<TrafficProcessOwner>().Pending(node));
        Assert.Equal(unknownAfterRestore, remaining.Instance);
        Assert.Equal(1, requests.Conflicts);
        Assert.True(requests.Confirmed > 0);
        var attempts = requests.Attempts;
        Assert.True(attempts >= 2);
        await Heartbeat(fixture, 0);
        await Heartbeat(fixture, 0);
        Assert.Equal(attempts, requests.Attempts);
        await using var verification = fixture.Control.Context();
        var applied = await verification.Set<GatewayNode>().SingleAsync(n => n.Id == node);
        using var properties = JsonDocument.Parse(applied.Metadata!);
        var traffic = properties.RootElement.GetProperty("trafficAdmission");
        Assert.Equal(traffic.GetProperty("revision").GetInt64(), traffic.GetProperty("appliedRevision").GetInt64());
        Assert.Equal(replacement.GetRequiredService<GatewaySettings>().InstanceId, traffic.GetProperty("appliedInstance").GetGuid());
        output.WriteLine($"Historical stops: HTTP 409={requests.Conflicts}, HTTP 204={requests.Confirmed}, unknown receipt retained={remaining.Instance == unknownAfterRestore}. " +
            $"Isolated gateway: business={(int)blocked.StatusCode}, ready={(int)ready.StatusCode}, live={(int)live.StatusCode}; peer business={(int)peer.StatusCode}. " +
            $"Immediate heartbeat retries={requests.Attempts - attempts}.");
    }

    private sealed class StopRequestCounter : IStartupFilter
    {
        internal int Attempts;
        internal int Conflicts;
        internal int Confirmed;
        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use(async (context, onward) =>
            {
                if (context.Request.Path.Value?.EndsWith("/traffic-admission/stopped", StringComparison.Ordinal) == true)
                {
                    Interlocked.Increment(ref Attempts);
                    context.Response.OnStarting(() =>
                    {
                        if (context.Response.StatusCode == 409) Interlocked.Increment(ref Conflicts);
                        if (context.Response.StatusCode == 204) Interlocked.Increment(ref Confirmed);
                        return Task.CompletedTask;
                    });
                }
                await onward();
            });
            next(app);
        };
    }

    [Fact]
    public async Task LegacyRegistrationMarkerRequiresFreshOnlinePolicyBeforeAdmission()
    {
        var dir = Directory.CreateTempSubdirectory();
        try
        {
            var settings = new GatewaySettings(Guid.NewGuid(), "gateway", "", dir.FullName, new Uri("http://localhost"), false, Guid.NewGuid());
            var node = Guid.NewGuid();
            var policy = new TrafficAdmissionPolicy(node, settings.EnvironmentId, settings.NodeName, 3, false, []);
            TrafficAdmissionStore Open() => new(settings, NullLogger<TrafficAdmissionStore>.Instance);
            await Open().ApplyAsync(node, policy, default);
            var legacy = Path.Combine(dir.FullName, "traffic-registration-required");
            await File.WriteAllBytesAsync(legacy, []);
            var waiting = Open();
            Assert.False(waiting.CanServe);
            await waiting.ApplyAsync(node, policy, default);
            Assert.True(waiting.CanServe);
            Assert.False(File.Exists(legacy));
            Assert.True(Open().CanServe);
        }
        finally { dir.Delete(true); }
    }

    [Fact]
    public async Task UnknownCorruptAndRegressingPoliciesRequireFreshConfirmation()
    {
        var dir = Directory.CreateTempSubdirectory();
        try
        {
            var node = Guid.NewGuid();
            var disabled = Guid.NewGuid();
            var settings = new GatewaySettings(Guid.NewGuid(), "gateway", "", dir.FullName, new Uri("http://localhost"), false, Guid.NewGuid());
            TrafficAdmissionStore Open() => new(settings, NullLogger<TrafficAdmissionStore>.Instance);
            var policy = new TrafficAdmissionPolicy(node, settings.EnvironmentId, settings.NodeName, 2, false, [disabled]);
            var store = Open();
            Assert.False(store.CanServe);
            await store.ApplyAsync(node, policy, default);
            Assert.True(Open().CanServe);
            Assert.False(Open().AllowsApplication(disabled));
            Assert.True(store.AllowsApplication(Guid.NewGuid()));
            await Assert.ThrowsAsync<InvalidDataException>(() => store.ApplyAsync(node, policy with { Revision = 1 }, default));
            await Assert.ThrowsAsync<InvalidDataException>(() => store.ApplyAsync(node, policy with { DisabledApplicationIds = [] }, default));
            await Assert.ThrowsAsync<InvalidDataException>(() => store.ApplyAsync(node, policy with { EnvironmentId = Guid.NewGuid() }, default));
            Assert.False(store.AllowsApplication(disabled));
            await File.WriteAllTextAsync(Path.Combine(dir.FullName, "traffic-admission.json"), "{");
            store = Open();
            Assert.False(store.CanServe);
            await store.ApplyAsync(node, policy, default);
            Assert.False(Open().AllowsApplication(disabled));
        }
        finally { dir.Delete(true); }
    }

    [Fact]
    public async Task ApplicationStatusChangeIsConfirmedByBothGatewaysWithoutPublishing()
    {
        await using var fixture = new GatewayFixture();
        await fixture.InitializeAsync();
        var release = await fixture.PublishAsync();
        await fixture.ApplyBothAsync(release);
        var nodes = fixture.Gateways.Select(g => g.Services.GetRequiredService<NodeClient>()).ToArray();
        var stores = fixture.Gateways.Select(g => g.Services.GetRequiredService<RuntimeGenerationStore>()).ToArray();
        var path = "/api/v1/applications/" + fixture.Control.Application.Id;

        using var pending = await Change(fixture, "Disabled");
        Assert.Equal(HttpStatusCode.Accepted, pending.StatusCode);
        Assert.Equal("GatewayPending", (await pending.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("activation").GetString());
        await nodes[0].HeartbeatAsync(stores[0], default);
        using var partial = await fixture.Control.Client.GetAsync(path);
        Assert.Equal("GatewayPending", (await partial.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("application").GetProperty("activation").GetString());
        await nodes[1].HeartbeatAsync(stores[1], default);
        using var complete = await fixture.Control.Client.GetAsync(path);
        Assert.Equal("GatewayConfirmed", (await complete.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("application").GetProperty("activation").GetString());
        for (var i = 0; i < 2; i++)
        {
            using var rejected = await fixture.RequestAsync(i);
            Assert.Contains(rejected.StatusCode, new[] { HttpStatusCode.Unauthorized, HttpStatusCode.Forbidden });
            Assert.Equal(release.Envelope, stores[i].Current!.Envelope);
        }

        await fixture.RestartAsync(0, register: false);
        using var rejectedAfterRestart = await fixture.RequestAsync(0);
        Assert.Contains(rejectedAfterRestart.StatusCode, new[] { HttpStatusCode.Unauthorized, HttpStatusCode.Forbidden });
        var enabled = Change(fixture, "Active");
        await SynchronizeUntilCompleted(fixture, enabled);
        using var result = await enabled;
        Assert.Equal(HttpStatusCode.OK, result.StatusCode);
        foreach (var i in new[] {0, 1})
        {
            using var accepted = await fixture.RequestAsync(i);
            Assert.Equal(HttpStatusCode.OK, accepted.StatusCode);
        }
    }

    [Fact]
    public async Task IsolateAndRestoreOnlyTheSelectedGatewayWithInstanceBoundReceipts()
    {
        await using var fixture = new GatewayFixture();
        await fixture.InitializeAsync();
        var control = fixture.Control;
        await using (var db = control.Context())
        {
            var role = await db.Set<UserRole>().Where(row => row.UserId == control.User.Id).Select(row => row.RoleId).FirstAsync();
            foreach (var code in new[] { "gateway.read", "gateway.operate" })
            {
                var permission = new Permission { Code = code, Name = code, Module = "gateway" };
                db.Add(permission);
                db.Add(new RolePermission { RoleId = role, PermissionId = permission.Id });
            }
            await db.SaveChangesAsync();
        }
        await fixture.ApplyBothAsync(await fixture.PublishAsync());
        var nodeId = fixture.Gateways[0].Services.GetRequiredService<NodeClient>().NodeId;
        var path = "/api/v1/gateway-nodes/" + nodeId;
        var original = await control.Client.GetFromJsonAsync<JsonElement>(path);
        Assert.True(original.GetProperty("trafficConfirmed").GetBoolean());
        var tag = original.GetProperty("trafficETag").GetString()!;
        using var queued = await control.WriteAsync(HttpMethod.Put, path + "/traffic-isolation", new { isolated = true }, tag);
        Assert.Equal(HttpStatusCode.Accepted, queued.StatusCode);
        await Heartbeat(fixture, 0);
        await Heartbeat(fixture, 0);
        var isolated = await control.Client.GetFromJsonAsync<JsonElement>(path);
        Assert.Equal("NotReady", isolated.GetProperty("status").GetString());
        Assert.True(isolated.GetProperty("trafficConfirmed").GetBoolean());
        Assert.True(isolated.GetProperty("trafficIsolated").GetBoolean());
        Assert.True(isolated.GetProperty("enabled").GetBoolean());
        using var live = await fixture.Clients[0].GetAsync("/health/live");
        using var ready = await fixture.Clients[0].GetAsync("/health/ready");
        using var blocked = await fixture.RequestAsync(0);
        using var peer = await fixture.RequestAsync(1);
        Assert.Equal(HttpStatusCode.OK, live.StatusCode);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, ready.StatusCode);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, blocked.StatusCode);
        Assert.Equal(HttpStatusCode.OK, peer.StatusCode);
        await fixture.RestartAsync(0, register: false);
        using var persisted = await fixture.RequestAsync(0);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, persisted.StatusCode);
        await Heartbeat(fixture, 0);
        using var stale = await control.WriteAsync(HttpMethod.Put, path + "/traffic-isolation", new { isolated = false }, isolated.GetProperty("trafficETag").GetString());
        Assert.Equal(HttpStatusCode.PreconditionFailed, stale.StatusCode);
        var restarted = await control.Client.GetFromJsonAsync<JsonElement>(path);
        var restoring = control.WriteAsync(HttpMethod.Put, path + "/traffic-isolation", new { isolated = false }, restarted.GetProperty("trafficETag").GetString());
        await SynchronizeUntilCompleted(fixture, restoring);
        using var restored = await restoring;
        Assert.Equal(HttpStatusCode.OK, restored.StatusCode);
        using var serving = await fixture.RequestAsync(0);
        Assert.Equal(HttpStatusCode.OK, serving.StatusCode);
    }

    [Fact]
    public async Task OverlappingInstancesRequireTheRetiringProcessToStopBeforeConfirmingApplicationState()
    {
        await using var fixture = new GatewayFixture();
        await fixture.InitializeAsync();
        var release = await fixture.PublishAsync();
        await fixture.ApplyBothAsync(release);
        fixture.ConfigureGateway = builder => builder.Configuration["Gateway:LkgDirectory"] = Path.Combine(fixture.Directory, "replacement");
        await using var replacement = await fixture.StartGatewayAsync(0);
        try
        {
            var services = replacement.Services;
            var result = await services.GetRequiredService<ConfigWatcher>().AcceptAsync(release);
            Assert.True(result.Applied);
            var disable = Change(fixture, "Disabled");
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            while (!disable.IsCompleted)
            {
                await services.GetRequiredService<NodeClient>().HeartbeatAsync(services.GetRequiredService<RuntimeGenerationStore>(), timeout.Token);
                await Heartbeat(fixture, 1);
                await Task.Delay(150, timeout.Token);
            }
            using var pending = await disable;
            Assert.Equal(HttpStatusCode.Accepted, pending.StatusCode);
            var conflict = await Assert.ThrowsAsync<HttpRequestException>(() => Heartbeat(fixture, 0));
            Assert.Equal(HttpStatusCode.Conflict, conflict.StatusCode);
            using var former = await fixture.Clients[0].GetAsync("/health/ready");
            Assert.Equal(HttpStatusCode.ServiceUnavailable, former.StatusCode);
            var formerSettings = fixture.Gateways[0].Services.GetRequiredService<GatewaySettings>();
            Assert.False(new TrafficAdmissionStore(formerSettings, NullLogger<TrafficAdmissionStore>.Instance).CanServe);
            var detail = await fixture.Control.Client.GetFromJsonAsync<JsonElement>("/api/v1/applications/" + fixture.Control.Application.Id);
            Assert.Equal("GatewayConfirmed", detail.GetProperty("application").GetProperty("activation").GetString());
            await using var db = fixture.Control.Context();
            Assert.True(await db.Set<GatewayNodeEvent>().AnyAsync(e => e.EventType == "traffic.instance.stopped"));
        }
        finally { await replacement.StopAsync(); }
    }

    [Fact]
    public async Task ContradictoryControlPlaneStateQuarantinesPreviouslyPermissiveLkgUntilItCanBeRevalidated()
    {
        var dir = Directory.CreateTempSubdirectory();
        try
        {
            var node = Guid.NewGuid();
            var app = Guid.NewGuid();
            var settings = new GatewaySettings(Guid.NewGuid(), "gateway", "", dir.FullName, new Uri("http://localhost"), false, Guid.NewGuid());
            TrafficAdmissionStore Open() => new(settings, NullLogger<TrafficAdmissionStore>.Instance);
            var store = Open();
            var policy = new TrafficAdmissionPolicy(node, settings.EnvironmentId, settings.NodeName, 2, false, []);
            await store.ApplyAsync(node, policy, default);
            await Assert.ThrowsAsync<InvalidDataException>(() => store.ApplyAsync(node, policy with { Revision = 1, DisabledApplicationIds = [app] }, default));
            Assert.False(store.CanServe);
            Assert.False(store.AllowsApplication(app));
            store = Open();
            Assert.False(store.CanServe);
            await store.ApplyAsync(node, policy with { Revision = 3, DisabledApplicationIds = [app] }, default);
            Assert.True(Open().CanServe);
            Assert.False(Open().AllowsApplication(app));
        }
        finally { dir.Delete(true); }
    }

    private static async Task<HttpResponseMessage> Change(GatewayFixture fixture, string status)
    {
        var path = "/api/v1/applications/" + fixture.Control.Application.Id;
        using var current = await fixture.Control.Client.GetAsync(path);
        var app = (await current.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("application");
        return await fixture.Control.WriteAsync(HttpMethod.Put, path, new {
            organizationId = app.GetProperty("organizationId"), projectId = app.GetProperty("projectId"),
            code = app.GetProperty("code"), name = app.GetProperty("name"), owner = app.GetProperty("owner"), status
        }, current.Headers.ETag!.Tag);
    }

    private static Task Heartbeat(GatewayFixture fixture, int index)
    {
        var services = fixture.Gateways[index].Services;
        return services.GetRequiredService<NodeClient>().HeartbeatAsync(services.GetRequiredService<RuntimeGenerationStore>(), default);
    }

    private static async Task SynchronizeUntilCompleted(GatewayFixture fixture, Task response)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        while (!response.IsCompleted)
        {
            await Task.WhenAll(Heartbeat(fixture, 0), Heartbeat(fixture, 1));
            await Task.Delay(100, timeout.Token);
        }
    }
}
