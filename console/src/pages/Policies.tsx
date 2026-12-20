import {useState} from 'react';
import {useWorkspace,Link,navigate} from '../Shell';
import {useSession} from '../auth/SessionProvider';
import {usePaged,useRemote,Feedback,Pagination,Editor} from '../ui';
import {PolicyCopy} from '../policies/PolicyCopy';
import {policyTypes,policyListQuery} from '../policies/policy-state.mjs';
import type {PolicyDto,PolicyReference,PolicyReferenceSummary} from '../api/policies';
import type {Page} from '../api/types';

type ReferenceResult=PolicyReferenceSummary|Page<PolicyReference>;

function runtimeSummary(result:ReferenceResult) {
  // Older servers ignore the summary flag. Only a complete first page can prove absence or agreement.
  if('items' in result) {
    if(result.page!==1||!Array.isArray(result.items)||result.items.length!==result.total)return;
    const runtime=result.items.filter(r=>r.referenceKind==='Runtime');
    const revision=runtime[0]?.sourceRevision;
    return {
      runtimeCount:runtime.length,
      runtimePreview:runtime.slice(0,4),
      commonRuntimeRevision:runtime.every(r=>r.sourceRevision===revision)?revision:null
    };
  }

  const {workingCount,frozenReleaseCount,runtimeCount,runtimePreview,total}=result;
  if(![workingCount,frozenReleaseCount,runtimeCount].every(n=>Number.isSafeInteger(n)&&n>=0)||
    workingCount+frozenReleaseCount+runtimeCount!==total||
    !Array.isArray(runtimePreview)||runtimePreview.length!==Math.min(4,runtimeCount)||
    !runtimePreview.every(r=>r.referenceKind==='Runtime'))return;
  return result;
}

function PolicyRow({p}:{p:PolicyDto}) {
  const {tree}=useWorkspace();
  const refs=useRemote<ReferenceResult>(`/policies/${p.id}/references?summary=true`,0,false,true,p.versionNo);
  const result=!refs.loading&&!refs.error?refs.data:undefined;
  const runtime=result&&runtimeSummary(result);
  const current=runtime&&runtime.runtimeCount>0&&runtime.commonRuntimeRevision===p.versionNo;
  function describe(r:PolicyReference) {
    const env=tree.environments.find(e=>e.id===r.environmentId);
    return `${env?.name||r.environmentId} · v${r.configVersion} / r${r.sourceRevision??'未知'}`;
  }
  const revisions=!result?'':!runtime?'运行引用未查全，请查看详情':
    runtime.runtimeCount===0?'无可见运行引用':
    runtime.runtimePreview.map(describe).join('、')+
    (runtime.runtimeCount>runtime.runtimePreview.length?`（共 ${runtime.runtimeCount} 条）`:'');

  return <tr>
    <td><Link to={'/policies/'+p.id}>{p.name}</Link><small className="policy-sub">{p.id}</small></td>
    <td>{policyTypes[p.type]}</td>
    <td>{p.projectId?'项目':'组织共享'}</td>
    <td><span className={'badge '+(p.enabled?'green':'red')}>{p.enabled?'启用':'停用'}</span></td>
    <td>r{p.versionNo}<small className="policy-sub">{revisions}</small></td>
    <td>{refs.loading?'读取中':result?.total??'不可读取'}</td>
    <td><span className={'badge '+(current?'green':'amber')}>{current?'可见运行修订一致':runtime?'未发布 / 需核对':'需核对'}</span></td>
    <td className="row-actions"><Link to={'/policies/'+p.id}>详情 / 引用</Link><PolicyCopy source={p}/></td>
  </tr>;
}

export function Policies(){const ws=useWorkspace(),{can}=useSession(),[scope,setScope]=useState('project'),[type,setType]=useState(''),[search,setSearch]=useState(''),[enabled,setEnabled]=useState(''),[create,setCreate]=useState(false);const target=scope==='organization'?{organizationId:ws.organizationId}:{organizationId:ws.organizationId,projectId:ws.projectId};const base=scope==='organization'?`/organizations/${ws.organizationId}`:`/projects/${ws.projectId}`,query=policyListQuery({type,search,enabled}),remote=usePaged(ws.organizationId&&(scope==='organization'||ws.projectId)?`${base}/policies?${query}`:null),allowed=can('policy.write',target,true);
return <><div className="breadcrumb">API 管理 / 流量策略</div><div className="page-head"><div><h1>策略中心</h1><p>复用 JWT / API Key 认证、超时、共享限流、缓存、熔断与重试配置</p></div><button className="btn primary" hidden={!allowed} disabled={!allowed} title={allowed?'':'需要目标范围的 policy.write 写权限'} onClick={()=>setCreate(true)}>＋ 新建策略</button></div><div className="notice">策略保存到工作区；修改或启停不会立即改变运行请求。共享策略按目标环境逐次审批发布。</div><div className="tabs">{[['','全部策略'],...Object.entries(policyTypes)].map(([v,t])=><button key={v} className={type===v?'active':''} onClick={()=>setType(v)}>{t}</button>)}</div><div className="card"><div className="filter-bar"><label>资源范围<select aria-label="策略范围" value={scope} onChange={e=>setScope(e.target.value)}><option value="project">当前项目与组织共享</option><option value="organization">当前组织</option></select></label><label>名称搜索<input value={search} onChange={e=>setSearch(e.target.value)} placeholder="策略名称"/></label><label>工作状态<select value={enabled} onChange={e=>setEnabled(e.target.value)}><option value="">全部</option><option value="true">启用</option><option value="false">停用</option></select></label><button className="btn" onClick={remote.reload}>刷新</button></div><Feedback {...remote}/><div className="table-wrap"><table><thead><tr>{['策略名称','类型','范围','工作状态','工作 / 运行修订','可见引用','发布差异','操作'].map(t=><th key={t}>{t}</th>)}</tr></thead><tbody>{!remote.loading&&!remote.error&&remote.data?.items.map((p:PolicyDto)=><PolicyRow key={p.id} p={p}/>)}</tbody></table>{!remote.loading&&!remote.error&&!remote.data?.items.length&&<div className="empty">暂无策略，可按业务需要创建工作配置</div>}</div><Pagination remote={remote}/></div>{create&&<Editor explicitSubmitOnly allowed={allowed} title="选择策略类型" fields={[{key:'type',label:'策略类型',required:true,options:Object.entries(policyTypes).map(([value,label])=>({value,label}))}]} initial={{type:type||'rate_limit'}} close={()=>setCreate(false)} help="选择后进入动态配置表单" save={async(v)=>{setCreate(false);navigate(`/policies/new?type=${v.type}&scope=${scope}`,true);}}/>}</>;
}
