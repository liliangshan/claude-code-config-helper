/** @file Session-independent authority and reliable result delivery for desktop-managed queues. */
import type { RemoteRuntime } from '../remoteWorkspace/registry';
import type { ChatQueue } from './queue';
import type { QueueEvent } from './model';

export interface QueueAuthority {
    allowed(runtime:RemoteRuntime, binding:string):boolean;
    confirm(runtime:RemoteRuntime, binding:string):Promise<void>;
    flush(runtime:RemoteRuntime, queue:ChatQueue):void;
}
let authority:QueueAuthority|undefined;

/** Install only the current host's authority. A retiring workspace cannot tear down the next owner. */
export function registerQueueAuthority(next:QueueAuthority):()=>void {
    authority=next;
    return ()=>{if(authority===next)authority=undefined;};
}

/** One adapter per conversation. A controller-confirmed lease takes precedence over the legacy request grant. */
export class QueueLink {
    private legacy?:{binding:string; current:()=>boolean};
    constructor(private readonly runtime:RemoteRuntime) {}
    /** Old controllers can still use the original request-scoped checks, never as a unified fallback. */
    observe(c:{binding:string;liveGrant:()=>boolean;unified?:boolean}):void {
        this.legacy=c.unified ? undefined : {binding:c.binding,current:c.liveGrant};
    }
    /** Check at claim and again on the physical writer. */
    allowed=(owner:{binding:string}):boolean=>{
        if (this.legacy?.binding===owner.binding && this.legacy.current()) return true;
        return authority?.allowed(this.runtime,owner.binding)===true;
    };
    /** No saved click: wait only for this call's active verification attempt. */
    confirm=async(binding:string):Promise<void>=>{
        if (this.allowed({binding})) return;
        if (!authority) throw Error('QUEUE_OFFLINE');
        await authority.confirm(this.runtime,binding);
    };
    /** The notification must not block the writer, claim a successor, or leak private task text. */
    committed=(q:ChatQueue, event:Omit<QueueEvent,'binding'>):void=>{
        // During crash recovery the owning slot is installed only once open() returns.
        setImmediate(()=>{try {authority?.flush(this.runtime,q);} catch { /* Still pending on disk. */ }});
        // Keep delivering every result remotely, but leave successful tasks in the queue UI only.
        const {status}=event;
        if (status==='succeeded') return;
        void import('vscode').then(v=>{
            const zh=v.env?.language?.toLowerCase().startsWith('zh') ?? true;
            const label=zh?{failed:'任务失败',cancelled:'任务已停止',unknown:'结果待核对'}:{failed:'Failed',cancelled:'Cancelled',unknown:'Review required'};
            const area=this.runtime.data.conversationId==='main'?(zh?'主工作区':'Main'):(zh?'并行任务区':'Parallel');
            const project=this.runtime.data.cwd?.split(/[\\/]/).filter(Boolean).pop() || '';
            const text=`${project} · ${area} · ${event.itemId.slice(0,8)} · ${label[status]} · ${new Date(event.occurredAt).toLocaleTimeString()}`;
            if(status==='cancelled')void v.window.showInformationMessage?.(text);
            else void v.window.showWarningMessage?.(text);
        }).catch(()=>{});
    };
}
