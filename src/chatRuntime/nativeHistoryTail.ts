/** @file Append-only native JSONL index. Holds byte ranges, identity proofs and tool outcomes, never message bodies. */
import {createHash} from 'node:crypto';
import type {Stats} from 'node:fs';
import * as fs from 'node:fs/promises';
import type {ChatMessage} from '../chat/protocol';
import {nativeFileKey,type NativeRecord, Unaligned} from './nativeHistoryBinding';

const BLOCK=65536, GUARD=4096;
type Status='success'|'failed';
export interface HistoryLine {bytes:Buffer; start:number; end:number}
export interface TailEdge {observed:number; complete:number; needsSeparator:boolean; digest:string}
interface Parsed {native?:NativeRecord; message?:ChatMessage; results?:[string,Status][]; damaged?:boolean}
type Decode=(line:HistoryLine)=>Parsed|undefined;
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const utf8=new TextDecoder('utf-8',{fatal:true});
function completeJSON(bytes:Buffer):boolean {
    try {const value=JSON.parse(utf8.decode(bytes));return !!value && typeof value==='object' && !Array.isArray(value);}
    catch{return false;}
}
/** Captured from the first reverse scan, without a second seek or changing the frozen page. */
export function snapshotEdge(size:number,guard:string,last?:HistoryLine):TailEdge {
    const unterminated=last && last.end===size && last.start+last.bytes.length===size;
    const complete=unterminated && !completeJSON(last.bytes) ? last.start : size;
    return {observed:size,complete,needsSeparator:!!unterminated && complete===size,digest:guard};
}
export const guardDigest=(block:Buffer)=>digest(block.subarray(-GUARD));
function changed():never {throw Error('Native history changed during append');}
function verify(prior:Stats,now:Stats):void {
    if(!now.isFile() || prior.dev!==now.dev || prior.ino!==now.ino || prior.birthtimeMs!==now.birthtimeMs || now.size<prior.size
        || (now.size===prior.size && (now.mtimeMs!==prior.mtimeMs || now.ctimeMs!==prior.ctimeMs)))changed();
}
async function bytesAt(handle:fs.FileHandle,start:number,end:number):Promise<Buffer>{
    const buf=Buffer.allocUnsafe(end-start);
    for(let i=0;i<buf.length;){
        const {bytesRead}=await handle.read(buf,i,Math.min(BLOCK,buf.length-i),start+i);
        if(!bytesRead)changed();i+=bytesRead;
    }
    return buf;
}
async function guard(handle:fs.FileHandle,size:number):Promise<string>{
    return digest(await bytesAt(handle,Math.max(0,size-GUARD),size));
}
/** Split only on the byte delimiter. Do not decode a partial code point between reads. */
async function* forward(handle:fs.FileHandle,start:number,end:number):AsyncGenerator<HistoryLine>{
    let offset=start,lineStart=start;
    const parts:Buffer[]=[];
    while(offset<end){
        const block=await bytesAt(handle,offset,Math.min(offset+BLOCK,end));
        let left=0;
        while(left<block.length){
            const lf=block.indexOf(10,left);
            if(lf<0){parts.push(block.subarray(left));break;}
            const right=offset+lf+1,piece=block.subarray(left,lf);
            yield {start:lineStart,end:right,bytes:parts.length?Buffer.concat([...parts,piece]):piece};
            parts.length=0;lineStart=right;left=lf+1;
        }
        offset+=block.length;
    }
    if(parts.length)yield {start:lineStart,end,bytes:Buffer.concat(parts)};
}

