/** @file Read-only task results, separate from dispatch state and remote receipts. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { replaceCheckpoint } from '../sharedFiles/checkpoint';
import { directoryKey } from '../sharedFiles/workspaceRoots';
import { clipToolText, safeToolResult } from '../remoteWorkspace/toolResult';
import { redactCloudText } from '../cloudStorage/redaction';
import type { DetailIntegrity, DisplayBatchRow, Outcome } from './model';
import { MAX_REPLIES, MAX_REPLY_TEXT } from './taskReplies';

export type HistoryArea = 'main' | 'parallel' | 'editor';
export interface TaskResult {
    status: Exclude<Outcome, 'unknown'>;
    completedAt: number;
    task: string;
    result: string;
    /** Ordered visible replies before the final response. Absent in pre-3.2.134 files. */
    replies?: string[];
    truncated?: boolean;
    attachments: string[];
}
export interface HistoryWriter {
    readonly rootKey:string;
    readonly area:HistoryArea;
    write(id:string, record:HistoryItem):Promise<void>;
}
export type ResultDetail = Pick<TaskResult, 'task' | 'result'> & {truncated: boolean};
export type HistoryItem = TaskResult & {area: HistoryArea; truncated: boolean};

/** The caller resolves a trusted physical root before creating this local-only key. */
export function historyRootKey(root: string): string {
    return createHash('sha256').update(directoryKey(root)).digest('hex');
}
export interface HistoryPage { items: HistoryItem[]; next?: string; partial?: boolean }

const PAGE_SIZE = 10;
const FILE = /^(\d{13})-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.json$/;
const MAX_FILE = 1024 * 1024;
const MAX_TEXT = 64000;
export const PREVIEW_LIMIT = 160;
const MAX_NAMES = 32;

/** Only descend into actual private directories. Listing an empty workspace creates nothing. */
async function historyDirectory(root: string, create: boolean): Promise<string | undefined> {
    if (!path.isAbsolute(root) || directoryKey(await fs.realpath(root)) !== root) throw Error('Invalid workspace');
    let dir = root;
    for (const part of ['.LLSOAI', 'task-history']) {
        dir = path.join(dir, part);
        if (create) {
            try { await fs.mkdir(dir, { mode: 0o700 }); }
            catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
        }
        const stat = await fs.lstat(dir).catch(e => {
            if (!create && e.code === 'ENOENT') return undefined;
            throw e;
        });
        if (!stat) return undefined;
        if (!stat.isDirectory() || stat.isSymbolicLink() || directoryKey(await fs.realpath(dir)) !== dir) throw Error('Invalid history directory');
    }
    return dir;
}

/** Apply capture-time policy exactly once, before previewing, hashing or writing. */
export function normalizeHistory(area: HistoryArea, entry: TaskResult): HistoryItem {
    const task = safeToolResult(entry.task, [], MAX_TEXT);
    const result = safeToolResult(entry.result, [], MAX_TEXT);
    const attachments = entry.attachments.slice(0, MAX_NAMES).map(value => safeToolResult(value, [], 256).text);
    const replies: string[] = [];
    let remaining = MAX_REPLY_TEXT;
    let truncated = !!entry.truncated || task.truncated || result.truncated || entry.attachments.length > MAX_NAMES;
    for (const reply of entry.replies ?? []) {
        if (replies.length >= MAX_REPLIES || !remaining) { truncated = true; break; }
        const safe = safeToolResult(reply, [], remaining);
        if (safe.text) replies.push(safe.text);
        remaining -= safe.text.length;
        if (safe.truncated) { truncated = true; break; }
    }
    return {area, status:entry.status, completedAt:entry.completedAt, task:task.text, result:result.text, attachments,
        replies, truncated};
}

/** V1 covers exactly the persisted detail and its execution provenance, not the
 * mutable workspace file's own assertions or the current presentation policy. */
export function detailIntegrity(id:string, item:HistoryItem):DetailIntegrity {
    const fields=[1,item.area,id,item.completedAt,item.status,item.task,item.result,item.truncated];
    return {version:1,sha256:createHash('sha256').update(JSON.stringify(fields),'utf8').digest('hex')};
}

export function writeHistory(root:string, area:HistoryArea, id:string, entry:TaskResult):Promise<void> {
    return writeHistoryRecord(root,id,normalizeHistory(area,entry));
}

