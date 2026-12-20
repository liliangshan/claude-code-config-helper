/** @file Main sidebar display window. Native pages never enter the live CLI transcript. */
import { randomUUID } from 'node:crypto';
import type { ChatMessage, ExtensionToWebview, MainHistoryRequest, MainHistoryState, MainHistoryUpdate, MainHistoryViewport, WindowChange } from '../chat/protocol';
import { chatSessionState, mainHistoryFile, mainHistoryStartsHere, MAIN_HISTORY_PAGE_SIZE, MAX_HISTORY_BYTES, NativeHistoryPager } from './chatSession';

import { Unaligned, hasMappedTurns, joinNative, verifySpan, historyWitness, historyOffset, historyTurn, type NativeRecord } from './nativeHistoryBinding';
import { MainHistoryContent } from './mainHistoryContent';
import type {NativeHistoryTail,Projection} from './nativeHistoryTail';

type Patch = Extract<ExtensionToWebview, {type:'message/patch'}>;

/** A gap the writer can still fill is retryable, never the beginning of the conversation. */
class AwaitingPublication extends Error {}

const WINDOW_SIZE = 500;
type Range = { start: number; end: number };
type Page = Range & { messages: ChatMessage[] };
type Direction = 'older' | 'newer';
type Send = (message: ExtensionToWebview) => Promise<boolean>;
type Init = Extract<ExtensionToWebview, { type: 'session/init' }>;
type Truncate = Extract<ExtensionToWebview, { type: 'messages/truncate' }>;

/** Keep one oversized row intact, just as in the native reader. */
function recent(rows: ChatMessage[]): ChatMessage[] {
    let bytes = 0, start = rows.length;
    while (start && rows.length - start < MAIN_HISTORY_PAGE_SIZE) {
        const size = Buffer.byteLength(JSON.stringify(rows[start - 1]));
        if (start !== rows.length && bytes + size > MAX_HISTORY_BYTES) break;
        bytes += size;
        start--;
    }
    return start ? rows.slice(start) : rows;
}

function validRequest(request: MainHistoryRequest): boolean {
    const latest = request.type === 'mainHistory/latest';
    return (latest || request.type === 'mainHistory/older' || request.type === 'mainHistory/newer' || request.type === 'mainHistory/native')
        && typeof request.requestId === 'string' && /^[\w.:-]{1,128}$/.test(request.requestId)
        && Object.keys(request).every(key => ['type', 'requestId', 'generation'].includes(key) || (!latest && key === 'pageId'));
}

interface Display {
    start: number; ids: string[]; revision: number; older?: string; newer?: string;
    /** Last live payload offered to this screen, distinct from a notification. */
    delivered?: number;
}
interface Proposal extends Display { follow: boolean; unseen: boolean; dirty?: boolean }

interface Archive {pager:NativeHistoryPager; index:number; more:boolean; older?:string; newer?:string}

/**
 * Positions are host-private, relative to the initial tail at zero. Live trimming advances the live
 * start, not the viewport. Native ranges are discovered lazily and retain no projected bodies.
 */
export class MainHistoryWindow {
    readonly generation = randomUUID();
    private readonly sessionId = chatSessionState.sessionId;
    private readonly cwd = chatSessionState.cwd;
    private readonly epoch = chatSessionState.remoteTargetEpoch;
    private readonly file: string | undefined;
    private pager?: NativeHistoryPager;
    private archive?: Archive;
    private nativeHandle?:string;
    /** Number of complete disk pages consumed by the verified live suffix. */
    private skipped=0;
    private prefixSize?:number;
    private ranges: Range[] = [];
    private more = false;
    private reload = false;
    /** Position of the first live row. Trim is announced before the new row's append. */
    private base: number;
    private next = 0;
    private screen: Display = {start: 0, ids: [], revision: 0};
    private get start() { return this.screen.start; }
    private set start(value: number) { this.screen.start = value; }
    private get ids() { return this.screen.ids; }
    private set ids(value: string[]) { this.screen.ids = value; }
    /** One speculative ID list, no speculative message objects. Logical next never rolls back. */
    private proposal?: Proposal;
    private serial = 0;
    private sequence = 0;
    private following = false;
    private readonly content: MainHistoryContent;
    private get unseen(): boolean { return this.content.unread > this.content.read; }
    private pending?: symbol;
    private lastId?: string;
    /** Zero is the original logical tail, never the current byte EOF. Only the
     * witnesses needed to reconstruct evictions survive the 160-row trim. */
    private originalBase:number;
    private readonly retired=new Map<number,ChatMessage>();
    private readonly projections=new Map<number,Projection>();
    private readonly projectedIds=new Set<string>();
    private readonly mappedResponses=new Set<string>();
    private readonly mappedCalls=new Set<string>();
    private projected=0;
    private physical=0;
    private refreshEpoch=0;
    private prefetched=false;
    private pinning?:Promise<void>;
    private readonly patchedTools=new Set<string>();

