import {policyConfigSource} from '../policies/json-body-draft.mjs';
import {apiRequest} from './client';
export type PolicyDto={id:string;organizationId:string;projectId:string|null;name:string;type:string;config:string;enabled:boolean;versionNo:number;hasProductionRoutes?:boolean|null};
export type PolicyReference={referenceKind:string;environmentId:string;apiId:string|null;routeId:string|null;configVersion:number|null;sourceRevision:number|null;name:string};
export type PolicyReferenceSummary={
  total:number;
  workingCount:number;
  frozenReleaseCount:number;
  runtimeCount:number;
  commonRuntimeRevision:number|null;
  runtimePreview:PolicyReference[];
};
export const policyRequest={previewTransform:(scope:any,config:string,direction:string,sampleJson:string,signal?:AbortSignal)=>apiRequest<{outputJson:string;operationCount:number;kind:string;actualForwarding:boolean}>('/policies/transform/preview',{method:'POST',body:{scope,config,direction,sampleJson},signal}),limits:(scope:{organizationId:string;projectId?:string|null},signal?:AbortSignal)=>apiRequest<{maxEntryBytes:number;allowedVaryHeaders:string[];transformMaxBodyBytes:number}>('/policies/limits?'+new URLSearchParams({organizationId:scope.organizationId,...(scope.projectId?{projectId:scope.projectId}:{})}),{signal}),get:(id:string)=>apiRequest<PolicyDto>(`/policies/${id}`),save:(path:string,draft:any,key:string)=>apiRequest<PolicyDto>(path,{method:draft.id?'PUT':'POST',body:{name:draft.name.trim(),type:draft.type,config:policyConfigSource(draft),enabled:draft.enabled},etag:draft.id?`"${draft.versionNo}"`:undefined,idempotencyKey:key}),validate:(scope:any,draft:any)=>apiRequest<{valid:boolean;normalizedConfig:string}>('/policies/validate',{method:'POST',body:{scope,type:draft.type,config:policyConfigSource(draft)}}),copy:(id:string,name:string,targetProjectId:string|null,key:string)=>apiRequest<PolicyDto>(`/policies/${id}/copy`,{method:'POST',body:{name,targetProjectId},idempotencyKey:key}),remove:(p:PolicyDto)=>apiRequest(`/policies/${p.id}`,{method:'DELETE',etag:`"${p.versionNo}"`}),bind:(routeId:string,revision:number,bindings:any[],key:string,signal?:AbortSignal)=>apiRequest(`/routes/${routeId}/policies`,{method:'PUT',etag:`"${revision}"`,body:{bindings},idempotencyKey:key,signal})};
