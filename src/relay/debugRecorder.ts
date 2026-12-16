/** @file Optional metadata-only Relay diagnostics. Workspace request bodies are handled separately by requestArchive.ts. */
import * as fs from 'fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { Logger } from '../logger';
import { redactCloudText } from '../cloudStorage/redaction';

/** Last boundary for correlation metadata (including legacy callers). Never write link-bearing IDs. */
function metadata(data:object):string {
    return JSON.stringify(data,(_key,value)=>typeof value==='string'?redactCloudText(value):value)+'\n';
}

/** 落盘目录名（位于工作区根或临时目录下）。 */
const DEBUG_DIR_NAME = '.LLSOAI';

/** 上游错误快照最多保留的文件个数，超出时删除最早的。 */
const MAX_ERROR_SNAPSHOTS = 20;

/** 临时目录回退时使用的子目录名。 */
const TMP_FALLBACK_DIR_NAME = 'claude-code-relay-llsoai';

/**
 * 单次转发要落盘的请求/响应快照。
 */
export interface DebugRecordEntry {
    /** Host-generated correlation ID, never taken from a client header. */
    requestId?: string;
    /** 请求所属 CLI 会话 ID。 */
    sessionId?: string;
    /** 提供商 ID，用于文件名分组。 */
    providerId: string;
    /** 目标 modelId。 */
    modelId: string;
    /** 上游 URL（含 path / query）。 */
    upstreamUrl: string;
    /** HTTP method，固定为 POST。 */
    method: string;
    /** 已脱敏的请求头。 */
    requestHeaders: Record<string, string>;
    /** 改写后的请求体字符串（已替换 model 字段）。 */
    requestBody: string;
    /** 实际发往上游的请求体；协议转换适配器可用于保存 OpenAI/Responses payload。 */
    upstreamRequestBody?: string;
    /** 实际发往上游的请求头；协议转换适配器可用于保存 OpenAI/Responses headers。 */
    upstreamRequestHeaders?: Record<string, string>;
    /** 上游响应状态码。 */
    responseStatus: number | undefined;
    /** 上游响应头。 */
    responseHeaders: Record<string, string | string[] | undefined>;
    /** 上游响应体（流式时为聚合后的全部 chunk）。 */
    responseBody: string;
    /** 实际上游原始响应体；协议转换适配器可用于保存转换前的响应。 */
    upstreamResponseBody?: string;
    /** 请求开始时间（毫秒）。 */
    startedAt: number;
    /** 请求结束时间（毫秒）。 */
    endedAt: number;
    /** 错误信息（若有）。 */
    error?: string;
}

export interface ExchangeSummary {
    requestId?:string;
    sessionId?:string;
    protocol:'anthropic'|'responses'|'chat';
    startedAt:number;
    endedAt:number;
    responseStatus?:number;
    requestBytes:number;
    responseBytes:number;
}

/** Send only counts and correlation metadata across the diagnostic boundary. */
export function exchangeSummary(entry:DebugRecordEntry):ExchangeSummary {
    const protocol=entry.upstreamUrl.includes('/responses')?'responses':entry.upstreamUrl.includes('/chat/completions')?'chat':'anthropic';
    return {requestId:entry.requestId,sessionId:entry.sessionId,protocol,startedAt:entry.startedAt,endedAt:entry.endedAt,
        responseStatus:entry.responseStatus,requestBytes:Buffer.byteLength(entry.upstreamRequestBody??entry.requestBody),
        responseBytes:Buffer.byteLength(entry.responseBody)};
}

/** 工具参数 JSON 异常仅记录数量和传输状态。 */
export interface ToolJsonErrorSnapshot {
    /** 实际上游协议。 */
    protocol: 'responses';
    /** 扩展生成的请求关联 ID。 */
    requestId?: string;
    /** CLI 会话 ID。 */
    sessionId?: string;
    /** 提供商及模型标识，不含 URL、密钥或请求头。 */
    providerId: string;
    modelId: string;
    /** 本次上游请求起止时间（毫秒）。 */
    startedAt: number;
    endedAt: number;
    /** 结束来源，例如 http_end、http_error 或 stream_idle_timeout。 */
    reason: string;
    /** HTTP 状态及传输层结束状态；不代表模型已正常完成。 */
    httpStatus?: number;
    httpComplete: boolean;
    readableEnded: boolean;
    destroyed: boolean;
    /** Size and counts, never request parameters, error excerpts or tool arguments. */
    upstreamResponseBytes: number;
    diagnosticCount: number;
    warningCount: number;
    cliErrorCount?: number;
    originalResponseUnavailable?: boolean;
}

