/** @file A user-initiated connection probe, unrelated to any project, chat or model. */
import { randomUUID } from 'node:crypto';
import type { CloudConfigStore, ProbeDraft } from './configStore';
import { CloudError } from './errors';
import { createClient } from './providers/factory';
import type { Transport, Upload } from './providers/contracts';
import { connection } from './config';
import type { ProbeResult } from './types';
import { scanImages } from './scan';

export interface ConnectionTestOptions {
    /** The owning panel and its pending user action must both still be live. */
    current(): boolean;
    /** When present, probe this form instead of committing a saved-profile test. */
    draft?: ProbeDraft;
    signal: AbortSignal;
    /** Internal injection point, never populated by Webview messages. */
    transport?: Transport;
}

/** Different synthetic pixels at the same random key let us detect ignored conditions. */
function pixel(key: string, red: boolean): Upload {
    const { PNG } = require('pngjs');
    const png = new PNG({ width: 1, height: 1 });
    png.data.set(red ? [255, 0, 0, 255] : [0, 0, 255, 255]);
    const data = PNG.sync.write(png).toString('base64');
    const source = { type: 'base64', media_type: 'image/png', data };
    const [image] = scanImages({ messages: [{ role: 'user', content: [{ type: 'image', source }] }] });
    return { key, uploadId: randomUUID(), bytes: image.bytes, mime: image.mime, md5: image.md5, sha256: image.sha256 };
}

/** The explicit Test action starts immediately. Recheck the panel and revision before I/O.
 * No project index, model, user image, delete permission or background job is involved. */
export async function testStorageConnection(store: CloudConfigStore, expectedRevision: number,
    storageId: string | undefined, options: ConnectionTestOptions): Promise<ProbeResult> {
    const current = () => !options.signal.aborted && options.current();
    if (!current()) throw new CloudError('CLIENT_ABORTED');
    const draft:ProbeDraft|undefined=options.draft && {
        profile:connection(options.draft.profile),onRevoked:options.draft.onRevoked,
        edit:options.draft.edit.action==='replace' ? {action:'replace',credentials:{...options.draft.edit.credentials}} : {action:options.draft.edit.action}
    };
    const catalog = await store.list();
    const saved = catalog.profiles.find(item => item.id === storageId);
    if (catalog.revision !== expectedRevision || (storageId!==undefined && !saved)) throw new CloudError('CONFIG_CONFLICT');
    const profile=draft ? draft.profile : saved;
    if (!profile || draft?.edit.action==='clear') throw new CloudError('INVALID_PROFILE');
    if (draft?.edit.action!=='replace') {
        if (!saved?.hasCredentials) throw new CloudError('SECRET_UNAVAILABLE');
        if (profile.kind!==saved.kind || profile.endpoint!==saved.endpoint) throw new CloudError('INVALID_CREDENTIALS');
    }
    if (!current()) throw new CloudError('CLIENT_ABORTED');
    const deadline = AbortSignal.timeout(30000);
    const signal = AbortSignal.any([deadline, options.signal]);
    try {
        return await store.testConnection(expectedRevision, storageId, () => current() && !deadline.aborted,
            async (target, secret, assertCurrent) => {
                const client = createClient(target, secret, {transport:options.transport, assertCurrent});
                try {
                    const key = `${target.prefix}_probe/${randomUUID()}.png`;
                    return await client.probe(pixel(key,true), pixel(key,false), signal);
                } finally { client.dispose(); }
            },draft);
    } catch (error) {
        if (!current()) throw new CloudError('CLIENT_ABORTED');
        if (deadline.aborted) throw new CloudError('STORAGE_TIMEOUT');
        if (error instanceof CloudError) throw error;
        throw new CloudError('PROBE_FAILED');
    }
}
