/**
 * @file `.LLSOAI/token-count.json` 持久化存储。
 *
 * 负责：
 * 1. 按工作区根定位 `.LLSOAI/token-count.json` 文件（无工作区则回退到 `~/.LLSOAI/`）；
 * 2. 防抖写入：锁内读取磁盘，仅合并本实例改过的会话，用独有临时文件原子替换；
 * 3. 比对同一会话的读取基线，冲突不覆盖磁盘；
 * 4. 定时提交失败保留变更，显式 flush / dispose 可重试并观察结果。
 *
 * 数据 schema 见 .LLSOAI/token-budget.md § 2。
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { replaceCheckpoint, withCheckpointLock } from '../../sharedFiles/checkpoint';
import { Logger } from '../../logger';
import { estimateCompactionThreshold } from '../../nativeCompactionPolicy';

/** 落盘目录名（位于工作区根或用户主目录下）。 */
const STORE_DIR_NAME = '.LLSOAI';

/** 落盘文件名。 */
const STORE_FILE_NAME = 'token-count.json';

/** 当前 schema 版本。 */
const SCHEMA_VERSION = 1;

/** 写盘防抖窗口（毫秒）。 */
const WRITE_DEBOUNCE_MS = 200;

/** history 滚动窗口大小。 */
const HISTORY_MAX = 50;

/** `compact.archivedSessionIds` 最大保留数。 */
const ARCHIVED_SESSION_MAX = 10;

/** 会话桶保留上限；超出后按 lastUpdated 淘汰最旧的。 */
const MAX_SESSIONS = 200;

/** 会话桶最长保留天数，超期直接丢弃。 */
const MAX_SESSION_AGE_DAYS = 30;

/** 单会话桶里的"current"快照。 */
export interface CurrentUsage {
    /** 输入 token 数（来自上游 usage 或 estimator）。 */
    inputTokens: number;
    /** 输出 token 数。 */
    outputTokens: number;
    /** 缓存写入 token。 */
    cacheCreationInputTokens: number;
    /** 缓存读取 token。 */
    cacheReadInputTokens: number;
    /** 用于阈值判定：普通输入 + 缓存写入 + 缓存读取。 */
    totalInputForBudget: number;
}

/** 压缩状态。 */
export interface CompactState {
    /** 是否有压缩任务在途。 */
    inProgress: boolean;
    /** 上次触发时间（ISO 8601 字符串），从未触发为 null。 */
    lastTriggeredAt: string | null;
    /** 上次触发时的 totalInputForBudget。 */
    lastTriggeredAtInput: number | null;
    /** 累计触发次数（含失败）。 */
    triggerCount: number;
    /** 上次结果。 */
    lastOutcome: 'success' | 'failed' | null;
    /** 上次失败错误。 */
    lastError: string | null;
    /** 最近一次摘要前 500 字。 */
    lastSummary: string | null;
    /** 上次压缩前 totalInputForBudget。 */
    lastBeforeTokens: number | null;
    /** 上次压缩后新 session 首轮 totalInputForBudget。 */
    lastAfterTokens: number | null;
    /** 已归档旧 sessionId（最多 ARCHIVED_SESSION_MAX 条）。 */
    archivedSessionIds: string[];
}

/** 单条 history 记录。 */
export interface UsageHistoryEntry {
    /** ISO 8601 时间。 */
    ts: string;
    /** 入账阶段：估算（请求侧）或权威（响应侧）。 */
    phase: 'request' | 'response';
    /** 数据来源。 */
    source: 'api' | 'estimated';
    /** request 阶段的估算增量。 */
    deltaInput?: number;
    /** response 阶段的 input token。 */
    inputTokens?: number;
    /** response 阶段的 output token。 */
    outputTokens?: number;
}

