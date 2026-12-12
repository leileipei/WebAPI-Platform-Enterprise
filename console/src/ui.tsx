import {tabFocusTarget,recoveryFocusTarget} from './editor-focus.mjs';
import {editorMaySubmit,editorMayImplicitlySubmit} from './editor-state.mjs';import {useEffect,useMemo,useRef,useState,type ReactNode} from 'react';import {apiRequest,ApiError} from './api/client';import {useSession} from './auth/SessionProvider';import {readAllPages,withPage} from './api/paging.mjs';
export function useRemote<T>(path:string|null,interval=0,allPages=false,revalidateOnSessionRefresh=false,resourceRevision?:number){
 const {user}=useSession();const authority=user?user.id+JSON.stringify(user.permissions)+JSON.stringify(user.scopes):'anonymous';
 const sessionToVerify=revalidateOnSessionRefresh?user:null;
 const requested=useMemo(()=>({sessionToVerify,resourceRevision}),[sessionToVerify,resourceRevision]);
 const [verified,setVerified]=useState(requested);
 const[data,setData]=useState<T>(),[error,setError]=useState(''),[errorStatus,setErrorStatus]=useState<number>(),[loading,setLoading]=useState(true),[updated,setUpdated]=useState<Date>(),[tick,setTick]=useState(0);
 const previous=useRef<string|undefined>(undefined);
 useEffect(()=>{
  const identity=JSON.stringify([path,authority]);const controller=new AbortController();
  if(previous.current!==identity){setData(undefined);setUpdated(undefined);previous.current=identity;}
  setError('');setErrorStatus(undefined);setLoading(true);if(!path){setLoading(false);setVerified(requested);return;}
  let latestRequest=0,lastAppliedRequest=0;
  const load=async()=>{
   // One poll may overtake a slow read. Give that newer read time to finish.
   if(latestRequest-lastAppliedRequest>=2)return;
   const request=++latestRequest;
   const isCurrent=()=>request===latestRequest&&!controller.signal.aborted;
   // Reads triggered by a session refresh consume their own denial without starting another refresh.
   const options={signal:controller.signal,refreshPermissionsOnDenied:!revalidateOnSessionRefresh,isCurrentRead:interval?isCurrent:undefined};
   try{
    const result=await (allPages?readAllPages(apiRequest,path,options):apiRequest<T>(path,options));
    if(!isCurrent())return;
    setData(result);setError('');setErrorStatus(undefined);setUpdated(new Date());
   }catch(e){
    if(!isCurrent())return;
    if(e instanceof ApiError&&[401,403,404].includes(e.status)){setData(undefined);setUpdated(undefined);}
    setError((e as Error).message);setErrorStatus(e instanceof ApiError?e.status:undefined);
   }
   lastAppliedRequest=request;
   setLoading(false);setVerified(requested);
  };
  void load();const timer=interval?setInterval(load,interval):undefined;
  return()=>{controller.abort();if(timer)clearInterval(timer);};
 },[path,tick,interval,authority,allPages,revalidateOnSessionRefresh,requested]);
 return{data,error,errorStatus,loading:loading||requested!==verified,updated,reload:()=>setTick(t=>t+1)};
}
export function usePaged(path:string|null,interval=0){
 const[page,setPage]=useState(1);useEffect(()=>setPage(1),[path]);
 const remote=useRemote<any>(path?withPage(path,page):null,interval);
 useEffect(()=>{if(remote.data&&page>1&&page>Math.max(1,Math.ceil(remote.data.total/remote.data.pageSize)))setPage(1);},[remote.data,page]);
 return {...remote,page,setPage};
}
export function Pagination({remote}:{remote:{data?:any;page:number;setPage:(page:number)=>void;loading:boolean}}){const size=remote.data?.pageSize||50,total=remote.data?.total||0;return <div className="pagination"><span>共 {total} 条 · 每页 {size} 条</span><div><button disabled={remote.loading||remote.page<=1} onClick={()=>remote.setPage(remote.page-1)}>上一页</button><span>{remote.page}</span><button disabled={remote.loading||remote.page*size>=total} onClick={()=>remote.setPage(remote.page+1)}>下一页</button></div></div>;}
export function useUnsaved(dirty:boolean,blocked?:()=>void){
 const callback=useRef(blocked);callback.current=blocked;
 useEffect(()=>{const guard=(e:BeforeUnloadEvent)=>{if(dirty){e.preventDefault();e.returnValue='';}};const navigation=(e:Event)=>{if(dirty){e.preventDefault();callback.current?.();}};window.addEventListener('beforeunload',guard);window.addEventListener('app-navigation',navigation);return()=>{window.removeEventListener('beforeunload',guard);window.removeEventListener('app-navigation',navigation);};},[dirty]);
}
export function Status({value}:{value:unknown}){const text=String(value??'—');return <span className={'badge '+(['Active','Published','Succeeded','Applied','Ready'].includes(text)?'green':['Failed','Disabled','Rejected','Offline'].includes(text)?'red':['WaitingApproval','PendingApproval','Publishing','Building','Draft'].includes(text)?'amber':'blue')}>{text}</span>;}
export function Feedback({loading,error,updated}:{loading:boolean;error:string;updated?:Date}){return <>{loading&&<p className="empty" role="status">正在读取服务端数据…</p>}{error&&<div className="error" role="alert">{error}{updated&&'　最后读取：'+updated.toLocaleTimeString()+'，当前数据可能已过时。'}</div>}</>;}
export function Table({rows,columns,actions}:{rows:Record<string,any>[];columns:[string,string][];actions?:(row:any)=>ReactNode}){return <div className="table-wrap"><table><thead><tr>{columns.map(([key,title])=><th key={key}>{title}</th>)}{actions&&<th>操作</th>}</tr></thead><tbody>{rows.map((row,i)=><tr key={row.id||row.configVersion||i}>{columns.map(([key])=><td key={key}>{key==='status'?<Status value={row[key]}/>:typeof row[key]==='boolean'?(row[key]?'是':'否'):Array.isArray(row[key])?row[key].join('、'):String(row[key]??'—')}</td>)}{actions&&<td className="row-actions">{actions(row)}</td>}</tr>)}</tbody></table>{!rows.length&&<div className="empty">暂无记录</div>}</div>;}
type FormValues = Record<string,any>;
export type Field={key:string;label:string;type?:string;required?:boolean;options?:{value:string;label:string}[];help?:string;
  // Display this value while the input has no override. Restoring it clears the override.
  originalInput?:(draft:FormValues)=>string};