    constructor(private readonly live: ChatMessage[], private readonly current: () => boolean, private readonly send: Send) {
        this.content = new MainHistoryContent(live, {sid:this.sessionId,cwd:this.cwd,epoch:this.epoch});
        this.originalBase=this.base = -live.length;
        for (const row of live)this.projectedIds.add(row.id);
        this.file = mainHistoryFile(live);
        if (this.file && live.length) this.pager = new NativeHistoryPager(this.file, live,this.sessionId);
        this.more = !!this.file && !!this.pager && !mainHistoryStartsHere(live, this.file);
        this.lastId = live.at(-1)?.id;
    }

    /** Cheap ownership check for high-frequency stream events: never read configuration on each delta. */
    owns(rows: ChatMessage[]): boolean {
        return this.live === rows && this.current() && this.sessionId === chatSessionState.sessionId
            && this.cwd === chatSessionState.cwd && this.epoch === chatSessionState.remoteTargetEpoch;
    }

    /** Recheck the configured project and file before and after asynchronous navigation. */
    matches(rows: ChatMessage[]): boolean {
        return this.owns(rows) && this.file === mainHistoryFile(rows);
    }

    private get end(): number { return this.start + this.ids.length; }

    /** Only a unique, currently displayed user row from the live array can be edited or resent. */
    private resendIds(view = this.screen): string[] {
        if(this.archive)return [];
        const unique = new Map<string, boolean>();
        for (let i = 0; i < this.live.length; i++) {
            const row = this.live[i];
            unique.set(row.id, !unique.has(row.id) && row.role === 'user' && !!row.id && !row.attachmentUnavailable && !row.id.startsWith('image-result-')
                && view.ids[this.base + i - view.start] === row.id);
        }
        return [...unique].filter(([, ok]) => ok).map(([id]) => id);
    }

    canResend(id: string, generation?: string): boolean {
        return generation === this.generation && this.matches(chatSessionState.messages) && this.resendIds().includes(id);
    }

    /** Invalidate outstanding reads immediately, including switches that later fail before replacing the array. */
    cancelRead(): void { this.pending = undefined;this.refreshEpoch++; }

    /** Called by trim before dropped() advances the base. Keep only proof for the missing slots. */
    retain(rows:ChatMessage[]):void {
        if(!this.pager)return;
        rows.forEach((row,i)=>{
            const position=this.base+i;
            if(!this.projections.has(position))this.retired.set(position,historyWitness(row));
        });
    }
    private witness(position:number):ChatMessage|undefined {
        return position<this.base?this.retired.get(position):this.live[position-this.base];
    }
    private display(row:ChatMessage):ChatMessage {
        const offset=historyOffset(row);
        return offset===undefined || row.pending ? row : this.pager?.additions?.decorate(row,offset)??row;
    }
    /** Read only at a turn boundary, first crossing or navigation. Never poll on stream deltas. */
    refresh():void {
        if(this.pager?.additions && !this.reload)void this.extend().catch(()=>{ /* A navigation retries with its own ticket. */ });
    }
    private async extend():Promise<void>{
        const pager=this.pager,epoch=this.refreshEpoch;
        if(!pager?.additions)return;
        const current=()=>this.pager===pager && epoch===this.refreshEpoch && this.matches(chatSessionState.messages);
        await pager.refresh(current);
        if(!current() || this.archive || !pager.additions.hasOutcomes)return;
        const tail=pager.additions;
        const visible=()=>current() && !this.archive;
        // An old tool can still be on screen after leaving the hot transcript. Seek
        // to that call only, sending the changed segment rather than another page.
        for(const id of this.ids.slice()){
            if(!visible())return;
            const record=tail.updateFor(id);
            if(!record || !record.calls.some(call=>tail.hasUpdate(record,call) && !this.patchedTools.has(JSON.stringify([record.start,call]))))continue;
            const live=this.live.find(row=>row.id===id);
            if(live && (live.pending || historyOffset(live)!==record.start))continue;
            const row=live ? this.display(live) : (await tail.project([{id,role:'assistant',records:[record]}],visible,MAX_HISTORY_BYTES))[0];
            if(!row || !visible() || !this.ids.includes(id))continue;
            const segments=row.segments.filter((s,i)=>{
                if(s.kind!=='tool' || !s.id || !tail.hasUpdate(record,s.id) || live?.segments[i]===s)return false;
                const key=JSON.stringify([record.start,s.id]);
                if(this.patchedTools.has(key))return false;
                this.patchedTools.add(key);return true;
            });
            if(segments.length)await this.send({type:'message/patch',generation:this.generation,id,
                pending:false,append:true,historyOnly:true,segments});
        }
    }

