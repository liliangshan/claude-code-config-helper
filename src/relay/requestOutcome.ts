/** @file 独立于用量统计的请求故障证据与单次终态报告。 */
import type { RequestUsageContext } from './requestUsage';
import { SseStreamPrefix } from './sseStreamPrefix';
import { safeRelayDiagnostic } from './failureDiagnostics';

/** 原始状态与本地映射状态分别保存；未知不得当作成功。 */
export interface RelayRequestOutcome {
    context?: RequestUsageContext;
    status: 'completed' | 'error' | 'aborted' | 'unknown';
    stage?: 'upstream_connect' | 'upstream_first_byte' | 'upstream_stream' | 'upstream_http' | 'upstream_inline_error';
    upstreamStatus?: number;
    mappedStatus?: number;
    code?: string;
    retryAfter?: string;
    /** Dedicated summary failures must not trigger ordinary chat recovery, even when upstream returned 429/5xx. */
    retryable?: false;
}

/** 请求内共享证据；适配器结束后只发布一次。 */
export class RequestOutcomeReporter {
    private value: RelayRequestOutcome;
    private reported = false;
    private buffer = '';
    private readonly streamPrefix = new SseStreamPrefix();
    private streamTerminal = false;
    private secrets: string[] = [];
    private failureMessage?: string;
    private finalDiagnostics?: Record<string, unknown>;
    private readonly startedAt = Date.now();
    /** Freeze request identity and optional host-known redaction values; none are included in outcome payloads. */
    public constructor(context?: RequestUsageContext, private readonly sink?: (result: RelayRequestOutcome) => void, secrets: string[] = []) {
        this.value = { context, status: 'unknown' };
        this.protect(secrets);
    }
    /** Add only host-known redaction values, never treating provider metadata as loggable headers. */
    public protect(secrets: readonly string[]): void {
        if (!this.reported) this.secrets = [...new Set([...this.secrets, ...secrets.filter(Boolean)])];
    }
    /** Retain the first useful error explanation after redaction without changing recovery classification. */
    public detail(message: unknown): void {
        if (!this.reported && !this.failureMessage) this.failureMessage = safeRelayDiagnostic(message, this.secrets) || undefined;
    }
    /** Produce log-only metadata from current evidence, without publishing secrets or mutating outcome state. */
    public diagnostics(): Record<string, unknown> {
        if (this.finalDiagnostics) return { ...this.finalDiagnostics };
        const v = this.value, c = v.context;
        return { requestId: safeRelayDiagnostic(c?.requestId, this.secrets, 80) || undefined,
            model: safeRelayDiagnostic(c?.modelId, this.secrets, 160) || 'unknown', protocol: c?.apiType,
            status: v.status, stage: v.stage, upstreamStatus: v.upstreamStatus, mappedStatus: v.mappedStatus,
            code: safeRelayDiagnostic(v.code, this.secrets, 100) || undefined,
            reason: this.failureMessage || this.defaultReason(), durationMs: Math.max(0, Date.now() - (c?.startedAt ?? this.startedAt)) };
    }
    /** Explain common terminal conditions without inventing a response body or physical network cause. */
    private defaultReason(): string {
        const v = this.value;
        if (v.code === 'client_aborted') return '客户端取消或断开';
        if (v.code === 'first_byte_timeout') return '等待上游响应头/首字节超时';
        if (v.code === 'stream_idle_timeout') return '上游流长时间没有返回数据';
        if (v.upstreamStatus && v.upstreamStatus >= 400) return `上游返回 HTTP ${v.upstreamStatus}`;
        if (v.code === 'invalid_json') return '上游响应不是有效 JSON';
        if (v.stage === 'upstream_connect') return '连接上游失败';
        if (v.stage === 'upstream_stream') return '上游响应流中断或协议异常';
        if (v.stage === 'upstream_inline_error') return '上游返回内联错误';
        return v.status === 'error' ? '请求失败，未提供更多错误详情' : v.status === 'aborted' ? '请求中断' : '未记录失败原因';
    }
    /** 保存上游响应头，不把 HTTP 200 当作模型回合成功。 */
    public headers(status: number | undefined, retryAfter?: string | string[]): void {
        if (this.reported) return;
        this.value.upstreamStatus = status;
        this.value.retryAfter = Array.isArray(retryAfter) ? retryAfter[0] : retryAfter;
        if (status && status >= 400) this.fail('upstream_http');
    }
    /** Preserve the first failure stage/code and optionally retain its redacted explanation. */
    public fail(stage: RelayRequestOutcome['stage'], code?: string, aborted = false, message?: unknown): void {
        if (this.reported) return;
        if (!this.value.stage || this.value.stage === stage) this.detail(message);
        if (!this.value.stage) this.value.stage = stage;
        if (code && !this.value.code) this.value.code = code;
        this.value.status = aborted && this.value.status !== 'error' ? 'aborted' : 'error';
    }
    /** Extract protocol failure codes plus bounded error.message only; successful response content is never logged. */
    public json(payload: unknown): void {
        if (this.reported || !payload || typeof payload !== 'object') return;
        const p = payload as Record<string, unknown>;
        if (p.type === 'message_stop' || p.type === 'response.completed' || p.type === 'response.incomplete') this.streamTerminal = true;
        const response = p.response && typeof p.response === 'object' ? p.response as Record<string, unknown> : p;
        const error = response.error;
        if ((error !== undefined && error !== null) || p.type === 'error' || response.status === 'failed') {
            const e = error && typeof error === 'object' ? error as Record<string, unknown> : {};
            this.fail('upstream_inline_error', typeof e.code === 'string' ? e.code : typeof e.type === 'string' ? e.type : undefined);
            this.detail(typeof error === 'string' ? error : typeof e.message === 'string' ? e.message : typeof response.message === 'string' ? response.message : undefined);
        }
    }
    /** 分片 SSE 只去除流首 BOM，解析完整事件并保留错误/[DONE] 终态，限制异常行缓存。 */
    public feed(chunk: string): void {
        if (this.reported) return;
        this.buffer += this.streamPrefix.feed(chunk);
        let marker: RegExpExecArray | null;
        while ((marker = /\r?\n\r?\n/.exec(this.buffer)) !== null) {
            const event = this.buffer.slice(0, marker.index);
            this.buffer = this.buffer.slice(marker.index + marker[0].length);
            const data = event.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
            if (data === '[DONE]') this.streamTerminal = true;
            else try { this.json(JSON.parse(data)); } catch { /* 非 JSON 心跳不构成故障。 */ }
        }
        if (this.buffer.length > 1024 * 1024) this.buffer = '';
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

