using Npgsql;
using WebApi.Integration.Tests.Support;
using Xunit;

namespace WebApi.Integration.Tests;

[Collection("MigrationIsolation")]
public sealed class PostgresDatabaseCleanupTests
{
    private static PostgresException Busy() => new("database in use", "ERROR", "ERROR", PostgresErrorCodes.ObjectInUse);

    [Fact]
    public async Task TransientSessionDuringDropCanFinishClosing()
    {
        var attempts = 0;
        await PostgresDatabase.DropWithRetryAsync(() =>
            ++attempts == 1 ? Task.FromException(Busy()) : Task.CompletedTask);
        Assert.Equal(2, attempts);
    }

    [Fact]
    public async Task ADatabaseThatStaysBusyStillFailsCleanup()
    {
        var attempts = 0;
        var error = await Assert.ThrowsAsync<PostgresException>(() =>
            PostgresDatabase.DropWithRetryAsync(() =>
            {
                attempts++;
                return Task.FromException(Busy());
            }));
        Assert.Equal(PostgresErrorCodes.ObjectInUse, error.SqlState);
        Assert.Equal(3, attempts);
    }

    [Fact]
    public async Task OtherDatabaseErrorsAreNotRetried()
    {
        var failure = new PostgresException("permission denied", "ERROR", "ERROR", PostgresErrorCodes.InsufficientPrivilege);
        var attempts = 0;
        var error = await Assert.ThrowsAsync<PostgresException>(() =>
            PostgresDatabase.DropWithRetryAsync(() =>
            {
                attempts++;
                return Task.FromException(failure);
            }));
        Assert.Same(failure, error);
        Assert.Equal(1, attempts);
    }

    [Fact]
    public async Task DroppingOneFixturePreservesTheOtherFixturesIdleConnection()
    {
        await using var sibling = new PostgresDatabase();
        await sibling.InitializeAsync();
        int pid;
        await using (var connection = await sibling.OpenAsync())
            pid = connection.ProcessID;

        var target = new PostgresDatabase();
        await target.InitializeAsync();
        await using (var connection = await target.OpenAsync())
            Assert.NotEqual(pid, connection.ProcessID);
        await target.DisposeAsync();

        await using var reused = await sibling.OpenAsync();
        Assert.Equal(pid, reused.ProcessID);
        await using var check = new NpgsqlCommand("SELECT EXISTS (SELECT FROM pg_database WHERE datname = @name)", reused);
        check.Parameters.AddWithValue("name", target.Name);
        Assert.Equal(target.RetainsDatabase, await check.ExecuteScalarAsync());
    }
}
