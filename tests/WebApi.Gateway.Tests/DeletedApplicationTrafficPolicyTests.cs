using System.Net;
using System.Net.Http.Json;
using Microsoft.Extensions.DependencyInjection;
using WebApi.Contracts.Applications;
using WebApi.Gateway.Configuration;
using WebApi.Gateway.Storage;
using WebApi.Gateway.Tests.Support;
using WebApi.Gateway.Workers;
using Xunit;

namespace WebApi.Gateway.Tests;

public sealed class DeletedApplicationTrafficPolicyTests
{
    [Fact]
    public async Task CurrentAndFreshNodesKeepDeletedApplicationsDisabledWhenReadingTheSamePublishedSnapshot()
    {
        await using var fixture = new GatewayFixture();
        await fixture.InitializeAsync();
        var control = fixture.Control;
        var appRequest = new SaveApplicationRequest(control.Organization.Id, control.Project.Id, "REMOVED_APP",
            "待删除应用", "Fixture", "Active");
        using var created = await control.WriteAsync(HttpMethod.Post, "/api/v1/applications", appRequest);
        created.EnsureSuccessStatusCode();
        var app = (await created.Content.ReadFromJsonAsync<ApplicationDto>())!;
        var path = $"/api/v1/applications/{app.Id}";
        using var granted = await control.WriteAsync(HttpMethod.Post, path + "/permissions", new
        {
            environmentId = control.Environment.Id, apiId = control.Api.Id, validFrom = DateTimeOffset.UtcNow.AddHours(-1),
            expiresAt = DateTimeOffset.UtcNow.AddDays(1)
        });
        granted.EnsureSuccessStatusCode();
        var grant = (await granted.Content.ReadFromJsonAsync<ApplicationPermissionDto>())!;
        var release = await fixture.PublishAsync();
        await fixture.ApplyBothAsync(release);
        var prior = fixture.Gateways[0].Services.GetRequiredService<RuntimeGenerationStore>().Current!;
        Assert.Single(prior.Snapshot.Applications, a => a.Id == app.Id && a.Status == "Active");

        using var original = await control.Client.GetAsync(path);
        using var disabled = await control.WriteAsync(HttpMethod.Put, path, appRequest with { Status = "Disabled" },
            original.Headers.ETag!.Tag);
        Assert.Equal(HttpStatusCode.Accepted, disabled.StatusCode);
        using var removedGrant = await control.WriteAsync(HttpMethod.Delete, "/api/v1/application-permissions/" + grant.Id,
            etag: granted.Headers.ETag!.Tag);
        removedGrant.EnsureSuccessStatusCode();
        using var current = await control.Client.GetAsync(path);
        using var deleted = await control.WriteAsync(HttpMethod.Delete, path, etag: current.Headers.ETag!.Tag);
        Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);

        // This replacement has no local traffic policy and must learn the deletion from the control plane.
        fixture.ConfigureGateway = builder => builder.Configuration["Gateway:LkgDirectory"] = Path.Combine(fixture.Directory, "fresh");
        await fixture.RestartAsync(1);
        Assert.True((await fixture.Gateways[1].Services.GetRequiredService<ConfigWatcher>().AcceptAsync(release)).Applied);
        foreach (var node in fixture.Gateways)
        {
            var services = node.Services;
            var store = services.GetRequiredService<RuntimeGenerationStore>();
            await services.GetRequiredService<NodeClient>().HeartbeatAsync(store, CancellationToken.None);
            Assert.Equal(prior.Envelope, store.Current!.Envelope);
            Assert.Single(store.Current.Snapshot.Applications, a => a.Id == app.Id && a.Status == "Active");
            var traffic = services.GetRequiredService<TrafficAdmissionStore>();
            Assert.True(traffic.CanServe);
            Assert.False(traffic.AllowsApplication(app.Id));
            Assert.True(traffic.AllowsApplication(control.Application.Id));
        }
    }
}
