using WebApi.Domain.Governance;
using WebApi.Domain.Security;
using WebApi.Infrastructure.Sso;
using WebApi.Infrastructure.Settings;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Common;
using WebApi.Contracts.Governance;
using WebApi.Contracts.Security;
using WebApi.Infrastructure.CredentialSecurity;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Security;
namespace WebApi.Infrastructure.Governance;
public sealed partial class GovernanceService(WebApiDbContext db,AuthorizationService auth,ScopeResolver scopes,AuditedCommandExecutor commands,IPasswordHasher<UserRecord> passwords,SystemSettingsReader settings,AuditAccessQuery auditAccess,LocalAdministratorGuard localAdministrators,ICredentialArchivedIngressWitness? archiveWitness=null)
{
    private static readonly ScopeRef platform=new(Guid.Empty);
    private static OrganizationDto Dto(Organization x)=>new(x.Id,x.Code,x.Name,x.Status,x.Revision);
    private static ProjectDto Dto(Project x)=>new(x.Id,x.OrganizationId,x.Code,x.Name,x.Status,x.Revision,x.OwnerUserId);
    private static EnvironmentDto Dto(EnvironmentRecord x)=>new(x.Id,x.ProjectId,x.Code,x.Name,x.Status,x.IsProduction,x.SortOrder,x.ReleasePolicyId,x.DesiredConfigVersion,x.DeploymentSequence,x.Revision,x.GatewayPublicUrl,x.BasePath,x.AccessAddressRevision,x.ExpectedGatewayVersion);
    private Task Require(ActorContext actor,string permission,ScopeRef scope,Guid id,CancellationToken ct)=>auth.RequireAsync(actor,permission,new(permission.Split('.')[0],id,scope),ct);
    public static void Validate(string code,string name,string status="Active")
    {
        if(string.IsNullOrWhiteSpace(code)||code.Length>64||!Regex.IsMatch(code,"^[A-Za-z0-9][A-Za-z0-9_.-]*$")||string.IsNullOrWhiteSpace(name)||name.Length>128||status is not ("Active" or "Disabled")) throw new ApiException(422,"invalid_fields","编码、名称或状态不合法。");
    }
    private static IQueryable<Guid?> ReadableProjectIds(CollectionAuthorizationQuery visibility, ActorContext actor) =>
        visibility.Scopes(actor, "project.read")
            .Where(s => s.ProjectId != null && s.EnvironmentId == null).Select(s => s.ProjectId);

