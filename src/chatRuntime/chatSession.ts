/**
 * Chat 会话状态：内存消息列表、workspaceState 持久化、assistant 消息拼装、
 * 历史会话 JSONL 解析与标题读写，以及 token 计量挂钩。
 *
 * 拆分自 extension.ts。依赖方向：位于 routeState / runtime 之上，
 * 对上层（webview 消息分发）的调用通过 {@link configureChatSession} 注入。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { constants as fsFlags, createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ChatMessage, ChatRoute, ChatSegment } from '../chat/protocol';
import { rememberAssistantSource } from './assistantSource';
import { Logger } from '../logger';
import type { TokenBudgetService } from '../relay/tokenBudget/service';
import { requestUsageRegistry } from './requestUsage';
import { notifyTranscriptChange } from '../remoteWorkspace/registry';
import type { RequestUsageSummary } from '../relay/requestUsage';
import { getChatViewHost, getExtensionContext } from '../runtime';
import { currentChatCliSessionIdSync, getChatCliConfigService, getChatCliSessionStore } from './cliLifecycle';
import { chatRouteState } from './routeState';
import {FILE_TOOL} from '../fileAssistant/bridge';
import {displayFileInput} from '../fileAssistant/source';
import { imageResultMessageFromPrompt } from '../imageTools/results';
import { holdResendOutput } from './resendStage';
import { mainOutputCommandId } from '../remoteWorkspace/mainToken';
import { mainWorkspaceOwner } from '../remoteWorkspace/workspaceOwner';
import { cacheAttachmentRow, hideManagedPaths, projectAttachmentRow } from '../chatQueue/attachmentProjection';
import { retainNativeTodos } from './mainHistoryContent';
import { NativeHistoryTail, snapshotEdge, guardDigest, type TailEdge, type HistoryLine } from './nativeHistoryTail';
import {cacheBindings,restoreBindings,nativeFileKey,nativeRecord,bindParsedRow,type NativeRecord,type CachedBindings} from './nativeHistoryBinding';

/** chatSession 对尚未拆出的上层模块的依赖，由 activate 在装配期注入。 */
export interface ChatSessionDeps {
    /** 取指定路由当前模型的展示名，用于 assistant 气泡标签。 */
    getModelLabelForRoute: (route: ChatRoute) => string | undefined;
}

/** 注入的上层依赖。 */
let deps: ChatSessionDeps | undefined;

/** 注入上层依赖；必须在任何其它导出函数之前调用。 */
export function configureChatSession(value: ChatSessionDeps): void {
    deps = value;
}

/** 读取已注入的依赖，未装配时抛错以暴露装配顺序问题。 */
function requireDeps(): ChatSessionDeps {
    if (!deps) throw new Error('chatSession 尚未装配');
    return deps;
}

/** workspaceState 中保存的 Chat 会话结构。 */
export interface PersistedChatSession {
    /** 数据结构版本号。 */
    version: 1;
    /** 最近一次保存时间戳。 */
    updatedAt: number;
    /** 已保存的 Chat 消息。 */
    messages: ChatMessage[];
    /** A local resend is a display cut, never permission to reload the removed native suffix. */
    localCut?: true;
    /** Private evidence for the retained tail, never forwarded in a session/init. */
    nativeBindings?: CachedBindings;
    /** Message-cache identity; older versions may omit it and require validation against native history. */
    sessionId?: string;
    /** Persisted remote context generation; changing history must invalidate the previous authorization. */
    remoteTargetEpoch?: string;
    /** Private cache pointer only. Neither field grants a view or remote operation authority. */
    queueGeneration?: string;
    queueScope?: string;
    /** Fixed launch directory associated with the message cache (legacy caches may store shell cwd). */
    cwd?: string;
    /** Independently retained shell location for remote authorization; absent on legacy records. */
    reportedCwd?: string;
}

/** Chat 会话 workspaceState 持久化键。 */
const CHAT_SESSION_STATE_KEY = 'claudeRouter.chat.session.v1';

/** Chat 会话隐私提示是否已经展示的 workspaceState 键。 */
const CHAT_SESSION_PRIVACY_NOTICE_KEY = 'claudeRouter.chat.sessionPrivacyNotice.v1';

/** 最多持久化的 Chat 消息数量，避免 workspaceState 过大。 */
const MAX_PERSISTED_CHAT_MESSAGES = 80;

/**
 * 内存中保留的 Chat 消息上限。
 *
 * 只对持久化做 80 条截断不够：内存里的消息数组若从不裁剪，长会话中
 * {@link appendAssistantSegments} 按 id 查找 segment 的 O(n) 扫描会逐渐变慢。
 * 这里取略大于持久化窗口的 160 条，兼顾"向上翻看"体验与内存有界。
 */
const MAX_IN_MEMORY_CHAT_MESSAGES = 160;
/** Native history is a recent display window, not the CLI's model context or source transcript. */
export const MAX_HISTORY_BYTES = 16 * 1024 * 1024;

/**
 * Chat 会话的内存状态容器。
 *
 * 用容器而非可变 `let` 导出，既满足「禁止导出可变 let」的约束，
 * 又保留调用方 `chatSessionState.messages = []` 这样的整表替换语义。
 */
export const chatSessionState: {
    /** 内存消息列表，用于 Webview reload 恢复。 */
    messages: ChatMessage[];
    /** 当前正在接收流式输出的 assistant 消息 ID。 */
    activeAssistantMessageId?: string;
    /** Identity of the messages shown in the main chat, independent of whether the CLI emitted init yet. */
    sessionId?: string;
    /** Persisted context generation, rotated when the user resets or replaces main-chat history. */
    remoteTargetEpoch?: string;
    /** Private cache pointer only. Neither field grants a view or remote operation authority. */
    queueGeneration?: string;
    queueScope?: string;
    /** Fixed launch directory that owns the displayed history (unverified on legacy caches). */
    cwd?: string;
    /** Latest protocol cwd. This is evidence for remote ownership, not a launch directory. */
    reportedCwd?: string;
} = { messages: [] };

function todoScope() {
    return {sid:chatSessionState.sessionId, cwd:chatSessionState.cwd, epoch:chatSessionState.remoteTargetEpoch};
}

/** A resend can leave an empty live prefix. Never repopulate it from the unmodified CLI transcript. */
const truncatedSessions = new WeakSet<ChatMessage[]>();

/** Retire the previous array identity before publishing the exact removed IDs to the sidebar. */
export function truncateMainSession(index: number, replacement?: {user:ChatMessage; assistant:ChatMessage}): void {
    const remaining = chatSessionState.messages.slice(0, index);
    const overflow: ChatMessage[] = [];
    if (replacement) {
        remaining.push(replacement.user, replacement.assistant);
        if (remaining.length > MAX_IN_MEMORY_CHAT_MESSAGES) overflow.push(...remaining.splice(0,remaining.length-MAX_IN_MEMORY_CHAT_MESSAGES));
    }
    retainNativeTodos(remaining,overflow,todoScope(),chatSessionState.messages);
    truncatedSessions.add(remaining);
    chatSessionState.messages = remaining;
    chatSessionState.activeAssistantMessageId = replacement?.assistant.id;
    pruneChatRequestUsage();
    schedulePersistChatSession();
}

