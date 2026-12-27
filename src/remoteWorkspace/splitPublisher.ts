/** @file Latest-only transcript scheduler. Queued work holds an owner and dirty bit, not a copy of chat. */
import { createHash } from 'node:crypto';
import { bindingScope, type RemoteChatArea } from './identity';
import type { RemoteRuntime } from './registry';
import type { PublishReason, TranscriptDiagnostics } from './transcriptDiagnostics';
import type { FrameClass, SendResult } from './frameBudget';
import type { SplitProjection, SplitRecord } from './splitTranscript';
import type { FileDisplay } from '../fileAssistant/results';
import { fileDelivery } from './fileRecords';
import { FRAME_BYTES, RECORD_BYTES } from './splitBudget';

type Projection = SplitProjection | { snapshot: { records: SplitRecord[]; recordsVersion?: never; legacyHead?: never } };

export interface TranscriptRoute {
    computerId: string; workspacePath: string; chatArea?: RemoteChatArea; conversationId?: string;
    target: string; targetVersion: number; sessionId?: string;
}
export interface TranscriptOwner {
    runtime: RemoteRuntime;
    route: TranscriptRoute;
    current(): boolean;
    fileGrant?: string;
    files?(): Promise<readonly FileDisplay[]>;
    synced?(ids: readonly string[]): Promise<void>;
    project(secrets: string[], envelope: object, rows: readonly FileDisplay[]): Projection;
}
// Only non-secret correlation data survives a write. A retry always rebuilds both frames.
interface Flight { seq: number; digest: string; deadline: number; final: boolean; version: number; ids: string[] }
interface Lane {
    owner: TranscriptOwner;
    dirty: boolean; final: boolean; next: number; retry: number; failures: number;
    committed?: string; flight?: Flight;
}
interface PublisherHost {
    wait(kind: FrameClass): number;
    nextSeq(): number;
    secrets(): Promise<string[]>;
    send(frame: object, kind: FrameClass): SendResult;
    refresh(scope: string): void;
    failure(code: string): void;
    diagnostics?: TranscriptDiagnostics;
}
const ackMs = 8000;
const interval = 1000;
const routeKey = (r: TranscriptRoute) => JSON.stringify([r.computerId,bindingScope(r),r.target,r.targetVersion,r.sessionId ?? '']);

/** One instance per negotiated hello. A binding is admitted only after sending its status. */
export class SplitPublisher {
    private readonly lanes = new Map<string,Lane>();
    private readonly disabled = new Map<string,string>();
    private timer?: NodeJS.Timeout;
    private wakeAt = Infinity;
    private active = false;
    private closed = false;
    constructor(private readonly epoch: string, private readonly host: PublisherHost) {}

    close(): void {
        this.closed = true;
        if (this.timer) clearTimeout(this.timer);
        this.lanes.clear(); this.disabled.clear();
    }
    remove(scope: string): void {
        this.lanes.delete(scope); this.disabled.delete(scope); this.schedule();
    }
    enabled(route: TranscriptRoute): boolean {
        return !this.closed && this.disabled.get(bindingScope(route)) !== routeKey(route);
    }
    /** Replacements (including a new runtime with the same target) cannot inherit an ACK. */
    register(owner: TranscriptOwner): void {
        const {route} = owner, scope = bindingScope(route);
        if (!this.enabled(route) || !owner.current()) return;
        this.disabled.delete(scope);
        const old = this.lanes.get(scope);
        if (!old || !old.owner.current() || old.owner.runtime !== owner.runtime || old.owner.fileGrant !== owner.fileGrant || routeKey(old.owner.route) !== routeKey(route)) {
            this.lanes.set(scope,{owner,dirty:true,final:false,next:0,retry:0,failures:0});
        } else {
            old.owner = owner;
            old.dirty = true;
        }
        this.schedule();
    }
    change(runtime: RemoteRuntime, final = false): boolean {
        let found = false;
        for (const lane of this.lanes.values()) {
            if (lane.owner.runtime !== runtime || !lane.owner.current()) continue;
            found = true; lane.dirty = true; lane.final ||= final;
        }
        if (found) this.schedule();
        return found;
    }

