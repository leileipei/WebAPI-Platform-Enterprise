using WebApi.HttpSecurity;
using WebApi.Gateway.CredentialUsage;
using WebApi.Infrastructure.Policies;
using WebApi.Gateway.Observability;
using WebApi.Gateway.Forwarding;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.AspNetCore.Routing.Matching;
using WebApi.Gateway.Policies;
using WebApi.Gateway.Configuration;
using WebApi.Gateway.Security;
using WebApi.Gateway.Storage;
using WebApi.Gateway.Workers;
using WebApi.Infrastructure.Routing;
using WebApi.Infrastructure.Runtime;
using Yarp.ReverseProxy.Configuration;
namespace WebApi.Gateway;
public static class GatewayApp
{
    public static WebApplication Build(string[] args,Action<WebApplicationBuilder>? configure=null)
    {
        var b=WebApplication.CreateBuilder(args);configure?.Invoke(b);b.Services.AddTrustedProxyBoundary(b.Configuration);var settings=GatewaySettings.Read(b.Configuration);b.Services.AddConfiguredGatewaySecurity(b.Configuration,settings);b.Services.AddSingleton(settings);b.Services.AddSingleton<JwtTokenVerifier>();b.Services.AddSingleton<AdmissionGate>();b.Services.AddSingleton<TrafficAdmissionStore>();b.Services.AddSingleton<TrafficProcessOwner>();b.Services.AddHostedService<TrafficLifecycle>();b.Services.AddSingleton<RuntimeGenerationStore>();b.Services.AddSingleton<VerifiedLkgVersion>();b.Services.AddSingleton<LkgStore>();b.Services.AddSingleton<SnapshotActivation>();b.Services.AddSingleton<NodeClient>();b.Services.AddSingleton<ConfigWatcher>();b.Services.AddSingleton<EnterpriseProxyConfigProvider>();b.Services.AddSingleton<IProxyConfigProvider>(sp=>sp.GetRequiredService<EnterpriseProxyConfigProvider>());b.Services.AddSingleton<IConfigChangeListener>(sp=>sp.GetRequiredService<EnterpriseProxyConfigProvider>());
        b.Services.AddSingleton(CredentialUsageOptions.Read(b.Configuration));b.Services.TryAddSingleton<TimeProvider>(TimeProvider.System);b.Services.AddSingleton<CredentialUsageAccumulator>();b.Services.AddSingleton<UsageJournal>();b.Services.AddSingleton<UsageBatchSealer>();b.Services.AddSingleton<UsageNodeTransport>();b.Services.AddSingleton<CredentialUsageReporter>();b.Services.AddHostedService(sp=>sp.GetRequiredService<CredentialUsageReporter>());b.Services.TryAddSingleton<ICredentialUsageRecorder>(sp=>sp.GetRequiredService<CredentialUsageAccumulator>());
        b.Services.AddSingleton<GatewayRequestActivity>();
        b.Services.AddSingleton(new UpstreamAddressPolicy(UpstreamAddressPolicy.ReadAllowedOrigins(b.Configuration)));b.Services.AddSingleton(new RedisSnapshotStore(b.Configuration["Redis:Connection"]??"redis:6379,abortConnect=false,connectTimeout=1000,asyncTimeout=1000",b.Configuration["Redis:Prefix"]??"webapi:runtime"));
        b.Services.AddSingleton(GatewayCacheSettings.Read(b.Configuration));b.Services.AddSingleton(GatewayBodyTransformSettings.Read(b.Configuration));b.Services.AddSingleton(sp=>new BodyTransformBudget(sp.GetRequiredService<GatewayBodyTransformSettings>().MaxConcurrentBodyTransforms));b.Services.AddSingleton<CacheKeyBuilder>();b.Services.TryAddSingleton<IResponseCacheStore,RedisResponseCacheStore>();
        b.Services.AddSingleton(TrafficPolicySettings.Read(b.Configuration));b.Services.TryAddSingleton<IRateLimitStore,RedisTokenBucketStore>();b.Services.AddSingleton<CircuitStateRegistry>();b.Services.AddSingleton<ForwardAttemptRegistry>();b.Services.AddSingleton<WeightedDestinationSelector>();b.Services.AddSingleton<GatewayForwardingAdapter>();b.Services.AddSingleton<RetryCoordinator>();
        b.Services.AddGatewayTelemetry(b.Configuration,settings);b.Services.AddRequestTimeouts();b.Services.AddSingleton<MatcherPolicy,CorsPreflightMatcherPolicy>();b.Services.AddReverseProxy().AddTransforms<PolicyRequestTransformProvider>().AddTransforms<PolicyResponseTransformProvider>().ConfigureHttpClient((_,handler)=>{handler.AllowAutoRedirect=false;handler.UseCookies=false;});b.Services.AddHostedService<LkgRestoreWorker>();b.Services.AddHostedService(sp=>sp.GetRequiredService<ConfigWatcher>());b.Services.AddHostedService<HeartbeatWorker>();b.Services.AddSingleton<NodeMaintenanceWorker>();b.Services.AddHostedService(sp=>sp.GetRequiredService<NodeMaintenanceWorker>());var app=b.Build();app.UseTrustedProxyBoundary();
        if(app.Services.GetService<IFormalRotationRequestProofSink>() is { } rotationProofs)
            app.UseMiddleware<FormalRotationRequestProofMiddleware>(rotationProofs);
        if(app.Services.GetRequiredService<TelemetrySettings>().Enabled) {
            var recorder=app.Services.GetRequiredService<GatewayTelemetryRecorder>();
            app.Services.GetRequiredService<CircuitStateRegistry>().Transitioned+=(_,policy,_,next)=>recorder.RecordPolicy(policy.SourcePolicyId!.Value,"circuit_breaker",next switch {WebApi.Domain.Policies.CircuitStatus.Open=>"Opened",WebApi.Domain.Policies.CircuitStatus.HalfOpen=>"HalfOpened",_=>"Closed"});
            app.UseMiddleware<RequestTelemetryMiddleware>();
        }
        var activity = app.Services.GetRequiredService<GatewayRequestActivity>();
        app.Use(async (ctx, next) =>
        {
            if (RequestTelemetryMiddleware.IsHealth(ctx.Request.Path)) { await next(); return; }
            activity.Begin();
            try { await next(); }
            finally { activity.End(); }
        });
        app.Use(async(ctx,next)=>{if(RequestTelemetryMiddleware.IsHealth(ctx.Request.Path)) {await next();return;}using var ticket=await ctx.RequestServices.GetRequiredService<AdmissionGate>().EnterAsync(ctx.RequestAborted);ctx.Items[AdmissionGate.Item]=ticket;if(!ctx.RequestServices.GetRequiredService<TrafficAdmissionStore>().CanServe || ctx.RequestServices.GetRequiredService<RuntimeGenerationStore>().Current is null) {ctx.Response.StatusCode=503;await ctx.Response.WriteAsJsonAsync(new {code="gateway_not_ready"});return;}await next();});
        app.UseRouting();app.UseRequestTimeouts();app.MapGet("/health/live",()=>Results.Ok(new {status="live"})).WithOrder(int.MinValue);app.MapGet("/health/ready",(RuntimeGenerationStore store,TrafficAdmissionStore traffic,HttpContext context)=>traffic.CanServe && store.Current is { } current&&GovernanceReadiness.CanUse(current,context.RequestServices.GetService<IGovernanceAdmissionStateProvider>())?Results.Ok(new {status="ready",configVersion=current.Envelope.ConfigVersion,deploymentSequence=current.Envelope.DeploymentSequence}):Results.Json(new {status="not_ready"},statusCode:503)).WithOrder(int.MinValue);
        app.MapReverseProxy(proxy=>{proxy.UseMiddleware<GatewayPlatformHeadersMiddleware>();proxy.UseMiddleware<RoutingGenerationMiddleware>();proxy.UseMiddleware<IpFilterPolicyMiddleware>();proxy.UseMiddleware<CorsPolicyMiddleware>();proxy.UseMiddleware<ApiKeyMiddleware>();proxy.UseMiddleware<TransformPolicyMiddleware>();proxy.UseMiddleware<TrafficPolicyMiddleware>();proxy.UseMiddleware<JsonBodyRequestMiddleware>();proxy.UseMiddleware<CacheResponseMiddleware>();proxy.UseMiddleware<CircuitPolicyMiddleware>();proxy.UseMiddleware<RetryForwardingMiddleware>();proxy.UseMiddleware<WeightedDestinationMiddleware>();proxy.UseLoadBalancing();proxy.UsePassiveHealthChecks();});return app;
    }
}