/** Native path is derived from the verified launch root, not a shell cd, a view cursor or a title. */
export function mainHistoryFile(messages: ChatMessage[]): string | undefined {
    const { sessionId, cwd } = chatSessionState;
    if (messages !== chatSessionState.messages || !cwd || !sessionId || truncatedSessions.has(messages) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) return;
    const config = getChatCliConfigService()?.getConfig();
    if (config?.cwd !== cwd) return;
    return path.join(resolveClaudeProjectDir(cwd, config.cliEnv?.CLAUDE_CONFIG_DIR), `${sessionId}.jsonl`);
}

/** Deduplicate startup history reads when both the view and auto-open path restore concurrently. */
let chatHistoryRestore: Promise<void> | undefined;

/** Chat 会话持久化防抖定时器。 */
let chatSessionPersistTimer: NodeJS.Timeout | undefined;

/** TokenBudgetService 实例，用于 CLI usage segment 回填 contextWindow。 */
let tokenBudgetServiceRef: TokenBudgetService | undefined;

/** 注入 TokenBudgetService 实例；传 undefined 表示已释放。 */
export function setTokenBudgetServiceRef(value: TokenBudgetService | undefined): void {
    tokenBudgetServiceRef = value;
}

/** 读取 TokenBudgetService 实例，未装配时返回 undefined。 */
export function getTokenBudgetServiceRef(): TokenBudgetService | undefined {
    return tokenBudgetServiceRef;
}

/**
 * 从 workspaceState 恢复上一轮 Chat 会话。
 *
 * 仅恢复当前工作区内保存的消息，pending 消息会被标记为已结束，避免重载后误显示仍在生成。
 */
export function restorePersistedChatSession(): void {
    const persisted = getExtensionContext()?.workspaceState.get<PersistedChatSession>(CHAT_SESSION_STATE_KEY);
    chatSessionState.activeAssistantMessageId = undefined;
    chatSessionState.remoteTargetEpoch = typeof persisted?.remoteTargetEpoch === 'string' ? persisted.remoteTargetEpoch : undefined;
    chatSessionState.queueGeneration = persisted?.version===1 ? persisted.queueGeneration : undefined;
    chatSessionState.queueScope = persisted?.version===1 ? persisted.queueScope : undefined;
    chatSessionState.sessionId = undefined; chatSessionState.cwd = undefined; chatSessionState.reportedCwd = undefined;
    chatHistoryRestore = undefined;
    if (!persisted || persisted.version !== 1 || !Array.isArray(persisted.messages)) {
        chatSessionState.messages = [];
        return;
    }
    chatSessionState.sessionId = typeof persisted.sessionId === 'string' ? persisted.sessionId : undefined;
    chatSessionState.cwd = typeof persisted.cwd === 'string' ? persisted.cwd : undefined;
    chatSessionState.reportedCwd = typeof persisted.reportedCwd === 'string' ? persisted.reportedCwd : undefined;
    // Cache entries may be shared with workspaceState. Replace only unfinished tool cards on the view copy.
    chatSessionState.messages = sanitizePersistedChatMessages(persisted.messages).map((message) => ({
        ...message,
        pending: false,
        segments: message.segments.map(segment => segment?.tool?.status === 'running' || segment?.tool?.status === 'pending'
            ? { ...segment, tool: { ...segment.tool, status: 'interrupted' as const } } : segment)
    }));
    if (persisted.localCut === true) truncatedSessions.add(chatSessionState.messages);
    else restoreBindings(chatSessionState.messages,chatSessionState.sessionId,persisted.nativeBindings);
    Logger.info(`已恢复 Chat 会话消息：${chatSessionState.messages.length} 条`);
}

/** Restore the exact saved CLI history before showing chat; never replay a prompt or select another history. */
export async function ensureSidebarHistoryRestored(): Promise<void> {
    if (chatHistoryRestore) return chatHistoryRestore;
    const operation = restoreSidebarHistory(); chatHistoryRestore = operation;
    try { await operation; } finally { if (chatHistoryRestore === operation) chatHistoryRestore = undefined; }
}

/** Verify a legacy pointer against an actual conversation record, without materializing a long transcript. */
export async function confirmsNativeSession(file: string, sessionId: string): Promise<boolean> {
    const input = createReadStream(file, { encoding: 'utf8' });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
        for await (const line of lines) {
            let record;
            try { record = JSON.parse(line); } catch { continue; }
            if (!record || record.isSidechain || (record.type !== 'user' && record.type !== 'assistant')) continue;
            return record.sessionId === sessionId;
        }
        return false;
    } catch { return false; }
    finally { lines.close(); input.destroy(); }
}

/** Match UI cache to the CLI identity, loading native history when cached messages are absent or mismatched. */
async function restoreSidebarHistory(): Promise<void> {
    const config = getChatCliConfigService()?.getConfig();
    if (!config?.cwd) return;
    const originalMessages = chatSessionState.messages, originalLength = originalMessages.length;
    const oldCwd = chatSessionState.cwd, oldSid=chatSessionState.sessionId, oldEpoch=chatSessionState.remoteTargetEpoch;
    const current=()=>{
        const now=getChatCliConfigService()?.getConfig();
        return originalMessages===chatSessionState.messages && originalLength===originalMessages.length
            && oldSid===chatSessionState.sessionId && oldCwd===chatSessionState.cwd && oldEpoch===chatSessionState.remoteTargetEpoch
            && now?.cwd===config.cwd && now?.cliEnv?.CLAUDE_CONFIG_DIR===config.cliEnv?.CLAUDE_CONFIG_DIR;
    };
    const sessionId = currentChatCliSessionIdSync() || await getChatCliSessionStore()?.readSessionId(config.cwd, 'normal');
    if (!current() || !sessionId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) return;
    const directoryChanged = !!oldCwd && oldCwd !== config.cwd;
    // A legacy cache could contain the last reported shell directory. Only repair the same
    // native session, in the same canonical open root, after the launch history was verified.
    if (directoryChanged && (chatSessionState.reportedCwd !== undefined || chatSessionState.sessionId !== sessionId ||
        !mainWorkspaceOwner(vscode.workspace.workspaceFolders?.map(folder => folder.uri.fsPath) ?? [], config.cwd, oldCwd))) return;
    if (truncatedSessions.has(chatSessionState.messages) && chatSessionState.sessionId === sessionId && oldCwd === config.cwd) return;
    if (chatSessionState.messages.length && chatSessionState.sessionId === sessionId && oldCwd === config.cwd) {
        if (chatSessionState.reportedCwd === undefined) { chatSessionState.reportedCwd = oldCwd; schedulePersistChatSession(); }
        return;
    }
    const file = path.join(resolveClaudeProjectDir(config.cwd, config.cliEnv?.CLAUDE_CONFIG_DIR), `${sessionId}.jsonl`);
    if (directoryChanged && !await confirmsNativeSession(file, sessionId)) return;
    const metadataOnly = directoryChanged && originalLength > 0;
    const messages = metadataOnly ? originalMessages : await parseSessionJsonl(file,{expectedSessionId:sessionId});
    const currentId = currentChatCliSessionIdSync() || await getChatCliSessionStore()?.readSessionId(config.cwd, 'normal');
    if (currentId !== sessionId || !current() || chatSessionState.activeAssistantMessageId) return;
    const sameCache = (!chatSessionState.sessionId || chatSessionState.sessionId === sessionId) && (!chatSessionState.cwd || chatSessionState.cwd === config.cwd);
    // An empty/non-readable native history is not evidence that the saved transcript is empty.
    // In particular, never retag a populated cache as belonging to a different CLI.
    if (!messages.length) return;
    if (directoryChanged && (chatSessionState.cwd !== oldCwd || chatSessionState.sessionId !== sessionId ||
        chatSessionState.reportedCwd !== undefined)) return;
    if (!metadataOnly) {
        if (sameCache) requestUsageRegistry.restoreSegmentUsage(sessionId, messages, originalMessages);
        else {
            chatSessionState.remoteTargetEpoch = randomUUID();
            chatSessionState.queueGeneration = chatSessionState.queueScope = undefined;
        }
        chatSessionState.messages = messages;
    }
    // In a legacy repair keep rendered messages, usage and target generation; preserve the shell location separately.
    const reported = directoryChanged ? oldCwd : (sameCache ? chatSessionState.reportedCwd : undefined);
    chatSessionState.reportedCwd = reported ?? config.cwd;
    chatSessionState.sessionId = sessionId; chatSessionState.cwd = config.cwd;
    await flushPersistedChatSession();
    await pushSessionTitleToWebview(config.cwd, sessionId);
    Logger.info(`[session/restore] 主区历史已恢复：sessionId=${sessionId}, messages=${chatSessionState.messages.length}`);
}

