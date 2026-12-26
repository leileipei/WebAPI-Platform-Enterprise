import {useEffect,useRef,useState} from 'react';import {IconChartLine,IconActivity,IconClock,IconAlertTriangle,IconArrowUpRight,IconRefresh} from '@tabler/icons-react';
import {useWorkspace,Link,navigate} from '../Shell';import {useSession} from '../auth/SessionProvider';import {ApiError} from '../api/client';import {loadMetrics,type MetricsDto,type ObservationEnvelope,type MetricValue} from '../api/observability';
import {rankingMetrics,readObservationLink,serializeObservationSearch,observationIdPattern,observationRange,createObservationGate,metricDisplay,type ObservationSearch} from '../observability/query-state.mjs';import {TrendChart,trendSampleCount} from '../observability/TrendChart';import {SourceNotice,sourceNames} from '../observability/SourceNotice';
import {ClusterHealthTable} from '../observability/ClusterHealthTable';
import {observationErrorLabel} from '../observability/investigation-state.mjs';
const metricNames:Record<string,string>={request_count:'请求总数',request_rps:'平均吞吐 RPS',success_ratio:'请求成功率',error_4xx_count:'4xx 请求',error_4xx_ratio:'4xx 占比',error_5xx_count:'5xx 请求',error_5xx_ratio:'5xx 占比',latency_p50_ms:'P50 延迟',latency_p95_ms:'P95 延迟',latency_p99_ms:'P99 延迟',unhealthy_destinations:'异常后端目标',cancelled_count:'客户端取消',circuit_rejected_count:'熔断拒绝请求',rate_limit_store_unavailable_count:'限流存储故障请求',rate_limited_count:'限流拒绝请求数'};
const tabs:[ObservationSearch['range'],string][]=[['1h','近 1 小时'],['6h','近 6 小时'],['24h','近 24 小时'],['7d','近 7 天']];
const icons=[IconActivity,IconChartLine,IconActivity,IconClock,IconAlertTriangle,IconClock];
const primary=['request_count','request_rps','success_ratio','latency_p95_ms','error_5xx_ratio','unhealthy_destinations'];
const policyMetrics=['circuit_rejected_count','rate_limit_store_unavailable_count'];
const policyStates={...sourceNames,NoData:'暂无策略样本'};
const resourceId=new RegExp('^'+observationIdPattern+'$');
function rankingFilter(group:ObservationSearch['group'],key:string):Partial<ObservationSearch>|undefined{
 // A missing response code (None or 0) cannot be matched by an HTTP status filter.
 if(group==='Status')return /^[1-5][0-9]{2}$/.test(key)?{status:key}:undefined;
 if(!resourceId.test(key))return;
 switch(group){
  case 'Api':return {api:key};
  case 'Application':return {app:key};
  case 'Destination':return {destination:key};
 }
}

