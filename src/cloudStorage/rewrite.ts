/** @file Prepare one Messages copy or return the exact input. No provider transport or retries here. */
import { CloudError, type CloudErrorCode } from './errors';
import { scanImages, type ImageLimits, type ScannedImage } from './scan';
import type { Connection } from './types';
import { object } from './config';

/** Pass the body pair, never an SDK client, complete HTTP envelope or serialized CLI history. */
export interface RequestBody {
    readonly rawBody: string;
    readonly parsedBody: unknown;
}
export type PreparedImages =
    | { mode: 'unchanged'; body: RequestBody }
    | { mode: 'inline'; body: RequestBody; reason: CloudErrorCode }
    | { mode: 'url'; body: RequestBody; imageCount: number; uniqueCount: number };

export interface PrepareOptions {
    onFailure: Connection['onFailure'];
    limits?: Partial<ImageLimits>;
    signal?: AbortSignal;
    assertCurrent?: () => Promise<void>;
    /** One validated batch, one entry per digest. The storage layer owns concurrency and signing. */
    resolveUrls: (images: readonly ScannedImage[]) => Promise<ReadonlyMap<string, string>>;
}

/** Validate the entire set before making a URL-bearing copy. Preserve signed bytes verbatim;
 * the storage adapter, not the request, selects and checks the authorized destination. */
function checkedUrl(raw: string | undefined): string {
    if (typeof raw !== 'string' || !/^https:\/\/[^/?#@\\\s]+\//i.test(raw) || /[\s\\#\x00-\x1f\x7f]/.test(raw)) {
        throw new CloudError('SIGN_FAILED');
    }
    try {
        const url = new URL(raw);
        if (url.protocol === 'https:' && !url.username && !url.password && url.pathname !== '/') return raw;
    } catch { /* Invalid URL exceptions may contain credentials. */ }
    throw new CloudError('SIGN_FAILED');
}

/** Copy each edited message and tool result once; untouched siblings retain identity. */
function rewrite(body: unknown, images: readonly ScannedImage[], urls: ReadonlyMap<string, string>): RequestBody {
    if (!object(body) || !Array.isArray(body.messages)) throw new CloudError('IMAGE_INVALID');
    const messages = body.messages.slice();
    const links = images.map(image => checkedUrl(urls.get(image.sha256)));
    for (const [index, image] of images.entries()) {
        for (const [i, j, k] of image.positions) {
            const original = body.messages[i];
            if (messages[i] === original) messages[i] = { ...original, content: original.content.slice() };
            let content = messages[i].content;
            if (k !== undefined) {
                const tool = original.content[j];
                if (content[j] === tool) content[j] = { ...tool, content: tool.content.slice() };
                content = content[j].content;
            }
            const at = k ?? j;
            content[at] = { ...content[at], source: { type: 'url', url: links[index] } };
        }
    }
    const parsedBody = { ...body, messages };
    return { parsedBody, rawBody: JSON.stringify(parsedBody) };
}

async function checkCurrent(options: PrepareOptions): Promise<void> {
    if (options.signal?.aborted) throw new CloudError('CLIENT_ABORTED');
    try { await options.assertCurrent?.(); }
    catch { throw new CloudError('SCOPE_CHANGED'); }
    if (options.signal?.aborted) throw new CloudError('CLIENT_ABORTED');
}

/** The caller dispatches the selected body exactly once, outside this function. In particular,
 * a provider/transport error can never cause a second dispatch using the inline body. */
export async function prepareImageRequest(input: RequestBody, options: PrepareOptions): Promise<PreparedImages> {
    if (options.signal?.aborted) throw new CloudError('CLIENT_ABORTED');
    let images: readonly ScannedImage[];
    let links: ReadonlyMap<string, string>;
    try {
        images = scanImages(input.parsedBody, options.limits);
        if (!images.length) return { mode: 'unchanged', body: input };
        await checkCurrent(options);
        links = await options.resolveUrls(images);
        await checkCurrent(options);
        const body = rewrite(input.parsedBody, images, links);
        const imageCount = images.reduce((n, image) => n + image.positions.length, 0);
        return { mode: 'url', body, imageCount, uniqueCount: images.length };
    } catch (error) {
        if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
            throw new CloudError('CLIENT_ABORTED');
        }
        const failure = error instanceof CloudError ? error : new CloudError('IMAGE_PREPARE_FAILED');
        if (options.onFailure !== 'inline' || ['CLIENT_ABORTED', 'SCOPE_CHANGED', 'GRANT_REVOKED', 'WORKSPACE_REQUIRED',
            'NOT_CONFIRMED', 'CONFIG_CONFLICT'].includes(failure.code)) throw failure;
        // A failed upload may have raced with revocation. Do not send even the original in that case.
        await checkCurrent(options);
        return { mode: 'inline', body: input, reason: failure.code };
    }
}
