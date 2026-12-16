/** Explicit, read-only access to authorized results. Keep legacy clients scoped to the displayed batch. */
import { RECENT_RESULT_LIMIT } from './batch';
import type { ChatQueue } from './queue';
import type { QueueSnapshot } from './model';
import type { RemoteQueueContext, RemoteQueueInput } from './remote';
import type { ResultDetail } from './history';
import { safeToolResult } from '../remoteWorkspace/toolResult';

/** Do not serialize a display batch, its private references, or tasks from a previous directory grant. */
export function resultRows(q:ChatQueue,s:QueueSnapshot,c:RemoteQueueContext,recent=false) {
    if (!c.resultsAllowed?.() || !c.desktopSecrets || (recent && !c.recentResults)) return [];
    const batch=s.displayBatch;
    const visible=batch?.atVersion===s.queueVersion ? batch.rows : [];
    const rows=recent ? [...(s.priorResults ?? []),...visible] : visible;
    const items=new Map(s.items.map(item=>[item.itemId,item]));
    const authorized=rows.flatMap(row=>{
        const item=items.get(row.itemId);
        if (!item || item.directOnly || (item.remote && item.remote.account!==c.account)
            || !q.manageable(item,c.binding)) return [];
        const status=item.state;
        if (status!=='succeeded' && status!=='failed' && status!=='cancelled') return [];
        return [{itemId:row.itemId,number:recent ? item.sequence : row.number,title:row.title,status,
            readable:!!row.detailRef?.integrity && row.detailRef.executionId===item.execution?.id && !!row.resultPreview}];
    }).reverse();
    return recent ? authorized.slice(0,RECENT_RESULT_LIMIT) : authorized;
}

/** Strip host-local file references, including attachment paths. Never interpret output as markup. */
function clean(value:string,secrets:string[],limit:number) {
    const safe=safeToolResult(value,secrets,limit);
    return {text:safe.text.replace(/(?:file:\/\/|[a-z]:[\\/]|\\\\|(?:^|[\s"'`(])~?\/(?:Users|home|private|tmp|var|opt|root|mnt|Volumes)\/)[^\s"'`<>]*/gi,' […]')
        .replace(/[\u0080-\u009f]|\p{Bidi_Control}/gu,''),truncated:safe.truncated};
}

type Reader = (target:{queueId:string;batchId:string;itemId:string;prior?:boolean},current:()=>boolean)=>Promise<ResultDetail|null>;
export async function readRemoteResults(q:ChatQueue,r:RemoteQueueInput,c:RemoteQueueContext,read:Reader):Promise<Omit<import('./remote').RemoteQueueResult,'dispatch'>> {
    const recent=r.op==='recentResults' || r.op==='recentDetail';
    const current=()=>c.current() && !!c.resultsAllowed?.() && (!recent || c.recentResults===true) && q.id===r.queueId;
    if (!current() || !c.desktopSecrets) throw Error('STALE_TARGET');
    const secrets=await c.desktopSecrets();
    if (!current()) throw Error('STALE_TARGET');
    const s=await q.readCommitted(current);
    const valid=()=>current() && s.queueVersion===q.version;
    if (!valid()) throw Error('STALE_TARGET');
    const rows=resultRows(q,s,c,recent);
    if (r.op==='recentResults') {
        // Summaries are already bound to the terminal turn. Do not enumerate or read history files for the list.
        const saved=new Map([...(s.priorResults ?? []),...(s.displayBatch?.rows ?? [])].map(row=>[row.itemId,row]));
        const items=rows.map(row=>{
            const entry=saved.get(row.itemId);
            const summary=row.readable && entry?.resultPreview ? clean(entry.resultPreview,secrets,160).text : '';
            return {...row,title:clean(row.title,secrets,120).text,...(summary ? {summary} : {})};
        });
        return {results:{items,more:false}};
    }
    const index=r.itemId ? rows.findIndex(row=>row.itemId===r.itemId) : -1;
    if (r.itemId && index<0) throw Error('NOT_FOUND');
    if (r.op==='results') {
        const items=rows.slice(index+1,index+11).map(row=>({...row,title:clean(row.title,secrets,120).text}));
        return {results:{items,more:index+1+items.length<rows.length}};
    }
    const row=rows[index];
    if ((r.op!=='resultDetail' && r.op!=='recentDetail') || !row?.readable) throw Error('NOT_FOUND');
    const prior=recent && s.priorResults?.some(item=>item.itemId===row.itemId);
    const detail=await read({queueId:q.id,batchId:s.displayBatch?.id ?? '',itemId:row.itemId,prior},valid);
    if (!valid()) throw Error('STALE_TARGET');
    if (!detail) throw Error('NOT_FOUND');
    // Even with six-byte JSON escapes, the bounded task and result fit the 256 KiB relay frame.
    const body=clean(detail.result,secrets,32000);
    const task=recent ? clean(detail.task,secrets,8000) : undefined;
    return {resultDetail:{itemId:row.itemId,text:body.text,truncated:detail.truncated || body.truncated || !!task?.truncated,
        ...(task?.text ? {task:task.text} : {})}};
}
