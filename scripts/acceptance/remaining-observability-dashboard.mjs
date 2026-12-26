import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

const button=(page,name)=>page.getByRole('button',{name,exact:true});
const card=(page,title)=>page.locator('section.card').filter({has:page.getByRole('heading',{name:title,exact:true})});
const metricText=(v,unit)=>{
  if(!Number.isFinite(v))return '—';
  if(unit==='ratio')return (v*100).toFixed(2)+'%';
  return new Intl.NumberFormat('zh-CN',{maximumFractionDigits:unit==='requests'?0:2}).format(v)+
    (unit==='ms'?' ms':unit==='requests/s'?' /s':'');
};
const brief=u=>({path:u.pathname,projectId:u.searchParams.get('projectId'),environmentId:u.searchParams.get('environmentId'),
  start:u.searchParams.get('start'),end:u.searchParams.get('end'),groupBy:u.searchParams.get('groupBy'),sortBy:u.searchParams.get('sortBy')});
function summaries(set) {
  return Object.fromEntries(Object.entries(set).map(([k,r])=>[k,{...r.query,status:r.status,bodySha256:r.sha256}]));
}
export async function dashboard(h) {
  const {s,page,go,shot,record}=h, original=s.context.environmentId, completed=new Set();
  assert.equal(s.scope.environmentId,original);
  assert.match(s.project,/^webapi-enterprise-e2e-observability-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  const methods={
    'P02-C02':/\.ObservationMetricsTests\.(?:HistogramBucketsMergeBeforeQuantile|MissingNodeMakesPartialNotZero)(?:\(|$)/,
    'P02-C03':/\.ObservationMetricsTests\.AllRequiredTrendSeriesUseRealSamplesAndUnknownStaysNull(?:\(|$)/,
    'P02-C04':/\.ObservationMetricsTests\.(?:LatencyRankingUsesMergedLatencyRatherThanTrafficCount|SlowApiRankingCountsOnlyMeasuredGroupsBeforePaging)(?:\(|$)/,
    'P02-S02':/\.ObservationMetricsTests\.EnvironmentWithNoCollectionNodesCannotClaimCompleteCoverage(?:\(|$)/,
    'P02-S03':/\.ObservationMetricsTests\.SourceFailureReturns503(?:\(|$)/,
  };
  async function report(id,status,text,facts) {
    assert.ok(!completed.has(id));
    await record(id,status,text,{collectorProject:s.project,environmentId:original,
      ...(methods[id]?{supportingIntegration:h.checkNative('integration',methods[id])}:{}),...facts});
    completed.add(id);
  }
  async function attempt(ids,task) {
    try {await task();}
    catch(e){
      const safe={type:e.name,operation:e.message?.match(/^(?:locator|page|frame|apiRequestContext)\.[A-Za-z]+/)?.[0]||null,
        line:e.stack?.split('\n').find(l=>l.includes('remaining-observability-dashboard.mjs'))?.match(/:(\d+):\d+\)?$/)?.[1]};
      if(process.env.WEBAPI_ACCEPTANCE_DIAGNOSTICS==='1')console.error('dashboard',ids.join(','),JSON.stringify(safe));
      for(const id of ids)if(!completed.has(id))await report(id,'pending','本轮工作台补证未获得完整的 DOM 与对应真实 HTTP 读数。',safe);
    }
  }
  async function select(environment) {
    await go('/dashboard');
    await page.getByRole('heading',{name:'企业工作台',exact:true}).waitFor();
    const control=page.getByLabel('当前环境',{exact:true});
    await control.locator('option[value="'+environment+'"]').waitFor({state:'attached'});
    if(await control.inputValue()!==environment)await control.selectOption(environment);
  }
  async function captureOnce(environment){
    const matches={
      apis:u=>u.pathname==='/api/v1/projects/'+s.context.projectId+'/apis'&&u.searchParams.get('pageSize')==='1',
      metrics:u=>u.pathname==='/api/v1/observability/metrics'&&u.searchParams.get('environmentId')===environment&&u.searchParams.get('groupBy')==='Api',
      nodes:u=>u.pathname==='/api/v1/environments/'+environment+'/gateway-nodes',
      alerts:u=>u.pathname==='/api/v1/observability/alerts'&&u.searchParams.get('environmentId')===environment&&u.searchParams.get('status')==='Open',
      releases:u=>u.pathname==='/api/v1/environments/'+environment+'/releases',
    };
    await page.waitForLoadState('networkidle',{timeout:10000});
    const active=new Set();
    const begin=req=>{if(req.method()==='GET')active.add(req);};
    page.on('request',begin);
    try{
      const waits=Object.entries(matches).map(async([key,match])=>{
        const r=await page.waitForResponse(res=>active.has(res.request())&&match(new URL(res.url())),{timeout:22000});
        const payload=await r.body();
        return [key,{query:brief(new URL(r.url())),status:r.status(),body:JSON.parse(payload),sha256:createHash('sha256').update(payload).digest('hex')}];
      });
      const [result]=await Promise.all([Promise.all(waits),button(page,'刷新数据').click()]);
      await page.waitForFunction(()=>document.querySelector('.wb-layout')&&!document.querySelector('.wb-layout').innerText.includes('正在读取真实数据')&&
        !document.querySelector('.ob-source strong')?.innerText.startsWith('正在读取'));
      return Object.fromEntries(result);
    }finally{page.off('request',begin);}
  }
  async function capture(environment=original){
    try{return await captureOnce(environment);}
    catch(first){
      if(!/ResponseBody|body|request.*(?:cancel|abort)|Timeout/.test(String(first.message)))throw first;
      await delay(350);return captureOnce(environment);
    }
  }
  let live,metrics,groups;
  await attempt(['P02-C02','P02-C03','P02-C04'],async()=>{
    await select(original);live=await capture();metrics=live.metrics.body;
    for(let retry=0;retry<3&&!(metrics.data?.kpis??[]).some(k=>k.metric==='request_count'&&k.value>0);retry++){
      await s.request(0);await s.request(1);await delay(2000);live=await capture();metrics=live.metrics.body;
    }
    const kpis=metrics.data?.kpis??[], sourceReady=['Available','Partial'].includes(metrics.sourceState);
    const lookup=key=>kpis.find(x=>x.metric===key);
    const displayed=await page.locator('.wb-kpis section').evaluateAll(nodes=>Object.fromEntries(nodes.map(n=>[n.querySelector('span').innerText,n.querySelector('strong').innerText])));
    const expected={'API 总数':String(live.apis.body.total),'未确认告警':String(live.alerts.body.total),'网关节点':String(live.nodes.body.total)};
    const metricKeys=[['请求量 · 24h','request_count'],['成功率 · 24h','success_ratio'],['P95 延迟 · 24h','latency_p95_ms']];
    const raw={};
    for(const [label,key] of metricKeys){const k=lookup(key);expected[label]=metricText(k?.value,k?.unit);raw[key]={value:k?.value,unit:k?.unit,state:k?.state,sampleCount:k?.sampleCount};}
    const sampled=sourceReady&&metricKeys.every(([,key])=>Number.isFinite(lookup(key)?.value)&&(lookup(key)?.sampleCount??0)>0);
    const kpiMatch=Object.entries(expected).every(([key,v])=>displayed[key]===v);
    await report('P02-C02',!sampled?'pending':kpiMatch?'pass':'fail',!sampled?'六个 KPI 已与当次 HTTP 查询对应，指标源尚缺全套有效业务样本。':
      kpiMatch?'工作台六项 KPI 的展示与同次目录、告警、网关及真实 Prometheus 指标回执一致。':'工作台 KPI 至少一项与同次实际请求的值不一致。',
      {source:metrics.sourceState,http:summaries(live),expected,displayed,metrics:raw});
    const trend=page.locator('.wb-trend'), points=metrics.data?.trends?.request_rps??[], valid=points.slice(0,600).filter(x=>Number.isFinite(x.value)&&Number.isFinite(Date.parse(x.time)));
    const summary=trend.locator('details summary');await summary.click();
    const tableVisible=await trend.locator('details table').isVisible(), titles=await trend.locator('svg circle title').allTextContents();
    const table=await trend.locator('details tbody tr').evaluateAll(rows=>rows.map(r=>[r.cells[0].textContent,r.cells[1].textContent]));
    const dates=await page.evaluate(timestamps=>Object.fromEntries(timestamps.map(t=>[t,new Date(t).toLocaleString('zh-CN',{hour12:false})])),points.slice(0,600).map(x=>x.time));
    const count=lookup('request_count')?.sampleCount;
    const trendMatch=valid.length===titles.length&&valid.every((x,n)=>titles[n]===dates[x.time]+' · '+metricText(x.value,'requests/s')+' · 窗口样本 '+count)
      &&tableVisible&&table.length===Math.min(points.length,600)&&table.every(([time,v],n)=>time===dates[points[n].time]&&v===metricText(points[n].value,'requests/s'));
    await report('P02-C03',valid.length<2?'pending':trendMatch?'pass':'fail',valid.length<2?'同次真实时间窗可用趋势样本不足两个。':
      trendMatch?'实际 24 小时时间窗的每个非空点均有 SVG 标记，同源表与每个指标点的数值匹配。':'UI 趋势点或同源表与实际返回样本不一致。',
      {query:live.metrics.query,httpSha256:live.metrics.sha256,source:metrics.sourceState,inputPoints:points.length,validPoints:valid.length,
        svgPoints:titles.length,tableRows:table.length,tableVisible,first:valid[0]??null,last:valid.at(-1)??null,allValuesMatched:trendMatch});
    await summary.click();
    groups=(metrics.data?.groups??[]).filter(g=>g.values.some(k=>k.metric==='request_count'&&['Available','Partial'].includes(k.state)&&Number.isFinite(k.value)));
    const ranked=card(page,'Top API · 请求量'), rendered=await ranked.locator('tbody tr').evaluateAll(rows=>rows.map(r=>Array.from(r.cells,c=>c.innerText)));
    const expectedRows=groups.map(g=>[g.name,...['request_count','success_ratio','latency_p95_ms'].map(key=>{const k=g.values.find(x=>x.metric===key);
      return ['Available','Partial'].includes(k?.state)?metricText(k.value,k.unit):'—';})]);
    const rankingMatches=JSON.stringify(expectedRows)===JSON.stringify(rendered)&&groups.length<=5&&groups.every((g,n)=>!n||
      groups[n-1].values.find(k=>k.metric==='request_count').value>=g.values.find(k=>k.metric==='request_count').value);
    await report('P02-C04',!groups.length?'pending':rankingMatches?'pass':'fail',!groups.length?'真实采集范围未产生可排名 API 样本。':
      rankingMatches?'Top API 表的名称、顺序、请求量、成功率和 P95 与服务端按请求量排序的真实分组一致。':'Top API 表与同一工作台请求的排名或数值不符。',
      {query:live.metrics.query,httpSha256:live.metrics.sha256,returnedGroups:groups.map(g=>g.key),expectedRows,rendered});
    await shot('remaining-dashboard-metrics');
  });
  await attempt(['P02-A02'],async()=>{
    const visited={};
    for(const [key,heading,rx] of [['api','Top API · 请求量',/^\/observability\/apis\/[a-f\d-]{36}$/i],['metric',null,/^\/observability\/metrics$/],
      ['release','最近发布',/^\/releases\/[a-f\d-]{36}$/i],['alert','未确认告警',/^\/observability\/alerts\/[a-f\d-]{36}$/i]]) {
      await select(original);const current=await capture();
      const area=heading?card(page,heading):page.locator('main .page-head'), links=area.getByRole('link');
      const paths=await links.evaluateAll(a=>a.map(x=>new URL(x.href).pathname)), n=paths.findIndex(url=>rx.test(url));
      if(n>=0){await links.nth(n).click();await page.waitForURL(url=>rx.test(url.pathname));}
      const evidence=key==='api'?current.metrics.body.data?.groups?.length:key==='release'?current.releases.body.items.length:key==='alert'?current.alerts.body.items.length:1;
      visited[key]={availablePaths:paths,actualDestination:n>=0?new URL(page.url()).pathname:null,sourceRows:evidence,heading:n>=0?await page.locator('main h1').first().innerText().catch(()=>null):null};
    }
    const absent=Object.entries(visited).filter(([,v])=>!v.actualDestination);
    const failure=absent.some(([,v])=>v.sourceRows>0);
    await report('P02-A02',!absent.length?'pass':failure?'fail':'pending',!absent.length?'从工作台逐个点击后到达 API、监控、发布及告警目标页面。':
      failure?'工作台已展示数据，至少一个要求的详情缺少可操作链接。':'当前真实采集环境至少一类详情没有样本。',{visited});
  });
  await attempt(['P02-S02'],async()=>{
    // An owned empty environment is a reproducible NoData source. Record whether
    // it has a healthy collector or has no nodes, and retain the exact reason.
    const code='OBS-EMPTY-'+randomUUID().slice(0,8);
    const empty=await s.admin.request('/projects/'+s.context.projectId+'/environments',{method:'POST',body:{code,name:code,status:'Active',
      isProduction:false,sortOrder:99,releasePolicyId:null,basePath:'/'}});
    await page.reload();
    try {
      await select(empty.id);const result=await capture(empty.id), m=result.metrics.body;
      const hint=await page.locator('.ob-source strong').innerText();
      const values=await page.locator('.wb-kpis section').evaluateAll(nodes=>nodes.slice(1,4).map(n=>n.querySelector('strong').innerText));
      const blank=await page.locator('.wb-trend .ob-chart-empty').isVisible(), valid=(m.data?.trends?.request_rps??[]).filter(p=>Number.isFinite(p.value)).length;
      const noData=m.sourceState==='NoData', reachable=(await fetch(new URL('/-/ready',s.endpoints.prometheus),{signal:AbortSignal.timeout(5000)})).ok;
      const correct=noData&&reachable&&hint.includes('暂无')&&values.length===3&&values.every(v=>v==='—')&&blank&&valid===0;
      await report('P02-S02',noData?(correct?'pass':'fail'):'pending',correct?'真实空环境返回 NoData，工作台显示暂无指标、空白数值和空趋势；该环境尚无采集节点。':
        noData?'控制面返回 NoData 后，工作台没有完整呈现对应的空态。':'已记录空环境实际返回的源状态，尚未出现 NoData。',
        {emptyEnvironment:empty.id,sourceState:m.sourceState,coverageReason:m.coverage?.reason,coverageComplete:m.coverage?.complete,
          prometheusReady:reachable,nodeCount:result.nodes.body.total,realSamplePoints:valid,displayedValues:values,hint,blank,sha256:result.metrics.sha256});
      await shot('remaining-dashboard-empty');
    } finally {await select(original);}
  });
  await attempt(['P02-S03'],async()=>{
    const composeConfig=JSON.parse(s.compose('config','--format','json'));
    assert.equal(composeConfig.name,s.project);
    assert.ok(['localhost','127.0.0.1','[::1]'].includes(new URL(s.endpoints.prometheus).hostname));
    const container=s.compose('ps','-q','prometheus').trim();
    assert.ok(/^[a-f0-9]{12,64}$/.test(container));
    await select(original);const before=await capture();
    assert.ok(['Available','Partial','NoData'].includes(before.metrics.body.sourceState));
    let fault,offline,visible,detail,restored;
    try{
      s.compose('stop','prometheus');
      for(let n=0;n<3;n++){
        fault=await capture();if(fault.metrics.body.sourceState==='Unavailable'||fault.metrics.status>=500)break;
        await delay(800);
      }
      offline=await fetch(new URL('/-/ready',s.endpoints.prometheus),{signal:AbortSignal.timeout(1300)}).then(r=>!r.ok).catch(()=>true);
      visible=await page.locator('.ob-source strong').innerText();
      detail=await card(page,'Gateway 运行状态').locator('tbody tr').count();
      await shot('remaining-dashboard-source-down');
    } finally {
      s.compose('start','prometheus');
      for(let n=0;n<45;n++){
        restored=await fetch(new URL('/-/ready',s.endpoints.prometheus),{signal:AbortSignal.timeout(1000)}).then(r=>r.ok).catch(()=>false);
        if(restored)break;await delay(500);
      }
      assert.equal(s.compose('ps','-q','prometheus').trim(),container);assert.equal(restored,true);
    }
    const error=fault.metrics.body.sourceState==='Unavailable'||fault.metrics.status>=500;
    const others=['apis','nodes','releases','alerts'].every(key=>fault[key].status===200);
    const correct=error&&offline&&others&&detail>0&&/不可用|失败|异常/.test(visible);
    await report('P02-S03',correct?'pass':'fail',correct?'实际停止本轮 Prometheus 后仅指标显示错误，目录、节点、发布和告警仍有可读回执，原容器随后恢复。':
      '已停止并恢复本轮 Prometheus，工作台实测未同时满足错误提示和独立模块可用条件。',
      {before:before.metrics.body.sourceState,sourceStopped:offline,affectedState:fault.metrics.body.sourceState,http:summaries(fault),
        visible,unaffectedNodeRows:detail,restored,containerId:container.slice(0,12)});
  });
}
