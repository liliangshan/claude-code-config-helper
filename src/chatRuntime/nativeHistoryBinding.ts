/** Private, identity-only join between the main composer and CLI JSONL. No projected text or tool input. */
import {createHash} from 'node:crypto';
import type {Stats} from 'node:fs';
import type {ChatMessage} from '../chat/protocol';

const opaque=(v:unknown):v is string=>typeof v==='string' && /^[\w.:-]{1,256}$/.test(v);
const hash=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex');
export const nativeFileKey=(file:string,s:Stats)=>hash(JSON.stringify([file,s.dev,s.ino,s.birthtimeMs]));

/** Only complete top-level SDK wrappers, never stream deltas, carry a native row UUID. */
export interface NativeReceipt {uuid:string; sid:string; response?:string; calls:string[]; results:string[]}
export function nativeReceipt(record:Record<string,unknown>):NativeReceipt|undefined {
    const {uuid,session_id:sid,type,message}=record;
    if(record.parent_tool_use_id || record.isSidechain || record.isApiErrorMessage || !opaque(uuid) || !opaque(sid))return;
    const msg=message as {id?:unknown;content?:unknown[]}|undefined;
    if(!Array.isArray(msg?.content))return;
    const ids=(kind:string,key:string)=>msg.content!.flatMap(c=>{
        const b=c as Record<string,unknown>,id=b?.[key];return b?.type===kind && opaque(id)?[id]:[];
    });
    if(type==='assistant' && opaque(msg.id))return {uuid,sid,response:msg.id,calls:ids('tool_use','id'),results:[]};
    const results=ids('tool_result','tool_use_id');
    if(type==='user' && results.length && results.length===msg.content.length)return {uuid,sid,calls:[],results};
    return;
}
interface Turn {user:string; records:NativeReceipt[]; confirmed:boolean; complete:boolean; invalid?:boolean}
interface Span {file:string; start:number; end:number; digest:string}
interface Evidence {id:string; turn?:Turn; span?:Span}
export interface CachedBindings {version:1; session:string; rows:Evidence[]}
const evidence=new WeakMap<ChatMessage,Evidence>();
const active=new WeakMap<ChatMessage,string>();
const bound=(m:ChatMessage)=>{let e=evidence.get(m);if(!e){e={id:m.id};evidence.set(m,e);}return e;};

/** The user link comes from the admitted send, not the previous row of a transcript. */
export function bindNativeSend(user:ChatMessage,assistant:ChatMessage,turnId:string) {
    const turn:Turn={user:user.id,records:[],confirmed:false,complete:false};
    active.set(assistant,turnId);bound(assistant).turn=turn;
    return ()=>{turn.confirmed=true;};
}
export function observeNativeOutput(message:ChatMessage|undefined,turnId:string|undefined,receipt?:NativeReceipt,finished=false):void {
    if(!message || !turnId || active.get(message)!==turnId)return;
    const turn=evidence.get(message)?.turn;
    if(!turn || turn.invalid || turn.complete)return;
    if(receipt){
        if(turn.records.length>=256 || !validReceipt(receipt)){turn.invalid=true;return;}
        turn.records.push(receipt);
    }
    if(finished)turn.complete=true;
}
export function cacheBindings(messages:ChatMessage[],session?:string):CachedBindings|undefined {
    if(!session)return;
    const rows=messages.flatMap(m=>{const e=evidence.get(m);return e && e.id===m.id && (e.span || e.turn?.complete && e.turn.confirmed && !e.turn.invalid)?[e]:[];});
    if(rows.length)return {version:1,session,rows:structuredClone(rows)};
    return;
}
function validReceipt(r:NativeReceipt):boolean {
    return !!r && opaque(r.uuid) && opaque(r.sid) && (r.response===undefined || opaque(r.response))
        && [r.calls,r.results].every(a=>Array.isArray(a) && a.length<=256 && a.every(opaque));
}
export function restoreBindings(rows:ChatMessage[],sid?:string,cache?:CachedBindings):void {
    if(!sid || cache?.version!==1 || cache.session!==sid || !Array.isArray(cache.rows) || cache.rows.length>80)return;
    const known=new Map(rows.map(row=>[row.id,row]));
    for(const e of cache.rows){
        const row=known.get(e?.id);if(!row || !opaque(e.id))continue;
        const {span,turn}=e;
        if(span && opaque(span.file) && opaque(span.digest) && Number.isSafeInteger(span.start) && span.start>=0
            && Number.isSafeInteger(span.end) && span.end>span.start)bound(row).span={...span};
        if(row.role==='assistant' && turn?.confirmed===true && turn.complete===true && !turn.invalid && opaque(turn.user)
            && Array.isArray(turn.records) && turn.records.length<=256 && turn.records.every(validReceipt))bound(row).turn=structuredClone(turn);
    }
}

