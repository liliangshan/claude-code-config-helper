/** @file One cloud settings session per full config document. All paths and model addresses are host-owned. */
import * as vscode from 'vscode';
import type {ConfigManager} from '../configManager';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {cloudStorage,wakeRetention} from './entry';
import {validDays,type Report} from './retentionStore';
import {CloudError} from './errors';
import {connection,credentials,isId,object} from './config';
import type {CredentialEdit,ProbeResult,PublicProfile,Connection} from './types';
import {promptText} from './settingsText';
import {testStorageConnection} from './connectionTest';

export interface SettingsRequest {
    type:`cloudStorage/${'list'|'save'|'test'|'cancelTest'|'select'|'remove'|'urlFetch'|'previewRetention'|'saveRetention'|'retentionStatus'}`;
    days?:number;
    enabled?:boolean;
    previewId?:string;
    requestId:string;
    revision?:number;
    storageId?:string;
    draft?:Connection;
    keyAction?:'keep'|'clear'|'long-term'|'temporary';
    /** Only for an explicitly requested form test or save. Never echo in results. */
    credentialInput?:{accessKeyId:string;secretAccessKey:string;sessionToken?:string;expiresAtMs?:number};
    testId?:string;
}
interface CatalogView {
    revision:number;
    profiles:PublicProfile[];
    storageId?:string;
    retention?:{enabled:boolean;days:number;capable:boolean;report?:Report;unsafe?:boolean};
    urlFetchEnabled:boolean;
    /** The file switch is projected separately; the image editor cannot grant file access. */
    fileAssistant:import('./types').FileAssistantSnapshot;
}
export interface SettingsReply {
    type:'cloudStorage/result';requestId:string;ok:boolean;state?:CatalogView;error?:string;storageId?:string;
    impact?:{previewId:string;count:number;total:number;bytes:number};
    testId?:string;
    publicRead?:boolean;
    revokedRevision?:number;
}
const conflict=():never=>{throw new CloudError('CONFIG_CONFLICT');};
const invalid=():never=>{throw new CloudError('INVALID_PROFILE');};
const destination=(p:Connection)=>[p.name,p.kind,p.region,p.endpoint,`${p.bucket}/${p.prefix}`].filter(Boolean).join(' · ');

/** A panel configures one host-wide destination, never a folder supplied by the Webview. */
export class CloudSettings implements vscode.Disposable {
    private closed=false;
    private prediction?:{id:string;storageId:string;revision:number;days:number;stamp:string};
    // Per-panel proof: retain neither a credential nor a reusable fingerprint in the Webview.
    private readonly proofKey=randomBytes(32);
    private verified?:ProbeResult & {id:string;stamp:string;until:number};
    private pending?:{requestId:string;controller:AbortController;test:boolean};
    constructor(private readonly manager:ConfigManager,private readonly send:(reply:SettingsReply)=>void,
        private readonly auth=cloudStorage(),private readonly probe=testStorageConnection) {}
    dispose():void {
        this.closed=true;this.pending?.controller.abort();
        this.verified=undefined;this.proofKey.fill(0);
    }
    private text(key:Parameters<typeof promptText>[1]):string {return promptText(this.manager.getResolvedUiLanguage(),key);}
    private async confirm(key:Parameters<typeof promptText>[1],detail:string):Promise<void> {
        const yes=this.text('confirm');
        if (await vscode.window.showWarningMessage(this.text(key),{modal:true,detail},yes)!==yes) throw new CloudError('NOT_CONFIRMED');
    }
    private async snapshot(live:()=>boolean):Promise<CatalogView> {
        const store=this.auth!.store;
        const {revision,profiles,urlFetchEnabled,target,fileAssistant}=await store.settingsSnapshot();
        const state:CatalogView={revision,profiles,urlFetchEnabled,storageId:target?.storageId,fileAssistant};
        if (target && live()) {
            const retention:NonNullable<CatalogView['retention']>={enabled:target.cleanupEnabled,days:target.retentionDays,capable:target.capable};
            if (target.capable) {
                try {
                    const {report,conflicts}=await store.retention.overview(target,target.retentionDays);
                    retention.report=report;
                    if(conflicts) retention.unsafe=true;
                } catch {retention.unsafe=true;retention.capable=false;}
            }
            state.retention=retention;
        }
        if (!live()) throw new CloudError('CLIENT_ABORTED');
        return state;
    }
    private readCredentials({keyAction:action,credentialInput:input}:SettingsRequest):CredentialEdit {
        if (action==='keep' || action==='clear') {
            if (input!==undefined) throw new CloudError('INVALID_CREDENTIALS');
            return {action};
        }
        if (action!=='long-term' && action!=='temporary') return invalid();
        const allowed=action==='temporary' ? ['accessKeyId','secretAccessKey','sessionToken','expiresAtMs'] : ['accessKeyId','secretAccessKey'];
        if (!object(input) || Object.keys(input).some(k=>!allowed.includes(k))) throw new CloudError('INVALID_CREDENTIALS');
        const secret=credentials({...input,mode:action},Date.now());
        if (!/^[a-zA-Z0-9._-]+$/.test(secret.accessKeyId) || /\s/.test(secret.secretAccessKey)
            || (secret.mode==='temporary' && (/\s/.test(secret.sessionToken) || secret.expiresAtMs>8640000000000000))) {
            throw new CloudError('INVALID_CREDENTIALS');
        }
        return {action:'replace',credentials:secret};
    }

