const ranges=['1h','6h','24h','7d'],groups=['None','Api','Application','Destination','Status'];
const metricSorts=['request_count','request_rps','latency_p50_ms','latency_p95_ms','latency_p99_ms','error_4xx_ratio','error_5xx_ratio','success_ratio'],trendMetrics=['request_rps','latency_p50_ms','latency_p95_ms','latency_p99_ms','error_4xx_ratio','error_5xx_ratio','success_ratio','circuit_rejected_count','rate_limit_store_unavailable_count'];
// Policy series have no resource dimension. The duration histogram has no status dimension.
export function rankingMetrics(group){
 return metricSorts.filter(key=>group!=='Status'||!key.startsWith('latency_'));
}
function rankingPage(params){
 const pages=params.getAll('page');
 if(pages.length!==1||!/^\d+$/.test(pages[0]))return 1;
 const page=Number(pages[0]);
 return page>=1&&page<=1000000?page:1;
}
export const observationIdPattern='[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const uuid=new RegExp('^'+observationIdPattern+'$');
const idFields=['api','app','destination','policy'];
export const policyDecisions=Object.freeze([
 'Allowed','Exceeded','StoreRejected','Bypass','HalfOpenProbe','OpenRejected','CacheSkipped',
 'Rejected','Preflight','Applied','Hit','Miss','Stored','Retried','Exhausted'
]);
const textFilters={
 ...Object.fromEntries(idFields.map(key=>[key,value=>uuid.test(value)])),
 status:value=>/^(?:[1-5]xx|[1-5][0-9]{2}|ClientAborted)$/.test(value),
 trace:value=>/^[0-9a-f]{32}$/i.test(value)&&!/^0{32}$/.test(value),
 keyword:value=>value.length<=256&&!/[\x00-\x1f\x7f-\x9f]/.test(value),
 decision:value=>policyDecisions.includes(value),
 outcome:value=>['Success','Error'].includes(value)
};
const filtersByPage={
 logs:[...idFields,'trace','status','keyword','decision','duration','maxDuration','cursor'],
 traces:[...idFields,'trace','decision','outcome','duration','cursor'],
 metrics:['api','app','destination']
};
const filterKeys=[...new Set(Object.values(filtersByPage).flat())];
function validDuration(value){
 return /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)&&Number.isFinite(Number(value));
}
export function hasInvalidObservationFilter(query){
 return Object.entries(textFilters).some(([key,valid])=>query[key]!=null&&!valid(query[key]))||
   ['duration','maxDuration'].some(key=>query[key]!=null&&!validDuration(query[key]))||
   (query.duration!=null&&query.maxDuration!=null&&query.duration>query.maxDuration);
}
// Validate the original link before adding a cutoff or serializing defaults. An
// ambiguous or unrepresentable constraint needs an explicit reset.
export function readObservationLink(search,kind){
 const params=new URLSearchParams(search);
 // Only filters actually applied on this page may affect validation or drill-down links.
 for(const key of filterKeys)if(!filtersByPage[kind].includes(key))params.delete(key);
 const query=parseObservationSearch(params);
 let resetRequired=false;
 for(const key of ['range','end','all',...filtersByPage[kind]]){
   const values=params.getAll(key),value=values[0];
   if(values.length>1){
     resetRequired=true;
     if(key==='all')delete query.all;
   }
   if(value===undefined||(value===''&&key!=='end'&&!idFields.includes(key)))continue;
   if(key in textFilters)query[key]=value; // keep malformed text editable
   else if(key==='all'){
     if(value!=='true'&&value!=='false')resetRequired=true;
   }else if(query[key]==null||(key==='range'&&query.range!==value))resetRequired=true;
 }
 return {query,resetRequired,invalid:resetRequired||hasInvalidObservationFilter(query)};
}
// Require an explicit offset and check the local calendar date before UTC conversion.
// Date.parse alone accepts numeric shortcuts and rolls invalid days into the next month.
function parseCutoff(value){
 if(!value)return;
 const parts=/^([0-9]{4}-[0-9]{2}-[0-9]{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.exec(value);
 if(!parts||value.startsWith('0000-'))return;
 const day=new Date(parts[1]+'T00:00:00Z');
 if(!Number.isFinite(day.getTime())||day.toISOString().slice(0,10)!==parts[1])return;
 const instant=new Date(value);
 if(instant.getUTCFullYear()>=1&&instant.getUTCFullYear()<=9999)return instant.toISOString();
}
export function parseObservationSearch(search){
 const p=new URLSearchParams(search);const state={range:ranges.includes(p.get('range'))?p.get('range'):'1h',group:groups.includes(p.get('group'))?p.get('group'):'Api',page:rankingPage(p)};
 if(p.has('sort'))state.sort=rankingMetrics(state.group).includes(p.get('sort'))?p.get('sort'):'request_count';if(p.has('trend'))state.trend=trendMetrics.includes(p.get('trend'))?p.get('trend'):'latency_p95_ms';
 for(const [key,valid] of Object.entries(textFilters))if(p.get(key)&&valid(p.get(key)))state[key]=p.get(key);
 for(const key of ['duration','maxDuration'])if(validDuration(p.get(key)))state[key]=Number(p.get(key));
 if((p.get('cursor')||'').length<=4096&&p.get('cursor'))state.cursor=p.get('cursor');
 const end=parseCutoff(p.get('end'));if(end)state.end=end;
 if(p.get('all')==='true')state.all=true;return state;
}
export function serializeObservationSearch(state){
 const p=new URLSearchParams();for(const key of ['range','policy','decision','api','app','destination','status','duration','maxDuration','keyword','outcome','trace','group','cursor','end','page','all','sort','trend'])if(state[key]!==undefined&&state[key]!==null&&state[key]!=='')p.set(key,String(state[key]));
 const clean=parseObservationSearch(p.toString());const result=new URLSearchParams();for(const [key,value]of Object.entries(clean))result.set(key,String(value));return '?'+result.toString();
}
export function observationRange(state,now=new Date()){
 const end=state.end?new Date(state.end):now;const hours={'1h':1,'6h':6,'24h':24,'7d':168}[state.range]||1;
 return {start:new Date(end.getTime()-hours*3600000).toISOString(),end:end.toISOString()};
}
export function createObservationGate(){let current,scope;return{
 begin(key,cursor){current?.controller.abort();const switched=scope!==undefined&&scope!==key;scope=key;const controller=new AbortController();current={controller,signal:controller.signal,cursor:switched?undefined:cursor};return current;},
 isCurrent(request){return request===current&&!request.signal.aborted;},dispose(){current?.controller.abort();}
};}
export function metricDisplay(metric){
 if(metric.value===null||metric.value===undefined||!Number.isFinite(metric.value))return '—';
 if(metric.unit==='ratio')return (metric.value*100).toFixed(2)+'%';
 if(metric.unit==='%')return metric.value.toFixed(2)+'%';
 return new Intl.NumberFormat('zh-CN',{maximumFractionDigits:metric.unit==='requests'?0:2}).format(metric.value)+(metric.unit==='ms'?' ms':metric.unit==='requests/s'?' /s':'');
}
export function chartSegments(points){const segments=[];let row=[];for(const p of points.slice(0,600)){if(p.value===null||!Number.isFinite(p.value)||!Number.isFinite(Date.parse(p.time))){if(row.length)segments.push(row);row=[];}else row.push(p);}if(row.length)segments.push(row);return segments;}
export function resetObservationScopeSearch(search,kind,page){
 const link=page&&readObservationLink(search,page);
 if(link?.invalid){
   const kept=new URLSearchParams();
   for(const [key,value] of new URLSearchParams(search))
     if(['range','end','all',...filtersByPage[page]].includes(key))kept.append(key,value);
   return '?'+kept.toString();
 }
 const state=link?.query??parseObservationSearch(search);delete state.cursor;state.page=1;delete state.destination;delete state.policy;delete state.decision;
 if(kind!=='environment'){delete state.api;delete state.app;}return serializeObservationSearch(state);
}
