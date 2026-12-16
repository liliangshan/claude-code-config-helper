/** @file Workspace task-flow checkpoints: atomic writes, same-instance ordering and cross-window conflict detection. */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as vscode from 'vscode';
import { replaceCheckpoint as replaceFile, withCheckpointLock as transaction } from '../sharedFiles/checkpoint';
import { Logger } from '../logger';
import { mergeChanges, sameDefinition, TaskFlowConflict } from './checkpointMerge';
import type { LlsTaskSnapshot, LlsTaskWorkflow } from './types';

/** Version 1 remains readable by older clients. New writers identify distinct workflow lifetimes, not wall-clock order. */
export interface PersistedTaskFlow {
    version: number;
    savedAt: string;
    generation?: string;
    snapshot: LlsTaskSnapshot;
}
interface DiskState { record: PersistedTaskFlow | null; generation: string; revision: string }
interface Basis { local: LlsTaskSnapshot | null; generation: string; revision?: string }

/** Absence alone does not identify the same empty state after another window created and cleared a workflow. */
async function readOptional(file: string): Promise<string | undefined> {
    try { return await fs.readFile(file, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

/** Decode a legacy or current v1 file. Bad and unknown formats are never treated as writable empty files. */
async function readDisk(file: string): Promise<DiskState> {
    const text = await readOptional(file);
    if (text === undefined) {
        const epoch = await readOptional(`${file}.epoch`);
        return {record:null, generation:epoch ?? 'initial', revision:epoch ?? 'initial'};
    }
    let record: PersistedTaskFlow;
    try { record = JSON.parse(text); } catch { throw new Error('Invalid task-flow checkpoint'); }
    if (record?.version !== 1 || !record.snapshot || (record.snapshot.workflow !== null && !Array.isArray(record.snapshot.workflow?.tasks))) {
        throw new Error('Invalid or unsupported task-flow checkpoint');
    }
    const revision = createHash('sha256').update(text).digest('hex');
    // Compare the same logical v1 representation at load and at commit; hash the original bytes for clear/replace.
    if (record.snapshot.workflow) record.snapshot.workflow = normalizeWorkflow(record.snapshot.workflow);
    return {record, revision, generation:record.generation ?? `legacy:${revision}`};
}

/** Clone the caller's view: future changes to its in-memory tasks must not move the comparison baseline. */
function copy<T>(value:T):T { return JSON.parse(JSON.stringify(value)) as T; }

/** Order local reads/writes and reconcile independent windows only within the same workflow generation. */
export class TaskFlowStore {
    private pendingWrite: Promise<void> = Promise.resolve();
    private basis?: Basis;
    private boundFile?: string;
    /** @param explicitFile Independent editors supply a session-private path; sidebars bind their root at first use. */
    public constructor(private readonly explicitFile?: string) {}

    /** Capture one file for this store's lifetime so a queued write cannot migrate with the selected folder. */
    private file(): string {
        return this.boundFile ??= path.resolve(this.explicitFile ?? path.join(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir(), '.LLSOAI', 'task-flow.json'));
    }

    /** Match the already bound main-chat checkpoint, without rebinding it on a folder change. */
    public ownsMainRoot(cwd: string): boolean {
        return !this.explicitFile && !!cwd && this.boundFile === path.resolve(cwd, '.LLSOAI', 'task-flow.json');
    }

    /** Preserve admission order even when one operation fails; propagate its error to its own caller. */
    private enqueue<T>(action: () => Promise<T>):Promise<T> {
        const result=this.pendingWrite.then(action);
        this.pendingWrite=result.then(()=>{},()=>{});
        return result;
    }

    /** Read a detached snapshot. Restore stays tolerant, but failure does not authorize a later overwrite. */
    public load():Promise<LlsTaskSnapshot | null> {
        const file=this.file();
        return this.enqueue(async()=>{
            try {
                const disk=await transaction(file,()=>readDisk(file));
                const local = disk.record?.snapshot ?? null;
                this.basis={local:copy(local),generation:disk.generation,revision:disk.revision};
                return local?.workflow ? local : null;
            } catch {
                this.basis=undefined;
                Logger.warn('[llsTask.store] 任务流快照未能加载；不会覆盖原文件。');
                return null;
            }
        });
    }

    /** Save a detached snapshot; explicit creation carries one stable ID through coalesced writes. */
    public save(snapshot:LlsTaskSnapshot, creationId?:string):Promise<void> {
        this.file();
        const local=copy(snapshot);
        return this.enqueue(()=>this.writeSnapshot(local,creationId));
    }

    /** Commit against the caller's last acknowledged view, never against a stale wall-clock timestamp. */
    private async writeSnapshot(local:LlsTaskSnapshot, creationId?:string):Promise<void> {
        const file=this.file();
        await transaction(file,async()=>{
            const disk=await readDisk(file), base=this.basis;
            if (base ? base.generation!==disk.generation : disk.record!==null || disk.generation!=='initial') throw new TaskFlowConflict();
            const previous = base?.local;
            let generation = disk.generation;
            let merged = local;
            if (!previous || !disk.record || (creationId !== undefined && creationId !== generation) || !sameDefinition(previous.workflow,local.workflow)) {
                if (base && base.revision!==disk.revision) throw new TaskFlowConflict();
                generation = creationId ?? randomUUID();
            } else {
                if (isDeepStrictEqual(previous,local)) return; // No local delta: do not revert another window at shutdown.
                merged = mergeChanges(previous,local,disk.record.snapshot);
            }
            const payload:PersistedTaskFlow={...disk.record,version:1,savedAt:new Date().toISOString(),generation,snapshot:merged};
            const body=JSON.stringify(payload,null,2)+'\n';
            await replaceFile(file,body);
            // Do not silently rebase a stale caller onto other windows' fields it has never seen.
            this.basis={local,generation,revision:isDeepStrictEqual(local,copy(merged)) ? createHash('sha256').update(body).digest('hex') : undefined};
        });
    }

    /** Delete only the snapshot observed by this window. Keep a non-content epoch so stale writers cannot revive it. */
    public clear():Promise<void> {
        const file=this.file();
        return this.enqueue(()=>transaction(file,async()=>{
            const disk=await readDisk(file), base=this.basis;
            if (base ? base.revision!==disk.revision : disk.record!==null || disk.generation!=='initial') throw new TaskFlowConflict();
            const epoch=randomUUID();
            await replaceFile(`${file}.epoch`,epoch);
            if (disk.record) await fs.unlink(file);
            this.basis={local:null,generation:epoch,revision:epoch};
        }));
    }
}

/** Apply legacy v1 defaults consistently to both sides of a merge while preserving unrelated metadata. */
function normalizeWorkflow(raw: LlsTaskWorkflow): LlsTaskWorkflow {
    return {...raw, title:String(raw.title ?? ''), summary:String(raw.summary ?? ''), tasks:raw.tasks
        .filter(task => task && typeof task === 'object')
        .map((task,i) => ({...task, id:String(task.id ?? i+1), title:String(task.title ?? `Task ${i+1}`), description:String(task.description ?? '')}))};
}
