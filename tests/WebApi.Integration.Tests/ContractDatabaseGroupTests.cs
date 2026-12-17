using System.Security.Cryptography;
using Npgsql;
using WebApi.Integration.Tests.Support;
using Xunit;

namespace WebApi.Integration.Tests;

public sealed class ContractDatabaseGroupTests
{
    [Fact]
    public async Task ConfiguredDatabaseGroupsUseSeparatePostgresClusters()
    {
        var grouped = Environment.GetEnvironmentVariable("WEBAPI_CONTRACT_SPLIT_POSTGRES") == "1";
        var sharedHost = Environment.GetEnvironmentVariable("WEBAPI_TEST_DB_HOST") ?? "postgres";
        var groups = new Dictionary<ContractDatabaseGroup, string>
        {
            [ContractDatabaseGroup.Shared] = sharedHost,
            [ContractDatabaseGroup.GovernanceSecurityAck] = "postgres-security",
            [ContractDatabaseGroup.CredentialImpact] = "postgres-credential",
            [ContractDatabaseGroup.ImportSession] = "postgres-import"
        };
        var endpoints = new Dictionary<ContractDatabaseGroup, string>();
        foreach (var (group, host) in groups)
        {
            var settings = AdminSettings(group);
            Assert.Equal(grouped ? host : sharedHost, settings.Host);
            foreach (var (other, endpoint) in endpoints)
            {
                var isolated = await AreIsolatedAsync(endpoint, settings.ConnectionString);
                Assert.True(isolated == grouped,
                    $"PostgreSQL groups {other} and {group} should {(grouped ? "use separate instances" : "share one instance")}.");
            }
            endpoints.Add(group, settings.ConnectionString);
        }
    }

    [Fact]
    public async Task DifferentSessionsOnOneInstanceCompeteForTheSameLock()
    {
        var settings = AdminSettings(ContractDatabaseGroup.Shared);
        var first = settings.ConnectionString;
        settings.ApplicationName = "contract-group-contender";
        Assert.False(await AreIsolatedAsync(first, settings.ConnectionString));
    }

    private static NpgsqlConnectionStringBuilder AdminSettings(ContractDatabaseGroup group)
    {
        var database = new PostgresDatabase(group);
        var settings = new NpgsqlConnectionStringBuilder(database.AdministrativeConnectionString) { Pooling = false };
        // Advisory locks are scoped to a database. Always compare the same database on both sides.
        Assert.Equal("postgres", settings.Database);
        return settings;
    }

    private static async Task<bool> AreIsolatedAsync(string first, string second)
    {
        // Independent servers can have identical initdb system identifiers. Probe their live lock managers instead.
        await using var holder = new NpgsqlConnection(first);
        await using var contender = new NpgsqlConnection(second);
        await holder.OpenAsync();
        await contender.OpenAsync();
        var key = BitConverter.ToInt64(RandomNumberGenerator.GetBytes(sizeof(long)));
        await using var transaction = await holder.BeginTransactionAsync();
        Assert.True(await TryLockAsync(holder, key, transaction));
        var isolated = await TryLockAsync(contender, key);
        await transaction.RollbackAsync();
        // Each contender command runs in its own implicit transaction.
        Assert.True(await TryLockAsync(contender, key));
        return isolated;
    }

    private static async Task<bool> TryLockAsync(NpgsqlConnection connection, long key, NpgsqlTransaction? transaction = null)
    {
        await using var command = new NpgsqlCommand("SELECT pg_catalog.pg_try_advisory_xact_lock(@key)", connection, transaction);
        command.Parameters.AddWithValue("key", key);
        return Assert.IsType<bool>(await command.ExecuteScalarAsync());
    }
}