    private async retentionAction(m:SettingsRequest,live:()=>boolean) {
        const store=this.auth!.store;
        const save=m.type==='cloudStorage/saveRetention',status=m.type==='cloudStorage/retentionStatus';
        const fields=['type','requestId','revision','storageId',...(!status?['days']:[]),...(save?['enabled','previewId']:[])];
        if(Object.keys(m).some(k=>!fields.includes(k))) return invalid();
        const {target,revision}=await store.settingsSnapshot();
        if(!target || !live() || target.storageId!==m.storageId || revision!==m.revision) return conflict();
        const {storageId}=target;
        if(status) return storageId;
        const {days,enabled}=m;
        if(!validDays(days) || (save && typeof enabled!=='boolean')) return invalid();
        if(!target.capable && (!save || enabled)) throw new CloudError('UNSUPPORTED_TARGET');
        const prior=this.prediction;
        this.prediction=undefined;
        if(!save || (enabled && (!target.cleanupEnabled || days<target.retentionDays))) {
            const {stamp,count,bytes,total}=await store.retention.overview(target,days);
            if(!live()) return conflict();
            if(!save) {
                const previewId=randomUUID();
                this.prediction={id:previewId,storageId,revision,days,stamp};
                return {previewId,count,total,bytes};
            }
            if(!prior || prior.id!==m.previewId || prior.storageId!==storageId || prior.revision!==revision
                || prior.days!==days || prior.stamp!==stamp) return conflict();
            const detail=[this.text('global'),`${this.text('host')}: ${vscode.env.remoteName || this.text('local')}`,
                destination(target.profile),`${this.text('days')}: ${days}`,
                `${this.text('impact')}: ${count} / ${total} (${bytes} B)`,'',this.text('irreversible')].join('\n');
            await this.confirm('cleanup',detail);
            if(!live()) return conflict();
            await store.retention.commitOverview(target,days,stamp,()=>store.setRetention(revision,storageId,true,days,live));
        } else {
            // Disabling never needs a healthy journal. An extension only delays cleanup.
            if(target.cleanupEnabled===enabled && target.retentionDays===days) return storageId;
            await store.setRetention(revision,storageId,enabled!,days,live);
        }
        wakeRetention();
        return storageId;
    }

