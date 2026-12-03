using System.Data;
using WebApi.Infrastructure.Gateway;
using WebApi.Infrastructure.CredentialUsage;
using WebApi.Infrastructure.CredentialSecurity;
using Microsoft.EntityFrameworkCore;
using WebApi.Infrastructure.Policies;
using WebApi.Contracts.Common;
using WebApi.Contracts.Applications;
using WebApi.Contracts.Security;
using WebApi.Infrastructure.Governance;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Security;
namespace WebApi.Infrastructure.Applications;
public sealed partial class ApplicationService(WebApiDbContext db,AuthorizationService auth,ScopeResolver scopes,AuditedCommandExecutor commands,JwtApplicationBindingService mappings,CollectionAuthorizationQuery visibility,CredentialUsageQuery? usage=null,CredentialImpactService? impacts=null,ApplicationOverviewQuery? overview=null)
{
    public static ApplicationDto Dto(ApplicationRecord a)=>new(a.Id,a.OrganizationId,a.ProjectId,a.Code,a.Name,a.Owner,a.Status,a.Revision);
    public static ApplicationDto Dto(ApplicationRecord a,ApplicationSummaryDto? summary)=>Dto(a) with{Summary=summary};
    public static CredentialDto Dto(ApplicationCredential c,DateTimeOffset? visibleLastUsed=null)=>new(c.Id,c.ApplicationId,c.AccessKey,c.SecretLast4,c.Status,c.ValidFrom,c.ExpiresAt,visibleLastUsed,c.RevokedAt,c.Revision,
        EnvironmentId:c.EnvironmentId,BindingMode:c.BindingMode=="EnvironmentBound"?c.BindingMode:null);
    public static ApplicationPermissionDto Dto(ApplicationApiPermission p)=>new(p.Id,p.ApplicationId,p.ApiId,p.EnvironmentId,p.ValidFrom,p.ExpiresAt,p.Revision);
    private async Task<ScopeRef> InputScopeAsync(SaveApplicationRequest request,CancellationToken ct)
    {if(request.ProjectId is Guid id) {var actual=await scopes.ProjectAsync(id,ct);if(actual.OrganizationId!=request.OrganizationId) throw new ApiException(422,"foreign_project","应用项目不属于组织。");return actual;}if(!await db.Set<Organization>().AnyAsync(o=>o.Id==request.OrganizationId,ct)) throw new ApiException(422,"invalid_organization","组织不存在。");return new(request.OrganizationId);}
    private static void Validate(SaveApplicationRequest r) {GovernanceService.Validate(r.Code,r.Name,r.Status);if(string.IsNullOrWhiteSpace(r.Owner)||r.Owner.Length>128) throw new ApiException(422,"invalid_owner","应用Owner不合法。");}
    public async Task<PageResult<ApplicationDto>> ListAsync(ActorContext actor,int page,int size,CancellationToken ct=default,Guid? organizationId=null)
    {
        await visibility.RequireActiveActorAsync(actor,ct);page=Math.Clamp(page,1,1000000);size=Math.Clamp(size,1,100);
        var visible=visibility.Scopes(actor,"app.read");
        var query=db.Set<ApplicationRecord>().AsNoTracking().Where(a=>visible.Any(s=>s.OrganizationId==a.OrganizationId&&s.ProjectId==a.ProjectId&&s.EnvironmentId==null));
        if(organizationId.HasValue)query=query.Where(a=>a.OrganizationId==organizationId.Value);
        var total=await query.CountAsync(ct);
        var rows=await query.OrderBy(a=>a.Code).ThenBy(a=>a.Id).Skip((page-1)*size).Take(size).ToArrayAsync(ct);
        var summaries=overview is null?new Dictionary<Guid,ApplicationSummaryDto>():await overview.SummariesAsync(rows,actor,ct);return new(rows.Select(x=>Dto(x,summaries.GetValueOrDefault(x.Id))).ToArray(),total,page,size);
    }
    public async Task<ApplicationDetailDto> DetailAsync(Guid id,ActorContext actor,CancellationToken ct=default)
    {
        await using var transaction = db.Database.CurrentTransaction is null
            ? await db.Database.BeginTransactionAsync(IsolationLevel.RepeatableRead, ct) : null;
        var scope=await scopes.ApplicationAsync(id,ct);if(!await auth.CanAsync(actor,"app.read",new("application",id,scope),ct)) throw ScopeResolver.Missing();var app=await db.Set<ApplicationRecord>().AsNoTracking().SingleAsync(a=>a.Id==id,ct);
        var credentialEntities=await db.Set<ApplicationCredential>().AsNoTracking().Where(c=>c.ApplicationId==id).ToArrayAsync(ct);var lastUsed=usage is null?new Dictionary<Guid,DateTimeOffset?>():await usage.VisibleLastUsedAsync(id,credentialEntities.Select(c=>c.Id).ToArray(),actor,ct);var credentials=credentialEntities.Select(c=>Dto(c,lastUsed.GetValueOrDefault(c.Id))).ToArray();
        var (permissions, runtime) = await ReadVisiblePermissionsAsync(id, actor, ct);
        var application = Dto(app);
        var activation = await ApplicationTrafficProjection.ReadStatusAsync(db, application, false, ct);
        if (transaction is not null) await transaction.CommitAsync(ct);
        return new(application with { Activation = activation }, credentials, permissions, runtime);
    }
    public async Task<CommandResult<ApplicationDto>> CreateAsync(SaveApplicationRequest request,ActorContext actor,CancellationToken ct=default)
    {
        var scope = await InputScopeAsync(request, ct);
        var result = await commands.ExecuteAsync(actor, scope, "app.create", async (_, token) =>
        {
            await auth.RequireAsync(actor, "app.write", new("scope", request.ProjectId ?? request.OrganizationId, scope), token);
            Validate(request);
            var app = new ApplicationRecord { OrganizationId = request.OrganizationId, ProjectId = request.ProjectId,
                Code = request.Code, Name = request.Name, Owner = request.Owner, Status = request.Status };
            db.Add(app);
            if (app.Status == "Disabled") await ApplicationTrafficProjection.InvalidateAsync(db, app, token);
            return new CommandResult<ApplicationDto>(Dto(app), RevisionTag.Format(app.Revision));
        }, ct);
        return request.Status == "Disabled" ? await ConfirmAsync(result, true, ct) : result;
    }
    public async Task<CommandResult<ApplicationDto>> SaveAsync(Guid id,SaveApplicationRequest request,string? tag,ActorContext actor,CancellationToken ct=default)
    {
        var scope = await scopes.ApplicationAsync(id, ct);
        var statusChanged = false;
        var result = await commands.ExecuteAsync(actor, scope, "app.update", async (_, token) =>
        {
            await auth.RequireAsync(actor, "app.write", new("application", id, scope), token);
            var app = await db.Set<ApplicationRecord>().SingleAsync(a => a.Id == id, token);
            RevisionTag.Require(tag, app.Revision);
            if (app.OrganizationId != request.OrganizationId || app.ProjectId != request.ProjectId)
                throw new ApiException(422, "application_scope_immutable", "应用不能直接移动到其他组织或项目。");
            Validate(request);
            statusChanged = app.Status != request.Status;
            if (statusChanged) await ApplicationTrafficProjection.InvalidateAsync(db, app, token);
            app.Code = request.Code;
            app.Name = request.Name;
            app.Owner = request.Owner;
            app.Status = request.Status;
            app.Revision++;
            app.UpdatedAt = DateTimeOffset.UtcNow;
            return new CommandResult<ApplicationDto>(Dto(app), RevisionTag.Format(app.Revision));
        }, ct);
        return await ConfirmAsync(result, statusChanged, ct);
    }