/** 单 session 桶。 */
export interface SessionUsage {
    /** CLI session_id。 */
    sessionId: string;
    /** 提供商 id。 */
    providerId: string;
    /** 模型 id（不含 providerId 前缀）。 */
    modelId: string;
    /** `<providerId>/<modelId>` 拼接，便于人眼检索。 */
    modelKey: string;
    /** 模型上下文上限。 */
    contextLimit: number;
    /** CLI 内部预留后的估算阈值，不是已确认触发点，也不用于扩展自动排队。 */
    threshold: number;
    /** 最近一次更新时间（ISO 8601）。 */
    lastUpdated: string;
    /** 最近一次数据来源。 */
    lastSource: 'api' | 'estimated';
    /** 当前轮快照（覆盖、不累加）。 */
    current: CurrentUsage;
    /** 压缩状态。 */
    compact: CompactState;
    /** 滚动历史窗口。 */
    history: UsageHistoryEntry[];
}

/** 顶层文件结构。 */
export interface TokenCountFile {
    /** schema 版本，固定 1。 */
    version: number;
    /** 文件级最近更新时间。 */
    lastUpdated: string;
    /** 按 sessionId 分桶。 */
    sessions: Record<string, SessionUsage>;
}

/**
 * 创建一份默认的空 SessionUsage 桶。
 *
 * @param sessionId    会话 id。
 * @param providerId   提供商 id。
 * @param modelId      模型 id。
 * @param contextLimit 上下文上限。
 * @returns 初始化好的 SessionUsage 实例。
 */
export function createEmptySession(
    sessionId: string,
    providerId: string,
    modelId: string,
    contextLimit: number
): SessionUsage {
    const now = new Date().toISOString();
    return {
        sessionId,
        providerId,
        modelId,
        modelKey: `${providerId}/${modelId}`,
        contextLimit,
        threshold: estimateCompactionThreshold(contextLimit),
        lastUpdated: now,
        lastSource: 'estimated',
        current: {
            inputTokens: 0,
            outputTokens: 0,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
            totalInputForBudget: 0
        },
        compact: {
            inProgress: false,
            lastTriggeredAt: null,
            lastTriggeredAtInput: null,
            triggerCount: 0,
            lastOutcome: null,
            lastError: null,
            lastSummary: null,
            lastBeforeTokens: null,
            lastAfterTokens: null,
            archivedSessionIds: []
        },
        history: []
    };
}

/**
 * `.LLSOAI/token-count.json` 文件存储。
 *
 * 按会话登记待写变更，200ms 防抖；定时器只记录失败，显式 flush 或 dispose 可观察结果并重试。
 */
export class TokenCountStore {
    /** 内存里的最新文件副本。 */
    private file: TokenCountFile = {
        version: SCHEMA_VERSION,
        lastUpdated: new Date().toISOString(),
        sessions: Object.create(null)
    };

    /** 是否已经从磁盘加载过。 */
    private loaded = false;

    /** 防抖定时器句柄。 */
    private writeTimer: NodeJS.Timeout | undefined;

    /** Every dirty bucket (including deletion) keeps a revision until its own commit succeeds. */
    private readonly dirty = new Map<string, number>();
    private revision = 0;
    private loading?: Promise<void>;
    private writes: Promise<void> = Promise.resolve();
    private boundPath?: string;
    /** Disk basis, separate from mutable live references. Used to reject same-bucket lost updates. */
    private basis = new Map<string, string>();

    /** 是否标记销毁。 */
    private disposed = false;

    /**
     * 同步取所有 session（内存视图）。
     *
     * @returns sessionId → SessionUsage 映射的浅拷贝。
     */
    public getAllSessions(): Record<string, SessionUsage> {
        return { ...this.file.sessions };
    }

    /**
     * 按 sessionId 读取一份桶；不存在返回 undefined。
     *
     * @param sessionId 会话 id。
     * @returns SessionUsage 引用（同一对象，调用方可直接 mutate 后调 {@link saveSession}）。
     */
    public getSession(sessionId: string): SessionUsage | undefined {
        return this.file.sessions[sessionId];
    }

    /**
     * 写入一份 SessionUsage 桶并触发防抖落盘。
     *
     * @param session 已修改的桶。
     */
    public saveSession(session: SessionUsage): void {
        if (this.disposed) return;
        this.filePath(); // Capture the workspace when accepting the change, not when the timer fires.
        session.lastUpdated = new Date().toISOString();
        this.file.sessions[session.sessionId] = session;
        this.dirty.set(session.sessionId, ++this.revision);
        this.file.lastUpdated = session.lastUpdated;
        this.scheduleWrite();
    }

