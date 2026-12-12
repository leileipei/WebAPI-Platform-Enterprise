using System.Text.Json;
using Npgsql;
using Xunit;

namespace WebApi.Integration.Tests.Support;

internal sealed record HistoricalRow(string Table, IReadOnlyDictionary<string, string> Columns)
{
    public static async Task<HistoricalRow> ReadAsync(NpgsqlConnection connection, string table)
    {
        using var builder = new NpgsqlCommandBuilder();
        var quotedTable = builder.QuoteIdentifier(table);
        await using var query = new NpgsqlCommand($"SELECT to_jsonb(t)::text FROM {quotedTable} t", connection);
        await using var reader = await query.ExecuteReaderAsync();
        Assert.True(await reader.ReadAsync(), $"Missing fixture row in {table}");
        using var row = JsonDocument.Parse(reader.GetString(0));
        var columns = row.RootElement.EnumerateObject()
            .ToDictionary(p => p.Name, p => p.Value.GetRawText(), StringComparer.Ordinal);
        Assert.False(await reader.ReadAsync(), $"Expected a single fixture row in {table}");
        return new HistoricalRow(table, columns);
    }

    public async Task AssertPreservedAsync(NpgsqlConnection connection)
    {
        var upgraded = await ReadAsync(connection, Table);
        foreach (var (name, originalValue) in Columns)
        {
            Assert.True(upgraded.Columns.TryGetValue(name, out var value), $"Missing historical column {Table}.{name}");
            Assert.Equal(originalValue, value);
        }
    }
}