/** Offsets include invisible tool results. Physical record count and visible row count are independent. */
export interface NativeRecord extends NativeReceipt {
    parent?:string; role:'assistant'|'user'; visible?:string; start:number; end:number; digest:string; invalid?:boolean;
    /** Already resolved inside the frozen snapshot, not an invitation to bind another result. */
    completed?:[string,'success'|'failed'][];
}
export function nativeRecord(rec:Record<string,unknown>,line:{bytes:Buffer;start:number;end:number},visible?:string):NativeRecord {
    const sid=typeof rec.sessionId==='string'?rec.sessionId:'';
    const receipt=nativeReceipt({...rec,session_id:sid});
    const role=rec.type==='assistant'?'assistant':'user';
    const message=rec.message as {role?:unknown; content?:unknown[]}|undefined;
    // A legacy call can have a tool ID but no assistant response ID. This is
    // sufficient for matching a result, not for certifying a local turn.
    const calls=role==='assistant' && Array.isArray(message?.content) ? message.content.flatMap(value=>{
        const block=value as {type?:string;id?:unknown};
        return block?.type==='tool_use' && opaque(block.id)?[block.id]:[];
    }) : [];
    const mixed=role==='user' && !!visible && Array.isArray(message?.content)
        && message.content.some(block=>(block as {type?:string})?.type==='tool_result');
    const results=role==='user' && Array.isArray(message?.content) ? message.content.flatMap(value=>{
        const block=value as {type?:string;tool_use_id?:unknown};
        return block?.type==='tool_result' && opaque(block.tool_use_id)?[block.tool_use_id]:[];
    }) : [];
    return {...(receipt??{sid,uuid:opaque(rec.uuid)?rec.uuid:'',calls,results}),
        role,parent:opaque(rec.parentUuid)?rec.parentUuid:undefined,visible,
        start:line.start,end:line.end,digest:hash(line.bytes),invalid:!!rec.isMeta || !!rec.parent_tool_use_id || mixed
            || (message?.role!==undefined && message.role!==role)};
}
function span(file:string,records:NativeRecord[]):Span {
    const first=records[0],last=records[records.length-1];
    return {file,start:first.start,end:last.end,digest:hash(records.map(r=>r.digest).join(':'))};
}
export function bindParsedRow(row:ChatMessage,file:string,record:NativeRecord):void {bound(row).span=span(file,[record]);}
export class Unaligned extends Error {}
/** An evicted message leaves only its identity, response/call IDs and private proofs.
 * Never hold a live object, display text, attachment, usage summary or tool payload. */
export function historyWitness(row:ChatMessage):ChatMessage {
    const proof=evidence.get(row);
    const copy:ChatMessage={id:row.id,role:row.role,createdAt:0,pending:row.pending,segments:[]};
    if(proof){
        if(proof.turn)copy.segments=row.segments.flatMap(({responseMessageId,responseCallId})=>
            responseMessageId || responseCallId ? [{kind:'text' as const,responseMessageId,responseCallId}]:[]);
        evidence.set(copy,structuredClone(proof));
    }
    return copy;
}
export const historyOffset=(row:ChatMessage)=>evidence.get(row)?.span?.start;
export const historyTurn=(row:ChatMessage)=>evidence.get(row)?.turn;
export const hasMappedTurns=(rows:ChatMessage[])=>rows.some(m=>evidence.get(m)?.turn || m.role==='system' || m.id.startsWith('image-result-'));
export function verifySpan(row:ChatMessage,file:string,records:NativeRecord[]):Span {
    const actual=span(file,records),prior=evidence.get(row)?.span;
    if(prior && (prior.file!==file || prior.start!==actual.start || prior.end!==actual.end || prior.digest!==actual.digest))throw new Unaligned();
    return actual;
}