    /** Observe at admission, before the visibility filter. Never trust a client ID
     * as evidence that a row belongs to this generation or to the active turn. */
    observePatch(message: Patch) {
        if (message.generation !== undefined && message.generation !== this.generation) return;
        const owner = this.live.find(row => row.id === message.id);
        if (!owner || !this.content.owns(owner) || this.live.some(row => row !== owner && row.id === message.id)) return;
        const before = this.content.nativeTodo;
        const contentRevision = message.historyOnly ? undefined : this.content.observe(owner,message.segments,message.pending);
        // A receipt for a held page may arrive in the microbatch interval. Extend
        // the existing unread interval now, without sending a notice per delta.
        if (contentRevision && this.unseen) this.content.unread = contentRevision;
        const nativeTodo = before !== this.content.nativeTodo ? this.content.nativeTodo : undefined;
        return {owner,contentRevision,nativeTodo};
    }

    /** Notifications carry no content payload and cannot advance the read watermark. */
    outside(revision?: number): Extract<ExtensionToWebview,{type:'mainHistory/state'}> | undefined {
        if (!revision || revision <= this.content.read || revision <= this.content.unread) return;
        const notify = !this.unseen;
        this.content.unread = revision;
        if (this.proposal) this.proposal.dirty = true;
        return notify ? {type:'mainHistory/state',mainHistory:this.state()} : undefined;
    }

    /** A microbatch can outlive the window that admitted it. Check the intended
     * screen as well as the committed one, including an unacknowledged eviction. */
    flushPatch(message: Patch): ReturnType<MainHistoryWindow['outside']> {
        const target = this.proposal ?? this.screen;
        const revision = message.contentRevision;
        if (!revision) return;
        if (this.archive || !target.ids.includes(message.id)) return this.outside(revision);
        if (target.start + target.ids.length === this.next) {
            target.delivered = Math.max(target.delivered ?? 0, revision);
        }
        return this.browsing || (this.sequence && !this.following) ? this.outside(revision) : undefined;
    }

    private state(rotate = false, view = this.screen, payload = false): MainHistoryState {
        const revision = view.revision;
        const markers = {readRevision:this.content.read,unreadRevision:this.content.unread};
        if(this.archive){
            const a=this.archive;
            if(rotate){a.older=a.more?randomUUID():undefined;a.newer=a.index?randomUUID():undefined;}
            return {...markers,generation:this.generation,revision,readOnly:true,older:a.older,newer:a.newer,resendIds:[],unseen:this.unseen||undefined};
        }
        if(this.reload && this.file && (rotate || !this.nativeHandle))this.nativeHandle=randomUUID();
        const oldest = this.ranges.at(-1)?.start ?? this.base;
        const canReadOlder = view.start > this.base || (!this.reload && (this.more || view.start > oldest));
        view.older = canReadOlder ? (!rotate && view.older || randomUUID()) : undefined;
        view.newer = view.start + view.ids.length < this.next ? (!rotate && view.newer || randomUUID()) : undefined;
        const tail = payload && !view.newer;
        if (tail) view.delivered = this.content.revision;
        return { ...markers, generation: this.generation, revision, older: view.older, newer: view.newer, resendIds: this.resendIds(view),
            ...(tail ? {contentRevision:view.delivered,nativeTodo:this.content.nativeTodo} : {}),
            unseen: this.unseen || undefined, reload: this.reload || undefined, native:this.reload ? this.nativeHandle : undefined };
    }

    /** Prepare a bounded replacement for one edge. A renderer that reports its viewport
     * must acknowledge the whole change; rejected revision numbers are never reused. */
    private change(added: string[], backwards: boolean, follow: boolean): WindowChange & {dropIds: string[]; mainHistory: MainHistoryState} {
        const baseRevision = this.screen.revision, nextRevision = ++this.serial;
        const overflow = Math.max(0, this.ids.length + added.length - WINDOW_SIZE);
        const kept = backwards ? this.ids.slice(0, this.ids.length - overflow) : this.ids.slice(overflow);
        const dropIds = backwards ? this.ids.slice(kept.length) : this.ids.slice(0, overflow);
        const target: Proposal = {
            start: this.start + (backwards ? -added.length : overflow), revision: nextRevision,
            ids: backwards ? added.concat(kept) : kept.concat(added), follow, unseen: this.unseen
        };
        if (backwards) target.delivered = this.screen.delivered;
        if (this.sequence) this.proposal = target;
        else this.screen = target;
        const mainHistory = this.state(true, target, !backwards);
        return {baseRevision, nextRevision, dropIds, mainHistory};
    }

