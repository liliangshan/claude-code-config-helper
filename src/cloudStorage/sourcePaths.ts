/** @file Host-observed local image origins only. No body parsing, scanning, or file reopening. */
import * as path from 'node:path';
import { isDigest } from './config';
import type { ChatComposerAttachment } from '../chat/protocol';
import { createHash } from 'node:crypto';
import type { WorkspaceFolder } from 'vscode';
import { directoryKey, filesystemFolder, owningFolder, physicalDirectorySync } from '../sharedFiles/workspaceRoots';

/** Evidence lives only for the host attachment and physical CLI turn. It is never a
 * property a project file, Webview, conversation restore or remote message can supply. */
interface Witness { absolute: string; sha256: string }
const witnessed = new WeakMap<ChatComposerAttachment, Witness>();
const turns = new WeakMap<object, readonly Witness[]>();
export const MAX_PATHS = 8;

export function safeRelative(value: unknown): value is string {
    return typeof value === 'string' && !!value && Buffer.byteLength(value) <= 1024
        && !/[\\:\x00-\x1f\x7f]/.test(value) && !path.posix.isAbsolute(value) && !path.win32.isAbsolute(value)
        && value.split('/').every(part => !!part && part !== '.' && part !== '..'
            && !/^(?:\.llsoai|\.git|\.claude|\.vscode|workspaceStorage|chat-queues|mobile-inputs|lls-ccai-chat-uploads|.*\.attachments)$/i.test(part));
}

/** The caller has already verified the file through the queued resource descriptor. */
export function witnessAttachment(attachment: ChatComposerAttachment, physical: string, sha256: string): void {
    if (!isDigest(sha256) || !path.isAbsolute(physical) || path.normalize(physical) !== physical
        || !/\.(?:png|jpe?g|webp|gif)$/i.test(physical)) return;
    witnessed.set(attachment,{absolute:directoryKey(physical),sha256});
}

/** Direct (non-queue) preview: use the same bytes that the preview read, not a second file read. */
export function witnessPreview(attachment:ChatComposerAttachment, physical:string, bytes:Uint8Array):void {
    if (attachment.selectedText !== undefined || directoryKey(attachment.path) !== directoryKey(physical)) return;
    witnessAttachment(attachment,physical,createHash('sha256').update(bytes).digest('hex'));
}

/** Called at stdin admission. A new user turn replaces the previous origin set even if empty. */
export function bindImageSources(owner:object, attachments?:readonly ChatComposerAttachment[]):void {
    const sources:Witness[]=[];
    for (const file of attachments ?? []) {
        const source=witnessed.get(file);
        if (source && sources.length < 32) sources.push(source);
    }
    if (sources.length) turns.set(owner,sources);
    else turns.delete(owner);
}

/** Only match actual outgoing digests and the nearest physical root. A temporary copy,
 * unknown Read, external file, changed image, or ambiguous nested workspace yields no path. */
export function captureImageSources(owner:object, root:string, folders:readonly WorkspaceFolder[]): (sha256:string)=>readonly string[] {
    const sources=turns.get(owner);
    if (!sources?.length) return ()=>[];
    const roots=folders.filter(filesystemFolder).map(folder=>({folder,cwd:physicalDirectorySync(folder.uri.fsPath)})).filter(r=>r.cwd);
    const byHash=new Map<string,Set<string>>();
    for (const source of sources) {
        if (owningFolder(roots,path.dirname(source.absolute))?.cwd!==root) continue;
        const relative=path.relative(root,source.absolute).split(path.sep).join('/');
        if (!safeRelative(relative)) continue;
        const values=byHash.get(source.sha256) ?? new Set<string>();
        values.add(relative);
        byHash.set(source.sha256,values);
    }
    return sha256=>[...(byHash.get(sha256)??[])].slice(-MAX_PATHS);
}
