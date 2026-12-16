/** Canonical, allowlisted configuration. No I/O, SDK defaults or ambient credential discovery. */
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { isPublicImageAddress } from '../chatRuntime/clipboardImages';
import { CloudError } from './errors';
import type { CloudCredentials, Connection, ModelTarget } from './types';

export const digest = (fields: readonly unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
export const isDigest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
export const isId = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
export const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
export function object(v: unknown): v is Record<string, unknown> {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}
const clean = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max
    && !/[\x00-\x1f\x7f]/.test(v) && v.trim() === v;

/** Syntactic check only. The transport still has to validate the resolved address at connect time. */
function endpoint(value: unknown): string {
    if (!clean(value, 512) || !/^https:\/\/[^/?#@%\\\s]+\/?$/i.test(value)) throw new CloudError('INVALID_PROFILE');
    let url: URL;
    try { url = new URL(value); } catch { throw new CloudError('INVALID_PROFILE'); }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.port === '0' || (isIP(host) ? !isPublicImageAddress(host)
        : !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|lan|home|localdomain)$/.test(host)
          || host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))) {
        throw new CloudError('INVALID_PROFILE');
    }
    return url.origin;
}

/** Project explicit fields so a UI payload cannot overwrite IDs, verification status or secret references. */
export function connection(value: unknown): Connection {
    if (!object(value)) throw new CloudError('INVALID_PROFILE');
    const { name, kind, region, bucket, prefix = 'llsoai/images/', signedUrlTtlMinutes = 60, onFailure = 'inline' } = value;
    if (!clean(name,64) || !clean(region,64) || !/^[a-z0-9][a-z0-9-]*$/.test(region)
        || !clean(bucket, 63) || !/^[a-z0-9][a-z0-9.-]+[a-z0-9]$/.test(bucket) || /\.\.|\.-|-\./.test(bucket) || isIP(bucket)
        || !clean(prefix, 256) || prefix.replace(/\/$/,'').split('/').some(s=> !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(s))
        || !positive(signedUrlTtlMinutes) || signedUrlTtlMinutes < 10 || signedUrlTtlMinutes > 1440
        || (onFailure !== 'inline' && onFailure !== 'stop')) throw new CloudError('INVALID_PROFILE');
    const base = {name, region, bucket, prefix:prefix.endsWith('/') ? prefix : prefix+'/', signedUrlTtlMinutes};
    if (kind === 's3-compatible') {
        const style = value.addressingStyle ?? 'virtual-hosted';
        if (style !== 'virtual-hosted' && style !== 'path-style') throw new CloudError('INVALID_PROFILE');
        return {...base, kind, onFailure, endpoint:endpoint(value.endpoint), addressingStyle:style};
    }
    if (value.endpoint !== undefined || value.addressingStyle !== undefined
        || (kind !== 'aws-s3' && kind !== 'tencent-cos' && kind !== 'aliyun-oss')
        || (kind === 'tencent-cos' && !/^[a-z0-9-]+-\d+$/.test(bucket))
        || (kind === 'aliyun-oss' && bucket.includes('.'))) throw new CloudError('INVALID_PROFILE');
    return {...base, kind, onFailure};
}

export function credentials(value: unknown, now: number): CloudCredentials {
    if (!object(value) || !clean(value.accessKeyId,256) || !clean(value.secretAccessKey,1024)) throw new CloudError('INVALID_CREDENTIALS');
    const {mode,accessKeyId,secretAccessKey,sessionToken,expiresAtMs} = value;
    if (mode === 'long-term' && sessionToken === undefined && expiresAtMs === undefined) return {mode,accessKeyId,secretAccessKey};
    if (mode !== 'temporary' || !clean(sessionToken,16384) || !positive(expiresAtMs)) throw new CloudError('INVALID_CREDENTIALS');
    if (expiresAtMs <= now) throw new CloudError('CREDENTIAL_EXPIRED');
    return {mode,accessKeyId,secretAccessKey,sessionToken,expiresAtMs};
}

/** Account generation is opaque and rotated when credentials are replaced, never derived from a key. */
export function fingerprint(c: Connection, account: string): string {
    return digest([1,c.kind,account,c.endpoint,c.region,c.bucket,c.addressingStyle,c.prefix]);
}
/** Validate the actual request route, independently of the global URL switch. */
export function validModelTarget(model: ModelTarget): boolean {
    if (!clean(model.providerId,256) || !clean(model.modelId,512) || !clean(model.baseUrl,2048)
        || !['anthropic','openai-compatible','v1-response'].includes(model.apiType) || !positive(model.updatedAt)) return false;
    try { return ['https:','http:'].includes(new URL(model.baseUrl).protocol); }
    catch { return false; }
}
