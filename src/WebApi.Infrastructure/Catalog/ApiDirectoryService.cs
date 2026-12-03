using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Catalog;
using WebApi.Contracts.Common;
using WebApi.Contracts.Security;
using WebApi.Infrastructure.Governance;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Releases;
using WebApi.Infrastructure.Security;
namespace WebApi.Infrastructure.Catalog;

public sealed class DirectoryFilter
{
    public bool? Directory {get;set;}
    public Guid? EnvironmentId {get;set;}
    public Guid? GroupId {get;set;}
    public string? Q {get;set;}
    public string? Method {get;set;}
    public string? Version {get;set;}
    public string? Health {get;set;}
    public string? Owner {get;set;}
    public string? Tag {get;set;}
    public string? Lifecycle {get;set;}
    public int? Page {get;set;}
    public int? PageSize {get;set;}
    public bool Advanced=>Directory==true||EnvironmentId.HasValue||GroupId.HasValue||Q!=null||Method!=null||Version!=null||Health!=null||Owner!=null||Tag!=null||Lifecycle!=null;
}

public sealed record ApiDirectoryRow(Guid Id,Guid OrganizationId,Guid ProjectId,Guid? GroupId,string Code,string Name,string? Description,
    string LifecycleStatus,Guid OwnerUserId,long WorkingRevision,string OwnerName,string[]? Methods,string[] Versions,string[]? Tags,string? Health,
    string[]? Paths,string? ReleaseState);
public sealed record DirectoryExport(Guid[] Ids);
internal sealed record OperationTag(Guid ApiId,string Tag);

public sealed class ApiDirectoryService(WebApiDbContext db,AuthorizationService auth,ScopeResolver scopes,ApiRuntimeOverview overview,HistoricalSnapshotService history)
{
    public async Task<IReadOnlyList<ApiDirectoryRow>> ExportAsync(Guid projectId,DirectoryFilter filter,DirectoryExport request,ActorContext actor,CancellationToken ct)
    {
        if(request.Ids is not {Length:>0 and <=1000}||request.Ids.Distinct().Count()!=request.Ids.Length)
            throw new ApiException(422,"invalid_export_selection","请选择 1 至 1000 个不同的 API。");
        var page=await ListAsync(projectId,filter,actor,ct,request.Ids);
        if(page.Items.Count!=request.Ids.Length)throw new ApiException(409,"directory_selection_changed","部分选择已不可用或不再符合筛选条件，请刷新目录。");
        return page.Items;
    }

    // Query only the operation-level tags in the version's selected contract. Other operations in the source bundle stay private.
    private IQueryable<OperationTag> OperationTags(Guid projectId)=>db.Database.SqlQuery<OperationTag>($$"""
        SELECT DISTINCT a.id AS "ApiId", tag.value #>> '{}' AS "Tag"
        FROM apis a JOIN api_versions v ON v.api_id=a.id
        CROSS JOIN LATERAL jsonb_path_query(v.openapi_document,
            'strict $.paths.*.keyvalue() ? (@.key == "get" || @.key == "post" || @.key == "put" || @.key == "patch" || @.key == "delete" || @.key == "head" || @.key == "options" || @.key == "trace").value.tags[*] ? (@.type() == "string")',
            '{}',true) tag(value)
        WHERE a.project_id={{projectId}}
        """);

    private async Task<HashSet<Guid>> UnderReviewAsync(EnvironmentRecord environment, Guid organizationId, Guid[] apiIds, CancellationToken ct)
    {
        var reviews = db.Set<ReleaseRecord>().AsNoTracking().Where(r => r.EnvironmentId == environment.Id &&
            r.Status == "WaitingApproval" && r.ApprovalPolicy != null && r.CandidateBytes != null);
        var items = db.Set<ReleaseItem>().Where(i => i.ResourceType == "version");
        var versions = db.Set<ApiVersion>();
        var matches = await (from release in reviews
            join item in items on release.Id equals item.ReleaseId
            join version in versions on item.ResourceId equals version.Id
            where apiIds.Contains(version.ApiId)
            select version.ApiId).Distinct().ToHashSetAsync(ct);
        if (matches.Count == apiIds.Length) return matches;

        // Old submissions may have no version index. A submitted draft version can also be deleted.
        // In both cases the frozen candidate retains its own API and environment identities.
        var unindexed = reviews.Where(r => !items.Any(i => i.ReleaseId == r.Id) ||
            items.Any(i => i.ReleaseId == r.Id && !versions.Any(v => v.Id == i.ResourceId)));
        var page = apiIds.ToHashSet();
        await foreach (var bytes in unindexed.Select(r => r.CandidateBytes!).AsAsyncEnumerable().WithCancellation(ct))
        {
            matches.UnionWith(CatalogService.FrozenApiIds(bytes, environment.Id, organizationId, environment.ProjectId).Where(page.Contains));
            if (matches.Count == apiIds.Length) break;
        }
        return matches;
    }

