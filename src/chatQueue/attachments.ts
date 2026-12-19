/** @file Immutable attachment resources owned by one desktop queue generation. */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ChatComposerAttachment } from '../chat/protocol';
import { witnessAttachment } from '../cloudStorage/sourcePaths';

/** Resource identifiers are issued by the host; the only paths on disk are derived from these IDs. */
const resourceId = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}(?:\.[a-z\d_-]{1,32})?$/;
const selectionKeys = ['startLine', 'endLine', 'startColumn', 'endColumn'] as const;
type Range = Pick<ChatComposerAttachment, typeof selectionKeys[number]>;
export interface QueueAttachment extends Range {
    id: string; name: string; size: number; sha256: string;
    /** Selection text lives in the same private store as files. Its provenance is local-only. */
    sourcePath?: string;
    /** Only authenticated mobile input is exposed to its remote queue owner. */
    remoteImage?: true;
    remoteMarkdown?: true;
}

export function validMarkdownBytes(bytes: Buffer): boolean {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 1024 * 1024) return false;
    const text = bytes.toString('utf8');
    return Buffer.from(text).equals(bytes) && !!text.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text);
}

/** A separate type keeps mobile documents distinct from local files of the same extension. */
export class QueueMarkdown {
    public constructor(readonly bytes: Buffer, readonly name: string) {}
}
/** Host-only validated JPEG bytes, never constructed from a Webview message. */
export class QueueJPEG {
    /** Accept bytes only from the authenticated image handoff. */
    public constructor(readonly bytes: Buffer, readonly name: string) {}
}
/** Reusing an ID is only allowed within the item currently being edited. */
export type QueueAttachmentInput = ChatComposerAttachment | QueueJPEG | QueueMarkdown | {resourceId: string};

/** User-facing error without disclosing filesystem paths, contents or OS errors. */
export class QueueAttachmentError extends Error {
    /** Keep actionable text separate from the underlying private filesystem error. */
    public constructor(message = '队列附件缺失或损坏，本条未发送。请移除失败项后重新选择附件。') { super(message); }
}

/** Validate identifiers before any pathname is constructed, including on checkpoint recovery. */
export function isResourceId(id: unknown): id is string { return typeof id === 'string' && resourceId.test(id); }

/** Validate optional editor range fields without accepting inverted line/column coordinates. */
function validRange(a: Range): boolean {
    const {startLine, endLine, startColumn, endColumn} = a;
    return selectionKeys.every((k, i) => a[k] === undefined || (Number.isSafeInteger(a[k]) && a[k]! >= (i < 2 ? 1 : 0)))
        && (endLine === undefined || (startLine !== undefined && startLine <= endLine))
        && (startLine !== endLine || startColumn === undefined || endColumn === undefined || startColumn <= endColumn);
}

/** Display labels are plain filenames; never use them as storage paths. */
function validName(name: unknown): name is string {
    return typeof name === 'string' && !!name.trim() && name !== '.' && name !== '..' && !/[\/\\\x00-\x1f\x7f]/.test(name);
}

/** Check metadata independently of the file's presence; a missing resource must not hide an accepted item. */
export function isQueueAttachment(value: unknown): value is QueueAttachment {
    const a = value as QueueAttachment | undefined;
    return !!a && isResourceId(a.id) && validName(a.name) && Number.isSafeInteger(a.size) && a.size >= 0
        && typeof a.sha256 === 'string' && /^[a-f\d]{64}$/.test(a.sha256) && validRange(a)
        && (a.remoteMarkdown === undefined || (a.remoteMarkdown === true && a.id.endsWith('.md') && /\.md$/i.test(a.name) && a.size > 0 && a.size <= 1024 * 1024 && a.sourcePath === undefined))
        && (a.remoteImage === undefined || (a.remoteImage === true && a.id.endsWith('.jpg') && a.sourcePath === undefined))
        && (a.sourcePath === undefined || (typeof a.sourcePath === 'string' && path.isAbsolute(a.sourcePath) && !a.sourcePath.includes('\0')));
}

/** Flush the directory entry before publishing or deleting references; Windows cannot open directories this way. */
export async function syncQueueDirectory(dir: string): Promise<void> {
    if (process.platform === 'win32') return;
    const handle = await fs.open(dir, constants.O_RDONLY);
    try { await handle.sync(); } finally { await handle.close(); }
}