    /** Ignore stale, unscoped, or non-current responses, even when the payload is identical. */
    reply(frame: TranscriptRoute & {type:string;epoch:string;seq:number;recordsVersion:number;code?:string;fileResultV1?:boolean;fileGrant?:string}): boolean {
        const scope = bindingScope(frame), lane = this.lanes.get(scope), sent = lane?.flight;
        if (!lane || !sent || this.closed || frame.epoch !== this.epoch || frame.recordsVersion !== sent.version || sent.seq !== frame.seq
            || frame.fileGrant !== lane.owner.fileGrant || !!lane.owner.fileGrant !== (frame.fileResultV1 === true)
            || (lane.owner.fileGrant && frame.sessionId !== lane.owner.route.sessionId)
            || !lane.owner.current() || frame.computerId !== lane.owner.route.computerId || frame.target !== lane.owner.route.target
            || frame.targetVersion !== lane.owner.route.targetVersion) return false;
        lane.flight = undefined;
        this.host.diagnostics?.reply(lane.owner.route, sent.seq, sent.version, frame.type !== 'records.saved', frame.code);
        if (frame.type === 'records.saved') {
            lane.committed = sent.digest; lane.failures = lane.retry = 0;
            if (sent.ids.length) void lane.owner.synced?.(sent.ids).catch(() => {
                if (this.lanes.get(scope) !== lane || !lane.owner.current()) return;
                this.backoff(lane, sent.final, 'file_receipt', sent.seq); this.schedule();
            });
        } else if (['INVALID_RECORD','INVALID_IMAGE','SNAPSHOT_TOO_LARGE'].includes(frame.code || '')) {
            this.disable(lane,'TRANSCRIPT_REJECTED','negative_ack',sent.seq);
        } else if (['RECEIVER_CONFLICT','STALE_TARGET','NOT_FOUND','FORBIDDEN'].includes(frame.code || '')) {
            this.remove(scope);
        } else {
            this.backoff(lane,sent.final,'negative_ack',sent.seq);
            if (frame.code === 'STALE_STATUS' || frame.code === 'STALE_SEQUENCE') this.host.refresh(scope);
        }
        this.schedule();
        return true;
    }
    private disable(lane: Lane, code: 'TRANSCRIPT_TOO_LARGE' | 'TRANSCRIPT_INVALID' | 'TRANSCRIPT_REJECTED', reason: PublishReason, seq: number): void {
        const route = lane.owner.route, scope = bindingScope(route);
        this.lanes.delete(scope);
        this.disabled.set(scope,routeKey(route));
        this.host.diagnostics?.failure(route,code,reason,seq);
        this.host.failure(code);
        this.host.refresh(scope); // withdraw on this route before attempting a legacy replacement
    }
    private backoff(lane: Lane, final: boolean, reason: PublishReason, seq?: number): void {
        // An ACK could have been lost after a successful write. Even a return to
        // the previous digest now requires an explicit new commit.
        lane.committed = undefined; lane.dirty = true; lane.final ||= final;
        const retryMs = Math.min(60000, 1000 * 2 ** Math.min(6,lane.failures++));
        lane.retry = Date.now() + retryMs;
        this.host.diagnostics?.failure(lane.owner.route,'TRANSCRIPT_RETRY',reason,seq,retryMs);
        this.host.failure('TRANSCRIPT_RETRY');
    }

