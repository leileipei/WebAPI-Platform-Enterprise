using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Applications;
using WebApi.Contracts.Common;
using WebApi.Infrastructure.Persistence;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Infrastructure.Runtime;

namespace WebApi.Infrastructure.Applications;

internal static class ApplicationTrafficProjection
{
    internal const string DeletedEvent = "traffic.application.deleted";

    internal static async Task InvalidateAsync(WebApiDbContext db, ApplicationRecord app, CancellationToken ct,
        bool deleted = false)
    {
        var environments = await (from env in db.Set<EnvironmentRecord>()
            join project in db.Set<Project>() on env.ProjectId equals project.Id
            where project.OrganizationId == app.OrganizationId && (app.ProjectId == null || app.ProjectId == project.Id)
            select env.Id).ToArrayAsync(ct);
        if (environments.Length == 0) return;

        await db.Database.ExecuteSqlInterpolatedAsync($"""
            SELECT id FROM environments WHERE id = ANY({environments}) ORDER BY id FOR UPDATE
            """, ct);
        await db.Database.ExecuteSqlInterpolatedAsync($"""
            UPDATE gateway_nodes n SET metadata = jsonb_set(COALESCE(n.metadata, jsonb_build_object()), ARRAY['trafficAdmission'],
                COALESCE(n.metadata->'trafficAdmission', jsonb_build_object()) || jsonb_build_object(
                    'revision', COALESCE((n.metadata->'trafficAdmission'->>'revision')::bigint, 0) + 1,
                    'pendingApplications', COALESCE(NULLIF(n.metadata->'trafficAdmission'->'pendingApplications', 'null'::jsonb),
                        jsonb_build_object()) || jsonb_build_object(CAST({app.Id} AS text), true)))
            WHERE n.environment_id = ANY({environments}) AND NOT EXISTS (
                SELECT 1 FROM gateway_node_events h WHERE h.gateway_node_id = n.id AND h.event_type = {RuntimeEnvironmentAccess.ArchiveRetiredNodeEvent})
            """, ct);

        if (deleted)
        {
            // The environment still needs the denial when a later node loads a previously published snapshot.
            await db.Database.ExecuteSqlInterpolatedAsync($"""
                INSERT INTO gateway_node_events (gateway_node_id, event_type, message, detail, created_at)
                SELECT DISTINCT ON (n.environment_id) n.id, {DeletedEvent}, '已删除停用应用',
                    jsonb_build_object('applicationId', CAST({app.Id} AS text)), CURRENT_TIMESTAMP
                FROM gateway_nodes n WHERE n.environment_id = ANY({environments})
                ORDER BY n.environment_id, n.id
                """, ct);
        }
    }

    internal static async Task<string> ReadStatusAsync(WebApiDbContext db, ApplicationDto app, bool statusChanged, CancellationToken ct)
    {
        var requiresConfirmation = statusChanged || app.Status == "Disabled";
        var activation = await db.Database.SqlQuery<string>($"""
            SELECT CASE WHEN nodes.pending THEN 'GatewayPending'
                WHEN NOT {requiresConfirmation} THEN 'WorkingConfiguration'
                WHEN nodes.total = 0 THEN 'NoRegisteredGateways'
                ELSE 'GatewayConfirmed' END AS "Value"
            FROM applications a CROSS JOIN LATERAL (
                SELECT COUNT(*) AS total, BOOL_OR(
                    COALESCE((n.metadata->'trafficAdmission'->'pendingApplications') ? CAST(a.id AS text), false)
                    OR ({requiresConfirmation} AND (
                        (n.metadata->'trafficAdmission'->>'appliedInstance') IS DISTINCT FROM n.instance_id
                        OR (n.metadata->'trafficAdmission'->>'appliedRevision') IS NULL
                        OR (NOT (n.metadata->'trafficAdmission' ? 'pendingApplications') AND
                            (n.metadata->'trafficAdmission'->>'appliedRevision')::bigint < (n.metadata->'trafficAdmission'->>'revision')::bigint)
                        OR COALESCE(NULLIF(n.metadata->'trafficAdmission'->'retiringInstances', 'null'::jsonb), '[]'::jsonb) <> '[]'::jsonb))
                ) AS pending
                FROM gateway_nodes n JOIN environments env ON env.id = n.environment_id JOIN projects p ON p.id = env.project_id
                WHERE p.organization_id = a.organization_id AND (a.project_id IS NULL OR a.project_id = p.id)
                    AND NOT EXISTS (SELECT 1 FROM gateway_node_events h
                        WHERE h.gateway_node_id = n.id AND h.event_type = {RuntimeEnvironmentAccess.ArchiveRetiredNodeEvent})
            ) nodes
            WHERE a.id = {app.Id} AND a.status = {app.Status} AND a.revision = {app.Revision}
            """).SingleOrDefaultAsync(ct);
        return activation ?? throw new ApiException(409, "application_status_changed", "另一项操作已更改应用，请刷新。");
    }
}
