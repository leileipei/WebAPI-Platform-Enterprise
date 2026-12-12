using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Common;
using WebApi.Contracts.Gateway;
using WebApi.Contracts.Releases;
using WebApi.Contracts.Runtime;
using WebApi.Contracts.Security;
using WebApi.Domain.Runtime;
using WebApi.Infrastructure.Gateway;
using WebApi.Infrastructure.Governance;
using WebApi.Infrastructure.Persistence.Entities;

namespace WebApi.Infrastructure.Releases;

public sealed record ReleaseResourceDiff(Guid ReleaseId,ManagementSnapshot Baseline,ManagementSnapshot Target);

public sealed partial class ReleaseService
{
    public async Task<ReleaseResourceDiff> ResourceDiffAsync(Guid id,ActorContext actor,CancellationToken ct)
    {
        var scope=await ReadScopeAsync(id,actor,ct);
        return await commands.ExecuteAsync(actor,scope,"release.resource-diff",async(_,token)=>{
            var row=await db.Set<ReleaseRecord>().AsNoTracking().SingleAsync(r=>r.Id==id,token);
            await auth.RequireAsync(actor,"release.read",new("release",id,scope),token);
            await auth.RequireAsync(actor,"gateway.config.read",new("environment",row.EnvironmentId,scope),token);
            var baseline=row.BaselineConfigVersion>0?(await history.ReadAsync(row.EnvironmentId,row.BaselineConfigVersion,token)).Snapshot:
                new RuntimeSnapshot("2.0",row.EnvironmentId,0,row.CreatedAt,[],[],[],[]);
            RuntimeSnapshot target;
            if(row.ToConfigVersion>0&&row.DeploymentSequence>0){target=(await history.ReadAsync(row.EnvironmentId,row.ToConfigVersion,token)).Snapshot;}
            else {
                if(row.CandidateBytes is null)throw new ApiException(409,"candidate_unavailable","发布候选不可读取。");
                FrozenReleaseCandidate frozen;
                if(row.ApprovalPolicy is not null||row.ReleaseType is "rollback" or "retry")
                    frozen=JsonSerializer.Deserialize<FrozenReleaseCandidate>(row.CandidateBytes,CanonicalJson.Options)!;
                else {
                    var selection=JsonSerializer.Deserialize<CreateReleaseRequest>(row.CandidateBytes,CanonicalJson.Options)!;
                    frozen=await candidates.PreviewAsync(row.EnvironmentId,new(row.BaselineConfigVersion,selection.VersionIds),token);
                    if(!ReleaseCandidateBuilder.RevisionsCurrent(selection.ResourceRevisions,frozen.ResourceRevisions))throw new ApiException(409,"stale_revision","发布草稿的工作修订已变化，请刷新 Review。");
                }
                if(row.ReleaseType is ("rollback" or "retry")&&frozen.GovernedRollback is null)
                    target=(await history.ReadAsync(row.EnvironmentId,row.ToConfigVersion,token)).Snapshot;
                else {
                    var compiled=compiler.Compile(frozen,baseline,baseline.ConfigVersion+1,row.CreatedAt);
                    target=SnapshotValidator.ParsePayload(compiled.Payload.Span,row.EnvironmentId);
                }
            }
            return new ReleaseResourceDiff(id,GatewayReadService.ToManagement(baseline),GatewayReadService.ToManagement(target));
        },ct);
    }
}
