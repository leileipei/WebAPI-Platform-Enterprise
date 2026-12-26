import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const items = reply => reply?.data?.items ?? [];
const traceId = () => randomBytes(16).toString('hex');
const sameTime = (a,b) => Number.isFinite(Date.parse(a)) && Date.parse(a) === Date.parse(b);
const equalsFields = (query, fields) => Object.entries(fields).every(([key,value]) => query[key] === String(value));

async function sourceRead(url) {
  const result = await fetch(url, {headers:{Accept:'application/json'}, signal:AbortSignal.timeout(12000)});
  return {status:result.status, body:result.ok ? await result.json() : null};
}

async function sourceEvidence(s, id) {
  const {environmentId,apiId} = s.context;
  const byKey = (attributes, key) => attributes?.find(a => a.key === key)?.value?.stringValue;
  let latest;
  const endAt = Date.now() + 150000;
  do {
    const end = Date.now(), start = end - 180000;
    const lokiQuery = '{service_name="webapi-gateway",webapi_environment_id="' + environmentId + '"} | trace_id="' + id + '"';
    const query = new URLSearchParams({query:lokiQuery, start:String(BigInt(start)*1000000n), end:String(BigInt(end)*1000000n), limit:'5'});
    const [logs,tempo] = await Promise.all([
      sourceRead(s.endpoints.loki+'/loki/api/v1/query_range?'+query),
      sourceRead(s.endpoints.tempo+'/api/traces/'+id),
    ]);
    const entries = (logs.body?.data?.result ?? []).flatMap(stream =>
      (stream.values ?? []).map(v => ({...stream.stream, ...(v[2] ?? {})})));
    const lines = entries.filter(log => log.trace_id===id && log.webapi_environment_id===environmentId);
    const groups = tempo.body?.batches ?? tempo.body?.resourceSpans ?? [];
    const observed = groups.filter(group => byKey(group.resource?.attributes,'webapi.environment.id')===environmentId)
      .flatMap(group => group.scopeSpans ?? group.instrumentationLibrarySpans ?? [])
      .flatMap(scope => scope.spans ?? [])
      .filter(span => span.traceId===id || Buffer.from(span.traceId ?? '', 'base64').toString('hex')===id);
    latest = {lokiHttp:logs.status, tempoHttp:tempo.status, lokiRows:lines.length,
      tempoSpans:observed.length, apiSpans:observed.filter(span => byKey(span.attributes,'webapi.api.id')===apiId).length,
      spanIds:observed.map(span => /^[a-f0-9]{16}$/i.test(span.spanId)?span.spanId:Buffer.from(span.spanId,'base64').toString('hex')).sort(),
      logId:lines[0]?.webapi_log_id, application:lines[0]?.webapi_application_id, destination:lines[0]?.webapi_destination_id,
      logStatus:Number(lines[0]?.http_response_status_code), logDurationMs:Number(lines[0]?.webapi_duration_ms)};
    if (latest.lokiRows===1 && latest.apiSpans>0) return latest;
    await wait(1200);
  } while (Date.now()<endAt);
  throw Error('本次网关请求尚未被两个来源独立确认 '+JSON.stringify(latest));
}

function readCsv(bytes) {
  const [header,...raw] = bytes.toString('utf8').trimEnd().replace(/^\uFEFF/,'').split(/\r?\n/);
  const columns = header.split(',');
  return raw.map(line => {
    const cell = /"((?:[^"]|"")*)"(?:,|$)/gy, values=[];
    while (cell.lastIndex < line.length) {
      const match = cell.exec(line);
      assert.ok(match,'CSV 行格式不完整');
      values.push(match[1].replace(/""/g,'"'));
    }
    assert.equal(values.length, columns.length);
    return Object.fromEntries(columns.map((key,index) => [key,values[index]]));
  });
}

async function traceIndex(s, start, end, ids) {
  const q = '{ (resource.webapi.environment.id = "'+s.context.environmentId+'") } with (most_recent=true)';
  const params = new URLSearchParams({q,start:String(Math.floor(Date.parse(start)/1000)),end:String(Math.floor((Date.parse(end)-1)/1000)),limit:'201'});
  const began = Date.now();
  let first, latest, attempts=0;
  do {
    const result = await sourceRead(s.endpoints.tempo+'/api/search?'+params);
    const indexed = (result.body?.traces ?? []).map(r=>r.traceID);
    latest = {at:new Date().toISOString(),http:result.status,traceCount:indexed.length,matchingIds:ids.filter(id=>indexed.includes(id))};
    first ??= latest;
    attempts++;
    if (latest.matchingIds.length===ids.length) break;
    await wait(1500);
  } while (Date.now()-began<120000);
  return {first,latest,attempts,elapsedMs:Date.now()-began};
}

