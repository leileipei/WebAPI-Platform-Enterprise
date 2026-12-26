using WebApi.Domain.CredentialSecurity;
using WitnessLabAuthority;
using Xunit;

namespace WebApi.Domain.Tests;

public sealed class WitnessLabContinuityTests
{
    private static readonly DateTimeOffset Expiry = new(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);
    private readonly GovernanceRetiredTargetScope scope = new(
        new(Guid.NewGuid(), Guid.NewGuid()), new(2, new string('d', 64)),
        new(Guid.NewGuid(), new(1, new string('e', 64))), Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(),
        Guid.NewGuid(), Guid.NewGuid(), 1, new string('b', 64), 1, new string('b', 64),
        Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), Expiry, new string('f', 64));

    private GovernanceLeaseReservation Frozen => new(Guid.Parse("00000000-0000-0000-0000-000000000007"),
        scope.OrganizationId, scope.ProjectId, scope.EnvironmentId, scope.NodeId, scope.InstanceId,
        scope.SecurityGeneration, 0, "lab", new string('a', 64), new string('c', 64), Expiry.AddSeconds(-14), Expiry);

    private GovernanceRetiredTargetCoverage? Observe(int seconds,
        GovernanceLeaseReservation[]? inventory = null, bool pending = false,
        (Guid, Guid)[]? seen = null, (Guid, Guid)[]? current = null,
        GovernanceRetiredTargetScope? target = null)
    {
        var lower = Expiry.AddSeconds(seconds);
        return RetiredTargetEvidence.Observe(target ?? scope,
            new(Frozen.LeaseId, Frozen.LeasePayloadHash, Frozen.CheckpointHash, Frozen.FreshUntil),
            seen ?? [(scope.NodeId, scope.InstanceId)], current ?? [(scope.NodeId, Guid.NewGuid())],
            inventory ?? [Frozen], pending, lower, lower.AddSeconds(1), lower.AddSeconds(12));
    }

    [Fact]
    public void OldInstanceNeedsClosedIssuanceAndIndependentExpiry()
    {
        Assert.Null(Observe(1));
        Assert.Null(Observe(2, pending: true));
        Assert.Null(Observe(2, seen: []));
        Assert.Null(Observe(2, current: []));
        Assert.Null(Observe(2, current: [(scope.NodeId, scope.InstanceId)]));
        Assert.Null(Observe(2, current: [(scope.NodeId, Guid.NewGuid()), (Guid.NewGuid(), scope.InstanceId)]));
        var proof = Assert.IsType<GovernanceRetiredTargetCoverage>(Observe(2));
        Assert.True(proof.Complete && proof.IssuanceClosed && !proof.HasPendingWrite);
        Assert.False(proof.IngressIsolated);
        Assert.Equal(scope, proof.Scope);
    }

    [Fact]
    public void ReservationWithoutReplyFromPreviousGenerationAlsoDelaysRetirement()
    {
        var outstanding = Frozen with { LeaseId = Guid.NewGuid(), SecurityGeneration = Guid.NewGuid(),
            FreshUntil = Expiry.AddSeconds(5) };
        Assert.Null(Observe(6, [Frozen, outstanding]));
        var proof = Assert.IsType<GovernanceRetiredTargetCoverage>(Observe(7, [outstanding, Frozen]));
        Assert.Equal(2, proof.Reservations.Count);
        Assert.Equal(proof.ProofHash, Observe(9, [Frozen, outstanding])?.ProofHash);
        Assert.NotEqual(proof.ProofHash, Observe(9)?.ProofHash);
    }

    [Fact]
    public void IncompleteOrConflictingLedgerCannotCoverFrozenLease()
    {
        Assert.Null(Observe(3, []));
        Assert.Null(Observe(3, [Frozen, Frozen]));
        Assert.Null(Observe(3, [Frozen with { CheckpointHash = new string('d', 64) }]));
        Assert.Null(Observe(3, [Frozen, Frozen with { LeaseId = Guid.NewGuid(), EnvironmentId = Guid.NewGuid() }]));
        Assert.Null(Observe(3, target: scope with { LastLeaseUntil = Expiry.AddSeconds(1) }));
        Assert.Null(Observe(3, target: scope with { LastLeaseUntil = null }));
    }

    [Fact]
    public void ChallengeAndCurrentDeploymentArePartOfTheProof()
    {
        var proof = Assert.IsType<GovernanceRetiredTargetCoverage>(Observe(3));
        Assert.NotEqual(proof.ProofHash, Observe(3, target: scope with { ChallengeNonce = Guid.NewGuid() })!.ProofHash);
        Assert.NotEqual(proof.ProofHash, Observe(3, target: scope with { CurrentIngressScopeHash = new string('a', 64) })!.ProofHash);
    }

    [Fact]
    public async Task FreshInstanceCanAppearAfterOneObserverInterval()
    {
        var clock = new PreviewClock();
        var reads = 0;
        var pending = IngressConvergence.WaitForRegistrationAsync(IssuanceChallenge(), () =>
        {
            reads++;
            return clock.Elapsed < TimeSpan.FromMilliseconds(1250) ? null : "observed";
        }, CancellationToken.None, clock);

        Assert.Equal(1, reads);
        Assert.False(pending.IsCompleted);
        // Resume the pending poll after one observer interval, regardless of host scheduling.
        clock.Advance(TimeSpan.FromMilliseconds(1250));
        Assert.Equal("observed", await pending.WaitAsync(TimeSpan.FromSeconds(10)));
        Assert.Equal(2, reads);
    }

    [Theory]
    [InlineData(1999, "observed")]
    [InlineData(2000, null)]
    public async Task RegistrationMustStillBeInBudgetWhenTheReadReturns(int milliseconds, string? expected)
    {
        var clock = new PreviewClock();
        var result = await IngressConvergence.WaitForRegistrationAsync(IssuanceChallenge(), () =>
        {
            clock.Advance(TimeSpan.FromMilliseconds(milliseconds));
            return "observed";
        }, CancellationToken.None, clock);

        Assert.Equal(expected, result);
    }

    [Fact]
    public async Task CallerCancellationStopsAPendingRegistrationPoll()
    {
        var clock = new PreviewClock();
        using var caller = new CancellationTokenSource();
        var reads = 0;
        var pending = IngressConvergence.WaitForRegistrationAsync<string>(IssuanceChallenge(),
            () => { reads++; return null; }, caller.Token, clock);

        Assert.False(pending.IsCompleted);
        caller.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending.WaitAsync(TimeSpan.FromSeconds(10)));
        Assert.Equal(1, reads);
    }

    [Fact]
    public async Task OnlyValidIssuanceChallengesCanWaitForRegistration()
    {
        var q = IssuanceChallenge();
        foreach (var invalid in new[]
        {
            q with { Purpose = "gateway-admission" }, q with { Purpose = "other" },
            q with { EnvironmentId = Guid.Empty }, q with { NodeId = Guid.Empty },
            q with { InstanceId = Guid.Empty }, q with { SecurityGeneration = Guid.Empty },
            q with { Epoch = -1 }, q with { HeadHash = "invalid" }, q with { Nonce = "invalid" }
        })
            Assert.Null(await IngressConvergence.WaitForRegistrationAsync<string>(invalid,
                () => throw new InvalidOperationException(), CancellationToken.None));
    }

    [Fact]
    public async Task RegistrationPreviewStopsOnKnownInstanceFailureOrCancellation()
    {
        var q = IssuanceChallenge();
        var reads = 0;
        Assert.Equal("known", await IngressConvergence.WaitForRegistrationAsync(q,
            () => { reads++; return "known"; }, CancellationToken.None));
        await Assert.ThrowsAsync<InvalidDataException>(() => IngressConvergence.WaitForRegistrationAsync<string>(q,
            () => { reads++; throw new InvalidDataException(); }, CancellationToken.None));
        using var cancelled = new CancellationTokenSource();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => IngressConvergence.WaitForRegistrationAsync<string>(q,
            () => { reads++; cancelled.Cancel(); return null; }, cancelled.Token));
        Assert.Equal(3, reads);
    }

    private EvidenceChallenge IssuanceChallenge() => new("control-plane-issuance", scope.EnvironmentId,
        scope.NodeId, scope.InstanceId, scope.SecurityGeneration, scope.Epoch, scope.HeadHash, new string('f', 64));

    [Fact]
    public async Task OnlyExplicitNonReadinessIsRetried()
    {
        var clock = new PreviewClock();
        var calls = 0;
        var pending = IngressConvergence.WaitAsync(_ =>
            Task.FromResult(++calls == 1 ? null : "current"), CancellationToken.None, clock: clock);
        Assert.Equal(1, calls);
        clock.Advance(TimeSpan.FromMilliseconds(150));
        Assert.Equal("current", await pending.WaitAsync(TimeSpan.FromSeconds(10)));
        Assert.Equal(2, calls);
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            IngressConvergence.WaitAsync<string>(_ =>
            {
                calls++;
                throw new InvalidDataException();
            }, CancellationToken.None));
        Assert.Equal(3, calls);
    }

    [Theory]
    [InlineData(true, "wait=7", 7)]
    [InlineData(false, "wait=7", 3)]
    [InlineData(true, "", 3)]
    [InlineData(true, "wait=999", 3)]
    [InlineData(true, "wait=7,wait=7", 3)]
    public void ExtendedWaitRequiresDeploymentClientOptIn(bool deployment, string preference, int seconds) =>
        Assert.Equal(TimeSpan.FromSeconds(seconds), IngressConvergence.PreviewBudget(deployment, preference));

    [Fact]
    public async Task TimeoutCannotReturnLateSuccessAndCallerCancellationPropagates()
    {
        var clock = new PreviewClock();
        var pending = IngressConvergence.WaitAsync<string>(async ct =>
        {
            try { await Task.Delay(Timeout.InfiniteTimeSpan, ct); }
            catch (OperationCanceledException) { return "late"; }
            return null;
        }, CancellationToken.None, TimeSpan.FromMilliseconds(50), clock);
        Assert.False(pending.IsCompleted);
        clock.Advance(TimeSpan.FromMilliseconds(50));
        Assert.Null(await pending.WaitAsync(TimeSpan.FromSeconds(10)));
        using var cancelled = new CancellationTokenSource();
        cancelled.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            IngressConvergence.WaitAsync<string>(_ => throw new InvalidOperationException(), cancelled.Token));
    }

    // Only one-shot timers are needed for Task.Delay and cancellation deadlines.
    private sealed class PreviewClock : TimeProvider
    {
        private readonly List<Alarm> alarms = [];
        public TimeSpan Elapsed { get; private set; }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            Assert.Equal(Timeout.InfiniteTimeSpan, period);
            var alarm = new Alarm(Elapsed + dueTime, () => callback(state));
            alarms.Add(alarm);
            return alarm;
        }

        public void Advance(TimeSpan duration)
        {
            Elapsed += duration;
            foreach (var alarm in alarms.ToArray())
                if (alarm.Due <= Elapsed) alarm.Fire();
        }

        private sealed class Alarm(TimeSpan due, Action fire) : ITimer
        {
            private Action? callback = fire;
            public TimeSpan Due => due;
            public void Fire() => Interlocked.Exchange(ref callback, null)?.Invoke();
            public void Dispose() => Interlocked.Exchange(ref callback, null);
            public ValueTask DisposeAsync() { Dispose(); return ValueTask.CompletedTask; }
            public bool Change(TimeSpan dueTime, TimeSpan period) => throw new NotSupportedException();
        }
    }
}