    /**
     * 把旧 session 归档：从 sessions 中移除，但 sessionId 记入下一个新桶的
     * `compact.archivedSessionIds`（由调用方在创建新桶时写入）。
     *
     * 这里只负责删除旧桶并写盘。
     *
     * @param sessionId 待归档的旧 session id。
     */
    public archiveSession(sessionId: string): void {
        if (this.disposed) return;
        if (this.loaded && !this.file.sessions[sessionId]) return;
        this.filePath();
        delete this.file.sessions[sessionId];
        this.dirty.set(sessionId, ++this.revision);
        this.file.lastUpdated = new Date().toISOString();
        this.scheduleWrite();
    }

    /**
     * 把一条 history 记录追加到指定 session（自动裁剪到 HISTORY_MAX 条）。
     *
     * @param sessionId 会话 id。
     * @param entry     历史条目。
     */
    public appendHistory(sessionId: string, entry: UsageHistoryEntry): void {
        const session = this.file.sessions[sessionId];
        if (!session) return;
        session.history.push(entry);
        if (session.history.length > HISTORY_MAX) {
            session.history.splice(0, session.history.length - HISTORY_MAX);
        }
        this.saveSession(session);
    }

    /**
     * 把一个 sessionId 加入指定 session 的归档列表（截断到 ARCHIVED_SESSION_MAX）。
     *
     * @param sessionId 新 session id。
     * @param archived  待归档的旧 session id。
     */
    public pushArchivedSessionId(sessionId: string, archived: string): void {
        const session = this.file.sessions[sessionId];
        if (!session) return;
        session.compact.archivedSessionIds.unshift(archived);
        if (session.compact.archivedSessionIds.length > ARCHIVED_SESSION_MAX) {
            session.compact.archivedSessionIds.length = ARCHIVED_SESSION_MAX;
        }
        this.saveSession(session);
    }

    /** Share a cold read. A failed read never marks this instance loaded and can be retried. */
    public load(): Promise<void> {
        if (this.loaded) return Promise.resolve();
        return this.loading ??= this.loadInitial().finally(() => { this.loading = undefined; });
    }

    /** Only a missing file is empty. Preserve unsupported or damaged files for recovery. */
    private async readDisk(file: string): Promise<TokenCountFile> {
        let text: string;
        try { text = await fs.readFile(file, 'utf8'); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {version:SCHEMA_VERSION,lastUpdated:'',sessions:{}};
            throw error;
        }
        let disk: TokenCountFile;
        try { disk = JSON.parse(text); } catch { throw new Error('Invalid token-count checkpoint'); }
        if (disk?.version !== SCHEMA_VERSION || !disk.sessions || typeof disk.sessions !== 'object' || Array.isArray(disk.sessions)) {
            throw new Error('Unsupported token-count checkpoint');
        }
        return disk;
    }

    /** Overlay only local changes made during the read; never publish load-time migrations of another live window. */
    private async loadInitial(): Promise<void> {
        const disk = await this.readDisk(this.filePath());
        this.basis = new Map(Object.entries(disk.sessions).map(([id, value]) => [id, JSON.stringify(value)]));
        const sessions = Object.assign(Object.create(null), disk.sessions) as Record<string,SessionUsage>;
        for (const [id, session] of Object.entries(sessions)) {
            if (this.dirty.has(id)) continue;
            if (session?.compact?.inProgress) {
                session.compact.inProgress = false;
                session.compact.lastOutcome = 'failed';
                session.compact.lastError = 'previous CLI instance ended';
            }
            if (session && Number.isFinite(session.contextLimit)) session.threshold = estimateCompactionThreshold(session.contextLimit);
        }
        for (const id of this.dirty.keys()) {
            if (Object.prototype.hasOwnProperty.call(this.file.sessions, id)) sessions[id] = this.file.sessions[id]; else delete sessions[id];
        }
        this.file = {...disk, sessions}; this.pruneSessions(); this.loaded = true;
    }

    /**
     * 立即刷盘并停止后续防抖；用于 dispose 时清场。
     */
    public async dispose(): Promise<void> {
        this.disposed = true;
        if (this.writeTimer) {
            clearTimeout(this.writeTimer);
            this.writeTimer = undefined;
        }
        await this.flushNow();
    }

