using WebApi.Gateway.Configuration;
using WebApi.Gateway.Security;

namespace WebApi.Gateway.Workers;

public sealed class HeartbeatWorker(GatewaySettings settings, NodeClient nodes, RuntimeGenerationStore store,
    ILogger<HeartbeatWorker> log, IGovernanceAdmissionStateProvider? governance = null) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        if (!settings.AutomaticUpdates) return;
        while (!ct.IsCancellationRequested)
        {
            try
            {
                await nodes.HeartbeatRecovery.ReportAndWaitAsync(
                    token => nodes.ReportHeartbeatAsync(store, token, governance), ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            catch (Exception e)
            {
                log.LogWarning("Heartbeat retry: {ErrorType}", e.GetType().Name);
                await Task.Delay(HeartbeatRecovery.Interval, ct);
            }
        }
    }
}

// Only the heartbeat worker sends a report. Renewal can wake it after a
// governance-related NotReady, but never supplies or overrides readiness.
internal sealed class HeartbeatRecovery
{
    internal static readonly TimeSpan Interval = TimeSpan.FromSeconds(5);
    private TaskCompletionSource next = new(TaskCreationOptions.RunContinuationsAsynchronously);

    internal void ProofAccepted() =>
        Interlocked.Exchange(ref next, new(TaskCreationOptions.RunContinuationsAsynchronously)).TrySetResult();

    internal async Task ReportAndWaitAsync(Func<CancellationToken, Task<bool>> report, CancellationToken ct)
    {
        // Capture before sampling the state so a proof accepted while the
        // NotReady heartbeat is in flight cannot be lost.
        var accepted = Volatile.Read(ref next).Task;
        if (!await report(ct))
        {
            await Task.Delay(Interval, ct);
            return;
        }
        try { await accepted.WaitAsync(Interval, ct); }
        catch (TimeoutException) { /* send the regular periodic heartbeat */ }
    }
}
