using WebApi.Domain.CredentialSecurity;

namespace WitnessLabAuthority;

// Only for the isolated authority. The registry permanently rejects a previously
// seen instance when it leaves the current cohort. Reserve uses that same cohort
// under the same lock. A clean process exit alone is never evidence of isolation.
internal static class RetiredTargetEvidence
{
    internal sealed record FrozenLease(Guid LeaseId, string PayloadHash, string CheckpointHash, DateTimeOffset FreshUntil);

    internal static GovernanceRetiredTargetCoverage? Observe(
        GovernanceRetiredTargetScope scope, FrozenLease frozen,
        IReadOnlyCollection<(Guid Node, Guid Instance)> seen,
        IReadOnlyCollection<(Guid Node, Guid Instance)> current,
        IEnumerable<GovernanceLeaseReservation> reservations,
        bool hasPendingWrite, DateTimeOffset lower, DateTimeOffset upper, DateTimeOffset validUntil)
    {
        if (hasPendingWrite || !GovernanceRetiredTargetProtocol.ValidScope(scope) ||
            !seen.Contains((scope.NodeId, scope.InstanceId)) ||
            current.Any(pair => pair.Instance == scope.InstanceId) ||
            !current.Any(pair => pair.Node == scope.NodeId && pair.Instance != Guid.Empty))
            return null;

        // Include lost replies and all generations, even if the original ACK
        // or a newer successful grant exists. Conflicting scopes fail validation.
        var inventory = reservations.Where(row => row.NodeId == scope.NodeId && row.InstanceId == scope.InstanceId)
            .OrderBy(row => row.LeaseId).ToArray();
        if (!inventory.Any(row => row.LeaseId == frozen.LeaseId && row.LeasePayloadHash == frozen.PayloadHash &&
                row.CheckpointHash == frozen.CheckpointHash && row.FreshUntil == frozen.FreshUntil &&
                row.SecurityGeneration == scope.SecurityGeneration && row.Epoch == scope.RevocationEpoch - 1))
            return null;

        var latest = inventory.Max(row => row.FreshUntil);
        if (scope.LastLeaseUntil is not { } bound || bound < frozen.FreshUntil || bound > latest ||
            lower - latest < GovernanceRetiredTargetProtocol.MaximumClockSkew)
            return null;

        // One stable identity across both receipt reads. Observation timestamps
        // are signed by the outer response and are deliberately renewable.
        var hash = GovernanceDeploymentEvidenceProtocol.ScopeHash(
            GovernanceRetiredTargetProtocol.Purpose, new { scope, frozen, inventory });
        var proof = new GovernanceRetiredTargetCoverage(scope, hash, Complete: true, HasPendingWrite: false,
            IssuanceClosed: true, IngressIsolated: false, lower, upper, validUntil, inventory);
        return GovernanceRetiredTargetProtocol.Valid(proof) ? proof : null;
    }
}
