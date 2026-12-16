/** Per-extension-host scheduling. A second window must recheck the private scan checkpoint. */
import type {CloudAuthorization} from './authorization';
import {CleanupWorker} from './cleanup';
import {HOUR} from './retentionStore';

/** Scan deadlines are persisted, so a focus/resume event or second extension host
 * cannot duplicate a completed hourly sweep. Only enabled trusted roots run. */
export class CleanupScheduler {
    private timer?:NodeJS.Timeout;
    private readonly stopped=new AbortController();
    private running?:Promise<void>;
    private rerun=false;
    constructor(private readonly auth:CloudAuthorization,private readonly worker:CleanupWorker,
        private readonly warn:()=>void=()=>{}, private readonly now:()=>number=Date.now) {}
    start():void {
        if(this.timer || this.stopped.signal.aborted)return;
        // A short local check catches foreground wake and changes from another window.
        this.timer=setInterval(()=>void this.wake(),Math.min(HOUR,60000));
        this.timer.unref();void this.wake();
    }
    wake():Promise<void> {
        if(this.stopped.signal.aborted)return Promise.resolve();
        if(this.running){this.rerun=true;return this.running;}
        const run=async()=>{
            do {
                this.rerun=false;
                for (const owner of this.auth.settingsRoots()) {
                    if(this.stopped.signal.aborted)return;
                    try {
                        const s=await this.auth.retentionScope(owner);
                        if(!s?.cleanupEnabled || !s.capable) continue;
                        const {report}=await this.worker.store.read(s);
                        if(report && report.revision===s.cleanupRevision && (report.paused || report.next>this.now())) continue;
                        await this.worker.scan(s,this.stopped.signal);
                    } catch {if(!this.stopped.signal.aborted)this.warn();}
                }
            } while(this.rerun && !this.stopped.signal.aborted);
        };
        this.running=run().catch(()=>this.warn()).finally(()=>{this.running=undefined;});
        return this.running;
    }
    async dispose():Promise<void> {
        clearInterval(this.timer);this.stopped.abort();await this.running;
    }
}
