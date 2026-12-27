/**
 * @file Anthropic 类型提供商透传适配器。
 *
 * 仅处理 `apiType=anthropic` 的 provider：把 Claude Code 发来的 `/v1/messages`
 * 请求转发到 provider.baseUrl 对应的 Anthropic 兼容端点，替换鉴权请求头并
 * 附加 customHeaders；忽略 Claude Code 自带的 `authorization` / `x-api-key`。
 *
 * 同时实现任务 7 要求：从 SecretStorage 注入密钥、按 authMode 生成鉴权头、
 * 在日志中对敏感字段脱敏。
 *
 * 流式与非流式响应都通过原生 stream 直接透传，不在本扩展内做协议解析。
 *
 * Vendored from liliangshan.openapi-compatible-copilot@3.0.3, last-sync 2026-05-20。
 */

import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import { StringDecoder } from 'node:string_decoder';

import { Logger } from '../logger';
import { InvalidMessagesRequest, rejectInvalidConversion, lastConversationIndex, emptyConvertedTurn } from './requestValidation';
import { buildAnthropicForwardHeaders } from './anthropicHeaders';
export { applyAuthHeaders, applyCustomHeaders, applyCliAnthropicBeta } from './anthropicHeaders';
import { interceptAnthropicResponse } from '../llsTask/interceptor';
import { LlsTaskStreamingInterceptor } from '../llsTask/streamingInterceptor';
import type { ApiType } from '../types';
import { exchangeSummary, type DebugRecordEntry, type DebugRecorder } from './debugRecorder';
import { redactHeaders } from './forwardHeadersCommon';
import type { UpstreamAdapter, UpstreamRequestContext } from './router';
import { injectLlsTaskRequestBody, type LlsTaskRequestInjectionDeps } from './taskRequestInjection';
import type { TokenBudgetService } from './tokenBudget/service';
import { bindClientAbortToUpstream } from './upstreamAbort';
import { UPSTREAM_FIRST_BYTE_TIMEOUT_MS, UPSTREAM_STREAM_IDLE_TIMEOUT_MS } from './upstreamTimeouts';
import { joinUpstreamUrl } from './upstreamUrl';
import { publicUpstreamHttpFailure } from './converters/openAIErrorToAnthropic';
import { archiveBeforeSend } from './requestArchive';
import { relayDiagnosticSecrets, safeRelayDiagnostic } from './failureDiagnostics';
import { CloudEchoStream, cleanResponseJson, unsafeResponseHeader } from './cloudEcho';
import { imageSecrets } from '../cloudStorage/redaction';
import { readRequestSessionId } from './requestUsage';
import { getRequestUsageReporter, type UsageSink } from './usageReporter';

/** Anthropic 协议默认转发路径；provider.baseUrl 已自行决定是否包含 /v1。 */
const ANTHROPIC_MESSAGES_PATH = '/messages';

/**
 * 把 provider 的 baseUrl 拼接为完整上游 URL。
 *
 * 规则：
 *   1. 若 baseUrl 已显式带上 `/messages` 路径，直接使用；
 *   2. 否则在 baseUrl pathname 末尾追加 `/messages`，去重多余斜杠；
 *   3. 始终保留原 baseUrl 的协议、host、port。
 *
 * @param baseUrl provider 配置中的 baseUrl。
 * @returns 完整上游 URL。
 * @throws 当 baseUrl 不是合法 URL 时抛出。
 */
export function buildUpstreamUrl(baseUrl: string): URL {
    return joinUpstreamUrl(baseUrl, ANTHROPIC_MESSAGES_PATH);
}

/**
 * 改写请求体中的 model 字段为目标 modelId。
 *
 * Claude Code 发来的 body 通常是 `<providerId>/<modelId>`，
 * 上游不认识这种前缀，必须替换为纯 modelId。
 *
 * @param rawBody 原始请求体字符串。
 * @param parsedBody 已解析的请求体 JSON。
 * @param modelId 目标 modelId。
 * @returns 新的请求体字符串（始终为合法 JSON）。
 */
