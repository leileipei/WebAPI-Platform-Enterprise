using System.Text.Json;
using System.Diagnostics;
using System.Reflection;
using System.Threading.Channels;
using System.Net;
using WebApi.Gateway.Storage;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using WebApi.Contracts.Gateway;
using WebApi.Contracts.Runtime;
using WebApi.Contracts.Security;
using WebApi.Gateway.Configuration;
using WebApi.Gateway.Security;
namespace WebApi.Gateway.Workers;
public sealed class NodeClient : IDisposable
{
    private readonly GatewaySettings settings;private readonly HttpClient client;private readonly SemaphoreSlim registration=new(1,1);
    private readonly object registrationState = new();
    private readonly TrafficAdmissionStore? traffic;
    private readonly TrafficProcessOwner? trafficOwner;
    private Guid? registeredId;
    private Guid? activeNodeId;
    private Guid? RegisteredId { get { lock (registrationState) return registeredId; } }
    public Guid? NodeId { get { lock (registrationState) return activeNodeId; } }
    private readonly SemaphoreSlim trafficDelivery = new(1,1);
    private readonly SemaphoreSlim stopDelivery = new(1,1);
    private readonly ILogger<NodeClient>? logger;
    private long nextStopScan;
    private readonly string[] snapshotSchemas;
    private readonly string[]? securityCapabilities;
    private readonly HttpClient? securityClient;
    private readonly VerifiedLkgVersion? lkgVersion;
    private readonly Channel<bool> maintenance=Channel.CreateBounded<bool>(new BoundedChannelOptions(1){FullMode=BoundedChannelFullMode.DropWrite});
    private static readonly string appVersion=typeof(NodeClient).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion.Split('+')[0]
        ?? typeof(NodeClient).Assembly.GetName().Version!.ToString();
    private readonly object sampleLock = new();
    private long previousTimestamp;
    private TimeSpan previousCpu;
    private long previousCompleted;
    private readonly GatewayRequestActivity? requests;
    public NodeClient(GatewaySettings settings,GatewaySecurityEvidence? governance=null,VerifiedLkgVersion? lkgVersion=null,TrafficAdmissionStore? traffic=null,TrafficProcessOwner? trafficOwner=null,ILogger<NodeClient>? logger=null,GatewayRequestActivity? requests=null)
    {
        this.settings=settings;this.lkgVersion=lkgVersion;this.traffic=traffic;this.trafficOwner=trafficOwner;this.logger=logger;this.requests=requests;
        if(governance is not null&&settings.ControlPlaneUrl.Scheme!="https"&&!settings.ControlPlaneUrl.IsLoopback)
            throw new InvalidOperationException("Governance node credentials require an HTTPS control plane.");
        snapshotSchemas=governance is null?["2.0","2.1","2.2","2.3"]:["2.0","2.1","2.2","2.3","2.4"];
        securityCapabilities=governance is null?null:["security-ledger-v1"];
        var secret=File.ReadAllText(settings.SecretFile).Trim();if(secret.Length is <32 or >1024||secret.Any(char.IsWhiteSpace)) throw new InvalidOperationException("Invalid gateway node secret file.");
        trafficOwner?.BindEnrollment(secret);
        client=CreateClient(TimeSpan.FromSeconds(3));
        if(governance is not null) securityClient=CreateClient(TimeSpan.FromSeconds(16));

        HttpClient CreateClient(TimeSpan timeout)
        {
            var handler=new SocketsHttpHandler {UseCookies=false,AllowAutoRedirect=false};
            settings.HttpsHandoff?.Configure(handler);
            var result=new HttpClient(handler)
                {BaseAddress=settings.ControlPlaneUrl,Timeout=timeout,MaxResponseContentBufferSize=48L*1024*1024};
            result.DefaultRequestHeaders.Authorization=new AuthenticationHeaderValue("Bearer",secret);
            return result;
        }
    }
    public async Task RegisterAsync(CancellationToken ct=default)
    {
        await registration.WaitAsync(ct);
        try
        {
            if (traffic?.Stopped == true)
                throw new InvalidOperationException("This gateway instance has stopped admitting traffic.");
            if (NodeId.HasValue) return;
            trafficOwner?.Open();
            using var response = await client.PostAsJsonAsync("/internal/v1/nodes/register",
                new RegisterNodeRequest(settings.EnvironmentId,settings.NodeName,settings.InstanceId,appVersion,snapshotSchemas,
                    securityCapabilities,traffic is null ? null : 1,trafficOwner?.PreviousStoppedInstance), ct);
            await EnsureCurrentAsync(response, RegisteredId, ct);
            var receipt = await response.Content.ReadFromJsonAsync<RegisteredNode>(ct);
            if (receipt is null || receipt.NodeId == Guid.Empty || receipt.EnvironmentId != settings.EnvironmentId || receipt.InstanceId != settings.InstanceId)
                throw new InvalidDataException("Invalid node registration receipt.");
            lock (registrationState)
            {
                trafficOwner?.Registered(receipt.NodeId);
                registeredId = receipt.NodeId;
                if (traffic?.Stopped == true)
                {
                    // Shutdown can finish while the control plane is still returning this registration.
                    trafficOwner?.SaveStop(receipt.NodeId);
                    throw new InvalidOperationException("This gateway instance has stopped admitting traffic.");
                }
            }
            await SynchronizeTrafficAsync(receipt.NodeId, ct);
            lock (registrationState)
            {
                if (traffic?.Stopped == true)
                    throw new InvalidOperationException("This gateway instance has stopped admitting traffic.");
                activeNodeId = receipt.NodeId;
            }
            await FlushStopReceiptsAsync(receipt.NodeId, ct);
        }
        finally { registration.Release(); }
    }

