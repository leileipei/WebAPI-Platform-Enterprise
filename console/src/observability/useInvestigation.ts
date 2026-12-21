import {useEffect,useRef,useState} from 'react';import {useWorkspace,navigate} from '../Shell';import {useSession} from '../auth/SessionProvider';import {ApiError} from '../api/client';import type {ObservationEnvelope,ObservationScopeRequest,TimeRange} from '../api/observability';import {readObservationLink,hasInvalidObservationFilter,serializeObservationSearch,observationRange,createObservationGate,type ObservationSearch} from './query-state.mjs';import {updateInvestigationSearch,createCursorTrail} from './investigation-state.mjs';
export function useInvestigation<T>({search,path,permission,ip='',load}:{search:string;path:string;permission:string;ip?:string;load:(scope:ObservationScopeRequest,range:TimeRange,query:ObservationSearch,signal:AbortSignal)=>Promise<ObservationEnvelope<T>>}){
 const ws=useWorkspace(),session=useSession(),{query,invalid,resetRequired}=readObservationLink(search,path==='/observability/logs'?'logs':'traces'),gate=useRef(createObservationGate()),trail=useRef(createCursorTrail()),[tick,setTick]=useState(0);
 const scope:ObservationScopeRequest={organizationId:ws.organizationId,projectId:ws.projectId,environmentId:query.all?null:ws.environmentId,allAccessibleEnvironments:!!query.all};const authority=JSON.stringify([session.user?.id,session.user?.permissions,session.user?.scopes,session.error]);
 const allowed=!!ws.projectId&&!session.error&&!!(query.all?session.user?.permissions.includes(permission):session.can(permission,ws.scope));const identity=JSON.stringify([scope,query,invalid,ip,authority]),trailKey=JSON.stringify([scope,{...query,cursor:undefined,page:undefined},ip,authority]);
 const [draft,setDraft]=useState(query);
 useEffect(()=>setDraft(query),[identity,search]);
 const[result,setResult]=useState<{identity:string;data?:ObservationEnvelope<T>;error:string;errorStatus?:number;loading:boolean}>({identity:'',error:'',loading:false});
 useEffect(()=>{if(!invalid&&!query.end)navigate(path+serializeObservationSearch({...query,end:new Date().toISOString()}),true);},[search,path]);
 useEffect(()=>{const request=gate.current.begin(JSON.stringify([scope,authority]),query.cursor);setResult({identity,error:'',loading:allowed&&!invalid&&!!query.end});if(!allowed||invalid||!query.end)return()=>request.controller.abort();
  void load(scope,observationRange(query),query,request.signal).then(data=>{if(gate.current.isCurrent(request))setResult({identity,data,error:'',loading:false});}).catch(e=>{if(gate.current.isCurrent(request))setResult({identity,errorStatus:e instanceof ApiError?e.status:undefined,error:e instanceof ApiError&&[401,403,404].includes(e.status)?'数据范围或权限已失效，当前结果已清除。':(e as Error).message,loading:false});});return()=>request.controller.abort();
 },[identity,tick,allowed]);
 useEffect(()=>{const timer=setInterval(()=>setTick(t=>t+1),30_000);return()=>clearInterval(timer);},[]);
 const current=!invalid&&result.identity===identity&&allowed?result:undefined;
 const invalidDraft=resetRequired||hasInvalidObservationFilter(draft);
 const linkError=resetRequired?'查询链接含重复或无效条件，请重置筛选。':'查询条件无效，请更正或重置筛选。';
 function update(patch:Partial<ObservationSearch>){
   const applied=updateInvestigationSearch(query,patch);
   if(hasInvalidObservationFilter(applied))return;
   trail.current.reset();
   const next=serializeObservationSearch(applied);
   if(!invalid && next===serializeObservationSearch(query))setTick(t=>t+1);
   else navigate(path+next);
 }
 function reset(){
   const cleared=updateInvestigationSearch(query,{
     policy:undefined,decision:undefined,api:undefined,app:undefined,destination:undefined,
     status:undefined,duration:undefined,maxDuration:undefined,keyword:undefined,trace:undefined,outcome:undefined
   });
   setDraft(cleared);
   update(cleared);
 }
 // Bound the cursor history per entry. Match route, scope, user and filters before reuse.
 // IP queries stay entirely in memory. Never navigate to a URL from history state.
 const maxSavedCursors=16;
 const pageKey=(target:string)=>JSON.stringify([path,scope,session.user?.id,target]);
 const saved=window.history.state?.webapiPage;
 const cursors:string[]=!ip && saved?.key===pageKey(search) && Array.isArray(saved.cursors) && saved.cursors.length<=maxSavedCursors
   && saved.cursors.every((c:unknown)=>typeof c==='string'&&c.length>0&&c.length<=4096)
   ? saved.cursors : [];
 function goToPage(target:string,previousCursors:string[]){
   const state=ip||!previousCursors.length ? undefined : {key:pageKey(target),cursors:previousCursors};
   navigate(path+target,false,window,state);
 }
 function next(cursor:string){
   if(invalid)return;
   const target=serializeObservationSearch({...query,cursor,page:(query.page||1)+1});
   trail.current.record(trailKey,target,search);
   goToPage(target,query.cursor?[...cursors,query.cursor].slice(-maxSavedCursors):[]);
 }
 const back=trail.current.previous(trailKey,search);
 const previousCursor=cursors.at(-1);
 const returnToFirst=back===undefined && !previousCursor && query.page!==2;
 function previous(){
   if(invalid||!query.cursor)return;
   if(back!==undefined)goToPage(back,cursors.slice(0,-1));
   else if(previousCursor && query.page && query.page>1){
     goToPage(serializeObservationSearch({...query,cursor:previousCursor,page:query.page-1}),cursors.slice(0,-1));
   }else update({});
 }
 return {ws,session,query,scope,identity,draft,setDraft,reset,invalid,invalidDraft,range:current?.data?.range||observationRange(query),allowed,envelope:current?.data,error:invalid?linkError:current?.error,errorStatus:invalid?422:current?.errorStatus,loading:current?.loading||false,reload:()=>setTick(t=>t+1),update,next,previous,returnToFirst,hasPrevious:!invalid&&!!query.cursor};
}