type Addition={record?:NativeRecord;results?:[string,Status][];calls:string[]};
/** Snapshot and appended byte coordinates never move. Client offsets are not accepted. */
export class NativeHistoryTail {
    readonly records:NativeRecord[]=[];
    readonly fileKey:string;
    private readonly calls=new Map<string,NativeRecord>();
    private readonly resolved=new Map<string,NativeRecord>();
    private readonly settled=new Map<number,Map<string,Status>>();
    private readonly unpaired=new Map<string,Status>();
    private readonly ids=new Set<string>();
    private readonly repeated=new Set<string>();
    private reading?:Promise<void>;
    private invalid=false;
    private visibleCount=0;
    constructor(private readonly file:string,private stats:Stats,private edge:TailEdge,private readonly decode:Decode){
        this.fileKey=nativeFileKey(file,stats);
    }
    get progress(){return {observed:this.edge.observed,complete:this.edge.complete,visible:this.visibleCount,needsSeparator:this.edge.needsSeparator};}
    get hasOutcomes():boolean {return this.settled.size!==0;}
    /** An observed change to the file may never redirect the frozen pager to a different writer. */
    check(file:Stats):void {if(this.invalid)changed();verify(this.stats,file);}
    unique(uuid:string):boolean {return !!uuid && !this.repeated.has(uuid);}
    private rememberCall(key:string,site:NativeRecord):void {
        const previous=this.calls.get(key);
        if(!previous || previous.start<site.start)this.calls.set(key,site);
    }
    private finish(site:NativeRecord,call:string,status:Status):void {
        if(!site.visible || site.completed?.some(([id])=>id===call))return;
        let outcomes=this.settled.get(site.start);
        if(!outcomes){outcomes=new Map();this.settled.set(site.start,outcomes);}
        if(!outcomes.has(call)){
            outcomes.set(call,status);
            this.resolved.set(site.visible,site);
        }
    }
    /** Resolve only the tools on an already displayed historical row. */
    updateFor(id:string):NativeRecord|undefined {return this.resolved.get(id);}
    hasUpdate(record:NativeRecord,id:string):boolean {return !!this.settled.get(record.start)?.has(id);}
    /** Called newest page first. A reused tool ID only belongs to the nearest preceding call. */
    registerSnapshot(records:NativeRecord[]):void {
        for(let i=records.length-1;i>=0;i--){
            const r=records[i];if(!r.visible)continue;
            for(const call of r.calls){
                const result=this.unpaired.get(call);
                if(result){this.finish(r,call,result);this.unpaired.delete(call);}
                this.rememberCall(call,r);
            }
        }
    }
    private commit(item:Addition):void {
        const r=item.record;
        if(r){
            if(r.uuid){if(this.ids.has(r.uuid))this.repeated.add(r.uuid);this.ids.add(r.uuid);}
            this.records.push(r);
            if(r.visible){
                this.visibleCount++;
                for(const call of item.calls)this.rememberCall(call,r);
            }
        }
        for(const [call,status] of item.results??[]){
            const site=this.calls.get(call);
            if(site)this.finish(site,call,status);
            else if(!this.unpaired.has(call))this.unpaired.set(call,status);
        }
    }
    /** Fold concurrent requests into a single scan. A new request can recheck a late publication. */
    refresh(current:()=>boolean):Promise<void>{
        if(this.reading)return this.reading;
        const work=this.extend(current).finally(()=>{if(this.reading===work)this.reading=undefined;});
        this.reading=work;return work;
    }
    /** Publish the index atomically. The caller owns the lifetime of a view, not of a file handle. */
    private async extend(current:()=>boolean):Promise<void>{
        if(!current())return;
        if(this.invalid)changed();
        const file=await fs.lstat(this.file);
        verify(this.stats,file);
        if(!current() || file.size===this.edge.observed)return;
        const handle=await fs.open(this.file,'r');
        try{
            verify(file,await handle.stat());
            if(!current())return;
            if(await guard(handle,this.edge.observed)!==this.edge.digest)changed();
            const additions:Addition[]=[];
            let complete=this.edge.complete,needsSeparator=this.edge.needsSeparator;
            let checkpoint=complete;
            for await(const line of forward(handle,complete,file.size)){
                // The owner check can consult the workspace configuration. Bound its
                // cost by the bytes read, not the number of short JSON records.
                if(line.end-checkpoint>=BLOCK){if(!current())return;checkpoint=line.end;}
                const terminated=line.end>line.start+line.bytes.length;
                if(needsSeparator){
                    if(line.bytes.length && !(line.bytes.length===1 && line.bytes[0]===13))changed();
                    if(!terminated)break;
                    needsSeparator=false;complete=line.end;continue;
                }
                if(!terminated && !completeJSON(line.bytes))break;
                const parsed=this.decode(line);
                if(parsed?.native || parsed?.results?.length){
                    const calls=parsed.message?.segments.flatMap(s=>s.kind==='tool' && s.id?[s.id]:[])??[];
                    additions.push({record:parsed.native,results:parsed.results,calls});
                }
                complete=line.end;needsSeparator=!terminated;
            }
            const boundary=await guard(handle,file.size);
            verify(file,await handle.stat());verify(file,await fs.lstat(this.file));
            if(!current())return;
            for(const a of additions)this.commit(a);
            this.stats=file;this.edge={complete,observed:file.size,needsSeparator,digest:boundary};
        }catch(error){
            if(current() && error instanceof Error && /history.*(?:changed|identity mismatch)/i.test(error.message))this.invalid=true;
            throw error;
        }finally{await handle.close();}
    }
    /** Never mutate an active CLI row. A late native result can only finish its own interrupted call. */
    decorate(row:ChatMessage,offset:number,frozen?:NativeRecord['completed']):ChatMessage {
        const results=this.settled.get(offset);
        if(!results && !frozen?.length)return row;
        let changed=false;
        const segments=row.segments.map(s=>{
            const status=s.kind==='tool' && s.id && (frozen?.find(([id])=>id===s.id)?.[1] ?? results?.get(s.id));
            if(!status || s.tool?.status!=='interrupted')return s;
            changed=true;return {...s,tool:{...s.tool,status}};
        });
        return changed?{...row,segments}:row;
    }
    /** A page is made from complete attested spans. Read only those bytes, even for a very old addition. */
    async project(groups:readonly Projection[],current:()=>boolean,limit:number):Promise<ChatMessage[]>{
        if(!groups.length || !current())return [];
        if(this.invalid)changed();
        const file=await fs.lstat(this.file);verify(this.stats,file);
        if(!current())return [];
        const handle=await fs.open(this.file,'r');
        try{
            verify(file,await handle.stat());
            const rows:ChatMessage[]=[];
            let size=0;
            for(const group of groups){
                if(!current())return [];
                const parts:ChatMessage[]=[];
                for(const r of group.records){
                    if(r.end>this.edge.complete || r.start<0 || r.start>=r.end || this.repeated.has(r.uuid))throw new Unaligned();
                    const data=await bytesAt(handle,r.start,r.end);
                    const bytes=data.at(-1)===10?data.subarray(0,-1):data;
                    if(digest(bytes)!==r.digest)changed();
                    const parsed=this.decode({bytes,start:r.start,end:r.end});
                    if(!parsed?.native || parsed.native.visible!==r.visible || parsed.native.uuid!==r.uuid)changed();
                    if(parsed.message)parts.push(this.decorate(parsed.message,r.start,r.completed));
                }
                if(!parts.length || parts.some(m=>m.role!==group.role))throw new Unaligned();
                const row={...parts[0],id:group.id,segments:parts.flatMap(p=>p.segments)};
                rows.push(row);
                size+=Buffer.byteLength(JSON.stringify(row));if(size>=limit)break;
            }
            verify(file,await handle.stat());verify(file,await fs.lstat(this.file));
            return current()?rows:[];
        }finally{await handle.close();}
    }
}
export interface Projection {id:string;role:ChatMessage['role'];records:NativeRecord[]}
