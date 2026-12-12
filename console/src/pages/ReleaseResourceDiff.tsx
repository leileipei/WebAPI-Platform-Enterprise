import {Details,Feedback,useRemote} from '../ui';
import {compareReleaseResources,type SnapshotView} from './snapshot-diff.mjs';
const resources:Record<string,string>={routes:'路由',clusters:'后端集群',policies:'策略',applications:'应用'};
export function ReleaseResourceDiff({id,allowed,environmentId}:{id:string;allowed:boolean;environmentId:string}){
 const remote=useRemote<{releaseId:string;baseline:SnapshotView;target:SnapshotView}>(allowed?`/releases/${id}/resource-diff`:null,0,false,true);
 const data=!remote.loading&&!remote.error&&remote.data?.releaseId===id&&remote.data.baseline.environmentId===environmentId&&remote.data.target.environmentId===environmentId?remote.data:undefined;
 const rows=data?compareReleaseResources(data.baseline,data.target):undefined;
 return <section className="card" aria-label="基础资源差异摘要"><h3>基础资源差异摘要</h3>{!allowed?<p className="notice">缺少环境快照读取权限。</p>:<><Feedback {...remote}/>
  {rows&&<><p>{['新增','修改','移除'].map(kind=>`${kind} ${rows.filter(row=>row.change===kind).length} 项`).join(' · ')}</p>
  {rows.length?<div className="table-wrap"><table><thead><tr><th>资源</th><th>标识</th><th>变更</th><th>内容差异</th></tr></thead><tbody>{rows.map(row=><tr key={row.kind+row.id}><td>{resources[row.kind]}</td><td>{row.id}</td><td>{row.change}</td><td><details><summary>查看内容</summary>{row.before!==undefined&&<><strong>基线</strong><Details value={row.before}/></>}{row.after!==undefined&&<><strong>目标</strong><Details value={row.after}/></>}</details></td></tr>)}</tbody></table></div>:<p>基础资源内容相同。</p>}</>}
 </>}</section>;
}
