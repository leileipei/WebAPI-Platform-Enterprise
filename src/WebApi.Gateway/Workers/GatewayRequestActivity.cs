namespace WebApi.Gateway.Workers;

public sealed class GatewayRequestActivity
{
    private long concurrent;
    private long completed;

    public long Concurrent => Interlocked.Read(ref concurrent);
    public long Completed => Interlocked.Read(ref completed);

    public void Begin() => Interlocked.Increment(ref concurrent);
    public void End()
    {
        Interlocked.Increment(ref completed);
        Interlocked.Decrement(ref concurrent);
    }
}
