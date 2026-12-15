using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text.Json;
using WebApi.Contracts.Common;
using WebApi.Domain.CredentialSecurity;
using WebApi.Infrastructure.CredentialSecurity;
using Xunit;

namespace WebApi.Integration.Tests;

public sealed partial class GovernanceDeploymentEvidenceTests
{
    [Fact]
    public async Task ColdDeploymentCanWaitForBothGatewaysWithoutExtendingOtherWitnessCalls()
    {
        Assert.Equal(TimeSpan.FromSeconds(5), BoundedWitnessHttpClient.RequestTimeout);
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var journal = new GovernanceJournalId(Guid.NewGuid(), Guid.NewGuid());
        var trust = new GovernanceWitnessTrust("deployment-test", "deployment-key",
            Convert.ToBase64String(key.ExportSubjectPublicKeyInfo()));
        var scope = new CredentialRunningIngressScope(Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), 1,
            new string('a', 64), Guid.NewGuid(), 1, new string('b', 64), Guid.NewGuid(), new string('c', 64), 1, 1,
            [new(Guid.NewGuid(), Guid.NewGuid(), new string('d', 64))]);
        var cache = new GovernanceDeploymentEvidenceCache(TimeProvider.System);
        var endpoint = new Uri("https://deployment.example.test/deploy");
        var submitted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var transport = BoundedWitnessHttpClient.ForDeploymentEvidence(new FixtureHandler(request =>
        {
            var observed = DateTimeOffset.UtcNow;
            var claim = new GovernanceDeploymentClaim(GovernanceDeploymentEvidenceProtocol.RunningIngress,
                GovernanceDeploymentEvidenceProtocol.ScopeHash("running-ingress", scope), new string('e', 64),
                observed, observed.AddSeconds(14));
            var payload = new GovernanceDeploymentEvidencePayload(GovernanceDeploymentEvidenceProtocol.RequestHash(request),
                trust.SourceId, trust.KeyId, observed, claim.ValidUntil, [claim], []);
            var signature = key.SignData(SecuritySignedEncoding.Unsigned(GovernanceDeploymentEvidenceProtocol.ResponseDomain, payload),
                HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
            return CanonicalJson.Serialize(new SignedGovernanceDeploymentEvidenceResponse(payload, Convert.ToBase64String(signature)));
        }, async ct =>
        {
            submitted.TrySetResult();
            await Task.Delay(TimeSpan.FromMilliseconds(5250), ct);
        }, "wait=7"));
        using var client = new GovernanceDeploymentEvidenceHttpWitness(endpoint, trust, journal, TimeProvider.System, cache, transport);
        var refresh = client.RefreshAsync(default);
        await submitted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.Null(cache.VerifiedUntil(scope, DateTimeOffset.UtcNow));
        await refresh;
        Assert.NotNull(cache.VerifiedUntil(scope, DateTimeOffset.UtcNow));
    }

