/** @file Validate the Messages envelope before routing; never include input values in validation errors. */
import type { ServerResponse } from 'node:http';
import type { UpstreamRequestContext } from './router';
import type { UsageReporter } from './usageReporter';

/** Finish an already-registered local conversion failure without manufacturing upstream evidence. */
export function rejectInvalidConversion(ctx: UpstreamRequestContext, reporter: UsageReporter, error: InvalidMessagesRequest): void {
    ctx.outcome?.fail('request_validation', 'invalid_request_error', false, error.message);
    ctx.outcome?.disableRetry();
    reporter.end('error');
    writeInvalidMessages(ctx.res, error);
}

/** Only fixed descriptions and numeric message indexes may appear in local client errors. */
export class InvalidMessagesRequest extends Error {}

/** Locate the final conversational turn; trailing CLI system reminders cannot replace it. */
export function lastConversationIndex(messages: unknown[]): number {
    for (let i = messages.length - 1; i >= 0; i--) {
        const role = (messages[i] as {role?: unknown} | null)?.role;
        if (role === 'user' || role === 'assistant') return i;
    }
    return -1;
}

/** Parse a Messages envelope before provider selection or request registration. Do not echo parser excerpts. */
export function parseMessagesRequest(raw: string): Record<string, unknown> {
    let value: unknown;
    try { value = JSON.parse(raw); } catch { throw new InvalidMessagesRequest('Expected a non-empty JSON object.'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InvalidMessagesRequest('Request body must be a JSON object.');
    const body = value as Record<string, unknown>;
    if (!Array.isArray(body.messages) || !body.messages.length) throw new InvalidMessagesRequest('messages must be a non-empty array.');
    for (const [i, message] of body.messages.entries()) {
        if (!message || !['user','assistant','system'].includes(message.role)) throw new InvalidMessagesRequest(`messages[${i}].role is missing or unsupported.`);
        const content: unknown = message.content;
        if (typeof content === 'string' ? !content.length : !Array.isArray(content) || !content.length || content.some(b => !b || typeof b.type !== 'string' || !b.type || (b.type === 'text' && typeof b.text !== 'string'))) {
            throw new InvalidMessagesRequest(`messages[${i}].content must contain text or typed content blocks.`);
        }
    }
    if (lastConversationIndex(body.messages) < 0) throw new InvalidMessagesRequest('messages must contain a user or assistant turn.');
    if (body.metadata !== undefined && (!body.metadata || typeof body.metadata !== 'object' || Array.isArray(body.metadata))) throw new InvalidMessagesRequest('metadata must be an object.');
    if (body.system !== undefined && typeof body.system !== 'string' && !Array.isArray(body.system)) throw new InvalidMessagesRequest('system must be text or an array of system blocks.');
    return body;
}

/** Prevent a lossy cleanup/conversion from silently submitting an earlier turn as the new request. */
export function emptyConvertedTurn(index: number): never {
    throw new InvalidMessagesRequest(`messages[${index}].content is empty after conversion; request was not forwarded.`);
}

/** Report a local 400 without request data, upstream status, or automatic retries. */
export function writeInvalidMessages(res: ServerResponse, error: InvalidMessagesRequest): void {
    if (res.headersSent || res.destroyed || res.writableEnded) return;
    res.writeHead(400, {'content-type':'application/json; charset=utf-8','x-should-retry':'false'});
    res.end(JSON.stringify({type:'error',error:{type:'invalid_request_error',message:error.message}}));
}
