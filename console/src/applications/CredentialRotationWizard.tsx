import {useEffect,useRef,useState} from 'react';import {useSession} from '../auth/SessionProvider';import {useWorkspace} from '../Shell';import {useRemote} from '../ui';import type {CredentialUsagePage} from '../api/types';import {rotationStep,maskAccessKey,type RotationState,type RotationAck} from './rotation-state.mjs';import {credentialInstantTicks,credentialWindowState,usageCountText} from './application-state.mjs';
type RotationKey = {id:string;status:string;validFrom:string;expiresAt:string;bindingMode?:string;environmentId?:string|null};

function appliesToEnvironment(key:RotationKey, environmentId:string) {
  if (key.environmentId) return key.environmentId === environmentId && key.bindingMode !== 'LegacyGlobal';
  return key.bindingMode == null || key.bindingMode === 'LegacyGlobal';
}

function eligibleReplacement(old:RotationKey, key:RotationKey, environmentId:string, now:number) {
  if (old.id === key.id || !appliesToEnvironment(old,environmentId) || !appliesToEnvironment(key,environmentId)) return false;
  if (credentialWindowState(key,now).state !== 'Active') return false;
  if (old.status !== 'Revoked') return credentialWindowState(old,now).state === 'Active';
  // After revocation the first publication is historical. Its proof still comes from the server.
  const from=credentialInstantTicks(old.validFrom), end=credentialInstantTicks(old.expiresAt);
  const start=credentialInstantTicks(key.validFrom), expiry=credentialInstantTicks(key.expiresAt);
  return from!==null && end!==null && start!==null && expiry!==null && from<end && start<end && from<expiry;
}