    private async viewport(m: MainHistoryViewport): Promise<void> {
        if (!Number.isSafeInteger(m.sequence) || m.sequence <= this.sequence || typeof m.following !== 'boolean'
            || (m.contentRevision !== undefined && (!Number.isSafeInteger(m.contentRevision) || m.contentRevision < 0))
            || !Object.keys(m).every(k => ['type','generation','revision','sequence','following','anchorId','contentRevision','rejectedRevision'].includes(k))) return;
        const offer = this.proposal;
        const applied = offer && m.revision === offer.revision;
        const view = applied ? offer : this.screen;
        const rejecting = m.rejectedRevision !== undefined;
        if (m.revision !== view.revision || (rejecting && (!offer || applied || m.rejectedRevision !== offer.revision))
            || (view.ids.length ? !m.anchorId || !view.ids.includes(m.anchorId) : m.anchorId !== undefined)) return;
        this.sequence = m.sequence;
        this.following = !rejecting && !this.archive && m.following;
        if (applied) this.screen = offer;
        if (applied || rejecting) this.proposal = undefined;
        if (rejecting) {
            if (offer?.follow) this.outside(this.content.revision);
            await this.send({type:'mainHistory/state',mainHistory:this.state()});
            return;
        }
        if (this.proposal || this.archive) return;
        // The writer can advance many times while a single offer is in transport.
        // Re-read contiguous batches, never buffer their bodies or replay CLI actions.
        if (applied && offer.follow && this.following && this.end < this.next && !this.pending) {
            await this.navigate('follow', this.pending = Symbol());
            return;
        }
        // An ID acknowledgement is not a read receipt. Even a valid receipt can
        // only cover payloads sent to this screen, never an intervening patch.
        const wasUnread = this.unseen;
        if (this.following && this.end === this.next && !this.pending && m.contentRevision !== undefined
            && m.contentRevision <= (view.delivered ?? 0)) {
            this.content.read = Math.max(this.content.read,m.contentRevision);
        }
        const clear = wasUnread && !this.unseen;
        if (clear || (applied && (offer.dirty || offer.unseen !== this.unseen || this.end < this.next && !this.screen.newer))) {
            await this.send({type:'mainHistory/state',mainHistory:this.state()});
        }
    }

    /** A remounted renderer may have a hot array but no matching parse snapshot.
     * Deliver its first screen before I/O, then freeze the boundary before its first trim. */
    private async pinSource():Promise<void>{
        const pager=this.pager;
        if(!pager || pager.additions || !this.matches(chatSessionState.messages))return;
        if(!this.pinning){
            const work=pager.read(0).then(()=>{},()=>{/* A failed optional read remains retryable. */});
            this.pinning=work;
            await work;
            if(this.pinning===work)this.pinning=undefined;
        }else await this.pinning;
    }

    /** Post the live cache first. An aligned native prefix is a separate read-only prepend, never a second init. */
    async initialize(init: Init): Promise<boolean> {
        const rows = recent(this.live);
        this.start = -rows.length;
        this.ids = rows.map(row => row.id);
        const restore = this.more && rows.length < MAIN_HISTORY_PAGE_SIZE && rows.length === this.live.length;
        const ticket = this.pending = restore ? Symbol() : undefined;
        const posted = await this.send({ ...init, messages: rows, mainHistory: { ...this.state(false,this.screen,true), ...(restore ? { older: undefined } : {}) } });
        if (ticket && this.pending === ticket) {
            if (posted && this.matches(chatSessionState.messages)) await this.navigate('restore', ticket);
            else this.pending = undefined;
        } else if(posted && !ticket && this.more && !this.pager?.additions) {
            await this.pinSource();
        }
        return posted;
    }

    /** Never align to the mutable live tail. Even when the user has not paged yet,
     * the parsed snapshot ends at the last identity of the original window. */
    private align(rows: ChatMessage[]): number {
        const tail=rows.at(-1), original=this.witness(-1);
        if(!tail || !original || tail.id!==original.id || tail.role!==original.role)throw new Unaligned();
        return 0;
    }
    private original():ChatMessage[]{
        const rows:ChatMessage[]=[];
        for(let i=this.originalBase;i<0;i++){
            const row=this.witness(i);if(!row)throw new Unaligned();rows.push(row);
        }
        return rows;
    }

    /** Consume the verified overlap once, even if it spans several disk pages. Only the
     * missing prefix has logical positions before base. Never retain a second body cache. */
    private async mappedPrefix(ticket:symbol):Promise<Page> {
        const pager=this.pager!,live=this.original(),base=this.originalBase;
        let records:NativeRecord[]=[];
        for(let index=0;index<32;index++){
            const page=await pager.read(index);
            if(ticket!==this.pending || !this.matches(chatSessionState.messages) || pager!==this.pager
                || live.some((row,i)=>row.id!==this.witness(base+i)?.id))throw Error('Retired history read');
            if(!page.source || !this.sessionId || page.source.damaged)throw new Unaligned();
            records=page.source.records.concat(records);
            const joined=joinNative(live,records,page.source.file,this.sessionId);
            if(!joined){if(page.older===undefined)throw new Unaligned();continue;}
            if(joined.prefix>page.messages.length)throw new Unaligned();
            const end=base,start=end-joined.prefix;
            const messages=page.messages.slice(0,joined.prefix);
            this.skipped=index;this.prefixSize=joined.prefix;
            this.ranges.push({start,end});this.more=page.older!==undefined;
            joined.commit();
            live.forEach((row,i)=>{
                const group=joined.groups.get(row.id);
                if(group)this.projections.set(base+i,{id:row.id,role:row.role,records:group});
            });
            if(!joined.prefix && this.more)return this.native(1,ticket);
            return {start,end,messages};
        }
        throw new Unaligned();
    }

