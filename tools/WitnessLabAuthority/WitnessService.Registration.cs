using System.Diagnostics;
using System.Text.Json;
using WebApi.Domain.CredentialSecurity;

namespace WitnessLabAuthority;

internal sealed partial class WitnessService
{
    // Time and history are requested concurrently. Waiting inside the serial
    // wire audit blocks the companion request and unrelated lease renewals.
    private async Task PreviewRegistrationAsync(HttpRequest request, string endpoint, CancellationToken token)
    {
        const int limit = IndependentEvidenceSession.MaxWireBytes;
        if (request.ContentLength > limit || !request.HasJsonContentType()) return;
        request.EnableBuffering(bufferThreshold: limit + 1);
        try
        {
            var bytes = await LabWire.ReadBodyAsync(request, limit);
            var challenge = LabWire.Read<EvidenceChallenge>(bytes, canonical: true);
            await WaitForObservationAsync(challenge, endpoint, token);
        }
        catch (OperationCanceledException) when (!token.IsCancellationRequested) { }
        catch (Exception error) when (error is LabRejection or IOException or InvalidDataException or
            UnauthorizedAccessException or JsonException or FormatException or ArgumentException)
        {
            // Preview has no authority. The audited path validates the original
            // bytes, re-reads the registry and either rejects or signs as usual.
        }
        finally
        {
            request.Body.Position = 0;
        }
    }

    private async Task WaitForObservationAsync(EvidenceChallenge q, string endpoint, CancellationToken token)
    {
        var started = DateTimeOffset.UtcNow;
        var tick = Stopwatch.GetTimestamp();
        var reads = 0;
        var active = false;
        var retired = false;
        await IngressConvergence.WaitForRegistrationAsync(q, () =>
        {
            lock (gate)
            {
                var current = registry.Current(DateTimeOffset.UtcNow, preview: true);
                var state = store.State;
                var checkpoint = state.Enrollment is null ? current.Checkpoint : state.Checkpoint;
                LabWire.Require(current.EnvironmentId == q.EnvironmentId && state.Pending is null &&
                    checkpoint.SecurityGeneration == q.SecurityGeneration && checkpoint.Epoch == q.Epoch &&
                    checkpoint.HeadHash == q.HeadHash && current.Gateways.Any(g => g.NodeId == q.NodeId));
                reads++;
                active = current.Gateways.Any(g => g.NodeId == q.NodeId && g.InstanceId == q.InstanceId);
                retired = !active && state.SeenGateways.Any(g => g.InstanceId == q.InstanceId);
                return active || retired ? current : null;
            }
        }, token);

        if (reads == 0 || (reads == 1 && active)) return;
        var row = new { started, at = DateTimeOffset.UtcNow, endpoint, q.NodeId, q.InstanceId,
            active, retired, reads, elapsedMs = Stopwatch.GetElapsedTime(tick).TotalMilliseconds };
        lock (gate)
            File.AppendAllText("/authority-state/registration-observation.jsonl",
                JsonSerializer.Serialize(row, JsonSerializerOptions.Web) + "\n");
    }
}
