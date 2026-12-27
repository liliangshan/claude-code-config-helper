/** @file Independent editor conversation persistence and single-writer ownership. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { planHistory, readConversation, readPage, writeHistoryArchive } from './pagedHistory';
import { replaceCheckpoint } from '../sharedFiles/checkpoint';
import { assertExited, compareStamp, lockHost, stamp } from '../sharedFiles/lockHost';
import type { ChatMessage, ChatComposerAttachment } from '../chat/protocol';
import type { ChatCliPermissionMode } from '../chat/cli/types';

/** No provider credentials are copied into session settings. */
export interface EditorSettings {
    normalModel: string; taskFlowModel: string; compactionModel: string;
    reasoningEffort: 'auto' | 'low' | 'medium' | 'high' | 'xhigh';
    permissionMode: ChatCliPermissionMode; subagentsEnabled: boolean; autoCompactEnabled: boolean;
    codePreviewEnabled: boolean; cacheTtl: 'default' | '5m' | '1h';
}
/** Durable conversation, distinct from a panel instance and CLI process generation. */
export interface EditorConversation {
    version: 1; conversationId: string; cwd: string; title: string; createdAt: number; updatedAt: number;
    revision: number; queueGeneration?:string; historyQueueGenerations?:Record<string,string>; cliSessionId?: string; cliConfigDir?: string; remoteTargetEpoch?: string; settings: EditorSettings;
    messages: ChatMessage[]; draft?: { text: string; attachments: ChatComposerAttachment[] };
    lastRunState: 'idle' | 'running' | 'interrupted' | 'closed';
}
/** List entry preserves corrupt or occupied conversations rather than treating them as missing. */
export interface EditorHistoryEntry { id: string; conversation?: EditorConversation; error?: string; occupied: boolean }

/** Constrain filesystem keys to host-generated UUIDs. */
export function assertConversationId(id: string): void {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('Invalid conversation ID');
}
/** Validate persisted identity and settings before launching any process. */
export function validateConversation(raw: unknown): EditorConversation {
    const value = raw as EditorConversation;
    if (!value || value.version !== 1 || typeof value.conversationId !== 'string') throw new Error('Invalid conversation schema');
    assertConversationId(value.conversationId);
    if (!path.isAbsolute(value.cwd) || !Array.isArray(value.messages) || !Number.isSafeInteger(value.revision)) throw new Error('Invalid conversation data');
    const s = value.settings;
    if (!s || !['auto', 'low', 'medium', 'high', 'xhigh'].includes(s.reasoningEffort)
        || !['default', 'acceptEdits', 'bypassPermissions', 'auto', 'dontAsk', 'plan'].includes(s.permissionMode)
        || !['default', '5m', '1h'].includes(s.cacheTtl)) throw new Error('Invalid conversation settings');
    for (const key of ['normalModel', 'taskFlowModel', 'compactionModel'] as const) if (typeof s[key] !== 'string') throw new Error('Invalid model reference');
    for (const key of ['subagentsEnabled', 'autoCompactEnabled', 'codePreviewEnabled'] as const) if (typeof s[key] !== 'boolean') throw new Error('Invalid switch');
    if (value.cliSessionId) assertConversationId(value.cliSessionId);
    return value;
}

/** File identity is a cache key only: any change forces fresh validation on the owning lane. */
async function checkpointIdentity(file:string):Promise<string|undefined> {
    try {
        const stat=await fs.lstat(file,{bigint:true});
        if(!stat.isFile())throw Error('Invalid conversation metadata file');
        return [stat.dev,stat.ino,stat.ctimeNs,stat.mtimeNs,stat.size].join(':');
    } catch(error) {
        if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;
        throw error;
    }
}

