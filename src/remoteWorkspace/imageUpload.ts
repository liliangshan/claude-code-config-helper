/** @file Bounded generated-output upload to the existing authorized controller; never upload arbitrary files. */
import * as http from 'node:http';
import * as https from 'node:https';
import { systemURL, temporaryStatus, type Account } from './client';
import { generatedDataUrl } from '../imageTools/outputSources';
import type { RemoteImage } from './imageRecords';

/** Upload verified inline output without redirects or model calls. Only transport and transient HTTP failures are retryable. */
export function uploadRemoteImage(account: Account, binding: { workspacePath: string; chatArea?: string; conversationId: string; target: string; targetVersion: number }, data: string, mimeType: string): Promise<RemoteImage> {
    if (!generatedDataUrl(data, mimeType)) return Promise.reject(new Error('IMAGE_OUTPUT_INVALID'));
    const url = new URL(`api/v1/computers/${encodeURIComponent(account.computer.id)}/images`, systemURL(account.base));
    url.search = new URLSearchParams({ workspacePath: binding.workspacePath, chatArea: binding.chatArea || '', conversationId: binding.chatArea ? binding.conversationId : '', target: binding.target, targetVersion: String(binding.targetVersion) }).toString();
    const bytes = Buffer.from(data.slice(data.indexOf(',') + 1), 'base64');
    return new Promise((resolve, reject) => {
        const request = (url.protocol === 'https:' ? https : http).request(url, { method: 'POST', headers: {
            authorization: 'Bearer ' + account.token, 'x-computer-credential': account.computer.credential,
            'x-computer-version': String(account.computer.identityVersion), 'content-type': mimeType, 'content-length': bytes.length,
        } }, response => {
            const chunks: Buffer[] = []; let size = 0;
            response.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 16384) response.destroy(new Error('IMAGE_OUTPUT_INVALID')); else chunks.push(chunk); });
            response.on('error', error => reject(new Error(error.message === 'IMAGE_OUTPUT_INVALID' ? 'IMAGE_OUTPUT_INVALID' : 'IMAGE_OUTPUT_UNAVAILABLE')));
            response.on('end', () => {
                if (response.statusCode !== 200) {
                    const error = new Error(temporaryStatus(response.statusCode) ? 'IMAGE_OUTPUT_UNAVAILABLE' : 'IMAGE_OUTPUT_INVALID');
                    reject(Object.assign(error, {statusCode: response.statusCode}));
                    return;
                }
                try {
                    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    const source = new URL(result.src, account.base);
                    if (source.origin !== url.origin || !source.pathname.startsWith(`/workspace/api/v1/computers/${encodeURIComponent(account.computer.id)}/images/`) || result.mimeType !== mimeType) throw new Error('response');
                    resolve({ src: source.pathname + source.search, mimeType });
                } catch { reject(new Error('IMAGE_OUTPUT_INVALID')); }
            });
        });
        const deadline = setTimeout(() => request.destroy(new Error('IMAGE_OUTPUT_UNAVAILABLE')), 30000);
        request.on('close', () => clearTimeout(deadline));
        request.on('error', () => reject(new Error('IMAGE_OUTPUT_UNAVAILABLE')));
        request.end(bytes);
    });
}
