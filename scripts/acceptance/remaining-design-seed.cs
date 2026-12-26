using System.Net.Http.Json;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Catalog;
using WebApi.Infrastructure.Catalog;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Integration.Tests.Support;
using Xunit;

namespace WebApi.Gateway.Tests;

[SupportedOSPlatform("linux")]
public sealed class RemainingDesignSession
{
    [Fact]
    public Task Run() => DirectoryAcceptanceSession.RunRemaining("remaining-design", RemainingDesignSeed.PrepareAsync);
}

public static class RemainingDesignSeed
{
    public static async Task PrepareAsync(ApiFixture f, IDictionary<string, object?> info, List<object> accounts)
    {
        var api = new Api { OrganizationId = f.Organization.Id, ProjectId = f.Project.Id, OwnerUserId = f.User.Id,
            Code = "DESIGN_REVIEW", Name = "目录设计验收", LifecycleStatus = "Draft" };
        const string doc = """{"openapi":"3.0.3","info":{"title":"Design order","version":"1"},"paths":{"/design-orders":{"get":{"operationId":"readDesign","responses":{"200":{"description":"OK","content":{"application/json":{"schema":{"$ref":"#/components/schemas/SourceReceipt"}}}}}}}},"components":{"schemas":{"SourceReceipt":{"type":"object","properties":{"sourceReceipt":{"type":"string"}},"required":["sourceReceipt"]}}}}""";
        ApiVersion Version(string name) => new() { ApiId = api.Id, Version = name, ChangeType = "compatible",
            Status = "Draft", CreatedBy = f.User.Id, OpenapiDocument = doc, OpenapiSource = doc, SourceFormat = "json", SchemaHash = CatalogService.Hash(doc) };
        var baseline = Version("3.0.0");
        var target = Version("3.1.0");
        target.ChangeType = "breaking";
        ApiParameter Parameter(ApiVersion version, bool required, string schema) => new() { ApiVersionId = version.Id,
            Location = "query", Name = "customer", DataType = "string", Required = required, Schema = schema, Description = "客户编码" };
        const string detailSchema = """{"type":"object","properties":{"units":{"type":"integer","minimum":1}},"required":["units"]}""";
        ApiSchema Response(ApiVersion version, int code, string name) => new() { ApiVersionId = version.Id,
            SchemaType = "response", Name = name, StatusCode = code, ContentType = "application/json", SchemaJson = detailSchema,
            SchemaHash = CatalogService.Hash(detailSchema), ExampleJson = """{"units":2}""" };
        var schema = Response(target, 200, "DesignResult");
        var qa = new EnvironmentRecord { ProjectId = f.Project.Id, Code = "DESIGN_QA", Name = "设计联调", SortOrder = 80 };
        var empty = new EnvironmentRecord { ProjectId = f.Project.Id, Code = "DESIGN_EMPTY", Name = "设计空环境", SortOrder = 81 };
        var cluster = new UpstreamCluster { ProjectId = f.Project.Id, EnvironmentId = qa.Id, Name = "Design QA Backend",
            LoadBalancingPolicy = "RoundRobin", HealthCheckPath = "/health", HealthCheckIntervalSec = 30 };
        var timeout = new Policy { OrganizationId = f.Organization.Id, ProjectId = f.Project.Id, Name = "设计验收超时",
            Type = "timeout", Config = """{"timeoutMs":6000}""" };
        await using (var db = f.Context())
        {
            db.AddRange(api, baseline, target, qa, empty, cluster, timeout, schema, Response(target, 404, "DesignNotFound"),
                Response(baseline, 200, "DesignResult"), Parameter(baseline, false, """{"type":"string"}"""),
                Parameter(target, true, """{"type":"string","pattern":"^[A-Z]+$"}"""));
            var reader = new UserRecord { Username = "design-reader", DisplayName = "设计只读", SecurityStamp = Guid.NewGuid().ToString("N") };
            var password = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
            reader.PasswordHash = new PasswordHasher<UserRecord>().HashPassword(reader, password);
            var role = new Role { OrganizationId = f.Organization.Id, Code = "DesignReadOnly", Name = "设计读取" };
            string[] readable = ["organization.read", "project.read", "environment.read", "api.read", "api.version.read",
                "api.schema.read", "route.read", "cluster.read", "release.read"];
            var permissionIds = await db.Set<Permission>().Where(p => readable.Contains(p.Code)).Select(p => p.Id).ToArrayAsync();
            Assert.Equal(readable.Length, permissionIds.Length);
            db.AddRange(role, reader, new UserRole { UserId = reader.Id, RoleId = role.Id },
                new UserProjectScope { UserId = reader.Id, OrganizationId = f.Organization.Id, ProjectId = f.Project.Id, AccessMode = "read_write" });
            db.AddRange(permissionIds.Select(id => new RolePermission { RoleId = role.Id, PermissionId = id }));
            await db.SaveChangesAsync();
            accounts.Add(new { name = "designReader", reader.Username, password });
        }
        using var response = await f.WriteAsync(HttpMethod.Post, $"/api/v1/environments/{f.Environment.Id}/routes",
            new SaveRouteRequest(null, target.Id, "设计验收路由", "/design-orders", ["GET"], f.Cluster.Id, Priority: 320, TimeoutMs: 10000));
        response.EnsureSuccessStatusCode();
        var route = (await response.Content.ReadFromJsonAsync<RouteDto>())!;
        info["designApiId"] = api.Id;
        info["designBaseVersionId"] = baseline.Id;
        info["designVersionId"] = target.Id;
        info["designSchemaId"] = schema.Id;
        info["designRouteId"] = route.Id;
        info["designPolicyId"] = timeout.Id;
        info["designQaEnvId"] = qa.Id;
        info["designEmptyEnvId"] = empty.Id;
        info["designQaClusterId"] = cluster.Id;
    }
}
