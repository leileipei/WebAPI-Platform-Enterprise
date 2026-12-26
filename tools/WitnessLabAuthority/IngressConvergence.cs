using WebApi.Domain.CredentialSecurity;

namespace WitnessLabAuthority;

internal static class IngressConvergence
{
    private static readonly TimeSpan DefaultBudget = TimeSpan.FromSeconds(3);

    // Only the deployment client with the longer deadline opts in. Do not
    // let arbitrary preference values increase the server's waiting time.
    internal static TimeSpan PreviewBudget(bool deployment, string preference) =>
        deployment && preference == "wait=7" ? TimeSpan.FromSeconds(7) : DefaultBudget;

    // The station observer sleeps 1.25s between refreshes. Leave the remainder
    // of the client's shared five seconds for audited revalidation and signing.
    internal static Task<T?> WaitForRegistrationAsync<T>(EvidenceChallenge request, Func<T?> read,
        CancellationToken token, TimeProvider? clock = null) where T : class
    {
        if (request.Purpose != "control-plane-issuance" || request.EnvironmentId == Guid.Empty ||
            request.NodeId == Guid.Empty || request.InstanceId == Guid.Empty || request.SecurityGeneration == Guid.Empty ||
            request.Epoch < 0 || !SecuritySignedEncoding.HexHash(request.HeadHash) || !SecuritySignedEncoding.HexHash(request.Nonce))
            return Task.FromResult<T?>(null);

        return WaitAsync(_ => Task.FromResult(read()), token, TimeSpan.FromSeconds(2), clock);
    }

    // Only an explicit "not ready" can be retried.
    internal static async Task<T?> WaitAsync<T>(Func<CancellationToken, Task<T?>> observe,
        CancellationToken request, TimeSpan? budget = null, TimeProvider? clock = null) where T : class
    {
        // The deadline and retry delays must advance on the same clock.
        clock ??= TimeProvider.System;
        using var deadline = new CancellationTokenSource(budget ?? DefaultBudget, clock);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(request, deadline.Token);
        var token = linked.Token;
        try
        {
            for (var delay = 30; ; delay = Math.Min(150, delay * 2))
            {
                token.ThrowIfCancellationRequested();
                var result = await observe(token);
                token.ThrowIfCancellationRequested();
                if (result is not null) return result;
                await Task.Delay(TimeSpan.FromMilliseconds(delay), clock, token);
            }
        }
        catch (OperationCanceledException) when (!request.IsCancellationRequested && deadline.IsCancellationRequested)
        {
            return null;
        }
    }
}
