using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Common;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Releases;

namespace WebApi.Infrastructure.Catalog;

// Both the directory and the detail header use the last successful deployment and open reviews.
// Callers must verify api.read and release.read in the selected environment.
internal sealed class ApiReleaseStateReader(WebApiDbContext db, HistoricalSnapshotService history)
{
    internal async Task<HashSet<Guid>> UnderReviewAsync(EnvironmentRecord environment, Guid organizationId, Guid[] apiIds, CancellationToken ct)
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

    internal async Task<HashSet<Guid>?> PublishedApisAsync(EnvironmentRecord environment, ApiRuntimeState? runtime, CancellationToken ct)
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

    internal static string? ReleaseState(Api api, IEnumerable<string> versionStates, HashSet<Guid> underReview, HashSet<Guid>? published)
    {
        if (api.LifecycleStatus is "Deprecated" or "Retired" || versionStates.Any() && versionStates.All(s => s == "Retired"))
            return "Deprecated";
        if (underReview.Contains(api.Id)) return "InReview";
        if (published is null) return null;
        if (published.Contains(api.Id)) return "Published";
        return api.LifecycleStatus == "Draft" || versionStates.Contains("Draft") ? "Draft" : null;
    }
}
