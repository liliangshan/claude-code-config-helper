/** Workspace-relative, bounded file snapshots. Never return local filesystem errors to a caller. */
import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { directoryKey } from '../sharedFiles/workspaceRoots';
import { safeRelative } from '../cloudStorage/sourcePaths';
import { CloudError } from '../cloudStorage/errors';
import type { FileRequestScope } from './authorization';
import {fileArguments} from './bridge';
import { fileByteLimit, fileExtension, validateFileContent } from './fileObject';

/** Display projection only. Do not carry directories through live cards or native history. */
export function displayFileInput(args:unknown) {
    try {if (fileArguments(args)) return {file_path:sharePath(args.file_path).split('/').pop()!};} catch { /* unsafe */ }
    return {};
}

const blocked=():never=>{throw new CloudError('FILE_BLOCKED');};
const changed=():never=>{throw new CloudError('FILE_CHANGED');};
const privatePart=/(?:^|[._ -])(?:credentials?|passwords?|secrets?|tokens?|api[_-]?keys?|private[_-]?keys?|id_rsa|id_ed25519|id_ecdsa|authorized_keys|kubeconfig|keystore|keychain|pem|p12|pfx|key|env)(?:[._ -]|$)/i;
const devices=/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** Accept slash-separated relative paths only. Reject even harmless-looking traversal before resolving. */
export function sharePath(value:unknown):string {
    if (typeof value!=='string') return blocked();
    const relative=value.startsWith('./') ? value.slice(2) : value;
    if (!safeRelative(relative) || relative.startsWith('~') || /[?*"<>|`\p{C}\p{Zl}\p{Zp}]/u.test(relative)) return blocked();
    const parts=relative.split('/');
    if (parts.length>64 || parts.some(s=>s.startsWith('.') || s.endsWith('.') || s.trim()!==s
        || privatePart.test(s) || devices.test(s) || Buffer.byteLength(s)>255)) return blocked();
    fileExtension(parts[parts.length-1]);
    return relative;
}

/** High-confidence secret markers, including visible text embedded in a binary document. */
function screenContent(bytes:Buffer) {
    const text=bytes.toString('latin1');
    if (/(?:^|[^\w-])(?:[\w-]{1,80}[_-])?(?:token|secret|password|passwd|api[_-]?key|session[_-]?key|access[_-]?key(?:id|secret)?|auth[_-]?key)["']?\s*[:=]\s*["']?[^\s"',}]+/i.test(text)
        || /-----BEGIN [A-Z0-9 ]{0,64}PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_|github_pat_|sk-(?:live-|proj-)?|xox[baprs]-)[A-Za-z0-9_-]{14,}/i.test(text)
        || /\b(?:password|passwd|access[_-]?key(?:id|secret)?|secret(?:[_-]?access)?[_-]?key|api[_-]?key|client[_-]?secret|session[_-]?token|access[_-]?token|authorization|private[_-]?key)["']?\s*[:=]\s*["']?[^\s"',}]+/i.test(text)
        || /\bBearer\s+[A-Za-z0-9_.+/=-]{8,}|\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|https?):\/\/[^\s/@:]+:[^\s/@]+@/i.test(text)
        || /(?:X-Amz-Signature|x-oss-signature|q-signature)=/i.test(text)
        || /^\s*(?:#!|<\?php\b|<!doctype\s+html|<html\b|<script\b|<svg\b)/i.test(text)) return blocked();
}

const stamp=(s:BigIntStats)=>`${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}:${s.mtimeNs}`;
const regular=(s:BigIntStats)=>s.isFile() && !s.isSymbolicLink() && s.nlink===1n && s.ino!==0n;

/** Check every component and the physical owner, both before opening and immediately before publication. */
async function inspect(scope:FileRequestScope,relative:string) {
    const root=scope.root;
    if (!path.isAbsolute(root) || /^(?:\\\\|\/\/)/.test(root)) return blocked();
    const file=path.join(root,relative);
    const dirs:string[]=[];
    let dir=root;
    for (const part of ['',...relative.split('/').slice(0,-1)]) {
        if (part) dir=path.join(dir,part);
        const s=await fs.lstat(dir,{bigint:true});
        if (!s.isDirectory() || s.isSymbolicLink() || !s.ino || directoryKey(await fs.realpath(dir))!==dir) return blocked();
        dirs.push(`${s.dev}:${s.ino}`);
    }
    if (!scope.ownsDirectory(dir)) return blocked();
    const stat=await fs.lstat(file,{bigint:true});
    if (!regular(stat) || directoryKey(await fs.realpath(file))!==file) return blocked();
    return {file,stat,identity:dirs.join('/')+'/'+stamp(stat)};
}

/** Recheck descriptor identity and directory ancestry; the adapter separately checks the pinned SHA-256. */
export async function readSource(scope:FileRequestScope,relative:string,signal:AbortSignal,reserve:(size:number)=>void) {
    const safe=sharePath(relative), name=path.basename(safe), ext=fileExtension(name);
    if (!scope.extensions.includes(ext)) return blocked();
    const guard=async()=>{
        if (signal.aborted) throw new CloudError('CLIENT_ABORTED');
        await scope.assertCurrent();
        if (signal.aborted) throw new CloudError('CLIENT_ABORTED');
    };
    await guard();
    try {
        const first=await inspect(scope,safe);
        if (first.stat.size<=0n) return blocked();
        if (first.stat.size>BigInt(fileByteLimit(ext))) throw new CloudError('LIMIT_EXCEEDED');
        const size=Number(first.stat.size);
        reserve(size);
        await guard();
        const fd=await fs.open(first.file,constants.O_RDONLY|(constants.O_NOFOLLOW||0)|(constants.O_NONBLOCK||0));
        const checkHandle=async()=>{
            const stat=await fd.stat({bigint:true});
            if (!regular(stat) || stamp(stat)!==stamp(first.stat)) return changed();
        };
        const assertFile=async()=>{
            await guard();
            let identity:string;
            try {identity=(await inspect(scope,safe)).identity;} catch {return changed();}
            if (identity!==first.identity) return changed();
        };
        let bytes:Buffer;
        try {
            await checkHandle();
            await assertFile();
            bytes=Buffer.alloc(size);
            for (let offset=0;offset<size;) {
                if (signal.aborted) throw new CloudError('CLIENT_ABORTED');
                const chunk=await fd.read(bytes,offset,Math.min(size-offset,65536),offset);
                if (!chunk.bytesRead) return changed();
                offset+=chunk.bytesRead;
            }
            await checkHandle();
        } finally {await fd.close();}
        await assertFile();
        validateFileContent(ext,bytes);
        screenContent(bytes);
        const sha256=createHash('sha256').update(bytes).digest('hex');
        return Object.freeze({name,bytes,sha256,assertFile});
    } catch (error) {
        if (error instanceof CloudError) throw error;
        return blocked();
    }
}
