/** Current desktop batch only. Never use these rows as dispatch or attachment ownership evidence. */
import type { DisplayBatch, DisplayBatchRow, QueueEvent, QueueItem, QueueSnapshot } from './model';
import { clipToolText, safeToolResult } from '../remoteWorkspace/toolResult';
import { detailIntegrity, PREVIEW_LIMIT, type HistoryItem } from './history';

const TITLE_LIMIT = 120;
const batchKeys = new Set(['format','atVersion','id','nextNumber','rows']);
const rowKeys = new Set(['itemId','number','title','attachmentCount','resultPreview','previewTruncated','detailRef']);
const detailKeys = new Set(['executionId','completedAt','rootKey','integrity']);
const proofKeys = new Set(['version','sha256']);
const indexKeys = new Set(['version','batchId','atVersion','rows']);
const indexRowKeys = new Set(['itemId','ref']);
const hash = /^[a-f0-9]{64}$/;
const execution = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
type Ref = NonNullable<DisplayBatchRow['detailRef']>;
interface DetailIndex {
    version:1; batchId:string; atVersion:number;
    rows:Array<{itemId:string; ref:Ref}>;
}

/** Excludes direct-only CLI commands and unknown executions already released by review. */
function openItem(s: QueueSnapshot, item: QueueItem): boolean {
    return !item.directOnly && (item.itemId === s.activeItemId || item.state === 'waiting' || item.state === 'editing');
}

