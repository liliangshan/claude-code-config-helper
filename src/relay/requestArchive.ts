/** @file Local main/left request checkpoints. No HTTP envelopes, remote publication or replay. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { Logger } from '../logger';
import { replaceCheckpoint, withCheckpointLock } from '../sharedFiles/checkpoint';
import { directoryKey, filesystemFolder, owningFolder, physicalDirectorySync } from '../sharedFiles/workspaceRoots';
import { getRequestUsageReporter } from './usageReporter';
import { InvalidMessagesRequest, rejectInvalidConversion } from './requestValidation';
import { relayLocalDate } from './debugRecorder';
import { relayDiagnosticSecrets } from './failureDiagnostics';
import { archivedAddress, cloudField, imageSecrets, redactCloudText, signedText } from '../cloudStorage/redaction';
import type { UpstreamRequestContext } from './router';

export interface RequestArchiveTarget {
    readonly root: string;
    readonly area: 'main' | 'parallel';
    readonly owner: string;
    /** Before session/init the parallel relay's usage ID is a view identity, not the native CLI ID. */
    readonly pendingCliSession?: boolean;
    readonly incomingSessionId?: string;
}

/** Only native CLI UUIDs may become path components. Prefix fallback hashes to leave old archive trees untouched. */
function sessionDirectory(target: RequestArchiveTarget, usageSessionId: string): string {
    const nativeId = target.pendingCliSession ? target.incomingSessionId : usageSessionId;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (nativeId && uuid.test(nativeId)) return nativeId;
    if (target.area === 'main' && uuid.test(target.owner)) return target.owner;
    const fallback = target.area === 'main' ? nativeId || target.owner : target.owner;
    return fallback ? `fallback-${createHash('sha256').update(JSON.stringify([target.area, fallback])).digest('hex').slice(0, 32)}` : '';
}

/** Pin to an open, trusted filesystem folder. Never fall back to a different project or the OS temp dir. */
export function captureRequestArchive(cwd: string, area: RequestArchiveTarget['area'], owner: string): RequestArchiveTarget | undefined {
    try {
        if (!vscode.workspace.isTrusted || (area === 'parallel' && !owner)) return;
        const actual = physicalDirectorySync(cwd);
        if (!actual) return;
        const roots = (vscode.workspace.workspaceFolders ?? []).filter(filesystemFolder)
            .map(folder => ({ folder, cwd: physicalDirectorySync(folder.uri.fsPath) })).filter(root => root.cwd);
        const root = owningFolder(roots, actual)?.cwd;
        return root ? { root, area, owner } : undefined;
    } catch { return undefined; }
}

