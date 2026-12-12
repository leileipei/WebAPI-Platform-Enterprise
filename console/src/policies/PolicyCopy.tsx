import {useLayoutEffect,useRef,useState} from 'react';
import {navigate,useWorkspace} from '../Shell';
import {useSession} from '../auth/SessionProvider';
import {Editor} from '../ui';
import {policyRequest,type PolicyDto} from '../api/policies';
import {policyCopyTargets} from './advanced-policy-state.mjs';

type Props={source:PolicyDto;editor?:boolean;disabled?:boolean};

export function PolicyCopy(props:Props){
 const {source}=props,ws=useWorkspace(),session=useSession();
 const sourceScope={organizationId:source.organizationId,projectId:source.projectId};
 if(!ws.scopeReady||source.organizationId!==ws.organizationId||source.projectId&&source.projectId!==ws.projectId||
    !session.can('policy.read',sourceScope)||!policyCopyTargets(session.can,ws).length)return null;
 const binding=JSON.stringify([session.user?.id,ws.organizationId,ws.projectId,source.id,source.versionNo]);
 return <CopyAction key={binding} {...props}/>;
}

function CopyAction({source,editor,disabled}:Props){
 const ws=useWorkspace(),{can}=useSession(),[open,setOpen]=useState(false);
 const active=useRef(false);
 useLayoutEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
 const targets=policyCopyTargets(can,ws),preferred=source.projectId?'project':'organization';
 return <>
  <button type="button" className={editor?'btn':'text-btn'} disabled={disabled}
    title={disabled?'请先保存或放弃修改，再复制已保存的策略。':undefined} onClick={()=>setOpen(true)}>复制</button>
  {open&&<Editor explicitSubmitOnly allowed={!disabled&&targets.length>0} title="复制策略"
    fields={[{key:'name',label:'新策略名称',required:true},{key:'target',label:'目标范围',required:true,options:targets}]}
    initial={{name:source.name+' 副本',target:targets.some(t=>t.value===preferred)?preferred:targets[0]?.value}}
    close={()=>setOpen(false)} help="复制已保存的配置，创建新 ID。绑定和修订不会复制。"
    save={async(v,key)=>{
     if(!active.current||disabled||!targets.some(t=>t.value===v.target))throw Error('请重新核对策略与目标范围的写权限。');
     const copy=await policyRequest.copy(source.id,v.name,v.target==='organization'?null:ws.projectId,key);
     if(active.current){setOpen(false);navigate('/policies/'+copy.id,true);}
    }}/>}
 </>;
}
