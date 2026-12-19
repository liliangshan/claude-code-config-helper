/** @file 独立于用量统计的请求故障证据与单次终态报告。 */
import type { ApiType } from '../types';
import type { RequestUsageContext } from './requestUsage';
import { SseStreamPrefix } from './sseStreamPrefix';
import { safeRelayDiagnostic } from './failureDiagnostics';
import { signedText } from '../cloudStorage/redaction';

/** 原始状态与本地映射状态分别保存；未知不得当作成功。 */
export interface RelayRequestOutcome {
    context?: RequestUsageContext;
    status: 'completed' | 'error' | 'aborted' | 'unknown';
    stage?: 'request_validation' | 'upstream_connect' | 'upstream_first_byte' | 'upstream_stream' | 'upstream_http' | 'upstream_inline_error'
        | 'compaction_config' | 'compaction_validation' | 'compaction_retry_blocked' | 'compaction_internal';
    upstreamStatus?: number;
    mappedStatus?: number;
    code?: string;
    retryAfter?: string;
    /** Dedicated summary failures must not trigger ordinary chat recovery, even when upstream returned 429/5xx. */
    retryable?: false;
}

/** Only scalar, redacted diagnostics may outlive the request in the session's retry guard. */
export type CompactionFailureEvidence = Readonly<ReturnType<RequestOutcomeReporter['failureEvidence']>>;

/** Never copy arbitrary provider strings (including refusal text) into terminal metadata. */
function summaryStopReason(reason: unknown): string {
    return typeof reason === 'string' && ['length', 'max_tokens', 'max_output_tokens', 'content_filter', 'refusal',
        'tool_calls', 'tool_use', 'function_call', 'pause_turn', 'model_context_window_exceeded'].includes(reason) ? reason : 'other';
}

/** Test only for visible text; reasoning, tool input, metadata and message content are not retained. */
function nonblank(value: unknown): boolean { return typeof value === 'string' && !!value.trim(); }

/** 请求内共享证据；适配器结束后只发布一次。 */
export class RequestOutcomeReporter {
    private value: RelayRequestOutcome;
    private reported = false;
    private buffer = '';
    private readonly streamPrefix = new SseStreamPrefix();
    private streamTerminal = false;
    /** Dedicated summaries require native completion, not merely a converted end_turn. */
    private summaryProtocol?: ApiType;
    private summaryComplete = false;
    private summaryInvalid?: string;
    private nativeTextSeen = false;
    private convertedTextSeen?: boolean;
    private convertedStopSeen?: boolean;
    private upstreamAttempted = false;
    private firstFailure?: CompactionFailureEvidence;
    private failureTime?: number;
    private secrets: string[] = [];
    private failureMessage?: string;
    private finalDiagnostics?: Record<string, unknown>;
    private readonly startedAt = Date.now();
    /** Freeze request identity and optional host-known redaction values; none are included in outcome payloads. */
    public constructor(context?: RequestUsageContext, private readonly sink?: (result: RelayRequestOutcome) => void, secrets: string[] = []) {
        this.value = { context, status: 'unknown' };
        this.protect(context?.compactCommandTriggered && context.sessionId ? [...secrets, context.sessionId] : secrets);
    }
    /** Add only host-known redaction values, never treating provider metadata as loggable headers. */
    public protect(secrets: readonly string[]): void {
        if (!this.reported) this.secrets = [...new Set([...this.secrets, ...secrets.filter(Boolean)])];
    }
    /** Retain the first useful error explanation after redaction without changing recovery classification. */
    public detail(message: unknown): void {
        if (!this.reported && !this.failureMessage) this.failureMessage = safeRelayDiagnostic(message, this.secrets) || undefined;
    }
    /** Called at HTTP dispatch, not when the router merely starts resolving a model. */
    public markUpstreamAttempt(): void { this.upstreamAttempted = true; }

    /** A blocked fallback has its own request identity, never the first attempt's HTTP status. */
    public blockCompactionRetry(first?: CompactionFailureEvidence): void {
        this.firstFailure = first;
        this.fail('compaction_retry_blocked', undefined, false, first
            ? '扩展已拦截自动重试，本次未请求上游；首次失败见 firstFailure'
            : '扩展已拦截自动重试，本次未请求上游；无可用的首次失败记录');
    }