export function MetricsOverview({apiId,search}:{apiId?:string;search:string}){
 const ws=useWorkspace(),session=useSession(),{query,invalid:invalidLink}=readObservationLink(search,'metrics'),gate=useRef(createObservationGate());
 const apiConflict=!invalidLink && !!apiId && !!query.api && apiId.toLowerCase()!==query.api.toLowerCase();
 const invalid=invalidLink || apiConflict;
 const selectedApi=apiId||query.api;
 const scope={organizationId:ws.organizationId,projectId:ws.projectId,environmentId:query.all?null:ws.environmentId,allAccessibleEnvironments:!!query.all};
 const allowed=!!ws.projectId&&!session.error&&(query.all?session.user?.permissions.includes('metrics.read'):session.can('metrics.read',ws.scope));
 const authority=JSON.stringify([session.user?.id,session.user?.permissions,session.user?.scopes,session.error]);const identity=JSON.stringify([scope,query,invalid,apiId,authority]);
 const[result,setResult]=useState<{identity:string;data?:ObservationEnvelope<MetricsDto>;error:string;errorStatus?:number;loading:boolean}>({identity:'',error:'',loading:false}),[tick,setTick]=useState(0);
 const path=apiId?`/observability/apis/${apiId}`:'/observability/metrics';
 function replaceSearch(next:ObservationSearch){
  window.history.replaceState(window.history.state,'',path+serializeObservationSearch(next));
  window.dispatchEvent(new Event('app-route'));
 }
 function update(patch:Partial<ObservationSearch>){navigate(path+serializeObservationSearch({...query,...patch,end:patch.end??query.end??new Date().toISOString(),cursor:undefined,page:patch.page??1}));}
 useEffect(()=>{
  if(invalid)return;
  const params=new URLSearchParams(search);
  const needsCorrection=(['sort','page'] as const).some(key=>params.has(key)&&
   (params.getAll(key).length!==1||params.get(key)!==String(query[key])));
  if(!query.end||needsCorrection)replaceSearch({...query,end:query.end??new Date().toISOString()});
 },[search,path,invalid]);
 useEffect(()=>{const timer=setInterval(()=>setTick(t=>t+1),30_000);return()=>clearInterval(timer);},[]);
 useEffect(()=>{
  const request=gate.current.begin(JSON.stringify([scope,authority]),query.cursor);setResult({identity,error:'',loading:!!allowed&&!invalid&&!!query.end});
  if(!allowed||invalid||!query.end)return()=>request.controller.abort();
  const range=observationRange(query);void loadMetrics(scope,range,{apiId:selectedApi,applicationId:query.app,destinationId:query.destination,groupBy:query.group,sortBy:query.sort,page:query.page,pageSize:50},request.signal).then(data=>{
   if(!gate.current.isCurrent(request))return;
   const ranking=data.data;
   if(ranking&&Number.isSafeInteger(ranking.totalGroups)&&ranking.totalGroups>=0&&Number.isSafeInteger(ranking.pageSize)&&ranking.pageSize>0){
    const last=Math.max(1,Math.ceil(ranking.totalGroups/ranking.pageSize));
    if((query.page??1)>last){
     replaceSearch({...query,page:last});
     return;
    }
   }
   setResult({identity,data,error:'',loading:false});
  }).catch(e=>{if(gate.current.isCurrent(request))setResult({identity,error:e instanceof ApiError&&[401,403,404].includes(e.status)?'数据范围或权限已失效，指标已清除。':(e as Error).message,errorStatus:e instanceof ApiError?e.status:undefined,loading:false});});
  return()=>request.controller.abort();
 },[identity,tick,allowed]);
 if(invalid)return <>
  <div className="page-head"><h1>{apiId?'API 监控详情':'监控总览'}</h1></div>
  {apiConflict ? <>
   <div className="error" role="alert">链接中的 API 筛选与当前 API 路径不一致，已暂停查询。</div>
   <button className="btn" onClick={()=>update({api:undefined})}>清除冲突的 API 筛选</button>
  </> : <>
   <div className="error" role="alert">监控链接中的筛选条件无效或重复，请更正链接或重置筛选。</div>
   <button className="btn" onClick={()=>update({api:undefined,app:undefined,destination:undefined})}>重置筛选</button>
  </>}
 </>;
 const current=result.identity===identity&&allowed?result:undefined,envelope=current?.data,data=envelope?.data;const value=(key:string):MetricValue|undefined=>data?.kpis.find(k=>k.metric===key);
 const projectScope={organizationId:ws.organizationId,projectId:ws.projectId};
 const singleEnvironment=!!ws.environmentId&&!query.all;
 function policyStatus(metric:MetricValue|undefined){
  if(metric)return policyStates[metric.state];
  if(current?.error)return observationErrorLabel(current.errorStatus);
  if(!envelope)return '等待查询';
  return envelope.sourceState==='Available'?'未返回策略指标':policyStates[envelope.sourceState];
 }
 const latencyColumn=query.sort?.startsWith('latency_')?query.sort:'latency_p95_ms';
 const errorColumn=query.sort==='error_4xx_ratio'?query.sort:'error_5xx_ratio';
 const rankColumns=['request_count','request_rps','success_ratio',...(query.group==='Status'?[]:[latencyColumn]),errorColumn];
 const healthApplicable=!(selectedApi||query.app);
 const relatedQuery={...query,api:selectedApi,page:1,cursor:undefined};
 const range=envelope?.range||observationRange(query),related=serializeObservationSearch(relatedQuery);
 return <><div className="breadcrumb"><Link to="/observability/metrics">运行监控</Link> / {apiId?'API 监控详情':'监控总览'}</div>
 <div className="page-head"><div><div className="ob-eyebrow">OBSERVABILITY · {apiId?'API INSIGHTS':'OVERVIEW'}</div><h1>{apiId?'API 监控详情':'监控总览'}</h1><p>{apiId?'查看当前 API 在授权环境中的调用；后端健康暂不支持 API 维度':'追踪请求流量、服务质量与采集覆盖'}</p></div><div className="actions">{apiId&&session.can('alert.rule.manage',ws.scope,true)&&<Link to={'/observability/alert-rules?create=true&api='+apiId}>创建告警规则</Link>}{apiId&&!!ws.projectId&&session.can('api.read',ws.scope)&&<Link to={'/apis/'+apiId}>API 定义 <IconArrowUpRight size={14}/></Link>}<button className="btn" disabled={!allowed||current?.loading} onClick={()=>update({end:new Date().toISOString()})}><IconRefresh size={15}/> 刷新窗口</button></div></div>
 <div className="ob-toolbar"><div className="ob-range-tabs" role="group" aria-label="查询时间范围">{tabs.map(([key,label])=><button aria-pressed={query.range===key} className={query.range===key?'selected':''} key={key} onClick={()=>update({range:key,end:new Date().toISOString()})}>{label}</button>)}</div><label>数据范围<select aria-label="监控数据范围" value={query.all?'all':'environment'} onChange={e=>update({all:e.target.value==='all'})}><option value="environment">当前环境</option><option value="all">全部可访问环境</option></select></label><small>截止 {new Date(range.end).toLocaleString('zh-CN',{hour12:false})}</small></div>
 {!ws.projectId?<div className="card empty">尚无可访问项目。请先选择组织、项目和环境。</div>:!allowed?<div className="error" role="alert">当前范围没有 metrics.read 权限，指标已清除。</div>:<><SourceNotice value={envelope} error={current?.error} errorStatus={current?.errorStatus} loading={current?.loading} retry={()=>setTick(t=>t+1)}/>
 {selectedApi&&<div className="ob-toolbar">
  <span>API ID <code>{selectedApi}</code></span>
  {!apiId&&<button className="btn" onClick={()=>update({api:undefined})}>清除 API 筛选</button>}
 </div>}
 {query.app&&<div className="ob-toolbar">
  <span>应用 ID <code>{query.app}</code></span>
  <button className="btn" onClick={()=>update({app:undefined})}>清除应用筛选</button>
 </div>}
 {query.destination&&<div className="ob-toolbar">
  {current?.errorStatus===404||current?.errorStatus===403
   ?<span role="alert">所选后端已退役或在当前范围不可见。</span>
   :<span>后端目标 ID <code>{query.destination}</code></span>}
  {data?.destinationHistoricalOnly&&<span role="status">后端在查询截止时已退役，仅显示窗口内的历史指标。</span>}
  <button className="btn" onClick={()=>update({destination:undefined})}>
   {selectedApi||query.app||query.all?'清除后端筛选':'查看环境指标'}
  </button>
 </div>}
 <div className="ob-kpi-grid">{primary.map((key,i)=>{const k=value(key),Icon=icons[i];return <section className="card ob-kpi" key={key}><div><span>{metricNames[key]}</span><Icon size={17}/></div><strong>{k?metricDisplay(k):'—'}</strong><small>{k?(k.state==='NotApplicable'?'该维度暂不支持':k.value===null?'暂无可用指标':sourceNames[k.state]):'等待查询'} · 样本 {k?.sampleCount.toLocaleString()??'—'}</small></section>;})}</div>
 <div className="ob-toolbar"><label>趋势指标<select aria-label="趋势指标" value={query.trend||'latency_p95_ms'} onChange={e=>update({trend:e.target.value})}>{['request_rps','success_ratio','error_4xx_ratio','error_5xx_ratio','latency_p50_ms','latency_p95_ms','latency_p99_ms','circuit_rejected_count','rate_limit_store_unavailable_count'].map(key=><option key={key} value={key}>{metricNames[key]}</option>)}</select></label></div><div className="ob-trend-grid">{[['request_rps','请求吞吐趋势','requests/s'],[query.trend||'latency_p95_ms',metricNames[query.trend||'latency_p95_ms'],(query.trend||'latency_p95_ms').endsWith('_count')?'requests':(query.trend||'latency_p95_ms').includes('latency')?'ms':query.trend==='request_rps'?'requests/s':'ratio'],['error_5xx_ratio','5xx 错误占比','ratio']].map(([key,label,unit],index)=><TrendChart key={key+index} points={data?.trends[key]||[]} label={label} unit={unit} sampleCount={trendSampleCount(value(key))}/>)}</div>
 <div className="ob-secondary">{['latency_p50_ms','latency_p99_ms','error_4xx_count','error_4xx_ratio','error_5xx_count','cancelled_count','rate_limited_count'].map(key=><div key={key}><small>{metricNames[key]}</small><strong>{value(key)?metricDisplay(value(key)!):'—'}</strong></div>)}</div>
 <section className="card" aria-label="策略观测">
  <div className="ob-card-head"><div><h3>策略观测</h3><small>统计所选窗口内的网关策略事件。限流存储故障包含故障时拒绝和旁路放行的请求。</small></div></div>
  <div className="table-wrap"><table><thead><tr><th>事件</th><th>请求数</th><th>采集状态</th></tr></thead><tbody>
   {policyMetrics.map(key=>{
    const metric=value(key);
    return <tr key={key}><td>{metricNames[key]}</td><td>{metric?metricDisplay(metric):'—'}</td><td>{policyStatus(metric)}</td></tr>;
   })}
  </tbody></table></div>
  <p className="muted details">
   策略启停见项目工作配置。各网关节点实际执行的策略由该节点已应用的配置快照决定。
   {session.can('policy.read',projectScope)&&<> <Link to="/policies">查看项目策略工作配置</Link></>}
   {singleEnvironment&&session.can('gateway.read',ws.scope)&&<> <Link to="/nodes">查看当前环境节点版本</Link></>}
   {singleEnvironment&&session.can('gateway.config.read',ws.scope)&&<> <Link to="/snapshots">查看当前环境配置快照</Link></>}
  </p>
 </section>
 <section className="card"><div className="ob-card-head"><div><h3>调用排行榜</h3><small>{query.sort?.startsWith('latency')?'慢调用排序':'按所选指标降序'} · 授权范围内聚合</small></div><label>排序<select aria-label="指标排序" value={query.sort||'request_count'} onChange={e=>update({sort:e.target.value})}>{rankingMetrics(query.group).map(key=><option key={key} value={key}>{key==='request_count'?'请求量':metricNames[key]}</option>)}</select></label><label>分组<select aria-label="指标分组" value={query.group} onChange={e=>update({group:e.target.value as ObservationSearch['group']})}><option value="Api">API</option><option value="Application">应用</option><option value="Destination">后端目标</option><option value="Status">HTTP 状态</option><option value="None">不分组</option></select></label></div><div className="table-wrap"><table><thead><tr><th>资源</th>{rankColumns.map(key=><th key={key} aria-sort={key===(query.sort||'request_count')?'descending':undefined}>{key==='request_count'?'请求量':metricNames[key]}</th>)}<th>关联数据</th></tr></thead><tbody>{data?.groups.map(row=>{
  const rowValue=(key:string)=>{const k=row.values.find(v=>v.metric===key);return k?metricDisplay(k):'—';};
  const filter=rankingFilter(query.group,row.key);
  return <tr key={row.key}>
   <td>{filter?.api?<Link to={'/observability/apis/'+filter.api+related}>{row.name}</Link>
    :filter?.app&&session.can('app.read',ws.scope)?<Link to={'/applications/'+filter.app}>{row.name}</Link>:row.name}</td>
   {rankColumns.map(key=><td key={key}>{rowValue(key)}</td>)}
   <td>{filter&&session.can('log.read',ws.scope)
    ?<Link to={'/observability/logs'+serializeObservationSearch({...relatedQuery,...filter})}>访问日志</Link>
    :<small>—</small>}</td>
  </tr>;
 })}</tbody></table>{!data?.groups.length&&<div className="empty">当前窗口暂无可用分组</div>}</div><div className="pagination"><span>共 {data?.totalGroups??0} 个分组 · 每页 50 个</span><div><button disabled={!data||data.page<=1||current?.loading} onClick={()=>update({page:(data?.page||1)-1})}>上一页</button><span>{data?.page??query.page}</span><button disabled={!data||data.page*data.pageSize>=data.totalGroups||current?.loading} onClick={()=>update({page:(data?.page||1)+1})}>下一页</button></div></div></section>
 <section className="card ob-nodes"><div className="ob-card-head"><h3>{healthApplicable?'采集节点与后端健康':'采集节点'}</h3><small>{healthApplicable?'健康状态来源于网关实际探测':'后端健康暂不支持 API / 应用维度，显示 —'}</small></div><div className="table-wrap"><table><thead><tr><th>节点</th><th>环境</th><th>采集</th><th>Healthy</th><th>Unhealthy</th><th>Unknown / Disabled</th></tr></thead><tbody>{data?.nodeHealth.map(node=><tr key={node.environmentId+node.nodeName}><td>{node.nodeName}</td><td>{ws.tree.environments.find(e=>e.id===node.environmentId)?.name||'—'}</td><td><span className={'badge '+(node.health==='Available'?'green':'amber')}>{node.health==='Available'?'新鲜':'缺失 / 过期'}</span></td><td>{healthApplicable?node.destinations.filter(d=>d.health==='Healthy').length:'—'}</td><td>{healthApplicable?node.destinations.filter(d=>d.health==='Unhealthy').length:'—'}</td><td>{healthApplicable?node.destinations.filter(d=>['Unknown','Disabled'].includes(d.health)).length:'—'}</td></tr>)}</tbody></table>{!data?.nodeHealth.length&&<div className="empty">暂无已启用采集节点</div>}</div></section>
 {healthApplicable&&data&&<ClusterHealthTable nodes={data.nodeHealth} environments={ws.tree.environments} destinationId={query.destination}/>}
 <div className="ob-footer-links">{session.can('log.read',ws.scope)&&<Link to={'/observability/logs'+related}>查看访问日志 →</Link>}{session.can('trace.read',ws.scope)&&<Link to={'/observability/traces'+related}>查找调用链 →</Link>}<span className="muted">请求数与分位延迟为采样估计</span></div>
 </>}</>;
}
