import {useLayoutEffect,useRef,useState} from 'react';
import {useSession} from '../auth/SessionProvider';
import {useWorkspace} from '../Shell';
import {apiRequest} from '../api/client';
import type {TrafficNode} from './NodeTrafficControl';
import {OperationStatus,type GatewayOperation} from './OperationStatus';

type Props={
 node:TrafficNode & {eTag?:string;diagnostics?:{instanceId:string}};
 verified:boolean;
 reload:()=>void;
 detail?:boolean;
};

export function NodeConfigurationReload(props:Props){
 const {node,detail}=props,ws=useWorkspace(),session=useSession();
 const environment=ws.tree.environments.find(e=>e.id===node.environmentId);
 const project=environment&&ws.tree.projects.find(p=>p.id===environment.projectId);
 const scope=project?.organizationId&&ws.tree.organizations.some(o=>o.id===project.organizationId)
  ?{organizationId:project.organizationId,projectId:project.id,environmentId:node.environmentId}:undefined;
 if(!scope||(!detail&&ws.environmentId!==node.environmentId)||!session.can('gateway.read',scope)||!session.canAct('gateway.operate',scope))return null;
 const binding=JSON.stringify([session.user?.id,scope,node.id,node.instanceId,node.eTag]);
 return <ReloadAction key={binding} {...props} verified={props.verified&&ws.scopeReady}/>;
}

function ReloadAction({node,verified,reload,detail}:Props){
 const [receipt,setReceipt]=useState<GatewayOperation>(),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const pending=useRef<AbortController|null>(null);
 useLayoutEffect(()=>()=>{pending.current?.abort();},[]);
 const ready=verified&&node.enabled&&!node.offline&&!!node.instanceId&&node.diagnostics?.instanceId===node.instanceId&&!!node.eTag?.trim();
 const base='/gateway-nodes/'+node.id;
 async function submit(){
  if(!ready||pending.current)return;
  const controller=new AbortController();
  pending.current=controller;
  setBusy(true);setError('');setReceipt(undefined);
  try{
   const value=await apiRequest<GatewayOperation>(base+'/retry',{method:'POST',etag:node.eTag,signal:controller.signal});
   if(controller.signal.aborted)return;
   if(!value.id||value.nodeId!==node.id||value.instanceId!==node.instanceId)throw Error('操作回执与所选节点实例不符。');
   setReceipt(value);
   reload();
  }catch(e){
   if(!controller.signal.aborted)setError(e instanceof Error?e.message:'配置重新加载失败');
  }finally{
   if(!controller.signal.aborted){pending.current=null;setBusy(false);}
  }
 }
 return <>
  <button className={detail?'btn':'text-btn'} disabled={!ready||busy} onClick={submit}>{detail?'重试当前配置':'重新加载配置'}</button>
  {error&&<p role="alert" className="error">{error}</p>}
  {receipt&&<OperationStatus key={receipt.id} initial={receipt} path={base+'/operations/'+receipt.id}/>}
 </>;
}
