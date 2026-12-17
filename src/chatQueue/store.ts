/** @file Per-generation checkpoint under ExtensionContext private storage, never under the project tree. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { OwnedFileLock } from '../sharedFiles/ownedFileLock';
import { replaceCheckpoint } from '../sharedFiles/checkpoint';
import { decodeSnapshot, emptyQueue, QueueSnapshot } from './model';
import { encodeCheckpoint } from './batch';
import { QueueAttachmentStore, syncQueueDirectory } from './attachments';

/** A lifetime writer lease. A busy/damaged lease or checkpoint is never treated as an empty queue. */
export class QueueStore {
    private readonly lock: OwnedFileLock;
    private readonly file: string;
    public readonly attachments: QueueAttachmentStore;
    /** The caller supplies extension-managed storage, not a pathname from a Webview. */
    public constructor(privateStorage: string, readonly key: string) {
        if (!path.isAbsolute(privateStorage) || !/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid queue storage location');
        const dir = path.join(privateStorage, 'chat-queues');
        this.file = path.join(dir, `${key}.json`);
        this.attachments = new QueueAttachmentStore(path.join(dir, `${key}.attachments`));
        this.lock = new OwnedFileLock(path.join(dir, `${key}.lock`), 'chat');
    }
    /** Establish single-writer ownership across extension windows before loading state. */
    public async acquire(): Promise<void> {
        const dir = path.dirname(this.file);
        await fs.mkdir(dir, {recursive:true, mode:0o700});
        if (!(await fs.lstat(dir)).isDirectory()) throw new Error('Invalid queue storage directory');
        await this.lock.acquire();
    }
    /** Read a complete atomically published version; no ownership or write side effects for read-only views. */
    public async read(required = false): Promise<QueueSnapshot> {
        try {
            const entry = await fs.lstat(this.file);
            if (!entry.isFile() || entry.nlink !== 1) throw new Error('Invalid queue checkpoint file');
            return decodeSnapshot(await fs.readFile(this.file, 'utf8'), this.key);
        } catch (error) {
            if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') return emptyQueue(this.key);
            throw error;
        }
    }
    /** Verify the live writer just before a commit or runtime handoff. */
    public check(): Promise<void> { return this.lock.check(); }
    /** Commit a synced private temporary file and its directory entry by same-directory rename. */
    public async save(state: QueueSnapshot): Promise<void> {
        await this.check();
        await replaceCheckpoint(this.file, encodeCheckpoint(state));
        if (state.schema >= 2) await syncQueueDirectory(path.dirname(this.file));
    }
    /** Reclaim unpublished staging files and previously referenced versions under the live writer lease. */
    public async collect(state: QueueSnapshot): Promise<void> {
        await this.check();
        // A previous owner may have stopped after rename but before syncing the checkpoint directory.
        await syncQueueDirectory(path.dirname(this.file));
        const retained = new Set<string>();
        for (const item of state.items) {
            for (const a of item.attachments ?? []) retained.add(a.id);
            for (const id of item.historyAttachmentIds ?? []) retained.add(id);
        }
        await this.attachments.collect(retained);
    }
    /** Release this acquisition only, after the in-process transaction queue has drained. */
    public release(): Promise<void> { return this.lock.release(); }
}