    private async Task<CommandResult<ApplicationDto>> ConfirmAsync(CommandResult<ApplicationDto> result,
        bool statusChanged, CancellationToken ct)
    {
        var activation = await NodeTrafficAdmission.WaitForConfirmationAsync(
            () => ApplicationTrafficProjection.ReadStatusAsync(db, result.Value, statusChanged, ct),
            status => status == "GatewayPending", ct);
        return result with { Value = result.Value with { Activation = activation } };
    }
    public async Task DeleteAsync(Guid id,string? tag,ActorContext actor,CancellationToken ct=default)
    {
        var scope = await scopes.ApplicationAsync(id, ct);
        await commands.ExecuteAsync(actor, scope, "app.delete", async (_, token) =>
        {
            await auth.RequireAsync(actor, "app.write", new("application", id, scope), token);
            var app = await db.Set<ApplicationRecord>().SingleAsync(a => a.Id == id, token);
            RevisionTag.Require(tag, app.Revision);
            await mappings.RequireNotReferencedAsync(id, token);
            if (await db.Set<ApplicationCredential>().AnyAsync(c => c.ApplicationId == id, token) ||
                await db.Set<ApplicationApiPermission>().AnyAsync(p => p.ApplicationId == id, token))
                throw new ApiException(409, "application_in_use", "应用存在凭证或授权，请先停用。");
            if (app.Status == "Disabled") await ApplicationTrafficProjection.InvalidateAsync(db, app, token, deleted: true);
            db.Remove(app);
            return true;
        }, ct);
    }
    internal static void ValidateWindow(DateTimeOffset from,DateTimeOffset? expires) {if(from==DateTimeOffset.MinValue||expires<=from) throw new ApiException(422,"invalid_validity_window","有效期结束必须晚于开始时间。");}
    public async Task<CredentialDto> CredentialAsync(Guid id,ActorContext actor,CancellationToken ct=default)
    {var c=await db.Set<ApplicationCredential>().AsNoTracking().SingleOrDefaultAsync(c=>c.Id==id,ct)??throw ScopeResolver.Missing();var scope=await scopes.ApplicationAsync(c.ApplicationId,ct);if(!await auth.CanAsync(actor,"app.read",new("credential",id,scope),ct)) throw ScopeResolver.Missing();var last=usage is null?null:(await usage.VisibleLastUsedAsync(c.ApplicationId,[c.Id],actor,ct)).GetValueOrDefault(c.Id);return Dto(c,last);}
    public async Task<CommandResult<CredentialDto>> SaveCredentialAsync(Guid id,CredentialUpdateRequest request,string? tag,ActorContext actor,CancellationToken ct=default)
    {var existing=await db.Set<ApplicationCredential>().AsNoTracking().SingleOrDefaultAsync(c=>c.Id==id,ct)??throw ScopeResolver.Missing();var scope=await scopes.ApplicationAsync(existing.ApplicationId,ct);return await commands.ExecuteAsync(actor,scope,"credential.update",async(_,token)=>{await auth.RequireAsync(actor,"credential.manage",new("credential",id,scope),token);var c=await db.Set<ApplicationCredential>().SingleAsync(c=>c.Id==id,token);RevisionTag.Require(tag,c.Revision);ValidateWindow(request.ValidFrom,request.ExpiresAt);if(request.Status is not ("Active" or "Revoked")||c.Status=="Revoked"&&request.Status!="Revoked") throw new ApiException(409,"credential_revoked","已撤销凭证不能重新激活。");if(impacts is null)throw new InvalidOperationException("Credential impact service must be configured for writes.");await impacts.RequireConfirmationAsync(id,new(request.ValidFrom,request.ExpiresAt,request.Status),request.ImpactConfirmation,actor,token);c.ValidFrom=request.ValidFrom.ToUniversalTime();c.ExpiresAt=request.ExpiresAt.ToUniversalTime();c.Status=request.Status;if(c.Status=="Revoked") c.RevokedAt??=DateTimeOffset.UtcNow;c.Revision++;var app=await db.Set<ApplicationRecord>().SingleAsync(a=>a.Id==c.ApplicationId,token);app.Revision++;app.UpdatedAt=DateTimeOffset.UtcNow;var last=usage is null?null:(await usage.VisibleLastUsedAsync(c.ApplicationId,[c.Id],actor,token)).GetValueOrDefault(c.Id);return new CommandResult<CredentialDto>(Dto(c,last),RevisionTag.Format(c.Revision));},ct);}
    public async Task<CommandResult<ApplicationPermissionDto>> SavePermissionAsync(Guid applicationId,Guid? id,PermissionSaveRequest request,string? tag,ActorContext actor,CancellationToken ct=default,
        Func<WebApiDbContext,CancellationToken,Task>? requireSession=null)
    {
        if (request.Mode == "RouteMethod")
            return await SaveRouteMethodPermissionAsync(applicationId,id,request,tag,actor,requireSession,ct);
        if (request.Mode is not (null or "LegacyApi") || request.RouteMethods is not null)
            throw InvalidRouteMethods();
        var appScope=await scopes.ApplicationAsync(applicationId,ct);var envScope=await scopes.EnvironmentAsync(request.EnvironmentId,ct);return await commands.ExecuteAsync(actor,envScope,"app.permission.save",async(_,token)=>{
            if (requireSession is not null) await requireSession(db, token);
            await auth.RequireAsync(actor,"app.permission.manage",new("application",applicationId,appScope),token);await auth.RequireAsync(actor,"app.permission.manage",new("environment",request.EnvironmentId,envScope),token);var apiScope=await scopes.ApiAsync(request.ApiId,token);
            if(apiScope.OrganizationId!=appScope.OrganizationId||apiScope.OrganizationId!=envScope.OrganizationId||apiScope.ProjectId!=envScope.ProjectId||appScope.ProjectId is Guid project&&project!=apiScope.ProjectId) throw new ApiException(422,"foreign_authorization","应用、API与环境范围不一致。");ValidateWindow(request.ValidFrom,request.ExpiresAt);
            var p=id is Guid existing?await db.Set<ApplicationApiPermission>().SingleOrDefaultAsync(p=>p.Id==existing&&p.ApplicationId==applicationId,token)??throw ScopeResolver.Missing():new ApplicationApiPermission {ApplicationId=applicationId,CreatedBy=actor.UserId,Mode="LegacyApi"};
            if(id is not null)
            {
                if(p.EnvironmentId!=request.EnvironmentId) {var oldScope=await scopes.EnvironmentAsync(p.EnvironmentId,token);await auth.RequireAsync(actor,"app.permission.manage",new("environment",p.EnvironmentId,oldScope),token);}
                RevisionTag.Require(tag,p.Revision);if(p.Mode!="LegacyApi") throw new ApiException(409,"explicit_permission_mode_required","路由方法授权需要显式提供权限模式和方法集合。");
            }
            var affectedEnvironments=(id is null?new[]{request.EnvironmentId}:new[]{p.EnvironmentId,request.EnvironmentId}).Distinct().Order().ToArray();
            foreach(var affected in affectedEnvironments) await db.Database.ExecuteSqlInterpolatedAsync($"SELECT id FROM environments WHERE id={affected} FOR UPDATE",token);
            await RequireLegacyEnvironmentAsync(affectedEnvironments, token);
            await GlobalCredentialPublicationGuard.RequireApplicationInheritanceAsync(db,envScope,applicationId,token);
            var from=request.ValidFrom.ToUniversalTime();var expires=request.ExpiresAt?.ToUniversalTime();
            if(id is not null&&(p.ApiId!=request.ApiId||p.EnvironmentId!=request.EnvironmentId))
            {
                // ApiId/EnvironmentId participate in the governance alternate key.
                // Execute an optimistic, atomic update; tracked key mutation is forbidden by EF.
                var before=ApplicationPermissionAuditSnapshot.From(p);
                var affected=await db.Set<ApplicationApiPermission>().Where(x=>x.Id==before.Id&&x.Revision==before.Revision&&x.ApiId==before.ApiId&&x.EnvironmentId==before.EnvironmentId&&x.Mode=="LegacyApi")
                    .ExecuteUpdateAsync(update=>update.SetProperty(x=>x.ApiId,request.ApiId).SetProperty(x=>x.EnvironmentId,request.EnvironmentId)
                        .SetProperty(x=>x.ValidFrom,from).SetProperty(x=>x.ExpiresAt,expires).SetProperty(x=>x.Revision,x=>x.Revision+1),token);
                if(affected!=1) throw new ApiException(412,"stale_revision","数据已更新，请刷新后重试。");
                db.Entry(p).State=EntityState.Detached;p=await db.Set<ApplicationApiPermission>().SingleAsync(x=>x.Id==before.Id,token);
                commands.RecordPermissionMove(actor,envScope,before,ApplicationPermissionAuditSnapshot.From(p));
            }
            else
            {
                if(id is null) db.Add(p);else p.Revision++;
                p.ApiId=request.ApiId;p.EnvironmentId=request.EnvironmentId;p.ValidFrom=from;p.ExpiresAt=expires;
            }
            var app=await db.Set<ApplicationRecord>().SingleAsync(a=>a.Id==applicationId,token);app.Revision++;app.UpdatedAt=DateTimeOffset.UtcNow;return new CommandResult<ApplicationPermissionDto>(Dto(p),RevisionTag.Format(p.Revision));
        },ct);
    }
    internal async Task RequireLegacyEnvironmentAsync(Guid[] affectedEnvironments, CancellationToken ct)
    {
        if (await db.Set<EnvironmentSecurityState>().AnyAsync(s => affectedEnvironments.Contains(s.EnvironmentId) &&
            (s.MinimumSnapshotSchema == "2.3" || s.MinimumSnapshotSchema == "2.4"), ct))
            throw new ApiException(409, "legacy_permission_cutover", "环境已切换严格授权，不能创建或修改旧版 API 授权。");
    }

