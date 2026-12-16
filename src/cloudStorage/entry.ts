/** Only an explicit cleanup grant can schedule storage I/O on activation. */
import * as vscode from 'vscode';
import type { ConfigManager } from '../configManager';
import { CloudConfigStore } from './configStore';
import { CloudAuthorization } from './authorization';
import type { CloudAdmission } from './types';
import { CleanupWorker } from './cleanup';
import { CleanupScheduler } from './cleanupScheduler';
import { CloudImageService } from './service';
import { Logger } from '../logger';
import { physicalDirectorySync } from '../sharedFiles/workspaceRoots';

let scheduler:CleanupScheduler|undefined;
export function wakeRetention():void { void scheduler?.wake(); }

let active: CloudAuthorization | undefined;
let images: CloudImageService | undefined;
let draining=Promise.resolve();

/** Both subscription disposal and deactivate can start shutdown. The latter must
 * still await the real outstanding operations, even if disposal ran first. */
export function cloudImages():CloudImageService | undefined { return images; }
export function shutdownCloudStorage():Promise<void> {
    const old=images,worker=scheduler;
    scheduler=undefined;
    images=undefined;
    active=undefined;
    if (old || worker) draining=Promise.all([draining,worker?.dispose(),old?.dispose()]).then(()=>undefined);
    return draining;
}

/** D09 uses the same host-owned repository as both Relay entry points. */
export function cloudStorage(): CloudAuthorization | undefined { return active; }

export function configureCloudStorage(context:vscode.ExtensionContext, manager:ConfigManager):void {
    const storage=context.globalStorageUri?.fsPath;
    void shutdownCloudStorage();
    if (!storage || !context.secrets) return;
    const store=new CloudConfigStore(storage,context.secrets,Date.now,id=>shared.invalidateProfile(id));
    const shared=new CloudImageService({retention:store.retention,diagnostic:summary=>{
        if (manager.getRelayDebugRecordEnabled()) Logger.debug('[cloudStorage] prepare',summary);
    }});
    const service:CloudAuthorization=new CloudAuthorization(store,{
        domain:JSON.stringify([vscode.env.remoteName??'local',storage]),
        trusted:()=>active===service && vscode.workspace.isTrusted===true,
        folders:()=>vscode.workspace.workspaceFolders??[],
        modelCurrent:target=>{
            const p=manager.getProvider(target.providerId);
            return !!p && p.enabled!==false && p.imageTransport!=='inline' && p.baseUrl===target.baseUrl && p.apiType===target.apiType
                && p.updatedAt===target.updatedAt && manager.isModelEnabled(manager.getProviderModel(p.id,target.modelId));
        }
    });
    active=service;
    images=shared;
    const worker=new CleanupWorker(store.retention,{invalidate:(scope,hash,id)=>shared.invalidateObject(scope,hash,id)});
    const background=scheduler=new CleanupScheduler(service,worker,()=>Logger.warn('[cloudStorage] Cleanup check deferred.'));
    background.start();
    const focus=vscode.window.onDidChangeWindowState?.(event=>{if(event.focused)void background.wake();});
    const trust=vscode.workspace.onDidGrantWorkspaceTrust?.(()=>void background.wake());
    // Removed folders may already have disappeared from disk by the time the event arrives.
    const removed=vscode.workspace.onDidChangeWorkspaceFolders?.(event=>{
        for (const folder of event.removed) {
            const root=physicalDirectorySync(folder.uri.fsPath);
            shared.invalidateRoot(root || folder.uri.fsPath);
        }
        void background.wake();
    });
    context.subscriptions.push({dispose(){
        removed?.dispose();focus?.dispose();trust?.dispose();
        if (active===service) void shutdownCloudStorage();
    }});
}

export function captureCloudAdmission(cwd:string, current:()=>boolean, owner?:object): CloudAdmission | undefined {
    const admission=active?.capture(cwd,current,owner);
    return admission && images ? {...admission,images} : undefined;
}
