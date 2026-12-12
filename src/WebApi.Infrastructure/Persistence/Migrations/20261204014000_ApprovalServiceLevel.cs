using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

namespace WebApi.Infrastructure.Persistence.Migrations;

[DbContext(typeof(WebApiDbContext))]
[Migration(Id)]
public sealed class ApprovalServiceLevel : Migration
{
    internal const string Id = "20261204014000_ApprovalServiceLevel";

    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.AddColumn<DateTimeOffset>("approval_started_at","release_records",type:"timestamptz",nullable:true);
        migrationBuilder.AddColumn<DateTimeOffset>("approval_due_at","release_records",type:"timestamptz",nullable:true);
    }

    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.DropColumn("approval_due_at","release_records");
        migrationBuilder.DropColumn("approval_started_at","release_records");
    }
}