/** Create private descendants one at a time; never follow a workspace-controlled link or junction. */
async function child(parent: string, name: string): Promise<string> {
    const dir = path.join(parent, name);
    try { await fs.mkdir(dir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || directoryKey(await fs.realpath(dir)) !== dir) throw Error('Invalid archive directory');
    return dir;
}

const HIDDEN = '[REDACTED]';
const sensitiveKey = /^(?:.*[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|client[_-]?secret|password|passwd|authorization|cookie|set[_-]?cookie|private[_-]?key|signature|encrypted[_-]?content|headers)$/i;

/** Keep the upstream JSON shape for inspection, never mutate the wire body or serialize the request context. */
function snapshot(body: string, secrets: readonly string[]): string {
    const parsed=JSON.parse(body);
    const known = new Set<string>();
    for (const secret of [...secrets,...imageSecrets(parsed)]) {
        if (!secret) continue;
        known.add(secret);
        known.add(JSON.stringify(secret).slice(1, -1));
        try { known.add(encodeURIComponent(secret)); } catch { /* malformed UTF-16 */ }
    }
    const variants = [...known].sort((a, b) => b.length - a.length);
    function clean(value: string, imageAddress = false): string {
        // The prose filter hides even public object paths. In typed image fields
        // strip URL grants instead, then apply the same known-secret filters.
        let text = (imageAddress ? archivedAddress(value) : redactCloudText(value))
            .replace(/data:[^\s;"'<>]{0,128};base64,[a-z\d+/=_-]+/gi, '[BINARY OMITTED]');
        for (const secret of variants) {
            if (text === secret) return HIDDEN;
            if (secret.length >= 4 && text.includes(secret)) text = text.split(secret).join(HIDDEN);
        }
        return text.replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g, HIDDEN)
            .replace(/\b(?:Bearer|Basic)\s+[a-z\d._~+/=-]+/gi, HIDDEN)
            .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[a-z\d_-]{12,}/gi, HIDDEN)
            .replace(/(\b(?:[\w-]*[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|client[_-]?secret|password|passwd|authorization|cookie|set-cookie)\b["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}]+)/gi, '$1' + HIDDEN)
            .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1' + HIDDEN + '@');
    }
    // Preserve only image payloads. Running credential substitutions on arbitrary Base64 can
    // silently corrupt the bytes; conversely, neighboring text still needs normal filtering.
    const imageSources = new WeakSet<object>();
    const imageAddresses = new WeakSet<object>();
    const imageUri = /(data:image\/[a-z\d.+_-]+(?:;[^\s,"'<>;]{1,128})*;base64,[a-z\d+/=_-]+)/gi;
    return JSON.stringify(parsed, function (key, value) {
        if (signedText(key)) throw Error('Unsafe archive key');
        if (sensitiveKey.test(key) || cloudField(key)) return HIDDEN;
        if (key === 'source' && this.type === 'image' && value?.type === 'base64') imageSources.add(value);
        if ((key==='source' && this.type==='image' && value?.type==='url') ||
            (key==='image_url' && this.type==='image_url' && value && typeof value==='object')) imageAddresses.add(value);
        if (typeof value==='string' && ((key==='url' && imageAddresses.has(this)) || (key==='image_url' && this.type==='input_image')) && /^https?:/i.test(value)) {
            return clean(value,true);
        }
        if (key === 'data' && (this.type === 'base64' || this.type === 'redacted_thinking')) {
            if (this.type === 'base64' && imageSources.has(this) && typeof value === 'string' && !signedText(value)) return value;
            return '[BINARY OMITTED]';
        }
        if (typeof value !== 'string') return value;
        if (!/data:image\//i.test(value)) return clean(value);
        return value.split(imageUri).map((part, i) => i % 2 ? part : clean(part)).join('');
    }, 2) + '\n';
}

type ArchiveContext = Pick<UpstreamRequestContext, 'archiveTarget' | 'usageContext' | 'provider' | 'req'>;

/** Read only a regular checkpoint in the expected physical session folder, never a redirected history. */
async function previousSnapshot(dir: string): Promise<string | undefined> {
    const file = path.join(dir, 'latest.json');
    try {
        if (directoryKey(await fs.realpath(dir)) !== dir) return undefined;
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.isSymbolicLink()) return undefined;
        return await fs.readFile(file, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
}

/** A new day may start with compaction. Search earlier days only on a miss, never create historical paths. */
async function lastOrdinaryRequest(dir: string): Promise<string | undefined> {
    const today = await previousSnapshot(dir);
    if (today !== undefined) return today;
    const parent = path.dirname(dir), chat = path.dirname(parent);
    const day = path.basename(parent), session = path.basename(dir);
    const earlier = (await fs.readdir(chat, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name) && entry.name < day)
        .map(entry => entry.name).sort().reverse();
    for (const date of earlier) {
        const snapshot = await previousSnapshot(path.join(chat, date, session));
        if (snapshot !== undefined) return snapshot;
    }
    return undefined;
}

/** Keep the last ordinary input intact while the summary is in flight, including failed summaries. */
async function saveCompact(dir: string, body: string, startedAt: number, local: boolean, secrets:readonly string[]): Promise<void> {
    const time = new Date(startedAt).toISOString().replace(/[:.]/g, '-');
    const backup = await child(dir, `compact-${time}-${randomUUID()}`);
    await replaceCheckpoint(path.join(backup, local ? 'local-request.json' : 'request.json'), body);
    const previous = await lastOrdinaryRequest(dir);
    // Older checkpoints may contain usable URLs. Re-filter the copy, never edit the original.
    if (previous !== undefined) await replaceCheckpoint(path.join(backup, 'before.json'), snapshot(previous,secrets));
}

// Enqueue before any async path lookup. A faster filesystem call on the next request must not
// pass an in-progress backup. Other sessions use independent lanes; no history stays in memory.
const writes = new Map<string, Promise<void>>();

/** One latest snapshot per local request day and session, independent of the presenting area. */
export async function archiveRequest(ctx: ArchiveContext, body: string, local = false): Promise<void> {
    const { archiveTarget: target, usageContext: usage } = ctx;
    if (!target || !usage) return;
    try {
        const { root, area, owner } = target;
        const key = sessionDirectory(target, usage.sessionId);
        if (!key || !vscode.workspace.isTrusted || (area !== 'main' && area !== 'parallel')) return;
        const day = relayLocalDate(usage.startedAt);
        // A session owns its write order even across midnight or a switch of chat area.
        const lane = path.join(root, key);
        const save = async () => {
            if (captureRequestArchive(root, area, owner)?.root !== root) return;
            const parent = await child(root, '.LLSOAI');
            const chat = await child(parent, 'chat');
            const dir = await child(await child(chat, day), key);
            const latest = path.join(dir, 'latest.json');
            const secrets = relayDiagnosticSecrets(ctx);
            const data = snapshot(body, secrets);
            await withCheckpointLock(latest, async () => {
                if (!vscode.workspace.isTrusted || directoryKey(await fs.realpath(dir)) !== dir) return;
                if (usage.compactCommandTriggered) await saveCompact(dir, data, usage.startedAt, local, secrets);
                else await replaceCheckpoint(latest, data);
            });
        };
        const pending = (writes.get(lane) ?? Promise.resolve()).then(save, save);
        writes.set(lane, pending);
        try { await pending; }
        finally { if (writes.get(lane) === pending) writes.delete(lane); }
    } catch {
        // Neither disk failures nor sensitive error details should reach the CLI, logs or upstream.
        Logger.warn('[relay] 本地请求快照写入失败；继续处理本次请求。');
    }
}

/** The CLI may cancel while awaiting disk I/O, before the transport's close listener exists. */
export async function archiveBeforeSend(ctx: UpstreamRequestContext, body: string): Promise<boolean> {
    // A dedicated summary may have a live buffer even though the actual CLI has left.
    const client=ctx.clientResponse ?? ctx.res;
    const closed=()=>client.destroyed || client.writableEnded || ctx.res.destroyed || ctx.res.writableEnded || ctx.req.socket?.destroyed;
    if (!closed() && ctx.archiveTarget) await archiveRequest(ctx, body);
    if (!closed() && ctx.assertImagesReady) {
        try { await ctx.assertImagesReady(); }
        catch {
            if (!closed()) {
                rejectInvalidConversion(ctx, getRequestUsageReporter(ctx), new InvalidMessagesRequest('Image authorization or link validity changed. Request not forwarded.'));
                return false;
            }
        }
    }
    if (!closed()) return true;
    ctx.outcome?.fail(undefined, 'client_aborted', true);
    getRequestUsageReporter(ctx).end('aborted');
    return false;
}
