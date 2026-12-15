using System.Security.Cryptography;
using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Common;
using WebApi.Contracts.Security;
using WebApi.Domain.CredentialSecurity;
using WebApi.Infrastructure.CredentialSecurity;
using WebApi.Infrastructure.Gateway;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;
using Xunit;

namespace WebApi.Integration.Tests;

public sealed partial class PostgresWitnessedCredentialRevocationTests
{
    [Theory]
    [InlineData("revoke")]
    [InlineData("confirm")]
    [InlineData("prepare-reply-lost")]
    [InlineData("invalidated")]
    [InlineData("refresh-in-progress")]
    public async Task LeaseRenewalDefersBackgroundObservationUntilThePreparedWriteFinishes(string action)
    {
        await using var fixture = await Fixture.StartAsync(includeCredentialInPublication: true);
        var clock = TimeProvider.System;
        var cache = new GovernanceDeploymentEvidenceCache(clock);
        CredentialRunningIngressScope scope;
        await using (var db = fixture.Database.Context())
        {
            await using var transaction = await db.Database.BeginTransactionAsync();
            await db.Database.ExecuteSqlRawAsync("SELECT pg_catalog.pg_advisory_xact_lock(8901202)");
            var material = await new SecurityLedgerReader(db).ReadCompleteLockedAsync(fixture.EnvironmentId, default);
            (scope, _) = await CredentialRunningIngress.ReadAsync(db, fixture.EnvironmentId, material, clock.GetUtcNow(), default);
        }
        var now = clock.GetUtcNow();
        var claim = new GovernanceDeploymentClaim("running-ingress",
            GovernanceDeploymentEvidenceProtocol.ScopeHash("running-ingress", scope), new string('e', 64), now, now.AddSeconds(18));
        cache.Replace(new(new string('a', 64), "deployment", "key", now, now.AddSeconds(20), [claim], []),
            clock.GetTimestamp(), clock.TimestampFrequency);
        var calls = 0;
        var handler = new RejectDeployment(() => Interlocked.Increment(ref calls));
        using var observer = new GovernanceDeploymentEvidenceHttpWitness(new Uri("https://deployment.example.test/observe"),
            new("deployment", "key", "unused"), fixture.Journal, clock, cache, new(handler, TimeSpan.FromSeconds(5)));
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        if (action == "refresh-in-progress")
        {
            // An observation already in progress may not be waited on inside
            // the database fence. Expire the bounded inspection attempts.
            await cache.ObservationGate.WaitAsync(timeout.Token);
            try
            {
                var blocked = new PostgresCredentialRevocationService(fixture.Database.ConnectionString, fixture.Journal, fixture.Witness, cache);
                var error = await Assert.ThrowsAsync<ApiException>(() => blocked.RevokeAsync(fixture.CredentialId,
                    new("Retire", fixture.EnvironmentId), "\"1\"", new("retire"), fixture.Actor, timeout.Token));
                Assert.Equal("credential_governance_unavailable", error.Code);
                Assert.Equal(0, fixture.Witness.Preparations);
                await fixture.AssertFactsAsync(0);
            }
            finally { cache.ObservationGate.Release(); }
        }
        Task? refresh = null;
        fixture.Witness.AfterPrepare = () =>
        {
            refresh = observer.RefreshAsync(timeout.Token);
            Assert.Equal(0, Volatile.Read(ref calls));
            if (action == "invalidated") cache.Clear();
        };
        if (action == "confirm")
        {
            var request = await PrepareFormalRotationAsync(fixture);
            var service = new PostgresFormalRotationService(fixture.Database.ConnectionString, fixture.Journal, fixture.Witness,
                cache, new TestRotationHorizon { Approved = true }, fixture.Archive);
            await service.ConfirmAsync(fixture.CredentialId, request, "\"1\"", new("scheduled"), fixture.Actor, timeout.Token);
        }
        else
        {
            if (action == "prepare-reply-lost") fixture.Witness.Fault = action;
            var service = new PostgresCredentialRevocationService(fixture.Database.ConnectionString, fixture.Journal, fixture.Witness, cache);
            var command = service.RevokeAsync(fixture.CredentialId, new("Retire", fixture.EnvironmentId), "\"1\"",
                new("retire"), fixture.Actor, timeout.Token);
            if (action == "prepare-reply-lost") await Assert.ThrowsAsync<IOException>(() => command);
            else if (action == "invalidated")
                Assert.Equal("credential_revocation_coverage_unknown", (await Assert.ThrowsAsync<ApiException>(() => command)).Code);
            else await command;
            await fixture.AssertFactsAsync(action is "prepare-reply-lost" or "invalidated" ? 0 : 1);
        }
        Assert.NotNull(refresh);
        await Assert.ThrowsAsync<InvalidDataException>(() => refresh);
        Assert.Equal(1, calls);
        Assert.Null(cache.VerifiedUntil(scope, clock.GetUtcNow()));
        Assert.Equal(1, fixture.Witness.Preparations);
        Assert.Equal(action is "prepare-reply-lost" or "invalidated" ? 0 : 1, fixture.Witness.Confirmations);
    }