    /** Identify the observed failure boundary, not the party responsible for a network or protocol error. */
    private failureSource(): string {
        const { stage, code, status } = this.value;
        if (stage === 'compaction_retry_blocked') return 'local_guard';
        if (stage === 'upstream_http') return 'upstream_http';
        if (status === 'aborted' && code === 'client_aborted') return 'client';
        if (stage === 'compaction_config' || (!this.upstreamAttempted && code === 'invalid_upstream_url')) return 'local_config';
        if (stage === 'compaction_internal') return 'local_relay';
        if (!this.upstreamAttempted) return 'local_request';
        if (stage === 'upstream_stream') {
            if (code === 'unsafe_response') return 'local_relay';
            if (code === 'missing_terminal_event') return 'upstream_summary';
            if (code === 'tool_arguments_conflict' || code === 'unconfirmed_tool_completion') return 'upstream_response';
        }
        if (stage === 'upstream_connect' || stage === 'upstream_first_byte' || stage === 'upstream_stream') return 'transport';
        if (stage === 'compaction_validation') {
            if (!this.hasSummaryTerminal() || !this.nativeTextSeen) return 'upstream_summary';
            return 'local_validation';
        }
        return 'upstream_response';
    }

    /** Materialize a bounded, flat copy; never keep context, session ID, retry headers or response objects. */
    public failureEvidence() {
        const v = this.value, c = v.context;
        return {
            requestId: safeRelayDiagnostic(c?.requestId, this.secrets, 80) || undefined,
            model: safeRelayDiagnostic(c?.modelId, this.secrets, 160) || 'unknown', protocol: c?.apiType || this.summaryProtocol,
            stage: v.stage, upstreamStatus: v.upstreamStatus,
            code: safeRelayDiagnostic(v.code, this.secrets, 100) || undefined,
            reason: this.failureMessage || this.defaultReason(), durationMs: Math.max(0, Date.now() - (c?.startedAt ?? this.startedAt)),
            ...(this.summaryProtocol || c?.compactCommandTriggered || v.stage?.startsWith('compaction_') ? {
                source: this.failureSource(), upstreamAttempted: this.upstreamAttempted,
                failedAt: this.failureTime === undefined ? undefined : new Date(this.failureTime).toISOString(),
                ...(this.summaryProtocol && v.upstreamStatus !== undefined && v.upstreamStatus < 400 ? {
                    nativeTextSeen: this.nativeTextSeen, nativeComplete: this.hasSummaryTerminal(), nativeStopReason: this.summaryInvalid,
                    convertedTextSeen: this.convertedTextSeen, convertedMessageStop: this.convertedStopSeen
                } : {})
            } : {})
        };
    }

    /** Produce log-only metadata from current evidence without adding provider details to recovery or CLI responses. */
    public diagnostics(): Record<string, unknown> {
        if (this.finalDiagnostics) return { ...this.finalDiagnostics };
        const v = this.value;
        return { ...this.failureEvidence(), status: v.status, mappedStatus: v.mappedStatus,
            ...(this.firstFailure ? { firstFailure: this.firstFailure } : {}) };
    }
    /** Explain common terminal conditions without inventing a response body or physical network cause. */
    private defaultReason(): string {
        const v = this.value;
        if (v.upstreamStatus && v.upstreamStatus >= 400) return `上游返回 HTTP ${v.upstreamStatus}`;
        if (v.code === 'client_aborted') return '客户端取消或断开';
        if (v.code === 'first_byte_timeout') return '等待上游响应头/首字节超时';
        if (v.code === 'stream_idle_timeout') return '上游流长时间没有返回数据';
        if (v.code === 'body_idle_timeout') return '等待上游响应体超时';
        if (v.code === 'invalid_upstream_url') return '扩展配置中的上游地址无效，未发起请求';
        if (v.code === 'missing_terminal_event') return '上游流结束，未收到协议要求的结束事件';
        if (v.code === 'unsafe_response') return '扩展安全检查拦截了响应';
        if (v.code === 'invalid_json') return '上游响应不是有效 JSON';
        if (v.stage === 'upstream_connect') return '连接上游失败';
        if (v.stage === 'upstream_stream') return '上游响应流中断或协议异常';
        if (v.stage === 'upstream_inline_error') return '上游返回内联错误';
        return v.status === 'error' ? '请求失败，未提供更多错误详情' : v.status === 'aborted' ? '请求中断' : '未记录失败原因';
    }
    /** 保存上游响应头，不把 HTTP 200 当作模型回合成功。 */
    public headers(status: number | undefined, retryAfter?: string | string[]): void {
        if (this.reported) return;
        this.markUpstreamAttempt();
        this.value.upstreamStatus = status;
        const retry = Array.isArray(retryAfter) ? retryAfter[0] : retryAfter;
        this.value.retryAfter = retry && signedText(retry,this.secrets) ? undefined : retry;
        if (status && status >= 400) this.fail('upstream_http');
    }
    /** Preserve the first failure stage/code and optionally retain its redacted explanation. */
    public fail(stage: RelayRequestOutcome['stage'], code?: string, aborted = false, message?: unknown): void {
        if (this.reported) return;
        this.failureTime ??= Date.now();
        if (!this.value.stage || this.value.stage === stage) this.detail(message);
        if (!this.value.stage) this.value.stage = stage;
        if (code && !this.value.code) this.value.code = signedText(code,this.secrets) ? 'upstream_error' : code;
        this.value.status = aborted && this.value.status !== 'error' ? 'aborted' : 'error';
    }
    /** Extract protocol failure codes plus bounded error.message only; successful response content is never logged. */
    public json(payload: unknown, streamEvent = false): void {
        if (this.reported || !payload || typeof payload !== 'object') return;
        const p = payload as Record<string, unknown>;
        if (p.type === 'message_stop' || p.type === 'response.completed' || p.type === 'response.incomplete') this.streamTerminal = true;
        const response = p.response && typeof p.response === 'object' ? p.response as Record<string, unknown> : p;
        if (this.summaryProtocol) this.observeSummary(p, response, streamEvent);
        const error = response.error;
        if ((error !== undefined && error !== null) || p.type === 'error' || response.status === 'failed') {
            const e = error && typeof error === 'object' ? error as Record<string, unknown> : {};
            this.fail('upstream_inline_error', typeof e.code === 'string' ? e.code : typeof e.type === 'string' ? e.type : undefined);
            this.detail(typeof error === 'string' ? error : typeof e.message === 'string' ? e.message : typeof response.message === 'string' ? response.message : undefined);
        }
    }
    /** Opt in to protocol-specific summary validation without changing ordinary chat truncation policy. */
    public expectSummary(protocol: ApiType): void { this.summaryProtocol = protocol; }

