import {test} from 'node:test';import assert from 'node:assert/strict';
import {parseObservationSearch,serializeObservationSearch,observationRange,createObservationGate,metricDisplay,chartSegments} from '../src/observability/query-state.mjs';
test('validated URL keeps allowed filters and never contains raw IP',()=>{
 assert.equal(parseObservationSearch('?range=24h').range,'24h');assert.equal(parseObservationSearch('?range=30d&group=Invalid&api=bad&status=script').range,'1h');
 const api='caec1d01-a1cc-44ef-b495-19b8a6f5a9ba';const s=serializeObservationSearch({range:'7d',api,group:'Application',ip:'10.0.0.1',cursor:'signed'});
 assert.ok(!s.includes('10.0.0.1'));assert.equal(parseObservationSearch(s).api,api);assert.equal(parseObservationSearch('?ip=10.0.0.1').ip,undefined);
});
test('metric sort and trend URL accepts only defined metrics and preserves navigation',()=>{
 const q=parseObservationSearch('?sort=latency_p95_ms&trend=latency_p99_ms');assert.equal(q.sort,'latency_p95_ms');assert.equal(q.trend,'latency_p99_ms');
 assert.equal(parseObservationSearch('?sort=raw_sql&trend=latency_p0_ms').sort,'request_count');
 assert.equal(parseObservationSearch(serializeObservationSearch({...q,range:'6h',group:'Api'})).trend,'latency_p99_ms');
});
test('scope switch aborts old requests, clears cursor and rejects a late response',()=>{
 const gate=createObservationGate(),first=gate.begin('env-a','first');assert.equal(first.cursor,'first');const second=gate.begin('env-b','foreign-cursor');
 assert.ok(first.signal.aborted);assert.equal(second.cursor,undefined);assert.equal(gate.isCurrent(first),false);assert.equal(gate.isCurrent(second),true);gate.dispose();assert.ok(second.signal.aborted);
});
test('fixed UTC cutoff survives query roundtrip; new duration resets cursor',()=>{
 const end='2026-10-04T04:00:00.000Z',s=parseObservationSearch(serializeObservationSearch({range:'6h',end,page:2,group:'Api'}));
 assert.deepEqual(observationRange(s),{start:'2026-10-03T22:00:00.000Z',end});assert.equal(s.page,2);
 assert.equal(parseObservationSearch('?range=7d&page=-1&end=bad').page,1);
});
test('query updates and Back emit search without changing accepted pathname or guards',async()=>{
 const {bindNavigation,navigate}=await import('../src/navigation.mjs');const target=new EventTarget();target.Event=Event;target.location=new URL('http://qa/observability/metrics');
 target.history={state:null,replaceState(s,_t,url){this.state=s;target.location=new URL(url,target.location);},pushState(s,_t,url){this.state=s;target.location=new URL(url,target.location);}};
 let path,search;const dispose=bindNavigation(target,(p,s)=>{path=p;search=s;});navigate('/observability/metrics?range=24h',false,target);assert.equal(path,'/observability/metrics');assert.equal(search,'?range=24h');
 target.addEventListener('app-navigation',e=>e.preventDefault());navigate('/observability/metrics?range=7d',false,target);assert.equal(search,'?range=24h');dispose();
});
test('unknown values stay blank while known zero keeps its unit',()=>{
 assert.equal(metricDisplay({value:null,unit:'%',state:'Partial'}),'—');assert.equal(metricDisplay({value:0,unit:'%',state:'Available'}),'0.00%');
 assert.equal(metricDisplay({value:0.995,unit:'ratio',state:'Available'}),'99.50%');
});
test('chart leaves a gap across missing samples and caps source rows at 600',()=>{
 const p=[{time:'2026-10-04T00:00:00Z',value:2},{time:'2026-10-04T00:01:00Z',value:null},{time:'2026-10-04T00:02:00Z',value:5}];
 const s=chartSegments(p);assert.equal(s.length,2);assert.equal(s[0].length,1);assert.equal(s[1].length,1);
 assert.ok(chartSegments(Array.from({length:800},(_,i)=>({time:new Date(i*1000).toISOString(),value:i}))).flat().length<=600);
});
test('scope switch removes URL cursor and resets page while preserving time cutoff',async()=>{
 const {resetObservationScopeSearch}=await import('../src/observability/query-state.mjs');
 const result=parseObservationSearch(resetObservationScopeSearch('?range=24h&cursor=old&page=4&end=2026-10-04T04:00:00Z&destination=caec1d01-a1cc-44ef-b495-19b8a6f5a9ba','environment'));
 assert.equal(result.cursor,undefined);assert.equal(result.page,1);assert.equal(result.destination,undefined);assert.equal(result.range,'24h');assert.equal(result.end,'2026-10-04T04:00:00.000Z');
});
test('changing scope cannot turn a broken bookmark into an unfiltered query',async()=>{
 const {resetObservationScopeSearch}=await import('../src/observability/query-state.mjs');
 for(const [kind,search] of [['logs','status=50x'],['traces','trace=1234'],['metrics','app=bad']]){
   const result=resetObservationScopeSearch('?'+search+'&ip=10.0.0.1','environment',kind);
   assert.ok(result.includes(search));
   assert.ok(!result.includes('10.0.0.1'));
 }
});
test('only nonzero W3C trace identifiers and finite, nonnegative decimal durations are accepted',()=>{
 assert.equal(parseObservationSearch('?trace='+'0'.repeat(32)).trace,undefined);
 assert.equal(parseObservationSearch('?trace='+'F'.repeat(32)).trace,'F'.repeat(32));
 for (const value of ['-1','NaN','Infinity','%20','0x20'])
   assert.equal(parseObservationSearch('?duration='+value).duration,undefined);
 assert.equal(parseObservationSearch('?duration=0').duration,0);
 assert.equal(parseObservationSearch('?duration=1.5').duration,1.5);
});
test('an explicitly empty resource ID remains blocked and duplicate all cannot select every environment',async()=>{
 const {readObservationLink}=await import('../src/observability/query-state.mjs');
 for(const page of ['metrics','logs','traces']){
   assert.equal(readObservationLink('',page).invalid,false);
   assert.equal(readObservationLink('?api=',page).invalid,true);
   const link=readObservationLink('?all=true&all=false',page);
   assert.ok(link.invalid&&link.resetRequired);
   assert.ok(!link.query.all);
 }
});
test('all fifteen gateway policy decisions survive URL parsing and serialization', () => {
 const decisions=['Allowed','Exceeded','StoreRejected','Bypass','HalfOpenProbe','OpenRejected','CacheSkipped',
   'Rejected','Preflight','Applied','Hit','Miss','Stored','Retried','Exhausted'];
 for (const decision of decisions) {
   const query=parseObservationSearch('?decision='+decision);
   assert.equal(query.decision,decision);
   assert.equal(new URLSearchParams(serializeObservationSearch(query)).get('decision'),decision);
 }
});
test('ranking links normalize unsupported combinations without losing the trend',()=>{
 for(const metric of ['latency_p50_ms','latency_p95_ms','latency_p99_ms']){
  const q=parseObservationSearch('?group=Status&sort='+metric+'&trend='+metric);
  assert.equal(q.sort,'request_count');
  assert.equal(q.trend,metric);
  assert.equal(parseObservationSearch('?group=Application&sort='+metric).sort,metric);
 }
 for(const metric of ['circuit_rejected_count','rate_limit_store_unavailable_count']){
  const q=parseObservationSearch('?sort='+metric+'&trend='+metric);
  assert.equal(q.sort,'request_count');
  assert.equal(q.trend,metric);
 }
});
test('ranking page is a bounded decimal integer',()=>{
 for(const bad of ['1.5','0','-4','2e2','0x10','foo','Infinity','1000001','2&page=3'])
  assert.equal(parseObservationSearch('?page='+bad).page,1,bad);
 for(const valid of [1,2,1000000])assert.equal(parseObservationSearch('?page='+valid).page,valid);
});

