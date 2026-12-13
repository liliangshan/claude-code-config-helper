/** @file Process-local arbiter for the one physical main-chat stdin. No account, Webview or network dependencies. */
import type { RecoveryIdentity } from '../chatRuntime/requestRecovery';
import type { ParsedCliEvent } from '../chat/cli/cliAdapter';
import type { Completion } from './queue';

/** A queued send reserves the same physical slot during asynchronous CLI preparation and subsequent turns. */
export interface MainLease {
    readonly id:string;
    /** Run the transport invocation at the queue's final serialized ownership check. */
    write(start:() => Promise<void>):Promise<void>;
    owner?:RecoveryIdentity;
    /** Only an explicitly stopped CLI generation can advance on a cancelled receipt. */
    terminal?:Completion;
}
let held:MainLease|undefined;
const permissions = new Set<object>();
/** Keep non-question permission dialogs out of the queue dispatcher as well as AskUserQuestion. */
export function queuePermissionPending():boolean { return permissions.size > 0; }
/** Release exactly the modal opened by this event, even on renderer failure. */
export function holdQueuePermission():()=>void { const token = {}; permissions.add(token); return () => { permissions.delete(token); }; }
/** A different generation/cycle on the same CLI may deliver a delayed result after the next turn starts. */
export function staleQueueResult(identity:RecoveryIdentity|undefined, sid?:string):boolean {
    const o = held?.owner;
    return !!o && (!identity || o.turnId !== identity.turnId || o.generation !== identity.generation || o.cycle !== identity.cycle || o.cliInstanceId !== identity.cliInstanceId || (!!sid && sid !== identity.sessionId));
}
/** Synchronously reserve before opening the CLI or allowing another remote/local writer to enter. */
export function reserveMain(lease:MainLease):void {
    if (held) throw new Error('主聊天区正在派发任务');
    held = lease;
}
/** Return the active lease, if this process actually owns the physical main send. */
export function mainLease():MainLease|undefined { return held; }
/** Release only the exact acquired lease; a delayed error cannot release another turn. */
export function releaseMain(lease:MainLease):void { if (held === lease) held = undefined; }
/** Refuse unrelated stdin callers. Only the active task's bound recovery or explicitly identified continuation may inherit it. */
export function admitMainSend(own?:MainLease, continuation?:boolean, recovery?:RecoveryIdentity):MainLease|undefined {
    if (own && own !== held) throw new Error('主聊天区的发送目标已改变');
    if (!held || own === held) return held;
    if (held.owner && (continuation || (recovery && held.owner.turnId === recovery.turnId && held.owner.generation === recovery.generation))) return held;
    throw new Error('主聊天区已有任务，未向 CLI 写入新消息');
}
/** Accept terminal evidence for the captured physical submission only. Tool ends, idle and HTTP receipts carry no authority. */
export function observeQueueResult(event:ParsedCliEvent, identity:RecoveryIdentity|undefined):void {
    const owner = held?.owner;
    if (!held || !owner || !identity || owner.turnId !== identity.turnId || owner.generation !== identity.generation || owner.cycle !== identity.cycle || owner.cliInstanceId !== identity.cliInstanceId) return;
    if ((event.type === 'segments' || event.type === 'done') && event.turnFinished && !held.terminal) {
        const r = event.turnResult;
        if (r?.sessionId && r.sessionId !== identity.sessionId) return;
        held.terminal = r?.isError === true || r?.subtype?.startsWith('error') ? 'failed' : r?.isError === false ? 'succeeded' : 'unknown';
    }
}
/** Record exit evidence for the current lease. A process exit alone never implies a deliberate user stop. */
export function interruptQueueRun(reason:Extract<Completion,'stopped'|'cancelled'|'unknown'>):void {
    if (held && (reason !== 'unknown' || !held.terminal)) held.terminal = reason;
}