export function rewriteRequestBody(
    rawBody: string,
    parsedBody: unknown,
    modelId: string
): string {
    if (parsedBody && typeof parsedBody === 'object') {
        const cloned: Record<string, unknown> = { ...(parsedBody as Record<string, unknown>) };
        cloned.model = modelId;
        stripInternalSessionId(cloned);
        sanitizeReplayedThinkingBlocks(cloned);
        return JSON.stringify(cloned);
    }
    // 解析失败时退回原样；保证调用方拿到字符串。
    return rawBody;
}

/**
 * 移除扩展内部使用的 metadata.session_id。
 *
 * 并行会话 relay 用它绑定用量与缓存归属，但 Anthropic 的 metadata 只接受 user_id，
 * 原样转发会返回 400 Extra inputs are not permitted。用浅拷贝保留共享 parsedBody 中的值。
 *
 * @param body 已克隆的 Anthropic 请求体对象。
 */
function stripInternalSessionId(body: Record<string, unknown>): void {
    if (!isObject(body.metadata) || !('session_id' in body.metadata)) return;
    const { session_id: _internal, ...metadata } = body.metadata as Record<string, unknown>;
    if (Object.keys(metadata).length) body.metadata = metadata;
    else delete body.metadata;
}

/**
 * 过滤回放历史里不符合既有签名形态要求的 thinking 展示块。
 *
 * 其他协议转换器生成的无签名 / 短签名 / UUID 伪签名块不能回传给 Anthropic；
 * 符合检查的 thinking 与不透明的 redacted_thinking 则在所有历史位置原样保留。
 * 不能因为新工具轮到来就删除先前发过的块，否则会改变已缓存前缀，反复写缓存。
 * 空可见文本也可能携带服务商签名，不能仅凭 thinking 文本为空删除。
 *
 * 签名形态检查不验证签发模型或密码学有效性；真实上游签名错误由原错误通道返回，
 * 不在此猜测跨模型兼容性、伪造签名或改写 context_management。
 * 用 map + 浅拷贝只替换被改动的消息，不就地修改共享的 messages 对象。
 *
 * @param body 已克隆的 Anthropic 请求体对象。
 */
function sanitizeReplayedThinkingBlocks(body: Record<string, unknown>): void {
    const messages = body.messages;
    if (!Array.isArray(messages)) return;
    let mutated = false;
    const last = lastConversationIndex(messages);
    const next = messages.flatMap((message, index) => {
        if (!isObject(message) || !Array.isArray(message.content)) return [message];
        const filtered = message.content.filter((block) => {
            if (!isObject(block)) return true;
            if (block.type === 'text' && block.text === '') return false;
            return message.role !== 'assistant' || block.type !== 'thinking' || isLikelyAnthropicSignature(block.signature);
        });
        if (filtered.length === message.content.length) return [message];
        mutated = true;
        if (!filtered.length && index === last) emptyConvertedTurn(index);
        return filtered.length ? [{ ...message, content: filtered }] : [];
    });
    if (mutated) body.messages = next;
}

/**
 * 粗略判断 signature 是否形如合法 Anthropic 思考签名。
 *
 * 真实 Anthropic 签名是数百字符的 base64 串；转换器 / 其它 provider 注入的伪
 * 签名常为 UUID（36 字符、含连字符）或过短字符串。据此排除明显非法的签名。
 *
 * @param signature 待判断的签名值。
 * @returns 形如合法 Anthropic 签名时返回 true。
 */
function isLikelyAnthropicSignature(signature: unknown): boolean {
    if (typeof signature !== 'string' || signature.length < 64) return false;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    return !uuid.test(signature);
}

/**
 * 判断未知值是否为普通对象。
 *
 * @param value 待判断值。
 * @returns 是否为非数组对象。
 */
function isObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Anthropic Proxy 可选任务流依赖。 */
export type AnthropicProxyTaskDeps = LlsTaskRequestInjectionDeps;

/**
 * Anthropic 透传适配器实现。
 *
 * 可选地把每次转发请求中的 messages 聚合写入工作区 `.LLSOAI/` 目录，便于排查上下文问题。
 */
export class AnthropicProxyAdapter implements UpstreamAdapter {
    /** 适配器对应的 apiType，固定为 anthropic。 */
    public readonly apiType: ApiType = 'anthropic';