    private async Task<HashSet<Guid>?> PublishedApisAsync(EnvironmentRecord environment, ApiRuntimeState? runtime, CancellationToken ct)
    {
        if (runtime?.Snapshot is { } confirmed) return confirmed.Routes.Select(r => r.ApiId).ToHashSet();
        // Deployment sequence advances on rollback even when the selected configuration version decreases.
        var version = await db.Set<ReleaseRecord>().AsNoTracking().Where(r => r.EnvironmentId == environment.Id &&
            r.Status == "Succeeded" && r.DeploymentSequence > 0 && r.ToConfigVersion > 0)
            .OrderByDescending(r => r.DeploymentSequence).Select(r => (long?)r.ToConfigVersion).FirstOrDefaultAsync(ct);
        if (!version.HasValue) return environment.DeploymentSequence == 0 && environment.DesiredConfigVersion is null or 0 ? [] : null;
        try
        {
            var artifact = await history.ReadAsync(environment.Id, version.Value, ct);
            return artifact.Snapshot.Routes.Select(r => r.ApiId).ToHashSet();
        }
        catch (ApiException error) when (error.Status is 404 or 422) { return null; }
    }

    private static string? ReleaseState(Api api, IEnumerable<string> versionStates, HashSet<Guid> underReview, HashSet<Guid>? published)
    {
        if (api.LifecycleStatus is "Deprecated" or "Retired" || versionStates.Any() && versionStates.All(s => s == "Retired"))
            return "Deprecated";
        if (underReview.Contains(api.Id)) return "InReview";
        if (published is null) return null;
        if (published.Contains(api.Id)) return "Published";
        return api.LifecycleStatus == "Draft" || versionStates.Contains("Draft") ? "Draft" : null;
    }

