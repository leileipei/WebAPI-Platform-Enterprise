using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.EntityFrameworkCore;
using WebApi.Contracts.Catalog;
using WebApi.Contracts.Common;
using WebApi.Contracts.OpenApi;
using WebApi.Contracts.Security;
using WebApi.Domain.Routing;
using WebApi.Infrastructure.Governance;
using WebApi.Infrastructure.Persistence.Entities;

namespace WebApi.Infrastructure.Catalog;

public sealed partial class CatalogService
{
    private static (OpenApiOperationParser Parser,SyncDraftOpenApiOperation[] Operations) ReadSyncOperations(ApiVersion version,VersionContractState state)
    {
        if(version.OpenapiDocument is null)throw new ApiException(422,"openapi_missing","请先保存此版本的 OpenAPI 文档。");
        var parser=new OpenApiOperationParser(state.Bundle);
        // Imported versions retain the complete source bundle but select a subset of its operations.
        var paths=JsonNode.Parse(version.OpenapiDocument,documentOptions:new(){MaxDepth=64})!["paths"]!;
        var operations=parser.Operations().Where(op=>paths[op.Path] is JsonObject item&&
            (item.ContainsKey(op.Method.ToLowerInvariant())||item.ContainsKey("$ref")))
            .Select(op=>new SyncDraftOpenApiOperation(op.Id,op.Method,op.Path,RouteHttpMethods.Supported.Contains(op.Method))).ToArray();
        return (parser,operations);
    }

    public async Task<SyncDraftOpenApiOperations> SyncOpenApiOperationsAsync(Guid id,ActorContext actor,CancellationToken ct)
    {
        var scope=await scopes.VersionAsync(id,ct);
        if(!await auth.CanAsync(actor,"api.schema.read",new("version",id,scope),ct))throw ScopeResolver.Missing();
        await using var transaction=await db.Database.BeginTransactionAsync(System.Data.IsolationLevel.RepeatableRead,ct);
        var version=await db.Set<ApiVersion>().AsNoTracking().SingleAsync(v=>v.Id==id,ct);
        var state=await sources.LoadAsync(version,ct);
        return new(id,version.Revision,ReadSyncOperations(version,state).Operations);
    }