/**
 * 规范化 workspaceState 中恢复出的 Chat 消息。
 *
 * @param messages 从持久化状态读取出的消息数组。
 * @returns 校验并裁剪后的消息数组。
 */
export function sanitizePersistedChatMessages(messages: ChatMessage[]): ChatMessage[] {
    return messages
        .filter((message) => !!message && typeof message.id === 'string' && Array.isArray(message.segments))
        .slice(-MAX_PERSISTED_CHAT_MESSAGES)
        .map(cacheAttachmentRow)
        .map((message) => ({
            id: message.id,
            role: message.role,
            segments: message.segments,
            text: message.text,
            ...(message.privateAttachmentPrompt===true ? {privateAttachmentPrompt:true as const} : {}),
            ...(message.attachmentBinding ? {attachmentBinding:message.attachmentBinding} : {}),
            ...(message.attachmentUnavailable ? {attachmentUnavailable:true as const} : {}),
            pending: !!message.pending,
            route: message.route === 'normal' || message.route === 'taskFlow' ? message.route : undefined,
            modelLabel: typeof message.modelLabel === 'string' && message.modelLabel.trim() ? message.modelLabel : undefined,
            createdAt: typeof message.createdAt === 'number' ? message.createdAt : Date.now()
        }));
}

type ToolOutcome = 'success' | 'failed';
type HistoryOutcomes = Map<string, ToolOutcome>;
interface HistoryRecord {
    message?: ChatMessage;
    /** Invalid lines remain invisible to independent browsing, but cannot certify an overlap. */
    damaged?:boolean;
    native?: NativeRecord;
    results?: [string, ToolOutcome][];
}

/** Project one native record without consuming outcomes: a lookahead may belong to the next page. */
function decodeHistoryLine(line: HistoryLine, outcomes: HistoryOutcomes, fallbackTime: number, expectedSessionId?: string): HistoryRecord | undefined {
    const trimmed = line.bytes.toString('utf8').trim();
    if (!trimmed) return;
    let rec: Record<string, unknown>;
    try { rec = JSON.parse(trimmed); } catch { return {damaged:true}; }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec) || rec.isSidechain) return;
    if (rec.type !== 'user' && rec.type !== 'assistant') return;
    // Older files can omit sessionId. A conflicting explicit owner is never a valid resume target.
    if (expectedSessionId && rec.sessionId !== undefined && rec.sessionId !== expectedSessionId) {
        throw new Error('History session identity mismatch');
    }
    const msg = rec.message as {
        id?: string;
        content?: string | Array<{ type: string; text?: string; thinking?: string; name?: string; id?: string; input?: unknown; tool_use_id?: string; is_error?: boolean }>;
        model?: string;
    } | undefined;
    if (!msg || (typeof msg.content !== 'string' && !Array.isArray(msg.content))) return;
    const content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : msg.content;
    const timestamp = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : rec.timestamp;
    const ts = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : fallbackTime;
    // Derive a stable identity only for visible legacy rows, not for large hidden tool results.
    const identity = () => typeof rec.uuid === 'string' && rec.uuid ? rec.uuid
        : `hist_${line.start}_${createHash('sha256').update(line.bytes).digest('hex').slice(0, 16)}`;
    if (rec.type === 'user') {
        const results: [string, ToolOutcome][] = [];
        const texts: string[] = [];
        for (const block of content) {
            if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.tool_use_id) {
                results.push([block.tool_use_id, block.is_error === true ? 'failed' : 'success']);
            } else if (block?.type === 'text' && typeof block.text === 'string' && block.text) texts.push(block.text);
        }
        if (!texts.length) return { results, native:nativeRecord(rec,line) };
        const text = texts.join('\n');
        const message: ChatMessage = imageResultMessageFromPrompt(text, vscode.env.language.toLowerCase(), ts)
            ?? { id: identity(), role: 'user', segments: [{ kind: 'text', text }], text, createdAt: ts };
        return { message:projectAttachmentRow(message), results, native:nativeRecord(rec,line,message.id) };
    }
    const uuid = identity();
    const segments: ChatSegment[] = [];
    for (const c of content) {
        if (!c || typeof c !== 'object') continue;
        if (c.type === 'text' && typeof c.text === 'string' && c.text) {
            segments.push({ kind: 'markdown', text: c.text });
        } else if (c.type === 'thinking' && typeof c.thinking === 'string' && c.thinking) {
            segments.push({ id: `thinking:${uuid}:${segments.length}`, kind: 'markdown', text: c.thinking,
                thinking: { text: c.thinking, complete: true } });
        } else if (c.type === 'tool_use' && typeof c.name === 'string' && c.name) {
            const id = typeof c.id === 'string' && c.id ? c.id : undefined;
            const input=c.name===FILE_TOOL ? displayFileInput(c.input) : c.input;
            const inputStr = input ? JSON.stringify(input, null, 2) : '';
            segments.push({ id, kind: 'tool', tool: { name: c.name, status: (id && outcomes.get(id)) || 'interrupted',
                summary: c.name, detail: inputStr, input } });
        }
    }
    if (!segments.length) return;
    for (const segment of segments) {
        if (typeof msg.id === 'string') segment.responseMessageId = msg.id;
        if (segment.kind === 'tool' && segment.id) segment.responseCallId = segment.id;
    }
    return { native:nativeRecord(rec,line,uuid), message: { id: uuid, role: 'assistant', segments, modelLabel: typeof msg.model === 'string' ? msg.model : undefined, createdAt: ts } };
}

/** Main-chat display pages are independent of the 80/160 cache and live windows. */
export const MAIN_HISTORY_PAGE_SIZE = 100;

interface HistoryRange {
    start: number;
    end: number;
    digest: string;
    /** Only outcomes actually needed by calls in this range whose results occurred on newer pages. */
    seeds: HistoryOutcomes;
}

