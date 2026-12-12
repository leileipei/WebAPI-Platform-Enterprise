using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Unicode;
using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Common;
using WebApi.Contracts.Catalog;
using WebApi.Contracts.Security;
using WebApi.Infrastructure.Governance;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Security;
using WebApi.Infrastructure.Releases;
namespace WebApi.Infrastructure.Catalog;
public sealed partial class CatalogService(WebApiDbContext db,AuthorizationService auth,ScopeResolver scopes,CollectionAuthorizationQuery visibility,AuditedCommandExecutor commands,VersionContractSourceService sources,SchemaValidationService validation,HistoricalSnapshotService history)
{
    public static ApiDto Dto(Api a)=>new(a.Id,a.OrganizationId,a.ProjectId,a.GroupId,a.Code,a.Name,a.Description,a.LifecycleStatus,a.OwnerUserId,a.VersionNo);
    public static VersionDto Dto(ApiVersion v)=>new(v.Id,v.ApiId,v.Version,v.Status,v.ChangeType,v.OpenapiDocument,v.OpenapiSource,v.SourceFormat,v.SchemaHash,v.CreatedBy,v.CreatedAt,v.SealedAt,v.Revision);
    private static GroupDto Dto(ApiGroup g)=>new(g.Id,g.ProjectId,g.Name,g.ParentId,g.SortOrder,g.Revision);
    public static string Hash(string value)=>Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    public async Task<ScopeRef> ReadAsync(Guid apiId,string permission,ActorContext actor,CancellationToken ct)
    {var scope=await scopes.ApiAsync(apiId,ct);if(!await auth.CanAsync(actor,permission,new("api",apiId,scope),ct)) throw ScopeResolver.Missing();return scope;}
    public async Task<PageResult<ApiDto>> ListAsync(Guid projectId,ActorContext actor,int page,int size,CancellationToken ct=default)
    {
        var scope=await scopes.ProjectAsync(projectId,ct);if(!await auth.CanAsync(actor,"api.read",new("project",projectId,scope),ct)) throw ScopeResolver.Missing();
        page=Math.Clamp(page,1,1000000);size=Math.Clamp(size,1,100);
        var query=db.Set<Api>().AsNoTracking().Where(x=>x.ProjectId==projectId);var total=await query.CountAsync(ct);
        var rows=await query.OrderBy(x=>x.Code).ThenBy(x=>x.Id).Skip((page-1)*size).Take(size).ToArrayAsync(ct);
        return new(rows.Select(Dto).ToArray(),total,page,size);
    }
    public async Task<ApiDetailDto> DetailAsync(Guid id,ActorContext actor,CancellationToken ct=default,Guid? environmentId=null)
    {
        var scope=await ReadAsync(id,"api.read",actor,ct);var api=await db.Set<Api>().AsNoTracking().SingleAsync(x=>x.Id==id,ct);
        var visible=new Dictionary<Guid,long?>();var envs=await db.Set<EnvironmentRecord>().AsNoTracking().Where(e=>e.ProjectId==scope.ProjectId).ToArrayAsync(ct);
        foreach(var e in envs) if(await auth.CanAsync(actor,"api.read",new("environment",e.Id,scope with {EnvironmentId=e.Id}),ct))
        {var nodes=await db.Set<GatewayNode>().AsNoTracking().Where(n=>n.EnvironmentId==e.Id&&n.Enabled).ToArrayAsync(ct);visible[e.Id]=nodes.Length>0&&nodes.All(n=>n.LastHeartbeatAt>DateTimeOffset.UtcNow.AddSeconds(-30))&&nodes.Select(n=>n.CurrentConfigVersion).Distinct().Count()==1?nodes[0].CurrentConfigVersion:null;}
        Task<bool> CanAtProject(string permission) => visibility.Scopes(actor, permission).AnyAsync(s =>
            s.OrganizationId == api.OrganizationId && s.ProjectId == api.ProjectId && s.EnvironmentId == null, ct);
        var canReadSchemas = await CanAtProject("api.schema.read");
        var canReadVersions = await CanAtProject("api.version.read");
        var versions = await WorkingVersionsAsync(id, canReadSchemas || canReadVersions, ct);
        var environments = visible.Keys.Where(key => environmentId == null || key == environmentId).ToArray();
        var pending = await PendingReleaseAsync(api, versions, environments, actor, ct);
        var owner = await db.Set<UserRecord>().AsNoTracking().Where(u => u.Id == api.OwnerUserId)
            .Select(u => u.DisplayName).SingleOrDefaultAsync(ct);
        string? releaseState = null;
        if (environmentId is Guid selected && visible.ContainsKey(selected))
        {
            var resource = new ResourceRef("environment", selected, scope with { EnvironmentId = selected });
            if (await auth.CanAsync(actor, "release.read", resource, ct))
            {
                var environment = envs.Single(e => e.Id == selected);
                var reader = new ApiReleaseStateReader(db, history);
                var reviews = await reader.UnderReviewAsync(environment, api.OrganizationId, [id], ct);
                var published = await reader.PublishedApisAsync(environment, null, ct);
                if (await auth.CanAsync(actor, "api.read", resource, ct) && await auth.CanAsync(actor, "release.read", resource, ct))
                    releaseState = ApiReleaseStateReader.ReleaseState(api, versions.Select(v => v.Status), reviews, published);
            }
        }
        return new(Dto(api),api.VersionNo,visible,pending,versions)
        {
            OwnerName = owner,
            ReleaseState = releaseState,
            CanReadSchemas = canReadSchemas,
            CanReadVersions = canReadVersions,
            CanWriteSchemas = await CanAtProject("api.schema.write"),
            CanWriteVersions = await CanAtProject("api.version.write")
        };
    }