    /** Fetch a single overlapped line range. For a known range the native reader seeks directly to its EOF. */
    private async native(index: number,ticket:symbol): Promise<Page> {
        if (!this.pager || this.reload) throw new Unaligned();
        if(!index && !this.ranges.length && hasMappedTurns(this.original()))return this.mappedPrefix(ticket);
        const page = await this.pager.read(index+this.skipped);
        if(ticket!==this.pending || !this.matches(chatSessionState.messages))throw Error('Retired history read');
        if(!index && this.prefixSize!==undefined)page.messages=page.messages.slice(0,this.prefixSize);
        const known = this.ranges[index];
        const end = known?.end ?? (index ? this.ranges[index - 1].start : this.align(page.messages));
        const start = end - page.messages.length;
        if (known && start !== known.start) throw new Unaligned();
        if (!known) {
            // A 160-row live window can overlap two or more disk pages. Check every shared slot,
            // including the first native row on the far side of a page boundary.
            // Native restores already attest to each projected record's own byte range.
            // An unrelated skipped line elsewhere on the page cannot invalidate that proof.
            const source=page.source;
            const visible=source?.records.filter(r=>r.visible);
            if(new Set(page.messages.map(row=>row.id)).size!==page.messages.length)throw new Unaligned();
            for (let pos = Math.max(start, this.originalBase); pos < Math.min(end, 0); pos++) {
                const disk = page.messages[pos - start], live = this.witness(pos);
                if (!live || disk.id !== live.id || disk.role !== live.role) throw new Unaligned();
                if(source && visible?.[pos-start])verifySpan(live,source.file,[visible[pos-start]]);
            }
            this.ranges.push({ start, end });
            this.more = page.older !== undefined;
        }
        return { start, end, messages: page.messages };
    }

    /** Move the logical frontier only after verifying a whole row or a whole admitted turn.
     * Results and metadata are not display positions. A missing physical suffix remains retryable. */
    private mapThrough(position:number,tail:NativeHistoryTail):void {
        const records=tail.records;
        while(this.projected<=position){
            const at=this.projected,row=this.witness(at);
            if(!row || row.role==='system' || this.projectedIds.has(row.id))throw new Unaligned();
            let first=this.physical;
            while(first<records.length && !records[first].visible && records[first].results.length)first++;
            const native=records[first];
            if(!native)throw new AwaitingPublication();
            if(!native.visible || native.role!==row.role || !tail.unique(native.uuid) || native.sid && native.sid!==this.sessionId)throw new Unaligned();
            const previous=first?records[first-1].uuid:this.pager?.originalLast;
            if(native.parent && previous && native.parent!==previous)throw new Unaligned();
            if(native.visible===row.id && !historyTurn(row)){
                verifySpan(row,tail.fileKey,[native]);
                this.projections.set(at,{id:row.id,role:row.role,records:[native]});
                this.projectedIds.add(row.id);this.retired.delete(at);
                this.physical=first+1;this.projected++;continue;
            }
            const reply=this.witness(at+1),turn=reply && historyTurn(reply);
            if(!this.sessionId || row.role!=='user' || !reply || !turn || turn.user!==row.id || turn.invalid
                || this.projectedIds.has(reply.id))throw new Unaligned();
            const end=first+1+turn.records.length;
            if(!turn.complete || !turn.confirmed || reply.pending || end>records.length)throw new AwaitingPublication();
            const batch=records.slice(first,end);
            if(batch.some(r=>!tail.unique(r.uuid) || (r.response && this.mappedResponses.has(r.response))
                || r.calls.some(c=>this.mappedCalls.has(c))))throw new Unaligned();
            const joined=joinNative([row,reply],batch,tail.fileKey,this.sessionId,previous);
            if(!joined || joined.prefix)throw new Unaligned();
            joined.commit();
            for(const r of batch){
                if(r.response)this.mappedResponses.add(r.response);
                for(const c of r.calls)this.mappedCalls.add(c);
            }
            for(const item of [row,reply]){
                this.projections.set(this.projected,{id:item.id,role:item.role,records:joined.groups.get(item.id)!});
                this.projectedIds.add(item.id);this.retired.delete(this.projected++);
            }
            this.physical=end;
        }
    }

