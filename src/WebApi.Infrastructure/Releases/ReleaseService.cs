using WebApi.Infrastructure.Comparisons;
using WebApi.Infrastructure.Gateway;
using WebApi.Domain.Policies;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Common;
using WebApi.Contracts.Releases;
using WebApi.Contracts.Security;
using WebApi.Contracts.Applications;
using WebApi.Domain.Releases;
using WebApi.Infrastructure.Commands;
using WebApi.Infrastructure.Governance;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Security;
namespace WebApi.Infrastructure.Releases;
public sealed partial class ReleaseService(WebApiDbContext db,AuthorizationService auth,ScopeResolver scopes,AuditedCommandExecutor commands,IdempotentCommandExecutor idempotency,CommandRequestContext requestContext,ReleaseCandidateBuilder candidates,VersionRiskReviewService reviews,PublishSettings publishSettings,ApprovalEligibilityService approvalEligibility,ReleaseListReader listReader,ReleaseAccessContextService accessContexts,WebApi.Infrastructure.Delivery.DeliveryReleaseGuard deliveryGuard,HistoricalSnapshotService history,SnapshotCompiler compiler,TimeProvider? clock=null)
{
    private readonly GovernedRollbackCandidate governedRollback = new(history, candidates, compiler);

    public async Task<ScopeRef> ReadScopeAsync(Guid id,ActorContext actor,CancellationToken ct=default)
    {var r=await db.Set<ReleaseRecord>().AsNoTracking().SingleOrDefaultAsync(r=>r.Id==id,ct)??throw ScopeResolver.Missing();var scope=await scopes.EnvironmentAsync(r.EnvironmentId,ct);if(!await auth.CanAsync(actor,"release.read",new("release",id,scope),ct)) throw ScopeResolver.Missing();return scope;}
    internal static bool IsCurrentDeployment(ReleaseRecord release, long? desiredVersion, long sequence) =>
        release.DeploymentSequence > 0 && release.DeploymentSequence == sequence &&
        release.ToConfigVersion > 0 && release.ToConfigVersion == desiredVersion;

