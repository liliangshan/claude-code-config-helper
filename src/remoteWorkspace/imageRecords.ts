/** @file Project generated-image notifications into bounded remote records before ordinary text clipping. */
import type { ChatMessage } from '../chat/protocol';
import { generatedDataUrl, publicImageUrl } from '../imageTools/outputSources';
import { imageResultMessageFromPrompt } from '../imageTools/results';

/** Only generated raster sources may enter remote records; ordinary attachments remain excluded. */
export interface RemoteImage { src: string; mimeType: string }
/** Safe presentation summary and optional images, never the original notification instruction. */
export interface RemoteImageRecord { text: string; images: RemoteImage[] }

/** Recognize a complete generated-result envelope without reading paths or following URLs. */
export function imageCompletion(message: ChatMessage): RemoteImageRecord | undefined {
    const text = message.text;
    if (message.role !== 'user' || message.pending || !text?.startsWith('[image-generation-result]\n') || text.length > 29 * 1024 * 1024) return undefined;
    const restored = imageResultMessageFromPrompt(text, 'en', message.createdAt);
    if (!restored) return undefined;
    const value = JSON.parse(text.slice('[image-generation-result]\n'.length));
    const summary = message.segments.find(segment => segment.kind === 'text')?.text || restored.segments[0].text || 'Image task finished';
    const images: RemoteImage[] = [];
    for (const image of value.images) {
        if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mimeType)) continue;
        const src = publicImageUrl(image.url) || generatedDataUrl(image.dataUrl, image.mimeType);
        if (src) images.push({ src, mimeType: image.mimeType });
    }
    return { text: summary.slice(0, 2000), images };
}

/** Strip inline bytes before snapshot serialization; failures preserve a readable result without ever replaying generation. */
export async function projectImageCompletion(message: ChatMessage, upload: (data: string, mimeType: string) => Promise<RemoteImage>): Promise<RemoteImageRecord | undefined> {
    const result = imageCompletion(message);
    if (!result) return undefined;
    const images: RemoteImage[] = [];
    let unavailable = false;
    for (const image of result.images) {
        try { images.push(image.src.startsWith('data:') ? await upload(image.src, image.mimeType) : image); }
        catch { unavailable = true; }
    }
    return { text: result.text + (unavailable ? '\nIMAGE_OUTPUT_UNAVAILABLE' : ''), images };
}
