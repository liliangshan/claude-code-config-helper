/** @file Extract complete final assistant output without exporting tools, thinking, user prompts or previous turns. */
import type { ChatMessage, ChatSegment } from '../chat/protocol';

/** Restore fences removed by the chat parser. A backtick run inside a sample cannot close its own block. */
export function fencedAnswerCode(segment: ChatSegment): string {
    if (segment.kind !== 'code' || !segment.text || segment.thinking || /^>\s*💭/.test(segment.text)) return '';
    const fences = segment.text.match(/`+/g) || [];
    const fence = '`'.repeat(fences.reduce((length, value) => Math.max(length, value.length + 1), 3));
    const language = (segment.language || '').replace(/[^A-Za-z0-9_#+.-]/g, '');
    return fence + language + '\n' + segment.text + (segment.text.endsWith('\n') ? '' : '\n') + fence;
}

/** Convert only existing visible answer content to mail text; file references never trigger file reads. */
function visibleAnswerText(segment: ChatSegment): string {
    if (segment.thinking || /^>\s*💭/.test(segment.text || '')) return '';
    if (segment.kind === 'markdown' || segment.kind === 'text') return segment.text || '';
    if (segment.kind === 'fileRef') return segment.sourceText || segment.text || segment.filePath || '';
    if (segment.kind === 'code') return fencedAnswerCode(segment);
    return '';
}

/** Read all visible answer segments after the final tool of a completed assistant message. */
export function finalAssistantText(message: ChatMessage | undefined): string {
    if (!message || message.role !== 'assistant' || message.pending) return '';
    let start = 0;
    for (let i = 0; i < message.segments.length; i++) {
        if (message.segments[i].kind === 'tool') start = i + 1;
    }
    return message.segments.slice(start).map(visibleAnswerText).filter(Boolean).join('\n').trim();
}

/** Collect consecutive final answer messages after the last tool, preserving paragraphs split by message_stop. */
export function finalAssistantReply(messages: readonly ChatMessage[]): string {
    const parts: string[] = [];
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message.role !== 'assistant' || message.pending) break;
        const substantive = message.segments.some(segment => segment.kind !== 'usage'
            && (segment.kind !== 'markdown' || !!segment.text?.trim() || !!segment.thinking));
        if (!substantive) continue;
        const text = finalAssistantText(message);
        if (text) parts.unshift(text);
        if (message.segments.some(segment => segment.kind === 'tool') || !text) break;
    }
    return parts.join('\n\n').trim();
}
