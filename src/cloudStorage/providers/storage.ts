/** @file Shared policy for conditional creation, metadata checks and temporary read links. */
import { createHash } from 'node:crypto';
import { isDigest, isId, positive } from '../config';
import { CloudError } from '../errors';
import { filePrefix, type CloudCredentials, type Connection, type ProbeResult } from '../types';
import { metadataPrefix, exactVersion, type DeleteCandidate, type Driver, type Existing, type ObjectInfo, type ObjectStorage,
    type FileHeaders, type ProviderOptions, type SignedRead, type StorageReply, type StorageRequest, type Upload, type WireUpload } from './contracts';
import { checkAddress, httpsTransport, RESPONSE_LIMIT } from './transport';

const formats = new Set(['image/jpeg','image/png','image/gif','image/webp']);
const conflict = ():never => { throw new CloudError('OBJECT_CONFLICT'); };
const unsupported = ():never => { throw new CloudError('UNSUPPORTED_TARGET'); };

/** Read only the provider error identifier; never retain XML, exception strings or URLs. */
function responseCode(reply: StorageReply): string {
    const headers = reply.headers;
    const value = headers['x-amz-error-code'] ?? headers['x-cos-error-code'] ?? headers['x-oss-error-code']
        ?? /<Code>\s*([A-Za-z0-9_-]{1,64})\s*<\/Code>/.exec(reply.body.toString('utf8'))?.[1];
    return value ?? '';
}

function rejectResponse(reply: StorageReply, put = false): never {
    const code = responseCode(reply);
    if (['InvalidAccessKeyId','InvalidAccessKey','InvalidSecretId','InvalidToken','SignatureDoesNotMatch','InvalidSecurityToken'].includes(code)) throw new CloudError('INVALID_CREDENTIALS');
    if (['NoSuchBucket','InvalidBucketName'].includes(code)) throw new CloudError('BUCKET_NOT_FOUND');
    if (['PermanentRedirect','AuthorizationHeaderMalformed','InvalidRegion','InvalidBucketRegion','IncorrectEndpoint'].includes(code)) throw new CloudError('REGION_MISMATCH');
    if ((reply.status >= 300 && reply.status < 400) || code==='NotImplemented') return unsupported();
    if (['ExpiredToken','ExpiredTokenException','SecurityTokenExpired'].includes(code)) throw new CloudError('CREDENTIAL_EXPIRED');
    if ([401,403].includes(reply.status)) throw new CloudError('ACCESS_DENIED');
    if ([409,412].includes(reply.status)) return conflict();
    if (put && (reply.status === 408 || reply.status >= 500 || reply.status < 300)) throw new CloudError('PUT_UNKNOWN');
    throw new CloudError('STORAGE_UNAVAILABLE');
}

/** Existing objects require verifiable metadata. ETags are not content digests. */
export function verifyObject(info: Existing, input: Pick<WireUpload,'sha256'|'bytes'|'mime'>, uploadId?:string): ObjectInfo {
    if (info.state !== 'present' || info.size !== input.bytes.length || info.sha256 !== input.sha256
        || info.mime !== input.mime || (uploadId !== undefined && info.uploadId !== uploadId)) return conflict();
    return info;
}

function metadata(reply: StorageReply, prefix: string, file?:FileHeaders): ObjectInfo {
    const h=reply.headers;
    const mime=(h['content-type']??'').split(';')[0].trim().toLowerCase();
    const sha256=h[prefix+'meta-llsoai-sha256'];
    const uploadId=h[prefix+'meta-llsoai-upload-id'];
    const size=Number(h['content-length']);
    if (!/^\d+$/.test(h['content-length']) || !positive(size) || !isDigest(sha256)
        || (uploadId!==undefined && !isId(uploadId))) return conflict();
    if (file) {
        if (!uploadId || mime!==file.mime || h['content-disposition']!==file.disposition) return conflict();
    } else if (!formats.has(mime)) return conflict();
    const modified=Date.parse(h['last-modified']);
    const version=h[prefix+'version-id'];
    if (file && version!==undefined && version!=='null' && !exactVersion(version)) return conflict();
    return {state:'present',size,mime,sha256,uploadId,
        versionId:version && version!=='null' ? version : undefined, etag:h.etag,
        serverMs:positive(Date.parse(h.date)) ? Date.parse(h.date) : undefined,
        lastModifiedMs:positive(modified) ? modified : undefined};
}

