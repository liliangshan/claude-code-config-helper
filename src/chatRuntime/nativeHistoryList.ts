/** @file Project-scoped native history listing shared by the sidebar and independent editors. */
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { SessionListItem } from '../chat/protocol';
import { readSessionTitle } from './chatSession';

const HISTORY_READERS = 8;
const WINDOW_BYTES = 65536;
const NATIVE_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;
type Picker = 'sidebar' | 'editor';

// One pool for all native-history pickers in this extension host. Queued workers own no file handle.
let available = HISTORY_READERS;
const waiting: Array<() => void> = [];

/** Reserve a read slot before opening a file; release it only after the handle has been closed. */
async function acquireSlot(): Promise<void> {
    if (available > 0) { available--; return; }
    await new Promise<void>(resolve => waiting.push(resolve));
}

/** Transfer the slot to the oldest waiter, or return it to the pool. */
function releaseSlot(): void {
    const next = waiting.shift();
    if (next) next(); else available++;
}

/** Read a small metadata window. The R03 title resolver independently reads complete JSONL records. */
async function readWindow(handle: fs.FileHandle, offset: number, length: number): Promise<string> {
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return buffer.toString('utf8', 0, bytesRead);
}

/** Preserve the sidebar's first-user-text fallback; the independent editor uses the session ID instead. */
function firstUserText(head: string): string {
    const start = head.indexOf('"role":"user"');
    if (start < 0) return '';
    const match = head.slice(start).match(/"text"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (!match) return '';
    try { return String(JSON.parse('"'+match[1]+'"')).replace(/[\r\n]+/g,' ').trim(); }
    catch { return ''; }
}

/** Read one file through one descriptor. Never select directories, symlinks, or sidechain sessions. */
async function readItem(directory: string, name: string, picker: Picker): Promise<SessionListItem | undefined> {
    const file = path.join(directory, name);
    // Inspect each candidate here so a vanished file or a failing stat cannot reject the whole directory scan.
    if (!(await fs.lstat(file)).isFile()) return;
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || !stat.size) return;
        const head = await readWindow(handle, 0, Math.min(stat.size, WINDOW_BYTES));
        const lf = head.indexOf('\n');
        if (/"isSidechain"\s*:\s*true/.test(lf < 0 ? head : head.slice(0, lf))) return;
        const sessionId = name.slice(0, -6);
        const fallback = picker === 'editor' ? sessionId : firstUserText(head);
        const summary = await readSessionTitle(handle, stat.size, fallback);
        if (!summary) return;
        const item: SessionListItem = { sessionId, summary, lastModified: stat.mtimeMs, fileSize: stat.size };
        if (picker === 'sidebar') {
            const branch = /"gitBranch"\s*:\s*"((?:[^"\\]|\\.)*)"/;
            item.gitBranch = branch.exec(head)?.[1];
            if (item.gitBranch === undefined && stat.size > WINDOW_BYTES) {
                item.gitBranch = branch.exec(await readWindow(handle, stat.size - WINDOW_BYTES, WINDOW_BYTES))?.[1];
            }
        }
        return item;
    } finally { await handle.close(); }
}

/** List every readable session from the requested project using a fixed number of workers.
 * @param directory Native project directory resolved by the calling chat from its own cwd and CLI config.
 * @param picker Selects the existing prompt/branch or session-ID fallback, never a different directory.
 * @returns Results newest first. A missing directory is empty; a directory-level failure is reported to the caller.
 */
export async function listNativeHistory(directory: string, picker: Picker): Promise<SessionListItem[]> {
    let entries: string[];
    try { entries = await fs.readdir(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    const candidates = entries.filter(name => NATIVE_FILE.test(name));
    const items: SessionListItem[] = [];
    let cursor = 0;
    /** Claim one name at a time; an entry can disappear or become unreadable after directory enumeration. */
    async function worker(): Promise<void> {
        while (cursor < candidates.length) {
            const name = candidates[cursor++];
            await acquireSlot();
            try {
                const item = await readItem(directory, name, picker);
                if (item) items.push(item);
            } catch { /* Skip only this entry; do not expose paths or transcript contents. */ }
            finally { releaseSlot(); }
        }
    }
    await Promise.all(Array.from({ length: Math.min(HISTORY_READERS, candidates.length) }, worker));
    return items.sort((a, b) => b.lastModified - a.lastModified || a.sessionId.localeCompare(b.sessionId));
}