/** A per-generation resource store. Its caller serializes all operations under the queue writer lease. */
export class QueueAttachmentStore {
    /** Only the host that actually observed the source may associate a frozen image with it. */
    private readonly origins=new Map<string,{physical:string;sha256:string}>();
    /** Keep each queue generation isolated, even when working on the same project. */
    public constructor(private readonly dir: string) {}

    /** Ensure the resource root is private and not a symbolic link. */
    private async ensureDirectory(create = false): Promise<void> {
        if (create) {
            try {
                await fs.mkdir(this.dir, {mode:0o700});
                await syncQueueDirectory(path.dirname(this.dir));
            } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        }
        if (!(await fs.lstat(this.dir)).isDirectory()) throw new QueueAttachmentError();
    }

    /** Copy one regular file or frozen editor selection, without reading the full file into memory. */
    private async copy(a: ChatComposerAttachment): Promise<QueueAttachment> {
        if (typeof a.path !== 'string' || !path.isAbsolute(a.path) || a.path.includes('\0') || !validRange(a)
            || (a.selectedText !== undefined && typeof a.selectedText !== 'string')) throw new QueueAttachmentError();
        const name = a.name ?? path.basename(a.path);
        if (!validName(name)) throw new QueueAttachmentError();
        const selection = a.selectedText !== undefined;
        const extension = path.extname(a.path).toLowerCase();
        const id = randomUUID() + (selection ? '.txt' : (/^\.[a-z\d_-]{1,32}$/.test(extension) ? extension : ''));
        const dest = path.join(this.dir, id);
        const out = await fs.open(dest, 'wx', 0o600);
        const hash = createHash('sha256');
        let physicalImage: string | undefined;
        let size = 0;
        try {
            if (selection) {
                const bytes = Buffer.from(a.selectedText!, 'utf8');
                await out.writeFile(bytes);
                hash.update(bytes); size = bytes.length;
            } else {
                const source = await fs.realpath(a.path);
                if (/^\.(png|jpe?g|webp|gif)$/i.test(extension) && path.normalize(a.path) === source) physicalImage = source;
                const input = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
                try {
                    const before = await input.stat({bigint:true});
                    if (!before.isFile() || before.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new QueueAttachmentError();
                    const buffer = Buffer.allocUnsafe(64 * 1024);
                    while (BigInt(size) < before.size) {
                        const {bytesRead} = await input.read(buffer, 0, Math.min(buffer.length, Number(before.size) - size), null);
                        if (!bytesRead) throw new QueueAttachmentError();
                        const chunk = buffer.subarray(0, bytesRead);
                        await out.writeFile(chunk);
                        hash.update(chunk); size += bytesRead;
                    }
                    const after = await input.stat({bigint:true});
                    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new QueueAttachmentError();
                } finally { await input.close(); }
            }
            await out.sync();
        } finally { await out.close(); }
        const result: QueueAttachment = {id,name,size,sha256:hash.digest('hex')};
        if (selection) result.sourcePath = a.path;
        if (physicalImage) this.origins.set(id,{physical:physicalImage,sha256:result.sha256});
        for (const k of selectionKeys) if (a[k] !== undefined) result[k] = a[k];
        return result;
    }

    /** Only authenticated mobile uploads can become remotely readable resources. */
    private async copyMobile(a: QueueJPEG | QueueMarkdown): Promise<QueueAttachment> {
        const md = a instanceof QueueMarkdown;
        if (!validName(a.name) || (md ? !/\.md$/i.test(a.name) || !validMarkdownBytes(a.bytes) :
            !Buffer.isBuffer(a.bytes) || a.bytes.length < 4 || a.bytes.length > 2 * 1024 * 1024)) throw new QueueAttachmentError();
        const id = randomUUID() + (md ? '.md' : '.jpg');
        const file = await fs.open(path.join(this.dir,id), 'wx', 0o600);
        try { await file.writeFile(a.bytes); await file.sync(); } finally { await file.close(); }
        return {id,name:a.name,size:a.bytes.length,sha256:createHash('sha256').update(a.bytes).digest('hex'),
            ...(md ? {remoteMarkdown:true as const} : {remoteImage:true as const})};
    }

    /** Prepare all attachments in submitted order, reusing only resources owned by the edited item. */
    public async prepare(input: readonly QueueAttachmentInput[], existing: readonly QueueAttachment[] = []): Promise<QueueAttachment[]> {
        const result: QueueAttachment[] = [], used = new Set<string>();
        if (!Array.isArray(input)) throw new QueueAttachmentError('附件列表无效，原内容未更改。');
        if (!input.length) return result;
        try {
            await this.ensureDirectory(true);
            for (const a of input) {
                if (!a || typeof a !== 'object') throw new QueueAttachmentError();
                const saved = 'resourceId' in a ? existing.find(old => old.id === a.resourceId) : (a instanceof QueueJPEG || a instanceof QueueMarkdown) ? await this.copyMobile(a) : await this.copy(a);
                if (!saved || used.has(saved.id)) throw new QueueAttachmentError();
                if ('resourceId' in a) await this.verify(saved);
                used.add(saved.id);
                result.push(saved);
            }
            await syncQueueDirectory(this.dir);
            return result;
        } catch { throw new QueueAttachmentError('无法保存队列附件，原内容未更改。请检查附件是否仍可读取。'); }
    }

    /** Capture exactly the bytes hashed through the same no-follow descriptor, never a reopened pathname. */
    public async mobilePreview(a: QueueAttachment): Promise<Buffer> {
        if ((!a.remoteImage && !a.remoteMarkdown) || !isQueueAttachment(a) || a.size < 1 || a.size > 2 * 1024 * 1024) throw Error('NOT_FOUND');
        await this.ensureDirectory();
        const bytes = Buffer.alloc(a.size);
        await this.verify(a,bytes);
        return bytes;
    }

    /** Resolve a private resource and verify size and content even when damage preserves file length. */
    private async verify(a: QueueAttachment, capture?: Buffer): Promise<string> {
        if (!isQueueAttachment(a)) throw new QueueAttachmentError();
        const file = path.join(this.dir, a.id);
        const entry = await fs.lstat(file, {bigint:true});
        if (!entry.isFile() || entry.nlink !== 1n || entry.size !== BigInt(a.size)) throw new QueueAttachmentError();
        const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
            const start = await handle.stat({bigint:true});
            if (!start.isFile() || start.dev !== entry.dev || start.ino !== entry.ino || start.size !== entry.size) throw new QueueAttachmentError();
            const hash = createHash('sha256');
            const buffer = Buffer.allocUnsafe(64 * 1024);
            let offset = 0;
            while (offset < a.size) {
                const {bytesRead} = await handle.read(buffer, 0, Math.min(buffer.length, a.size - offset), null);
                if (!bytesRead) throw new QueueAttachmentError();
                capture?.set(buffer.subarray(0,bytesRead),offset);
                hash.update(buffer.subarray(0, bytesRead)); offset += bytesRead;
            }
            const end = await handle.stat({bigint:true});
            const published=await fs.lstat(file,{bigint:true});
            if (published.dev!==end.dev || published.ino!==end.ino || published.nlink!==1n || !published.isFile() ||
                end.size !== start.size || end.mtimeNs !== start.mtimeNs || end.ctimeNs !== start.ctimeNs
                || hash.digest('hex') !== a.sha256) throw new QueueAttachmentError();
        } finally { await handle.close(); }
        return file;
    }