/** Restore and paging share visibility, tool matching and the serialized-message byte budget. */
async function scanHistory(handle: fs.FileHandle, end: number, paging?: {
    start?: number; inherited: HistoryOutcomes; fallbackTime: number;
}, expectedSessionId?: string) {
    const messages: ChatMessage[] = [];
    const records: NativeRecord[]=[];
    const outcomes = new Map(paging?.inherited);
    const seeds: HistoryOutcomes = new Map();
    const fallbackTime = paging?.fallbackTime ?? Date.now();
    const limit = paging ? MAIN_HISTORY_PAGE_SIZE : MAX_IN_MEMORY_CHAT_MESSAGES;
    const digest = paging && createHash('sha256');
    let scanned = 0, retainedBytes = 0, start = paging?.start ?? 0;
    let reachedStart = true, damaged = false;
    let guard=guardDigest(Buffer.alloc(0)),edge:TailEdge|undefined;
    for await (const line of reverseHistoryLines(handle, end, start,block=>{guard=guardDigest(block);})) {
        if(!scanned)edge=snapshotEdge(end,guard,line);
        scanned++;
        const record = decodeHistoryLine(line, outcomes, fallbackTime, expectedSessionId);
        if(record?.damaged)damaged=true;
        const message = record?.message;
        if (message) {
            // Look through invisible records for the first *displayable* older row. Never consume
            // its tool data, even if the same row contains both user text and a tool result.
            if (messages.length >= limit) { start = line.end; break; }
            const size = Buffer.byteLength(JSON.stringify(message));
            if (messages.length && retainedBytes + size > MAX_HISTORY_BYTES) { start = line.end; break; }
            retainedBytes += size;
            messages.push(message);
            for (const segment of message.segments) {
                if (segment.kind !== 'tool' || !segment.id) continue;
                const inherited = paging?.inherited.get(segment.id);
                if (inherited) seeds.set(segment.id, inherited);
                if (!outcomes.delete(segment.id) && segment.tool) segment.tool.status = 'interrupted';
                const status=segment.tool?.status;
                if(record?.native && (status==='success' || status==='failed'))(record.native.completed??=[]).push([segment.id,status]);
            }
        }
        if(record?.native)records.push(record.native);
        for (const [id, status] of record?.results ?? []) {
            if (!outcomes.has(id)) outcomes.set(id, status);
        }
        digest?.update(`${line.start}:`).update(line.bytes);
        // The original restore path needs no lookahead or page metadata.
        if (!paging && (messages.length >= limit || retainedBytes >= MAX_HISTORY_BYTES)) {
            reachedStart = line.start === 0;
            break;
        }
    }
    return { messages: messages.reverse(), records:records.reverse(), edge:edge??snapshotEdge(end,guard), damaged, scanned, reachedStart: reachedStart && !start, outcomes, range: { start, end, seeds, digest: digest?.digest('hex') ?? '' } };
}

/** Retain the original EOF and its boundary proof, not projected bodies. */
const restoredSources = new WeakMap<ChatMessage[], { path: string; snapshot: Stats; edge:TailEdge; calls:NativeRecord[]; last?:string; lastId:string; firstId?: string }>();

/** A complete disk restore need not probe a phantom page when its first row is still live. */
export function mainHistoryStartsHere(rows: ChatMessage[], file: string): boolean {
    const source = restoredSources.get(rows);
    return !!source?.firstId && source.path === file && source.firstId === rows[0]?.id;
}

/**
 * Read native history with response identities and visible thinking metadata; never load signatures or replay tasks.
 * @param jsonlPath Requested session's native history file.
 * @param options.strict Reject missing, unreadable or empty history before an explicit switch changes chat state.
 * @param options.expectedSessionId Check explicit conversation owners during the same bounded read.
 */
export async function parseSessionJsonl(jsonlPath: string, options: { strict?: boolean; expectedSessionId?: string } = {}): Promise<ChatMessage[]> {
    const selected = options.expectedSessionId ? await fs.lstat(jsonlPath).catch(error=>{if(options.strict)throw error;return null;}) : undefined;
    if (selected===null || (selected && !selected.isFile() && !options.strict))return [];
    if (selected && !selected.isFile()) throw new Error('Invalid CLI history file');
    let handle: fs.FileHandle;
    try {
        handle = await fs.open(jsonlPath, 'r');
    } catch (e) {
        Logger.warn('[parseSessionJsonl] 历史文件无法打开');
        if (options.strict) throw e;
        return [];
    }
    try {
        const snapshot = await handle.stat();
        if (selected && (!snapshot.isFile() || selected.dev !== snapshot.dev || selected.ino !== snapshot.ino)) throw new Error('History file changed');
        const { messages, records, edge, scanned, reachedStart } = await scanHistory(handle, snapshot.size, undefined, options.expectedSessionId);
        if(selected){
            checkHistoryFile(snapshot,await handle.stat());
            checkHistoryFile(snapshot,await fs.lstat(jsonlPath));
        }
        const key=nativeFileKey(jsonlPath,snapshot);
        records.filter(r=>r.visible).forEach((r,i)=>bindParsedRow(messages[i],key,r));
        if (messages.length) restoredSources.set(messages, { path: jsonlPath, snapshot, edge,
            calls:records.filter(r=>r.calls.length), last:records.at(-1)?.uuid, lastId:messages[messages.length-1].id,
            firstId: reachedStart ? messages[0].id : undefined });
        Logger.info(`[parseSessionJsonl] scanned=${scanned} parsed=${messages.length}`);
        if (options.strict && !messages.length) throw new Error('The selected history contains no readable conversation messages.');
        return messages;
    } catch (error) {
        if (options.strict) throw error;
        Logger.warn('[parseSessionJsonl] 历史读取中断，保留原会话。');
        return [];
    } finally { await handle.close(); }
}

/** Host-only indexes: zero is the newest page of this snapshot, not a Webview cursor. */
export interface NativeHistoryPage {
    /** Host-only; transport projects messages explicitly. */
    source?: {file:string;records:NativeRecord[];damaged:boolean};
    messages: ChatMessage[];
    older?: number;
    newer?: number;
}

/** A snapshot may grow, but replacement, shrinkage and same-size rewrites invalidate its indexes. */
function checkHistoryFile(snapshot: Stats, current: Stats): void {
    if (!current.isFile() || current.dev !== snapshot.dev || current.ino !== snapshot.ino ||
        current.birthtimeMs !== snapshot.birthtimeMs || current.size < snapshot.size ||
        (current.size === snapshot.size && current.mtimeMs !== snapshot.mtimeMs)) {
        throw new Error('Native history changed; reload the latest page.');
    }
}

/**
 * One read-only native snapshot. New ranges are discovered backwards; either direction can then
 * re-read just a known range. Retain byte offsets and tool evidence, never messages or an open fd.
 * Create a new pager for a new session, a truncate/resend or a fresh view of appended records.
 */
export class NativeHistoryPager {
    private snapshot?: Stats;
    private readonly ranges: HistoryRange[] = [];
    private frontier: HistoryOutcomes = new Map();
    private readonly fallbackTime = Date.now();
    private reading = false;
    private tail?:NativeHistoryTail;
    private lastUuid?:string;

    constructor(private readonly jsonlPath: string, restored?: ChatMessage[],private readonly expectedSessionId?:string) {
        const source = restored && restoredSources.get(restored);
        // A remount may receive the same, now trimmed array. Its old EOF only
        // describes a window whose last logical row still matches the parse.
        if (source && source.path === jsonlPath && restored?.at(-1)?.id===source.lastId) {
            this.snapshot=source.snapshot;
            this.installTail(source.snapshot,source.edge,source.last);
            this.tail?.registerSnapshot(source.calls);
        }
    }

    private installTail(snapshot:Stats,edge:TailEdge,last?:string):void {
        this.lastUuid=last;
        this.tail=new NativeHistoryTail(this.jsonlPath,snapshot,edge,
            line=>decodeHistoryLine(line,new Map(),this.fallbackTime,this.expectedSessionId));
    }
    get additions():NativeHistoryTail|undefined {return this.tail;}
    get originalLast():string|undefined {return this.lastUuid;}
    async refresh(current:()=>boolean=()=>true):Promise<void>{
        if(this.tail)await this.tail.refresh(current);
    }

