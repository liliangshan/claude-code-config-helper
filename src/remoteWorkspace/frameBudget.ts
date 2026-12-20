/** @file One rolling application-frame budget per login, including reconnects and parallel connections. */
import { createHash } from 'node:crypto';
import type { Account } from './client';

export type FrameClass = 'snapshot' | 'legacy' | 'final' | 'status' | 'control';
export type SendResult = 'sent' | 'limited' | 'offline' | 'oversize' | 'failed';

// Leave headroom for network jitter at the controller's 240 / rolling minute ceiling.
const limits = {snapshot:180, legacy:180, final:200, status:218, control:236};
const windowMs = 60500;
const sessions = new Map<string, FrameBudget>();
export class FrameBudget {
    private readonly times: number[] = [];
    private readonly other: number[] = [];
    private nextRegular = 0;
    private connections = 0;
    attach(): void { this.connections++; }
    detach(): void { this.connections = Math.max(0,this.connections - 1); }

    /** No token or user identifier is retained by the shared limiter. */
    static forSession(account: Account): FrameBudget {
        const now = Date.now();
        const key = createHash('sha256').update(JSON.stringify([account.base, account.token])).digest('hex');
        for (const [id, budget] of sessions) {
            if (!budget.connections && (!budget.times.length || budget.times[budget.times.length - 1] <= now - windowMs)) sessions.delete(id);
        }
        let budget = sessions.get(key);
        if (!budget) { budget = new FrameBudget(); sessions.set(key, budget); }
        return budget;
    }

    wait(kind: FrameClass, now = Date.now()): number {
        while (this.times.length && this.times[0] <= now - windowMs) this.times.shift();
        while (this.other.length && this.other[0] <= now - 10000) this.other.shift();
        const at = this.times.length - limits[kind];
        const available = at < 0 ? now : this.times[at] + windowMs;
        return Math.max(0, available - now, kind === 'snapshot' ? this.nextRegular - now : 0);
    }
    /** Synchronous admission immediately before socket.send; a thrown write may already have queued bytes. */
    take(kind: FrameClass, now = Date.now()): boolean {
        if (this.wait(kind,now)) return false;
        this.times.push(now);
        // Track other traffic over ten seconds. Slow regular snapshots before a burst
        // of changing statuses and receipts can exhaust the entire rolling window.
        if (kind === 'snapshot') {
            const slots = Math.max(5,30-this.other.length);
            this.nextRegular = now + Math.max(400,Math.ceil(10000/slots));
        } else this.other.push(now);
        return true;
    }
}
