using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;

namespace WebApi.Integration.Tests.Support;

// These historical release and environment rows predate the December deployment columns.
internal sealed class HistoricalReleaseModel(ModelCustomizerDependencies dependencies) : ModelCustomizer(dependencies)
{
    public override void Customize(ModelBuilder modelBuilder, DbContext context)
    {
        base.Customize(modelBuilder, context);
        IgnoreLaterColumns(modelBuilder);
    }

    internal static void IgnoreLaterColumns(ModelBuilder modelBuilder)
    {
        modelBuilder.Entity<EnvironmentRecord>().Ignore(row => row.ExpectedGatewayVersion);
        modelBuilder.Entity<ReleaseRecord>()
            .Ignore(row => row.SnapshotBuildVersion)
            .Ignore(row => row.ApprovalStartedAt)
            .Ignore(row => row.ApprovalDueAt);
    }

    internal static void Configure(DbContextOptionsBuilder options) =>
        options.ReplaceService<IModelCustomizer, HistoricalReleaseModel>();

    internal static async Task<WebApiDbContext> OpenAtAsync(PostgresDatabase database, string migration)
    {
        await using var installer = database.Context();
        await installer.GetService<IMigrator>().MigrateAsync(migration);
        var options = new DbContextOptionsBuilder<WebApiDbContext>().UseNpgsql(database.ConnectionString);
        Configure(options);
        return new WebApiDbContext(options.Options);
    }
}
