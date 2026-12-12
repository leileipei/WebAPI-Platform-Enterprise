using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Catalog;
using WebApi.Contracts.Common;
using WebApi.Contracts.Security;
using WebApi.Domain.Routing;
using WebApi.Infrastructure.Governance;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Releases;
using WebApi.Infrastructure.Routing;
using WebApi.Infrastructure.Security;

namespace WebApi.Infrastructure.Catalog;

public sealed record WizardReviewCheck(string Key,string State,string Detail);
public sealed record WizardReview(Guid VersionId,Guid EnvironmentId,long Revision,IReadOnlyList<WizardReviewCheck> Checks);

public sealed class WizardReviewService(WebApiDbContext db,ScopeResolver scopes,AuthorizationService auth,HistoricalSnapshotService history,
    ClusterHealthReadService health,RouteService routes,VersionContractSourceService sources,SchemaValidationService validation)
{
    public async Task<WizardReview> ReadAsync(Guid id,Guid environmentId,ActorContext actor,CancellationToken ct)
    {
        var scope=await scopes.EnvironmentAsync(environmentId,ct);
        var versionScope=await scopes.VersionAsync(id,ct);
        var environment=new ResourceRef("environment",environmentId,scope);
        var owner=new ResourceRef("version",id,versionScope);
        if(versionScope.ProjectId!=scope.ProjectId||versionScope.OrganizationId!=scope.OrganizationId||
            !await auth.CanAsync(actor,"api.read",environment,ct)||!await auth.CanAsync(actor,"api.version.read",owner,ct))throw ScopeResolver.Missing();
        var version=await db.Set<ApiVersion>().AsNoTracking().SingleAsync(v=>v.Id==id,ct);
        var canReadRoutes=await auth.CanAsync(actor,"route.read",environment,ct);
        var selected=canReadRoutes?await db.Set<ApiRoute>().AsNoTracking().Where(r=>r.EnvironmentId==environmentId&&r.ApiVersionId==id&&r.Enabled).ToArrayAsync(ct):[];
        async Task<WizardReviewCheck> Check(string key,bool allowed,Func<Task<WizardReviewCheck>> read){
            if(!allowed)return new(key,"Restricted","缺少检查此项所需的读取权限。");
            try{return await read();}catch(ApiException e){return new(key,e.Code.Contains("incomplete",StringComparison.Ordinal)||e.Status==404?"Unknown":"Failed",e.Message);}
        }
        var route=await Check("route",canReadRoutes,async()=>{
            if(selected.Length==0)return new("route","NotApplicable","当前版本没有启用的路由。");
            var ids=selected.Select(r=>r.Id).ToArray();var paths=selected.Select(r=>RouteNormalizer.Normalize(r.Path)).Distinct().ToArray();
            var other=await db.Set<RouteMethod>().AsNoTracking().Where(m=>m.EnvironmentId==environmentId&&!ids.Contains(m.RouteId)&&paths.Contains(m.NormalizedPath))
                .Select(m=>new{m.Method,m.NormalizedPath}).ToArrayAsync(ct);
            var keys=other.Select(m=>(m.Method,m.NormalizedPath)).ToHashSet();
            var baseline=await db.Set<EnvironmentRecord>().Where(e=>e.Id==environmentId).Select(e=>e.DesiredConfigVersion).SingleAsync(ct);
            if(baseline>0){var snapshot=(await history.ReadAsync(environmentId,baseline.Value,ct)).Snapshot;
                foreach(var r in snapshot.Routes.Where(r=>r.ApiId!=version.ApiId))foreach(var method in r.Methods)keys.Add((method,RouteNormalizer.Normalize(r.Path)));}
            foreach(var r in selected)foreach(var method in r.Methods)if(!keys.Add((method,RouteNormalizer.Normalize(r.Path))))return new("route","Failed",$"{method} {r.Path} 与同环境启用路由冲突。");
            return new("route","Passed",$"已核对 {selected.Length} 条启用路由及环境基线，没有同方法、同形路径冲突。");
        });
        var cluster=await Check("cluster",canReadRoutes&&await auth.CanAsync(actor,"cluster.read",environment,ct),async()=>{
            var ids=selected.Select(r=>r.ClusterId).Distinct().ToArray();if(ids.Length==0)return new("cluster","NotApplicable","当前版本没有引用后端集群的启用路由。");
            var clusters=await db.Set<UpstreamCluster>().AsNoTracking().Where(c=>ids.Contains(c.Id)&&c.EnvironmentId==environmentId&&c.ProjectId==scope.ProjectId).ToArrayAsync(ct);
            var destinations=(await db.Set<UpstreamDestination>().AsNoTracking().Where(d=>ids.Contains(d.ClusterId)).ToArrayAsync(ct)).ToLookup(d=>d.ClusterId);
            if(clusters.Length!=ids.Length||clusters.Any(c=>c.Status!="Active"||!destinations[c.Id].Any(d=>d.Enabled)))return new("cluster","Failed","引用的集群缺失、已停用或没有启用的目标。");
            var rows=clusters.Select(c=>new ClusterDto(c.Id,c.ProjectId,c.EnvironmentId,c.Name,c.LoadBalancingPolicy,c.HealthCheckEnabled,c.HealthCheckPath,c.HealthCheckIntervalSec,c.Status,c.Revision,destinations[c.Id].Select(ClusterService.Dto).ToArray())).ToArray();
            var observed=await health.ReadAsync(environmentId,rows,ct);
            if(observed.Any(c=>c.Destinations.Any(d=>d.Enabled&&(d.ActiveHealth=="Unhealthy"||d.PassiveHealth=="Unhealthy"))))return new("cluster","Failed","有启用的目标报告不健康。");
            if(observed.Any(c=>c.HealthyDestinationCount!=c.Destinations.Count(d=>d.Enabled)))return new("cluster","Unknown","健康采样不足，尚不能确认所有启用的目标健康。");
            return new("cluster","Passed",$"{rows.Length} 个集群的启用目标均已观测到健康状态。");
        });
        var policy=await Check("policy",canReadRoutes&&await auth.CanAsync(actor,"policy.read",environment,ct),async()=>{
            if(selected.Length==0)return new("policy","NotApplicable","当前版本没有启用路由需要校验策略。");
            foreach(var r in selected)await routes.EffectiveAsync(r.Id,ct);
            return new("policy","Passed",$"已校验 {selected.Length} 条路由的策略配置、绑定及组合限制。");
        });
        var schema=await Check("schema",await auth.CanAsync(actor,"api.schema.read",owner,ct),async()=>{
            var state=await sources.LoadAsync(version,ct);var definitions=await sources.DefinitionsAsync(id,ct);
            if(definitions.Count==0)return new("schema","NotApplicable","当前草稿没有已维护的参数或 Schema 定义。");
            await validation.ValidateGraphAsync(sources.BuildGraph(state,definitions,ct),ct);
            return new("schema","Passed",$"{definitions.Count} 个工作定义的 Schema 结构与引用已通过校验。");
        });
        return new(id,environmentId,version.Revision,[route,cluster,policy,schema]);
    }
}
