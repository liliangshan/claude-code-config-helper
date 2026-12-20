/** @file Load only the SDK explicitly selected by the extension host. */
import { connection, credentials } from '../config';
import { CloudError } from '../errors';
import type { CloudCredentials, Connection } from '../types';
import type { Driver, ObjectStorage, ProviderOptions } from './contracts';
import { StorageClient } from './storage';

/** Shared lazy SDK setup. Internal to storage adapters, never exposed to tool callers. */
export function openDriver(profile: Connection, credential: CloudCredentials): {
    config: Readonly<Connection>; secret: Readonly<CloudCredentials>; driver: Driver;
} {
    const config = Object.freeze(connection(profile));
    const secret = Object.freeze(credentials(credential, Date.now()));
    if (!/^[a-zA-Z0-9._-]+$/.test(secret.accessKeyId) || /\s/.test(secret.secretAccessKey)
        || (secret.mode === 'temporary' && /\s/.test(secret.sessionToken))) throw new CloudError('INVALID_CREDENTIALS');
    try {
        const build = config.kind === 'tencent-cos' ? (require('./cos') as typeof import('./cos')).cosDriver
            : config.kind === 'aliyun-oss' ? (require('./oss') as typeof import('./oss')).ossDriver
            : (require('./s3') as typeof import('./s3')).s3Driver;
        return {config,secret,driver:build(config,secret)};
    } catch (error) {
        if (error instanceof CloudError) throw error;
        throw new CloudError('UNSUPPORTED_TARGET');
    }
}

export function createClient(profile: Connection, credential: CloudCredentials, options: ProviderOptions = {}): StorageClient {
    const {config,secret,driver}=openDriver(profile,credential);
    return new StorageClient(config,secret,driver,{...options});
}

export function createObjectStorage(profile: Connection, credential: CloudCredentials, options?: ProviderOptions): ObjectStorage {
    return createClient(profile,credential,options);
}