/** Read the actual signature window, including the COS signer's one-second offset. */
function signedWindow(url: URL, prefix:string, ttl:number): SignedRead {
    const query=url.searchParams;
    let issuedAtMs:number, expiresAtMs:number;
    if (prefix==='x-cos-') {
        const times=query.get('q-sign-time')?.split(';');
        if (!query.get('q-signature') || times?.length!==2) throw new CloudError('SIGN_FAILED');
        issuedAtMs=Number(times[0])*1000;
        expiresAtMs=Number(times[1])*1000;
    } else {
        const aws=prefix==='x-amz-';
        const date=query.get(aws?'X-Amz-Date':'x-oss-date')??'';
        const seconds=Number(query.get(aws?'X-Amz-Expires':'x-oss-expires'));
        if (!query.get(aws?'X-Amz-Signature':'x-oss-signature') || !/^\d{8}T\d{6}Z$/.test(date)) throw new CloudError('SIGN_FAILED');
        issuedAtMs=Date.parse(date.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'));
        expiresAtMs=issuedAtMs+seconds*1000;
    }
    if (!positive(issuedAtMs) || expiresAtMs-issuedAtMs!==ttl*1000 || expiresAtMs<=Date.now()) throw new CloudError('SIGN_FAILED');
    return {url:url.href,issuedAtMs,expiresAtMs};
}

/** One instance owns one immutable target and one explicit credential generation. */
export abstract class StorageOperations {
    protected abstract readonly purpose:'image'|'file';
    private readonly closed = new AbortController();
    protected readonly prefix: string;
    private readonly transport: NonNullable<ProviderOptions['transport']>;
    constructor(protected readonly profile: Readonly<Connection>, protected readonly secret: Readonly<CloudCredentials>,
        protected readonly driver: Driver, protected readonly options: ProviderOptions) {
        this.prefix = metadataPrefix(profile.kind);
        // The retention worker also issues ordinary HEADs. Keep its entire client public-only.
        this.transport = options.transport ?? ((input, signal) =>
            httpsTransport(input, signal, options.authorizeDelete ? undefined : profile.kind));
    }
    dispose():void {
        if (this.closed.signal.aborted) return;
        this.closed.abort();
        this.driver.dispose();
    }

    protected async operation<T>(key:string, caller:AbortSignal, action:(signal:AbortSignal)=>Promise<T>,putBudgetMs?:number):Promise<T> {
        if (!key.startsWith(this.profile.prefix) || key.length > 1024 || key.length <= this.profile.prefix.length
            || (this.purpose==='image' && ('/'+key).includes('/'+filePrefix))
            || key.split('/').some(part=> !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part))) return unsupported();
        const timeout = new AbortController();
        const budget = this.purpose==='file' && putBudgetMs!==undefined ? Math.min(60000,putBudgetMs) : 15000;
        const timer = setTimeout(()=>timeout.abort(),Math.max(1,Math.min(budget,this.options.timeoutMs ?? budget)));
        const signal = AbortSignal.any([caller,this.closed.signal,timeout.signal]);
        try {
            await this.guard(signal);
            const result=await action(signal);
            await this.guard(signal);
            return result;
        } catch (error) {
            if (caller.aborted || this.closed.signal.aborted) throw new CloudError('CLIENT_ABORTED');
            if (timeout.signal.aborted) throw new CloudError('STORAGE_TIMEOUT');
            if (error instanceof CloudError) throw error;
            throw new CloudError('STORAGE_UNAVAILABLE');
        } finally { clearTimeout(timer); }
    }

    private async guard(signal:AbortSignal):Promise<void> {
        signal.throwIfAborted();
        try { await this.options.assertCurrent?.(); }
        catch (error) { throw error instanceof CloudError ? error : new CloudError('SCOPE_CHANGED'); }
        signal.throwIfAborted();
        if (this.secret.mode==='temporary' && this.secret.expiresAtMs<=Date.now()) throw new CloudError('CREDENTIAL_EXPIRED');
    }

    protected async beforePut():Promise<void> { /* File transfers add a last-moment snapshot check. */ }

    protected async send(key:string, request:StorageRequest, signal:AbortSignal, onSend?:()=>void):Promise<StorageReply> {
        checkAddress(request.url,this.driver.address(key));
        await this.guard(signal);
        if (this.purpose==='file' && request.method==='PUT') {
            await this.beforePut();
            signal.throwIfAborted();
            if (this.secret.mode==='temporary' && this.secret.expiresAtMs<=Date.now()) throw new CloudError('CREDENTIAL_EXPIRED');
        }
        onSend?.();
        let response:StorageReply;
        try { response=await this.transport(request,signal); }
        catch (error) {
            if (error instanceof CloudError) throw error;
            throw new CloudError(request.method==='PUT' ? 'PUT_UNKNOWN' : 'STORAGE_UNAVAILABLE');
        }
        await this.guard(signal);
        if (response.body.length>RESPONSE_LIMIT) throw new CloudError('STORAGE_UNAVAILABLE');
        if (response.status>=300 && response.status<400) return rejectResponse(response);
        return response;
    }

    protected async inspectOwned(key:string, signal:AbortSignal, file?:FileHeaders):Promise<Existing> {
        if ((this.purpose==='file')!==!!file) return unsupported();
        const response=await this.driver.request(key,undefined,signal,req=>this.send(key,req,signal));
        if (response.status===200) return metadata(response,this.prefix,file);
        // A generic HEAD 404 can be a missing bucket or a gateway. Only accept explicit object absence.
        if (response.status===404 && responseCode(response)==='NoSuchKey') return {state:'missing'};
        return rejectResponse(response);
    }
    /** Never infer a duplicate from status alone. A race, quota error or wrong region is not reuse. */
    protected async create(input: WireUpload, signal: AbortSignal, onSend?:()=>void, onVersion?:(id:string)=>void): Promise<'created' | 'exists'> {
        if (this.purpose==='image' ? (!formats.has(input.mime) || input.disposition!==undefined) : !input.disposition) return conflict();
        if (!isId(input.uploadId) || !Buffer.isBuffer(input.bytes) || !input.bytes.length
            || !isDigest(input.sha256) || !/^[0-9a-f]{32}$/.test(input.md5)) return conflict();
        if (createHash('sha256').update(input.bytes).digest('hex') !== input.sha256
            || createHash('md5').update(input.bytes).digest('hex') !== input.md5) return conflict();
        const response = await this.driver.request(input.key, input, signal, req => this.send(input.key, req, signal, onSend));
        const code = responseCode(response);
        if (this.prefix === 'x-amz-' && response.status === 412 && code === 'PreconditionFailed') return 'exists';
        if (this.prefix !== 'x-amz-' && response.status === 409 && (code === 'FileAlreadyExists'
            || (this.prefix === 'x-cos-' && code === 'ObjectAlreadyExists'))) return 'exists';
        if (response.status !== 200 || code) return rejectResponse(response, true);
        const version=response.headers[this.prefix+'version-id'];
        if (onVersion && version!==undefined && version!=='null') {
            if (!exactVersion(version)) return conflict();
            onVersion(version);
        }
        return 'created';
    }

    /** Never derive the direct address by trimming a signed URL or by trusting a response header. */
    protected directAddress(key:string,signal:AbortSignal):Promise<string> {
        return this.operation(key,signal,async()=>{
            const url=this.driver.address(key);
            checkAddress(url,url);
            if (url.search || url.hash) return unsupported();
            return url.href;
        });
    }

    protected signedAddress(key: string, ttlSeconds: number, signal: AbortSignal): Promise<SignedRead> {
        return this.operation(key, signal, async () => {
            if (!positive(ttlSeconds) || ttlSeconds > this.profile.signedUrlTtlMinutes * 60) throw new CloudError('SIGN_FAILED');
            const seconds = this.secret.mode === 'temporary'
                ? Math.min(ttlSeconds, Math.floor((this.secret.expiresAtMs - Date.now() - 60000) / 1000)) : ttlSeconds;
            if (seconds <= 300) throw new CloudError(seconds < ttlSeconds ? 'CREDENTIAL_EXPIRED' : 'SIGN_FAILED');
            try {
                const url = new URL(await this.driver.sign(key, seconds));
                checkAddress(url, this.driver.address(key));
                if (this.secret.mode === 'temporary') {
                    const field = this.prefix === 'x-amz-' ? 'X-Amz-Security-Token' : this.prefix + 'security-token';
                    if (url.searchParams.get(field) !== this.secret.sessionToken) throw new CloudError('SIGN_FAILED');
                }
                const signed = signedWindow(url, this.prefix, seconds);
                if (signed.expiresAtMs - Date.now() <= 300000) throw new CloudError('SIGN_FAILED');
                return signed;
            } catch (e) {
                if (e instanceof CloudError) throw e;
                throw new CloudError('SIGN_FAILED');
            }
        });
    }

}