    private Task<VersionDto[]> WorkingVersionsAsync(Guid id, bool includeContract, CancellationToken ct)
    {
        var versions = db.Set<ApiVersion>().AsNoTracking().Where(v => v.ApiId == id).OrderByDescending(v => v.CreatedAt);
        if (includeContract) return versions.Select(v => Dto(v)).ToArrayAsync(ct);
        return versions.Select(v => new VersionDto(v.Id, v.ApiId, v.Version, v.Status, v.ChangeType,
            null, null, v.SourceFormat, v.SchemaHash, v.CreatedBy, v.CreatedAt, v.SealedAt, v.Revision, null)).ToArrayAsync(ct);
    }

    public async Task<VersionDto[]> VersionsAsync(Guid id, ActorContext actor, CancellationToken ct)
    {
        var scope = await ReadAsync(id, "api.version.read", actor, ct);
        if (!await auth.CanAsync(actor, "api.read", new("api", id, scope), ct)) throw ScopeResolver.Missing();
        return await WorkingVersionsAsync(id, true, ct);
    }

    // Read only the identity fields from the two persisted candidate formats.
    private sealed record CandidateMembership(Guid? EnvironmentId, Guid? OrganizationId, Guid? ProjectId,
        Guid[]? VersionIds, FrozenMember?[]? Versions);
    private sealed record FrozenMember(ApiIdentity? Api, VersionIdentity? Version);
    private sealed record ApiIdentity(Guid Id);
    private sealed record VersionIdentity(Guid Id, Guid ApiId);

    private static CandidateMembership? ReadCandidateMembership(byte[] bytes)
    {
        if (!Utf8.IsValid(bytes)) return null;
        try { return JsonSerializer.Deserialize<CandidateMembership>(bytes, CanonicalJson.Options); }
        catch (JsonException) { return null; }
    }

    internal static IEnumerable<Guid> FrozenApiIds(byte[] bytes, Guid environmentId, Guid organizationId, Guid projectId)
    {
        var candidate = ReadCandidateMembership(bytes);
        if (candidate is null || candidate.EnvironmentId != environmentId || candidate.OrganizationId != organizationId ||
            candidate.ProjectId != projectId || candidate.Versions is null) yield break;
        foreach (var member in candidate.Versions)
            if (member?.Api is { } api && member.Version is { } version && version.Id != Guid.Empty && version.ApiId == api.Id)
                yield return api.Id;
    }

    private static bool CandidateIncludesApi(byte[] bytes, bool workingDraft, Guid environmentId, Api api, HashSet<Guid> versionIds) =>
        workingDraft ? ReadCandidateMembership(bytes)?.VersionIds?.Any(versionIds.Contains) == true :
            FrozenApiIds(bytes, environmentId, api.OrganizationId, api.ProjectId).Contains(api.Id);

    private async Task<Guid?> PendingReleaseAsync(Api api,VersionDto[] versions,Guid[] environments,ActorContext actor,CancellationToken ct)
    {
        var readable=visibility.Scopes(actor,"release.read");
        var releases=db.Set<ReleaseRecord>().AsNoTracking().Where(r=>environments.Contains(r.EnvironmentId)&&readable.Any(s=>s.EnvironmentId==r.EnvironmentId)&&
            (r.Status=="Draft"||r.Status=="WaitingApproval"||r.Status=="Ready"||r.Status=="Building"||r.Status=="Publishing"));
        return (await MatchingReleasesAsync(api,versions.Select(v=>v.Id).ToArray(),releases,1,ct)).FirstOrDefault()?.Id;
    }

