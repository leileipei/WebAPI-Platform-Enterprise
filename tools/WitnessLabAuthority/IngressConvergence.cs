namespace WitnessLabAuthority;

internal static class IngressConvergence
{
    // The client deadline is five seconds. Reserve time for the final scope
    // check, signing and transport. Only an explicit "not ready" can be retried.
    internal static async Task<T?> WaitAsync<T>(Func<CancellationToken, Task<T?>> observe,
        CancellationToken request, TimeSpan? budget = null) where T : class
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(request);
        deadline.CancelAfter(budget ?? TimeSpan.FromSeconds(3));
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
