using System.Globalization;
using System.Text.Json;

namespace WebApi.Gateway.Storage;

// A second process on the same volume cannot serve before the previous process releases this lock.
// On Linux, a copied backup has a different inode, device, or kernel boot identity.
public sealed class TrafficProcessOwner(GatewaySettings settings) : IDisposable
{
    private sealed record OwnerRecord(string FileIdentity, Guid EnvironmentId, string NodeName, Guid NodeId, Guid InstanceId);
    private FileStream? owner;
    private OwnerRecord? previous;
    private string? identity;
    public Guid? PreviousStoppedInstance => previous?.InstanceId;

    public void Open()
    {
        if (owner is not null) return;
        Directory.CreateDirectory(settings.LkgDirectory);
        var path = Path.Combine(settings.LkgDirectory, "traffic-owner.lock");
        owner = new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
        identity = FileIdentity(owner);
        if (identity is null || owner.Length is 0 or > 4096) return;
        try
        {
            var saved = JsonSerializer.Deserialize<OwnerRecord>(owner);
            if (saved?.FileIdentity == identity && saved.EnvironmentId == settings.EnvironmentId && saved.NodeName == settings.NodeName)
                previous = saved;
        }
        catch (JsonException) { /* An incomplete owner record cannot prove an earlier process has stopped. */ }
    }

    public void Registered(Guid node)
    {
        if (identity is null || owner is null) return;
        owner.Position = 0;
        owner.SetLength(0);
        JsonSerializer.Serialize(owner, new OwnerRecord(identity, settings.EnvironmentId, settings.NodeName, node, settings.InstanceId));
        owner.Flush(true);
        LkgStore.SyncDirectory(settings.LkgDirectory);
    }

    private static string? FileIdentity(FileStream file)
    {
        if (!OperatingSystem.IsLinux()) return null;
        try
        {
            var fd = file.SafeFileHandle.DangerousGetHandle().ToInt64().ToString(CultureInfo.InvariantCulture);
            var fields = File.ReadLines("/proc/self/fdinfo/" + fd).Select(line => line.Split(':', 2))
                .Where(pair => pair.Length == 2).ToLookup(pair => pair[0], pair => pair[1].Trim());
            var mount = fields["mnt_id"].FirstOrDefault();
            var inode = fields["ino"].FirstOrDefault();
            var device = File.ReadLines("/proc/self/mountinfo").Select(line => line.Split(' '))
                .FirstOrDefault(parts => parts.Length > 2 && parts[0] == mount)?[2];
            var boot = File.ReadAllText("/proc/sys/kernel/random/boot_id").Trim();
            return Guid.TryParse(boot, out _) && device is not null && ulong.TryParse(inode, out _) ? $"{boot}/{device}/{inode}" : null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return null; }
    }

    public void Dispose() => owner?.Dispose();
}
