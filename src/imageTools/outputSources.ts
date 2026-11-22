/** @file Preserve provider-generated output URLs, including download signatures, without publishing request credentials. */
import { imageType } from './imageClient';

export const INLINE_IMAGE_LIMIT = 20 * 1024 * 1024;

/** Preserve the exact HTTP(S) output URL and download query; reject embedded authentication and known request secrets. */
export function publicImageUrl(value: unknown, secrets: string[] = []): string | undefined {
    if (typeof value !== 'string' || value.length > 8192 || !/^https?:\/\//i.test(value) || /[\s\u0000-\u001f\u007f]/.test(value)) return undefined;
    try {
        const url = new URL(value);
        if (!url.hostname || url.username || url.password || url.hash) return undefined;
        let decoded = value;
        try { decoded = decodeURIComponent(value); } catch { return undefined; }
        if (secrets.some(secret => secret.length >= 8 && (value.includes(secret) || decoded.includes(secret)))) return undefined;
        return value;
    } catch { return undefined; }
}

/** Validate bounded raster Data URLs, canonical Base64 and signatures before transporting a generated result. */
export function generatedDataUrl(value: unknown, mimeType?: string): string | undefined {
    if (typeof value !== 'string' || value.length > Math.ceil(INLINE_IMAGE_LIMIT / 3) * 4 + 64) return undefined;
    const comma = value.indexOf(',');
    const mime = /^data:(image\/(?:png|jpeg|webp|gif));base64$/.exec(value.slice(0, comma))?.[1];
    if (!mime || mimeType && mime !== mimeType) return undefined;
    const raw = value.slice(comma + 1);
    if (!raw || raw.length % 4 || /[^A-Za-z0-9+/=]/.test(raw)) return undefined;
    try {
        const bytes = Buffer.from(raw, 'base64');
        if (bytes.length > INLINE_IMAGE_LIMIT || bytes.toString('base64') !== raw || imageType(bytes).mimeType !== mime) return undefined;
        return value;
    } catch { return undefined; }
}
