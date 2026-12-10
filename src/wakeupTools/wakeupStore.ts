/** @file Host-side v1 wakeup checkpoints; serialize mutations and claim each persisted round before dispatch. */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { nextWakeupDate } from './wakeupDate';
import { replaceCheckpoint, withCheckpointLock } from '../sharedFiles/checkpoint';

/** Durable schedule. Legacy one-shot records need not specify round counters. */
export interface WakeupJob {
    id: string;
    prompt: string;
    reason?: string;
    createdAt: string;
    fireAt: string;
    intervalSeconds?: number;
    remainingFires?: number;
    firedCount?: number;
}

/** Version 1 remains readable; unrelated entries and extra metadata survive incremental mutations. */
export interface PersistedWakeups { version: number; savedAt: string; jobs: WakeupJob[]; receipts?: WakeupReceipt[] }
/** Transport evidence only. No prompt, reason, CLI error or response is copied into the journal. */
export interface WakeupReceipt { id: string; createdAt: string; fireAt: string; round: number; status: 'not_delivered' | 'delivered' | 'unknown' }

/** Identify the exact R09 round even if another writer already advanced the same repeating job. */
function sameReceipt(a: WakeupReceipt, b: WakeupReceipt): boolean {
    return a.id === b.id && a.createdAt === b.createdAt && a.fireAt === b.fireAt && a.round === b.round;
}
type Disk = Omit<PersistedWakeups, 'jobs'> & {jobs: unknown[]};
/** Only the writer that advanced/deleted the expected round receives `fired`; peers may follow the persisted successor. */
export interface WakeupClaim { fired?: WakeupJob; next?: WakeupJob }

/** Ignore invalid individual records when scheduling, without treating an unreadable file as empty. */
function isValidJob(raw: unknown): raw is WakeupJob {
    if (!raw || typeof raw !== 'object') return false;
    const job = raw as Record<string, unknown>;
    return typeof job.id === 'string' && !!job.id && typeof job.prompt === 'string' && !!job.prompt
        && typeof job.createdAt === 'string' && typeof job.fireAt === 'string' && Number.isFinite(Date.parse(job.fireAt))
        && (job.reason === undefined || typeof job.reason === 'string')
        && (job.intervalSeconds === undefined || (typeof job.intervalSeconds === 'number' && Number.isFinite(job.intervalSeconds) && job.intervalSeconds > 0))
        && (job.remainingFires === undefined || (typeof job.remainingFires === 'number' && Number.isInteger(job.remainingFires) && job.remainingFires >= 0))
        && (job.firedCount === undefined || (typeof job.firedCount === 'number' && Number.isInteger(job.firedCount) && job.firedCount >= 0));
}

