using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using WebApi.Contracts.CredentialUsage;
using WebApi.Contracts.Gateway;

internal static class TrafficHandoffCommand
{
    private const string Journal = "/evidence/credential-usage/checkpoint.json";
    private const string HandoffFile = "/evidence/credential-usage/https-handoff.json";
    private sealed record JournalObservation(Guid Instance, Guid Environment, string Node, string ControlPlane,
        string EnrollmentHash, DateTime WriteTime);
    private sealed record Call(string Service, Guid NodeId, Guid InstanceId, string? EvidenceSha256, string? Mac);

    internal static async Task<int> RunAsync(string command)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(18));
        try
        {
            if (command == "traffic-handoff-journal")
            {
                var (first, _) = await ObserveAsync(deadline.Token);
                while (true)
                {
                    await Task.Delay(250, deadline.Token);
                    if (File.GetLastWriteTimeUtc(Journal) <= first.WriteTime) continue;
                    var (next, checksum) = await ObserveAsync(deadline.Token);
                    if (next with { WriteTime = first.WriteTime } != first || next.WriteTime <= first.WriteTime)
                        throw new InvalidDataException();
                    var handoffMac = await ReadHandoffMacAsync(checksum, deadline.Token);
                    Write(new { instanceId=next.Instance, environmentId=next.Environment, nodeName=next.Node,
                        next.ControlPlane, next.EnrollmentHash, checksum, handoffMac, firstWrite=first.WriteTime, lastWrite=next.WriteTime,
                        observedAt=DateTimeOffset.UtcNow, bootId=Guid.Parse(File.ReadAllText("/proc/sys/kernel/random/boot_id").Trim()) });
                    return 0;
                }
            }
            using var input = Console.OpenStandardInput();
            var bytes = new byte[1025];
            var size = await input.ReadAtLeastAsync(bytes,bytes.Length,throwOnEndOfStream:false,cancellationToken:deadline.Token);
            if (size == bytes.Length) return 2;
            var request = JsonSerializer.Deserialize<Call>(bytes.AsSpan(0,size),new JsonSerializerOptions(JsonSerializerDefaults.Web));
            if (request is null || request.Service is not ("gateway-a" or "gateway-b") ||
                request.NodeId == Guid.Empty || request.InstanceId == Guid.Empty) return 2;
            var secret = File.ReadAllText("/run/secrets/node-" + request.Service[^1]).Trim();
            using var handler = new SocketsHttpHandler { UseProxy=false, UseCookies=false, AllowAutoRedirect=false };
            using var client = new HttpClient(handler) { BaseAddress=new Uri("http://127.0.0.1:8080") };
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer",secret);
            var path = $"/internal/v1/nodes/{request.NodeId:D}/traffic-admission";
            if (command == "traffic-handoff-read")
            {
                var policy = await client.GetFromJsonAsync<TrafficAdmissionPolicy>(path+"?instanceId="+request.InstanceId,deadline.Token);
                if (policy is null || policy.NodeId != request.NodeId) return 1;
                Write(new { policy.NodeId, policy.EnvironmentId, policy.NodeName, request.InstanceId });
            }
            else
            {
                if (request.EvidenceSha256 is not { Length:64 } digest || !digest.All(char.IsAsciiHexDigitLower) ||
                    request.Mac is not { Length:64 } signature || !signature.All(char.IsAsciiHexDigitLower)) return 2;
                var message = $"webapi/managed-compose/stopped/v1\n{request.NodeId:D}\n{request.InstanceId:D}\n{digest}";
                var mac=HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret),Encoding.UTF8.GetBytes(message));
                if (!CryptographicOperations.FixedTimeEquals(mac,Convert.FromHexString(signature))) return 2;
                using var response = await client.PostAsJsonAsync(path+"/stopped",new {request.InstanceId,request.EvidenceSha256},deadline.Token);
                if (response.StatusCode != System.Net.HttpStatusCode.NoContent) return 1;
                Write(new { reported=true });
            }
            return 0;
        }
        catch (Exception e) when (e is not (OutOfMemoryException or StackOverflowException))
        {
            Console.Error.WriteLine("Gateway handoff evidence or authenticated control plane unavailable.");
            return 1;
        }
    }

    private static async Task<string?> ReadHandoffMacAsync(string checksum, CancellationToken ct)
    {
        var file = new FileInfo(HandoffFile);
        if (file.LinkTarget is not null) throw new InvalidDataException();
        if (!file.Exists) return null;
        await using var stream = File.OpenRead(HandoffFile);
        if (stream.Length is < 1 or > 1024) throw new InvalidDataException();
        using var document = await JsonDocument.ParseAsync(stream, new JsonDocumentOptions { MaxDepth = 3 }, ct);
        if (document.RootElement.GetArrayLength() != 2) throw new InvalidDataException();
        foreach (var proof in document.RootElement.EnumerateArray())
            if (proof.GetProperty("checksum").GetString() == checksum) return proof.GetProperty("mac").GetString();
        return null;
    }

    private static async Task<(JournalObservation Observation, string Checksum)> ObserveAsync(CancellationToken ct)
    {
        if (new DirectoryInfo("/evidence/credential-usage").LinkTarget is not null || new FileInfo(Journal).LinkTarget is not null)
            throw new InvalidDataException();
        await using var stream=File.OpenRead(Journal);
        if (stream.Length is < 1 or > 157286400) throw new InvalidDataException();
        var written=File.GetLastWriteTimeUtc(stream.SafeFileHandle);
        using var document=await JsonDocument.ParseAsync(stream,new JsonDocumentOptions{MaxDepth=16},ct);
        var root=document.RootElement;
        if (root.GetProperty("format").GetInt32()!=1) throw new InvalidDataException();
        var identity=root.GetProperty("identity");
        var checkpoint=root.GetProperty("checkpoint");
        var writer=root.GetProperty("writerInstanceId").GetGuid();
        var environment=identity.GetProperty("environmentId").GetGuid();
        var node=identity.GetProperty("nodeName").GetString()!;
        if (writer==Guid.Empty || environment==Guid.Empty || checkpoint.GetProperty("environmentId").GetGuid()!=environment ||
            checkpoint.GetProperty("nodeName").GetString()!=node) throw new InvalidDataException();
        using var hash=SHA256.Create();
        using var sink=new CryptoStream(Stream.Null,hash,CryptoStreamMode.Write);
        await JsonSerializer.SerializeAsync(sink,new{format=1,identity,writerInstanceId=writer,checkpoint},UsageProtocolJson.Options,ct);
        await sink.FlushFinalBlockAsync(ct);
        var checksum = Convert.ToHexStringLower(hash.Hash!);
        if (checksum != root.GetProperty("checksum").GetString()) throw new InvalidDataException();
        return (new(writer,environment,node,identity.GetProperty("controlPlane").GetString()!,identity.GetProperty("enrollmentHash").GetString()!,written), checksum);
    }
    private static void Write<T>(T value) => Console.WriteLine(JsonSerializer.Serialize(value,new JsonSerializerOptions(JsonSerializerDefaults.Web)));
}