    private sealed class RejectDeployment(Action called) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            called();
            return Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.ServiceUnavailable));
        }
    }

    [Theory]
    [InlineData("revoke")]
    [InlineData("preview")]
    [InlineData("confirm")]
    [InlineData("receipt-first")]
    [InlineData("receipt-last")]
    public async Task LeaseRenewalWaitsForAcceptedProofOutsideTheWriterFence(string action)
    {
        await using var fixture = await Fixture.StartAsync(includeCredentialInPublication: true);
        var rotation = action is "preview" or "confirm" ? await PrepareFormalRotationAsync(fixture) : null;
        var receipt = action.StartsWith("receipt-", StringComparison.Ordinal) ? await fixture.RevokeAsync() : null;
        if (receipt is not null) await fixture.ApplyAbortProofsAsync(receipt.OperationId, 2);

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        var authorizations = 0;
        Func<CancellationToken, Task>? publish = action == "receipt-last" ? null : await IssueRenewalAsync(fixture);
        Task? proof = null;
        Task Authorized(WebApiDbContext _, CancellationToken token)
        {
            // This callback runs under the writer fence. A second connection cannot
            // finish accepting the proof until the reader releases that fence.
            if (++authorizations == (action == "receipt-last" ? 2 : 1)) proof = publish!(token);
            return Task.CompletedTask;
        }

        try
        {
            if (receipt is not null)
            {
                await using var db = fixture.Database.Context();
                var checkpoint = await ReceiptCheckpointAsync(db, fixture.EnvironmentId);
                var history = new ReceiptHistory(checkpoint, async _ => publish ??= await IssueRenewalAsync(fixture));
                var reader = new SecurityOperationStatusReader(db, new(fixture.Journal, fixture.Witness, history,
                    new ReceiptIngress(DateTimeOffset.UtcNow.AddSeconds(20))));
                var result = await reader.ReadRevocationAsync(receipt.OperationId, fixture.Actor, Authorized, ct);
                Assert.Equal("FullyApplied", result.Status);
                Assert.Equal(2, result.Targets.Count(t => t.State == "Applied"));
                Assert.True(authorizations >= 4);
            }
            else if (action == "revoke")
            {
                await fixture.Service().RevokeAsync(fixture.CredentialId, new("Renewal", fixture.EnvironmentId),
                    "\"1\"", new("renewal"), fixture.Actor, ct, Authorized);
                Assert.Equal(1, fixture.Witness.Preparations);
                await fixture.AssertFactsAsync(1);
            }
            else if (action == "preview")
            {
                var preparation = new PostgresFormalRotationPreparation(fixture.Database.ConnectionString, fixture.Journal,
                    fixture.Coverage, new TestRotationHorizon { Approved = true });
                var result = await preparation.PreviewAsync(fixture.CredentialId, rotation!.Window, "\"1\"", fixture.Actor, ct, Authorized);
                Assert.Equal(rotation.PreviewHash, result.PreviewHash);
                Assert.Equal(0, fixture.Witness.Preparations);
            }
            else
            {
                var result = await fixture.RotationService().ConfirmAsync(fixture.CredentialId, rotation!,
                    "\"1\"", new("renewal"), fixture.Actor, ct, Authorized);
                Assert.Equal("Scheduled", result.Status);
                Assert.Equal(1, fixture.Witness.FormalPreparations);
            }
            Assert.NotNull(proof);
            Assert.True(authorizations >= 2);
        }
        finally { if (proof is not null) await proof; }
    }

    [Theory]
    [InlineData("confirm")]
    [InlineData("revoke")]
    public async Task LeaseRenewalCannotInterleavePlanningAndCommit(string action)
    {
        await using var fixture = await Fixture.StartAsync(includeCredentialInPublication: true);
        var sessions = new List<int>();
        async Task CaptureAsync(WebApiDbContext db, CancellationToken ct) =>
            sessions.Add(await db.Database.SqlQueryRaw<int>("SELECT pg_backend_pid() AS \"Value\"").SingleAsync(ct));
        if (action == "confirm")
        {
            var request = await PrepareFormalRotationAsync(fixture);
            await fixture.RotationService().ConfirmAsync(fixture.CredentialId, request, "\"1\"", new("fenced"),
                fixture.Actor, requireSession: CaptureAsync);
        }
        else await fixture.Service().RevokeAsync(fixture.CredentialId, new("Fenced", fixture.EnvironmentId),
            "\"1\"", new("fenced"), fixture.Actor, requireSession: CaptureAsync);

        Assert.True(sessions.Count >= 2);
        Assert.Equal(sessions[0], sessions[1]);
    }

    [Theory]
    [InlineData("revoke")]
    [InlineData("receipt")]
    [InlineData("session-lost")]
    public async Task LeaseRenewalNeverSubstitutesAnOlderReceiptOrAuthorization(string action)
    {
        await using var fixture = await Fixture.StartAsync();
        var receipt = action == "receipt" ? await fixture.RevokeAsync() : null;
        if (receipt is not null) await fixture.ApplyAbortProofsAsync(receipt.OperationId, 2);
        _ = await IssueRenewalAsync(fixture);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var calls = 0;
        Task Authorized(WebApiDbContext _, CancellationToken token)
        {
            if (++calls > 1 && action == "session-lost") throw new ApiException(401, "session_expired", "会话过期");
            return Task.CompletedTask;
        }
        if (receipt is not null)
        {
            await using var db = fixture.Database.Context();
            var checkpoint = await ReceiptCheckpointAsync(db, fixture.EnvironmentId);
            var reader = new SecurityOperationStatusReader(db, new(fixture.Journal, fixture.Witness, new ReceiptHistory(checkpoint),
                new ReceiptIngress(DateTimeOffset.UtcNow.AddSeconds(20))));
            var result = await reader.ReadRevocationAsync(receipt.OperationId, fixture.Actor, Authorized, timeout.Token);
            Assert.Equal("Partial", result.Status);
            Assert.Single(result.Targets, t => t.State == "Pending");
        }
        else
        {
            var error = await Assert.ThrowsAsync<ApiException>(() => fixture.Service().RevokeAsync(fixture.CredentialId,
                new("Unconfirmed", fixture.EnvironmentId), "\"1\"", new("unconfirmed"), fixture.Actor, timeout.Token, Authorized));
            Assert.Equal(action == "session-lost" ? "session_expired" : "credential_revocation_coverage_unknown", error.Code);
            Assert.Equal(0, fixture.Witness.Preparations);
            await fixture.AssertFactsAsync(0);
        }
        Assert.InRange(calls, 2, 12);
    }

    [Theory]
    [InlineData("preview")]
    [InlineData("confirm")]
    [InlineData("still-short")]
    [InlineData("pending")]
    public async Task LeaseRenewalRefreshesOnlyAnOutdatedVerifiedHorizonOutsideTheFence(string action)
    {
        await using var fixture = await Fixture.StartAsync(includeCredentialInPublication: true);
        var request = await PrepareFormalRotationAsync(fixture);
        var horizon = new RenewingHorizon(fixture, action);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        if (action == "preview")
        {
            var preparation = new PostgresFormalRotationPreparation(fixture.Database.ConnectionString, fixture.Journal, fixture.Coverage, horizon);
            var preview = await preparation.PreviewAsync(fixture.CredentialId, request.Window, "\"1\"", fixture.Actor, timeout.Token);
            Assert.Equal(request.PreviewHash, preview.PreviewHash);
        }
        else
        {
            var rotation = new PostgresFormalRotationService(fixture.Database.ConnectionString, fixture.Journal, fixture.Witness,
                fixture.Coverage, horizon, fixture.Archive);
            var confirm = rotation.ConfirmAsync(fixture.CredentialId, request, "\"1\"", new("horizon"), fixture.Actor, timeout.Token);
            if (action == "confirm") Assert.Equal("Scheduled", (await confirm).Status);
            else Assert.Equal("formal_rotation_evidence_unavailable", (await Assert.ThrowsAsync<ApiException>(() => confirm)).Code);
        }
        Assert.Equal(action == "confirm" ? 1 : 0, fixture.Witness.FormalPreparations);
        if (action == "pending") Assert.Equal(0, horizon.Refreshes);
        else Assert.InRange(horizon.Refreshes, 1, 2);
    }

    private sealed class RenewingHorizon(Fixture fixture, string action) : IRefreshableRotationHorizon
    {
        public int Refreshes { get; private set; }

        public FormalRotationLeaseHorizonEvidence GetVerifiedHorizon(FormalRotationLeaseScope scope)
        {
            var now = DateTimeOffset.UtcNow;
            return new(scope, new string('e', 64), true, action == "pending", now.AddSeconds(-1), now.AddSeconds(1),
                now.AddSeconds(20), now.AddSeconds(Refreshes == 0 || action == "still-short" ? 5 : 30));
        }

        public async Task RefreshAsync(CancellationToken ct)
        {
            await using var db = fixture.Database.Context();
            await using var transaction = await db.Database.BeginTransactionAsync(ct);
            Assert.True(await db.Database.SqlQueryRaw<bool>("SELECT pg_try_advisory_xact_lock(8901202) AS \"Value\"").SingleAsync(ct));
            Refreshes++;
        }
    }

    private static async Task<Func<CancellationToken, Task>> IssueRenewalAsync(Fixture fixture)
    {
        await using var db = fixture.Database.Context();
        await using var transaction = await db.Database.BeginTransactionAsync();
        await db.Database.ExecuteSqlRawAsync("SELECT pg_catalog.pg_advisory_xact_lock(8901202)");
        var state = await db.Set<EnvironmentSecurityState>().AsNoTracking().SingleAsync();
        var fact = await db.Set<SecurityEvent>().AsNoTracking().SingleOrDefaultAsync();
        var latest = await db.Set<GatewaySecurityLease>().OrderBy(x => x.NodeId).FirstAsync();
        var node = await db.Set<GatewayNode>().AsNoTracking().SingleAsync(x => x.Id == latest.NodeId);
        var identity = new NodeIdentity(node.Id, fixture.EnvironmentId, node.IdentityHash);
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        const string keyId = "renewal-fixture";
        var signer = new SecurityCheckpointSigner(keyId, key.ExportPkcs8PrivateKeyPem());
        var signing = new SecuritySigningSettings(null, null, new Dictionary<string, string>
            { [keyId] = Convert.ToBase64String(key.ExportSubjectPublicKeyInfo()) });
        var issued = await SecurityDatabaseClock.ObserveAsync(db, default);
        var expires = issued.AddSeconds(30);
        var checkpoint = new SecurityCheckpointPayload(SecuritySignedEncoding.Protocol, fixture.EnvironmentId, state.SecurityGeneration,
            state.Epoch, state.HeadHash, fact is null ? [] : [new(fact.CredentialId!.Value, fact.OperationId, fact.Epoch, fact.OccurredAt, fact.EventHash)],
            state.RequireEnvironmentCredentials, state.MinimumSnapshotSchema, issued, expires, keyId);
        var lease = new SecurityNodeLeasePayload(Guid.NewGuid(), SecuritySignedEncoding.Protocol, fixture.EnvironmentId,
            state.SecurityGeneration, state.Epoch, SecuritySignedEncoding.CheckpointHash(checkpoint), latest.NodeId, latest.InstanceId,
            SecuritySignedEncoding.Audience, issued, expires, keyId);
        latest.LeaseId = lease.LeaseId;
        latest.CheckpointHash = lease.CheckpointHash;
        latest.IssuedAt = issued;
        latest.FreshUntil = latest.LastIssuedLeaseUntil = expires;
        latest.SigningKeyId = keyId;
        latest.Revision++;
        db.Add(SecurityLeaseIssuanceEvidence.Create(lease, state.OrganizationId, state.ProjectId));
        await db.SaveChangesAsync();
        await transaction.CommitAsync();

        var proof = new CurrentSecurityProof(latest.InstanceId, signer.SignCheckpoint(checkpoint), signer.SignNodeLease(lease), issued, true, true);
        return async ct =>
        {
            await using var writer = fixture.Database.Context();
            var service = new CurrentSecurityProofService(writer, new NodeIdentityService(writer, new([])), new SecurityLedgerReader(writer), signing);
            await service.RecordAsync(node.Id, proof, identity, ct);
        };
    }
}