    public async Task<ScopeTreeDto> GetScopeTreeAsync(ActorContext actor, CancellationToken ct = default)
    {
        var visibility = new CollectionAuthorizationQuery(db);
        await visibility.RequireActiveActorAsync(actor, ct);
        var readableEnvironments = visibility.Scopes(actor, "environment.read").Where(s => s.EnvironmentId != null);
        var environments = await (from environment in db.Set<EnvironmentRecord>().AsNoTracking()
                                  join project in db.Set<Project>() on environment.ProjectId equals project.Id
                                  where readableEnvironments.Any(s => s.EnvironmentId == environment.Id)
                                  orderby project.Code, project.Id, environment.SortOrder, environment.Id
                                  select environment).ToArrayAsync(ct);
        // Include the parents of the children returned in this response, even without a direct parent grant.
        var parentProjects = environments.Select(e => e.ProjectId).Distinct().ToArray();
        var directProjects = ReadableProjectIds(visibility, actor);
        var projects = await db.Set<Project>().AsNoTracking()
            .Where(p => parentProjects.Contains(p.Id) || directProjects.Contains(p.Id))
            .OrderBy(p => p.Code).ThenBy(p => p.Id).ToArrayAsync(ct);
        var parentOrganizations = projects.Select(p => p.OrganizationId).Distinct().ToArray();
        var readableOrganizations = visibility.Scopes(actor, "organization.read").Where(s => s.ProjectId == null);
        var organizations = await db.Set<Organization>().AsNoTracking()
            .Where(o => parentOrganizations.Contains(o.Id) || readableOrganizations.Any(s => s.OrganizationId == o.Id))
            .OrderBy(o => o.Code).ThenBy(o => o.Id).ToArrayAsync(ct);
        return new(organizations.Select(Dto).ToArray(), projects.Select(Dto).ToArray(), environments.Select(Dto).ToArray());
    }
    public async Task<PageResult<ProjectListItemDto>> ProjectsAsync(Guid organizationId, ActorContext actor, int? page, int? pageSize, CancellationToken ct = default)
    {
        var visibility = new CollectionAuthorizationQuery(db);
        await visibility.RequireActiveActorAsync(actor, ct);
        var environmentScopes = visibility.Scopes(actor, "environment.read");
        var visibleIds = ReadableProjectIds(visibility, actor)
            .Concat(environmentScopes.Where(s => s.EnvironmentId != null).Select(s => s.ProjectId));
        var query = db.Set<Project>().AsNoTracking()
            .Where(p => p.OrganizationId == organizationId && visibleIds.Contains(p.Id));
        var pageNumber = Math.Clamp(page ?? 1, 1, 1000000);
        var size = Math.Clamp(pageSize ?? 50, 1, 100);
        var total = await query.CountAsync(ct);
        var projects = await query.OrderBy(p => p.Code).ThenBy(p => p.Id)
            .Skip((pageNumber - 1) * size).Take(size).ToArrayAsync(ct);
        if (projects.Length == 0)
            return new([], total, pageNumber, size);

        var projectIds = projects.Select(project => project.Id).ToArray();
        // Project scope rows preserve readable zeroes when a project has no environments.
        var environmentCounts = await environmentScopes
            .Where(scope => scope.OrganizationId == organizationId && scope.ProjectId != null && projectIds.Contains(scope.ProjectId.Value))
            .GroupBy(scope => scope.ProjectId!.Value)
            .Select(group => new { ProjectId = group.Key, Count = group.Count(scope => scope.EnvironmentId != null) })
            .ToDictionaryAsync(row => row.ProjectId, row => (int?)row.Count, ct);

        var apiCounts = await visibility.Scopes(actor, "api.read")
            .Where(scope => scope.OrganizationId == organizationId && scope.ProjectId != null && scope.EnvironmentId == null && projectIds.Contains(scope.ProjectId.Value))
            .Select(scope => new
            {
                ProjectId = scope.ProjectId!.Value,
                Count = db.Set<Api>().Count(api => api.OrganizationId == scope.OrganizationId && api.ProjectId == scope.ProjectId)
            })
            .ToDictionaryAsync(row => row.ProjectId, row => (int?)row.Count, ct);

        var applicationCounts = await visibility.Scopes(actor, "app.read")
            .Where(scope => scope.OrganizationId == organizationId && scope.ProjectId != null && scope.EnvironmentId == null && projectIds.Contains(scope.ProjectId.Value))
            .Select(scope => new
            {
                ProjectId = scope.ProjectId!.Value,
                Count = db.Set<ApplicationRecord>().Count(application => application.OrganizationId == scope.OrganizationId && application.ProjectId == scope.ProjectId)
            })
            .ToDictionaryAsync(row => row.ProjectId, row => (int?)row.Count, ct);

        var ownerIds=projects.Where(p=>p.OwnerUserId.HasValue).Select(p=>p.OwnerUserId!.Value).Distinct().ToArray();
        var owners=await db.Set<UserRecord>().AsNoTracking().Where(u=>ownerIds.Contains(u.Id)).ToDictionaryAsync(u=>u.Id,u=>u.DisplayName,ct);
        var items = projects.Select(project => new ProjectListItemDto(
            project.Id, project.OrganizationId, project.Code, project.Name, project.Status, project.Revision, project.OwnerUserId,
            environmentCounts.GetValueOrDefault(project.Id), apiCounts.GetValueOrDefault(project.Id), applicationCounts.GetValueOrDefault(project.Id),project.OwnerUserId is Guid owner?owners.GetValueOrDefault(owner):null)).ToArray();
        return new(items, total, pageNumber, size);
    }
    public async Task<EnvironmentDetailDto> EnvironmentAsync(Guid id,ActorContext actor,CancellationToken ct=default)
    {
        var scope=await scopes.EnvironmentAsync(id,ct);
        if(!await auth.CanAsync(actor,"environment.read",new("environment",id,scope),ct)) throw ScopeResolver.Missing();
        var e=await db.Set<EnvironmentRecord>().AsNoTracking().SingleAsync(x=>x.Id==id,ct);
        var internalAllowed=await auth.CanAsync(actor,"environment.write",new("environment",id,scope),ct);
        return new(e.Id,e.ProjectId,e.Code,e.Name,e.Status,e.IsProduction,e.SortOrder,e.ReleasePolicyId,e.DesiredConfigVersion,e.DeploymentSequence,e.Revision,e.GatewayPublicUrl,e.BasePath,e.AccessAddressRevision,internalAllowed?e.GatewayInternalUrl:null,e.ExpectedGatewayVersion);
    }
    private static void ApplyGatewayVersion(EnvironmentRecord environment, OptionalJsonProperty<string> field)
    {
        if (!field.IsSpecified) return;
        var version = field.Value?.Trim();
        if (version is { Length: > 0 } && (version.Length > 64 || !Regex.IsMatch(version, @"^[A-Za-z0-9][A-Za-z0-9.+_-]*$")))
            throw new ApiException(422, "invalid_gateway_version", "目标程序版本最多 64 个字符，可包含字母、数字、点、加号、下划线和连字符。");
        environment.ExpectedGatewayVersion = string.IsNullOrEmpty(version) ? null : version;
    }

