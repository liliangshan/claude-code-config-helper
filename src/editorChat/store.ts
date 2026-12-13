/** @file Independent editor conversation persistence and single-writer ownership. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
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

/** One file queue and exclusive lock per conversation; sidebar files are never touched. */
export class EditorConversationStore {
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
        if (EditorConversationStore.localOwners.has(directory)) {
            throw Object.assign(new Error('EEXIST: conversation has an unreleased local owner'), { code: 'EEXIST' });
        }
        EditorConversationStore.localOwners.set(directory, this);
        try { this.owner = await fs.open(path.join(directory, 'runtime.lock'), 'wx', 0o600); }
        catch (error) { EditorConversationStore.localOwners.delete(directory); throw error; }
        this.ownerToken = randomUUID();
        try {
            await this.owner.writeFile(JSON.stringify({ ownerToken: this.ownerToken, pid: process.pid, createdAt: Date.now() }));
        } catch (error) {
            // No CLI was admitted. Close the descriptor but leave incomplete identity evidence for inspection.
            await this.owner.close(); this.owner = undefined;
            EditorConversationStore.localOwners.delete(directory);
            throw error;
        }
        this.heartbeat = setInterval(() => { if (this.owner) void this.owner.utimes(new Date(), new Date()).catch(() => {}); }, 10000);
    }
    /** Load a recoverable atomic checkpoint, never silently replace a broken record. */
    public async load(): Promise<EditorConversation> {
        const directory = await this.resolveDirectory();
        const file = path.join(directory, 'meta.json');
        if ((await fs.lstat(file)).isSymbolicLink()) throw new Error('Session metadata symlink rejected');
        const meta = await fs.stat(file);
        if (!meta.isFile()) throw new Error('Invalid conversation metadata file');
        const value = validateConversation(JSON.parse(await fs.readFile(file, 'utf8')));
        if (value.conversationId !== this.id || await fs.realpath(value.cwd) !== await fs.realpath(this.cwd)) throw new Error('Session identity mismatch');
        return value;
    }
    /** Serialize once without transient drafts; validate identity and atomically commit before acknowledging success. */
    public save(value: EditorConversation): Promise<void> {
        if (this.releasing) return Promise.reject(new Error('Session ownership is being released'));
        validateConversation(value);
        if (value.conversationId !== this.id) return Promise.reject(new Error('Wrong conversation store'));
        const revision = value.revision;
        const serialized = JSON.stringify({ ...value, draft: undefined });
        const operation = this.queue.then(async () => {
            if (!this.owner) throw new Error('Session ownership lost');
            const lock = JSON.parse(await fs.readFile(path.join(this.directory, 'runtime.lock'), 'utf8'));
            if (lock.ownerToken !== this.ownerToken) throw new Error('Session owner changed');
            const target = path.join(this.directory, 'meta.json');
            try {
                if ((await fs.lstat(target)).isSymbolicLink()) throw new Error('Metadata symlink rejected');
                const previous = validateConversation(JSON.parse(await fs.readFile(target, 'utf8')));
                if (previous.revision >= revision) throw new Error('Conversation revision conflict');
            } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            const file = path.join(this.directory, `${randomUUID()}.tmp`);
            // Only remove a temporary file created by this owner, including after a short write or failed sync.
            const handle = await fs.open(file, 'wx', 0o600);
            try {
                try { await handle.writeFile(serialized); await handle.sync(); } finally { await handle.close(); }
                await fs.rename(file, target);
            } finally { await fs.rm(file, { force: true }).catch(() => {}); }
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
    /** Reclaim an unchanged, identified dead-host lock. A live/unknown PID, bad record or competing recovery never authorizes unlink. */
    public async recover(): Promise<void> {
        const directory = await this.resolveDirectory(), file = path.join(directory, 'runtime.lock');
        if (EditorConversationStore.localOwners.has(directory)) throw new Error('Conversation still has a local owner');
        const before = await fs.lstat(file, {bigint:true});
        if (!before.isFile()) throw new Error('Invalid session lock file');
        const raw = await fs.readFile(file, 'utf8');
        let owner;
        try { owner = JSON.parse(raw); } catch { throw new Error('Invalid session lock'); }
        if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !Number.isSafeInteger(owner.createdAt)
            || typeof owner.ownerToken !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(owner.ownerToken)) throw new Error('Invalid session lock');
        try { process.kill(owner.pid, 0); throw new Error('Session owner is still running'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
        // Two recovering windows must not both pass a read/compare and then unlink a newly acquired lock.
        // Pin the inspected inode with an exclusive per-owner hard link; if unsupported or already claimed, fail closed.
        const claim = path.join(directory, `.recover-${owner.ownerToken}`);
        await fs.link(file, claim);
        try {
            const pinned = await fs.lstat(claim, {bigint:true});
            if (!pinned.isFile() || pinned.dev !== before.dev || pinned.ino !== before.ino
                || await fs.readFile(claim, 'utf8') !== raw) throw new Error('Session owner changed');
            const current = await fs.lstat(file, {bigint:true});
            if (current.dev !== pinned.dev || current.ino !== pinned.ino) throw new Error('Session owner changed');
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
    /** Inspect only other locked conversations for a duplicate CLI owner; never reload the selected history. */
    public static async assertSessionAvailable(cwd: string, id: string, sessionId: string): Promise<void> {
        const directory = path.join(await fs.realpath(cwd), '.LLSOAI', 'editor-sessions');
        if ((await fs.lstat(directory)).isSymbolicLink()) throw new Error('Session list directory symlink rejected');
        for (const name of await fs.readdir(directory)) {
            if (name === id || !/^[0-9a-f-]{36}$/i.test(name)) continue;
            try { await fs.lstat(path.join(directory, name, 'runtime.lock')); }
            catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
            const other = await new EditorConversationStore(cwd, name).load();
            if (other.cliSessionId === sessionId) throw new Error('CLI history is already active in another conversation');
        }
    }
    /** Enumerate records and locks without creating folders or discarding malformed histories. */
    public static async list(cwd: string): Promise<EditorHistoryEntry[]> {
        const directory = path.join(cwd, '.LLSOAI', 'editor-sessions');
        let names: string[];
        try { if ((await fs.lstat(directory)).isSymbolicLink()) throw new Error('Session list directory symlink rejected'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
        try { names = await fs.readdir(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
        return Promise.all(names.filter(name => /^[0-9a-f-]{36}$/i.test(name)).map(async id => {
            let occupied = false;
            try { await fs.lstat(path.join(directory, id, 'runtime.lock')); occupied = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            try { return { id, occupied, conversation: await new EditorConversationStore(cwd, id).load() }; }
            catch (error) { return { id, occupied, error: String(error) }; }
        }));
    }
}