    /** Return ready-to-send private copies. A selection copy contains only the selected lines/characters. */
    public async resolve(attachments: readonly QueueAttachment[]): Promise<ChatComposerAttachment[]> {
        if (!attachments.length) return [];
        try {
            await this.ensureDirectory();
            const result: ChatComposerAttachment[] = [];
            for (const a of attachments) {
                const local: ChatComposerAttachment = {path:await this.verify(a),name:a.name};
                const origin = this.origins.get(a.id);
                if (origin && origin.sha256 === a.sha256) witnessAttachment(local, origin.physical, origin.sha256);
                if (a.sourcePath === undefined) for (const k of selectionKeys) if (a[k] !== undefined) local[k] = a[k];
                result.push(local);
            }
            return result;
        } catch { throw new QueueAttachmentError(); }
    }

    /** Sweep only writer-owned resources, after the checkpoint no longer references them. */
    public async collect(retained: ReadonlySet<string>): Promise<void> {
        for (const id of this.origins.keys()) if (!retained.has(id)) this.origins.delete(id);
        try { await this.ensureDirectory(); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
        for (const entry of await fs.readdir(this.dir, {withFileTypes:true})) {
            if (isResourceId(entry.name) && !retained.has(entry.name) && (entry.isFile() || entry.isSymbolicLink())) {
                await fs.rm(path.join(this.dir, entry.name), {force:true});
            }
        }
    }
}


