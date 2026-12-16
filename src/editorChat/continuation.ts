/** @file Per-editor continuation policy; deliberately avoids legacy static scheduler fields. */
import { AutoContinueScheduler, MAX_CONSECUTIVE_MISSING_TOOL_COUNT } from '../llsTask/autoContinue';
import type { LlsTaskService } from '../llsTask/service';

/** Reuses interceptor interfaces but all state belongs to one editor conversation. */
export class EditorContinuation extends AutoContinueScheduler {
    private requested = false;
    private missing = 0;
    private closed = false;
    /** @param service This editor's workflow service only. */
    public constructor(service: LlsTaskService) { super(service); }
    /** Whether this conversation exhausted its no-progress retries. */
    public get pausedForNoProgress(): boolean { return this.missing > MAX_CONSECUTIVE_MISSING_TOOL_COUNT; }
    /** Bound no-op and text-only retries, including an outstanding request not yet consumed. */
    public override schedule(): void {
        if (this.closed || this.pausedForNoProgress) return;
        this.missing++;
        this.requested = !this.pausedForNoProgress;
    }
    /** Successful workflow updates reset the missing-tool circuit breaker. */
    public override scheduleAfterWorkflowTool(): void { if (!this.closed) { this.missing = 0; this.requested = true; } }
    /** Native tool loops own continuation until the final CLI result. */
    public override notifyRequestStarted(): void { this.requested = false; }
    /** Check actual CLI turn completion instead of a process-global timer. */
    public override armIdleWatchdog(): void { if (!this.closed && !this.pausedForNoProgress) this.requested = true; }
    /** Reset this instance's circuit breaker without touching the sidebar. */
    public override resetMissingToolCounter(_reason: string): void { this.missing = 0; }
    /** Cancel only this instance's continuation request. */
    public override cancel(_reason = ''): void { this.requested = false; }
    /** Permanently disable continuation after the editor closes. */
    public override disposeAll(): void { this.closed = true; this.requested = false; }
    /** Consume one continuation only after the runtime has finished its CLI turn. */
    public consume(): boolean { const result = this.requested && !this.closed; this.requested = false; return result; }
}
