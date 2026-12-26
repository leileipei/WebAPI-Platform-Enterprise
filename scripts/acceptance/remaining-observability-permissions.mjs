import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

// The reader belongs exclusively to the generated fixture. Restore the original assignment before returning.
export async function checkDenied(s, paths) {
  const username=Object.keys(paths).every(key=>key.startsWith('metrics.read'))?'e2e-security':'e2e-reader';
  const actor=(await s.list('/users')).find(u=>u.username===username);
  assert.ok(actor?.roleIds?.length);
  const id=actor.id, before=actor.roleIds;
  const role=await s.admin.request('/roles',{method:'POST',body:{code:'OBS_'+randomUUID().slice(0,8).toUpperCase(),name:'观测验收只读对照',organizationId:s.context.organizationId}});
  assert.deepEqual(role.permissions,[]);
  const roles=roleIds=>({method:'PUT',body:{roleIds}});
  const set=async ids=>{
    const current=await s.admin.request('/users/'+id);
    return s.admin.request('/users/'+id+'/roles',{...roles(ids),headers:{'If-Match':'"'+current.revision+'"'}});
  };
  const result={};
  try {
    await set([role.id]);
    const reader=await s.loginActor(username);
    const me=await reader.request('/auth/me');assert.equal(me.id,id);
    for(const [permission,endpoint] of Object.entries(paths)){
      const absent=!me.permissions.includes(permission.split(':')[0]);
      assert.ok(absent);
      try {await reader.request(endpoint);result[permission]={status:200,permissionPresent:false};}
      catch(error){assert.ok(Number.isInteger(error.status));result[permission]={status:error.status,permissionPresent:false};}
    }
  } finally {await set(before);}
  return result;
}
