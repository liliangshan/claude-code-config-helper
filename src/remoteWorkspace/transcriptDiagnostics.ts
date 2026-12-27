/** @file Per-connection evidence for the image → transcript path. Never retain or print a frame. */
import { Logger } from '../logger';
import { bindingScope, type RemoteChatArea } from './identity';
import type { RemoteImage } from './imageRecords';
import type { SplitRecord } from './splitTranscript';
import type { SendResult } from './frameBudget';

type Route = {workspacePath: string; chatArea?: RemoteChatArea; conversationId?: string};
type SnapshotFrame = Route & {type:'records.snapshot'; seq: number; recordsVersion?: number; records: SplitRecord[]; legacyHead?: SplitRecord};
type WindowState = {images: boolean; toolsOnly: boolean; seq: number; version: number; state?: string};

/** Only host-built snapshots go through here, never parsed server frames or task submissions. */
export function isSnapshotFrame(frame: unknown): frame is SnapshotFrame {
    return !!frame && typeof frame === 'object' && 'type' in frame && frame.type === 'records.snapshot';
}
export type PublishReason = 'over_budget' | 'invalid_shape' | 'frame_size' | 'delivery_size' | 'ack_timeout' |
    'negative_ack' | 'file_read' | 'file_delivery' | 'file_receipt' | 'projection' | 'prepare' | 'transport';
const publicCodes = new Set(['INVALID_RECORD','INVALID_IMAGE','SNAPSHOT_TOO_LARGE','STALE_SEQUENCE','STALE_TARGET',
    'STALE_STATUS','RECEIVER_CONFLICT','NOT_FOUND','FORBIDDEN','INTERNAL_ERROR','RATE_LIMITED','BUSY',
    'FILE_LINK_EXPIRED','DIRECTORY_OWNED','UNAUTHORIZED','COMPUTER_AUTH_REQUIRED','OFFLINE']);
const safeCode = (code: unknown) => typeof code === 'string' && publicCodes.has(code) ? code : 'OTHER';
// A hint for older controllers that only return INVALID_RECORD. Never change or log the URL.
const signature = /(?:[?&]|%3f|%26)(?:x-(?:amz|oss|cos)-(?:signature|credential|security-token)|q-(?:ak|signature|sign-time))(?:=|%3d)/i;

export class TranscriptDiagnostics {
    private readonly connectionId?: string;
    private readonly last = new Map<string, number>();
    private readonly windows = new Map<string, WindowState>();
    constructor(id: unknown) {
        if (typeof id === 'string' && /^[a-f0-9]{48}$/.test(id)) this.connectionId = id;
    }

    /** Keys contain fixed categories, not sequence numbers, byte sizes, or server-supplied strings. */
    private emit(route: Pick<Route, 'chatArea'>, event: string, category: string, fields: Record<string, number | boolean | string | undefined>) {
        const chatArea = route.chatArea === 'main' || route.chatArea === 'parallel' ? route.chatArea : 'other';
        const key = `${chatArea}:${event}:${category}`, now = Date.now();
        if (now - (this.last.get(key) ?? -Infinity) < 30000) return;
        if (this.last.size >= 64) {
            for (const [k, at] of this.last) if (now - at >= 30000) this.last.delete(k);
            if (this.last.size >= 64) return;
        }
        this.last.set(key, now);
        try { Logger.info('remote-workspace.transcript', {event, connectionId:this.connectionId, chatArea, ...fields}); }
        catch { /* A disposed output channel must never turn a successful write into a retry. */ }
    }

    image(route: Route, images: readonly RemoteImage[] | undefined) {
        if (!images) { this.emit(route,'image.invalid','',{}); return; }
        const inline = images.filter(i => i.src.startsWith('data:')).length;
        const signedHint = images.some(i => !i.src.startsWith('data:') && signature.test(i.src));
        this.emit(route,'image.source',`${inline > 0}:${signedHint}`,{inline, external:images.length-inline, signedHint});
    }

