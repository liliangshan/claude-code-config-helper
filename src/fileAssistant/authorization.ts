/** Host policy for file sharing. File selection and upload intent are checked separately at dispatch. */
import type { CloudConfigStore } from '../cloudStorage/configStore';
import { workspaceIdentity, type CloudHost } from '../cloudStorage/authorization';
import { CloudError } from '../cloudStorage/errors';
import type { FileAssistantSnapshot, FileExtension, FileGrant, FileTargetProbe, WorkspaceIdentity } from '../cloudStorage/types';
import { fileTargetProbe, type FileStorageOptions } from '../cloudStorage/providers/fileStorage';

export interface FileHost extends Pick<CloudHost,'domain'|'folders'|'trusted'> {
    /** The original extension host is still live, even when a workspace loses trust. */
    active(): boolean;
    persistent(): boolean;
}
export type FileRequestScope = Readonly<FileGrant & WorkspaceIdentity & {
    /** Re-resolve the nearest root; a nested folder is never part of its parent's grant. */
    ownsDirectory(directory:string):boolean;
}>;

/** Owns no image grant, credentials, URL cache, task state or model preference. */
export class FileAuthorization {
    constructor(private readonly store: CloudConfigStore, private readonly host: FileHost) {}

    private available(): boolean {
        return this.host.active() && this.host.persistent() && this.host.trusted();
    }

    async fileAssistantSnapshot(): Promise<FileAssistantSnapshot> {
        if (!this.host.active()) throw new CloudError('SCOPE_CHANGED');
        const view = await this.store.fileAssistantSnapshot();
        if (!this.host.active()) throw new CloudError('SCOPE_CHANGED');
        return view;
    }

    /** Selection is local, does not enable uploads, and never asks SecretStorage for a value. */
    async selectFileTarget(revision: number, id: string, current: () => boolean): Promise<void> {
        const live = () => this.available() && current();
        if (!live()) throw new CloudError('SCOPE_CHANGED');
        await this.store.selectFileTarget(revision,id,live);
    }

    /** Only a host-supplied file probe may provide evidence. No result fields come from a settings message. */
    async testFileTarget(revision: number, id: string, current: () => boolean, probe: FileTargetProbe) {
        const live = () => this.available() && current();
        if (!live()) throw new CloudError('SCOPE_CHANGED');
        return this.store.testFileTarget(revision,id,live,probe);
    }

    /** Explicit settings gesture only. Bind cancellation to the catalog commit as well as SDK requests. */
    async probeFileTarget(revision:number, id:string, current:()=>boolean, signal:AbortSignal,
        extensions?:readonly FileExtension[], options?:FileStorageOptions) {
        if (signal.aborted) throw new CloudError('CLIENT_ABORTED');
        try {
            return await this.testFileTarget(revision,id,()=>!signal.aborted && current(),fileTargetProbe(signal,extensions,options));
        } catch (error) {
            if (signal.aborted) throw new CloudError('CLIENT_ABORTED');
            throw error;
        }
    }

    /** Consent concerns the global switch only, not each subsequent user upload. */
    async setFileAssistant(revision: number, enabled: boolean, current: () => boolean,
        confirmEnable?: (view: FileAssistantSnapshot) => Promise<boolean>): Promise<void> {
        const live = () => (enabled ? this.available() : this.host.active()) && current();
        if (!live()) throw new CloudError('SCOPE_CHANGED');
        if (enabled === false) return this.store.setFileAssistant(revision,false,live);
        if (enabled !== true) throw new CloudError('INVALID_PROFILE');
        const view = await this.fileAssistantSnapshot();
        if (view.revision !== revision) throw new CloudError('CONFIG_CONFLICT');
        const {storageId,tested} = view;
        if (!storageId || !tested) throw new CloudError('TEST_REQUIRED');
        const isPublic = tested.access === 'public';
        if (!live()) throw new CloudError('SCOPE_CHANGED');
        if (await confirmEnable?.(view) !== true) throw new CloudError('NOT_CONFIRMED');
        if (!live()) throw new CloudError('SCOPE_CHANGED');
        await this.store.setFileAssistant(revision,true,live,storageId,isPublic);
    }

    /** Pin CLI ownership and the physical folder before the first await. No ambient folder fallback. */
    async captureFileGrant(cwd: string, runCurrent: () => boolean): Promise<FileRequestScope | undefined> {
        if (!this.available() || !runCurrent()) return;
        const owner = workspaceIdentity(this.host,cwd);
        if (!owner) return;
        const current = () => this.available() && runCurrent() && workspaceIdentity(this.host,cwd)?.key === owner.key;
        const grant = await this.store.captureFileGrant(current);
        if (!grant || !current()) return;
        return Object.freeze({...owner,...grant,ownsDirectory:(directory:string)=>
            current() && workspaceIdentity(this.host,directory)?.key===owner.key});
    }
}