    /** Only a previously returned neighbor or the snapshot's newest page is addressable. */
    async read(index = 0): Promise<NativeHistoryPage> {
        if (this.reading || !Number.isSafeInteger(index) || index < 0 || index > this.ranges.length ||
            (index > 0 && !this.ranges[index - 1].start)) throw new Error('Invalid native history page');
        this.reading = true;
        try {
            const file = await fs.lstat(this.jsonlPath);
            const snapshot = this.snapshot ?? file;
            checkHistoryFile(snapshot, file);
            this.tail?.check(file);
            const handle = await fs.open(this.jsonlPath, 'r');
            try {
                checkHistoryFile(file, await handle.stat());
                const known = this.ranges[index];
                const end = index === 0 ? snapshot.size : this.ranges[index - 1].start;
                const { messages, records, edge, damaged, outcomes, range } = await scanHistory(handle, end, {
                    start: known?.start, inherited: known?.seeds ?? this.frontier, fallbackTime: this.fallbackTime
                },this.expectedSessionId);
                checkHistoryFile(file, await handle.stat());
                checkHistoryFile(file, await fs.lstat(this.jsonlPath));
                if (known && (known.digest !== range.digest || known.start !== range.start)) {
                    throw new Error('Native history page changed; reload the latest page.');
                }
                // Commit only after successful verification. A failed read leaves its neighbor retryable.
                if (!known) {
                    this.snapshot = snapshot;
                    if (!index && !this.tail) this.installTail(snapshot,edge,records.at(-1)?.uuid);
                    this.tail?.registerSnapshot(records);
                    this.ranges.push(range);
                    this.frontier = range.start ? outcomes : new Map();
                }
                if (this.tail) {
                    let i=0;
                    for (const r of records) if(r.visible){
                        messages[i]=this.tail.decorate(messages[i],r.start);i++;
                    }
                }
                return { messages, ...(this.expectedSessionId ? {source:{file:nativeFileKey(this.jsonlPath,file),records,damaged}} : {}),
                    older: range.start ? index + 1 : undefined, newer: index ? index - 1 : undefined };
            } finally { await handle.close(); }
        } finally { this.reading = false; }
    }
}

/**
 * 推导 Claude Code 会话存储目录：`<configDir>/projects/<encodedCwd>`。
 *
 * 编码规则与 Claude Code 官方一致：把 cwd 中所有非 [a-zA-Z0-9] 字符替换为
 * `-`。该规则同时覆盖 POSIX 的 `/`、`.` 与 Windows 的 `:`、`\`，因此跨平台
 * 都能命中官方生成的目录名。注意不要做长度截断——官方不截断，截断会导致
 * 深路径（尤其 Windows 长路径）算出错误目录名。
 *
 * @param cwd 工作区目录绝对路径。
 * @param configDir CLI 实际配置目录；未提供时使用扩展宿主环境或默认目录。
 * @returns 该工作区对应的 projects 子目录绝对路径。
 */
export function resolveClaudeProjectDir(cwd: string, configDir?: string): string {
    const directory = configDir ?? process.env['CLAUDE_CONFIG_DIR'] ?? path.join(os.homedir(), '.claude');
    const encodedCwd = cwd.replace(/[^a-zA-Z0-9]/g, '-');
    return path.join(directory, 'projects', encodedCwd);
}

/** Yield whole JSONL lines, newest first, within a fixed range. Split on LF before decoding UTF-8.
 * @param fh Caller-owned read handle; memory scales with a block plus the longest line, not the transcript.
 * @param end Exclusive snapshot boundary. Later appends are invisible to this read.
 * @param begin Start of a previously visited page, always a complete line boundary.
 */
async function* reverseHistoryLines(fh: fs.FileHandle, end: number, begin = 0, onTail?:(bytes:Buffer)=>void): AsyncGenerator<HistoryLine> {
    const fragments: Buffer[] = [];
    let lineEnd = end;
    while (end > begin) {
        const start = Math.max(begin, end - 65536);
        const block = Buffer.allocUnsafe(end - start);
        let filled = 0;
        while (filled < block.length) {
            const { bytesRead } = await fh.read(block, filled, block.length - filled, start + filled);
            if (!bytesRead) throw new Error('History changed during read');
            filled += bytesRead;
        }
        if(onTail){onTail(block);onTail=undefined;}
        let right = block.length;
        while (right > 0) {
            const lf = block.lastIndexOf(10, right - 1);
            const piece = block.subarray(lf + 1, right);
            if (lf < 0) { fragments.push(piece); break; }
            const lineStart = start + lf + 1;
            if (fragments.length) {
                fragments.push(piece);
                yield { bytes: Buffer.concat(fragments.reverse()), start: lineStart, end: lineEnd };
                fragments.length = 0;
            } else if (piece.length) yield { bytes: piece, start: lineStart, end: lineEnd };
            lineEnd = lineStart;
            right = lf;
        }
        end = start;
    }
    if (fragments.length) yield { bytes: Buffer.concat(fragments.reverse()), start: begin, end: lineEnd };
}

/** Resolve the most recent valid metadata per rank; an empty custom-title clears earlier custom names.
 * @param fh Open history handle, also usable by the session list without opening a second descriptor.
 * @param size Snapshot end in bytes.
 * @param untitled Optional picker fallback, only for a history with at least one readable JSON object.
 * @returns Display title, or empty for an empty or entirely damaged history.
 */
export async function readSessionTitle(fh: fs.FileHandle, size: number, untitled = ''): Promise<string> {
    let hasRecord = false, customCleared = false, ai = '', prompt = '', summary = '';
    for await (const { bytes } of reverseHistoryLines(fh, size)) {
        let record: Record<string, unknown>;
        try { record = JSON.parse(bytes.toString('utf8').trim()); } catch { continue; }
        if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
        hasRecord = true;
        if ('message' in record) continue;
        // Older untyped metadata is supported too. Never infer metadata from a nested message/tool field.
        const field = (type: string, key: string): string | undefined => {
            const value = record[key];
            return (record.type === type || record.type === undefined) && typeof value === 'string'
                ? value.replace(/[\r\n]+/g, ' ').trim() : undefined;
        };
        if (!customCleared) {
            const custom = field('custom-title', 'customTitle');
            if (custom) return hideManagedPaths(custom);
            if (custom === '') customCleared = true;
        }
        ai ||= field('ai-title', 'aiTitle') ?? '';
        if (customCleared && ai) break;
        prompt ||= field('last-prompt', 'lastPrompt') ?? '';
        summary ||= field('summary', 'summary') ?? '';
    }
    return hideManagedPaths(ai || prompt || summary || (hasRecord ? untitled : ''));
}

/** Read a native history title without changing it. Missing or unreadable optional history has no title. */
export async function extractSessionTitle(jsonlPath: string): Promise<string> {
    try {
        const fh = await fs.open(jsonlPath, 'r');
        try { return await readSessionTitle(fh, (await fh.stat()).size); }
        finally { await fh.close(); }
    } catch { return ''; }
}

/**
 * 提取指定 session 的标题并推送到 Chat Webview 顶部。
 *
 * 新会话尚未生成 aiTitle 时标题为空，Webview 端会回退到默认标题。
 *
 * @param cwd 工作区目录，用于推导 projectKey。
 * @param sessionId 目标会话 ID。
 */
