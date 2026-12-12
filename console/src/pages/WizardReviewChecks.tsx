import type {Version} from '../api/catalog';
import {Feedback,useRemote} from '../ui';
const labels:Record<string,string>={route:'路由冲突',cluster:'集群健康',policy:'策略合法性',schema:'Schema 校验'};
const states:Record<string,string>={Passed:'通过',Failed:'未通过',Unknown:'待确认',Restricted:'读取受限',NotApplicable:'不适用'};
type Report={environmentId:string;versionId:string;revision:number;checks:{key:string;state:string;detail:string}[]};
export function WizardReviewChecks({environmentId,version}:{environmentId:string;version:Version}){
 const result=useRemote<Report>(`/versions/${version.id}/wizard-review?`+new URLSearchParams({environmentId}),0,false,true,version.revision);
 const data=!result.error&&!result.loading&&result.data?.versionId===version.id&&result.data.environmentId===environmentId?result.data:undefined;
 return <section aria-label="发布前检查"><h3>发布前检查</h3><Feedback {...result}/>
  <dl>{Object.entries(labels).map(([key,label])=>{const check=data?.checks.find(item=>item.key===key);
   return <div key={key}><dt>{label}</dt><dd>{check?`${states[check.state]??'待确认'} · ${check.detail}`:result.loading?'检查中…':'尚未取得检查结果'}</dd></div>;})}</dl>
  <button className="btn" disabled={result.loading} onClick={result.reload}>重新检查</button></section>;
}
