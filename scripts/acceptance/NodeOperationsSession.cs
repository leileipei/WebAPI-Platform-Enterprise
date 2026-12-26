using System.Net.Http.Json;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using WebApi.ConsoleHost;
using WebApi.Contracts.Gateway;
using WebApi.Gateway.Configuration;
using WebApi.Gateway.Storage;
using WebApi.Gateway.Tests.Support;
using WebApi.Gateway.Workers;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Integration.Tests.Support;
using Xunit;

namespace WebApi.Gateway.Tests;

// Copied only into an isolated checkout of the original Gateway.Tests project.
[SupportedOSPlatform("linux")]
public sealed class NodeOperationsSession
{
    [Fact]
    public async Task Run()
    {
        var owner = Guid.Parse(Environment.GetEnvironmentVariable("WEBAPI_PRODUCT_ACCEPTANCE_OWNER")!).ToString();
        var revision = Environment.GetEnvironmentVariable("WEBAPI_PRODUCT_REVISION")!;
        Assert.Equal("node-operations", Environment.GetEnvironmentVariable("WEBAPI_PRODUCT_ACCEPTANCE_SCENARIO"));
        var directory = Path.Combine("/evidence", "product-counts-" + owner);
        var commands = Directory.CreateDirectory(Path.Combine(directory, "commands"));
        var options = new JsonSerializerOptions(JsonSerializerDefaults.Web) { WriteIndented = true };
        async Task Write(string name, object value)
        {
            var dest = Path.Combine(directory, name);
            await using (var stream = new FileStream(dest + ".tmp", new FileStreamOptions { Mode = FileMode.CreateNew,
                Access = FileAccess.Write, UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite }))
                await JsonSerializer.SerializeAsync(stream, value, options);
            File.Move(dest + ".tmp", dest);
        }

        await using var f = new GatewayFixture();
        await f.InitializeAsync();
        var api = f.Control;
        var reader = await SetupAccounts(api);
        var cfg = await f.PublishAsync();
        await f.ApplyBothAsync(cfg);
        var clients = f.Gateways.Select(g => g.Services.GetRequiredService<NodeClient>()).ToArray();
        var stores = f.Gateways.Select(g => g.Services.GetRequiredService<RuntimeGenerationStore>()).ToArray();
        var disk = f.Gateways[0].Services.GetRequiredService<LkgStore>();
        async Task Beat(int i) => await clients[i].HeartbeatAsync(stores[i], default);
        await Beat(0); await Beat(1); await Beat(0);
        var apiNode = "/api/v1/gateway-nodes/" + clients[0].NodeId;
        async Task<GatewayNodeDto> Current() => (await api.Client.GetFromJsonAsync<GatewayNodeDto>(apiNode))!;
        async Task<object> Snapshot() => new { node = await Current(),
            diskVersion = (await disk.ReadAsync())?.Envelope.ConfigVersion,
            activeVersion = stores[0].Current?.Envelope.ConfigVersion };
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
            await Write("browser-private.json", new { owner, accounts = new object[] {
                new { name = "writer", api.User.Username, api.Password }, reader } });
            await Write("context.json", new { owner, productRevision = revision, environmentId = api.Environment.Id,
                nodeIds = clients.Select(c => c.NodeId).ToArray(), initial = await Snapshot() });
            var done = new HashSet<string>();
            var disconnected = false;
            var nextBeat = DateTimeOffset.UtcNow;
            while (!File.Exists(Path.Combine(directory, "stop")))
            {
                foreach (var command in new[] { "lag", "retry", "identity", "failure", "disconnect" })
                {
                    if (done.Contains(command) || !File.Exists(Path.Combine(commands.FullName, command))) continue;
                    object receipt;
                    switch (command)
                    {
                        case "lag":
                            var second = await f.PublishAsync(1);
                            var accepted = await f.Gateways[1].Services.GetRequiredService<ConfigWatcher>().AcceptAsync(second);
                            Assert.True(accepted.Applied);
                            await Beat(0); await Beat(1);
                            receipt = await Snapshot();
                            break;
                        case "retry":
                            await f.Gateways[0].Services.GetRequiredService<NodeMaintenanceWorker>().PollOnceAsync(default);
                            await Beat(0);
                            receipt = await Snapshot();
                            break;
                        case "identity":
                            receipt = new { enabled = (await Current()).Enabled, proxyStillRunning =
                                !f.Gateways[0].Services.GetRequiredService<IHostApplicationLifetime>().ApplicationStopping.IsCancellationRequested };
                            break;
                        case "failure":
                            await Beat(0); await Beat(1);
                            var third = await f.PublishAsync();
                            var folder = Path.GetDirectoryName(disk.FilePath)!;
                            var mode = File.GetUnixFileMode(folder);
                            try
                            {
                                File.SetUnixFileMode(folder, UnixFileMode.UserRead | UnixFileMode.UserExecute);
                                var failure = await f.Gateways[0].Services.GetRequiredService<ConfigWatcher>().AcceptAsync(third);
                                Assert.False(failure.Applied);
                                Assert.Equal("lkg_write_denied", failure.ErrorCode);
                                receipt = new { failure.ErrorCode, observation = await Snapshot() };
                            }
                            finally { File.SetUnixFileMode(folder, mode); }
                            break;
                        default:
                            await Beat(0);
                            await f.Gateways[0].StopAsync();
                            disconnected = true;
                            receipt = new { lastHeartbeatAt = (await Current()).LastHeartbeatAt };
                            break;
                    }
                    done.Add(command);
                    await Write(command + ".json", new { owner, observedAt = DateTimeOffset.UtcNow, result = receipt });
                }
                if (DateTimeOffset.UtcNow >= nextBeat)
                {
                    if (!disconnected && (await Current()).Enabled) await Beat(0);
                    await Beat(1);
                    nextBeat = DateTimeOffset.UtcNow.AddSeconds(4);
                }
                await Task.Delay(200);
            }
        }
        finally { await console.StopAsync(); }
    }

    private static async Task<object> SetupAccounts(ApiFixture api)
    {
        await using var db = api.Context();
        var roleId = await db.Set<UserRole>().Where(r => r.UserId == api.User.Id).Select(r => r.RoleId).SingleAsync();
        var role = new Role { Code = "node-viewer", Name = "节点只读", OrganizationId = api.Organization.Id };
        var viewer = new UserRecord { Username = "node-viewer", DisplayName = "节点只读", SecurityStamp = Guid.NewGuid().ToString("N") };
        var password = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        viewer.PasswordHash = new PasswordHasher<UserRecord>().HashPassword(viewer, password);
        db.AddRange(viewer, role, new UserRole { UserId = viewer.Id, RoleId = role.Id },
            new UserProjectScope { UserId = viewer.Id, OrganizationId = api.Organization.Id, AccessMode = "read" });
        foreach (var code in new[] { "gateway.read", "gateway.operate" })
        {
            var permission = new Permission { Code = code, Name = code, Module = "gateway" };
            db.AddRange(permission, new RolePermission { RoleId = roleId, PermissionId = permission.Id });
            if (code == "gateway.read") db.Add(new RolePermission { RoleId = role.Id, PermissionId = permission.Id });
        }
        foreach (var id in await db.Set<Permission>().Where(p => p.Code == "organization.read" || p.Code == "project.read" || p.Code == "environment.read").Select(p => p.Id).ToArrayAsync())
            db.Add(new RolePermission { RoleId = role.Id, PermissionId = id });
        await db.SaveChangesAsync();
        return new { name = "reader", viewer.Username, password };
    }
}