const equal=(a:string[],b:string[])=>a.length===b.length && a.every((v,i)=>b[i]===v);
/** Match a complete suffix, newest first. Undefined means we need the next physical page.
 * Never infer a user from role order alone: the first complete assistant UUID must point
 * to its native user, and the exact admitted turn must point to its local user. */
export function joinNative(rows:ChatMessage[],records:NativeRecord[],file:string,sid:string,previousUuid?:string) {
    const spans=new Map<ChatMessage,Span>();
    const groups=new Map<string,NativeRecord[]>();
    const remember=(m:ChatMessage,part:NativeRecord[])=>{
        spans.set(m,verifySpan(m,file,part));groups.set(m.id,part);
    };
    const used=new Set<string>(),responses=new Map<string,string>(),calls=new Set<string>();
    const ids=new Set(rows.map(m=>m.id));
    if(ids.size!==rows.length)throw new Unaligned();
    let cursor=records.length,expectedUser:string|undefined,expectedParent:string|undefined;
    const take=()=>{
        const r=records[--cursor];
        if(!r)return;
        if(r.invalid || !r.uuid || used.has(r.uuid) || r.sid!==sid || (expectedParent && r.uuid!==expectedParent))throw new Unaligned();
        used.add(r.uuid);expectedParent=undefined;return r;
    };
    for(let i=rows.length-1;i>=0;i--){
        const m=rows[i],turn=evidence.get(m)?.turn;
        if(m.role==='system')continue;
        if(expectedUser && (m.id!==expectedUser || m.role!=='user'))throw new Unaligned();
        if(turn){
            if(m.pending || !turn.complete || !turn.confirmed || turn.invalid || !turn.records.length || !turn.records[0].response)throw new Unaligned();
            const end=cursor,called=new Set<string>();
            for(const e of turn.records){
                if(e.response){
                    const other=responses.get(e.response);
                    if(other && other!==m.id)throw new Unaligned();
                    responses.set(e.response,m.id);
                    for(const call of e.calls){
                        if(calls.has(call))throw new Unaligned();
                        calls.add(call);called.add(call);
                    }
                }else if(!e.results.length || !e.results.every(id=>called.delete(id)))throw new Unaligned();
            }
            if(called.size || m.segments.some(s=>s.responseMessageId && responses.get(s.responseMessageId)!==m.id
                || s.responseCallId && !turn.records.some(r=>r.calls.includes(s.responseCallId!))))throw new Unaligned();
            for(let j=turn.records.length-1;j>=0;j--){
                const e=turn.records[j],r=take();if(!r)return;
                if(!r.parent || r.uuid!==e.uuid || e.sid!==sid || r.response!==e.response || !equal(r.calls,e.calls)
                    || !equal(r.results,e.results) || (e.response ? r.role!=='assistant' || !r.visible : r.role!=='user' || !!r.visible))throw new Unaligned();
                expectedParent=r.parent;
            }
            remember(m,records.slice(cursor,end));
            expectedUser=turn.user;
        }else{
            const r=take();if(!r)return;
            if(r.role!==m.role || !r.visible || (expectedUser ? !!r.results.length : r.visible!==m.id))throw new Unaligned();
            // Where the CLI supplied the previous turn's parent, it too must agree. An
            // omitted or reordered intermediate turn must not be silently skipped.
            if(expectedUser && r.parent)expectedParent=r.parent;
            remember(m,[r]);expectedUser=undefined;
        }
    }
    if(!spans.size)throw new Unaligned();
    // Cache may begin in the middle of a turn. Its native user belongs to the prefix.
    if(expectedParent){
        const previous=cursor ? records[cursor-1].uuid : previousUuid;
        if(!previous)return;
        if(previous!==expectedParent)throw new Unaligned();
    }
    for(let i=0;i<cursor;i++){
        const r=records[i];if(used.has(r.uuid) || (r.response && responses.has(r.response)) || (r.visible && ids.has(r.visible)))throw new Unaligned();
    }
    const prefix=records.slice(0,cursor).filter(r=>r.visible).length;
    return {prefix,groups,commit:()=>{for(const [row,value] of spans)bound(row).span=value;}};
}
