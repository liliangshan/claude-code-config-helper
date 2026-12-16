/** @file Resolve task history only from a trusted host-owned workspace, never from a Webview path. */
import * as vscode from 'vscode';
import { filesystemFolder, owningFolder, physicalDirectorySync } from '../sharedFiles/workspaceRoots';
import { historyRootKey, readHistory, readHistoryItem, writeHistoryRecord, type HistoryArea, type HistoryWriter, type ResultDetail } from './history';
import type { ChatQueue } from './queue';
import type { QueueMessage, QueueRequest } from './protocol';
import { Logger } from '../logger';

/** Never select the first sibling of an ambiguous multi-root window, or use an arbitrary shell cwd. */
export function historyWorkspace(cwd?: string): string | undefined {
    if (!vscode.workspace.isTrusted) return;
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(filesystemFolder);
    const roots = folders.map(folder => ({folder, cwd:physicalDirectorySync(folder.uri.fsPath)})).filter(r => r.cwd);
    const actual = cwd ? physicalDirectorySync(cwd) : folders.length === 1 ? roots[0]?.cwd : undefined;
    return actual ? owningFolder(roots, actual)?.cwd : undefined;
}

/** Bind when the task is claimed. Changing editor focus during execution must not redirect its result. */
export function captureHistory(cwd: string | undefined, area: HistoryArea): HistoryWriter | undefined {
    const root = historyWorkspace(cwd);
    if (!root) return;
    return {area,rootKey:historyRootKey(root),async write(id,item){
        try {
            if (historyWorkspace(root) === root && item.area===area) await writeHistoryRecord(root,id,item);
        } catch { Logger.warn('[queue] 保存本地任务历史失败，队列结果不受影响。'); }
    }};
}

type Locator=ReturnType<ChatQueue['resultReference']>;
function sameDetail(a:Locator,b:Locator):boolean {
    return !!a && !!b && a.status===b.status && a.preview===b.preview && a.ref.executionId===b.ref.executionId
        && a.ref.completedAt===b.ref.completedAt && a.ref.rootKey===b.ref.rootKey
        && a.ref.integrity.version===b.ref.integrity.version && a.ref.integrity.sha256===b.ref.integrity.sha256;
}

/** Only the opaque IDs come from the caller. Recheck the exact execution after I/O:
 * a sibling advancing is fine, but a new batch, root or owner invalidates the read. */
export async function readQueueResult(queue: ChatQueue, target: {queueId:string; batchId:string; itemId:string; prior?:boolean},
    cwd: () => string | undefined, current: () => boolean): Promise<ResultDetail | null> {
    const {queueId,batchId,itemId,prior} = target;
    try {
        if (!current() || queue.id !== queueId) return null;
        const original = queue.resultReference(batchId,itemId,prior);
        if (!original) return null;
        const root = historyWorkspace(cwd());
        if (!root || historyRootKey(root) !== original.ref.rootKey) return null;
        const detail = await readHistoryItem(root,original.ref,original.status,original.preview);
        if (!detail || !current() || historyWorkspace(cwd()) !== root) return null;
        return sameDetail(original,queue.resultReference(batchId,itemId,prior)) ? detail : null;
    } catch { return null; }
}

/** A desktop detail read is never a queue operation. Capture the request fields before
 * the first await and return only to the presentation that requested this exact row. */
export async function replyQueueResult(request: Extract<QueueRequest, {type:'queue/result'}>,
    queue: ChatQueue | undefined, cwd: () => string | undefined, live: () => boolean,
    reply: (message: Extract<QueueMessage, {type:'queue/resultDetail'}>) => void): Promise<void> {
    const {requestId,queueId,batchId,itemId} = request;
    if (!live() || Object.keys(request).some(key=>!['type','requestId','queueId','batchId','itemId'].includes(key))
        || ![requestId,queueId,batchId,itemId].every(id=>typeof id==='string' && /^[a-zA-Z0-9_:.@-]{1,100}$/.test(id))) return;
    const target = {requestId,queueId,batchId,itemId};
    const original = queue?.id === queueId ? queue.resultReference(batchId,itemId) : undefined;
    if (!queue || !original) {
        reply({type:'queue/resultDetail',...target,detail:null});
        return;
    }
    const detail = await readQueueResult(queue,target,cwd,live);
    if (!live()) return;
    const current = queue.resultReference(batchId,itemId);
    if (!sameDetail(original,current)) return;
    const root=historyWorkspace(cwd());
    reply({type:'queue/resultDetail',...target,detail:root && historyRootKey(root)===original.ref.rootKey ? detail : null});
}

/** Reading history never opens, resumes or wakes a queue. Reply only to the requesting presentation. */
export async function historyPage(request: Extract<QueueRequest, {type:'queue/history'}>, cwd: () => string | undefined,
    reply: (message: QueueMessage) => void): Promise<void> {
    const { requestId, before } = request;
    if (typeof requestId !== 'string' || !requestId || requestId.length > 100) return;
    try {
        const root = historyWorkspace(cwd());
        if (!root) throw Error('No trusted owner');
        const page = await readHistory(root, before);
        if (historyWorkspace(cwd()) !== root) throw Error('Workspace changed');
        reply({type:'queue/historyPage',requestId,page});
    } catch { reply({type:'queue/historyPage',requestId,page:null}); }
}