type Proof=RotationAck&{current:boolean;verifiedAt:string};
const guid=(value:string|null)=>!!value&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)?value:null;
export function CredentialRotationWizard({application,credentials,oldId,onClose,onCreate,onRevoke}:{application:any;credentials:any[];oldId:string;onClose:()=>void;onCreate:(receive:(id:string)=>void,binding?:string)=>void;onRevoke:(credential:any)=>void}){
 const ws=useWorkspace(),{can}=useSession(),root=useRef<HTMLElement>(null),params=new URLSearchParams(location.search),resume=params.get('rotationOld')===oldId;
 const environments=ws.tree.environments.filter(e=>ws.tree.projects.some(p=>p.id===e.projectId&&p.organizationId===application.organizationId&&(!application.projectId||p.id===application.projectId))&&can('app.read',{organizationId:application.organizationId,projectId:e.projectId,environmentId:e.id}));
 const[environmentId,setEnvironment]=useState<string|null>(()=>resume?guid(params.get('rotationEnvironment')):environments.find(e=>e.id===ws.environmentId)?.id||null),[selectedId,setNew]=useState<string|null>(()=>resume&&credentials.some(k=>k.id===params.get('rotationNew'))?guid(params.get('rotationNew')):null),[firstChoice,setFirst]=useState<string|null>(()=>resume?guid(params.get('rotationFirst')):null),[secondChoice,setSecond]=useState<string|null>(()=>resume?guid(params.get('rotationSecond')):null),[consumer,setConsumer]=useState(false),[observed,setObserved]=useState(false);
 const environment=environments.find(e=>e.id===environmentId),scope=environment?{organizationId:application.organizationId,projectId:environment.projectId,environmentId:environment.id}:undefined,allowed=ws.scopeReady&&can('credential.manage',{organizationId:application.organizationId,projectId:application.projectId},true),readRelease=!!scope&&can('release.read',scope),old=credentials.find(k=>k.id===oldId),oldRevoked=old?.status==='Revoked';
 const now=Date.now();
 const candidates=old && environment
   ? credentials.filter(key=>eligibleReplacement(old,key,environment.id,now)) : [];
 const selected=candidates.find(key=>key.id===selectedId);
 const newId=selected?.id??null;
 const firstId=newId?firstChoice:null, secondId=newId?secondChoice:null;
 function choose(id:string|null){
   setNew(id);
   setFirst(null);
   setSecond(null);
 }
 useEffect(()=>{
   // A newly created key can arrive one detail reload after its creation receipt.
   if (!newId && selectedId && credentials.some(key=>key.id===selectedId)) choose(null);
 },[credentials,selectedId,newId]);
 useEffect(()=>{root.current?.focus();},[]);
 useEffect(()=>{const search=new URLSearchParams(location.search);for(const[key,value]of Object.entries({rotationOld:oldId,rotationEnvironment:environmentId,rotationNew:newId,rotationFirst:firstId,rotationSecond:secondId})){if(value)search.set(key,value);else search.delete(key);}history.replaceState(history.state,'',location.pathname+'?'+search);},[oldId,environmentId,newId,firstId,secondId]);
 useEffect(()=>{setConsumer(false);setObserved(false);},[oldId,environmentId,newId,firstId]);
 const releases=useRemote<any>(readRelease?`/environments/${environmentId}/releases?successfulOnly=true&pageSize=50`:null,5000,true);
 const proofPath=(release:string|null,stage:string)=>readRelease&&release&&newId&&environmentId?`/applications/${application.id}/credential-rollout?`+new URLSearchParams({environmentId,releaseId:release,newCredentialId:newId,oldCredentialId:oldId,stage}):null;
 const first=useRemote<Proof>(proofPath(firstId,'Overlap'),5000),second=useRemote<Proof>(oldRevoked?proofPath(secondId,'Revoked'):null,5000);
 const firstAck=!firstId||first.error?null:first.data&&(first.data.current||oldRevoked)?first.data:null,secondAck=!secondId||second.error?null:second.data?.current?second.data:null;
 const hour=new Date();
 hour.setUTCMinutes(0,0,0);
 const end=new Date(hour.getTime()+3600000);
 const usageParams=new URLSearchParams({from:hour.toISOString(),to:end.toISOString(),credentialId:oldId});
 if(newId && newId!==oldId) usageParams.append('credentialId',newId);
 if(environment) usageParams.set('environmentId',environment.id);
 const usage=useRemote<CredentialUsagePage>(environment?`/applications/${application.id}/credential-usage?${usageParams}`:null,15000);
 const result=usage.data;
 const currentUsage=!usage.error && environment && result?.visibleEnvironmentIds.includes(environment.id)
   && Date.parse(result.window.from)===hour.getTime() && Date.parse(result.window.to)===end.getTime() ? result : undefined;
 const row=(id:string|null)=>currentUsage?.page.items.find(x=>x.credentialId===id);
 const usageState=currentUsage && row(oldId) && row(newId) ? currentUsage.coverage.state : 'Unknown';
 const state:RotationState={oldCredentialId:oldId,newCredentialId:newId,environmentId,firstReleaseId:firstId,secondReleaseId:secondId,firstAck,secondAck,consumerConfirmed:consumer,usageState:observed?usageState:null,oldRevoked};const step=rotationStep(state);
 const labels={choose:'选择旧凭证与环境',create:'创建重叠的新凭证',publish:'第一次发布与双网关确认',consumer:'人工确认消费方迁移',observe:'观察两枚凭证统计',revoke:'确认风险并撤销旧凭证',republish:'第二次发布与双网关确认',done:'当前运行配置已确认'};
 function replacementReady(){
   return !!(scope && selected && old && allowed && eligibleReplacement(old,selected,scope.environmentId,Date.now()));
 }
 function publish(){
   if(scope && replacementReady() && can('release.create',scope,true))ws.selectScope(scope,'/apis');
 }
 function close(){const search=new URLSearchParams(location.search);for(const key of ['rotationOld','rotationEnvironment','rotationNew','rotationFirst','rotationSecond'])search.delete(key);history.replaceState(history.state,'',location.pathname+(search.size?'?'+search:''));onClose();}
 return <section ref={root} tabIndex={-1} className="card wp4-rotation" aria-label="凭证轮换向导"><div className="ob-card-head"><div><h2>凭证轮换</h2><small>旧 Key {maskAccessKey(old?.accessKey)} · {labels[step]}</small></div><button className="btn" onClick={close}>收起向导</button></div><div className="notice">新建凭证不会自动上线；两次发布均沿用现有审批。导航返回会重新核验发布证明，消费方确认与统计观察需重新勾选。关闭向导保留已保存的凭证与发布记录。</div><div className="filter-bar"><label>目标环境<select aria-label="轮换目标环境" value={environmentId||''} onChange={e=>{setEnvironment(e.target.value||null);setFirst(null);setSecond(null);}}><option value="">请选择环境</option>{environments.map(e=><option value={e.id} key={e.id}>{e.name}</option>)}</select></label><label>新凭证<select aria-label="轮换新凭证" value={newId||''} onChange={e=>{choose(e.target.value||null);}}><option value="">请选择重叠有效的新凭证</option>{candidates.map(k=><option value={k.id} key={k.id}>{maskAccessKey(k.accessKey)}</option>)}</select></label>
 {environment && old && !appliesToEnvironment(old,environment.id) && <small role="alert">旧凭证不适用于目标环境，请切换环境。</small>}
 <button className="btn" disabled={!allowed||!environmentId} onClick={()=>environmentId&&onCreate(choose,old?.environmentId??undefined)}>创建新的重叠凭证</button></div>{!readRelease&&<div className="notice">选择环境后，还需要该环境的 release.read 权限才能核验发布状态。</div>}<div className="wp4-rotation-grid"><section className="card"><h3>1 · 重叠发布</h3><p>在目标环境发布原有 API，并核对既有授权与无关资源仍保留。</p><button className="btn" disabled={!allowed||!scope||!newId||!can('release.create',scope,true)} onClick={publish}>在所选环境打开发布流程</button><label>第一次发布<select aria-label="轮换第一次发布" value={firstId||''} disabled={!readRelease||!newId} onChange={e=>setFirst(e.target.value||null)}><option value="">选择发布记录</option>{(releases.data?.items||[]).map((r:any)=><option key={r.id} value={r.id}>{r.releaseNo} · {r.state}</option>)}</select></label>{firstId&&<a href={'/releases/'+firstId} target="_blank" rel="noopener">在新标签页查看发布与审批 →</a>}{firstAck?<p className="notice">{firstAck.current?'当前发布':'此前发布'}已匹配双网关：配置 {firstAck.configVersion} · 序列 {firstAck.deploymentSequence} · {firstAck.nodeIds.length} 节点。{!firstAck.current&&'此证明属于历史第一轮，不代表当前运行版本。'}</p>:<p className="muted">{first.error||'等待发布完成及真实快照、节点实例、版本和 Hash 一致。'}</p>}<label><input type="checkbox" disabled={!firstAck||!allowed} checked={consumer} onChange={e=>setConsumer(e.target.checked)}/> 我已协调消费方改用新 Key，并确认实际业务调用。</label></section><section className="card"><h3>2 · 观察与旧凭证退出</h3><p>当前小时（进行中）；缺报或零个已采集请求不能证明无使用。</p><dl>{[[oldId,'旧 Key'],[newId,'新 Key']].map(([id,label])=>{const value=row(id);return <div key={label||''}><dt>{label}</dt><dd>{usageCountText(value?.count,value?.coverage.state||'Unknown')}</dd></div>;})}</dl><label><input type="checkbox" disabled={!consumer||!allowed} checked={observed} onChange={e=>setObserved(e.target.checked)}/> 我已查看采集状态与缺报说明。</label><button className="btn danger" disabled={!allowed||step!=='revoke'||!old} onClick={()=>{if(replacementReady())onRevoke({...old,status:'Revoked'});}}>查看影响并撤销旧凭证</button>{oldRevoked&&<p className="notice">工作配置已撤销；第二次发布确认前，旧 Key 仍可能按此前快照调用。</p>}<label>第二次发布<select aria-label="轮换第二次发布" value={secondId||''} disabled={!readRelease||!oldRevoked||!newId} onChange={e=>setSecond(e.target.value||null)}><option value="">选择新的发布记录</option>{(releases.data?.items||[]).filter((r:any)=>r.id!==firstId).map((r:any)=><option key={r.id} value={r.id}>{r.releaseNo} · {r.state}</option>)}</select></label><button className="btn" disabled={!allowed||!newId||!oldRevoked||!scope||!can('release.create',scope,true)} onClick={publish}>打开第二次发布流程</button>{secondId&&<a href={'/releases/'+secondId} target="_blank" rel="noopener">查看第二次发布与审批 →</a>}{secondAck?<p className="notice">当前运行配置 {secondAck.configVersion} · 序列 {secondAck.deploymentSequence} 已匹配 {secondAck.nodeIds.length} 个节点。</p>:<p className="muted">{second.error||'第二轮必须证明旧凭证已不再有效、新凭证仍有效。'}</p>}</section></div>{step==='done'&&<div className="notice" role="status"><strong>轮换运行配置已确认</strong><p>当前快照不再允许旧凭证，新凭证处于有效窗口；请继续核对消费方业务结果。</p></div>}</section>;
}