    private async Task SynchronizeTrafficAsync(Guid nodeId, CancellationToken ct)
    {
        if (traffic is null) return;
        await trafficDelivery.WaitAsync(ct);
        try
        {
            var path = $"/internal/v1/nodes/{nodeId}/traffic-admission";
            // A concurrent management write can advance the revision between this read and its receipt.
            for (var attempt = 1; ; attempt++)
            {
                using var read = await client.GetAsync($"{path}?instanceId={settings.InstanceId}", ct);
                await EnsureCurrentAsync(read, nodeId, ct);
                var policy = await read.Content.ReadFromJsonAsync<TrafficAdmissionPolicy>(ct)
                    ?? throw new InvalidDataException("Missing traffic admission policy.");
                await traffic.ApplyAsync(nodeId, policy, ct);
                using var ack = await client.PostAsJsonAsync(path + "/ack", new TrafficAdmissionAck(settings.InstanceId, policy.Revision), ct);
                if (ack.StatusCode == HttpStatusCode.PreconditionFailed && attempt < 3) continue;
                await EnsureCurrentAsync(ack, nodeId, ct);
                return;
            }
        }
        finally { trafficDelivery.Release(); }
    }
    public async Task<DesiredConfigResponse?> DesiredAsync(CancellationToken ct)
    {await RegisterAsync(ct);var query=securityCapabilities is null && traffic is null?"":$"?instanceId={settings.InstanceId}";using var response=await (securityClient??client).GetAsync($"/internal/v1/nodes/{NodeId}/desired{query}",ct);if(response.StatusCode==HttpStatusCode.NoContent) return null;await EnsureCurrentAsync(response,NodeId,ct);return await response.Content.ReadFromJsonAsync<DesiredConfigResponse>(ct);}
    public async Task<bool> AckAsync(SnapshotEnvelope envelope,bool success,string? code,CancellationToken ct)
    {await RegisterAsync(ct);using var response=await (securityClient??client).PostAsJsonAsync($"/internal/v1/nodes/{NodeId}/ack",new NodeAck(settings.InstanceId,envelope.ReleaseId,envelope.ConfigVersion,envelope.DeploymentSequence,envelope.PayloadHash,DateTimeOffset.UtcNow,success,code),ct);if(response.StatusCode==HttpStatusCode.Conflict) {await ObserveRetirementAsync(response,NodeId,ct);return false;}response.EnsureSuccessStatusCode();return true;}
    public Task HeartbeatAsync(RuntimeGenerationStore store,CancellationToken ct,IGovernanceAdmissionStateProvider? governance=null)
        => ReportHeartbeatAsync(store, ct, governance);