export function Editor({title,fields,initial={},save,close,loadLatest,adoptLatest,help='保存至工作配置，发布后才影响网关',renderFields,drawer=false,explicitSubmitOnly=false,allowed=true,conflictStatuses=[412],maySave,confirmSave}:{drawer?:boolean;confirmSave?:(draft:FormValues,latest?:FormValues)=>string|undefined;maySave?:(value:Record<string,any>)=>boolean;conflictStatuses?:number[];explicitSubmitOnly?:boolean;allowed?:boolean;renderFields?:(value:Record<string,any>,change:(key:string,value:any)=>void)=>ReactNode;help?:ReactNode;title:string;fields:Field[];initial?:Record<string,any>;save:(value:Record<string,any>,key:string,fresh?:{revision?:number;eTag?:string})=>Promise<unknown>;close:()=>void;loadLatest?:()=>Promise<Record<string,any>>;adoptLatest?:(draft:FormValues,latest:FormValues,base:FormValues)=>FormValues}){
 const adoptedBase=useRef(initial);
 const[value,setValue]=useState(initial),[error,setError]=useState(''),[conflict,setConflict]=useState(false),[busy,setBusy]=useState(false),[dirty,setDirty]=useState(false),[latest,setLatest]=useState<Record<string,any>>(),[fresh,setFresh]=useState<{revision?:number;eTag?:string}>(),[invalid,setInvalid]=useState(false),[discard,setDiscard]=useState(false);const session=useSession();const key=useRef(crypto.randomUUID());const oldFocus=useRef<HTMLElement|null>(null);const editorRoot=useRef<HTMLFormElement>(null);
 const latestRequest=useRef(0);
 const [confirmation,setConfirmation]=useState<{key:string;message:string}>();
 const submitting=useRef(false);
 async function readLatest(){
  if(!loadLatest||!allowed)return;
  const request=++latestRequest.current;
  setLatest(undefined);
  try{
   const result=await loadLatest();
   if(request===latestRequest.current){setLatest(result);setError('');}
  }catch(e){if(request===latestRequest.current)setError((e as Error).message);}
 }
 const focusItems=(root:HTMLElement)=>[...root.querySelectorAll<HTMLElement>('input:not(:disabled):not([type=hidden]),select:not(:disabled),textarea:not(:disabled),button:not(:disabled),a[href]')].filter(item=>item.tabIndex>=0&&item.getClientRects().length>0);
 useEffect(()=>{oldFocus.current=document.activeElement as HTMLElement;const root=editorRoot.current;if(root)(root.querySelector<HTMLElement>('input:not(:disabled):not([type=hidden]),select:not(:disabled),textarea:not(:disabled)')||focusItems(root)[0]||root).focus();return()=>{if(oldFocus.current?.isConnected)oldFocus.current.focus();};},[]);
 useEffect(()=>{const root=editorRoot.current;if(!root)return;const trap=root.querySelector<HTMLElement>('[role=alertdialog]')||root,items=focusItems(trap);const next=discard||confirmation?items[0]||root:recoveryFocusTarget(items,document.activeElement,root);next?.focus();},[discard,confirmation,busy,invalid,conflict,latest,session.error]);
 useUnsaved(dirty,()=>setError('仍有未保存的修改，请先保存或关闭表单。'));
 const change=(f:Field,v:any)=>{
  setValue(old=>({...old,[f.key]:f.originalInput && v===f.originalInput(old) ? undefined : v}));
  setDirty(true);setConfirmation(undefined);key.current=crypto.randomUUID();
 };
 function adoptRevision(){
  if(!latest)return;
  if(adoptLatest){
   const base=adoptedBase.current;
   adoptedBase.current=latest;
   setValue(draft=>adoptLatest(draft,latest,base));
  }
  setFresh({revision:latest.revision??latest.workingRevision??latest.application?.revision,eTag:latest.eTag});
  setConflict(false);key.current=crypto.randomUUID();
 }
 async function submit(confirmedKey?:string){
  if(submitting.current||!editorMaySubmit({authorized:allowed&&!session.error,invalid,busy,conflict,discard})||maySave?.(value)===false)return;
  if(confirmedKey && (confirmedKey!==key.current || confirmedKey!==confirmation?.key))return;
  setError('');
  try{
   const body={...value};
   for(const f of fields){
    if(f.type==='json')body[f.key]=JSON.parse(value[f.key]||'null');
    if(f.type==='number')body[f.key]=Number(value[f.key]||0);
    if(f.type==='datetime-local'&&value[f.key])body[f.key]=new Date(value[f.key]).toISOString();
   }
   const message=confirmSave?.(body,fresh?latest:undefined);
   if(message && (!confirmedKey || confirmation?.message!==message)){
    setConfirmation({key:key.current,message});
    return;
   }
   if(confirmedKey && !message){setConfirmation(undefined);return;}
   submitting.current=true;
   setBusy(true);
   setConfirmation(undefined);
   await save(body,key.current,fresh);
   setDirty(false);
   close();
  }catch(e){
   setError((e as Error).message);
   const revisionChanged=e instanceof ApiError&&conflictStatuses.includes(e.status);
   setConflict(revisionChanged);
   if(revisionChanged){++latestRequest.current;setLatest(undefined);setFresh(undefined);}
   if(e instanceof ApiError&&[403,404].includes(e.status)){setInvalid(true);setDirty(false);setError('资源或权限已失效，已停止提交。请刷新会话后重新打开。');}
  }finally{submitting.current=false;setBusy(false);}
 }
 return <div className={drawer?"overlay editor-drawer":"overlay"}><form ref={editorRoot} className={renderFields?"dialog permission-dialog":"dialog"} role="dialog" tabIndex={-1} aria-modal="true" aria-label={title} onSubmit={e=>{e.preventDefault();if(!confirmation)void submit();}} onKeyDown={e=>{if(!editorMayImplicitlySubmit({explicitSubmitOnly,key:e.key,tag:(e.target as HTMLElement).tagName})){e.preventDefault();return;}if(e.key==='Escape'){e.preventDefault();if(!busy){if(confirmation)setConfirmation(undefined);else if(discard)setDiscard(false);else if(dirty)setDiscard(true);else close();}}if(e.key==='Tab'){const trap=e.currentTarget.querySelector<HTMLElement>('[role=alertdialog]')||e.currentTarget;const next=tabFocusTarget(focusItems(trap),document.activeElement,e.shiftKey,e.currentTarget);if(next){e.preventDefault();next.focus();}}}}><header><h2>{title}</h2><button type="button" className="text-btn" disabled={busy||!!confirmation} onClick={()=>{if(dirty)setDiscard(true);else close();}}>关闭</button></header><fieldset className="form-grid" disabled={!allowed||busy||invalid||discard||!!confirmation}>{renderFields?renderFields(value,(key,v)=>change({key,label:key},v)):fields.map(f=><label key={f.key}>{f.label}{f.required&&' *'}{f.type==='checkbox'?<input type="checkbox" checked={!!value[f.key]} onChange={e=>change(f,e.target.checked)}/>:f.options?<select required={f.required} value={value[f.key]??''} onChange={e=>change(f,e.target.value)}><option value="">请选择</option>{f.options.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</select>:['json','textarea'].includes(f.type||'')?<textarea required={f.required} rows={f.type==='json'?9:4} value={value[f.key]??''} onChange={e=>change(f,e.target.value)}/>:<input required={f.required} type={f.type||'text'} value={value[f.key]??f.originalInput?.(value)??''} onChange={e=>change(f,e.target.value)}/>}<small>{f.help}</small></label>)}</fieldset>
 {confirmation&&<div className="notice" role="alertdialog" aria-modal="true" aria-label="确认保存变更">
  <p>{confirmation.message}</p>
  <button type="button" className="btn" onClick={()=>setConfirmation(undefined)}>取消</button>
  <button type="button" className="btn danger" disabled={!allowed||!!session.error||busy} onClick={()=>void submit(confirmation.key)}>确认保存</button>
 </div>}
 {discard&&<div className="notice" role="alertdialog" aria-label="放弃未保存的修改"><p>放弃后，这些修改不会保存。</p><button type="button" className="btn" onClick={()=>setDiscard(false)}>继续编辑</button><button type="button" className="btn danger" onClick={()=>{setDirty(false);close();}}>确认放弃</button></div>}{error&&<div role="alert" className="error">{error}</div>}{conflict&&<div className="notice">你的输入已保留。先查看服务器最新内容，再决定如何合并。{loadLatest&&<button type="button" className="text-btn" disabled={!allowed} onClick={readLatest}>查看最新内容</button>}{latest&&<><Details value={latest}/><button type="button" className="btn" disabled={!allowed||(!latest.revision&&!latest.workingRevision&&!latest.application?.revision&&!latest.eTag)} onClick={adoptRevision}>保持我的输入，采用最新修订</button></>}</div>}<footer>{allowed&&<button className="btn primary" disabled={busy||invalid||!!session.error||discard||!!confirmation||conflict||maySave?.(value)===false}>{busy?'保存中…':'保存'}</button>}<span>{help}</span></footer></form></div>;
}
export function Details({value}:{value:unknown}){return <pre className="code">{JSON.stringify(value,null,2)}</pre>;}