    private async confirmDestination(profile:PublicProfile):Promise<void> {
        const read=profile.publicRead ? this.text('publicRead')
            : `${this.text('expiry')}: ${profile.signedUrlTtlMinutes}\n${this.text('signedRead')}`;
        await this.confirm('enable',[this.text('global'),`${this.text('host')}: ${vscode.env.remoteName || this.text('local')}`,
            destination(profile),read,this.text(profile.onFailure),'',this.text('scope')].join('\n'));
    }

    private draftStamp(revision:number,id:string|undefined,profile:Connection,edit:CredentialEdit):string {
        // Both inputs have passed the same allowlists and canonicalization on test and save.
        return createHmac('sha256',this.proofKey).update(JSON.stringify([revision,id,profile,edit])).digest('hex');
    }

    private async apply(m:SettingsRequest,signal:AbortSignal,live:()=>boolean,
        result:Pick<SettingsReply,'testId'|'publicRead'|'revokedRevision'>):Promise<string|SettingsReply['impact']> {
        const auth=this.auth!, store=auth.store;
        const testingDraft=m.type==='cloudStorage/test' && m.draft!==undefined;
        if (m.type!=='cloudStorage/save' && (m.testId!==undefined || (!testingDraft && m.credentialInput!==undefined))) return invalid();
        if (m.type==='cloudStorage/list') return;
        if (m.type==='cloudStorage/previewRetention' || m.type==='cloudStorage/saveRetention' || m.type==='cloudStorage/retentionStatus') {
            return this.retentionAction(m,live);
        }
        const view=await store.settingsSnapshot();
        if (!live() || m.revision!==view.revision) return conflict();
        const revision=view.revision;
        if (m.type==='cloudStorage/urlFetch' || m.type==='cloudStorage/select') {
            const select=m.type==='cloudStorage/select';
            const fields=['type','requestId','revision','storageId',...(select ? [] : ['enabled'])];
            if (Object.keys(m).some(k=>!fields.includes(k)) || (!select && typeof m.enabled!=='boolean')
                || ((select || m.storageId!==undefined) && !isId(m.storageId))) return invalid();
            if (!select && !m.enabled) {
                if (m.storageId!==undefined && m.storageId!==view.target?.storageId) return conflict();
                await store.setUrlFetch(revision,false,live);
                return;
            }
            const id=m.storageId ?? view.defaultId;
            const profile=view.profiles.find(p=>p.id===id);
            if (!profile?.tested || !profile.hasCredentials) throw new CloudError('TEST_REQUIRED');
            // Choosing while off does not authorize uploads. A live switch of buckets
            // is as consequential as enabling, including switching to public read.
            if ((!select && !view.urlFetchEnabled) || (view.urlFetchEnabled && view.target?.storageId!==id)) {
                await this.confirmDestination(profile);
            }
            if (!live()) return conflict();
            if (select) await store.select(revision,profile.id,live);
            else await store.setUrlFetch(revision,true,live,profile.id);
            return profile.id;
        }
        const id=m.storageId;
        const profile=view.profiles.find(row=>row.id===id);
        if (m.type==='cloudStorage/save' || testingDraft) {
            if (id!==undefined && (!isId(id) || !profile)) return conflict();
            if (!object(m.draft) || Object.keys(m.draft).some(k=>!['name','kind','region','bucket','prefix','endpoint','addressingStyle','signedUrlTtlMinutes','onFailure'].includes(k))) return invalid();
            const p=connection(m.draft);
            if (p.kind==='aliyun-oss' && (!p.region.startsWith('oss-') || p.region.endsWith('-internal'))) return invalid();
            if ((m.keyAction==='keep' || m.keyAction==='clear') && !profile?.hasCredentials) return invalid();
            const edit=this.readCredentials(m);
            if (!live()) return conflict();
            if (testingDraft) {
                if (edit.action==='clear') return invalid();
                const stamp=this.draftStamp(revision,id,p,edit);
                const access=await this.probe(store,revision,id,{current:live,signal,
                    draft:{profile:p,edit,onRevoked:r=>{result.revokedRevision=r;}}});
                if (!live()) return conflict();
                result.testId=randomUUID();
                result.publicRead=access.publicRead;
                this.verified={id:result.testId,stamp,...access,until:Date.now()+10*60_000};
                return id;
            }
            const proof=this.verified;
            if (m.testId!==undefined && (!proof || proof.id!==m.testId || proof.until<=Date.now()
                || proof.stamp!==this.draftStamp(revision,id,p,edit))) throw new CloudError('TEST_REQUIRED');
            const saved=await store.save(revision,id,p,edit,live,m.testId ? proof : undefined);
            this.verified=undefined;
            return saved.id;
        }
        if (!profile || !isId(id)) return conflict();
        switch (m.type) {
            case 'cloudStorage/test':
                result.publicRead=(await this.probe(store,revision,id,{current:live,signal})).publicRead;
                break;
            case 'cloudStorage/remove':
                await this.confirm('remove',[destination(profile),...(view.target?.storageId===id?[this.text('affected')]:[]),this.text('keep')].join('\n'));
                if (!live()) return conflict();
                await store.remove(revision,id,live);break;
            default:return invalid();
        }
        return id;
    }