    private static void ApplyAccess(EnvironmentRecord e,OptionalJsonProperty<string> publicUrl,OptionalJsonProperty<string> internalUrl,OptionalJsonProperty<string> basePath,bool production,bool creating=false)
    {
        var settings=EnvironmentAccessAddressValidator.Normalize(new(publicUrl.IsSpecified?publicUrl.Value:e.GatewayPublicUrl,internalUrl.IsSpecified?internalUrl.Value:e.GatewayInternalUrl,basePath.IsSpecified?basePath.Value??"/":e.BasePath),production);
        var changed=e.GatewayPublicUrl!=settings.PublicOrigin||e.GatewayInternalUrl!=settings.InternalOrigin||e.BasePath!=settings.BasePath;
        e.GatewayPublicUrl=settings.PublicOrigin;e.GatewayInternalUrl=settings.InternalOrigin;e.BasePath=settings.BasePath;
        if(changed&&!creating)e.AccessAddressRevision=checked(e.AccessAddressRevision+1);
    }
    public async Task<OrganizationDto> OrganizationAsync(Guid id,ActorContext actor,CancellationToken ct=default)
    {
        var org=await db.Set<Organization>().AsNoTracking().SingleOrDefaultAsync(x=>x.Id==id,ct)??throw ScopeResolver.Missing();
        if(!await auth.CanAsync(actor,"organization.read",new("organization",id,new(id)),ct)) throw ScopeResolver.Missing();return Dto(org);
    }
    public Task<CommandResult<OrganizationDto>> CreateOrganizationAsync(SaveResourceRequest request,ActorContext actor,CancellationToken ct=default)=>commands.ExecuteAsync(actor,platform,"organization.create",async(_,token)=>{
        await Require(actor,"organization.write",platform,Guid.Empty,token);Validate(request.Code,request.Name,request.Status);
        var org=new Organization {Code=request.Code,Name=request.Name,Status=request.Status};db.Add(org);
        db.Add(new UserProjectScope {UserId=actor.UserId,OrganizationId=org.Id,AccessMode="read_write"});return new CommandResult<OrganizationDto>(Dto(org),RevisionTag.Format(org.Revision));
    },ct);
    public Task<CommandResult<OrganizationDto>> SaveOrganizationAsync(Guid id,SaveResourceRequest request,string? tag,ActorContext actor,CancellationToken ct=default)=>commands.ExecuteAsync(actor,new(id),"organization.update",async(_,token)=>{
        var org=await db.Set<Organization>().SingleOrDefaultAsync(x=>x.Id==id,token)??throw ScopeResolver.Missing();await Require(actor,"organization.write",new(id),id,token);RevisionTag.Require(tag,org.Revision);Validate(request.Code,request.Name,request.Status);
        if(request.Status=="Disabled" && await ActiveReleaseAsync(db.Set<EnvironmentRecord>().Where(e=>db.Set<Project>().Any(p=>p.Id==e.ProjectId&&p.OrganizationId==id)).Select(e=>e.Id),token)) throw new ApiException(409,"release_in_progress","组织中存在进行中的发布。");
        if(org.Status=="Disabled"&&request.Status=="Active") await GlobalCredentialInheritance.RequireSafeParentActivationAsync(db,id,null,token);
        org.Code=request.Code;org.Name=request.Name;org.Status=request.Status;org.Revision++;org.UpdatedAt=DateTimeOffset.UtcNow;return new CommandResult<OrganizationDto>(Dto(org),RevisionTag.Format(org.Revision));
    },ct);
    public async Task<CommandResult<ProjectDto>> CreateProjectAsync(Guid orgId,SaveResourceRequest request,ActorContext actor,CancellationToken ct=default)=>await commands.ExecuteAsync(actor,new(orgId),"project.create",async(_,token)=>{
        await Require(actor,"project.write",new(orgId),orgId,token);Validate(request.Code,request.Name,request.Status);var p=new Project {OrganizationId=orgId,Code=request.Code,Name=request.Name,Status=request.Status,OwnerUserId=actor.UserId};db.Add(p);return new CommandResult<ProjectDto>(Dto(p),RevisionTag.Format(p.Revision));
    },ct);
    public async Task<CommandResult<ProjectDto>> SaveProjectAsync(Guid id,SaveResourceRequest request,string? tag,ActorContext actor,CancellationToken ct=default)
    {
        var scope=await scopes.ProjectAsync(id,ct);return await commands.ExecuteAsync(actor,scope,"project.update",async(_,token)=>{
            var p=await db.Set<Project>().SingleAsync(x=>x.Id==id,token);await Require(actor,"project.write",scope,id,token);RevisionTag.Require(tag,p.Revision);Validate(request.Code,request.Name,request.Status);
            if(request.Status=="Disabled" && await ActiveReleaseAsync(db.Set<EnvironmentRecord>().Where(e=>e.ProjectId==id).Select(e=>e.Id),token)) throw new ApiException(409,"release_in_progress","项目中存在进行中的发布。");
            if(p.Status=="Disabled"&&request.Status=="Active") await GlobalCredentialInheritance.RequireSafeParentActivationAsync(db,scope.OrganizationId,id,token);
            p.Code=request.Code;p.Name=request.Name;p.Status=request.Status;p.Revision++;p.UpdatedAt=DateTimeOffset.UtcNow;return new CommandResult<ProjectDto>(Dto(p),RevisionTag.Format(p.Revision));
        },ct);
    }
    public async Task<CommandResult<EnvironmentDto>> CreateEnvironmentAsync(Guid projectId,CreateEnvironmentRequest request,ActorContext actor,CancellationToken ct=default)
    {
        var scope=await scopes.ProjectAsync(projectId,ct);return await commands.ExecuteAsync(actor,scope,"environment.create",async(_,token)=>{
            await Require(actor,"environment.write",scope,projectId,token);Validate(request.Code,request.Name,request.Status);await ValidateFlowAsync(request.ReleasePolicyId,scope.OrganizationId,token);
            if(request.Code.Length>32||request.Name.Length>64) throw new ApiException(422,"invalid_fields","环境编码或名称过长。");
            var e=new EnvironmentRecord {ProjectId=projectId,Code=request.Code,Name=request.Name,Status=request.Status,IsProduction=request.IsProduction,SortOrder=request.SortOrder,ReleasePolicyId=request.ReleasePolicyId};ApplyAccess(e,request.GatewayPublicUrl,request.GatewayInternalUrl,request.BasePath,request.IsProduction,true);ApplyGatewayVersion(e,request.ExpectedGatewayVersion);db.Add(e);
            // This row is created atomically with a new environment. It must never be
            // used to infer the origin of an environment that already existed.
            db.Add(new EnvironmentSecurityInitialization {EnvironmentId=e.Id,ProjectId=projectId,OrganizationId=scope.OrganizationId,State="FreshNonStrict",FreshProofId=Guid.NewGuid()});
            return new CommandResult<EnvironmentDto>(Dto(e),RevisionTag.Format(e.Revision));
        },(created,token)=>GlobalCredentialInheritance.InitializeNewAsync(db,created.Value.Id,scope,actor,token),ct);
    }
    public async Task<CommandResult<EnvironmentDto>> SaveEnvironmentAsync(Guid id,UpdateEnvironmentRequest request,string? tag,ActorContext actor,CancellationToken ct=default)
    {
        var scope=await scopes.EnvironmentAsync(id,ct);return await commands.ExecuteAsync(actor,scope,"environment.update",async(_,token)=>{
            await Require(actor,"environment.write",scope,id,token);var e=await db.Set<EnvironmentRecord>().FromSqlInterpolated($"SELECT * FROM environments WHERE id={id} FOR UPDATE").SingleAsync(token);RevisionTag.Require(tag,e.Revision);Validate(request.Code,request.Name,request.Status);await ValidateFlowAsync(request.ReleasePolicyId,scope.OrganizationId,token);
            if(request.Code.Length>32||request.Name.Length>64) throw new ApiException(422,"invalid_fields","环境编码或名称过长。");
            if((request.Status=="Disabled"||request.IsProduction!=e.IsProduction||request.ReleasePolicyId!=e.ReleasePolicyId) && await ActiveReleaseAsync(db.Set<EnvironmentRecord>().Where(x=>x.Id==id).Select(x=>x.Id),token)) throw new ApiException(409,"release_in_progress","发布进行中，不能停用环境或更改审批规则。");
            if(e.Status=="Disabled"&&request.Status=="Active") await GlobalCredentialInheritance.ReactivateAsync(db,e,scope.OrganizationId,actor,archiveWitness,token);
            ApplyGatewayVersion(e,request.ExpectedGatewayVersion);
            ApplyAccess(e,request.GatewayPublicUrl,request.GatewayInternalUrl,request.BasePath,request.IsProduction);
            e.Code=request.Code;e.Name=request.Name;e.Status=request.Status;e.IsProduction=request.IsProduction;e.SortOrder=request.SortOrder;e.ReleasePolicyId=request.ReleasePolicyId;e.Revision++;return new CommandResult<EnvironmentDto>(Dto(e),RevisionTag.Format(e.Revision));
        },ct);
    }
    private Task<bool> ActiveReleaseAsync(IQueryable<Guid> environments,CancellationToken ct)=>db.Set<ReleaseRecord>().AnyAsync(r=>environments.Contains(r.EnvironmentId)&&(r.Status=="WaitingApproval"||r.Status=="Ready"||r.Status=="Building"||r.Status=="Publishing"),ct);
    private async Task ValidateFlowAsync(Guid? id,Guid org,CancellationToken ct) {if(id is not null && !await db.Set<ApprovalFlow>().AnyAsync(f=>f.Id==id&&f.OrganizationId==org&&f.Enabled,ct)) throw new ApiException(422,"invalid_approval_flow","审批流程不存在或属于其他组织。");}
    public async Task<PageResult<UserDto>> UsersAsync(ActorContext actor,int page=1,int pageSize=50,CancellationToken ct=default)
    {
        await Require(actor,"user.manage",platform,Guid.Empty,ct);page=Math.Clamp(page,1,1000000);pageSize=Math.Clamp(pageSize,1,100);var query=db.Set<UserRecord>().AsNoTracking();var total=await query.CountAsync(ct);var list=await query.OrderBy(x=>x.Username).ThenBy(x=>x.Id).Skip((page-1)*pageSize).Take(pageSize).ToArrayAsync(ct);
        if(list.Length==0)return new([],total,page,pageSize);
        var ids=list.Select(u=>u.Id).ToArray();var roles=(await db.Set<UserRole>().AsNoTracking().Where(r=>ids.Contains(r.UserId)).Select(r=>new {r.UserId,r.RoleId}).ToArrayAsync(ct)).ToLookup(r=>r.UserId,r=>r.RoleId);
        var scopeCounts=await auth.CanAsync(actor,"scope.manage",new("user",Guid.Empty,platform),ct)
            ?await db.Set<UserProjectScope>().AsNoTracking().Where(g=>ids.Contains(g.UserId))
                .Select(g=>new{g.UserId,g.OrganizationId,g.ProjectId,g.EnvironmentId,Writable=g.AccessMode=="read_write" || g.AccessMode==ScopeMatcher.OrganizationAdministratorWrite})
                .Distinct().GroupBy(g=>g.UserId).Select(g=>new{Id=g.Key,Total=g.Count(),Write=g.Count(x=>x.Writable)}).ToDictionaryAsync(g=>g.Id,ct):null;
        var result=list.Select(u=>new UserDto(u.Id,u.Username,u.DisplayName,u.Email,u.Status,u.AuthSource,u.Revision,roles[u.Id].ToArray(),u.MustChangePassword,
            scopeCounts==null?null:scopeCounts.GetValueOrDefault(u.Id)?.Total??0,scopeCounts==null?null:scopeCounts.GetValueOrDefault(u.Id)?.Write??0)).ToArray();
        return new(result,total,page,pageSize);

    }
    public async Task<UserDto> UserAsync(Guid id,ActorContext actor,CancellationToken ct)
    {
        await Require(actor,"user.manage",platform,id,ct);
        var user=await db.Set<UserRecord>().AsNoTracking().SingleOrDefaultAsync(u=>u.Id==id,ct)??throw ScopeResolver.Missing();
        return await UserDtoAsync(user,ct);
    }
    private async Task<UserDto> UserDtoAsync(UserRecord u,CancellationToken ct)=>new(u.Id,u.Username,u.DisplayName,u.Email,u.Status,u.AuthSource,u.Revision,await db.Set<UserRole>().Where(r=>r.UserId==u.Id).Select(r=>r.RoleId).ToArrayAsync(ct),u.MustChangePassword);
    public Task<CommandResult<UserDto>> CreateUserAsync(CreateUserRequest request,ActorContext actor,CancellationToken ct=default)=>commands.ExecuteAsync(actor,platform,"user.create",async(_,token)=>{
        await Require(actor,"user.manage",platform,Guid.Empty,token);if(string.IsNullOrWhiteSpace(request.Username)||request.Username.Length>128||!Regex.IsMatch(request.Username,"^[A-Za-z0-9][A-Za-z0-9_.@+-]*$")||string.IsNullOrWhiteSpace(request.DisplayName)||request.DisplayName.Length>128) throw new ApiException(422,"invalid_fields","用户名或显示名称不合法。");
        var policy=await settings.SecurityAsync(token);
        PasswordPolicyValidator.Validate(request.Password,policy.PasswordMinLength,policy.PasswordComplexity);
        if(request.Email?.Length>256)throw new ApiException(422,"invalid_fields","邮箱不超过256字符。");
        var user=new UserRecord {Username=request.Username,DisplayName=request.DisplayName,Email=request.Email,MustChangePassword=true,SecurityStamp=Guid.NewGuid().ToString("N")};user.PasswordHash=passwords.HashPassword(user,request.Password);db.Add(user);return new CommandResult<UserDto>(new(user.Id,user.Username,user.DisplayName,user.Email,user.Status,user.AuthSource,user.Revision,[],user.MustChangePassword),RevisionTag.Format(user.Revision));
    },ct);
    public Task<CommandResult<UserDto>> SaveUserAsync(Guid id,UpdateUserRequest request,string? tag,ActorContext actor,CancellationToken ct=default)=>commands.ExecuteAsync(actor,platform,"user.update",async(_,token)=>{
        await Require(actor,"user.manage",platform,id,token);var user=await db.Set<UserRecord>().SingleOrDefaultAsync(x=>x.Id==id,token)??throw ScopeResolver.Missing();RevisionTag.Require(tag,user.Revision);
        if(string.IsNullOrWhiteSpace(request.DisplayName)||request.DisplayName.Length>128||request.Status is not ("Active" or "Disabled")||request.Email?.Length>256) throw new ApiException(422,"invalid_fields","用户字段不合法。");
        if(request.Status=="Disabled")
        {
            await ProtectAdminAsync(id,token);
            await ProtectOrganizationAdministratorsAsync(id,token);
        }
        user.DisplayName=request.DisplayName;user.Email=request.Email;user.Status=request.Status;user.Revision++;user.UpdatedAt=DateTimeOffset.UtcNow;if(user.Status=="Disabled") user.SecurityStamp=Guid.NewGuid().ToString("N");return new CommandResult<UserDto>(await UserDtoAsync(user,token),RevisionTag.Format(user.Revision));
    },ct);
    private async Task ProtectAdminAsync(Guid id,CancellationToken ct)
    {
        var admins=from u in db.Set<UserRecord>() join ur in db.Set<UserRole>() on u.Id equals ur.UserId join r in db.Set<Role>() on ur.RoleId equals r.Id where u.Status=="Active"&&r.IsSystem&&r.OrganizationId==null&&r.Code=="PlatformAdmin" select u.Id;
        if(await admins.AnyAsync(x=>x==id,ct)&&!await admins.AnyAsync(x=>x!=id,ct)) throw new ApiException(409,"last_platform_admin","不能停用或撤销最后一位平台管理员。");
        await localAdministrators.ProtectRemovalAsync(id,ct);
    }
    private async Task ProtectOrganizationAdministratorsAsync(Guid userId, CancellationToken ct,
        Guid[]? retainedRoleIds = null, Guid[]? retainedOrganizationIds = null, Guid? onlyOrganization = null)
    {
        var activeGrants = SsoAdmission.ActiveOrganizationGrants(db);
        var usableSsoAccounts = from identity in db.Set<UserExternalIdentity>()
                                join provider in db.Set<SsoProvider>() on identity.ProviderId equals provider.Id
                                where identity.Enabled && provider.Enabled && identity.Issuer == provider.Issuer &&
                                    (provider.OrganizationId == null || activeGrants.Any(grant =>
                                        grant.UserId == identity.UserId && grant.OrganizationId == provider.OrganizationId))
                                select identity.UserId;
        var adminRoles=AdministratorRoles();
        var administrators = from grant in db.Set<UserProjectScope>()
                             join user in db.Set<UserRecord>() on grant.UserId equals user.Id
                             join assignment in db.Set<UserRole>() on user.Id equals assignment.UserId
                             join role in adminRoles on assignment.RoleId equals role.Id
                             where user.Status == "Active" && grant.ProjectId == null && grant.EnvironmentId == null
                                 && (grant.AccessMode == "read_write" || grant.AccessMode == ScopeMatcher.OrganizationAdministratorWrite)
                                 && (role.OrganizationId == null || role.OrganizationId == grant.OrganizationId)
                             select new
                             {
                                 grant.UserId, grant.OrganizationId, assignment.RoleId, user.MustChangePassword,
                                 CanSignIn = user.AuthSource == "local" && user.PasswordHash != null && user.PasswordHash != ""
                                     || user.AuthSource == "sso" && user.PasswordHash == null && usableSsoAccounts.Contains(user.Id)
                             };

        // The governance transaction lock covers both the old assignments and the pending write.
        var lost = administrators.Where(member => member.UserId == userId);
        if(onlyOrganization.HasValue)lost=lost.Where(member=>member.OrganizationId==onlyOrganization.Value);
        if (retainedRoleIds is { Length: > 0 })
            lost = lost.Where(member => !adminRoles.Any(role => retainedRoleIds.Contains(role.Id)
                && (role.OrganizationId==null || role.OrganizationId==member.OrganizationId)));
        if (retainedOrganizationIds is { Length: > 0 })
            lost = lost.Where(member => !retainedOrganizationIds.Contains(member.OrganizationId));

        // A ready administrator needs a ready successor. An administrator who can recover
        // by changing their password may hand over to another recoverable administrator.
        if (await lost.AnyAsync(member => !administrators.Any(other => other.UserId != userId
                && other.OrganizationId == member.OrganizationId && other.CanSignIn
                && (member.MustChangePassword || !other.MustChangePassword)), ct))
            throw new ApiException(409, "last_organization_admin", "请先为该组织指定另一名可以履职的组织管理员。");
    }
    public Task<CommandResult<UserDto>> AssignRolesAsync(Guid id,AssignRolesRequest request,string? tag,ActorContext actor,CancellationToken ct=default)=>commands.ExecuteAsync(actor,platform,"user.roles",async(_,token)=>{
        await Require(actor,"user.manage",platform,id,token);var user=await db.Set<UserRecord>().SingleOrDefaultAsync(x=>x.Id==id,token)??throw ScopeResolver.Missing();RevisionTag.Require(tag,user.Revision);
        var ids=request.RoleIds.Distinct().ToArray();var roles=await db.Set<Role>().Where(r=>ids.Contains(r.Id)).ToArrayAsync(token);if(roles.Length!=ids.Length) throw new ApiException(422,"invalid_role","角色不存在。");
        if(!roles.Any(r=>r.Code=="PlatformAdmin"&&r.IsSystem&&r.OrganizationId==null)) await ProtectAdminAsync(id,token);
        await ProtectOrganizationAdministratorsAsync(id, token, retainedRoleIds: ids);
        await RemoveRevokedAdministratorGrantsAsync(id,ids,token);
        db.RemoveRange(await db.Set<UserRole>().Where(x=>x.UserId==id&&!ids.Contains(x.RoleId)).ToArrayAsync(token));var old=await db.Set<UserRole>().Where(x=>x.UserId==id).Select(x=>x.RoleId).ToArrayAsync(token);
        foreach(var role in ids.Except(old)) db.Add(new UserRole {UserId=id,RoleId=role});user.Revision++;return new CommandResult<UserDto>(new(user.Id,user.Username,user.DisplayName,user.Email,user.Status,user.AuthSource,user.Revision,ids),RevisionTag.Format(user.Revision));
    },ct);
    public async Task<IReadOnlyList<ScopeGrantDto>> UserScopesAsync(Guid id,ActorContext actor,CancellationToken ct=default)
    {await Require(actor,"scope.manage",platform,id,ct);return await db.Set<UserProjectScope>().Where(x=>x.UserId==id && x.AccessMode!=ScopeMatcher.OrganizationAdministratorWrite).Select(x=>new ScopeGrantDto(new(x.OrganizationId,x.ProjectId,x.EnvironmentId),x.AccessMode)).ToArrayAsync(ct);}
    public Task<CommandResult<IReadOnlyList<ScopeGrantDto>>> SaveScopesAsync(Guid id,SaveScopesRequest request,string? tag,ActorContext actor,CancellationToken ct=default)=>commands.ExecuteAsync(actor,platform,"user.scopes",async(_,token)=>{
        await Require(actor,"scope.manage",platform,id,token);var user=await db.Set<UserRecord>().SingleOrDefaultAsync(x=>x.Id==id,token)??throw ScopeResolver.Missing();RevisionTag.Require(tag,user.Revision);
        foreach(var grant in request.Scopes)
        {
            var s=grant.Scope;if(grant.AccessMode is not ("read" or "read_write")||s.OrganizationId==Guid.Empty||s.EnvironmentId is not null&&s.ProjectId is null||!await db.Set<Organization>().AnyAsync(o=>o.Id==s.OrganizationId,token)) throw new ApiException(422,"invalid_scope","数据范围不合法。");
            if(s.ProjectId is Guid p && (await scopes.ProjectAsync(p,token)).OrganizationId!=s.OrganizationId) throw new ApiException(422,"invalid_scope","项目不属于组织。");
            if(s.EnvironmentId is Guid e && (await scopes.EnvironmentAsync(e,token))!=s) throw new ApiException(422,"invalid_scope","环境不属于项目。");
        }
        var appointmentOrganizations=await db.Set<UserProjectScope>().Where(g=>g.UserId==id && g.AccessMode==ScopeMatcher.OrganizationAdministratorWrite)
            .Select(g=>g.OrganizationId).ToArrayAsync(token);
        var retainedOrganizations = request.Scopes
            .Where(grant => grant.Scope.ProjectId == null && grant.Scope.EnvironmentId == null && ScopeMatcher.CanWrite(grant.AccessMode))
            .Select(grant => grant.Scope.OrganizationId).Concat(appointmentOrganizations).Distinct().ToArray();
        await ProtectOrganizationAdministratorsAsync(id, token, retainedOrganizationIds: retainedOrganizations);
        db.RemoveRange(await db.Set<UserProjectScope>().Where(x=>x.UserId==id && x.AccessMode!=ScopeMatcher.OrganizationAdministratorWrite).ToArrayAsync(token));foreach(var g in request.Scopes.Distinct()) db.Add(new UserProjectScope {UserId=id,OrganizationId=g.Scope.OrganizationId,ProjectId=g.Scope.ProjectId,EnvironmentId=g.Scope.EnvironmentId,AccessMode=g.AccessMode});user.Revision++;
        return new CommandResult<IReadOnlyList<ScopeGrantDto>>(request.Scopes,RevisionTag.Format(user.Revision));
    },ct);
    public async Task<RoleDirectoriesDto> RoleDirectoriesAsync(ActorContext actor, CancellationToken ct = default)
    {
        var canManagePlatformRoles = await auth.CanAsync(actor, "role.manage", new("role", Guid.Empty, platform), ct);
        var scopes = new CollectionAuthorizationQuery(db).Scopes(actor, "role.manage")
            .Where(s => s.ProjectId == null && s.EnvironmentId == null);
        var organizations = await db.Set<Organization>().AsNoTracking()
            .Where(org => scopes.Any(s => s.OrganizationId == org.Id))
            .OrderBy(org => org.Name).ThenBy(org => org.Id)
            .Select(org => new RoleDirectoryOrganizationDto(org.Id, org.Name)).ToArrayAsync(ct);
        return new(canManagePlatformRoles, organizations);
    }

