import {useState} from 'react';
import {useSession} from '../auth/SessionProvider';
import {Link,useWorkspace} from '../Shell';
import {Feedback,Table,useRemote} from '../ui';
import {observationQuery,type MetricsDto,type ObservationEnvelope} from '../api/observability';
import {metricDisplay,observationRange,serializeObservationSearch} from '../observability/query-state.mjs';
import {sourceNames} from '../observability/SourceNotice';
import {TrendChart,trendSampleCount} from '../observability/TrendChart';

type Releases={apiId:string;environmentId:string;releases:{id:string;releaseNo:string;status:string;createdAt:string}[]|null};
export function ApiBusinessTab({tab,apiId}:{tab:'monitor'|'callers'|'releases';apiId:string}){
 const ws=useWorkspace(),{can}=useSession(),[end,setEnd]=useState(()=>Date.now()),[page,setPage]=useState(1);
 const current=ws.scopeReady&&!!ws.environmentId;
 const allowed=current&&can(tab==='releases'?'release.read':'metrics.read',ws.scope);
 const scope={organizationId:ws.organizationId,projectId:ws.projectId,environmentId:ws.environmentId,allAccessibleEnvironments:false};
 const monitorQuery={range:'24h',end:new Date(end).toISOString()} as const;
 const range=observationRange(monitorQuery);
 const metrics=useRemote<ObservationEnvelope<MetricsDto>>(allowed&&tab!=='releases'?`/observability/apis/${apiId}/metrics?`+observationQuery(scope,range,{groupBy:tab==='callers'?'Application':'None',page,pageSize:50}):null,0,false,true);
 const releases=useRemote<Releases>(allowed&&tab==='releases'?`/apis/${apiId}/overview?`+new URLSearchParams({environmentId:ws.environmentId}):null,0,false,true);
 if(!allowed)return <p className="notice">请选择有读取权限的环境。</p>;
 if(tab==='releases'){
  const data=!releases.loading&&!releases.error&&releases.data?.environmentId===ws.environmentId&&releases.data.apiId===apiId?releases.data.releases:null;
  return <section aria-label="API 发布记录"><h3>当前环境最近五条发布记录</h3><Feedback {...releases}/>{data&&<Table rows={data} columns={[["releaseNo","发布编号"],["status","状态"],["createdAt","创建时间"]]} actions={row=><Link to={'/releases/'+row.id}>发布详情</Link>}/>}</section>;
 }
 const result=!metrics.loading&&!metrics.error?metrics.data:undefined,data=result?.data;
 const kpi=(metric:string)=>data?.kpis.find(v=>v.metric===metric);
 return <section aria-label={tab==='monitor'?'API 监控':'API 调用方'}><div className="filter-bar"><h3>{tab==='monitor'?'运行监控':'调用应用'} · 近 24 小时</h3><button className="btn" onClick={()=>{setPage(1);setEnd(Date.now());}}>刷新</button>
  {tab==='monitor'&&<Link to={'/observability/apis/'+apiId+serializeObservationSearch(monitorQuery)}>打开完整监控</Link>}</div><Feedback {...metrics}/>
  {result&&<p>{sourceNames[result.sourceState]} · {new Date(result.range.end).toLocaleString()}</p>}
  {data&&tab==='monitor'&&<><dl className="release-entry-grid">{[['request_count','请求数'],['error_5xx_count','5xx 请求'],['latency_p95_ms','P95 延迟']].map(([metric,label])=><div key={metric}><dt>{label}</dt><dd>{kpi(metric)?metricDisplay(kpi(metric)!):'—'}</dd></div>)}</dl>{data.trends?.request_rps&&<TrendChart points={data.trends.request_rps} unit="rps" label="请求速率" sampleCount={trendSampleCount(kpi('request_rps'))}/>}</>}
  {data&&tab==='callers'&&<><Table rows={(data.groups??[]).map(group=>({id:group.key,name:group.name||group.key,count:group.values.find(v=>v.metric==='request_count')?.value??'—'}))} columns={[["name","调用应用"],["count","请求数"]]}/>{data.totalGroups>50&&<div className="filter-bar"><button disabled={page===1} onClick={()=>setPage(p=>p-1)}>上一页</button><span>{page} / {Math.ceil(data.totalGroups/50)}</span><button disabled={page*50>=data.totalGroups} onClick={()=>setPage(p=>p+1)}>下一页</button></div>}</>}
 </section>;
}
