using System.Net.Http.Json;
using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Common;
using WebApi.Contracts.Gateway;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Integration.Tests.Support;
using Xunit;

namespace WebApi.Integration.Tests;

public sealed class GatewayVersionExpectationTests
{
    [Fact]
    public async Task PersistedEnvironmentTargetComparesEveryNodeIncludingTwoIdenticalOldPrograms()
    {
        await using var api = new ApiFixture();
        await api.InitializeAsync();
        await api.SeedScopeAsync();
        using var login = await api.LoginAsync();
        await using (var db = api.Context())
        {
            var role = await db.Set<UserRole>().Where(r => r.UserId == api.User.Id).Select(r => r.RoleId).SingleAsync();
            var permission = new Permission { Code = "gateway.read", Name = "gateway.read", Module = "gateway" };
            db.Add(permission); db.Add(new RolePermission { RoleId = role, PermissionId = permission.Id });
            for (var i = 0; i < 2; i++) db.Add(new GatewayNode { EnvironmentId = api.Environment.Id,
                NodeName = "gateway-" + i, AppVersion = "2.3.0", InstanceId = Guid.NewGuid().ToString(),
                LastHeartbeatAt = DateTimeOffset.UtcNow });
            await db.SaveChangesAsync();
        }
        var path = "/api/v1/environments/" + api.Environment.Id;
        using var saved = await api.WriteAsync(HttpMethod.Put, path, new { code = "TEST", name = "测试", status = "Active", isProduction = false,
            sortOrder = 0, gatewayPublicUrl = (string?)null, gatewayInternalUrl = (string?)null,
            basePath = "/", expectedGatewayVersion = "2.4.0" }, "\"1\"");
        saved.EnsureSuccessStatusCode();
        await api.RestartServerAsync();

        async Task Check(string[] expected)
        {
            var result = (await api.Client.GetFromJsonAsync<PageResult<GatewayNodeDto>>(path + "/gateway-nodes"))!;
            var nodes = result.Items.OrderBy(n => n.NodeName).ToArray();
            Assert.Equal(expected, nodes.Select(n => n.ProgramVersionStatus));
            Assert.All(nodes, n => Assert.Equal("2.4.0", n.ExpectedGatewayVersion));
            foreach (var node in nodes)
            {
                var detail = (await api.Client.GetFromJsonAsync<GatewayNodeDto>("/api/v1/gateway-nodes/" + node.Id))!;
                Assert.Equal(node.ProgramVersionStatus, detail.ProgramVersionStatus);
                Assert.Equal(node.ExpectedGatewayVersion, detail.ExpectedGatewayVersion);
            }
        }
        await Check(["Mismatch", "Mismatch"]);
        for (var i = 1; i >= 0; i--)
        {
            await using var db = api.Context();
            var node = await db.Set<GatewayNode>().SingleAsync(n => n.NodeName == "gateway-" + i);
            node.AppVersion = "2.4.0";
            await db.SaveChangesAsync();
            await Check(i == 1 ? ["Mismatch", "Match"] : ["Match", "Match"]);
        }
    }
}
