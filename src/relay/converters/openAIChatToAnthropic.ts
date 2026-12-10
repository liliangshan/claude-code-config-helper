/**
 * @file OpenAI Chat Completions JSON/SSE 到 Anthropic 的转换，包含原生搜索来源及正文证据区分。
 *
 * 本模块处理 JSON 与增量 SSE；只有结构化引用才映射搜索记录，正文链接保持原有证据级别。
 */

import type { ModelReasoningMode } from '../../types';
import { SseStreamPrefix } from '../sseStreamPrefix';
import type { ConversionWarning } from './anthropicToOpenAIChat';
import { anthropicCacheFields, normalizeOpenAIUsage } from './openAIUsage';
import { ChatWebSearchResult, type ChatSearchBlock } from './chatWebSearch';
import { NativeWebSearchError } from './nativeWebSearch';
import { formatAnthropicSseError } from './openAIErrorToAnthropic';

/** Fixed stream failure codes shared with the Chat proxy; never include upstream data. */
export type ChatStreamFailure = 'inline_error' | 'missing_terminal_event' | 'invalid_sse_json';

/** Anthropic content block。 */
type AnthropicContentBlock =
    | { type: 'text'; text: string }
    | { type: 'thinking'; thinking: string }
    | { type: 'tool_use'; id: string; name: string; input: unknown }
    | ChatSearchBlock;

/** Anthropic Messages 非流式响应体。 */
export interface AnthropicMessageResponse {
    /** Anthropic message id。 */
    id: string;
    /** 固定 message 类型。 */
    type: 'message';
    /** 固定 assistant 角色。 */
    role: 'assistant';
    /** 上游模型 ID。 */
    model: string;
    /** Anthropic content blocks。 */
    content: AnthropicContentBlock[];
    /** Anthropic stop_reason。 */
    stop_reason: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | null;
    /** 命中的 stop sequence。 */
    stop_sequence: string | null;
    /** Anthropic usage。 */
    usage: {
        /** 输入 token 数。 */
        input_tokens: number;
        /** 输出 token 数。 */
        output_tokens: number;
        /** 命中缓存的输入 token 数；上游未返回该字段时不下发。 */
        cache_read_input_tokens?: number;
        /** 已包含在 OpenAI 总输入中的缓存写入，由扩充明细还原；缺失时不推测。 */
        cache_creation_input_tokens?: number;
    };
}

/** OpenAI Chat JSON → Anthropic JSON 转换结果。 */
export interface OpenAIChatToAnthropicJsonResult {
    /** 转换后的 Anthropic Messages 响应。 */
    body: AnthropicMessageResponse;
    /** 转换 warning。 */
    warnings: ConversionWarning[];
}

/** 单个 OpenAI tool_call 在流式过程中的累积状态。 */
interface ToolCallStreamState {
    /** OpenAI tool_calls[].index。 */
    openAiIndex: number;
    /** 对应 Anthropic content_block 的 index，未发 start 时为 undefined。 */
    anthropicBlockIndex?: number;
    /** OpenAI tool_call.id，可能跨 chunk 才到齐。 */
    id?: string;
    /** OpenAI tool_call.function.name，可能跨 chunk 才到齐。 */
    name?: string;
    /** 累积的 function.arguments JSON 字符串。 */
    argumentsJson: string;
    /** 已经向客户端发送过的 argumentsJson 长度。 */
    emittedArgumentsLength: number;
    /** 是否已发出 content_block_start。 */
    started: boolean;
    /** 是否已发出 content_block_stop。 */
    closed: boolean;
}

