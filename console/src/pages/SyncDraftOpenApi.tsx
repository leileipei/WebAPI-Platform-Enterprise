import {useEffect,useState} from 'react';
import {apiRequest} from '../api/client';
import type {Version} from '../api/catalog';
import {Feedback,useRemote} from '../ui';

type OperationList={versionId:string;revision:number;operations:{id:string;method:string;path:string;supported:boolean}[]};
export function SyncDraftOpenApi({version,blocked,signal,reload}:{version:Version;blocked:boolean;signal:AbortSignal;reload:()=>void}){
 const remote=useRemote<OperationList>(version.openapiDocument?`/versions/${version.id}/sync-openapi/operations`:null,0,false,true,version.revision);
 const [selected,setSelected]=useState(''),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState('');
 const current=!remote.loading&&!remote.error&&remote.data?.versionId===version.id&&remote.data.revision===version.revision;
 const operations=current?remote.data!.operations.filter(op=>op.supported):[];
 const operation=operations.length===1?operations[0].id:operations.some(op=>op.id===selected)?selected:'';
 useEffect(()=>{setSelected('');setMessage('');setError('');},[version.id,version.revision]);
 async function sync(){
  if(blocked||busy||signal.aborted||!current||!operation)return;
  setBusy(true);setMessage('');setError('');
  try{
   const result=await apiRequest<{versionId:string;parameterCount:number;schemaCount:number}>(`/versions/${version.id}/sync-openapi`,{method:'POST',body:{operationId:operation},etag:`"${version.revision}"`,idempotencyKey:crypto.randomUUID(),signal});
   if(signal.aborted)return;
   if(result.versionId!==version.id)throw Error('返回的版本与当前草稿不符，请刷新工作区。');
   setMessage(`已同步 ${result.parameterCount} 个参数和 ${result.schemaCount} 个 Schema。`);reload();
  }catch(e){if(!signal.aborted)setError((e as Error).message);}
  finally{if(!signal.aborted)setBusy(false);}
 }
 return <>{operations.length>1&&<label>文档 Operation <select disabled={busy||blocked} value={selected} onChange={e=>setSelected(e.target.value)}><option value="">请选择</option>{operations.map(op=><option key={op.id} value={op.id}>{op.method+' '+op.path}</option>)}</select></label>}
  <button type="button" className="btn" disabled={blocked||busy||!operation} onClick={()=>void sync()}>从 OpenAPI 同步参数和 Schema</button>
  <Feedback {...remote}/>
  {!remote.loading&&!remote.error&&remote.data&&!current&&<span role="alert">草稿修订已变化，请刷新草稿后重试。<button type="button" className="btn" onClick={reload}>刷新草稿</button></span>}
  {current&&operations.length===0&&<span>文档中没有可同步的受支持操作。</span>}
  {message&&<span role="status">{message}</span>}{error&&<span role="alert" className="error">{error}</span>}</>;
}