    /** Seek in display order. The last requested row can fall inside a multi-record reply. */
    private async projectedPage(position:number,ticket:symbol,step:number,limit:number):Promise<Page>{
        const pager=this.pager,tail=pager?.additions;
        if(!tail || this.reload)throw new Unaligned();
        const current=()=>ticket===this.pending && pager===this.pager && this.matches(chatSessionState.messages);
        const groups:Projection[]=[];
        for(let pos=position;pos<this.base && groups.length<limit;pos+=step){
            if(pos>=0 && pos>=this.projected){
                try{this.mapThrough(pos,tail);}
                catch(error){if(!groups.length || !(error instanceof AwaitingPublication))throw error;break;}
            }
            const group=this.projections.get(pos);
            if(!group){if(!groups.length)throw new Unaligned();break;}
            groups.push(group);
        }
        const rows=await tail.project(groups,current,MAX_HISTORY_BYTES);
        if(!current())throw Error('Retired history read');
        if(!rows.length)throw new Unaligned();
        const start=step<0?position+1-rows.length:position;
        return {start,end:start+rows.length,messages:step<0?rows.reverse():rows};
    }

    /** Prefer live rows for every overlapping position, including an in-flight assistant and late tool patches. */
    private async at(position: number,ticket:symbol,step:number,limit:number): Promise<Page | undefined> {
        if (position >= this.base) {
            if (position >= this.next) return;
            return { start: this.base, end: this.next, messages: this.live.slice() };
        }
        if(position>=0 || this.projections.has(position))return this.projectedPage(position,ticket,step,limit);
        const index = this.ranges.findIndex(range => range.start <= position && position < range.end);
        if (index >= 0) return this.native(index,ticket);
        if (this.ranges.length && position >= this.ranges[0].end) throw new Unaligned();
        while (this.more) {
            const page = await this.native(this.ranges.length,ticket);
            if (this.projections.has(position))return this.projectedPage(position,ticket,step,limit);
            if(!page.messages.length && !this.more)return;
            if (position >= page.end) throw new Unaligned();
            if (position >= page.start) return page;
        }
        return undefined;
    }

    /** Read at most one display page, even when the live/native boundary falls inside it. */
    private async adjacent(direction: Direction, limit: number, ticket: symbol, edge: number): Promise<ChatMessage[]> {
        const backwards = direction === 'older';
        const rows: ChatMessage[] = [];
        let bytes = 0, position = backwards ? edge - 1 : edge;
        let page: Page | undefined;
        const current=()=>ticket===this.pending && this.matches(chatSessionState.messages);
        if(this.pinning){await this.pinning;if(!current())return [];}
        if(this.pager?.additions && !this.reload){
            await this.extend();
            if(!current())return [];
        }
        while (rows.length < limit) {
            if (!page || position < page.start || position >= page.end) {
                try { page = await this.at(position,ticket,backwards?-1:1,limit-rows.length); }
                catch (error) {
                    // Only publication lag may split an otherwise verified page. The next
                    // request begins exactly at this gap, without changing the snapshot EOF.
                    if (!current())return [];
                    if(rows.length && error instanceof AwaitingPublication)break;
                    if(!rows.length || position!==this.base-1 || isChangedFile(error))throw error;
                    if(error instanceof Unaligned)this.reload=true;
                    break;
                }
                if (!current() || !page) break;
            }
            const row = position >= this.base ? this.display(this.live[position - this.base]) : page.messages[position - page.start];
            if (!row) throw new Unaligned();
            const size = Buffer.byteLength(JSON.stringify(row));
            if (rows.length && bytes + size > MAX_HISTORY_BYTES) break;
            bytes += size;
            rows.push(row);
            position += backwards ? -1 : 1;
            if (position >= this.next || (position < this.base && this.reload)) break;
        }
        return backwards ? rows.reverse() : rows;
    }

    /** Separate, one-page-at-a-time projection. Keep the live window untouched, including
     * its assistant object. The latest action always returns to that session, never resumes a CLI. */
    private async browse(direction:Direction|'native',requestId:string):Promise<void> {
        if(!this.file || this.pending)return;
        const previous=this.archive;
        const pager=previous?.pager ?? new NativeHistoryPager(this.file,undefined,this.sessionId);
        const index=previous ? previous.index+(direction==='older'?1:-1) : 0;
        const ticket=this.pending=Symbol();
        const current=()=>this.pending===ticket && this.matches(chatSessionState.messages);
        const result:Omit<MainHistoryUpdate,'mainHistory'>={type:'mainHistory/page',direction,requestId,generation:this.generation,messages:[],dropIds:[]};
        try{
            const page=await pager.read(index);
            if(!current())return;
            if(!page.messages.length || new Set(page.messages.map(m=>m.id)).size!==page.messages.length)throw new Unaligned();
            this.archive={pager,index,more:page.older!==undefined};
            this.screen.revision = ++this.serial;
            result.messages=page.messages;
        }catch{
            if(!current())return;
            result.error='retry';
        }finally{if(this.pending===ticket)this.pending=undefined;}
        await this.send({...result,mainHistory:this.state(!result.error)});
    }

