using System.Net.Http.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using WebApi.Contracts.Gateway;
using WebApi.Gateway.Configuration;
using WebApi.Gateway.Tests.Support;
using WebApi.Gateway.Workers;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.TestBackend;
using Xunit;

namespace WebApi.Gateway.Tests;

public sealed class NodeRequestActivityTests
{
    [Fact]
    public async Task HeartbeatMeasuresHeldAndCompletedRequestsWithoutCountingHealthChecks()
    {
        await using var fixture = new GatewayFixture();
        await fixture.InitializeAsync();
        await fixture.ApplyBothAsync(await fixture.PublishAsync());
        var api = fixture.Control;
        await using (var db = api.Context())
        {
            var role = await db.Set<UserRole>().Where(r => r.UserId == api.User.Id).Select(r => r.RoleId).SingleAsync();
            var permission = new Permission { Code = "gateway.read", Name = "gateway.read", Module = "gateway" };
            db.Add(permission); db.Add(new RolePermission { RoleId = role, PermissionId = permission.Id });
            await db.SaveChangesAsync();
        }
        var services = fixture.Gateways[0].Services;
        var nodes = services.GetRequiredService<NodeClient>();
        var runtime = services.GetRequiredService<RuntimeGenerationStore>();
        var activity = services.GetRequiredService<GatewayRequestActivity>();
        async Task<NodeDiagnosticsView> Read()
        {
            await nodes.HeartbeatAsync(runtime, default);
            var detail = (await api.Client.GetFromJsonAsync<GatewayNodeDto>("/api/v1/gateway-nodes/" + nodes.NodeId))!;
            return Assert.IsType<NodeDiagnosticsView>(detail.Diagnostics);
        }

        var initial = await Read();
        Assert.Equal(0, initial.ConcurrentRequests);
        Assert.Null(initial.RequestsPerSecond);
        for (var i = 0; i < 3; i++)
        {
            using var health = await fixture.Clients[0].GetAsync("/health/ready");
            health.EnsureSuccessStatusCode();
        }
        Assert.Equal(0, activity.Completed);
        var probe = fixture.BackendA.Services.GetRequiredService<BackendProbe>();
        probe.HoldNext();
        var pending = fixture.RequestAsync();
        await probe.Started.WaitAsync(TimeSpan.FromSeconds(5));
        try
        {
            var held = await Read();
            Assert.Equal(1, held.ConcurrentRequests);
            Assert.Equal(0, held.RequestsPerSecond);
            Assert.Equal(0, activity.Completed);
        }
        finally { probe.Release(); }
        using (var done = await pending) done.EnsureSuccessStatusCode();
        for (var i = 0; i < 3; i++)
        {
            using var done = await fixture.RequestAsync();
            done.EnsureSuccessStatusCode();
        }
        var completed = await Read();
        Assert.Equal(0, completed.ConcurrentRequests);
        Assert.Equal(4, activity.Completed);
        Assert.True(completed.RequestsPerSecond > 0);
        Assert.Equal(0, fixture.Gateways[1].Services.GetRequiredService<GatewayRequestActivity>().Completed);
        var idle = await Read();
        Assert.Equal(0, idle.ConcurrentRequests);
        Assert.Equal(0, idle.RequestsPerSecond);
    }
}
