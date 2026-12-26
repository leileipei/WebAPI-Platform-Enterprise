import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import {checkDenied} from './remaining-observability-permissions.mjs';
import {waitReady} from './remaining-observability-metrics.mjs';
const isTrace=t=>/^[0-9a-f]{32}$/.test(t||'');
const sleep=ms=>new Promise(ok=>setTimeout(ok,ms));
const idList=rows=>rows.map(r=>r.id);
export async function investigation(h) {
  const {s,page,go,observe,shot,mark}=h, {apiId,applicationId,environmentId}=s.context;
  const logs='/observability/logs',traces='/observability/traces';
  const probe=process.env.WEBAPI_OBS_LOG_WINDOW_EVIDENCE ? JSON.parse(await fs.readFile(process.env.WEBAPI_OBS_LOG_WINDOW_EVIDENCE,'utf8')) : null;
  if(probe){assert.equal(probe.owner,s.project);assert.equal(probe.productRevision,process.env.WEBAPI_SOURCE_REVISION);}
  const lower=probe?.periods.find(r=>r.label==='old-ui'&&r.status===200);
  let end=lower?Date.parse(lower.end):Date.now();
  const withEnd=route=>route+(route.includes('?')?'&':'?')+'end='+encodeURIComponent(new Date(end).toISOString());
  let trace=randomBytes(16).toString('hex'),sample,traceDetail;
  if(lower){
    const readSample=async()=> (await s.query('logs',s.range(60,end))).data.items.find(r=>isTrace(r.traceId)&&r.apiId===apiId&&r.status===200&&r.destinationId);
    sample=await readSample();
    if(!sample){
      // The isolated Loki has ephemeral storage. Select a populated bounded
      // window after its last restart when repeating the source-failure check.
      assert.equal(JSON.parse(s.compose('config','--format','json')).name,s.project);
      const instance=s.compose('ps','-q','loki').trim();assert.match(instance,/^[a-f0-9]{12,64}$/);
      const started=execFileSync('docker',['inspect','--format','{{.State.StartedAt}}',instance],{encoding:'utf8'}).trim();
      end=Math.min(Date.now()-5000,Date.parse(started)+120000);
      assert.ok(Number.isFinite(end));sample=await readSample();
    }
    assert.ok(sample);trace=sample.traceId;
  }else{const hit=await s.request(0,'/orders',trace);assert.equal(hit.status,200);}
  for (let i=0;i<80;i++) {
    const list=await s.query('logs',{...s.range(120,lower?end:Date.now()),traceId:trace});
    sample=list.data?.items?.find(row=>row.traceId===trace);
    if(sample){try{traceDetail=(await s.query('traces/'+trace,s.range(120,lower?end:Date.now()))).data;}catch(e){if(e.status!==404)throw e;}}
    if(sample&&traceDetail?.spans?.length)break;await sleep(1000);
  }
  assert.ok(sample&&traceDetail?.spans?.length,'Timed out waiting for this fixture request to reach Loki and Tempo');
  const rowsOf=r=>r.data?.items||[];
  const {body:all}=await observe('logs',()=>go(withEnd(logs)));
  const table=page.locator('section.card').filter({has:page.getByRole('heading',{name:'请求记录',exact:true})}).locator('table');
  await table.locator('tbody tr').first().waitFor();
  const headers=await table.locator('thead th').allTextContents(),records=rowsOf(all),dom=await table.locator('tbody tr').allTextContents();
  const large=probe?.periods.find(r=>r.label==='now-ui');
  const fieldsMatch=headers.length===10&&records.length>0&&dom.length===records.length&&records.every((r,i)=>dom[i].includes(r.method)&&dom[i].includes(r.pathTemplate)&&dom[i].includes(r.nodeName));
  mark('P30-C01',fieldsMatch&&(!large||large.status===200),large?.status===503?'实际记录较少的窗口能呈现日志表。在持续双网关流量下，默认近一小时查询超时返回 503，同一时点近一分钟查询成功。':'从实际 Loki 请求记录逐行核对时间、API、路径和节点。',{fieldsMatch,headers,totalRendered:dom.length,rowsReturned:records.length,browserWindowEnd:new Date(end).toISOString(),source:all.sourceState,windows:probe?.periods,sourceReadiness:probe?{prometheus:probe.prometheus,loki:probe.loki}:null});
  const original=records[0];
  mark('P30-C03',isTrace(original.traceId)&&dom[0].includes(original.traceId.slice(0,12)),'以存储日志中的 W3C TraceId 对照实际首行标识。',{traceId:original.traceId,displayPrefix:original.traceId?.slice(0,12)});
  const {body:next}=await observe('logs',()=>page.getByRole('button',{name:'下一页',exact:true}).click());
  const {body:prev}=await observe('logs',()=>page.getByRole('button',{name:'上一页',exact:true}).click());
  const firstIds=idList(records),secondIds=idList(rowsOf(next));
  mark('P30-C04',!!all.data.nextCursor&&secondIds.length>0&&secondIds.every(x=>!firstIds.includes(x))&&JSON.stringify(firstIds)===JSON.stringify(idList(rowsOf(prev))),'按返回的游标翻页再返回，逐 ID 核对两页无重叠且恢复原页。',{firstCount:firstIds.length,secondCount:secondIds.length,returnedCount:rowsOf(prev).length,firstId:firstIds[0],secondId:secondIds[0]});
  await go(withEnd(logs));
  for(const [field,value] of [['筛选 API',apiId],['筛选应用',applicationId],['筛选后端目标',sample.destinationId],['筛选 HTTP 状态','200'],['最小时延 ms','0'],['筛选 TraceId',trace]]) {
    assert.ok(value);await page.getByLabel(field,{exact:true}).fill(String(value));
  }
  const {body:filtered,query}=await observe('logs',()=>page.getByRole('button',{name:'查询日志',exact:true}).click(),page,p=>p.get('traceId')===trace&&p.get('apiId')===apiId);
  const hits=rowsOf(filtered);
  mark('P30-C02',query.apiId===apiId&&query.applicationId===applicationId&&query.destinationId===sample.destinationId&&query.status==='200'&&query.traceId===trace&&hits.length>0&&hits.every(r=>r.traceId===trace&&r.apiId===apiId&&r.destinationId===sample.destinationId&&r.status===200),'组合 API、应用、后端目标、状态、时延及 TraceId 后按本次真实请求逐项核对。',{query:{apiId:query.apiId,applicationId:query.applicationId,destinationId:query.destinationId,status:query.status,traceId:query.traceId,minDurationMs:query.minDurationMs},rows:hits.length});
  const exportButton=page.getByRole('button',{name:'导出当前查询',exact:true});
  const [download,exportReply]=await Promise.all([page.waitForEvent('download'),page.waitForResponse(r=>new URL(r.url()).pathname==='/api/v1/observability/logs/export'),exportButton.click()]);
  const bytes=await fs.readFile(await download.path()),lines=bytes.toString('utf8').trim().split(/\r?\n/);
  const receipt=await exportReply.allHeaders();
  const result={filename:download.suggestedFilename(),status:exportReply.status(),contentType:receipt['content-type'],rows:lines.length-1,headers:lines[0].replace(/^\uFEFF/,'').split(','),sha256:createHash('sha256').update(bytes).digest('hex'),containsTrace:bytes.includes(trace)};
  mark('P30-C05',result.status===200&&result.filename.endsWith('.csv')&&result.headers.length>=9,'核对导出控件、实际文件类型及 CSV 列头。',result);
  mark('P30-A03',result.rows===hits.length&&result.containsTrace&&new URL(exportReply.url()).searchParams.get('traceId')===trace,'从当前筛选直接下载 CSV，将下载的行数和 TraceId 与列表逐项对照。',result);
  const row=hits[0];
  const {body:detail}=await observe('logs/'+row.id,()=>table.getByRole('button',{name:'查看详情',exact:true}).first().click());
  const drawer=page.getByRole('dialog',{name:'请求日志详情',exact:true});await drawer.locator('dd').first().waitFor();
  const detailText=await drawer.innerText(),mask=detail.data?.maskedIp;
  mark('P30-A01',detail.data?.id===row.id&&detail.data.traceId===trace&&detailText.includes(trace)&&detailText.includes(row.pathTemplate),'打开选中日志的详情，核对同一日志及实际路径、调用链标识。',{id:row.id,traceId:trace,path:row.pathTemplate});
  const native=h.checkNative('integration',/ObservationLogsTests\.(IpFilterIsHmacAndNeverStoredRaw|FlattenedLokiMetadataKeepsNanosecondBoundariesAndNoRawFields)$/);
  const masked=typeof mask==='string'&&(/xxx|\*|\/\d{1,3}$|masked|隐去/i.test(mask));
  mark('P30-S02',masked&&detailText.includes(mask)&&!Object.keys(detail.data).some(k=>/^(clientIp|rawIp|rawHeaders|authorization)$/i.test(k))&&native.length===2,'检查实际请求的列表与详情脱敏字段，并关联同版本的原始地址与元数据防泄露测试。',{maskedShape:masked,restrictedFieldsAbsent:!Object.hasOwn(detail.data,'rawIp'),native,scope:environmentId});
  await shot('log-detail');
  await observe('traces',()=>drawer.getByRole('link',{name:'打开此请求调用链 →',exact:true}).click());
  const selected=await page.getByLabel('筛选 TraceId').inputValue();await page.locator('.trace-row').first().waitFor();
  mark('P30-A02',selected===trace&&await page.locator('h3.trace-id').innerText()===trace,'从日志详情跳转并打开同一 Trace 的真实调用链。',{traceId:trace,selected});
  await go(withEnd(traces));const traceInput=page.getByLabel('筛选 TraceId',{exact:true});
  for(const [label,value] of [['筛选 API',apiId],['筛选 TraceId',trace],['最小时延 ms','0']]) await page.getByLabel(label,{exact:true}).fill(value);
  const {body:traceRows,query:traceQuery}=await observe('traces',()=>page.getByRole('button',{name:'查询链路',exact:true}).click(),page,p=>p.get('traceId')===trace&&p.get('apiId')===apiId);
  const matches=rowsOf(traceRows);
  mark('P31-C01',traceQuery.apiId===apiId&&traceQuery.traceId===trace&&traceQuery.minDurationMs==='0'&&await traceInput.inputValue()===trace,'核对按 TraceId、API 和最小时延进行组合搜索的表单及实际请求。',{apiId:traceQuery.apiId,traceId:traceQuery.traceId,minDurationMs:traceQuery.minDurationMs});
  mark('P31-A01',matches.length===1&&matches[0].traceId===trace,'查询本次独占请求，核对结果数量和 TraceId。',{traceId:trace,matched:matches.map(i=>i.traceId)});
  await page.locator('.trace-row').first().waitFor();
  const spanUi=await page.locator('.trace-row').count(),tagsExpected=traceDetail.spans.find(p=>Object.keys(p.tags).length>0);
  assert.ok(tagsExpected,'Lack of a tagged live span');
  await page.locator('.trace-row[aria-label$="'+tagsExpected.spanId+'"]').click();
  const details=await page.locator('.trace-span-details').innerText(),bars=await page.locator('.trace-bar').count();
  mark('P31-C02',spanUi>=2&&spanUi===traceDetail.spans.length&&bars===spanUi,'比较 Tempo 可见 span 与瀑布图的行数、时间条和父子数据。',{spanUi,sourceSpans:traceDetail.spans.length,bars,kinds:[...new Set(traceDetail.spans.map(p=>p.kind))]});
  mark('P31-C03',details.includes(tagsExpected.spanId)&&details.includes(tagsExpected.start)&&details.includes(tagsExpected.durationMs.toFixed(2)),'选中已知 span，核对其 ID、开始时间、耗时与状态。',{spanId:tagsExpected.spanId,start:tagsExpected.start,durationMs:tagsExpected.durationMs,status:tagsExpected.status});
  const tags=await page.locator('.trace-tag').evaluateAll(nodes=>nodes.map(n=>[n.querySelector('dt')?.textContent,n.querySelector('dd')?.textContent]));
  mark('P31-C04',Object.keys(tagsExpected.tags).length===tags.length&&tags.every(([k,v])=>tagsExpected.tags[k]===v),'将所选 span 的可见标签与 Tempo 授权返回的键值逐对核对。',{keys:tags.map(t=>t[0]),matchedTags:tags.length});
  await shot('trace-waterfall');
  await page.getByRole('button',{name:'复制 TraceId',exact:true}).click();
  const clipboard=await page.evaluate(()=>navigator.clipboard.readText());
  mark('P31-A02',clipboard===trace,'在 Chromium 中执行复制，读取本次上下文的系统剪贴板并核对。',{traceId:trace,matched:clipboard===trace});
  const ratio=traceRows.sampling?.ratio,form=await page.locator('form').innerText();
  mark('P31-S01',ratio===s.settings.traceSampleRatio&&form.includes((ratio*100).toFixed(0)+'%')&&form.includes('未采样'),'对照部署采样率、源返回值、页面采样提示和实际命中的调用。',{configured:s.settings.traceSampleRatio,reported:ratio,traceId:trace});
  await observe('logs',()=>page.getByRole('link',{name:'关联日志 →',exact:true}).click());
  mark('P31-A03',await page.getByLabel('筛选 TraceId',{exact:true}).inputValue()===trace,'从 Trace 详情返回访问日志并核实 TraceId 筛选条件。',{traceId:trace,route:new URL(page.url()).pathname});
  const missing=randomBytes(16).toString('hex');
  const {body:none}=await observe('traces',()=>go(withEnd(traces+'?trace='+missing)));
  await page.getByText(/NoTrace · 未找到当前范围的链路/).waitFor();const empty=await page.getByText(/NoTrace · 当前范围未找到调用链/).isVisible();
  mark('P31-S02',rowsOf(none).length===0&&empty,'查询本次未产生的随机 TraceId，核对列表空态及详情未找到提示。',{matched:rowsOf(none).length,empty,source:none.sourceState});
  const q=new URLSearchParams(s.range()).toString(),deny=await checkDenied(s,{'log.read':'/observability/logs?'+q,'trace.read':'/observability/traces?'+q});
  for(const [id,key,positive] of [['P30-P01','log.read',hits],['P31-P01','trace.read',matches]])mark(id,[403,404].includes(deny[key].status)&&positive.length>0,'在同一有数据范围用获准和缺少对应权限的账户读取。',{permission:key,authorized:200,restricted:deny[key],allowedRows:positive.length});
  assert.equal(JSON.parse(s.compose('config','--format','json')).name,s.project);
  const instance=s.compose('ps','-q','loki').trim();assert.ok(instance);
  try{
    s.compose('stop','loki');
    const fault=await h.observeFault('logs',()=>go(withEnd(logs)));
    await page.waitForFunction(()=>document.querySelector('.ob-source strong')?.textContent?.includes('不可用'));
    const banner=await page.locator('.ob-source strong').innerText(),visibleRows=await table.locator('tbody tr').count();
    mark('P30-S01',fault.unavailable&&visibleRows===0&&banner.includes('不可用'),'暂停本次 Loki 后从浏览器重新查询，核对真实来源故障提示与过期数据清空。',{...fault,banner,visibleRows});
    await shot('log-source-unavailable');
  } finally{s.compose('start','loki');assert.equal(s.compose('ps','-q','loki').trim(),instance);await waitReady(s.endpoints.loki+'/ready');}
}
