/** @file Prepare approved regular files and upload only to the controller route saved on this computer. */
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import {constants} from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import {Worker} from 'node:worker_threads';
import {systemURL,type Account} from '../remoteWorkspace/client';
export const SHARE_TIMEOUT=600000;
export const receiptPattern=/^\/workspace\/api\/v1\/shared-files\/\d{4}-\d{2}-\d{2}\/[a-f0-9]{48}\.(?:jpg|md)$/;
/** Resolve only regular, bounded files within a bound workspace, including after symlink resolution. */
export async function resolveShare(root:string,value:unknown){
 if(typeof value!=='string'||!value||value.length>4096||/[\x00-\x1f\x7f]/.test(value)||/^[a-z]+:\/\//i.test(value))throw new Error('INVALID_FILE');
 const base=await fs.realpath(root),file=await fs.realpath(path.resolve(base,value)),relative=path.relative(base,file);
 if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)||relative.split(path.sep).some(s=>s.startsWith('.')))throw new Error('FILE_OUTSIDE_WORKSPACE');
 const ext=path.extname(file).toLowerCase();if(!['.jpg','.jpeg','.png','.gif','.webp','.md'].includes(ext))throw new Error('UNSUPPORTED_FILE');
 const limit=ext==='.md'?1<<20:20<<20;const st=await fs.stat(file);if(!st.isFile()||st.size>limit)throw new Error('INVALID_FILE');return {base,file,relative,ext,st,limit};
}
/** Recheck identity after approval and bound reads even if a different process grows the file. */
export async function prepareShare(f:Awaited<ReturnType<typeof resolveShare>>,signal:AbortSignal){
 signal.throwIfAborted();if(await fs.realpath(f.file)!==f.file)throw new Error('FILE_CHANGED');const fd=await fs.open(f.file,constants.O_RDONLY|(constants.O_NOFOLLOW||0)|(constants.O_NONBLOCK||0));let bytes:Buffer;
 try{const st=await fd.stat();if(!st.isFile()||st.dev!==f.st.dev||st.ino!==f.st.ino||st.size!==f.st.size||st.mtimeMs!==f.st.mtimeMs)throw new Error('FILE_CHANGED');const buf=Buffer.alloc(st.size+1);let n=0;while(n<buf.length){const {bytesRead}=await fd.read(buf,n,buf.length-n,n);if(!bytesRead)break;n+=bytesRead;}if(n!==st.size)throw new Error('FILE_CHANGED');bytes=buf.subarray(0,n);}finally{await fd.close();}
 if(f.ext==='.md'){new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(bytes.includes(0))throw new Error('INVALID_MARKDOWN');return {bytes,mime:'text/markdown; charset=utf-8',suffix:'.md'};}
 return {bytes:await normalizeBytes(bytes,signal),mime:'image/jpeg',suffix:'.jpg'};
}
/** Convert already captured image bytes in a bounded disposable worker. */
export async function normalizeBytes(bytes:Buffer,signal:AbortSignal):Promise<Buffer>{
 return new Promise<Buffer>((resolve,reject)=>{signal.throwIfAborted();const worker=new Worker(require.resolve('./codec'),{workerData:{action:'normalize-share',bytes},resourceLimits:{maxOldGenerationSizeMb:256}});const timer=setTimeout(()=>abort(),45000);const abort=()=>{void worker.terminate();reject(new Error('IMAGE_PROCESSING_FAILED'));};signal.addEventListener('abort',abort,{once:true});worker.once('error',()=>reject(new Error('INVALID_IMAGE')));worker.once('exit',()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);reject(new Error('INVALID_IMAGE'));});worker.once('message',v=>{if(v instanceof Uint8Array&&v.length&&v.length<=2<<20)resolve(Buffer.from(v));else reject(new Error('INVALID_IMAGE'));});});
}
/** POST normalized bytes once, with machine authentication and a total deadline; accept no redirects or absolute URLs. */
export function postShare(account:Account,scope:Record<string,string>,file:Awaited<ReturnType<typeof prepareShare>>,signal:AbortSignal):Promise<string>{
 const url=new URL(`api/v1/computers/${encodeURIComponent(account.computer.id)}/shared-files`,systemURL(account.base));url.search=new URLSearchParams(scope).toString();
 return new Promise((resolve,reject)=>{const req=(url.protocol==='https:'?https:http).request(url,{method:'POST',signal,headers:{authorization:'Bearer '+account.token,'x-computer-credential':account.computer.credential,'x-computer-version':String(account.computer.identityVersion),'content-type':file.mime,'content-length':file.bytes.length}},res=>{let data='';res.setEncoding('utf8');res.on('data',chunk=>{data+=chunk;if(data.length>4096)res.destroy(new Error('INVALID_RESPONSE'));});res.on('error',()=>reject(new Error('UPLOAD_FAILED')));res.on('end',()=>{try{if(res.statusCode!==200)throw new Error();const ref=JSON.parse(data).path;if(typeof ref!=='string'||!receiptPattern.test(ref)||!ref.endsWith(file.suffix))throw new Error();resolve(ref);}catch{reject(new Error('UPLOAD_FAILED'));}});});const timer=setTimeout(()=>req.destroy(new Error('UPLOAD_TIMEOUT')),SHARE_TIMEOUT);req.on('close',()=>clearTimeout(timer));req.on('error',e=>reject(new Error(e.message==='UPLOAD_TIMEOUT'?'UPLOAD_TIMEOUT':'UPLOAD_FAILED')));req.end(file.bytes);});
}