/** Chat Completions SSE → Anthropic SSE 的整体转换状态。 */
interface OpenAIChatToAnthropicState {
    /** Anthropic message id。 */
    messageId: string;
    /** 上游模型 ID。 */
    model: string;
    /** 是否已发 message_start。 */
    messageStartEmitted: boolean;
    /** 当前文本 content block index。 */
    currentTextIndex?: number;
    /** 文本 block 是否打开。 */
    textBlockOpen: boolean;
    /** 当前 thinking content block index。 */
    currentThinkingIndex?: number;
    /** thinking block 是否打开。 */
    thinkingBlockOpen: boolean;
    /** OpenAI tool_calls[].index -> ToolCallStreamState。 */
    toolCalls: Map<number, ToolCallStreamState>;
    /** 下一个可用 Anthropic content block index。 */
    nextBlockIndex: number;
    /** 输入 token 数（已扣除缓存读写）。 */
    promptTokens: number;
    /** 命中缓存的输入 token 数；上游未返回时为 undefined。 */
    cacheReadTokens?: number;
    /** 网关扩充明细中的缓存写入；与读取独立保存。 */
    cacheWriteTokens?: number;
    /** 输出 token 数。 */
    completionTokens: number;
    /** OpenAI finish_reason。 */
    finishReason?: string;
    /** 是否已完成流。 */
    finished: boolean;
}

/**
 * OpenAI Chat SSE 到 Anthropic SSE 的增量转换器。
 *
 * 调用方可把任意上游 chunk 传入 {@link feed}，本转换器会缓存不完整行，
 * 并返回可立即写给 Claude Code 的 Anthropic SSE 文本。
 */
export class OpenAIChatToAnthropicStreamConverter {
    /** 尚未形成完整 SSE event 的输入缓冲。 */
    private buffer = '';
    /** BOM normalization belongs to the response, not to individual events or decoder chunks. */
    private readonly streamPrefix = new SseStreamPrefix();

    /** 当前流转换状态。 */
    private readonly state: OpenAIChatToAnthropicState = {
        messageId: 'msg_openai_chat_stream',
        model: '',
        messageStartEmitted: false,
        textBlockOpen: false,
        thinkingBlockOpen: false,
        toolCalls: new Map<number, ToolCallStreamState>(),
        nextBlockIndex: 0,
        promptTokens: 0,
        completionTokens: 0,
        finished: false
    };

    /** Native-search collection is opt-in and never changes ordinary function-tool handling. */
    private readonly search?: ChatWebSearchResult;
    private searchFailure?: string;
    /** Remember a malformed data frame until EOF; comments and empty transport chunks are not data. */
    private sawInvalidJson = false;
    private failure?: ChatStreamFailure;

    /** Return a fixed protocol failure code so an HTTP 200 cannot trigger successful completion or scheduling. */
    public getFailure(): ChatStreamFailure | undefined { return this.failure; }

    /**
     * Construct an incremental converter with optional gateway-native search evidence collection.
     * @param reasoningMode Only passthrough exposes the provider's visible reasoning text.
     * @param searchQuery Explicit CLI search query; undefined keeps ordinary chat byte-compatible.
     * @param onUsage Receive original usage for local metering before CLI compatibility defaults are applied.
     */
    constructor(private readonly reasoningMode: ModelReasoningMode = 'off', searchQuery?: string, private readonly onUsage?: (usage: unknown) => void) {
        if (searchQuery !== undefined) this.search = new ChatWebSearchResult(searchQuery);
    }

    /** Expose search failure evidence to the proxy without exposing request content. */
    public getSearchFailure(): string | undefined { return this.searchFailure; }

    /** 转换 warning。 */
    private readonly warnings: ConversionWarning[] = [];

    /**
     * 输入一段 OpenAI SSE 文本，仅去除整条流开头的一个 BOM，保留正文字符。
     *
     * @param chunk 上游 SSE chunk。
     * @returns 可写给客户端的 Anthropic SSE 文本。
     */
    public feed(chunk: string): string {
        if (this.state.finished) return '';
        this.buffer += this.streamPrefix.feed(chunk);
        const events = this.drainCompleteEvents();
        return events.map((eventText) => this.handleOpenAIEvent(eventText)).join('');
    }

    /**
     * 结束输入流，按原文解析尾事件（不 trim 字段名前缀），并在必要时合成结束事件。
     *
     * @returns 剩余应输出的 Anthropic SSE 文本。
     */
    public end(): string {
        if (this.state.finished) return '';
        const tail = this.buffer;
        this.buffer = '';
        const out = tail ? this.handleOpenAIEvent(tail) : '';
        // A discarded data frame alone is not evidence for a successful empty response.
        if (!this.state.finished && this.sawInvalidJson && !this.state.messageStartEmitted) {
            this.failure = 'invalid_sse_json';
            this.state.finished = true;
            return out + formatAnthropicSseError('api_error', 'Upstream Chat stream ended without a valid JSON data frame.');
        }
        // A usage-only response has no choice to truncate. A started content/tool block requires a terminal.
        if (!this.state.finished && (this.state.nextBlockIndex > 0 || this.state.toolCalls.size > 0) && !this.state.finishReason && !this.search) {
            this.failure = 'missing_terminal_event';
            this.state.finished = true;
            return out + formatAnthropicSseError('api_error', 'Upstream Chat stream ended without a finish reason or [DONE].');
        }
        return out + this.finishIfNeeded();
    }

