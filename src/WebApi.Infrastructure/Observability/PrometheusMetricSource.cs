using System.Globalization;
using System.Text.Json;
using WebApi.Contracts.Observability;
namespace WebApi.Infrastructure.Observability;
public sealed record PrometheusSeries(IReadOnlyDictionary<string,string> Labels,double Value);
public sealed record PrometheusMatrix(IReadOnlyDictionary<string,string> Labels,IReadOnlyList<(DateTimeOffset Time,double Value)> Points);
public sealed class PrometheusMetricSource(ObservationSourceClient client,ObservationSourceSettings settings,ObservationCoverageService coverage,CollectorSignalCoverage collector)
{
    public static readonly string[] KpiKeys=["request_count","request_rps","success_ratio","error_4xx_count","error_4xx_ratio","error_5xx_count","error_5xx_ratio","latency_p50_ms","latency_p95_ms","latency_p99_ms","unhealthy_destinations","cancelled_count","error_count","rate_limited_count","circuit_rejected_count","rate_limit_store_unavailable_count"];
    private const string ResourceLabels="webapi_environment_id,webapi_api_id,webapi_application_id,webapi_destination_id";
    public async Task<ObservationEnvelope<MetricsDto>> QueryAsync(TrustedObservationScope scope,TimeRange range,MetricFilter filter,CancellationToken ct)
    {
        using var timeout=CancellationTokenSource.CreateLinkedTokenSource(ct);timeout.CancelAfter(TimeSpan.FromSeconds(10));
        try{return await QueryCoreAsync(scope,range,filter,timeout.Token);}
        catch(OperationCanceledException)when(!ct.IsCancellationRequested){throw ObservationSourceSettings.Unavailable();}
        catch(Exception error)when(error is JsonException or FormatException or OverflowException or ArgumentOutOfRangeException or InvalidOperationException or KeyNotFoundException){throw ObservationSourceSettings.Unavailable();}
    }
    private async Task<ObservationEnvelope<MetricsDto>> QueryCoreAsync(TrustedObservationScope scope,TimeRange range,MetricFilter filter,CancellationToken ct)
    {
        if(scope.EnvironmentIds.Count==0)return Empty(scope,range,filter);
        var seconds=(range.End-range.Start).TotalSeconds;var window=Math.Ceiling(seconds).ToString(CultureInfo.InvariantCulture)+"s";
        var step=Math.Max(15,(int)Math.Ceiling(seconds/599));var bucket=Math.Max(30,step)+"s";
        var all=Matcher(scope,null);var matcher=Matcher(scope,filter);
        var end=Seconds(range.End.AddTicks(-1));
        var trafficMatchers = TrafficMatchers(scope, filter, ct);
        Task<IReadOnlyList<PrometheusSeries>> V(string query)=>VectorAsync(query,end,scope,ct);
        Task<IReadOnlyList<PrometheusMatrix>> M(string query)=>MatrixAsync(query,range,step,scope,ct);
        var latestTask=V("webapi_telemetry_last_observed_timestamp_seconds"+all);
        var firstTask=V("min_over_time(webapi_telemetry_last_observed_timestamp_seconds"+all+"["+window+"])");
        // Fixed 15s subquery catches an interior collection outage that endpoint checks miss.
        var ageTask=V("max_over_time((time() - webapi_telemetry_last_observed_timestamp_seconds"+all+")["+window+":15s])");
        var requestTask=V($"sum by ({ResourceLabels},http_response_status_code,webapi_outcome,webapi_success,webapi_rate_limited) (clamp_min(increase(webapi_gateway_requests_total{matcher}[{window}]),0))");
        var histogramTask=V($"sum by ({ResourceLabels},le) (clamp_min(increase(webapi_gateway_request_duration_seconds_bucket{matcher}[{window}]),0))");
        var policyTask=V($"sum by (webapi_environment_id,webapi_policy_id,webapi_policy_type,webapi_policy_decision) (clamp_min(increase(webapi_gateway_policy_decisions_total{all}[{window}]),0))");
        var policyTrendTask=M($"sum by (webapi_environment_id,webapi_policy_id,webapi_policy_type,webapi_policy_decision) (clamp_min(increase(webapi_gateway_policy_decisions_total{all}[{bucket}]),0))");
        var healthTask=V("webapi_destination_health"+all);
        var droppedTask=V($"sum by (webapi_environment_id) (increase(webapi_telemetry_dropped_total{Matcher(scope,null,"signal=\"metrics\"")}[{window}]))");
        var failedTask=V($"sum by (webapi_environment_id) (increase(webapi_telemetry_export_failures_total{Matcher(scope,null,"signal=\"metrics\"")}[{window}]))");
        var lastLossTask=V($"max_over_time(webapi_telemetry_last_loss_timestamp_seconds{Matcher(scope,null,"signal=\"metrics\"")}[{window}])");
        var collectorTask=collector.HasGapAsync(range,"metrics",ct);
        var ratesTask = TrafficMatrixAsync("webapi_gateway_requests_total", ["http_response_status_code","webapi_outcome","webapi_success"],
            trafficMatchers, scope, range, filter, step, bucket, ct);
        var latencyTrendTask = TrafficMatrixAsync("webapi_gateway_request_duration_seconds_bucket", ["le"],
            trafficMatchers, scope, range, filter, step, bucket, ct);
        await Task.WhenAll(latestTask,firstTask,ageTask,requestTask,histogramTask,healthTask,droppedTask,failedTask,ratesTask,latencyTrendTask,lastLossTask,collectorTask,policyTask,policyTrendTask);
        bool Visible(IReadOnlyDictionary<string,string> labels) => ResourcesValid(labels, scope) && Matches(labels, filter);
        var requests=(await requestTask).Where(x=>Visible(x.Labels)).ToArray();
        var histogram=(await histogramTask).Where(x=>Visible(x.Labels)).ToArray();
        var health=await healthTask;
        var observed=coverage.Evaluate(scope,range,await latestTask,await firstTask,(await droppedTask).Sum(x=>x.Value)+(await failedTask).Sum(x=>x.Value)+(await lastLossTask).Count(x=>x.Value>=range.Start.ToUnixTimeMilliseconds()/1000d&&x.Value<range.End.ToUnixTimeMilliseconds()/1000d),await ageTask);
        if(observed.Coverage.Complete&&await collectorTask)observed=observed with{State=SourceState.Partial,Coverage=observed.Coverage with{Complete=false,Reason="collector_metrics_collection_gap"}};
        var missing=observed.State is SourceState.Partial or SourceState.Stale||scope.ExpectedNodes.Count==0;
        var nodes=NodeHealth(scope,health,observed.MissingNodes);
        var unhealthy = Unhealthy(nodes, filter);
        if (unhealthy == 0 && scope.Membership is { } membership &&
            (filter.DestinationId is Guid id && scope.Destinations.TryGetValue(id, out var target)
                ? membership.UnconfirmedEnvironments.Contains(target.EnvironmentId) : membership.UnconfirmedEnvironments.Count > 0))
            unhealthy = null;
        var values=Values(requests,histogram,seconds,unhealthy,missing,observed.State);
        if(filter.ApiId is not null||filter.ApplicationId is not null)values=values.Select(v=>v.Metric=="unhealthy_destinations"?v with{Value=null,State=SourceState.NotApplicable}:v).ToArray();
        var applicable=filter.ApiId is null&&filter.ApplicationId is null&&filter.DestinationId is null;
        var policyRows=(await policyTask).Where(x=>PolicySeriesValid(x.Labels,scope)).ToArray();
        values=values.Concat(PolicyValues(policyRows,missing,observed.State,applicable)).ToArray();
        var groups=new List<MetricGroupDto>();
        if(filter.GroupBy!="None")
        {
            var key=filter.GroupBy switch{"Api"=>"webapi_api_id","Application"=>"webapi_application_id","Status"=>"http_response_status_code",_=>"webapi_destination_id"};
            foreach(var grouping in requests.GroupBy(x=>x.Labels.GetValueOrDefault(key)??"Unknown"))
            {
                var name = filter.GroupBy == "Status"
                    ? (grouping.Key is "None" or "0" ? "未发送响应状态" : "HTTP " + grouping.Key)
                    : Name(scope, filter.GroupBy, grouping.Key);
                groups.Add(new(grouping.Key,name,Values(grouping.ToArray(),filter.GroupBy=="Status"?[]:histogram.Where(x=>x.Labels.GetValueOrDefault(key)==grouping.Key).ToArray(),seconds,null,missing,observed.State).Concat(PolicyValues([],missing,observed.State,false)).ToArray()));
            }
        }
        var rankByLatency = filter.GroupBy == "Api" && filter.SortBy is "latency_p50_ms" or "latency_p95_ms" or "latency_p99_ms";
        var ordered = groups.Select(group => (Group: group, Sort: group.Values.First(value => value.Metric == filter.SortBy)))
            .Where(row => !rankByLatency || row.Sort is { SampleCount: > 0, Value: not null })
            .OrderByDescending(row => row.Sort.Value ?? double.NegativeInfinity)
            .ThenBy(row => row.Group.Key, StringComparer.Ordinal).Select(row => row.Group).ToArray();
        var trends=new Dictionary<string,IReadOnlyList<MetricPointDto>>(Trends(await ratesTask, await latencyTrendTask, missing));
        var policyPoints=(await policyTrendTask).Where(x=>PolicySeriesValid(x.Labels,scope)).SelectMany(x=>x.Points.Select(p=>(x.Labels,p.Time,p.Value))).GroupBy(x=>x.Time).OrderBy(x=>x.Key).Take(600).ToArray();
        foreach(var key in PolicyKpiKeys) trends[key]=policyPoints.Select(g=>new MetricPointDto(g.Key,missing||!applicable?null:g.Where(x=>PolicyMatches(x.Labels,key)).Sum(x=>x.Value))).ToArray();
        if(filter.ApiId is not null||filter.ApplicationId is not null)nodes=nodes.Select(n=>n with{Destinations=[]}).ToArray();
        else if(filter.DestinationId is Guid destination)nodes=nodes.Select(n=>n with{Destinations=n.Destinations.Where(d=>d.DestinationId==destination).ToArray()}).ToArray();
        var total=requests.Sum(x=>x.Value);var state=observed.State==SourceState.Available&&total==0?SourceState.NoData:observed.State;
        return new(state,range,observed.ObservedAt,observed.Coverage,new(settings.TraceSampleRatio,"ParentBasedTraceIdRatioBased"),new(values,trends,ordered.Skip((filter.Page-1)*filter.PageSize).Take(filter.PageSize).ToArray(),ordered.Length,filter.Page,filter.PageSize,nodes));
    }
    private static readonly string[] PolicyKpiKeys=["circuit_rejected_count","rate_limit_store_unavailable_count"];
    // Health and policy totals have no per-group values.
    internal static bool SupportsGroupRanking(string metric) =>
        metric != "unhealthy_destinations" && !PolicyKpiKeys.Contains(metric);
    private static bool PolicySeriesValid(IReadOnlyDictionary<string,string> labels,TrustedObservationScope scope)
    {
        if(!Guid.TryParse(labels.GetValueOrDefault("webapi_environment_id"),out var env)||!Guid.TryParse(labels.GetValueOrDefault("webapi_policy_id"),out var id)||!PolicyObservationProjection.Visible(scope,env,id))return false;
        var type=labels.GetValueOrDefault("webapi_policy_type")??"";var decision=labels.GetValueOrDefault("webapi_policy_decision")??"";
        return WebApi.Contracts.Policies.PolicyDecisionValues.Allowed(type,decision)||type=="circuit_breaker"&&decision is "Opened" or "HalfOpened" or "Closed";
    }
    private static bool PolicyMatches(IReadOnlyDictionary<string,string> labels,string key)=>key=="circuit_rejected_count"
        ?labels.GetValueOrDefault("webapi_policy_type")=="circuit_breaker"&&labels.GetValueOrDefault("webapi_policy_decision")=="OpenRejected"
        :labels.GetValueOrDefault("webapi_policy_type")=="rate_limit"&&labels.GetValueOrDefault("webapi_policy_decision") is "StoreRejected" or "Bypass";
    private static IReadOnlyList<MetricValueDto> PolicyValues(IReadOnlyList<PrometheusSeries> rows,bool missing,SourceState state,bool applicable)=>PolicyKpiKeys.Select(key=>new MetricValueDto(key,
        !applicable||missing||rows.Count==0?null:rows.Where(x=>PolicyMatches(x.Labels,key)).Sum(x=>x.Value),"requests",(long)Math.Min(long.MaxValue,Math.Round(rows.Sum(x=>x.Value))),
        !applicable?SourceState.NotApplicable:missing?state:rows.Count==0?SourceState.NoData:SourceState.Available)).ToArray();
    private static IReadOnlyList<MetricValueDto> Values(IReadOnlyList<PrometheusSeries> requests,IReadOnlyList<PrometheusSeries> histogram,double seconds,double? unhealthy,bool missing,SourceState state)
    {
        var count=requests.Sum(x=>x.Value);var success=requests.Where(x=>x.Labels.GetValueOrDefault("webapi_success")=="true").Sum(x=>x.Value);
        double Status(int lower,int upper)=>requests.Where(x=>int.TryParse(x.Labels.GetValueOrDefault("http_response_status_code"),out var s)&&s>=lower&&s<upper).Sum(x=>x.Value);
        var four=Status(400,500);var five=Status(500,600);var cancelled=requests.Where(x=>x.Labels.GetValueOrDefault("webapi_outcome")=="ClientAborted").Sum(x=>x.Value);
        var samples=(long)Math.Min(long.MaxValue,Math.Round(count));
        MetricValueDto Value(string key,double? value,string unit)=>new(key,missing?null:value,unit,samples,missing?state:value is null?SourceState.NoData:SourceState.Available);
        // Older agents did not distinguish a gateway rejection from an upstream 429.
        var classified = !requests.Any(r => r.Value > 0 && r.Labels.GetValueOrDefault("http_response_status_code") == "429" &&
            r.Labels.GetValueOrDefault("webapi_rate_limited") is not ("true" or "false"));
        var rateLimited = Value("rate_limited_count", requests.Where(r => r.Labels.GetValueOrDefault("webapi_rate_limited") == "true").Sum(r => r.Value), "requests");
        if (!missing && !classified) rateLimited = rateLimited with { Value = null, State = SourceState.Partial };
        return[rateLimited,Value("error_count",four+five,"requests"),Value("request_count",count,"requests"),Value("request_rps",count/seconds,"requests/s"),Value("success_ratio",count>0?success/count:null,"ratio"),
            Value("error_4xx_count",four,"requests"),Value("error_4xx_ratio",count>0?four/count:null,"ratio"),Value("error_5xx_count",five,"requests"),Value("error_5xx_ratio",count>0?five/count:null,"ratio"),
            Value("latency_p50_ms",Quantile(histogram,0.5),"ms"),Value("latency_p95_ms",Quantile(histogram,0.95),"ms"),Value("latency_p99_ms",Quantile(histogram,0.99),"ms"),Value("unhealthy_destinations",unhealthy,"destinations"),Value("cancelled_count",cancelled,"requests")];
    }
    private static double? Quantile(IEnumerable<PrometheusSeries> rows, double quantile)
    {
        var buckets = new SortedDictionary<double, double>();
        foreach (var row in rows)
        {
            if (!row.Labels.TryGetValue("le", out var text) || row.Value < 0) return null;
            double bound;
            if (text == "+Inf") bound = double.PositiveInfinity;
            else if (!double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out bound)
                || !double.IsFinite(bound) || bound < 0) return null;
            var count = buckets.GetValueOrDefault(bound) + row.Value;
            if (!double.IsFinite(count)) return null;
            buckets[bound] = count;
        }

        // Check the entire cumulative distribution, including buckets beyond the requested rank.
        if (buckets.Count < 2 || !buckets.TryGetValue(double.PositiveInfinity, out var total) || total <= 0)
            return null;
        double previous = 0;
        foreach (var count in buckets.Values)
        {
            if (count < previous) return null;
            previous = count;
        }

        double rank = quantile * total, lower = 0;
        previous = 0;
        foreach (var (upper, count) in buckets)
        {
            if (rank <= count && count > previous)
            {
                var seconds = double.IsPositiveInfinity(upper) ? lower
                    : lower + (upper - lower) * ((rank - previous) / (count - previous));
                var milliseconds = seconds * 1000;
                return double.IsFinite(milliseconds) ? milliseconds : null;
            }
            lower = upper;
            previous = count;
        }
        return null;
    }
    private static IReadOnlyDictionary<string,IReadOnlyList<MetricPointDto>> Trends(IReadOnlyList<PrometheusMatrix> rates,IReadOnlyList<PrometheusMatrix> histogram,bool missing)
    {
        var traffic=rates.SelectMany(x=>x.Points.Select(p=>(x.Labels,p.Time,p.Value))).GroupBy(x=>x.Time).OrderBy(x=>x.Key).Take(600).ToArray();
        var rps=traffic.Select(x=>new MetricPointDto(x.Key,missing?null:x.Sum(p=>p.Value))).ToArray();
        MetricPointDto[] Ratio(Func<IReadOnlyDictionary<string,string>,bool> predicate)=>traffic.Select(x=>new MetricPointDto(x.Key,missing||x.Sum(p=>p.Value)==0?null:x.Where(p=>predicate(p.Labels)).Sum(p=>p.Value)/x.Sum(p=>p.Value))).ToArray();
        var buckets=histogram.SelectMany(x=>x.Points.Select(p=>(x.Labels,p.Time,p.Value))).GroupBy(x=>x.Time).OrderBy(x=>x.Key).Take(600).ToArray();
        MetricPointDto[] Latency(double quantile)=>buckets.Select(x=>new MetricPointDto(x.Key,missing?null:Quantile(x.Select(p=>new PrometheusSeries(p.Labels,p.Value)),quantile))).ToArray();
        bool Status(IReadOnlyDictionary<string,string> labels,int lower)=>int.TryParse(labels.GetValueOrDefault("http_response_status_code"),out var s)&&s>=lower&&s<lower+100;
        return new Dictionary<string,IReadOnlyList<MetricPointDto>>{{"request_rps",rps},{"success_ratio",Ratio(x=>x.GetValueOrDefault("webapi_success")=="true")},{"error_4xx_ratio",Ratio(x=>Status(x,400))},{"error_5xx_ratio",Ratio(x=>Status(x,500))},{"latency_p50_ms",Latency(0.5)},{"latency_p95_ms",Latency(0.95)},{"latency_p99_ms",Latency(0.99)}};
    }
    private static double? Unhealthy(IReadOnlyList<NodeHealthDto> nodes, MetricFilter filter)
    {
        if (filter.ApiId is not null || filter.ApplicationId is not null) return null;
        var destinations = nodes.SelectMany(n => n.Destinations)
            .Where(d => filter.DestinationId is null || d.DestinationId == filter.DestinationId)
            .GroupBy(d => d.DestinationId);
        var count = 0;
        foreach (var destination in destinations)
        {
            if (destination.Any(d => d.Health == "Unhealthy")) count++;
            else if (destination.Any(d => d.Health == "Unknown")) return null;
        }
        return count;
    }
    private static IReadOnlyList<NodeHealthDto> NodeHealth(TrustedObservationScope scope,
        IReadOnlyList<PrometheusSeries> health, IReadOnlySet<ExpectedObservationNode> missing)
    {
        var samples = health.ToLookup(row => (row.Labels.GetValueOrDefault("webapi_environment_id"),
            row.Labels.GetValueOrDefault("service_instance_id"), row.Labels.GetValueOrDefault("webapi_destination_id")), row => row.Value);
        var destinations = scope.Destinations.Values.Where(d => scope.Membership?.AtWindowEnd.Contains(d.Id) != false).ToLookup(d => d.EnvironmentId);
        string Health(ExpectedObservationNode node, ObservationDestination destination)
        {
            if (missing.Contains(node) || scope.Membership?.UnconfirmedNodes.Contains(node) == true) return "Unknown";
            if (scope.Membership?.Applied.TryGetValue(node, out var members) == true && !members.Contains((destination.ClusterId, destination.Id)))
                return "Disabled";
            var values = samples[(node.EnvironmentId.ToString(), node.NodeName, destination.Id.ToString())];
            if (values.Contains(0)) return "Unhealthy";
            return values.Any() && values.All(value => value == 1) ? "Healthy" : values.Any() && values.All(value => value == -2) ? "Disabled" : "Unknown";
        }
        return scope.ExpectedNodes.Select(node => new NodeHealthDto(node.NodeName, missing.Contains(node) ? "Stale" : "Available",
            destinations[node.EnvironmentId].Select(d => new DestinationHealthDto(d.ClusterId, d.Id, Health(node, d), d.ClusterName)).ToArray(),
            node.EnvironmentId)).ToArray();
    }
    private static string Name(TrustedObservationScope scope,string dimension,string key)
    {
        if(!Guid.TryParse(key,out var id))return key switch{"Unmatched"=>"未匹配 API","Unknown"=>"未知应用","Anonymous"=>"匿名请求","None"=>"未选择后端",_=>"未知资源"};
        return dimension switch{"Api"=>scope.ApiNames.GetValueOrDefault(id)??"未知 API","Application"=>scope.Applications.GetValueOrDefault(id)?.Name??"未知应用",_=>scope.Destinations.GetValueOrDefault(id)?.Name??"未知后端"};
    }
    private static string Matcher(TrustedObservationScope scope,MetricFilter? filter,string? extra=null)
    {
        var labels=new List<string>{"webapi_environment_id=~\""+string.Join('|',scope.EnvironmentIds.Select(x=>x.ToString()))+"\""};
        if(filter?.ApiId is Guid api)labels.Add("webapi_api_id=\""+api+"\"");if(filter?.ApplicationId is Guid app)labels.Add("webapi_application_id=\""+app+"\"");if(filter?.DestinationId is Guid destination)labels.Add("webapi_destination_id=\""+destination+"\"");if(extra is not null)labels.Add(extra);return"{"+string.Join(',',labels)+"}";
    }
    private static bool Matches(IReadOnlyDictionary<string,string> labels,MetricFilter filter)=>(filter.ApiId is null||labels.GetValueOrDefault("webapi_api_id")==filter.ApiId.ToString())&&(filter.ApplicationId is null||labels.GetValueOrDefault("webapi_application_id")==filter.ApplicationId.ToString())&&(filter.DestinationId is null||labels.GetValueOrDefault("webapi_destination_id")==filter.DestinationId.ToString());
    private static bool ResourcesValid(IReadOnlyDictionary<string,string> labels,TrustedObservationScope scope)
    {
        bool Valid(string label,IEnumerable<Guid> ids,params string[] system)=>labels.TryGetValue(label,out var value)&&(system.Contains(value)||Guid.TryParse(value,out var id)&&ids.Contains(id));
        if(!Valid("webapi_api_id",scope.ApiNames.Keys,"Unmatched")||!Valid("webapi_destination_id",scope.Destinations.Keys,"None"))return false;
        if (!ApplicationValid(labels, scope)) return false;
        return !Guid.TryParse(labels.GetValueOrDefault("webapi_destination_id"),out var destination)||scope.Destinations[destination].EnvironmentId.ToString()==labels.GetValueOrDefault("webapi_environment_id");
    }
    private static bool ApplicationValid(IReadOnlyDictionary<string,string> labels, TrustedObservationScope scope)
    {
        var application = labels.GetValueOrDefault("webapi_application_id");
        return application is "Unknown" or "Anonymous" || Guid.TryParse(application, out var appId) &&
            Guid.TryParse(labels.GetValueOrDefault("webapi_environment_id"), out var environment) &&
            scope.ContainsApplication(environment, appId);
    }
    private async Task<IReadOnlyList<PrometheusSeries>> VectorAsync(string query,string time,TrustedObservationScope scope,CancellationToken ct)
    {
        using var document=await client.GetAsync(settings.PrometheusUrl,"api/v1/query",new Dictionary<string,string>{{"query",query},{"time",time}},ct);var rows=Result(document,"vector");var result=new List<PrometheusSeries>();
        foreach(var row in rows.EnumerateArray()){var labels=Labels(row,scope);if(labels is null)continue;var value=Number(row.GetProperty("value")[1]);result.Add(new(labels,value));}return result;
    }
    private static IReadOnlyList<string> TrafficMatchers(TrustedObservationScope scope, MetricFilter filter, CancellationToken ct)
    {
        if (filter.ApiId is Guid api && !scope.ApiNames.ContainsKey(api)) return [];
        var apis = filter.ApiId?.ToString() ?? string.Join('|', scope.ApiNames.Keys.Select(id => id.ToString()).Append("Unmatched"));
        var destinations = scope.Destinations.Values.ToLookup(target => target.EnvironmentId, target => target.Id);
        var matchers = new List<string>();
        foreach (var environment in scope.EnvironmentIds)
        {
            ct.ThrowIfCancellationRequested();
            if (filter.ApplicationId is Guid app && !scope.ContainsApplication(environment, app)) continue;
            if (filter.DestinationId is Guid target &&
                (!scope.Destinations.TryGetValue(target, out var destination) || destination.EnvironmentId != environment)) continue;
            var apps = filter.ApplicationId?.ToString() ?? string.Join('|', scope.Applications
                .Where(pair => pair.Value.SharedEnvironmentIds?.Contains(environment) != false)
                .Select(pair => pair.Key.ToString()).Concat(["Anonymous", "Unknown"]));
            var targets = filter.DestinationId?.ToString() ?? string.Join('|', destinations[environment].Select(id => id.ToString()).Append("None"));
            matchers.Add($"{{webapi_environment_id=\"{environment}\",webapi_api_id=~\"{apis}\",webapi_application_id=~\"{apps}\",webapi_destination_id=~\"{targets}\"}}");
        }
        return matchers;
    }

    private async Task<IReadOnlyList<PrometheusMatrix>> TrafficMatrixAsync(string metric, string[] dimensions,
        IReadOnlyList<string> matchers, TrustedObservationScope scope, TimeRange range, MetricFilter filter, int step, string bucket, CancellationToken ct)
    {
        if (matchers.Count == 0) return [];
        // Each selector covers one authorized environment. Its resource IDs stay paired until after rate handles counter resets.
        var rates = string.Join(" or ", matchers.Select(matcher => $"rate({metric}{matcher}[{bucket}])"));
        var query = $"sum by ({string.Join(',', dimensions)}) (clamp_min({rates},0))";
        var rows = await MatrixAsync(query, range, step, scope, ct, dimensions);
        return rows.Where(row => !row.Labels.ContainsKey("webapi_environment_id") ||
            ResourcesValid(row.Labels, scope) && Matches(row.Labels, filter)).ToArray();
    }

    private async Task<IReadOnlyList<PrometheusMatrix>> MatrixAsync(string query,TimeRange range,int step,TrustedObservationScope scope,CancellationToken ct,
        string[]? aggregateDimensions = null)
    {
        using var document=await client.GetAsync(settings.PrometheusUrl,"api/v1/query_range",new Dictionary<string,string>{{"query",query},{"start",Seconds(range.Start)},{"end",Seconds(range.End.AddTicks(-1))},{"step",step.ToString(CultureInfo.InvariantCulture)}},ct);var rows=Result(document,"matrix");var result=new List<PrometheusMatrix>();
        foreach(var row in rows.EnumerateArray())
        {
            var labels=Labels(row,scope,aggregateDimensions);if(labels is null)continue;var points=new List<(DateTimeOffset,double)>();
            foreach(var point in row.GetProperty("values").EnumerateArray())
            {var time=DateTimeOffset.FromUnixTimeMilliseconds((long)(point[0].GetDouble()*1000));if(time<range.Start||time>=range.End)continue;var value=Number(point[1]);if(value<0)throw ObservationSourceSettings.Unavailable();points.Add((time,value));if(points.Count>600)throw ObservationSourceSettings.Unavailable();}
            result.Add(new(labels,points));
        }
        return result;
    }
    private static JsonElement Result(JsonDocument document,string type)
    {var root=document.RootElement;if(root.GetProperty("status").GetString()!="success"||root.GetProperty("data").GetProperty("resultType").GetString()!=type)throw ObservationSourceSettings.Unavailable();var result=root.GetProperty("data").GetProperty("result");if(result.GetArrayLength()>10000)throw ObservationSourceSettings.Unavailable();return result;}
    private static IReadOnlyDictionary<string,string>? Labels(JsonElement row,TrustedObservationScope scope,string[]? aggregateDimensions=null)
    {
        var labels=row.GetProperty("metric").EnumerateObject().ToDictionary(x=>x.Name,x=>x.Value.GetString()??"");
        if (aggregateDimensions is not null && labels.Count == aggregateDimensions.Length && aggregateDimensions.All(labels.ContainsKey))
            return labels;
        if(!Guid.TryParse(labels.GetValueOrDefault("webapi_environment_id"),out var environment)||!scope.EnvironmentIds.Contains(environment))return null;
        return labels;
    }
    private static double Number(JsonElement item)
    {if(!double.TryParse(item.GetString(),NumberStyles.Float,CultureInfo.InvariantCulture,out var value)||!double.IsFinite(value))throw ObservationSourceSettings.Unavailable();return value;}
    private static string Seconds(DateTimeOffset time)=>((decimal)(time.UtcTicks-DateTimeOffset.UnixEpoch.UtcTicks)/TimeSpan.TicksPerSecond).ToString(CultureInfo.InvariantCulture);
    private ObservationEnvelope<MetricsDto> Empty(TrustedObservationScope scope,TimeRange range,MetricFilter filter)=>new(SourceState.NoData,range,null,new(false,[],"no_accessible_environments",false),new(settings.TraceSampleRatio,"ParentBasedTraceIdRatioBased"),new(Values([],[],(range.End-range.Start).TotalSeconds,null,true,SourceState.NoData).Concat(PolicyValues([],true,SourceState.NoData,filter.ApiId is null&&filter.ApplicationId is null&&filter.DestinationId is null)).ToArray(),new Dictionary<string,IReadOnlyList<MetricPointDto>>(),[],0,filter.Page,filter.PageSize,[]));
}
