/** @file Single-hop, cancellable, bounded HTTPS transport for private object operations. */
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { isPublicImageAddress } from '../../chatRuntime/clipboardImages';
import { CloudError } from '../errors';
import type { StorageKind } from '../types';
import type { StorageRequest, StorageReply } from './contracts';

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

/** Storage DNS may point at a VPC or a private proxy. Keep the original HTTPS hostname for TLS. */
const privateV6 = new BlockList();
privateV6.addSubnet('fc00::', 7, 'ipv6');
const metadataV6 = new BlockList();
metadataV6.addAddress('fd00:ec2::254', 'ipv6');
function storageAddress(address: string, uploadKind?: StorageKind): boolean {
    if (address.includes('%')) return false;
    // Native COS uses 169.254.0.x for same-region buckets. This is an upload
    // destination, not a URL supplied by clipboard HTML. Never admit the metadata service.
    if (uploadKind === 'tencent-cos' && address.startsWith('169.254.0.') && isIP(address) === 4) {
        const last = Number(address.split('.')[3]);
        return last > 0 && last < 255 && last !== 23;
    }
    if (isPublicImageAddress(address)) return true;
    if (!uploadKind) return false;
    if (isIP(address) === 6) return privateV6.check(address, 'ipv6') && !metadataV6.check(address, 'ipv6');
    if (isIP(address) !== 4 || address === '100.100.100.200') return false;
    const [a,b] = address.split('.').map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
        || (a === 100 && b >= 64 && b <= 127);
}

/** Native TLS validation, no redirects, no shared sockets, no automatic HTTP retries.
 * The addresses returned by this lookup are exactly the ones used for this connection. */
export const httpsTransport = (input: StorageRequest, signal: AbortSignal, uploadKind?: StorageKind) => new Promise<StorageReply>((resolve, reject) => {
    signal.throwIfAborted();
    checkAddress(input.url, input.url);
    const req = request(input.url, {
        method: input.method, headers: input.headers, signal, agent: false, rejectUnauthorized: true,
        maxHeaderSize: 32 * 1024,
        lookup(host, options, callback) {
            void lookup(host, {all: true}).then(addresses => {
                const kind = input.method === 'DELETE' ? undefined : uploadKind;
                if (signal.aborted || !addresses.length || addresses.some(a => !storageAddress(a.address, kind))) {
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
