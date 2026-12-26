import {api,btn,go,scope,read,request,forbidden,shown,responseFact} from './remaining-governance-browser.mjs';

const card=(page,name)=>page.locator('section.card').filter({has:page.getByRole('heading',{name,exact:true})});
async function waitReady(page) {
  await page.getByRole('heading',{name:'企业工作台',exact:true}).waitFor();
  await page.waitForFunction(()=>document.querySelector('.wb-layout')&&!document.querySelector('.wb-layout')?.innerText.includes('正在读取真实数据'));
}
async function capture(page,base) {
  const replies={};
  const handler=async response=>{
    const u=new URL(response.url());
    if(response.request().method()!=='GET'||u.origin!==new URL(base).origin||!u.pathname.startsWith(api+'/'))return;
    const key=u.pathname.endsWith('/gateway-nodes')?'nodes':u.pathname.endsWith('/releases')?'releases':
      u.pathname.endsWith('/observability/metrics')?'metrics':u.pathname.endsWith('/observability/alerts')?'alerts':
      u.pathname.endsWith('/approvals')?'approvals':u.pathname.endsWith('/apis')?'apis':null;
    if(key)replies[key]={status:response.status(),body:await response.json().catch(()=>null),path:u.pathname,environment:u.searchParams.get('environmentId')};
  };
  page.on('response',handler);
  try {
    await page.reload();
    await waitReady(page);
    await page.waitForLoadState('networkidle',{timeout:10000}).catch(()=>{});
    return replies;
  } finally {page.off('response',handler);}
}
export async function workbench(h,b) {
  const i=h.info, route='/dashboard', writer=await h.login('platform',route), {page,ctx}=writer;
  await scope(page,i);
  let responses;
  await b.section('workbench-scope-lists',['P02-C01','P02-C02','P02-C03','P02-C04','P02-C05','P02-C06','P02-C08','P02-S02','P02-S03'],async()=>{
    responses=await capture(page,h.base);
    const ids=[];
    for(const label of ['当前组织','当前项目','当前环境'])ids.push(await page.getByLabel(label,{exact:true}).inputValue());
    const tree=await read(ctx,'/scope-tree');
    await b.mark('P02-C01',ids[0]===i.organizationId&&ids[1]===i.projectId&&ids[2]===i.environmentId&&
      tree.environments.some(e=>e.id===ids[2]&&e.projectId===ids[1]),{selected:ids,treeCounts:[tree.organizations.length,tree.projects.length,tree.environments.length]});
    const cells=await page.locator('.wb-kpis .ob-kpi').evaluateAll(list=>list.map(e=>({label:e.querySelector('span')?.textContent,value:e.querySelector('strong')?.textContent})));
    const metric=responses.metrics?.body, statuses=Object.fromEntries(Object.entries(responses).map(([key,r])=>[key,r.status]));
    const totalCaps=[['API 总数','apis'],['未确认告警','alerts'],['网关节点','nodes']].map(([label,key])=>[label,responses[key]?.body?.total,
      cells.find(c=>c.label===label)?.value]);
    await b.mark('P02-C02',null,{controls:cells,countComparisons:totalCaps,sourceState:metric?.sourceState,requests:statuses},
      '已记录目录、告警、网关计数与同屏 KPI；请求量、成功率和延迟需以真实采集数据交叉核对。');
    const graph=await shown(page.locator('.wb-trend svg[role=img]'));
    const samples=(metric?.data?.trends?.request_rps??[]).filter(p=>typeof p.value==='number');
    await b.mark('P02-C03',null,{visibleGraph:graph,sampleCount:samples.length,metricsSource:metric?.sourceState,
      emptyGraphic:await page.locator('.wb-trend .ob-chart-empty').count()},'节点健康夹具未提供业务请求时间序列，须核对真实采集范围的图形和点值。');
    const ranking=card(page,'Top API · 请求量');
    await b.mark('P02-C04',null,{tableVisible:await ranking.locator('table').isVisible(),displayedRows:await ranking.locator('tbody tr').count(),
      reportedGroups:metric?.data?.groups?.length??0},'已打开排名表，须在有真实请求样本的环境核对排名及数值。');
    const nodeRows=responses.nodes?.body?.items??[], nodes=card(page,'Gateway 运行状态');
    const presented=await nodes.locator('tbody tr').allInnerTexts();
    await b.mark('P02-C05',i.nodeIds?.length===2&&i.nodeIds.every(id=>nodeRows.some(n=>n.id===id&&presented.some(t=>
      t.includes(n.nodeName)&&t.includes(String(n.currentConfigVersion))&&t.includes(n.offline?'Offline':n.status)))),
      {nodeIds:i.nodeIds,rows:presented,http:responses.nodes?.status});
    const release=responses.releases?.body?.items?.find(r=>r.id===i.releaseId), releases=card(page,'最近发布');
    const releaseTexts=await releases.locator('tbody tr').allInnerTexts();
    await b.mark('P02-C06',!!release&&releaseTexts.some(t=>t.includes(release.releaseNo)&&t.includes(release.state)&&t.includes('v'+release.targetConfigVersion)),
      {releaseId:i.releaseId,expected:release?{number:release.releaseNo,state:release.state,target:release.targetConfigVersion}:null,rows:releaseTexts});
    const alert=responses.alerts?.body?.items?.find(r=>r.id===i.workbenchAlertId), alerts=card(page,'未确认告警');
    const texts=await alerts.locator('tbody tr').allInnerTexts();
    await b.mark('P02-C08',!!alert&&alert.status==='Open'&&texts.some(t=>t.includes(alert.message)&&t.includes('警告')),
      {seededAlertId:i.workbenchAlertId,matchedId:alert?.id,state:alert?.status,severity:alert?.severity,rows:texts});
    await b.mark('P02-S02',null,{sourceState:metric?.sourceState,displayedSource:await page.locator('.ob-source strong').allTextContents()},
      '本批观察保留当前源状态；完整空态还需连接正常且无请求的真实采集范围。');
    await b.mark('P02-S03',null,{sourceState:metric?.sourceState,requests:statuses,visibleReleaseRows:releaseTexts.length},
      '已记录每个模块的实际响应。本夹具提供节点健康数据，独立采集故障由可观测性环境核对。');
    await h.shot(page,'gov-workbench');
  });
  await b.section('workbench-destinations',['P02-A02'],async()=>{
    const visited={};
    for(const [key,heading,matcher] of [['api','Top API · 请求量',/\/observability\/apis\//],['monitor',null,/\/observability\/metrics/],
      ['release','最近发布',/\/releases\/[\da-f-]{36}/],['alert','未确认告警',/\/observability\/alerts\/[\da-f-]{36}/]]) {
      await go(page,h.base,route,'企业工作台');await waitReady(page);
      const area=heading?card(page,heading):page.locator('.page-head'), links=area.getByRole('link');
      const options=await links.evaluateAll(list=>list.map(a=>new URL(a.href).pathname));
      const n=options.findIndex(p=>matcher.test(p));
      if(n>=0){await links.nth(n).click();await page.waitForURL(url=>matcher.test(url.pathname));}
      visited[key]={available:options,destination:n>=0?new URL(page.url()).pathname:null};
    }
    const noEventLink=visited.alert.destination===null && (responses?.alerts?.body?.items?.length??0)>0;
    await b.mark('P02-A02',noEventLink?false:null,{visited,alertId:i.workbenchAlertId},noEventLink
      ?'已逐个核对工作台快捷入口。有实际告警时，告警行没有事件详情链接，卡内只有告警中心入口。'
      :'工作台链接已实际操作，待真实采集环境补齐有样本的 API 与告警详情入口。');
  });
  await b.section('workbench-switch',['P02-A01'],async()=>{
    await go(page,h.base,route,'企业工作台');await scope(page,i);
    const onRead=page.waitForResponse(r=>new URL(r.url()).pathname===api+'/projects/'+i.otherProjectId+'/apis');
    await page.getByLabel('当前项目',{exact:true}).selectOption(i.otherProjectId);
    const observed=await onRead;await waitReady(page);
    const selected=await page.getByLabel('当前项目',{exact:true}).inputValue();
    const nodeText=await card(page,'Gateway 运行状态').innerText(), releaseText=await card(page,'最近发布').innerText();
    const alertText=await card(page,'未确认告警').innerText();
    const oldNodes=responses?.nodes?.body?.items?.map(node=>node.nodeName)??[];
    const oldReleases=responses?.releases?.body?.items?.map(release=>release.releaseNo)??[];
    const oldAlert=responses?.alerts?.body?.items?.find(alert=>alert.id===i.workbenchAlertId)?.message;
    const visibleOldNodes=oldNodes.filter(name=>nodeText.includes(name)), visibleOldReleases=oldReleases.filter(number=>releaseText.includes(number));
    await b.mark('P02-A01',selected===i.otherProjectId&&observed.ok()&&!!oldAlert&&!alertText.includes(oldAlert)&&
      oldNodes.length===i.nodeIds.length&&oldReleases.length>0&&!visibleOldNodes.length&&!visibleOldReleases.length,
      {selected,projectApiStatus:observed.status(),oldAlertPresent:oldAlert?alertText.includes(oldAlert):null,oldNodes,visibleOldNodes,oldReleases,visibleOldReleases});
  });
  await b.section('workbench-role-witnesses',['P02-C07','P02-P01','P02-P02','P02-P03','P02-S01'],async()=>{
    const viewer=await h.login('viewer',route);await scope(viewer.page,i);
    const view=await capture(viewer.page,h.base);
    const approver=await h.login('approver',route);await scope(approver.page,i);
    const approv=await capture(approver.page,h.base);
    const list=approv.approvals?.body?.page?.items??[], pendingCard=card(approver.page,'待我审批'), viewerApproval=card(viewer.page,'待我审批');
    const expected=list.find(r=>r.id===i.reviewReleaseId);
    const cards=await pendingCard.locator('.wb-pending').allInnerTexts();
    await b.mark('P02-C07',expected?cards.some(text=>text.includes(expected.releaseNo)):null,
      {expectedPendingId:i.reviewReleaseId,returned:list.map(r=>r.id),visibleRows:cards.length});
    const viewerShows=await shown(viewerApproval), approverShows=await shown(pendingCard);
    await b.mark('P02-P02',!viewerShows&&approverShows,{approverShows,viewerShows,viewerPendingRequest:view.approvals?.status??null},
      viewerShows?'Viewer 同样看见“待我审批”卡片，已另记其请求状态及 Approver 待办。':undefined);
    const low=await h.login('noRead',route);await scope(low.page,i);const lowReads=await capture(low.page,h.base);
    const suppressed=card(low.page,'Gateway 运行状态'), nodeNames=responses?.nodes?.body?.items?.map(n=>n.nodeName)??[];
    const denied=await request(low.ctx,'GET','/environments/'+i.environmentId+'/gateway-nodes');
    const viewerNode=await shown(card(viewer.page,'Gateway 运行状态')), noNodeCard=await shown(suppressed);
    await b.mark('P02-P03',viewerNode&&!noNodeCard&&forbidden(denied),
      {viewerNodeCard:viewerNode,withoutGatewayReadShowsCard:noNodeCard,unauthorizedRead:responseFact(denied),unauthorizedDashboardRequest:lowReads.nodes?.status??null},
      noNodeCard?'无 gateway.read 身份仍能看到 Gateway 卡片框架与权限文字，后端节点读取被拒绝。':undefined);
    const restrictedText=await low.page.locator('.wb-layout').innerText();
    const oldAlert=responses?.alerts?.body?.items?.find(alert=>alert.id===i.workbenchAlertId)?.message;
    const excludedAlert=oldAlert? !restrictedText.includes(oldAlert):null;
    await b.mark('P02-S01',forbidden(denied)&&!lowReads.nodes&&excludedAlert===true&&
      nodeNames.length>0&&nodeNames.every(name=>!restrictedText.includes(name)),
      {disallowedRead:responseFact(denied),requestedModules:Object.keys(lowReads),excludedNodeNames:nodeNames.filter(name=>!restrictedText.includes(name)),excludedAlert});
    const empty=await h.login('noscope',route), noTree=await read(empty.ctx,'/scope-tree');
    const noAccess=await request(empty.ctx,'GET','/environments/'+i.environmentId+'/gateway-nodes');
    await b.mark('P02-P01',await viewer.page.getByRole('heading',{name:'企业工作台'}).isVisible()&&
      noTree.projects.length===0&&forbidden(noAccess),{viewerEndpoint:view.apis?.status,viewerPage:true,scopeLessProjects:noTree.projects.length,
      scopeLessRead:responseFact(noAccess)});
    await h.shot(low.page,'gov-workbench-limited');
  });
}
