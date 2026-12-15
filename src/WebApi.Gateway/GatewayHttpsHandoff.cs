using System.Globalization;
using System.Net.Security;
using System.Security.Cryptography;
using System.Text;

namespace WebApi.Gateway;

// A deployment-scoped transport change. Storage continues to belong to the original
// managed endpoint; this value must never be used as an HTTP client's destination.
internal sealed record GatewayHttpsHandoff(Guid CollectorId, string CheckpointSha256,
    string ServerCertificateSha256, string Policy)
{
    internal static readonly Uri Original = new("http://control-plane:8080");

    internal static GatewayHttpsHandoff? Read(IConfiguration config, Guid environment, string node)
    {
        var section = config.GetSection("Gateway:HttpsHandoff");
        if (!section.Exists()) return null;
        string[] fields = ["Source", "Target", "EnvironmentId", "NodeName", "CollectorId",
            "CheckpointSha256", "ServerCertificateSha256", "StartBeforeUtc"];
        var values = fields.Select(k => section[k]).ToArray();
        static bool Digest(string? v) => v is { Length: 64 } && v.All(char.IsAsciiHexDigitLower);
        if (section.Value is not null || section.GetChildren().Count() != fields.Length ||
            section.GetChildren().Any(c => c.GetChildren().Any()) ||
            values[0] != "http://control-plane:8080" ||
            values[1] is not ("https://control-plane:8444" or "https://control-plane:8080") ||
            config["Gateway:ControlPlaneUrl"] != values[1] || values[2] != environment.ToString("D") ||
            node is not ("local-gateway-a" or "local-gateway-b") || values[3] != node ||
            !Guid.TryParseExact(values[4], "D", out var collector) || collector == Guid.Empty ||
            collector.ToString("D") != values[4] || !Digest(values[5]) || !Digest(values[6]) ||
            !DateTimeOffset.TryParseExact(values[7], ["yyyy-MM-dd'T'HH:mm:ss.FFFFFFF'Z'", "yyyy-MM-dd'T'HH:mm:ss.FFFFFFF'+00:00'"],
                CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var deadline) ||
            deadline <= DateTimeOffset.UtcNow || !CredentialUsage.CredentialUsageOptions.Read(config).Enabled)
            throw new InvalidOperationException("Invalid or expired managed HTTPS handoff.");
        return new(collector, values[5]!, values[6]!, "webapi/gateway-https-handoff/v1\n" + string.Join('\n', values));
    }

    internal void Configure(SocketsHttpHandler handler)
    {
        handler.UseProxy = false;
        handler.SslOptions.RemoteCertificateValidationCallback = (_, certificate, _, errors) =>
            errors == SslPolicyErrors.None && certificate is not null &&
            Convert.ToHexStringLower(certificate.GetCertHash(HashAlgorithmName.SHA256)) == ServerCertificateSha256;
    }

    internal async Task ProbeAsync(Uri target, CancellationToken ct)
    {
        // No enrollment credential is sent during the preflight, even to a pinned server.
        var handler = new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false };
        Configure(handler);
        using var client = new HttpClient(handler) { BaseAddress = target, Timeout = TimeSpan.FromSeconds(5) };
        using var response = await client.GetAsync("/health/live", HttpCompletionOption.ResponseHeadersRead, ct);
        if (response.StatusCode != System.Net.HttpStatusCode.OK)
            throw new InvalidOperationException("HTTPS handoff control plane is not live.");
    }

    internal string Mac(HMACSHA256 signer, string checksum) =>
        Convert.ToHexStringLower(signer.ComputeHash(Encoding.UTF8.GetBytes(Policy + "\n" + checksum)));
}
