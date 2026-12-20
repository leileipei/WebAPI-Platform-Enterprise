using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Common;
using WebApi.Contracts.Policies;
using WebApi.Contracts.Releases;
using WebApi.Contracts.Runtime;
using WebApi.Contracts.Security;
using WebApi.Infrastructure.Governance;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Security;
namespace WebApi.Infrastructure.Policies;
public sealed class PolicyReferenceService(WebApiDbContext db,PolicyAccess access,PolicyReferenceReader reader)
{
    public async Task<PageResult<PolicyReferenceDto>> ListAsync(Guid id,ActorContext actor,int page,int pageSize,CancellationToken ct=default)
        => Pagination.Slice(await ReadVisibleAsync(id,actor,ct),page,pageSize);

    public async Task<PolicyReferenceSummaryDto> SummarizeAsync(Guid id,ActorContext actor,CancellationToken ct=default)
    {
        // The page and the summary must see exactly the same authorized sources.
        var visible=await ReadVisibleAsync(id,actor,ct);
        const int previewLimit=4;
        var preview=new List<PolicyReferenceDto>(previewLimit);
        int working=0,frozen=0,runtime=0;
        long? commonRevision=null;
        foreach(var reference in visible)
        {
            switch(reference.ReferenceKind)
            {
                case "Working": working++; break;
                case "FrozenRelease": frozen++; break;
                case "Runtime":
                    if(runtime==0) commonRevision=reference.SourceRevision;
                    else if(commonRevision!=reference.SourceRevision) commonRevision=null;
                    runtime++;
                    if(preview.Count<previewLimit) preview.Add(reference);
                    break;
            }
        }
        return new(visible.Count,working,frozen,runtime,commonRevision,preview);
    }

    private async Task<IReadOnlyList<PolicyReferenceDto>> ReadVisibleAsync(Guid id,ActorContext actor,CancellationToken ct)
    {
        var p=await db.Set<Policy>().AsNoTracking().SingleOrDefaultAsync(p=>p.Id==id,ct)??throw ScopeResolver.Missing();
        if(!await access.CanReadAsync(new(p.OrganizationId,p.ProjectId),actor,ct)) throw ScopeResolver.Missing();
        return await reader.ReadVisibleAsync(id,actor,ct);
    }

