using System.Security.Cryptography;
using System.Text.Json;
using Xunit;
namespace WebApi.EndToEnd.Tests;
public sealed class NetworkPolicyLoopTests
{
    [Fact, Trait("Scenario", "NetworkPolicies")]
    public async Task FixedImageIndependentNetworkPolicyEvidenceIsComplete()
    {
        var directory = System.Environment.GetEnvironmentVariable("WEBAPI_NETWORK_POLICY_RESULT_DIRECTORY");
        Assert.False(string.IsNullOrWhiteSpace(directory), "Missing evidence must fail, never skip.");
        await VerifyEvidence(directory!);
    }

    private static async Task VerifyEvidence(string directory)
    {
        var proofBytes = await File.ReadAllBytesAsync(Path.Combine(directory, "acceptance-input.json"));
        using var proofDocument = JsonDocument.Parse(proofBytes);
        using var resultDocument = JsonDocument.Parse(await File.ReadAllBytesAsync(Path.Combine(directory, "acceptance-result.json")));
        var proof = proofDocument.RootElement; var result = resultDocument.RootElement;
        Assert.True(result.GetProperty("passed").GetBoolean());
        Assert.Equal("isolated-pre-install", result.GetProperty("stage").GetString());
        Assert.Equal(Convert.ToHexStringLower(SHA256.HashData(proofBytes)), result.GetProperty("proofSha256").GetString());
        foreach (var key in new[] { "sourceRevision", "imageId", "ownerId" }) Assert.Equal(proof.GetProperty(key).GetString(), result.GetProperty(key).GetString());
        Assert.False(proof.GetProperty("runtime").GetProperty("restored").GetBoolean());
        Assert.True(proof.GetProperty("runtime").GetProperty("initializedEmpty").GetBoolean());
        Assert.Equal(7, result.GetProperty("actualContainers").GetArrayLength());
        Assert.NotEmpty(result.GetProperty("staticHashes").EnumerateObject());
        var ids = Enumerable.Range(1, 12).Select(i => $"P3-{i:00}").ToArray();
        Assert.Equal(ids, result.GetProperty("sections").EnumerateArray().Select(x => x.GetString()));
        Assert.Equal(ids, proof.GetProperty("sections").EnumerateArray().Select(x => x.GetProperty("id").GetString()).Order());
        var sections = proof.GetProperty("sections").EnumerateArray().ToDictionary(
            section => section.GetProperty("artifact").GetString()!,
            section => section.GetProperty("id").GetString()!, StringComparer.Ordinal);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var artifact in proof.GetProperty("artifacts").EnumerateArray())
        {
            var name = artifact.GetProperty("path").GetString()!;
            Assert.True(seen.Add(name), "Duplicate artifact");
            Assert.False(Path.IsPathRooted(name));
            Assert.DoesNotContain('\\', name);
            Assert.All(name.Split('/'), part => Assert.False(part is "" or "." or ".."));
            var bytes = await File.ReadAllBytesAsync(Path.Combine(directory, "public", name));
            Assert.Equal(artifact.GetProperty("sha256").GetString(), Convert.ToHexStringLower(SHA256.HashData(bytes)));
            if (!sections.Remove(name, out var sectionId)) continue;
            using var document = JsonDocument.Parse(bytes);
            Assert.Equal(sectionId, document.RootElement.GetProperty("id").GetString());
            Assert.True(document.RootElement.GetProperty("actual").GetBoolean());
            foreach (var key in new[] { "sourceRevision", "imageId", "ownerId" }) Assert.Equal(proof.GetProperty(key).GetString(), document.RootElement.GetProperty(key).GetString());
        }
        Assert.Empty(sections);
    }

    // Structural checks only. The independent scenario above still requires real evidence.
    [Fact, Trait("Scenario", "NetworkPolicies")]
    public async Task ReceiptRequiresEverySectionToMatchItsOwnListedArtifact()
    {
        var temp = Directory.CreateTempSubdirectory("network-policy-validation-");
        try
        {
            var root = temp.CreateSubdirectory("public").FullName;
            var ids = Enumerable.Range(1, 12).Select(i => $"P3-{i:00}").ToArray();
            const string sourceRevision = "test-revision", ownerId = "test-owner", imageId = "test-image";
            var artifacts = new List<object>();
            foreach (var id in ids)
            {
                var path = id + ".json";
                var bytes = JsonSerializer.SerializeToUtf8Bytes(new { id, actual = true, sourceRevision, imageId, ownerId });
                await File.WriteAllBytesAsync(Path.Combine(root, path), bytes);
                artifacts.Add(new { path, sha256 = Convert.ToHexStringLower(SHA256.HashData(bytes)) });
            }
            async Task Validate(IEnumerable<object> listed, bool swap)
            {
                var entries = ids.Select((id, i) => new { id, artifact = (swap && i < 2 ? ids[1-i] : id) + ".json" });
                var proof = JsonSerializer.SerializeToUtf8Bytes(new {
                    sourceRevision, imageId, ownerId, runtime = new { restored = false, initializedEmpty = true },
                    sections = entries, artifacts = listed
                });
                var result = new {
                    sourceRevision, imageId, ownerId, passed = true, stage = "isolated-pre-install",
                    proofSha256 = Convert.ToHexStringLower(SHA256.HashData(proof)),
                    actualContainers = Enumerable.Range(1, 7).Select(i => $"fixture-{i}"),
                    staticHashes = new { asset = "test" }, sections = ids
                };
                await File.WriteAllBytesAsync(Path.Combine(temp.FullName, "acceptance-input.json"), proof);
                await File.WriteAllBytesAsync(Path.Combine(temp.FullName, "acceptance-result.json"), JsonSerializer.SerializeToUtf8Bytes(result));
                await VerifyEvidence(temp.FullName);
            }
            await Validate(artifacts, false);
            await Assert.ThrowsAnyAsync<Xunit.Sdk.XunitException>(() => Validate(artifacts.Skip(1), false));
            await Assert.ThrowsAnyAsync<Xunit.Sdk.XunitException>(() => Validate(artifacts, true));
            await Assert.ThrowsAnyAsync<Xunit.Sdk.XunitException>(() => Validate(artifacts.Append(artifacts[0]), false));
        }
        finally
        {
            temp.Delete(recursive: true);
        }
    }
}
