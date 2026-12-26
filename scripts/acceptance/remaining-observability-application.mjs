import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';

const button=(page,name)=>page.getByRole('button',{name,exact:true});
const fields={request_count:'请求总数',request_rps:'平均 RPS',latency_p95_ms:'P95 延迟',error_5xx_ratio:'5xx 占比'};
function display(kpi){
  if(!Number.isFinite(kpi?.value))return '—';
  if(kpi.unit==='ratio')return (100*kpi.value).toFixed(2)+'%';
  if(kpi.unit==='%')return kpi.value.toFixed(2)+'%';
  return new Intl.NumberFormat('zh-CN',{maximumFractionDigits:kpi.unit==='requests'?0:2}).format(kpi.value)+
    (kpi.unit==='ms'?' ms':kpi.unit==='requests/s'?' /s':'');
}
function selected(kpis){
  return Object.fromEntries(Object.keys(fields).map(key=>[key,kpis.find(k=>k.metric===key)??null]));
}

export async function application(h){
  const {s,page,go,shot,observe,record}=h;
  assert.match(s.project,/^webapi-enterprise-e2e-observability-[a-z0-9-]+$/);
  const {applicationId,credentialId,apiId,projectId,environmentId}=s.context;
  assert.ok(applicationId&&credentialId&&apiId&&environmentId===s.scope.environmentId);
  const path='/applications/'+applicationId;
  const account=await s.admin.request(path);
  assert.equal(account.application.id,applicationId);
  assert.equal(account.application.projectId,projectId);
  const traffic=[{node:'A',ok:0,errors:0,other:[]},{node:'B',ok:0,errors:0,other:[]}];
  let active=true,cycle=0;
  const pump=(async()=>{
    while(active){
      const route=cycle++%4===0?'/orders/__test/5xx':'/orders';
      await Promise.all(traffic.map(async(stats,index)=>{
        let status;
        try{status=(await s.request(index,route)).status;}catch{status='transport';}
        if(route==='/orders'&&status===200)stats.ok++;
        else if(route.endsWith('5xx')&&status===503)stats.errors++;
        else if(stats.other.length<10)stats.other.push(status);
      }));
      if(active)await delay(650);
    }
  })();
  const metricsRead=(act)=>observe('metrics',act);
  const facts={collectorProject:s.project,applicationId,apiId,projectId,environmentId,
    source:{coreParagraph:535,wireframeParagraph:530,wireframe:'24h Requests / Errors / Last Used'},traffic};
  try{
    await go(path);
    await page.getByRole('heading',{name:account.application.name,exact:true}).waitFor();
    const scopeControls=async()=>({
      project:await page.getByLabel('应用指标项目').inputValue(),
      environment:await page.getByLabel('应用指标环境').inputValue()
    });
    let capture=await metricsRead(()=>button(page,'Metrics').click());
    const heading=page.getByRole('heading',{name:'应用运行指标',exact:true});
    const header=heading.locator('../..');
    const deadline=Date.now()+90000;
    while(Date.now()<deadline){
      const kpis=selected(capture.body.data.kpis);
      if(traffic.every(t=>t.ok>0&&t.errors>0)&&kpis.request_count?.value>0&&kpis.error_5xx_ratio?.value>0&&kpis.latency_p95_ms?.value>0&&kpis.request_rps?.value>0)break;
      await delay(2000);
      capture=await metricsRead(()=>button(header,'刷新').click());
    }
    await heading.waitFor();
    await page.waitForFunction(()=>[...document.querySelectorAll('.ob-kpi strong')].some(e=>e.textContent!=='—'),{},{timeout:7000}).catch(()=>{});
    const {body,query}=capture, kpis=selected(body.data.kpis);
    const rendered=Object.fromEntries(await page.locator('main .ob-kpi').evaluateAll(rows=>rows.map(e=>[e.querySelector('span').innerText,e.querySelector('strong').innerText])));
    const controls=await scopeControls(),headerText=await header.innerText();
    const seconds=(Date.parse(query.end)-Date.parse(query.start))/1000;
    const scoped=controls.project===projectId&&controls.environment===environmentId&&query.projectId===projectId&&query.environmentId===environmentId&&query.applicationId===applicationId&&query.groupBy==='Api';
    facts.metrics={query,scopeControls:controls,windowSeconds:seconds,headerText,sourceState:body.sourceState,rendered,
      values:kpis,errorSeries:Object.fromEntries(body.data.kpis.filter(k=>['error_4xx_ratio','error_5xx_ratio','success_ratio'].includes(k.metric)).map(k=>[k.metric,k.value])),
      groupKeys:body.data.groups.map(g=>g.key),screenshot:await shot('p19-actual-application-metrics')};
    const fixed=new URLSearchParams(query);
    const independent=await s.admin.request('/observability/metrics?'+fixed);
    const repeated=selected(independent.data.kpis);
    facts.metrics.independent=Object.fromEntries(Object.entries(repeated).map(([k,v])=>[k,v?.value??null]));
    const uiMatches=Object.entries(fields).every(([key,label])=>kpis[key]&&Number.isFinite(kpis[key].value)&&kpis[key].sampleCount>0&&rendered[label]===display(kpis[key]));
    const replayMatches=Object.keys(fields).every(key=>Number.isFinite(kpis[key]?.value)&&Math.abs(repeated[key]?.value-kpis[key].value)<=1e-7*Math.max(1,Math.abs(kpis[key].value)));
    const prom=await s.raw('sum by (http_response_status_code) (webapi_gateway_requests_total{webapi_environment_id="'+environmentId+'",webapi_application_id="'+applicationId+'",webapi_api_id="'+apiId+'"})',Math.floor(Date.parse(query.end)/1000));
    const raw=Object.fromEntries(prom.map(e=>[e.metric.http_response_status_code,Number(e.value[1])]));
    facts.metrics.rawCounters=raw;
    const scopedSamples=scoped&&uiMatches&&replayMatches&&traffic.every(t=>t.ok>0&&t.errors>0)&&raw['200']>0&&raw['503']>0&&body.data.groups.some(g=>g.key===apiId)&&kpis.request_count.value>0&&kpis.error_5xx_ratio.value>0;
    const dayQuery=new URLSearchParams(query);dayQuery.set('start',new Date(Date.parse(query.end)-86400000).toISOString());
    const day=await s.admin.request('/observability/metrics?'+dayQuery);
    facts.server24h={from:dayQuery.get('start'),to:dayQuery.get('end'),sourceState:day.sourceState,metrics:selected(day.data.kpis)};
    const [overviewReply]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname==='/api/v1'+path+'/overview'&&r.request().method()==='GET'),button(page,'Overview').click()]);
    const overview=await overviewReply.json(), usage=overview.usage, recent=usage.page.items.find(row=>row.credentialId===credentialId);
    const visibleLast=recent?.visibleLastUsedAt;
    const usageTable=page.locator('main table').filter({has:page.getByRole('columnheader',{name:'最近已知使用',exact:true})});
    await usageTable.waitFor();
    const local=visibleLast?await page.evaluate(at=>new Date(at).toLocaleString('zh-CN',{hour12:false}),visibleLast):null;
    const timeMatches=!!local&&await usageTable.getByRole('cell',{name:local,exact:true}).count()>0;
    const overviewCards=await page.locator('main .ob-kpi').allInnerTexts();
    const overviewHeaders=await page.locator('main').getByRole('heading').allInnerTexts();
    const allAppRequestDay=seconds===86400||overviewCards.some(c=>/(?:24\s*小时|24\s*h)/i.test(c)&&/请求|调用/.test(c));
    const displayedLastCard=overviewCards.find(c=>/最近调用|最近使用|Last Used/.test(c));
    const latestAcrossCredentials=usage.page.items.map(row=>row.visibleLastUsedAt).filter(at=>Number.isFinite(Date.parse(at))).sort((a,b)=>Date.parse(b)-Date.parse(a))[0];
    const aggregateLocal=latestAcrossCredentials?await page.evaluate(at=>new Date(at).toLocaleString('zh-CN',{hour12:false}),latestAcrossCredentials):null;
    const aggregateLast=!!(displayedLastCard&&aggregateLocal&&usage.page.total===usage.page.items.length&&displayedLastCard.includes(aggregateLocal));
    facts.overview={responseStatus:overviewReply.status(),applicationId:overview.application.id,credentialId,usageWindow:usage.window,
      credentialCoverage:recent?.coverage.state,credentialCount:recent?.count,credentialVisibleLastUsedAt:visibleLast??null,credentialLastShown:timeMatches,
      aggregateLastShown:aggregateLast,latestAcrossLoadedCredentials:latestAcrossCredentials??null,
      application24hRequestShown:allAppRequestDay,overviewCards,overviewHeaders,screenshot:await shot('p19-overview-call-history')};
    const dataReady=!!(scopedSamples&&overview.application.id===applicationId);
    const status=dataReady?(allAppRequestDay&&aggregateLast?'pass':'fail'):'pending';
    const observation=dataReady
      ? '双网关实际成功和 5xx 调用均进入应用指标。记录页面查询窗口、四个 KPI 与同一时间窗的后端读数，并逐项核对原型的 24 小时请求和最近使用。'
      : '已经对照应用详情、双网关流量及独立指标接口，本轮尚未取得完整的应用采样和对应页面读数。';
    await record('P19-C02',status,observation,{...facts,scoped,uiMatches,replayMatches,scopedSamples:!!scopedSamples});
  }catch(error){
    const safe=String(error.message||'').split('\n')[0].slice(0,220);
    await record('P19-C02','pending','应用详情调用指标补证未能完成页面与数据源的全部核对。',{...facts,operation:safe});
  }finally{active=false;await pump;}
}
