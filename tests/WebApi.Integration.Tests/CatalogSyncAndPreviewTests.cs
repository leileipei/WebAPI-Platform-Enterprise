using System.Net.Http.Json;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using WebApi.Infrastructure.Contracts;
using WebApi.Contracts.Catalog;
using WebApi.Infrastructure.Persistence.Entities;
using WebApi.Integration.Tests.Support;
using Xunit;
using Xunit.Abstractions;

namespace WebApi.Integration.Tests;

public sealed class CatalogSyncAndPreviewTests(
    MigratedDatabaseTemplateFixture template,
    ITestOutputHelper output) : IClassFixture<MigratedDatabaseTemplateFixture>
{
    [Fact]
    public async Task ReferencedPathItemOperationsUseTheSameParserForSelectionAndDraftSynchronization()
    {
        await using var f=await ApiFixture.CreateAsync(async fixture=>{
            await fixture.InitializeAsync(builder=>builder.Services.AddSingleton(new SchemaValidationSettings(
                Environment.GetEnvironmentVariable("WEBAPI_RUNTIME_TOOL_DLL")??throw new InvalidOperationException("RuntimeTool missing"))));
            await fixture.SeedCatalogAsync();using var login=await fixture.LoginAsync();login.EnsureSuccessStatusCode();
        },template.Template);
        const string source="""
        {"openapi":"3.1.0","info":{"title":"Referenced sync","version":"1"},
          "paths":{"/referenced":{"$ref":"#/components/pathItems/Shared"}},
          "components":{"pathItems":{"Shared":{
            "get":{"operationId":"read","parameters":[{"name":"readQuery","in":"query","schema":{"type":"string"}}],
              "responses":{"200":{"description":"read","content":{"application/json":{"schema":{"type":"string"}}}}}},
            "post":{"operationId":"write","parameters":[{"name":"writeQuery","in":"query","required":true,"schema":{"type":"integer"}}],
              "responses":{"201":{"description":"write","content":{"application/json":{"schema":{"type":"object","properties":{"writeField":{"type":"string"}},"required":["writeField"]}}}}}}
          }}}}
        """;
        using var create=await f.WriteAsync(HttpMethod.Post,$"/api/v1/apis/{f.Api.Id}/versions",new{version="2.0.0",openapiDocument=source,openapiSource=source,sourceFormat="json"});
        Assert.True(create.IsSuccessStatusCode,await create.Content.ReadAsStringAsync());
        var version=(await create.Content.ReadFromJsonAsync<VersionDto>())!;var path=$"/api/v1/versions/{version.Id}";
        using var preview=await f.Client.GetAsync(path+"/sync-openapi/operations");
        Assert.Equal(HttpStatusCode.OK,preview.StatusCode);
        var operations=await preview.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(version.Id,operations.GetProperty("versionId").GetGuid());Assert.Equal(version.Revision,operations.GetProperty("revision").GetInt64());
        Assert.Equal(new[]{"read","write"},operations.GetProperty("operations").EnumerateArray().Select(op=>op.GetProperty("id").GetString()).ToArray());
        Assert.Equal(new[]{"GET","POST"},operations.GetProperty("operations").EnumerateArray().Select(op=>op.GetProperty("method").GetString()).ToArray());
        Assert.All(operations.GetProperty("operations").EnumerateArray(),op=>{Assert.Equal("/referenced",op.GetProperty("path").GetString());Assert.True(op.GetProperty("supported").GetBoolean());});
        using var ambiguous=await f.WriteAsync(HttpMethod.Post,path+"/sync-openapi",new{},$"\"{version.Revision}\"");
        Assert.Equal(HttpStatusCode.UnprocessableEntity,ambiguous.StatusCode);
        Assert.Equal("operation_required",(await ambiguous.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString());
        using var sync=await f.WriteAsync(HttpMethod.Post,path+"/sync-openapi",new{operationId="write"},$"\"{version.Revision}\"");
        Assert.True(sync.IsSuccessStatusCode,await sync.Content.ReadAsStringAsync());
        var parameters=(await f.Client.GetFromJsonAsync<ParameterDto[]>(path+"/parameters"))!;
        var schemas=(await f.Client.GetFromJsonAsync<SchemaDto[]>(path+"/schemas"))!;
        Assert.Equal("writeQuery",Assert.Single(parameters).Name);Assert.True(parameters[0].Required);
        var response=Assert.Single(schemas);Assert.Equal(201,response.StatusCode);Assert.Contains("writeField",response.SchemaJson);
        var final=(await f.Client.GetFromJsonAsync<VersionDto>(path))!;Assert.Equal(version.Id,final.Id);Assert.Equal(version.Revision+1,final.Revision);
        await using(var db=f.Context()){
            Assert.Equal("writeQuery",await db.Set<ApiParameter>().Where(p=>p.ApiVersionId==version.Id).Select(p=>p.Name).SingleAsync());
            Assert.Equal(response.SchemaJson,await db.Set<ApiSchema>().Where(s=>s.ApiVersionId==version.Id).Select(s=>s.SchemaJson).SingleAsync());
            var ids=await db.Set<Permission>().Where(p=>p.Code=="api.schema.write"||p.Code=="api.version.read").Select(p=>p.Id).ToArrayAsync();
            await db.Set<RolePermission>().Where(p=>ids.Contains(p.PermissionId)).ExecuteDeleteAsync();
        }
        using var readOnly=await f.Client.GetAsync(path+"/sync-openapi/operations");Assert.Equal(HttpStatusCode.OK,readOnly.StatusCode);
        using var deniedWrite=await f.WriteAsync(HttpMethod.Post,path+"/sync-openapi",new{operationId="read"},$"\"{final.Revision}\"");
        Assert.Contains(deniedWrite.StatusCode,new[]{HttpStatusCode.Forbidden,HttpStatusCode.NotFound});
        await using(var db=f.Context()){
            var id=await db.Set<Permission>().Where(p=>p.Code=="api.schema.read").Select(p=>p.Id).SingleAsync();
            await db.Set<RolePermission>().Where(p=>p.PermissionId==id).ExecuteDeleteAsync();
        }
        using var deniedRead=await f.Client.GetAsync(path+"/sync-openapi/operations");Assert.Equal(HttpStatusCode.NotFound,deniedRead.StatusCode);
        output.WriteLine("CATALOG_PATHREF "+JsonSerializer.Serialize(new{versionId=version.Id,operation="write",parameter=parameters[0].Name,response.StatusCode,final.Revision,ambiguous=(int)ambiguous.StatusCode,readOnly=(int)readOnly.StatusCode,deniedWrite=(int)deniedWrite.StatusCode,deniedRead=(int)deniedRead.StatusCode}));
    }

    [Fact]
    public async Task ReadBackDocumentAndWorkingDefinitionsOnTheSameDraft()
    {
        await using var f=await ApiFixture.CreateAsync(async fixture=>{
            await fixture.InitializeAsync(builder=>builder.Services.AddSingleton(new SchemaValidationSettings(
                Environment.GetEnvironmentVariable("WEBAPI_RUNTIME_TOOL_DLL")??throw new InvalidOperationException("RuntimeTool missing"))));
            await fixture.SeedCatalogAsync();using var login=await fixture.LoginAsync();login.EnsureSuccessStatusCode();
        },template.Template);
        const string source = """
        {"openapi":"3.1.0","info":{"title":"Readback","version":"1"},"paths":{
          "/readback":{"get":{"operationId":"readOne",
            "parameters":[{"name":"oldParam","in":"query","required":true,"schema":{"type":"integer"}}],
            "responses":{"200":{"description":"ok","content":{"application/json":{"schema":{
               "type":"object","properties":{"oldField":{"type":"string"}},"required":["oldField"]}}}},
               "404":{"description":"missing","content":{"application/json":{"schema":{"type":"string"}}}}}
        }}}}
        """;
        const string previews = "/api/v1/openapi/import-previews";
        var initial = await ImportSessionTests.Preview(f, ImportSessionTests.Input(f, source));
        using var created = await f.WriteAsync(HttpMethod.Post, $"{previews}/{initial.PreviewId}/commit", ImportSessionTests.Commit(initial,"READBACK"));
        Assert.True(created.IsSuccessStatusCode, await created.Content.ReadAsStringAsync());
        var op = Assert.Single((await created.Content.ReadFromJsonAsync<ImportCommitResponse>())!.Operations);
        string versionPath = $"/api/v1/versions/{op.VersionId}";
        async Task<(string[] Params, string[] Fields, int[] Codes)> Definitions()
        {
            var parameters = (await f.Client.GetFromJsonAsync<ParameterDto[]>(versionPath+"/parameters"))!;
            var schemas = (await f.Client.GetFromJsonAsync<SchemaDto[]>(versionPath+"/schemas"))!;
            Assert.All(parameters,p => Assert.Equal(op.VersionId,p.ApiVersionId));
            Assert.All(schemas,s => Assert.Equal(op.VersionId,s.ApiVersionId));
            var responses = schemas.Where(s => s.SchemaType=="response").ToArray();
            var ok = Assert.Single(responses,s => s.StatusCode==200);
            return (parameters.Select(p=>p.Name).Order().ToArray(),JsonNode.Parse(ok.SchemaJson)!["properties"]!.AsObject().Select(s=>s.Key).Order().ToArray(),responses.Select(s=>s.StatusCode!.Value).Order().ToArray());
        }
        async Task<(string[] Params, string[] Fields, int[] Codes)> DatabaseDefinitions()
        {
            await using var db = f.Context();
            var parameters = await db.Set<ApiParameter>().AsNoTracking().Where(p=>p.ApiVersionId==op.VersionId)
                .OrderBy(p=>p.Name).Select(p=>p.Name).ToArrayAsync();
            var responses = await db.Set<ApiSchema>().AsNoTracking()
                .Where(s=>s.ApiVersionId==op.VersionId && s.SchemaType=="response")
                .OrderBy(s=>s.StatusCode).Select(s=>new {s.StatusCode,s.SchemaJson}).ToArrayAsync();
            var success = Assert.Single(responses,s=>s.StatusCode==200);
            var fields = JsonNode.Parse(success.SchemaJson)!["properties"]!.AsObject().Select(p=>p.Key).Order().ToArray();
            return (parameters,fields,responses.Select(s=>s.StatusCode!.Value).ToArray());
        }
        Guid retained404;
        await using(var db=f.Context()){
            retained404=await db.Set<ApiSchema>().Where(row=>row.ApiVersionId==op.VersionId&&row.StatusCode==404).Select(row=>row.Id).SingleAsync();
            var ok=await db.Set<ApiSchema>().SingleAsync(row=>row.ApiVersionId==op.VersionId&&row.StatusCode==200);ok.Name="业务成功响应";
            db.Add(new ApiParameter{ApiVersionId=op.VersionId,Name="localOnly",Location="query",DataType="string",Schema="{\"type\":\"string\"}"});await db.SaveChangesAsync();
        }
        var before = await Definitions();
        Assert.Equal(new[]{"localOnly","oldParam"}, before.Params);
        Assert.Equal(new[]{"oldField"}, before.Fields);
        Assert.Equal(new[]{200,404},before.Codes);
        var version = (await f.Client.GetFromJsonAsync<VersionDto>(versionPath))!;
        Assert.Equal("Draft",version.Status);
        var newer = JsonNode.Parse(source.Replace("oldParam","changedParam").Replace("oldField","changedField"))!;
        newer["paths"]!["/readback"]!["get"]!["responses"]!.AsObject().Remove("404");
        string changed = newer.ToJsonString();
        using var saved = await f.WriteAsync(HttpMethod.Put,versionPath,new{version=version.Version,changeType=version.ChangeType,openapiDocument=changed,openapiSource=changed,sourceFormat="json"},$"\"{version.Revision}\"");
        Assert.True(saved.IsSuccessStatusCode, await saved.Content.ReadAsStringAsync());
        var reread=(await f.Client.GetFromJsonAsync<VersionDto>(versionPath))!;
        Assert.Equal(op.VersionId,reread.Id);
        Assert.True(JsonNode.DeepEquals(newer,JsonNode.Parse(reread.OpenapiDocument!)));
        await using (var db = f.Context())
        {
            var stored = await db.Set<ApiVersion>().AsNoTracking().Where(v => v.Id==op.VersionId)
                .Select(v => new {v.Revision,v.OpenapiDocument}).SingleAsync();
            Assert.Equal(reread.Revision,stored.Revision);
            Assert.True(JsonNode.DeepEquals(newer,JsonNode.Parse(stored.OpenapiDocument!)));
        }
        var afterSave=await Definitions();
        Assert.Equal(before.Params,afterSave.Params);
        Assert.Equal(before.Fields,afterSave.Fields);
        Assert.Equal(before.Codes,afterSave.Codes);
        var saveSql=await DatabaseDefinitions();
        Assert.Equal(afterSave.Params,saveSql.Params);Assert.Equal(afterSave.Fields,saveSql.Fields);Assert.Equal(afterSave.Codes,saveSql.Codes);
        using var stale = await f.WriteAsync(HttpMethod.Post,versionPath+"/sync-openapi",new{},$"\"{version.Revision}\"");
        Assert.Equal(HttpStatusCode.PreconditionFailed,stale.StatusCode);
        using var synced = await f.WriteAsync(HttpMethod.Post,versionPath+"/sync-openapi",new{},$"\"{reread.Revision}\"");
        Assert.True(synced.IsSuccessStatusCode,await synced.Content.ReadAsStringAsync());
        var after = await Definitions();
        var sql = await DatabaseDefinitions();
        Assert.Equal(new[]{"changedParam","localOnly"},after.Params); Assert.Equal(after.Params,sql.Params);
        Assert.Equal(new[]{"changedField"},after.Fields); Assert.Equal(after.Fields,sql.Fields);
        Assert.Equal(new[]{200,404},after.Codes); Assert.Equal(after.Codes,sql.Codes);
        var final = (await f.Client.GetFromJsonAsync<VersionDto>(versionPath))!;
        Assert.Equal(op.VersionId,final.Id); Assert.Equal(reread.Revision+1,final.Revision);
        Assert.True(JsonNode.DeepEquals(newer,JsonNode.Parse(final.OpenapiDocument!)));
        await using(var db=f.Context()){
            Assert.Equal(retained404,await db.Set<ApiSchema>().Where(row=>row.ApiVersionId==op.VersionId&&row.StatusCode==404).Select(row=>row.Id).SingleAsync());
            var draft=await db.Set<ApiVersion>().SingleAsync(row=>row.Id==op.VersionId);draft.Status="Published";draft.SealedAt=DateTimeOffset.UtcNow;await db.SaveChangesAsync();
        }
        using var sealedWrite=await f.WriteAsync(HttpMethod.Post,versionPath+"/sync-openapi",new{},$"\"{final.Revision}\"");
        Assert.Equal(HttpStatusCode.Conflict,sealedWrite.StatusCode);
        await using(var db=f.Context()){
            var permission=await db.Set<Permission>().Where(row=>row.Code=="api.schema.write").Select(row=>row.Id).SingleAsync();
            await db.Set<RolePermission>().Where(row=>row.PermissionId==permission).ExecuteDeleteAsync();
        }
        using var forbidden=await f.WriteAsync(HttpMethod.Post,versionPath+"/sync-openapi",new{},$"\"{final.Revision}\"");
        Assert.Contains(forbidden.StatusCode,new[]{HttpStatusCode.Forbidden,HttpStatusCode.NotFound});
        output.WriteLine("CATALOG_P13 "+JsonSerializer.Serialize(new{versionId=op.VersionId,final.Id,before=new{before.Params,before.Fields,before.Codes},after=new{after.Params,after.Fields,after.Codes},sql=new{sql.Params,sql.Fields,sql.Codes},stale=(int)stale.StatusCode,status=(int)synced.StatusCode,final.Revision}));
    }

    [Fact]
    public async Task ReadRouteConflictAtPreviewAndAtCommit()
    {
        await using var f = await ImportSessionTests.Setup(template.Template);
        const string source = """
        {"openapi":"3.0.3","info":{"title":"Conflict preview","version":"1"},"paths":{
          "/review-import-conflict":{
            "get":{"operationId":"readOne","responses":{"200":{"description":"ok"}}},
            "trace":{"operationId":"unsupportedTrace","responses":{"200":{"description":"trace"}}}
          }
        }}
        """;
        const string previews = "/api/v1/openapi/import-previews";
        var original = await ImportSessionTests.Preview(f,ImportSessionTests.Input(f,source));
        using var created = await f.WriteAsync(HttpMethod.Post,$"{previews}/{original.PreviewId}/commit",
            ImportSessionTests.Commit(original,"AUDIT_CONFLICT_FIRST"));
        Assert.True(created.IsSuccessStatusCode,await created.Content.ReadAsStringAsync());
        var existing = Assert.Single((await created.Content.ReadFromJsonAsync<ImportCommitResponse>())!.Operations);
        var route = (await f.Client.GetFromJsonAsync<RouteDto>($"/api/v1/routes/{existing.RouteId}"))!;
        Assert.Equal("/review-import-conflict",route.Path);
        using var previewResponse = await f.WriteAsync(HttpMethod.Post,previews,ImportSessionTests.Input(f,source));
        Assert.True(previewResponse.IsSuccessStatusCode,await previewResponse.Content.ReadAsStringAsync());
        var repeated = (await previewResponse.Content.ReadFromJsonAsync<ImportSessionDto>())!;
        var valid = Assert.Single(repeated.Operations,r => r.OperationId=="readOne");
        var warning = Assert.Single(repeated.Operations,r => r.OperationId=="unsupportedTrace");
        Assert.True(valid.Supported);
        Assert.False(warning.Supported);
        Assert.NotEmpty(warning.Warnings);
        static bool MentionsConflict(string value) =>
            value.Contains("conflict",StringComparison.OrdinalIgnoreCase)||value.Contains("冲突")||value.Contains("重复");
        var previewConflict = repeated.Operations.SelectMany(r => r.Warnings).Any(MentionsConflict)
            || repeated.Issues.Any(i => MentionsConflict(JsonSerializer.Serialize(i)));
        Assert.True(previewConflict);
        using var blocked = await f.WriteAsync(HttpMethod.Post,$"{previews}/{repeated.PreviewId}/commit",
            ImportSessionTests.Commit(repeated,"AUDIT_CONFLICT_SECOND"));
        Assert.Equal(HttpStatusCode.Conflict,blocked.StatusCode);
        var problem = JsonNode.Parse(await blocked.Content.ReadAsStringAsync())!;
        Assert.Equal("route_conflict",problem["code"]?.GetValue<string>());
        await using var db = f.Context();
        int retained = await db.Set<Api>().AsNoTracking().CountAsync(a => a.Code=="AUDIT_CONFLICT_SECOND");
        Assert.Equal(0,retained);
        output.WriteLine("CATALOG_P08 "+JsonSerializer.Serialize(new{
            existing.RouteId, route.Path, valid.Method, PreviewId=repeated.PreviewId,
            previewHttp=(int)previewResponse.StatusCode,previewConflict,
            validWarnings=valid.Warnings, unsupportedWarnings=warning.Warnings,
            commitHttp=(int)blocked.StatusCode, problemCode=problem["code"]?.GetValue<string>(), rolledBackApiRows=retained}));
    }

}
