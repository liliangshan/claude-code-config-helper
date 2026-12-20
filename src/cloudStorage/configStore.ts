/** One versioned host-private checkpoint for profiles, grants and URL delivery. */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import * as path from 'node:path';
import { OwnedFileLock, LockOwnershipError } from '../sharedFiles/ownedFileLock';
import { replaceCheckpoint } from '../sharedFiles/checkpoint';
import { readImageConfigBytes, safeDirectory } from '../imageTools/storage';
import { connection, credentials, digest, fingerprint, isDigest, isId, object, positive } from './config';
import { CloudError, cloudFailure } from './errors';
import {RetentionStore} from './retentionStore';
import { fileExtensions, filePolicyRevision, filePrefix, type CloudCredentials, type Connection, type ConnectionSnapshot, type CredentialEdit,
    type FileAssistantSnapshot, type FileExtension, type FileGrant, type FileTargetEvidence, type FileTargetProbe,
    type ProbeResult, type PublicProfile, type WorkspaceGrant } from './types';

interface Profile extends ConnectionSnapshot { account: string; secretRef?: string; tested: boolean; versioned?:boolean }
export interface ProbeDraft {
    profile:Connection;
    edit:CredentialEdit;
    /** A failed recheck of the live target may revoke the existing grant. */
    onRevoked?:(revision:number)=>void;
}
interface Binding extends WorkspaceGrant { workspaceKey: string; enabled: boolean }
type GlobalTarget=Omit<WorkspaceGrant,'workspaceId'>;
interface FileSelection {
    enabled: boolean;
    revision: number;
    storageId: string;
    targetFingerprint: string;
    credentialRevision: number;
    publicAccepted: boolean;
    tested?: FileTargetEvidence;
}
interface Catalog {
    version:1; revision:number; profiles:Profile[]; grants:Binding[];
    fileAssistant?: FileSelection;
    /** Only an explicitly chosen global target can be enabled. Old grants retain IDs, not permissions. */
    globalTarget?:GlobalTarget;
    urlFetchRevision?:number;
    /** Keep the v1 field empty for older hosts. A model-specific approval never authorizes all models. */
    models:[];
}
type Secrets = Pick<import('vscode').SecretStorage,'get'|'store'|'delete'>;
const limit = 1024 * 1024;
const prefix = 'llsccai.cloudStorage.v1.';
const empty = (): Catalog => ({version:1,revision:0,profiles:[],grants:[],models:[]});
const invalid = (): never => { throw new CloudError('CONFIG_UNAVAILABLE'); };
const stale = (): never => { throw new CloudError('CONFIG_CONFLICT'); };

