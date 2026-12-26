import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

const keys=['request_rps','success_ratio','latency_p95_ms','error_5xx_count','error_5xx_ratio'];
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const span=range=>Date.parse(range?.end)-Date.parse(range?.start);
const guid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function formatted(k){
  if(!Number.isFinite(k?.value))return '—';
  if(k.unit==='ratio')return (100*k.value).toFixed(2)+'%';
  return new Intl.NumberFormat('zh-CN',{maximumFractionDigits:k.unit==='requests'?0:2}).format(k.value)+
    ({'requests/s':' /s',ms:' ms'}[k.unit]??'');
}
function envelope(value){
  return {sourceState:value?.sourceState,range:value?.range,coverage:value?.coverage,observedAt:value?.observedAt,
    kpis:(value?.data?.kpis??[]).filter(k=>keys.includes(k.metric)).map(k=>({metric:k.metric,value:k.value,unit:k.unit,sampleCount:k.sampleCount,state:k.state}))};
}
function issue(e){
  return {type:e.name,status:e.status??null,line:e.stack?.match(/remaining-observability-api-overview\.mjs:(\d+)/)?.[1]??null};
}
async function readRange(h,endpoint,range){
  const params=new URLSearchParams({...h.s.scope,...range});
  const response=await h.ctx.request.get('/api/v1/observability/'+endpoint+'?'+params,{maxRedirects:0});
  const bytes=await response.body();let body;
  try{body=JSON.parse(bytes);}catch{}
  return {http:response.status(),request:Object.fromEntries(params),sha256:digest(bytes),...envelope(body)};
}
async function sourceSamples(s,apiId,environmentId){
  const selector='webapi_api_id="'+apiId+'",webapi_environment_id="'+environmentId+'"';
  const total=async(query)=>{const series=await s.raw(query);return series.length?Number(series[0].value[1]):0;};
  const five='sum(webapi_gateway_requests_total{'+selector+',http_response_status_code=~"5.."})';
  const all='sum(webapi_gateway_requests_total{'+selector+'})';
  const before=await total(five),commands=[];
  for(let round=1;round<=2;round++){
    const batch=await Promise.all([s.request(0),s.request(1),s.request(0,'/orders/__test/5xx'),s.request(1,'/orders/__test/5xx')]);
    commands.push(batch.map(r=>({http:r.status,backend:r.value?.backendId??null,sequence:r.value?.deploymentSequence??null})));
    const until=Date.now()+14_000;
    while(Date.now()<until&&await total(five)<before+2*round)await delay(500);
  }
  return {prometheusCounterBefore:before,prometheusCounterAfter:await total(five),prometheusRequests:await total(all),
    requests:commands,expectedHttp:[200,200,503,503]};
}

export async function apiOverview(h){
  const {s,page,go,shot,record}=h,{apiId,environmentId,projectId}=s.context,endpoint='apis/'+apiId+'/metrics';
  assert.match(apiId,guid);assert.match(environmentId,guid);assert.equal(s.scope.projectId,projectId);
  const facts={environmentId,projectId,apiId,owner:s.project,wordParagraph:300,requiredWindowHours:24,requiredLabels:['RPS','成功率','P95','5xx']};
  let rendered=false,mismatch=false,full=false,numeric=false,valuesMatched=false;
  try{
    await go('/apis/'+apiId);
    const region=page.getByRole('region',{name:'API 运行总览'});
    await region.getByRole('heading',{name:/运行 KPI/}).waitFor();
    const button=region.getByRole('button',{name:'刷新总览',exact:true});
    const [reply]=await Promise.all([page.waitForResponse(r=>r.request().method()==='GET'&&
      new URL(r.url()).pathname==='/api/v1/observability/'+endpoint&&new URL(r.url()).searchParams.get('environmentId')===environmentId),
      button.click()]);
    const bytes=await reply.body(),query=Object.fromEntries(new URL(reply.url()).searchParams);let body;
    try{body=JSON.parse(bytes);}catch{}
    facts.detailRequest={http:reply.status(),sha256:digest(bytes),query,requestWindowMs:span(query),...envelope(body)};
    const heading=await region.getByRole('heading',{name:/运行 KPI/}).innerText();
    if(reply.ok())await region.locator('dl dt').first().waitFor();
    const cells=await region.locator('dl>div').evaluateAll(rows=>rows.map(r=>({label:r.querySelector('dt')?.textContent,value:r.querySelector('dd')?.textContent})));
    const labels=cells.map(v=>v.label??''),requirements={rps:labels.some(x=>/rps/i.test(x)),success:labels.some(x=>/成功率/.test(x)),
      p95:labels.some(x=>/p95/i.test(x)),five:labels.some(x=>/5xx|5\s*档错误|服务端错误/i.test(x))};
    facts.detail={heading,cells,requirements};
    const actual=body?.data?.kpis??[];
    const checks=[[/rps/i,['request_rps']],[/成功率/,['success_ratio']],[/p95/i,['latency_p95_ms']],
      [/5xx|5\s*档错误|服务端错误/i,['error_5xx_count','error_5xx_ratio']]].map(([label,metrics])=>{
      const visible=cells.filter(row=>label.test(row.label??''));
      return visible.length>0&&visible.every(row=>metrics.some(metric=>{const item=actual.find(k=>k.metric===metric);return !!item&&row.value===formatted(item);}));
    });
    valuesMatched=checks.every(Boolean);facts.detail.displayedValuesMatchSameResponse=valuesMatched;
    rendered=!!heading&&reply.ok()&&cells.length>0;
    mismatch=span(query)!==86_400_000||!Object.values(requirements).every(Boolean);
    await shot('remaining-api-detail-kpis');
  }catch(e){facts.detailIssue=issue(e);}
  try{facts.syntheticSource=await sourceSamples(s,apiId,environmentId);}
  catch(e){facts.sourceIssue=issue(e);}
  try{
    const end=new Date().toISOString(),time=Date.parse(end);
    const daily=await readRange(h,endpoint,{start:new Date(time-86_400_000).toISOString(),end});
    const recent=await readRange(h,endpoint,{start:new Date(time-60_000).toISOString(),end});
    facts.fullDay=daily;facts.recent=recent;
    full=daily.http===200&&span(daily.range)===86_400_000&&keys.every(key=>daily.kpis.some(k=>k.metric===key));
    numeric=full&&daily.sourceState==='Available'&&daily.coverage?.complete===true&&daily.kpis.every(k=>Number.isFinite(k.value)&&k.sampleCount>0);
  }catch(e){facts.rangeIssue=issue(e);}
  const status=rendered&&(mismatch||!valuesMatched)?'fail':rendered&&full&&numeric?'pass':'pending';
  const observation=status==='fail'?'真实 API 详情的查询时间窗或可见指标缺少原型要求项。独立请求同一环境及 API 的 24 小时与 60 秒指标，并记录真实双网关业务和受控 5xx 的 Prometheus 计数。':
    status==='pass'?'API 详情实际查询 24 小时并显示全部四项指标，同一 API 的正向监控读取具有完整覆盖和实际样本。':
    '已保留详情查询及独立监控读取，尚缺当前 API 完整的窗口、页面或采集覆盖证据。';
  await record('P09-C03',status,observation,facts);
}
