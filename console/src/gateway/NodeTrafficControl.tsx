import {useLayoutEffect, useRef, useState} from 'react';
import {useWorkspace} from '../Shell';
import {apiRequest, ApiError} from '../api/client';
import {useSession} from '../auth/SessionProvider';

export type TrafficNode = {
  id:string;
  environmentId:string;
  enabled:boolean;
  offline:boolean;
  status:string;
  instanceId?:string;
  trafficIsolated?:boolean;
  trafficConfirmed?:boolean;
  pendingTrafficRetirements?:number;
  trafficETag?:string;
};

function trafficState(node:TrafficNode) {
  const unavailable = !node.enabled ? '身份停用' : node.offline ? '节点离线' : '';
  let status = '流量状态未上报';
  if ((node.pendingTrafficRetirements ?? 0) > 0) return `流量策略待确认 · ${node.pendingTrafficRetirements} 个旧实例尚未确认停流`;
  if (typeof node.trafficIsolated==='boolean' && typeof node.trafficConfirmed==='boolean') {
    if (!node.trafficConfirmed) status=node.trafficIsolated?'摘流待确认':'恢复待确认';
    else if (unavailable) status=node.trafficIsolated?'上次确认已摘流':'上次确认可接流';
    else if (node.trafficIsolated) status='摘流已生效';
    else switch (node.status) {
      case 'Ready': status='接流已生效'; break;
      case 'NotReady': status='准入已允许 · 网关未就绪'; break;
      case 'Degraded': status='准入已允许 · 网关已降级'; break;
      default: status='准入已允许 · 就绪状态未知';
    }
  }
  return unavailable ? unavailable+' · '+status : status;
}

type Props = {node:TrafficNode; verified:boolean; lastRead?:Date; reload:()=>void};

export function NodeTrafficControl(props:Props) {
  const ws = useWorkspace(), session = useSession(), {node} = props;
  const scope = ws.scope;
  const allowed = !!scope && ws.scopeReady && !!ws.environmentId && node.environmentId === ws.environmentId
    && session.can('gateway.read',scope) && session.canAct('gateway.operate',scope);
  const binding = JSON.stringify([session.user?.id,scope,node.id,node.environmentId,node.instanceId,allowed]);
  return <TrafficAction key={binding} {...props} allowed={allowed}/>;
}

function TrafficAction({node,verified,lastRead,reload,allowed}:Props & {allowed:boolean}) {
  const pending = useRef<{controller:AbortController; obsolete:boolean} | null>(null);
  const [busy,setBusy] = useState(false), [error,setError] = useState('');
  const [receipt,setReceipt] = useState<{value:TrafficNode; lastRead?:Date}>();
  const current = receipt && receipt.lastRead === lastRead ? receipt.value : node;
  const writable = allowed && verified && current.enabled===true && !!current.instanceId && !!current.trafficETag?.trim()
    && typeof current.trafficIsolated === 'boolean' && typeof current.trafficConfirmed === 'boolean';
  useLayoutEffect(() => () => { pending.current?.controller.abort(); pending.current = null; }, []);
  useLayoutEffect(() => { if (!writable) pending.current?.controller.abort(); }, [writable]);

  // A poll may observe the committed revision before the PUT response arrives.
  // Keep the command busy, but discard its receipt and reject any unsent write.
  useLayoutEffect(() => {
    setError('');
    return () => { if (pending.current) pending.current.obsolete = true; };
  }, [node.trafficETag]);

  async function changeTraffic() {
    if (!writable || pending.current) return;
    const controller = new AbortController(), isolated = !current.trafficIsolated;
    const command = {controller, obsolete:false};
    pending.current = command;
    const isCurrent = () => !command.obsolete && !controller.signal.aborted;
    setBusy(true);
    setError('');
    try {
      const updated = await apiRequest<TrafficNode>('/gateway-nodes/'+current.id+'/traffic-isolation', {
        method:'PUT', etag:current.trafficETag, body:{isolated}, signal:controller.signal,
        canSend:isCurrent, isCurrentRead:isCurrent
      });
      if (!isCurrent()) return;
      if (updated?.id!==current.id || updated.environmentId!==current.environmentId || updated.instanceId!==current.instanceId
          || updated.trafficIsolated!==isolated || typeof updated.trafficConfirmed!=='boolean' || !updated.trafficETag?.trim()) {
        reload();
        throw Error('变更回执与当前节点不符，请核对最新流量状态。');
      }
      setReceipt({value:updated,lastRead});
      reload();
    } catch (e) {
      if (isCurrent()) {
        setError(e instanceof Error ? e.message : '流量变更失败');
        if (e instanceof ApiError && [409,412].includes(e.status)) reload();
      }
    } finally {
      if (pending.current===command) {pending.current=null;setBusy(false);}
    }
  }

  return <div className="actions" role="group" aria-label="节点流量">
    <span>{trafficState(current)}</span>
    {allowed && <button type="button" className="btn" disabled={!writable || busy} onClick={()=>void changeTraffic()}>
      {current.trafficIsolated?'恢复流量':'隔离流量'}
    </button>}
    {error && <span className="error" role="alert">{error}</span>}
  </div>;
}
