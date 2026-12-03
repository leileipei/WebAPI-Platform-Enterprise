using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;
using WebApi.Contracts.Common;

namespace WebApi.Gateway.Storage;

public sealed class TrafficProcessOwner(GatewaySettings settings) : IDisposable
{
    private sealed record Receipt(string DirectoryIdentity, Guid EnvironmentId, string NodeName, Guid NodeId, Guid InstanceId);
    internal sealed record PendingStop(Guid Instance, string Name, TrafficDirectory.FileId Identity);
    private TrafficDirectory? files;
    private IDisposable? portableLock;
    private string? identity;
    private Receipt? previous;
    private readonly object gate = new();
    public Guid? PreviousStoppedInstance { get { lock (gate) { files?.Verify(); return previous?.InstanceId; } } }

    public void Open()
    {
        lock (gate)
        {
            if (files is not null) { files.Verify(); return; }
            if (portableLock is not null) return;
            if (!OperatingSystem.IsLinux()) { portableLock = TrafficDirectory.AcquirePortable(settings.LkgDirectory); return; }
            var directory = TrafficDirectory.Open(settings.LkgDirectory);
            try
            {
                directory.Lock();
                try
                {
                    var boot = File.ReadAllText("/proc/sys/kernel/random/boot_id").Trim();
                    if (Guid.TryParse(boot, out var bootId))
                    {
                        var id = directory.Identity;
                        identity = $"{bootId:D}/{id.Major:x}:{id.Minor:x}/{id.Inode:x}";
                    }
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { identity = null; }
                var record = directory.Read("owner.json");
                if (record is not null) previous = Decode(record.Value.Bytes);
                files = directory;
            }
            catch { directory.Dispose(); throw; }
        }
    }

    internal void WithDirectory(Action<TrafficDirectory> action)
    {
        lock (gate) { Open(); action(files ?? throw new PlatformNotSupportedException()); }
    }

    private Receipt? Decode(byte[] contents)
    {
        try
        {
            var value = JsonSerializer.Deserialize<Receipt>(contents, CanonicalJson.Options);
            return identity is not null && value is not null && value.DirectoryIdentity == identity &&
                value.EnvironmentId == settings.EnvironmentId && value.NodeName == settings.NodeName &&
                value.NodeId != Guid.Empty && value.InstanceId != Guid.Empty ? value : null;
        }
        catch (JsonException) { return null; }
    }

    private byte[] Encode(Guid node) => JsonSerializer.SerializeToUtf8Bytes(
        new Receipt(identity!, settings.EnvironmentId, settings.NodeName, node, settings.InstanceId), CanonicalJson.Options);

    public void Registered(Guid node)
    {
        lock (gate)
        {
            if (files is null || identity is null) return;
            if (node == Guid.Empty || settings.InstanceId == Guid.Empty) throw new InvalidDataException("Invalid gateway owner.");
            files.Write("owner.json", Encode(node));
        }
    }

    internal bool SaveStop(Guid node)
    {
        lock (gate)
        {
            if (files is null || identity is null) return false;
            var name = StopName(node, settings.InstanceId);
            var existing = files.Read(name);
            if (existing is { } receipt)
            {
                var decoded = Decode(receipt.Bytes);
                if (decoded?.NodeId != node || decoded.InstanceId != settings.InstanceId)
                    throw new IOException("Gateway stop receipt does not match its registered instance.");
            }
            else files.Write(name, Encode(node));
            return true;
        }
    }

    private static string StopName(Guid node, Guid instance) => $"stopped-{node:N}-{instance:N}.json";

    internal List<PendingStop> Pending(Guid node)
    {
        lock (gate)
        {
            var result = new List<PendingStop>();
            if (files is null || identity is null) return result;
            foreach (var name in files.Names($"stopped-{node:N}-*.json"))
            {
                var record = files.Read(name);
                if (record is null) continue;
                var stop = Decode(record.Value.Bytes);
                if (stop?.NodeId == node && name == StopName(node, stop.InstanceId))
                    result.Add(new(stop.InstanceId, name, record.Value.Identity));
            }
            return result;
        }
    }

    internal void Delivered(PendingStop stop)
    {
        lock (gate) { files?.Remove(stop.Name, stop.Identity); }
    }

    public void Dispose()
    {
        lock (gate) { files?.Dispose(); portableLock?.Dispose(); files = null; portableLock = null; previous = null; identity = null; }
    }
}

// The Linux volume and its private traffic directory remain anchored by file descriptors.
// The kernel lock is held on the directory itself for the entire gateway lifetime.
internal sealed class TrafficDirectory : IDisposable
{
    internal const string Name = "traffic-state";
    internal const string Quarantine = "registration-required";
    internal const string LegacyQuarantine = "traffic-registration-required";
    private const int NoEntry = 2, Exists = 17, CloseOnExec = 0x80000, NonBlock = 0x800, NoLinkStat = 0x100;
    private const uint PrivateFile = 0x180, PrivateDirectory = 0x1c0;
    private readonly SafeFileHandle root;
    private readonly SafeFileHandle directory;
    internal readonly record struct FileId(uint Major, uint Minor, ulong Inode);
    internal FileId Identity { get; }
    private readonly FileId rootIdentity;
    private readonly string rootPath;
    private TrafficDirectory(string path, SafeFileHandle root, SafeFileHandle directory)
    {
        this.root = root; this.directory = directory; rootPath = path;
        rootIdentity = InspectDirectory(root, false); Identity = InspectDirectory(directory, true);
    }