    public async Task DeletePermissionAsync(Guid id, string? tag, ActorContext actor, CancellationToken ct = default,
        Func<WebApiDbContext, CancellationToken, Task>? requireSession = null)
    {
        var observed = await db.Set<ApplicationApiPermission>().AsNoTracking().SingleOrDefaultAsync(p => p.Id == id, ct)
            ?? throw ScopeResolver.Missing();
        var scope = await scopes.EnvironmentAsync(observed.EnvironmentId, ct);
        await commands.ExecuteAsync(actor, scope, "app.permission.delete", async (_, token) =>
        {
            if (requireSession is not null) await requireSession(db, token);
            var grant = await db.Set<ApplicationApiPermission>().SingleOrDefaultAsync(p => p.Id == id, token)
                ?? throw ScopeResolver.Missing();
            if (grant.EnvironmentId != observed.EnvironmentId || grant.ApplicationId != observed.ApplicationId)
                throw new ApiException(412, "stale_revision", "授权范围已变化，请刷新后重试。");
            var applicationScope = await scopes.ApplicationAsync(grant.ApplicationId, token);
            await auth.RequireAsync(actor, "app.permission.manage", new("application", grant.ApplicationId, applicationScope), token);
            await auth.RequireAsync(actor, "app.permission.manage", new("environment", grant.EnvironmentId, scope), token);
            RevisionTag.Require(tag, grant.Revision);
            var environment = await db.Set<EnvironmentRecord>().FromSqlInterpolated(
                $"SELECT * FROM environments WHERE id={grant.EnvironmentId} FOR UPDATE").SingleAsync(token);
            var children = await db.Set<ApplicationRouteMethodGrant>().Where(x => x.PermissionId == id).ToArrayAsync(token);
            db.RemoveRange(children);
            db.Remove(grant);
            var app = await db.Set<ApplicationRecord>().SingleAsync(x => x.Id == grant.ApplicationId, token);
            app.Revision = checked(app.Revision + 1);
            app.AuthorizationRevision = checked(app.AuthorizationRevision + 1);
            app.UpdatedAt = DateTimeOffset.UtcNow;
            environment.AuthorizationRevision = checked(environment.AuthorizationRevision + 1);
            return true;
        }, ct);
    }
}