    async handle(m:SettingsRequest):Promise<void> {
        if (this.closed || typeof m?.requestId!=='string' || !/^[a-z0-9_-]{1,100}$/i.test(m.requestId)) return;
        const {requestId}=m;
        const result={type:'cloudStorage/result' as const,requestId};
        if (m.type==='cloudStorage/cancelTest') {
            if (this.pending?.test && this.pending.requestId===requestId) this.pending.controller.abort();
            return;
        }
        if (this.pending) {
            if (this.pending.requestId===requestId) return;
            if (!this.pending.test || !this.pending.controller.signal.aborted) {
                this.send({...result,ok:false,error:'CONFIG_CONFLICT'});return;
            }
        }
        const operation={requestId,controller:new AbortController(),test:m.type==='cloudStorage/test'};
        this.pending=operation;
        if (operation.test) this.verified=undefined;
        const live=()=>!this.closed && this.pending===operation && !operation.controller.signal.aborted;
        const probeResult:Pick<SettingsReply,'testId'|'publicRead'|'revokedRevision'>={};
        let response:SettingsReply;
        try {
            if (!this.auth) throw new CloudError('CONFIG_UNAVAILABLE');
            const value=await this.apply(m,operation.controller.signal,live,probeResult);
            if (!live()) throw new CloudError('CLIENT_ABORTED');
            if (probeResult.testId) {
                // Keep the open editor on its original revision. A probe is not a save.
                response={...result,ok:true,testId:probeResult.testId,publicRead:probeResult.publicRead};
            } else {
                const state=await this.snapshot(live);
                if (typeof value==='object' && m.revision!==state.revision) return conflict();
                response={...result,ok:true,state,...(operation.test?{publicRead:probeResult.publicRead}:{}),
                    ...(typeof value==='object'?{impact:value}:{storageId:value})};
            }
        } catch (error) {
            const code=error instanceof CloudError ? error.code : 'CONFIG_UNAVAILABLE';
            response={...result,ok:false,error:code};
            // Only rebase a draft if this very operation invalidated a prior grant.
            if (operation.test && live() && this.auth && (!m.draft || probeResult.revokedRevision!==undefined)) {
                response.state=await this.snapshot(live).catch(()=>undefined);
                if (response.state?.revision===probeResult.revokedRevision) response.revokedRevision=probeResult.revokedRevision;
            }
        }
        if (this.closed || this.pending!==operation) return;
        this.pending=undefined;
        this.send(operation.controller.signal.aborted?{...result,ok:false,error:'CLIENT_ABORTED'}:response);
    }
}
