using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Common;
using WebApi.Contracts.Gateway;
using WebApi.Contracts.Security;
using WebApi.Infrastructure.CredentialSecurity;
using WebApi.Infrastructure.Governance;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Releases;
using WebApi.Infrastructure.Runtime;
using WebApi.Infrastructure.Security;
namespace WebApi.Infrastructure.Gateway;
public sealed class GatewayReadService(WebApiDbContext db,AuthorizationService auth,ScopeResolver scopes,HistoricalSnapshotService history,AuditedCommandExecutor commands)
{
    private async Task<EnvironmentRecord> RequireReadAsync(Guid env,string code,ActorContext actor,CancellationToken ct)
    {
        var environment=await db.Set<EnvironmentRecord>().AsNoTracking().SingleOrDefaultAsync(e=>e.Id==env,ct)??throw ScopeResolver.Missing();
        var scope=(await scopes.ProjectAsync(environment.ProjectId,ct)) with {EnvironmentId=env};
        if(!await auth.CanAsync(actor,code,new("environment",env,scope),ct))throw ScopeResolver.Missing();return environment;
    }
    private async Task RequireReadScopeAsync(Guid env,string code,ActorContext actor,CancellationToken ct)
    {
        var scope=await (from e in db.Set<EnvironmentRecord>().AsNoTracking() join p in db.Set<Project>().AsNoTracking() on e.ProjectId equals p.Id
            where e.Id==env select new ScopeRef(p.OrganizationId,p.Id,e.Id)).SingleOrDefaultAsync(ct)??throw ScopeResolver.Missing();
        if(!await auth.CanAsync(actor,code,new("environment",env,scope),ct))throw ScopeResolver.Missing();
    }
    private static string Tag(GatewayNode n)=>$"\"{n.InstanceId}:{n.Enabled}\"";
    private static GatewayNodeDto Dto(GatewayNode n,EnvironmentRecord env)=>Dto(n,env.DesiredConfigVersion,env.DeploymentSequence,env.ExpectedGatewayVersion);
    private static GatewayNodeDto Dto(GatewayNode n,long? desiredVersion,long deploymentSequence,string? expectedGatewayVersion)
    {
        var traffic = NodeTrafficState.Read(n);
        return new GatewayNodeDto(n.Id,n.EnvironmentId,n.NodeName,n.InstanceId,n.AppVersion,n.Enabled,n.Status,n.LastHeartbeatAt is null||n.LastHeartbeatAt<DateTimeOffset.UtcNow.AddSeconds(-120),n.CurrentConfigVersion,n.CurrentDeploymentSequence,n.TargetConfigVersion,n.LastHeartbeatAt,Tag(n),desiredVersion,deploymentSequence,SnapshotSchemaCapabilities.Read(n),NodeDiagnosticReport.Read(n), traffic.Isolated, traffic.Confirmed(n), traffic.Tag(n), traffic.RetiringInstances?.Length ?? 0,expectedGatewayVersion);
    }
    public async Task<PageResult<GatewayNodeDto>> NodesAsync(Guid env,ActorContext actor,int page=1,int size=50,CancellationToken ct=default)
    {
        await RequireReadScopeAsync(env,"gateway.read",actor,ct);page=Math.Clamp(page,1,1000000);size=Math.Clamp(size,1,100);
        var query=db.Set<GatewayNode>().AsNoTracking().Where(n=>n.EnvironmentId==env);var total=await query.CountAsync(ct);
        var selected=query.OrderBy(n=>n.NodeName).ThenBy(n=>n.Id).Skip((page-1)*size).Take(size);
        var nodes=await (from n in selected join e in db.Set<EnvironmentRecord>().AsNoTracking() on n.EnvironmentId equals e.Id
            select new {Node=n,e.DesiredConfigVersion,e.DeploymentSequence,e.ExpectedGatewayVersion}).OrderBy(x=>x.Node.NodeName).ThenBy(x=>x.Node.Id).ToArrayAsync(ct);
        return new(nodes.Select(x=>Dto(x.Node,x.DesiredConfigVersion,x.DeploymentSequence,x.ExpectedGatewayVersion)).ToArray(),total,page,size);
    }
    public async Task<GatewayNodeDto> NodeAsync(Guid id,ActorContext actor,CancellationToken ct=default)
    {var n=await db.Set<GatewayNode>().AsNoTracking().SingleOrDefaultAsync(n=>n.Id==id,ct)??throw ScopeResolver.Missing();return Dto(n,await RequireReadAsync(n.EnvironmentId,"gateway.read",actor,ct));}
    public async Task<PageResult<GatewayEventDto>> EventsAsync(Guid id,ActorContext actor,int page=1,int size=50,CancellationToken ct=default)
    {
        var environment=await db.Set<GatewayNode>().AsNoTracking().Where(n=>n.Id==id).Select(n=>(Guid?)n.EnvironmentId).SingleOrDefaultAsync(ct)??throw ScopeResolver.Missing();
        await RequireReadScopeAsync(environment,"gateway.read",actor,ct);page=Math.Clamp(page,1,1000000);size=Math.Clamp(size,1,100);
        var capped=db.Set<GatewayNodeEvent>().AsNoTracking().Where(e=>e.GatewayNodeId==id).OrderByDescending(e=>e.Id).Take(10000);
        var total=await capped.CountAsync(ct);
        var events=await capped.OrderByDescending(e=>e.Id).Skip((page-1)*size).Take(size).Select(e=>new GatewayEventDto(e.Id,e.EventType,e.Message,e.Detail,e.CreatedAt)).ToArrayAsync(ct);
        return new(events,total,page,size);
    }
    public async Task<ManagementSnapshot> SnapshotAsync(Guid env,long version,ActorContext actor,CancellationToken ct=default)
    {
        await RequireReadAsync(env,"gateway.config.read",actor,ct);
        return await ReadManagementSnapshotAsync(env,version,ct);
    }
    public async Task<CurrentManagementSnapshot> CurrentSnapshotAsync(Guid env,ActorContext actor,CancellationToken ct=default)
    {
        var environment=await RequireReadAsync(env,"gateway.config.read",actor,ct);
        var snapshot=environment.DesiredConfigVersion is long version?await ReadManagementSnapshotAsync(env,version,ct):null;
        return new(environment.DeploymentSequence,snapshot);
    }
    private async Task<ManagementSnapshot> ReadManagementSnapshotAsync(Guid env,long version,CancellationToken ct)
    {
        return ToManagement((await history.ReadAsync(env,version,ct)).Snapshot);
    }
    internal static ManagementSnapshot ToManagement(WebApi.Contracts.Runtime.RuntimeSnapshot s)
    {
        var applications=s.Applications.Select(a=>new ManagementApplication(a.Id,a.Status,a.Credentials
            .Select(k=>new ManagementCredential(k.Id,k.AccessKey,k.Status,k.ValidFrom,k.ExpiresAt)).ToArray(),a.Permissions)).ToArray();
        return new(s.SchemaVersion,s.EnvironmentId,s.ConfigVersion,s.GeneratedAt,s.Routes,s.Clusters,s.Policies,applications);
    }
    public async Task<PageResult<SnapshotInfo>> SnapshotsAsync(Guid env,ActorContext actor,int page=1,int size=50,CancellationToken ct=default)
    {
        await RequireReadScopeAsync(env,"gateway.config.read",actor,ct);page=Math.Clamp(page,1,1000000);size=Math.Clamp(size,1,100);
        var archived = from v in db.Set<GatewayConfigVersion>().AsNoTracking()
            where v.EnvironmentId == env
            join snapshot in db.Set<GatewayConfigSnapshot>().AsNoTracking() on v.Id equals snapshot.ConfigVersionId into artifacts
            from artifact in artifacts.DefaultIfEmpty()
            select new {v.VersionNo, v.Status, v.SnapshotHash, SizeBytes=(long?)artifact.SizeBytes, v.CreatedAt, BuildId=(Guid?)null};
        var pending = db.Set<ReleaseRecord>().AsNoTracking().Where(r => r.EnvironmentId == env && r.SnapshotBuildVersion != null
            && (r.DeploymentSequence == null || r.DeploymentSequence == 0) && (r.Status == "Building" || r.Status == "Failed"))
            .Select(r => new {VersionNo=r.SnapshotBuildVersion!.Value, r.Status, SnapshotHash=(string?)null,
                SizeBytes=(long?)null, r.CreatedAt, BuildId=(Guid?)r.Id});
        var directory = archived.Concat(pending);
        var total = await directory.CountAsync(ct);
        var rows = await directory.OrderByDescending(v => v.VersionNo).Skip((page-1)*size).Take(size).ToArrayAsync(ct);
        if(rows.Length==0)return new([],total,page,size);
        var versions=rows.Select(v=>v.VersionNo).ToArray();
        var latest=await db.Set<ReleaseRecord>().AsNoTracking().Where(r=>r.EnvironmentId==env&&versions.Contains(r.ToConfigVersion)&&r.DeploymentSequence>0
            &&!db.Set<ReleaseRecord>().Any(other=>other.EnvironmentId==env&&other.ToConfigVersion==r.ToConfigVersion&&other.DeploymentSequence>r.DeploymentSequence))
            .Select(r=>new {r.Id,r.ToConfigVersion,r.DeploymentSequence,r.Status}).ToDictionaryAsync(r=>r.ToConfigVersion,ct);
        var result=rows.Select(v=>{
            if(v.BuildId is not null) return new SnapshotInfo(v.VersionNo,null,null,v.CreatedAt,v.Status,v.BuildId,null,v.Status);
            latest.TryGetValue(v.VersionNo,out var release);
            return new SnapshotInfo(v.VersionNo,v.SnapshotHash,v.SizeBytes??throw new InvalidOperationException("Snapshot artifact is missing"),
                v.CreatedAt,v.Status,release?.Id,release?.DeploymentSequence,release?.Status);
        }).ToArray();
        return new(result,total,page,size);
    }
    public async Task<GatewayNodeDto> SetTrafficIsolationAsync(Guid id, bool isolated, string? etag, ActorContext actor, CancellationToken ct)
    {
        var original = await db.Set<GatewayNode>().AsNoTracking().SingleOrDefaultAsync(n => n.Id == id, ct) ?? throw ScopeResolver.Missing();
        var scope = await scopes.EnvironmentAsync(original.EnvironmentId, ct);
        var requested = await commands.ExecuteAsync(actor, scope, "gateway.traffic.isolation", async (_, token) =>
        {
            await auth.RequireAsync(actor, "gateway.operate", new("node", id, scope), token);
            await db.Database.ExecuteSqlInterpolatedAsync($"SELECT id FROM environments WHERE id={original.EnvironmentId} FOR UPDATE", token);
            var node = await db.Set<GatewayNode>().SingleAsync(n => n.Id == id, token);
            var state = NodeTrafficState.Read(node);
            if (state.Tag(node) != etag) throw new ApiException(412, "stale_revision", "节点实例或流量策略已更新，请刷新。");
            if (!node.Enabled) throw new ApiException(409, "node_identity_disabled", "请先恢复节点身份以接收流量策略。");
            if (state.Isolated != isolated)
            {
                state = state with { Isolated = isolated, Revision = checked(state.Revision + 1) };
                state.Write(node);
                db.Add(new GatewayNodeEvent {
                    GatewayNodeId = id, EventType = isolated ? "traffic.isolate" : "traffic.restore",
                    Message = isolated ? "请求摘除节点流量" : "请求恢复节点流量",
                    Detail = System.Text.Json.JsonSerializer.Serialize(new { instanceId = node.InstanceId, revision = state.Revision })
                });
            }
            return (node.InstanceId, state.Revision);
        }, ct);
        var latest = await NodeTrafficAdmission.WaitForConfirmationAsync(
            () => db.Set<GatewayNode>().AsNoTracking().SingleAsync(n => n.Id == id, ct),
            node =>
            {
                var state = NodeTrafficState.Read(node);
                return node.InstanceId == requested.InstanceId && state.Revision == requested.Revision && !state.Confirmed(node);
            }, ct);
        if (latest.InstanceId != requested.InstanceId || NodeTrafficState.Read(latest).Isolated != isolated)
            throw new ApiException(409, "node_traffic_changed", "节点实例或摘流状态已变化，请刷新。");
        var env = await db.Set<EnvironmentRecord>().AsNoTracking().SingleAsync(e => e.Id == latest.EnvironmentId, ct);
        return Dto(latest, env);
    }

