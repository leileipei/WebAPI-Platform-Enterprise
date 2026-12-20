import {useCredentialActors} from '../applications/useCredentialActors';
import {credentialCreateResult} from '../applications/credential-create-result.mjs';
import {FormalCredentialRotation, writeFormalRotationLocation} from '../applications/FormalCredentialRotation';
import {formalRotationScope, rotationGuid, type RotationCredential} from '../applications/formal-rotation-state.mjs';
import {useFormalRotationEligibility} from '../applications/useFormalRotationEligibility';
import {useEffect,useMemo,useReducer,useRef,useState} from 'react';import {useSession} from '../auth/SessionProvider';import {useWorkspace,allowNavigation,ScopeRetry} from '../Shell';import {apiRequest,ApiError} from '../api/client';import {Editor,Feedback,Pagination,useRemote,useUnsaved,type Field} from '../ui';import type {CredentialUsagePage} from '../api/types';import {credentialInstantTicks,credentialWindowState,usageCountText,visibleCredentialLastUsed} from '../applications/application-state.mjs';import {maskAccessKey} from '../applications/rotation-state.mjs';import {UsageNotice,usageTime} from '../applications/ApplicationOverview';import {CredentialImpactDialog} from '../applications/CredentialImpactDialog';import {CredentialRotationWizard} from '../applications/CredentialRotationWizard';import {tabFocusTarget} from '../editor-focus.mjs';
type ImpactPending={credential:any;request:any;etag:string;key:string;resolve:()=>void;reject:(error:unknown)=>void};
function SecretOnce({secret,close}:{secret:string;close:()=>void}){
 const root=useRef<HTMLDivElement>(null);useUnsaved(true);useEffect(()=>{const previous=document.activeElement as HTMLElement;root.current?.querySelector('input')?.focus();return()=>{if(previous?.isConnected)previous.focus();};},[]);
 return <div className="overlay"><div ref={root} className="dialog" role="dialog" aria-modal="true" aria-label="一次性凭证" tabIndex={-1} onKeyDown={e=>{if(e.key==='Escape'){e.preventDefault();close();}if(e.key==='Tab'){const items=[...e.currentTarget.querySelectorAll<HTMLElement>('button,input')];const next=tabFocusTarget(items,document.activeElement,e.shiftKey,e.currentTarget);if(next){e.preventDefault();next.focus();}}}}><h2>请保存 API Key</h2><p className="notice">关闭后无法再次读取完整 Secret。不要将凭证放入链接或截图。</p><input aria-label="一次性 API Key" value={secret} readOnly onFocus={e=>e.currentTarget.select()}/><footer><button className="btn primary" onClick={close}>我已保存，关闭</button></footer></div></div>;
}
const credentialStates = {
  Pending:{label:'待生效',tone:'amber'}, Active:{label:'有效期内',tone:'green'}, Expired:{label:'已过期',tone:'red'},
  Revoked:{label:'已撤销',tone:'red'}, Unknown:{label:'状态未知',tone:'amber'}
};
function CredentialTime({value}:{value?:string|null}) {
  if (typeof value !== 'string' || credentialInstantTicks(value) === null) return <>未知</>;
  return <time dateTime={value} title={value}>{new Date(value).toLocaleString('zh-CN',{hour12:false})}</time>;
}
const windowFields = [
  {key:'validFrom',input:'editedValidFrom',label:'生效时间'},
  {key:'expiresAt',input:'editedExpiresAt',label:'失效时间'}
];
function local(value:string) {
  if (credentialInstantTicks(value) === null) return '';
  const date = new Date(value);
  return new Date(+date - date.getTimezoneOffset() * 60000).toISOString().slice(0,16);
}
export function Credentials({application,rows,reload}:{application:any;rows:any[];reload:()=>void}){
 const ws=useWorkspace(),{can}=useSession(),scope={organizationId:application.organizationId,projectId:application.projectId},allowed=ws.scopeReady&&can('credential.manage',scope,true),auditAllowed=can('app.read',scope)&&can('audit.read',scope),[edit,setEdit]=useState<any>(),[secret,setSecret]=useState<string>(),[receiptNotice,setReceiptNotice]=useState(false),[impact,setImpact]=useState<ImpactPending>(),pending=useRef<ImpactPending|undefined>(undefined),created=useRef<((id:string)=>void)|undefined>(undefined),[rotation,setRotation]=useState<string|undefined>(()=>{const id=new URLSearchParams(location.search).get('rotationOld');return rows.some(r=>r.id===id)?id||undefined:undefined;}),[environment,setEnvironment]=useState('all'),[window,setWindow]=useState('24h'),[page,setPage]=useState(1);
 const currentHour=new Date();currentHour.setUTCMinutes(0,0,0);const from=new Date(+currentHour-(window==='7d'?7*86400000:window==='current'?0:86400000)),to=new Date(+currentHour+(window==='current'?3600000:0));
 const query=new URLSearchParams({from:from.toISOString(),to:to.toISOString(),page:String(page),pageSize:'50'});if(environment!=='all')query.set('environmentId',environment);
 const stats=useRemote<CredentialUsagePage>(can('app.read',scope)?`/applications/${application.id}/credential-usage?${query}`:null,15000);
 const environments=ws.tree.environments.filter(e=>ws.tree.projects.some(p=>p.id===e.projectId&&p.organizationId===application.organizationId&&(!application.projectId||p.id===application.projectId))&&can('app.read',{organizationId:application.organizationId,projectId:e.projectId,environmentId:e.id}));
 const writableEnvironments=environments.filter(e=>can('credential.manage',{...scope,projectId:e.projectId,environmentId:e.id},true));
 const mayCreate=ws.scopeReady&&(allowed||writableEnvironments.length>0);
 const canBind=(value:string)=>value==='global'?allowed:writableEnvironments.some(e=>e.id===value);
 const [formalOldId,setFormalOldId]=useState(()=>rotationGuid(new URLSearchParams(location.search).get('formalRotationOld')));
 const hasFormalScope=rows.some(row=>formalRotationScope(application,row,ws.tree,can));
 const formalEligibility=useFormalRotationEligibility(hasFormalScope?application.id:null);
 const allowedFormalScope=(row:RotationCredential|undefined)=>row&&formalEligibility.credentialIds?.has(row.id)?formalRotationScope(application,row,ws.tree,can):null;
 const formalOld=rows.find(row=>row.id===formalOldId),formalScope=allowedFormalScope(formalOld);
 const formalParams=new URLSearchParams(location.search);
 const formalInitialId=rotationGuid(formalParams.get('formalRotationOld'))===formalOldId?rotationGuid(formalParams.get('formalRotationId')):null;
 // Page the same credential snapshot with or without usage data. Access keys are ASCII.
 const ordered=useMemo(()=>[...rows].sort((a,b)=>{
   if(a.accessKey!==b.accessKey)return a.accessKey<b.accessKey?-1:1;
   return a.id===b.id?0:a.id<b.id?-1:1;
 }),[rows]);
 const pageKeys=ordered.slice((page-1)*50,page*50);
 const usage=stats.error||stats.data?.page.page!==page?undefined:stats.data;
 const byId=new Map(usage?.page.items.map(item=>[item.credentialId,item]));
 const changed=!!usage&&(usage.page.total!==ordered.length||usage.page.items.length!==pageKeys.length
   ||byId.size!==pageKeys.length||pageKeys.some(key=>!byId.has(key.id)));
 const credentialRows=pageKeys.map(key=>({key,usage:changed?undefined:byId.get(key.id)}));
 useEffect(()=>{
   if(page>1&&(page-1)*50>=rows.length)setPage(1);
 },[page,rows.length]);
 const [clockRevision, refreshClock] = useReducer((revision:number) => revision + 1, 0);
 const now = Date.now();
 const displayed = credentialRows.map(row => ({...row, window:credentialWindowState(row.key, now)}));
 const audit=useCredentialActors(auditAllowed?application.id:null,displayed.map(row=>row.key));
 const actorFallback=!auditAllowed?'无审计读取权限':audit.error?'审计读取失败':audit.loading?'读取中…':'未找到可见记录';
 // The wizard can select credentials outside the current usage page.
 const nextChangeAt = rotation
   ? rows.reduce((next,key) => Math.min(next,credentialWindowState(key,now).nextChangeAt ?? Infinity),Infinity)
   : displayed.reduce((next,row) => Math.min(next,row.window.nextChangeAt ?? Infinity), Infinity);
 useEffect(() => {
   const delay = Math.max(0, nextChangeAt - Date.now());
   const timer = Number.isFinite(delay) ? setTimeout(refreshClock, Math.min(delay, 2_147_483_647)) : undefined;
   document.addEventListener('visibilitychange', refreshClock);
   globalThis.addEventListener('focus', refreshClock);
   return () => {
     clearTimeout(timer);
     document.removeEventListener('visibilitychange', refreshClock);
     globalThis.removeEventListener('focus', refreshClock);
   };
 }, [nextChangeAt,clockRevision]);
 const fields:Field[]=windowFields.map(({key,input,label})=>({
   key:edit?.id?input:key,label,type:'datetime-local',required:true,
   originalInput:edit?.id ? draft=>local(draft[key]) : undefined
 }));
 if(!edit?.id)fields.unshift({key:'binding',label:'凭证使用范围',required:true,options:[...(allowed?[{value:'global',label:'应用全局（兼容凭证）'}]:[]),...writableEnvironments.map(e=>({value:e.id,label:(ws.tree.projects.find(p=>p.id===e.projectId)?.name??e.projectId)+' / '+e.name}))]});
 if(edit?.id)fields.push({key:'status',label:'状态',options:['Active','Revoked'].map(value=>({value,label:value}))});
 useEffect(()=>()=>{pending.current?.reject(new Error('凭证编辑已离开，未自动重放提交。'));pending.current=undefined;},[]);
 function finish(error?:unknown){const value=pending.current;pending.current=undefined;setImpact(undefined);if(error)value?.reject(error);else value?.resolve();}
 function startCreate(receive?:((id:string)=>void),target?:string){setReceiptNotice(false);created.current=receive;setEdit({binding:target??(allowed?'global':writableEnvironments[0]?.id),validFrom:local(new Date().toISOString()),expiresAt:local(new Date(Date.now()+30*86400000).toISOString())});}
 function startEdit(value:any){created.current=undefined;setEdit(value);}
 function closeFormal(){writeFormalRotationLocation(null);setFormalOldId(null);}
 function openOrdinary(id:string){if(formalOldId){if(!allowNavigation())return;closeFormal();}setRotation(id);}
 return <>{receiptNotice&&<div className="notice" role="status">凭证已创建，本次重试只返回记录，完整 Secret 无法再次获取。若首次响应未保存，请核对凭证列表，按现有撤销流程处理后再明确创建新凭证。</div>}<div className="filter-bar"><button className="btn primary" disabled={!mayCreate} onClick={()=>startCreate()}>＋ 创建凭证</button><span>Secret 仅创建成功时展示一次。表格只显示 AK 后四位。</span><button className="btn" onClick={()=>{formalEligibility.refreshEligibility();reload();stats.reload();audit.reload();}}>刷新</button></div><div className="filter-bar"><label>统计环境<select aria-label="凭证统计环境" value={environment} onChange={e=>{if(allowNavigation()){setEnvironment(e.target.value);setPage(1);}}}><option value="all">可见环境合计</option>{environments.map(e=><option key={e.id} value={e.id}>{e.name}</option>)}</select></label><label>窗口<select aria-label="凭证统计窗口" value={window} onChange={e=>{if(allowNavigation()){setWindow(e.target.value);setPage(1);}}}><option value="24h">过去 24 个完整小时</option><option value="7d">过去 7 天完整小时</option><option value="current">当前小时 · 进行中</option></select></label></div><Feedback {...stats}/>
 {changed&&<div className="error" role="alert">凭证列表与统计记录不一致，当前页统计已隐藏。请刷新凭证列表。</div>}
 {usage&&<UsageNotice coverage={usage.coverage}/>}<div className="table-wrap"><table className="wp4-credential-table"><thead><tr><th>Access Key</th><th>工作配置状态<small className="wp4-subline">按浏览器时间</small></th><th>有效窗口</th><th>最近已知使用</th><th>窗口认证次数</th><th>可信操作人</th><th>操作</th></tr></thead><tbody>{displayed.map(({key:r,usage:item,window})=>{
 const actor=audit.data?.get(r.id);
 const {label,tone}=credentialStates[window.state];
 return <tr key={r.id}><td><code>{maskAccessKey(r.accessKey)}</code><small className="wp4-subline">修订 {r.revision}</small></td><td><span className={'badge ' + tone}>{label}</span></td>
 <td><CredentialTime value={r.validFrom}/><small className="wp4-subline">至 <CredentialTime value={r.expiresAt}/></small></td><td>{usageTime(visibleCredentialLastUsed(item))}</td><td>{usageCountText(item?.count,item?.coverage.state||'Unknown')}<small className="wp4-subline">{environment==='all'?'可见环境合计':'所选环境'}</small></td><td><small>创建：{actor?.createdBy?.slice(0,8)||actorFallback}</small><small className="wp4-subline">撤销：{actor?.revokedBy?.slice(0,8)||actorFallback}</small></td><td><button disabled={!allowed} className="text-btn" onClick={()=>startEdit(r)}>有效期 / 撤销</button><button disabled={!allowed||r.status==='Revoked'} className="text-btn" onClick={()=>openOrdinary(r.id)}>轮换</button>
 {allowedFormalScope(r)&&<button disabled={!ws.scopeReady} className="text-btn" onClick={()=>{if(allowNavigation())setFormalOldId(r.id);}}>正式轮换</button>}</td></tr>;})}</tbody></table>{!displayed.length&&!changed&&<div className="empty">当前页暂无凭证</div>}</div><Pagination remote={{data:{total:ordered.length,pageSize:50},page,setPage,loading:stats.loading}}/>{formalOld&&formalScope&&<FormalCredentialRotation key={formalOld.id} old={formalOld} credentials={rows}
 environmentName={ws.tree.environments.find(e=>e.id===formalScope.environmentId)?.name??formalOld.environmentId}
 initialRotationId={formalInitialId} onClose={closeFormal} onAccessDenied={()=>{closeFormal();formalEligibility.refreshEligibility();}} onChanged={()=>{reload();stats.reload();audit.reload();}}/>}
 {rotation&&!formalScope&&<CredentialRotationWizard key={rotation} application={application} credentials={rows} oldId={rotation} onClose={()=>setRotation(undefined)} onCreate={startCreate} onRevoke={startEdit}/>}{edit&&<Editor title={edit.id?'编辑凭证窗口':'创建凭证'} fields={fields} initial={edit} allowed={edit.id?allowed:mayCreate} maySave={value=>!!edit.id||canBind(value.binding)} help={ws.scopeReady?undefined:<ScopeRetry/>} close={()=>{setEdit(undefined);created.current=undefined;}} loadLatest={edit.id?()=>apiRequest(`/credentials/${edit.id}`):undefined}
 adoptLatest={(draft,latest)=>({...draft,validFrom:latest.validFrom,expiresAt:latest.expiresAt})}
 save={async(value,key,fresh)=>{if(edit.id){
   const body={validFrom:value.editedValidFrom??value.validFrom,expiresAt:value.editedExpiresAt??value.expiresAt,status:value.status};
   const from=credentialInstantTicks(body.validFrom),end=credentialInstantTicks(body.expiresAt);
   if(from===null||end===null||end<=from)throw new Error('有效期结束必须晚于开始时间。');
   const etag=`"${fresh?.revision??edit.revision}"`;try{await apiRequest(`/credentials/${edit.id}`,{method:'PUT',body,etag,idempotencyKey:key});}catch(error){if(!(error instanceof ApiError)||error.status!==409||!['credential_impact_confirmation_required','credential_impact_changed'].includes(error.code||''))throw error;await new Promise<void>((resolve,reject)=>{const request={credential:edit,request:body,etag,key,resolve,reject};pending.current=request;setImpact(request);});}}else{if(!mayCreate||!canBind(value.binding))throw Error('凭证使用范围已变更，请重新选择。');const result=await apiRequest<any>(`/applications/${application.id}/credentials`,{method:'POST',body:{validFrom:value.validFrom,expiresAt:value.expiresAt,...(value.binding==='global'?{}:{environmentId:value.binding})},idempotencyKey:key});const outcome=credentialCreateResult(result);setSecret(outcome.apiKey??undefined);setReceiptNotice(outcome.secretUnavailable);created.current?.(outcome.credentialId);}reload();stats.reload();audit.reload();}}/>}{impact&&<CredentialImpactDialog credential={impact.credential} request={impact.request} etag={impact.etag} idempotencyKey={impact.key} allowed={allowed} onDone={()=>finish()} onCancel={()=>finish(new Error('已取消风险确认，编辑输入仍保留。'))} onFatal={finish}/>} {secret&&<SecretOnce secret={secret} close={()=>setSecret(undefined)}/>}</>;
}
