/** @file In-memory storage endpoint for adapter and probe tests. No DNS or network. */
import type { StorageKind } from '../types';
import type { StorageRequest, StorageReply, Transport } from '../providers/contracts';

export function reply(status:number, code?:string):StorageReply {
    return {status,headers:{},body:Buffer.from(code?`<Error><Code>${code}</Code></Error>`:'')};
}

/** In-memory service checks protocol-specific conditionals independently of the drivers. */
export class OfflineBucket {
    readonly calls:StorageRequest[]=[];
    readonly objects=new Map<string,{bytes:Buffer;headers:Record<string,string>}>();
    readonly prefix:string;
    constructor(readonly kind:StorageKind) {
        this.prefix=kind==='tencent-cos'?'x-cos-':kind==='aliyun-oss'?'x-oss-':'x-amz-';
    }
    ignoreCondition=false;
    anonymousStatus=403;
    wrongBytes=false;
    metadataMismatch=false;
    versioned=true;
    now=()=>Date.UTC(2026,11,14,10);
    private sequence=0;
    transport:Transport=async(input,signal)=>{
        signal.throwIfAborted();
        this.calls.push(input);
        const {headers:h,method,url,body}=input;
        const path=url.pathname, old=this.objects.get(path), prefix=this.prefix;
        if (method==='GET') {
            if (!url.search && this.anonymousStatus!==200) return reply(this.anonymousStatus);
            if (!old) return reply(404,'NoSuchKey');
            return {...reply(200),headers:{...old.headers},body:this.wrongBytes?Buffer.from('different'):old.bytes};
        }
        if (!h.authorization) return reply(403,'AccessDenied');
        const version=url.searchParams.get('versionId');
        if (version && version!==old?.headers[prefix+'version-id']) return reply(404,'NoSuchVersion');
        if (method==='DELETE') {
            if(!this.versioned || !version || version==='null') throw Error('unversioned delete forbidden');
            this.objects.delete(path);
            return {...reply(204),headers:{[prefix+'version-id']:version}};
        }
        if (method==='HEAD') {
            if (!old) return reply(404,'NoSuchKey');
            const headers:Record<string,string>={...old.headers,date:new Date(this.now()).toUTCString()};
            if (this.metadataMismatch) headers[prefix+'meta-llsoai-sha256']='0'.repeat(64);
            return {...reply(200),headers};
        }
        if (!body) return reply(400);
        const aws=prefix==='x-amz-';
        if (aws ? h['if-none-match']!=='*' : h[prefix+'forbid-overwrite']!=='true') return reply(400,'MissingCondition');
        if (old && !this.ignoreCondition) return aws ? reply(412,'PreconditionFailed') : reply(409,'FileAlreadyExists');
        this.objects.set(path,{bytes:Buffer.from(body),headers:{
            'content-length':String(body.length),'content-type':h['content-type'],
            ...(h['content-disposition'] ? {'content-disposition':h['content-disposition']} : {}),
            [prefix+'meta-llsoai-upload-id']:h[prefix+'meta-llsoai-upload-id'],
            [prefix+'meta-llsoai-sha256']:h[prefix+'meta-llsoai-sha256'],
            [prefix+'version-id']:this.versioned?(++this.sequence===1?'version-one':`version-${this.sequence}`):'null',
            etag:'"fixture-etag"','last-modified':new Date(this.now()).toUTCString()
        }});
        const versionId=this.objects.get(path)!.headers[prefix+'version-id'];
        return {...reply(200),headers:{[prefix+'version-id']:versionId}};
    };
}
