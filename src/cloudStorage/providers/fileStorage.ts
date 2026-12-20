/** File-only adapter. All operations are pinned to one host-supplied object and one grant. */
import { CloudError } from '../errors';
import { positive } from '../config';
import { signingSeconds } from '../signedUrlCache';
import { fileExtensions, filePolicyRevision, type Connection, type CloudCredentials, type FileExtension, type FileGrant, type FileProbeResult, type FileTargetProbe } from '../types';
import { probePair } from '../../fileAssistant/probeSamples';
import { fileHeaders, fileUpload, type FileObject } from '../../fileAssistant/fileObject';
import { openDriver } from './factory';
import { RESPONSE_LIMIT } from './transport';
import { StorageOperations } from './storage';
import type { Existing, FileHeaders, ObjectInfo, ProviderOptions, SignedRead, Transport } from './contracts';

export interface FileStorage {
    putIfAbsent(bytes:Buffer, signal:AbortSignal):Promise<{state:'created'|'exists'; info:ObjectInfo}>;
    inspect(signal:AbortSignal):Promise<Existing>;
    publicUrl(signal:AbortSignal):Promise<string>;
    signRead(distributionEndsAtMs:number, signal:AbortSignal):Promise<SignedRead>;
    dispose():void;
}

export interface FileStorageOptions {
    /** Test injection is internal to the host. Real callers omit it. */
    transport?:Transport;
    timeoutMs?:number;
    putTimeoutMs?:number;
    /** Host-only checkpoint hooks. They can veto a write, never change its key, bytes or headers. */
    beforePut?:()=>Promise<void>;
    afterPut?:(versionId?:string)=>Promise<void>;
    beforeLink?:(info:ObjectInfo)=>Promise<void>;
}

/** The same total clock covers PUT, HEAD, signing and synthetic GETs. */
const FILE_BUDGET_MS=90_000;
const PUT_BUDGET_MS=60_000;
const LINK_LIMIT=4096;

