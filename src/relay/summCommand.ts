/** Claude CLI 原生压缩请求的 command-name 标记。 */
export const CLAUDE_COMPACT_COMMAND_MARKER = '<command-name>/compact</command-name>';

/** 从 Anthropic 请求体 metadata 中提取 CLI session_id。 */
export function extractAnthropicSessionId(parsedBody: unknown): string {
    if (!parsedBody || typeof parsedBody !== 'object') return '';
    const metadata = (parsedBody as { metadata?: unknown }).metadata;
    if (!metadata || typeof metadata !== 'object') return '';
    const meta = metadata as Record<string, unknown>;
    if (typeof meta.session_id === 'string' && meta.session_id) return meta.session_id;
    if (typeof meta.user_id === 'string' && meta.user_id) {
        const raw = meta.user_id.trim();
        if (raw.startsWith('{')) {
            try {
                const parsed = JSON.parse(raw) as { session_id?: unknown };
                if (typeof parsed.session_id === 'string' && parsed.session_id) return parsed.session_id;
            } catch {
                return raw;
            }
        }
        return raw;
    }
    return '';
}

/** 判断 Anthropic 请求最后一条 user 消息是否为 Claude CLI 原生压缩指令。 */
export function isClaudeCompactCommandRequest(parsedBody: unknown): boolean {
    // CLI 会将历史摘要、旧命令回显和新输入合并到同一条 user 消息中。
    // 历史摘要可能逐字引用整套压缩指令；两条识别路径都只能看本轮末块。
    const lastBlock = readLastUserMessageLastTextBlock(parsedBody).trim();
    if (lastBlock.startsWith('This session is being continued from a previous conversation')) return false;
    return lastBlock === '/compact' || containsCompactCommandMarker(lastBlock) || isClaudeCompactSummaryPrompt(lastBlock);
}

/** 容错匹配 /compact 指令标记：兼容有无前导斜杠、大小写差异等形态。 */
function containsCompactCommandMarker(text: string): boolean {
    if (text.includes(CLAUDE_COMPACT_COMMAND_MARKER)) return true;
    return /<command-name>\s*\/?compact\s*<\/command-name>/i.test(text);
}

/**
 * 定位 Anthropic 请求中「最后一条 user 消息」。
 *
 * 从数组末尾向前扫描，跳过尾部的 `system` 消息：Claude CLI 2.1.260+ 启用
 * `mid-conversation-system` beta 后，会在每条 user 消息之后追加一条
 * `role: "system"` 的 system-reminder，压缩摘要请求也不例外。若仍只看
 * `messages[-1]`，会因其 role 为 system 而把压缩请求当成普通请求，导致
 * 压缩专用模型路由失效。遇到 assistant 消息即停止（说明末尾没有 user 输入）。
 *
 * @param parsedBody Anthropic 请求体。
 * @returns 最后一条 user 消息的 content；不存在时返回 undefined。
 */
function findLastUserMessageContent(parsedBody: unknown): unknown {
    if (!parsedBody || typeof parsedBody !== 'object') return undefined;
    const messages = (parsedBody as { messages?: unknown }).messages;
    if (!Array.isArray(messages) || messages.length === 0) return undefined;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        const item = messages[i];
        if (!item || typeof item !== 'object') return undefined;
        const record = item as { role?: unknown; content?: unknown };
        if (record.role === 'user') return record.content;
        if (record.role !== 'system') return undefined;
    }
    return undefined;
}

/**
 * 读取当前输入末尾的非空文本，忽略空白块，但不可越过工具结果或图片去匹配历史指令。
 * 「最后一条 user 消息」的定位见 {@link findLastUserMessageContent}，兼容尾部 system 消息。
 */
function readLastUserMessageLastTextBlock(parsedBody: unknown): string {
    const content = findLastUserMessageContent(parsedBody);
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    for (let i = content.length - 1; i >= 0; i -= 1) {
        const block = content[i];
        if (!block || typeof block !== 'object') return '';
        const rec = block as { type?: unknown; text?: unknown };
        if ((rec.type !== 'text' && rec.type !== undefined) || typeof rec.text !== 'string') return '';
        if (rec.text.trim()) return rec.text;
    }
    return '';
}

/** 原生摘要请求以固定指令开头，正文中引用相同片段不代表正在请求压缩。 */
function isClaudeCompactSummaryPrompt(text: string): boolean {
    return text.startsWith('CRITICAL: Respond with TEXT ONLY')
        && text.includes('Your task is to create a detailed summary of the conversation so far')
        && text.includes('Do NOT call any tools');
}