export async function pushSessionTitleToWebview(cwd: string, sessionId: string): Promise<void> {
    if (!sessionId) return;
    try {
        const config = getChatCliConfigService()?.getConfig();
        const jsonlPath = path.join(resolveClaudeProjectDir(cwd, config?.cliEnv?.CLAUDE_CONFIG_DIR), `${sessionId}.jsonl`);
        const title = await extractSessionTitle(jsonlPath);
        await getChatViewHost()?.postMessage({ type: 'session/title', title, sessionId });
    } catch (e) {
        Logger.warn('[session/title] 推送会话标题失败：' + (e instanceof Error ? e.message : String(e)));
    }
}

/**
 * 把用户内联编辑的会话标题写回 JSONL，并刷新 Webview 顶部标题。
 *
 * 每次改名只向原文件追加一行 custom-title，不改写历史消息或旧标题记录。
 * 空标题是清除标记：旧自定义标题不再生效，展示回退到自动标题。
 *
 * @param cwd 工作区目录，用于推导 projectKey。
 * @param sessionId 目标会话 ID。
 * @param title 新标题；空字符串表示清除自定义标题。
 */
export async function writeSessionCustomTitle(cwd: string, sessionId: string, title: string): Promise<void> {
    if (!sessionId) return;
    const config = getChatCliConfigService()?.getConfig();
    const jsonlPath = path.join(resolveClaudeProjectDir(cwd, config?.cliEnv?.CLAUDE_CONFIG_DIR), `${sessionId}.jsonl`);
    try {
        // Do not use 'a+': renaming a missing session must not create a title-only transcript.
        const fh = await fs.open(jsonlPath, fsFlags.O_RDWR | fsFlags.O_APPEND);
        try {
            const { size } = await fh.stat();
            const tail = Buffer.alloc(Math.min(size, 2));
            if (tail.length) await fh.read(tail, 0, tail.length, size - tail.length);
            const eol = tail.equals(Buffer.from('\r\n')) ? '\r\n' : '\n';
            const separator = size && tail[tail.length - 1] !== 10 ? '\n' : '';
            const record = { type: 'custom-title', customTitle: (title || '').trim(), sessionId };
            // One append write; keep even a malformed unterminated last line entirely intact.
            const entry = Buffer.from(separator + JSON.stringify(record) + eol);
            const { bytesWritten } = await fh.write(entry);
            if (bytesWritten !== entry.length) throw new Error('Incomplete title append');
        } finally { await fh.close(); }
    } catch {
        Logger.warn('[session/set-title] 无法向已有会话追加标题记录');
        return;
    }
    await pushSessionTitleToWebview(cwd, sessionId);
}

/**
 * 计划保存 Chat 会话到 workspaceState。
 *
 * 使用短防抖减少流式输出期间的频繁写入；真正写入由 {@link flushPersistedChatSession} 完成。
 */
export function schedulePersistChatSession(): void {
    if (!getExtensionContext()) return;
    if (chatSessionPersistTimer) clearTimeout(chatSessionPersistTimer);
    chatSessionPersistTimer = setTimeout(() => {
        void flushPersistedChatSession();
    }, 250);
}

/**
 * 立即把当前 Chat 会话写入 workspaceState。
 */
export async function flushPersistedChatSession(): Promise<void> {
    if (chatSessionPersistTimer) clearTimeout(chatSessionPersistTimer);
    chatSessionPersistTimer = undefined;
    const context = getExtensionContext();
    if (!context) return;
    const payload: PersistedChatSession = {
        version: 1,
        updatedAt: Date.now(),
        messages: chatSessionState.messages.slice(-MAX_PERSISTED_CHAT_MESSAGES),
        ...(truncatedSessions.has(chatSessionState.messages) ? {localCut:true as const} : {}),
        remoteTargetEpoch: chatSessionState.remoteTargetEpoch,
        queueGeneration: chatSessionState.queueGeneration, queueScope: chatSessionState.queueScope,
        sessionId: chatSessionState.sessionId || currentChatCliSessionIdSync() || undefined,
        cwd: chatSessionState.cwd || getChatCliConfigService()?.getConfig().cwd,
        reportedCwd: chatSessionState.reportedCwd
    };
    if(!payload.localCut)payload.nativeBindings=cacheBindings(payload.messages,payload.sessionId);
    payload.messages=payload.messages.map(cacheAttachmentRow);
    await context.workspaceState.update(CHAT_SESSION_STATE_KEY, payload);
}

/** Stage a selected cache pointer before changing the live array. No timer for the
 * departing session may overwrite it after an asynchronous workspaceState update. */
export async function persistMainSelection(next:Omit<PersistedChatSession,'updatedAt'|'version'>):Promise<void> {
    if (chatSessionPersistTimer) clearTimeout(chatSessionPersistTimer);
    chatSessionPersistTimer = undefined;
    const payload:PersistedChatSession={...next, version:1,updatedAt:Date.now(),messages:next.messages.slice(-MAX_PERSISTED_CHAT_MESSAGES)};
    if (!payload.localCut) payload.nativeBindings=cacheBindings(payload.messages,payload.sessionId);
    payload.messages=payload.messages.map(cacheAttachmentRow);
    await getExtensionContext()?.workspaceState.update(CHAT_SESSION_STATE_KEY,payload);
}

/**
 * 清空 workspaceState 中保存的 Chat 会话。
 */
export async function clearPersistedChatSession(): Promise<void> {
    chatSessionState.queueGeneration = chatSessionState.queueScope = undefined;
    chatSessionState.sessionId = undefined; chatSessionState.cwd = undefined; chatSessionState.reportedCwd = undefined;
    if (chatSessionPersistTimer) clearTimeout(chatSessionPersistTimer);
    chatSessionPersistTimer = undefined;
    await getExtensionContext()?.workspaceState.update(CHAT_SESSION_STATE_KEY, undefined);
}

/**
 * 首次打开内置 Chat 时展示会话恢复隐私提示。
 *
 * 提示只在当前工作区展示一次，说明消息会保存在 workspaceState 中，用户可通过清空会话删除。
 */
export async function showChatSessionPrivacyNoticeIfNeeded(): Promise<void> {
    const context = getExtensionContext();
    if (!context) return;
    const shown = context.workspaceState.get<boolean>(CHAT_SESSION_PRIVACY_NOTICE_KEY, false);
    if (shown) return;
    await context.workspaceState.update(CHAT_SESSION_PRIVACY_NOTICE_KEY, true);
    // Informational notices must not delay opening the restored conversation until dismissal.
    void vscode.window.showInformationMessage(
        '内置 Chat 会在当前工作区恢复最近会话消息；如不希望保留，可点击 Chat 面板里的清空会话。'
    );
}

/**
 * 按窗口大小裁剪内存 `chatSessionState.messages` 数组。
 *
 * 仅在数组长度超出 {@link MAX_IN_MEMORY_CHAT_MESSAGES} 时生效；裁掉的是数组
 * 前段（最早的消息），并同步检查 {@link chatSessionState.activeAssistantMessageId} 是否落在被裁
 * 区间——若是则一并清空，避免后续 {@link getActiveAssistantMessageForPatch}
 * 在内存里找不到对应消息时无谓地兜底创建新区域。
 */
