/** @file Explain local image failures using allowlisted facts, never raw errors, paths, headers or stacks. */
import { ImageError, imageErrorCode, type ImageErrorDetail } from './types';

const reasons: Record<string, string> = {
    EACCES: 'Permission denied; check the output directory permissions.', EPERM: 'Operation not permitted; check permissions or a file lock.',
    ENOENT: 'A required file or directory does not exist.', ENOSPC: 'The storage device has no free space.', EDQUOT: 'The storage quota is exhausted.',
    EROFS: 'The destination filesystem is read-only.', EIO: 'The filesystem reported an input/output error.', EBUSY: 'The file or device is busy.',
    EEXIST: 'The destination already exists; it was not overwritten.', ENOTDIR: 'A path component is not a directory.', EISDIR: 'A regular file was expected but a directory was found.',
    EMFILE: 'This process has too many open files.', ENFILE: 'The system has too many open files.', ENAMETOOLONG: 'The filesystem path is too long.',
    INVALID_JSON: 'Stored JSON could not be parsed.', INVALID_TASK: 'Stored task metadata does not match the expected schema or ownership.',
    INVALID_IMAGE: 'Stored image metadata is invalid or inconsistent.', UNSAFE_DIRECTORY: 'A storage directory is a symlink or is not a directory.',
    UNSAFE_FILE: 'A storage file is a symlink, is not a regular file, or exceeds the size limit.', FILE_CHANGED: 'The file changed while it was being validated.',
    LOCK_RETAINED: 'Lock retained. Retry after the owning operation finishes. If it persists, confirm all writers on all hosts have stopped before inspecting the lock.',
    RANGE_LIMIT: 'A local decoder or allocation exceeded its runtime limit.',
    UNKNOWN: 'The operation failed without a recognized system error code.',
};
const stages = new Set(['initialize', 'submit', 'generate', 'download', 'save-image', 'checkpoint', 'running', 'terminal', 'execute', 'cancel', 'read-task', 'read-json', 'directory', 'publish-json', 'open-image', 'query']);
const operations = new Set(['open', 'read', 'write', 'mkdir', 'lstat', 'stat', 'realpath', 'rename', 'link', 'unlink', 'fsync', 'readdir', 'access']);

/** Rebuild persisted diagnostics from bounded allowlisted fields so attacker-controlled messages cannot survive restoration. */
export function parseImageErrorDetail(value: unknown): ImageErrorDetail | undefined {
    const detail = value as ImageErrorDetail | undefined;
    if (!detail || !stages.has(detail.stage) || !Object.prototype.hasOwnProperty.call(reasons, detail.reason)) return undefined;
    return { stage: detail.stage, reason: detail.reason, message: reasons[detail.reason],
        ...(detail.errno === detail.reason && /^E[A-Z]+$/.test(detail.errno) ? { errno: detail.errno } : {}),
        ...(detail.operation && operations.has(detail.operation) ? { operation: detail.operation } : {}) };
}

/** Extract the actual known errno and operation while deliberately discarding the raw exception text and path. */
export function imageErrorDetail(error: unknown, stage: string): ImageErrorDetail {
    const supplied = error instanceof ImageError ? parseImageErrorDetail(error.detail) : undefined;
    if (supplied) return supplied;
    const system = error as NodeJS.ErrnoException | undefined;
    const errno = typeof system?.code === 'string' && Object.prototype.hasOwnProperty.call(reasons, system.code) ? system.code : /_(E[A-Z]+)$/.exec(imageErrorCode(error))?.[1];
    const reason = errno && Object.prototype.hasOwnProperty.call(reasons, errno) ? errno : error instanceof SyntaxError ? 'INVALID_JSON' : error instanceof RangeError ? 'RANGE_LIMIT' : 'UNKNOWN';
    return { stage: stages.has(stage) ? stage : 'execute', reason, message: reasons[reason],
        ...(reason.startsWith('E') && reason === errno ? { errno } : {}),
        ...(system?.syscall && operations.has(system.syscall) ? { operation: system.syscall } : {}) };
}

/** Mark a deliberate storage validation failure with a precise, fixed explanation rather than a generic catch-all. */
export function imageStorageFailure(stage: string, reason: string): ImageError {
    return new ImageError('IMAGE_STORAGE_FAILED', undefined, parseImageErrorDetail({ stage, reason }));
}

/** Serialize MCP failure details without exposing provider credentials or arbitrary exception strings. */
export function imageFailureText(error: unknown, stage = 'query'): string {
    return JSON.stringify({ error: imageErrorCode(error), errorDetail: imageErrorDetail(error, stage),
        ...(error instanceof ImageError && error.responsePreview ? { responsePreview: error.responsePreview } : {}) });
}
