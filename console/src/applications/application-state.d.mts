export function usageCountText(count:string|null|undefined,state:string):string;
export function visibleCredentialLastUsed(row:{visibleLastUsedAt?:string|null;lastUsedAt?:string|null}|null|undefined):string|null;
export function credentialInstantTicks(value:unknown):bigint|null;
export function credentialWindowState(credential:{status?:string;validFrom?:string|null;expiresAt?:string|null},nowMs:number):
  {state:'Pending'|'Active'|'Expired'|'Revoked'|'Unknown';nextChangeAt:number|null};
export type CredentialActors={createdBy:string|null;revokedBy:string|null};
export function collectCredentialActors(applicationId:string,actors:Map<string,CredentialActors>,audits:unknown,revokedAtById?:ReadonlyMap<string,string|null>):void;
export function credentialActors(applicationId:string,credentialId:string,audits:unknown,revokedAt?:string|null):CredentialActors;