function decode(value:unknown): Catalog {
    if (!object(value) || value.version!==1 || !positive(value.revision) || !Array.isArray(value.profiles)
        || !Array.isArray(value.grants) || !Array.isArray(value.models)) return invalid();
    const revision=value.revision;
    // The old URL switch was limited by folder grants. Do not upgrade it into
    // permission to upload from every trusted project without a new opt-in.
    const urlFetchRevision=value.globalTarget===undefined ? undefined : value.urlFetchRevision;
    if (urlFetchRevision!==undefined && (!positive(urlFetchRevision) || urlFetchRevision>revision)) return invalid();
    const legacyKeys=new Set<string>();
    for (const m of value.models) {
        if (!object(m) || !isDigest(m.key) || !positive(m.revision) || m.revision>revision || legacyKeys.has(m.key)) return invalid();
        legacyKeys.add(m.key);
    }
    const profiles:Profile[]=value.profiles.map((p:unknown)=>{
        if (!object(p) || !isId(p.id) || !isId(p.account) || !positive(p.revision) || p.revision>revision
            || !positive(p.credentialRevision) || p.credentialRevision>p.revision || typeof p.tested!=='boolean'
            || (p.secretRef!==undefined && (typeof p.secretRef!=='string' || !p.secretRef.startsWith(prefix)
                || !isId(p.secretRef.slice(prefix.length)))) || (p.tested && !p.secretRef)) return invalid();
        const c=connection(p), targetFingerprint=fingerprint(c,p.account);
        if (p.targetFingerprint!==targetFingerprint) return invalid();
        return {...c,id:p.id,revision:p.revision,account:p.account,credentialRevision:p.credentialRevision,
            secretRef:p.secretRef,tested:p.tested,targetFingerprint,publicRead:p.tested && p.publicRead===true,
            versioned:p.tested && c.kind!=='s3-compatible' && p.versioned===true};
    });
    const grants:Binding[]=value.grants.map((g:unknown)=>{
        if (!object(g) || !isDigest(g.workspaceKey) || !isId(g.workspaceId) || !isId(g.storageId)
            || !isDigest(g.targetFingerprint) || !positive(g.grantRevision) || g.grantRevision>revision
            || typeof g.enabled!=='boolean' || typeof g.cleanupEnabled!=='boolean' || !positive(g.retentionDays)
            || g.retentionDays>365 || !positive(g.cleanupRevision) || g.cleanupRevision>revision) return invalid();
        return {workspaceKey:g.workspaceKey,workspaceId:g.workspaceId,storageId:g.storageId,targetFingerprint:g.targetFingerprint,
            enabled:g.enabled,grantRevision:g.grantRevision,cleanupEnabled:g.cleanupEnabled,
            retentionDays:g.retentionDays,cleanupRevision:g.cleanupRevision};
    });
    const unique=(keys:string[])=>new Set(keys).size===keys.length;
    if (!unique(profiles.map(p=>p.id)) || !unique(profiles.flatMap(p=>p.secretRef?[p.secretRef]:[]))
        || !unique(grants.map(g=>g.workspaceKey+g.targetFingerprint)) || !unique(grants.map(g=>g.workspaceId))
        || !unique(grants.filter(g=>g.enabled).map(g=>g.workspaceKey))) return invalid();
    // Legacy root grants are namespace hints only. Never let an old version
    // interpret a new global toggle as permission for previously bound roots.
    for (const g of grants) { g.enabled=false;g.cleanupEnabled=false; }
    let globalTarget:GlobalTarget|undefined;
    const g=value.globalTarget;
    if (g!==undefined) {
        if (!object(g) || !isId(g.storageId) || !isDigest(g.targetFingerprint)
            || !positive(g.grantRevision) || g.grantRevision>revision || !positive(g.cleanupRevision)
            || g.cleanupRevision<g.grantRevision || g.cleanupRevision>revision || typeof g.cleanupEnabled!=='boolean'
            || !positive(g.retentionDays) || g.retentionDays>365 || (urlFetchRevision!==undefined && urlFetchRevision<g.grantRevision)) return invalid();
        const selected=profiles.find(p=>p.id===g.storageId && p.targetFingerprint===g.targetFingerprint && p.tested && p.secretRef);
        if (!selected || (g.cleanupEnabled && !selected.versioned)) return invalid();
        globalTarget={storageId:g.storageId,targetFingerprint:g.targetFingerprint,grantRevision:g.grantRevision,
            cleanupEnabled:g.cleanupEnabled,retentionDays:g.retentionDays,cleanupRevision:g.cleanupRevision};
    }
    const fileAssistant=decodeFileSelection(value.fileAssistant,profiles,revision);
    return {version:1,revision,profiles,grants,models:[],globalTarget,urlFetchRevision,fileAssistant};
}

/** A damaged or newer file policy must never make the rest of a v1 catalog unreadable. */
function decodeFileSelection(raw:unknown,profiles:Profile[],revision:number):FileSelection|undefined {
    if (!object(raw) || !isId(raw.storageId) || !positive(raw.revision) || raw.revision>revision
        || typeof raw.enabled!=='boolean' || typeof raw.publicAccepted!=='boolean'
        || Object.keys(raw).some(k=>!['storageId','targetFingerprint','credentialRevision','revision','enabled','publicAccepted','tested'].includes(k))) return;
    const p=profiles.find(item=>item.id===raw.storageId);
    if (!p || !fileEligible(p) || p.targetFingerprint!==raw.targetFingerprint || p.credentialRevision!==raw.credentialRevision
        || raw.revision<p.credentialRevision) return;
    const tested=raw.tested===undefined ? undefined : fileEvidence(raw.tested,p);
    if ((raw.tested!==undefined && !tested) || (raw.enabled && !tested)
        || raw.publicAccepted!==(raw.enabled && tested?.access==='public')) return;
    return {storageId:p.id,targetFingerprint:p.targetFingerprint,credentialRevision:p.credentialRevision,
        revision:raw.revision,enabled:raw.enabled,publicAccepted:raw.publicAccepted,tested};
}

