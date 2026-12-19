/** @file Durable, host-owned identities and receipt format for a single desktop conversation generation. */
import { createHash } from 'node:crypto';
import { isQueueAttachment, isResourceId, type QueueAttachment } from './attachments';
import { restoreBatch } from './batch';

export interface QueueIdentity {
    workspaceId: string;
    /** Stable main/independent runtime identity; never the currently focused view. */
    conversationId: string;
    /** Assigned by the host when replacing context, not when a CLI first reports its SID. */
    generation: string;
}

export type Outcome = 'succeeded' | 'failed' | 'cancelled' | 'unknown';
export type PauseReason = 'manual' | 'stopped' | 'restarted' | 'untracked' | 'failed' | 'cancelled' | 'unknown' | 'remote-unavailable';
/** Opaque IDs only; the account and exact binding generation are hashed separately from submission content. */
export interface RemoteQueueOwner { account: string; binding: string; fingerprint: string }
export const queueDigest = /^[0-9a-f]{64}$/;
/** A manual continuation owns a fresh attempt, not a new task, history manifest or notification identity. */
export interface Binding { queueId: string; executionId: string; continuationId?: string }
export interface Dispatch extends Binding { itemId: string; revision: number; text: string; attachments?: QueueAttachment[] }
export interface QueueItem {
    itemId: string; submissionId: string;
    /** Host-only correlation digest, not a delivery acknowledgement or execution grant. */
    desktopReceipt?: string;
    /** Immutable checkpoint offset (one-based), not the task's current position on screen. */
    sequence: number; revision: number;
    origin: 'direct' | 'queued';
    state: 'waiting' | 'editing' | 'dispatching' | 'running' | 'removed' | Outcome;
    /** Keep the saved body for live work and actionable failures until explicitly removed. */
    text?: string;
    attachments?: QueueAttachment[];
    failureReason?: 'attachment-unavailable';
    /** History may retain a private copy after the queue body is released. */
    historyAttachmentIds?: string[];
    /** Frozen at dispatch; pins, not this metadata, control resource lifetime. */
    historyManifest?: {revision:number; executionId:string; messageId:string; files:QueueAttachment[]};
    editor?: string;
    remote?: RemoteQueueOwner;
    /** Local submission: exact directory grant, null if private; older checkpoints have no field. */
    desktopBinding?: string | null;
    /** Only a mobile save makes a desktop revision dependent on a live dispatch grant. */
    desktopEdited?: true;
    /** Standalone commands and legacy ephemeral inputs may only use the live direct send. */
    directOnly?: boolean;
    /** A follow-up after a terminal failure keeps the task and attachment identity, not the failed notification key. */
    execution?: { id: string; stage: 'claimed' | 'written'; runId?: string; continuationId?:string; receiptId?:string };
}

/** A command or a claim without a recorded write cannot prove which task the CLI would continue. */
export function canContinueItem(item: QueueItem): boolean {
    return item.state === 'unknown' && !item.directOnly && item.execution?.stage === 'written'
        && item.execution.runId === item.execution.id;
}
/** A private outbox entry references one execution, never a mutable display position or socket. */
export interface QueueEvent {
    itemId:string; executionId:string; binding:string; status:Outcome; occurredAt:number; receiptId?:string;
    result?:string; truncated?:boolean;
}
export interface DetailIntegrity { version:1; sha256:string }
/** Desktop-only metadata: never reuse a display number, title or history reference for dispatch. */
export interface DisplayBatchRow {
    itemId: string;
    number: number;
    title: string;
    attachmentCount: number;
    resultPreview?: string;
    previewTruncated?: boolean;
    /** In memory only. Verified locators use a separate private index on disk so
     * strict older batch readers retain the completed row but cannot open it. */
    detailRef?: {executionId: string; completedAt: number; rootKey: string; integrity?: DetailIntegrity};
}
export interface DisplayBatch {
    format: 1;
    atVersion: number;
    id: string;
    nextNumber: number;
    rows: DisplayBatchRow[];
}
export interface QueueSnapshot {
    displayBatch?: DisplayBatch;
    /** Bounded, host-private display rows from closed batches, not an execution or authorization source. */
    priorResults?: DisplayBatchRow[];
    pendingResults?:QueueEvent[];
    // Schema 3 protects phone-edited desktop tasks from older writers that cannot recheck their dispatch grant.
    schema: 1 | 2 | 3; queueId: string; queueVersion: number; pausedReason: PauseReason | null;
    activeItemId: string | null; items: QueueItem[];
}
export interface SubmissionReceipt {
    submissionId: string; itemId: string; revision: number; queueVersion: number; duplicate: boolean;
}

