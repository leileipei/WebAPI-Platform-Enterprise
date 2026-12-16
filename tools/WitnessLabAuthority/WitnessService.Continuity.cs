using System.Buffers.Text;
using WebApi.Domain.CredentialSecurity;

namespace WitnessLabAuthority;

internal sealed partial class WitnessService
{
    // Called only after validating the current two probes and re-reading the
    // registry under gate. Pending writes also prevent new lease reservations.
    private static GovernanceRetiredTargetCoverage[] RetiredTargets(LabState state,
        CredentialRunningIngressScope running, string ingressHash, DateTimeOffset now, DateTimeOffset validUntil)
    {
        if (state.Pending is not null || state.SeenGateways.Length == state.CurrentGateways.Length) return [];
        var current = state.CurrentGateways.Select(g => (g.NodeId, g.InstanceId)).ToArray();
        var seen = state.SeenGateways.Select(g => (g.NodeId, g.InstanceId)).ToArray();
        if (!current.SequenceEqual(running.Instances.Select(g => (g.NodeId, g.InstanceId)))) return [];

        var results = new List<GovernanceRetiredTargetCoverage>();
        foreach (var entry in state.ConfirmedWrites)
        {
            // Only the direct revocation schema contains this exact frozen
            // coverage/challenge pairing. Archive and rotation use other evidence.
            if (entry.Write.Action != "prepare" || entry.Write.Revocation is not { } revoked) continue;
            var intent = entry.Write.Intent;
            var plan = LabWire.Read<DirectRevocation>(Base64Url.DecodeFromChars(intent.RecoveryMaterial), canonical: true);
            if (plan.Coverage is not { } original || plan.Archive is not null ||
                plan.AdditionalGlobalEnvironments is { Length: > 0 } ||
                original.EnvironmentId != running.EnvironmentId || original.OrganizationId != running.OrganizationId ||
                original.ProjectId != running.ProjectId || original.SecurityGeneration != running.SecurityGeneration ||
                original.Epoch != revoked.Epoch - 1 || revoked.OperationId != intent.OperationId ||
                revoked.CredentialId != plan.CredentialId || plan.Challenges.Length != original.Nodes.Count ||
                entry.Position != GovernanceJournalProtocol.NextPosition(state.Journal, intent)) continue;

            for (var i = 0; i < original.Nodes.Count; i++)
            {
                var target = original.Nodes[i];
                var scope = new GovernanceRetiredTargetScope(state.Journal, state.Confirmed,
                    new(intent.OperationId, entry.Position), plan.CredentialId, running.OrganizationId, running.ProjectId,
                    running.EnvironmentId, running.SecurityGeneration, running.Epoch, running.HeadHash,
                    revoked.Epoch, revoked.EventHash, target.NodeId, target.InstanceId, plan.Challenges[i],
                    target.LastLeaseUntil, ingressHash);
                var coverage = RetiredTargetEvidence.Observe(scope,
                    new(target.LeaseId, target.LeasePayloadHash, target.CheckpointHash, target.FreshUntil),
                    seen, current, state.Reservations.Select(item => item.Reservation), state.Pending is not null,
                    now - ClockUncertainty, now + ClockUncertainty, validUntil);
                if (coverage is not null) results.Add(coverage);
            }
        }
        return results.ToArray();
    }

