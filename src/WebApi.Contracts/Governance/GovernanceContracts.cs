using WebApi.Contracts.Security;
namespace WebApi.Contracts.Governance;
public sealed record SaveResourceRequest(string Code,string Name,string Status="Active");
public sealed record CreateEnvironmentRequest(string Code,string Name,bool IsProduction=false,int SortOrder=0,Guid? ReleasePolicyId=null,[property:System.Text.Json.Serialization.JsonIgnore(Condition=System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingDefault)] OptionalJsonProperty<string> GatewayPublicUrl=default,[property:System.Text.Json.Serialization.JsonIgnore(Condition=System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingDefault)] OptionalJsonProperty<string> GatewayInternalUrl=default,[property:System.Text.Json.Serialization.JsonIgnore(Condition=System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingDefault)] OptionalJsonProperty<string> BasePath=default,[property:System.Text.Json.Serialization.JsonIgnore(Condition=System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingDefault)] OptionalJsonProperty<string> ExpectedGatewayVersion=default)
{
    public string Status { get; init; } = "Active";
}
public sealed record UpdateEnvironmentRequest(string Code,string Name,string Status,bool IsProduction,int SortOrder,Guid? ReleasePolicyId,[property:System.Text.Json.Serialization.JsonIgnore(Condition=System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingDefault)] OptionalJsonProperty<string> GatewayPublicUrl=default,[property:System.Text.Json.Serialization.JsonIgnore(Condition=System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingDefault)] OptionalJsonProperty<string> GatewayInternalUrl=default,[property:System.Text.Json.Serialization.JsonIgnore(Condition=System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingDefault)] OptionalJsonProperty<string> BasePath=default,[property:System.Text.Json.Serialization.JsonIgnore(Condition=System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingDefault)] OptionalJsonProperty<string> ExpectedGatewayVersion=default);
public sealed record OrganizationDto(Guid Id,string Code,string Name,string Status,long Revision);
public sealed record ProjectDto(Guid Id,Guid OrganizationId,string Code,string Name,string Status,long Revision,Guid? OwnerUserId);
public sealed record ProjectListItemDto(
    Guid Id,
    Guid OrganizationId,
    string Code,
    string Name,
    string Status,
    long Revision,
    Guid? OwnerUserId,
    int? EnvironmentCount,
    int? ApiCount,
    int? ApplicationCount, string? OwnerDisplayName=null);
public sealed record EnvironmentDto(Guid Id,Guid ProjectId,string Code,string Name,string Status,bool IsProduction,int SortOrder,Guid? ReleasePolicyId,long? DesiredConfigVersion,long DeploymentSequence,long Revision,string? GatewayPublicUrl=null,string BasePath="/",long AccessAddressRevision=1,string? ExpectedGatewayVersion=null);
public sealed record EnvironmentDetailDto(Guid Id,Guid ProjectId,string Code,string Name,string Status,bool IsProduction,int SortOrder,Guid? ReleasePolicyId,long? DesiredConfigVersion,long DeploymentSequence,long Revision,string? GatewayPublicUrl,string BasePath,long AccessAddressRevision,[property:System.Text.Json.Serialization.JsonIgnore(Condition=System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)] string? GatewayInternalUrl,string? ExpectedGatewayVersion=null);
public sealed record ScopeTreeDto(IReadOnlyList<OrganizationDto> Organizations,IReadOnlyList<ProjectDto> Projects,IReadOnlyList<EnvironmentDto> Environments);
public sealed record CreateUserRequest(string Username,string DisplayName,string Password,string? Email=null);
public sealed record UpdateUserRequest(string DisplayName,string Status,string? Email=null);
public sealed record UserDto(Guid Id,string Username,string DisplayName,string? Email,string Status,string AuthSource,long Revision,IReadOnlyList<Guid> RoleIds,bool MustChangePassword=false,int? ScopeCount=null,int? WritableScopeCount=null);
public sealed record AssignRolesRequest(IReadOnlyList<Guid> RoleIds);
public sealed record SaveScopesRequest(IReadOnlyList<ScopeGrantDto> Scopes);
public sealed record SaveRoleRequest(string Code,string Name,Guid? OrganizationId=null);
public sealed record RoleDto(Guid Id,string Code,string Name,Guid? OrganizationId,bool IsSystem,long Revision,IReadOnlyList<string> Permissions,int? UserCount=null);
public sealed record RoleDirectoryOrganizationDto(Guid Id, string Name);
public sealed record RoleDirectoriesDto(bool CanManagePlatformRoles, IReadOnlyList<RoleDirectoryOrganizationDto> Organizations);
public sealed record PermissionDefinitionDto(Guid Id, string Code, string Module, string Name, string Description);
public sealed record AssignPermissionsRequest(IReadOnlyList<string> Permissions);

public sealed record AuditDto(long Id,Guid? OrganizationId,Guid? ProjectId,Guid? EnvironmentId,Guid? UserId,string Action,string ResourceType,string ResourceId,string? BeforeJson,string? AfterJson,string? Ip,string? TraceId,DateTimeOffset CreatedAt);

public sealed record AuditPageDto(IReadOnlyList<AuditDto> Items,int Total,int Page,int PageSize,bool ExportAllowed);


public sealed record ProjectOwnerRequest(Guid UserId);
public sealed record GovernanceMemberDto
{
    public Guid Id {get;init;}
    public string DisplayName {get;init;} = "";
    public string Username {get;init;} = "";
    public long Revision {get;init;}
    public bool Administrator {get;init;}
    public bool LegacyAdministrator {get;init;}
}
public sealed record OrganizationAdministratorResult(Guid UserId,bool Enabled,long Revision);
public sealed record SetOrganizationAdministratorRequest(bool Enabled);