    internal async Task<ApiRecentRelease[]> RecentReleasesAsync(Guid apiId,Guid environmentId,CancellationToken ct)
    {
        var api=await db.Set<Api>().AsNoTracking().SingleAsync(a=>a.Id==apiId,ct);
        var ids=await db.Set<ApiVersion>().Where(v=>v.ApiId==apiId).Select(v=>v.Id).ToArrayAsync(ct);
        return await MatchingReleasesAsync(api,ids,db.Set<ReleaseRecord>().AsNoTracking().Where(r=>r.EnvironmentId==environmentId),5,ct);
    }

    private async Task<ApiRecentRelease[]> MatchingReleasesAsync(Api api,Guid[] ids,IQueryable<ReleaseRecord> releases,int limit,CancellationToken ct)
    {
        var versions=ids.ToHashSet();
        var items=db.Set<ReleaseItem>().Where(i=>i.ResourceType=="version"&&ids.Contains(i.ResourceId));
        const int batchSize=16;
        (DateTimeOffset CreatedAt,Guid Id)? before=null;
        var result=new List<ApiRecentRelease>();
        while(true)
        {
            var page=releases;
            if(before is { } cursor)page=page.Where(r=>r.CreatedAt<cursor.CreatedAt||r.CreatedAt==cursor.CreatedAt&&r.Id.CompareTo(cursor.Id)<0);
            var rows=page.Where(r=>r.CandidateBytes!=null||items.Any(i=>i.ReleaseId==r.Id))
                .OrderByDescending(r=>r.CreatedAt).ThenByDescending(r=>r.Id).Take(batchSize)
                .Select(r=>new{r.Id,r.ReleaseNo,r.Status,r.ReleaseType,r.CreatedAt,r.EnvironmentId,
                    Indexed=items.Any(i=>i.ReleaseId==r.Id),Candidate=items.Any(i=>i.ReleaseId==r.Id)?null:r.CandidateBytes,
                    WorkingDraft=r.ReleaseType=="publish"&&r.Status=="Draft"&&r.ApprovalPolicy==null});
            var count=0;
            await foreach(var row in rows.AsAsyncEnumerable().WithCancellation(ct)){
                if(row.Indexed||row.Candidate!=null&&CandidateIncludesApi(row.Candidate,row.WorkingDraft,row.EnvironmentId,api,versions)){
                    result.Add(new(row.Id,row.ReleaseNo,row.Status,row.ReleaseType,row.CreatedAt));
                    if(result.Count==limit)return result.ToArray();
                }
                before=(row.CreatedAt,row.Id);count++;
            }
            if(count<batchSize)return result.ToArray();
        }
    }
    private async Task ValidateApiAsync(SaveApiRequest request,ScopeRef scope,Guid owner,CancellationToken ct)
    {
        GovernanceService.Validate(request.Code,request.Name);if(request.LifecycleStatus is not ("Draft" or "Active" or "Deprecated" or "Retired")||request.Description?.Length>10000) throw new ApiException(422,"invalid_api","API生命周期或描述不合法。");
        if(request.GroupId is Guid group&&!await db.Set<ApiGroup>().AnyAsync(g=>g.Id==group&&g.ProjectId==scope.ProjectId,ct)) throw new ApiException(422,"foreign_group","API分组不属于项目。");
        if(!await db.Set<UserRecord>().AnyAsync(u=>u.Id==owner&&u.Status=="Active",ct)||!await db.Set<UserProjectScope>().AnyAsync(s=>s.UserId==owner&&s.OrganizationId==scope.OrganizationId&&(s.ProjectId==null||s.ProjectId==scope.ProjectId),ct)) throw new ApiException(422,"invalid_owner","Owner必须具有项目数据范围。");
    }
    public async Task<CommandResult<ApiDto>> CreateAsync(Guid projectId,SaveApiRequest request,ActorContext actor,CancellationToken ct=default)
    {var scope=await scopes.ProjectAsync(projectId,ct);return await commands.ExecuteAsync(actor,scope,"api.create",async(_,token)=>{
        await auth.RequireAsync(actor,"api.create",new("project",projectId,scope),token);var owner=request.OwnerUserId??actor.UserId;await ValidateApiAsync(request,scope,owner,token);
        var api=new Api {OrganizationId=scope.OrganizationId,ProjectId=projectId,Code=request.Code,Name=request.Name,Description=request.Description,GroupId=request.GroupId,OwnerUserId=owner,LifecycleStatus=request.LifecycleStatus};db.Add(api);return new CommandResult<ApiDto>(Dto(api),RevisionTag.Format(api.VersionNo));},ct);}
    public async Task<CommandResult<ApiDto>> SaveAsync(Guid id,SaveApiRequest request,string? tag,ActorContext actor,CancellationToken ct=default)
    {var scope=await scopes.ApiAsync(id,ct);return await commands.ExecuteAsync(actor,scope,"api.edit",async(_,token)=>{
        await auth.RequireAsync(actor,"api.edit",new("api",id,scope),token);var api=await db.Set<Api>().SingleAsync(x=>x.Id==id,token);RevisionTag.Require(tag,api.VersionNo);var owner=request.OwnerUserId??api.OwnerUserId;await ValidateApiAsync(request,scope,owner,token);
        api.Code=request.Code;api.Name=request.Name;api.Description=request.Description;api.GroupId=request.GroupId;api.OwnerUserId=owner;api.LifecycleStatus=request.LifecycleStatus;api.VersionNo++;api.UpdatedAt=DateTimeOffset.UtcNow;return new CommandResult<ApiDto>(Dto(api),RevisionTag.Format(api.VersionNo));},ct);}
    public async Task DeleteAsync(Guid id,string? tag,ActorContext actor,CancellationToken ct=default)
    {var scope=await scopes.ApiAsync(id,ct);await commands.ExecuteAsync(actor,scope,"api.delete",async(_,token)=>{await auth.RequireAsync(actor,"api.edit",new("api",id,scope),token);var api=await db.Set<Api>().SingleAsync(x=>x.Id==id,token);RevisionTag.Require(tag,api.VersionNo);if(await db.Set<ApiVersion>().AnyAsync(v=>v.ApiId==id,token)||await db.Set<ApplicationApiPermission>().AnyAsync(p=>p.ApiId==id,token)) throw new ApiException(409,"api_in_use","API已有版本或授权，请使用生命周期停用。");db.Remove(api);return true;},ct);}
    public static void ValidateVersion(CreateVersionRequest request)
    {
        if(string.IsNullOrWhiteSpace(request.Version)||request.Version.Length>32||request.ChangeType is not ("compatible" or "breaking" or "unknown")) throw new ApiException(422,"invalid_version","版本号或变更类型不合法。");
        if(request.SourceFormat is not (null or "json" or "yaml")) throw new ApiException(422,"unsupported_format","来源格式必须为JSON或YAML。");JsonFields.Validate(request.OpenapiDocument);
    }
    private async Task<CommandResult<VersionDto>> VersionWriteResultAsync(ApiVersion version, string? dialect, ScopeRef scope, ActorContext actor, CancellationToken ct)
    {
        var result = Dto(version) with { Dialect = dialect };
        if (!await sources.CanReadAsync(actor, new("version", version.Id, scope), ct))
            result = result with { OpenapiDocument = null, OpenapiSource = null };
        return new(result, RevisionTag.Format(version.Revision));
    }
    public async Task<CommandResult<VersionDto>> CreateVersionAsync(Guid apiId,CreateVersionRequest request,ActorContext actor,CancellationToken ct=default)
    {var scope=await scopes.ApiAsync(apiId,ct);return await commands.ExecuteAsync(actor,scope,"api.version.create",async(_,token)=>{
        await auth.RequireAsync(actor,"api.version.write",new("api",apiId,scope),token);ValidateVersion(request);var v=new ApiVersion {ApiId=apiId,Version=request.Version,ChangeType=request.ChangeType,OpenapiDocument=request.OpenapiDocument,OpenapiSource=request.OpenapiSource,SourceFormat=request.SourceFormat,SchemaHash=request.OpenapiDocument is null?null:Hash(request.OpenapiDocument),CreatedBy=actor.UserId,Status="Draft"};var bundle=VersionContractSourceService.Prepare(v.Id,request,token,out var document,out var source,out var format);v.OpenapiDocument=document;v.OpenapiSource=source;v.SourceFormat=format;v.SchemaHash=document is null?null:Hash(document);db.Add(v);await sources.SaveDraftAsync(v.Id,bundle,token);return await VersionWriteResultAsync(v,VersionContractSourceService.DialectName(bundle.Documents[0].Dialect),scope,actor,token);},ct);}
    // Retirement advances the editable resource ETag once without changing the sealed contract.
    internal static bool MatchesFrozenContract(ApiVersion current,VersionDto frozen)
    {
        if(current.Revision==frozen.Revision)return true;
        if(current.Status!="Retired"||current.SealedAt==null||current.Revision-1!=frozen.Revision)return false;
        return (Dto(current) with{Status=frozen.Status,SealedAt=frozen.SealedAt,Revision=frozen.Revision})==frozen;
    }
    public static void RequireDraft(ApiVersion version) {if(version.Status!="Draft"||version.SealedAt is not null) throw new ApiException(409,"version_immutable","已发布或冻结的版本不能覆盖修改，请创建新版本。");}
    public async Task<VersionDto> VersionAsync(Guid id,ActorContext actor,CancellationToken ct=default)
    {
        var scope = await scopes.VersionAsync(id, ct);
        if (!await auth.CanAsync(actor, "api.version.read", new("version", id, scope), ct)) throw ScopeResolver.Missing();
        var v = await db.Set<ApiVersion>().AsNoTracking().SingleOrDefaultAsync(x => x.Id == id, ct) ?? throw ScopeResolver.Missing();
        var dialect = await db.Set<ApiVersionContractSources>().Where(x => x.ApiVersionId == id).Select(x => x.Dialect).SingleOrDefaultAsync(ct);
        return Dto(v) with { Dialect = dialect == "Oas30" ? "oas-3.0" : dialect == "Oas31" ? "oas-3.1" : null };
    }
    public async Task<CommandResult<VersionDto>> SaveVersionAsync(Guid id,CreateVersionRequest request,string? tag,ActorContext actor,CancellationToken ct=default)
    {var scope=await scopes.VersionAsync(id,ct);return await commands.ExecuteAsync(actor,scope,"api.version.update",async(_,token)=>{
        await auth.RequireAsync(actor,"api.version.write",new("version",id,scope),token);var v=await db.Set<ApiVersion>().SingleAsync(x=>x.Id==id,token);RevisionTag.Require(tag,v.Revision);RequireDraft(v);ValidateVersion(request);
        var suppliesContract = request.OpenapiDocument is not null || request.OpenapiSource is not null;
        var replacement = suppliesContract && (request.OpenapiDocument is not null && request.OpenapiDocument != v.OpenapiDocument
            || request.OpenapiSource is not null && request.OpenapiSource != v.OpenapiSource
            || request.SourceFormat is not null && request.SourceFormat != v.SourceFormat);
        string? dialect;
        if (replacement) {
            var bundle=VersionContractSourceService.Prepare(v.Id,request,token,out var document,out var source,out var format);
            var previousIds = await sources.PreviouslySyncedParameterIdsAsync(v, token);
            v.OpenapiDocument=document;v.OpenapiSource=source;v.SourceFormat=format;v.SchemaHash=document is null?null:Hash(document);
            await sources.SaveDraftAsync(v.Id,bundle,token,previousIds);dialect=VersionContractSourceService.DialectName(bundle.Documents[0].Dialect);
        } else {
            var savedDialect=await db.Set<ApiVersionContractSources>().Where(x=>x.ApiVersionId==id).Select(x=>x.Dialect).SingleOrDefaultAsync(token);
            dialect=savedDialect=="Oas30"?"oas-3.0":savedDialect=="Oas31"?"oas-3.1":null;
            if(request.Dialect is not null && request.Dialect!=dialect)throw new ApiException(422,"contract_dialect_mismatch","修改方言需显式替换契约来源。");
        }
        v.Version=request.Version;v.ChangeType=request.ChangeType;v.Revision++;
        return await VersionWriteResultAsync(v,dialect,scope,actor,token);},ct);}
    public async Task<CommandResult<VersionDto>> RetireVersionAsync(Guid id,string? tag,ActorContext actor,CancellationToken ct)
    {
        var scope=await scopes.VersionAsync(id,ct);
        return await commands.ExecuteAsync(actor,scope,"api.version.retire",async(_,token)=>{
            await auth.RequireAsync(actor,"api.version.write",new("version",id,scope),token);
            var version=await db.Set<ApiVersion>().SingleAsync(v=>v.Id==id,token);
            RevisionTag.Require(tag,version.Revision);
            if(version.Status=="Publishing")throw new ApiException(409,"version_publishing","版本正在发布，待本次发布结束后再废弃。");
            if(version.Status!="Retired"){version.Status="Retired";version.Revision++;}
            return await VersionWriteResultAsync(version,null,scope,actor,token);
        },ct);
    }

