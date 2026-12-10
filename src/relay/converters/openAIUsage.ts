/** @file OpenAI 总输入与缓存读写明细的统一归一化，不推测上游未提供的缓存写入。 */

/** 已拆分的普通输入、缓存读写及输出计数，供 JSON 与 SSE 共用。 */
export interface NormalizedOpenAIUsage {
    /** 不含缓存读写的普通输入。 */
    inputTokens: number;
    /** 输出 token。 */
    outputTokens: number;
    /** 缓存读取，未提供时保持未知。 */
    cacheReadTokens?: number;
    /** 缓存写入，未提供时保持未知。 */
    cacheWriteTokens?: number;
}

/** 只接受安全非负整数，非法计数不得隐式转型或参与费用/命中率计算。 */
function count(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** 将未知协议节点收窄为对象；不递归扫描 attribution 或业务数据。 */
function object(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : {};
}

/** Cumulative fields observed in this request's upstream usage objects (not synthesized CLI usage). */
export interface OpenAIUsageCounts { total?: number; output?: number; read?: number; write?: number }

/** Merge the last valid value per field; an output-only SSE frame must not erase a previous input count. */
export function collectOpenAIUsage(usage: unknown, protocol: 'chat' | 'responses', counts: OpenAIUsageCounts): void {
    const source = object(usage);
    const details = object(source[protocol === 'chat' ? 'prompt_tokens_details' : 'input_tokens_details']);
    const total = count(source[protocol === 'chat' ? 'prompt_tokens' : 'input_tokens']);
    const output = count(source[protocol === 'chat' ? 'completion_tokens' : 'output_tokens']);
    const read = count(details.cached_tokens);
    const write = [source.cache_write_tokens, source.cache_creation_input_tokens,
        source.cache_creation_tokens, details.cache_write_tokens].map(count).find(value => value !== undefined);
    if (total !== undefined) counts.total = total;
    if (output !== undefined) counts.output = output;
    if (read !== undefined) counts.read = read;
    if (write !== undefined) counts.write = write;
}

/** Split only a known input total. Without it the ordinary component is unknown, even when cache usage is reported. */
export function splitOpenAIUsage({total, output, read, write}: OpenAIUsageCounts): Partial<NormalizedOpenAIUsage> {
    const cacheReadTokens = read === undefined || total === undefined ? read : Math.min(read, total);
    const remaining = total === undefined ? undefined : total - (cacheReadTokens ?? 0);
    const cacheWriteTokens = write === undefined || remaining === undefined ? write : Math.min(write, remaining);
    return {inputTokens: remaining === undefined ? undefined : remaining - (cacheWriteTokens ?? 0),
        outputTokens: output, cacheReadTokens, cacheWriteTokens};
}

/** Produce the legacy numeric Anthropic wire fields for CLI compatibility; local metering uses evidence before defaults. */
export function normalizeOpenAIUsage(usage: unknown, protocol: 'chat' | 'responses'): NormalizedOpenAIUsage {
    const counts: OpenAIUsageCounts = {};
    collectOpenAIUsage(usage, protocol, counts);
    const split = splitOpenAIUsage({...counts, total:counts.total ?? 0});
    return {...split, inputTokens:split.inputTokens!, outputTokens:split.outputTokens ?? 0};
}

/**
 * 输出 Anthropic 缓存字段；仅缺写入明细的旧读缓存响应沿用 write=0 的兼容展示。
 * 只有写入没有读取时仍保留写入，完全缺少缓存证据时不伪造字段。
 * @param usage 已归一化的缓存明细。
 * @returns 可直接展开进 Anthropic usage 的缓存读写字段。
 */
export function anthropicCacheFields(usage: Pick<NormalizedOpenAIUsage, 'cacheReadTokens' | 'cacheWriteTokens'>): {
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
} {
    const result: { cache_read_input_tokens?: number; cache_creation_input_tokens?: number } = {};
    if (usage.cacheReadTokens !== undefined) result.cache_read_input_tokens = usage.cacheReadTokens;
    if (usage.cacheWriteTokens !== undefined) result.cache_creation_input_tokens = usage.cacheWriteTokens;
    else if (usage.cacheReadTokens !== undefined) result.cache_creation_input_tokens = 0;
    return result;
}