/** Only the image client has version inspection and cleanup. */
export class StorageClient extends StorageOperations implements ObjectStorage {
    protected readonly purpose='image' as const;
    inspect(key:string, signal:AbortSignal):Promise<Existing> {
        return this.operation(key,signal,s=>this.inspectOwned(key,s));
    }

    /** A conditional rejection still requires a matching HEAD before callers may reuse the key. */
    async putIfAbsent(input: Upload, signal: AbortSignal, verified?:(info:ObjectInfo)=>void): Promise<'created' | 'exists'> {
        let pendingPut=false;
        try {
            return await this.operation(input.key, signal, async s => {
                const result=await this.create(input,s,()=>{pendingPut=true;});
                pendingPut=false;
                const info=await this.inspectOwned(input.key,s);
                const checked=verifyObject(info,input,result==='created' ? input.uploadId : undefined);
                verified?.(checked);
                return result;
            });
        } catch (error) {
            // Never ask for a second HEAD when the first verification itself timed out.
            if (pendingPut && error instanceof CloudError && error.code==='STORAGE_TIMEOUT') throw new CloudError('PUT_UNKNOWN');
            throw error;
        }
    }

    publicUrl(key:string,signal:AbortSignal):Promise<string> { return this.directAddress(key,signal); }
    signRead(key:string,ttlSeconds:number,signal:AbortSignal):Promise<SignedRead> { return this.signedAddress(key,ttlSeconds,signal); }