function fileEvidence(value:unknown,p:Profile):FileTargetEvidence|undefined {
    if (!object(value) || value.policyRevision!==filePolicyRevision || !positive(value.testedAt)
        || value.testedAt>8640000000000000 || (value.access!=='public' && value.access!=='signed')
        || value.ttlMinutes!==(value.access==='signed' ? p.signedUrlTtlMinutes : null)
        || Object.keys(value).some(k=>!['policyRevision','testedAt','access','ttlMinutes','extensions'].includes(k))) return;
    const extensions=value.extensions;
    if (!Array.isArray(extensions) || !extensions.length || extensions.length>fileExtensions.length
        || new Set(extensions).size!==extensions.length || !extensions.every((ext):ext is FileExtension=>fileExtensions.includes(ext))) return;
    return {policyRevision:filePolicyRevision,testedAt:value.testedAt,access:value.access,
        ttlMinutes:value.access==='signed' ? p.signedUrlTtlMinutes : null,extensions:Object.freeze([...extensions])};
}

function fileEligible(p:Profile):boolean {
    return p.tested && !!p.secretRef && p.prefix.length+filePrefix.length<=256;
}

/** The file-specific connection cannot accidentally inherit image access or fallback preferences. */
function fileProfile(p:Profile):Readonly<ConnectionSnapshot> {
    return Object.freeze({...connection(p),id:p.id,revision:p.revision,credentialRevision:p.credentialRevision,
        targetFingerprint:p.targetFingerprint,prefix:p.prefix+filePrefix,onFailure:'stop' as const});
}

function fileView(c:Catalog):FileAssistantSnapshot {
    const selected=c.fileAssistant;
    const profiles=c.profiles.filter(fileEligible).map(p=>({id:p.id,name:p.name,kind:p.kind,
        region:p.region,maskedBucket:p.bucket.slice(0,2)+'…'}));
    return {revision:c.revision,enabled:selected?.enabled===true,storageId:selected?.storageId,
        defaultId:selected?.storageId ?? (profiles.length===1 ? profiles[0].id : undefined),
        tested:selected?.tested,profiles};
}

function publicProfile(p:Profile):PublicProfile {
    return {...connection(p),id:p.id,revision:p.revision,hasCredentials:!!p.secretRef,tested:p.tested,
        publicRead:p.publicRead===true,versioned:p.versioned===true};
}
function snapshot(p:Profile):ConnectionSnapshot {
    return {...connection(p),id:p.id,revision:p.revision,targetFingerprint:p.targetFingerprint,
        credentialRevision:p.credentialRevision,publicRead:p.publicRead===true};
}
function verifiedProfile(c:Catalog,id?:string) {
    const verified=c.profiles.filter(p=>p.tested && p.secretRef);
    if (id!==undefined) return verified.find(p=>p.id===id);
    return verified.length===1 ? verified[0] : undefined;
}

/** A single connection is shared, not object keys. Preserve existing indexes and
 * receipt paths; new roots get an opaque, stable ID without a catalog write. */
function approved(c:Catalog,key:string) {
    const target=c.globalTarget;
    if (!target || !isDigest(key)) return;
    const profile=verifiedProfile(c,target.storageId);
    if (!profile || profile.targetFingerprint!==target.targetFingerprint) return;
    const old=c.grants.find(g=>g.workspaceKey===key && g.storageId===target.storageId && g.targetFingerprint===target.targetFingerprint);
    const hash=digest(['cloud-images-v1',key,target.storageId,target.targetFingerprint]);
    const workspaceId=old?.workspaceId ?? [hash.slice(0,8),hash.slice(8,12),hash.slice(12,16),hash.slice(16,20),hash.slice(20,32)].join('-');
    return {grant:{...target,workspaceId},profile:snapshot(profile)};
}

/** Reads never create a directory, resolve a credential or use project storage. Mutations use catalog-wide CAS. */
export class CloudConfigStore {
    readonly retention:RetentionStore;
    constructor(private readonly root:string, private readonly secrets:Secrets, private readonly now:()=>number=Date.now,
        private readonly invalidateProfile?:(id:string)=>void,private readonly onCatalogChange?:()=>void) {this.retention=new RetentionStore(root);}

