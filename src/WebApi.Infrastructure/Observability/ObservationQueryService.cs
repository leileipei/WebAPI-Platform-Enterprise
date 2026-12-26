using WebApi.Contracts.Common;
using WebApi.Contracts.Observability;
using WebApi.Contracts.Security;
using WebApi.Domain.Observability;
namespace WebApi.Infrastructure.Observability;
public sealed class ObservationQueryService(ObservationScopeResolver resolver,PrometheusMetricSource source,LokiLogSource logs)
{
    public async Task<ObservationEnvelope<MetricsDto>> MetricsAsync(ActorContext actor,ObservationScopeRequest scope,TimeRange range,MetricFilter filter,CancellationToken ct)
    {
        try{ObservationQueryValidator.Validate(range,filter.PageSize,DateTimeOffset.UtcNow);}
        catch(ArgumentException){throw new ApiException(422,"invalid_observation_query","时间范围或分页参数不合法。");}
        if(filter.Page is <1 or >1000000||filter.GroupBy is not("None" or "Api" or "Application" or "Destination" or "Status")||!PrometheusMetricSource.KpiKeys.Contains(filter.SortBy))throw new ApiException(422,"invalid_observation_query","指标分组或排序参数不合法。");
        if (filter.GroupBy != "None" && !PrometheusMetricSource.SupportsGroupRanking(filter.SortBy))
            throw new ApiException(422, "invalid_observation_query", "该指标没有分组数据，无法用于分组排序。");
        // The duration histogram has no HTTP status dimension.
        if (filter.GroupBy == "Status" && filter.SortBy is "latency_p50_ms" or "latency_p95_ms" or "latency_p99_ms")
            throw new ApiException(422, "invalid_observation_query", "按 HTTP 状态分组时不支持按延迟排序。");
        var trusted=await resolver.ResolveAsync(actor,"metrics.read",scope,filter.ApiId,filter.ApplicationId,filter.DestinationId,ct,range.End,
            includeDestinationNames: filter.GroupBy == "Destination" || filter.ApiId is null && filter.ApplicationId is null, destinationWindowStart: range.Start);
        var result=await source.QueryAsync(trusted,range,filter,ct);
        if (filter.DestinationId is Guid target && trusted.Membership is { } membership &&
            !membership.AtWindowEnd.Contains(target) && result.Data is { } data)
        {
            result = result with { Data = data with { DestinationHistoricalOnly = true } };
        }
        if (filter.ApplicationId.HasValue && trusted.EnvironmentIds.Count > 0 && result.Data is not null)
        {
            // Only expose an observed event time. A scrape time or a bucket boundary is not a request time.
            var logFilter = logs.Prepare(new LogFilter(ApiId: filter.ApiId, ApplicationId: filter.ApplicationId,
                DestinationId: filter.DestinationId, Limit: 1));
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(3));
            try
            {
                var batch = await logs.QueryAsync(trusted, range, logFilter, null, timeout.Token);
                result = result with { Data = result.Data with { LastApplicationRequestAt = batch.Rows.FirstOrDefault()?.Value.Time } };
            }
            catch (ApiException ex) when (ex.Code == "observability_source_unavailable") { }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested) { }
        }
        var current=await resolver.ResolveAsync(actor,"metrics.read",scope,filter.ApiId,filter.ApplicationId,filter.DestinationId,ct,
            filter.DestinationId.HasValue ? range.End : null,destinationWindowStart:range.Start);
        if(!current.RetainsAccessTo(trusted))throw new ApiException(403,"scope_changed","数据范围已变更，请刷新。");
        return result;
    }
}