    /**
     * 创建 Anthropic 透传适配器。
     *
     * @param recorder 可选的调试记录器；提供后会按天聚合写入 messages。
     * @param taskDeps 可选任务流依赖；提供后才会执行任务流注入与拦截。
     * @param usageSink 可选 token 使用量上报回调；提供后会从上游响应抽取 usage 并上报到 Chat UI。
     * @param tokenBudget 可选 token 预算服务；提供后在每次发送前/接收后做 token 累计与自动压缩判定。
     * @param fileOpenObserver 可选文件工具观察回调。
     */
    public constructor(
        private readonly recorder?: DebugRecorder,
        private readonly taskDeps?: AnthropicProxyTaskDeps,
        public readonly usageSink?: UsageSink,
        private readonly tokenBudget?: TokenBudgetService,
        private readonly fileOpenObserver?: (toolName: string, input: unknown) => void
    ) {}

    /**
     * Forward one Messages request, binding only downstream message IDs for exact per-request usage.
     * Restore all CLI-declared Anthropic beta tokens after custom-header merging.
     *
     * @param ctx 路由器构造好的请求上下文。
     */
    public async handle(ctx: UpstreamRequestContext): Promise<void> {
        const { req, res, provider, modelId, rawBody, parsedBody } = ctx;
        getRequestUsageReporter(ctx, this.usageSink); // Capture requested model and redaction values before validation.
        const startedAt = Date.now();
        let upstreamUrl: URL;
        try {
            upstreamUrl = buildUpstreamUrl(provider.baseUrl);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            ctx.outcome?.fail('upstream_connect', 'invalid_upstream_url');
            getRequestUsageReporter(ctx, this.usageSink).end('error');
            this.writeErrorJson(res, 502, 'bad_gateway', '上游地址格式无效，请检查提供商 URL');
            await this.safeRecord({
                requestId: ctx.usageContext?.requestId, sessionId: ctx.usageContext?.sessionId,
                providerId: provider.id,
                modelId,
                upstreamUrl: provider.baseUrl,
                method: 'POST',
                requestHeaders: {},
                requestBody: rawBody,
                responseStatus: 502,
                responseHeaders: {},
                responseBody: '',
                startedAt,
                endedAt: Date.now(),
                error: message
            });
            return;
        }

        const headers = buildAnthropicForwardHeaders(provider, req.headers);

        let bodyText: string;
        try {
            bodyText = injectLlsTaskRequestBody(rewriteRequestBody(rawBody, parsedBody, modelId), this.taskDeps,
                { notificationTurn: ctx.notificationTurn, createTriggered: ctx.llsTaskCreateTriggered, compactCommandTriggered: ctx.compactCommandTriggered, modelName: modelId }).bodyText;
        } catch (error) {
            if (!(error instanceof InvalidMessagesRequest)) throw error;
            return rejectInvalidConversion(ctx, getRequestUsageReporter(ctx, this.usageSink), error);
        }
        if (!ctx.compactCommandTriggered && ctx.reasoningEffort) {
            const body = JSON.parse(bodyText) as Record<string, unknown>;
            const outputConfig = body.output_config && typeof body.output_config === 'object' && !Array.isArray(body.output_config)
                ? body.output_config as Record<string, unknown> : {};
            // Anthropic 的最高等级名为 max，OpenAI 的 xhigh 不能原样传入。
            body.output_config = { ...outputConfig, effort: ctx.reasoningEffort === 'xhigh' ? 'max' : ctx.reasoningEffort };
            bodyText = JSON.stringify(body);
        }
        // token 预算登记（仅估算 + 登记，不改写 body；阈值触发的压缩走响应侧 afterRecv）
        try {
            const sessionId = ctx.usageContext?.sessionId ?? readRequestSessionId(parsedBody);
            if (sessionId) {
                this.tokenBudget?.beforeSend({
                    sessionId,
                    providerId: provider.id,
                    modelId,
                    anthropicBody: bodyText,
                    compactCommandTriggered: ctx.compactCommandTriggered === true
                });
            }
        } catch (err) {
            Logger.warn(`[tokenBudget] beforeSend 调用异常：${err instanceof Error ? err.message : String(err)}`);
        }
        if (!await archiveBeforeSend(ctx, bodyText)) return;
        const bodyBuffer = Buffer.from(bodyText, 'utf-8');
        headers['content-length'] = String(bodyBuffer.byteLength);

        const transport = upstreamUrl.protocol === 'http:' ? http : https;
        const options: http.RequestOptions = {
            method: 'POST',
            protocol: upstreamUrl.protocol,
            hostname: upstreamUrl.hostname,
            port: upstreamUrl.port || (upstreamUrl.protocol === 'http:' ? 80 : 443),
            path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
            headers
        };

        // 聚合响应体用于任务流本地拦截与最终 messages 聚合记录；不再输出单次 request/response 调试文件。
        const responseChunks: Buffer[] = [];
        let responseStatus: number | undefined;
        let responseHeaders: Record<string, string | string[] | undefined> = {};
        const streamedOutputChunks: string[] = [];
        let errorMessage: string | undefined;
        // 每次响应独立的 usage 抽取器，从下行 Anthropic SSE / JSON 中收集 token 统计。
        const usageReporter = getRequestUsageReporter(ctx, this.usageSink);

        await new Promise<void>((resolve) => {
            let settled = false;
            let gotHeaders = false;
            /** 客户端断开监听的解绑函数，上游请求发出后才有值。 */
            let unbindClientAbort: (() => void) | undefined;
            const finish = () => {
                if (settled) return;
                settled = true;
                usageReporter.end(errorMessage || (responseStatus ?? 500) >= 400 ? 'error' : undefined);
                clearTimeout(firstByteTimer);
                // 本轮已结算，解除断开监听，避免正常收尾阶段再去 destroy 上游。
                unbindClientAbort?.();
                resolve();
            };
            const firstByteTimer = setTimeout(() => {
                if (gotHeaders) return;
                const seconds = Math.round(UPSTREAM_FIRST_BYTE_TIMEOUT_MS / 1000);
                errorMessage = `上游首字节超时（${seconds}s）`;
                Logger.error(`Anthropic 透传上游首字节 ${seconds}s 超时，主动断开：${safeRelayDiagnostic(upstreamUrl.toString(), relayDiagnosticSecrets(ctx))}`);
                ctx.outcome?.fail('upstream_first_byte', 'first_byte_timeout');
                ctx.onUpstreamTimeout?.('first_byte');
                try {
                    upstreamReq.destroy(new Error(errorMessage));
                } catch {
                    // ignore
                }
                this.writeErrorJson(res, 504, 'timeout', errorMessage);
                usageReporter.end('timeout');
                finish();
            }, UPSTREAM_FIRST_BYTE_TIMEOUT_MS);
            const upstreamReq = transport.request(options, (upstreamRes) => {
                gotHeaders = true;
                clearTimeout(firstByteTimer);
                responseStatus = upstreamRes.statusCode;
                if ((responseStatus ?? 502) >= 400) usageReporter.markError();
                responseHeaders = upstreamRes.headers;
                ctx.outcome?.headers(upstreamRes.statusCode, upstreamRes.headers['retry-after']);
                upstreamRes.once('aborted', () => {
                    if (settled) return;
                    ctx.outcome?.fail('upstream_stream', 'ECONNRESET'); usageReporter.end('aborted');
                    if (!res.destroyed && !res.writableEnded) {
                        if (!res.headersSent) {
                            res.removeHeader('content-length'); res.removeHeader('content-encoding');
                            this.writeErrorJson(res, 502, 'api_error', '上游响应体传输中断');
                        } else res.end();
                    }
                    finish();
                });
                const httpFailed = (responseStatus ?? 502) >= 400;
                const isStream = !httpFailed && this.isEventStream(upstreamRes.headers['content-type']);
                if (isStream) {
                    upstreamRes.setTimeout(UPSTREAM_STREAM_IDLE_TIMEOUT_MS, () => {
                        const seconds = Math.round(UPSTREAM_STREAM_IDLE_TIMEOUT_MS / 1000);
                        errorMessage = `上游流式响应空闲超时（${seconds}s）`;
                        Logger.error(`Anthropic 透传上游流式响应空闲 ${seconds}s 超时，主动断开：${safeRelayDiagnostic(upstreamUrl.toString(), relayDiagnosticSecrets(ctx))}`);
                        if (settled) return;
                        ctx.outcome?.fail('upstream_stream', 'stream_idle_timeout');
                        usageReporter.end('timeout'); // destroy() may synchronously emit aborted.
                        ctx.onUpstreamTimeout?.('stream_idle');
                        if (!res.writableEnded) res.end();
                        finish();
                        upstreamRes.destroy();
                    });
                }
                if (!isStream) upstreamRes.setTimeout(UPSTREAM_STREAM_IDLE_TIMEOUT_MS, () => {
                    if (settled) return;
                    errorMessage = '上游响应体等待超时';
                    ctx.outcome?.fail('upstream_stream', 'body_idle_timeout');
                    usageReporter.end('timeout');
                    if (!res.destroyed && !res.writableEnded) {
                        res.removeHeader('content-length'); res.removeHeader('content-encoding');
                        this.writeErrorJson(res, 504, 'timeout', errorMessage);
                    }
                    finish(); upstreamRes.destroy();
                });
                const streamDecoder = new StringDecoder('utf8');
                const echo = new CloudEchoStream(ctx);
                const imageKeys = imageSecrets(ctx.parsedBody);
                const streamInterceptor = isStream && !ctx.compactCommandTriggered && !ctx.notificationTurn && this.taskDeps
                    ? new LlsTaskStreamingInterceptor({
                        service: this.taskDeps.llsTaskService,
                        autoContinueScheduler: this.taskDeps.autoContinueScheduler,
                        onFileTool: this.fileOpenObserver
                    })
                    : undefined;
                // 将上游状态码与响应头透传给 Claude Code。
                res.statusCode = upstreamRes.statusCode ?? 502;
                for (const key of Object.keys(upstreamRes.headers)) {
                    if (httpFailed && !(key === 'retry-after' && /^\d{1,8}$/.test(String(upstreamRes.headers[key])))) continue;
                    if (isStream && key.toLowerCase() === 'content-length') continue;
                    const value = upstreamRes.headers[key];
                    if (value === undefined || unsafeResponseHeader(key,value,imageKeys)) continue;
                    try {
                        res.setHeader(key, value as string | string[]);
                    } catch {
                        // 个别非法 header 直接忽略，避免影响主流程。
                    }
                }
                // 聚合响应体，便于任务流拦截器在完整响应上执行本地伪工具。
                upstreamRes.on('data', (chunk: Buffer | string) => {
                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
                    if (!isStream) responseChunks.push(buf);
                    if (isStream) {
                        const text = streamDecoder.write(buf);
                        ctx.outcome?.feed(text);
                        if (!res.writableEnded) {
                            const safe = echo.feed(text);
                            const out = usageReporter.forwardStream(streamInterceptor ? streamInterceptor.feed(safe) : safe);
                            if (out) {
                                streamedOutputChunks.push(out);
                                res.write(out);
                            }
                        }
                    }
                });
                upstreamRes.on('error', (err) => {
                    ctx.outcome?.fail('upstream_stream', (err as NodeJS.ErrnoException).code, false, err.message);
                    errorMessage = err.message;
                    Logger.error(`上游响应流错误：${safeRelayDiagnostic(err.message, relayDiagnosticSecrets(ctx))}`);
                    if (!res.writableEnded) {
                        res.end();
                    }
                    usageReporter.end('error');
                    finish();
                });
                upstreamRes.on('end', () => {
                    if (!res.writableEnded) {
                        const rawResponseBody = Buffer.concat(responseChunks).toString('utf-8');
                        // Record opt-in status and byte counts, not the request or upstream error body.
                        if (typeof responseStatus === 'number' && responseStatus >= 400 && this.recorder) {
                            void this.recorder.recordUpstreamError(responseStatus,bodyBuffer.length,Buffer.byteLength(rawResponseBody));
                        }
                        if (httpFailed) {
                            try { ctx.outcome?.json(JSON.parse(rawResponseBody)); } catch { /* HTTP status remains authoritative. */ }
                            const { error } = publicUpstreamHttpFailure(responseStatus ?? 502, rawResponseBody, relayDiagnosticSecrets(ctx));
                            this.writeErrorJson(res, responseStatus ?? 502, error.type, error.message);
                            finish();
                            return;
                        }
                        if (isStream) {
                            const decodedTail = streamDecoder.end();
                            if (decodedTail) ctx.outcome?.feed(decodedTail);
                            const safeTail = echo.feed(decodedTail) + echo.end();
                            const frames = streamInterceptor ? streamInterceptor.feed(safeTail) + (echo.failed ? '' : streamInterceptor.end()) : safeTail;
                            const tail = usageReporter.forwardStream(frames) + usageReporter.finishStream();
                            if (tail) {
                                streamedOutputChunks.push(tail);
                                res.write(tail);
                            }
                            usageReporter.end();
                            res.end();
                            finish();
                            return;
                        }
                        const safeBody=cleanResponseJson(rawResponseBody,ctx);
                        try { ctx.outcome?.json(JSON.parse(safeBody)); } catch { ctx.outcome?.fail('upstream_inline_error', 'invalid_json'); }
                        const finalBody = usageReporter.forwardJson(!ctx.compactCommandTriggered && !ctx.notificationTurn && this.taskDeps
                            ? interceptAnthropicResponse(safeBody, upstreamRes.headers['content-type'], {
                                service: this.taskDeps.llsTaskService,
                                autoContinueScheduler: this.taskDeps.autoContinueScheduler,
                                onFileTool: this.fileOpenObserver
                            }).body
                            : safeBody);
                        try {
                            res.removeHeader('transfer-encoding');
                            res.setHeader('content-length', String(Buffer.byteLength(finalBody, 'utf-8')));
                        } catch {
                            // headers 已发送或非法时忽略，主流程继续写响应。
                        }
                        res.write(finalBody);
                        res.end();
                    }
                    finish();
                });
            });

            upstreamReq.on('error', (err) => {
                if (settled) return;
                ctx.outcome?.fail('upstream_connect', (err as NodeJS.ErrnoException).code, false, err.message);
                errorMessage = err.message;
                Logger.error(`上游请求错误：${safeRelayDiagnostic(err.message, relayDiagnosticSecrets(ctx))}`);
                this.writeErrorJson(res, 502, 'bad_gateway', `上游请求失败：${safeRelayDiagnostic(err.message, relayDiagnosticSecrets(ctx))}`);
                usageReporter.end('error');
                finish();
            });

            res.once('close', () => {
                if (!settled) { ctx.outcome?.fail(undefined, 'client_aborted', true); usageReporter.end('aborted'); finish(); }
            });
            // 客户端中途断开时尽量释放上游连接（替代已废弃的 req 'aborted'）。
            unbindClientAbort = bindClientAbortToUpstream(res, upstreamReq, 'Anthropic 透传');

            ctx.outcome?.markUpstreamAttempt();
            upstreamReq.end(bodyBuffer);
        });

        await this.safeRecord({
            requestId: ctx.usageContext?.requestId, sessionId: ctx.usageContext?.sessionId,
            providerId: provider.id,
            modelId,
            upstreamUrl: upstreamUrl.toString(),
            method: 'POST',
            requestHeaders: redactHeaders(headers),
            requestBody: bodyText,
            responseStatus,
            responseHeaders,
            responseBody: streamedOutputChunks.length > 0 ? streamedOutputChunks.join('') : Buffer.concat(responseChunks).toString('utf-8'),
            startedAt,
            endedAt: Date.now(),
            error: errorMessage
        });
    }

