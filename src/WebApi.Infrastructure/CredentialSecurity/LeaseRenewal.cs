using System.Diagnostics;
using WebApi.Contracts.Common;
using WebApi.Infrastructure.Persistence.Entities;

namespace WebApi.Infrastructure.CredentialSecurity;

// Request-local hints only. A retry always needs a new authorized, fenced
// sample. Neither an issuance nor a successful refresh is itself a receipt.
internal sealed class LeaseRenewal
{
    private const int MaximumRetries = 5;
    private const int MaximumRefreshes = 2;
    private static readonly TimeSpan WaitBudget = TimeSpan.FromSeconds(2);
    private int refreshes;
    private int retries;
    private long? started;

    internal bool WaitingForReceipt { get; set; }
    internal bool RefreshInProgress { get; set; }
    internal IRefreshableRotationHorizon? OutdatedHorizon { get; set; }

    internal static bool InFlight(GatewaySecurityLease latest, GatewaySecurityCurrentReceipt receipt, DateTimeOffset now) =>
        latest.LeaseId != receipt.LeaseId && latest.NodeId == receipt.NodeId && latest.InstanceId == receipt.InstanceId &&
        latest.EnvironmentId == receipt.EnvironmentId && latest.OrganizationId == receipt.OrganizationId &&
        latest.ProjectId == receipt.ProjectId && latest.SecurityGeneration == receipt.SecurityGeneration &&
        latest.Epoch == receipt.Epoch && latest.IssuedAt >= receipt.ReceivedAt && latest.IssuedAt <= now &&
        latest.FreshUntil > now && receipt.FreshUntil > now;

    internal bool CanRetry => retries < MaximumRetries && (WaitingForReceipt || RefreshInProgress ||
        OutdatedHorizon is not null && refreshes < MaximumRefreshes) &&
        (started is null || Stopwatch.GetElapsedTime(started.Value) < WaitBudget);

    internal async Task WaitAsync(CancellationToken ct)
    {
        started ??= Stopwatch.GetTimestamp();
        var remaining = WaitBudget - Stopwatch.GetElapsedTime(started.Value);
        if (remaining <= TimeSpan.Zero) remaining = TimeSpan.Zero;
        var horizon = OutdatedHorizon;
        OutdatedHorizon = null;
        WaitingForReceipt = false;
        RefreshInProgress = false;
        retries++;
        if (horizon is null)
        {
            var delay = TimeSpan.FromMilliseconds(25 << (retries - 1));
            await Task.Delay(delay < remaining ? delay : remaining, ct);
            return;
        }

        refreshes++;
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(ct);
        budget.CancelAfter(remaining);
        try { await horizon.RefreshAsync(budget.Token); }
        catch (Exception error) when (!ct.IsCancellationRequested && error is
            (InvalidDataException or InvalidOperationException or ArgumentException or ApiException or OperationCanceledException))
        {
            throw PostgresFormalRotationPreparation.EvidenceUnavailable();
        }
    }
}