/** One file queue and exclusive lock per conversation; sidebar files are never touched. */
export class EditorConversationStore {
    private verified?: {identity:string|undefined; revision:number};
    /** A live in-process reservation remains authoritative even if the on-disk directory entry vanishes. */
    private static readonly localOwners = new Map<string, EditorConversationStore>();
    private queue: Promise<void> = Promise.resolve();
    private owner?: fs.FileHandle;
    private ownerToken = randomUUID();
    /** Keep the original file identity across a failed unlink, including on platforms requiring close before unlink. */
    private releaseIdentity?: {dev: bigint; ino: bigint};
    private releasing = false;
    private releasePromise?: Promise<void>;
    private heartbeat?: NodeJS.Timeout;
    private directory = '';
    /** @param cwd Explicit workspace root; @param id Stable conversation UUID. */
    public constructor(public readonly cwd: string, public readonly id: string) { assertConversationId(id); }
    /** Resolve private storage and reject symlink components. */
    public async resolveDirectory(): Promise<string> {
        let current = await fs.realpath(this.cwd);
        for (const part of ['.LLSOAI', 'editor-sessions', this.id]) {
            current = path.join(current, part); await fs.mkdir(current, { recursive: true, mode: 0o700 });
            if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('Session storage symlink rejected');
        }
        this.directory = current; return current;
    }
    /** Acquire process ownership before restoring a CLI history. */
    public async acquire(): Promise<void> {
        if (this.owner || this.releasing) throw new Error('Conversation ownership is not yet released');
        const directory = await this.resolveDirectory();
        const host = await lockHost(true);
        if (EditorConversationStore.localOwners.has(directory)) {
            throw Object.assign(new Error('EEXIST: conversation has an unreleased local owner'), { code: 'EEXIST' });
        }
        EditorConversationStore.localOwners.set(directory, this);
        try { this.owner = await fs.open(path.join(directory, 'runtime.lock'), 'wx', 0o600); }
        catch (error) { EditorConversationStore.localOwners.delete(directory); throw error; }
        this.ownerToken = randomUUID();
        try {
            const createdAt = Date.now();
            const identity = stamp(host, `${this.id}:${this.ownerToken}:${process.pid}:${createdAt}`);
            await this.owner.writeFile(JSON.stringify({ ownerToken: this.ownerToken, pid: process.pid, createdAt,
                ...(identity ? {version:2,identity} : {}) }));
        } catch (error) {
            // No CLI was admitted. Close the descriptor but leave incomplete identity evidence for inspection.
            await this.owner.close(); this.owner = undefined;
            EditorConversationStore.localOwners.delete(directory);
            throw error;
        }
        this.heartbeat = setInterval(() => { if (this.owner) void this.owner.utimes(new Date(), new Date()).catch(() => {}); }, 10000);
    }
    /** Session list snapshots are hints. Revalidate any collision on the exact open path. */
    public async acquireOrRecover():Promise<void> {
        try { await this.acquire(); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;
            await this.recover();
            await this.acquire();
        }
    }
    /** Read the selected history or only its list metadata. Never write during enumeration. */
    public async load(metadataOnly = false): Promise<EditorConversation> {
        const directory = await this.resolveDirectory();
        const file = path.join(directory, 'meta.json');
        const identity = await checkpointIdentity(file);
        const value = validateConversation(await readConversation(file, metadataOnly));
        if (value.conversationId !== this.id || await fs.realpath(value.cwd) !== await fs.realpath(this.cwd)) throw new Error('Session identity mismatch');
        if (!metadataOnly) {
            if (!identity || identity !== await checkpointIdentity(file)) throw Error('History changed during load');
            this.verified = { identity, revision: value.revision };
        }
        return value;
    }
    /** Resolve only one selected page, never expose disk references to the Webview. */
    public async page(rows: ChatMessage[]): Promise<ChatMessage[]> {
        return readPage(this.directory || await this.resolveDirectory(), rows);
    }
    /** Stream a standalone archive before deliberately switching histories. */
    public async archive(value: EditorConversation): Promise<void> {
        await this.queue;
        await this.assertOwner();
        if (value.conversationId !== this.id) throw new Error('Wrong conversation store');
        await writeHistoryArchive(this.directory, value);
    }
    /** Check the lifetime writer again after slow work, including the first legacy conversion. */
    private async assertOwner(): Promise<void> {
        if (!this.owner) throw new Error('Session ownership lost');
        const lock = JSON.parse(await fs.readFile(path.join(this.directory, 'runtime.lock'), 'utf8'));
        if (lock.ownerToken !== this.ownerToken || lock.pid !== process.pid) throw new Error('Session owner changed');
    }
    /** 手动重启可以容忍写盘失败，但不能在锁丢失或历史被其他写入者替换后再启动同一会话。 */
    public async verifyRestartOwner(): Promise<void> {
        await this.queue;
        await this.assertOwner();
        if (this.verified && this.verified.identity !== await checkpointIdentity(path.join(this.directory, 'meta.json'))) {
            throw new Error('Conversation changed since load');
        }
    }
    /** Freeze input at admission; commit page bodies before publishing their manifest. */
    public async save(value: EditorConversation): Promise<void> {
        if (this.releasing) return Promise.reject(new Error('Session ownership is being released'));
        validateConversation(value);
        if (value.conversationId !== this.id) return Promise.reject(new Error('Wrong conversation store'));
        const revision = value.revision;
        const plan = planHistory(value);
        const operation = this.queue.then(async () => {
            await this.assertOwner();
            const target = path.join(this.directory, 'meta.json');
            const before = await checkpointIdentity(target);
            if (this.verified && this.verified.identity !== before) throw new Error('Conversation changed since load');
            if (before) {
                const previous = this.verified ? this.verified.revision : (await this.load()).revision;
                if (previous >= revision) throw new Error('Conversation revision conflict');
            }
            await plan.prepare(this.directory);
            await this.assertOwner();
            if (before !== await checkpointIdentity(target)) throw new Error('Conversation changed during save');
            await replaceCheckpoint(target, plan.serialized);
            this.verified = { identity: await checkpointIdentity(target), revision };
            plan.committed();
        });
        this.queue = operation.catch(() => {}); return operation;
    }
    /** Drain previously admitted writes, then release only this acquisition. A failed cleanup remains retryable. */
    public release(): Promise<void> {
        if (this.releasePromise) return this.releasePromise;
        if (!this.owner && !this.releaseIdentity) return Promise.resolve();
        this.releasing = true;
        if (this.heartbeat) clearInterval(this.heartbeat);
        this.releasePromise = this.releaseOwned().then(() => {
            if (EditorConversationStore.localOwners.get(this.directory) === this) EditorConversationStore.localOwners.delete(this.directory);
            this.releaseIdentity = undefined; this.releasing = false;
        }).finally(() => { this.releasePromise = undefined; });
        return this.releasePromise;
    }