    private due(lane: Lane, now: number): number {
        if (lane.flight) return lane.flight.deadline;
        if (!lane.dirty) return Infinity;
        return Math.max(lane.retry, lane.final ? 0 : lane.next, now + this.host.wait(lane.final ? 'final' : 'snapshot'));
    }
    /** A single deadline across all routes, never pushed back by a new text delta. */
    private schedule(): void {
        if (this.closed || this.active) return;
        const now = Date.now();
        let at = Infinity;
        for (const lane of this.lanes.values()) at = Math.min(at, this.due(lane,now));
        if (this.timer && at >= this.wakeAt) return;
        if (this.timer) clearTimeout(this.timer);
        if (at === Infinity) return;
        this.wakeAt = at;
        this.timer = setTimeout(() => {
            this.timer = undefined; this.wakeAt = Infinity;
            void this.flush();
        }, Math.max(0, at - now));
        this.timer.unref?.();
    }
    /** A full publish can supply its existing redaction inputs. A records-only tick
     * reads them once, then projects the latest state (not the event that woke it). */
    async flush(known?: string[]): Promise<void> {
        if (this.active || this.closed) return;
        this.active = true;
        try {
            const now = Date.now();
            const due: Lane[] = [];
            for (const [scope,lane] of this.lanes) {
                if (!lane.owner.current()) { this.lanes.delete(scope); continue; }
                if (lane.flight && lane.flight.deadline <= now) {
                    const {final,seq} = lane.flight;
                    lane.flight = undefined; this.backoff(lane, final, 'ack_timeout', seq);
                }
                if (this.due(lane,now) <= now) due.push(lane);
            }
            if (!due.length) return;
            const secrets = known ?? await this.host.secrets();
            for (const lane of due.sort((a,b)=>Number(b.final)-Number(a.final))) {
                const {owner} = lane, scope = bindingScope(owner.route);
                if (this.closed || this.lanes.get(scope) !== lane || !owner.current() || this.due(lane,Date.now()) > Date.now()) continue;
                // Round robin even if one busy binding is invalidated on every pass.
                this.lanes.delete(scope); this.lanes.set(scope,lane);
                let rows: readonly FileDisplay[] = [];
                if (owner.files) {
                    try { rows = await owner.files(); }
                    catch {
                        if (this.lanes.get(scope) === lane && owner.current()) this.backoff(lane, lane.final, 'file_read');
                        continue;
                    }
                    if (this.closed || this.lanes.get(scope) !== lane || owner !== lane.owner || !owner.current()) continue;
                }
                // No await between joining the short-lived links and writing the pair in socket order.
                this.write(lane,secrets,rows);
            }
        } catch {
            if (!this.closed) for (const lane of this.lanes.values()) {
                if (lane.dirty && !lane.flight && lane.retry <= Date.now()) this.backoff(lane,lane.final,'prepare');
            }
        } finally { this.active = false; this.schedule(); }
    }
    private write(lane: Lane, secrets: string[], rows: readonly FileDisplay[]): void {
        const {owner, final} = lane;
        const envelope = {...owner.route, type:'records.snapshot', seq:this.host.nextSeq(),
            ...(owner.fileGrant ? {fileResultV1:true,fileGrant:owner.fileGrant,epoch:this.epoch} : {})};
        let result: Projection;
        try { result = owner.project(secrets,envelope,rows); }
        catch { this.backoff(lane,final,'projection',envelope.seq); return; }
        if ('error' in result) {
            this.disable(lane,result.error === 'over_budget' ? 'TRANSCRIPT_TOO_LARGE' : 'TRANSCRIPT_INVALID',result.error,envelope.seq);
            return;
        }
        const digest = createHash('sha256').update(JSON.stringify(result.snapshot)).digest('hex');
        lane.dirty = lane.final = false;
        // A clipped answer may generate thousands of changes with identical
        // public bytes. Keep the projection work bounded too, not just socket writes.
        lane.next = Date.now()+interval;
        if (digest === lane.committed || !owner.current() || this.closed) return;
        const version = result.snapshot.recordsVersion ?? 0;
        let delivery: ReturnType<typeof fileDelivery>;
        try { delivery = fileDelivery(rows,result.snapshot); }
        catch { this.backoff(lane,final,'file_delivery',envelope.seq); return; }
        const overlay = delivery.links.length ? {...envelope,type:'records.fileLinks',recordsVersion:version,fileLinks:delivery.links} : undefined;
        if ((!owner.fileGrant && (!version || delivery.ids.length)) || (overlay && Buffer.byteLength(JSON.stringify(overlay)) > FRAME_BYTES)
            || (!version && Buffer.byteLength(JSON.stringify(result.snapshot.records)) > RECORD_BYTES)) {
            this.disable(lane,'TRANSCRIPT_TOO_LARGE','delivery_size',envelope.seq); return;
        }
        lane.flight = {seq:envelope.seq, digest, deadline:Date.now()+ackMs, final, version, ids:delivery.ids};
        let outcome = this.host.send({...envelope,...result.snapshot},final?'final':'snapshot');
        if (outcome === 'sent' && overlay) {
            // The snapshot alone may already have replaced the last committed version.
            lane.committed = undefined;
            if (this.closed || !owner.current()) return;
            outcome = this.host.send(overlay,'final');
        }
        if (outcome === 'sent') return;
        lane.flight = undefined;
        if (outcome === 'oversize') this.disable(lane,'TRANSCRIPT_TOO_LARGE','frame_size',envelope.seq);
        else if (outcome === 'limited') { lane.dirty = true; lane.final = final; }
        else this.backoff(lane,final,'transport',envelope.seq);
    }
}
