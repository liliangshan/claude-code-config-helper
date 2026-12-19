/** @file Materialize a verified JPEG or Markdown attachment from the bound controller only. */
import * as http from 'node:http';
import * as https from 'node:https';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { systemURL, type Account } from './client';
import type { ChatComposerAttachment } from '../chat/protocol';
import { decode as decodeJPEG } from 'jpeg-js';
import { imageSize } from 'image-size';
import { QueueJPEG, QueueMarkdown, validMarkdownBytes } from '../chatQueue/attachments';

/** The final extension and UTF-8 hex label are metadata only, never a local path. */
export function inputMarkdownName(ref: string): string | undefined {
    const match = /^\d{4}-\d{2}-\d{2}\/[a-f0-9]{64}\.((?:[a-f0-9]{2}){4,180})\.md$/.exec(ref);
    if (!match) return;
    const name = Buffer.from(match[1], 'hex').toString('utf8');
    if (Buffer.from(name).toString('hex') !== match[1] || !/\.md$/i.test(name) || !name.slice(0,-3).trim() || name !== name.trim() || /[/:\\\x00-\x1f\x7f-\x9f\u{202a}-\u{202e}\u{2066}-\u{2069}]/u.test(name)) return;
    return name;
}

const imageLimit = 2 * 1024 * 1024;

/** Accept only a server-issued date/digest pair; neither component is an arbitrary path. */
export function validInputImage(ref: unknown): ref is string {
    return typeof ref === 'string' && ((ref.length === 75 && /^\d{4}-\d{2}-\d{2}\/[a-f0-9]{64}$/.test(ref)) || !!inputMarkdownName(ref));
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
async function downloadInput(account: Account, url: URL, deadline: number, markdown: boolean): Promise<Buffer> {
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
        if (response.statusCode !== 200 || response.headers['content-type'] !== (markdown ? 'text/markdown' : 'image/jpeg')) {
            response.destroy();
            throw new Error('INPUT_IMAGE_UNAVAILABLE');
        }
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of response) {
            total += chunk.length;
            if (total > (markdown ? 1024 * 1024 : imageLimit)) throw new Error('IMAGE_TOO_LARGE');
            chunks.push(chunk);
        }
        return Buffer.concat(chunks, total);
    } catch (error) {
        if (controller.signal.aborted) throw new Error('INPUT_IMAGE_TIMEOUT');
        if (error instanceof Error && error.message === 'IMAGE_TOO_LARGE') throw error;
        throw new Error('INPUT_IMAGE_UNAVAILABLE');
    } finally { clearTimeout(timer); }
}

/** Verify content before caching a command attachment for the local CLI. */
export async function materializeInputImage(account: Account, command: string, ref: string, storage: string, deadline: number, index?: number): Promise<ChatComposerAttachment> {
    if (!validInputImage(ref)) throw new Error('INVALID_IMAGE');
    const name = inputMarkdownName(ref);
    const bytes = await downloadInput(account, inputImageURL(account, command, index), deadline, !!name);
    const day = ref.slice(0,10), digest = ref.slice(11,75);
    if (createHash('sha256').update(bytes).digest('hex') !== digest ||
        (name ? !validMarkdownBytes(bytes) : bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255)) throw new Error('INVALID_IMAGE');
    const base = path.join(storage, 'mobile-inputs');
    await fs.mkdir(base, { recursive: true, mode: 0o700 });
    const yesterday = new Date(Date.now() + 8 * 3600000 - 86400000).toISOString().slice(0, 10);
    for (const d of await fs.readdir(base, { withFileTypes: true })) {
        if (d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name) && d.name < yesterday) await fs.rm(path.join(base, d.name), { recursive: true, force: true });
    }
    if (day < yesterday) throw new Error('INPUT_IMAGE_UNAVAILABLE');
    const dir = path.join(base, day, createHash('sha256').update(JSON.stringify([account.base, account.userId, account.computer.id])).digest('hex'));
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, digest + (name ? '.md' : '.jpg')), temp = path.join(dir, randomUUID() + '.tmp');
    try { await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 }); await fs.rename(temp, file); }
    finally { await fs.rm(temp, { force: true }); }
    return { path: file, name: name ?? (index === undefined ? 'image.jpg' : `image-${index + 1}.jpg`) };
}

/** A preview may only return a verified JPEG or Markdown file to the requesting controller. */
export async function sendQueuePreview(account:Account, relay:string, deadline:number, bytes?:Buffer, markdown=false):Promise<void> {
    if (!/^[a-f0-9]{48}$/.test(relay) || (bytes && (markdown ? !validMarkdownBytes(bytes) : bytes.length > imageLimit))) throw Error('INVALID_IMAGE');
    const url = new URL(`api/v1/computers/${encodeURIComponent(account.computer.id)}/queue-preview/${relay}`,systemURL(account.base));
    const budget = inputDownloadBudget(deadline);
    await new Promise<void>((resolve,reject) => {
        const request = (url.protocol==='https:' ? https : http).request(url,{method:'POST',headers:{
            authorization:'Bearer '+account.token,'x-computer-credential':account.computer.credential,
            'x-computer-version':String(account.computer.identityVersion),'content-type':markdown?'text/markdown':'image/jpeg','content-length':bytes?.length ?? 0,
        }},response => {
            response.resume();
            if (response.statusCode === 204) resolve(); else reject(Error('INPUT_IMAGE_UNAVAILABLE'));
        });
        const timer=setTimeout(()=>request.destroy(Error('INPUT_IMAGE_UNAVAILABLE')),budget);
        request.on('close',()=>clearTimeout(timer)); request.on('error',reject); request.end(bytes);
    });
}

/** Download only a slot in the current controller relay grant, then verify the entire JPEG before checkpointing. */
export async function downloadQueueImage(account: Account, relay: string, ref: string, index: number, deadline: number): Promise<QueueJPEG | QueueMarkdown> {
    if (!/^[a-f0-9]{48}$/.test(relay) || !validInputImage(ref) || !Number.isInteger(index) || index < 0 || index >= 5) throw Error('INVALID_IMAGE');
    const url = new URL(`api/v1/computers/${encodeURIComponent(account.computer.id)}/queue-images/${relay}?index=${index}`,systemURL(account.base));
    const name = inputMarkdownName(ref);
    let bytes: Buffer;
    try { bytes = await downloadInput(account,url,deadline,!!name); }
    catch { throw Error('INPUT_IMAGE_UNAVAILABLE'); }
    try {
        if (createHash('sha256').update(bytes).digest('hex') !== ref.slice(11,75)) throw Error('digest');
        if (name) {
            if (!validMarkdownBytes(bytes)) throw Error('invalid document');
            return new QueueMarkdown(bytes,name);
        }
        const {width,height,type} = imageSize(bytes);
        if (type !== 'jpg' || !width || !height || width > 1000 || height > 1000) throw Error('dimensions');
        decodeJPEG(bytes,{useTArray:true,tolerantDecoding:false,maxResolutionInMP:1,maxMemoryUsageInMB:48});
    } catch { throw Error('INVALID_IMAGE'); }
    return new QueueJPEG(bytes,`image-${index + 1}.jpg`);
}