    private async Task<ScopeRef> RequireRoleCatalogAsync(ActorContext actor, Guid? organizationId, CancellationToken ct)
    {
        if (organizationId == Guid.Empty)
            throw new ApiException(422, "invalid_scope", "组织 ID 无效。");
        var scope = organizationId is Guid id ? new ScopeRef(id) : platform;
        await Require(actor, "role.manage", scope, scope.OrganizationId, ct);
        return scope;
    }

    public Task<IReadOnlyList<RoleDto>> RolesAsync(ActorContext actor, CancellationToken ct = default) =>
        RolesAsync(actor, null, ct);

    public async Task<IReadOnlyList<RoleDto>> RolesAsync(ActorContext actor, Guid? organizationId, CancellationToken ct)
    {
        await RequireRoleCatalogAsync(actor, organizationId, ct);
        var roles = db.Set<Role>().AsNoTracking();
        if (organizationId.HasValue)
            roles = roles.Where(r => r.OrganizationId == organizationId);

        var permissions = from grant in db.Set<RolePermission>()
                          join permission in db.Set<Permission>() on grant.PermissionId equals permission.Id
                          select new { grant.RoleId, permission.Code };
        return await roles.OrderBy(r => r.Name).ThenBy(r => r.Id)
            .Select(r => new RoleDto(r.Id, r.Code, r.Name, r.OrganizationId, r.IsSystem, r.Revision,
                permissions.Where(p => p.RoleId == r.Id).OrderBy(p => p.Code).Select(p => p.Code).ToArray(),
                db.Set<UserRole>().Count(assignment=>assignment.RoleId==r.Id)))
            .ToArrayAsync(ct);
    }
    private async Task<RoleDto> RoleDtoAsync(Role r,CancellationToken ct)=>new(r.Id,r.Code,r.Name,r.OrganizationId,r.IsSystem,r.Revision,await(from rp in db.Set<RolePermission>() join p in db.Set<Permission>() on rp.PermissionId equals p.Id where rp.RoleId==r.Id select p.Code).ToArrayAsync(ct));
    public Task<CommandResult<RoleDto>> CreateRoleAsync(SaveRoleRequest request,ActorContext actor,CancellationToken ct=default)=>commands.ExecuteAsync(actor,request.OrganizationId is Guid o?new(o):platform,"role.create",async(_,token)=>{
        var scope=request.OrganizationId is Guid org?new ScopeRef(org):platform;await Require(actor,"role.manage",scope,Guid.Empty,token);Validate(request.Code,request.Name);
        var role=new Role {Code=request.Code,Name=request.Name,OrganizationId=request.OrganizationId,IsSystem=false};db.Add(role);return new CommandResult<RoleDto>(new(role.Id,role.Code,role.Name,role.OrganizationId,false,role.Revision,[]),RevisionTag.Format(role.Revision));
    },ct);
    public async Task<CommandResult<RoleDto>> SaveRoleAsync(Guid id,SaveRoleRequest request,string? tag,ActorContext actor,CancellationToken ct=default)
    {
        var existing=await db.Set<Role>().AsNoTracking().SingleOrDefaultAsync(x=>x.Id==id,ct)??throw ScopeResolver.Missing();var scope=existing.OrganizationId is Guid org?new ScopeRef(org):platform;
        return await commands.ExecuteAsync(actor,scope,"role.update",async(_,token)=>{await Require(actor,"role.manage",scope,id,token);var r=await db.Set<Role>().SingleAsync(x=>x.Id==id,token);RevisionTag.Require(tag,r.Revision);if(r.IsSystem) throw new ApiException(409,"system_role_immutable","系统角色请复制后修改。");if(request.OrganizationId!=r.OrganizationId) throw new ApiException(422,"role_scope_immutable","不能改变角色所属组织。");Validate(request.Code,request.Name);r.Code=request.Code;r.Name=request.Name;r.Revision++;return new CommandResult<RoleDto>(await RoleDtoAsync(r,token),RevisionTag.Format(r.Revision));},ct);
    }
    public async Task<CommandResult<RoleDto>> PermissionsAsync(Guid id,AssignPermissionsRequest request,string? tag,ActorContext actor,CancellationToken ct=default)
    {
        var existing=await db.Set<Role>().AsNoTracking().SingleOrDefaultAsync(x=>x.Id==id,ct)??throw ScopeResolver.Missing();var scope=existing.OrganizationId is Guid org?new ScopeRef(org):platform;
        return await commands.ExecuteAsync(actor,scope,"role.permissions",async(_,token)=>{
            await Require(actor,"role.manage",scope,id,token);var r=await db.Set<Role>().SingleAsync(x=>x.Id==id,token);RevisionTag.Require(tag,r.Revision);if(r.IsSystem) throw new ApiException(409,"system_role_immutable","系统角色请复制后配置权限。");
            var codes=request.Permissions.Distinct().ToArray();var permissions=await db.Set<Permission>().Where(p=>codes.Contains(p.Code)).ToArrayAsync(token);if(permissions.Length!=codes.Length) throw new ApiException(422,"invalid_permission","存在未知权限。");
            // An organization administrator cannot grant a functional permission they do not hold in this scope.
            foreach(var code in codes) await Require(actor,code,scope,id,token);
            var assigned=await db.Set<RolePermission>().Where(x=>x.RoleId==id).ToArrayAsync(token);var ids=permissions.Select(p=>p.Id).ToArray();db.RemoveRange(assigned.Where(x=>!ids.Contains(x.PermissionId)));foreach(var p in permissions.Where(p=>!assigned.Any(a=>a.PermissionId==p.Id))) db.Add(new RolePermission {RoleId=id,PermissionId=p.Id});r.Revision++;
            return new CommandResult<RoleDto>(new(r.Id,r.Code,r.Name,r.OrganizationId,r.IsSystem,r.Revision,codes),RevisionTag.Format(r.Revision));
        },ct);
    }
    public async Task DeleteRoleAsync(Guid id,string? tag,ActorContext actor,CancellationToken ct=default)
    {
        var r=await db.Set<Role>().AsNoTracking().SingleOrDefaultAsync(x=>x.Id==id,ct)??throw ScopeResolver.Missing();var scope=r.OrganizationId is Guid org?new ScopeRef(org):platform;
        await commands.ExecuteAsync(actor,scope,"role.delete",async(_,token)=>{await Require(actor,"role.manage",scope,id,token);var role=await db.Set<Role>().SingleAsync(x=>x.Id==id,token);RevisionTag.Require(tag,role.Revision);if(role.IsSystem||await db.Set<UserRole>().AnyAsync(x=>x.RoleId==id,token)) throw new ApiException(409,"role_in_use","系统角色或已分配角色不能删除。");db.RemoveRange(await db.Set<RolePermission>().Where(x=>x.RoleId==id).ToArrayAsync(token));db.Remove(role);return true;},ct);
    }
    public async Task<object> PermissionDictionaryAsync(ActorContext actor, CancellationToken ct = default) =>
        await PermissionDictionaryAsync(actor, null, ct);

