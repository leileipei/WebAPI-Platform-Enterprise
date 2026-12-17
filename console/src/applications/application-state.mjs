// Counts cross the wire as canonical decimal strings. Never round them through a JS number.
export function usageCountText(count,state){
 if(state==='Unknown')return '尚无可用采集（来源未知）';
 if(state==='Unavailable')return '采集不可用';
 if(!['Available','NoData','Partial'].includes(state))return '采集状态未知';
 if(count===null||count===undefined)return state==='Partial'?'采集不完整，尚无可用计数':'尚无可用计数';
 if(typeof count!=='string'||!/^(?:0|[1-9][0-9]*)$/.test(count))return '计数不合法，当前不可用';
 if(state==='NoData')return count==='0'?'0':'采集状态不一致，当前不可用';
 return state==='Partial'?`至少 ${count}（已采集，数据不完整）`:count;
}
export function visibleCredentialLastUsed(row){
 const value=row?.visibleLastUsedAt;
 return typeof value==='string'&&Number.isFinite(Date.parse(value))?value:null;
}

// Preserve the sub-millisecond precision of a DateTimeOffset returned by the API.
export function credentialInstantTicks(value) {
  if (typeof value !== 'string') return null;
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,7}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!parts) return null;
  const utcMillis = Date.parse(parts[1] + parts[3]);
  const localMillis = Date.parse(parts[1] + 'Z');
  if (!Number.isFinite(utcMillis) || !Number.isFinite(localMillis) ||
      new Date(localMillis).toISOString().slice(0,19) !== parts[1]) return null;
  return BigInt(utcMillis) * 10000n + BigInt((parts[2] || '').padEnd(7, '0'));
}

export function credentialWindowState(credential, nowMs) {
  if (credential.status === 'Revoked') return {state:'Revoked',nextChangeAt:null};
  const from = credentialInstantTicks(credential.validFrom), end = credentialInstantTicks(credential.expiresAt);
  if (credential.status !== 'Active' || from === null || end === null || end <= from)
    return {state:'Unknown',nextChangeAt:null};
  const now = BigInt(nowMs) * 10000n;
  if (now >= end) return {state:'Expired',nextChangeAt:null};
  const pending = now < from;
  const boundary = pending ? from : end;
  // The browser can first observe a fractional boundary on the following millisecond.
  const nextChangeAt = Number(boundary / 10000n) + (boundary % 10000n > 0n ? 1 : 0);
  return {state:pending ? 'Pending' : 'Active',nextChangeAt};
}

// Only these actions append a revocation against a credential. Rotation decisions
// also emit a separate credential-rotation audit entry with the same action.
const revocationActions=new Set([
 'credential.revoke','credential.formal-rotation.complete',
 'credential.formal-rotation.abort','credential.formal-rotation.deadline-revoke'
]);

export function collectCredentialActors(applicationId,actors,audits,revokedAtById){
 const fields=text=>{
  try{
   const items=JSON.parse(text);
   return Array.isArray(items)?items.filter(x=>x?.Type==='ApplicationCredential'&&
    x.Fields?.ApplicationId===applicationId&&actors.has(x.Fields.Id)).map(x=>x.Fields):[];
  }catch{return [];}
 };
 for(const event of Array.isArray(audits)?audits:[]){
  if(typeof event?.userId!=='string'||!event.userId.trim())continue;
  if(event.resourceType==='credential'&&revocationActions.has(event.action)){
   // The application audit endpoint scopes these entries by credential ID.
   // A later operation can target an already revoked key without changing RevokedAt.
   const actor=actors.get(event.resourceId);
   if(!actor||actor.revokedBy)continue;
   const revokedAt=credentialInstantTicks(revokedAtById?.get(event.resourceId));
   if(revokedAt!==null&&credentialInstantTicks(event.createdAt)===revokedAt)actor.revokedBy=event.userId;
  }else if(event.action==='credential.create'){
   for(const after of fields(event.afterJson))actors.get(after.Id).createdBy??=event.userId;
  }else if(event.action==='credential.update'){
   const before=fields(event.beforeJson);
   for(const after of fields(event.afterJson)){
    if(after.Status==='Revoked'&&before.some(row=>row.Id===after.Id&&row.Status!=='Revoked'))
     actors.get(after.Id).revokedBy??=event.userId;
   }
  }
 }
}

export function credentialActors(applicationId,credentialId,audits,revokedAt){
 const result={createdBy:null,revokedBy:null};
 collectCredentialActors(applicationId,new Map([[credentialId,result]]),audits,new Map([[credentialId,revokedAt]]));
 return result;
}
