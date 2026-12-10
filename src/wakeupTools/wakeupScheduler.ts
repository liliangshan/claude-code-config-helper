/** @file Host-owned wakeup timers; the durable store arbitrates one dispatch per job/round across windows. */
import { randomUUID } from 'node:crypto';
import type * as vscode from 'vscode';
import { Logger } from '../logger';
import type { WakeupJob, WakeupReceipt, WakeupStore } from './wakeupStore';
import type { CliWriteObserver } from '../chat/cli/types';
import { validateWakeupDates } from './wakeupDate';

/** Node clamps longer delays to 1 ms; renew long sleeps in segments. */
const MAX_TIMEOUT_MS = 2147483647;
export type WakeupFireHandler = (job: WakeupJob, observe: CliWriteObserver) => Promise<void>;
export interface WakeupScheduleInput {
    prompt: string;
    delaySeconds?: number;
    at?: string;
    reason?: string;
    intervalSeconds?: number;
    repeatCount?: number;
}

/** A scheduler owns its timers, not the shared schedule. Cancellation invalidates pending local work synchronously. */
export class WakeupScheduler implements vscode.Disposable {
    private readonly timers = new Map<string, NodeJS.Timeout>();
    private readonly owners = new Map<string, symbol>();
    /** Remember cancellations only for restores that were already reading a possibly stale snapshot. */
    private readonly restores = new Set<Set<string>>();
    private disposed = false;

    /** @param store Workspace or session-specific durable queue. @param onFire Called only after a successful claim. */
    public constructor(private readonly store: WakeupStore, private readonly onFire: WakeupFireHandler) {}

    /** Restore runnable jobs only after optional startup chat preparation; cancellation during either wait invalidates a stale snapshot.
     * @param chatPreparation An existing startup operation, not a new open/retry request.
     */
    public async restore(chatPreparation?: Promise<void>): Promise<void> {
        if (this.disposed) return;
        const cancelled = new Set<string>();
        this.restores.add(cancelled);
        try {
            if (chatPreparation) await chatPreparation;
            if (this.disposed) return;
            for (const job of await this.store.load()) {
                if (this.disposed) break;
                if (cancelled.has(job.id) || this.owners.has(job.id)) continue;
                const owner = Symbol();
                this.owners.set(job.id, owner);
                if (Date.parse(job.fireAt) <= Date.now()) await this.fire(job, owner);
                else this.arm(job, owner);
            }
        } finally { this.restores.delete(cancelled); }
    }

    /** Persist a new schedule before arming it or returning a success receipt. */
    public async schedule(input: WakeupScheduleInput): Promise<WakeupJob> {
        if (this.disposed) throw new Error('Wakeup scheduler disposed');
        const fireAtMs = validateWakeupDates(input, Date.now());
        const repeatCount = input.repeatCount ?? 1;
        const job: WakeupJob = { id:randomUUID(), prompt:input.prompt, reason:input.reason, createdAt:new Date().toISOString(),
            fireAt:new Date(fireAtMs).toISOString(), intervalSeconds:repeatCount>1 ? input.intervalSeconds : undefined,
            remainingFires:repeatCount, firedCount:0 };
        const owner = Symbol();
        this.owners.set(job.id, owner);
        try {
            await this.store.add(job);
            this.arm(job, owner);
            return job;
        } catch (error) { this.retire(job.id, owner); throw error; }
    }

    /** Cancel local timers/awaiting claims immediately; durable removal decides the result across other windows. */
    public async cancel(id: string): Promise<boolean> {
        if (this.disposed) throw new Error('Wakeup scheduler disposed');
        for (const restored of this.restores) restored.add(id);
        this.retire(id, this.owners.get(id));
        return this.store.remove(id);
    }

    /** Return persisted schedules, not the transient local timer map. */
    public list(): Promise<WakeupJob[]> { return this.store.load(); }

    /** Report transport evidence separately from the runnable schedule. */
    public listReceipts(): Promise<WakeupReceipt[]> { return this.store.listReceipts(); }

    /** Release in-memory ownership without touching disk; no pending operation may reactivate this instance. */
    public dispose(): void {
        this.disposed = true;
        for (const timer of this.timers.values()) clearTimeout(timer);
        this.timers.clear(); this.owners.clear(); this.restores.clear();
    }

    /** Arm the observed round only for the still-current local owner. */
    private arm(job: WakeupJob, owner: symbol): void {
        if (this.owners.get(job.id) !== owner) return;
        const remaining = Math.max(0, Date.parse(job.fireAt) - Date.now());
        const timer = setTimeout(() => {
            if (this.timers.get(job.id) !== timer) return;
            this.timers.delete(job.id);
            if (remaining > MAX_TIMEOUT_MS) this.arm(job, owner);
            else void this.fire(job, owner).catch(() => Logger.warn('[wakeupScheduler] 未能确认唤醒轮次已保存，未派发。'));
        }, Math.min(remaining, MAX_TIMEOUT_MS));
        this.timers.set(job.id, timer);
    }

    /** Compare and advance the observed round on disk before dispatch; a losing window may only follow its successor. */
    private async fire(job: WakeupJob, owner: symbol): Promise<void> {
        const current = () => this.owners.get(job.id) === owner;
        try {
            const claim = await this.store.claimDue(job, current);
            const dispatch = current();
            if (dispatch) {
                if (claim.next) this.arm(claim.next, owner); else this.retire(job.id, owner);
            }
            if (claim.fired) {
                let status: WakeupReceipt['status'] = 'not_delivered';
                try {
                    if (dispatch) await this.onFire(claim.fired, phase => {
                        status = phase === 'confirmed' ? 'delivered' : 'unknown';
                    });
                } catch { Logger.warn('[wakeupScheduler] 唤醒发送失败，本轮不会自动重发。'); }
                // Do not disarm a valid successor if final evidence cannot be saved: the claim already recorded unknown.
                try { await this.store.settleReceipt(claim.fired, status); }
                catch { Logger.warn('[wakeupScheduler] 本轮投递回执未确认保存，请核对；不会自动重发。'); }
            }
        } catch (error) { this.retire(job.id, owner); throw error; }
    }

    /** Forget only this owner; stale callbacks cannot disarm a replacement timer. */
    private retire(id: string, owner: symbol | undefined): void {
        if (!owner || this.owners.get(id) !== owner) return;
        clearTimeout(this.timers.get(id));
        this.timers.delete(id); this.owners.delete(id);
    }
}