    /** Observe native text separately from the converted summary. Only allowlisted stop flags survive. */
    private observeSummary(p: Record<string, unknown>, response: Record<string, unknown>, streamEvent: boolean): void {
        switch (this.summaryProtocol) {
            case 'openai-compatible': {
                const choice = Array.isArray(p.choices) ? p.choices[0] : undefined;
                this.nativeTextSeen ||= nonblank(choice?.message?.content) || nonblank(choice?.delta?.content);
                const reason = choice?.finish_reason;
                if (reason === 'stop') this.summaryComplete = true;
                else if (nonblank(reason)) this.summaryInvalid ||= summaryStopReason(reason);
                if (choice?.message?.refusal || choice?.delta?.refusal) this.summaryInvalid ||= 'refusal';
                break;
            }
            case 'v1-response': {
                if ((streamEvent && p.type === 'response.completed' && (response.status === undefined || response.status === 'completed')) ||
                    (!streamEvent && p.status === 'completed')) this.summaryComplete = true;
                if (p.type === 'response.incomplete' || response.status === 'incomplete') {
                    const reason = (response.incomplete_details as { reason?: unknown } | undefined)?.reason;
                    this.summaryInvalid ||= reason ? summaryStopReason(reason) : 'incomplete';
                }
                if (p.type === 'response.failed' || response.status === 'failed') this.summaryInvalid ||= 'failed';
                if (p.type === 'response.refusal.delta' || p.type === 'response.refusal.done') this.summaryInvalid ||= 'refusal';
                if (p.type === 'response.output_text.delta') this.nativeTextSeen ||= nonblank(p.delta);
                if (p.type === 'response.output_text.done') this.nativeTextSeen ||= nonblank(p.text);
                const itemContent = (p.item as { content?: unknown } | undefined)?.content;
                if (Array.isArray(itemContent)) this.nativeTextSeen ||= itemContent.some(item => item?.type === 'output_text' && nonblank(item.text));
                const part = p.part as { type?: unknown; text?: unknown } | undefined;
                if (part?.type === 'output_text') this.nativeTextSeen ||= nonblank(part.text);
                const output = Array.isArray(response.output) ? response.output : [];
                for (const item of output) {
                    if (item?.type === 'function_call') this.summaryInvalid ||= 'function_call';
                    if (!Array.isArray(item?.content)) continue;
                    for (const content of item.content) {
                        if (content?.type === 'refusal') this.summaryInvalid ||= 'refusal';
                        if (content?.type === 'output_text') this.nativeTextSeen ||= nonblank(content.text);
                    }
                }
                break;
            }
            case 'anthropic': {
                const delta = p.delta as { type?: unknown; stop_reason?: unknown; text?: unknown } | undefined;
                const block = p.content_block as { type?: unknown; text?: unknown } | undefined;
                if (delta?.type === 'text_delta') this.nativeTextSeen ||= nonblank(delta.text);
                if (block?.type === 'text') this.nativeTextSeen ||= nonblank(block.text);
                if (Array.isArray(p.content)) this.nativeTextSeen ||= p.content.some(item => item?.type === 'text' && nonblank(item.text));
                const reason = p.type === 'message_delta' ? delta?.stop_reason : p.stop_reason;
                if (p.type === 'message_stop' || (p.type === 'message' && (reason === 'end_turn' || reason === 'stop_sequence'))) this.summaryComplete = true;
                if (reason != null && reason !== 'end_turn' && reason !== 'stop_sequence') this.summaryInvalid ||= summaryStopReason(reason);
                break;
            }
        }
    }