    /**
     * 获取转换过程中的 warning 列表。
     *
     * @returns warning 副本。
     */
    public getWarnings(): ConversionWarning[] {
        return [...this.warnings];
    }

    /**
     * 从缓冲区取出完整 SSE event 文本，兼容 LF、CRLF 和任意分片。
     *
     * @returns 完整 event 文本列表。
     */
    private drainCompleteEvents(): string[] {
        const events: string[] = [];
        while (true) {
            const marker = /\r?\n\r?\n/.exec(this.buffer);
            if (!marker) break;
            events.push(this.buffer.slice(0, marker.index));
            this.buffer = this.buffer.slice(marker.index + marker[0].length);
        }
        return events;
    }

    /**
     * 处理单个 OpenAI SSE event。
     *
     * @param eventText SSE event 原始文本。
     * @returns Anthropic SSE 文本。
     */
    private handleOpenAIEvent(eventText: string): string {
        if (this.state.finished) return '';
        const dataLines = eventText.split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim());
        if (dataLines.length === 0) return '';
        const data = dataLines.join('\n');
        if (data === '[DONE]') return this.finishIfNeeded();
        let parsed: unknown;
        try {
            parsed = JSON.parse(data) as unknown;
        } catch {
            if (!this.sawInvalidJson) {
                this.sawInvalidJson = true;
                this.warnings.push({ path: 'sse.data', code: 'invalid_sse_json', message: 'OpenAI SSE data 不是合法 JSON。' });
            }
            return '';
        }
        return this.handleChunk(parsed);
    }

    /**
     * 处理 Chat chunk；收集可选搜索引用，首片/末片 usage 保留原有读写拆分。
     *
     * @param chunk OpenAI Chat chunk。
     * @returns Anthropic SSE 文本。
     */
    private handleChunk(chunk: unknown): string {
        if (!isRecord(chunk)) return '';
        if (chunk.error != null || chunk.type === 'error') {
            this.failure = 'inline_error';
            this.state.finished = true;
            return formatAnthropicSseError('api_error', CHAT_INLINE_ERROR);
        }
        this.readUsage(chunk);
        this.search?.collect(chunk);
        let out = this.ensureMessageStart(chunk);
        const choice = Array.isArray(chunk.choices) && isRecord(chunk.choices[0]) ? chunk.choices[0] : undefined;
        if (!choice) return out;
        const delta = isRecord(choice.delta) ? choice.delta : {};
        this.search?.collect(delta);
        // passthrough 时读回上游 reasoning。分支必须在 content 之前：真实报文里
        // reasoning 分片先于正文到达且不与正文交错。length > 0 是硬要求——
        // 上游正文阶段的每个 chunk 也带 "reasoning_content":""，用 !== undefined
        // 会反复开出空 thinking block。
        if (this.reasoningMode === 'passthrough' && typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
            out += this.emitThinkingDelta(delta.reasoning_content);
        }
        if (typeof delta.content === 'string' && delta.content.length > 0) {
            out += this.emitTextDelta(delta.content);
        }
        if (Array.isArray(delta.tool_calls)) {
            if (this.search) this.search.rejectToolCall();
            else out += this.handleToolCallDeltas(delta.tool_calls);
        }
        if (typeof choice.finish_reason === 'string' && choice.finish_reason.trim()) {
            this.state.finishReason = choice.finish_reason;
            // Usage may arrive in a later choice with a null reason. Only [DONE]/end owns message_delta.
            out += this.closeThinkingBlockIfOpen();
            out += this.closeTextBlockIfOpen();
            out += this.closeAllToolBlocks();
        }
        return out;
    }

    /**
     * 确保已输出 Anthropic message_start，使用独立的缓存读写字段。
     *
     * @param chunk OpenAI chunk。
     * @returns 可能产生的 message_start SSE 文本。
     */
    private ensureMessageStart(chunk: Record<string, unknown>): string {
        if (this.state.messageStartEmitted) return '';
        if (typeof chunk.id === 'string') this.state.messageId = `msg_${chunk.id}`;
        if (typeof chunk.model === 'string') this.state.model = chunk.model;
        this.state.messageStartEmitted = true;
        return formatAnthropicSse('message_start', {
            type: 'message_start',
            message: {
                id: this.state.messageId,
                type: 'message',
                role: 'assistant',
                model: this.state.model,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: {
                    input_tokens: this.state.promptTokens,
                    output_tokens: 0,
                    ...anthropicCacheFields(this.state)
                }
            }
        });
    }

    /**
     * 读取 chunk 中的 usage，扣除总输入中已包含的缓存读写，不重复计算。
     *
     * @param chunk OpenAI chunk。
     */
    private readUsage(chunk: Record<string, unknown>): void {
        if (!isRecord(chunk.usage)) return;
        this.onUsage?.(chunk.usage);
        const usage = normalizeOpenAIUsage(chunk.usage, 'chat');
        this.state.promptTokens = usage.inputTokens;
        this.state.cacheReadTokens = usage.cacheReadTokens;
        this.state.cacheWriteTokens = usage.cacheWriteTokens;
        this.state.completionTokens = usage.outputTokens;
    }

    /**
     * 输出文本增量。
     *
     * @param text 文本 delta。
     * @returns Anthropic SSE 文本。
     */
    private emitTextDelta(text: string): string {
        // 正文开始前必须先关闭 thinking block，保证块顺序为 thinking → text。
        let out = this.closeThinkingBlockIfOpen();
        if (!this.state.textBlockOpen) {
            const index = this.state.nextBlockIndex++;
            this.state.currentTextIndex = index;
            this.state.textBlockOpen = true;
            out += formatAnthropicSse('content_block_start', {
                type: 'content_block_start',
                index,
                content_block: { type: 'text', text: '' }
            });
        }
        out += formatAnthropicSse('content_block_delta', {
            type: 'content_block_delta',
            index: this.state.currentTextIndex ?? 0,
            delta: { type: 'text_delta', text }
        });
        return out;
    }

    /**
     * 输出 thinking block 增量，必要时先开启 thinking block。
     *
     * 上游 reasoning 分片先于正文到达且不与正文交错，故 thinking block 天然
     * 占据 index 0，正文与工具块顺次后移，无需重排。
     *
     * 不发 signature_delta：OpenAI 侧不产出 Anthropic 服务端签名，合成的块
     * 仅供展示，不参与多轮回传（回传时会被 anthropicProxy 的签名校验剥离）。
     *
     * @param text 非空 reasoning 文本分片。
     * @returns Anthropic SSE 文本。
     */
    private emitThinkingDelta(text: string): string {
        let out = '';
        if (!this.state.thinkingBlockOpen) {
            const index = this.state.nextBlockIndex++;
            this.state.currentThinkingIndex = index;
            this.state.thinkingBlockOpen = true;
            out += formatAnthropicSse('content_block_start', {
                type: 'content_block_start',
                index,
                content_block: { type: 'thinking', thinking: '' }
            });
        }
        out += formatAnthropicSse('content_block_delta', {
            type: 'content_block_delta',
            index: this.state.currentThinkingIndex ?? 0,
            delta: { type: 'thinking_delta', thinking: text }
        });
        return out;
    }

    /**
     * 关闭当前 thinking 块。
     *
     * @returns Anthropic SSE 文本；未打开时为空串。
     */
    private closeThinkingBlockIfOpen(): string {
        if (!this.state.thinkingBlockOpen || this.state.currentThinkingIndex === undefined) return '';
        const index = this.state.currentThinkingIndex;
        this.state.thinkingBlockOpen = false;
        this.state.currentThinkingIndex = undefined;
        return formatAnthropicSse('content_block_stop', { type: 'content_block_stop', index });
    }

    /**
     * 处理 OpenAI tool_calls 增量。
     *
     * @param deltas OpenAI delta.tool_calls 数组。
     * @returns Anthropic SSE 文本。
     */
    private handleToolCallDeltas(deltas: unknown[]): string {
        let out = '';
        for (const delta of deltas) {
            if (!isRecord(delta) || typeof delta.index !== 'number') continue;
            const state = this.getToolCallState(delta.index);
            if (typeof delta.id === 'string' && delta.id) state.id = delta.id;
            const fn = isRecord(delta.function) ? delta.function : {};
            if (typeof fn.name === 'string' && fn.name) state.name = fn.name;
            const argDelta = readToolArgumentsDelta(fn.arguments);
            state.argumentsJson += argDelta;
            out += this.maybeStartToolBlock(state);
            out += this.emitPendingToolArgumentsDelta(state);
        }
        return out;
    }

    /**
     * 获取或创建指定 OpenAI index 的 tool_call 状态。
     *
     * @param index OpenAI tool_calls[].index。
     * @returns tool_call 状态对象。
     */
    private getToolCallState(index: number): ToolCallStreamState {
        const existing = this.state.toolCalls.get(index);
        if (existing) return existing;
        const created: ToolCallStreamState = {
            openAiIndex: index,
            argumentsJson: '',
            emittedArgumentsLength: 0,
            started: false,
            closed: false
        };
        this.state.toolCalls.set(index, created);
        return created;
    }

    /**
     * 在 id 与 name 齐全后启动 Anthropic tool_use block。
     *
     * @param toolCall tool_call 状态。
     * @returns Anthropic SSE 文本。
     */
    private maybeStartToolBlock(toolCall: ToolCallStreamState): string {
        if (toolCall.started || !toolCall.id || !toolCall.name) return '';
        // thinking → text → tool_use 顺序关闭，保证块 index 单调递增。
        let out = this.closeThinkingBlockIfOpen();
        out += this.closeTextBlockIfOpen();
        const index = this.state.nextBlockIndex++;
        toolCall.anthropicBlockIndex = index;
        toolCall.started = true;
        out += formatAnthropicSse('content_block_start', {
            type: 'content_block_start',
            index,
            content_block: { type: 'tool_use', id: toolCall.id, name: toolCall.name, input: {} }
        });
        out += this.emitPendingToolArgumentsDelta(toolCall);
        return out;
    }

    /**
     * 输出 tool_use 尚未发送的 arguments partial_json delta。
     *
     * @param toolCall tool_call 状态。
     * @returns Anthropic SSE 文本。
     */
    private emitPendingToolArgumentsDelta(toolCall: ToolCallStreamState): string {
        if (!toolCall.started) return '';
        const delta = toolCall.argumentsJson.slice(toolCall.emittedArgumentsLength);
        return this.emitToolArgumentsDelta(toolCall, delta);
    }

    /**
     * 输出 tool_use arguments partial_json delta。
     *
     * @param toolCall tool_call 状态。
     * @param delta 本次要输出的 arguments delta。
     * @returns Anthropic SSE 文本。
     */
    private emitToolArgumentsDelta(toolCall: ToolCallStreamState, delta: string): string {
        const index = toolCall.anthropicBlockIndex;
        if (index === undefined || !delta) return '';
        toolCall.emittedArgumentsLength += delta.length;
        return formatAnthropicSse('content_block_delta', {
            type: 'content_block_delta',
            index,
            delta: { type: 'input_json_delta', partial_json: delta }
        });
    }

    /**
     * 关闭当前文本块。
     *
     * @returns Anthropic SSE 文本。
     */
    private closeTextBlockIfOpen(): string {
        if (!this.state.textBlockOpen || this.state.currentTextIndex === undefined) return '';
        const index = this.state.currentTextIndex;
        this.state.textBlockOpen = false;
        this.state.currentTextIndex = undefined;
        return formatAnthropicSse('content_block_stop', { type: 'content_block_stop', index });
    }

    /**
     * 如尚未完成则关闭所有 block，补齐搜索来源或正文来源声明及真实 usage/终态。
     *
     * @returns Anthropic SSE 文本。
     */
    private finishIfNeeded(): string {
        if (this.state.finished) return '';
        let out = this.ensureMessageStart({});
        out += this.closeThinkingBlockIfOpen();
        out += this.closeTextBlockIfOpen();
        out += this.closeAllToolBlocks();
        if (this.search) {
            try {
                for (const block of this.search.blocks(this.state.messageId, this.state.finishReason === 'stop')) {
                    const index = this.state.nextBlockIndex++;
                    out += formatAnthropicSse('content_block_start', { type: 'content_block_start', index, content_block: block.type === 'text' ? { type: 'text', text: '' } : block });
                    if (block.type === 'text') out += formatAnthropicSse('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } });
                    out += formatAnthropicSse('content_block_stop', { type: 'content_block_stop', index });
                }
            } catch (error) {
                this.searchFailure = error instanceof Error ? error.message : 'Chat native search failed';
                this.state.finished = true;
                return out + formatAnthropicSseError('api_error', this.searchFailure);
            }
        }
        const stopReason = mapFinishReason(
            this.state.finishReason,
            Array.from(this.state.toolCalls.values()),
            this.warnings
        );
        // usage 只在最后一个 chunk 到达，message_start 那份可能是 0，这里补发真值。
        out += formatAnthropicSse('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: stopReason, stop_sequence: null },
            usage: {
                input_tokens: this.state.promptTokens,
                output_tokens: this.state.completionTokens,
                ...anthropicCacheFields(this.state)
            }
        });
        out += formatAnthropicSse('message_stop', { type: 'message_stop' });
        this.state.finished = true;
        return out;
    }

    /**
     * 按 OpenAI index 顺序关闭所有 tool_use blocks。
     *
     * @returns Anthropic SSE 文本。
     */
    private closeAllToolBlocks(): string {
        let out = '';
        const ordered = Array.from(this.state.toolCalls.values()).sort((a, b) => a.openAiIndex - b.openAiIndex);
        for (const toolCall of ordered) {
            out += this.maybeStartToolBlock(toolCall);
            if (!toolCall.started || toolCall.closed || toolCall.anthropicBlockIndex === undefined) {
                if (!toolCall.started) {
                    this.warnings.push({ path: `tool_calls[${toolCall.openAiIndex}]`, code: 'incomplete_stream_tool_call', message: 'tool_call 流结束时仍缺 id 或 name，已跳过。' });
                }
                continue;
            }
            toolCall.closed = true;
            out += formatAnthropicSse('content_block_stop', {
                type: 'content_block_stop',
                index: toolCall.anthropicBlockIndex
            });
        }
        return out;
    }
}

