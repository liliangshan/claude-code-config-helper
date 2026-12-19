/** Only the current desktop queue read may offer an explicit migration of an old unscoped lock. */
import * as path from 'node:path';
import { getExtensionContext } from '../runtime';
import { LockOwnershipError } from '../sharedFiles/ownedFileLock';
import { queueMessage } from './protocol';

/** Describe the actual failure, never an OS path or raw SQLite error, in both desktop hosts. */
export function desktopQueueError(error:unknown):string {
    if (error instanceof LockOwnershipError) {
        if (error.reason==='busy') return '此队列正在使用中，请稍后重试。草稿已保留。';
        if (error.legacy) return '请重开会话确认恢复旧队列。草稿已保留。';
        if (error.reason==='unverified') return '无法确认旧队列归属。记录和草稿已保留。';
        return '无法确认写入权，请重开会话。草稿已保留。';
    }
    if (error instanceof Error && !('code' in error)) return queueMessage(error.message);
    switch ((error as NodeJS.ErrnoException | undefined)?.code) {
        case 'ENOSPC': case 'EDQUOT': return '磁盘空间不足，清理后请重开会话。草稿已保留。';
        case 'EACCES': case 'EPERM': case 'EROFS': return '队列目录不可写，请检查权限。草稿已保留。';
        default: return '队列存储异常，请重开会话核对。草稿已保留。';
    }
}

const prompts=new Set<string>();
/** Do not show dialogs on remote, background or write paths. Never resume or replay a submission here. */
export async function readDesktopQueue<T>(open:()=>Promise<T>, current:()=>boolean):Promise<T> {
    for (let retries=0;;retries++) {
        try { return await open(); }
        catch (error) {
            // A main binding and its queue can each have one pre-upgrade lock.
            if (retries>=2 || !(error instanceof LockOwnershipError) || !error.legacy || !current()) throw error;
            const {file,recover}=error.legacy;
            const ctx=getExtensionContext(), root=ctx?.storageUri;
            if (!root || root.scheme!=='file' || root.authority || !path.isAbsolute(root.fsPath)
                || path.dirname(file)!==path.join(root.fsPath,'chat-queues') || !/^(?:[a-f0-9]{64}|main-bindings\.v1\.json)\.lock$/.test(path.basename(file))
                || prompts.has(file)) throw error;
            const vscode=await import('vscode');
            const valid=()=>current() && getExtensionContext()===ctx && ctx?.storageUri?.fsPath===root.fsPath
                && vscode.workspace.isTrusted && !vscode.env.remoteName;
            if (!valid() || prompts.has(file)) throw error;
            prompts.add(file);
            try {
                const zh=vscode.env.language?.toLowerCase().startsWith('zh');
                const confirm=zh?'确认无人使用并恢复':'Confirm unused and recover';
                const title=zh?'检测到旧版任务队列未正常关闭。':'A previous version left a task queue open.';
                const detail=zh?'请确认这是本机私有存储，其他窗口和电脑均未使用此队列。只移除该旧锁，保留任务和历史，不会自动重发。'
                    :'Confirm this is private local storage and no other window or computer uses the queue. Only this old lock will be removed. Tasks and history are kept, not replayed.';
                if (await vscode.window.showWarningMessage(title,{modal:true,detail},confirm)!==confirm || !valid()) throw error;
                await recover(valid);
                if (!valid()) throw error;
            } finally { prompts.delete(file); }
        }
    }
}
