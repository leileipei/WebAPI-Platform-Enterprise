import fs from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {api,btn,go,read,request,tx,ok,forbidden,idOK,shown,bodyHash,responseFact} from './remaining-governance-browser.mjs';

function csvRows(text) {
  const rows=[];let field='',row=[],quoted=false;
  for(let idx=0;idx<text.length;idx++){
    const c=text[idx];
    if(c==='"'){
      if(quoted&&text[idx+1]==='"'){field+='"';idx++;}else quoted=!quoted;
    }else if(!quoted&&c===','){row.push(field);field='';}
    else if(!quoted&&c==='\n'){row.push(field.replace(/\r$/,''));rows.push(row);row=[];field='';}
    else field+=c;
  }
  if(field||row.length){row.push(field);rows.push(row);}
  return rows;
}
async function filters(page,trace,resource) {
  await page.getByPlaceholder('Trace ID 精确筛选').fill(trace);
  await page.getByPlaceholder('资源 ID 精确筛选').fill(resource);
  const reply=page.waitForResponse(res=>{
    const u=new URL(res.url());
    return u.pathname===api+'/audit-logs'&&u.searchParams.get('traceId')===trace&&u.searchParams.get('resourceId')===resource;
  });
  await btn(page,'应用筛选').click();
  const result=await reply;return {status:result.status(),body:await result.json()};
}
const hasKey=(data,key)=>data&&Object.keys(data).find(k=>k.toLowerCase()===key.toLowerCase());
export async function auditSettings(h,b,admin) {
  const {ctx,page}=admin, groups=[['security','安全策略'],['release','发布设置'],['gateway','Gateway 默认参数'],['audit','审计设置'],['notification','通知配置']];
  const goAudit=async()=>{await go(page,h.base,'/audit','审计日志');await page.getByRole('button',{name:'查看变更'}).first().waitFor();};
  await b.section('audit-inspect-filter-export',['P38-C01','P38-C02','P38-C03','P38-C04','P38-C05','P38-A01','P38-A02','P38-S02','P38-P01'],async()=>{
    await goAudit();
    const target=h.govAuditTarget;
    if(!target)return;
    const first=await filters(page,'',target), rows=first.body.items;
    const event=rows.find(r=>r.action==='organization.update'&&r.beforeJson&&r.afterJson)??rows.find(r=>r.beforeJson&&r.afterJson)??rows[0];
    if(!event)return;
    const ui=page.getByRole('row').filter({has:page.getByRole('cell',{name:event.traceId,exact:true})}).first();await ui.waitFor();
    const shownRow=await ui.innerText();
    await b.mark('P38-C01',first.status===200&&shownRow.includes(event.action)&&shownRow.includes(target)&&shownRow.includes(event.createdAt),
      {id:event.id,action:event.action,target,ui:shownRow});
    await b.mark('P38-C03',!!event.traceId&&shownRow.includes(event.traceId),{id:event.id,trace:event.traceId,visible:true});
    await btn(ui,'查看变更').click();const details=page.locator('main .details pre');await details.waitFor();
    const obj=JSON.parse(await details.innerText()), before=JSON.parse(obj.beforeJson??'null'), after=JSON.parse(obj.afterJson??'null');
    const keyBefore=hasKey(before,'name'), keyAfter=hasKey(after,'name'), changed=before&&after&&Object.keys(before).some(k=>JSON.stringify(before[k])!==JSON.stringify(after[k]));
    await b.mark('P38-C02',!!changed&&obj.beforeJson===event.beforeJson&&obj.afterJson===event.afterJson,
      {eventId:obj.id,beforeKeys:Object.keys(before??{}),afterKeys:Object.keys(after??{}),beforeName:keyBefore?before[keyBefore]:null,afterName:keyAfter?after[keyAfter]:null,
        changedFields:before&&after?Object.keys(before).filter(k=>JSON.stringify(before[k])!==JSON.stringify(after[k])):[]});
    await b.mark('P38-A01',obj.id===event.id&&obj.traceId===event.traceId&&obj.resourceId===target,
      {selected:event.id,opened:obj.id,trace:obj.traceId,resourceId:obj.resourceId});
    await h.shot(page,'gov-audit-detail');
    const second=await filters(page,event.traceId,'');
    await page.getByRole('cell',{name:event.traceId,exact:true}).first().waitFor();
    const actual=await page.locator('main table tbody tr').count();
    await b.mark('P38-C04',rows.every(r=>r.resourceId===target)&&second.body.items.every(r=>r.traceId===event.traceId)&&actual===second.body.items.length,
      {resourceId:target,resourceMatched:rows.length,traceId:event.traceId,traceMatches:second.body.items.length,visibleRows:actual});
    const button=btn(page,'导出 CSV');
    await b.mark('P38-C05',second.body.exportAllowed===true&&await button.isEnabled(),
      {filterTrace:event.traceId,exportAllowed:second.body.exportAllowed,buttonEnabled:await button.isEnabled()});
    const download=page.waitForEvent('download'), response=page.waitForResponse(r=>new URL(r.url()).pathname===api+'/audit-logs/export');
    await button.click();const artifact=await download, http=await response;
    const stream=await artifact.createReadStream(), chunks=[];for await(const chunk of stream)chunks.push(chunk);
    const bytes=Buffer.concat(chunks), parsed=csvRows(bytes.toString('utf8')), headers=parsed.shift(), traceColumn=headers.indexOf('traceId');
    await b.mark('P38-A02',http.ok()&&parsed.length===second.body.total&&parsed.length>0&&parsed.every(row=>row[traceColumn]===event.traceId),
      {response:http.status(),filename:artifact.suggestedFilename(),bytes:bytes.length,sha256:bodyHash(bytes),rows:parsed.length,headers,trace:event.traceId});
    const editControl=ui.getByRole('button',{name:/编辑|删除/}), unsupported='/audit-logs/'+event.id;
    const edit=await request(ctx,'PUT',unsupported,{action:'governance-fixture-unchanged'}), del=await request(ctx,'DELETE',unsupported);
    const unchanged=(await read(ctx,'/audit-logs?traceId='+encodeURIComponent(event.traceId))).items.find(r=>r.id===event.id);
    await b.mark('P38-S02',[404,405].includes(edit.status)&&[404,405].includes(del.status)&&!await shown(editControl)
      &&JSON.stringify(unchanged)===JSON.stringify(event),{eventId:event.id,edit:responseFact(edit),delete:responseFact(del),sameAfterRead:JSON.stringify(unchanged)===JSON.stringify(event)});
    const low=await h.login('viewer','/audit'), deny=await request(low.ctx,'GET','/audit-logs?traceId='+encodeURIComponent(event.traceId)),
      denyExport=await request(low.ctx,'GET','/audit-logs/export?traceId='+encodeURIComponent(event.traceId));
    const lowExport=btn(low.page,'导出 CSV');
    await b.mark('P38-P01',http.ok()&&forbidden(deny)&&forbidden(denyExport)&&(!await shown(lowExport)||await lowExport.isDisabled()),
      {platformExport:http.status(),viewerQuery:responseFact(deny),viewerExport:responseFact(denyExport)});
  });
  await b.section('audit-password-redaction',['P38-S01'],async()=>{
    if(!h.govPasswordAudit)return;
    const {id,secret}=h.govPasswordAudit;
    await goAudit();const data=await filters(page,'',id), event=data.body.items.find(r=>r.action==='user.password.reset');
    if(!event){await b.mark('P38-S01',null,{target:id,seenActions:data.body.items.map(r=>r.action)},'未找到该次密码重置的专属审计事件。');return;}
    const row=page.getByRole('row').filter({has:page.getByRole('cell',{name:event.traceId,exact:true})})
      .filter({has:page.getByRole('cell',{name:event.action,exact:true})}).first();
    await btn(row,'查看变更').click();
    const details=await page.locator('main .details pre').innerText();
    const exported=await request(ctx,'GET','/audit-logs/export?resourceId='+id);
    const observation=details+'\n'+JSON.stringify(event)+'\n'+exported.bytes.toString();
    const plaintext=observation.includes(secret), digest=/AQAAAA[A-Za-z0-9+/=]{50,}/.test(observation);
    await b.mark('P38-S01',ok(exported)&&!plaintext&&!digest,{eventId:event.id,action:event.action,trace:event.traceId,
      clearPasswordReturned:plaintext,passwordHashReturned:digest,exportStatus:exported.status});
  });
  const groupPath=key=>'/settings/system/'+key;
  const settings=async(key='security')=>{
    await go(page,h.base,'/settings/system?tab='+key);
    await page.getByRole('navigation',{name:'设置分组'}).waitFor();
    await page.locator('section.settings-panel fieldset').first().waitFor();
  };
  const preview=()=>tx(page,'POST',groupPath('security')+'/preview',()=>btn(page,'预览并保存').click());
  let securitySaved;
  await b.section('settings-five-groups',['P40-C01'],async()=>{
    await settings();const visited=[];
    for(const [key,label] of groups) {
      const nav=page.getByRole('navigation',{name:'设置分组'}), choice=btn(nav,new RegExp(label));
      if(await choice.getAttribute('aria-current')!=='page'){
        const [reply]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname===api+groupPath(key)),choice.click()]);
        if(!reply.ok())return;
      }
      const group=await read(ctx,groupPath(key));
      await page.locator('.settings-panel').getByRole('heading',{name:label,exact:true}).waitFor();
      visited.push({key,group:group.group,fieldCount:group.fields.length,visibleLabel:label,route:new URL(page.url()).search});
    }
    await b.mark('P40-C01',visited.length===5&&visited.every(x=>x.key===x.group&&x.fieldCount>0),{visited});
  });
  await b.section('settings-validation-confirmation',['P40-C03','P40-C04','P40-S01','P40-A01','P40-P01'],async()=>{
    await settings();const path=groupPath('security'), before=await read(ctx,path), ttl=page.getByLabel('Session TTL / 分钟',{exact:true});
    const change=before.values.sessionTtlMinutes===45?46:45;
    await ttl.fill('0');const invalid=await tx(page,'POST',path+'/validate',()=>btn(page,'校验配置结构').click());
    await ttl.fill(String(change));const valid=await tx(page,'POST',path+'/validate',()=>btn(page,'校验配置结构').click());
    const still=await read(ctx,path);
    await b.mark('P40-C03',invalid.status===422&&ok(valid)&&still.revision===before.revision,
      {invalid:responseFact(invalid),valid:responseFact(valid),before:before.revision,afterValidation:still.revision});
    const first=await preview();let dialog=page.getByRole('dialog',{name:'确认系统设置修改'});
    await dialog.waitFor();
    const diff=first.body?.differences?.find(d=>d.field==='sessionTtlMinutes');
    const ui=await dialog.locator('.settings-impact').innerText(), beforeConfirm=await read(ctx,path);
    await b.mark('P40-C04',ok(first)&&!!diff&&!!ui.trim()&&await dialog.getByText(String(change),{exact:true}).isVisible(),
      {oldTtl:before.values.sessionTtlMinutes,newTtl:change,affectedField:diff?.field,visibleImpacts:ui,impactCodes:first.body?.impacts});
    await h.shot(page,'gov-settings-confirmation');
    await btn(dialog,'取消').click();
    const cancelled=await read(ctx,path);
    await preview();dialog=page.getByRole('dialog',{name:'确认系统设置修改'});
    const commit=await tx(page,'PUT',path,()=>btn(dialog,'确认保存').click()), after=await read(ctx,path);
    securitySaved=ok(commit)&&after.values.sessionTtlMinutes===change&&after.revision>before.revision;
    await b.mark('P40-A01',securitySaved,{response:responseFact(commit),beforeRevision:before.revision,afterRevision:after.revision,savedTtl:after.values.sessionTtlMinutes});
    await b.mark('P40-S01',securitySaved&&cancelled.revision===before.revision&&beforeConfirm.revision===before.revision&&
      cancelled.values.sessionTtlMinutes===before.values.sessionTtlMinutes,
      {oldTtl:before.values.sessionTtlMinutes,beforeConfirmation:beforeConfirm.values.sessionTtlMinutes,afterCancel:cancelled.values.sessionTtlMinutes,
        afterConfirmed:after.values.sessionTtlMinutes,confirmedStatus:commit.status});
    const low=await h.login('viewer','/settings/system'), get=await request(low.ctx,'GET',path);
    const denied=await request(low.ctx,'POST',path+'/preview',{values:before.values},after.revision),
      blocked=await request(low.ctx,'PUT',path,{values:before.values,confirmationToken:'inapplicable'},after.revision);
    const lowButton=btn(low.page,'预览并保存');
    await b.mark('P40-P01',securitySaved&&forbidden(get)&&forbidden(denied)&&forbidden(blocked)&&(!await shown(lowButton)||await lowButton.isDisabled()),
      {platformSave:commit.status,viewerGet:responseFact(get),viewerPreview:responseFact(denied),viewerSave:responseFact(blocked)});
  });
  await b.section('settings-real-webhook-and-secret-reference',['P40-C02','P40-A02'],async()=>{
    await settings('notification');const path=groupPath('notification');
    const action=page.getByLabel('Webhook SecretRef 操作'), modes=await action.locator('option').evaluateAll(opts=>opts.map(o=>o.value));
    await page.getByLabel(/^Webhook URL/).fill(h.info.webhookUrl);
    await action.selectOption('Replace');const input=page.getByLabel('Webhook SecretRef 替换值');
    const secretAlias='vault://fixture/webhook';
    await input.fill(secretAlias);const masked=(await input.getAttribute('type'))==='password';
    await tx(page,'POST',path+'/preview',()=>btn(page,'预览并保存').click());
    const commit=await tx(page,'PUT',path,()=>btn(page.getByRole('dialog',{name:'确认系统设置修改'}),'确认保存').click());
    const current=await read(ctx,path);
    await b.mark('P40-C02',modes.join()==='Keep,Replace,Clear'&&masked&&ok(commit)&&
      current.values.webhookSecretRef?.hasConfiguredReference===true&&!JSON.stringify(current).includes(secretAlias),
      {operations:modes,maskedReplacement:masked,commit:responseFact(commit),readValue:current.values.webhookSecretRef,
        aliasInRead:JSON.stringify(current).includes(secretAlias)});
    if(!ok(commit))return;
    await btn(page,'发送 Webhook 测试').click();const ed=page.getByRole('dialog',{name:'发送 Webhook 测试'});
    const created=await tx(page,'POST',path+'/tests',()=>btn(ed,'确认发送测试').click());
    if(!idOK(created.body?.id))return;
    const id=created.body.id;let final,received;
    for(let index=0;index<30;index++){
      final=await read(ctx,path+'/tests/'+id);
      if(final.status==='Accepted'){
        const owner=h.info.owner;
        if(!idOK(owner))throw Error('Missing verified owner');
        const file=new URL('../../.runtime/product-counts-'+owner+'/governance-webhook-'+id+'.json',import.meta.url);
        received=await fs.readFile(file,'utf8').then(JSON.parse).catch(()=>null);
        if(received)break;
      }
      if(['Failed','Expired','Suppressed'].includes(final.status))break;
      await delay(350);
    }
    await ed.locator('.notification-receipt').waitFor();
    const ui=await ed.locator('.notification-receipt').innerText();
    const accepted=final.status==='Accepted'&&received?.owner===h.info.owner&&received.id===id&&received.tls&&received.signatureValid&&received.remoteAccepted;
    await b.mark('P40-A02',received?accepted:null,{test:responseFact(created),deliveryId:id,finalStatus:final.status,attempts:final.attemptCount,
      receiver:received?{receivedId:received.id,tls:received.tls,signatureValid:received.signatureValid,reply:received.replyCode,accepted:received.remoteAccepted}:null,uiHasId:ui.includes(id)},
      accepted?'点击测试配置后，平台显示投递结果，本机 HTTPS 接收端记录相同任务 ID、有效签名和接受回执。':'已提交测试，需核对工作进程和接收端回执。');
    await h.shot(page,'gov-settings-webhook');
  });
}
