/** @file Materialize an authorized command's JPEG from the bound controller, never a client-supplied URL. */
import * as http from 'node:http';
import * as https from 'node:https';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { systemURL, type Account } from './client';
import type { ChatComposerAttachment } from '../chat/protocol';

const imageLimit = 2 * 1024 * 1024;

/** Accept only a server-issued date/digest pair; neither component is an arbitrary path. */
export function validInputImage(ref: unknown): ref is string {
    return typeof ref === 'string' && ref.length === 75 && /^\d{4}-\d{2}-\d{2}\/[a-f0-9]{64}$/.test(ref);
}

/** Address the authenticated command on the computer's saved binding route, not the phone's route or current UI language. */
export function inputImageURL(account: Account, command: string, index?: number): URL {
    if (!/^[a-zA-Z0-9-]{16,128}$/.test(command)) throw new Error('INVALID_IMAGE');
    if (index !== undefined && (!Number.isInteger(index) || index < 0 || index >= 5)) throw new Error('INVALID_IMAGE');
    return new URL(`api/v1/computers/${encodeURIComponent(account.computer.id)}/commands/${command}/input-image${index === undefined ? "" : "?index=" + index}`, systemURL(account.base));
}

/** Cap the complete network transfer at three minutes without exceeding the remaining dispatch window. */
export function inputDownloadBudget(deadline: number, now = Date.now()): number {
    if (!Number.isSafeInteger(deadline) || deadline <= now) throw new Error('INPUT_IMAGE_TIMEOUT');
    return Math.min(180_000, deadline - now);
}

/** Fetch once with the same Node transport as other controller requests. A single timer covers DNS, connect, headers and body. */
async function downloadInput(account: Account, url: URL, deadline: number): Promise<Buffer> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), inputDownloadBudget(deadline));
    try {
        const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
            (url.protocol === 'https:' ? https : http).get(url, {
                signal: controller.signal,
                headers: { authorization: 'Bearer ' + account.token, 'x-computer-credential': account.computer.credential,
                    'x-computer-version': String(account.computer.identityVersion) },
            }, resolve).on('error', reject);
        });
        // Native request does not follow redirects. Never forward machine credentials to a Location header.
        if (response.statusCode !== 200 || response.headers['content-type'] !== 'image/jpeg') {
            response.destroy();
            throw new Error('INPUT_IMAGE_UNAVAILABLE');
        }
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of response) {
            total += chunk.length;
            if (total > imageLimit) throw new Error('IMAGE_TOO_LARGE');
            chunks.push(chunk);
        }
        return Buffer.concat(chunks, total);
    } catch (error) {
        if (controller.signal.aborted) throw new Error('INPUT_IMAGE_TIMEOUT');
        if (error instanceof Error && error.message === 'IMAGE_TOO_LARGE') throw error;
        throw new Error('INPUT_IMAGE_UNAVAILABLE');
    } finally { clearTimeout(timer); }
}

/** Download the command-owned JPEG, verify its digest and atomically cache it for the local CLI before its delivery deadline. */
export async function materializeInputImage(account: Account, command: string, ref: string, storage: string, deadline: number, index?: number): Promise<ChatComposerAttachment> {
    if (!validInputImage(ref)) throw new Error('INVALID_IMAGE');
    const bytes = await downloadInput(account, inputImageURL(account, command, index), deadline);
    const [day, digest] = ref.split('/');
    if (bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255 || createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('INVALID_IMAGE');
    const base = path.join(storage, 'mobile-inputs');
    await fs.mkdir(base, { recursive: true, mode: 0o700 });
    const yesterday = new Date(Date.now() + 8 * 3600000 - 86400000).toISOString().slice(0, 10);
    for (const d of await fs.readdir(base, { withFileTypes: true })) {
        if (d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name) && d.name < yesterday) await fs.rm(path.join(base, d.name), { recursive: true, force: true });
    }
    if (day < yesterday) throw new Error('INPUT_IMAGE_UNAVAILABLE');
    const dir = path.join(base, day, createHash('sha256').update(JSON.stringify([account.base, account.userId, account.computer.id])).digest('hex'));
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, digest + '.jpg'), temp = path.join(dir, randomUUID() + '.tmp');
    try { await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 }); await fs.rename(temp, file); }
    finally { await fs.rm(temp, { force: true }); }
    return { path: file, name: index === undefined ? 'image.jpg' : `image-${index + 1}.jpg` };
}
