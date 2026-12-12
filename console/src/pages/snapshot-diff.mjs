function canonical(value){
  if(Array.isArray(value))return value.map(canonical);
  if(value!==null&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
  return value;
}

export function compareSnapshots(before,after){
  const changes=[];
  if(before.schemaVersion!==after.schemaVersion)
    changes.push({kind:'schemaVersion',id:'schemaVersion',change:'修改',before:before.schemaVersion,after:after.schemaVersion});
  for(const kind of ['routes','clusters','policies','applications']){
    const left=new Map(before[kind].map(item=>[item.id,item]));
    const right=new Map(after[kind].map(item=>[item.id,item]));
    for(const id of [...new Set([...left.keys(),...right.keys()])].sort()){
      const a=left.get(id),b=right.get(id);
      if(a&&b&&JSON.stringify(canonical(a))===JSON.stringify(canonical(b)))continue;
      changes.push({kind,id,change:a?(b?'修改':'移除'):'新增',before:a,after:b});
    }
  }
  return changes;
}

export function compareReleaseResources(before,after){
  function identities(kind,source){
    const shared=new Set();
    for(const snapshot of [before,after]){
      const seen=new Set();
      for(const item of snapshot[kind]){
        const id=item[source]??item.id;
        if(seen.has(id))shared.add(id);
        seen.add(id);
      }
    }
    return item=>{const id=item[source]??item.id;return shared.has(id)?item.id:id;};
  }
  const clusterId=identities('clusters','sourceId'),policyId=identities('policies','sourcePolicyId');
  function normalize(snapshot){
    const clusters=new Map(snapshot.clusters.map(row=>[row.id,clusterId(row)]));
    const policies=new Map(snapshot.policies.map(row=>[row.id,policyId(row)]));
    return {...snapshot,clusters:snapshot.clusters.map(({sourceId,...row})=>({...row,id:clusters.get(row.id)})),
      policies:snapshot.policies.map(({sourcePolicyId,...row})=>({...row,id:policies.get(row.id)})),
      routes:snapshot.routes.map(row=>({...row,clusterId:clusters.get(row.clusterId)??row.clusterId,
        ...(row.policyBindings?{policyBindings:row.policyBindings.map(binding=>({...binding,policyId:policies.get(binding.policyId)??binding.policyId}))}:{})}))};
  }
  return compareSnapshots(normalize(before),normalize(after)).filter(change=>change.kind!=='schemaVersion');
}
