using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Common;
using WebApi.Contracts.Gateway;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;

namespace WebApi.Infrastructure.Gateway;

internal sealed record NodeTrafficState(long Revision = 0, bool Isolated = false, long? AppliedRevision = null,
    Guid? AppliedInstance = null, Guid[]? RetiringInstances = null, Guid? StoppedInstance = null,
    Dictionary<string,bool>? PendingApplications = null, int Protocol = 0)
{
    public bool AppliedToCurrent(GatewayNode node) => AppliedRevision == Revision && AppliedInstance?.ToString() == node.InstanceId;
    public bool Confirmed(GatewayNode node) => AppliedToCurrent(node) && RetiringInstances is not { Length: > 0 };
    public NodeTrafficState AfterReplacement(Guid instance)
    {
        var retiring = RetiringInstances ?? [];
        if (StoppedInstance != instance && !retiring.Contains(instance)) retiring = [.. retiring, instance];
        return this with { RetiringInstances = retiring, StoppedInstance = null };
    }

    public void SaveReceipt(GatewayNode node)
    {
        var value = Confirmed(node) ? this with { PendingApplications = null } : this;
        value.Write(node);
    }

    public string Tag(GatewayNode node) => $"\"{node.InstanceId}:{node.Enabled}:{Revision}\"";

    public static NodeTrafficState Read(GatewayNode node)
    {
        if (node.Metadata is null) return new();
        using var doc = JsonDocument.Parse(node.Metadata);
        return doc.RootElement.TryGetProperty("trafficAdmission", out var field)
            ? field.Deserialize<NodeTrafficState>(CanonicalJson.Options) ?? throw new InvalidDataException("Missing node traffic state.")
            : new();
    }

    public void Write(GatewayNode node)
    {
        var root = node.Metadata is null ? new JsonObject() : JsonNode.Parse(node.Metadata)!.AsObject();
        root["trafficAdmission"] = JsonSerializer.SerializeToNode(this, CanonicalJson.Options);
        node.Metadata = root.ToJsonString();
    }
}

public sealed class NodeTrafficAdmission(WebApiDbContext db, NodeIdentityService identities)
{
    public async Task<TrafficAdmissionPolicy> ReadAsync(NodeIdentity identity, Guid instance, CancellationToken ct)
    {
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        await LockEnvironmentAsync(identity.EnvironmentId, ct);
        var node = await identities.RevalidateAsync(identity, instance, ct);
        var state = NodeTrafficState.Read(node);
        var disabled = await (from env in db.Set<EnvironmentRecord>()
            join project in db.Set<Project>() on env.ProjectId equals project.Id
            from app in db.Set<ApplicationRecord>()
            where env.Id == node.EnvironmentId && app.OrganizationId == project.OrganizationId &&
                (app.ProjectId == null || app.ProjectId == project.Id) && app.Status == "Disabled"
            orderby app.Id select app.Id).ToArrayAsync(ct);
        var deleted = await db.Database.SqlQuery<Guid>($"""
            SELECT DISTINCT (event.detail->>'applicationId')::uuid AS "Value" FROM gateway_node_events event
            JOIN gateway_nodes n ON n.id=event.gateway_node_id
            WHERE n.environment_id={node.EnvironmentId} AND event.event_type='traffic.application.deleted'
            """).ToArrayAsync(ct);
        await tx.CommitAsync(ct);
        return new(node.Id, node.EnvironmentId, node.NodeName, state.Revision, state.Isolated, disabled.Union(deleted).Order().ToArray());
    }

    public async Task ConfirmAsync(NodeIdentity identity, TrafficAdmissionAck ack, CancellationToken ct)
    {
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        await LockEnvironmentAsync(identity.EnvironmentId, ct);
        var node = await identities.RevalidateAsync(identity, ack.InstanceId, ct);
        var state = NodeTrafficState.Read(node);
        if (ack.Revision != state.Revision)
            throw new ApiException(412, "traffic_revision_changed", "网关流量策略已更新，请重新读取。");
        if (state.StoppedInstance == ack.InstanceId) throw new ApiException(409, "retired_node_instance", "节点实例已停止。");
        if (!state.AppliedToCurrent(node))
        {
            (state with { AppliedRevision = ack.Revision, AppliedInstance = ack.InstanceId }).SaveReceipt(node);
            await db.SaveChangesAsync(ct);
        }
        await tx.CommitAsync(ct);
    }

    private Task LockEnvironmentAsync(Guid environment, CancellationToken ct) =>
        db.Database.ExecuteSqlInterpolatedAsync($"SELECT id FROM environments WHERE id={environment} FOR UPDATE", ct);

    public async Task RecordStoppedAsync(NodeIdentity identity, TrafficInstanceStopped receipt, CancellationToken ct)
    {
        var instanceId = receipt.InstanceId;
        var evidence = receipt.EvidenceSha256;
        if (evidence is not null && (evidence.Length != 64 || evidence.Any(c => !(c is >= '0' and <= '9' or >= 'a' and <= 'f'))))
            throw new ApiException(422, "invalid_stop_evidence", "停机回执摘要无效。");
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        await LockEnvironmentAsync(identity.EnvironmentId, ct);
        var node = await identities.RevalidateAsync(identity, null, ct);
        var state = NodeTrafficState.Read(node);
        var record = false;
        if (node.InstanceId == instanceId.ToString())
        {
            record = state.StoppedInstance != instanceId;
            state = state with { StoppedInstance = instanceId };
            node.Status = "NotReady";
        }
        else if (state.RetiringInstances?.Contains(instanceId) == true)
        {
            record = true;
            state = state with { RetiringInstances = state.RetiringInstances.Where(id => id != instanceId).ToArray() };
        }
        else if (!await db.Set<GatewayNodeEvent>().AnyAsync(e => e.GatewayNodeId == node.Id && e.EventType == "registered" &&
            EF.Functions.JsonContains(e.Detail, JsonSerializer.Serialize(new { instanceId }, CanonicalJson.Options)), ct))
            throw new ApiException(409, "unknown_traffic_instance", "未登记的节点实例。");
        var detail = JsonSerializer.Serialize(new {
            instanceId, source = evidence is null ? "gateway-process" : "managed-compose", evidenceSha256 = evidence
        });
        if (record || evidence is not null && !await db.Set<GatewayNodeEvent>().AnyAsync(e => e.GatewayNodeId == node.Id &&
            e.EventType == "traffic.instance.stopped" && EF.Functions.JsonContains(e.Detail, detail), ct))
            db.Add(new GatewayNodeEvent {
                GatewayNodeId = node.Id, EventType = "traffic.instance.stopped", Message = "节点实例已确认停止接流", Detail = detail
            });
        state.SaveReceipt(node);
        await db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);
    }

    internal static async Task<T> WaitForConfirmationAsync<T>(Func<Task<T>> read, Func<T,bool> pending, CancellationToken ct)
    {
        var timer = Stopwatch.StartNew();
        var value = await read();
        while (pending(value) && timer.Elapsed < TimeSpan.FromSeconds(7))
        {
            await Task.Delay(250, ct);
            value = await read();
        }
        return value;
    }
}