    /** Compare wire evidence with the normalized message only after dispatch; never turn an HTTP/transport error into an empty summary. */
    public summaryValidation(text: boolean, messageStop: boolean | undefined, localError?: string): void {
        this.convertedTextSeen = text;
        this.convertedStopSeen = messageStop;
        if (this.value.status !== 'unknown') return;
        if (localError) {
            this.fail('compaction_internal', undefined, false, localError);
            return;
        }
        let reason: string;
        if (this.summaryInvalid) reason = `上游摘要未正常完成：${this.summaryInvalid}`;
        else if (!this.summaryComplete) reason = '上游未确认摘要完成，缺少原生结束标记';
        else if (!this.nativeTextSeen && !text) reason = '已收到上游结束标记，但未检测到非空摘要正文';
        else if (!text) reason = '已检测到上游摘要正文，扩展转换后未得到可用正文';
        else if (messageStop === false) reason = '上游摘要已完成，但扩展转换后的流缺少 message_stop';
        else reason = '扩展校验未通过：摘要未以有效的文本回合结束';
        this.fail('compaction_validation', undefined, false, reason);
    }

    /** A valid summary also needs real converted text; this flag only covers native completion evidence. */
    public hasSummaryTerminal(): boolean { return this.summaryComplete && !this.summaryInvalid; }

    /** Parse one raw SSE event, including a final event terminated by EOF instead of a blank line. */
    private streamEvent(event: string): void {
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
        if (!data) return;
        if (data === '[DONE]') {
            this.streamTerminal = true;
            if (this.summaryProtocol === 'openai-compatible') this.summaryComplete = true;
            return;
        }
        try {
            const p = JSON.parse(data);
            if (p?.choices?.[0]?.finish_reason === 'stop') this.streamTerminal = true;
            this.json(p, true);
        } catch { /* Non-JSON data is not evidence of completion. */ }
    }

    /** 分片 SSE 只去除流首 BOM，解析完整事件并保留错误/[DONE] 终态，限制异常行缓存。 */
    public feed(chunk: string): void {
        if (this.reported) return;
        this.buffer += this.streamPrefix.feed(chunk);
        let marker: RegExpExecArray | null;
        while ((marker = /\r?\n\r?\n/.exec(this.buffer)) !== null) {
            const event = this.buffer.slice(0, marker.index);
            this.buffer = this.buffer.slice(marker.index + marker[0].length);
            this.streamEvent(event);
        }
        if (this.buffer.length > 1024 * 1024) this.buffer = '';
    }
    /** Consume a final SSE frame at EOF once, including errors after a previously observed terminal. */
    public endStream(): void {
        const tail = this.buffer;
        this.buffer = '';
        if (tail && !this.reported) this.streamEvent(tail);
    }

    /** Whether the raw upstream protocol provided its own terminal event, not one synthesized by a converter. */
    public hasStreamTerminal(): boolean { return this.streamTerminal; }
    /** Mark this request's terminal failure non-retryable without losing its original upstream status/code. */
    public disableRetry(): void { if (!this.reported) this.value.retryable = false; }
    /** Publish a bounded snapshot for response policy decisions without ending or exposing request content. */
    public snapshot(): Readonly<RelayRequestOutcome> { return { ...this.value }; }
    /** Publish one terminal outcome and a correlated failure log; keep existing recovery evidence unchanged. */
    public end(mappedStatus?: number): void {
        if (this.reported) return;
        this.endStream();
        this.reported = true;
        this.value.mappedStatus = mappedStatus;
        if (this.value.status === 'unknown') {
            this.value.status = mappedStatus && mappedStatus >= 400 ? 'error' : this.value.upstreamStatus ? 'completed' : 'unknown';
        }
        this.finalDiagnostics = this.diagnostics();
        if (this.value.status === 'error' || this.value.status === 'aborted') {
            // Load the host logger only when emitting; pure parsing remains usable without VS Code.
            const { Logger } = require('../logger') as typeof import('../logger');
            if (this.value.status === 'error') Logger.warn('[relay] 请求失败', this.finalDiagnostics);
            else Logger.info('[relay] 请求中断', this.finalDiagnostics);
        }
        this.secrets = [];
        this.sink?.({ ...this.value });
    }
}