const CHAT_INLINE_ERROR = 'OpenAI Chat returned an inline error.';

/** Identifies an explicit upstream error envelope (distinct from malformed response JSON). */
export class ChatInlineError extends Error {
    /** Do not echo upstream response content in a downstream error. */
    constructor() { super(CHAT_INLINE_ERROR); }
}

function readToolArgumentsDelta(value: unknown): string {
    if (typeof value === 'string') return value;
    if (isRecord(value)) return JSON.stringify(value);
    return '';
}

/**
 * 将 OpenAI Chat Completions 非流式 JSON 转为 Anthropic，缓存读写与 SSE 共用同一归一化规则。
 *
 * @param json OpenAI Chat completion JSON。
 * @param reasoningMode 模型级思考策略；'passthrough' 时把 message.reasoning_content
 *                      合成为 thinking block 置于 content 最前。缺省 'off' 保持既有行为。
 * @param searchQuery Explicit native search query; structured sources and text-only provenance remain distinct.
 * @returns Anthropic 响应体与 warning 列表。
 */
export function convertOpenAIChatJsonToAnthropic(
    json: unknown,
    reasoningMode: ModelReasoningMode = 'off',
    searchQuery?: string
): OpenAIChatToAnthropicJsonResult {
    const source = isRecord(json) ? json : {};
    if (source.error != null || source.type === 'error') {
        if (searchQuery !== undefined) throw new NativeWebSearchError('Chat native web search did not complete successfully. No search result was accepted.');
        throw new ChatInlineError();
    }
    const warnings: ConversionWarning[] = [];
    const choice = Array.isArray(source.choices) && isRecord(source.choices[0]) ? source.choices[0] : {};
    const message = isRecord(choice.message) ? choice.message : {};
    const content: AnthropicContentBlock[] = [];
    // thinking 放在正文之前，与流式路径的块顺序保持一致。
    if (reasoningMode === 'passthrough' && typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) {
        content.push({ type: 'thinking', thinking: message.reasoning_content });
    }
    if (typeof message.content === 'string' && message.content.length > 0) {
        content.push({ type: 'text', text: message.content });
    }
    if (searchQuery === undefined) appendToolCalls(content, message.tool_calls, warnings);
    if (searchQuery !== undefined) {
        const search = new ChatWebSearchResult(searchQuery);
        search.collect(source); search.collect(message);
        if (Array.isArray(message.tool_calls) && message.tool_calls.length) search.rejectToolCall();
        content.push(...search.blocks(typeof source.id === 'string' ? source.id : 'chat_search', choice.finish_reason === 'stop'));
    }
    const stopReason = mapFinishReason(choice.finish_reason, message.tool_calls, warnings);
    if (choice.finish_reason === 'content_filter' && content.length === 0) {
        content.push({ type: 'text', text: '[content filtered by upstream provider]' });
    }
    const usage = normalizeOpenAIUsage(source.usage, 'chat');
    return {
        body: {
            id: `msg_${typeof source.id === 'string' ? source.id : 'openai_chat'}`,
            type: 'message',
            role: 'assistant',
            model: typeof source.model === 'string' ? source.model : '',
            content,
            stop_reason: stopReason,
            stop_sequence: null,
            usage: {
                input_tokens: usage.inputTokens,
                output_tokens: usage.outputTokens,
                ...anthropicCacheFields(usage)
            }
        },
        warnings
    };
}

