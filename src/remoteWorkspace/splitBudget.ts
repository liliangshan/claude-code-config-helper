/** @file Bound an atomic transcript including all compatibility metadata and the actual route. */
import type { SplitRecord, SplitSnapshot } from './splitTranscript';
import { clipToolText } from './toolResult';

export const RECORD_BYTES = 240 * 1024;
export const FRAME_BYTES = 256 * 1024;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Mutates only fresh wire records. Each field gets a single bounded pass. A changed
 * record contributes its exact JSON size delta, so a large batch is not re-encoded
 * after each clip. A rejected frame is never represented by an empty snapshot. */
export function fitSplitSnapshot(snapshot: SplitSnapshot, envelope: object): boolean {
    const size = bytes(snapshot);
    let excess = Math.max(size - RECORD_BYTES, bytes({...envelope, ...snapshot}) - FRAME_BYTES);
    if (excess <= 0) return true;
    const rows = snapshot.legacyHead ? [snapshot.legacyHead, ...snapshot.records] : snapshot.records;
    const shrink = (row: SplitRecord, change: Partial<SplitRecord>) => {
        const next = { ...row, ...change, truncated:true };
        const saved = bytes(row) - bytes(next);
        if (saved > 0) { Object.assign(row, next); excess -= saved; }
    };
    const shorten = (row: SplitRecord, field: 'text' | 'toolResult', minimum: number) => {
        if (row.fileResult) return;
        const original = row[field];
        if (!original || original.length <= minimum || excess <= 0) return;
        // Preserve as much as fits on the last affected row. At most 15 probes for 16K units.
        const target = bytes(original) - excess + (row.truncated ? 0 : 1);
        let low = minimum, high = original.length - 1;
        while (low < high) {
            const mid = Math.ceil((low + high) / 2);
            if (bytes(clipToolText(original, mid)) <= target) low = mid;
            else high = mid - 1;
        }
        shrink(row, { [field]:clipToolText(original, low) });
    };
    const trimList = (row: SplitRecord, field: 'toolPaths' | 'images') => {
        const list = row[field];
        if (!list) return;
        for (let n = list.length - 1; n >= 0 && excess > 0; n--) shrink(row, { [field]:list.slice(0, n) });
    };
    for (const row of rows) shorten(row, 'toolResult', 128);
    for (const row of rows) trimList(row, 'toolPaths');
    const latest = new Map<string, SplitRecord>();
    for (const row of rows) if (row.role !== 'tool') latest.set(row.role, row);
    for (const row of rows) {
        if (latest.get(row.role) === row) continue;
        shorten(row, 'text', 64); trimList(row, 'images');
    }
    for (const row of latest.values()) { trimList(row, 'images'); shorten(row, 'text', 64); }
    return excess <= 0 && bytes(snapshot) <= RECORD_BYTES && bytes({...envelope, ...snapshot}) <= FRAME_BYTES;
}
