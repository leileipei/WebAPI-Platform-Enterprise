namespace WebApi.Infrastructure.Comparisons;
public static class LegacyV2Fingerprint
{
    public const string EngineVersion="compatibility-v2";
    // Frozen v2 reports retain their source, dialect, adapter and format projection.
    // Register only their fingerprint; new comparisons must use the current rules.
    public static string Compute(ComparisonInput input)=>ContractNormalizer.Fingerprint(input,EngineVersion);
}
