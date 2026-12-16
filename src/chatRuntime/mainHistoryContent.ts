/** @file Main sidebar only: observe changes to the live transcript, never replay historical tools. */
import { createHash } from 'node:crypto';
import type { ChatMessage, ChatSegment, NativeTodoSnapshot } from '../chat/protocol';

type Items = NativeTodoSnapshot['items'];
const MAX_TODOS = 100, MAX_CHARS = 16384, MAX_FIELD = 512;

/** Incomplete input_json_delta and malformed lists are not instructions to clear. */
function todos(s: ChatSegment): Items | undefined {
    const tool = s.tool;
    if (s.kind !== 'tool' || tool?.name !== 'TodoWrite') return;
    let input = tool.input;
    if (input == null && tool.detail && tool.detail.length <= 65536) {
        try { input = JSON.parse(tool.detail); } catch { return; }
    }
    const list = (input as {todos?: unknown} | undefined)?.todos;
    if (!Array.isArray(list)) return;
    let left = MAX_CHARS;
    const take = (text: unknown) => {
        if (typeof text !== 'string') return '';
        const value = text.slice(0, Math.min(MAX_FIELD, left)).trim();
        left -= value.length;
        return value;
    };
    const items: Items = [];
    for (const item of list) {
        if (items.length === MAX_TODOS || !left) break;
        const status = item?.status;
        if (status !== 'pending' && status !== 'in_progress' && status !== 'completed') return;
        const content = take(item.content), activeForm = take(item.activeForm);
        if (!content && !activeForm) return;
        items.push({status, content:content || activeForm, ...(activeForm && content ? {activeForm} : {})});
    }
    return items;
}

/** Ignore accounting, diagnostics, and invisible scaffolding. Only keep a digest:
 * the stream adapter can modify a tool object in place between two deliveries. */
function fingerprint(s: ChatSegment): string | undefined {
    let fields: unknown;
    switch (s.kind) {
        case 'text': case 'markdown': case 'code': case 'diff':
            if (!s.text?.trim() && !s.thinking?.text?.trim()) return;
            fields = [s.text,s.language,s.thinking]; break;
        case 'image':
            if (!s.imageUrl && !s.generatedImage) return;
            fields = [s.imageUrl,s.generatedImage,s.alt]; break;
        case 'tool': {
            const tool = s.tool;
            if (!tool?.name || ['Agent','Task','EnterPlanMode','ExitPlanMode'].includes(tool.name)) return;
            fields = [tool.name,tool.status,tool.summary,tool.name === 'TodoWrite' ? todos(s) : tool.detail,
                tool.resultText,tool.isError]; break;
        }
        case 'task': if (!s.task) return; fields = [s.task.description,s.task.status,s.task.summary]; break;
        case 'fileRef': if (!s.filePath) return; fields = [s.filePath,s.startLine,s.endLine]; break;
        default: return;
    }
    return createHash('sha256').update(s.kind).update(JSON.stringify(fields)).digest('base64');
}

type Evidence = { pending: boolean; stamps: Map<number,string> };
type Scope = {sid?: string; cwd?: string; epoch?: string};
// An evicted TodoWrite may precede the whole live prefix on remount or resend.
// Never bind a snapshot by session name alone, or retain its original tool input.
const prefixes = new WeakMap<ChatMessage[],Scope & {items:Items}>();

/** A trim changes the live boundary but not the session. A cut only inherits
 * evidence strictly before the retained prefix, not tools in the removed tail. */
export function retainNativeTodos(live:ChatMessage[], dropped:ChatMessage[], scope:Scope, previous = live):void {
    const prefix = prefixes.get(previous);
    let items = prefix && prefix.sid === scope.sid && prefix.cwd === scope.cwd && prefix.epoch === scope.epoch ? prefix.items : undefined;
    for (const row of dropped) {
        if (row.role !== 'assistant') continue;
        for (const segment of row.segments) items = todos(segment) ?? items;
    }
    if (items) prefixes.set(live, {...scope,items});
}

/** Only current live objects may advance the content clock. Body digests and
 * the pending bit are captured before a CLI adapter can mutate these objects. */
export class MainHistoryContent {
    private readonly evidence = new WeakMap<ChatMessage,Evidence>();
    private readonly order = new WeakMap<ChatMessage,number>();
    private ordinal = 0;
    private lastRow = -1;
    private lastSlot = -1;
    nativeTodo?: NativeTodoSnapshot;
    revision = 0;
    read = 0;
    unread = 0;

    constructor(live:ChatMessage[], scope:Scope) {
        const prefix = prefixes.get(live);
        if (prefix && prefix.sid === scope.sid && prefix.cwd === scope.cwd && prefix.epoch === scope.epoch) {
            this.nativeTodo = {revision:1,items:prefix.items};
        }
        for (const row of live) this.register(row);
    }

    private remember(row:ChatMessage, slot:number, segment:ChatSegment):void {
        const position = this.order.get(row)!;
        if (position < this.lastRow || position === this.lastRow && slot < this.lastSlot) return;
        const items = todos(segment);
        if (!items) return;
        this.lastRow = position;
        this.lastSlot = slot;
        if (JSON.stringify(this.nativeTodo?.items) !== JSON.stringify(items)) {
            this.nativeTodo = {revision:(this.nativeTodo?.revision ?? 0)+1,items};
        }
    }

    register(row:ChatMessage):void {
        if (row.role !== 'assistant') return;
        this.order.set(row,this.ordinal++);
        const stamps = new Map<number,string>();
        row.segments.forEach((segment,index) => {
            const stamp = fingerprint(segment);
            if (stamp) stamps.set(index,stamp);
            this.remember(row,index,segment);
        });
        this.evidence.set(row,{stamps,pending:row.pending === true});
    }

    owns(row:ChatMessage):boolean { return this.evidence.has(row); }

    observe(row:ChatMessage, segments:ChatSegment[], pending?:boolean):number | undefined {
        const proof = this.evidence.get(row);
        if (!proof) return;
        let changed = false;
        for (const segment of segments) {
            // Producers first merge into the live row. Never accept a detached
            // snapshot, even if a later conversation happens to reuse the ID.
            const slot = row.segments.lastIndexOf(segment);
            if (slot < 0) continue;
            const stamp = fingerprint(segment);
            if (!stamp || stamp === proof.stamps.get(slot)) continue;
            proof.stamps.set(slot,stamp);
            this.remember(row,slot,segment);
            changed = true;
        }
        if (pending !== undefined && row.pending === pending) {
            if (proof.pending && !pending && proof.stamps.size) changed = true;
            proof.pending = pending;
        }
        return changed ? ++this.revision : undefined;
    }
}