/** Filter the full input before clipping. Do not persist the original attachment path. */
function titleText(source: string): string {
    try {
        const safe = safeToolResult(source).text
            .replace(/(?:file:\/\/|[a-z]:[\\/]|\\\\|~?\/)[^\s"'<>]+/gi, '[…]')
            .replace(/[\x80-\x9f]|\p{Bidi_Control}/gu, '')
            .replace(/\s+/gu, ' ').trim();
        return clipToolText(safe, TITLE_LIMIT) || '…';
    } catch { return '…'; }
}

function displayRow(item: QueueItem, number: number): DisplayBatchRow {
    const title = titleText(item.text?.trim() || item.attachments?.[0]?.name || '');
    return {itemId:item.itemId, number, title, attachmentCount:item.attachments?.length ?? 0};
}

function newBatch(s: QueueSnapshot, first: QueueItem): DisplayBatch {
    return {format:1, atVersion:s.queueVersion, id:first.itemId, nextNumber:1, rows:[]};
}

export const RECENT_RESULT_LIMIT = 20;

/** Retain only previously shared, settled rows. Preserve the existing proof; never recreate one from a file. */
function previousRows(s:QueueSnapshot, rows:DisplayBatchRow[]):DisplayBatchRow[] {
    const known=new Map(s.items.map(item=>[item.itemId,item]));
    const retained:DisplayBatchRow[]=[];
    let last=0;
    for (const row of rows) {
        const item=known.get(row?.itemId);
        if (!item || item.directOnly || !(item.remote || item.desktopBinding) || item.sequence<=last
            || !['succeeded','failed','cancelled'].includes(item.state) || !validRow(row,item)) continue;
        retained.push(row);
        last=item.sequence;
    }
    return retained.slice(-RECENT_RESULT_LIMIT);
}

/** Called on the private next snapshot before the new item enters the FIFO. */
export function appendBatchItem(s: QueueSnapshot, item: QueueItem, retryExecution?:string): void {
    if (item.directOnly) return;
    // A new waiting submission must not move a still-owned retry into a closed batch.
    if (!s.displayBatch || !s.items.some(i => openItem(s,i) || (retryExecution && i.state==='failed' && i.execution?.id===retryExecution))) {
        if (s.displayBatch) {
            const prior=previousRows(s,[...(s.priorResults ?? []),...s.displayBatch.rows]);
            if (prior.length) s.priorResults=prior;
            else delete s.priorResults;
        }
        s.displayBatch = newBatch(s,item);
    }
    const batch = s.displayBatch;
    batch.rows.push(displayRow(item,batch.nextNumber++));
}

/** Only a committed edit changes the saved title. Removing the first row preserves the batch ID. */
export function updateBatchRow(s: QueueSnapshot, item: QueueItem): void {
    const batch = s.displayBatch;
    if (item.state==='removed' && s.priorResults) {
        s.priorResults=s.priorResults.filter(row=>row.itemId!==item.itemId);
        if (!s.priorResults.length) delete s.priorResults;
    }
    if (!batch) return;
    const index = batch.rows.findIndex(row => row.itemId === item.itemId);
    if (index < 0) return; // A retained failure from an earlier batch.
    if (item.state === 'removed') {
        batch.rows.splice(index,1);
        if (!batch.rows.length) delete s.displayBatch;
    } else {
        batch.rows[index] = displayRow(item,batch.rows[index].number);
    }
}

/** Capture only the final visible answer of this execution. The source still owns the
 * submitted text and attachment names; settle may already have released both on next. */
export function recordBatchResult(next: QueueSnapshot, prior: QueueItem, event: Omit<QueueEvent,'binding'>,
    record: HistoryItem, rootKey: string): void {
    if (prior.directOnly || prior.itemId !== event.itemId || prior.execution?.id !== event.executionId
        || prior.execution.stage !== 'written' || (event.status !== 'succeeded' && event.status !== 'failed')) return;
    const row = next.displayBatch?.rows.find(r => r.itemId === prior.itemId);
    if (!row) return;
    const preview=clipToolText(record.result,PREVIEW_LIMIT);
    if (!preview.trim() || record.completedAt!==event.occurredAt || record.status!==event.status) return;
    Object.assign(row, displayRow(prior,row.number));
    row.resultPreview = preview;
    row.previewTruncated = preview.length!==record.result.length;
    if (hash.test(rootKey) && execution.test(event.executionId)) {
        row.detailRef = {executionId:event.executionId, completedAt:event.occurredAt, rootKey,
            integrity:detailIntegrity(event.executionId,record)};
    }
}

/** The checkpoint's execution records were validated by decodeSnapshot. Reject
 * malformed presentation data separately, including unrecognised fields. */
function only(value: unknown, keys: ReadonlySet<string>): boolean {
    return !!value && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).every(key => keys.has(key));
}

function verified(ref:Ref|undefined):ref is Ref & {integrity:NonNullable<Ref['integrity']>} {
    return !!ref && only(ref,detailKeys) && typeof ref.executionId==='string' && execution.test(ref.executionId)
        && Number.isSafeInteger(ref.completedAt) && ref.completedAt>0 && typeof ref.rootKey==='string' && hash.test(ref.rootKey)
        && !!ref.integrity && only(ref.integrity,proofKeys) && ref.integrity.version===1
        && typeof ref.integrity.sha256==='string' && hash.test(ref.integrity.sha256);
}

/** The old display format rejects unknown nested keys. Store references separately
 * inside the same atomic checkpoint: old readers see the preview but no locator. */
export function encodeCheckpoint(s:QueueSnapshot):string {
    const batch=s.displayBatch;
    if (!batch) return JSON.stringify(s);
    const index:DetailIndex={version:1,batchId:batch.id,atVersion:batch.atVersion,rows:[]};
    const rows=batch.rows.map(row=>{
        if(!row.detailRef)return row;
        const {detailRef,...visible}=row;
        if(verified(detailRef))index.rows.push({itemId:row.itemId,ref:detailRef});
        return visible;
    });
    return JSON.stringify({...s,displayBatch:{...batch,rows},detailIndex:index.rows.length?index:undefined});
}

/** Join only a matching, bounded index to an already validated current batch.
 * No workspace file is read to reconstruct absent or invalid evidence. */
function attachIndex(batch:DisplayBatch,s:QueueSnapshot,index?:DetailIndex):void {
    if(!index || !only(index,indexKeys) || index.version!==1 || index.batchId!==batch.id || index.atVersion!==batch.atVersion
        || !Array.isArray(index.rows) || index.rows.length>batch.rows.length)return;
    const refs=new Map<string,Ref>();
    for(const entry of index.rows){
        if(!only(entry,indexRowKeys) || typeof entry.itemId!=='string' || refs.has(entry.itemId))return;
        refs.set(entry.itemId,entry.ref);
    }
    const items=new Map(s.items.map(item=>[item.itemId,item]));
    for(const row of batch.rows){
        const ref=refs.get(row.itemId), item=items.get(row.itemId);
        if(row.resultPreview && !row.detailRef && verified(ref) && item?.execution?.id===ref.executionId)row.detailRef=ref;
    }
}

function validRow(row: DisplayBatchRow, item: QueueItem): boolean {
    if (!only(row,rowKeys) || row.itemId !== item.itemId || !Number.isSafeInteger(row.number) || row.number < 1
        || typeof row.title !== 'string' || !row.title.trim() || row.title.length > TITLE_LIMIT
        || !Number.isSafeInteger(row.attachmentCount) || row.attachmentCount < 0) return false;
    if (item.text !== undefined && (row.attachmentCount !== (item.attachments?.length ?? 0)
        || row.title !== displayRow(item,row.number).title)) return false;
    const {resultPreview,previewTruncated,detailRef} = row;
    if (resultPreview !== undefined && (typeof resultPreview !== 'string' || resultPreview.length > PREVIEW_LIMIT)) return false;
    if (previewTruncated !== undefined && typeof previewTruncated !== 'boolean') return false;
    if (resultPreview !== undefined || previewTruncated !== undefined || detailRef !== undefined) {
        if ((item.state !== 'succeeded' && item.state !== 'failed') || item.execution?.stage !== 'written'
            || !resultPreview?.trim()) return false;
        if (detailRef !== undefined && (!only(detailRef,detailKeys) || !item.execution || detailRef.executionId !== item.execution.id
            || !Number.isSafeInteger(detailRef.completedAt) || detailRef.completedAt <= 0
            || typeof detailRef.rootKey !== 'string' || !hash.test(detailRef.rootKey))) return false;
        // A legacy locator or invalid proof can never upgrade itself on read.
        if (detailRef && !verified(detailRef)) delete row.detailRef;
    }
    return true;
}

/** Walk the immutable offsets once. Gaps in numbering require removed items;
 * a minimal batch rebuilt from an older writer can omit pre-existing gaps. */
function validBatch(s: QueueSnapshot, batch: DisplayBatch): boolean {
    if (!only(batch,batchKeys) || batch.format !== 1 || batch.atVersion !== s.queueVersion
        || !Number.isSafeInteger(batch.nextNumber) || batch.nextNumber < 2 || batch.nextNumber > s.items.length + 1
        || !Array.isArray(batch.rows) || !batch.rows.length || batch.rows.length > s.items.length) return false;
    let started = false, index = 0, lastNumber = 0, removed = 0;
    for (const item of s.items) {
        if (item.directOnly) continue;
        if (item.itemId === batch.id) started = true;
        if (!started) {
            if (openItem(s,item)) return false;
            continue;
        }
        if (item.state === 'removed') { removed++; continue; }
        const row = batch.rows[index++];
        if (!validRow(row,item) || row.number <= lastNumber || row.number > lastNumber + removed + 1
            || (row.number === 1) !== (item.itemId === batch.id)) return false;
        lastNumber = row.number;
        removed = 0;
    }
    return started && index === batch.rows.length && batch.nextNumber > lastNumber
        && batch.nextNumber <= lastNumber + removed + 1;
}

/** A missing/stale batch cannot prove that any old terminal row belongs to it.
 * Rebuild from live work only, without a migration write or a new execution. */
export function restoreBatch(s: QueueSnapshot): void {
    const disk=s as QueueSnapshot & {detailIndex?:DetailIndex};
    const index=disk.detailIndex;
    delete disk.detailIndex;
    // Older writers may have retained this optional field. Never accept unknown
    // rows, duplicates of the live batch, or a locator from another execution.
    const prior=s.priorResults;
    delete s.priorResults;
    if (Array.isArray(prior) && prior.length && prior.length<=RECENT_RESULT_LIMIT) {
        const boundary=s.items.find(item=>item.itemId===s.displayBatch?.id)?.sequence ?? Infinity;
        const restored=previousRows(s,prior).filter(row=>{
            const position=s.items.find(i=>i.itemId===row.itemId)?.sequence;
            return position!==undefined && position<boundary;
        });
        if (restored.length) s.priorResults=restored;
    }
    if (s.displayBatch && validBatch(s,s.displayBatch)) {
        attachIndex(s.displayBatch,s,index);
        return;
    }
    delete s.displayBatch;
    const live = s.items.filter(item => openItem(s,item));
    if (!live.length) return;
    const batch = newBatch(s,live[0]);
    for (const item of live) batch.rows.push(displayRow(item,batch.nextNumber++));
    s.displayBatch = batch;
}

/** Join display metadata to execution truth without exposing the checkpoint or its history references. */
export interface BatchView {
    id: string;
    rows: Array<Omit<DisplayBatchRow,'detailRef'> & {
        state: Exclude<QueueItem['state'],'removed'> | 'skipped';
        canReadDetail: boolean;
    }>;
    completed: number;
    total: number;
    phase: 'active' | 'complete' | 'ended';
    currentItemId?: string;
}

export function projectBatch(s: QueueSnapshot): BatchView | undefined {
    const batch = s.displayBatch;
    if (!batch || batch.atVersion !== s.queueVersion || !batch.rows.length) return;
    const items = new Map(s.items.map(item => [item.itemId,item]));
    const rows: BatchView['rows'] = [];
    let completed = 0, currentItemId: string | undefined;
    for (const row of batch.rows) {
        const item = items.get(row.itemId);
        if (!item || item.directOnly || item.state === 'removed') return;
        const state = item.state === 'unknown' && s.activeItemId !== item.itemId ? 'skipped' : item.state;
        if (state === 'succeeded') completed++;
        if (openItem(s,item) && (!currentItemId || s.activeItemId === item.itemId)) currentItemId = item.itemId;
        const {itemId,number,title,attachmentCount,resultPreview,previewTruncated} = row;
        rows.push({itemId,number,state,title,attachmentCount,resultPreview,previewTruncated,
            canReadDetail:verified(row.detailRef) && row.detailRef.executionId === item.execution?.id});
    }
    const total = rows.length;
    return {id:batch.id, rows, completed, total, currentItemId,
        phase:currentItemId ? 'active' : completed === total ? 'complete' : 'ended'};
}