/**
 * 把 OpenAI tool_calls 追加为 Anthropic tool_use blocks。
 *
 * @param content Anthropic content blocks 输出数组。
 * @param toolCalls OpenAI tool_calls 字段。
 * @param warnings warning 收集器。
 */
function appendToolCalls(
    content: AnthropicContentBlock[],
    toolCalls: unknown,
    warnings: ConversionWarning[]
): void {
    if (!Array.isArray(toolCalls)) return;
    toolCalls.forEach((toolCall, index) => {
        if (!isRecord(toolCall)) return;
        const fn = isRecord(toolCall.function) ? toolCall.function : {};
        const id = typeof toolCall.id === 'string' ? toolCall.id : `toolu_${index}`;
        const name = typeof fn.name === 'string' ? fn.name : '';
        if (!name) {
            warnings.push({ path: `choices[0].message.tool_calls[${index}].function.name`, code: 'missing_tool_name', message: 'OpenAI tool_call 缺少 function.name，已跳过。' });
            return;
        }
        const argPath = `choices[0].message.tool_calls[${index}].function.arguments`;
        content.push({
            type: 'tool_use',
            id,
            name,
            input: normalizeToolInput(name, parseToolArguments(fn.arguments, argPath, warnings), warnings, argPath)
        });
    });
}