    public async Task<PageResult<ApiDirectoryRow>> ListAsync(Guid projectId,DirectoryFilter filter,ActorContext actor,CancellationToken ct,Guid[]? selection=null)
    {
        var scope=await scopes.ProjectAsync(projectId,ct);
        var project=new ResourceRef("project",projectId,scope);
        if(!await auth.CanAsync(actor,"api.read",project,ct))throw ScopeResolver.Missing();
        var environment=filter.EnvironmentId is Guid env?await overview.EnvironmentAsync(projectId,env,actor,ct):null;
        var envScope=scope with{EnvironmentId=environment?.Id};
        Task<bool> CanEnv(string code)=>environment is null?Task.FromResult(false):auth.CanAsync(actor,code,new("environment",environment.Id,envScope),ct);
        var routeRead=await CanEnv("route.read");
        var releaseRead=await CanEnv("release.read");
        var healthRead=routeRead&&await CanEnv("metrics.read")&&await CanEnv("cluster.read");
        var tagRead=await auth.CanAsync(actor,"api.version.read",project,ct)||await auth.CanAsync(actor,"api.schema.read",project,ct);
        if((filter.Method!=null&&!routeRead)||(filter.Health!=null&&!healthRead)||(filter.Tag!=null&&!tagRead))throw ScopeResolver.Missing();
        var query=db.Set<Api>().AsNoTracking().Where(a=>a.ProjectId==projectId&&a.OrganizationId==scope.OrganizationId);
        if(selection is not null)query=query.Where(a=>selection.Contains(a.Id));
        if(filter.GroupId is Guid groupId)query=query.Where(a=>a.GroupId==groupId);
        var versions=db.Set<ApiVersion>().AsNoTracking();
        var routes=from r in db.Set<ApiRoute>().AsNoTracking() join v in versions on r.ApiVersionId equals v.Id
            where r.EnvironmentId==filter.EnvironmentId select new{v.ApiId,r.Methods,r.Path};
        var tags=OperationTags(projectId);
        if(!string.IsNullOrWhiteSpace(filter.Q)){
            var text=filter.Q.Trim().ToLower();
            query=query.Where(a=>a.Code.ToLower().Contains(text)||a.Name.ToLower().Contains(text)
                ||routeRead&&routes.Any(r=>r.ApiId==a.Id&&r.Path.ToLower().Contains(text)));
        }
        if(!string.IsNullOrWhiteSpace(filter.Method)){
            var method=filter.Method.Trim().ToUpperInvariant();query=query.Where(a=>routes.Any(r=>r.ApiId==a.Id&&r.Methods.Contains(method)));
        }
        if(!string.IsNullOrWhiteSpace(filter.Version)){
            var version=filter.Version.Trim().ToLower();query=query.Where(a=>versions.Any(v=>v.ApiId==a.Id&&v.Version.ToLower().Contains(version)));
        }
        if(!string.IsNullOrWhiteSpace(filter.Lifecycle))query=query.Where(a=>a.LifecycleStatus==filter.Lifecycle);
        if(!string.IsNullOrWhiteSpace(filter.Owner)){
            var owner=filter.Owner.Trim().ToLower();Guid.TryParse(owner,out var id);
            query=query.Where(a=>a.OwnerUserId==id||db.Set<UserRecord>().Any(u=>u.Id==a.OwnerUserId&&(u.DisplayName.ToLower().Contains(owner)||u.Username.ToLower().Contains(owner))));
        }
        if(!string.IsNullOrWhiteSpace(filter.Tag)){
            var tag=filter.Tag.Trim().ToLower();query=query.Where(a=>tags.Any(t=>t.ApiId==a.Id&&t.Tag.ToLower().Contains(tag)));
        }
        var runtime=healthRead?await overview.RuntimeAsync(environment!,true,ct):null;
        var healthByApi=runtime?.Snapshot?.Routes.GroupBy(r=>r.ApiId).ToDictionary(g=>g.Key,g=>ApiRuntimeState.Aggregate(g.Select(r=>runtime.Health.GetValueOrDefault(r.ClusterId,"Unknown"))))??[];
        var fallback=runtime?.Snapshot is null?"Unknown":"NotRunning";
        if(filter.Health is { } health){
            if(health is not ("Unknown" or "Disabled" or "Healthy" or "Unhealthy" or "NotRunning"))throw new ApiException(422,"invalid_health_filter","健康状态筛选值无效。");
            var include=health!=fallback;
            var ids=healthByApi.Where(p=>include?p.Value==health:p.Value!=health).Select(p=>p.Key).ToArray();
            query=include?query.Where(a=>ids.Contains(a.Id)):query.Where(a=>!ids.Contains(a.Id));
        }
        var page=selection is null?Math.Clamp(filter.Page??1,1,1000000):1;var size=selection?.Length??Math.Clamp(filter.PageSize??50,1,100);
        var total=await query.CountAsync(ct);
        var rows=await (from a in query join u in db.Set<UserRecord>() on a.OwnerUserId equals u.Id
            orderby a.Code,a.Id select new{Api=a,Owner=u.DisplayName}).Skip((page-1)*size).Take(size).ToArrayAsync(ct);
        var keys=rows.Select(r=>r.Api.Id).ToArray();
        var versionRows=await versions.Where(v=>keys.Contains(v.ApiId)).OrderByDescending(v=>v.CreatedAt).ThenBy(v=>v.Id).Select(v=>new {v.ApiId,v.Version,v.Status}).ToArrayAsync(ct);
        var routeRows=routeRead?await routes.Where(r=>keys.Contains(r.ApiId)).ToArrayAsync(ct):[];
        var tagRows=tagRead?await tags.Where(t=>keys.Contains(t.ApiId)).ToArrayAsync(ct):[];
        var underReview=releaseRead&&keys.Length>0?await UnderReviewAsync(environment!,scope.OrganizationId,keys,ct):[];
        var published=releaseRead&&keys.Length>0?await PublishedApisAsync(environment!,runtime,ct):null;
        if(!await auth.CanAsync(actor,"api.read",project,ct)||environment!=null&&!await CanEnv("api.read")||
            routeRead&&!await CanEnv("route.read")||releaseRead&&!await CanEnv("release.read")||healthRead&&(!await CanEnv("metrics.read")||!await CanEnv("cluster.read"))||
            tagRead&&!await auth.CanAsync(actor,"api.version.read",project,ct)&&!await auth.CanAsync(actor,"api.schema.read",project,ct))throw ScopeResolver.Missing();
        var versionList=versionRows.ToLookup(v=>v.ApiId);var routeList=routeRows.ToLookup(r=>r.ApiId);var tagList=tagRows.ToLookup(t=>t.ApiId,t=>t.Tag);
        return new(rows.Select(row=>{
            var a=row.Api;var apiVersions=versionList[a.Id];
            return new ApiDirectoryRow(a.Id,a.OrganizationId,a.ProjectId,a.GroupId,a.Code,a.Name,a.Description,a.LifecycleStatus,a.OwnerUserId,a.VersionNo,row.Owner,
                routeRead?routeList[a.Id].SelectMany(r=>r.Methods).Distinct().Order().ToArray():null,apiVersions.Select(v=>v.Version).ToArray(),
                tagRead?tagList[a.Id].Distinct().Order().ToArray():null,healthRead?healthByApi.GetValueOrDefault(a.Id,fallback):null,
                routeRead?routeList[a.Id].Select(r=>r.Path).Distinct().Order(StringComparer.Ordinal).ToArray():null,
                releaseRead?ReleaseState(a,apiVersions.Select(v=>v.Status),underReview,published):null);
        }).ToArray(),total,page,size);
    }
}
