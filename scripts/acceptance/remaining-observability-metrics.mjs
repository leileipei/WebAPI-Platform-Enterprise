import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {checkDenied} from './remaining-observability-permissions.mjs';
const keys=['request_count','request_rps','success_ratio','latency_p95_ms','error_5xx_ratio','unhealthy_destinations'];
function display(m){
  if(!Number.isFinite(m?.value))return '—';
  if(m.unit==='ratio'||m.unit==='%')return (m.value*(m.unit==='ratio'?100:1)).toFixed(2)+'%';
  return new Intl.NumberFormat('zh-CN',{maximumFractionDigits:m.unit==='requests'?0:2}).format(m.value)+({'ms':' ms','requests/s':' /s'}[m.unit]||'');
}
export async function metrics(h) {
  const {s,page,go,observe,shot,mark}=h,{apiId,environmentId,projectId,applicationId,clusterId}=s.context;
  const api='apis/'+apiId+'/metrics',detail='/observability/apis/'+apiId,overview='/observability/metrics';
  const group=page.getByLabel('指标分组',{exact:true}),rank=page.locator('section.card').filter({has:page.getByRole('heading',{name:'调用排行榜',exact:true})});
  async function settled(){await page.waitForFunction(()=>{const el=document.querySelector('.ob-source strong');return el && !/正在读取|选择项目/.test(el.textContent);});}
  async function values(body){
    await settled();const observed=await page.locator('.ob-kpi-grid strong').allTextContents();
    const expected=keys.map(k=>display(body.data?.kpis.find(m=>m.metric===k)));
    const secondary=await page.locator('.ob-secondary>div').allTextContents();
    const names=await page.locator('main').count()?await page.locator('main').innerText():await page.locator('.app-shell').innerText();
    const rateLimited=body.data?.kpis.some(m=>/^(rate_limited|rate_limit_exceeded|throttled)_count$/.test(m.metric))&&/被限流请求|限流拒绝请求|RateLimited/.test(names);
    return {observed,expected,secondary,rateLimited,match:observed.length===6&&observed.every((v,i)=>v===expected[i]),numericValues:expected.filter(v=>v!=='—').length,source:body.sourceState};
  }
  async function chart(b){
    await settled();const points=b.data?.trends?.request_rps||[],valid=points.filter(p=>Number.isFinite(p.value));
    const card=page.locator('section.ob-trend').first();
    const svgDots=await card.locator('svg circle').count(),tableRows=await card.locator('tbody tr').count();
    return {validPoints:valid.length,svgDots,tableRows,source:b.sourceState,match:svgDots===valid.length&&tableRows===Math.min(points.length,600)&&valid.length>=2};
  }
  async function chosenTrends(endpoint, initial, metrics){
    const choices=page.getByLabel('趋势指标',{exact:true}), rendered=[];
    let body=initial;
    for(const metric of metrics) {
      if(await choices.inputValue()!==metric)({body}=await observe(endpoint,()=>choices.selectOption(metric)));
      await settled();const source=body.data?.trends?.[metric]||[],card=page.locator('.ob-trend').nth(1);
      const valid=source.filter(p=>Number.isFinite(p.value)).length,dots=await card.locator('svg circle').count(),tabular=await card.locator('tbody tr').count();
      rendered.push({metric,valid,dots,tabular,match:valid>0&&dots===valid&&tabular===Math.min(source.length,600)});
    }
    return rendered;
  }
  const {body:base}=await observe('metrics',()=>go(overview));
  const kpi=await values(base),trend=await chart(base);
  mark('P28-C02',kpi.match&&kpi.numericValues>=1,'逐一比对六张 KPI 卡显示值与同一次指标响应。',kpi);
  const series=await chosenTrends('metrics',base,['latency_p95_ms','latency_p50_ms','latency_p99_ms','error_4xx_ratio','error_5xx_ratio']);
  mark('P28-C03',trend.match&&series.every(v=>v.match),'核对吞吐、4xx、5xx、P50、P95 和 P99 的时间序列、图点与同源行数。',{requestTrend:trend,series});
  const rows=base.data.groups,rankText=await rank.locator('tbody tr').allTextContents();
  const found=rows.find(r=>r.key===apiId);
  const ordered=rows.map(r=>r.values.find(v=>v.metric==='request_count')?.value).filter(Number.isFinite);
  const topMatches=!!found&&rankText.length===rows.length&&rows.every((r,i)=>rankText[i]?.includes(r.name))&&ordered.every((v,i)=>!i||ordered[i-1]>=v);
  const sort=page.getByLabel('指标排序',{exact:true});const slow=await observe('metrics',()=>sort.selectOption('latency_p95_ms'));await settled();
  const slowMs=slow.body.data.groups.map(g=>g.values.find(m=>m.metric==='latency_p95_ms')?.value).filter(Number.isFinite);
  const byApp=await observe('metrics',()=>group.selectOption('Application'));await settled();
  const apps=byApp.body.data.groups.map(g=>g.key);
  mark('P28-C04',topMatches&&slowMs.length>0&&slowMs.every((v,i)=>!i||slowMs[i-1]>=v)&&apps.includes(applicationId),'核对请求量 Top API、按 P95 排序的慢 API 和 Top 应用的实际排行。',{apiId,rows:rows.map(r=>({key:r.key,name:r.name})),ordered,tableRows:rankText.length,slowMs,apps});
  await observe('metrics',()=>group.selectOption('Api'));await observe('metrics',()=>sort.selectOption('request_count'));await settled();
  const nodes=base.data.nodeHealth,cluster=await s.admin.request('/clusters/'+clusterId),health=await page.locator('.ob-nodes table tbody tr').allTextContents();
  const nodeMatches=nodes.length===2&&nodes.every(n=>n.environmentId===environmentId&&health.some(r=>r.includes(n.nodeName)));
  const clusterShown=nodes.some(n=>n.destinations.some(d=>d.clusterId===clusterId))&&health.some(r=>r.includes(cluster.name));
  mark('P28-C05',nodeMatches&&clusterShown,clusterShown?'核对两台网关与集群的健康显示。':'已核对两台网关及后端健康计数。页面未按实际集群名称列出健康状态。',{nodeNames:nodes.map(n=>n.nodeName),nodeHealth:nodes.map(n=>n.health),clusterName:cluster.name,clusterIds:nodes.flatMap(n=>n.destinations.map(d=>d.clusterId)),rowTexts:health});
  await shot('metrics-overview');
  const ranges=[];
  for(const [label,hours] of [['近 6 小时',6],['近 24 小时',24],['近 7 天',168],['近 1 小时',1]]){
    const {query}=await observe('metrics',()=>page.getByRole('button',{name:label,exact:true}).click());
    ranges.push({label,hours,receivedHours:(Date.parse(query.end)-Date.parse(query.start))/3600000,selected:await page.getByRole('button',{name:label,exact:true}).getAttribute('aria-pressed')});
  }
  mark('P28-C01',ranges.every(r=>r.receivedHours===r.hours&&r.selected==='true'),'实际切换四种窗口并核对发给指标服务的起止时间。',{ranges});
  const selector=page.getByLabel('监控数据范围',{exact:true}),scopes=[];
  for(const mode of ['all','environment']){
    const {query}=await observe('metrics',()=>selector.selectOption(mode));scopes.push({mode,all:query.allAccessibleEnvironments,environment:query.environmentId??null,project:query.projectId});
  }
  mark('P28-A01',scopes[0].all==='true'&&!scopes[0].environment&&scopes[1].environment===environmentId&&scopes.every(e=>e.project===projectId),'从当前环境切换到全部可访问环境，再切回并核验真实请求范围。',{scopes});
  await settled();const apiLink=rank.locator('a[href*="/observability/apis/'+apiId+'"]').first();
  const routeApi=await apiLink.getAttribute('href');
  const {body:filtered}=await observe(api,()=>apiLink.click());
  const detailKpi=await values(filtered),detailTrend=await chart(filtered);
  mark('P29-C01',detailKpi.match&&detailKpi.numericValues>=1&&detailKpi.rateLimited,detailKpi.rateLimited?'已将 API KPI 与源值核对。':'已核对 API 的请求与延迟指标。详情缺少原型所列的 RateLimited 请求指标。',{apiId,...detailKpi});
  const apiSeries=await chosenTrends(api,filtered,['latency_p95_ms','error_4xx_ratio','error_5xx_ratio']);
  mark('P29-C03',detailTrend.match&&apiSeries.every(v=>v.match),'核对所选 API 的吞吐、延迟及错误趋势，比较图点与同源数据行数。',{apiId,requestTrend:detailTrend,apiSeries});
  const groups=[];
  for(const key of ['Application','Status','Destination']){
    const {query,body}=await observe(api,()=>group.selectOption(key));await settled();
    const names=body.data.groups.map(g=>g.name),render=await rank.locator('tbody tr').allTextContents();
    const logLink=await rank.getByRole('link',{name:'访问日志',exact:true}).first().getAttribute('href',{timeout:1800}).catch(()=>null);
    groups.push({key,queryGroup:query.groupBy,groups:names,visibleRows:render.length,matching:names.length>0&&names.every((n,i)=>render[i]?.includes(n)),logFilters:logLink?Object.fromEntries(new URL(logLink,'http://localhost').searchParams):null});
  }
  mark('P29-C02',groups.every(g=>g.queryGroup===g.key&&g.matching),'切换应用、HTTP 状态与后端目标三种分组，将可见行与相同 API 的实际请求对照。',{apiId,groups});
  await shot('metrics-api-groups');
  const logDestination=await h.observeFault('logs',()=>page.getByRole('link',{name:'查看访问日志 →',exact:true}).click());
  const logApi=await page.getByLabel('筛选 API',{exact:true}).inputValue();
  mark('P29-A01',logApi===apiId&&groups.filter(g=>g.key!=='Status').every(g=>g.logFilters?.api===apiId),'进入日志页，并核对应用和后端排行中的日志链接均带回当前 API。',{apiId,logApi,logHttp:logDestination.http,groups:groups.map(g=>({key:g.key,api:g.logFilters?.api}))});
  await observe(api,()=>go(detail));await settled();
  await h.observeFault('traces',()=>page.getByRole('link',{name:'查找调用链 →',exact:true}).click());
  const traceApi=await page.getByLabel('筛选 API',{exact:true}).inputValue();
  mark('P29-A02',traceApi===apiId,'进入调用链查询并读取实际选中的 API 条件。',{apiId,traceApi});
  await observe(api,()=>go(detail));await settled();await page.getByRole('link',{name:'创建告警规则',exact:true}).click();
  const ruleUrl=new URL(page.url());const editor=page.getByLabel(/规则名称/);await editor.waitFor();
  mark('P29-A03',ruleUrl.pathname==='/observability/alert-rules'&&ruleUrl.searchParams.get('api')===apiId&&await editor.isVisible(),'从 API 详情直接打开带当前 API 的新建告警规则表单。',{apiId,path:ruleUrl.pathname,queryApi:ruleUrl.searchParams.get('api')});
  await observe('metrics',()=>go(overview));
  await observe('metrics',()=>group.selectOption('Application'));await settled();
  const app=rank.locator('a[href="/applications/'+applicationId+'"]');await app.click();
  const pathAfter=new URL(page.url()).pathname;
  mark('P28-A02',new URL(routeApi,'http://localhost').pathname===detail&&pathAfter==='/applications/'+applicationId,'从实际排行分别打开 API 监控详情和应用详情。',{apiPath:detail,applicationPath:pathAfter});
  const empty=await s.admin.request('/projects/'+projectId+'/environments',{method:'POST',body:{code:'EMPTY_'+randomUUID().slice(0,8),name:'观测空环境',isProduction:false}});
  // The shell fetches its allowed environment list again on a full navigation.
  for(const [id,route,ep] of [['P28-S02',overview,'metrics'],['P29-S01',detail,api]]){
    await go(route);const env=page.getByLabel('当前环境',{exact:true});
    await env.locator('option[value="'+empty.id+'"]').waitFor({state:'attached'});await env.selectOption(empty.id);
    const [r]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname==='/api/v1/observability/'+ep&&new URL(r.url()).searchParams.get('environmentId')===empty.id&&r.status()===200),go(route)]);
    const body=await r.json();await settled();
    const banner=await page.locator('.ob-source strong').first().innerText(),cells=await page.locator('.ob-kpi-grid strong').allTextContents();
    mark(id,body.sourceState==='NoData'&&banner.includes('暂无指标数据')&&cells.every(x=>x==='—'),'在实际无采集节点的独占空环境打开页面，核对源状态、空值和提示。',{reason:body.coverage.reason,source:body.sourceState,banner,cells,environmentId:empty.id});
    await env.selectOption(environmentId);
  }
  const paths={'metrics.read':'/observability/metrics?'+new URLSearchParams(s.range()),'metrics.read:api':'/observability/'+api+'?'+new URLSearchParams(s.range())};
  const denied=await checkDenied(s,paths);
  for(const [id,key,positive] of [['P28-P01','metrics.read',base],['P29-P01','metrics.read:api',filtered]])
    mark(id,[403,404].includes(denied[key].status)&&!!positive.data,'在同一范围分别执行获准和缺少 metrics.read 的账户读取。',{authorized:200,restricted:denied[key]});
  const compose=JSON.parse(s.compose('config','--format','json'));assert.equal(compose.name,s.project);
  const instance=s.compose('ps','-q','prometheus').trim();assert.ok(instance);
  try{
    s.compose('stop','prometheus');
    const fault=await h.observeFault('metrics',()=>go(overview));await settled();
    const message=await page.locator('.ob-source strong').first().innerText(),cells=await page.locator('.ob-kpi-grid strong').allTextContents();
    mark('P28-S01',fault.unavailable&&message.includes('不可用')&&cells.every(x=>x==='—'),'暂停本次 Prometheus 并核对指标源失败提示和 KPI 清空。',{message,...fault,cells});
    await shot('metrics-source-unavailable');
  } finally {
    s.compose('start','prometheus');assert.equal(s.compose('ps','-q','prometheus').trim(),instance);
    await waitReady(s.endpoints.prometheus+'/-/ready');
  }
}
export async function waitReady(url){
  for(let i=0;i<90;i++){try{if((await fetch(url,{signal:AbortSignal.timeout(2000)})).ok)return;}catch{}await new Promise(ok=>setTimeout(ok,1000));}
  throw Error('Isolated collection source did not recover');
}