export function trimInMemoryChatMessages(): void {
    if (chatSessionState.messages.length <= MAX_IN_MEMORY_CHAT_MESSAGES) return;
    const dropCount = chatSessionState.messages.length - MAX_IN_MEMORY_CHAT_MESSAGES;
    const dropped = chatSessionState.messages.splice(0, dropCount);
    retainNativeTodos(chatSessionState.messages,dropped,todoScope());
    getChatViewHost()?.retainHistoryRows?.(dropped);
    pruneChatRequestUsage();
    if (chatSessionState.activeAssistantMessageId && dropped.some((item) => item.id === chatSessionState.activeAssistantMessageId)) {
        Logger.info(`内存 chatSessionState.messages 裁剪丢弃了当前活动 assistant 消息：id=${chatSessionState.activeAssistantMessageId}`);
        chatSessionState.activeAssistantMessageId = undefined;
    }
    Logger.info(`内存 chatSessionState.messages 已裁剪：dropped=${dropCount}, remaining=${chatSessionState.messages.length}`);
    // A live eviction only revokes edit/resend rights. It is not a display-page eviction.
    void getChatViewHost()?.postMessage({ type: 'messages/dropHead', count: dropCount, ids: dropped.map(row => row.id) });
}

/** All three live producers use the same trim-before-append order, including an active assistant. */
export function pushLiveChatMessage(message: ChatMessage): void {
    chatSessionState.messages.push(message);
    trimInMemoryChatMessages();
    if (message.role === 'user' && !message.pending) notifyTranscriptChange('main', 'content');
}

/**
 * 添加一条本地内存 Chat 消息并推送到 Webview。
 *
 * @param role 消息角色。
 * @param text 消息文本。
 */