    async inspectVersion(key:string,versionId:string,caller:AbortSignal):Promise<Existing> {
        if (!this.options.authorizeDelete || this.profile.kind==='s3-compatible' || !exactVersion(versionId))return unsupported();
        return this.operation(key,caller,async signal=>{
            const response=await this.driver.request(key,undefined,signal,req=>{
                if(req.method!=='HEAD' || req.url.searchParams.get('versionId')!==versionId)return unsupported();
                return this.send(key,req,signal);
            },{method:'HEAD',versionId});
            if(response.status===404 && ['NoSuchVersion','NoSuchKey'].includes(responseCode(response))) return {state:'missing'};
            if(response.status!==200)return rejectResponse(response);
            const info=metadata(response,this.prefix);
            if(info.versionId!==versionId)return conflict();
            return info;
        });
    }

    /** No bare-key delete exists. A version mismatch, unsupported response or
     * ambiguous absence is never permission to delete the current key. */
    async deleteOwned(expected:DeleteCandidate,caller:AbortSignal):Promise<'deleted'|'missing'> {
        const {key,versionId,sha256,uploadId}=expected;
        const authorize=this.options.authorizeDelete;
        const rest=key.slice(this.profile.prefix.length).split('/');
        if (!authorize || this.profile.kind==='s3-compatible' || !exactVersion(versionId) || !isDigest(sha256)
            || !isId(uploadId) || rest.length!==2 || !isId(rest[0]) || !rest[1].startsWith(sha256+'.')
            || !/\.(png|jpg|gif|webp)$/.test(rest[1])) return unsupported();
        const request=(method:'HEAD'|'DELETE')=>this.operation(key,caller,signal=>
            this.driver.request(key,undefined,signal,async req=>{
                const query=req.url.searchParams;
                if(req.method!==method || query.getAll('versionId').length!==1 || query.get('versionId')!==versionId
                    || [...query.keys()].some(k=>k!=='versionId' && k!=='x-id') || !req.headers.authorization || req.body) return unsupported();
                await authorize(expected);
                return this.send(key,req,signal);
            },{method,versionId}));
        const head=await request('HEAD');
        if(head.status===404 && ['NoSuchVersion','NoSuchKey'].includes(responseCode(head)))return 'missing';
        if(head.status!==200) return rejectResponse(head);
        const info=metadata(head,this.prefix);
        if(info.versionId!==versionId || info.uploadId!==uploadId || info.sha256!==sha256 || info.size!==expected.size
            || info.mime!==expected.mime || info.lastModifiedMs!==expected.uploadedAtMs) return conflict();
        const now=this.options.now?.()??Date.now();
        if(!positive(expected.notBeforeMs) || expected.notBeforeMs<expected.uploadedAtMs+86400000
            || !info.serverMs || Math.abs(info.serverMs-now)>300000 || Math.min(now,info.serverMs)<expected.notBeforeMs) {
            throw new CloudError('CLOCK_UNSAFE');
        }
        const result=await request('DELETE');
        const code=responseCode(result);
        if (['ObjectLocked','AccessDeniedByRetentionPolicy','ObjectImmutable','FileImmutable','ObjectUnderRetention','OperationNotPermitted'].includes(code)) throw new CloudError('RETENTION_LOCKED');
        if (result.status===404 && code==='NoSuchVersion') return 'missing';
        if (result.status!==204 || code) return rejectResponse(result);
        if(result.headers[this.prefix+'delete-marker']==='true') throw new CloudError('DELETE_UNKNOWN');
        const removed=result.headers[this.prefix+'version-id'];
        if (removed===versionId) return 'deleted';
        if(!removed) {
            const check=await request('HEAD');
            if(check.status===404 && ['NoSuchVersion','NoSuchKey'].includes(responseCode(check)))return 'deleted';
        }
        throw new CloudError('DELETE_UNKNOWN');
    }