    // Never wait for the gateways under the audit queue. The gateway may need
    // this very queue to renew its lease before it can report ready. This is a
    // read-only hint: it cannot update the registry, activate a scope or sign.
    internal async Task BeforeAuditAsync(HttpContext context, RequestDelegate next)
    {
        var token = context.RequestAborted;
        var path = context.Request.Path;
        if (HttpMethods.IsPost(context.Request.Method) && (path == "/time" || path == "/history"))
            await PreviewRegistrationAsync(context.Request, path == "/time" ? "time" : "history", token);

        var deployment = context.Request.Path == "/deploy";
        var rotation = context.Request.Path == "/rotation" &&
            identity.ClientId(await context.Connection.GetClientCertificateAsync(token)) is "gatewayA" or "gatewayB";
        if (HttpMethods.IsPost(context.Request.Method) && (deployment || rotation))
        {
            try
            {
                await IngressConvergence.WaitAsync<CredentialRunningIngressScope>(async cancellation =>
                {
                    LabObservation observation;
                    CredentialRunningIngressScope? candidate;
                    lock (gate)
                    {
                        if (store.State.LastDeployment is null || store.State.Pending is not null)
                            throw LabRejection.Unavailable();
                        observation = registry.Current(DateTimeOffset.UtcNow, preview: true);
                        candidate = registry.Candidate(observation);
                        if (candidate is null) return null;
                        if (rotation && activeIngress is { } active && active.ValidUntil > DateTimeOffset.UtcNow &&
                            LabRegistry.SameScope(active.Scope, candidate)) return candidate;
                    }
                    return await registry.ProbesMatchAsync(observation, candidate, cancellation) ? candidate : null;
                }, token, IngressConvergence.PreviewBudget(deployment, context.Request.Headers["Prefer"].ToString()));
            }
            catch (Exception error) when (error is LabRejection or IOException or InvalidDataException or
                UnauthorizedAccessException or System.Text.Json.JsonException)
            {
                // Fall through to the normal audited validation and error path.
            }
        }
        await next(context);
    }

    // An authenticated rotation submission can arrive before the next background
    // deployment refresh. Obtain a fresh dual probe without holding the writer
    // lock, then run all original producer, rotation, lease and proof checks.
    internal async Task<SignedGovernanceEvidenceExchangeResponse<FormalRotationProofStoreResult>> StoreProofAsync(
        GovernanceEvidenceExchangeRequest<FormalRotationProofSubmission> request, string producer, CancellationToken ct)
    {
        RequireJournal(request.Journal);
        _ = GovernanceEvidenceExchangeProtocol.RequestHash(LabProductContracts.RotationProtocol, request);
        var proof = request.Scope.Proof;
        LabWire.Require(request.Scope.Action == "submit" && proof is not null);

        async Task<SignedGovernanceEvidenceExchangeResponse<FormalRotationProofStoreResult>?> Attempt(CancellationToken token)
        {
            LabObservation observation;
            CredentialRunningIngressScope? candidate;
            lock (gate)
            {
                var now = Now();
                observation = registry.Current(now);
                if (!observation.Gateways.Any(g => g.ProofProducer == producer && g.NodeId == proof.NodeId &&
                    g.InstanceId == proof.InstanceId)) throw LabRejection.Forbidden();
                LabWire.Require(store.State.Pending is null);
                candidate = registry.Candidate(observation);
                if (candidate is null)
                {
                    LabWire.Require(store.State.LastDeployment is not null);
                    return null;
                }
                if (activeIngress is { } active && active.ValidUntil > now && LabRegistry.SameScope(active.Scope, candidate))
                    return StoreProof(request, producer);
            }
            var ready = await registry.ProbesMatchAsync(observation, candidate, token);
            lock (gate)
            {
                token.ThrowIfCancellationRequested();
                var now = Now();
                var current = registry.Current(now);
                LabWire.Require(store.State.Pending is null);
                if (!ready || !LabRegistry.SameScope(candidate, registry.Candidate(current))) return null;
                Activate(candidate, current, now);
                return StoreProof(request, producer);
            }
        }

        return await Attempt(ct) ?? throw LabRejection.Unavailable();
    }

    private DateTimeOffset Activate(CredentialRunningIngressScope candidate, LabObservation current, DateTimeOffset now)
    {
        var validUntil = Earlier(now.AddSeconds(14), current.ObservedUntil);
        LabWire.Require(validUntil > now.AddSeconds(3.5));
        var state = store.State;
        if (!LabRegistry.SameScope(state.LastDeployment, candidate))
            store.Save(state with { LastDeployment = candidate }, now);
        activeIngress = new(candidate, now, validUntil);
        return validUntil;
    }
}
