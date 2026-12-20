import {observationIdPattern,policyDecisions,type ObservationSearch} from './query-state.mjs';
export function InvestigationFilters({kind,value,onChange,ip,setIp}:{kind:'logs'|'traces';value:ObservationSearch;onChange:(value:ObservationSearch)=>void;ip?:string;setIp?:(value:string)=>void}){
 const change=(key:keyof ObservationSearch,v:string)=>onChange({...value,[key]:v===''?undefined:['duration','maxDuration'].includes(key)?Number(v):v});return <div className="investigation-filters"><label>API<input aria-label="筛选 API" pattern={observationIdPattern} placeholder="API ID（可从监控详情进入）" value={value.api||''} onChange={e=>change('api',e.target.value)}/></label>
 <label>应用<input aria-label="筛选应用" pattern={observationIdPattern} placeholder="应用 ID" value={value.app||''} onChange={e=>change('app',e.target.value)}/></label><label>后端目标<input aria-label="筛选后端目标" pattern={observationIdPattern} placeholder="Destination ID" value={value.destination||''} onChange={e=>change('destination',e.target.value)}/></label>
 {kind==='logs'&&<label>HTTP 状态<input aria-label="筛选 HTTP 状态" pattern="([1-5][0-9]{2}|[1-5]xx|ClientAborted)" placeholder="如 503、5xx、ClientAborted" value={value.status||''} onChange={e=>change('status',e.target.value)}/></label>}
 <label>最小时延 ms<input aria-label="最小时延 ms" type="number" min="0" step="any" value={value.duration??''} onChange={e=>change('duration',e.target.value)}/></label>{kind==='logs'&&<><label>最大时延 ms<input aria-label="最大时延 ms" type="number" min="0" step="any" value={value.maxDuration??''} onChange={e=>change('maxDuration',e.target.value)}/></label><label>精确 IP<input aria-label="精确 IP" autoComplete="off" placeholder="仅本次查询使用" value={ip||''} onChange={e=>setIp?.(e.target.value)}/></label><label>关键词<input aria-label="日志关键词" maxLength={256} placeholder="匹配脱敏字段" value={value.keyword||''} onChange={e=>change('keyword',e.target.value)}/></label></>}
 <label>策略 ID<input aria-label="筛选策略" pattern={observationIdPattern} placeholder="源策略 ID" value={value.policy||''} onChange={e=>change('policy',e.target.value)}/></label>
 <label>策略决策
  <select value={value.decision||''} onChange={e=>change('decision',e.target.value)}>
   <option value="">全部</option>
   {value.decision&&!policyDecisions.includes(value.decision)&&<option disabled value={value.decision}>无效决策</option>}
   {policyDecisions.map(v=><option key={v}>{v}</option>)}
  </select>
 </label>
 <label className="trace-filter">W3C TraceId<input aria-label="筛选 TraceId" pattern="[0-9a-fA-F]{32}" maxLength={32} placeholder="32 位十六进制标识" value={value.trace||''} onChange={e=>change('trace',e.target.value)}/></label>{kind==='traces'&&<label>调用结果<select aria-label="调用结果" value={value.outcome||''} onChange={e=>change('outcome',e.target.value)}><option value="">全部结果</option><option value="Success">成功</option><option value="Error">错误</option></select></label>}</div>;
}
