/** @file Ordered tool transcript projection with bounded results and allowlisted paths, excluding other inputs and reasoning. */
import { createHash } from 'node:crypto';
import type { ChatMessage, ChatSegment } from '../chat/protocol';
import type { RequestUsageSummary } from '../relay/requestUsage';
import { publicProse } from './publicProse';
import { fencedAnswerCode } from './finalReply';
import { safeToolResult } from './toolResult';
import { transcriptToolPaths } from './toolPaths';

const TOOL_STATUSES = ['pending', 'running', 'success', 'failed', 'permission_denied'];

/** One visible text block or tool call with its actual bounded output, sharing the normal transcript window. */
export interface ToolTranscriptRecord {
    id: string;
    role: 'assistant' | 'tool';
    text: string;
    toolName?: string;
    /** Bounded, credential-redacted path metadata; never a request to read or download a file. */
    toolPaths?: string[];
    toolStatus?: string;
    toolResult?: string;
    usage?: RemoteRecordUsage;
    createdAt: number;
    commandId?: string;
    truncated: boolean;
}

/** Display-only usage with no provider/account names or internal correlation IDs. */
export interface RemoteRecordUsage {
    modelId: string;
    inputTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
    outputTokens?: number;
    cacheHitRate?: number;
}

/** Export only measured counters for the exact request; omit credential-bearing or malformed IDs. */
function publicUsage(summary: RequestUsageSummary, secrets: string[]): RemoteRecordUsage | undefined {
    const modelId = summary.context.modelId;
    if (!modelId || Buffer.byteLength(modelId) > 512 || /[\s\p{Cc}\p{Cf}]/u.test(modelId) || secrets.some(key => key.length >= 8 && modelId.includes(key))) return;
    const usage: RemoteRecordUsage = { modelId };
    for (const key of ['inputTokens','cacheReadInputTokens','cacheCreationInputTokens','outputTokens'] as const) {
        const n = summary[key];
        if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) usage[key] = n;
    }
    if (Object.keys(usage).length === 1) return;
    const rate = summary.cacheHitRate;
    if (typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 && rate <= 100) usage.cacheHitRate = rate;
    return usage;
}

/** Extract only a genuine visible tool identifier, rejecting hidden tools and known credentials. */
export function transcriptToolName(segment: ChatSegment, secrets: string[] = []): string | undefined {
    const name = segment.tool?.name;
    if (segment.kind !== 'tool' || segment.thinking || typeof name !== 'string'
        || ['System', 'Agent', 'Task', 'EnterPlanMode', 'ExitPlanMode'].includes(name)
        || !/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/.test(name)
        || secrets.some(secret => secret.length >= 8 && name.includes(secret))) return undefined;
    return name;
}

/** Build an opaque stable record ID without exposing local call/request identity or consuming the 128-byte ID budget. */
export function recordId(message: ChatMessage, kind: string, identity: unknown): string {
    return kind + '-' + createHash('sha256').update(JSON.stringify([message.id, identity])).digest('hex');
}

/** Project actual call status/output without falling back to input, detail, summary or tool descriptions. */
function toolOutput(segment: ChatSegment, secrets: string[]): Pick<ToolTranscriptRecord, 'toolStatus' | 'toolResult' | 'truncated'> {
    const tool = segment.tool!;
    const status = tool.status === 'permission_denied' ? tool.status : tool.isError ? 'failed' : tool.status;
    const result = typeof tool.resultText === 'string' ? safeToolResult(tool.resultText, secrets) : undefined;
    return { ...(TOOL_STATUSES.includes(status) ? { toolStatus: status } : {}),
        ...(result ? { toolResult: result.text } : {}), truncated: result?.truncated ?? false };
}

