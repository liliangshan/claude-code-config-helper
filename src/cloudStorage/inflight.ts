/** @file One producer per object and generation; one cancellable subscription per caller. */
import { CloudError } from './errors';
import type { CloudRequestScope } from './types';

/** Reject a caller without giving it authority to terminate another request's work. */
export function checkAbort(signal: AbortSignal): void {
    if (signal.aborted) throw signal.reason instanceof CloudError ? signal.reason : new CloudError('CLIENT_ABORTED');
}

/** A FIFO permit is held until the producer, not an individual subscriber, actually settles. */
export class StorageSlots {
    private running = 0;
    private readonly queue = new Set<() => void>();
    constructor(private readonly capacity = 6) {}

    private enter(signal: AbortSignal): Promise<void> {
        checkAbort(signal);
        if (this.running < this.capacity) { this.running++; return Promise.resolve(); }
        return new Promise((resolve,reject)=>{
            const admit = () => {
                this.queue.delete(admit);
                signal.removeEventListener('abort',cancel);
                this.running++;
                resolve();
            };
            const cancel = () => {
                this.queue.delete(admit);
                reject(new CloudError('CLIENT_ABORTED'));
            };
            signal.addEventListener('abort',cancel,{once:true});
            this.queue.add(admit);
        });
    }
    async run<T>(signal:AbortSignal, work:()=>Promise<T>): Promise<T> {
        await this.enter(signal);
        try { checkAbort(signal); return await work(); }
        finally {
            this.running--;
            this.queue.values().next().value?.();
        }
    }
}

interface Subscriber<T> {
    scope: CloudRequestScope;
    finish: (result:{value:T}|{error:unknown})=>void;
}
interface Flight<T> {
    controller: AbortController;
    waiters: Set<Subscriber<T>>;
}
export interface SharedOperation {
    signal: AbortSignal;
    assertCurrent(): Promise<void>;
    credentials(): ReturnType<CloudRequestScope['credentials']>;
    sourcePaths(hash: string): readonly string[];
}

/** The first subscriber may be a closing editor. The producer must not capture that
 * editor's liveness guard or credential accessor for its entire lifetime. */
function operation<T>(flight: Flight<T>): SharedOperation {
    const {signal} = flight.controller;
    async function fromLive<R>(read: (scope:CloudRequestScope)=>Promise<R>): Promise<R> {
        for (const waiter of flight.waiters) {
            checkAbort(signal);
            try {
                const result=await read(waiter.scope);
                if (flight.waiters.has(waiter)) return result;
            } catch (error) {
                if (!flight.waiters.has(waiter)) continue;
                if (error instanceof CloudError && error.code==='STORAGE_TIMEOUT') {
                    waiter.finish({error});
                    continue;
                }
                if (error instanceof CloudError && !['SCOPE_CHANGED','GRANT_REVOKED','CLIENT_ABORTED'].includes(error.code)) throw error;
                waiter.finish({error:new CloudError('SCOPE_CHANGED')});
            }
        }
        throw new CloudError('CLIENT_ABORTED');
    }
    return {signal, assertCurrent:()=>fromLive(s=>s.assertCurrent()), credentials:()=>fromLive(s=>s.credentials()),
        sourcePaths:hash=>[...flight.waiters].flatMap(w=>w.scope.sourcePaths?.(hash) ?? [])};
}

export class Inflight<T> {
    private readonly groups = new Map<string,Flight<T>>();
    private readonly draining = new Set<Promise<void>>();
    private readonly slots = new StorageSlots();
    private closed=false;

    join(key:string, scope:CloudRequestScope, signal:AbortSignal, produce:(work:SharedOperation)=>Promise<T>):Promise<T> {
        checkAbort(signal);
        if (this.closed) throw new CloudError('CLIENT_ABORTED');
        let flight=this.groups.get(key);
        const start=!flight;
        if (!flight) {
            flight={controller:new AbortController(),waiters:new Set()};
            this.groups.set(key,flight);
        }
        const group=flight;
        const subscription=new Promise<T>((resolve,reject)=>{
            const waiter:Subscriber<T>={scope,finish:outcome=>{
                if (!group.waiters.delete(waiter)) return;
                signal.removeEventListener('abort',cancel);
                if (!group.waiters.size && this.groups.get(key)===group) {
                    this.groups.delete(key);
                    group.controller.abort();
                }
                if ('error' in outcome) reject(outcome.error); else resolve(outcome.value);
            }};
            const cancel=()=>waiter.finish({error:signal.reason instanceof CloudError?signal.reason:new CloudError('CLIENT_ABORTED')});
            group.waiters.add(waiter);
            signal.addEventListener('abort',cancel,{once:true});
        });
        if (start) {
            const end=(result:{value:T}|{error:unknown})=>{
                if (this.groups.get(key)===group) this.groups.delete(key);
                for (const waiter of group.waiters) waiter.finish(result);
            };
            const task=this.slots.run(group.controller.signal,()=>produce(operation(group)))
                .then(value=>end({value}),error=>end({error}));
            this.draining.add(task);
            void task.then(()=>this.draining.delete(task));
        }
        return subscription;
    }

    cancelWhere(matches:(scope:CloudRequestScope)=>boolean):void {
        for (const group of this.groups.values()) for (const waiter of group.waiters) {
            if (matches(waiter.scope)) waiter.finish({error:new CloudError('SCOPE_CHANGED')});
        }
    }
    async dispose():Promise<void> {
        this.closed=true;
        this.cancelWhere(()=>true);
        await Promise.allSettled([...this.draining]);
    }
}
