/** Only an explicit cleanup grant can schedule storage I/O on activation. */
import * as vscode from 'vscode';
import { isAbsolute } from 'node:path';
import { FileAuthorization } from '../fileAssistant/authorization';
import { FileResults } from '../fileAssistant/results';
import { FileAssistantService } from '../fileAssistant/service';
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
let files: FileAuthorization | undefined;
let fileService: FileAssistantService | undefined;
let results: FileResults | undefined;
export function fileResults(): FileResults | undefined {return results;}
export function fileAssistantService(): FileAssistantService | undefined { return fileService; }
export function fileAssistantAuthorization(): FileAuthorization | undefined { return files; }
let images: CloudImageService | undefined;
let draining=Promise.resolve();

/** Both subscription disposal and deactivate can start shutdown. The latter must
 * still await the real outstanding operations, even if disposal ran first. */
export function cloudImages():CloudImageService | undefined { return images; }
export function shutdownCloudStorage():Promise<void> {
    const old=images,worker=scheduler;
    scheduler=undefined;
    images=undefined;
    fileService?.dispose();
    results?.dispose();results=undefined;
    fileService=undefined;
    files=undefined;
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
    const store=new CloudConfigStore(storage,context.secrets,Date.now,id=>shared.invalidateProfile(id),()=>ledger.refresh());
    const shared=new CloudImageService({retention:store.retention,diagnostic:summary=>{
        if (manager.getRelayDebugRecordEnabled()) Logger.debug('[cloudStorage] prepare',summary);
    }});
    const host={
        domain:JSON.stringify([vscode.env.remoteName??'local',storage]),
        trusted:():boolean=>active===service && vscode.workspace.isTrusted===true,
        folders:()=>vscode.workspace.workspaceFolders??[]
    };
    const service:CloudAuthorization=new CloudAuthorization(store,{
        ...host,
        modelCurrent:target=>{
            const p=manager.getProvider(target.providerId);
            return !!p && p.enabled!==false && p.imageTransport!=='inline' && p.baseUrl===target.baseUrl && p.apiType===target.apiType
                && p.updatedAt===target.updatedAt && manager.isModelEnabled(manager.getProviderModel(p.id,target.modelId));
        }
    });
    active=service;
    files=new FileAuthorization(store,{
        ...host,active:()=>active===service,
        persistent:()=>{
            const uri=context.globalStorageUri;
            if (!isAbsolute(storage) || uri.fsPath!==storage || vscode.workspace.workspaceFile?.scheme==='untitled') return false;
            // Desktop VS Code can expose its own on-disk globalStorageUri as vscode-userdata.
            // This exception is for host storage only, not workspace folders or remote UI hosts.
            if (uri.scheme==='vscode-userdata') {
                return vscode.env.uiKind===vscode.UIKind.Desktop && !vscode.env.remoteName && !uri.authority;
            }
            return (uri.scheme==='file' || uri.scheme==='vscode-remote')
                && (!vscode.env.remoteName || context.extension?.extensionKind===vscode.ExtensionKind.Workspace);
        }
    });
    fileService=new FileAssistantService(storage,files,{completed:(event,epoch)=>ledger.completed(event,epoch)});
    const ledger=results=new FileResults(fileService.receipts,files);
    images=shared;
    const worker=new CleanupWorker(store.retention,{invalidate:(scope,hash,id)=>shared.invalidateObject(scope,hash,id)});
    const background=scheduler=new CleanupScheduler(service,worker,()=>Logger.warn('[cloudStorage] Cleanup check deferred.'));
    background.start();
    const focus=vscode.window.onDidChangeWindowState?.(event=>{if(event.focused){ledger.refresh();void background.wake();}});
    const catalogWatcher=vscode.RelativePattern && vscode.workspace.createFileSystemWatcher?.(
        new vscode.RelativePattern(context.globalStorageUri,'cloud-storage/catalog.json'));
    catalogWatcher?.onDidCreate(()=>ledger.refresh());catalogWatcher?.onDidChange(()=>ledger.refresh());catalogWatcher?.onDidDelete(()=>ledger.refresh());
    const trust=vscode.workspace.onDidGrantWorkspaceTrust?.(()=>void background.wake());
    // Removed folders may already have disappeared from disk by the time the event arrives.
    const removed=vscode.workspace.onDidChangeWorkspaceFolders?.(event=>{
        for (const folder of event.removed) {
            const root=physicalDirectorySync(folder.uri.fsPath);
            shared.invalidateRoot(root || folder.uri.fsPath);
        }
        ledger.refresh();
        void background.wake();
    });
    context.subscriptions.push({dispose(){
        catalogWatcher?.dispose();removed?.dispose();focus?.dispose();trust?.dispose();
        if (active===service) void shutdownCloudStorage();
    }});
}

export function captureCloudAdmission(cwd:string, current:()=>boolean, owner?:object): CloudAdmission | undefined {
    const admission=active?.capture(cwd,current,owner);
    return admission && images ? {...admission,images} : undefined;
}