    public async Task<IReadOnlyList<PermissionDefinitionDto>> PermissionDictionaryAsync(ActorContext actor, Guid? organizationId, CancellationToken ct)
    {
        var scope = await RequireRoleCatalogAsync(actor, organizationId, ct);
        // role.manage already requires writable access at the organization level.
        var permissions = organizationId.HasValue ? auth.FunctionalPermissions(actor, scope).Distinct() : db.Set<Permission>();
        return await permissions.AsNoTracking().OrderBy(p => p.Module).ThenBy(p => p.Code)
            .Select(p => new PermissionDefinitionDto(p.Id, p.Code, p.Module, p.Name, p.Description))
            .ToArrayAsync(ct);
    }
    public async Task<AuditPageDto> AuditAsync(ActorContext actor,int page=1,int pageSize=50,CancellationToken ct=default,string? traceId=null,string? resourceId=null)
    {
        page=Math.Clamp(page,1,1000000);pageSize=Math.Clamp(pageSize,1,100);var query=await auditAccess.QueryAsync(actor,traceId,resourceId,ct);
        return new(await query.OrderByDescending(x=>x.Id).Skip((page-1)*pageSize).Take(pageSize).Select(x=>new AuditDto(x.Id,x.OrganizationId,x.ProjectId,x.EnvironmentId,x.UserId,x.Action,x.ResourceType,x.ResourceId,x.BeforeJson,x.AfterJson,x.Ip==null?null:x.Ip.ToString(),x.TraceId,x.CreatedAt)).ToArrayAsync(ct),await query.CountAsync(ct),page,pageSize,(await settings.AuditAsync(ct)).AuditExportEnabled);
    }
}
