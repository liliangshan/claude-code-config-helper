/** @file Native COS signing; use a private transport rather than patching global cos-request. */
import COS = require('cos-nodejs-sdk-v5');
import type { CloudCredentials, Connection } from '../types';
import { type Driver, uploadHeaders } from './contracts';
import { objectAddress } from './address';
import { CloudError } from '../errors';

/** COS 3's public static signer supports HEAD at runtime (the SDK's own headObject
 * uses it), but its Method union omits HEAD. Keep the narrowing local to this bridge. */
type NativeAuth = Omit<Parameters<typeof COS.getAuthorization>[0], 'Method'> & { Method: 'HEAD' | 'PUT' | 'DELETE' };
const authorize = COS.getAuthorization as (options: NativeAuth) => string;

export function cosDriver(profile: Connection, secret: CloudCredentials): Driver {
    const Bucket = profile.bucket, Region = profile.region;
    const domain = `${Bucket}.cos.${Region}.myqcloud.com`;
    const address = (key: string) => objectAddress(profile,key);
    const keys = {SecretId: secret.accessKeyId, SecretKey: secret.secretAccessKey};
    const token = secret.mode === 'temporary' ? secret.sessionToken : undefined;
    const cos = new COS({...keys, SecurityToken: token, Protocol: 'https:', Domain: domain,
        ForceSignHost: true, AutoSwitchHost: false, FollowRedirect: false, CorrectClockSkew: false, ChunkRetryTimes: 0});
    return {
        address,
        // The native HEAD path does not expose an abortable task. Sign both verbs with
        // the SDK, and hand the exact signed headers to the same bounded TLS sender.
        request(key, upload, signal, send, version) {
            const method = version?.method ?? (upload ? 'PUT' : 'HEAD');
            const url=address(key);
            if (version) url.searchParams.set('versionId',version.versionId);
            const headers: Record<string, string> = { host: domain, ...(upload && uploadHeaders(upload, 'x-cos-')) };
            if (token) headers['x-cos-security-token'] = token;
            headers.authorization = authorize({...keys, Bucket, Region, Method:method, Key:key, Headers:headers, Expires:120,
                ...(version && {Query:{versionId:version.versionId}})});
            if (!headers.authorization) throw new CloudError('SIGN_FAILED');
            return send({method, url, headers, body:upload?.bytes},signal);
        },
        async sign(key, seconds) {
            // Explicit credentials: no async STS callback, no lookup of ambient keys.
            const url = cos.getObjectUrl({Bucket,Region,Key:key,Method:'GET',Protocol:'https:',Sign:true,Expires:seconds});
            // The SDK appends a raw temporary token after the signature. Escape only that
            // suffix; never normalize or reorder the signed query.
            if (!token) return url;
            const suffix = '&x-cos-security-token=' + token;
            if (!url.endsWith(suffix)) throw new CloudError('SIGN_FAILED');
            return url.slice(0,-suffix.length) + '&x-cos-security-token=' + encodeURIComponent(token);
        },
        dispose() { /* The SDK does not own the transport. */ }
    };
}