/** Match the host's local calendar for both request snapshots and optional relay diagnostics. */
export function relayLocalDate(time: number): string {
    const d = new Date(time);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Opt-in relay diagnostics. Persist structural metadata only, never HTTP or message payloads. */
export class DebugRecorder {
    /**
     * @param isEnabled 调试落盘开关，默认关闭；由 ConfigManager 注入以便随配置实时生效。
     */
    public constructor(public readonly isEnabled: () => boolean = () => false) {}

    /** Record opt-in error timing/status and sizes without retaining error bodies or user input. */
    public async recordUpstreamError(status: number, request: string|number, response: string|number): Promise<void> {
        if (!this.isEnabled()) return;
        const bytes=(value:string|number)=>typeof value==='number'?value:Buffer.byteLength(value);
        await this.writeError(`error-${status}`, { status, requestBytes:bytes(request), responseBytes:bytes(response) });
    }

    /** 工具 JSON 错误快照串行落盘，避免并发请求绕过保留数量限制。 */
    private toolJsonWriteQueue: Promise<void> = Promise.resolve();

    /** Keep correlation only. Do not retain raw responses, tool input, diagnostics or Base64 while waiting for the next turn. */
    private readonly recentToolResponses: Array<{ key: string; ids: Set<string>; entry: ToolJsonErrorSnapshot }> = [];

    /** 已记录的 CLI 错误 ID；重放历史消息时避免重复写盘。 */
    private readonly recordedCliErrors = new Set<string>();

    /**
     * 最多保留 8 轮诊断元数据，用于关联下轮 CLI 错误，不缓存正文。
     * @param entry 本轮响应快照。
     * @param toolCallIds 实际发给 CLI 的调用 ID。
     * @returns 无返回值；不产生正常请求的错误文件。
     */
    public rememberToolResponse(entry: ToolJsonErrorSnapshot, toolCallIds: string[]): void {
        if (!this.isEnabled() || toolCallIds.length === 0) return;
        const key = `${entry.providerId}:${entry.modelId}:${entry.sessionId ?? ''}`;
        this.recentToolResponses.push({ key, ids: new Set(toolCallIds), entry: { ...entry } });
        if (this.recentToolResponses.length > 8) this.recentToolResponses.shift();
    }

    /**
     * 从 CLI 下一轮工具结果识别参数解析失败，把对应原响应转存到错误目录。
     *
     * 只检查最新一组 user 工具结果，忽略历史错误及普通工具执行失败。
     * 缓存已过期或扩展刚重载时，只保存错误反馈并明确标记原响应不可用。
     * @param parsedBody CLI 原始 Anthropic 请求体。
     * @param identity 当前请求的提供商、模型及会话身份。
     * @returns 错误证据保存完成；失败不影响转发。
     */
    public async recordCliToolJsonErrors(parsedBody: unknown, identity: { providerId: string; modelId: string; sessionId?: string }): Promise<void> {
        if (!this.isEnabled() || !parsedBody || typeof parsedBody !== 'object') return;
        const messages = (parsedBody as { messages?: unknown }).messages;
        if (!Array.isArray(messages)) return;
        const errors: string[] = [];
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            const message = messages[i] as { role?: string; content?: unknown } | null;
            if (message?.role === 'system') continue;
            if (message?.role !== 'user' || !Array.isArray(message.content)) break;
            for (const item of message.content) {
                if (!item || item.type !== 'tool_result' || item.is_error !== true || typeof item.tool_use_id !== 'string') continue;
                const text = typeof item.content === 'string' ? item.content
                    : Array.isArray(item.content) ? item.content.filter((part: { type?: string }) => part?.type === 'text').map((part: { text?: string }) => part.text ?? '').join('\n') : '';
                if (text.includes('InputValidationError') && text.includes('could not be parsed as JSON')) errors.push(item.tool_use_id);
            }
        }
        const key = `${identity.providerId}:${identity.modelId}:${identity.sessionId ?? ''}`;
        const matched = new Map<ToolJsonErrorSnapshot, number>();
        for (const toolUseId of errors) {
            const id = `${key}:${toolUseId}`;
            if (this.recordedCliErrors.has(id)) continue;
            this.recordedCliErrors.add(id);
            if (this.recordedCliErrors.size > 512) this.recordedCliErrors.delete(this.recordedCliErrors.values().next().value!);
            const cached = [...this.recentToolResponses].reverse().find(item => item.key === key && item.ids.has(toolUseId));
            if (cached) {
                if (cached.entry.diagnosticCount > 0) continue;
                matched.set(cached.entry, (matched.get(cached.entry) ?? 0) + 1);
            } else {
                await this.recordToolJsonError({
                    protocol: 'responses', ...identity, startedAt: Date.now(), endedAt: Date.now(), reason: 'cli_tool_json_error_original_unavailable',
                    httpComplete: false, readableEnded: false, destroyed: false, upstreamResponseBytes: 0,
                    diagnosticCount: 1, cliErrorCount: 1, originalResponseUnavailable: true, warningCount: 0
                });
            }
        }
        for (const [entry, count] of matched) {
            entry.diagnosticCount = count;
            await this.recordToolJsonError({ ...entry, cliErrorCount: count });
        }
    }

    /** Serialize all error writers and re-check opt-in when a queued write starts. */
    private async writeError(prefix: string, data: object): Promise<void> {
        const save = async (): Promise<void> => {
            if (!this.isEnabled()) return;
            try {
                const now = Date.now();
                const root = path.join(await this.resolveDir(), 'error');
                const dir = path.join(root, relayLocalDate(now));
                await fs.mkdir(dir, { recursive: true });
                if (!this.isEnabled()) return;
                await this.pruneErrorSnapshots(root);
                if (!this.isEnabled()) return;
                await fs.writeFile(path.join(dir, `${prefix}-${now}-${randomUUID()}.json`), metadata(data), { flag: 'wx', mode: 0o600 });
            } catch { Logger.warn('写入 Relay 错误诊断失败'); }
        };
        this.toolJsonWriteQueue = this.toolJsonWriteQueue.then(save, save);
        await this.toolJsonWriteQueue;
    }

    /** Persist error category/counts only; raw tool arguments, bytes and CLI errors can contain credentials. */
    public async recordToolJsonError(entry: ToolJsonErrorSnapshot): Promise<void> {
        if (!this.isEnabled()) return;
        const reason = entry.reason.split(':', 1)[0];
        await this.writeError('error-tooljson', { kind: 'tool_json_error', requestId: entry.requestId,
            reason: ['http_end','http_error','stream_idle_timeout','upstream_closed','client_closed','cli_tool_json_error_original_unavailable'].includes(reason) ? reason : 'unknown',
            startedAt: entry.startedAt, endedAt: entry.endedAt, httpStatus: entry.httpStatus, httpComplete: entry.httpComplete,
            upstreamResponseBytes: entry.upstreamResponseBytes, diagnosticCount: entry.diagnosticCount,
            warningCount: entry.warningCount, cliErrorCount: entry.cliErrorCount ?? 0,
            originalResponseUnavailable: entry.originalResponseUnavailable });
    }

    /** Save a metadata-only summary of a chat exchange; IDs used for grouping never become path components verbatim. */
    public async recordChatSnapshot(entry: DebugRecordEntry | ExchangeSummary): Promise<void> {
        if (!this.isEnabled()) return;
        const session = entry.sessionId || ('requestBody' in entry && this.readSessionId(entry.requestBody)) || 'unknown-session';
        const key = createHash('sha256').update(session).digest('hex').slice(0, 32);
        const {protocol, requestBytes, responseBytes} = 'requestBody' in entry ? exchangeSummary(entry) : entry;
        await this.writeChatMetadata(entry.startedAt, `session-${key}.json`, { requestId: entry.requestId, protocol,
            startedAt: entry.startedAt, endedAt: entry.endedAt, status: entry.responseStatus, requestBytes, responseBytes });
    }

    /** Record the compact decision without passing the recorder headers, URL, prompt or upstream content. */
    public async recordCompactRequest(route: string, apiType: string, requestId: string): Promise<void> {
        if (!this.isEnabled()) return;
        const now = Date.now();
        await this.writeChatMetadata(now, `compact-request-${randomUUID()}.json`, { timestamp: now, route, apiType, requestId });
    }

    /** Share the dynamic switch and private file mode for chat and compact snapshots. */
    private async writeChatMetadata(time: number, filename: string, data: object): Promise<void> {
        try {
            const dir = path.join(await this.resolveDir(), 'chat', relayLocalDate(time));
            await fs.mkdir(dir, { recursive: true });
            if (this.isEnabled()) await fs.writeFile(path.join(dir, filename), metadata(data), { mode: 0o600 });
        } catch { Logger.warn('写入 Relay 诊断摘要失败'); }
    }

    /** 从请求体读取会话 ID，用于按会话聚合审计文件。 */
    private readSessionId(body: string): string {
        try {
            const value = JSON.parse(body) as { metadata?: { session_id?: unknown; user_id?: unknown } };
            if (typeof value.metadata?.session_id === 'string' && value.metadata.session_id) return value.metadata.session_id;
            if (typeof value.metadata?.user_id === 'string') {
                const nested = JSON.parse(value.metadata.user_id) as { session_id?: unknown };
                return typeof nested.session_id === 'string' ? nested.session_id : '';
            }
            return '';
        } catch { return ''; }
    }

    /**
     * 解析 `.LLSOAI` 目录的绝对路径，必要时创建目录。
     *
     * @returns 可写入的目录绝对路径。
     */
    private async resolveDir(): Promise<string> {
        const root = this.resolveRoot();
        const dir = path.join(root, DEBUG_DIR_NAME);
        await fs.mkdir(dir, { recursive: true });
        return dir;
    }

    /**
     * 决定调试目录所在的根目录。
     *
     * 优先使用第一个 VS Code 工作区根；无工作区时回退到 OS 临时目录下的
     * 专用子目录。
     *
     * @returns 根目录绝对路径。
     */
    private resolveRoot(): string {
        const folders = vscode.workspace.workspaceFolders;
        if (folders && folders.length > 0) {
            return folders[0].uri.fsPath;
        }
        return path.join(os.tmpdir(), TMP_FALLBACK_DIR_NAME);
    }

    /**
     * 删除超出上限的历史错误快照，保证写入新快照后目录内不超过 MAX_ERROR_SNAPSHOTS 个。
     *
     * 文件名形如 `error-<status>-<epochMs>-<rand>.json`，按其中的时间戳排序即时间序。
     *
     * @param dir 错误快照根目录，扫描其日期子目录并统一限制快照总数。
     */
    private async pruneErrorSnapshots(dir: string): Promise<void> {
        try {
            const dates = (await fs.readdir(dir, { withFileTypes: true })).filter(
                (entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name)
            );
            const names = (await Promise.all(dates.map(async (date) => {
                const dateDir = path.join(dir, date.name);
                return (await fs.readdir(dateDir)).filter(
                    (name) => name.startsWith('error-') && name.endsWith('.json')
                ).map((name) => path.join(dateDir, name));
            }))).flat();
            // 为即将写入的这一个留出位置，因此上限按 MAX_ERROR_SNAPSHOTS - 1 计算。
            const overflow = names.length - (MAX_ERROR_SNAPSHOTS - 1);
            if (overflow <= 0) return;
            const stampOf = (name: string): number => Number(path.basename(name).split('-')[2]) || 0;
            const oldest = names.sort((a, b) => stampOf(a) - stampOf(b)).slice(0, overflow);
            await Promise.all(oldest.map((name) => fs.rm(name, { force: true })));
        } catch (err) {
            Logger.warn(`清理 Relay 错误快照失败：${err instanceof Error ? err.message : String(err)}`);
        }
    }

}