    [Theory]
    [InlineData("good", true)]
    [InlineData("concurrent-cancellation", true)]
    [InlineData("wrong-source", false)]
    [InlineData("wrong-signature", false)]
    [InlineData("old-time", false)]
    [InlineData("old-claim", false)]
    [InlineData("wrong-scope", false)]
    [InlineData("replay", false)]
    [InlineData("expired-monotonic", false)]
    public async Task DeploymentProofRequiresAuthenticatedFreshResponseForExactCurrentScope(string scenario, bool covered)
    {
        var clock = new FixtureClock();
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        using var other = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var journal = new GovernanceJournalId(Guid.NewGuid(), Guid.NewGuid());
        var scope = new CredentialRunningIngressScope(Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), 3, new string('a', 64),
            Guid.NewGuid(), 1, new string('b', 64), Guid.NewGuid(), new string('c', 64), 1, 1,
            [new(Guid.NewGuid(), Guid.NewGuid(), new string('d', 64))]);
        var pinned = new GovernanceWitnessTrust("ingress-fixture", "fixture-key", Convert.ToBase64String(key.ExportSubjectPublicKeyInfo()));
        var cache = new GovernanceDeploymentEvidenceCache(clock);
        var actual = scenario == "wrong-scope" ? scope with { AccessAddressRevision = 4 } : scope;
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        if (scenario != "concurrent-cancellation") release.SetResult();
        byte[]? prior = null;
        using var transport = new BoundedWitnessHttpClient(new FixtureHandler(request =>
        {
            Assert.Equal(journal, request.Journal);
            if (scenario == "replay" && prior is not null) return prior;
            var observed = scenario == "old-time" ? clock.GetUtcNow().AddSeconds(-3) : clock.GetUtcNow();
            var expires = observed.AddSeconds(20);
            var claim = new GovernanceDeploymentClaim("running-ingress",
                GovernanceDeploymentEvidenceProtocol.ScopeHash("running-ingress", actual), new string('e', 64),
                scenario == "old-claim" ? observed.AddSeconds(-6) : observed, observed.AddSeconds(8));
            var payload = new GovernanceDeploymentEvidencePayload(GovernanceDeploymentEvidenceProtocol.RequestHash(request),
                scenario == "wrong-source" ? "other-source" : pinned.SourceId, pinned.KeyId, observed, expires, [claim], []);
            var signature = (scenario == "wrong-signature" ? other : key).SignData(
                SecuritySignedEncoding.Unsigned(GovernanceDeploymentEvidenceProtocol.ResponseDomain, payload),
                HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
            prior = CanonicalJson.Serialize(new SignedGovernanceDeploymentEvidenceResponse(payload, Convert.ToBase64String(signature)));
            return prior;
        }, ct =>
        {
            Interlocked.Increment(ref calls);
            return release.Task.WaitAsync(ct);
        }), TimeSpan.FromSeconds(5));
        using var client = new GovernanceDeploymentEvidenceHttpWitness(new Uri("https://ingress.example.test/observe"), pinned,
            journal, clock, cache, transport);

        Assert.Null(cache.VerifiedUntil(scope, clock.GetUtcNow()));
        if (scenario is "wrong-source" or "wrong-signature" or "old-time" or "old-claim")
            await Assert.ThrowsAsync<InvalidDataException>(() => client.RefreshAsync(default));
        else if (scenario == "concurrent-cancellation")
        {
            using var caller = new CancellationTokenSource();
            var cancelled = client.RefreshAsync(caller.Token);
            var worker = client.RefreshAsync(default);
            caller.Cancel();
            try { await Assert.ThrowsAnyAsync<OperationCanceledException>(() => cancelled); }
            finally { release.TrySetResult(); }
            await worker;
            Assert.Equal(1, calls);
        }
        else
            await client.RefreshAsync(default);

        if (scenario == "replay")
        {
            Assert.NotNull(cache.VerifiedUntil(scope, clock.GetUtcNow()));
            await Assert.ThrowsAsync<InvalidDataException>(() => client.RefreshAsync(default));
        }
        if (scenario == "expired-monotonic") clock.Advance(21);
        var bound = cache.VerifiedUntil(scope, clock.GetUtcNow());
        Assert.Equal(covered, bound is not null);
        Assert.Null(cache.VerifiedUntil(scope with { ReleaseId = Guid.NewGuid() }, clock.GetUtcNow()));
    }

    private sealed class FixtureHandler(Func<GovernanceDeploymentEvidenceRequest, byte[]> reply,
        Func<CancellationToken, Task>? beforeReply = null, string? preference = null) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            if (preference is not null) Assert.Equal(preference, Assert.Single(request.Headers.GetValues("Prefer")));
            else Assert.False(request.Headers.Contains("Prefer"));
            if (beforeReply is not null) await beforeReply(ct);
            var body = await request.Content!.ReadAsByteArrayAsync(ct);
            var evidence = JsonSerializer.Deserialize<GovernanceDeploymentEvidenceRequest>(body, CanonicalJson.Options)!;
            var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(reply(evidence)) };
            response.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
            return response;
        }
    }

    private sealed class FixtureClock : TimeProvider
    {
        private readonly DateTimeOffset now = DateTimeOffset.UtcNow;
        private long ticks;

        public override DateTimeOffset GetUtcNow() => now;
        public override long TimestampFrequency => TimeSpan.TicksPerSecond;
        public override long GetTimestamp() => ticks;
        public void Advance(int seconds) => ticks += TimeSpan.FromSeconds(seconds).Ticks;
    }
}
