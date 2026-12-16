import {useEffect,useState} from 'react';
import {useSession} from '../auth/SessionProvider';import {useWorkspace} from '../Shell';
import {loadMetrics,type MetricsDto,type ObservationEnvelope} from '../api/observability';
import {metricDisplay,observationRange,serializeObservationSearch} from '../observability/query-state.mjs';import {SourceNotice} from '../observability/SourceNotice';import {TrendChart} from '../observability/TrendChart';
export function ApplicationMetrics({application,summary=false}:{application:any;summary?:boolean}){
 const ws=useWorkspace(),session=useSession(),projects=ws.tree.projects.filter(p=>p.organizationId===application.organizationId&&(!application.projectId||p.id===application.projectId));
 const [projectChoice,setProject]=useState(''),[environmentChoice,setEnvironment]=useState(''),[tick,setTick]=useState(0);
 const project=projects.find(p=>p.id===projectChoice)?.id??projects.find(p=>p.id===ws.projectId)?.id??projects[0]?.id??'';
 const environments=ws.tree.environments.filter(e=>e.projectId===project);
 const selected=environments.find(e=>e.id===environmentChoice)?.id??environments.find(e=>e.id===ws.environmentId)?.id??environments[0]?.id??'';
 const scope={organizationId:application.organizationId,projectId:project,environmentId:selected,allAccessibleEnvironments:false};
 const allowed=!!selected&&session.can('metrics.read',scope);const authority=JSON.stringify([session.user?.id,session.user?.permissions,session.user?.scopes,session.error]);const identity=JSON.stringify([application.id,scope,authority,tick]);
 const[result,setResult]=useState<{identity:string;end?:string;data?:ObservationEnvelope<MetricsDto>;loading:boolean;error:string}>({identity:'',loading:false,error:''});
 useEffect(()=>{
   const controller=new AbortController();
   const stop=()=>controller.abort();
   const range=observationRange({range:'24h'});
   const end=range.end;
   setResult({identity,end,loading:allowed,error:''});
   if(!allowed)return stop;
   void loadMetrics(scope,range,{applicationId:application.id,groupBy:'Api',page:1,pageSize:50},controller.signal)
     .then(data=>{if(!controller.signal.aborted)setResult({identity,end,data,loading:false,error:''});})
     .catch(error=>{if(!controller.signal.aborted)setResult({identity,end,loading:false,error:(error as Error).message});});
   return stop;
 },[identity,allowed]);
 const current=result.identity===identity&&allowed?result:undefined,data=current?.data?.data;
 if(summary&&!allowed)return null;
 return <><div className="ob-card-head"><div><h2>应用运行指标</h2><small>近 24 小时 · 所选环境</small></div><button className="btn" disabled={!allowed||current?.loading} onClick={()=>setTick(x=>x+1)}>刷新</button></div><div className="filter-bar"><label>项目<select aria-label="应用指标项目" value={project} onChange={e=>{setProject(e.target.value);setEnvironment('');}}>{projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label><label>环境<select aria-label="应用指标环境" value={selected} onChange={e=>setEnvironment(e.target.value)}>{environments.map(e=><option key={e.id} value={e.id}>{e.name}</option>)}</select></label></div>{!allowed?<div className="notice">请选择有 metrics.read 权限的项目与环境；应用读取权限不会授予监控权限。</div>:<><SourceNotice value={current?.data} loading={current?.loading} error={current?.error} retry={()=>setTick(x=>x+1)}/><div className="ob-kpi-grid">{[['request_count','请求总数'],['error_count','错误请求（4xx / 5xx）'],['request_rps','平均 RPS'],['latency_p95_ms','P95 延迟'],['error_5xx_ratio','5xx 占比']].map(([key,label])=>{const value=data?.kpis.find(k=>k.metric===key);return <section className="card ob-kpi" key={key}><span>{label}</span><strong>{value?metricDisplay(value):'—'}</strong><small>监控采样指标</small></section>;})}<section className="card ob-kpi"><span>最近使用</span><strong>{data?.lastApplicationRequestAt?new Date(data.lastApplicationRequestAt).toLocaleString():'—'}</strong><small>窗口内最近已观测到的应用请求</small></section></div>{!summary&&<TrendChart label="应用请求吞吐" unit="requests/s" points={data?.trends.request_rps||[]} sampleCount={data?.kpis.find(k=>k.metric==='request_rps')?.sampleCount||0}/>} {!summary&&session.can('log.read',scope)&&<button type="button" className="text-btn" disabled={!current?.end}
   onClick={()=>ws.selectScope(scope,'/observability/logs'+serializeObservationSearch({
     app:application.id,range:'24h',end:current?.data?.range?.end??current?.end
   }))}>查看应用访问日志 →</button>}</>}</>;
}
