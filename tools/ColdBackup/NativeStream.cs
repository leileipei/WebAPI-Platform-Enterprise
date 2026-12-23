// Linux-only offline adapter. The witness sees its ordinary block names and reads
// them sequentially. Mutable state and the active audit tail stay on tmpfs.
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.RegularExpressions;

internal static class NativeStream
{
    [DllImport("libc", SetLastError = true)]
    private static extern int mkfifo(string pathname, uint mode);

    internal static void Replay(string folder, string plan, Stream input, int passes, Action open)
    {
        var records = File.ReadAllLines(plan);
        var entries = new List<(string Path, int Length, byte[] Digest)>();
        int leases = 0, wire = 0;
        foreach (var line in records)
        {
            var fields = line.Split(' ');
            if (fields.Length != 3 || !int.TryParse(fields[1], out var length) ||
                length is <= 108 or > 134217728 || !Regex.IsMatch(fields[2], "^[0-9a-f]{64}$"))
                throw new InvalidDataException("Invalid block descriptor");
            var expected = wire == 0 && fields[0].StartsWith("leases-", StringComparison.Ordinal)
                ? $"leases-{++leases:D8}.dat" : $"wire-{++wire:D8}.dat";
            if (fields[0] != expected)
                throw new InvalidDataException("Out of order block");
            var path = Path.Combine(folder, expected);
            if (mkfifo(path, 384) != 0)
                throw new IOException("Cannot create private block pipe");
            entries.Add((path, length, Convert.FromHexString(fields[2])));
        }

        var buffer = new byte[1 << 20];
        for (var i = 0; i < passes; i++)
        {
            var writer = Task.Run(() =>
            {
                foreach (var entry in entries)
                {
                    using var stream = new FileStream(entry.Path, FileMode.Open, FileAccess.Write, FileShare.ReadWrite);
                    using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
                    int left = entry.Length;
                    while (left > 0)
                    {
                        int n = input.Read(buffer, 0, Math.Min(left, buffer.Length));
                        if (n == 0) throw new EndOfStreamException();
                        hash.AppendData(buffer, 0, n);
                        stream.Write(buffer, 0, n);
                        left -= n;
                    }
                    if (!hash.GetHashAndReset().AsSpan().SequenceEqual(entry.Digest))
                        throw new InvalidDataException("Block differs from source manifest");
                }
            });
            var reader = Task.Run(open);
            // Propagate either peer's first failure even when the other is waiting on a FIFO.
            Task.WhenAny(reader, writer).GetAwaiter().GetResult().GetAwaiter().GetResult();
            Task.WhenAll(reader, writer).GetAwaiter().GetResult();
        }
        if (input.ReadByte() != -1) throw new InvalidDataException("Trailing ledger bytes");
    }
}