    [StructLayout(LayoutKind.Explicit, Size = 256)]
    private struct Status
    {
        [FieldOffset(0)] internal uint Mask;
        [FieldOffset(16)] internal uint Links;
        [FieldOffset(20)] internal uint Owner;
        [FieldOffset(28)] internal ushort Mode;
        [FieldOffset(32)] internal ulong Inode;
        [FieldOffset(40)] internal ulong Size;
        [FieldOffset(96)] internal long ChangeSeconds;
        [FieldOffset(104)] internal uint ChangeNanoseconds;
        [FieldOffset(136)] internal uint Major;
        [FieldOffset(140)] internal uint Minor;
        internal readonly FileId Id => new(Major, Minor, Inode);
    }
    [DllImport("libc", SetLastError=true)] private static extern int open(string path, int flags);
    [DllImport("libc", SetLastError=true)] private static extern int openat(SafeFileHandle dir, string name, int flags, uint mode);
    [DllImport("libc", SetLastError=true)] private static extern int mkdirat(SafeFileHandle dir, string name, uint mode);
    [DllImport("libc", SetLastError=true)] private static extern int flock(SafeFileHandle dir, int operation);
    [DllImport("libc", SetLastError=true)] private static extern int statx(SafeFileHandle dir, string name, int flags, uint mask, out Status stat);
    [DllImport("libc", SetLastError=true)] private static extern int unlinkat(SafeFileHandle dir, string name, int flags);
    [DllImport("libc", SetLastError=true)] private static extern int renameat(SafeFileHandle from, string old, SafeFileHandle to, string name);
    [DllImport("libc", SetLastError=true)] private static extern int fsync(SafeFileHandle file);
    [DllImport("libc")] private static extern uint geteuid();
    private static int NoFollow => RuntimeInformation.ProcessArchitecture switch {
        Architecture.X64 => 0x20000, Architecture.Arm64 => 0x8000, _ => throw new PlatformNotSupportedException() };
    private static int DirectoryFlags => (NoFollow >> 1) | NoFollow | CloseOnExec;
    private static SafeFileHandle Handle(int fd) => fd >= 0 ? new((IntPtr)fd, true) : throw Error();
    private static IOException Error() => new("Cannot verify gateway traffic storage (errno " + Marshal.GetLastPInvokeError() + ").");
    private static IOException Unsafe() => new("Gateway traffic storage identity or permissions are invalid.");
    private static Status? At(SafeFileHandle dir, string name)
    {
        if (statx(dir, name, name.Length == 0 ? 0x1000 : NoLinkStat, 0x7ff, out var stat) == 0)
            return (stat.Mask & 0x38f) == 0x38f ? stat : throw Unsafe();
        return name.Length != 0 && Marshal.GetLastPInvokeError() == NoEntry ? null : throw Error();
    }
    private static FileId InspectDirectory(SafeFileHandle dir, bool strict)
    {
        var s = At(dir, "")!.Value;
        if ((s.Mode & 0xf000) != 0x4000 || s.Owner != geteuid() ||
            (strict ? (s.Mode & 0xfff) != PrivateDirectory : (s.Mode & 0x12) != 0)) throw Unsafe();
        return s.Id;
    }
    private static SafeFileHandle Child(SafeFileHandle parent, string name, bool create)
    {
        var fd = openat(parent, name, DirectoryFlags, 0);
        if (fd < 0 && create && Marshal.GetLastPInvokeError() == NoEntry)
        {
            if (mkdirat(parent, name, PrivateDirectory) != 0 && Marshal.GetLastPInvokeError() != Exists) throw Error();
            Sync(parent); fd = openat(parent, name, DirectoryFlags, 0);
        }
        return Handle(fd);
    }
    private static SafeFileHandle Root(string path, bool create)
    {
        var root = Handle(open("/", DirectoryFlags));
        try
        {
            foreach (var part in path.Split('/', StringSplitOptions.RemoveEmptyEntries))
            {
                var next = Child(root, part, create); root.Dispose(); root = next;
            }
            return root;
        }
        catch { root.Dispose(); throw; }
    }
    internal static TrafficDirectory Open(string input)
    {
        var path = Path.GetFullPath(input); var root = Root(path, true); SafeFileHandle? dir = null;
        try
        {
            InspectDirectory(root, false); dir = Child(root, Name, true);
            return new(path, root, dir);
        }
        catch { dir?.Dispose(); root.Dispose(); throw; }
    }
    internal void Verify()
    {
        using var current = Root(rootPath, false);
        if (InspectDirectory(current, false) != rootIdentity || InspectDirectory(directory, true) != Identity ||
            At(root, Name)?.Id != Identity) throw Unsafe();
    }
    internal void Lock() { Verify(); if (flock(directory, 2 | 4) != 0) throw Error(); }
    private static void Sync(SafeFileHandle fd) { if (fsync(fd) != 0) throw Error(); }
    private static void CheckLeaf(Status s, bool legacy = false)
    {
        if ((s.Mode & 0xf000) != 0x8000 || s.Links != 1 || s.Owner != geteuid() ||
            (legacy ? (s.Mode & 0x12) != 0 : (s.Mode & 0xfff) != PrivateFile)) throw Unsafe();
    }
    private static void CheckName(string name)
    {
        if (name.Length == 0 || name is "." or ".." || name.IndexOfAny(['/','\0']) >= 0) throw Unsafe();
    }
    internal string[] Names(string pattern)
    {
        Verify();
        var names = Directory.GetFiles("/proc/self/fd/" + directory.DangerousGetHandle(), pattern);
        return names.Select(path => Path.GetFileName(path)).ToArray();
    }
    internal (byte[] Bytes, FileId Identity)? Read(string name)
    {
        return ReadChecked(directory, name, (stream, info) => {
            if (info.Size > 4096) throw Unsafe();
            var bytes = new byte[(int)info.Size]; stream.ReadExactly(bytes); return bytes;
        });
    }
    internal T? ReadPolicy<T>(Func<Stream,T?> parse) where T : class
    {
        return ReadChecked(root, "traffic-admission.json", (stream, _) => parse(stream))?.Data;
    }
    private (T Data, FileId Identity)? ReadChecked<T>(SafeFileHandle dir, string name, Func<FileStream,Status,T> read)
    {
        CheckName(name); Verify();
        var entry = At(dir, name); if (entry is null) return null;
        CheckLeaf(entry.Value);
        using var handle = Handle(openat(dir, name, NoFollow | CloseOnExec | NonBlock, 0));
        var s = At(handle, "")!.Value; CheckLeaf(s);
        if (s.Id != entry.Value.Id) throw Unsafe();
        using var stream = new FileStream(handle, FileAccess.Read);
        var result = read(stream, s);
        var after = At(handle, "")!.Value; CheckLeaf(after);
        if (after.Id != s.Id || after.Size != s.Size || after.ChangeSeconds != s.ChangeSeconds ||
            after.ChangeNanoseconds != s.ChangeNanoseconds || At(dir, name)?.Id != s.Id) throw Unsafe();
        Verify(); return (result, s.Id);
    }
    internal void Write(string name, byte[] bytes) => Replace(directory, name, stream => stream.Write(bytes));
    internal void WritePolicy(Action<Stream> serialize) => Replace(root, "traffic-admission.json", serialize);
    private void Replace(SafeFileHandle dir, string name, Action<Stream> write)
    {
        CheckName(name); Verify();
        var existing = At(dir, name); if (existing is { } entry) CheckLeaf(entry);
        var temp = ".pending-" + Guid.NewGuid().ToString("N");
        using var handle = Handle(openat(dir, temp, 2 | 0x40 | 0x80 | NoFollow | CloseOnExec | NonBlock, PrivateFile));
        var created = At(handle, "")!.Value; CheckLeaf(created);
        try
        {
            using var stream = new FileStream(handle, FileAccess.Write); write(stream); stream.Flush(true);
            var written = At(handle, "")!.Value; CheckLeaf(written); Verify();
            if (written.Id != created.Id || At(dir, temp)?.Id != written.Id || At(dir, name)?.Id != existing?.Id) throw Unsafe();
            if (renameat(dir, temp, dir, name) != 0) throw Error();
            Sync(dir);
            if (At(dir, name)?.Id != written.Id) throw Unsafe();
        }
        finally { if (At(dir, temp)?.Id == created.Id) Delete(dir, temp, created.Id); }
    }
    private void Delete(SafeFileHandle dir, string name, FileId expected, bool legacy = false)
    {
        var current = At(dir, name); if (current is null) return;
        CheckLeaf(current.Value, legacy);
        using var handle = Handle(openat(dir, name, NoFollow | NonBlock | CloseOnExec, 0));
        var opened = At(handle, "")!.Value; CheckLeaf(opened, legacy);
        if (opened.Id != expected || At(dir, name)?.Id != expected) throw Unsafe();
        if (unlinkat(dir, name, 0) != 0) throw Error(); Sync(dir);
    }
    internal void Remove(string name, FileId identity) { CheckName(name); Verify(); Delete(directory, name, identity); }
    internal bool HasQuarantine() { Verify(); return At(directory, Quarantine) is not null || At(root, LegacyQuarantine) is not null; }
    internal void ClearQuarantine()
    {
        Verify();
        if (At(root, LegacyQuarantine) is { } legacy) Delete(root, LegacyQuarantine, legacy.Id, true);
        if (At(directory, Quarantine) is { } current) Delete(directory, Quarantine, current.Id);
    }
    internal static string VerifiedPortableRoot(string input)
    {
        var path = Path.GetFullPath(input);
        if (OperatingSystem.IsMacOS())
        {
            foreach (var alias in new[] { "/tmp", "/var" })
                if ((path == alias || path.StartsWith(alias + "/", StringComparison.Ordinal)) &&
                    new DirectoryInfo(alias).ResolveLinkTarget(true)?.FullName == "/private" + alias)
                    path = "/private" + path;
        }
        for (var parent = new DirectoryInfo(path); parent is not null; parent = parent.Parent)
            if (parent.LinkTarget is not null) throw Unsafe();
        if (!OperatingSystem.IsWindows() && Directory.Exists(path) && (File.GetUnixFileMode(path) &
            (UnixFileMode.GroupWrite | UnixFileMode.OtherWrite)) != 0) throw Unsafe();
        return path;
    }
    internal static IDisposable AcquirePortable(string input)
    {
        var dir = Path.Combine(VerifiedPortableRoot(input), Name);
        if (OperatingSystem.IsWindows()) Directory.CreateDirectory(dir);
        else Directory.CreateDirectory(dir, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        VerifiedPortableRoot(dir);
        if (OperatingSystem.IsMacOS())
        {
            if ((File.GetUnixFileMode(dir) & (UnixFileMode)0x3f) != 0) throw Unsafe();
            var handle = Handle(open(dir, 0x00100000 | 0x00000100 | 0x01000000));
            if (flock(handle, 2 | 4) == 0) return handle;
            handle.Dispose(); throw Error();
        }
        var path = Path.Combine(dir, ".writer.lock");
        if (new FileInfo(path).LinkTarget is not null) throw Unsafe();
        return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
    }
    public void Dispose() { directory.Dispose(); root.Dispose(); }
}