    /** A new source or return from the independent archive has its own logical zero.
     * No byte coordinates, tool evidence or page handles outlive that boundary. */
    private resetSource():void {
        this.refreshEpoch++;
        this.pinning=undefined;
        this.pager=this.file ? new NativeHistoryPager(this.file,undefined,this.sessionId) : undefined;
        this.originalBase=this.base=-this.live.length;
        this.next=this.projected=this.physical=this.skipped=0;
        this.lastId=this.live.at(-1)?.id;
        this.projectedIds.clear();this.mappedResponses.clear();this.mappedCalls.clear();
        this.retired.clear();this.projections.clear();this.patchedTools.clear();
        for(const row of this.live)this.projectedIds.add(row.id);
        this.prefetched=false;this.prefixSize=undefined;this.ranges=[];this.nativeHandle=undefined;
        this.more=!!this.pager;this.reload=false;
    }

    /** One ticket per renderer. A latest request may supersede a slow page; ordinary clicks cannot race. */
    async receive(request: MainHistoryRequest | MainHistoryViewport): Promise<void> {
        if (request.generation !== this.generation || !this.owns(chatSessionState.messages)) return;
        if (request.type === 'mainHistory/viewport') return this.viewport(request);
        if (!validRequest(request) || !this.matches(chatSessionState.messages)) return;
        if (request.type==='mainHistory/native') {
            if(!this.archive && this.reload && this.nativeHandle && request.pageId===this.nativeHandle)await this.browse('native',request.requestId);
            return;
        }
        if (request.type === 'mainHistory/latest') {
            this.proposal = undefined;
            const superseded = !!this.pending;
            if(this.archive || this.reload){
                // Keep the archive isolated until the live response commits. Appends and patches
                // arriving during this read cannot target the archived DOM, even on equal IDs.
                // A previously incomplete writer may now have published its final records.
                this.resetSource();
                this.start=-this.ids.length;
            }
            const ticket = this.pending = Symbol();
            if(this.pinning)await this.pinning;
            if(ticket!==this.pending || !this.matches(chatSessionState.messages))return;
            let rows = recent(this.live);
            if (!superseded && !this.reload && rows.length < MAIN_HISTORY_PAGE_SIZE && rows.length === this.live.length) {
                const edge = this.base;
                try {
                    const prefix = await this.adjacent('older', MAIN_HISTORY_PAGE_SIZE - rows.length, ticket, edge);
                    if (ticket !== this.pending || !this.matches(chatSessionState.messages)) return;
                    rows = recent(edge === this.base ? [...prefix, ...this.live] : this.live);
                } catch (error) {
                    if (ticket !== this.pending || !this.matches(chatSessionState.messages)) return;
                    if (error instanceof Unaligned || isChangedFile(error)) this.reload = true;
                    rows = recent(this.live);
                }
            }
            rows=rows.map(row=>this.display(row));
            this.pending = undefined;
            this.archive = undefined;
            this.screen = {start: this.next - rows.length, ids: rows.map(row => row.id), revision: ++this.serial};
            this.following = false;
            await this.send({ type: 'mainHistory/page', direction: 'latest', requestId: request.requestId,
                generation: this.generation, messages: rows, dropIds: [], mainHistory: this.state(true,this.screen,true) });
            return;
        }
        const direction = request.type === 'mainHistory/older' ? 'older' : 'newer';
        if(this.archive){
            if(request.pageId && request.pageId===this.archive[direction])await this.browse(direction,request.requestId);
            return;
        }
        if (!request.pageId || request.pageId !== this.screen[direction]) return;
        if (this.pending || this.proposal) {
            // A manual click crossed an in-flight automatic append. Never consume
            // the cursor or leave the reader waiting on an ignored request.
            if (this.proposal || this.sequence) await this.send({type:'mainHistory/page',direction,requestId:request.requestId,
                generation:this.generation,mainHistory:this.state(),messages:[],dropIds:[],error:'retry'});
            return;
        }
        await this.navigate(direction, this.pending = Symbol(), request.requestId);
    }