    internal async Task<bool> ReportHeartbeatAsync(RuntimeGenerationStore store, CancellationToken ct,
        IGovernanceAdmissionStateProvider? governance)
    {
        if (traffic?.Stopped == true)
        {
            if (RegisteredId is Guid id) await FlushStopReceiptsAsync(id, ct);
            return false;
        }
        await RegisterAsync(ct);
        var generation = store.Current;
        var trafficAllowed = traffic?.CanServe ?? true;
        var ready = generation is not null && trafficAllowed && GovernanceReadiness.CanUse(generation, governance);
        using var response = await client.PostAsJsonAsync($"/internal/v1/nodes/{NodeId}/heartbeat",
            new NodeHeartbeat(settings.InstanceId, generation?.Envelope.ConfigVersion ?? 0,
                generation?.Envelope.DeploymentSequence ?? 0, ready ? "Ready" : "NotReady", snapshotSchemas,
                securityCapabilities, SampleDiagnostics(), traffic is null ? null : traffic.Revision ?? -1), ct);
        await EnsureCurrentAsync(response, NodeId, ct);
        if(response.Headers.Contains("X-WebApi-Traffic-Update")) await SynchronizeTrafficAsync(NodeId!.Value,ct);
        if(response.Headers.Contains("X-WebApi-Pending-Operation")) maintenance.Writer.TryWrite(true);
        await FlushStopReceiptsAsync(NodeId!.Value, ct);
        return !ready && generation is not null && trafficAllowed && governance is not null;
    }
    private async Task EnsureCurrentAsync(HttpResponseMessage response, Guid? nodeId, CancellationToken ct)
    {
        await ObserveRetirementAsync(response, nodeId, ct);
        response.EnsureSuccessStatusCode();
    }

    private async Task ObserveRetirementAsync(HttpResponseMessage response, Guid? nodeId, CancellationToken ct)
    {
        if (response.StatusCode == HttpStatusCode.Conflict && traffic is not null)
        {
            var code = await ReadConflictCodeAsync(response, ct);
            if (code is "node_instance_changed" or "retired_node_instance")
            {
                traffic.Stop();
                traffic.Quarantine();
                if (nodeId is Guid id) await ReportStopAsync(id, ct);
            }
        }
    }

    private static async Task<string?> ReadConflictCodeAsync(HttpResponseMessage response, CancellationToken ct)
    {
        try
        {
            var problem = await response.Content.ReadFromJsonAsync<JsonElement>(ct);
            if (problem.ValueKind == JsonValueKind.Object && problem.TryGetProperty("code", out var field) &&
                field.ValueKind == JsonValueKind.String && field.GetString() is { Length: > 0 and <= 64 } code &&
                code.All(c => char.IsAsciiLetterOrDigit(c) || c == '_')) return code;
        }
        catch (Exception e) when (e is JsonException or NotSupportedException) { }
        return null;
    }

    internal async Task StopTrafficAsync(CancellationToken ct)
    {
        traffic?.Stop();
        if (traffic is not null && RegisteredId is Guid id) await ReportStopAsync(id, ct);
    }

    private async Task ReportStopAsync(Guid nodeId, CancellationToken ct)
    {
        var saved = trafficOwner?.SaveStop(nodeId) == true;
        await stopDelivery.WaitAsync(ct);
        try
        {
            var stored = saved ? trafficOwner!.CurrentStop(nodeId) : null;
            using var response = await SendStopAsync(nodeId, settings.InstanceId, ct);
            response.EnsureSuccessStatusCode();
            if (stored is not null) trafficOwner!.Delivered(stored);
        }
        finally { stopDelivery.Release(); }
    }