    /** Close the acquired descriptor before unlink (Windows); retain its identity if close/read/unlink fails. */
    private async releaseOwned(): Promise<void> {
        await this.queue;
        if (this.owner) {
            this.releaseIdentity ??= await this.owner.stat({bigint:true});
            await this.owner.close(); this.owner = undefined;
        }
        const file = path.join(this.directory, 'runtime.lock');
        try {
            const stat = await fs.lstat(file, {bigint:true});
            const identity = this.releaseIdentity;
            if (!identity || !stat.isFile() || stat.dev !== identity.dev || stat.ino !== identity.ino) throw new Error('Session owner changed');
            const lock = JSON.parse(await fs.readFile(file, 'utf8'));
            if (lock?.ownerToken !== this.ownerToken || lock.pid !== process.pid) throw new Error('Session owner changed');
            await fs.unlink(file);
        } catch (error) {
            // A missing pathname is sufficient ONLY here: this instance owned the descriptor and has closed it.
            // Runtime.close also requires confirmed CLI exit before it ever calls release().
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
    }
    /** Only a verified previous boot of this host can override a reused PID. */
    private static async checkDeadOwner(raw:string,id:string):Promise<string> {
        let owner;
        try { owner=JSON.parse(raw); } catch { throw new Error('Invalid session lock'); }
        if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid<=0 || owner.pid>0x7fffffff
            || !Number.isSafeInteger(owner.createdAt) || owner.createdAt<=0 || typeof owner.ownerToken!=='string'
            || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(owner.ownerToken)) throw new Error('Invalid session lock');
        if ('version' in owner || 'identity' in owner) {
            const state=compareStamp(await lockHost(true),owner.identity,`${id}:${owner.ownerToken}:${owner.pid}:${owner.createdAt}`);
            if (owner.version!==2 || state==='unknown') throw new Error('Cannot verify session owner');
            if (state==='previous') return owner.ownerToken;
        }
        assertExited(owner.pid);
        return owner.ownerToken;
    }
    /** Reclaim only a verified orphan. Re-check the pinned identity before unlinking. */
    public async recover(): Promise<void> {
        const directory = await this.resolveDirectory(), file = path.join(directory, 'runtime.lock');
        if (EditorConversationStore.localOwners.has(directory)) throw new Error('Conversation still has a local owner');
        const before = await fs.lstat(file, {bigint:true});
        if (!before.isFile() || before.ino===0n || before.size>2048n) throw new Error('Invalid session lock file');
        const raw = await fs.readFile(file, 'utf8');
        const ownerToken = await EditorConversationStore.checkDeadOwner(raw,this.id);
        // Two recovering windows must not both pass a read/compare and then unlink a newly acquired lock.
        // Pin the inspected inode with an exclusive per-owner hard link; if unsupported or already claimed, fail closed.
        const claim = path.join(directory, `.recover-${ownerToken}`);
        await fs.link(file, claim);
        try {
            const pinned = await fs.lstat(claim, {bigint:true});
            if (!pinned.isFile() || pinned.nlink!==2n || pinned.dev !== before.dev || pinned.ino !== before.ino
                || await fs.readFile(claim, 'utf8') !== raw) throw new Error('Session owner changed');
            const current = await fs.lstat(file, {bigint:true});
            if (EditorConversationStore.localOwners.has(directory) || current.dev !== pinned.dev || current.ino !== pinned.ino
                || current.nlink!==2n || current.ctimeNs!==pinned.ctimeNs) throw new Error('Session owner changed');
            await fs.unlink(file);
        } finally { await fs.unlink(claim); }
    }
    /** Check one saved identity without parsing any histories or creating storage directories. */
    public static async exists(cwd: string, id: string): Promise<boolean> {
        assertConversationId(id);
        let current = await fs.realpath(cwd);
        try {
            for (const component of ['.LLSOAI', 'editor-sessions', id, 'meta.json']) {
                current = path.join(current, component);
                if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('Session storage symlink rejected');
            }
            return true;
        } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    }
    /** Read-only listing and SID duplicate checks should not count a proven orphan as a live editor.
     * Never reclaim or create files until the user opens that exact conversation. */
    private static async occupied(directory:string,id:string):Promise<boolean> {
        const dir=path.join(directory,id), file=path.join(dir,'runtime.lock');
        if (this.localOwners.has(dir)) return true;
        try {
            const parent=await fs.lstat(dir);
            if (!parent.isDirectory()) return true;
            const before=await fs.lstat(file,{bigint:true});
            if (!before.isFile() || before.ino===0n || before.size>2048n || before.nlink!==1n) return true;
            const raw=await fs.readFile(file,'utf8');
            await this.checkDeadOwner(raw,id);
            const after=await fs.lstat(file,{bigint:true});
            return this.localOwners.has(dir) || before.dev!==after.dev || before.ino!==after.ino || before.ctimeNs!==after.ctimeNs;
        } catch(error) { return (error as NodeJS.ErrnoException).code!=='ENOENT'; }
    }
    /** Inspect only other locked conversations for a duplicate CLI owner; never reload the selected history. */
    public static async assertSessionAvailable(cwd: string, id: string, sessionId: string): Promise<void> {
        const directory = path.join(await fs.realpath(cwd), '.LLSOAI', 'editor-sessions');
        if ((await fs.lstat(directory)).isSymbolicLink()) throw new Error('Session list directory symlink rejected');
        for (const name of await fs.readdir(directory)) {
            if (name === id || !/^[0-9a-f-]{36}$/i.test(name)) continue;
            if (!await this.occupied(directory,name)) continue;
            const other = await new EditorConversationStore(cwd, name).load(true);
            if (other.cliSessionId === sessionId) throw new Error('CLI history is already active in another conversation');
        }
    }
    /** Enumerate records and locks without creating folders or discarding malformed histories. */
    public static async list(cwd: string): Promise<EditorHistoryEntry[]> {
        const directory = path.join(cwd, '.LLSOAI', 'editor-sessions');
        let names: string[];
        try { if ((await fs.lstat(directory)).isSymbolicLink()) throw new Error('Session list directory symlink rejected'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
        try { names = await fs.readdir(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
        const entries: EditorHistoryEntry[] = [];
        // Do not parse every large conversation concurrently just to display its title.
        for (const id of names.filter(name => /^[0-9a-f-]{36}$/i.test(name))) {
            const occupied = await this.occupied(directory,id);
            try { entries.push({ id, occupied, conversation: await new EditorConversationStore(cwd, id).load(true) }); }
            catch (error) { entries.push({ id, occupied, error: String(error) }); }
        }
        return entries;
    }
}
