/** @file Local queue history: project only the assistant bubbles admitted by this execution. */
import type { ChatMessage, ChatSegment } from '../chat/protocol';
import type { Outcome } from './model';
import type { ReplyProof } from '../chat/cli/replyEvidence';
import { isDisplayOnly } from '../chat/parser/chatParser';
import { fencedAnswerCode } from '../remoteWorkspace/finalReply';

export const MAX_REPLIES = 200;
export const MAX_REPLY_TEXT = 64000;

/** The CLI can normalize inline <think> blocks to quoted lines in the SAME segment as the answer. */
function visibleText(text: string): string {
    const plain = text.replace(/<(think|thinking)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
    if (!plain.includes('💭')) return plain;
    let quoted = false;
    return plain.split(/\r?\n/).filter(line => {
        if (/^\s*>\s*💭/u.test(line)) quoted = true;
        else if (!/^\s*>/.test(line)) quoted = false;
        return !quoted;
    }).join('\n');
}

/** File references are generated duplicates (also generated for stderr); never export them separately. */
function answerPart(segment: ChatSegment): string {
    if (segment.thinking || segment.id?.startsWith('thinking:') || segment.tool) return '';
    if (segment.kind !== 'markdown' && segment.kind !== 'text' && segment.kind !== 'code' && segment.kind !== 'diff') return '';
    const text = visibleText(segment.text ?? '');
    return segment.kind === 'code' ? fencedAnswerCode({kind:'code', language:segment.language, text}) : text;
}

/** Hold only the current live bubble, so paging a long workflow cannot lose its earlier answers
 * or pin entire conversations, tool results and images. Read patched segments, not streaming deltas. */
export class TaskReplies {
    private live?: ChatMessage;
    private turn?: symbol;
    private terminal?: {outcome:'failed'|'succeeded'; proof?:ReplyProof; end:number; extra?:readonly ChatSegment[]};
    private settled = false;
    private readonly replies: string[] = [];
    private length = 0;
    private truncated = false;

    track(message: ChatMessage, turn?: symbol): void {
        if (this.settled || message.role !== 'assistant' || this.live === message) return;
        const previous = this.live, end = this.terminal?.end;
        this.live = message;
        this.turn = turn;
        this.terminal = undefined;
        if (previous) this.collect(previous, false, undefined, end);
    }

    /** Freeze the boundary, not the bubble. Unknown is not a terminal receipt. */
    observe(message:ChatMessage, turn:symbol, outcome:Outcome, proof?:ReplyProof, extra?:readonly ChatSegment[]):void {
        if (this.settled || this.terminal || message !== this.live || turn !== this.turn ||
            (proof && proof.turn !== turn) || (outcome !== 'succeeded' && outcome !== 'failed')) return;
        this.terminal = {outcome, proof, end:message.segments.length, extra};
    }

    private add(text: string): void {
        if (!text) return;
        if (this.replies.length >= MAX_REPLIES || this.length >= MAX_REPLY_TEXT) {
            this.truncated = true;
            return;
        }
        // Keep the last block intact for credential redaction before clipping in writeHistory.
        this.replies.push(text);
        this.length += text.length;
    }

    /** A later request (even with a hidden tool) or a tool call ends a progress reply. Only
     * the last uninterrupted answer of the last completed turn is eligible as the result. */
    private collect(message: ChatMessage, final: boolean, proof?:ReplyProof, end=message.segments.length): string {
        let request: string | undefined, response: string | undefined;
        let parts: string[] = [];
        let certified = false;
        for (let i=0; i<end; i++) {
            const segment = message.segments[i];
            if (isDisplayOnly(segment) || segment.kind === 'usage' || segment.tool?.name === 'System') continue;
            const boundary = segment.kind === 'tool' || segment.kind === 'error' || !!segment.tool;
            const text = boundary ? '' : answerPart(segment);
            const belongs = !!proof?.parts.has(segment) && (!proof.responseId || segment.responseMessageId === proof.responseId);
            // An SDK fallback can start a new answer even without a response ID.
            if (boundary || (request && segment.requestId && request !== segment.requestId)
                || (response && segment.responseMessageId && response !== segment.responseMessageId)
                || (parts.length && text.trim() && certified !== belongs)) {
                this.add(parts.join('\n').trim());
                parts = [];
                request = response = undefined;
            }
            if (!text.trim()) continue;
            certified = belongs;
            request ??= segment.requestId;
            response ??= segment.responseMessageId;
            parts.push(text);
        }
        const tail = parts.join('\n').trim();
        if (final && !message.pending && (!proof || (proof.complete && certified))) return tail;
        this.add(tail);
        return '';
    }

    /** A revocable stop may lose its handoff during fsync. Preview without consuming live answer evidence. */
    previewStop() {
        const copy = new TaskReplies();
        copy.live=this.live; copy.turn=this.turn; copy.terminal=this.terminal; copy.settled=this.settled;
        copy.length=this.length; copy.truncated=this.truncated; copy.replies.push(...this.replies);
        return copy.finish('cancelled');
    }

    /** Unknown is not consumption. A failed turn requires independent evidence
     * of a completed assistant response; an error receipt alone proves no text. */
    finish(status: Outcome) {
        if (status === 'unknown' || this.settled) return {result:'', replies:[] as string[], truncated:false};
        this.settled = true;
        const {live,terminal} = this;
        this.live = undefined;
        this.terminal = undefined;
        const final = status === 'succeeded' ? (!this.turn || terminal?.outcome === 'succeeded')
            : status === 'failed' && terminal?.outcome === 'failed' && !!terminal.proof?.complete;
        // A result received after the bubble was closed may carry its own final
        // segments. Project them locally without reopening the conversation.
        const source = live && terminal?.extra?.length
            ? {...live,segments:[...live.segments.slice(0,terminal.end), ...terminal.extra]} : live;
        const result = source ? this.collect(source,final,terminal?.proof,source===live ? terminal?.end : undefined) : '';
        return {result, replies:this.replies, truncated:this.truncated};
    }
}