/**
 * 解析 OpenAI function.arguments JSON 字符串。
 *
 * @param value arguments 字段。
 * @param path JSON 路径。
 * @param warnings warning 收集器。
 * @returns 解析后的对象，失败时返回空对象。
 */
function parseToolArguments(value: unknown, path: string, warnings: ConversionWarning[]): unknown {
    if (isRecord(value)) return value;
    if (typeof value !== 'string' || !value.trim()) return {};
    try {
        return JSON.parse(value) as unknown;
    } catch (err) {
        warnings.push({
            path,
            code: 'invalid_tool_arguments_json',
            message: `tool_call arguments 不是合法 JSON，已使用空对象：${err instanceof Error ? err.message : String(err)}`
        });
        return {};
    }
}

/**
 * 归一化工具输入。
 *
 * @param name 工具名。
 * @param input 原始输入。
 * @param warnings warning 收集器。
 * @param path 用于 warning 的 JSON 路径。
 * @returns 归一化后的输入。
 */
function normalizeToolInput(
    name: string,
    input: unknown,
    warnings: ConversionWarning[],
    path: string
): unknown {
    if (name === 'Read') {
        if (!isRecord(input)) return input;
        const pages = input.pages;
        if (typeof pages === 'number' && Number.isInteger(pages) && pages >= 1) return { ...input, pages: String(pages) };
        if (typeof pages === 'string' && isValidPages(pages)) return input;
        return { ...input, pages: '1' };
    }
    if (name === 'Write') return normalizeWriteToolInput(input, warnings, path);
    return input;
}

