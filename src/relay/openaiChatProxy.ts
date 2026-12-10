/**
 * @file OpenAI Chat Completions 兼容提供商转发适配器。
 *
 * 接收 Claude Code 的 Anthropic Messages 请求，先按 Anthropic 形态注入任务流，
 * 再转换为 OpenAI Chat Completions 请求转发给上游，最后把 OpenAI 响应转换回
 * Anthropic Messages JSON / SSE。
 */

import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import { StringDecoder } from 'node:string_decoder';

import { Logger } from '../logger';
import { interceptAnthropicResponse } from '../llsTask/interceptor';
import type { LlsTaskInterceptorDeps } from '../llsTask/interceptor';
import { LlsTaskStreamingInterceptor } from '../llsTask/streamingInterceptor';
import type { ApiType, ModelReasoningMode } from '../types';
import { InvalidMessagesRequest, rejectInvalidConversion } from './requestValidation';
import { convertAnthropicToOpenAIChat } from './converters/anthropicToOpenAIChat';
import { buildAnthropicErrorFromUpstream, publicUpstreamHttpFailure, formatAnthropicSseError, sanitizeErrorMessage } from './converters/openAIErrorToAnthropic';
import { ChatInlineError, convertOpenAIChatJsonToAnthropic, OpenAIChatToAnthropicStreamConverter, type ChatStreamFailure } from './converters/openAIChatToAnthropic';
import type { DebugRecorder } from './debugRecorder';
import { buildOpenAIForwardHeaders, describeOpenAIAuthHeaders } from './openAIHeaders';
import { extractExplicitCacheSessionId } from './explicitPromptCache';
import { buildForwardHeaders, redactHeaders } from './forwardHeadersCommon';
import { resolveModelCacheMode, resolveModelExplicitCache, resolveReasoningMode } from './modelCacheMode';
import type { UpstreamAdapter, UpstreamRequestContext } from './router';
import { injectLlsTaskRequestBody, type LlsTaskRequestInjectionDeps } from './taskRequestInjection';
import type { TokenBudgetService } from './tokenBudget/service';
import { joinUpstreamUrl } from './upstreamUrl';
import { bindClientAbortToUpstream } from './upstreamAbort';
import { UPSTREAM_FIRST_BYTE_TIMEOUT_MS, UPSTREAM_STREAM_IDLE_TIMEOUT_MS } from './upstreamTimeouts';
import { requiresNativeWebSearch, NativeWebSearchError } from './converters/nativeWebSearch';
import { chatSearchQuery } from './converters/chatWebSearch';
import { relayDiagnosticSecrets, safeRelayDiagnostic } from './failureDiagnostics';
import { readRequestSessionId } from './requestUsage';
import { getRequestUsageReporter, type UsageSink } from './usageReporter';

/** OpenAI Chat Completions 路径。 */
const OPENAI_CHAT_COMPLETIONS_PATH = '/chat/completions';

/** OpenAI Chat Proxy 可选任务流依赖。 */
export type OpenAIChatProxyTaskDeps = LlsTaskRequestInjectionDeps;

/**
 * OpenAI Chat Completions 兼容适配器。
 *
 * 负责 Anthropic → OpenAI Chat → Anthropic 的协议双向转换，并支持任务流注入、
 * 调试落盘、流式转换和任务流工具本地拦截；不将原生服务端搜索伪装为普通函数。
 */
export class OpenAIChatProxyAdapter implements UpstreamAdapter {
    /** 适配器对应的 apiType。 */
    public readonly apiType: ApiType = 'openai-compatible';

    /**
     * 创建 OpenAI Chat 兼容转发适配器。
     *
     * @param recorder 可选调试记录器。
     * @param taskDeps 可选任务流依赖。
     * @param usageSink 可选 token 使用量上报回调；用于把上游 usage 透传到 Chat UI。
     * @param tokenBudget 可选 token 预算服务；在每次发送前/接收后做累计与自动压缩判定。
     */
    public constructor(
        private readonly recorder?: DebugRecorder,
        private readonly taskDeps?: OpenAIChatProxyTaskDeps,
        private readonly usageSink?: UsageSink,
        private readonly tokenBudget?: TokenBudgetService,
        private readonly fileOpenObserver?: (toolName: string, input: unknown) => void
    ) {}

