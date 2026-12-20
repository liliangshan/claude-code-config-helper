/** @file Ordered tool transcript projection with bounded results and allowlisted paths, excluding other inputs and reasoning. */
import { createHash } from 'node:crypto';
import type { ChatMessage, ChatSegment } from '../chat/protocol';
import type { RequestUsageSummary } from '../relay/requestUsage';
import { assistantSource } from '../chatRuntime/assistantSource';
import { publicProse } from './publicProse';
import { fencedAnswerCode } from './finalReply';
import { safeToolResult } from './toolResult';
import { afterTool,type FileIndex,type FileMetadata,type FileSlot } from './fileRecords';
import { FILE_TOOL } from '../fileAssistant/bridge';
import { transcriptToolPaths } from './toolPaths';

const TOOL_STATUSES = ['pending', 'running', 'success', 'failed', 'permission_denied'];

/** One visible text block or tool call with its actual bounded output, sharing the normal transcript window. */
export interface ToolTranscriptRecord {
    fileResult?: FileMetadata;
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
export function publicUsage(summary: RequestUsageSummary, secrets: string[]): RemoteRecordUsage | undefined {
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
function toolOutput(segment: ChatSegment, secrets: string[], sanitize: (text: string) => string): Pick<ToolTranscriptRecord, 'toolStatus' | 'toolResult' | 'truncated'> {
    const tool = segment.tool!;
    const status = tool.status === 'permission_denied' ? tool.status : tool.isError ? 'failed' : tool.status;
    const raw = tool.name===FILE_TOOL ? undefined : tool.resultText;
    const result = typeof raw === 'string' ? safeToolResult(raw.length > 1024 * 1024 ? raw : sanitize(raw), secrets) : undefined;
    return { ...(TOOL_STATUSES.includes(status) ? { toolStatus: status } : {}),
        ...(result ? { toolResult: result.text } : {}), truncated: result?.truncated ?? false };
}

interface AssistantSource { request: string; summary?: RequestUsageSummary }
export interface ProseSlot extends AssistantSource {
    role: 'assistant'; start: number; parts: ChatSegment[]; firstMarkdown?: number; live?: true; single?: true;
}
export interface CallSlot extends AssistantSource {
    role: 'tool'; id: string; name: string; calls: ChatSegment[];
}

/** Only index references here. Both host runtimes append to the original segment array
 * and replace identified segments in place. Capture the source offset before any filtering. */
export function assistantSlots(message: ChatMessage, secrets: string[], split = false): (ProseSlot | CallSlot)[] {
    if (message.role !== 'assistant') return [];
    const slots: (ProseSlot | CallSlot)[] = [];
    const calls = new Map<string, CallSlot>();
    const usage = new Map<string, RequestUsageSummary>();
    let answerStart = message.segments.length;
    if (!message.pending) {
        while (answerStart > 0 && message.segments[answerStart - 1].kind !== 'tool') answerStart--;
    }
    let prose: ProseSlot | undefined;
    for (const [index, segment] of message.segments.entries()) {
        const request = segment.requestId || '';
        if (request && segment.requestUsage?.context.requestId === request) usage.set(request, segment.requestUsage);
        const name = transcriptToolName(segment, secrets);
        if (name) {
            const origin = split ? assistantSource(message, segment, index) : {offset:index, request};
            const key = segment.id || segment.responseCallId || origin.offset;
            const id = recordId(message, 'tool', [origin.request, key]);
            const previous = calls.get(id);
            if (previous) { previous.calls.push(segment); continue; }
            prose = undefined;
            const slot: CallSlot = {role:'tool', id, name, request, calls:[segment]};
            slots.push(slot); calls.set(id, slot);
        } else if ((segment.kind === 'markdown' || (segment.kind === 'code' && index >= answerStart))
            && !segment.thinking && !/^>\s*💭/.test(segment.text || '') && segment.text) {
            if (!prose || prose.request !== request) {
                prose = {role:'assistant', start:index, request, parts:[]};
                slots.push(prose);
            }
            if (segment.kind === 'markdown') prose.firstMarkdown ??= index;
            prose.parts.push(segment);
        }
    }
    if (prose && message.pending) prose.live = true;
    // A request change may leave exactly one settled row even while another is pending.
    if (!calls.size && slots.length - (prose?.live ? 1 : 0) === 1 && slots[0].role === 'assistant') slots[0].single = true;
    for (const slot of slots) slot.summary = usage.get(slot.request);
    return slots;
}

/** Restore a parser-split table without inserting a blank line before its last row. */
export function joinedProse(slot: ProseSlot): string {
    const parts = slot.parts.map(s => s.kind === 'code' ? fencedAnswerCode(s) : s.text!);
    return parts.map((part, i) => i && !parts[i - 1].endsWith('\n') ? '\n' + part : part).join('');
}

export function legacyProseId(message: ChatMessage, slot: ProseSlot): string {
    return slot.single ? message.id : recordId(message, 'text', slot.start);
}

export function recordMetadata(message: ChatMessage, prose?: ProseSlot) {
    // The parser may emit a blank line before the first words. A leading code
    // fence can become visible at settlement without moving an existing time.
    const start = prose?.parts.find(part => part.kind === 'markdown' && part.text?.trim()) ?? prose?.parts[0];
    const first = start?.firstTextAt;
    const createdAt = first && Number.isSafeInteger(first) && first > 0 && first <= 8.64e15 ? first : message.createdAt;
    return { createdAt, ...(message.remoteCommandId ? { commandId: message.remoteCommandId } : {}) };
}

/** Apply patches only to a selected call; status-only events do not erase prior output. */
export function projectCall(message: ChatMessage, slot: CallSlot, secrets: string[], sanitize = (text: string) => text): ToolTranscriptRecord {
    let row: ToolTranscriptRecord = { ...recordMetadata(message), id:slot.id, role:'tool', toolName:slot.name, text:'', truncated:false };
    for (const segment of slot.calls) {
        const paths = transcriptToolPaths(segment, secrets);
        const output = toolOutput(segment, secrets, sanitize);
        row = { ...row, ...output, ...(paths.length ? { toolPaths: paths } : {}),
            ...(output.toolResult === undefined && row.toolResult !== undefined ? { truncated: row.truncated } : {}) };
    }
    return row;
}

/** The legacy projection always hides the pending tail and uses one mixed window. */
export function assistantTranscript(message: ChatMessage, secrets: string[] = [], limit = Infinity, displayedUsage = new Set<string>(),files?:FileIndex): ToolTranscriptRecord[] {
    const slots:(CallSlot|ProseSlot|FileSlot)[]=[];
    for (const slot of assistantSlots(message,secrets)) {
        if (slot.role==='assistant' && slot.live) continue;
        slots.push(slot);
        const file=slot.role==='tool' && afterTool(files,message,slot);
        if (file) slots.push(file);
    }
    const window = slots.slice(Math.max(0, slots.length - limit));
    const records = window.map((slot): ToolTranscriptRecord => slot.role==='file' ? {...slot.record} : slot.role === 'tool' ? projectCall(message, slot, secrets)
        : { ...recordMetadata(message, slot), id:legacyProseId(message, slot), role:'assistant', ...publicProse(joinedProse(slot), secrets) });
    for (let i = window.length - 1; i >= 0; i--) {
        const source=window[i];
        if (source.role==='file') continue;
        const {request, summary} = source;
        if (!summary || displayedUsage.has(request)) continue;
        const projected = publicUsage(summary, secrets);
        if (projected) { records[i].usage = projected; displayedUsage.add(request); }
    }
    return records;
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
