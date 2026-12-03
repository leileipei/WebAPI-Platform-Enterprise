using System.Collections.Frozen;
using System.Text.Json;
using WebApi.Contracts.Common;
using WebApi.Contracts.Gateway;

namespace WebApi.Gateway.Storage;

public sealed class TrafficAdmissionStore
{
    private sealed record Applied(TrafficAdmissionPolicy Policy, FrozenSet<Guid> Disabled);
    private readonly GatewaySettings settings;
    private readonly string path;
    private Applied? current;
    private readonly string quarantinePath;
    private int quarantined;
    private int stopped;

    public TrafficAdmissionStore(GatewaySettings settings, ILogger<TrafficAdmissionStore> log)
    {
        this.settings = settings;
        path = Path.Combine(settings.LkgDirectory, "traffic-admission.json");
        quarantinePath = Path.Combine(settings.LkgDirectory, "traffic-registration-required");
        quarantined = File.Exists(quarantinePath) ? 1 : 0;
        try
        {
            using var stream = File.OpenRead(path);
            var policy = JsonSerializer.Deserialize<TrafficAdmissionPolicy>(stream, CanonicalJson.Options);
            current = Validate(policy);
        }
        catch (FileNotFoundException) { }
        catch (DirectoryNotFoundException) { }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException or InvalidDataException)
        {
            log.LogWarning("Local traffic admission policy is unavailable ({Reason}); waiting for the control plane.", e.GetType().Name);
        }
    }

    public bool CanServe => IsAvailable && Volatile.Read(ref current) is { Policy.Isolated: false };
    public long? Revision => Volatile.Read(ref quarantined) == 0 ? Volatile.Read(ref current)?.Policy.Revision : null;
    internal bool Stopped => Volatile.Read(ref stopped) != 0;
    public bool AllowsApplication(Guid applicationId) => IsAvailable && Volatile.Read(ref current) is { } applied && !applied.Disabled.Contains(applicationId);

    private bool IsAvailable => Volatile.Read(ref stopped) == 0 && Volatile.Read(ref quarantined) == 0;
    internal void Stop() => Interlocked.Exchange(ref stopped, 1);

    internal void Quarantine()
    {
        Volatile.Write(ref quarantined, 1);
        Directory.CreateDirectory(settings.LkgDirectory);
        using var marker = new FileStream(quarantinePath, FileMode.OpenOrCreate, FileAccess.Write, FileShare.Read);
        marker.Flush(true);
        LkgStore.SyncDirectory(settings.LkgDirectory);
    }

    private void ReleaseQuarantine()
    {
        if (Volatile.Read(ref quarantined) == 0 || Volatile.Read(ref stopped) != 0) return;
        File.Delete(quarantinePath);
        LkgStore.SyncDirectory(settings.LkgDirectory);
        Volatile.Write(ref quarantined, 0);
    }

    private Applied Validate(TrafficAdmissionPolicy? policy)
    {
        if (policy is null || policy.NodeId == Guid.Empty || policy.EnvironmentId != settings.EnvironmentId ||
            policy.NodeName != settings.NodeName || policy.Revision < 0 || policy.DisabledApplicationIds is null ||
            policy.DisabledApplicationIds.Any(id => id == Guid.Empty))
            throw new InvalidDataException("Invalid traffic admission policy for this gateway.");
        return new(policy, policy.DisabledApplicationIds.ToFrozenSet());
    }

    // The node client serializes delivery. Persist first so an acknowledged restriction survives restart.
    internal async Task ApplyAsync(Guid nodeId, TrafficAdmissionPolicy policy, CancellationToken ct)
    {
        if (Stopped) throw new InvalidOperationException("A stopped gateway cannot apply a traffic policy.");
        var next = Validate(policy);
        if (policy.NodeId != nodeId) throw new InvalidDataException("Traffic policy belongs to a different node.");
        var prior = Volatile.Read(ref current);
        if (prior?.Policy.NodeId == nodeId)
        {
            if (policy.Revision < prior.Policy.Revision)
            {
                Quarantine();
                throw new InvalidDataException("Traffic policy revision regressed.");
            }
            if (policy.Revision == prior.Policy.Revision)
            {
                if (policy.Isolated != prior.Policy.Isolated || !next.Disabled.SetEquals(prior.Disabled))
                {
                    Quarantine();
                    throw new InvalidDataException("Traffic policy changed at the same revision.");
                }
                ReleaseQuarantine();
                return;
            }
        }
        Directory.CreateDirectory(settings.LkgDirectory);
        var temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            await using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096,
                FileOptions.Asynchronous | FileOptions.WriteThrough))
            {
                if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(temporary, UnixFileMode.UserRead | UnixFileMode.UserWrite);
                await JsonSerializer.SerializeAsync(stream, policy, CanonicalJson.Options, ct);
                await stream.FlushAsync(ct);
                stream.Flush(true);
            }
            ct.ThrowIfCancellationRequested();
            File.Move(temporary, path, true);
            LkgStore.SyncDirectory(settings.LkgDirectory);
            Volatile.Write(ref current, next);
            ReleaseQuarantine();
        }
        finally { File.Delete(temporary); }
    }
}