test('observation cutoffs reject invalid calendar dates, ambiguous time zones and numeric shortcuts', async () => {
 const {readObservationLink}=await import('../src/observability/query-state.mjs');
 for(const end of ['2026-02-30T12:00:00Z','0','2025-02-29T12:00:00Z','2100-02-29T00:00:00Z',
   '2026-04-31T00:00:00Z','2026-12-31T24:00:00Z','2026-01-01T00:00:00+14:01',
   '2026-01-01T00:00:00+01:60','2026-01-01T12:00:00','2026-01-01','',
   '0000-01-01T00:00:00Z','9999-12-31T23:59:59-01:00']){
   for(const page of ['metrics','logs','traces']){
     const link=readObservationLink(new URLSearchParams({end}),page);
     assert.ok(link.invalid&&link.resetRequired,page+' end='+end);
     assert.equal(link.query.end,undefined);
   }
 }
});

test('valid leap days and explicit offsets preserve the UTC instant on every observation page', async () => {
 const {readObservationLink}=await import('../src/observability/query-state.mjs');
 for(const [end,utc] of [
   ['2000-02-29T00:30:00+08:00','2000-02-28T16:30:00.000Z'],
   ['2024-02-29T23:59:59.1234567-01:30','2024-03-01T01:29:59.123Z'],
   ['2026-02-28T12:00:00.5Z','2026-02-28T12:00:00.500Z'],
   ['2026-01-01T01:00:00+14:00','2025-12-31T11:00:00.000Z']
 ]){
   for(const page of ['metrics','logs','traces']){
     const link=readObservationLink(new URLSearchParams({end}),page);
     assert.equal(link.invalid,false);
     assert.equal(link.query.end,utc);
     assert.equal(parseObservationSearch(serializeObservationSearch(link.query)).end,utc);
   }
 }
});