    public async Task DeleteVersionAsync(Guid id,string? tag,ActorContext actor,CancellationToken ct=default)
    {var scope=await scopes.VersionAsync(id,ct);await commands.ExecuteAsync(actor,scope,"api.version.delete",async(_,token)=>{await auth.RequireAsync(actor,"api.version.write",new("version",id,scope),token);var v=await db.Set<ApiVersion>().SingleAsync(x=>x.Id==id,token);RevisionTag.Require(tag,v.Revision);RequireDraft(v);if(await db.Set<ApiRoute>().AnyAsync(r=>r.ApiVersionId==id,token)) throw new ApiException(409,"version_in_use","版本已被路由引用。");db.RemoveRange(await db.Set<ApiParameter>().Where(p=>p.ApiVersionId==id).ToArrayAsync(token));db.RemoveRange(await db.Set<ApiSchema>().Where(s=>s.ApiVersionId==id).ToArrayAsync(token));db.Remove(v);return true;},ct);}
    public async Task<IReadOnlyList<GroupDto>> GroupsAsync(Guid projectId,ActorContext actor,CancellationToken ct=default)
    {var scope=await scopes.ProjectAsync(projectId,ct);if(!await auth.CanAsync(actor,"api.read",new("project",projectId,scope),ct)) throw ScopeResolver.Missing();return await db.Set<ApiGroup>().AsNoTracking().Where(g=>g.ProjectId==projectId).OrderBy(g=>g.SortOrder).Select(g=>Dto(g)).ToArrayAsync(ct);}
    public async Task<CommandResult<GroupDto>> SaveGroupAsync(Guid projectId,Guid? id,SaveGroupRequest request,string? tag,ActorContext actor,CancellationToken ct=default)
    {var scope=await scopes.ProjectAsync(projectId,ct);return await commands.ExecuteAsync(actor,scope,"api.group.save",async(_,token)=>{
        await auth.RequireAsync(actor,"api.edit",new("project",projectId,scope),token);if(string.IsNullOrWhiteSpace(request.Name)||request.Name.Length>128) throw new ApiException(422,"invalid_group","分组名称不合法。");
        if(request.ParentId is Guid parent) {var seen=new HashSet<Guid>();Guid? cursor=parent;while(cursor is Guid current) {if(current==id||!seen.Add(current)) throw new ApiException(422,"group_cycle","分组不能形成循环。");var p=await db.Set<ApiGroup>().SingleOrDefaultAsync(g=>g.Id==current&&g.ProjectId==projectId,token)??throw new ApiException(422,"foreign_group","父分组不属于项目。");cursor=p.ParentId;}}
        var group=id is Guid existing?await db.Set<ApiGroup>().SingleOrDefaultAsync(g=>g.Id==existing&&g.ProjectId==projectId,token)??throw ScopeResolver.Missing():new ApiGroup {ProjectId=projectId};if(id is not null) {RevisionTag.Require(tag,group.Revision);group.Revision++;}else db.Add(group);group.Name=request.Name;group.ParentId=request.ParentId;group.SortOrder=request.SortOrder;return new CommandResult<GroupDto>(Dto(group),RevisionTag.Format(group.Revision));},ct);}
    public async Task DeleteGroupAsync(Guid id,string? tag,ActorContext actor,CancellationToken ct=default)
    {var group=await db.Set<ApiGroup>().AsNoTracking().SingleOrDefaultAsync(g=>g.Id==id,ct)??throw ScopeResolver.Missing();var scope=await scopes.ProjectAsync(group.ProjectId,ct);await commands.ExecuteAsync(actor,scope,"api.group.delete",async(_,token)=>{await auth.RequireAsync(actor,"api.edit",new("group",id,scope),token);var g=await db.Set<ApiGroup>().SingleAsync(x=>x.Id==id,token);RevisionTag.Require(tag,g.Revision);if(await db.Set<ApiGroup>().AnyAsync(x=>x.ParentId==id,token)||await db.Set<Api>().AnyAsync(x=>x.GroupId==id,token)) throw new ApiException(409,"group_in_use","分组包含子分组或API。");db.Remove(g);return true;},ct);}
    private static string? DeclaredParameterType(string? schema)
    {
        if(schema is null)return null;
        using var document=JsonDocument.Parse(schema);
        var root=document.RootElement;
        return root.ValueKind==JsonValueKind.Object&&!root.TryGetProperty("$ref", out _)&&!root.TryGetProperty("$dynamicRef", out _)&&
            root.TryGetProperty("type",out var type)&&type.ValueKind==JsonValueKind.String?type.GetString():null;
    }
    public async Task<IReadOnlyList<ParameterDto>> ParametersAsync(Guid id,ActorContext actor,CancellationToken ct=default,bool includeExamples=false)
    {var scope=await scopes.VersionAsync(id,ct);if(!await auth.CanAsync(actor,"api.schema.read",new("version",id,scope),ct)) throw ScopeResolver.Missing();var rows=await db.Set<ApiParameter>().AsNoTracking().Where(p=>p.ApiVersionId==id).Select(p=>new ParameterDto(p.Id,p.ApiVersionId,p.Location,p.Name,p.DataType,p.Required,p.Schema,p.Description,p.ExampleJson)).ToArrayAsync(ct);var parameters=rows.Select(row=>row with{DataType=DeclaredParameterType(row.Schema)??row.DataType}).ToArray();if(!includeExamples)return parameters;var examples=await ExampleProjectionAsync(id,ct);return parameters.Select(row=>row with{Examples=examples.Read(row.Id,"parameter",row.Schema)}).ToArray();}
    public async Task<IReadOnlyList<SchemaDto>> SchemasAsync(Guid id,ActorContext actor,CancellationToken ct=default,bool includeExamples=false)
    {var scope=await scopes.VersionAsync(id,ct);if(!await auth.CanAsync(actor,"api.schema.read",new("version",id,scope),ct)) throw ScopeResolver.Missing();var rows=await db.Set<ApiSchema>().AsNoTracking().Where(s=>s.ApiVersionId==id).Select(s=>new SchemaDto(s.Id,s.ApiVersionId,s.SchemaType,s.Name,s.StatusCode,s.ContentType,s.SchemaJson,s.SchemaHash,s.ExampleJson)).ToArrayAsync(ct);if(!includeExamples)return rows;var examples=await ExampleProjectionAsync(id,ct);return rows.Select(row=>row with{Examples=examples.Read(row.Id,"schema",row.SchemaJson)}).ToArray();}
    private async Task<ContractExampleProjection> ExampleProjectionAsync(Guid id,CancellationToken ct)
    {var source=await db.Set<ApiVersionContractSources>().AsNoTracking().AnyAsync(x=>x.ApiVersionId==id,ct)?await sources.LoadAsync(await db.Set<ApiVersion>().AsNoTracking().SingleAsync(x=>x.Id==id,ct),ct):null;return new(source,ct);}
    public async Task<CommandResult<IReadOnlyList<ParameterDto>>> SaveParametersAsync(Guid id,IReadOnlyList<SaveParameterRequest> request,string? tag,ActorContext actor,CancellationToken ct=default)
    {var scope=await scopes.VersionAsync(id,ct);return await commands.ExecuteAsync(actor,scope,"api.parameters.save",async(_,token)=>{
        await auth.RequireAsync(actor,"api.schema.write",new("version",id,scope),token);var v=await db.Set<ApiVersion>().SingleAsync(x=>x.Id==id,token);RequireDraft(v);RevisionTag.Require(tag,v.Revision);
        var sourceState=await sources.LoadAsync(v,token);var definitions=await sources.DefinitionsAsync(id,token);var candidates=request.Select(r=>new MaintainedDefinition(r.Id??Guid.NewGuid(),"parameter",r.Name,r.Schema??System.Text.Json.JsonSerializer.Serialize(new{type=r.DataType}),false)).ToArray();var graph=sources.BuildGraph(sourceState,definitions.Where(d=>d.Kind!="parameter").Concat(candidates).ToArray(),token);await validation.ValidateGraphAsync(graph,token);
        var old=await db.Set<ApiParameter>().Where(p=>p.ApiVersionId==id).ToArrayAsync(token);var result=new List<ParameterDto>();var names=new HashSet<string>(StringComparer.Ordinal);var ids=new HashSet<Guid>();
        for(var index=0;index<request.Count;index++)
        {var r=request[index];
            if(r.Location is not ("header" or "query" or "path" or "cookie")||string.IsNullOrWhiteSpace(r.Name)||r.Name.Length>128||string.IsNullOrWhiteSpace(r.DataType)||r.DataType.Length>32||r.Location=="path"&&!r.Required) throw new ApiException(422,"invalid_parameter","参数名称、位置、类型或必填标识不合法。");
            if(!names.Add(r.Location+":"+(r.Location=="header"?r.Name.ToLowerInvariant():r.Name))) throw new ApiException(409,"duplicate_parameter","参数重复。");JsonFields.Validate(r.Schema);JsonFields.Validate(r.ExampleJson);
            if(DeclaredParameterType(r.Schema) is { } declared&&declared!=r.DataType)throw new ApiException(422,"parameter_schema_type_mismatch","参数类型须与 Schema 根节点的 type 一致。");
            var p=r.Id is Guid key?old.SingleOrDefault(p=>p.Id==key)??throw new ApiException(422,"foreign_parameter","参数不属于版本。"):new ApiParameter {Id=candidates[index].Id,ApiVersionId=id};if(!ids.Add(p.Id)) throw new ApiException(422,"duplicate_parameter_id","参数ID重复。");if(r.Id is null) db.Add(p);
            p.Location=r.Location;p.Name=r.Name;p.DataType=r.DataType;p.Required=r.Required;p.Schema=r.Schema;p.Description=r.Description;p.ExampleJson=r.ExampleJson;result.Add(new(p.Id,id,p.Location,p.Name,p.DataType,p.Required,p.Schema,p.Description,p.ExampleJson));
        }
        db.RemoveRange(old.Where(p=>!ids.Contains(p.Id)));v.Revision++;await sources.SaveMaintenanceAsync(v,sourceState,graph,token);return new CommandResult<IReadOnlyList<ParameterDto>>(result,RevisionTag.Format(v.Revision));},ct);}
    public async Task<CommandResult<IReadOnlyList<SchemaDto>>> SaveSchemasAsync(Guid id,IReadOnlyList<SaveSchemaRequest> request,string? tag,ActorContext actor,CancellationToken ct=default)
    {var scope=await scopes.VersionAsync(id,ct);return await commands.ExecuteAsync(actor,scope,"api.schemas.save",async(_,token)=>{
        await auth.RequireAsync(actor,"api.schema.write",new("version",id,scope),token);var v=await db.Set<ApiVersion>().SingleAsync(x=>x.Id==id,token);RequireDraft(v);RevisionTag.Require(tag,v.Revision);var sourceState=await sources.LoadAsync(v,token);var definitions=await sources.DefinitionsAsync(id,token);var candidates=request.Select(r=>new MaintainedDefinition(r.Id??Guid.NewGuid(),"schema",r.Name,r.SchemaJson,r.SchemaType=="component")).ToArray();var all=definitions.Where(d=>d.Kind!="schema").Concat(candidates).ToArray();validation.RequireNoComponentImpact(sourceState,definitions,all,token);var graph=sources.BuildGraph(sourceState,all,token);await validation.ValidateGraphAsync(graph,token);
        var old=await db.Set<ApiSchema>().Where(s=>s.ApiVersionId==id).ToArrayAsync(token);var result=new List<SchemaDto>();var ids=new HashSet<Guid>();var names=new HashSet<string>();
        for(var index=0;index<request.Count;index++)
        {var r=request[index];
            if(r.SchemaType is not ("request" or "response" or "component")||string.IsNullOrWhiteSpace(r.Name)||r.Name.Length>128||string.IsNullOrWhiteSpace(r.ContentType)||r.ContentType.Length>128||r.StatusCode is <100 or >599) throw new ApiException(422,"invalid_schema","Schema字段不合法。");JsonFields.Validate(r.SchemaJson,false);JsonFields.Validate(r.ExampleJson);if(!names.Add($"{r.SchemaType}:{r.Name}:{r.StatusCode}:{r.ContentType}")) throw new ApiException(409,"duplicate_schema","Schema重复。");
            var s=r.Id is Guid key?old.SingleOrDefault(s=>s.Id==key)??throw new ApiException(422,"foreign_schema","Schema不属于版本。"):new ApiSchema {Id=candidates[index].Id,ApiVersionId=id};if(!ids.Add(s.Id)) throw new ApiException(422,"duplicate_schema_id","Schema ID重复。");if(r.Id is null) db.Add(s);
            s.SchemaType=r.SchemaType;s.Name=r.Name;s.StatusCode=r.StatusCode;s.ContentType=r.ContentType;s.SchemaJson=r.SchemaJson;s.SchemaHash=Hash(r.SchemaJson);s.ExampleJson=r.ExampleJson;result.Add(new(s.Id,id,s.SchemaType,s.Name,s.StatusCode,s.ContentType,s.SchemaJson,s.SchemaHash,s.ExampleJson));
        }
        db.RemoveRange(old.Where(s=>!ids.Contains(s.Id)));v.Revision++;await sources.SaveMaintenanceAsync(v,sourceState,graph,token);return new CommandResult<IReadOnlyList<SchemaDto>>(result,RevisionTag.Format(v.Revision));},ct);}
}
