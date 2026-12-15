using Xunit;
using Xunit.Abstractions;
using System.Diagnostics;
using System.Net;
using StackExchange.Redis;
using WebApi.Contracts.Security;
using WebApi.Infrastructure.Security;
namespace WebApi.Integration.Tests;

// Redis connect and script execution share a real one-second deadline. Other
// collections can occupy the worker pool while an async connection is pending.
[CollectionDefinition(nameof(LoginRateStoreCollection), DisableParallelization = true)]
public sealed class LoginRateStoreCollection;

[Collection(nameof(LoginRateStoreCollection))]
public sealed class LoginRateStoreTests(ITestOutputHelper output)
{
    private static string Connection=>Environment.GetEnvironmentVariable("WEBAPI_TEST_REDIS")??"redis:6379";
    private static LoginIdentityKeys Identity(string ip,string user)=>new LoginKeyHasher(new byte[32]).Keys(IPAddress.Parse(ip),user);
    [Fact] public async Task TwoStoresAtomicallyShareBudgetsAndRejectionsDoNotConsumeOtherDimension()
    {
        var prefix="test-login-"+Guid.NewGuid().ToString("N");
        using var a=new RedisLoginRateStore(Connection,prefix);using var b=new RedisLoginRateStore(Connection,prefix);
        var request=new LoginRateRequest(Identity("192.0.2.1","concurrent"),new(2,60,10,60));
        var results=await Task.WhenAll(Enumerable.Range(0,100).Select(i=>(i%2==0?a:b).TryAcquireAsync(request,default).AsTask()));
        Assert.Equal(2,results.Count(r=>r.Kind==LoginRateDecisionKind.Allowed));
        Assert.Equal(98,results.Count(r=>r.Kind==LoginRateDecisionKind.Limited));
        Assert.All(results.Where(r=>r.Kind==LoginRateDecisionKind.Limited),r=>Assert.InRange(r.RetryAfterSeconds,1,60));
        // Exhaust account with one IP; rejected second-IP attempt must not consume its IP budget.
        var limits=new LoginRateLimits(2,60,1,60);
        Assert.Equal(LoginRateDecisionKind.Allowed,(await a.TryAcquireAsync(new(Identity("192.0.2.2","first"),limits),default)).Kind);
        Assert.Equal(LoginRateDecisionKind.Limited,(await b.TryAcquireAsync(new(Identity("192.0.2.3","first"),limits),default)).Kind);
        Assert.Equal(LoginRateDecisionKind.Allowed,(await b.TryAcquireAsync(new(Identity("192.0.2.3","second"),limits),default)).Kind);
        Assert.Equal(LoginRateDecisionKind.Allowed,(await b.TryAcquireAsync(new(Identity("192.0.2.3","third"),limits),default)).Kind);
        Assert.Equal(LoginRateDecisionKind.Limited,(await b.TryAcquireAsync(new(Identity("192.0.2.3","fourth"),limits),default)).Kind);
    }
    [Fact] public async Task CorruptRedisStateFailsClosedAndIpRejectionDoesNotConsumeAccount()
    {
        var prefix="test-login-"+Guid.NewGuid().ToString("N");using var store=new RedisLoginRateStore(Connection,prefix);var limits=new LoginRateLimits(1,60,2,60);
        Assert.Equal(LoginRateDecisionKind.Allowed,(await store.TryAcquireAsync(new(Identity("192.0.2.11","original"),limits),default)).Kind);
        Assert.Equal(LoginRateDecisionKind.Limited,(await store.TryAcquireAsync(new(Identity("192.0.2.11","target"),limits),default)).Kind);
        Assert.Equal(LoginRateDecisionKind.Allowed,(await store.TryAcquireAsync(new(Identity("192.0.2.12","target"),limits),default)).Kind);
        Assert.Equal(LoginRateDecisionKind.Allowed,(await store.TryAcquireAsync(new(Identity("192.0.2.13","target"),limits),default)).Kind);
        var request=new LoginRateRequest(Identity("192.0.2.14","corrupt"),limits);using var mux=await ConnectionMultiplexer.ConnectAsync(Connection);await mux.GetDatabase().HashSetAsync(store.BudgetKeys(request)[0],"count","invalid");
        Assert.Equal(LoginRateDecisionKind.Unavailable,(await store.TryAcquireAsync(request,default)).Kind);
    }
    [Fact] public async Task RejectDoesNotExtendWindowAndWindowExpires()
    {
        var prefix="test-login-"+Guid.NewGuid().ToString("N");using var store=new RedisLoginRateStore(Connection,prefix);
        var request=new LoginRateRequest(Identity("192.0.2.4","window"),new(1,1,1,1));
        // Open the independent observer before starting the short window.
        using var mux=await ConnectionMultiplexer.ConnectAsync(Connection);var db=mux.GetDatabase();
        var keys=store.BudgetKeys(request);
        Assert.Equal(LoginRateDecisionKind.Allowed,(await store.TryAcquireAsync(request,default)).Kind);
        var before=await Task.WhenAll(keys.Select(key=>db.KeyExpireTimeAsync(key)));
        Assert.All(before,deadline=>Assert.NotNull(deadline));
        Assert.Equal(LoginRateDecisionKind.Limited,(await store.TryAcquireAsync(request,default)).Kind);
        var after=await Task.WhenAll(keys.Select(key=>db.KeyExpireTimeAsync(key)));
        Assert.Equal(before,after);
        using var timeout=new CancellationTokenSource(TimeSpan.FromSeconds(4));LoginRateDecision result;
        do{await Task.Delay(30,timeout.Token);result=await store.TryAcquireAsync(request,timeout.Token);}while(result.Kind==LoginRateDecisionKind.Limited);
        Assert.Equal(LoginRateDecisionKind.Allowed,result.Kind);
    }
    [Fact] public async Task UnavailableFailsClosedAndCancellationPropagates()
    {
        using var store=new RedisLoginRateStore("127.0.0.1:1,abortConnect=false,connectTimeout=200",Guid.NewGuid().ToString("N"));
        var request=new LoginRateRequest(Identity("192.0.2.5","unavailable"),new(1,1,1,1));
        var started=Stopwatch.GetTimestamp();
        var pending=store.TryAcquireAsync(request,default);
        var returned=Stopwatch.GetTimestamp();
        var decision=await pending;
        var completed=Stopwatch.GetTimestamp();
        Assert.Equal(LoginRateDecisionKind.Unavailable,decision.Kind);
        var measured=Stopwatch.GetTimestamp();
        var elapsed=Stopwatch.GetElapsedTime(started,measured);
        using var canceled=new CancellationTokenSource();canceled.Cancel();await Assert.ThrowsAnyAsync<OperationCanceledException>(()=>store.TryAcquireAsync(request,canceled.Token).AsTask());
        output.WriteLine(FormattableString.Invariant($"LOGIN_DIAGNOSTIC total_ms={elapsed.TotalMilliseconds:F3}, before_valuetask_ms={Stopwatch.GetElapsedTime(started,returned).TotalMilliseconds:F3}, await_ms={Stopwatch.GetElapsedTime(returned,completed).TotalMilliseconds:F3}, decision_assert_ms={Stopwatch.GetElapsedTime(completed,measured).TotalMilliseconds:F3}"));
        Assert.True(elapsed<TimeSpan.FromSeconds(2),FormattableString.Invariant(
            $"Unavailable timing exceeded 2 s: total_ms={elapsed.TotalMilliseconds:F3}, before_valuetask_ms={Stopwatch.GetElapsedTime(started,returned).TotalMilliseconds:F3}, await_ms={Stopwatch.GetElapsedTime(returned,completed).TotalMilliseconds:F3}, decision_assert_ms={Stopwatch.GetElapsedTime(completed,measured).TotalMilliseconds:F3}. Timing was captured before the cancellation assertion."));
    }
}