    private async Task FlushStopReceiptsAsync(Guid nodeId, CancellationToken ct)
    {
        if (traffic is null || trafficOwner is null || Stopwatch.GetTimestamp() < Volatile.Read(ref nextStopScan)) return;
        if (!await stopDelivery.WaitAsync(0, ct)) return;
        try
        {
            var now = Stopwatch.GetTimestamp();
            if (now < nextStopScan) return;
            Volatile.Write(ref nextStopScan, now + 30 * Stopwatch.Frequency);
            using var budget = CancellationTokenSource.CreateLinkedTokenSource(ct);
            budget.CancelAfter(TimeSpan.FromSeconds(2));
            var batch = trafficOwner.Pending(nodeId, continueScan:true);
            await Task.WhenAll(batch.Select(stop => RetryHistoricalStopAsync(nodeId, stop, budget.Token)));
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        { logger?.LogWarning("Historical stop receipts are awaiting verification ({Reason}).", e.GetType().Name); }
        finally { stopDelivery.Release(); }
    }

    private async Task RetryHistoricalStopAsync(Guid nodeId, TrafficProcessOwner.PendingStop stop, CancellationToken ct)
    {
        try
        {
            using var response = await SendStopAsync(nodeId, stop.Instance, ct);
            if (response.IsSuccessStatusCode) { trafficOwner!.Delivered(stop); return; }
            var code = response.StatusCode == HttpStatusCode.Conflict ? await ReadConflictCodeAsync(response, ct) : null;
            logger?.LogWarning("Historical stop for instance {Instance} retained after control plane returned {Status} ({Code}).",
                stop.Instance, (int)response.StatusCode, code);
        }
        catch (Exception e) when (e is HttpRequestException or IOException or UnauthorizedAccessException)
        { logger?.LogWarning("Historical stop for instance {Instance} retained ({Reason}).", stop.Instance, e.GetType().Name); }
    }

    private Task<HttpResponseMessage> SendStopAsync(Guid nodeId, Guid instance, CancellationToken ct) =>
        client.PostAsJsonAsync($"/internal/v1/nodes/{nodeId}/traffic-admission/stopped",
            new TrafficInstanceStopped(instance), ct);

    internal ValueTask<bool> WaitForOperationAsync(CancellationToken ct) => maintenance.Reader.ReadAsync(ct);

    private NodeDiagnostics SampleDiagnostics()
    {
        lock (sampleLock)
        {
            using var process = Process.GetCurrentProcess();
            var now = Stopwatch.GetTimestamp();
            var cpu = process.TotalProcessorTime;
            var elapsed = Stopwatch.GetElapsedTime(previousTimestamp, now).TotalSeconds;
            double? percent = previousTimestamp == 0 || elapsed <= 0 ? null :
                Math.Clamp((cpu - previousCpu).TotalSeconds * 100 / (elapsed * Environment.ProcessorCount), 0, 100);
            var completed = requests?.Completed;
            double? rps = previousTimestamp == 0 || elapsed <= 0 || completed is null
                ? null : (completed.Value - previousCompleted) / elapsed;
            previousCompleted = completed ?? 0;
            previousCpu = cpu;
            previousTimestamp = now;
            return new(percent, process.WorkingSet64, lkgVersion?.Value, requests?.Concurrent, rps);
        }
    }

    public async Task<NodeOperation?> ClaimOperationAsync(CancellationToken ct)
    {
        await RegisterAsync(ct);
        using var response = await client.PostAsJsonAsync($"/internal/v1/nodes/{NodeId}/operations/claim", new NodeOperationClaim(settings.InstanceId), ct);
        if (response.StatusCode is HttpStatusCode.NoContent or HttpStatusCode.NotFound) return null;
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<NodeOperation>(ct);
    }

    public async Task CompleteOperationAsync(Guid id, NodeOperationResult result, CancellationToken ct)
    {
        using var response = await client.PostAsJsonAsync($"/internal/v1/nodes/{NodeId}/operations/{id}/complete", result, ct);
        response.EnsureSuccessStatusCode();
    }

    internal async Task<SecurityNodeMaterial> SecurityMaterialAsync(CancellationToken ct)
    {
        await RegisterAsync(ct);
        var security=securityClient??throw new InvalidOperationException("Gateway security evidence is unavailable.");
        using var response=await security.PostAsync($"/internal/v1/nodes/{NodeId}/security/material?instanceId={settings.InstanceId}",null,ct);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<SecurityNodeMaterial>(ct)??throw new InvalidDataException("Missing node security material.");
    }

    internal HeartbeatRecovery HeartbeatRecovery { get; } = new();

    internal async Task RecordSecurityProofAsync(CurrentSecurityProof proof, CancellationToken ct)
    {
        await SendSecurityReportAsync("current-proof", proof, ct);
        HeartbeatRecovery.ProofAccepted();
    }

    internal Task RecordSecurityAckAsync(SecurityAck ack,CancellationToken ct) =>
        SendSecurityReportAsync("ack",ack,ct);

    private async Task SendSecurityReportAsync<T>(string endpoint,T report,CancellationToken ct)
    {
        var security=securityClient??throw new InvalidOperationException("Gateway security evidence is unavailable.");
        using var response=await security.PostAsJsonAsync($"/internal/v1/nodes/{NodeId}/security/{endpoint}",report,ct);
        response.EnsureSuccessStatusCode();
    }
    // Reuse the node registration owner, bearer and three-second client deadline.
    internal async Task<HttpResponseMessage> PostUsageAsync<T>(string resource,T request,CancellationToken ct)
    {await RegisterAsync(ct);return await client.PostAsJsonAsync($"/internal/v1/nodes/{NodeId}/credential-usage/{resource}",request,WebApi.Contracts.CredentialUsage.UsageProtocolJson.Options,ct);}
    public void Dispose() {securityClient?.Dispose();client.Dispose();registration.Dispose();trafficDelivery.Dispose();stopDelivery.Dispose();}
}
