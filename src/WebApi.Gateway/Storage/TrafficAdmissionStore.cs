using System.Collections.Frozen;
using System.Text.Json;
using WebApi.Contracts.Common;
using WebApi.Contracts.Gateway;

namespace WebApi.Gateway.Storage;

public sealed class TrafficAdmissionStore
{
    private sealed record Applied(TrafficAdmissionPolicy Policy, FrozenSet<Guid> Disabled);
    private readonly GatewaySettings settings;
    private readonly TrafficProcessOwner? owner;
    private readonly string path;
    private Applied? current;
    private readonly string quarantinePath;
    private int quarantined;
    private int stopped;

    public TrafficAdmissionStore(GatewaySettings settings, ILogger<TrafficAdmissionStore> log, TrafficProcessOwner? owner = null)
    {
        this.settings = settings; this.owner = owner;
        path = Path.Combine(settings.LkgDirectory, "traffic-admission.json");
        quarantinePath = Path.Combine(settings.LkgDirectory, "traffic-registration-required");
        try
        {
            if (OperatingSystem.IsLinux())
            {
                OnVolume(dir => {
                    quarantined = dir.HasQuarantine() ? 1 : 0;
                    var policy = dir.ReadPolicy(stream => JsonSerializer.Deserialize<TrafficAdmissionPolicy>(stream, CanonicalJson.Options));
                    if (policy is not null) current = Validate(policy);
                });
            }
            else
            {
                TrafficDirectory.VerifiedPortableRoot(settings.LkgDirectory);
                quarantined = PortableMarkerExists() ? 1 : 0;
                if (new FileInfo(path).LinkTarget is not null) throw new IOException("Unexpected traffic policy link.");
                using var stream = File.OpenRead(path);
                current = Validate(JsonSerializer.Deserialize<TrafficAdmissionPolicy>(stream, CanonicalJson.Options));
            }
        }
        catch (FileNotFoundException) { }
        catch (DirectoryNotFoundException) { }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException or InvalidDataException)
        {
            quarantined = 1;
            log.LogWarning("Local traffic admission policy is unavailable ({Reason}); waiting for the control plane.", e.GetType().Name);
        }
    }

    private void OnVolume(Action<TrafficDirectory> action)
    {
        try
        {
            if (owner is not null) { owner.WithDirectory(action); return; }
            using var directory = TrafficDirectory.Open(settings.LkgDirectory);
            action(directory);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            Volatile.Write(ref quarantined, 1);
            throw;
        }
    }

    private bool PortableMarkerExists()
    {
        try { _ = File.GetAttributes(quarantinePath); return true; }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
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
        if (OperatingSystem.IsLinux()) { OnVolume(dir => dir.Write(TrafficDirectory.Quarantine, [])); return; }
        TrafficDirectory.VerifiedPortableRoot(settings.LkgDirectory);
        Directory.CreateDirectory(settings.LkgDirectory);
        try
        {
            using var marker = new FileStream(quarantinePath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            marker.Flush(true);
        }
        catch (IOException) when (PortableMarkerExists()) { }
        LkgStore.SyncDirectory(settings.LkgDirectory);
    }

    private void ReleaseQuarantine()
    {
        if (Volatile.Read(ref quarantined) == 0 || Volatile.Read(ref stopped) != 0) return;
        if (OperatingSystem.IsLinux()) OnVolume(dir => dir.ClearQuarantine());
        else
        {
            TrafficDirectory.VerifiedPortableRoot(settings.LkgDirectory);
            if (new FileInfo(quarantinePath).LinkTarget is not null) throw new IOException("Unexpected traffic marker link.");
            File.Delete(quarantinePath); LkgStore.SyncDirectory(settings.LkgDirectory);
        }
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
        if (OperatingSystem.IsLinux())
        {
            OnVolume(dir => {
                dir.WritePolicy(stream => {
                    ct.ThrowIfCancellationRequested();
                    JsonSerializer.Serialize(stream, policy, CanonicalJson.Options);
                    ct.ThrowIfCancellationRequested();
                });
            });
            Volatile.Write(ref current, next);
            ReleaseQuarantine();
            return;
        }
        TrafficDirectory.VerifiedPortableRoot(settings.LkgDirectory);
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
