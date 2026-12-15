using WebApi.Gateway.Workers;
using Xunit;

namespace WebApi.Gateway.Tests;

public sealed class HeartbeatRecoveryTests
{
    [Fact]
    public async Task ProofAcceptedDuringNotReadyReportWakesWorkerAfterReportFinishes()
    {
        var recovery = new HeartbeatRecovery();
        var response = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var round = recovery.ReportAndWaitAsync(_ => response.Task, default);
        recovery.ProofAccepted();
        Assert.False(round.IsCompleted);
        response.SetResult(true);
        await round.WaitAsync(TimeSpan.FromSeconds(2));
    }

    [Fact]
    public async Task OnlyANewProofCanWakeTheNextReport()
    {
        var recovery = new HeartbeatRecovery();
        recovery.ProofAccepted();
        var first = recovery.ReportAndWaitAsync(_ => Task.FromResult(true), default);
        Assert.False(first.IsCompleted);
        recovery.ProofAccepted();
        recovery.ProofAccepted();
        await first.WaitAsync(TimeSpan.FromSeconds(2));
        var second = recovery.ReportAndWaitAsync(_ => Task.FromResult(true), default);
        Assert.False(second.IsCompleted);
        recovery.ProofAccepted();
        await second.WaitAsync(TimeSpan.FromSeconds(2));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task CancellationStopsEitherWaitAndOrdinaryReportsIgnoreRenewals(bool waitingForProof)
    {
        var recovery = new HeartbeatRecovery();
        using var stop = new CancellationTokenSource();
        var round = recovery.ReportAndWaitAsync(_ => Task.FromResult(waitingForProof), stop.Token);
        if (!waitingForProof) recovery.ProofAccepted();
        Assert.False(round.IsCompleted);
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => round);
    }

    [Fact]
    public async Task FailedReportIsNotTreatedAsAnAcknowledgedHeartbeat()
    {
        var recovery = new HeartbeatRecovery();
        await Assert.ThrowsAsync<HttpRequestException>(() => recovery.ReportAndWaitAsync(_ =>
        {
            recovery.ProofAccepted();
            throw new HttpRequestException();
        }, default));
    }
}
