using WebApi.Gateway.Storage;

namespace WebApi.Gateway.Workers;

public sealed class TrafficLifecycle(TrafficProcessOwner owner, NodeClient nodes, ILogger<TrafficLifecycle> logger) : IHostedService
{
    public Task StartAsync(CancellationToken ct)
    {
        owner.Open();
        return Task.CompletedTask;
    }

    public async Task StopAsync(CancellationToken ct)
    {
        try { await nodes.StopTrafficAsync(ct); }
        catch (Exception e) when (e is HttpRequestException or IOException or OperationCanceledException or UnauthorizedAccessException)
        {
            logger.LogWarning("Node stop receipt is awaiting the control plane ({Reason}).", e.GetType().Name);
        }
    }
}
