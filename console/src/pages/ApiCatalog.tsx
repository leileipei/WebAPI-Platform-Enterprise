import {useEffect,useRef,useState} from 'react';
import {useWorkspace,Link,navigate} from '../Shell';
import {useSession} from '../auth/SessionProvider';
import {apiRequest} from '../api/client';
import {useRemote,usePaged,Pagination,Table,Editor,Feedback,type Field} from '../ui';
import type {Api} from '../api/catalog';

export const apiFields:Field[]=[{key:'code',label:'API 编码',required:true},{key:'name',label:'API 名称',required:true},{key:'description',label:'说明',type:'textarea'},{key:'groupId',label:'分组 ID',help:'可留空；分组在目录中管理'},{key:'ownerUserId',label:'负责人用户 ID',help:'默认当前用户'},{key:'lifecycleStatus',label:'生命周期',options:['Draft','Active','Deprecated','Retired'].map(value=>({value,label:value}))}];
export const healthNames:Record<string,string>={Healthy:'健康',Unhealthy:'异常',Unknown:'未知',Disabled:'未启用探测',NotRunning:'未运行'};
const releaseStateNames={Draft:'草稿',InReview:'评审中',Published:'已发布',Deprecated:'已废弃'};
type Entry=Api&{paths:string[]|null;releaseState?:keyof typeof releaseStateNames|null;methods?:string[]|null;versions?:string[];ownerName?:string;tags?:string[]|null;health?:string|null};
type Group={id:string;projectId:string;name:string;parentId?:string|null;sortOrder:number;revision:number};
const emptyFilters={q:'',groupId:'',method:'',version:'',owner:'',tag:'',health:'',lifecycle:''};
export function ApiCatalog(){
 const ws=useWorkspace(),{user}=useSession();
 return <Directory key={JSON.stringify([ws.organizationId,ws.projectId,ws.environmentId,user?.id,user?.permissions,user?.scopes,user?.rolePermissions])}/>;
}
function Directory(){
 const ws=useWorkspace(),{can}=useSession(),[edit,setEdit]=useState(false),[groupEdit,setGroupEdit]=useState<Partial<Group>>();
 const scope={organizationId:ws.organizationId,projectId:ws.projectId};
 const [filters,setFilters]=useState(emptyFilters),[selected,setSelected]=useState<string[]>([]),[note,setNote]=useState('');
 const [exporting,setExporting]=useState(false), active=useRef<AbortController|undefined>(undefined);
 const [lifetime]=useState(()=>new AbortController());
 useEffect(()=>()=>{active.current?.abort();lifetime.abort();},[lifetime]);
 const project=ws.scopeReady&&ws.projectId&&can('api.read',scope)?ws.projectId:null;
 const canCreate=ws.scopeReady&&!!ws.projectId&&can('api.create',scope,true),canEditGroups=!!project&&can('api.edit',scope,true);
 const canRoute=!!ws.environmentId&&can('route.read',ws.scope),canTags=can('api.schema.read',scope)||can('api.version.read',scope);
 const canHealth=canRoute&&can('metrics.read',ws.scope)&&can('cluster.read',ws.scope);
 const params=new URLSearchParams({directory:'true',...(ws.environmentId&&can('api.read',ws.scope)?{environmentId:ws.environmentId}:{})});
 for(const [key,value] of Object.entries(filters))if(value.trim())params.set(key,value.trim());
 const path=project?`/projects/${project}/apis`:null;
 const remote=usePaged(path?path+'?'+params:null);
 const groups=useRemote<Group[]>(project?`/projects/${project}/api-groups`:null);
 const projectGroups=(groups.data??[]).filter(group=>group.projectId===project);
 const rows:Entry[]=remote.loading||remote.error?[]:(remote.data?.items??[]).filter((row:Entry)=>row.organizationId===ws.organizationId&&row.projectId===project);
 function updateFilters(changes:Partial<typeof filters>){
   active.current?.abort();
   setExporting(false);setSelected([]);setNote('');
   remote.setPage(1);
   setFilters(previous=>({...previous,...changes}));
 }
 function choose(ids:string[],checked:boolean){
   setSelected(current=>checked?[...new Set([...current,...ids])]:current.filter(id=>!ids.includes(id)));setNote('');
 }
 async function download(){
   if(!path||!selected.length||exporting)return;
   const request=new AbortController();active.current=request;setExporting(true);setNote('');
   try {
     const exported:Entry[]=[];
     for(let start=0;start<selected.length;start+=1000){
       const batch=await apiRequest<Entry[]>(path+'/export?'+params,{method:'POST',body:{ids:selected.slice(start,start+1000)},signal:request.signal});
       exported.push(...batch);
     }
     if(request.signal.aborted)return;
     const url=URL.createObjectURL(new Blob([JSON.stringify(exported,null,2)],{type:'application/json'}));
     const link=document.createElement('a');link.href=url;link.download='api-directory.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
     setNote('已导出 '+exported.length+' 条 API 目录记录。');
   }catch(error){if(!request.signal.aborted)setNote((error as Error).message);}
   finally {if(!request.signal.aborted)setExporting(false);}
 }
 const pageIds=rows.map(row=>row.id);
 return <><div className="breadcrumb">API 管理 / API 目录</div><div className="page-head catalog-heading"><div><h1>API 目录</h1><p>管理项目中的 API 定义与版本，查看所选环境的路由方法与后端健康。</p></div>
  <div className="actions">{canCreate&&ws.environmentId&&can('route.write',ws.scope,true)&&<Link to="/imports">导入 OpenAPI</Link>}
   <button className="btn" disabled={!canEditGroups} onClick={()=>setGroupEdit({})}>管理分组</button>
   <button className="btn primary" disabled={!project||!canCreate} onClick={()=>setEdit(true)}>＋ 新建 API</button></div></div>
  <div className="card catalog-directory"><div className="filter-bar catalog-filters">
   <label className="catalog-search">搜索 API<input placeholder={canRoute?'名称 / 编码 / 请求路径':'名称 / 编码'} value={filters.q} onChange={e=>updateFilters({q:e.target.value})}/></label>
   <label>分组<select aria-label="分组" disabled={!project||groups.loading||!!groups.error||!projectGroups.length} value={filters.groupId} onChange={e=>updateFilters({groupId:e.target.value})}>
    <option value="">全部</option>{projectGroups.map(group=><option key={group.id} value={group.id}>{group.name}</option>)}</select></label>
   <label>方法<select aria-label="方法" disabled={!canRoute} value={filters.method} onChange={e=>updateFilters({method:e.target.value})}><option value="">全部</option>{['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].map(m=><option key={m}>{m}</option>)}</select></label>
   <label>版本<input value={filters.version} onChange={e=>updateFilters({version:e.target.value})}/></label>
   <label>生命周期<select value={filters.lifecycle} onChange={e=>updateFilters({lifecycle:e.target.value})}><option value="">全部</option>{['Draft','Active','Deprecated','Retired'].map(s=><option key={s}>{s}</option>)}</select></label>
   <label>后端健康<select aria-label="后端健康" disabled={!canHealth} value={filters.health} onChange={e=>updateFilters({health:e.target.value})}><option value="">全部</option>{Object.entries(healthNames).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
   <label>负责人<input value={filters.owner} onChange={e=>updateFilters({owner:e.target.value})} placeholder="姓名、账号或用户 ID"/></label>
   <label>OpenAPI 标签<input disabled={!canTags} value={filters.tag} onChange={e=>updateFilters({tag:e.target.value})}/></label>
   <div className="actions catalog-filter-actions">
    <button className="btn" disabled={!Object.values(filters).some(Boolean)} onClick={()=>updateFilters(emptyFilters)}>重置筛选</button>
    <button className="btn" onClick={()=>{remote.reload();groups.reload();}}>刷新</button>
   </div></div>
   {groups.error&&<div role="alert" className="error">读取 API 分组失败。{groups.error}</div>}
   <div className="actions catalog-selection"><label><input type="checkbox" disabled={!rows.length||exporting} checked={!!rows.length&&pageIds.every(id=>selected.includes(id))} onChange={e=>choose(pageIds,e.target.checked)}/>选择本页</label>
   <button className="btn" disabled={!selected.length||exporting} onClick={()=>void download()}>{exporting?'导出中…':'批量导出'}（{selected.length}）</button></div>
   {note&&<p role="status">{note}</p>}<Feedback {...remote}/>
   <div className="table-wrap"><table><thead><tr>{['选择','API 名称','编码','请求路径','工作方法','版本','生命周期','发布状态','后端健康','负责人','标签','操作'].map(h=><th key={h}>{h}</th>)}</tr></thead>
   <tbody>{rows.map(row=><tr key={row.id}><td><input type="checkbox" aria-label={'选择 '+row.code} disabled={exporting} checked={selected.includes(row.id)} onChange={e=>choose([row.id],e.target.checked)}/></td>
    <td>{row.name}</td><td>{row.code}</td>
    <td className="catalog-paths">{canRoute&&row.paths?.length?row.paths.map(path=><code key={path}>{path}</code>):'—'}</td>
    <td>{canRoute&&row.methods?.length?row.methods.map(m=><span className="badge" key={m}>{m}</span>):'—'}</td>
    <td>{row.versions?.join('、')||'—'}</td><td>{row.lifecycleStatus}</td>
    <td>{row.releaseState?releaseStateNames[row.releaseState]??'—':'—'}</td>
    <td>{row.health?healthNames[row.health]:'—'}</td><td>{row.ownerName||row.ownerUserId}</td><td>{row.tags?.join('、')||'—'}</td>
    <td className="row-actions"><Link to={'/apis/'+row.id}>查看详情</Link><Link to={'/apis/'+row.id+'/wizard'}>配置与发布</Link></td></tr>)}</tbody></table>
    {!remote.loading&&!rows.length&&<div className="empty">暂无记录</div>}</div><Pagination remote={remote}/></div>
  {groups.data&&<div className="card"><h3 className="section-title">API 分组</h3><Table rows={projectGroups} columns={[['name','名称'],['parentId','父分组 ID'],['sortOrder','排序']]} actions={r=><button disabled={!canEditGroups} className="text-btn" onClick={()=>setGroupEdit(r)}>编辑</button>}/></div>}
  {edit&&<Editor title="新建 API" allowed={!!project&&canCreate} fields={apiFields} initial={{lifecycleStatus:'Draft'}} close={()=>setEdit(false)}
    save={async(v,key)=>{
      const r=await apiRequest<Api>(`/projects/${project}/apis`,{method:'POST',body:{...v,groupId:v.groupId||null,ownerUserId:v.ownerUserId||null},idempotencyKey:key,signal:lifetime.signal});
      if(!lifetime.signal.aborted)navigate('/apis/'+r.id,true);
    }}/>}
  {groupEdit&&<Editor title={groupEdit.id?'编辑分组':'新建分组'} allowed={canEditGroups&&(!groupEdit.id||projectGroups.some(group=>group.id===groupEdit.id))}
    fields={[{key:'name',label:'名称',required:true},{key:'parentId',label:'父分组',options:projectGroups.filter(g=>g.id!==groupEdit.id).map(g=>({value:g.id,label:g.name}))},{key:'sortOrder',label:'排序',type:'number'}]}
    initial={groupEdit} close={()=>setGroupEdit(undefined)} save={async(v,key)=>{
      await apiRequest(groupEdit.id?`/api-groups/${groupEdit.id}`:`/projects/${project}/api-groups`,{method:groupEdit.id?'PUT':'POST',body:{...v,parentId:v.parentId||null},etag:groupEdit.id?`"${groupEdit.revision}"`:undefined,idempotencyKey:key,signal:lifetime.signal});
      if(!lifetime.signal.aborted)groups.reload();
    }}/>}</>;
}