    public async Task<GatewayNodeDto> SetEnabledAsync(Guid id,bool enabled,string? etag,ActorContext actor,CancellationToken ct=default)
    {
        var original=await db.Set<GatewayNode>().AsNoTracking().SingleOrDefaultAsync(n=>n.Id==id,ct)??throw ScopeResolver.Missing();var scope=await scopes.EnvironmentAsync(original.EnvironmentId,ct);
        return await commands.ExecuteAsync(actor,scope,"gateway.identity.enabled",async(_,token)=>
        {
            await auth.RequireAsync(actor,"gateway.operate",new("node",id,scope),token);
            await db.Database.ExecuteSqlInterpolatedAsync($"SELECT id FROM environments WHERE id={original.EnvironmentId} FOR UPDATE",token);
            var node=await db.Set<GatewayNode>().SingleAsync(n=>n.Id==id,token);
            if(Tag(node)!=etag) throw new ApiException(412,"stale_revision","节点实例或启用状态已变化。");
            if(node.Enabled!=enabled)
            {
                if(enabled&&await RuntimeEnvironmentAccess.RetiredNodeIds(db).AnyAsync(retired=>retired==id,token))
                    throw new ApiException(409,"gateway_archive_identity_retired","封存前的节点身份已退役，请使用新身份登记。");
                if(enabled&&!SnapshotSchemaCapabilities.SupportsGovernanceAtFloor(node,"2.4")&&
                    await GlobalCredentialPublicationGuard.RequiresGovernance24Async(db,node.EnvironmentId,token))
                    throw new ApiException(409,"gateway_security_capability_required","当前环境要求节点声明兼容的快照和安全协议能力。");
                if(!enabled) await GatewayOperationService.CancelAsync(db,node.Id,token);
                node.Enabled=enabled;
                db.Add(new GatewayNodeEvent{GatewayNodeId=node.Id,EventType=enabled?"usage.node.enabled":"usage.node.disabled",
                    Message=enabled?"节点采集来源启用":"节点采集来源停用",Detail=System.Text.Json.JsonSerializer.Serialize(new{instanceId=node.InstanceId})});
            }
            return Dto(node,await db.Set<EnvironmentRecord>().AsNoTracking().SingleAsync(e=>e.Id==node.EnvironmentId,token));
        },ct);
    }
}