    private async navigate(direction: Direction | 'restore' | 'follow', ticket: symbol, requestId?: string): Promise<void> {
        const backwards = direction === 'older' || direction === 'restore';
        const edge = backwards ? this.start : this.end;
        const current = () => ticket === this.pending && this.matches(chatSessionState.messages);
        const result: MainHistoryUpdate = { type: 'mainHistory/page', direction,
            requestId, generation: this.generation, messages: [], dropIds: [], mainHistory: this.state() };
        try {
            const limit = MAIN_HISTORY_PAGE_SIZE - (direction === 'restore' ? this.ids.length : 0);
            let rows = await this.adjacent(backwards ? 'older' : 'newer', limit, ticket, edge);
            if (!current()) return;
            if (edge !== (backwards ? this.start : this.end)) throw new Error('Viewport moved');
            if (direction === 'restore') {
                const kept = this.live.slice(this.start - this.base);
                const joined = recent([...rows, ...kept]);
                rows = joined.slice(0, Math.max(0, joined.length - kept.length));
            }
            const ids = rows.map(row => row.id);
            if (new Set([...this.ids, ...ids]).size !== this.ids.length + ids.length) throw new Unaligned();
            result.messages = rows;
            Object.assign(result, this.change(ids, backwards, direction === 'follow'));
        } catch (error) {
            if (!current()) return;
            if (error instanceof Unaligned || isChangedFile(error)) this.reload = true;
            result.error = this.reload ? 'reload' : 'retry';
        } finally {
            if (this.pending === ticket) this.pending = undefined;
        }
        if (result.error) result.mainHistory = this.state();
        const proposal = this.proposal;
        const sent = await this.send(result);
        if (!sent && proposal && this.proposal === proposal) this.undelivered(proposal.revision);
    }

    /** Queued historical tool patches must not change the live composer's running state. */
    /** A display-only result can accompany a retained history row, never an unrelated native archive. */
    displays(id:string):boolean {return !this.archive && (this.ids.includes(id) || this.proposal?.ids.includes(id)===true);}
    get readOnly():boolean {return !!this.archive;}
    get browsing(): boolean { return this.readOnly || this.end < this.next; }

    /** Patches belong only to the live object at its actual position. Resend keeps the same objects
     * in a replacement array, so its final flush additionally checks membership by reference. */
    includes(id: string, retained?: ChatMessage[]): boolean {
        if(this.archive)return false;
        const index = this.live.findIndex(row => row.id === id);
        if (index < 0 || (retained && retained[index] !== this.live[index])) return false;
        // The append can be on screen before its acknowledgement reaches the host.
        const position = this.base + index, offer = this.proposal;
        return this.ids[position - this.start] === id || (!!offer && offer.ids[position - offer.start] === id);
    }

    /** Dropping live rows revokes resend permission, not ownership of older on-screen records. */
    dropped(ids: string[]): ExtensionToWebview {
        this.base += ids.length;
        if (this.proposal) this.proposal.dirty = true;
        if (this.pager && !this.ranges.length) this.more = true;
        if(!this.prefetched && this.base>=0){this.prefetched=true;this.refresh();}
        return { type: 'messages/dropHead', ids, count: ids.length, mainHistory: this.state() };
    }

    append(row: ChatMessage): ExtensionToWebview | undefined {
        if (this.live.at(-1) !== row || this.lastId === row.id || this.ids.includes(row.id)) return;
        const contiguous = !this.archive && this.end === this.next;
        const follow = this.sequence ? this.following : this.ids.length < WINDOW_SIZE;
        this.lastId = row.id;
        this.next++;
        this.content.register(row);
        const revision = ++this.content.revision;
        if (!contiguous || !follow || (this.pending && this.sequence) || this.proposal) {
            const notify = !this.unseen || !this.screen.newer;
            this.content.unread = revision;
            if (this.proposal) this.proposal.dirty = true;
            return notify ? { type: 'mainHistory/state', mainHistory: this.state() } : undefined;
        }
        return { type: 'message/append', message: row, ...this.change([row.id],false,true) };
    }

    /** A failed post never transfers ownership of the old screen to a speculative row. */
    undelivered(revision?: number): void {
        if (this.proposal && this.proposal.revision === revision) {
            if (this.proposal.follow) this.outside(this.content.revision);
            this.proposal = undefined;
            this.following = false;
        }
    }

    /** A resend replaces the live array. Keep only a provably contiguous prefix, otherwise resync by ID. */
    truncate(previous: MainHistoryWindow, event: Truncate): Truncate {
        const index = previous.ids.indexOf(event.fromId ?? '');
        const prefix = previous.ids.slice(0, Math.max(0, index));
        const rows = recent(this.live);
        const keep = !event.resendRequestId && index >= 0 && prefix.length <= this.live.length
            && prefix.every((id, i) => this.live[this.live.length - prefix.length + i].id === id)
            && (prefix.length > 0 || !rows.length);
        this.ids = keep ? prefix : rows.map(row => row.id);
        this.start = -this.ids.length;
        return { ...event, generation: previous.generation, mainHistory: this.state(false,this.screen,true),
            dropIds: keep ? previous.ids.slice(index) : previous.ids.slice(), replacement: keep ? undefined : rows };
    }
}

/** Never forward filesystem errors, paths or JSON fragments to the Webview. */
function isChangedFile(error: unknown): boolean {
    return error instanceof Error && (/history.*(?:changed|identity mismatch)/i.test(error.message) || (error as NodeJS.ErrnoException).code === 'ENOENT');
}
