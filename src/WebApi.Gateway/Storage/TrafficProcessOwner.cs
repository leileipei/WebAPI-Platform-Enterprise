using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;
using WebApi.Contracts.Common;

namespace WebApi.Gateway.Storage;

public sealed class TrafficProcessOwner(GatewaySettings settings) : IDisposable
{
    private readonly Func<Guid?> boot = ReadBoot;
    internal TrafficProcessOwner(GatewaySettings settings, Func<Guid?> boot) : this(settings) => this.boot = boot;
    private static Guid? ReadBoot() => Guid.TryParse(File.ReadAllText("/proc/sys/kernel/random/boot_id").Trim(), out var value) ? value : null;
    private sealed record OwnerRecord(string DirectoryIdentity, Guid EnvironmentId, string NodeName, Guid NodeId, Guid InstanceId);
    internal sealed record PendingStop(Guid Instance, string Name, TrafficDirectory.FileId Identity);
    private TrafficDirectory? files;

    private string? identity;
    private OwnerRecord? previous;
    private ITrafficStopFiles? stops;
    private byte[]? stopKey;
    private Guid? registeredNode;
    private IEnumerator<string>? stopNames;
    private sealed record SignedStop(int Format, Guid EnvironmentId, string NodeName, string ControlPlaneSha256, Guid NodeId, Guid InstanceId, string Mac);
    private readonly string controlPlaneSha256 = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(settings.StorageControlPlane.AbsoluteUri)));
    private readonly object gate = new();
    public Guid? PreviousStoppedInstance { get { lock (gate) { files?.Verify(); return previous?.InstanceId; } } }

    public void Open()
    {
        lock (gate)
        {
            if (files is not null) { files.Verify(); return; }
            if (stops is not null) return;
            if (OperatingSystem.IsWindows()) { stops = new WindowsTrafficStopDirectory(settings.LkgDirectory); return; }
            var directory = TrafficDirectory.Open(settings.LkgDirectory);
            try
            {
                directory.Lock();
                try
                {
                    if (OperatingSystem.IsLinux() && boot() is Guid bootId)
                    {
                        var id = directory.Identity;
                        identity = $"{bootId:D}/{id.Major:x}:{id.Minor:x}/{id.Inode:x}";
                    }
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { identity = null; }
                if (identity is not null && directory.Read("owner.json") is { } record) previous = DecodeOwner(record.Bytes);
                files = directory; stops = directory;
            }
            catch { directory.Dispose(); throw; }
        }
    }

    internal void WithDirectory(Action<TrafficDirectory> action)
    {
        lock (gate) { Open(); action(files ?? throw new PlatformNotSupportedException()); }
    }

    private OwnerRecord? DecodeOwner(byte[] contents)
    {
        try
        {
            var value = JsonSerializer.Deserialize<OwnerRecord>(contents, CanonicalJson.Options);
            return identity is not null && value is not null && value.DirectoryIdentity == identity &&
                value.EnvironmentId == settings.EnvironmentId && value.NodeName == settings.NodeName &&
                value.NodeId != Guid.Empty && value.InstanceId != Guid.Empty ? value : null;
        }
        catch (JsonException) { return null; }
    }

    private byte[] Encode(Guid node) => JsonSerializer.SerializeToUtf8Bytes(
        new OwnerRecord(identity!, settings.EnvironmentId, settings.NodeName, node, settings.InstanceId), CanonicalJson.Options);

    public void Registered(Guid node)
    {
        lock (gate)
        {
            if (node == Guid.Empty || settings.InstanceId == Guid.Empty) throw new InvalidDataException("Invalid gateway owner.");
            if (node != registeredNode) { stopNames?.Dispose(); stopNames = null; }
            registeredNode = node;
            if (files is not null && identity is not null) files.Write("owner.json", Encode(node));
        }
    }

    internal void BindEnrollment(string secret)
    {
        lock (gate)
        {
            if (stopKey is not null) return;
            if (secret.Length is < 32 or > 1024 || secret.Any(char.IsWhiteSpace)) throw new InvalidDataException("Invalid node enrollment.");
            var raw = Encoding.UTF8.GetBytes(secret);
            try { stopKey = HMACSHA256.HashData(raw, "WebApi.Gateway/explicit-traffic-stop/v1"u8); }
            finally { CryptographicOperations.ZeroMemory(raw); }
        }
    }

    private byte[] Sign(SignedStop record)
    {
        if (stopKey is null) BindEnrollment(File.ReadAllText(settings.SecretFile).Trim());
        return HMACSHA256.HashData(stopKey!, CanonicalJson.Serialize(new {
            record.Format, record.EnvironmentId, record.NodeName, record.ControlPlaneSha256, record.NodeId, record.InstanceId }));
    }

    private SignedStop? DecodeStop(byte[] bytes)
    {
        try
        {
            var record = JsonSerializer.Deserialize<SignedStop>(bytes, CanonicalJson.Options);
            if (record is null || record.Format != 1 || record.EnvironmentId != settings.EnvironmentId ||
                record.NodeName != settings.NodeName || record.ControlPlaneSha256 != controlPlaneSha256 ||
                record.NodeId == Guid.Empty || record.InstanceId == Guid.Empty || record.Mac is not {Length:64} ||
                !record.Mac.All(char.IsAsciiHexDigitLower)) return null;
            return CryptographicOperations.FixedTimeEquals(Sign(record), Convert.FromHexString(record.Mac)) ? record : null;
        }
        catch (JsonException) { return null; }
    }

    internal bool SaveStop(Guid node)
    {
        lock (gate)
        {
            if (stops is null || node != registeredNode) return false;
            var name = StopName(node, settings.InstanceId);
            var existing = stops.Read(name);
            if (existing is { } receipt)
            {
                var decoded = DecodeStop(receipt.Bytes);
                if (decoded?.NodeId != node || decoded.InstanceId != settings.InstanceId)
                    throw new IOException("Gateway stop receipt does not match its registered instance.");
            }
            else
            {
                var record = new SignedStop(1, settings.EnvironmentId, settings.NodeName, controlPlaneSha256, node, settings.InstanceId, "");
                var bytes = JsonSerializer.SerializeToUtf8Bytes(record with { Mac = Convert.ToHexStringLower(Sign(record)) }, CanonicalJson.Options);
                if (bytes.Length > 4096) throw new InvalidDataException("Gateway stop receipt exceeds the supported size.");
                stops.Write(name, bytes);
            }
            return true;
        }
    }

    private static string StopName(Guid node, Guid instance) => $"stopped-{node:N}-{instance:N}.json";

    private PendingStop? ReadStop(Guid node, string name)
    {
        var record = stops!.Read(name);
        if (record is null) return null;
        var decoded = DecodeStop(record.Value.Bytes);
        return decoded?.NodeId == node && name == StopName(node, decoded.InstanceId)
            ? new(decoded.InstanceId, name, record.Value.Identity) : null;
    }

    internal PendingStop? CurrentStop(Guid node)
    {
        lock (gate) { return stops is null || registeredNode != node ? null : ReadStop(node, StopName(node, settings.InstanceId)); }
    }

    internal List<PendingStop> Pending(Guid node, bool continueScan = false)
    {
        lock (gate)
        {
            var result = new List<PendingStop>();
            if (stops is null || node != registeredNode) return result;
            var names = continueScan ? stopNames ??= stops.Names($"stopped-{node:N}-*.json").GetEnumerator()
                : stops.Names($"stopped-{node:N}-*.json").GetEnumerator();
            try
            {
                for (var examined = 0; examined < 8; examined++)
                {
                    if (!names.MoveNext()) { if (continueScan) { names.Dispose(); stopNames = null; } break; }
                    try { if (ReadStop(node, names.Current) is { } record) result.Add(record); }
                    catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* Keep unverifiable files for review. */ }
                }
            }
            finally { if (!continueScan) names.Dispose(); }
            return result;
        }
    }

    internal void Delivered(PendingStop stop)
    {
        lock (gate) { stops?.Remove(stop.Name, stop.Identity); }
    }

    public void Dispose()
    {
        lock (gate)
        {
            stopNames?.Dispose(); stopNames = null; stops?.Dispose(); stops = null; files = null; previous = null; identity = null; registeredNode = null;
            if (stopKey is not null) CryptographicOperations.ZeroMemory(stopKey);
            stopKey = null;
        }
    }
}