/** Only a host-normalized record is published, after the execution checkpoint. */
export async function writeHistoryRecord(root:string, id:string, data:HistoryItem):Promise<void> {
    const name = `${data.completedAt}-${id}.json`;
    if (!FILE.test(name)) throw Error('Invalid task history identity');
    const dir = await historyDirectory(root, true);
    if (!dir) throw Error('No history directory');
    await replaceCheckpoint(path.join(dir, name), JSON.stringify(data) + '\n');
}

/** Read only the allowlisted fields of a bounded, regular file, not names provided by a viewer. */
async function readItem(dir: string, name: string): Promise<HistoryItem> {
    const file = path.join(dir, name);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE || directoryKey(await fs.realpath(file)) !== file) throw Error('Invalid history file');
    const handle = await fs.open(file, 'r');
    try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > MAX_FILE) throw Error('History changed');
        const {area, status, completedAt, task, result, replies = [], attachments, truncated} = JSON.parse(await handle.readFile('utf8'));
        if (!['main','parallel','editor'].includes(area) || !['succeeded','cancelled','failed'].includes(status)
            || completedAt !== Number(name.slice(0,13)) || typeof task !== 'string' || task.length > MAX_TEXT
            || typeof result !== 'string' || result.length > MAX_TEXT || typeof truncated !== 'boolean'
            || !Array.isArray(replies) || replies.length > MAX_REPLIES || !replies.every(s => typeof s === 'string')
            || replies.reduce((sum, s) => sum + s.length, 0) > MAX_REPLY_TEXT
            || !Array.isArray(attachments) || attachments.length > MAX_NAMES
            || !attachments.every(s => typeof s === 'string' && s.length <= 256)) throw Error('Invalid history record');
        // Do not change saved fields before checking their capture-time digest.
        return {area,status,completedAt,task,result,replies,attachments,truncated};
    } finally { await handle.close(); }
}

/** Resolve exactly one history file. Missing or unusable evidence is not a reason to
 * enumerate other sessions or create a history directory. Only safe detail fields escape. */
export async function readHistoryItem(root: string, ref: NonNullable<DisplayBatchRow['detailRef']>,
    status: 'succeeded' | 'failed', preview?:string): Promise<ResultDetail | null> {
    try {
        const proof=ref.integrity;
        if (!proof || proof.version!==1 || typeof proof.sha256!=='string' || !/^[a-f0-9]{64}$/.test(proof.sha256)) return null;
        if (historyRootKey(root) !== ref.rootKey || !Number.isSafeInteger(ref.completedAt)
            || typeof ref.executionId !== 'string' || (status !== 'succeeded' && status !== 'failed')) return null;
        const name = `${ref.completedAt}-${ref.executionId}.json`;
        if (!FILE.test(name)) return null;
        const dir = await historyDirectory(root, false);
        if (!dir) return null;
        const item = await readItem(dir, name);
        if (item.completedAt !== ref.completedAt || item.status !== status || !item.result.trim()
            || detailIntegrity(ref.executionId,item).sha256!==proof.sha256
            || (preview!==undefined && clipToolText(item.result,PREVIEW_LIMIT)!==preview)) return null;
        // Verify persisted fields before applying today's output policy. The latter
        // may legitimately change the prefix without invalidating a saved record.
        const task = safeToolResult(item.task, [], MAX_TEXT);
        const result = safeToolResult(item.result, [], MAX_TEXT);
        if (!result.text.trim()) return null;
        return {task:task.text, result:result.text, truncated:item.truncated || task.truncated || result.truncated};
    } catch { return null; }
}

/** A keyset cursor prevents new completions from shifting the next page. No scan of old task bodies. */
export async function readHistory(root: string, before?: string): Promise<HistoryPage> {
    if (before !== undefined && (typeof before !== 'string' || !FILE.test(before))) throw Error('Invalid history cursor');
    const dir = await historyDirectory(root, false);
    const page: HistoryPage = {items: []};
    if (!dir) return page;
    const names = (await fs.readdir(dir)).filter(n => FILE.test(n) && (!before || n < before)).sort().reverse();
    for (const [index, name] of names.entries()) {
        try {
            const item=await readItem(dir,name);
            // The independent cursor-based history list also supports pre-integrity files.
            page.items.push({...item,task:redactCloudText(item.task),result:redactCloudText(item.result),
                replies:(item.replies ?? []).map(value=>redactCloudText(value)),
                attachments:item.attachments.map(value=>redactCloudText(value))});
        }
        catch { page.partial = true; }
        if (page.items.length === PAGE_SIZE || index >= 99) {
            if (index+1 < names.length) page.next = name;
            break;
        }
    }
    return page;
}
