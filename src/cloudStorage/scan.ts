/** @file Inspect the two allowed Messages image positions before any storage operation. */
import { createHash } from 'node:crypto';
import { imageSize } from 'image-size';
import { validateClipboardImage } from '../chatRuntime/clipboardImages';
import { object } from './config';
import { CloudError } from './errors';

export interface ImageLimits {
    maxImageBytes: number;
    maxTotalBytes: number;
}
export const IMAGE_LIMITS: Readonly<ImageLimits> = Object.freeze({
    maxImageBytes: 10 * 1024 * 1024, maxTotalBytes: 32 * 1024 * 1024
});

/** No strings or user-provided path expressions. part is only present for tool_result.content. */
export type ImagePosition = readonly [message: number, block: number, part?: number];
export interface ScannedImage {
    readonly bytes: Buffer;
    readonly mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
    readonly extension: 'png' | 'jpg' | 'webp' | 'gif';
    readonly md5: string;
    readonly sha256: string;
    readonly positions: readonly ImagePosition[];
}
interface Candidate { position: ImagePosition; source: Record<string, unknown> }

function inlineSource(block: unknown) {
    if (object(block) && block.type === 'image' && object(block.source) && block.source.type === 'base64') {
        return block.source;
    }
    return undefined;
}

/** Admission and full preflight share this exact non-recursive allowlist. Even an empty
 * Base64 source is a candidate: it must fail the batch, not silently disappear. */
function* candidates(body: unknown): Generator<Candidate> {
    if (!object(body) || !Array.isArray(body.messages)) return;
    for (const [i, message] of body.messages.entries()) {
        if (!object(message) || message.role !== 'user' || !Array.isArray(message.content)) continue;
        for (const [j, block] of message.content.entries()) {
            const direct = inlineSource(block);
            if (direct) yield { position: [i, j], source: direct };
            if (!object(block) || block.type !== 'tool_result' || !Array.isArray(block.content)) continue;
            for (const [k, part] of block.content.entries()) {
                const source = inlineSource(part);
                if (source) yield { position: [i, j, k], source };
            }
        }
    }
}

export function hasInlineImage(body: unknown): boolean {
    return !candidates(body).next().done;
}

function cap(value: number | undefined, ceiling: number): number {
    if (value === undefined) return ceiling;
    if (!Number.isSafeInteger(value) || value < 0) throw new CloudError('LIMIT_EXCEEDED');
    return Math.min(value, ceiling);
}

/** Standard alphabet, exact padding and zero unused bits (RFC 4648). No multiline,
 * URL-safe or Data URI fallback, and no recursive regexp on multi-MiB strings. */
function decodedSize(data: string, remaining: number): number {
    if (data.length > Math.ceil(remaining / 3) * 4) throw new CloudError('LIMIT_EXCEEDED');
    if (!data.length || data.length % 4 !== 0) throw new CloudError('IMAGE_INVALID');
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    const size = (data.length / 4) * 3 - padding;
    if (size > remaining) throw new CloudError('LIMIT_EXCEEDED');
    const end = data.length - padding;
    if (data.indexOf('=') !== (padding ? end : -1) || /[^a-zA-Z0-9+/=]/.test(data)
        || (padding === 2 && !'AQgw'.includes(data[end - 1]))
        || (padding === 1 && !'AEIMQUYcgkosw048'.includes(data[end - 1]))) {
        throw new CloudError('IMAGE_INVALID');
    }
    return size;
}

/** Header readers can report dimensions even when the file was cut short. Walk bounded
 * container lengths, not compressed pixels. This is structural preflight, not a codec. */
