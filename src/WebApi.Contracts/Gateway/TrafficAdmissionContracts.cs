using System.Text.Json.Serialization;

namespace WebApi.Contracts.Gateway;

public sealed record TrafficAdmissionPolicy(
    Guid NodeId, Guid EnvironmentId, string NodeName,
    [property:JsonRequired] long Revision, [property:JsonRequired] bool Isolated, Guid[] DisabledApplicationIds);
public sealed record TrafficInstanceStopped(Guid InstanceId, string? EvidenceSha256 = null);
public sealed record TrafficAdmissionAck(Guid InstanceId, long Revision);
public sealed record SetTrafficIsolationRequest([property:JsonRequired] bool Isolated);
