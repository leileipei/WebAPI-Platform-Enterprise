using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace WebApi.Gateway.Storage;

// Signed stop records are immutable. Existing records are opened without traversing reparse points.
[SupportedOSPlatform("windows")]
internal sealed class WindowsTrafficStopDirectory : ITrafficStopFiles
{
    private const uint ReadAccess = 0x80000000, DeleteAccess = 0x10000, OpenReparsePoint = 0x200000;
    private readonly string path;
    private readonly SafeFileHandle directory;
    private readonly SafeFileHandle owner;
    private readonly SecurityIdentifier user;

    internal WindowsTrafficStopDirectory(string root)
    {
        var parent = Directory.CreateDirectory(TrafficDirectory.VerifiedPortableRoot(root));
        using var identity = WindowsIdentity.GetCurrent();
        user = identity.User ?? throw Error();
        CheckPermissions(parent);
        path = Path.Combine(parent.FullName, TrafficDirectory.Name);
        var state = new DirectoryInfo(path);
        if (!state.Exists)
        {
            var access = new DirectorySecurity();
            access.SetAccessRuleProtection(true, false);
            access.AddAccessRule(new FileSystemAccessRule(user, FileSystemRights.FullControl,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
            state.Create(access);
        }
        CheckPermissions(state);
        TrafficDirectory.VerifiedPortableRoot(path);
        directory = OpenFile(path,0x80,3,IntPtr.Zero,3,OpenReparsePoint | 0x02000000,IntPtr.Zero);
        try
        {
            if (directory.IsInvalid || !GetFileInformationByHandle(directory,out var entry) ||
                (entry.Attributes & (uint)(FileAttributes.Directory | FileAttributes.ReparsePoint)) != (uint)FileAttributes.Directory) throw Error();
            owner = OpenFile(Leaf(".writer.lock"),ReadAccess | 0x40000000,0,IntPtr.Zero,4,OpenReparsePoint,IntPtr.Zero);
            try { if (owner.IsInvalid) throw Error(); Inspect(owner); }
            catch { owner.Dispose(); throw; }
        }
        catch { directory.Dispose(); throw; }
    }

    private void CheckPermissions(DirectoryInfo dir)
    {
        static bool Privileged(SecurityIdentifier sid) => sid.IsWellKnown(WellKnownSidType.LocalSystemSid) ||
            sid.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid);
        var access = dir.GetAccessControl(AccessControlSections.Owner | AccessControlSections.Access);
        if (access.GetOwner(typeof(SecurityIdentifier)) is not SecurityIdentifier ownerSid ||
            ownerSid != user && !Privileged(ownerSid)) throw new UnauthorizedAccessException("Untrusted traffic storage owner.");
        const FileSystemRights mutating = FileSystemRights.Write | FileSystemRights.Delete |
            FileSystemRights.DeleteSubdirectoriesAndFiles | FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;
        foreach (FileSystemAccessRule rule in access.GetAccessRules(true,true,typeof(SecurityIdentifier)))
        {
            var sid = (SecurityIdentifier)rule.IdentityReference;
            if (rule.AccessControlType == AccessControlType.Allow && (rule.PropagationFlags & PropagationFlags.InheritOnly) == 0 &&
                (rule.FileSystemRights & mutating) != 0 && sid != user && !Privileged(sid))
                throw new UnauthorizedAccessException("Untrusted traffic storage writer.");
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInformation
    {
        internal uint Attributes, CreatedLow, CreatedHigh, AccessedLow, AccessedHigh, WrittenLow, WrittenHigh;
        internal uint Volume, SizeHigh, SizeLow, Links, FileIndexHigh, FileIndexLow;
        internal readonly TrafficDirectory.FileId Id => new(Volume, 0, ((ulong)FileIndexHigh << 32) | FileIndexLow);
    }
    [DllImport("kernel32.dll", EntryPoint="CreateFileW", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern SafeFileHandle OpenFile(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation info);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern uint GetFileType(SafeFileHandle file);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool SetFileInformationByHandle(SafeFileHandle file, int type, ref byte value, uint length);
    [DllImport("kernel32.dll", EntryPoint="MoveFileExW", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern bool MoveWriteThrough(string from, string to, uint flags);
    private string Leaf(string name)
    {
        TrafficDirectory.VerifiedPortableRoot(path);
        if (name.Length == 0 || name is "." or ".." || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) throw Error();
        return Path.Combine(path,name);
    }
    private static IOException Error() => new("Cannot verify Windows traffic stop storage (error " + Marshal.GetLastPInvokeError() + ").");
    private static SafeFileHandle? Open(string path, bool deleting = false)
    {
        var file = OpenFile(path, ReadAccess | (deleting ? DeleteAccess : 0), 1, IntPtr.Zero, 3, OpenReparsePoint, IntPtr.Zero);
        if (!file.IsInvalid) return file;
        var error = Marshal.GetLastPInvokeError(); file.Dispose();
        return error is 2 or 3 ? null : throw Error();
    }
    private static FileInformation Inspect(SafeFileHandle file)
    {
        if (GetFileType(file) != 1 || !GetFileInformationByHandle(file,out var info) ||
            (info.Attributes & (uint)(FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)) != 0 ||
            info.Links != 1 || info.SizeHigh != 0 || info.SizeLow > 4096) throw Error();
        return info;
    }
    public IEnumerable<string> Names(string pattern)
    {
        TrafficDirectory.VerifiedPortableRoot(path);
        return Directory.EnumerateFiles(path,pattern).Select(Path.GetFileName)!;
    }
    public (byte[] Bytes, TrafficDirectory.FileId Identity)? Read(string name)
    {
        using var file = Open(Leaf(name)); if (file is null) return null;
        var info = Inspect(file);
        using var stream = new FileStream(file,FileAccess.Read);
        var bytes = new byte[info.SizeLow]; stream.ReadExactly(bytes);
        var end = Inspect(file);
        if (end.Id != info.Id || end.SizeLow != info.SizeLow || end.WrittenLow != info.WrittenLow || end.WrittenHigh != info.WrittenHigh) throw Error();
        return (bytes,info.Id);
    }
    public void Write(string name, byte[] bytes)
    {
        var target = Leaf(name); var temporary = Leaf(".stop-" + Guid.NewGuid().ToString("N"));
        using (var file = new FileStream(temporary,FileMode.CreateNew,FileAccess.Write,FileShare.None,4096,FileOptions.WriteThrough))
        { file.Write(bytes); file.Flush(true); }
        try { if (!MoveWriteThrough(temporary,target,8)) throw Error(); }
        finally { File.Delete(temporary); }
    }
    public void Remove(string name, TrafficDirectory.FileId identity)
    {
        using var file = Open(Leaf(name),deleting:true); if (file is null) return;
        if (Inspect(file).Id != identity) throw Error();
        byte dispose = 1;
        if (!SetFileInformationByHandle(file,4,ref dispose,1)) throw Error();
    }
    public void Dispose() { owner.Dispose(); directory.Dispose(); }
}
