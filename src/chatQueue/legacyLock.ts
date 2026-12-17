/** Only the current desktop queue read may offer an explicit migration of an old unscoped lock. */
import * as path from 'node:path';
import { getExtensionContext } from '../runtime';
import { LockOwnershipError } from '../sharedFiles/ownedFileLock';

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
                const title=zh?'检测到重启前的旧版任务队列锁。':'A legacy task queue lock predates this boot.';
                const detail=zh?'请确认这是本机私有存储，其他窗口和电脑均未使用此队列。只移除该旧锁，保留任务和历史，不会自动重发。'
                    :'Confirm this is private local storage and no other window or computer uses the queue. Only this old lock will be removed. Tasks and history are kept, not replayed.';
                if (await vscode.window.showWarningMessage(title,{modal:true,detail},confirm)!==confirm || !valid()) throw error;
                await recover(valid);
                if (!valid()) throw error;
            } finally { prompts.delete(file); }
        }
    }
}
