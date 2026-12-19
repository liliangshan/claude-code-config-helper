/** @file Controller-confirmed directory leases and ordered, acknowledgement-driven queue receipt delivery. */
import { randomUUID } from 'node:crypto';
import type { ChatQueue } from '../chatQueue/queue';
import type { QueueAuthority } from '../chatQueue/link';
import type { RemoteRuntime } from './registry';
import { bindingScope, type RemoteChatArea } from './identity';
import { safeMailReply, fitMailFrame } from './mailReply';

export type QueueRoute={computerId:string;workspacePath:string;chatArea?:RemoteChatArea;conversationId?:string;target:string;targetVersion:number;epoch:string};
type Owner={runtime:RemoteRuntime;binding:string;route:QueueRoute};
type Flight={owner:Owner;queue:ChatQueue;event:import('../chatQueue/model').QueueEvent;timer:NodeJS.Timeout};

/** Lifetimes are per socket, and per exact host binding. A hello or a locally cached registration is not a lease. */
export class ConfirmedQueues implements QueueAuthority {
    private probes=new Map<string,Owner & {sentAt:number}>();
    private grants=new Map<string,Owner & {until:number}>();
    private flights=new Map<string,Flight>();
    private waiters=new Set<()=>void>();
    private sending=new Set<string>();
    constructor(private readonly resolve:(runtime:RemoteRuntime)=>string|undefined,
        private readonly online:(route:QueueRoute)=>boolean, private readonly publish:()=>void,
        private readonly send:(frame:Record<string,unknown>)=>void,private readonly secrets:()=>Promise<string[]>){}

    /** Drop all transport evidence, leaving unacknowledged events in the queue checkpoint. */
    reset():void {
        this.probes.clear();this.grants.clear();
        for(const f of this.flights.values())clearTimeout(f.timer);
        this.flights.clear();
    }
    /** Invalidate ownership before responding to revocation or a conflicting owner. */
    invalidate(frame:QueueRoute):void {
        for(const map of [this.grants,this.probes])for(const [key,o] of map){
            if(o.route.workspacePath===frame.workspacePath && (!frame.chatArea||bindingScope(o.route)===bindingScope(frame)))map.delete(key);
        }
    }
    /** Preserve overlapping status probes: fast updates must not starve an ACK on a slower connection. */
    probe(owner:Owner):string {
        const sentAt=Date.now();
        for(const [id,old] of this.probes)if(sentAt-old.sentAt>=90000)this.probes.delete(id);
        const id=randomUUID();this.probes.set(id,{...owner,sentAt});return id;
    }
    /** Match all routing fields, including a newly negotiated connection epoch. */
    private matches(o:Owner,f:QueueRoute):boolean {
        return this.online(o.route) && this.resolve(o.runtime)===o.binding && o.route.computerId===f.computerId
            && o.route.epoch===f.epoch && bindingScope(o.route)===bindingScope(f) && o.route.target===f.target && o.route.targetVersion===f.targetVersion;
    }
    /** Admit this binding only after the controller committed the exact status on this connection. */
    registered(f:QueueRoute & {requestId:string}):void {
        const owner=this.probes.get(f.requestId);
        if(!owner||!this.matches(owner,f))return;
        this.probes.delete(f.requestId);
        const until=owner.sentAt+90000;
        if(until<=Date.now() || (this.grants.get(owner.binding)?.until??0)>until)return;
        this.grants.set(owner.binding,{...owner,until});
        for(const wake of this.waiters)wake();
        void owner.runtime.boundQueue?.().then(q=>this.flush(owner.runtime,q)).catch(()=>{});
    }
    /** Recheck local revocations and the live connection immediately before every claim/write. */
    allowed(runtime:RemoteRuntime,binding:string):boolean {
        const g=this.grants.get(binding);
        return !!g && g.runtime===runtime && g.until>Date.now() && this.matches(g,g.route);
    }
    /** Trigger a fresh status once, bounded by this click. A late registration never resumes anything. */
    async confirm(runtime:RemoteRuntime,binding:string):Promise<void>{
        if(this.allowed(runtime,binding))return;
        const active=this.resolve(runtime);
        if(active && active!==binding)throw Error('QUEUE_TARGET_CHANGED');
        await new Promise<void>((resolve,reject)=>{
            const finish=()=>{
                if(!this.allowed(runtime,binding))return;
                clearTimeout(timer);this.waiters.delete(finish);resolve();
            };
            const timer=setTimeout(()=>{
                this.waiters.delete(finish);
                const current=this.resolve(runtime);
                reject(Error(current && current!==binding?'QUEUE_TARGET_CHANGED':'QUEUE_OFFLINE'));
            },4500);
            this.waiters.add(finish);this.publish();finish();
        });
    }
    /** Send one saved event per binding in commit order. Never wait for delivery on the CLI lane. */
    flush(runtime:RemoteRuntime,queue:ChatQueue):void {
        const binding=this.resolve(runtime);
        if(!binding || this.sending.has(binding) || this.flights.has(binding) || !this.allowed(runtime,binding))return;
        const event=queue.nextResult(binding),owner=this.grants.get(binding);
        if(!event || !owner)return;
        this.sending.add(binding);
        void (async()=>{
            // Optional mail text must not block all later results if local redaction inputs are unavailable.
            let reply:ReturnType<typeof safeMailReply>|undefined;
            if(event.result){
                try {reply=safeMailReply(event.result,await this.secrets());}
                catch {reply={text:'',truncated:true};}
            }
            if(!this.allowed(runtime,binding)||this.grants.get(binding)?.route.epoch!==owner.route.epoch)return;
            const timer=setTimeout(()=>{
                this.flights.delete(binding);
                this.flush(runtime,queue);
            },8000);
            timer.unref();
            this.flights.set(binding,{owner,queue,event,timer});
            this.send(fitMailFrame({...owner.route,type:'queue.ended',queueId:queue.id,itemId:event.itemId,
                runId:event.receiptId ?? event.executionId,status:event.status,occurredAt:event.occurredAt,
                result:reply?.text,truncated:!!event.truncated||!!reply?.truncated},'result','truncated'));
        })().catch(()=>{/* The original checkpoint owns retries, even after an interrupted connection. */})
            .finally(()=>{this.sending.delete(binding);});
    }
    /** An acknowledgement removes only the exact committed receipt, never an item or a subsequent execution. */
    async saved(f:QueueRoute & {queueId:string;itemId:string;runId:string;status:string}):Promise<void>{
        for(const [binding,flight] of this.flights){
            const {owner,event,queue}=flight;
            if(f.queueId!==queue.id||(event.receiptId ?? event.executionId)!==f.runId||event.itemId!==f.itemId||event.status!==f.status||!this.matches(owner,f))continue;
            clearTimeout(flight.timer);
            try { await queue.ackResult(event); }
            finally {if(this.flights.get(binding)===flight)this.flights.delete(binding);}
            this.flush(owner.runtime,queue);return;
        }
    }
}
