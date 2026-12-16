/** @file Host-memory only. No signing credentials, clock samples or temporary links on disk. */
import { performance } from 'node:perf_hooks';
import { digest } from './config';
import { CloudError } from './errors';
import type { CloudCredentials, CloudRequestScope } from './types';
import type { SignedRead } from './providers/contracts';
import type { Evidence } from './indexStore';

export const REFRESH_MARGIN_MS = 5 * 60_000;
export interface Clock { now(): number; elapsed(): number }
export const systemClock: Clock = {now: () => Date.now(), elapsed: () => performance.now()};

/** The object may survive a key rotation. A read grant must not. Never put the credentials
 * themselves, a CLI session ID or a signed URL in a cache key. */
export function linkIdentity(scope: CloudRequestScope, object: string): string {
    const p = scope.profile;
    return digest([scope.root, object, scope.storageId, scope.grantRevision, scope.cleanupRevision, scope.urlFetchRevision,
        p.credentialRevision, p.revision, p.publicRead===true, p.signedUrlTtlMinutes, p.addressingStyle]);
}

/** Recompute after waiting on an object lock. Never extend the validity of an STS credential. */
export function signingSeconds(minutes: number, credentials: CloudCredentials, now: number): number {
    if (!Number.isSafeInteger(minutes) || minutes < 10 || minutes > 1440) throw new CloudError('INVALID_PROFILE');
    const seconds = credentials.mode === 'temporary'
        ? Math.min(minutes * 60, Math.floor((credentials.expiresAtMs - 60_000 - now) / 1000))
        : minutes * 60;
    if (!Number.isSafeInteger(seconds) || seconds <= REFRESH_MARGIN_MS / 1000) throw new CloudError('CREDENTIAL_EXPIRED');
    return seconds;
}

export interface CachedRead extends Evidence, SignedRead {
    readonly object: string;
    readonly root: string;
    readonly storageId: string;
    readonly validUntilTick: number;
    readonly indexSaved: boolean;
}

/** A monotonic ceiling prevents a clock adjustment from extending the effective lifetime.
 * Expiry is absolute, not sliding; a hit changes only eviction order. */
export class SignedUrlCache {
    private readonly entries = new Map<string,CachedRead>();
    private issued = new WeakSet<CachedRead>();
    private lastWall = -Infinity;
    private lastTick = -Infinity;
    constructor(private readonly clock: Clock = systemClock) {}

    usable(value: CachedRead): boolean {
        const wall = this.clock.now(), tick = this.clock.elapsed();
        const rollback = wall < this.lastWall || tick < this.lastTick;
        this.lastWall = wall;
        this.lastTick = tick;
        if (rollback) this.clear();
        return !rollback && this.issued.has(value) && wall >= value.issuedAtMs && value.expiresAtMs - wall > REFRESH_MARGIN_MS
            && value.validUntilTick - tick > REFRESH_MARGIN_MS;
    }

    get(key: string): CachedRead | undefined {
        const value = this.entries.get(key);
        if (!value) return;
        this.entries.delete(key);
        if (!this.usable(value)) return;
        this.entries.set(key,value);
        return value;
    }

    save(key: string, object: string, scope: Pick<CloudRequestScope,'root'|'storageId'>, evidence: Evidence & {indexSaved:boolean},
        signed: SignedRead, startedAt: number, startedTick: number, seconds: number): CachedRead {
        const {root,storageId}=scope;
        const expiresAtMs = Math.min(signed.expiresAtMs, startedAt + seconds * 1000, signed.issuedAtMs + seconds * 1000);
        const entry: CachedRead = Object.freeze({object, root, storageId, url:signed.url, issuedAtMs:signed.issuedAtMs, expiresAtMs,
            validUntilTick:startedTick + expiresAtMs - startedAt, uploadedAt:evidence.uploadedAt,
            uploadId:evidence.uploadId, indexSaved:evidence.indexSaved});
        this.issued.add(entry);
        if (!Number.isSafeInteger(expiresAtMs) || !Number.isSafeInteger(signed.issuedAtMs) || !this.usable(entry)) {
            throw new CloudError('LINK_TOO_CLOSE_TO_EXPIRY');
        }
        this.entries.delete(key);
        this.entries.set(key,entry);
        if (this.entries.size > 512) this.entries.delete(this.entries.keys().next().value!);
        return entry;
    }

    forget(matches:(entry:CachedRead)=>boolean):void {
        for (const [key,entry] of this.entries) if (matches(entry)) {
            this.issued.delete(entry);
            this.entries.delete(key);
        }
    }
    clear(): void {
        this.issued=new WeakSet<CachedRead>();
        this.entries.clear();
    }
}
