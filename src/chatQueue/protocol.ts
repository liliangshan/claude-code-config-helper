/** @file Desktop-only Webview intents. The opaque queue ID is a fence, never a path or a routing instruction. */
import { canContinueItem, type Dispatch, type QueueItem, type QueueSnapshot, type PauseReason } from './model';
import { projectBatch, type BatchView } from './batch';
import type { ChatComposerAttachment, ChatSegment } from '../chat/protocol';
import type { QueueAttachmentInput } from './attachments';
export type QueueAttachmentTarget = {queueId:string; itemId:string; revision:number};
/** A desktop result is addressed by opaque identifiers, never a viewer-supplied history path or execution. */
export type QueueResultTarget = {requestId:string; queueId:string; batchId:string; itemId:string};
export type SubmissionState = 'saved' | 'written' | 'processing' | 'rejected' | 'unknown';
/** Correlate only the original desktop draft. receiptKey is opaque and never broadcast. */
export interface SubmissionTarget {queueId:string; submissionId:string; draftRevision:number; receiptKey?:string}
export type QueueRequest = {viewGeneration?:string} & ({type:'queue/read'}
    | (SubmissionTarget & {type:'queue/submissionStatus';requestId:string})
    | (QueueResultTarget & {type:'queue/result'})
    | {type:'queue/history'; requestId:string; before?:string}
    | (SubmissionTarget & {type:'queue/submit'; text:string; attachments?:ChatComposerAttachment[]})
    | (QueueAttachmentTarget & {type:'queue/edit'; action:'begin'|'cancel'|'save'|'remove'; text?:string; attachments?:QueueAttachmentInput[]})
    | (QueueAttachmentTarget & {type:'queue/pick'; requestId:string})
    | (QueueAttachmentTarget & {type:'queue/preview'; resourceId:string; requestId:string})
    | (QueueAttachmentTarget & {type:'queue/stopItem'|'queue/reviewStop'|'queue/continueItem';version:number;executionId:string})
    | (QueueAttachmentTarget & {type:'queue/forceNext'|'queue/forceContinue';version:number;attemptId:string})
    | {type:'queue/pause'|'queue/resume'; queueId:string; version:number; acknowledgeUnknown?:string});
export interface QueueView {
    queueId:string; version:number; paused:PauseReason|null; items:QueueViewItem[]; unknownId?:string; idleId?:string;
    /** Only the current desktop host can confirm that an original CLI session is available. */
    canContinue?:boolean;
    recovery?: {itemId:string; revision:number; continueId?:string; forceId?:string; retry:boolean};
    /** Live desktop observation, never committed as queue data. */
    response?: {itemId:string; receivedAt:number};
    /** Current desktop display only; items keeps the actionable FIFO and its live numbering. */
    batch?: BatchView;
}
type QueueViewItem = Pick<QueueItem,'itemId'|'revision'|'text'|'state'|'sequence'|'failureReason'> & {
    editableHere?:boolean; attachments?:{resourceId:string; name:string; image:boolean}[];
};
export type QueueMessage = {type:'queue/snapshot'; snapshot:QueueView|null; viewGeneration?:string}
    | {type:'queue/modelResponse';queueId:string;itemId:string;receivedAt:number;viewGeneration?:string}
    | {type:'queue/submissionState'; requestId:string; queueId:string; submissionId:string; draftRevision:number;
        viewGeneration?:string; state:SubmissionState; version?:number; canStartNew?:boolean}
    | {type:'queue/historyPage'; requestId:string; page:import('./history').HistoryPage|null}
    | (QueueResultTarget & {type:'queue/resultDetail'; detail:import('./history').ResultDetail|null})
    | (SubmissionTarget & {type:'queue/receipt'; accepted:boolean; kind:'saved'|'written'; state?:'unknown'; viewGeneration?:string})
    | (QueueAttachmentTarget & {type:'queue/picked'; requestId:string; attachments:ChatComposerAttachment[]})
    | (QueueAttachmentTarget & {type:'queue/previewResult'; requestId:string; resourceId:string; image:Pick<ChatSegment,'imageUrl'|'alt'|'mediaType'> | null});

