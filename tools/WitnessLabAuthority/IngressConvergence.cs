namespace WitnessLabAuthority;

internal static class IngressConvergence
{
    private static readonly TimeSpan DefaultBudget = TimeSpan.FromSeconds(3);

    // Only the deployment client with the longer deadline opts in. Do not
    // let arbitrary preference values increase the server's waiting time.
    internal static TimeSpan PreviewBudget(bool deployment, string preference) =>
        deployment && preference == "wait=7" ? TimeSpan.FromSeconds(7) : DefaultBudget;

    // Only an explicit "not ready" can be retried.
    internal static async Task<T?> WaitAsync<T>(Func<CancellationToken, Task<T?>> observe,
        CancellationToken request, TimeSpan? budget = null) where T : class
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(request);
        deadline.CancelAfter(budget ?? DefaultBudget);
        var token = deadline.Token;
        try
        {
            for (var delay = 30; ; delay = Math.Min(150, delay * 2))
            {
                token.ThrowIfCancellationRequested();
                var result = await observe(token);
                token.ThrowIfCancellationRequested();
                if (result is not null) return result;
                await Task.Delay(delay, token);
            }
        }
        catch (OperationCanceledException) when (!request.IsCancellationRequested && deadline.IsCancellationRequested)
        {
            return null;
        }
    }
}
