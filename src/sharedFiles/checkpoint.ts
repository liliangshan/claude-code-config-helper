/** @file Private atomic checkpoint writes and filesystem transactions shared by extension hosts. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

/** Replace one checkpoint using a private, synced temporary file in its own directory. */
export async function replaceCheckpoint(file: string, body: string): Promise<void> {
    const tmp = `${file}.${randomUUID()}.tmp`;
    const handle = await fs.open(tmp, 'wx', 0o600);
    try {
        try { await handle.writeFile(body); await handle.sync(); } finally { await handle.close(); }
        await fs.rename(tmp, file);
    } finally { await fs.rm(tmp, {force:true}); }
}

/** Serialize one read/compare/commit across extension hosts. Never steal an occupied lock, even on timeout. */
export async function withCheckpointLock<T>(file: string, action: () => Promise<T>): Promise<T> {
    await fs.mkdir(path.dirname(file), {recursive:true});
    const lock = `${file}.lock`;
    for (let attempt = 0; ; attempt++) {
        try { await fs.mkdir(lock, {mode:0o700}); break; }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            if (attempt >= 100) throw new Error('Checkpoint is busy; no changes were written.');
            await delay(10 + Math.floor(Math.random()*10));
        }
    }
    try { return await action(); } finally { await fs.rmdir(lock); }
}