/** A missing file is the initial state; do not overwrite damaged or unsupported checkpoints. */
async function readDisk(file: string): Promise<Disk> {
    let text: string;
    try { text = await fs.readFile(file, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {version:1,savedAt:'',jobs:[]}; throw error; }
    let disk: Disk;
    try { disk = JSON.parse(text); } catch { throw new Error('Invalid wakeup checkpoint'); }
    if (disk?.version !== 1 || !Array.isArray(disk.jobs) || (disk.receipts !== undefined && (!Array.isArray(disk.receipts) || disk.receipts.some(r =>
        !r || typeof r.id !== 'string' || typeof r.createdAt !== 'string' || typeof r.fireAt !== 'string' || !Number.isSafeInteger(r.round) || r.round < 1 ||
        !['unknown','not_delivered','delivered'].includes(r.status))))) throw new Error('Invalid or unsupported wakeup checkpoint');
    return disk;
}

/** File-backed round ownership shared by windows, with per-instance call ordering and a fixed storage scope. */
export class WakeupStore {
    private queue: Promise<void> = Promise.resolve();
    private boundFile?: string;
    /** @param explicitFile Session-private file for independent chats; otherwise bind the workspace root at first use. */
    public constructor(private readonly explicitFile?: string) {}

    /** Resolve the same file for a timer and every later claim/cancellation, even if workspace folders change. */
    private file(): string {
        return this.boundFile ??= path.resolve(this.explicitFile ?? path.join(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir(), '.LLSOAI', 'wakeups.json'));
    }

    /** Read the last atomic checkpoint after writes already admitted by this instance. */
    public async load(): Promise<WakeupJob[]> {
        const file = this.file();
        await this.queue;
        return (await readDisk(file)).jobs.filter(isValidJob);
    }

    /** Serialize read/compare/replace against the latest disk state, committing before a success result is released. */
    private mutate<T>(edit: (disk: Disk) => {jobs?: unknown[]; receipts?: WakeupReceipt[]; result:T}): Promise<T> {
        const file = this.file();
        const op = this.queue.then(() => withCheckpointLock(file, async () => {
            const disk = await readDisk(file);
            const {jobs, receipts, result} = edit(disk);
            if (jobs || receipts) await replaceCheckpoint(file, JSON.stringify({...disk, savedAt:new Date().toISOString(), jobs: jobs ?? disk.jobs, ...(receipts ? {receipts} : {})}, null, 2)+'\n');
            return result;
        }));
        this.queue = op.then(()=>{},()=>{});
        return op;
    }

    /** Return claimed rounds, not runnable jobs. Restoring timers never enumerates this list. */
    public async listReceipts(): Promise<WakeupReceipt[]> {
        const file = this.file();
        await this.queue;
        return (await readDisk(file)).receipts ?? [];
    }

    /** Finalize only the original claim; never recreate a job or replace another round's evidence. */
    public settleReceipt(fired: WakeupJob, status: WakeupReceipt['status']): Promise<void> {
        const key: WakeupReceipt = {id:fired.id, createdAt:fired.createdAt, fireAt:fired.fireAt, round:fired.firedCount!, status};
        return this.mutate(disk => {
            const receipts = [...(disk.receipts ?? [])];
            const i = receipts.findIndex(r => sameReceipt(r, key));
            if (i < 0) throw new Error('Wakeup claim receipt not found');
            if (receipts[i].status !== 'unknown' || status === 'unknown') return {result:undefined};
            receipts[i] = key;
            return {receipts, result:undefined};
        });
    }

    /** Explicitly replace the list, used to clear an exclusively owned editor session on close. */
    public saveAll(jobs: WakeupJob[]): Promise<void> {
        const copy = jobs.map(job=>({...job}));
        return this.mutate(()=>({jobs:copy,result:undefined}));
    }

    /** Admit a newly scheduled job (same-ID replacement remains supported); never use upsert to advance a round. */
    public add(job: WakeupJob): Promise<void> {
        const copy = {...job};
        return this.mutate(disk=>({jobs:[...disk.jobs.filter(j=>!isValidJob(j) || j.id!==copy.id),copy],result:undefined}));
    }

    /** Remove the current and all future rounds of an ID. Return true only after durable removal. */
    public remove(id: string): Promise<boolean> {
        return this.mutate(disk=>{
            const jobs = disk.jobs.filter(j=>!isValidJob(j) || j.id!==id);
            return jobs.length===disk.jobs.length ? {result:false} : {jobs,result:true};
        });
    }

    /** Claim only the observed (id, creation, fire time, fired count). A stale timer can never recreate an absent job. */
    public claimDue(expected: WakeupJob, stillCurrent: () => boolean): Promise<WakeupClaim> {
        return this.mutate<WakeupClaim>(disk=>{
            if (!stillCurrent()) return {result:{}};
            const current = disk.jobs.find((j): j is WakeupJob => isValidJob(j) && j.id===expected.id);
            if (!current || current.createdAt!==expected.createdAt) return {result:{}};
            const now = Date.now(), count = current.firedCount ?? 0;
            if (count!==(expected.firedCount ?? 0) || current.fireAt!==expected.fireAt || Date.parse(current.fireAt)>now) return {result:{next:current}};
            const jobs = disk.jobs.filter(j=>!isValidJob(j) || j.id!==expected.id);
            if (current.remainingFires===0) return {jobs,result:{}};
            const fired = {...current, firedCount:count+1, remainingFires:Math.max(0,(current.remainingFires ?? 1)-1)};
            let next: WakeupJob | undefined;
            if (fired.remainingFires > 0 && current.intervalSeconds !== undefined) {
                // An overdue restore or legacy interval can put the successor beyond the Date range.
                try { next = {...fired, fireAt:new Date(nextWakeupDate(now, current.intervalSeconds)).toISOString()}; }
                catch { fired.remainingFires = 0; }
            }
            if (next) jobs.push(next);
            const receipt: WakeupReceipt = {id:fired.id, createdAt:fired.createdAt, fireAt:fired.fireAt, round:fired.firedCount, status:'unknown'};
            // A crash anywhere after claim leaves explicit uncertainty, never a pending/replayable job for this round.
            const receipts = [...(disk.receipts ?? []), receipt];
            return {jobs, receipts, result:{fired,next}};
        });
    }
}