export async function appendLocalChatMessage(role: ChatMessage['role'], text: string, segments?: ChatSegment[], route: ChatRoute = chatRouteState.active, privateAttachmentPrompt = false,
    managed?:{id:string;binding:ChatMessage['attachmentBinding']}): Promise<ChatMessage> {
    const message: ChatMessage = {
        id: managed?.id ?? `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        ...(managed?.binding ? {attachmentBinding:managed.binding} : {}),
        role,
        // Managed rows retain only the authored body; dispatch references never become display text.
        text,
        ...(privateAttachmentPrompt ? {privateAttachmentPrompt:true as const} : {}),
        segments: segments ?? [{ kind: 'markdown', text }],
        route,
        createdAt: Date.now()
    };
    pushLiveChatMessage(message);
    schedulePersistChatSession();
    await getChatViewHost()?.postMessage({ type: 'message/append', message });
    return message;
}

/** Append CLI maintenance output to the local transcript without creating or settling a model turn.
 * @param text Human-readable progress or failure message.
 * @param kind Render progress as Markdown and failures as errors.
 */
export async function appendRestartNotice(text: string, kind: 'markdown' | 'error' = 'markdown'): Promise<void> {
    await appendLocalChatMessage('system', text, [{ kind, text }]);
}

/**
 * 从 ChatSegment 列表里提取纯文本，用于 user 消息缺少 `text` 字段时的兜底。
 *
 * 只关心可能承载 user 输入的 `text` / `markdown` 类型片段；其它类型按 `sourceText`
 * → `text` 顺序回退。
 *
 * @param segments 消息片段数组。
 * @returns 拼接后的纯文本；无可用文本时返回空串。
 */
export function extractPlainTextFromSegments(segments: ChatSegment[] | undefined): string {
    if (!Array.isArray(segments) || segments.length === 0) return '';
    const parts: string[] = [];
    for (const segment of segments) {
        if (!segment) continue;
        const text = typeof segment.text === 'string' ? segment.text : typeof segment.sourceText === 'string' ? segment.sourceText : '';
        if (text) parts.push(text);
    }
    return parts.join('\n');
}

/**
 * 追加 assistant 流式片段；若尚无 assistant 消息则先创建 pending 消息。
 *
 * 调用本函数即视为一段 CLI 解析事件被宿主接受并准备投递到 Webview。为方便排查
 * "CLI 已输出但聊天区不渲染" 类问题，进入和发送 postMessage 时均会在 info 级别
 * 打印日志，便于在 OutputChannel 中追踪。
 *
 * 注：token 使用量统计由 CLI 在其最终 `result` 事件中自带，经 stream-json 适配
 * 器解析为 `kind:'usage'` ChatSegment 与 done 同帧到达；本函数无需特殊处理，
 * 按普通 segment 走 patch 即可，统计行天然跟随最后一条消息渲染。
 *
 * @param segments 需要追加的消息片段。
 * @param done 是否标记当前 assistant 消息完成。
 */
export async function appendAssistantSegments(segments: ChatSegment[], done: boolean): Promise<void> {
    const visibleSegments = segments.filter((segment) => !isHiddenChatToolSegment(segment));
    for (const segment of visibleSegments) {
        if (segment.kind === 'usage') continue;
        if (segment.requestId) segment.requestUsage = requestUsageRegistry.getSummary(segment.requestId) ?? segment.requestUsage;
    }
    if (visibleSegments.length === 0 && !done) return;
    const owner = chatSessionState.messages;
    const message = await getActiveAssistantMessageForPatch();
    const current = () => owner === chatSessionState.messages && owner.includes(message);
    if (!current()) return;
    const activeSegments: ChatSegment[] = [];
    // 按 segment.id 去重合并：相同 id 的片段视为对同一 segment 的多次更新（典型场景为工具卡片）
    // —— 此时应原地替换已有 segment，而不是追加新条目，以避免重复渲染。
    for (const incoming of visibleSegments) {
        syncTokenBudgetContextWindowFromUsage(incoming, message);
        if (incoming.id) {
            const existingIndex = message.segments.findIndex((item) => item.id === incoming.id && item.requestId === incoming.requestId);
            if (existingIndex >= 0) {
                rememberAssistantSource(message, incoming, existingIndex);
                message.segments[existingIndex] = incoming;
                activeSegments.push(incoming);
                continue;
            }
            // 工具卡片的 tool_result 常常晚于 message_stop 到达，此时活动消息已经
            // 换成新的一条，直接追加会让同一次调用渲染出「执行中」「成功」两张卡片。
            // 找到最初承载该 segment 的历史消息并就地回填，卡片才能原地更新。
            const patched = await patchSegmentIntoOwnerMessage(incoming, message.id);
            if (!current()) return;
            if (patched) continue;
        }
        rememberAssistantSource(message, incoming);
        message.segments.push(incoming);
        activeSegments.push(incoming);
    }
    if (done) message.pending = false;
    schedulePersistChatSession();
    if (done) notifyTranscriptChange('main', 'final');
    else if (visibleSegments.some(s => s.kind === 'tool')) notifyTranscriptChange('main', 'tool');
    else if (visibleSegments.some(s => s.kind === 'markdown' && !s.thinking)) notifyTranscriptChange('main', 'content');
    // 这里只发送本次 incoming segments（append: true），交由 ChatViewHost 微批合并：
    // 同一 message id 的多次 patch 会在 ~4ms 窗口内 concat 成单条 message/patch
    // 投递给 webview，避免流式高峰期对 postMessage 通道造成抖动。
    if (activeSegments.length === 0 && !done) return;
    await getChatViewHost()?.postMessage({
        type: 'message/patch',
        id: message.id,
        segments: activeSegments,
        pending: message.pending,
        append: true
    });
}

/**
 * 把带稳定 id 的 segment 回填到最初渲染它的历史 assistant 消息。
 *
 * @param incoming        本次到达的 segment（必须带 id）。
 * @param activeMessageId 当前活动 assistant 消息 id，用于跳过自身。
 * @returns 命中历史消息并已回填时返回 true。
 */
async function patchSegmentIntoOwnerMessage(incoming: ChatSegment, activeMessageId: string): Promise<boolean> {
    for (let i = chatSessionState.messages.length - 1; i >= 0; i -= 1) {
        const candidate = chatSessionState.messages[i];
        if (candidate.role !== 'assistant' || candidate.id === activeMessageId) continue;
        const index = candidate.segments.findIndex((item) => item.id === incoming.id && item.requestId === incoming.requestId);
        if (index < 0) continue;
        rememberAssistantSource(candidate, incoming, index);
        candidate.segments[index] = incoming;
        await getChatViewHost()?.postMessage({
            type: 'message/patch',
            id: candidate.id,
            segments: [incoming],
            pending: candidate.pending,
            append: true
        });
        return true;
    }
    return false;
}

/** 保存请求统计到所有所属片段，并通知前端；旧会话的迟到报告不写入当前历史。 */
export async function recordChatRequestUsage(summary: RequestUsageSummary): Promise<void> {
    if (holdResendOutput(undefined,summary,()=>applyRequestUsage(summary))) return;
    return applyRequestUsage(summary);
}
async function applyRequestUsage(summary: RequestUsageSummary): Promise<void> {
    const sessionId = currentChatCliSessionIdSync() || chatSessionState.sessionId || '';
    if (summary.context.compactCommandTriggered || summary.context.sessionId !== sessionId || !requestUsageRegistry.recordRequestUsage(summary)) return;
    for (const message of chatSessionState.messages) {
        for (const segment of message.segments) {
            if (segment.requestId || segment.responseMessageId?.startsWith('msg_llsccai_')) requestUsageRegistry.bindSegment(sessionId, segment);
            if (segment.kind !== 'usage' && segment.requestId === summary.context.requestId) segment.requestUsage = summary;
        }
    }
    schedulePersistChatSession();
    notifyTranscriptChange('main', 'usage');
    await getChatViewHost()?.postMessage({ type: 'request/usage', summary });
}

/** 回收已完成且不再被消息历史引用的请求；未完成请求保留等待输出。 */
export function pruneChatRequestUsage(): void {
    const retained = new Set<string>();
    for (const message of chatSessionState.messages) {
        for (const segment of message.segments) if (segment.requestId) retained.add(segment.requestId);
    }
    requestUsageRegistry.prune(retained);
}

export function isHiddenChatToolSegment(segment: ChatSegment): boolean {
    if (segment.kind !== 'tool') return false;
    const name = segment.tool?.name || segment.text || '';
    return name === 'Agent' || name === 'Task' || name === 'EnterPlanMode' || name === 'ExitPlanMode';
}

/**
 * 从 CLI result 的 usage segment 回填本轮输出 token。
 *
 * contextWindow 仅作为兼容参数传入；TokenBudgetService 不用它覆盖用户配置、
 * 静态表或默认 200k 上限，避免 CLI 上报值改变当前预算窗口。
 *
 * @param segment 本次到达的 ChatSegment。
 * @param message 当前助手消息，用于上游输出统计缺失时估算 token。
 */
export function syncTokenBudgetContextWindowFromUsage(segment: ChatSegment, message: ChatMessage): void {
    if (segment.kind !== 'usage') return;
    const sessionId = currentChatCliSessionIdSync();
    if (!sessionId) return;
    const contextWindow = segment.usage?.contextWindow;
    const outputTokens = estimateAssistantOutputTokensForMeter(segment, message);
    tokenBudgetServiceRef?.updateCliUsage(sessionId, contextWindow, outputTokens);
}

/**
 * 估算 token-meter 中应计入的本轮 assistant 回复 token。
 *
 * 优先使用 CLI result.modelUsage.outputTokens；若上游返回 0，则从当前 assistant
 * message 已聚合的 text/markdown/code 内容做本地粗估，避免请求结束后 used 仍只
 * 显示 input，不包含刚生成的回复。
 *
 * @param usageSegment 本轮 usage segment。
 * @param message      当前 assistant 消息。
 * @returns output token 数或 undefined。
 */
export function estimateAssistantOutputTokensForMeter(usageSegment: ChatSegment, message: ChatMessage): number | undefined {
    const fromUsage = usageSegment.usage?.outputTokens;
    if (typeof fromUsage === 'number' && Number.isFinite(fromUsage) && fromUsage > 0) return fromUsage;
    const text = message.segments
        .filter((segment) => segment.kind === 'text' || segment.kind === 'markdown' || segment.kind === 'code')
        .map((segment) => segment.text || '')
        .join('\n');
    if (!text.trim()) return undefined;
    return Math.max(1, Math.ceil(text.length / 3.5));
}

/**
 * 标记活动 assistant 消息完成，不影响等待期间开始的新回复。
 * @param expectedId 可选的原回复 ID；传入时只允许结束该回复。
 */
export async function finishActiveAssistantMessage(expectedId?: string): Promise<void> {
    const id = chatSessionState.activeAssistantMessageId;
    if (!id || (expectedId !== undefined && id !== expectedId)) return;
    const message = chatSessionState.messages.find((item) => item.id === id);
    if (!message) return;
    message.pending = false;
    chatSessionState.activeAssistantMessageId = undefined;
    notifyTranscriptChange('main', 'final');
    schedulePersistChatSession();
    getChatViewHost()?.refreshNativeHistory?.();
    await getChatViewHost()?.postMessage({
        type: 'message/patch',
        id: message.id,
        segments: [],
        pending: false,
        append: true
    });
}

/**
 * 创建新的流式 assistant 消息，并在同次远程发送的分段消息之间保留输出身份。
 *
 * @param route 当前输出的逻辑路由。
 * @returns 新创建的活动 assistant 消息。
 */
export async function createActiveAssistantMessage(route: ChatRoute = chatRouteState.active): Promise<ChatMessage> {
    const message = buildAssistantMessage(route);
    const commandId = mainOutputCommandId();
    if (commandId) message.remoteCommandId = commandId;
    chatSessionState.activeAssistantMessageId = message.id;
    pushLiveChatMessage(message);
    schedulePersistChatSession();
    await getChatViewHost()?.postMessage({ type: 'message/append', message });
    return message;
}

/**
 * 获取当前 CLI 输出目标 assistant 消息，丢失时兜底重新创建。
 *
 * 正常情况下该 ID 在点击发送时由 {@link createActiveAssistantMessage} 写入，
 * 后续所有 CLI stdout 解析结果都只 patch 到这个 ID 对应的显示区域。
 *
 * @returns 当前活动 assistant 消息。
 */
export async function getActiveAssistantMessageForPatch(): Promise<ChatMessage> {
    if (chatSessionState.activeAssistantMessageId) {
        const existing = chatSessionState.messages.find((item) => item.id === chatSessionState.activeAssistantMessageId);
        if (existing) return existing;
    }
    Logger.warn('Chat assistant 输出目标 ID 丢失，已兜底创建新的 assistant 区域');
    return createActiveAssistantMessage();
}

/**
 * 构造带随机 ID 的 pending assistant 消息对象。
 *
 * @returns 新的 assistant 消息。
 */
export function buildAssistantMessage(route: ChatRoute = chatRouteState.active): ChatMessage {
    return {
        id: `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        role: 'assistant',
        segments: [],
        pending: true,
        route,
        modelLabel: requireDeps().getModelLabelForRoute(route),
        createdAt: Date.now()
    };
}