    private async directory(create:boolean) {
        if (!path.isAbsolute(this.root)) return invalid();
        if (create) await fs.mkdir(this.root,{recursive:true,mode:0o700});
        return safeDirectory(this.root,['cloud-storage'],create);
    }
    private async read():Promise<Catalog> {
        try {
            const file=path.join(await this.directory(false),'catalog.json');
            const stat=await fs.lstat(file);
            if (!stat.isFile() || stat.nlink!==1 || stat.size>limit) return invalid();
            return decode(JSON.parse((await readImageConfigBytes(file,limit)).toString('utf8')));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code==='ENOENT') return empty();
            return invalid();
        }
    }
    async list(workspaceKey?:string) {
        const c=await this.read();
        return {revision:c.revision,profiles:c.profiles.map(publicProfile),
            grant:workspaceKey ? approved(c,workspaceKey)?.grant : undefined};
    }

    /** Host-only snapshot. The settings panel projects it to public fields. */
    async settingsSnapshot() {
        const c=await this.read();
        const profile=verifiedProfile(c,c.globalTarget?.storageId);
        return {revision:c.revision,profiles:c.profiles.map(publicProfile),fileAssistant:fileView(c),urlFetchEnabled:c.urlFetchRevision!==undefined,
            defaultId:profile?.id,target:c.globalTarget && profile ? {...c.globalTarget,profile:snapshot(profile),capable:!!profile.versioned} : undefined};
    }

    /** A preselected single profile is not a saved choice, a file test or an upload grant. */
    async fileAssistantSnapshot():Promise<FileAssistantSnapshot> {
        return fileView(await this.read());
    }

    private fileSelection(c:Catalog,id:string):FileSelection {
        const p=verifiedProfile(c,id);
        if (!p || !fileEligible(p)) throw new CloudError('TEST_REQUIRED');
        return {storageId:p.id,revision:c.revision,enabled:false,publicAccepted:false,
            credentialRevision:p.credentialRevision,targetFingerprint:p.targetFingerprint};
    }

    /** Changing destinations is always an off transition, never an implicit transfer of consent. */
    async selectFileTarget(expected:number,id:string,current:()=>boolean):Promise<void> {
        if (!isId(id)) throw new CloudError('INVALID_PROFILE');
        await this.change(expected,c=>{
            if (c.fileAssistant?.storageId!==id) c.fileAssistant=this.fileSelection(c,id);
        },undefined,current);
    }

    async setFileAssistant(expected:number,enabled:boolean,current:()=>boolean,id?:string,publicAccepted=false):Promise<void> {
        if (typeof enabled!=='boolean' || typeof publicAccepted!=='boolean' || (id!==undefined && !isId(id))) {
            throw new CloudError('INVALID_PROFILE');
        }
        await this.change(expected,c=>{
            const selected=c.fileAssistant;
            if (enabled) {
                if (!id || selected?.storageId!==id || !selected.tested) throw new CloudError('TEST_REQUIRED');
                if ((selected.tested.access==='public')!==publicAccepted) throw new CloudError('NOT_CONFIRMED');
            } else if (id!==undefined && selected?.storageId!==id) return stale();
            if (selected) {
                selected.enabled=enabled;
                selected.publicAccepted=enabled && publicAccepted;
                selected.revision=c.revision;
            }
        },undefined,current);
    }

    /** Revoke old evidence before probing, without holding the catalog lock across secret or network I/O.
     * A failed, cancelled or interrupted retest therefore cannot silently leave the prior grant active. */
    async testFileTarget(expected:number,id:string,current:()=>boolean,probe:FileTargetProbe):Promise<FileTargetEvidence> {
        if (!isId(id) || typeof probe!=='function') throw new CloudError('INVALID_PROFILE');
        if (!current()) throw new CloudError('SCOPE_CHANGED');
        const {profile,revision}=await this.change(expected,c=>{
            c.fileAssistant=this.fileSelection(c,id);
            return {profile:verifiedProfile(c,id)!,revision:c.revision};
        },undefined,current);
        const assertCurrent=async()=>{
            const c=await this.read();
            if (c.revision!==revision || c.fileAssistant?.storageId!==id || c.fileAssistant.revision!==revision
                || !c.profiles.some(p=>p.id===id && p.secretRef===profile.secretRef && p.targetFingerprint===profile.targetFingerprint)) return stale();
            if (!current()) throw new CloudError('SCOPE_CHANGED');
        };
        await assertCurrent();
        const secret=await this.resolveSecret(profile);
        await assertCurrent();
        let result:FileTargetEvidence|undefined;
        try {
            const measured=await probe(fileProfile(profile),secret,assertCurrent);
            result=fileEvidence({policyRevision:filePolicyRevision,testedAt:this.now(),access:measured.access,
                extensions:measured.extensions,ttlMinutes:measured.access==='signed' ? profile.signedUrlTtlMinutes : null},profile);
        } catch (error) {
            throw error instanceof CloudError ? error : new CloudError('PROBE_FAILED');
        }
        if (!result) throw new CloudError('PROBE_FAILED');
        await assertCurrent();
        if (secret.mode==='temporary' && this.now()>=secret.expiresAtMs) throw new CloudError('CREDENTIAL_EXPIRED');
        const tested=result;
        return this.change(revision,c=>{
            const selected=c.fileAssistant;
            if (selected?.storageId!==id || selected.revision!==revision || selected.enabled) return stale();
            selected.tested=tested;
            selected.revision=c.revision;
            return tested;
        },undefined,current);
    }

    /** On a failed publication, keep the old secret. A failed GC does not undo an atomic rename. */
    private async change<T>(expected:number, apply:(catalog:Catalog)=>T, replacement?:{ref:string;value:string},
        current:()=>boolean=()=>true):Promise<T> {
        let lock:OwnedFileLock|undefined, pending:string|undefined;
        try {
            const directory=await this.directory(true);
            lock=new OwnedFileLock(path.join(directory,'catalog.lock'));
            await lock.acquire();
            const c=await this.read();
            if (expected!==c.revision) return stale();
            const previous=c.profiles.flatMap(p=>p.secretRef?[p.secretRef]:[]);
            const revisions=new Map(c.profiles.map(p=>[p.id,p.revision]));
            const activeId=c.urlFetchRevision!==undefined ? c.globalTarget?.storageId : undefined;
            c.revision++;
            const result=apply(c);
            const body=JSON.stringify(decode(c));
            if (Buffer.byteLength(body)>limit) return invalid();
            if (replacement) {
                pending=replacement.ref;
                try { await this.secrets.store(replacement.ref,replacement.value); }
                catch { throw new CloudError('SECRET_UNAVAILABLE'); }
            }
            await lock.check();
            if (await this.directory(false)!==directory || !current()) throw new CloudError('SCOPE_CHANGED');
            await replaceCheckpoint(path.join(directory,'catalog.json'),body,async()=>{
                await lock!.check();
                if (!current()) throw new CloudError('SCOPE_CHANGED');
            });
            pending=undefined;
            try {this.onCatalogChange?.();} catch { /* Observers cannot roll back a committed revision. */ }
            // Only invalidate the affected connection after publication. Never roll back
            // a committed catalog because an in-memory observer failed.
            if (this.invalidateProfile) for (const [id,revision] of revisions) {
                if ((id===activeId && (!c.urlFetchRevision || c.globalTarget?.storageId!==id))
                    || !c.profiles.some(p=>p.id===id && p.revision===revision)) {
                    try { this.invalidateProfile(id); } catch { /* request guards independently re-read the catalog */ }
                }
            }
            for (const ref of previous) if (!c.profiles.some(p=>p.secretRef===ref)) await this.discard(ref);
            return result;
        } catch (error) {
            if (pending) await this.discard(pending);
            if (error instanceof LockOwnershipError) return stale();
            throw cloudFailure(error);
        } finally { await lock?.release().catch(()=>{}); }
    }

    private async discard(ref:string):Promise<void> {
        try { await this.secrets.delete(ref); } catch { /* Unreferenced only; never log secret-store errors. */ }
    }

    /** Save is local. Only the host can supply a matching, successful probe result. */
    async save(expected:number, id:string|undefined, draft:unknown, edit:CredentialEdit, current:()=>boolean=()=>true,
        verified?:ProbeResult):Promise<PublicProfile> {
        const next=connection(draft);
        if (!edit || !['keep','clear','replace'].includes(edit.action)) throw new CloudError('INVALID_CREDENTIALS');
        const replacement=edit.action==='replace' ? {ref:prefix+randomUUID(),
            value:JSON.stringify(credentials(edit.credentials,this.now()))} : undefined;
        const keep=edit.action==='keep';
        return this.change(expected,c=>{
            const old=c.profiles.find(p=>p.id===id);
            if (id!==undefined && !old) return stale();
            // Never let a renamed endpoint receive the previous endpoint's secret.
            if (keep && old?.secretRef && (next.kind!==old.kind || next.endpoint!==old.endpoint)) {
                throw new CloudError('INVALID_CREDENTIALS');
            }
            const account=keep && old ? old.account : randomUUID();
            const targetFingerprint=fingerprint(next,account);
            const unchanged=old?.targetFingerprint===targetFingerprint;
            const profile:Profile={...next,id:old?.id??randomUUID(),revision:c.revision,account,targetFingerprint,
                secretRef:keep ? old?.secretRef : replacement?.ref,
                credentialRevision:keep && old ? old.credentialRevision : c.revision,
                tested:!!verified || (unchanged && !!old?.tested),
                publicRead:verified ? verified.publicRead===true : unchanged && !!old?.publicRead,
                versioned:verified ? next.kind!=='s3-compatible' && verified.versioned : unchanged && !!old?.versioned};
            if (!unchanged) this.disable(c,profile.id);
            else {
                if (verified && !profile.versioned) this.disableCleanup(c,profile.id);
                if (old && (old.signedUrlTtlMinutes!==profile.signedUrlTtlMinutes || old.publicRead!==profile.publicRead)) {
                    this.disableFiles(c,profile.id);
                }
            }
            if (old) c.profiles[c.profiles.indexOf(old)]=profile;
            else c.profiles.push(profile);
            return publicProfile(profile);
        },replacement,current);
    }

    private disableFiles(c:Catalog,id:string):void {
        if (c.fileAssistant?.storageId===id) delete c.fileAssistant;
    }
    private disable(c:Catalog,id:string):void {
        this.disableFiles(c,id);
        if (c.globalTarget?.storageId!==id) return;
        delete c.globalTarget;
        delete c.urlFetchRevision;
    }
    async remove(expected:number,id:string,current:()=>boolean=()=>true):Promise<void> {
        return this.change(expected,c=>{
            const index=c.profiles.findIndex(p=>p.id===id);
            if (index<0) return stale();
            c.profiles.splice(index,1);
            this.disable(c,id);
        },undefined,current);
    }

    private async resolveSecret(profile:Profile):Promise<CloudCredentials> {
        if (!profile.secretRef) throw new CloudError('SECRET_UNAVAILABLE');
        let value:unknown;
        try { value=JSON.parse(await this.secrets.get(profile.secretRef)??''); }
        catch { throw new CloudError('SECRET_UNAVAILABLE'); }
        return credentials(value,this.now());
    }

    private disableCleanup(c:Catalog,id:string):void {
        const grant=c.globalTarget;
        if (grant?.storageId===id && grant.cleanupEnabled) {
            grant.cleanupEnabled=false;
            grant.cleanupRevision=c.revision;
        }
    }

    /** Draft tests never write new credentials or publish a verified profile. A failed
     * recheck of the existing live target must still invalidate its grants. */
    async testConnection(expected:number,id:string|undefined,current:()=>boolean,
        probe:(profile:Readonly<Connection>,secret:CloudCredentials,assertCurrent:()=>Promise<void>)=>Promise<ProbeResult>,
        draft?:ProbeDraft):Promise<ProbeResult> {
        const initial=await this.read();
        const profile=initial.profiles.find(p=>p.id===id);
        if (initial.revision!==expected || !current() || (id!==undefined && !profile)) return stale();
        const target=draft ? connection(draft.profile) : profile && snapshot(profile);
        if (!target || draft?.edit.action==='clear') throw new CloudError('INVALID_PROFILE');
        const replacement=draft?.edit.action==='replace' ? draft.edit.credentials : undefined;
        if (!replacement && (!profile?.secretRef || target.kind!==profile.kind || target.endpoint!==profile.endpoint)) {
            throw new CloudError('INVALID_CREDENTIALS');
        }
        const assertCurrent=async()=>{
            const latest=await this.read();
            if (!current() || latest.revision!==expected || (profile && !latest.profiles.some(p=>p.id===id && p.secretRef===profile.secretRef))) stale();
        };
        let result:ProbeResult;
        try {
            const secret=replacement ? credentials(replacement,this.now()) : await this.resolveSecret(profile!);
            await assertCurrent();
            const measured=await probe(Object.freeze(target),secret,assertCurrent);
            result={versioned:measured.versioned===true && target.kind!=='s3-compatible',publicRead:measured.publicRead===true};
        } catch (error) {
            // Only a failed recheck of this exact saved target and credential can revoke a grant.
            if (profile?.tested && current() && !replacement && fingerprint(target,profile.account)===profile.targetFingerprint) {
                const revision=await this.change(expected,c=>{
                    const row=c.profiles.find(p=>p.id===id);
                    if (!row || row.revision!==profile.revision || row.secretRef!==profile.secretRef) return stale();
                    row.tested=false; row.publicRead=false; row.versioned=false; row.revision=c.revision;
                    this.disable(c,row.id);
                    return c.revision;
                },undefined,current);
                draft?.onRevoked?.(revision);
            }
            throw cloudFailure(error);
        }
        await assertCurrent();
        if (draft) return result;
        if (!profile) return stale();
        await this.change(expected,c=>{
            const row=c.profiles.find(p=>p.id===id);
            if (!row || row.secretRef!==profile.secretRef) return stale();
            if (row.publicRead!==result.publicRead) this.disableFiles(c,row.id);
            row.tested=true; row.revision=c.revision;row.versioned=result.versioned;row.publicRead=result.publicRead;
            if (!result.versioned) this.disableCleanup(c,row.id);
        },undefined,current);
        return result;
    }

    /** Selecting a destination never enables uploads by itself. Switching an
     * enabled destination rotates its generation and never carries DELETE rights. */
    private choose(c:Catalog,id?:string):void {
        const profile=verifiedProfile(c,id ?? c.globalTarget?.storageId);
        if (!profile) throw new CloudError('TEST_REQUIRED');
        if (c.globalTarget?.storageId===profile.id) return;
        c.globalTarget={storageId:profile.id,targetFingerprint:profile.targetFingerprint,
            grantRevision:c.revision,cleanupEnabled:false,retentionDays:7,cleanupRevision:c.revision};
        if(c.urlFetchRevision!==undefined) c.urlFetchRevision=c.revision;
    }

    async select(expected:number,id:string,current:()=>boolean):Promise<void> {
        if(!isId(id)) throw new CloudError('INVALID_PROFILE');
        await this.change(expected,c=>this.choose(c,id),undefined,current);
    }

    /** One explicit switch covers every trusted root, including roots opened later. */
    async setUrlFetch(expected:number,enabled:boolean,current:()=>boolean,id?:string):Promise<void> {
        if (typeof enabled!=='boolean') throw new CloudError('INVALID_PROFILE');
        await this.change(expected,c=>{
            if (!enabled) {delete c.urlFetchRevision;return;}
            this.choose(c,id);
            c.urlFetchRevision ??= c.revision;
        },undefined,current);
    }

    /** Atomic replacement changes the file identity. Capture it before the first await,
     * so an approval published during request parsing cannot authorize that older request. */
    private catalogIdentity():string|undefined {
        try {
            const dir=path.join(this.root,'cloud-storage');
            if (!path.isAbsolute(this.root) || !lstatSync(dir).isDirectory()) return;
            const stat=lstatSync(path.join(dir,'catalog.json'),{bigint:true});
            if (!stat.isFile() || stat.nlink!==1n || stat.size>BigInt(limit)) return;
            return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.size}`;
        } catch { return; }
    }

    /** Capture independently of image selection, model eligibility and retention. No secrets are read here. */
    async captureFileGrant(current:()=>boolean):Promise<FileGrant|undefined> {
        if (!current()) return;
        const identity=this.catalogIdentity();
        if (!identity) return;
        const initial=await this.read();
        const selected=initial.fileAssistant;
        if (!selected?.enabled || !selected.tested || !current() || identity!==this.catalogIdentity()) return;
        const profile=verifiedProfile(initial,selected.storageId)!;
        const checked=async()=>{
            if (!current()) throw new CloudError('SCOPE_CHANGED');
            const live=await this.read();
            const state=live.fileAssistant;
            const row=live.profiles.find(p=>p.id===selected.storageId);
            if (!current() || !state?.enabled || !row || state.revision!==selected.revision
                || state.storageId!==selected.storageId || state.targetFingerprint!==selected.targetFingerprint
                || state.credentialRevision!==selected.credentialRevision || row.secretRef!==profile.secretRef
                || row.signedUrlTtlMinutes!==profile.signedUrlTtlMinutes || row.publicRead!==profile.publicRead
                || JSON.stringify(state.tested)!==JSON.stringify(selected.tested)) throw new CloudError('SCOPE_CHANGED');
            return row;
        };
        return Object.freeze({...selected.tested,storageId:selected.storageId,grantRevision:selected.revision,
            profile:fileProfile(profile),assertCurrent:async()=>{await checked();},credentials:async()=>{
                const row=await checked();
                if (!current()) throw new CloudError('SCOPE_CHANGED');
                const secret=await this.resolveSecret(row);
                await checked();
                return secret;
            }});
    }

    /** Scope for one currently open, trusted root. URL delivery never grants DELETE. */
    async retentionScope(owner:import('./types').WorkspaceIdentity,current:()=>boolean) {
        const original=await this.read(),bound=approved(original,owner.key);
        if (!bound || !current()) return;
        const {profile,grant}=bound;
        const capable=original.profiles.some(p=>p.id===profile.id && p.versioned===true && p.kind!=='s3-compatible');
        const check=async()=>{
            const catalog=await this.read(),live=approved(catalog,owner.key);
            if(!current() || !live || live.grant.workspaceId!==grant.workspaceId || live.grant.grantRevision!==grant.grantRevision
                || live.grant.cleanupRevision!==grant.cleanupRevision || live.grant.cleanupEnabled!==grant.cleanupEnabled
                || live.grant.retentionDays!==grant.retentionDays || live.profile.id!==profile.id || live.profile.revision!==profile.revision
                || live.profile.targetFingerprint!==profile.targetFingerprint) throw new CloudError('SCOPE_CHANGED');
            return catalog.profiles.find(p=>p.id===profile.id)!;
        };
        return Object.freeze({...grant,root:owner.root,profile:Object.freeze(profile),capable,revision:original.revision,
            assertCurrent:async()=>{await check();},credentials:async()=>{
                const p=await check();
                if (!grant.cleanupEnabled || !capable || !p.versioned) throw new CloudError('GRANT_REVOKED');
                const secret=await this.resolveSecret(p);await check();return secret;
            }});
    }

    async setRetention(expected:number,storageId:string,enabled:boolean,days:number,current:()=>boolean):Promise<void> {
        if(typeof enabled!=='boolean' || !positive(days) || days>365) throw new CloudError('INVALID_PROFILE');
        await this.change(expected,c=>{
            const grant=c.globalTarget;
            if (!grant || grant.storageId!==storageId || !current()) return stale();
            if (enabled && !c.profiles.some(p=>p.id===storageId && p.versioned && p.kind!=='s3-compatible')) throw new CloudError('UNSUPPORTED_TARGET');
            grant.cleanupEnabled=enabled;grant.retentionDays=days;grant.cleanupRevision=c.revision;
        },undefined,current);
    }

    /** Capture before the body is consumed. A later grant must not authorize an already admitted request. */
    async capture(key:string) {
        const identity=this.catalogIdentity();
        if (!identity) return;
        const c=await this.read(), active=approved(c,key);
        const urlFetchRevision=c.urlFetchRevision;
        if (!active || urlFetchRevision===undefined || this.catalogIdentity()!==identity) return;
        // An off/on cycle or switching away and back must not revive an older request.
        const checked=async()=>{
            const latest=await this.read(), live=approved(latest,key);
            if (!live || live.grant.workspaceId!==active.grant.workspaceId || latest.urlFetchRevision!==urlFetchRevision
                || live.grant.cleanupRevision!==active.grant.cleanupRevision
                || live.grant.grantRevision!==active.grant.grantRevision || live.profile.id!==active.profile.id
                || live.profile.targetFingerprint!==active.profile.targetFingerprint || live.profile.revision!==active.profile.revision) {
                throw new CloudError('SCOPE_CHANGED');
            }
            return latest.profiles.find(p=>p.id===active.profile.id)!;
        };
        return {...active,urlFetchRevision,
            assertCurrent:async()=>{await checked();},
            credentials:async(current:()=>boolean)=>{
                const profile=await checked();
                if (!current()) throw new CloudError('SCOPE_CHANGED');
                const secret=await this.resolveSecret(profile);
                await checked();
                if (!current()) throw new CloudError('SCOPE_CHANGED');
                return secret;
            }};
    }
}
