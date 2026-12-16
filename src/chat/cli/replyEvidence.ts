/** @file Process-local ownership for parsed CLI replies. Never serialize a turn, a tool input or a second copy of the text. */
import type { CliTurnResult } from './cliAdapter';
import type { ChatSegment } from '../protocol';
import { isDisplayOnly } from '../parser/chatParser';

export interface ReplyProof {
    readonly turn?: symbol;
    readonly responseId?: string;
    readonly complete: boolean;
    readonly parts: WeakSet<ChatSegment>;
}

// Bind the parsed event before the host's asynchronous event lane. No field on
// stdout, in a persisted conversation or in a Webview can supply this identity.
const turns = new WeakMap<object,symbol>();
export function parsedTurn(event:object):symbol|undefined { return turns.get(event); }

// Receipt time is advisory, not reply evidence. Keep it out of saved segments and wire payloads.
const responseTimes = new WeakMap<object,number>();
export function markModelResponse(event:object, receivedAt:number):void {
    if (Number.isSafeInteger(receivedAt) && receivedAt > 0) responseTimes.set(event, receivedAt);
}
export function modelResponseAt(event:object):number|undefined { return responseTimes.get(event); }

/** A missing flag is inconclusive. No display text participates in this decision. */
export function cliOutcome(result?:CliTurnResult):'succeeded'|'failed'|'unknown' {
    if (result?.isError === true || result?.subtype?.startsWith('error')) return 'failed';
    return result?.isError === false ? 'succeeded' : 'unknown';
}

/** Only an explicit message-level stop can certify a visible explanation on a
 * failed CLI turn. A result's own error string is diagnostic, never an answer. */
export class ReplyTrace {
    private responseId?: string;
    private parts = new WeakSet<ChatSegment>();
    private stop?: string;
    private hasText = false;
    private tool = false;
    constructor(readonly turn?: symbol) {}

    bind<T extends object>(event:T):T {
        if (this.turn) turns.set(event,this.turn);
        return event;
    }
    start(id?:string):void {
        this.responseId = id || undefined;
        this.parts = new WeakSet();
        this.hasText = this.tool = false;
        this.stop = undefined;
    }
    boundary():void { this.tool = true; }
    stopped(reason:unknown):void {
        if (typeof reason === 'string') this.stop = reason;
    }
    add(segments:readonly ChatSegment[]):void {
        for (const segment of segments) {
            if (isDisplayOnly(segment) || segment.thinking) continue;
            if (segment.tool || segment.kind === 'tool') { this.boundary(); continue; }
            if (!['text','markdown','code','diff'].includes(segment.kind) || !segment.text?.trim()) continue;
            this.parts.add(segment);
            this.hasText = true;
        }
    }
    wrapper(message:Record<string,unknown>, segments:ChatSegment[], streamed:boolean):void {
        const id = typeof message.id === 'string' ? message.id : undefined;
        if (streamed && id !== this.responseId) return;
        if (!id || id !== this.responseId) this.start(id);
        if (Array.isArray(message.content) && message.content.some(b=>b?.type==='tool_use')) this.boundary();
        this.add(segments);
        this.stopped(message.stop_reason);
    }
    finish(success:boolean):ReplyProof {
        const ended = this.stop === 'end_turn' || this.stop === 'stop_sequence';
        const complete = this.hasText && !this.tool && (ended ? !!this.responseId || success : success && !this.stop);
        return {turn:this.turn,responseId:this.responseId,parts:this.parts,complete};
    }
}