export async function filters({s,page,go,shot,mark,out}) {
  const {organizationId,projectId,environmentId,apiId,applicationId} = s.context;
  const scope = {organizationId,projectId,environmentId,allAccessibleEnvironments:'false'};
  const release = await s.publish('A');
  assert.equal(release.state,'Succeeded');
  assert.equal(release.targets.filter(target => target.acknowledged).length,2);
  const target = traceId(), other = traceId(), startedAt = new Date().toISOString();
  const requests = [];
  for (const [node,id] of [[0,target],[1,other]]) {
    const hit = await s.request(node,'/orders',id);
    assert.equal(hit.status,200);
    requests.push({gateway:node===0?'gateway-a':'gateway-b',traceId:id,status:hit.status});
  }
  const [origin,control] = await Promise.all([sourceEvidence(s,target),sourceEvidence(s,other)]);
  assert.equal(origin.application,applicationId);
  assert.equal(origin.logStatus,200);
  assert.ok(origin.destination && origin.logId && Number.isFinite(origin.logDurationMs));
  await wait(1200);
  const end = new Date().toISOString(), start = new Date(Date.parse(end)-3600000).toISOString();
  const context = {scope,startedAt,releaseId:release.id,requests,source:origin,comparisonSource:control};
  const table = heading => page.locator('section.card').filter({has:page.getByRole('heading',{name:heading,exact:true})}).locator('table');
  const get = (endpoint, predicate) => page.waitForResponse(response => {
    const url = new URL(response.url()), query = Object.fromEntries(url.searchParams);
    return response.request().method()==='GET' && url.pathname==='/api/v1/observability/'+endpoint
      && equalsFields(query,scope) && sameTime(query.start,start) && sameTime(query.end,end) && predicate(query);
  }, {timeout:30000});
  async function perform(endpoint,action,predicate) {
    const [response] = await Promise.all([get(endpoint,predicate),action()]);
    return {http:response.status(), query:Object.fromEntries(new URL(response.url()).searchParams), body:await response.json()};
  }
  const fill = (name,value) => page.getByLabel(name,{exact:true}).fill(String(value));
  const click = name => page.getByRole('button',{name,exact:true}).click();
  const matches = fields => q => equalsFields(q, fields);
  const raw = await perform('logs',()=>go('/observability/logs?end='+encodeURIComponent(end)),q=>!q.traceId&&!q.status);
  assert.equal(raw.http,200);
  const baseline = items(raw.body), baselineIds=baseline.map(x=>x.traceId), original=baseline.find(x=>x.id===origin.logId);
  assert.ok(baselineIds.includes(target) && baselineIds.includes(other) && original);
  const logTable=table('请求记录'), maxDuration=Math.ceil(origin.logDurationMs)+1;
  const conditions = {apiId,applicationId,destinationId:origin.destination,status:'200',minDurationMs:'0',maxDurationMs:maxDuration,traceId:target};
  for (const [name,value] of [['筛选 API',apiId],['筛选应用',applicationId],['筛选后端目标',origin.destination],['筛选 HTTP 状态','201'],
    ['最小时延 ms',0],['最大时延 ms',maxDuration],['筛选 TraceId',target]]) await fill(name,value);
  const excluded = await perform('logs',()=>click('查询日志'),matches({...conditions,status:'201'}));
  await fill('筛选 HTTP 状态','200');
  const filtered = await perform('logs',()=>click('查询日志'),matches(conditions));
  const rows=items(filtered.body);
  if (rows.length===1) await logTable.getByText(target.slice(0,12),{exact:false}).first().waitFor();
  const onScreen=await logTable.locator('tbody tr').allTextContents();
  const filteredMatches = filtered.http===200 && rows.length===1 && rows[0].id===origin.logId && rows[0].traceId===target
    && rows[0].applicationKey===applicationId && rows[0].apiId===apiId && rows[0].destinationId===origin.destination
    && rows[0].status===200 && rows[0].durationMs<=maxDuration && rows[0].durationMs>=0
    && onScreen.length===1 && onScreen[0].includes(target.slice(0,12)) && !onScreen[0].includes(other.slice(0,12));
  mark('P30-C02',filteredMatches && excluded.http===200 && !items(excluded.body).length,
    '在当前环境提交 API、应用、后端目标、HTTP 状态、最小及最大耗时、TraceId 的组合条件。对照两台真实网关的成功请求，并用相同 TraceId 切换状态复核排除结果。',
    {...context,query:filtered.query,http:filtered.http,sourceState:filtered.body.sourceState,unfilteredRows:baseline.length,
      excludedQuery:excluded.query,excludedHttp:excluded.http,excludedRows:items(excluded.body).length,
      list:rows.map(r=>({id:r.id,traceId:r.traceId,applicationId:r.applicationKey,apiId:r.apiId,status:r.status,durationMs:r.durationMs,destinationId:r.destinationId})),visibleRows:onScreen.length});
  await shot('combined-log-filters');
  const [download,csvResponse] = await Promise.all([page.waitForEvent('download',{timeout:30000}),
    get('logs/export',matches(conditions)),click('导出当前查询')]);
  const bytes=await fs.readFile(await download.path()), csv=readCsv(bytes), headers=await csvResponse.allHeaders(), csvQuery=Object.fromEntries(new URL(csvResponse.url()).searchParams);
  const columnToKey = {TraceId:'traceId',API:'apiId',App:'applicationKey',Method:'method',Path:'pathTemplate',Status:'status',DurationMs:'durationMs',
    Outcome:'outcome',RequestId:'requestId',MaskedIp:'maskedIp',Node:'nodeName',Environment:'environmentId',ConfigVersion:'configVersion',DeploymentSequence:'deploymentSequence',Destination:'destinationId'};
  const sameRows=csv.length===1 && rows.length===1 && sameTime(csv[0].Time,rows[0].time)
    && Object.entries(columnToKey).every(([column,key])=>csv[0][column]===String(rows[0][key]));
  const exportNotice=page.getByText(/已导出 \d+ 行/);await exportNotice.waitFor();
  await fs.writeFile(path.join(out,'filtered-access-logs.csv'),bytes,{flag:'wx',mode:0o600});
  mark('P30-A03',filteredMatches && sameRows && csvResponse.status()===200 && download.suggestedFilename()==='access-logs.csv'
    && /^text\/csv/.test(headers['content-type']) && headers['x-webapi-export-rows']==='1' && headers['x-webapi-export-truncated']==='false',
    '点“导出当前查询”实际下载 CSV；核对导出请求与列表的时间、范围和筛选条件，并比对 CSV 一行的时间及 15 个字段，包含 TraceId、请求 ID 和后端目标。',
    {query:csvQuery,http:csvResponse.status(),filename:download.suggestedFilename(),artifact:'filtered-access-logs.csv',sha256:digest(bytes),
      contentType:headers['content-type'],rowCountHeader:headers['x-webapi-export-rows'],truncated:headers['x-webapi-export-truncated'],
      sourceState:headers['x-webapi-source-state'],notice:await exportNotice.innerText(),rows:csv.length,
      comparedColumns:['Time',...Object.keys(columnToKey)],matched:sameRows,traceIds:csv.map(r=>r.TraceId),excludedTraceId:other});
  await shot('filtered-log-export');
  // Tempo can return a trace by ID before its TraceQL search index sees it.
  const index = await traceIndex(s,start,end,[target,other]);
  const traceBase=await perform('traces',()=>go('/observability/traces?end='+encodeURIComponent(end)),q=>!q.traceId&&!q.outcome);
  const traceTable=table('调用链列表'), unfiltered=items(traceBase.body);
  await fill('筛选 API',apiId);await fill('筛选 TraceId',target);await fill('最小时延 ms',0);
  const outcome=page.getByLabel('调用结果',{exact:true});
  const fields={apiId,traceId:target,minDurationMs:'0',outcome:'Error'};
  await outcome.selectOption('Error');
  const absent=await perform('traces',()=>click('查询链路'),matches(fields));
  await outcome.selectOption('Success');
  const found=await perform('traces',()=>click('查询链路'),matches({...fields,outcome:'Success'}));
  const matchesTrace=items(found.body), chosen=matchesTrace.find(row=>row.traceId===target);
  if(chosen) await traceTable.getByRole('button',{name:target,exact:true}).waitFor();
  const form={apiId:await page.getByLabel('筛选 API',{exact:true}).inputValue(),traceId:await page.getByLabel('筛选 TraceId',{exact:true}).inputValue(),
    minDurationMs:await page.getByLabel('最小时延 ms',{exact:true}).inputValue(),outcome:await outcome.inputValue()};
  mark('P31-C01',found.http===200 && absent.http===200 && equalsFields(form,{...fields,outcome:'Success'}),
    '在 Trace 搜索页输入实际 API、TraceId、最小时延及调用结果，分别提交错误和成功。两次均依据完整参数和固定窗口识别对应请求。',
    {form,successQuery:found.query,successHttp:found.http,errorQuery:absent.query,errorHttp:absent.http,window:{start,end}});
  const visible=await traceTable.locator('tbody tr').allTextContents(),before=unfiltered.map(r=>r.traceId);
  const precise=traceBase.http===200 && before.includes(target) && before.includes(other) && absent.http===200 && !items(absent.body).length
    && found.http===200 && matchesTrace.length===1 && chosen?.outcome==='Success' && chosen.durationMs>=0
    && visible.length===1 && visible[0].includes(target) && !visible[0].includes(other) && origin.tempoHttp===200 && origin.apiSpans>0;
  mark('P31-A01',precise,'在同一窗口执行查询。两台网关的基线 Trace 均可见，成功条件只显示目标一条，错误条件无匹配，并与独立 Tempo 的原始 span 对照。',
    {requests,source:origin,comparisonSource:control,index,unfilteredHttp:traceBase.http,baselineTraceIds:before,excludedHttp:absent.http,
      excludedRows:items(absent.body).length,query:found.query,http:found.http,sourceState:found.body.sourceState,
      selected:matchesTrace.map(r=>({traceId:r.traceId,start:r.start,durationMs:r.durationMs,outcome:r.outcome})),visibleRows:visible.length});
  await shot('trace-query-results');
}