    public async Task<IReadOnlyList<PolicyReferenceDto>> FindProtectedAsync(Guid id,CancellationToken ct=default)
    {
        var p=await db.Set<Policy>().AsNoTracking().SingleOrDefaultAsync(p=>p.Id==id,ct)??throw ScopeResolver.Missing();var result=new List<PolicyReferenceDto>();
        result.AddRange(await (from binding in db.Set<RoutePolicyBinding>().AsNoTracking() join route in db.Set<ApiRoute>() on binding.RouteId equals route.Id join version in db.Set<ApiVersion>() on route.ApiVersionId equals version.Id where binding.PolicyId==id select new PolicyReferenceDto("Working",route.EnvironmentId,version.ApiId,route.Id,null,p.VersionNo,route.RouteName)).ToArrayAsync(ct));
        var environmentIds=await (from e in db.Set<EnvironmentRecord>() join project in db.Set<Project>() on e.ProjectId equals project.Id where project.OrganizationId==p.OrganizationId select e.Id).ToArrayAsync(ct);
        var frozen=await db.Set<ReleaseRecord>().AsNoTracking().Where(r=>environmentIds.Contains(r.EnvironmentId)&&r.CandidateBytes!=null&&((r.ApprovalPolicy!=null&&(r.Status=="WaitingApproval"||r.Status=="Ready"||r.Status=="Building"||r.Status=="Publishing"))||(r.ReleaseType=="rollback"&&r.Status=="Draft"))).ToArrayAsync(ct);
        foreach(var release in frozen) {
            var candidate=Read<FrozenReleaseCandidate>(release.CandidateBytes!);foreach(var policy in candidate.Policies.Where(policy=>(policy.SourcePolicyId??policy.Id)==id)) result.Add(new("FrozenRelease",release.EnvironmentId,null,null,release.ToConfigVersion==0?null:release.ToConfigVersion,policy.Revision,release.ReleaseNo));
        }
        var desired=await db.Set<EnvironmentRecord>().AsNoTracking().Where(e=>environmentIds.Contains(e.Id)&&e.DesiredConfigVersion!=null).Select(e=>new {EnvironmentId=e.Id,Version=e.DesiredConfigVersion!.Value}).ToArrayAsync(ct);
        var applied=await db.Set<GatewayNode>().AsNoTracking().Where(n=>environmentIds.Contains(n.EnvironmentId)&&n.CurrentConfigVersion>0).Select(n=>new {n.EnvironmentId,Version=n.CurrentConfigVersion}).ToArrayAsync(ct);
        foreach(var current in desired.Concat(applied).Distinct()) {
            var bytes=await (from v in db.Set<GatewayConfigVersion>().AsNoTracking() join s in db.Set<GatewayConfigSnapshot>() on v.Id equals s.ConfigVersionId where v.EnvironmentId==current.EnvironmentId&&v.VersionNo==current.Version select s.PayloadBytes).SingleOrDefaultAsync(ct);
            if(bytes is null||bytes.Length==0) throw Unavailable();
            // 2.0 identifies policies directly; 2.1 adds sourcePolicyId and sourceRevision.
            try {using var snapshot=JsonDocument.Parse(bytes);foreach(var policy in snapshot.RootElement.GetProperty("policies").EnumerateArray()) {
                var source=policy.TryGetProperty("sourcePolicyId",out var sourceId)&&sourceId.ValueKind==JsonValueKind.String?sourceId.GetGuid():policy.GetProperty("id").GetGuid();
                if(source==id) result.Add(new("Runtime",current.EnvironmentId,null,null,current.Version,policy.TryGetProperty("sourceRevision",out var revision)&&revision.ValueKind==JsonValueKind.Number?revision.GetInt64():null,$"配置 v{current.Version}"));
            }} catch(Exception ex) when(ex is JsonException or InvalidOperationException or KeyNotFoundException or FormatException) {throw Unavailable();}
        }
        return result;
    }
    internal async Task<IReadOnlyList<(string Type,string Config)>> ProtectedConfigurationsAsync(Guid organizationId,CancellationToken ct)
    {
        var result=new List<(string Type,string Config)>();
        foreach(var p in await db.Set<Policy>().AsNoTracking().Where(p=>p.OrganizationId==organizationId).ToArrayAsync(ct)) result.Add((p.Type,p.Config));
        var environmentIds=await (from e in db.Set<EnvironmentRecord>() join p in db.Set<Project>() on e.ProjectId equals p.Id where p.OrganizationId==organizationId select e.Id).ToArrayAsync(ct);
        var frozen=await db.Set<ReleaseRecord>().AsNoTracking().Where(r=>environmentIds.Contains(r.EnvironmentId)&&r.CandidateBytes!=null&&((r.ApprovalPolicy!=null&&(r.Status=="WaitingApproval"||r.Status=="Ready"||r.Status=="Building"||r.Status=="Publishing"))||(r.ReleaseType=="rollback"&&r.Status=="Draft"))).ToArrayAsync(ct);
        foreach(var release in frozen) foreach(var policy in (Read<FrozenReleaseCandidate>(release.CandidateBytes!).Policies??throw Unavailable())) result.Add((policy.Type,policy.Config));
        var desired=await db.Set<EnvironmentRecord>().AsNoTracking().Where(e=>environmentIds.Contains(e.Id)&&e.DesiredConfigVersion!=null).Select(e=>new {EnvironmentId=e.Id,Version=e.DesiredConfigVersion!.Value}).ToArrayAsync(ct);
        var applied=await db.Set<GatewayNode>().AsNoTracking().Where(n=>environmentIds.Contains(n.EnvironmentId)&&n.CurrentConfigVersion>0).Select(n=>new {n.EnvironmentId,Version=n.CurrentConfigVersion}).ToArrayAsync(ct);
        foreach(var current in desired.Concat(applied).Distinct())
        {
            var bytes=await (from v in db.Set<GatewayConfigVersion>().AsNoTracking() join s in db.Set<GatewayConfigSnapshot>() on v.Id equals s.ConfigVersionId where v.EnvironmentId==current.EnvironmentId&&v.VersionNo==current.Version select s.PayloadBytes).SingleOrDefaultAsync(ct);
            if(bytes is null||bytes.Length==0) throw Unavailable();
            foreach(var policy in (Read<RuntimeSnapshot>(bytes).Policies??throw Unavailable())) result.Add((policy.Type,policy.Config));
        }
        return result;
    }
    private static T Read<T>(byte[] bytes)
    {try {return JsonSerializer.Deserialize<T>(bytes,CanonicalJson.Options)??throw Unavailable();}catch(JsonException) {throw Unavailable();}}
    private static ApiException Unavailable()=>new(409,"policy_reference_unavailable","受保护快照无法校验，请先修复快照。");
}