    /**
     * 判断上游响应是否为 SSE 流。
     *
     * @param value content-type 响应头。
     * @returns 命中 text/event-stream 时返回 true。
     */
    private isEventStream(value: string | string[] | undefined): boolean {
        const text = Array.isArray(value) ? value.join(';') : value ?? '';
        return text.toLowerCase().includes('text/event-stream');
    }

    /**
     * 调用 recorder 写入调试快照，捕获并吞掉所有异常。
     *
     * @param entry 待落盘的快照数据。
     */
    private async safeRecord(entry: DebugRecordEntry): Promise<void> {
        if (!this.recorder) return;
        try {
            await this.recorder.recordChatSnapshot(exchangeSummary(entry));
        } catch {
            Logger.warn('调试快照写入失败');
        }
    }

    /**
     * 在响应头尚未发送时向客户端写入一个 JSON 错误响应。
     *
     * @param res HTTP 响应对象。
     * @param status HTTP 状态码。
     * @param type Anthropic 风格错误类型。
     * @param message 错误描述。
     */
    private writeErrorJson(
        res: http.ServerResponse,
        status: number,
        type: string,
        message: string
    ): void {
        if (res.headersSent) {
            if (!res.writableEnded) res.end();
            return;
        }
        res.statusCode = status;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ type: 'error', error: { type, message } }));
    }
}
