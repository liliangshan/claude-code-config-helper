/** @file Separate mail text budgets from the smaller browser/tool transcript limits. */
import { clipToolText, safeToolResult } from './toolResult';

/** Mail supports long final replies without changing the 16,000-unit browser record budget. */
export const MAIL_REPLY_LIMIT = 60000;
const FRAME_LIMIT = 256 * 1024;

/** Redact credentials and binary data before applying the mail-only UTF-16 budget. */
export function safeMailReply(value: string, secrets: string[] = []): { text: string; truncated: boolean } {
    return safeToolResult(value, secrets, MAIL_REPLY_LIMIT);
}

/** Fit only the email field to the existing WS budget, preserving task identity and the original browser result. */
export function fitMailFrame<T extends Record<string, unknown>>(frame: T, field: 'result' | 'finalReply', truncatedField: 'truncated' | 'finalReplyTruncated'): T {
    const text = frame[field];
    if (typeof text !== 'string' || Buffer.byteLength(JSON.stringify(frame)) <= FRAME_LIMIT) return frame;
    let low = 0, high = text.length;
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        const candidate = { ...frame, [field]: clipToolText(text, middle), [truncatedField]: true };
        if (Buffer.byteLength(JSON.stringify(candidate)) <= FRAME_LIMIT) low = middle;
        else high = middle - 1;
    }
    return { ...frame, [field]: clipToolText(text, low), [truncatedField]: true };
}
