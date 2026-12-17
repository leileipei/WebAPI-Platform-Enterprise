import {useEffect,useReducer,useState} from 'react';
import {apiRequest} from '../api/client';
import type {Page} from '../api/types';
import {useSession} from '../auth/SessionProvider';
import {collectCredentialActors,type CredentialActors} from './application-state.mjs';

type Key={id:string;applicationId:string;status:string;revokedAt?:string|null};
type Result={identity:string;data?:Map<string,CredentialActors>;error?:boolean};

async function readActors(applicationId:string,targets:Omit<Key,'applicationId'>[],signal:AbortSignal){
 const actors=new Map<string,CredentialActors>();
 const revokedAtById=new Map<string,string|null>();
 for(const key of targets){
  actors.set(key.id,{createdBy:null,revokedBy:null});
  if(key.status==='Revoked')revokedAtById.set(key.id,key.revokedAt??null);
 }
 // Pages are newest first. Keep only actor IDs, and bound the scan by the first response.
 let lastPage=1;
 for(let page=1;page<=lastPage;page++){
  const result=await apiRequest<Page<unknown>>(`/applications/${applicationId}/audit?page=${page}&pageSize=100`,
   {signal,isCurrentRead:()=>!signal.aborted});
  signal.throwIfAborted();
  if(!Array.isArray(result.items)||result.page!==page||!Number.isInteger(result.pageSize)||result.pageSize<1||!Number.isSafeInteger(result.total)||result.total<0)
   throw new Error('审计分页信息无效');
  if(page===1)lastPage=Math.ceil(result.total/result.pageSize);
  collectCredentialActors(applicationId,actors,result.items,revokedAtById);
  if([...actors].every(([id,a])=>a.createdBy&&(!revokedAtById.has(id)||a.revokedBy)))break;
  if(page*result.pageSize>=result.total||result.items.length<result.pageSize)break;
 }
 return actors;
}

export function useCredentialActors(applicationId:string|null,keys:Key[]){
 const {user}=useSession();
 const [revision,reload]=useReducer(n=>n+1,0);
 const [result,setResult]=useState<Result>();
 // Usage polling replaces the row objects. Only a change to the lookup should restart it.
 const targets=JSON.stringify(keys.filter(k=>k.applicationId===applicationId).map(({id,status,revokedAt})=>({id,status,revokedAt})));
 const identity=JSON.stringify([applicationId,targets,revision,user?.id,user?.permissions,user?.rolePermissions,user?.scopes,user?.isPlatformAdministrator]);
 useEffect(()=>{
  if(!applicationId||targets==='[]'){setResult(undefined);return;}
  const controller=new AbortController();
  const {signal}=controller;
  void readActors(applicationId,JSON.parse(targets),signal).then(
   data=>{if(!signal.aborted)setResult({identity,data});},
   ()=>{if(!signal.aborted)setResult({identity,error:true});}
  );
  return ()=>controller.abort();
 },[identity,applicationId,targets]);
 const current=result?.identity===identity?result:undefined;
 return {data:current?.data,error:current?.error,loading:!!applicationId&&targets!=='[]'&&!current,reload};
}
