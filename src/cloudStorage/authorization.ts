/** Bind cloud access to the CLI admission, trusted physical root and the actual upstream target. */
import type { WorkspaceFolder } from 'vscode';
import { filesystemFolder, owningFolder, physicalDirectorySync } from '../sharedFiles/workspaceRoots';
import { digest, validModelTarget } from './config';
import { CloudError } from './errors';
import type { CloudConfigStore } from './configStore';
import { captureImageSources } from './sourcePaths';
import type { CloudAdmission, CloudRequestScope, ModelTarget, WorkspaceIdentity } from './types';

export interface CloudHost {
    trusted(): boolean;
    folders(): readonly WorkspaceFolder[];
    modelCurrent(target: ModelTarget): boolean;
    /** Distinguish local and remote extension hosts, including separate user profiles. */
    domain: string;
}

/** Never infer consent from editor focus, a session ID or the first open folder. */
export function workspaceIdentity(host: Pick<CloudHost,'trusted'|'folders'|'domain'>, cwd: string): WorkspaceIdentity | undefined {
    if (!host.trusted()) return;
    const actual = physicalDirectorySync(cwd);
    if (!actual) return;
    const roots = host.folders().filter(filesystemFolder).map(folder => ({folder, cwd:physicalDirectorySync(folder.uri.fsPath)}));
    const owner = owningFolder(roots.filter(root => !!root.cwd), actual);
    if (!owner) return;
    const {scheme, authority} = owner.folder.uri;
    return {root:owner.cwd, key:digest([1,host.domain,scheme,authority,owner.cwd])};
}

/** No UI callback receives a secret, secret reference or a caller-selected physical path. */
export class CloudAuthorization {
    constructor(readonly store: CloudConfigStore, private readonly host: CloudHost) {}

    /** Only trusted, currently open roots can be scanned. This is not a list of user permissions. */
    settingsRoots() {
        const roots=new Map<string,WorkspaceIdentity>();
        if (this.host.trusted()) for (const folder of this.host.folders().filter(filesystemFolder)) {
            const owner=workspaceIdentity(this.host,folder.uri.fsPath);
            if (owner) roots.set(owner.key,owner);
        }
        return [...roots.values()];
    }

    async retentionScope(owner:WorkspaceIdentity) {
        return this.store.retentionScope(owner,()=>workspaceIdentity(this.host,owner.root)?.key===owner.key);
    }

    /** Capture starts before any request-body or model lookup await. Resolving a secret is a separate operation. */
    capture(cwd:string, runCurrent:()=>boolean, sourceOwner?:object):CloudAdmission|undefined {
        if (!runCurrent()) return;
        const owner=workspaceIdentity(this.host,cwd);
        if (!owner) return;
        const sourcePaths=sourceOwner ? captureImageSources(sourceOwner,owner.root,this.host.folders()) : undefined;
        const pending=this.store.capture(owner.key).catch(()=>undefined);
        return { bind: async (target,eligible):Promise<CloudRequestScope|undefined>=>{
            if (!eligible) return;
            const {providerId,modelId,apiType,baseUrl,updatedAt}=target;
            const model=Object.freeze({providerId,modelId,apiType,baseUrl,updatedAt});
            const captured=await pending;
            if (!captured || !validModelTarget(model) || !this.host.modelCurrent(model)) return;
            const current=()=>runCurrent() && workspaceIdentity(this.host,cwd)?.key===owner.key && this.host.modelCurrent(model);
            const assertCurrent=async()=>{
                if (!current()) throw new CloudError('SCOPE_CHANGED');
                await captured.assertCurrent();
                if (!current()) throw new CloudError('SCOPE_CHANGED');
            };
            await assertCurrent();
            return Object.freeze({...captured.grant,urlFetchRevision:captured.urlFetchRevision,
                root:owner.root,profile:Object.freeze(captured.profile),model,assertCurrent,sourcePaths,
                credentials:()=>captured.credentials(current)});
        }};
    }
}
