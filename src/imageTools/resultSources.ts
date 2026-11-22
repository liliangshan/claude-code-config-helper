/** @file Build result-only inline output from verified saved images; never persist Base64 in task metadata. */
import * as fs from 'node:fs/promises';
import { ImageTaskStore } from './taskStore';
import { imageType } from './imageClient';
import { INLINE_IMAGE_LIMIT, publicImageUrl } from './outputSources';
import type { ImageTask } from './types';

/** Prefer the provider URL unchanged; hydrate Base64 only when no usable URL exists, without network or paid retries. */
export async function withImageSources(cwd: string, task: ImageTask): Promise<ImageTask> {
    const store = new ImageTaskStore(cwd);
    let remaining = INLINE_IMAGE_LIMIT;
    const images = [];
    for (const image of task.images) {
        const url = publicImageUrl(image.url);
        if (url) { const { dataUrl: _data, inlineUnavailable: _unavailable, ...metadata } = image; images.push({ ...metadata, url }); continue; }
        if (image.mimeType === 'image/svg+xml') { images.push({ ...image, url }); continue; }
        if (image.bytes > remaining) { images.push({ ...image, inlineUnavailable: 'IMAGE_RESPONSE_TOO_LARGE' }); continue; }
        try {
            const file = await store.imagePath(task.scopeId, task.taskId, image.id);
            const handle = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
            let bytes: Buffer;
            try {
                const stat = await handle.stat();
                if (!stat.isFile() || stat.size !== image.bytes || stat.size > remaining) throw new Error('changed');
                bytes = Buffer.alloc(image.bytes + 1);
                let offset = 0;
                while (offset < bytes.length) { const read = await handle.read(bytes, offset, bytes.length - offset, offset); if (!read.bytesRead) break; offset += read.bytesRead; }
                if (offset !== image.bytes) throw new Error('changed');
                bytes = bytes.subarray(0, offset);
            } finally { await handle.close(); }
            if (imageType(bytes).mimeType !== image.mimeType) throw new Error('type');
            remaining -= bytes.length;
            images.push({ ...image, dataUrl: `data:${image.mimeType};base64,${bytes.toString('base64')}` });
        } catch { images.push({ ...image, inlineUnavailable: 'IMAGE_OUTPUT_UNAVAILABLE' }); }
    }
    return { ...task, images };
}