/**
 * Write 工具空参数/缺字段拦截：把无效调用改写为带 __error__ 字段的占位 input，
 * 让下游 Claude CLI 端 Write 工具因 schema 校验失败而返回错误 tool_result，
 * 模型据此重试或改用 Edit 追加。
 *
 * @param input 上游返回的 arguments 解析结果。
 * @param warnings warning 收集器。
 * @param path warning 路径。
 * @returns 修正后的 input。
 */
function normalizeWriteToolInput(input: unknown, warnings: ConversionWarning[], path: string): unknown {
    const record = isRecord(input) ? { ...input } : {};
    const filePath = typeof record.file_path === 'string' ? record.file_path.trim() : '';
    const hasContent = typeof record.content === 'string';
    const reasons: string[] = [];
    if (!filePath) reasons.push('file_path missing or empty');
    if (!hasContent) reasons.push('content missing');
    if (reasons.length === 0) return record;
    warnings.push({
        path,
        code: 'invalid_write_tool_input',
        message: `Write tool call rejected: ${reasons.join('; ')}. Replaced with error placeholder.`
    });
    return {
        file_path: filePath || '__INVALID_WRITE_NO_PATH__',
        content: '',
        __error__: `Empty Write call blocked by relay: ${reasons.join('; ')}. Provide a non-empty file_path AND a non-empty initial content (one short segment), then use Edit to append the rest.`
    };
}

