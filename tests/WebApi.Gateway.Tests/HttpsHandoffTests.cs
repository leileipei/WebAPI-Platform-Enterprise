using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Net.Security;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using WebApi.Domain.CredentialUsage;
using WebApi.Gateway.CredentialUsage;
using WebApi.Gateway.Storage;
using WebApi.Gateway.Workers;
using Xunit;

namespace WebApi.Gateway.Tests;

public sealed class HttpsHandoffTests : IDisposable
{
    private const string Source = "http://control-plane:8080";
    private const string Target = "https://control-plane:8444";
    private const string Prefix = "Gateway:HttpsHandoff:";
    private readonly string root = Directory.CreateTempSubdirectory("gateway-handoff-").FullName;
    private readonly CredentialUsageOptions options = UsageRecoveryTests.Options();
    private readonly GatewaySettings original;
    private readonly Guid collector = Guid.NewGuid();
    private string Checkpoint => Path.Combine(original.LkgDirectory, "credential-usage", "checkpoint.json");
    private static string Hash(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));

    public HttpsHandoffTests()
    {
        var secret = Path.Combine(root, "node-key");
        File.WriteAllText(secret, Convert.ToHexString(RandomNumberGenerator.GetBytes(32)));
        original = new(Guid.NewGuid(), "local-gateway-a", secret, Path.Combine(root, "lkg"), new(Source), false, Guid.NewGuid());
    }

    public void Dispose() => Directory.Delete(root, true);

    private async Task<UsageCheckpoint> Seed(bool pending = false)
    {
        var value = new UsageCheckpoint(original.EnvironmentId, original.NodeName, collector, 41,
            DateTimeOffset.UtcNow.AddMinutes(-10), [], [], []);
        if (pending)
        {
            var item = UsageRecoveryTests.Observation(7) with { EnvironmentId = original.EnvironmentId };
            value = new UsageBatchSealer(options).Seal(value with { Active = [item] }, original.InstanceId, DateTimeOffset.UtcNow);
        }
        using var writer = new UsageJournal(original, options);
        await writer.SaveAsync(value);
        await writer.MarkCleanStopAsync();
        return value;
    }

    private Dictionary<string, string?> Configuration() => new()
    {
        ["Gateway:EnvironmentId"] = original.EnvironmentId.ToString(),
        ["Gateway:NodeName"] = original.NodeName,
        ["Gateway:SecretFile"] = original.SecretFile,
        ["Gateway:LkgDirectory"] = original.LkgDirectory,
        ["Gateway:ControlPlaneUrl"] = Target,
        [Prefix + "Source"] = Source,
        [Prefix + "Target"] = Target,
        [Prefix + "EnvironmentId"] = original.EnvironmentId.ToString(),
        [Prefix + "NodeName"] = original.NodeName,
        [Prefix + "CollectorId"] = collector.ToString(),
        [Prefix + "CheckpointSha256"] = Hash(File.ReadAllBytes(Checkpoint)),
        [Prefix + "ServerCertificateSha256"] = new string('a', 64),
        [Prefix + "StartBeforeUtc"] = DateTimeOffset.UtcNow.AddHours(1).ToString("O")
    };
    private static GatewaySettings Read(Dictionary<string, string?> values) =>
        GatewaySettings.Read(new ConfigurationBuilder().AddInMemoryCollection(values).Build());

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Upgrade_restart_and_rollback_preserve_exact_pending_cores_and_progress(bool pending)
    {
        var previous = await Seed(pending);
        var before = File.ReadAllBytes(Checkpoint);
        var config = Configuration();
        var current = Read(config);
        Assert.Equal(new Uri(Target), current.ControlPlaneUrl);
        using (var tls = new UsageJournal(current, options))
        {
            var loaded = Assert.IsType<UsageCheckpoint>(await tls.LoadAsync());
            Assert.Equal(before, File.ReadAllBytes(Checkpoint));
            Assert.Equal(collector, loaded.CollectorId);
            Assert.Equal(previous.NextSequence, loaded.NextSequence);
            Assert.Equal(previous.Pending.Select(UsageBatchRules.CoreHash), loaded.Pending.Select(UsageBatchRules.CoreHash));
            using var competitor = new UsageJournal(original, options);
            await Assert.ThrowsAsync<IOException>(() => competitor.LoadAsync());
            await tls.SaveAsync(loaded);
        }
        using (var restart = new UsageJournal(Read(config), options))
        {
            var loaded = Assert.IsType<UsageCheckpoint>(await restart.LoadAsync());
            Assert.Equal(previous.Pending.Select(UsageBatchRules.CoreHash), loaded.Pending.Select(UsageBatchRules.CoreHash));
            // Model a durable ACK before returning to the previous image.
            await restart.SaveAsync(loaded with { Pending = [] });
            await restart.MarkCleanStopAsync();
        }
        using (var rollback = new UsageJournal(original with { InstanceId = Guid.NewGuid() }, options))
        {
            var loaded = Assert.IsType<UsageCheckpoint>(await rollback.LoadAsync());
            Assert.Empty(loaded.Pending);
            Assert.Equal(collector, loaded.CollectorId);
            Assert.Equal(previous.NextSequence, loaded.NextSequence);
            await rollback.SaveAsync(loaded);
        }
        using var replay = new UsageJournal(Read(config), options);
        await Assert.ThrowsAsync<InvalidDataException>(() => replay.LoadAsync());
    }

    [Fact]
    public async Task Stop_receipts_work_both_ways_only_with_explicit_handoff()
    {
        await Seed();
        var tls = Read(Configuration());
        var node = Guid.NewGuid();
        TrafficProcessOwner Open(GatewaySettings settings)
        {
            var owner = new TrafficProcessOwner(settings);
            owner.Open();
            owner.Registered(node);
            return owner;
        }
        using (var old = Open(original)) Assert.True(old.SaveStop(node));
        using (var strict = Open(original with { ControlPlaneUrl = new(Target) })) Assert.Empty(strict.Pending(node));
        using (var upgraded = Open(tls))
        {
            Assert.Equal(original.InstanceId, Assert.Single(upgraded.Pending(node)).Instance);
            Assert.True(upgraded.SaveStop(node));
        }
        using var rollback = Open(original);
        Assert.Contains(rollback.Pending(node), x => x.Instance == tls.InstanceId);
        Assert.Empty(rollback.Pending(Guid.NewGuid()));
    }

    [Theory]
    [InlineData("Source", "http://other:8080")]
    [InlineData("Target", "https://control-plane:8444/path")]
    [InlineData("EnvironmentId", "8bcc8686-b8d6-48e8-9cab-e459ef6e002f")]
    [InlineData("NodeName", "local-gateway-b")]
    [InlineData("StartBeforeUtc", "2000-01-01T00:00:00.0000000+00:00")]
    [InlineData("StartBeforeUtc", "2030-01-01T00:00:00")]
    [InlineData("CheckpointSha256", "")]
    [InlineData("ServerCertificateSha256", "no-pin")]
    [InlineData("CollectorId", "00000000-0000-0000-0000-000000000000")]
    [InlineData("Extra", "not-supported")]
    public async Task Partial_expired_or_wrong_scope_fails_before_start(string key, string value)
    {
        await Seed();
        var config = Configuration();
        config[Prefix + key] = value;
        Assert.Throws<InvalidOperationException>(() => Read(config));
    }

    [Theory]
    [InlineData("http://control-plane:8080")]
    [InlineData("https://elsewhere:8444")]
    [InlineData("https://control-plane:8444/?x=2")]
    [InlineData("https://control-plane:8444/#fragment")]
    [InlineData("https://control-plane:8444/../")]
    public async Task Another_transport_cannot_inherit_the_source(string target)
    {
        await Seed();
        var config = Configuration();
        config["Gateway:ControlPlaneUrl"] = config[Prefix + "Target"] = target;
        Assert.Throws<InvalidOperationException>(() => Read(config));
    }

    [Fact]
    public async Task Missing_foreign_or_modified_checkpoint_never_becomes_a_fresh_collector()
    {
        var c = await Seed(true);
        var config = Configuration();
        var bytes = File.ReadAllBytes(Checkpoint);
        using (var strict = new UsageJournal(original with { ControlPlaneUrl = new(Target) }, options))
            await Assert.ThrowsAsync<InvalidDataException>(() => strict.LoadAsync());
        foreach (var key in new[] { "CollectorId", "CheckpointSha256" })
        {
            var bad = new Dictionary<string,string?>(config) { [Prefix + key] = key == "CollectorId" ? Guid.NewGuid().ToString() : new string('c',64) };
            using var journal = new UsageJournal(Read(bad), options);
            await Assert.ThrowsAsync<InvalidDataException>(() => journal.LoadAsync());
            Assert.Equal(bytes, File.ReadAllBytes(Checkpoint));
        }
        File.WriteAllText(Checkpoint, "{");
        using (var corrupt = new UsageJournal(Read(config), options))
            await Assert.ThrowsAsync<InvalidDataException>(() => corrupt.LoadAsync());
        Assert.Equal("{", File.ReadAllText(Checkpoint));
        File.Delete(Checkpoint);
        using var missing = new UsageJournal(Read(config), options);
        await Assert.ThrowsAsync<InvalidDataException>(() => missing.LoadAsync());
        await Assert.ThrowsAsync<InvalidDataException>(() => missing.SaveAsync(c));
        Assert.False(File.Exists(Checkpoint));
    }

    [Fact]
    public async Task Startup_waits_for_validated_exclusive_recovery_before_traffic()
    {
        await Seed(true);
        var config = Configuration();
        config[Prefix + "CheckpointSha256"] = new string('d', 64);
        var settings = Read(config);
        var before = File.ReadAllBytes(Checkpoint);
        using var journal = new UsageJournal(settings, options);
        using var node = new NodeClient(settings);
        using var reporter = new CredentialUsageReporter(settings, options, new(options), journal, new(options),
            new(node), TimeProvider.System, NullLogger<CredentialUsageReporter>.Instance);
        await Assert.ThrowsAsync<InvalidDataException>(() => reporter.StartAsync(default));
        Assert.Equal(before, File.ReadAllBytes(Checkpoint));
        Assert.False(File.Exists(Path.Combine(Path.GetDirectoryName(Checkpoint)!, "https-handoff.json")));
    }

    [Fact]
    public async Task Changed_policy_or_broken_continuation_cannot_adopt_new_progress()
    {
        var value = await Seed();
        var config = Configuration();
        using (var first = new UsageJournal(Read(config), options))
        {
            await first.SaveAsync(value);
            await Assert.ThrowsAsync<InvalidDataException>(() => first.SaveAsync(value with { CollectorId = Guid.NewGuid() }));
        }
        var after = File.ReadAllBytes(Checkpoint);
        var changed = new Dictionary<string, string?>(config) { [Prefix + "ServerCertificateSha256"] = new string('e', 64) };
        using (var wrong = new UsageJournal(Read(changed), options))
            await Assert.ThrowsAsync<InvalidDataException>(() => wrong.LoadAsync());
        File.WriteAllText(Path.Combine(Path.GetDirectoryName(Checkpoint)!, "https-handoff.json"), "[]");
        using var broken = new UsageJournal(Read(config), options);
        await Assert.ThrowsAsync<InvalidDataException>(() => broken.LoadAsync());
        Assert.Equal(after, File.ReadAllBytes(Checkpoint));
    }

    [Fact]
    public async Task Clean_rollback_never_restores_an_old_enrollment_or_switches_collectors()
    {
        await Seed(true);
        var config = Configuration();
        var before = File.ReadAllBytes(Checkpoint);
        File.WriteAllText(original.SecretFile, new string('z',48));
        using var wrong = new UsageJournal(Read(config), options);
        await Assert.ThrowsAsync<InvalidDataException>(() => wrong.LoadAsync());
        Assert.Equal(before, File.ReadAllBytes(Checkpoint));
    }

    [Fact]
    public async Task Handoff_pins_the_leaf_in_addition_to_normal_chain_and_hostname_validation()
    {
        await Seed();
        using var key = ECDsa.Create();
        var request = new CertificateRequest("CN=control-plane", key, HashAlgorithmName.SHA256);
        using var cert = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddMinutes(-1), DateTimeOffset.UtcNow.AddHours(1));
        using var other = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddMinutes(-1), DateTimeOffset.UtcNow.AddHours(2));
        var config = Configuration();
        config[Prefix + "ServerCertificateSha256"] = Hash(cert.RawData);
        var settings = Read(config);
        using var handler = new SocketsHttpHandler();
        Assert.NotNull(settings.HttpsHandoff);
        settings.HttpsHandoff.Configure(handler);
        var validate = handler.SslOptions.RemoteCertificateValidationCallback!;
        Assert.True(validate(this, cert, null, SslPolicyErrors.None));
        Assert.False(validate(this, cert, null, SslPolicyErrors.RemoteCertificateNameMismatch));
        Assert.False(validate(this, cert, null, SslPolicyErrors.RemoteCertificateChainErrors));
        Assert.False(validate(this, other, null, SslPolicyErrors.None));
    }

    private sealed class InterruptedWrite(bool committed) : IUsageJournalFileSystem
    {
        private readonly PhysicalUsageJournalFileSystem physical = new();
        public Task<byte[]> ReadAsync(string path, CancellationToken ct) => physical.ReadAsync(path, ct);
        public Task WriteDurableAsync(string path, ReadOnlyMemory<byte> bytes, CancellationToken ct) =>
            physical.WriteDurableAsync(path, bytes, ct);
        public void Replace(string source, string destination)
        {
            if (Path.GetFileName(destination) != "checkpoint.json") { physical.Replace(source, destination); return; }
            if (committed) physical.Replace(source, destination);
            throw new IOException("Interrupted at checkpoint rename");
        }
        public void SyncDirectory(string path) => physical.SyncDirectory(path);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Interrupted_ack_keeps_exactly_the_committed_side_of_the_rename(bool committed)
    {
        var value = await Seed(true);
        var config = Configuration();
        var settings = Read(config);
        using (var first = new UsageJournal(settings, options))
            await first.SaveAsync(Assert.IsType<UsageCheckpoint>(await first.LoadAsync()));
        using (var interrupted = new UsageJournal(settings, options, new InterruptedWrite(committed)))
        {
            var loaded = Assert.IsType<UsageCheckpoint>(await interrupted.LoadAsync());
            await Assert.ThrowsAsync<IOException>(() => interrupted.SaveAsync(loaded with { Pending = [] }));
        }
        using var restarted = new UsageJournal(Read(config), options);
        var restored = Assert.IsType<UsageCheckpoint>(await restarted.LoadAsync());
        Assert.Equal(value.NextSequence, restored.NextSequence);
        if (committed) Assert.Empty(restored.Pending);
        else Assert.Equal(UsageBatchRules.CoreHash(Assert.Single(value.Pending)), UsageBatchRules.CoreHash(Assert.Single(restored.Pending)));
    }
}