    /**
     * Handle one Messages request with correlated failure diagnostics while preserving search and task-flow boundaries.
     *
     * @param ctx 上游请求上下文。
     */
    public async handle(ctx: UpstreamRequestContext): Promise<void> {
        const startedAt = Date.now();
        const { req, res, provider, modelId, rawBody, parsedBody } = ctx;
        getRequestUsageReporter(ctx, this.usageSink); // Prepare identity/redaction even for early validation failures.
        let upstreamUrl: URL;
        try {
            upstreamUrl = joinUpstreamUrl(provider.baseUrl, OPENAI_CHAT_COMPLETIONS_PATH);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            ctx.outcome?.fail('upstream_connect', 'invalid_upstream_url');
            getRequestUsageReporter(ctx, this.usageSink).end('error');
            this.writeJsonError(res, 502, buildAnthropicErrorFromUpstream(502, message));
            await this.safeRecord(ctx, startedAt, provider.baseUrl, {}, rawBody, '', undefined, undefined, 502, {}, message);
            return;
        }

        const rewrittenBody = this.rewriteAnthropicModel(rawBody, parsedBody, modelId);
        let injectedBodyText: string;
        try {
            injectedBodyText = !ctx.compactCommandTriggered && requiresNativeWebSearch(parsedBody) ? rewrittenBody : injectLlsTaskRequestBody(
                rewrittenBody, this.taskDeps, { createTriggered: ctx.llsTaskCreateTriggered, compactCommandTriggered: ctx.compactCommandTriggered, modelName: modelId }
            ).bodyText;
        } catch (error) {
            if (!(error instanceof InvalidMessagesRequest)) throw error;
            return rejectInvalidConversion(ctx, getRequestUsageReporter(ctx, this.usageSink), error);
        }
        // token 预算登记（在 Anthropic 形态下估算，不改写 body）
        try {
            const sessionId = ctx.usageContext?.sessionId ?? readRequestSessionId(parsedBody);
            if (sessionId && !requiresNativeWebSearch(parsedBody)) {
                this.tokenBudget?.beforeSend({
                    sessionId,
                    providerId: provider.id,
                    modelId,
                    anthropicBody: injectedBodyText,
                    compactCommandTriggered: ctx.compactCommandTriggered === true
                });
            }
        } catch (err) {
            Logger.warn(`[tokenBudget] beforeSend 调用异常：${err instanceof Error ? err.message : String(err)}`);
        }
        await this.safeRecordRequestBody(injectedBodyText);
        const anthropicBody = this.parseJson(injectedBodyText);
        const reasoningMode = resolveReasoningMode(provider, modelId);
        const explicitCache = resolveModelExplicitCache(provider, modelId);
        let converted: ReturnType<typeof convertAnthropicToOpenAIChat>;
        try {
            converted = convertAnthropicToOpenAIChat(anthropicBody, {
                cacheMode: resolveModelCacheMode(provider, modelId),
                reasoningMode,
                reasoningEffort: ctx.compactCommandTriggered ? undefined : ctx.reasoningEffort,
                explicitCache,
                cacheSessionId: explicitCache ? extractExplicitCacheSessionId(anthropicBody) : undefined
            });
        } catch (error) {
            if (error instanceof InvalidMessagesRequest) return rejectInvalidConversion(ctx, getRequestUsageReporter(ctx, this.usageSink), error);
            if (!(error instanceof NativeWebSearchError)) throw error;
            ctx.outcome?.fail('upstream_inline_error', error.code, false, error.message);
            getRequestUsageReporter(ctx, this.usageSink).end('error');
            this.writeJsonError(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: error.message } });
            return;
        }
        const upstreamBodyText = JSON.stringify(converted.body);
        const headers = buildOpenAIForwardHeaders(provider, req.headers);
        headers['content-length'] = String(Buffer.byteLength(upstreamBodyText, 'utf-8'));

        Logger.info(
            `OpenAI Chat 转发：${safeRelayDiagnostic(upstreamUrl.toString(), relayDiagnosticSecrets(ctx))} model=${modelId} requestId=${ctx.usageContext?.requestId || 'unavailable'} auth=${JSON.stringify(
                describeOpenAIAuthHeaders(provider, headers)
            )} headers=${safeRelayDiagnostic(JSON.stringify(redactHeaders(headers)), relayDiagnosticSecrets(ctx), 2000)}`
        );
        await this.forward({ ctx, startedAt, upstreamUrl, headers, anthropicBodyText: injectedBodyText, upstreamBodyText, reasoningMode });
    }

    /**
     * 执行实际 HTTP 请求并根据响应类型转换回 Anthropic。
     *
     * @param args 转发参数。
     */
    private async forward(args: {
        ctx: UpstreamRequestContext;
        startedAt: number;
        upstreamUrl: URL;
        headers: Record<string, string>;
        anthropicBodyText: string;
        upstreamBodyText: string;
        /** 模型级思考策略，透传给响应转换器决定是否合成 thinking block。 */
        reasoningMode: ModelReasoningMode;
    }): Promise<void> {
        const { ctx, startedAt, upstreamUrl, headers, anthropicBodyText, upstreamBodyText, reasoningMode } = args;
        const transport = upstreamUrl.protocol === 'http:' ? http : https;
        const options: http.RequestOptions = {
            method: 'POST',
            protocol: upstreamUrl.protocol,
            hostname: upstreamUrl.hostname,
            port: upstreamUrl.port || (upstreamUrl.protocol === 'http:' ? 80 : 443),
            path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
            headers
        };
        let responseStatus: number | undefined;
        let responseHeaders: Record<string, string | string[] | undefined> = {};
        let responseBody = '';
        let upstreamResponseBody = '';
        let errorMessage: string | undefined;
        const requestUsage = getRequestUsageReporter(ctx, this.usageSink);

        await new Promise<void>((resolve) => {
            let settled = false;
            let gotHeaders = false;
            /** 客户端断开监听的解绑函数，上游请求发出后才有值。 */
            let unbindClientAbort: (() => void) | undefined;
            const finish = () => {
                if (settled) return;
                settled = true;
                requestUsage.end(errorMessage || (responseStatus ?? 500) >= 400 ? 'error' : undefined);
                clearTimeout(firstByteTimer);
                // 本轮已结算，解除断开监听，避免正常收尾阶段再去 destroy 上游。
                unbindClientAbort?.();
                resolve();
            };
            const firstByteTimer = setTimeout(() => {
                if (gotHeaders) return;
                const seconds = Math.round(UPSTREAM_FIRST_BYTE_TIMEOUT_MS / 1000);
                errorMessage = `上游首字节超时（${seconds}s）`;
                Logger.error(`OpenAI Chat 上游首字节 ${seconds}s 超时，主动断开：${safeRelayDiagnostic(upstreamUrl.toString(), relayDiagnosticSecrets(ctx))}`);
                ctx.outcome?.fail('upstream_first_byte', 'first_byte_timeout');
                requestUsage.end('timeout');
                ctx.onUpstreamTimeout?.('first_byte');
                try {
                    upstreamReq.destroy(new Error(errorMessage));
                } catch {
                    // ignore
                }
                const isStream = ctx.res.headersSent && !ctx.res.writableEnded;
                this.writeStreamOrJsonError(ctx.res, isStream, 'timeout', errorMessage);
                finish();
            }, UPSTREAM_FIRST_BYTE_TIMEOUT_MS);
            const upstreamReq = transport.request(options, (upstreamRes) => {
                gotHeaders = true;
                clearTimeout(firstByteTimer);
                responseStatus = upstreamRes.statusCode;
                responseHeaders = upstreamRes.headers;
                ctx.outcome?.headers(upstreamRes.statusCode, upstreamRes.headers['retry-after']);
                const isStream = this.isEventStream(upstreamRes.headers['content-type']);
                // Buffered success and HTTP error bodies have no stream handler of their own.
                if (!isStream || (upstreamRes.statusCode ?? 500) >= 400) {
                    const failBody = (timeout: boolean) => {
                        if (settled) return;
                        errorMessage = timeout ? '上游响应体等待超时' : '上游响应体传输中断';
                        ctx.outcome?.fail('upstream_stream', timeout ? 'body_idle_timeout' : 'ECONNRESET');
                        requestUsage.end(timeout ? 'timeout' : 'aborted');
                        if (!ctx.res.destroyed && !ctx.res.writableEnded) this.writeJsonError(ctx.res, timeout ? 504 : 502,
                            {type:'error', error:{type:timeout ? 'timeout' : 'api_error', message:errorMessage}});
                        finish();
                    };
                    upstreamRes.once('aborted', () => failBody(false));
                    upstreamRes.once('error', () => failBody(false));
                    upstreamRes.setTimeout(UPSTREAM_STREAM_IDLE_TIMEOUT_MS, () => { failBody(true); upstreamRes.destroy(); });
                }
                const chunks: Buffer[] = [];
                if ((upstreamRes.statusCode ?? 500) >= 400) {
                    upstreamRes.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))));
                    upstreamRes.on('end', () => {
                        const body = Buffer.concat(chunks).toString('utf-8');
                        upstreamResponseBody = body;
                        try { ctx.outcome?.json(JSON.parse(body)); } catch { /* HTTP 状态已记录。 */ }
                        const error = publicUpstreamHttpFailure(upstreamRes.statusCode ?? 500, body, relayDiagnosticSecrets(ctx));
                        responseBody = JSON.stringify(error);
                        this.writeJsonError(ctx.res, upstreamRes.statusCode ?? 500, error);
                        finish();
                    });
                    return;
                }
                if (isStream) {
                    this.handleStreamResponse(ctx, upstreamRes, upstreamBodyText, (body) => { responseBody = body; }, finish, reasoningMode);
                    return;
                }
                upstreamRes.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))));
                upstreamRes.on('end', () => {
                    const body = Buffer.concat(chunks).toString('utf-8');
                    upstreamResponseBody = body;
                    responseBody = this.handleJsonResponse(ctx, upstreamRes.statusCode ?? 200, upstreamRes.headers, body, reasoningMode);
                    finish();
                });
            });
            upstreamReq.on('error', (err) => {
                if (settled) return;
                ctx.outcome?.fail('upstream_connect', (err as NodeJS.ErrnoException).code, false, err.message);
                errorMessage = err.message;
                this.writeJsonError(ctx.res, 502, buildAnthropicErrorFromUpstream(502, err.message));
                finish();
            });
            // 提前关闭只记录一次中断，正常 finish 后忽略。
            ctx.res.once('close', () => {
                if (!settled) { ctx.outcome?.fail(undefined, 'client_aborted', true); requestUsage.end('aborted'); finish(); }
            });
            upstreamReq.write(upstreamBodyText);
            // 客户端中途断开时销毁上游请求（替代已废弃的 req 'aborted'）。
            unbindClientAbort = bindClientAbortToUpstream(ctx.res, upstreamReq, 'OpenAI Chat');

            upstreamReq.end();
        });

        await this.safeRecord(
            ctx,
            startedAt,
            upstreamUrl.toString(),
            redactHeaders(headers),
            anthropicBodyText,
            responseBody,
            upstreamBodyText,
            upstreamResponseBody,
            responseStatus,
            responseHeaders,
            errorMessage
        );
    }

    /**
     * Convert JSON responses with request-scoped downstream identity; preserve native-search source evidence.
     *
     * @param ctx 请求上下文。
     * @param statusCode 上游状态码。
     * @param headers 上游响应头。
     * @param body 上游响应体。
     */
    private handleJsonResponse(
        ctx: UpstreamRequestContext,
        statusCode: number,
        headers: Record<string, string | string[] | undefined>,
        body: string,
        reasoningMode: ModelReasoningMode
    ): string {
        try {
            const parsed = JSON.parse(body) as unknown;
            ctx.outcome?.json(parsed);
            const converted = convertOpenAIChatJsonToAnthropic(parsed, reasoningMode, chatSearchQuery(ctx.parsedBody));
            const anthropicBody = JSON.stringify(converted.body);
            const intercepted = this.taskDeps && !ctx.compactCommandTriggered && !requiresNativeWebSearch(ctx.parsedBody)
                ? interceptAnthropicResponse(anthropicBody, 'application/json', this.toInterceptorDeps())
                : { body: anthropicBody };
            // 在 Anthropic 转换完成后立即抽取 usage 并上报给 Chat UI。
            const usageReporter = getRequestUsageReporter(ctx, this.usageSink);
            usageReporter.observeOpenAIUsage('chat')((parsed as {usage?: unknown} | null)?.usage);
            const finalBody = usageReporter.forwardJson(intercepted.body);
            ctx.res.statusCode = statusCode;
            this.copyResponseHeaders(ctx.res, headers, 'application/json; charset=utf-8');
            ctx.res.end(finalBody);
            return finalBody;
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            ctx.outcome?.fail('upstream_inline_error', err instanceof NativeWebSearchError ? err.code : err instanceof ChatInlineError ? 'inline_error' : 'invalid_json');
            getRequestUsageReporter(ctx, this.usageSink).end('error');
            const error = buildAnthropicErrorFromUpstream(502, message);
            this.writeJsonError(ctx.res, 502, error);
            return JSON.stringify(error);
        }
    }

    /**
     * Convert SSE and bind request-scoped message identity before delivery; search remains workflow-isolated.
     *
     * @param ctx 请求上下文。
     * @param upstreamRes 上游响应。
     * @param upstreamBodyText 上游请求体文本，仅用于签名保持与调试上下文。
     * @param captureBody 捕获转换后响应体的回调。
     * @param resolve 完成回调。
     * @param reasoningMode 模型级思考策略，透传给转换器决定是否合成 thinking block。
     */
    private handleStreamResponse(
        ctx: UpstreamRequestContext,
        upstreamRes: http.IncomingMessage,
        upstreamBodyText: string,
        captureBody: (body: string) => void,
        resolve: () => void,
        reasoningMode: ModelReasoningMode
    ): void {
        void upstreamBodyText;
        ctx.res.statusCode = upstreamRes.statusCode ?? 200;
        this.copyResponseHeaders(ctx.res, upstreamRes.headers, 'text/event-stream; charset=utf-8');
        const usageReporter = getRequestUsageReporter(ctx, this.usageSink);
        const converter = new OpenAIChatToAnthropicStreamConverter(reasoningMode, chatSearchQuery(ctx.parsedBody), usageReporter.observeOpenAIUsage('chat'));
        const interceptor = this.taskDeps && !ctx.compactCommandTriggered && !requiresNativeWebSearch(ctx.parsedBody) ? new LlsTaskStreamingInterceptor(this.toInterceptorDeps()) : undefined;
        const chunks: string[] = [];
        const decoder = new StringDecoder('utf8');
        let decoderEnded = false;
        /** 刷新跨分片 UTF-8 字节后结束转换，所有终止路径共用一次解码收尾。 */
        const finishConversion = (): string => {
            if (decoderEnded) return converter.end();
            decoderEnded = true;
            const tail = decoder.end();
            if (tail) ctx.outcome?.feed(tail);
            return converter.feed(tail) + converter.end();
        };
        /** End a protocol failure without running the interceptor's success scheduling. */
        const finishProtocolError = (converted: string, code: ChatStreamFailure): void => {
            decoderEnded = true;
            ctx.outcome?.fail(code === 'inline_error' ? 'upstream_inline_error' : 'upstream_stream', code);
            const out = usageReporter.forwardStream(interceptor ? interceptor.feed(converted) : converted) + usageReporter.finishStream();
            chunks.push(out);
            usageReporter.end('error');
            if (!ctx.res.destroyed && !ctx.res.writableEnded) ctx.res.end(out);
            captureBody(chunks.join(''));
            resolve();
            upstreamRes.destroy();
        };
        upstreamRes.setTimeout(UPSTREAM_STREAM_IDLE_TIMEOUT_MS, () => {
            if (decoderEnded) return;
            const seconds = Math.round(UPSTREAM_STREAM_IDLE_TIMEOUT_MS / 1000);
            const message = sanitizeErrorMessage(`上游流式响应空闲超时（${seconds}s）`);
            ctx.outcome?.fail('upstream_stream', 'stream_idle_timeout');
            ctx.onUpstreamTimeout?.('stream_idle');
            finishConversion(); // Collect terminal diagnostics, but never forward a success tail on failure.
            const out = usageReporter.forwardStream(formatAnthropicSseError('timeout', message)) + usageReporter.finishStream();
            chunks.push(out);
            if (!ctx.res.destroyed && !ctx.res.writableEnded) {
                ctx.res.write(out);
                ctx.res.end();
            }
            captureBody(chunks.join(''));
            usageReporter.end('timeout');
            upstreamRes.destroy(new Error(message));
            resolve();
        });
        upstreamRes.on('data', (chunk: Buffer | string) => {
            if (decoderEnded) return;
            const text = decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf-8'));
            ctx.outcome?.feed(text);
            const converted = converter.feed(text);
            const failure = converter.getFailure();
            if (failure) { finishProtocolError(converted, failure); return; }
            if (!converted) return;
            const out = usageReporter.forwardStream(interceptor ? interceptor.feed(converted) : converted);
            chunks.push(out);
            if (!ctx.res.destroyed && !ctx.res.writableEnded) ctx.res.write(out);
        });
        upstreamRes.on('end', () => {
            if (decoderEnded) return;
            const tail = finishConversion();
            const failure = converter.getFailure();
            if (failure) { finishProtocolError(tail, failure); return; }
            const out = usageReporter.forwardStream(interceptor ? interceptor.feed(tail) + interceptor.end() : tail) + usageReporter.finishStream();
            chunks.push(out);
            if (out && !ctx.res.destroyed && !ctx.res.writableEnded) {
                ctx.res.write(out);
            }
            if (converter.getSearchFailure()) ctx.outcome?.fail('upstream_inline_error', 'unsupported_web_search');
            usageReporter.end();
            if (!ctx.res.writableEnded) ctx.res.end();
            captureBody(chunks.join(''));
            resolve();
        });
        upstreamRes.on('error', (err) => {
            if (decoderEnded) return;
            ctx.outcome?.fail('upstream_stream', (err as NodeJS.ErrnoException).code, false, err.message);
            const message = sanitizeErrorMessage(`上游响应流中断：${err.message}`);
            finishConversion(); // Collect terminal diagnostics, but never forward a success tail on failure.
            const out = usageReporter.forwardStream(formatAnthropicSseError('api_error', message)) + usageReporter.finishStream();
            chunks.push(out);
            if (!ctx.res.destroyed && !ctx.res.writableEnded) {
                ctx.res.write(out);
                ctx.res.end();
            }
            captureBody(chunks.join(''));
            usageReporter.end('error');
            resolve();
        });
    }

    /**
     * 将 Anthropic 请求中的 model 改写为纯 modelId。
     *
     * @param rawBody 原始请求体。
     * @param parsedBody 已解析请求体。
     * @param modelId 目标 modelId。
     * @returns 改写后的 Anthropic 请求体文本。
     */
    private rewriteAnthropicModel(rawBody: string, parsedBody: unknown, modelId: string): string {
        if (parsedBody && typeof parsedBody === 'object') {
            return JSON.stringify({ ...(parsedBody as Record<string, unknown>), model: modelId });
        }
        return rawBody;
    }

    /**
     * 解析 JSON 文本。
     *
     * @param text JSON 文本。
     * @returns 解析后的值。
     */
    private parseJson(text: string): unknown {
        return JSON.parse(text) as unknown;
    }

    /**
     * 判断 content-type 是否为 SSE。
     *
     * @param value content-type header。
     * @returns 是否为 text/event-stream。
     */
    private isEventStream(value: string | string[] | undefined): boolean {
        const text = Array.isArray(value) ? value.join(';') : value ?? '';
        return text.toLowerCase().includes('text/event-stream');
    }

    /**
     * 复制响应头并强制设置 content-type。
     *
     * @param res 下游响应。
     * @param headers 上游响应头。
     * @param contentType 下游 content-type。
     */
    private copyResponseHeaders(res: http.ServerResponse, headers: Record<string, string | string[] | undefined>, contentType: string): void {
        for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === 'content-length' || key.toLowerCase() === 'content-encoding') continue;
            const value = headers[key];
            if (value === undefined) continue;
            try {
                res.setHeader(key, value);
            } catch {
                // 非法响应头忽略。
            }
        }
        res.setHeader('content-type', contentType);
    }

    /**
     * 写入 JSON 错误响应。
     *
     * @param res 下游响应。
     * @param status HTTP 状态码。
     * @param body Anthropic 错误体。
     */
    private writeJsonError(res: http.ServerResponse, status: number, body: { type: 'error'; error: { type: string; message: string } }): void {
        if (res.headersSent) {
            if (!res.writableEnded) res.end();
            return;
        }
        res.statusCode = status;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify(body));
    }

    /**
     * 根据响应是否已按流式启动写入错误。
     *
     * @param res 下游响应。
     * @param stream 是否为 SSE。
     * @param type Anthropic 错误类型。
     * @param message 错误消息。
     */
    private writeStreamOrJsonError(res: http.ServerResponse, stream: boolean, type: string, message: string): void {
        if (stream && res.headersSent && !res.writableEnded) {
            res.write(formatAnthropicSseError(type, message));
            res.end();
            return;
        }
        this.writeJsonError(res, 502, { type: 'error', error: { type, message: sanitizeErrorMessage(message) } });
    }

    /**
     * 把请求注入依赖转换为响应拦截器依赖。
     *
     * @returns 响应拦截器依赖。
     */
    private toInterceptorDeps(): LlsTaskInterceptorDeps {
        if (!this.taskDeps) throw new Error('任务流依赖不存在');
        return {
            service: this.taskDeps.llsTaskService,
            autoContinueScheduler: this.taskDeps.autoContinueScheduler,
            onFileTool: this.fileOpenObserver
        };
    }

    /**
     * 写入当前请求最终 Anthropic body，捕获并吞掉所有异常。
     *
     * @param bodyText 已注入工具、协议转换前的 Anthropic 请求体文本。
     */
    private async safeRecordRequestBody(bodyText: string): Promise<void> {
        if (!this.recorder) return;
        try {
            await this.recorder.recordRequestBody(bodyText);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            Logger.warn(`请求 body 写入失败：${message}`);
        }
    }

    /**
     * 安全记录调试快照。
     *
     * @param ctx 请求上下文。
     * @param startedAt 开始时间。
     * @param upstreamUrl 上游 URL。
     * @param requestHeaders 已脱敏请求头。
     * @param requestBody Anthropic 请求体。
     * @param responseBody Anthropic 响应体或原始错误体。
     * @param responseStatus 响应状态。
     * @param responseHeaders 响应头。
     * @param error 错误消息。
     */
    private async safeRecord(
        ctx: UpstreamRequestContext,
        startedAt: number,
        upstreamUrl: string,
        requestHeaders: Record<string, string>,
        requestBody: string,
        responseBody: string,
        upstreamRequestBody: string | undefined,
        upstreamResponseBody: string | undefined,
        responseStatus: number | undefined,
        responseHeaders: Record<string, string | string[] | undefined>,
        error?: string
    ): Promise<void> {
        if (!this.recorder) return;
        const entry = {
            requestId: ctx.usageContext?.requestId, sessionId: ctx.usageContext?.sessionId,
            providerId: ctx.provider.id,
            modelId: ctx.modelId,
            upstreamUrl,
            method: 'POST',
            requestHeaders,
            requestBody,
            upstreamRequestBody,
            responseStatus,
            responseHeaders,
            responseBody,
            upstreamResponseBody,
            startedAt,
            endedAt: Date.now(),
            error
        };
        await this.recorder.recordChatSnapshot(entry);
    }

    /**
     * 写入 OpenAI Chat 转换前后的审计快照。
     *
     * @param stage 快照阶段。
     * @param ctx 请求上下文。
     * @param startedAt 请求开始时间。
     * @param upstreamUrl 上游 URL。
     * @param requestHeaders 脱敏请求头。
     * @param requestBody Anthropic 请��体。
     * @param responseBody 转换后的 Anthropic 响应。
     * @param upstreamRequestBody OpenAI Chat 请求体。
     * @param upstreamRequestHeaders OpenAI Chat 请求头。
     * @param upstreamResponseBody OpenAI Chat 原始响应。
     * @param responseStatus 上游状态码。
     * @param responseHeaders 上游响应头。
     * @param error 错误信息。
     */
    private async safeRecordSnapshot(
        stage: 'request' | 'response', ctx: UpstreamRequestContext, startedAt: number, upstreamUrl: string,
        requestHeaders: Record<string, string>, requestBody: string, responseBody: string,
        upstreamRequestBody: string | undefined, upstreamRequestHeaders: Record<string, string> | undefined,
        upstreamResponseBody: string | undefined, responseStatus: number | undefined,
        responseHeaders: Record<string, string | string[] | undefined>, error?: string
    ): Promise<void> {
        void stage;
        void upstreamRequestHeaders;
        if (!this.recorder) return;
        await this.recorder.recordChatSnapshot({ requestId: ctx.usageContext?.requestId, sessionId: ctx.usageContext?.sessionId, providerId: ctx.provider.id, modelId: ctx.modelId, upstreamUrl, method: 'POST', requestHeaders, requestBody, responseBody, upstreamRequestBody, upstreamResponseBody, responseStatus, responseHeaders, startedAt, endedAt: Date.now(), error });
    }

    /**
     * 保留旧调用签名但不再写入转换后的 OpenAI Chat 请求独立快照。
     *
     * 现在不再落盘完整 OpenAI Chat request body，避免产生额外调试文件。
     *
     * @param ctx 请求上下文。
     * @param startedAt 开始时间。
     * @param upstreamUrl 上游 URL。
     * @param anthropicBodyText 注入和改写后的 Anthropic 请求体。
     * @param upstreamBodyText 转换后提交给 OpenAI Chat 的请求体。
     * @param upstreamRequestHeaders 转换后提交给 OpenAI Chat 的请求头。
     */
    private async safeRecordOpenAIChatRequest(
        ctx: UpstreamRequestContext,
        startedAt: number,
        upstreamUrl: string,
        anthropicBodyText: string,
        upstreamBodyText: string,
        upstreamRequestHeaders: Record<string, string>
    ): Promise<void> {
        void ctx;
        void startedAt;
        void upstreamUrl;
        void anthropicBodyText;
        void upstreamBodyText;
        void upstreamRequestHeaders;
    }
}