    upload(route: Route, outcome: 'started' | 'uploaded' | 'retry' | 'failed' | 'discarded', attempt: number, status?: number) {
        const httpStatus = status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
        this.emit(route,'image.upload',outcome,{outcome, attempt, httpStatus});
    }

    failure(route: Pick<Route, 'chatArea'>, code: 'TRANSCRIPT_TOO_LARGE' | 'TRANSCRIPT_INVALID' | 'TRANSCRIPT_REJECTED' | 'TRANSCRIPT_RETRY',
            reason: PublishReason, seq?: number, retryMs?: number) {
        const event = code === 'TRANSCRIPT_RETRY' ? 'snapshot.retry' : 'snapshot.fallback';
        this.emit(route,event,reason,{code, reason, seq, retryMs});
    }

    /** Only the first image, window transitions and failed writes need a log, not every streaming delta. */
    snapshot(frame: SnapshotFrame, frameBytes: number, outcome: SendResult) {
        const scope = bindingScope(frame), previous = this.windows.get(scope);
        const version = frame.recordsVersion ?? 0, seq = frame.seq;
        let images = 0, tools = 0, signedHint = false, imageResult = false;
        const countImages = (row: SplitRecord) => {
            if (!row.images) return;
            imageResult = true; // An inline result can be sent as a summary while the upload is pending.
            images += row.images.length;
            signedHint ||= row.images.some(i => signature.test(i.src));
        };
        if (frame.legacyHead) countImages(frame.legacyHead);
        for (const row of frame.records) {
            countImages(row);
            if (row.role === 'tool') tools++;
        }
        const dialogue = frame.records.length - tools, toolsOnly = tools > 0 && !dialogue;
        const fields = {version, seq, images, dialogue, tools, frameBytes, signedHint};
        if (outcome !== 'sent') {
            this.emit(frame,'snapshot.unsent',`${version}:${outcome}`,{...fields,outcome}); return;
        }
        if (!previous && this.windows.size >= 64) {
            const oldest = this.windows.keys().next().value!;
            this.remove(oldest);
        }
        const window: WindowState = {images: imageResult, toolsOnly, seq, version};
        this.windows.set(scope,window);
        if (!imageResult && !previous?.images && !toolsOnly && !previous?.toolsOnly && (previous?.version ?? 1) === version) return;
        window.state = images ? 'with_images' : imageResult ? 'image_summary' : previous?.images ? 'images_left' :
            toolsOnly ? 'tools_only' : 'dialogue_window';
        this.emit(frame,'snapshot.sent',`${version}:${window.state}:${signedHint}`,{...fields,state:window.state});
    }

    /** Called only after SplitPublisher matched the exact connection, route, grant and flight. */
    reply(route: Route, seq: number, version: number, rejected: boolean, code?: unknown) {
        const window = this.windows.get(bindingScope(route));
        const state = window?.seq === seq ? window.state : undefined;
        if (rejected) this.emit(route,'snapshot.rejected',safeCode(code),{seq,version,code:safeCode(code)});
        else if (state) this.emit(route,'snapshot.saved',state,{seq,version,state});
    }

    /** A legacy error has no frame type/sequence. Do not claim the last snapshot was rejected. */
    legacy(route: Route, code: unknown) {
        const last = this.windows.get(bindingScope(route));
        if (last?.version === 0) this.emit(route,'legacy.error',safeCode(code),{code:safeCode(code),lastSentSeq:last.seq,imagesPresent:last.images});
    }
    remove(scope: string) {
        this.windows.delete(scope);
    }
    suppressedLegacy(route: Route) { this.emit(route,'legacy.suppressed','',{reason:'unchanged_rejected'}); }
    invalidLegacy(route: Route) { this.emit(route,'legacy.invalid','',{code:'TRANSCRIPT_INVALID'}); }
}
