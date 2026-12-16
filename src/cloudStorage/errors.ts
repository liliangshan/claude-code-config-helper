/** Stable public failure codes. Never forward raw filesystem, SDK or secret-store errors. */
export type CloudErrorCode = 'INVALID_PROFILE' | 'INVALID_CREDENTIALS' | 'CREDENTIAL_EXPIRED' | 'SECRET_UNAVAILABLE'
    | 'CONFIG_UNAVAILABLE' | 'CONFIG_CONFLICT' | 'WORKSPACE_REQUIRED' | 'SCOPE_CHANGED' | 'TEST_REQUIRED' | 'NOT_CONFIRMED'
    | 'IMAGE_INVALID' | 'LIMIT_EXCEEDED' | 'HASH_UNAVAILABLE' | 'SIGN_FAILED' | 'IMAGE_PREPARE_FAILED' | 'CLIENT_ABORTED'
    | 'STORAGE_TIMEOUT' | 'STORAGE_UNAVAILABLE' | 'ACCESS_DENIED' | 'UNSUPPORTED_TARGET' | 'OBJECT_CONFLICT'
    | 'PUT_UNKNOWN' | 'BUCKET_NOT_FOUND' | 'REGION_MISMATCH' | 'PROBE_FAILED' | 'GRANT_REVOKED'
    | 'RETENTION_UNSAFE' | 'RETENTION_EXPIRED' | 'RETENTION_LOCKED' | 'CLOCK_UNSAFE' | 'DELETE_UNKNOWN'
    | 'INDEX_UNSAFE' | 'INDEX_BUSY' | 'INDEX_SAVE_FAILED' | 'LINK_TOO_CLOSE_TO_EXPIRY';

export class CloudError extends Error {
    constructor(readonly code: CloudErrorCode) { super(code); this.name = 'CloudError'; }
}
export function cloudFailure(error: unknown): CloudError {
    return error instanceof CloudError ? error : new CloudError('CONFIG_UNAVAILABLE');
}