/** Select record slots first and only redact selected calls, preserving original IDs and late result-only patches. */
export function assistantTranscript(message: ChatMessage, secrets: string[] = [], limit = Infinity, displayedUsage = new Set<string>()): ToolTranscriptRecord[] {
    if (message.role !== 'assistant') return [];
    const records: ToolTranscriptRecord[] = [];
    const seen = new Map<string, number>();
    const calls = new Map<string, ChatSegment[]>();
    const requests = new Map<ToolTranscriptRecord, string>();
    const usage = new Map<string, RequestUsageSummary>();
    // Only restore parser-separated code from the completed answer, never an intermediate tool step.
    let answerStart = message.segments.length;
    if (!message.pending) {
        while (answerStart > 0 && message.segments[answerStart - 1].kind !== 'tool') answerStart--;
    }
    let text: string[] = [], textStart = 0, textRequest = '';
    const metadata = { createdAt: message.createdAt, ...(message.remoteCommandId ? { commandId: message.remoteCommandId } : {}) };
    /** Commit only bounded public prose preceding an actual call or a completed message. */
    const flushText = () => {
        // A parser flush can put the last table row in a separate segment. Never add a blank
        // line if the preceding chunk already carried its line ending.
        const value = text.map((part, i) => i && !text[i - 1].endsWith('\n') ? '\n' + part : part).join('');
        if (value) {
            const row: ToolTranscriptRecord = { ...metadata, id: recordId(message, 'text', textStart), role: 'assistant', ...publicProse(value, secrets) };
            records.push(row); requests.set(row, textRequest);
        }
        text = [];
    };
    for (const [index, segment] of message.segments.entries()) {
        const request = segment.requestId || '';
        if (request && segment.requestUsage?.context.requestId === request) usage.set(request, segment.requestUsage);
        const name = transcriptToolName(segment, secrets);
        if (name) {
            const id = recordId(message, 'tool', [segment.requestId || '', segment.id || segment.responseCallId || index]);
            const previous = seen.get(id);
            if (previous !== undefined) { calls.get(id)!.push(segment); continue; }
            flushText(); seen.set(id, records.length); calls.set(id, [segment]);
            const row: ToolTranscriptRecord = { ...metadata, id, role: 'tool', toolName: name, text: '', truncated: false };
            records.push(row); requests.set(row, request);
        } else if ((segment.kind === 'markdown' || (segment.kind === 'code' && index >= answerStart))
            && !segment.thinking && !/^>\s*💭/.test(segment.text || '') && segment.text) {
            if (text.length && textRequest !== request) flushText();
            if (!text.length) { textStart = index; textRequest = request; }
            // The enclosing row still goes through publicProse before either size limit is applied.
            text.push(segment.kind === 'code' ? fencedAnswerCode(segment) : segment.text);
        }
    }
    if (!message.pending) flushText();
    // Preserve established IDs for ordinary completed messages with no tool calls.
    if (!seen.size && records.length === 1) records[0].id = message.id;
    const window = records.slice(Math.max(0, records.length - limit));
    for (let i = window.length - 1; i >= 0; i--) {
        const row = window[i], request = requests.get(row), summary = request && usage.get(request);
        if (!request || displayedUsage.has(request) || !summary) continue;
        const projected = publicUsage(summary, secrets);
        if (projected) { row.usage = projected; displayedUsage.add(request); }
    }
    return window.map(record => {
        for (const segment of calls.get(record.id) || []) {
            const paths = transcriptToolPaths(segment, secrets);
            const output = toolOutput(segment, secrets);
            record = { ...record, ...output,
                ...(paths.length ? { toolPaths: paths } : {}),
                ...(output.toolResult === undefined && record.toolResult !== undefined ? { toolResult: record.toolResult, truncated: record.truncated } : {}) };
        }
        return record;
    });
}

/** Hash call identities, status, results and allowlisted paths, including late patches; exclude all other inputs. */
export function toolTranscriptFingerprint(messages: ChatMessage[]): string {
    const digest = createHash('sha256');
    for (const message of messages) {
        if (message.role !== 'assistant') continue;
        for (const [index, segment] of message.segments.entries()) {
            const name = transcriptToolName(segment);
            if (!name) continue;
            const tool = segment.tool!;
            digest.update(JSON.stringify([message.id, segment.requestId || '', segment.id || segment.responseCallId || index, name, tool.status, tool.isError === true, transcriptToolPaths(segment), typeof tool.resultText === 'string' ? tool.resultText : null]));
        }
    }
    return digest.digest('hex');
}