/** Encode the tuple without delimiter collisions or using a supplied identity as a path segment. */
export function queueKey(identity: QueueIdentity): string {
    const parts = [identity.workspaceId, identity.conversationId, identity.generation];
    if (!parts.every(nonempty)) throw new Error('Invalid conversation identity');
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** Accept nonblank text without normalizing the actual user input. */
export function nonempty(value: unknown): value is string { return typeof value === 'string' && !!value.trim(); }

/** Initialize only a genuinely missing checkpoint; never replace malformed data with an empty queue. */
export function emptyQueue(queueId: string): QueueSnapshot {
    return {schema: 1, queueId, queueVersion: 0, pausedReason: null, activeItemId: null, items: []};
}

/** Validate identities, ordering, receipts and the single active binding before admitting a recovered writer. */
export function decodeSnapshot(body: string, queueId: string): QueueSnapshot {
    const invalid = () => new Error('Invalid task queue checkpoint; original file retained');
    let s: QueueSnapshot;
    try { s = JSON.parse(body); } catch { throw invalid(); }
    if (!s || ![1, 2, 3].includes(s.schema) || s.queueId !== queueId || !Number.isSafeInteger(s.queueVersion) || s.queueVersion < 0 || !Array.isArray(s.items)
        || ![null, 'manual', 'stopped', 'restarted', 'untracked', 'failed', 'cancelled', 'unknown', 'remote-unavailable'].includes(s.pausedReason)
        || (s.schema === 1 && s.pausedReason === 'remote-unavailable')) throw invalid();
    const items = new Set<string>(), submissions = new Set<string>(), executions = new Set<string>();
    let activeFound = false;
    for (const [i, item] of s.items.entries()) {
        if (!item || !nonempty(item.itemId) || items.has(item.itemId) || !nonempty(item.submissionId) || submissions.has(item.submissionId)
            || item.sequence !== i + 1 || !Number.isSafeInteger(item.revision) || item.revision < 1 || !['direct','queued'].includes(item.origin)) throw invalid();
        if (item.desktopReceipt !== undefined && (item.remote || typeof item.desktopReceipt !== 'string' || !queueDigest.test(item.desktopReceipt))) throw invalid();
        if (item.desktopBinding !== undefined && (item.remote || item.directOnly ||
            (item.desktopBinding !== null && (typeof item.desktopBinding !== 'string' || !queueDigest.test(item.desktopBinding))))) throw invalid();
        if (item.desktopEdited !== undefined && (item.desktopEdited !== true || !item.desktopBinding || s.schema !== 3)) throw invalid();
        if (item.remote !== undefined && (s.schema === 1 || !item.remote || item.directOnly ||
            ![item.remote.account,item.remote.binding,item.remote.fingerprint].every(v => typeof v === 'string' && queueDigest.test(v)))) throw invalid();
        items.add(item.itemId); submissions.add(item.submissionId);
        const state = item.state;
        if (!['waiting','editing','dispatching','running','succeeded','failed','cancelled','unknown','removed'].includes(state)) throw invalid();
        const hasBody = ['waiting','editing','dispatching','running','unknown'].includes(state);
        const attachments = item.attachments, history = item.historyAttachmentIds;
        if (s.schema === 1 && (attachments !== undefined || history !== undefined || item.failureReason !== undefined)) throw invalid();
        if (attachments !== undefined && (!Array.isArray(attachments) || !attachments.length || !attachments.every(isQueueAttachment)
            || new Set(attachments.map(a => a.id)).size !== attachments.length || item.directOnly)) throw invalid();
        if (history !== undefined && (!Array.isArray(history) || !history.length || !history.every(isResourceId)
            || new Set(history).size !== history.length)) throw invalid();
        // Optional evidence must never make an otherwise valid old queue unreadable.
        // Ignore malformed or incomplete manifests; missing proof disables resend.
        const manifest=item.historyManifest;
        if (manifest !== undefined && (!manifest || !history || history.length>128 || manifest.revision!==item.revision
            || manifest.executionId!==item.execution?.id || typeof manifest.messageId!=='string' || !/^msg-[a-f0-9]{64}$/.test(manifest.messageId)
            || !Array.isArray(manifest.files) || manifest.files.length!==history.length
            || !manifest.files.every((a,index)=>isQueueAttachment(a) && a.name.length<=255 && !a.sourcePath && !a.remoteImage && !a.remoteMarkdown && a.id===history[index]))) delete item.historyManifest;
        if (item.failureReason !== undefined && (item.failureReason !== 'attachment-unavailable' || state !== 'failed' || !attachments)) throw invalid();
        const retainedFailure = state === 'failed' && (item.text !== undefined || attachments !== undefined);
        if (hasBody || retainedFailure) {
            if (typeof item.text !== 'string' || (!nonempty(item.text) && !attachments)) throw invalid();
        } else if (item.text !== undefined || attachments !== undefined) throw invalid();
        if (state === 'editing' ? !nonempty(item.editor) : item.editor !== undefined) throw invalid();
        const ex = item.execution;
        if (['waiting','editing','removed'].includes(state)) {
            if (ex !== undefined) throw invalid();
        } else {
            if (!ex || !nonempty(ex.id) || executions.has(ex.id) || !['claimed','written'].includes(ex.stage) || (ex.runId !== undefined && !nonempty(ex.runId))
                || (state === 'running' && ex.stage !== 'written') || (state === 'dispatching' && ex.stage !== 'claimed')) throw invalid();
            if (ex.continuationId !== undefined && (!nonempty(ex.continuationId) || item.directOnly || ex.runId !== ex.id)) throw invalid();
            if (ex.receiptId!==undefined && (!ex.continuationId || !nonempty(ex.receiptId))) throw invalid();
            executions.add(ex.id);
        }
        if (s.activeItemId === item.itemId) {
            if (!['dispatching','running','unknown'].includes(state) || (state === 'unknown' && !s.pausedReason)) throw invalid();
            activeFound = true;
        } else if (state === 'dispatching' || state === 'running') throw invalid();
    }
    if (s.activeItemId !== null && !activeFound) throw invalid();
    if (s.pendingResults!==undefined) {
        if (!Array.isArray(s.pendingResults)) throw invalid();
        const seen=new Set<string>();
        for (const event of s.pendingResults) {
            const row=event && s.items.find(i=>i.itemId===event.itemId);
            if (!row || !nonempty(event.executionId) || !queueDigest.test(event.binding)
                || (row.remote?.binding ?? row.desktopBinding)!==event.binding
                || (row.state!=='removed' && row.execution?.id!==event.executionId)
                || !['succeeded','failed','cancelled','unknown'].includes(event.status)
                || !Number.isSafeInteger(event.occurredAt) || event.occurredAt<=0
                || (event.result!==undefined && (typeof event.result!=='string'||event.result.length>60000))
                || (event.truncated!==undefined && typeof event.truncated!=='boolean')) throw invalid();
            if (event.receiptId!==undefined && !nonempty(event.receiptId)) throw invalid();
            const key=JSON.stringify([event.itemId,event.receiptId ?? event.executionId,event.status]);
            if(seen.has(key))throw invalid();seen.add(key);
        }
    }
    // Display metadata is optional and never relaxes the execution or outbox checks above.
    restoreBatch(s);
    return s;
}
