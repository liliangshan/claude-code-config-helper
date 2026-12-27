/** @file 并行聊天大消息的磁盘编码。只拆存储块，不拆气泡，也不改变工具归属。 */
import { constants } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { ChatMessage, ChatSegment } from '../chat/protocol';

/** 文件路径只由摘要派生，禁止从历史中取路径。 */
export interface Body { sha256: string; bytes: number }
/** 单个超大 JSON 元素可跨文件；未写完的部分不能独立解析。 */
interface Part extends Body { more?: true }
/** 首组第一个元素是空 segments 的原消息头，其余元素依次为片段。 */
export interface ChunkedBody extends Body { chunks: Part[]; tail?: string }
/** 规划时冻结内容；后续增量保存只提交新增或变化的块。 */
export interface ChunkPlan { ref: ChunkedBody; writes: Map<string, Buffer> }
const BLOCK = 512 * 1024;
const MAX_PARTS = 4096;

/** 同时绑定块顺序、续块边界和可变尾部，不能把其他消息的合法块拼入本条。 */
function fingerprint(chunks: Part[], tail?: string): string {
    return createHash('sha256').update(JSON.stringify([chunks, tail])).digest('hex');
}

/** 在打开文件或分配空间之前验证引用。保留宿主单字符串的安全边界，不能靠重复引用无限扩容。 */
export function checkedChunks(body: ChunkedBody): ChunkedBody {
    const { chunks, tail } = body;
    if (!Array.isArray(chunks) || !chunks.length || chunks.length > MAX_PARTS ||
        (tail !== undefined && (typeof tail !== 'string' || !tail || Buffer.byteLength(tail) > BLOCK))) {
        throw Error('Invalid history chunks');
    }
    let bytes = tail ? Buffer.byteLength(tail) : 0;
    for (const part of chunks) {
        if (!part || typeof part.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(part.sha256) ||
            !Number.isSafeInteger(part.bytes) || part.bytes <= 0 || part.bytes > BLOCK ||
            (part.more !== undefined && (part.more !== true || part.bytes !== BLOCK)) ||
            Object.keys(part).some(key => key !== 'sha256' && key !== 'bytes' && key !== 'more')) {
            throw Error('Invalid history chunk');
        }
        bytes += part.bytes;
    }
    if (chunks[chunks.length - 1].more || bytes !== body.bytes || bytes > constants.MAX_STRING_LENGTH ||
        fingerprint(chunks, tail) !== body.sha256) throw Error('Invalid history chunk index');
    return {sha256: body.sha256, bytes, chunks, tail};
}

/** 仅替换能精确还原的复制文本，非标准内容原样保存；不修改 CLI 和界面共用的对象。 */
function pack(segment: ChatSegment): string {
    const tool = segment.tool;
    if (segment.kind === 'tool' && typeof tool?.resultText === 'string' && typeof segment.sourceText === 'string') {
        if (segment.sourceText === tool.resultText) return JSON.stringify({...segment, sourceText: 1});
        if (tool.detail && segment.sourceText === `${tool.detail}\n\n---\n${tool.resultText}`) {
            return JSON.stringify({...segment, sourceText: 2});
        }
    }
    return JSON.stringify(segment);
}

/** 还原磁盘专用标志，复制、归档和工具结果回填仍使用完整片段。 */
function unpack(segment: ChatSegment): ChatSegment {
    const source: unknown = segment?.sourceText;
    if (!segment || typeof segment.kind !== 'string') throw Error('Invalid history segment');
    if (typeof source !== 'number') return segment;
    const tool = segment.tool;
    if (segment.kind !== 'tool' || typeof tool?.resultText !== 'string' ||
        (source !== 1 && !(source === 2 && typeof tool.detail === 'string'))) throw Error('Invalid history tool source');
    segment.sourceText = source === 1 ? tool.resultText : `${tool.detail}\n\n---\n${tool.resultText}`;
    return segment;
}

/** 按完整片段装箱，只有单个元素超过块大小才按字节续写。变化中的尾组随清单原子替换，避免每次追加遗留一个文件。 */
export function planChunks(row: ChatMessage, previous?: ChunkedBody, tailBudget = 0): ChunkPlan {
    const writes = new Map<string, Buffer>(), chunks: Part[] = [];
    const known = new Set(previous?.chunks.map(part => part.sha256));
    let group: string[] = [], length = 2, bytes = 0;
    /** 块边界不受后续追加影响；同内容只写一次。 */
    function flush(): void {
        const data = Buffer.from('[' + group.join(',') + ']');
        for (let start = 0; start < data.length; start += BLOCK) {
            const part = data.subarray(start, start + BLOCK);
            const sha256 = createHash('sha256').update(part).digest('hex');
            chunks.push({sha256, bytes: part.length, ...(start + BLOCK < data.length ? {more: true as const} : {})});
            if (!known.has(sha256)) writes.set(sha256, part);
        }
        bytes += data.length;
        group = []; length = 2;
    }
    /** 每次只序列化一个片段，避免先拼出整条回复的大字符串。 */
    function append(text: string): void {
        const size = Buffer.byteLength(text);
        if (group.length && length + size + 1 > BLOCK) flush();
        length += size + (group.length ? 1 : 0);
        group.push(text);
        if (length > BLOCK) flush();
    }
    append(JSON.stringify({...row, segments: []}));
    for (const segment of row.segments) append(pack(segment));
    let tail: string | undefined;
    if (group.length) {
        const text = '[' + group.join(',') + ']';
        if (chunks.length && tailBudget > 0 && Buffer.byteLength(JSON.stringify(text)) <= tailBudget) {
            tail = text; bytes += length;
        } else flush();
    }
    const ref = checkedChunks({sha256: fingerprint(chunks, tail), bytes, chunks, tail});
    return {ref, writes};
}

/** 逐组校验读取，跨块 UTF-8 必须拼完才解码，禁止静默跳过缺失的片段。 */
export async function readChunks(ref: ChunkedBody, read: (part: Body) => Promise<Buffer>): Promise<ChatMessage> {
    let message: ChatMessage | undefined;
    /** 分组解析时不将含聊天内容的 JSON 语法错误暴露给用户。 */
    function consume(text: string): void {
        let values: unknown;
        try { values = JSON.parse(text); } catch { throw Error('Invalid history chunk JSON'); }
        if (!Array.isArray(values) || !values.length) throw Error('Invalid history chunk data');
        for (const value of values) {
            if (!message) {
                if (!Array.isArray(value?.segments) || value.segments.length) throw Error('Invalid history chunk header');
                message = value;
            } else message.segments.push(unpack(value));
        }
    }
    const fragments: Buffer[] = [];
    for (const part of ref.chunks) {
        const data = await read(part);
        if (part.more) { fragments.push(data); continue; }
        if (fragments.length) {
            fragments.push(data); consume(Buffer.concat(fragments).toString('utf8')); fragments.length = 0;
        } else consume(data.toString('utf8'));
    }
    if (ref.tail) consume(ref.tail);
    if (!message || fragments.length) throw Error('Incomplete history chunks');
    return message;
}
