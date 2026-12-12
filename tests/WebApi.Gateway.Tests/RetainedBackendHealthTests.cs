using System.Diagnostics.Metrics;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using WebApi.Gateway.Configuration;
using WebApi.Gateway.Observability;
using WebApi.Gateway.Tests.Support;
using WebApi.Infrastructure.Persistence.Entities;
using Xunit;
using Yarp.ReverseProxy;
using Yarp.ReverseProxy.Model;

namespace WebApi.Gateway.Tests;

public sealed class RetainedBackendHealthTests
{
    [Fact]
    public async Task PartialReleaseRetainsOneUnhealthyGaugeForEitherRuntimeClusterOrder()
    {
        var sink = new RecordingTelemetrySink();
        await using var fixture = new GatewayFixture { ConfigureGateway = b =>
        {
            b.Configuration["Observability:Enabled"] = "true";
            b.Configuration["Observability:MetricExportIntervalMs"] = "100";
            b.Services.AddSingleton<ITelemetryBatchSink>(sink);
        }};
        await fixture.InitializeAsync();
        var api = fixture.Control;
        var retainedApi = new Api { OrganizationId = api.Organization.Id, ProjectId = api.Project.Id,
            Code = "RETAINED", Name = "保留 API", OwnerUserId = api.User.Id };
        var retainedVersion = new ApiVersion { ApiId = retainedApi.Id, Version = "1.0.0", CreatedBy = api.User.Id };
        await using (var db = api.Context())
        {
            db.AddRange(retainedApi, retainedVersion);
            db.Add(new ApiRoute { EnvironmentId = api.Environment.Id, ApiId = retainedApi.Id, ApiVersionId = retainedVersion.Id,
                RouteName = "retained", Path = "/retained", NormalizedPath = "/retained", Methods = ["GET"],
                ClusterId = api.Cluster.Id, TimeoutMs = 30000 });
            // Control health deterministically below after a real partial publication.
            (await db.Set<UpstreamCluster>().SingleAsync()).HealthCheckEnabled = false;
            await db.SaveChangesAsync();
        }
        await fixture.ApplyBothAsync(await fixture.PublishAsync(0, "/", retainedVersion.Id));
        await fixture.ApplyBothAsync(await fixture.PublishAsync(1));
        var services = fixture.Gateways[0].Services;
        var generation = services.GetRequiredService<RuntimeGenerationStore>().Current!;
        Assert.Equal(2, generation.Snapshot.Clusters.Count);
        Assert.All(generation.Snapshot.Clusters, c => Assert.Equal(api.Cluster.Id, c.SourceId));
        var lookup = services.GetRequiredService<IProxyStateLookup>();
        var destinations = generation.Snapshot.Clusters.Select(c =>
        {
            Assert.True(lookup.TryGetCluster(generation.Envelope.DeploymentSequence + ":" + c.Id, out var cluster));
            return cluster!.Destinations[api.Destination.Id.ToString()];
        }).ToArray();
        var recorder = services.GetRequiredService<GatewayTelemetryRecorder>();
        var values = new List<long>();
        using var listener = new MeterListener();
        listener.InstrumentPublished = (instrument, current) =>
        {
            if (instrument.Meter.Name == recorder.MeterName && instrument.Name == "webapi_destination_health")
                current.EnableMeasurementEvents(instrument);
        };
        listener.SetMeasurementEventCallback<long>((_, value, _, _) => values.Add(value));
        listener.Start();
        foreach (var unhealthyIndex in new[] { 0, 1 })
        {
            destinations[unhealthyIndex].Health.Active = DestinationHealth.Unhealthy;
            destinations[1 - unhealthyIndex].Health.Active = DestinationHealth.Healthy;
            var observations = services.GetRequiredService<GatewayHealthObserver>().Read();
            Assert.Equal(2, observations.Count);
            Assert.Single(observations, row => row.Health == "Unhealthy");
            Assert.Single(observations, row => row.Health == "Healthy");
            values.Clear(); listener.RecordObservableInstruments();
            Assert.Equal(0, Assert.Single(values));
        }
    }
}