function isValidPages(value: string): boolean {
    const match = /^(\d+)(?:-(\d+))?$/.exec(value);
    if (!match) return false;
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start;
}

/**
 * 映射 OpenAI finish_reason 为 Anthropic stop_reason。
 *
 * @param finishReason OpenAI finish_reason。
 * @param toolCalls OpenAI tool_calls 字段。
 * @param warnings warning 收集器。
 * @returns Anthropic stop_reason。
 */
function mapFinishReason(
    finishReason: unknown,
    toolCalls: unknown,
    warnings: ConversionWarning[]
): AnthropicMessageResponse['stop_reason'] {
    switch (finishReason) {
        case 'stop':
            return 'end_turn';
        case 'length':
            return 'max_tokens';
        case 'tool_calls':
        case 'function_call':
            return 'tool_use';
        case 'content_filter':
            return 'end_turn';
        case null:
        case undefined:
            return Array.isArray(toolCalls) && toolCalls.length > 0 ? 'tool_use' : 'end_turn';
        default:
            warnings.push({ path: 'choices[0].finish_reason', code: 'unknown_finish_reason', message: `未知 finish_reason=${String(finishReason)}，已映射为 end_turn。` });
            return 'end_turn';
    }
}

/**
 * 读取 OpenAI usage 中的缓存命中 token 数。
 *
 * 只认 OpenAI 规范字段 `prompt_tokens_details.cached_tokens`，上游未返回
 * 或非有效数字时返回 undefined，调用方据此决定是否下发
 * `cache_read_input_tokens`。
 *
 * @param usage OpenAI usage 对象。
 * @param detailsKey 存放明细的字段名（Chat 为 `prompt_tokens_details`）。
 * @returns 缓存命中 token 数；不可用时为 undefined。
 */
export function readCachedTokens(usage: unknown, detailsKey: string): number | undefined {
    if (!isRecord(usage)) return undefined;
    const details = usage[detailsKey];
    if (!isRecord(details)) return undefined;
    const cached = details.cached_tokens;
    return typeof cached === 'number' && Number.isFinite(cached) ? cached : undefined;
}

/**
 * 格式化 Anthropic SSE 事件。
 *
 * @param event 事件名。
 * @param payload 事件 JSON payload。
 * @returns Anthropic SSE 文本。
 */
function formatAnthropicSse(event: string, payload: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/**
 * 判断未知值是否为普通对象。
 *
 * @param value 待判断值。
 * @returns 是否为非数组对象。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