// The Linux volume and its private traffic directory remain anchored by file descriptors.
// The kernel lock is held on the directory itself for the entire gateway lifetime.
internal interface ITrafficStopFiles : IDisposable
{
    (byte[] Bytes, TrafficDirectory.FileId Identity)? Read(string name);
    IEnumerable<string> Names(string pattern);
    void Write(string name, byte[] bytes);
    void Remove(string name, TrafficDirectory.FileId identity);
}

internal sealed class TrafficDirectory : ITrafficStopFiles
{
    internal const string Name = "traffic-state";
    internal const string Quarantine = "registration-required";
    internal const string LegacyQuarantine = "traffic-registration-required";
    private const int NoEntry = 2, Exists = 17, NoLinkStat = 0x100;
    private static int CloseOnExec => OperatingSystem.IsMacOS() ? 0x1000000 : 0x80000;
    private static int NonBlock => OperatingSystem.IsMacOS() ? 4 : 0x800;
    private static int ExclusiveCreate => OperatingSystem.IsMacOS() ? 0xa00 : 0xc0;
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
    // Darwin ARM64 passes variadic openat's creation mode on the stack, after the eight integer argument registers.
    [DllImport("libc", EntryPoint="openat", SetLastError=true)]
    private static extern int DarwinArm64Create(SafeFileHandle dir, string name, int flags,
        nuint x3, nuint x4, nuint x5, nuint x6, nuint x7, uint mode);
    [DllImport("libc", SetLastError=true)] private static extern int mkdirat(SafeFileHandle dir, string name, uint mode);
    [DllImport("libc", SetLastError=true)] private static extern int flock(SafeFileHandle dir, int operation);
    [DllImport("libc", SetLastError=true)] private static extern int statx(SafeFileHandle dir, string name, int flags, uint mask, out Status stat);
    [DllImport("libc", SetLastError=true)] private static extern int unlinkat(SafeFileHandle dir, string name, int flags);
    [DllImport("libc", SetLastError=true)] private static extern int renameat(SafeFileHandle from, string old, SafeFileHandle to, string name);
    [DllImport("libc", SetLastError=true)] private static extern int fsync(SafeFileHandle file);
    [DllImport("libc")] private static extern uint geteuid();
    [StructLayout(LayoutKind.Explicit, Size = 144)]
    private struct DarwinStatus
    {
        [FieldOffset(0)] internal uint Device;
        [FieldOffset(4)] internal ushort Mode;
        [FieldOffset(6)] internal ushort Links;
        [FieldOffset(8)] internal ulong Inode;
        [FieldOffset(16)] internal uint Owner;
        [FieldOffset(64)] internal long ChangeSeconds;
        [FieldOffset(72)] internal long ChangeNanoseconds;
        [FieldOffset(96)] internal long Size;
    }
    [DllImport("libc", EntryPoint="fstat", SetLastError=true)] private static extern int DarwinStat(SafeFileHandle file, out DarwinStatus stat);
    [DllImport("libc", EntryPoint="fstatat", SetLastError=true)] private static extern int DarwinAt(SafeFileHandle dir, string name, out DarwinStatus stat, int flags);
    [DllImport("libc", EntryPoint="fstat$INODE64", SetLastError=true)] private static extern int DarwinStat64(SafeFileHandle file, out DarwinStatus stat);
    [DllImport("libc", EntryPoint="fstatat$INODE64", SetLastError=true)] private static extern int DarwinAt64(SafeFileHandle dir, string name, out DarwinStatus stat, int flags);
    private static int NoFollow => OperatingSystem.IsMacOS() ? 0x100 : RuntimeInformation.ProcessArchitecture switch {
        Architecture.X64 => 0x20000, Architecture.Arm64 => 0x8000, _ => throw new PlatformNotSupportedException() };
    private static int DirectoryFlags => (OperatingSystem.IsMacOS() ? 0x100000 : NoFollow >> 1) | NoFollow | CloseOnExec;
    private static SafeFileHandle Handle(int fd) => fd >= 0 ? new((IntPtr)fd, true) : throw Error();
    private static IOException Error() => new("Cannot verify gateway traffic storage (errno " + Marshal.GetLastPInvokeError() + ").");
    private static IOException Unsafe() => new("Gateway traffic storage identity or permissions are invalid.");
    private static Status? At(SafeFileHandle dir, string name)
    {
        if (OperatingSystem.IsMacOS())
        {
            var intel = RuntimeInformation.ProcessArchitecture == Architecture.X64;
            DarwinStatus value;
            var result = name.Length == 0
                ? (intel ? DarwinStat64(dir, out value) : DarwinStat(dir, out value))
                : (intel ? DarwinAt64(dir, name, out value, 0x20) : DarwinAt(dir, name, out value, 0x20));
            if (result != 0) return name.Length != 0 && Marshal.GetLastPInvokeError() == NoEntry ? null : throw Error();
            return new Status { Links=value.Links, Owner=value.Owner, Mode=value.Mode, Major=value.Device, Inode=value.Inode,
                Size=checked((ulong)value.Size), ChangeSeconds=value.ChangeSeconds, ChangeNanoseconds=checked((uint)value.ChangeNanoseconds) };
        }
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
        var path = OperatingSystem.IsMacOS() ? VerifiedPortableRoot(input) : Path.GetFullPath(input); var root = Root(path, true); SafeFileHandle? dir = null;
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
    public IEnumerable<string> Names(string pattern)
    {
        Verify();
        var path = OperatingSystem.IsLinux() ? "/proc/self/fd/" + directory.DangerousGetHandle() : Path.Combine(rootPath, Name);
        return Directory.EnumerateFiles(path, pattern).Select(Path.GetFileName)!;
    }
    public (byte[] Bytes, FileId Identity)? Read(string name)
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
    public void Write(string name, byte[] bytes) => Replace(directory, name, stream => stream.Write(bytes));
    internal void WritePolicy(Action<Stream> serialize) => Replace(root, "traffic-admission.json", serialize);
    private void Replace(SafeFileHandle dir, string name, Action<Stream> write)
    {
        CheckName(name); Verify();
        var existing = At(dir, name); if (existing is { } entry) CheckLeaf(entry);
        var temp = ".pending-" + Guid.NewGuid().ToString("N");
        var flags = 2 | ExclusiveCreate | NoFollow | CloseOnExec | NonBlock;
        using var handle = Handle(OperatingSystem.IsMacOS() && RuntimeInformation.ProcessArchitecture == Architecture.Arm64
            ? DarwinArm64Create(dir, temp, flags, 0, 0, 0, 0, 0, PrivateFile) : openat(dir, temp, flags, PrivateFile));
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
    public void Remove(string name, FileId identity) { CheckName(name); Verify(); Delete(directory, name, identity); }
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
    public void Dispose() { directory.Dispose(); root.Dispose(); }
}