    public async Task<CommandResult<SyncDraftOpenApiResult>> SyncOpenApiAsync(Guid id,SyncDraftOpenApiRequest request,string? tag,ActorContext actor,CancellationToken ct)
    {
        var scope=await scopes.VersionAsync(id,ct);
        return await commands.ExecuteAsync(actor,scope,"api.schema.sync-openapi",async(_,token)=>{
            var resource=new ResourceRef("version",id,scope);
            await auth.RequireAsync(actor,"api.schema.read",resource,token);
            await auth.RequireAsync(actor,"api.schema.write",resource,token);
            var version=await db.Set<ApiVersion>().SingleAsync(v=>v.Id==id,token);
            RequireDraft(version);
            RevisionTag.Require(tag,version.Revision);
            if(version.OpenapiDocument is null)throw new ApiException(422,"openapi_missing","请先保存此版本的 OpenAPI 文档。");
            var state=await sources.LoadAsync(version,token);
            var (parser,available)=ReadSyncOperations(version,state);
            string? operationId=request.OperationId??(available.Length==1?available[0].Id:null);
            if(operationId is null||!available.Any(op=>op.Id==operationId))throw new ApiException(422,"operation_required","请选择本草稿文档中的 Operation。");
            var operation=parser.Parse(operationId);
            var parameters=await db.Set<ApiParameter>().Where(row=>row.ApiVersionId==id).ToListAsync(token);
            var schemas=await db.Set<ApiSchema>().Where(row=>row.ApiVersionId==id).ToListAsync(token);
            var origins=state.Metadata.Definitions.ToDictionary(origin=>origin.Id);
            var managed=VersionContractSourceService.DocumentParameterIds(state).ToHashSet();
            var synced=new HashSet<Guid>();
            void Record(Guid definitionId,ParsedDefinitionOrigin origin,string schema){
                if(origin.Pointer.Length==0){origins.Remove(definitionId);return;}
                origins[definitionId]=new(definitionId,origin.Kind,origin.ResourceUri,origin.Pointer,VersionContractSourceService.DocumentHash(schema),ResponseSelector:origin.ResponseSelector);
            }
            var locations=operation.Origins.ToDictionary(origin=>(origin.Kind,origin.Index));
            static (string,string) ParameterKey(string location,string name)=>(location,location=="header"?name.ToLowerInvariant():name);
            var existingParameters=parameters.ToDictionary(row=>ParameterKey(row.Location,row.Name));
            for(var i=0;i<operation.Parameters.Count;i++){
                var p=operation.Parameters[i];
                if(!existingParameters.TryGetValue(ParameterKey(p.Location,p.Name),out var row)){
                    row=new(){ApiVersionId=id};parameters.Add(row);db.Add(row);
                }
                row.Location=p.Location;row.Name=p.Name;row.DataType=p.DataType;row.Required=p.Required;
                row.Schema=p.Schema;row.Description=p.Description;row.ExampleJson=p.ExampleJson;
                synced.Add(row.Id);Record(row.Id,locations[("parameter",i)],p.Schema!);
            }
            foreach(var removed in parameters.Where(row=>managed.Contains(row.Id)&&!synced.Contains(row.Id)).ToArray()){
                db.Remove(removed);origins.Remove(removed.Id);parameters.Remove(removed);
            }
            var existingSchemas=schemas.ToDictionary(row=>(row.SchemaType,row.Name,row.StatusCode,row.ContentType));
            for(var i=0;i<operation.Schemas.Count;i++){
                var s=operation.Schemas[i];
                if(!existingSchemas.TryGetValue((s.SchemaType,s.Name,s.StatusCode,s.ContentType),out var row)){
                    // Named working definitions may have a local display name for the same request/response media slot.
                    var sameSlot=s.SchemaType=="request"||s.SchemaType=="response"&&s.StatusCode.HasValue
                        ?schemas.Where(item=>item.SchemaType==s.SchemaType&&item.StatusCode==s.StatusCode&&
                            string.Equals(item.ContentType,s.ContentType,StringComparison.OrdinalIgnoreCase)).Take(2).ToArray():[];
                    if(sameSlot.Length>1)throw new ApiException(409,"ambiguous_schema_slot","多个工作定义匹配同一状态码和媒体类型，请先核对定义。");
                    row=sameSlot.FirstOrDefault();
                    if(row is null){row=new(){ApiVersionId=id,SchemaType=s.SchemaType,Name=s.Name,StatusCode=s.StatusCode,ContentType=s.ContentType};schemas.Add(row);db.Add(row);}
                }
                row.SchemaJson=s.SchemaJson;row.SchemaHash=Hash(s.SchemaJson);row.ExampleJson=s.ExampleJson;
                Record(row.Id,locations[("schema",i)],s.SchemaJson);
            }
            var next=state with {Metadata=state.Metadata with {Definitions=origins.Values.ToArray(),SyncedParameterIds=synced.Order().ToArray()}};
            var definitions=parameters.Select(p=>new MaintainedDefinition(p.Id,"parameter",p.Name,p.Schema??JsonSerializer.Serialize(new{type=p.DataType}),false))
                .Concat(schemas.Select(s=>new MaintainedDefinition(s.Id,"schema",s.Name,s.SchemaJson,s.SchemaType=="component"))).ToArray();
            var graph=sources.BuildGraph(next,definitions,token);
            await validation.ValidateGraphAsync(graph,token);
            await sources.SaveMaintenanceAsync(version,next,graph,token);
            version.Revision++;
            return new CommandResult<SyncDraftOpenApiResult>(new(id,version.Revision,operationId,synced.Count,operation.Schemas.Count),RevisionTag.Format(version.Revision));
        },ct);
    }
}