    /**
     * 按 200ms 防抖触发写盘。
     */
    private scheduleWrite(): void {
        if (this.disposed) return;
        if (this.writeTimer) clearTimeout(this.writeTimer);
        this.writeTimer = setTimeout(() => {
            this.writeTimer = undefined;
            void this.flushNow().catch(() => Logger.warn('[tokenBudget.store] 预算计数未保存；已保留待写变更。'));
        }, WRITE_DEBOUNCE_MS);
    }

    /** Queue explicit, timer and shutdown flushes behind one another. A failed operation leaves the queue reusable. */
    public flushNow(): Promise<void> {
        const op = this.writes.then(() => this.commit());
        this.writes = op.catch(() => {});
        return op;
    }

    /** Re-read the authoritative file under the cross-window lock; never publish the whole stale memory view. */
    private async commit(): Promise<void> {
        if (!this.dirty.size) return;
        await this.load();
        const file = this.filePath();
        await withCheckpointLock(file, async () => {
            const disk = await this.readDisk(file);
            const versions = new Map(this.dirty);
            const merged = Object.assign(Object.create(null), disk.sessions) as Record<string,SessionUsage>;
            for (const id of versions.keys()) {
                if (JSON.stringify(merged[id]) !== this.basis.get(id)) throw new Error('Budget session changed in another window; checkpoint not overwritten.');
                if (Object.prototype.hasOwnProperty.call(this.file.sessions, id)) merged[id] = this.file.sessions[id]; else delete merged[id];
            }
            const sessions = this.retainedSessions(merged);
            // Freeze both the body and its basis before awaiting IO. A later mutation gets a different revision.
            const committed = new Map([...versions.keys()].map(id => [id,JSON.stringify(sessions[id])]));
            await replaceCheckpoint(file, JSON.stringify({...disk, lastUpdated:new Date().toISOString(), sessions},null,2)+'\n');
            for (const [id,version] of versions) {
                const value = committed.get(id);
                if (value === undefined) this.basis.delete(id); else this.basis.set(id,value);
                if (this.dirty.get(id) === version) this.dirty.delete(id);
            }
            this.pruneSessions();
        });
    }

    /**
     * 淘汰过期与超量的会话桶。
     *
     * token-count.json 过去只增不减：每个新会话一个桶，长期使用后文件会涨到几 MB，
     * 而每次刷盘都要整文件序列化。这里按 lastUpdated 做两级裁剪，只改内存，
     * 随下一次 flushNow 落盘。
     */
    private pruneSessions(): void {
        this.file.sessions = this.retainedSessions(this.file.sessions);
    }

    /** Apply the same age and count limits to a merged checkpoint and to the local view. */
    private retainedSessions(sessions: Record<string, SessionUsage>): Record<string, SessionUsage> {
        const cutoff = Date.now() - MAX_SESSION_AGE_DAYS * 86_400_000;
        const entries = Object.entries(sessions)
            .filter(([, session]) => {
                const time = Date.parse(session?.lastUpdated ?? '');
                // lastUpdated 缺失或不可解析的桶按「无法判断新鲜度」保留，交给数量上限处理。
                return Number.isNaN(time) || time >= cutoff;
            })
            .sort((a, b) => (Date.parse(b[1]?.lastUpdated ?? '') || 0) - (Date.parse(a[1]?.lastUpdated ?? '') || 0))
            .slice(0, MAX_SESSIONS);
        return Object.assign(Object.create(null), Object.fromEntries(entries));
    }

    /** Bind this instance to one workspace, including timers and a shutdown that runs after folder changes. */
    private filePath(): string {
        return this.boundPath ??= path.resolve(this.resolveRoot(), STORE_DIR_NAME, STORE_FILE_NAME);
    }

    /**
     * 决定 `.LLSOAI/` 所在的根目录。
     *
     * 优先 VS Code 工作区根；无工作区时回退到 `os.homedir()`。
     *
     * @returns 根目录绝对路径。
     */
    private resolveRoot(): string {
        const folders = vscode.workspace.workspaceFolders;
        if (folders && folders.length > 0) return folders[0].uri.fsPath;
        return os.homedir();
    }
}
