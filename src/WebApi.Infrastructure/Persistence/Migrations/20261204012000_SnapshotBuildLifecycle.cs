using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

namespace WebApi.Infrastructure.Persistence.Migrations;

[DbContext(typeof(WebApiDbContext))]
[Migration(Id)]
public sealed class SnapshotBuildLifecycle : Migration
{
    internal const string Id = "20261204012000_SnapshotBuildLifecycle";

    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.AddColumn<long>("snapshot_build_version", "release_records", type: "bigint", nullable: true);
        migrationBuilder.Sql("""
            WITH queued AS (
                SELECT id, environment_id, row_number() OVER (PARTITION BY environment_id ORDER BY created_at,id) AS ordinal
                FROM release_records WHERE release_type='publish' AND status='Building'
            )
            UPDATE release_records r SET snapshot_build_version=q.ordinal+COALESCE(
                (SELECT max(v.version_no) FROM gateway_config_versions v WHERE v.environment_id=q.environment_id),0)
            FROM queued q WHERE q.id=r.id;

            UPDATE gateway_config_versions v SET status='Validated'
            WHERE v.status='Publishing' AND EXISTS (SELECT 1 FROM gateway_config_snapshots s WHERE s.config_version_id=v.id)
              AND EXISTS (SELECT 1 FROM release_records r WHERE r.environment_id=v.environment_id
                AND r.to_config_version=v.version_no AND r.deployment_sequence>0 AND r.status='Publishing');

            -- A failed attempt to redeploy historical bytes need not have undone their earlier publication.
            WITH confirmed AS (
                SELECT v.id,v.environment_id,max(r.deployment_sequence) AS last_sequence,min(r.completed_at) AS first_published
                FROM gateway_config_versions v JOIN release_records r
                  ON r.environment_id=v.environment_id AND r.to_config_version=v.version_no
                WHERE r.status IN ('Succeeded','RolledBack') AND r.deployment_sequence>0 AND r.completed_at IS NOT NULL
                  AND EXISTS (SELECT 1 FROM gateway_config_snapshots s WHERE s.config_version_id=v.id)
                  AND (SELECT count(*) FROM release_targets t WHERE t.release_id=r.id)>=2
                  AND NOT EXISTS (SELECT 1 FROM release_targets t WHERE t.release_id=r.id AND NOT EXISTS
                    (SELECT 1 FROM gateway_acks a WHERE a.release_id=r.id AND a.node_id=t.node_id AND a.instance_id=t.instance_id
                       AND a.success AND a.deployment_sequence=r.deployment_sequence AND a.config_version=v.version_no AND a.payload_hash=v.snapshot_hash))
                GROUP BY v.id,v.environment_id
            ), ranked AS (
                SELECT *,max(last_sequence) OVER (PARTITION BY environment_id) AS current_sequence FROM confirmed
            )
            UPDATE gateway_config_versions v
            SET status=CASE WHEN confirmed.last_sequence=confirmed.current_sequence THEN 'Published' ELSE 'Superseded' END,
                published_at=COALESCE(v.published_at,confirmed.first_published)
            FROM ranked confirmed WHERE confirmed.id=v.id;
            """);
    }

    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.Sql("UPDATE gateway_config_versions SET status=CASE status WHEN 'Validated' THEN 'Publishing' ELSE 'Published' END WHERE status IN ('Validated','Superseded')");
        migrationBuilder.DropColumn("snapshot_build_version", "release_records");
    }
}