// The same grant spans continuations and survives a Webview reopening. A new grant starts empty.
const lastResponse = new WeakMap<Dispatch,number>();
export function modelResponseUpdate(grant:Dispatch,receivedAt:number) {
    const previous = lastResponse.get(grant);
    if (previous !== undefined && receivedAt <= previous) return;
    lastResponse.set(grant,receivedAt);
    // Send only the visible change, not a full snapshot for every streamed fragment.
    if (previous !== undefined && Math.floor(receivedAt/1000) === Math.floor(previous/1000)) return;
    return {type:'queue/modelResponse' as const,queueId:grant.queueId,itemId:grant.itemId,receivedAt};
}

/** Select live work in FIFO order. An unknown receipt is live only while it still owns the active slot. */
export function pendingQueueItems(snapshot: QueueSnapshot): QueueItem[] {
    return snapshot.items.filter(i => i.itemId === snapshot.activeItemId || i.state === 'waiting' || i.state === 'editing');
}

/** Build a desktop snapshot for all presentations. Retained failures follow live work, as on mobile,
 * so an old receipt cannot take the current task's #1. Only the view is numbered, never the checkpoint. */
export function desktopQueueView(snapshot: QueueSnapshot, idle?:(id:string)=>unknown, grant?:Dispatch, hasSession=true): QueueView {
    const {queueId,queueVersion,pausedReason,activeItemId,items} = snapshot;
    const pending = pendingQueueItems(snapshot);
    const marker = (pausedReason === 'cancelled' || pausedReason === 'failed')
        && [...items].reverse().find(i => i.state === pausedReason);
    const retained = items.filter(i => (i.state === 'failed' && (i.text || i.attachments)) || i === marker);
    const active=pending.find(i=>i.itemId===activeItemId);
    const execution=active?.execution;
    const receivedAt = grant && grant.queueId===queueId && grant.itemId===activeItemId && active?.state==='running'
        && execution?.id===grant.executionId ? lastResponse.get(grant) : undefined;
    return {queueId,version:queueVersion,paused:pausedReason,
        ...(active && receivedAt ? {response:{itemId:active.itemId,receivedAt}} : {}),
        idleId:active?.state==='running' && execution?.stage==='written' && idle?.(execution.id) ? execution.id : undefined,
        unknownId:active?.state === 'unknown' ? execution?.id : undefined,
        ...(active?.state === 'unknown' ? {canContinue:hasSession && canContinueItem(active)} : {}),
        items:pending.concat(retained).map(queueViewItem),batch:projectBatch(snapshot)};
}

/** Project only safe display fields. The row index changes independently of item identity and revision. */
function queueViewItem({itemId,revision,state,text,attachments,failureReason}: QueueItem, index: number): QueueViewItem {
    return {itemId,revision,state,sequence:index+1,text,failureReason,attachments:attachments?.map(a => ({resourceId:a.id,name:a.name,
        image:/\.(png|jpe?g|gif|webp|bmp|tiff?)$/i.test(a.id)}))};
}

/** Explain a failed control action without exposing internal codes or dropping work. */
export function queueMessage(reason:string):string {
    switch(reason){
        case 'QUEUE_OFFLINE':return '电脑与中控尚未恢复连接，任务已保留。连接恢复后请点继续。';
        case 'QUEUE_TARGET_CHANGED':case 'STALE_TARGET':return '当前授权或会话已变化，任务未发送。请核对原账号、目录和会话。';
        case 'QUEUE_CONFLICT':case 'NOT_FOUND':return '任务已变化，请按最新队列操作。';
        case 'REVIEW_REQUIRED':return '上一条可能已执行，请先核对结果。系统不会自动重发。';
        case 'BUSY':return '原会话仍在处理任务，请等待当前操作结束。';
        default:return reason;
    }
}

/** An actionable, credential-free preparation failure safe to show in a local queue. */
export class QueuePreparationError extends Error {
    /** Keep the internal error identity separate from the user-facing text. */
    constructor(message: string, public readonly userMessage: string) { super(message); }
}

/** Standalone CLI slash commands require live send; absolute paths remain plain text. */
export function requiresDirectQueueSend(request: {text:string}): boolean {
    return /^\s*\/[a-z0-9_-]+(?::[a-z0-9_-]+)*(?=\s|$)/i.test(request.text);
}
