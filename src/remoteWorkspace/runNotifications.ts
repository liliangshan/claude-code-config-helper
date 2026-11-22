/** @file Logical-run completion evidence with bounded final assistant prose, never prompts, tools or SMTP credentials. */
import { randomUUID } from 'node:crypto';
import { notifyRemoteChange } from './registry';
import { safeMailReply } from './mailReply';

/** Stable completion evidence retained until an authorized binding durably journals it. */
export interface RunCompletion {
    runId: string;
    target: string;
    status: 'succeeded' | 'failed' | 'cancelled';
    occurredAt: number;
    result?: string;
    truncated?: boolean;
}

/** Track one runtime's logical user request; internal continuations retain its original identity. */
export class RunNotifications {
    private active?: { id: string; target: string };
    private completed: RunCompletion[] = [];
    private readonly replies = new Map<string, string>();

    /** Start explicit user work only; automatic recovery and image follow-ups are continuations. */
    public begin(target: string, continuation = false): void {
        if (!continuation) this.active = { id: randomUUID(), target };
    }

    /** Keep bounded in-memory completion evidence; defer optional mail redaction until an authorized publisher consumes it. */
    public end(status: RunCompletion['status'], finalReply = ''): void {
        if (!this.active) return;
        if (status !== 'cancelled' && finalReply) this.replies.set(this.active.id, finalReply.length > 1024 * 1024 ? '[OUTPUT OMITTED: exceeds safe processing limit]' : finalReply);
        this.completed.push({ runId: this.active.id, target: this.active.target, status, occurredAt: Date.now(),
            ...(finalReply.length > 1024 * 1024 ? { truncated: true } : {}) });
        this.active = undefined;
        this.prune();
        notifyRemoteChange();
    }

    /** Abandon uncertain execution without manufacturing success or cancellation evidence. */
    public unknown(): void {
        this.active = undefined;
    }

    /** Return independent bounded copies for the durable host journal; this never restarts work. */
    public pending(): RunCompletion[] {
        this.prune();
        return this.completed.map(item => {
            const raw = this.replies.get(item.runId);
            if (raw !== undefined) {
                const reply = safeMailReply(raw);
                if (reply.text) Object.assign(item, { result: reply.text, truncated: !!item.truncated || reply.truncated });
                this.replies.delete(item.runId);
            }
            return { ...item };
        });
    }

    /** Drop only evidence that has already been persisted by the owning host journal. */
    public acknowledge(id: string): void {
        this.completed = this.completed.filter(item => item.runId !== id);
        this.replies.delete(id);
    }

    /** Remove stale events even when no further logical run completes. */
    private prune(): void {
        const cutoff = Date.now() - 86_400_000;
        this.completed = this.completed.filter(item => item.occurredAt > cutoff).slice(-100);
        const retained = new Set(this.completed.map(item => item.runId));
        for (const id of this.replies.keys()) if (!retained.has(id)) this.replies.delete(id);
        let units = 0;
        for (const item of this.completed.slice().reverse()) {
            const raw = this.replies.get(item.runId);
            if (!raw) continue;
            units += raw.length;
            if (units > 3 * 1024 * 1024) {
                this.replies.set(item.runId, '[OUTPUT OMITTED: pending reply memory limit]');
                item.truncated = true;
            }
        }
    }
}