    /** The second probe deliberately uses different bytes. Verify the FIRST upload after
     * the conditional refusal; a general-purpose put would compare against the second. */
    async probe(first: Upload, second: Upload, signal: AbortSignal): Promise<ProbeResult> {
        let versioned=false;
        const key = first.key;
        if (!key.startsWith(this.profile.prefix + '_probe/') || key !== second.key || first.sha256 === second.sha256
            || first.uploadId === second.uploadId || !isId(key.slice((this.profile.prefix + '_probe/').length, -4))
            || !key.endsWith('.png')) return unsupported();
        if (await this.putIfAbsent(first, signal) !== 'created') throw new CloudError('PROBE_FAILED');
        await this.operation(key, signal, async s => {
            if (await this.create(second, s) !== 'exists') return unsupported();
            const info=verifyObject(await this.inspectOwned(key, s), first, first.uploadId);
            versioned=this.profile.kind!=='s3-compatible' && exactVersion(info.versionId) && !!info.lastModifiedMs;
        });
        // Test the actual content, not just HTTP 200 (a gateway may serve HTML).
        // An anonymously readable object needs no signed GET or temporary read credential.
        const read=(url:URL)=>this.operation(key,signal,s=>this.send(key,{url,method:'GET',headers:{}},s));
        const anonymous=await read(new URL(await this.publicUrl(key,signal)));
        if (anonymous.status===200) {
            if (!anonymous.body.equals(first.bytes)) throw new CloudError('PROBE_FAILED');
            return {versioned,publicRead:true};
        }
        if (anonymous.status!==401 && anonymous.status!==403) throw new CloudError('PROBE_FAILED');
        const signed=await this.signRead(key,600,signal);
        const result=await read(new URL(signed.url));
        if (result.status!==200) return rejectResponse(result);
        if (!result.body.equals(first.bytes)) throw new CloudError('PROBE_FAILED');
        return {versioned,publicRead:false};
    }
}
