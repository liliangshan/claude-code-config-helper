/** Main-only resend output fence. Never store CLI payloads, prompts or attachment paths in the journal. */
import {createHash} from 'node:crypto';
import type {RecoveryIdentity} from './requestRecovery';
import {getExtensionContext} from '../runtime';

export type ResendStatus = 'confirmed'|'unknown'|'rejected';
interface Entry {requestId:string; target:string; phase:'pending'|ResendStatus}
const journalKey='main.resend.v1';
function entries():Entry[] {
    const data=getExtensionContext()?.workspaceState.get<Entry[]>(journalKey);
    if (data===undefined)return [];
    if (!Array.isArray(data) || data.length>64 || data.some(e=>!e || typeof e.requestId!=='string' ||
        typeof e.target!=='string' || !/^[a-f0-9]{64}$/.test(e.target) || !['pending','unknown','confirmed','rejected'].includes(e.phase))) {
        throw Error('RESEND_JOURNAL_INVALID');
    }
    return data;
}
export function resendTarget(id:string,cwd?:string,sid?:string,epoch?:string):string {
    return createHash('sha256').update(JSON.stringify([id,cwd,sid,epoch])).digest('hex');
}
export function needsReview(target:string):boolean {
    try { return entries().some(e=>e.target===target && (e.phase==='pending'||e.phase==='unknown')); }
    catch { return true; } // An unreadable journal must not enable replay or break Webview startup.
}
/** Write ahead of stdin. A crash in the gap between preparation and the actual write is
 * deliberately ambiguous. Never evict unresolved operations to make space for new ones. */
export async function recordResend(target:string,requestId:string,phase:Entry['phase']):Promise<void> {
    const store=getExtensionContext()?.workspaceState;
    if(!store)return;
    const rows=entries();
    if(phase==='pending' && (rows.some(e=>e.requestId===requestId) || needsReview(target)))throw Error('RESEND_REVIEW');
    const next=rows.filter(e=>e.requestId!==requestId);
    if(next.length>=64){
        const old=next.findIndex(e=>e.phase==='rejected'||e.phase==='confirmed');
        if(old<0)throw Error('RESEND_REVIEW');
        next.splice(old,1);
    }
    await store.update(journalKey,[...next,{target,requestId,phase}]);
}

// Keep original parser objects (including display-only provenance), never JSON round-trip them.
type Apply = ()=>Promise<void>;
let pending:ResendStage|undefined;
const retired=new Set<string>();
export function retireTurn(identity?:RecoveryIdentity):void {
    if(!identity)return;
    retired.add(identity.turnId);
    if(retired.size>128)retired.delete(retired.values().next().value!);
}
export function holdResendOutput(identity:RecoveryIdentity|undefined,payload:unknown,apply:Apply,terminal?:Apply):boolean {
    if(identity && retired.has(identity.turnId))return true;
    if(!pending)return false;
    // A foreign or retired turn must not fall through to the previous live assistant.
    if(identity && !pending.matches(identity))return true;
    pending.add(payload,apply,terminal);return true;
}
export class ResendStage {
    private owner?:RecoveryIdentity;
    private bytes=0;
    private readonly early:Apply[]=[];
    overflow=false;
    constructor(private readonly limit:number){}
    begin(owner:RecoveryIdentity):void {
        if(pending)throw Error('RESEND_BUSY');
        this.owner=owner;pending=this;
    }
    get started():boolean {return !!this.owner;}
    matches(id:RecoveryIdentity):boolean {
        const o=this.owner;
        return !!o && id.turnId===o.turnId && id.generation===o.generation && id.cycle===o.cycle && id.cliInstanceId===o.cliInstanceId;
    }
    private terminal?:Apply;
    add(payload:unknown,apply:Apply,terminal?:Apply):void {
        const size=Buffer.byteLength(JSON.stringify(payload));
        if(this.bytes+size>this.limit || this.early.length>=160){
            this.overflow=true;
            if(terminal)this.terminal ??= terminal;
            return;
        }
        this.bytes+=size;this.early.push(apply);
    }
    discard():void {
        if(pending===this)pending=undefined;
        retireTurn(this.owner);this.early.length=0;
    }
    async drain(current:()=>boolean):Promise<void> {
        try {
            // A fresh event arriving during an awaited patch goes behind the buffered events.
            while(this.early.length && current())await this.early.shift()!();
            if(this.terminal && current())await this.terminal();
        } finally {if(pending===this)pending=undefined;this.early.length=0;this.terminal=undefined;}
    }
}
