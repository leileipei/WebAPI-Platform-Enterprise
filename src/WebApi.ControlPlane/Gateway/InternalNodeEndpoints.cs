using WebApi.Contracts.Common;
using WebApi.Contracts.Gateway;
using WebApi.Contracts.Security;
using WebApi.ControlPlane.Security;
using WebApi.Infrastructure.CredentialSecurity;
using WebApi.Infrastructure.Gateway;
namespace WebApi.ControlPlane.Gateway;
public static class InternalNodeEndpoints
{
    private static string Secret(HttpContext ctx)
    {var value=ctx.Request.Headers.Authorization.ToString();if(!value.StartsWith("Bearer ",StringComparison.Ordinal)||value.Length>1031) throw NodeIdentityService.Denied();return value[7..];}
    public static void MapInternalNodes(this WebApplication app)
    {
        var g=app.MapGroup("/internal/v1/nodes").AllowAnonymous().AddEndpointFilter<RequestValidationFilter>();
        g.MapPost("/register",async(RegisterNodeRequest request,HttpContext ctx,NodeRegistry nodes,CancellationToken ct)=>Results.Ok(await nodes.RegisterAsync(request,Secret(ctx),ct)));
        g.MapPost("/{id:guid}/heartbeat",async(Guid id,NodeHeartbeat request,HttpContext ctx,NodeIdentityService identities,NodeRegistry nodes,CancellationToken ct)=>{var identity=await identities.AuthenticateAsync(id,Secret(ctx),ct);if(await nodes.HeartbeatAsync(identity,request,ct)) ctx.Response.Headers["X-WebApi-Pending-Operation"]="1";if(nodes.TrafficUpdateRequired) ctx.Response.Headers["X-WebApi-Traffic-Update"]="1";return Results.NoContent();});
        g.MapGet("/{id:guid}/traffic-admission", async (Guid id, Guid instanceId, HttpContext ctx, NodeIdentityService identities, NodeTrafficAdmission admission, CancellationToken ct) =>
        {
            ctx.Response.Headers.CacheControl = "no-store";
            var identity = await identities.AuthenticateAsync(id, Secret(ctx), ct);
            return Results.Ok(await admission.ReadAsync(identity, instanceId, ct));
        });
        g.MapPost("/{id:guid}/traffic-admission/stopped", async (Guid id, TrafficInstanceStopped request, HttpContext ctx, NodeIdentityService identities, NodeTrafficAdmission admission, CancellationToken ct) =>
        {
            var identity = await identities.AuthenticateAsync(id, Secret(ctx), ct);
            await admission.RecordStoppedAsync(identity, request, ct);
            return Results.NoContent();
        });
        g.MapPost("/{id:guid}/traffic-admission/ack", async (Guid id, TrafficAdmissionAck request, HttpContext ctx, NodeIdentityService identities, NodeTrafficAdmission admission, CancellationToken ct) =>
        {
            var identity = await identities.AuthenticateAsync(id, Secret(ctx), ct);
            await admission.ConfirmAsync(identity, request, ct);
            return Results.NoContent();
        });
        g.MapGet("/{id:guid}/desired",async(Guid id,Guid? instanceId,HttpContext ctx,NodeIdentityService identities,NodeRegistry nodes,CancellationToken ct)=>{var identity=await identities.AuthenticateAsync(id,Secret(ctx),ct);ctx.Response.Headers.CacheControl="no-store";var desired=await nodes.DesiredAsync(identity,ct,instanceId);return desired is null?Results.NoContent():Results.Ok(desired);});
        g.MapPost("/{id:guid}/ack",async(Guid id,NodeAck request,HttpContext ctx,NodeIdentityService identities,AckService acks,CancellationToken ct)=>{var identity=await identities.AuthenticateAsync(id,Secret(ctx),ct);return Results.Ok(await acks.RecordAsync(id,request,identity,ct));});
        g.MapPost("/{id:guid}/operations/claim",async(Guid id,NodeOperationClaim request,HttpContext ctx,NodeIdentityService identities,GatewayOperationService operations,CancellationToken ct)=>
        {
            var identity=await identities.AuthenticateAsync(id,Secret(ctx),ct);
            var operation=await operations.ClaimAsync(identity,request.InstanceId,ct);
            return operation==null?Results.NoContent():Results.Ok(operation);
        });
        g.MapPost("/{id:guid}/operations/{operation:guid}/complete",async(Guid id,Guid operation,NodeOperationResult request,HttpContext ctx,NodeIdentityService identities,GatewayOperationService operations,CancellationToken ct)=>
        {
            var identity=await identities.AuthenticateAsync(id,Secret(ctx),ct);
            await operations.CompleteAsync(identity,operation,request,ct);
            return Results.NoContent();
        });
        g.MapPost("/{id:guid}/security/material", async (Guid id, Guid instanceId, HttpContext ctx, NodeIdentityService identities, CancellationToken ct) =>
        {
            ctx.Response.Headers.CacheControl = "no-store";
            var identity = await identities.AuthenticateAsync(id, Secret(ctx), ct);
            var issuer = ctx.RequestServices.GetService<SecurityLeaseIssuer>() ?? throw SecurityLeaseIssuer.Unavailable();
            return Results.Ok(await issuer.IssueAsync(identity, instanceId, ct));
        });
        g.MapPost("/{id:guid}/security/current-proof", async (Guid id, CurrentSecurityProof proof, HttpContext ctx, NodeIdentityService identities, CancellationToken ct) =>
        {
            ctx.Response.Headers.CacheControl = "no-store";
            var identity = await identities.AuthenticateAsync(id, Secret(ctx), ct);
            var proofs = ctx.RequestServices.GetService<CurrentSecurityProofService>() ?? throw SecurityLeaseIssuer.Unavailable();
            await proofs.RecordAsync(id, proof, identity, ct);
            return Results.NoContent();
        });
        g.MapPost("/{id:guid}/security/ack", async (Guid id, SecurityAck request, HttpContext ctx, NodeIdentityService identities, CancellationToken ct) =>
        {
            ctx.Response.Headers.CacheControl = "no-store";
            var identity = await identities.AuthenticateAsync(id, Secret(ctx), ct);
            var acks = ctx.RequestServices.GetService<SecurityAckService>() ?? throw SecurityLeaseIssuer.Unavailable();
            return Results.Ok(await acks.RecordAsync(id, request, identity, ct));
        });
    }
}