function checkedAddress(value:string):string {
    if (value.length>LINK_LIMIT) throw new CloudError('LINK_TOO_LONG');
    if (/[\s\\<>"`\p{Cc}]/u.test(value)) throw new CloudError('SIGN_FAILED');
    return value;
}

class FileClient extends StorageOperations {
    protected readonly purpose='file' as const;
    private version?:string;
    private readonly headers: FileHeaders;
    constructor(profile:Connection, secret:CloudCredentials, private readonly object:FileObject,
        extensions:readonly FileExtension[], options:ProviderOptions, private readonly putTimeoutMs:number,
        private readonly hooks:Pick<FileStorageOptions,'beforePut'|'afterPut'|'beforeLink'>={}) {
        const headers=fileHeaders(profile.prefix,object,extensions);
        const opened=openDriver(profile,secret);
        super(opened.config,opened.secret,opened.driver,options);
        this.headers=headers;
        this.version=object.versionId;
    }

    protected async beforePut():Promise<void> {await this.hooks.beforePut?.();}

    private match(info:Existing):ObjectInfo {
        const expected=this.object;
        if (info.state!=='present' || info.size!==expected.size || info.sha256!==expected.sha256
            || info.uploadId!==expected.uploadId || info.mime!==this.headers.mime
            || (this.version!==undefined && info.versionId!==this.version)) throw new CloudError('OBJECT_CONFLICT');
        this.version=info.versionId;
        return info;
    }

    async inspectFile(signal:AbortSignal):Promise<Existing> {
        return this.operation(this.object.key,signal,async s=>{
            const info=await this.inspectOwned(this.object.key,s,this.headers);
            return info.state==='missing' ? info : this.match(info);
        });
    }

    /** Only a lost PUT response is a candidate for later reconciliation. Never retry or repeat a failed HEAD. */
    private async put(object:FileObject, bytes:Buffer, signal:AbortSignal) {
        if (signal.aborted) throw new CloudError('CLIENT_ABORTED');
        const upload=fileUpload(object,this.headers,bytes);
        let sent=false;
        try {
            // The probe's second PUT must fail its condition. If it succeeds, report an unsupported
            // target even if the provider also returned a different version for the overwrite.
            return await this.operation(object.key,signal,s=>this.create(upload,s,()=>{sent=true;},object===this.object ? id=>{
                if (this.version && this.version!==id) throw new CloudError('OBJECT_CONFLICT');
                this.version=id;
            } : undefined),this.putTimeoutMs);
        } catch (error) {
            if (sent && error instanceof CloudError && ['STORAGE_TIMEOUT','CLIENT_ABORTED','STORAGE_UNAVAILABLE'].includes(error.code)) {
                throw new CloudError('PUT_UNKNOWN');
            }
            throw error;
        }
    }

    async putIfAbsent(bytes:Buffer, signal:AbortSignal) {
        if (this.object.versionId!==undefined) throw new CloudError('UNSUPPORTED_TARGET');
        const state=await this.put(this.object,bytes,signal);
        await this.hooks.afterPut?.(this.version);
        // Both paths require the exact operation ID, unlike image deduplication by content.
        const info=await this.inspectFile(signal);
        if (info.state==='missing') throw new CloudError('OBJECT_CONFLICT');
        return {state,info};
    }

    async publicUrl(signal:AbortSignal):Promise<string> {
        await this.requireStored(signal);
        return checkedAddress(await this.directAddress(this.object.key,signal));
    }

    private async requireStored(signal:AbortSignal) {
        const info=await this.inspectFile(signal);
        if (info.state!=='present') throw new CloudError('OBJECT_CONFLICT');
        await this.hooks.beforeLink?.(info);
    }

    private async signedLink(end:number,signal:AbortSignal) {
        const now=Date.now();
        if (!positive(end) || end-now<=300_000) throw new CloudError('LINK_TOO_CLOSE_TO_EXPIRY');
        const seconds=Math.min(signingSeconds(this.profile.signedUrlTtlMinutes,this.secret,now),Math.floor((end-now)/1000));
        if (seconds<=300) throw new CloudError('LINK_TOO_CLOSE_TO_EXPIRY');
        const signed=await this.signedAddress(this.object.key,seconds,signal);
        checkedAddress(signed.url);
        if (signed.expiresAtMs>end || signed.expiresAtMs-Date.now()<=300_000 ||
            (this.secret.mode==='temporary' && signed.expiresAtMs>this.secret.expiresAtMs-60_000)) {
            throw new CloudError('LINK_TOO_CLOSE_TO_EXPIRY');
        }
        return signed;
    }

    async signRead(end:number,signal:AbortSignal):Promise<SignedRead> {
        await this.requireStored(signal);
        return this.signedLink(end,signal);
    }

    /** Probe a tiny generated object only. A 200 status, HEAD or a signed URL alone never proves readability. */
    async probe(first:Buffer, second:FileObject, other:Buffer, signal:AbortSignal):Promise<FileProbeResult['access']> {
        const key=this.object.key;
        if (second.key!==key || second.uploadId===this.object.uploadId || second.sha256===this.object.sha256
            || first.length>RESPONSE_LIMIT || other.length>RESPONSE_LIMIT) throw new CloudError('PROBE_FAILED');
        if ((await this.putIfAbsent(first,signal)).state!=='created') throw new CloudError('PROBE_FAILED');
        if (await this.put(second,other,signal)!=='exists') throw new CloudError('UNSUPPORTED_TARGET');
        await this.requireStored(signal);
        const read=(url:string)=>this.operation(key,signal,s=>this.send(key,{method:'GET',url:new URL(url),headers:{}},s));
        let result=await read(checkedAddress(await this.directAddress(key,signal)));
        const anonymous=result.status===200;
        if (!anonymous) {
            if (![401,403].includes(result.status)) throw new CloudError('PROBE_FAILED');
            const signed=await this.signedLink(Date.now()+600_000,signal);
            result=await read(signed.url);
        }
        const h=result.headers;
        if (result.status!==200 || !result.body.equals(first) || h['content-length']!==String(first.length)
            || h['content-type']?.split(';')[0].trim().toLowerCase()!==this.headers.mime
            || h['content-disposition']!==this.headers.disposition) throw new CloudError('PROBE_FAILED');
        return anonymous ? 'public' : 'signed';
    }
}

function budget(options:FileStorageOptions) {
    const limit=options.timeoutMs ?? FILE_BUDGET_MS;
    const put=options.putTimeoutMs ?? PUT_BUDGET_MS;
    if (!positive(limit) || !positive(put)) throw new CloudError('INVALID_PROFILE');
    const deadline=AbortSignal.timeout(Math.min(FILE_BUDGET_MS,limit));
    const run=async <T>(caller:AbortSignal,action:(signal:AbortSignal)=>Promise<T>):Promise<T>=>{
        if (caller.aborted) throw new CloudError('CLIENT_ABORTED');
        if (deadline.aborted) throw new CloudError('STORAGE_TIMEOUT');
        const signal=AbortSignal.any([deadline,caller]);
        try {
            const result=await action(signal);
            signal.throwIfAborted();
            return result;
        } catch (error) {
            if (error instanceof CloudError && error.code==='PUT_UNKNOWN') throw error;
            if (caller.aborted) throw new CloudError('CLIENT_ABORTED');
            if (deadline.aborted) throw new CloudError('STORAGE_TIMEOUT');
            if (error instanceof CloudError) throw error;
            throw new CloudError('STORAGE_UNAVAILABLE');
        }
    };
    return {run,put:Math.min(put,PUT_BUDGET_MS)};
}

/** Only the per-object facade leaves this module. There is no key parameter, generic GET, or cleanup method. */
export async function createFileStorage(grant:FileGrant, identity:FileObject, caller:AbortSignal,
    options:FileStorageOptions={}):Promise<FileStorage> {
    const object=Object.freeze({...identity});
    const {profile,extensions,access,ttlMinutes}=grant;
    if (grant.policyRevision!==filePolicyRevision || grant.storageId!==profile.id || !positive(grant.grantRevision)
        || !positive(grant.testedAt) || !['signed','public'].includes(access)
        || ttlMinutes!==(access==='signed' ? profile.signedUrlTtlMinutes : null)) throw new CloudError('TEST_REQUIRED');
    fileHeaders(profile.prefix,object,extensions);
    const {run,put}=budget(options);
    const secret=await run(caller,async signal=>{
        await grant.assertCurrent();
        signal.throwIfAborted();
        const value=await grant.credentials();
        await grant.assertCurrent();
        return value;
    });
    const client=new FileClient(profile,secret,object,extensions,
        {transport:options.transport,assertCurrent:()=>grant.assertCurrent()},put,
        {beforePut:options.beforePut,afterPut:options.afterPut,beforeLink:options.beforeLink});
    const execute=<T>(signal:AbortSignal,action:(s:AbortSignal)=>Promise<T>)=>run(AbortSignal.any([caller,signal]),action);
    const storage:FileStorage={
        putIfAbsent:(bytes,signal)=>execute(signal,s=>client.putIfAbsent(bytes,s)),
        inspect:signal=>execute(signal,s=>client.inspectFile(s)),
        publicUrl:signal=>execute(signal,s=>{
            if (access!=='public') throw new CloudError('FILE_ACCESS_MISMATCH');
            return client.publicUrl(s);
        }),
        signRead:(end,signal)=>execute(signal,s=>{
            if (access!=='signed') throw new CloudError('FILE_ACCESS_MISMATCH');
            return client.signRead(end,s);
        }),
        dispose:()=>client.dispose()
    };
    return Object.freeze(storage);
}

/** User-requested synthetic connection test. Only fully verified formats can enter the saved policy. */
export function fileTargetProbe(signal:AbortSignal, requested:readonly FileExtension[]=fileExtensions,
    options:FileStorageOptions={}):FileTargetProbe {
    const extensions=Object.freeze([...requested]);
    if (!extensions.length || new Set(extensions).size!==extensions.length || !extensions.every(ext=>fileExtensions.includes(ext))) {
        throw new CloudError('FILE_INVALID');
    }
    return async (profile,secret,assertCurrent)=>{
        const {run,put}=budget(options);
        return run(signal,async current=>{
            let access:FileProbeResult['access']|undefined;
            for (const ext of extensions) {
                current.throwIfAborted();
                await assertCurrent();
                const pair=probePair(profile.prefix,ext);
                const client=new FileClient(profile,secret,pair.original,extensions,{transport:options.transport,assertCurrent},put);
                try {
                    const result=await client.probe(pair.first,pair.second,pair.other,current);
                    if (access && access!==result) throw new CloudError('FILE_ACCESS_MISMATCH');
                    access=result;
                } finally {client.dispose();}
            }
            if (!access) throw new CloudError('PROBE_FAILED');
            return {access,extensions};
        });
    };
}