function completeContainer(bytes: Buffer, extension: ScannedImage['extension']): boolean {
    const length = bytes.length;
    if (extension === 'jpg') {
        return length >= 4 && bytes.readUInt16BE(length - 2) === 0xffd9 && bytes.indexOf(Buffer.from([0xff, 0xda]), 2) >= 0;
    }
    if (extension === 'gif') {
        return length >= 26 && /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))
            && bytes[length - 1] === 0x3b && bytes.indexOf(0x2c, 13) >= 0;
    }
    let payload = false;
    if (extension === 'png') {
        for (let offset = 8; offset + 12 <= length;) {
            const size = bytes.readUInt32BE(offset);
            const tag = bytes.toString('latin1', offset + 4, offset + 8);
            if (offset === 8 && (tag !== 'IHDR' || size !== 13)) return false;
            offset += 12 + size;
            if (tag === 'IDAT' && size > 0) payload = true;
            if (tag === 'IEND') return payload && size === 0 && offset === length;
        }
        return false;
    }
    if (bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP'
        || bytes.readUInt32LE(4) + 8 !== length) return false;
    let offset = 12;
    while (offset + 8 <= length) {
        const tag = bytes.toString('latin1', offset, offset + 4);
        const size = bytes.readUInt32LE(offset + 4);
        if ((tag === 'VP8 ' && size >= 10) || (tag === 'VP8L' && size >= 5) || (tag === 'ANMF' && size > 16)) payload = true;
        offset += 8 + size + (size & 1);
    }
    return payload && offset === length;
}

/** Check the raster header and declared format without decompressing pixels or changing the file. */
export function raster(bytes: Buffer, declared: unknown): Pick<ScannedImage, 'mime' | 'extension'> {
    try {
        const { mime } = validateClipboardImage(bytes);
        if (mime !== declared || (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/gif' && mime !== 'image/webp')) {
            throw new CloudError('IMAGE_INVALID');
        }
        const extension = mime === 'image/png' ? 'png' : mime === 'image/jpeg' ? 'jpg' : mime === 'image/gif' ? 'gif' : 'webp';
        if (!completeContainer(bytes, extension)) throw new CloudError('IMAGE_INVALID');
        const info = imageSize(bytes);
        if (info.type !== extension || !info.width || !info.height) throw new CloudError('IMAGE_INVALID');
        return { mime, extension };
    } catch { throw new CloudError('IMAGE_INVALID'); }
}

/** Hash the actual outgoing bytes. MD5 is metadata only, never a fallback for SHA-256. */
function hashes(bytes: Buffer) {
    try {
        const md5 = createHash('md5'), sha256 = createHash('sha256');
        for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
            const chunk = bytes.subarray(offset, offset + 64 * 1024);
            md5.update(chunk);
            sha256.update(chunk);
        }
        return { md5: md5.digest('hex'), sha256: sha256.digest('hex') };
    } catch { throw new CloudError('HASH_UNAVAILABLE'); }
}

/** Charge every occurrence against the byte budget, without a separate image count cap.
 * No image escapes this function until all positions have passed both validation passes. */
export function scanImages(body: unknown, limits: Partial<ImageLimits> = {}): readonly ScannedImage[] {
    const perImage = cap(limits.maxImageBytes, IMAGE_LIMITS.maxImageBytes);
    let remaining = cap(limits.maxTotalBytes, IMAGE_LIMITS.maxTotalBytes);
    const inputs: { data: string; mime: unknown; size: number; position: ImagePosition }[] = [];
    for (const { position, source } of candidates(body)) {
        if (typeof source.data !== 'string') throw new CloudError('IMAGE_INVALID');
        const size = decodedSize(source.data, Math.min(remaining, perImage));
        remaining -= size;
        inputs.push({ data: source.data, mime: source.media_type, size, position: Object.freeze(position) });
    }

    type Group = ScannedImage & { positions: ImagePosition[] };
    const groups = new Map<string, Group>();
    const decoded = new Map<string, Group>();
    for (const { data, mime, size, position } of inputs) {
        // Strict canonical encoding makes an identical string a safe decode shortcut. Still check
        // each declaration, so a mismatched MIME on a duplicate cannot pass unnoticed.
        let group = decoded.get(data);
        if (!group) {
            const bytes = Buffer.from(data, 'base64');
            if (bytes.length !== size) throw new CloudError('IMAGE_INVALID');
            const format = raster(bytes, mime);
            const hash = hashes(bytes);
            group = groups.get(hash.sha256);
            if (!group) {
                group = { ...hash, ...format, bytes, positions: [] };
                groups.set(hash.sha256, group);
            } else if (!group.bytes.equals(bytes)) throw new CloudError('IMAGE_INVALID');
            decoded.set(data, group);
        }
        if (group.mime !== mime) throw new CloudError('IMAGE_INVALID');
        group.positions.push(position);
    }
    return Object.freeze(Array.from(groups.values(), group => {
        Object.freeze(group.positions);
        return Object.freeze(group);
    }));
}