    public async Task<ReleaseDto> DtoAsync(ReleaseRecord r,CancellationToken ct,ActorContext? actor=null)
    {
        FrozenCandidateView? view=null;string? hash=null;
        if(r.CandidateBytes is not null&&r.ApprovalPolicy is not null)
        {var c=JsonSerializer.Deserialize<FrozenReleaseCandidate>(r.CandidateBytes,CanonicalJson.Options)!;view=await AuthorizedViewAsync(c,actor,ct);hash=Convert.ToHexStringLower(SHA256.HashData(r.CandidateBytes));}
        var rules=r.ApprovalPolicy is null?Array.Empty<ApprovalRule>():JsonSerializer.Deserialize<ApprovalRule[]>(r.ApprovalPolicy,CanonicalJson.Options)!;
        var tasks=await db.Set<ApprovalTask>().Where(t=>t.ReleaseId==r.Id).OrderBy(t=>t.StepOrder).ThenBy(t=>t.Id).ToArrayAsync(ct);
        var targetEntities=await db.Set<ReleaseTarget>().AsNoTracking().Where(t=>t.ReleaseId==r.Id).ToArrayAsync(ct);var acks=await db.Set<GatewayAck>().AsNoTracking().Where(a=>a.ReleaseId==r.Id).ToArrayAsync(ct);
        var eligibility=actor is null?null:await approvalEligibility.EvaluateAsync(r,await scopes.EnvironmentAsync(r.EnvironmentId,ct),actor,ct);
        var entry=await accessContexts.ProjectAsync(r,actor,ct);var environment=await db.Set<EnvironmentRecord>().AsNoTracking().SingleAsync(x=>x.Id==r.EnvironmentId,ct);
        var applicant=await db.Set<UserRecord>().AsNoTracking().Where(u=>u.Id==r.RequestedBy).Select(u=>u.DisplayName).SingleOrDefaultAsync(ct);
        return new(r.Id,r.EnvironmentId,r.ReleaseNo,r.Status,r.ReleaseType,r.RequestedBy,r.CreatedAt,r.BaselineConfigVersion,r.ToConfigVersion,r.DeploymentSequence,r.RollbackOf,view,hash,tasks.Select(t=>new ApprovalTaskDto(t.Id,t.StepOrder,rules.Single(x=>x.StepOrder==t.StepOrder).RoleCode,t.Status,t.AssigneeUserId,t.Comment,t.ActedAt)).ToArray(),targetEntities.Select(t=>{var ack=acks.SingleOrDefault(a=>a.NodeId==t.NodeId);return new ReleaseTargetDto(t.NodeId,t.InstanceId,ack?.Success==true,ack?.ConfigVersion,ack?.DeploymentSequence,ack?.ErrorCode);}).ToArray(),r.FailureCode is null?Array.Empty<string>():[r.FailureCode],r.RecoveryOf,eligibility,entry,environment.GatewayPublicUrl,entry is not null&&entry.AccessAddressRevision!=environment.AccessAddressRevision,environment.BasePath,await deliveryGuard.TraceAsync(r,actor,ct),applicant)
        {
            IsCurrentDeployment = IsCurrentDeployment(r, environment.DesiredConfigVersion, environment.DeploymentSequence)
        };
    }
    internal static FrozenCandidateView SafeView(FrozenReleaseCandidate c)=>new(c.Versions,c.Routes,c.Clusters,c.Applications.Select(a=>new FrozenApplicationView(a.Application,a.Credentials.Select(k=>new CredentialDto(k.Id,a.Application.Id,k.AccessKey,k.SecretLast4,k.Status,k.ValidFrom,k.ExpiresAt,null,null,k.Revision)).ToArray(),a.Permissions)).ToArray(),c.ResourceRevisions,c.Policies,c.Bindings,RiskReviews:c.RiskReviewReferences?.Select(r=>r.Summary with {Comment=null}).ToArray(),SharedCredentialImpact:c.SharedCredentialImpact,GovernedRollback:c.GovernedRollback);
    private async Task<FrozenCandidateView> AuthorizedViewAsync(FrozenReleaseCandidate c,ActorContext? actor,CancellationToken ct)
    {
        var view=SafeView(c);if(actor is null||c.RiskReviewReferences is not {Count:>0})return view;
        var summaries=new List<WebApi.Contracts.Comparisons.RiskReviewSummaryDto>();
        foreach(var reference in c.RiskReviewReferences){var visible=false;try{var actual=await scopes.ApiAsync(reference.ApiId,ct);if(actual.OrganizationId==c.OrganizationId&&actual.ProjectId==c.ProjectId){visible=true;foreach(var permission in new[]{"api.read","api.version.read","api.schema.read"})visible&=await auth.CanAsync(actor,permission,new("api",reference.ApiId,actual),ct);}}catch(ApiException e)when(e.Status==404){}summaries.Add(reference.Summary with {Comment=visible?reference.Summary.Comment:null});}
        return view with {RiskReviews=summaries};
    }
    public async Task<FrozenCandidateView> PreviewAsync(Guid id,ActorContext actor,CancellationToken ct=default)
    {
        var scope=await ReadScopeAsync(id,actor,ct);
        return await commands.ExecuteAsync(actor,scope,"release.preview",async(_,token)=>{
            await auth.RequireAsync(actor,"release.read",new("release",id,scope),token);var r=await db.Set<ReleaseRecord>().AsNoTracking().SingleAsync(r=>r.Id==id,token);
            if(r.CandidateBytes is null) throw new ApiException(409,"candidate_unavailable","发布候选不可用。");
            if(r.ReleaseType=="rollback"||r.ApprovalPolicy is not null) return await AuthorizedViewAsync(JsonSerializer.Deserialize<FrozenReleaseCandidate>(r.CandidateBytes,CanonicalJson.Options)!,actor,token);
            var stored=JsonSerializer.Deserialize<CreateReleaseRequest>(r.CandidateBytes,CanonicalJson.Options)!;
            var baseline=await db.Set<EnvironmentRecord>().Where(e=>e.Id==r.EnvironmentId).Select(e=>e.DesiredConfigVersion??0).SingleAsync(token);
            var candidate=await candidates.PreviewAsync(r.EnvironmentId,new(baseline,stored.VersionIds),token);
            candidate=candidate with {RiskReviewReferences=await reviews.ResolveReferencesAsync(scope,stored.VersionIds,stored.RiskReviewIds,actor,token)};
            return await AuthorizedViewAsync(candidate,actor,token) with {PreconditionsCurrent=stored.BaseConfigVersion==baseline&&ReleaseCandidateBuilder.RevisionsCurrent(stored.ResourceRevisions,candidate.ResourceRevisions)};
        },ct);
    }
    public async Task<FrozenCandidateView> PreviewSelectionAsync(Guid environmentId,PreviewReleaseRequest request,ActorContext actor,CancellationToken ct=default)
    {
        var scope=await scopes.EnvironmentAsync(environmentId,ct);
        return await commands.ExecuteAsync(actor,scope,"release.selection.preview",async(_,token)=>{
            await auth.RequireAsync(actor,"release.read",new("environment",environmentId,scope),token);
            return SafeView(await candidates.PreviewAsync(environmentId,request,token)) with {PreconditionsCurrent=true};
        },ct);
    }
    public Task<ReleaseDto> RefreshPreconditionsAsync(Guid id,RefreshReleasePreconditionsRequest request,ActorContext actor,CancellationToken ct=default)=>RunCommandAsync(id,actor,"release.refresh-preconditions","release.create",request,async(r,_,token)=>{
        ReleaseStateMachine.Require(r.Status,"Draft");if(r.RequestedBy!=actor.UserId) throw new ApiException(403,"not_applicant","仅申请人可刷新草稿。");
        if(r.ReleaseType!="publish"||r.ApprovalPolicy is not null) throw new ApiException(409,"frozen_candidate","该候选不能刷新工作修订。");
        var stored=JsonSerializer.Deserialize<CreateReleaseRequest>(r.CandidateBytes!,CanonicalJson.Options)!;
        var refreshed=stored with {ResourceRevisions=request.ResourceRevisions};await candidates.BuildAsync(r.EnvironmentId,refreshed,token,actor);
        r.CandidateBytes=CanonicalJson.Serialize(refreshed);return await DtoAsync(r,token);
    },ct);
    public async Task<ReleaseDto> GetAsync(Guid id,ActorContext actor,CancellationToken ct=default) {await ReadScopeAsync(id,actor,ct);return await DtoAsync(await db.Set<ReleaseRecord>().AsNoTracking().SingleAsync(r=>r.Id==id,ct),ct,actor);}
    public async Task<PageResult<ReleaseDto>> ListAsync(Guid envId,ActorContext actor,int page,int size,CancellationToken ct=default,bool successfulOnly=false)
    {
        var scope=await scopes.EnvironmentAsync(envId,ct);if(!await auth.CanAsync(actor,"release.read",new("environment",envId,scope),ct)) throw ScopeResolver.Missing();
        page=Math.Clamp(page,1,1000000);size=Math.Clamp(size,1,100);
        var query=db.Set<ReleaseRecord>().AsNoTracking().Where(r=>r.EnvironmentId==envId);
        if(successfulOnly)query=query.Where(r=>r.Status=="Succeeded");
        var total=await query.CountAsync(ct);
        var rows=await query.OrderByDescending(r=>r.CreatedAt).ThenByDescending(r=>r.Id).Skip((page-1)*size).Take(size).ToArrayAsync(ct);
        return new(await listReader.ReadAsync(rows,actor,ct),total,page,size);
    }
    private async Task<ReleaseDto> RunCommandAsync(Guid id,ActorContext actor,string operation,string permission,object normalized,Func<ReleaseRecord,ScopeRef,CancellationToken,Task<ReleaseDto>> command,CancellationToken ct)
    {
        var original=await db.Set<ReleaseRecord>().AsNoTracking().SingleOrDefaultAsync(r=>r.Id==id,ct)??throw ScopeResolver.Missing();var scope=await scopes.EnvironmentAsync(original.EnvironmentId,ct);
        return await commands.ExecuteAsync(actor,scope,operation,async(_,token)=>{
            await auth.RequireAsync(actor,permission,new("release",id,scope),token);
            return await idempotency.ExecuteAsync(new(actor.UserId,scope,operation,requestContext.IdempotencyKey),CanonicalJson.Serialize(new {releaseId=id,request=normalized}),async inner=>await command(await db.Set<ReleaseRecord>().SingleAsync(r=>r.Id==id,inner),scope,inner),token);
        },ct);
    }
    public async Task<ReleaseDto> CreateAsync(Guid environmentId,CreateReleaseRequest request,ActorContext actor,CancellationToken ct=default)
    {
        var scope=await scopes.EnvironmentAsync(environmentId,ct);return await commands.ExecuteAsync(actor,scope,"release.create",async(_,token)=>{
            await auth.RequireAsync(actor,"release.create",new("environment",environmentId,scope),token);await deliveryGuard.RequireNormalPublishAsync(environmentId,token);
            return await idempotency.ExecuteAsync(new(actor.UserId,scope,"release.create",requestContext.IdempotencyKey),CanonicalJson.Serialize(request),async inner=>{
                var initial=await candidates.BuildAsync(environmentId,request,inner,actor);var storedRequest=request with {ResourceRevisions=initial.ResourceRevisions};var release=new ReleaseRecord {EnvironmentId=environmentId,ReleaseNo="REL-"+Guid.NewGuid().ToString("N"),ReleaseType="publish",Status="Draft",RequestedBy=actor.UserId,BaselineConfigVersion=request.BaseConfigVersion,FromConfigVersion=request.BaseConfigVersion,CandidateBytes=CanonicalJson.Serialize(storedRequest)};db.Add(release);return await DtoAsync(release,inner);
            },token);
        },ct);
    }
    public Task<ReleaseDto> SubmitAsync(Guid id,ActorContext actor,CancellationToken ct=default)=>RunCommandAsync(id,actor,"release.submit","release.create",new {},async(r,scope,token)=>{
        ReleaseStateMachine.Require(r.Status,"Draft");if(r.RequestedBy!=actor.UserId) throw new ApiException(403,"not_applicant","仅申请人可提交。");await deliveryGuard.RequireReadyAsync(r,actor,token);
        var env=await db.Set<EnvironmentRecord>().AsNoTracking().SingleAsync(e=>e.Id==r.EnvironmentId,token);FrozenReleaseCandidate candidate;
        if(r.ReleaseType=="rollback") {if((env.DesiredConfigVersion??0)!=r.BaselineConfigVersion) throw new ApiException(409,"stale_baseline","回滚基线已变化。");candidate=JsonSerializer.Deserialize<FrozenReleaseCandidate>(r.CandidateBytes!,CanonicalJson.Options)!;}
        else {var input=JsonSerializer.Deserialize<CreateReleaseRequest>(r.CandidateBytes!,CanonicalJson.Options)!;candidate=await candidates.BuildAsync(r.EnvironmentId,input,token,actor);}
        if (candidate.GovernedRollback is not null)
        {
            await auth.RequireAsync(actor, "release.rollback", new("release", id, scope), token);
            await auth.RequireAsync(actor, "gateway.config.read", new("environment", env.Id, scope), token);
            await governedRollback.RequireCurrentAsync(r, env, candidate, token);
        }
        else if(r.ReleaseType=="rollback") {
            var schema=(await history.ReadAsync(r.EnvironmentId,r.ToConfigVersion,token)).Snapshot.SchemaVersion;
            if(schema is "2.2" or "2.3") await SnapshotSchemaCapabilities.RequireOnlineSchemaAsync(db,publishSettings,r.EnvironmentId,schema,token);
        }
        return await FreezeApprovalAsync(r,scope,env,candidate,token);
    },ct);
    internal async Task<ReleaseDto> FreezeApprovalAsync(ReleaseRecord r,ScopeRef scope,EnvironmentRecord env,FrozenReleaseCandidate candidate,CancellationToken token,PipelineApprovalProfile? pipelineApproval=null)
    {
        if(db.Database.CurrentTransaction is null)throw new InvalidOperationException("Approval freeze requires the owning business transaction.");
        var rules=Array.Empty<ApprovalRule>();if(pipelineApproval is not null)
        {
            rules=(await RequirePipelineApprovalAsync(db,scope.OrganizationId,env,pipelineApproval,token)).ToArray();foreach(var rule in rules)for(var n=0;n<rule.RequiredCount;n++)db.Add(new ApprovalTask{FlowId=pipelineApproval.FlowId,ReleaseId=r.Id,StepOrder=rule.StepOrder,Status="Pending"});r.Status="WaitingApproval";
        }else if(env.IsProduction)
        {
            if(env.ReleasePolicyId is not Guid flowId) throw new ApiException(422,"approval_policy_required","生产环境必须配置两级审批流程。");var flow=await db.Set<ApprovalFlow>().AsNoTracking().SingleOrDefaultAsync(f=>f.Id==flowId&&f.OrganizationId==scope.OrganizationId&&f.Enabled,token)??throw new ApiException(422,"invalid_approval_policy","生产审批流程不可用。");
            rules=await db.Set<ApprovalStep>().Where(s=>s.FlowId==flowId).OrderBy(s=>s.StepOrder).Select(s=>new ApprovalRule(s.StepOrder,s.RoleCode,s.RequiredCount)).ToArrayAsync(token);ValidateRules(rules);
            foreach(var rule in rules) for(var n=0;n<rule.RequiredCount;n++) db.Add(new ApprovalTask {FlowId=flow.Id,ReleaseId=r.Id,StepOrder=rule.StepOrder,Status="Pending"});r.Status="WaitingApproval";
        }else r.Status="Ready";
        if(r.Status=="WaitingApproval"){
            var started=(clock??TimeProvider.System).GetUtcNow();
            r.ApprovalStartedAt=started;
            r.ApprovalDueAt=publishSettings.ApprovalSlaHours is int hours?started.AddHours(hours):null;
        }
        r.CandidateBytes=CanonicalJson.Serialize(candidate);r.ApprovalPolicy=JsonSerializer.Serialize(rules,CanonicalJson.Options);
        ReleaseVersionPublication.CaptureItems(db,r,candidate);
        // Return pending tasks from tracked entries as well as committed records.
        return await DtoWithPendingAsync(r,rules,token);
    }
    private async Task<ReleaseDto> DtoWithPendingAsync(ReleaseRecord r,IReadOnlyList<ApprovalRule> rules,CancellationToken ct)
    {var dto=await DtoAsync(r,ct);var added=db.ChangeTracker.Entries<ApprovalTask>().Where(e=>e.State==EntityState.Added&&e.Entity.ReleaseId==r.Id).Select(e=>e.Entity).ToArray();return dto with {ApprovalSteps=dto.ApprovalSteps.Concat(added.Select(t=>new ApprovalTaskDto(t.Id,t.StepOrder,rules.Single(s=>s.StepOrder==t.StepOrder).RoleCode,t.Status,t.AssigneeUserId,t.Comment,t.ActedAt))).OrderBy(t=>t.StepOrder).ThenBy(t=>t.Id).ToArray()};}
    internal static async Task<IReadOnlyList<ApprovalRule>> RequirePipelineApprovalAsync(WebApiDbContext db,Guid organizationId,EnvironmentRecord env,PipelineApprovalProfile? frozen,CancellationToken ct)
    {
        if(frozen is null){if(env.IsProduction)throw new ApiException(409,"pipeline_approval_changed","生产阶段必须保留冻结的两级审批配置。");return [];}
        var flow=await db.Set<ApprovalFlow>().AsNoTracking().SingleOrDefaultAsync(f=>f.Id==frozen.FlowId&&f.OrganizationId==organizationId&&f.Enabled,ct);var rules=await db.Set<ApprovalStep>().AsNoTracking().Where(s=>s.FlowId==frozen.FlowId).OrderBy(s=>s.StepOrder).Select(s=>new ApprovalRule(s.StepOrder,s.RoleCode,s.RequiredCount)).ToArrayAsync(ct);
        if(flow is null||flow.Revision!=frozen.FlowRevision||(env.IsProduction&&env.ReleasePolicyId!=flow.Id)||rules.Length!=2||rules[0].StepOrder!=1||rules[1].StepOrder!=2||rules.Any(r=>r.RequiredCount is <1 or >5||string.IsNullOrWhiteSpace(r.RoleCode))||!CanonicalJson.Serialize(rules).AsSpan().SequenceEqual(CanonicalJson.Serialize(frozen.Rules)))throw new ApiException(409,"pipeline_approval_changed","阶段冻结的审批模板、修订、角色或席位已变化，请重新办理。");return rules;
    }
    private static void ValidateRules(IReadOnlyList<ApprovalRule> rules) {if(rules.Count!=2||rules[0].StepOrder!=1||rules[1].StepOrder!=2||rules.Any(r=>r.RequiredCount is <1 or >5||string.IsNullOrWhiteSpace(r.RoleCode))) throw new ApiException(422,"invalid_approval_policy","首期生产审批需要顺序1和2两级，每级1到5名独立审核人。");}
    private static void RequireExpectedApproval(ReleaseRecord release,ApprovalTask task,int? step,string? hash)
    {
        // Older API callers retain their contract; the inbox always sends both preconditions.
        if(step is null&&hash is null)return;
        if(step is null or <1||hash is null||hash.Length!=64)throw new ApiException(422,"invalid_approval_precondition","审批确认信息不完整。");
        if(task.StepOrder!=step||release.CandidateBytes is null||Convert.ToHexStringLower(SHA256.HashData(release.CandidateBytes))!=hash)throw new ApiException(409,"approval_step_changed","审批步骤或冻结候选已变化，请重新核对后发起操作。");
    }
    public Task<ReleaseDto> ApproveAsync(Guid id,string comment,ActorContext actor,CancellationToken ct=default,int? expectedStepOrder=null,string? expectedCandidateHash=null)=>RunCommandAsync(id,actor,"release.approve","approval.act",expectedStepOrder is null&&expectedCandidateHash is null?(object)new{comment}:new{comment,expectedStepOrder,expectedCandidateHash},async(r,scope,token)=>{
        if(comment.Length>10000) throw new ApiException(422,"comment_too_long","意见过长。");
        await deliveryGuard.RequireApprovalVisibilityAsync(r,actor,token);
        var task=await approvalEligibility.RequireTaskAsync(r,scope,actor,token);
        await deliveryGuard.RequireReadyAsync(r,actor,token);
        RequireExpectedApproval(r,task,expectedStepOrder,expectedCandidateHash);
        if (r.ReleaseType == "rollback" && r.CandidateBytes is { } bytes &&
            JsonSerializer.Deserialize<FrozenReleaseCandidate>(bytes, CanonicalJson.Options) is { GovernedRollback: not null } frozen)
        {
            var environment = await db.Set<EnvironmentRecord>().AsNoTracking().SingleAsync(item => item.Id == r.EnvironmentId, token);
            await governedRollback.RequireCurrentAsync(r, environment, frozen, token);
        }
        task.Status="Approved";task.AssigneeUserId=actor.UserId;task.Comment=comment;task.ActedAt=DateTimeOffset.UtcNow;
        var all=await db.Set<ApprovalTask>().Where(t=>t.ReleaseId==id).ToArrayAsync(token);if(all.All(t=>t.Status=="Approved")) {r.Status="Ready";r.ApprovedBy=actor.UserId;}await deliveryGuard.ProjectApprovalAsync(r,actor.UserId,token);return await DtoAsync(r,token);
    },ct);
    public Task<ReleaseDto> RejectAsync(Guid id,string comment,ActorContext actor,CancellationToken ct=default,int? expectedStepOrder=null,string? expectedCandidateHash=null)=>RunCommandAsync(id,actor,"release.reject","approval.act",expectedStepOrder is null&&expectedCandidateHash is null?(object)new{comment}:new{comment,expectedStepOrder,expectedCandidateHash},async(r,scope,token)=>{if(comment.Length>10000) throw new ApiException(422,"comment_too_long","意见过长。");await deliveryGuard.RequireApprovalVisibilityAsync(r,actor,token);await deliveryGuard.RequirePipelineExecutionAsync(r.Id,actor,token);var task=await approvalEligibility.RequireTaskAsync(r,scope,actor,token);RequireExpectedApproval(r,task,expectedStepOrder,expectedCandidateHash);task.Status="Rejected";task.AssigneeUserId=actor.UserId;task.Comment=comment;task.ActedAt=DateTimeOffset.UtcNow;r.Status="Rejected";r.CompletedAt=DateTimeOffset.UtcNow;await deliveryGuard.ProjectApprovalAsync(r,actor.UserId,token);return await DtoAsync(r,token);},ct);
    public Task<ReleaseDto> CancelAsync(Guid id,ActorContext actor,CancellationToken ct=default)=>RunCommandAsync(id,actor,"release.cancel","release.create",new {},async(r,_,token)=>{ReleaseStateMachine.Require(r.Status,"Draft","WaitingApproval","Ready");if(r.RequestedBy!=actor.UserId) throw new ApiException(403,"not_applicant","仅申请人可取消。");r.Status="Cancelled";r.CompletedAt=DateTimeOffset.UtcNow;await deliveryGuard.ProjectApprovalAsync(r,actor.UserId,token);return await DtoAsync(r,token);},ct);
}
