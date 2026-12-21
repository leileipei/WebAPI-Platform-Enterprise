export function updateInvestigationSearch(current,patch,now=new Date()){return {...current,...patch,end:patch.end??current.end??now.toISOString(),cursor:undefined,page:1};}
// Browser Back/Forward can revisit any page without calling the pagination buttons.
export function createCursorTrail() {
  let identity;
  const predecessors = new Map();
  return {
    record(key, target, from) {
      if (identity !== key) {
        predecessors.clear();
        identity = key;
      }
      predecessors.set(target, from);
    },
    previous(key, current) {
      return key === identity ? predecessors.get(current) : undefined;
    },
    reset() {
      predecessors.clear();
      identity = undefined;
    }
  };
}
export function waterfallRows(spans){if(!spans.length)return [];const starts=spans.map(s=>Date.parse(s.start)),min=Math.min(...starts),end=Math.max(...spans.map((s,i)=>starts[i]+s.durationMs)),duration=Math.max(end-min,0.001),byId=new Map(spans.map(s=>[s.spanId,s]));return spans.map((span,i)=>{let parent=span.parentSpanId,depth=0;const seen=new Set([span.spanId]);while(parent&&byId.has(parent)&&!seen.has(parent)&&depth<32){seen.add(parent);depth++;parent=byId.get(parent).parentSpanId;}return {...span,left:(starts[i]-min)/duration*100,width:span.durationMs/duration*100,offsetMs:starts[i]-min,depth};});}
export function exportMetadata(headers){const rows=Number(headers.get('X-WebApi-Export-Rows')),truncated=headers.get('X-WebApi-Export-Truncated'),state=headers.get('X-WebApi-Source-State');if(!headers.has('X-WebApi-Export-Rows')||!Number.isSafeInteger(rows)||rows<0||!['true','false'].includes(truncated)||!['Available','NoData','Partial'].includes(state))throw new Error('导出响应缺少可靠的行数或覆盖信息，请重新查询。');return {rows,truncated:truncated==='true',state};}
export function observationErrorLabel(status){return [401,403,404,409].includes(status)?'范围或权限不可用':status===422?'查询条件无效':'采集源不可用';}
