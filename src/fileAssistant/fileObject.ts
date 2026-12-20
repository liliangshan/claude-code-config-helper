/** File-only object identities, content checks and HTTP representation. No arbitrary URLs or local paths. */
import { createHash, randomUUID } from 'node:crypto';
import { isDigest, isId, positive } from '../cloudStorage/config';
import { CloudError } from '../cloudStorage/errors';
import { fileExtensions, filePrefix, type FileExtension } from '../cloudStorage/types';
import type { FileHeaders, WireUpload } from '../cloudStorage/providers/contracts';
import { exactVersion } from '../cloudStorage/providers/contracts';
import { raster } from '../cloudStorage/scan';

const types:Record<FileExtension,string> = {
    md:'text/markdown', txt:'text/plain', csv:'text/csv', json:'application/json', pdf:'application/pdf',
    png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp', gif:'image/gif'
};
const invalid = ():never => {throw new CloudError('FILE_INVALID');};

/** Keep the original name out of the object key. Only the checked basename enters Content-Disposition. */
export interface FileObject {
    readonly key:string;
    readonly name:string;
    readonly size:number;
    readonly sha256:string;
    readonly uploadId:string;
    readonly versionId?:string;
}

export function fileExtension(name:string):FileExtension {
    if (typeof name!=='string' || !name || name!==name.trim() || name.startsWith('.') || Buffer.byteLength(name)>180
        || /[\\/:*?"<>|\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(name)) return invalid();
    const dot=name.lastIndexOf('.');
    const ext=name.slice(dot+1).toLowerCase() as FileExtension;
    if (dot<1 || !fileExtensions.includes(ext)) return invalid();
    return ext;
}

export function fileByteLimit(ext: FileExtension):number {
    return (types[ext].startsWith('text/') || ext==='json' ? 2 : 20)*1024*1024;
}

/** Call once, before writing the durable intent. A recovery reuses that exact identity. */
export function newFileObject(prefix:string,name:string,bytes:Buffer):Readonly<FileObject> {
    const ext=fileExtension(name);
    if (!prefix.endsWith('/'+filePrefix) || !Buffer.isBuffer(bytes) || !bytes.length) return invalid();
    if (bytes.length>fileByteLimit(ext)) throw new CloudError('LIMIT_EXCEEDED');
    return Object.freeze({key:`${prefix}${randomUUID()}/${randomUUID()}.${ext}`,name,size:bytes.length,
        sha256:createHash('sha256').update(bytes).digest('hex'),uploadId:randomUUID()});
}

/** Recover only an exact single file under the tested prefix; caller input is not a signing key. */
export function fileHeaders(prefix:string,object:FileObject,allowed:readonly FileExtension[]):FileHeaders {
    const ext=fileExtension(object.name);
    if (!prefix.endsWith('/'+filePrefix) || typeof object.key!=='string' || !object.key.startsWith(prefix)
        || !allowed.includes(ext) || !isId(object.uploadId) || !isDigest(object.sha256)
        || !positive(object.size) || object.size>fileByteLimit(ext)
        || (object.versionId!==undefined && !exactVersion(object.versionId))) return invalid();
    const parts=object.key.slice(prefix.length).split('/');
    if (parts.length!==2 || !isId(parts[0]) || !parts[1].endsWith('.'+ext) || !isId(parts[1].slice(0,-ext.length-1))) return invalid();
    const encoded=encodeURIComponent(object.name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
    const mode=ext==='csv' || ext==='pdf' ? 'attachment' : 'inline';
    return {mime:types[ext],disposition:`${mode}; filename="download.${ext}"; filename*=UTF-8''${encoded}`};
}

/** Storage preflight: no file access, pixel rewriting or parsing active document content. */
export function fileUpload(object:FileObject,headers:FileHeaders,source:Buffer):WireUpload {
    if (!Buffer.isBuffer(source) || source.length!==object.size) return invalid();
    // Own the bytes across all async authorization checks and SDK calls.
    const bytes=Buffer.from(source);
    const ext=fileExtension(object.name);
    if (bytes.length>fileByteLimit(ext) || headers.mime!==types[ext]) return invalid();
    if (createHash('sha256').update(bytes).digest('hex')!==object.sha256) return invalid();
    validateFileContent(ext,bytes);
    return {key:object.key,uploadId:object.uploadId,sha256:object.sha256,bytes,...headers,
        md5:createHash('md5').update(bytes).digest('hex')};
}

/** Preflight the original snapshot before credentials are resolved and the transport's private copy before PUT. */
export function validateFileContent(ext:FileExtension,bytes:Buffer):void {
    if (!bytes.length || bytes.length>fileByteLimit(ext)) return invalid();
    try {
        if (types[ext].startsWith('image/')) raster(bytes,types[ext]);
        else if (ext==='pdf') {
            if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(bytes.toString('latin1',0,12))
                || !/startxref\s+\d+\s+%%EOF\s*$/.test(bytes.toString('latin1',Math.max(0,bytes.length-1024)))) return invalid();
        } else {
            const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
            if (!text.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return invalid();
            if (ext==='json') JSON.parse(text);
        }
    } catch {return invalid();}
}
