import type {MetricsDto} from '../api/observability';

type ClusterRow = {id:string; environmentId:string; name:string; states:string[]};
function clusterState(states:string[]) {
 if(states.includes('Unhealthy')) return 'Unhealthy';
 if(states.some(state=>state!=='Healthy'&&state!=='Disabled')) return 'Unknown';
 return states.includes('Healthy')?'Healthy':'Disabled';
}

export function ClusterHealthTable({nodes,environments,destinationId}:{nodes:MetricsDto['nodeHealth'];environments:{id:string;name:string}[];destinationId?:string}){
 const rows=new Map<string,ClusterRow>();
 for(const node of nodes) {
  for(const destination of node.destinations) {
   if(destinationId&&destination.destinationId!==destinationId)continue;
   const key=node.environmentId+'/'+destination.clusterId;
   const row=rows.get(key)??{id:destination.clusterId,environmentId:node.environmentId,name:destination.clusterName||destination.clusterId,states:[]};
   row.states.push(node.health==='Available'?destination.health:'Unknown');
   rows.set(key,row);
  }
 }
 return <section className="card" aria-label="后端集群健康"><h3>后端集群健康</h3>
  <div className="table-wrap"><table><thead><tr><th>后端集群</th><th>环境</th><th>健康状态</th></tr></thead>
   <tbody>{Array.from(rows.entries()).map(([key,row])=><tr key={key}><td>{row.name}</td><td>{environments.find(e=>e.id===row.environmentId)?.name??'—'}</td><td>{clusterState(row.states)}</td></tr>)}</tbody></table></div>
  {!rows.size&&<p className="empty">此范围尚无后端集群健康记录。</p>}
 </section>;
}
