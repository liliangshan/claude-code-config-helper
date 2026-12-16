/** @file Single-hop, cancellable, bounded HTTPS transport for private object operations. */
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { isPublicImageAddress } from '../../chatRuntime/clipboardImages';
import { CloudError } from '../errors';
import type { Transport, StorageReply } from './contracts';

/** Only object metadata, bounded error documents and the tiny synthetic probe are received. */
export const RESPONSE_LIMIT = 64 * 1024;

/** Reject a modified destination *before* a signed request can leave this host. */
export function checkAddress(url: URL, expected: URL): void {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.origin !== expected.origin
        || url.pathname !== expected.pathname || (isIP(host) && !isPublicImageAddress(host))) {
        throw new CloudError('UNSUPPORTED_TARGET');
    }
}

/** Native TLS validation, no redirects, no shared sockets, no automatic HTTP retries.
 * The addresses returned by this lookup are exactly the ones used for this connection. */
export const httpsTransport: Transport = (input, signal) => new Promise<StorageReply>((resolve, reject) => {
    signal.throwIfAborted();
    checkAddress(input.url, input.url);
    const req = request(input.url, {
        method: input.method, headers: input.headers, signal, agent: false, rejectUnauthorized: true,
        maxHeaderSize: 32 * 1024,
        lookup(host, options, callback) {
            void lookup(host, {all: true}).then(addresses => {
                if (signal.aborted || !addresses.length || addresses.some(a => !isPublicImageAddress(a.address))) {
                    callback(new CloudError('UNSUPPORTED_TARGET'), '', 4);
                } else if (options.all) callback(null, addresses);
                else callback(null, addresses[0].address, addresses[0].family);
            }, () => callback(new CloudError('STORAGE_UNAVAILABLE'), '', 4));
        }
    });
    const unavailable = () => new CloudError(input.method === 'PUT' ? 'PUT_UNKNOWN' : 'STORAGE_UNAVAILABLE');
    let result: StorageReply | undefined;
    let failure: CloudError | undefined;
    req.once('response', response => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > RESPONSE_LIMIT) { req.destroy(unavailable()); return; }
            chunks.push(chunk);
        });
        response.once('aborted', () => req.destroy(unavailable()));
        response.once('error', () => req.destroy(unavailable()));
        response.once('end', () => {
            if (!response.complete) { failure = unavailable(); return; }
            const headers: Record<string, string> = Object.create(null);
            for (const [name, value] of Object.entries(response.headers)) {
                if (typeof value === 'string') headers[name.toLowerCase()] = value;
            }
            result = {status: response.statusCode ?? 0, headers, body: Buffer.concat(chunks)};
        });
    });
    req.once('error', error => { failure = error instanceof CloudError ? error : unavailable(); });
    // Do not release an object lock merely because cancellation was requested.
    req.once('close', () => {
        if (signal.aborted) reject(new CloudError('CLIENT_ABORTED'));
        else if (failure || !result) reject(failure ?? unavailable());
        else resolve(result);
    });
    req.end(input.body);
});
