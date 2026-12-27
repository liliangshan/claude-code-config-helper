/** @file Independent editor CLI runtime, reusing the original chat protocol and rendering. */
import { LegacyTurn } from '../chatQueue/queue';
import { attachmentRowId, bindAttachments, cacheAttachmentRow, canBindAttachments, projectAttachmentFrame, unavailable } from '../chatQueue/attachmentProjection';
import { IndependentQueue } from '../chatQueue/independent';
import type { RemoteQueueContext, RemoteQueueInput } from '../chatQueue/remote';
import type { Dispatch, Outcome } from '../chatQueue/model';
import { QueuePreparationError, type QueueRequest } from '../chatQueue/protocol';
import { isCliUpdateInProgress } from '../setup/gate';
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { parseAskUserQuestions } from '../chat/askUserQuestion';
import { isSelectableModel } from '../chatRuntime/modelSelection';
import type { ConfigManager } from '../configManager';
import { COMMANDS } from '../constants';
import { CliProcess } from '../chat/cli/cliProcess';
import { cliOutcome, modelResponseAt, parsedTurn } from '../chat/cli/replyEvidence';
import { StreamJsonCliAdapter, type ParsedCliEvent } from '../chat/cli/cliAdapter';
import { ChatCliConfigService } from '../chat/cli/cliConfig';
import type { ChatMessage, ChatSegment, ExtensionToWebview, WebviewToExtension } from '../chat/protocol';
import { rememberAssistantSource } from '../chatRuntime/assistantSource';
import { buildNativeCompactionPolicy, NATIVE_COMPACTION_ENV_KEYS, resolveContextWindow } from '../nativeCompactionPolicy';
import { probeCliVersion, probeNativeCompactionConflicts } from '../chat/cli/nativeCompactionProbe';
import { LlsTaskService } from '../llsTask/service';
import { TaskFlowStore } from '../llsTask/store';
import { openTaskFlowMenu } from '../llsTask/menu';
import { RequestRecoveryController, type RecoveryIdentity } from '../chatRuntime/requestRecovery';
import { EditorContinuation } from './continuation';
import {FilePresentation,hasFileCall,type CopyFile} from '../fileAssistant/results';
import { FILE_TOOL,FILE_SERVER,FILE_CAPABILITY_ENV } from '../fileAssistant/bridge';
import { captureFileInput,filePermission,filePolicy,fileToolEnabled,ownedFileServer,type FileInput } from '../fileAssistant/host';
import { EditorRelay } from './relay';
import { captureRequestArchive } from '../relay/requestArchive';
import { captureCloudAdmission,fileResults } from '../cloudStorage/entry';
import { bindImageSources } from '../cloudStorage/sourcePaths';
import { parseSessionJsonl, extractSessionTitle } from '../chatRuntime/chatSession';
import { editorProjectHistory, listEditorNativeHistory } from './nativeHistory';
import { ConversationWindow } from './conversationWindow';
import { hasStoredRows, interruptHistory } from './pagedHistory';
import { EditorConversationStore, assertConversationId, type EditorConversation, type EditorSettings } from './store';
import { EditorAutoOpener, extractFilePathFromToolInput } from '../editorAutoOpen';
import { BrowserToolHost } from '../browserTools/browserToolHost';
import { isBuiltinBrowserPermissionTool } from '../browserTools/tools';
import { DiagnosticsHost } from '../vscodeTools/diagnosticsHost';
import { HttpToolHost } from '../httpTools/httpHost';
import type { CliWriteObserver } from '../chat/cli/types';
import { WakeupStore } from '../wakeupTools/wakeupStore';
import { WakeupScheduler } from '../wakeupTools/wakeupScheduler';
import { WakeupHost } from '../wakeupTools/wakeupHost';
import { buildPromptWithAttachments, buildUserDisplaySegments, sanitizeUploadFileName, openWorkspaceFileReference, selectChatContextFiles } from '../chatRuntime/chatMessaging';
import { readClipboardImage } from '../chatRuntime/clipboardImages';
import { compareRequestUsageOrder, type RequestUsageSummary } from '../relay/requestUsage';
import type { UsageReport } from '../relay/usageReporter';
import { attachImageView, getImageService, imageScope, imageToolEnvironment, receiveImageMessage, resetImageIdentity } from '../imageTools/entry';
import type { ImageScope, ImageTask, ImageWebviewRequest } from '../imageTools/types';
import { imageResultMessage, imageResultPrompt } from '../imageTools/results';
import { ImageResultReceipts } from '../imageTools/delivery';
import { getExtensionContext } from '../runtime';
import { cancelOfficeDialog } from '../remoteWorkspace/officeDialog';
import { watchOfficeGuide } from '../remoteWorkspace/officeGuide';
import { RunNotifications } from '../remoteWorkspace/runNotifications';
import { finalAssistantText } from '../remoteWorkspace/finalReply';
import { registerQuestion, removeQuestion, clearQuestions, remoteQuestions, questionsComplete, answerQuestion, questionUpdatedInput } from '../remoteWorkspace/questions';
import { recentToolNames } from '../remoteWorkspace/toolProgress';
import { desktopQueueBinding, registerRemoteRuntime, notifyRemoteChange, notifyTranscriptChange } from '../remoteWorkspace/registry';

interface ManagedResend {
    id:string;
    binding:NonNullable<ChatMessage['attachmentBinding']>;
    verify:()=>Promise<void>;
}

/** Minimal presentation host shared by preserved editor tabs and the independent left-side conversation. */
export interface IndependentChatHost {
    title?: string;
    webview: Pick<vscode.Webview, 'postMessage'>;
}

/** Only these effective settings are passed to the CLI at spawn. UI and per-request relay knobs are hot. */
function cliSettingsKey({normalModel, permissionMode, autoCompactEnabled}: EditorSettings): string {
    return JSON.stringify({normalModel, permissionMode, autoCompactEnabled});
}

/** Each runtime owns its complete lifecycle; no selected-window global is consulted. */
export class EditorChatRuntime {
    public readonly panelInstanceId = randomUUID();
    private cli?: CliProcess;
    private adapter?: StreamJsonCliAdapter;
    private generation = 0;
    private closed = false;
    private closePromise?: Promise<void>;
    /** Once the owned child has exited and finalizers have run, only the store release may be retried. */
    private closeFinalized = false;
    private busy = false;
    private composerRunId = '';
    private stoppedRemoteTarget?: string;
    private composerInput = '';
    private assistant?: ChatMessage;
    private events: Promise<void> = Promise.resolve();
    private settingsQueue: Promise<void> = Promise.resolve();
    private initialization?: Promise<void>;
    private initialized = false;
    private initializationRequested = false;
    private historyWindow = new ConversationWindow();
    /** Invalidate outstanding filesystem reads on navigation, reset and a new live send. */
    private pageEpoch = 0;
    private viewReady = false;
    private releaseOfficeGuide?: () => void;
    private overrideCliPath?: string;
    private applied = '';
    private appliedImageEnvironment = '';
    private appliedListenerGeneration = -1;
    private latestUsage?: RequestUsageSummary;
    private starting?: Promise<void>;
    private restarting = false;
    private continuationTimer?: NodeJS.Timeout;
    private readonly permissions = new Map<string, {input:unknown; viewId:string; adapter:StreamJsonCliAdapter; generation:number; target:string; unblock?:()=>void}>();
    /** Lifecycle only: an active background process does not own the next stdin write. */
    private readonly background = new Set<string>();
    private turnFinished = false;
    private turnFailed = false;
    private flowPaused = true;
    private readonly service: LlsTaskService;
    private readonly continuation: EditorContinuation;
    private readonly recovery: RequestRecoveryController;
    private recoveryIdentity?: RecoveryIdentity;
    private readonly requestIdentities = new Map<string, RecoveryIdentity>();
    private readonly relay: EditorRelay;
    private readonly opener: EditorAutoOpener;
    private readonly browser = new BrowserToolHost();
    private readonly diagnostics = new DiagnosticsHost();
    private readonly httpTools = new HttpToolHost({ isTrusted: () => vscode.workspace.isTrusted });
    private readonly wakeupStore: WakeupStore;
    private readonly wakeups: WakeupScheduler;
    private readonly imageSubscription: vscode.Disposable;
    private readonly providerSubscription?: vscode.Disposable;
    private readonly imageReceipts?: ImageResultReceipts;
    private imageResultSending = false;
    private readonly wakeupHost: WakeupHost;
    private readonly wakeupQueue: { run: () => Promise<void>; discard: () => void }[] = [];
    private readonly checkpoint = setInterval(() => {
        if (this.closed || !this.busy || this.checkpointPending) return;
        this.checkpointPending = true;
        void this.persist().catch(error => this.post({ type: 'toast', level: 'error', text: String(error) }))
            .finally(() => { this.checkpointPending = false; });
    }, 5000);
    private releaseRemoteRuntime?: () => void;
    private remoteCommand?: string;
    private legacyTurn?: LegacyTurn;
    /** Permissions awaiting a native decision; callbacks from a retired generation cannot release a new request. */
    private readonly permissionWaiters = new Set<symbol>();
    public remoteOutcome: { commandId: string; status: 'succeeded' | 'failed' | 'cancelled' | 'unknown'; text: string; finalReply?: string } | undefined;
    private readonly notificationRuns = new RunNotifications();
    private sendInProgress = false;
    private sendEpoch = 0;
    private draftRevision = 0;
    private sendAttempted = false;
    private cancelling?: Promise<void>;
    private checkpointPending = false;
    private readonly presentations=new Map<string,IndependentChatHost>();
    private readonly fileViews=new Map<string,FilePresentation>();
    private retireFileView(view:string) {this.fileViews?.get(view)?.dispose();this.fileViews?.delete(view);}
    private readonly drafts=new Map<string,NonNullable<EditorConversation['draft']> & {originalSubmissionId?:string}>();
    private readonly taskQueue:IndependentQueue;
    private queueTurn?:Dispatch;
    /** New symbol on every physical send, including retries of the same grant. */
    private replyTurn?:symbol;
    private queueEvidence?:Outcome;
    private compacting=false;
    private readonly viewEpochs = new Map<string, string>();
    private settlingQueue=false;
    /** Add a locally authorized presentation without acquiring a second process or writer. */
    public attachPresentation(view:string,host:IndependentChatHost):void {
        if(this.closed)throw Error('Conversation closed');
        if (view!==this.panelInstanceId && this.presentations.get(this.panelInstanceId)===host) {
            this.retireFileView(this.panelInstanceId);
            this.presentations.delete(this.panelInstanceId);
            this.viewEpochs.delete(this.panelInstanceId);
        }
        this.retireFileView(view);
        this.presentations.set(view,host);
        this.viewEpochs.set(view,randomUUID());
    }
    /** Detach only the selected presentation. Its unsaved edit pauses the shared queue. */
    public async detachPresentation(view:string):Promise<void>{
        this.retireFileView(view);
        this.presentations.delete(view);
        this.viewEpochs.delete(view);
        this.drafts.delete(view);
        await this.taskQueue.detach(view);
    }
    /** Coordinate shared CLI updates through the left owner once when both areas present this runtime. */
    public hasLeftOwner():boolean { return [...this.presentations.keys()].some(view=>view.startsWith('left:')); }
    /** A hidden left page does not retire its runtime; a destroyed page does release its editor lock. */
    public detachQueueEditor(view:string):Promise<void>{
        if (this.presentations.has(view)) this.viewEpochs.set(view,randomUUID());
        return this.taskQueue.detach(view);
    }
    /** Post exclusively to the captured editor/left view (especially draft receipts). */
    private toView(view:string,message:ExtensionToWebview|Record<string,unknown>):void {
        const host=this.presentations.get(view);if(!this.closed&&host)void Promise.resolve(host.webview.postMessage({type:'from-extension',message})).catch(()=>{});
    }
    /** Recheck physical occupancy at claim and just before stdin; ignore only our own preparation. */
    private queueReady(own:boolean,replaceWait=false):boolean {
        return !this.closed&&!this.cancelling&&!this.restarting&&!this.compacting&&!this.settlingQueue&&!isCliUpdateInProgress()
            && (own||(!this.busy&&!this.sendInProgress&&!this.initialization&&!this.starting))&&!this.remoteWaitingApproval()&&!this.relay.inFlight
            && !this.wakeupQueue.length && (replaceWait || (!this.continuationTimer && !this.recovery.hasPendingRecovery())) && !this.remoteCommand;
    }
    /** Bind immutable identity, owned tools, activity observation and turn-scoped remote result provenance. */
    public constructor(public readonly data: EditorConversation, private readonly store: EditorConversationStore,
        private readonly panel: IndependentChatHost, private readonly manager: ConfigManager,
        private readonly openNew: () => Promise<void>, private readonly history: () => Promise<void>) {
        // This constructor creates a new owner, never a second presentation of a live process.
        // Even an idle/closed legacy checkpoint can still contain a pending background tool.
        interruptHistory(data.messages);
        this.presentations.set(this.panelInstanceId,panel);
        this.viewEpochs.set(this.panelInstanceId,randomUUID());
        this.taskQueue=new IndependentQueue({runtime:this,finalReply:()=>finalAssistantText(this.assistant),
            historyArea:()=>this.hasLeftOwner() ? 'parallel' : 'editor',desktopBinding:()=>desktopQueueBinding(this),location:()=>{
            const storage=getExtensionContext()?.storageUri;
            return storage?{root:storage.fsPath,id:{workspaceId:JSON.stringify([storage.toString(),this.data.cwd]),conversationId:this.data.conversationId,generation:this.data.queueGeneration??this.data.remoteTargetEpoch??'initial'}}:undefined;
        },idleOutcome:grant => {
            // An idle composer alone is not proof of completion or permission to kill a process.
            if (this.queueTurn !== grant || !this.queueReady(false) || this.composerRunId) return undefined;
            if (!this.turnFinished || (!this.flowPaused && this.service.hasActiveWorkflow() && !this.service.isWorkflowCompleted())) return 'unknown';
            return this.queueEvidence ?? 'unknown';
        },followUp:(id,grant)=>{
            if (!this.queueReady(false,true) || this.composerRunId || (grant && this.queueTurn!==grant)) return;
            const wait=this.recovery.followUpWait(id,!!this.continuationTimer);
            if (!wait || (grant && this.turnFinished && this.queueEvidence==='succeeded' && !this.continuationTimer
                && !this.service.hasActiveWorkflow())) return;
            const owner=grant && this.recoveryIdentity;
            if (grant && !owner) return;
            return {attempt:JSON.stringify([this.generation,owner?.turnId,owner?.cycle,wait,Number(this.continuationTimer ?? 0)]),release:()=>{
                if (this.continuationTimer) clearTimeout(this.continuationTimer);
                this.continuationTimer=undefined;
                this.continuation.cancel('explicit queue follow-up');
                if (wait!=='idle') this.recovery.cancelRecovery('explicit queue follow-up');
            }};
        },recovery:()=>this.recovery,forceTarget:grant=>this.forceTarget(grant),forceNext:grant=>this.cancel(true,undefined,grant),settled:grant => {
            if (this.queueTurn === grant) this.queueTurn = undefined;
        },predecessor:()=>this.remoteCommand ? this.legacyTurn : undefined,ready:own=>this.queueReady(own),stopping:()=>!!this.cancelling,
        send:(g,text,attachments,observe,input)=>this.submitOwned(text,attachments,false,undefined,undefined,undefined,observe,g,undefined,input),
        publish:(snapshot,editorFor)=>{
            // The batch is shared; edit rights are always computed per presentation from live items.
            for (const view of this.presentations.keys()) {
                const items = snapshot.items.map(i=>({...i,editableHere:i.state!=='editing'||editorFor(i.itemId)===view}));
                this.toView(view,{type:'queue/snapshot',viewGeneration:this.viewEpochs.get(view),snapshot:{...snapshot,items}});
            }
        },
        reply:(view,m)=>{
            if (m.type==='queue/modelResponse') {
                for (const id of this.presentations.keys()) this.toView(id,{...m,viewGeneration:this.viewEpochs.get(id)});
            } else if(view==='*')this.post(m);else this.toView(view,m);
        }});
        const context = getExtensionContext(); if (context) this.imageReceipts = new ImageResultReceipts(context.workspaceState);
        this.imageSubscription = attachImageView(this.data.conversationId, {
            scope: () => this.imageTaskScope(), post: message => this.post(message), delivered: (scope, task) => this.imageReceipts?.has(scope, task) ?? false,
            readyForResult: () => !!this.imageReceipts && !this.imageResultSending && !this.imageDeliveryBusy(),
            complete: (scope, task) => this.appendImageResult(scope, task), refreshCli: () => this.refreshImageToolsCli()
        });
        this.opener = new EditorAutoOpener(() => [{ uri: vscode.Uri.file(data.cwd), name: path.basename(data.cwd), index: 0 }], () => !this.closed && data.settings.codePreviewEnabled);
        this.service = new LlsTaskService(manager, new TaskFlowStore(path.join(data.cwd, '.LLSOAI/editor-sessions', data.conversationId, 'task-flow.json')));
        this.wakeupStore = new WakeupStore(path.join(data.cwd, '.LLSOAI/editor-sessions', data.conversationId, 'wakeups.json'));
        this.wakeups = new WakeupScheduler(this.wakeupStore, async (job, observe) => {
            if (this.closed) return;
            const send = () => this.send(job.prompt, undefined, false, undefined, observe);
            if (!this.busy) return send();
            // A queue admission is not a CLI write. Settle only on actual delivery or explicit discard.
            await new Promise<void>((resolve, reject) => this.wakeupQueue.push({
                run: () => send().then(resolve, reject), discard: resolve
            }));
        });
        this.wakeupHost = new WakeupHost(this.wakeups);
        this.continuation = new EditorContinuation(this.service);
        this.relay = new EditorRelay(manager, this.service, this.continuation, report => {
            this.queueEvent(async () => { await this.recordUsage(report); });
        }, () => {
            if (!this.hasLeftOwner()) return undefined;
            const owner = `${this.data.conversationId}:${this.data.queueGeneration ?? this.data.remoteTargetEpoch ?? 'initial'}`;
            const target = captureRequestArchive(this.data.cwd, 'parallel', owner);
            return target && { ...target, pendingCliSession: !this.data.cliSessionId };
        }, current => {
            const cli=this.cli, generation=this.generation, cwd=this.data.cwd, conversation=this.data.conversationId;
            if (!cli?.isRunning()) return;
            return captureCloudAdmission(cwd,()=>current() && !this.closed && this.cli===cli && cli.isRunning()
                && this.generation===generation && this.data.conversationId===conversation && this.data.cwd===cwd,cli);
        });
        if (data.cliSessionId) this.relay.usageRegistry.bindInitialSession(data.conversationId, data.cliSessionId);
        this.recovery = new RequestRecoveryController({ now: Date.now, setTimer: (fn, delay) => setTimeout(fn, delay), clearTimer: timer => clearTimeout(timer as NodeJS.Timeout),
            notify: state => {
                this.post({type:'request/recovery',state});
                const grant=this.queueTurn;
                // A relay failure may precede the CLI result. Until then the live run still owns
                // its queue slot and must be stoppable. Only settle a retry that failed between turns.
                if(grant && (state.state==='exhausted'||state.state==='non_retryable') && state.turnId===this.recoveryIdentity?.turnId){
                    this.queueEvent(async()=>{
                        if(this.busy || this.cancelling || this.settlingQueue || this.queueTurn!==grant ||
                            !this.recovery.failedAttempt(grant.executionId) || this.taskQueue.execution!==grant)return;
                        await this.taskQueue.finish(grant,'failed');
                        if(this.queueTurn===grant)this.queueTurn=undefined;
                    });
                }
            },
            recover: async (context, signal) => {
                if (this.closed || signal.aborted || this.busy || this.background.size || this.remoteWaitingApproval()) throw new Error('Editor not safe to recover');
                await this.stopProcess(); await this.ensureCli(); if (this.closed || signal.aborted) return;
                this.recoveryIdentity = context;
                this.busy = true; this.turnFinished = false; this.turnFailed = false; this.relay.active = true;
                this.assistant = { id: randomUUID(), role: 'assistant', createdAt: Date.now(), segments: [], pending: true };
                this.data.messages.push(this.assistant); this.post({ type: 'message/append', message: this.assistant });
                this.post({ type: 'chat/running', running: true });
                const pendingReply = this.assistant;
                try {
                    this.data.lastRunState = 'running'; await this.persist();
                    if (this.closed || signal.aborted) return;
                    this.queueEvidence=undefined;
                    const turn = this.replyTurn = Symbol('editor recovery');
                    if (this.queueTurn) this.taskQueue.trackAssistant(this.queueTurn, pendingReply,turn);
                    if (this.recovery.isManualAttempt(context)) this.relay.compactionFailures.reset(this.data.cliSessionId ?? this.data.conversationId);
                    const retryText=context.deliveryState==='not_sent' || (this.recovery.isManualAttempt(context) && context.originalPrompt.trim()==='/compact')
                        ? context.originalPrompt : 'Continue the interrupted request using existing tool results. Do not repeat completed operations.';
                    await this.adapter!.sendUserMessage(retryText,undefined,turn);
                } catch (error) {
                    if (!this.closed && this.assistant === pendingReply) {
                        this.turnFailed = true; this.busy = false; this.data.lastRunState = 'interrupted'; pendingReply.pending = false;
                        notifyTranscriptChange(this, 'final');
                        this.post({type:'message/patch',id:pendingReply.id,segments:[],pending:false});
                        this.post({type:'chat/running',running:false}); this.notificationRuns.unknown();
                        await this.persist().catch(() => {});
                    }
                    throw error;
                }
            } });
        this.relay.inNotificationTurn = () => !!this.adapter?.inNotificationTurn;
        this.relay.onRequest = id => { if (this.recoveryIdentity) { this.requestIdentities.set(id, this.recoveryIdentity); this.recovery.onRelayRequestStarted(this.recoveryIdentity, id); } };
        this.relay.onOutcome = outcome => {
            if (outcome.retryable === false && outcome.context?.compactCommandTriggered) {
                const id = outcome.context.requestId, identity = this.requestIdentities.get(id);
                this.requestIdentities.delete(id);
                if (!identity || !this.recovery.stopAutomaticRetry(identity, { stage: 'compaction', code: 'dedicated_compaction_failed', status: outcome.upstreamStatus })) return;
                this.compacting = false;
                this.turnFailed = true; this.flowPaused = true; this.continuation.cancel('compaction_failed');
                this.post({ type: 'compaction/failed', sessionId: this.data.cliSessionId ?? '', error: 'Dedicated compaction model failed; automatic retry is disabled.' }); return;
            }
            const id = outcome.context?.requestId; const identity = id && this.requestIdentities.get(id); if (!id || !identity) return;
            this.requestIdentities.delete(id); this.recovery.onRelayRequestFinished(identity, id, outcome.status === 'error' ? { status: outcome.upstreamStatus ?? outcome.mappedStatus, code: outcome.code, stage: outcome.stage, retryAfter: outcome.retryAfter, ...(outcome.retryable === false ? { retryable: false } : {}) } : undefined);
        };
        this.relay.fileChannel=()=>!this.closed && this.hasLeftOwner() ? this.cli?.fileChannel : undefined;
        this.relay.toolHandler = async (bridge, name, args, requestId, signal) => {
            if (this.closed) throw new Error('Editor closed');
            if (bridge === 'llsccaiBrowser') {
                // Force new pages so another conversation's current page is not silently adopted.
                return this.browser.execute(name as any, name === 'browser_open' ? { ...args, forceNew: true } : args, signal);
            }
            if (bridge === 'llsccaiHttp') return this.httpTools.execute(name, args, signal);
            if (bridge === 'llsccaiVscode') return this.diagnostics.execute(name as any, args);
            if (bridge === 'llsccaiWakeup') return this.wakeupHost.execute(name as any, args);
            if (bridge === 'llsccaiImage') {
                const service = getImageService(); if (!service || !requestId) throw new Error('IMAGE_CONFIG_REQUIRED');
                const generation = this.generation; const sessionId = this.data.cliSessionId;
                return service.execute(await this.imageTaskScope(), name, args, requestId, () => !signal?.aborted && !this.closed && generation === this.generation && sessionId === this.data.cliSessionId);
            }
            throw new Error('Unknown editor bridge');
        };
        this.relay.onIdle = () => {
            const generation = this.generation;
            this.queueEvent(async () => {
                if (generation === this.generation && this.relay.active && !this.cancelling) await this.finishTurn();
            });
        };
        this.service.onDidChange(snapshot => {
            this.post({ type: 'taskFlow/status', snapshot });
            notifyRemoteChange();
        });
        this.providerSubscription = manager.onDidChangeProviders?.(() => {
            if (this.viewReady && !this.closed) this.pushModelChoices();
        });
        this.releaseRemoteRuntime = registerRemoteRuntime(this);
    }
    /** Initialize once behind a visible history view; sends share this barrier and never launch a second CLI. */
    public start(): Promise<void> {
        if (this.initialization) return this.initialization;
        if (this.initialized || this.closed) return Promise.resolve();
        this.initializationRequested = true;
        const operation = this.initializeRuntime();
        this.initialization = operation;
        void operation.then(() => { this.initialized = true; }, () => { this.relay.dispose(); })
            .finally(() => { if (this.initialization === operation) this.initialization = undefined; this.taskQueue.wake(); });
        return operation;
    }
    /** Restore services and process without replaying prompts or rewriting an unchanged complete transcript. */
    private async initializeRuntime(): Promise<void> {
        const epoch = this.sendEpoch;
        const previousConfigDir = this.data.cliConfigDir;
        const interrupted = this.data.lastRunState === 'running';
        if (interrupted) this.data.lastRunState = 'interrupted';
        await this.service.restore();
        if (this.closed) return;
        await this.relay.start();
        if (this.closed) { this.relay.dispose(); return; }
        if (epoch === this.sendEpoch) await this.ensureCli();
        if (this.closed) return;
        if (interrupted || previousConfigDir !== this.data.cliConfigDir) await this.persist();
        // Full history is sent only by view ready/attach, not a second time after CLI startup.
        this.post({ type: 'chat/running', running: this.busy });
        this.post({ type: 'taskFlow/status', snapshot: this.service.getSnapshot() });
        notifyRemoteChange();
    }
    /** Send only the selected history window; keep full durable data and off-page patches in the runtime. */
    private post(message: ExtensionToWebview | Record<string, unknown>): void {
        if (this.closed) return;
        if (message.type === 'chat/running') {
            if (!message.running) this.composerInput = '';
            const next = message.running ? this.composerRunId || randomUUID() : '';
            if (next !== this.composerRunId) { this.composerRunId = next; notifyRemoteChange(); }
        }
        if (this.viewReady && message.type === 'message/append') {
            const item = message.message as ChatMessage;
            const change = this.historyWindow.append(item.id);
            if (!change.show) { this.postHistoryState(); return; }
            if (change.drop) this.post({ type: 'messages/dropHead', count: change.drop });
            this.postHistoryState();
        }
        if (this.viewReady && message.type === 'message/patch') {
            if (!this.historyWindow.includes(String(message.id))) return;
            if (this.historyWindow.state(this.data.messages).latest) message = { ...message, historyOnly: true };
        }
        if (message.type==='session/init' || message.type==='message/append' || message.type==='messages/truncate' || message.type==='session/title') {
            message=projectAttachmentFrame(message as ExtensionToWebview);
        }
        for (const [view,host] of this.presentations) {
            if (message.type==='session/title') host.title=String(message.title);
            if (message.type==='session/init') {
                this.retireFileView(view);
                const ledger=fileResults();
                if (ledger) this.fileViews.set(view,new FilePresentation(ledger,this,'parallel',
                    id=>this.presentations.get(view)===host && this.historyWindow.includes(id),async frame=>{
                        if (this.closed || this.presentations.get(view)!==host) return false;
                        try {return await host.webview.postMessage({type:'from-extension',message:frame});} catch {return false;}
                    }));
            }
            const fileView=this.fileViews?.get(view)?.observe(message as Parameters<FilePresentation['observe']>[0]);
            this.toView(view,fileView ? {...message,fileView} : message);
        }
    }
    /** Publish navigation flags without loading, copying or exposing any other page. */
    private postHistoryState(): void {
        this.post({ type: 'editorHistory/state', ...this.historyWindow.state(this.data.messages) });
    }
    /** Fence disk reads against a later page, a new chat in the same tab, and disposal. */
    private async showHistoryPage(latest: boolean): Promise<void> {
        const history=this.data.messages, epoch=++this.pageEpoch;
        const page = this.historyWindow.fork();
        const rows = latest ? page.latest(history) : page.older(history);
        const messages = hasStoredRows(rows) ? await this.store.page(rows) : rows;
        if (this.closed || history!==this.data.messages || epoch!==this.pageEpoch) return;
        this.historyWindow = page;
        this.post({ type: 'session/init', messages, cliPath: '', replace: true, historyOnly: true, historyPosition: latest ? 'latest' : 'older' });
        this.postHistoryState();
    }
    /** Serialize CLI events and safely surface runtime errors. */
    private queueEvent(action: () => Promise<void>): void {
        this.events = this.events.then(async () => { if (!this.closed) await action(); }).catch(error => this.post({ type: 'toast', level: 'error', text: String(error) }));
    }
    /** Commit a detached snapshot before reporting successful settings/session updates. */
    private async persist(): Promise<void> {
        this.data.revision++; this.data.updatedAt = Date.now(); await this.store.save(this.data);
        notifyRemoteChange();
    }
    /** Choose workflow model without mutating the saved normal model or sidebar. */
    private currentSettings(settings = this.data.settings): EditorSettings {
        return { ...settings, normalModel: !this.flowPaused && this.service.hasActiveWorkflow() && !this.service.isWorkflowCompleted() && settings.taskFlowModel
            ? settings.taskFlowModel : settings.normalModel };
    }
    /** Create or resume this conversation's CLI; only the update coordinator may bypass the update gate. */
    private async ensureCli(forCliUpdate = false): Promise<void> {
        if (!forCliUpdate && (await import('../setup/gate')).isCliUpdateInProgress()) throw new Error('CLI update in progress');
        if (this.starting) return this.starting;
        this.starting = this.startCli(forCliUpdate);
        try { await this.starting; } finally { this.starting = undefined; }
    }
    /**
     * Start an isolated CLI with session-private capabilities, revoking relay access when that process exits.
     * @param forCliUpdate Whether an explicit shared CLI update may bypass the ordinary update gate.
     * @param stillCurrent Optional remote restart authorization, rechecked before replacing the process.
     * @returns Completion after the new process is started and its settings are recorded.
     */
    private async startCli(forCliUpdate = false, stillCurrent?: () => boolean): Promise<void> {
        if (this.closed || this.busy) return;
        const sendEpoch = this.sendEpoch;
        const settings = this.currentSettings(); const signature = cliSettingsKey(settings);
        const imageEnv = await imageToolEnvironment();
        const files=this.hasLeftOwner() && vscode.workspace.isTrusted===true && await fileToolEnabled();
        if (this.closed || this.busy || sendEpoch !== this.sendEpoch) return;
        const imageSignature = JSON.stringify([imageEnv,files]);
        if (!stillCurrent && this.cli?.isRunning() && this.applied === signature && this.appliedImageEnvironment === imageSignature && this.appliedListenerGeneration === this.relay.listenerGeneration) return;
        const claimedSession = this.data.cliSessionId;
        if (claimedSession) {
            const { routes } = await import('../chatRuntime/routeState');
            if (Object.values(routes).some(route => route.sessionId === claimedSession && route.process?.isRunning())) throw new Error('CLI session already active in sidebar');
        }
        const beforePrepare = this.generation;
        const { base, configuredArgs, native, env } = await this.prepareCliSettings(settings,files);
        if (this.closed || this.busy || sendEpoch !== this.sendEpoch || this.generation !== beforePrepare) return;
        if (stillCurrent && !stillCurrent()) throw new Error('STALE_TARGET');
        const generationBeforeStop = this.generation;
        await this.stopProcess(); if (this.closed || sendEpoch !== this.sendEpoch || this.generation !== generationBeforeStop + 1) return;
        this.data.cliConfigDir = base.cliEnv.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
        const cli = new CliProcess(); const adapter = new StreamJsonCliAdapter(cli,undefined,event=>{if (!this.closed && this.adapter===adapter) require('../remoteWorkspace/entry').captureArtifact(this,event);}); const generation = ++this.generation;
        this.cli = cli; this.adapter = adapter;
        adapter.onParsedEvent(event => {
            const turn=this.recoveryIdentity?.turnId, cycle=this.recoveryIdentity?.cycle, binding=this.queueTurn;
            const terminal=(event.type==='done'||event.type==='segments')&&event.turnFinished;
            const deliver = async () => { if (!this.closed && this.adapter === adapter && generation === this.generation && (!terminal || (turn===this.recoveryIdentity?.turnId && cycle===this.recoveryIdentity?.cycle && binding===this.queueTurn))) await this.onEvent(event); };
            if (event.type === 'tool/permissionRequest') {
                // Observe preceding init events, but never hold output, shutdown, or history checkpoints behind a native dialog.
                void this.events.then(deliver).catch(() => { if (!this.closed && this.adapter === adapter) this.post({type:'toast',level:'error',text:'无法处理工具授权请求。'}); });
            } else this.queueEvent(deliver);
        });
        cli.onExit(() => {
            if (this.closed || generation !== this.generation) return;
            this.relay.abort(); this.httpTools.abort(); this.clearPermissionWaits();
            const exited=this.queueTurn;
            // 前台已结束时仍可能有旧进程的后台卡片。进程确认退出后才中断，不猜测工具成功与否。
            if (!this.busy) {
                this.background.clear();
                if (this.interruptTools(true)) this.queueEvent(async () => {
                    if (!this.closed && generation===this.generation) await this.persist();
                });
                return;
            }
            this.queueEvent(async () => {
                if (this.closed || generation !== this.generation) return;
                this.busy = false; this.flowPaused = true; this.data.lastRunState = 'interrupted';
                this.interruptTools();
                this.legacyTurn?.finish('unknown');this.notificationRuns.unknown();await this.taskQueue.finish(exited,'unknown');
                if (this.remoteCommand && !this.remoteOutcome) this.remoteOutcome = { commandId: this.remoteCommand, status: 'unknown', text: '' };
                this.post({ type: 'chat/running', running: false }); this.post({ type: 'toast', level: 'error', text: 'CLI 已退出；检查副作用后手动重试。' }); await this.persist();
            });
        });
        const listenerGeneration = this.relay.listenerGeneration;
        const url = this.relay.configure(settings);
        this.relay.updateRequestSettings(this.data.settings);
        this.relay.sessionId = this.data.cliSessionId ?? this.data.conversationId;
        // Legacy builtin bridges target the sidebar. Never inject them into an independent editor.
        const mcpServers = Object.fromEntries(Object.entries(base.mcpServers ?? {}).filter(([name]) => !['llsccaiBrowser', 'llsccaiVscode', 'llsccaiWakeup', 'llsccaiImage', 'llsccaiHttp', FILE_SERVER, 'llsccaiWorkspace'].includes(name)));
        for (const name of ['llsccaiBrowser', 'llsccaiVscode', 'llsccaiWakeup', 'llsccaiImage', 'llsccaiHttp']) if (base.mcpServers?.[name]) {
            mcpServers[name] = { type: 'stdio', command: process.execPath, args: ['-e', `require(${JSON.stringify(require.resolve('./mcp'))}).startEditorBridge()`],
                env: { ELECTRON_RUN_AS_NODE: '1', LLS_EDITOR_BRIDGE: name, LLS_EDITOR_TOOL_URL: `${url}/tools`, ...(name === 'llsccaiImage' ? imageEnv : {}) } };
        }
        if (files && this.hasLeftOwner() && base.mcpServers?.[FILE_SERVER] && filePolicy({...base,permissionMode:settings.permissionMode})) {
            mcpServers[FILE_SERVER]=ownedFileServer({type:'stdio',command:process.execPath,
                args:['-e',`require(${JSON.stringify(require.resolve('./mcp'))}).startEditorBridge()`],
                env:{ELECTRON_RUN_AS_NODE:'1',LLS_EDITOR_BRIDGE:FILE_SERVER,LLS_EDITOR_TOOL_URL:`${url}/tools`,
                    [FILE_CAPABILITY_ENV]:'${'+FILE_CAPABILITY_ENV+'}'}});
        }
        const updateInProgress = !forCliUpdate && (await import('../setup/gate')).isCliUpdateInProgress();
        if (this.closed || sendEpoch !== this.sendEpoch || updateInProgress) { adapter.dispose(); cli.dispose(); return; }
        if (stillCurrent && !stillCurrent()) { await this.stopProcess(); throw new Error('STALE_TARGET'); }
        this.relay.active = true;
        try {
            await cli.start({ ...base, cwd: this.data.cwd, model: settings.normalModel, permissionMode: settings.permissionMode,
                resumeSessionId: this.data.cliSessionId, mcpServers,
                cliArgs: configuredArgs, appendSystemPrompt: [this.manager.getGlobalSystemPrompt(), this.manager.getWorkspaceSystemPrompt()].filter(Boolean).join('\n\n'),
                cliEnv: { ...base.cliEnv, LLS_EDITOR_PRIVATE_RELAY: '1', CLAUDE_CODE_SKIP_AUTH_LOGIN: '1', CLAUDE_CODE_SKIP_MODEL_VALIDATION: '1', ANTHROPIC_MODEL: settings.normalModel, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'editor-session-local', ANTHROPIC_AUTH_TOKEN: 'editor-session-local', ANTHROPIC_CUSTOM_HEADERS: '', ...native.env },
                nativeCompaction: native.policy, nativeCompactionEnv: env }, stillCurrent);
        } catch (error) {
            if (generation === this.generation) { this.relay.abort(); this.httpTools.abort(); }
            throw error;
        }
        if (this.closed || sendEpoch !== this.sendEpoch) { await cli.stop(); return; }
        this.applied = signature; this.appliedImageEnvironment = imageSignature; this.appliedListenerGeneration = listenerGeneration;
        this.post({ type: 'autoCompact/current', enabled: settings.autoCompactEnabled, policy: native.policy });
        this.post({ type: 'cli/status', status: 'running' });
    }
    /** Check model, CLI arguments and native compaction capability without stopping a CLI or changing a checkpoint. */
    private async prepareCliSettings(settings: EditorSettings,files=false) {
        const base = new ChatCliConfigService(this.manager).getConfig(this.data.cwd,files);
        if (this.overrideCliPath) base.cliPath = this.overrideCliPath;
        if (!base.cliPath || !settings.normalModel) throw new QueuePreparationError('请先在主区配置 CLI 和模型', '并行任务未发送：请先配置 CLI，并在当前会话选择可用模型。');
        if (this.data.cliSessionId && this.data.cliConfigDir && this.data.cliConfigDir !== (base.cliEnv.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'))) throw new QueuePreparationError('CLI history directory changed; choose the original configuration before resuming', '并行任务未发送：CLI 历史目录已改变。请恢复原配置后继续，历史未清除。');
        const slash = settings.normalModel.indexOf('/');
        const model = this.manager.getProviderModel(settings.normalModel.slice(0, slash), settings.normalModel.slice(slash + 1));
        if (slash < 1 || !this.manager.isModelEnabled(model)) throw new QueuePreparationError('Saved model is unavailable', '并行任务未发送：当前模型已禁用或不存在。请点输入框下方的「普通」选择可用模型。');
        const providerConfig = this.manager.getProvider(settings.normalModel.slice(0, slash));
        if (!providerConfig || providerConfig.enabled === false) throw new QueuePreparationError('Saved provider unavailable', '并行任务未发送：当前模型的提供商不可用。请点输入框下方的「普通」重新选择模型。');
        const configuredArgs = base.cliArgs;
        if (configuredArgs.some(arg => /^(--resume|--continue|--session-id|--fork-session|--model|--mcp-config|--permission-mode|--dangerously-skip-permissions)(=|$)/.test(arg))) {
            throw new Error('Custom CLI arguments override session identity/model/permissions. Remove conflicting arguments before opening independent editors.');
        }
        const inherited = { ...process.env, ...base.cliEnv };
        const modelId = model?.modelId ?? '';
        const [version, conflicts] = await Promise.all([
            probeCliVersion(base.cliPath, { cwd: this.data.cwd, env: inherited }),
            settings.autoCompactEnabled
                ? probeNativeCompactionConflicts(this.data.cwd, inherited, configuredArgs, resolveContextWindow(modelId, model?.contextLength).contextLimit)
                : []
        ]);
        const native = buildNativeCompactionPolicy(modelId, model?.contextLength, settings.autoCompactEnabled, inherited, conflicts, version);
        const env: Record<string, string> = {};
        for (const key of NATIVE_COMPACTION_ENV_KEYS) if (inherited[key] !== undefined) env[key] = inherited[key]!;
        Object.assign(env, native.env);
        if (settings.autoCompactEnabled && native.policy.status !== 'managed') throw new Error(`Auto compact unavailable: ${native.policy.unsupportedReason ?? native.policy.conflicts.join(',')}`);
        return {base, configuredArgs, native, env};
    }

    /** 停止当前代的进程和 HTTP 请求；只有确认退出后才释放上一轮后台卡片。 */
    private async stopProcess(): Promise<void> {
        this.compacting=false;this.generation++; this.relay.abort(); this.httpTools.abort(); this.clearPermissionWaits();
        this.adapter?.dispose(); this.adapter = undefined;
        const cli = this.cli;
        await cli?.stop();
        if (this.cli === cli) {
            this.cli = undefined;
            // 新一轮可能已先显示空的 pending 气泡，不能把它误标为已中断。
            if (cli && !this.busy && !this.closed) this.interruptTools(true);
        }
        this.background.clear(); // Never carry job ownership into a replacement CLI.
        cli?.dispose(); this.applied = '';
    }
    /** Bind only once; saved request IDs are never replaced and legacy history cannot adopt new raw response IDs. */
    private bindSegmentUsage(segment: ChatSegment, currentOutput = false): void {
        if (!currentOutput && !segment.requestId && !segment.responseMessageId?.startsWith('msg_llsccai_')) return;
        this.relay.usageRegistry.bindSegment(this.data.cliSessionId ?? this.data.conversationId, segment);
    }

    /** Save request statistics on their own output segments so reattachment and reload retain visible usage. */
    private async recordUsage(report: UsageReport): Promise<void> {
        const summary = report.summary; const context = summary?.context;
        if (!summary || !context || context.compactCommandTriggered
            || !this.relay.usageRegistry.ownsSession(this.data.cliSessionId ?? this.data.conversationId, context.sessionId)
            || !this.relay.usageRegistry.recordRequestUsage(summary)) return;
        for (const message of this.data.messages) {
            for (const segment of message.segments) {
                this.bindSegmentUsage(segment);
                if (segment.kind !== 'usage' && segment.requestId === context.requestId) segment.requestUsage = summary;
            }
        }
        notifyTranscriptChange(this, 'usage');
        this.post({ type: 'request/usage', summary });
        this.publishUsageBudget(summary);
        await this.persist();
    }

    /** Publish only the newest request's real context usage; late reports cannot move the meter backwards. */
    private publishUsageBudget(summary?: RequestUsageSummary): void {
        if (!summary) {
            const summaries = this.data.messages.flatMap(message => message.segments.map(segment => segment.requestUsage))
                .filter((value): value is RequestUsageSummary => !!value && !value.context.compactCommandTriggered
                    && this.relay.usageRegistry.ownsSession(this.data.cliSessionId ?? this.data.conversationId, value.context.sessionId)
                    && [value.inputTokens, value.outputTokens, value.cacheReadInputTokens, value.cacheCreationInputTokens].some(tokens => tokens !== undefined));
            summary = summaries.sort((a, b) => compareRequestUsageOrder(b.context, a.context))[0] ?? this.latestUsage;
        }
        if (!summary || [summary.inputTokens, summary.outputTokens, summary.cacheReadInputTokens, summary.cacheCreationInputTokens].every(value => value === undefined)) return;
        if (this.latestUsage && compareRequestUsageOrder(summary.context, this.latestUsage.context) < 0) summary = this.latestUsage;
        this.latestUsage = summary;
        const context = summary.context;
        const limit = this.manager.getProviderModel(context.providerId, context.modelId)?.contextLength ?? 200000;
        const used = (summary.inputTokens ?? 0) + (summary.outputTokens ?? 0) + (summary.cacheReadInputTokens ?? 0) + (summary.cacheCreationInputTokens ?? 0);
        this.post({ type: 'tokenBudget/usage', sessionId: this.data.cliSessionId ?? this.data.conversationId,
            used, limit, threshold: Math.floor(limit * .9), source: 'api' });
    }

    /** Rehydrate a bounded history window and refresh the public guide subscription for the current page. */
    public async ready(replace = false, view:string = this.presentations.keys().next().value??this.panelInstanceId): Promise<void> {
        const epoch=++this.pageEpoch, history=this.data.messages;
        const rows = replace || !this.viewReady ? this.historyWindow.latest(history) : this.historyWindow.current(history);
        const messages = hasStoredRows(rows) ? await this.store.page(rows) : rows;
        if(this.closed || this.pageEpoch!==epoch || history!==this.data.messages)return;
        this.viewReady = true;
        this.releaseOfficeGuide?.();
        this.releaseOfficeGuide = watchOfficeGuide(message => this.post(message));
        this.post({ type: 'i18n/update', language: this.manager.getResolvedUiLanguage() });
        this.post({ type: 'session/init', messages, cliPath: new ChatCliConfigService(this.manager).getConfig(this.data.cwd).cliPath, ...(replace ? { replace: true } : {}) });
        this.postHistoryState();
        this.post({ type: 'session/title', title: this.data.title, sessionId: this.data.conversationId });
        const recipients=replace?[...this.presentations.keys()]:[view];
        for(const id of recipients){
            this.toView(id,{type:'editorSession/mode',conversationId:this.data.conversationId,cwd:this.data.cwd,
                viewGeneration:this.viewEpochs.get(id),draft:this.drafts.get(id)??(id===this.panelInstanceId?this.data.draft:undefined)??{text:'',attachments:[]}});
        }
        if(!replace && getExtensionContext()?.storageUri) await this.taskQueue.receive({type:'queue/read'},view,()=>this.presentations.has(view));
        const recovery = this.recovery.getSnapshot();
        if (recovery) { const { originalPrompt: _prompt, lastFailure: _failure, ...state } = recovery; this.post({ type: 'request/recovery', state }); }
        await this.pushSettings(); this.publishUsageBudget(); this.post({ type: 'chat/running', running: this.busy });
        this.post({ type: 'taskFlow/status', snapshot: this.service.getSnapshot() });
        for (const [id, pending] of this.permissions) if (this.questionIsCurrent(id, pending.viewId)) {
            this.post({type:'askUser/request',requestId:pending.viewId,route:'normal',questions:parseAskUserQuestions(pending.input)});
        }
    }
    /** Publish only the current eligible models to the owning picker, without persisting settings or touching its CLI. */
    private pushModelChoices(): void {
        const models = this.manager.listProviders().flatMap(provider => provider.models
            .filter(model => isSelectableModel(provider, model))
            .map(model => ({ providerId: provider.id, providerName: provider.name, modelId: model.modelId, displayName: model.displayName || model.modelId })));
        const s = this.data.settings;
        /** Selection is per lane; identical model IDs at different providers are distinct. */
        const optionsFor = (key: string) => models.map(model => ({...model, selected: `${model.providerId}/${model.modelId}` === key}));
        const split = (value: string) => { const index = value.indexOf('/'); return index > 0 ? { providerId: value.slice(0, index), modelId: value.slice(index + 1) } : null; };
        this.post({ type: 'models/snapshot', normalModels: optionsFor(s.normalModel), taskFlowModels: optionsFor(s.taskFlowModel), compactionModels: optionsFor(s.compactionModel),
            currentNormal: split(s.normalModel), currentTaskFlow: { enabled: !!s.taskFlowModel, modelId: s.taskFlowModel }, currentCompaction: { enabled: !!s.compactionModel, modelId: s.compactionModel } });
    }
    /** Restore this conversation's selectable models and non-model controls on ready or explicit save. */
    private async pushSettings(): Promise<void> {
        this.pushModelChoices();
        const s = this.data.settings;
        this.post({ type: 'permissionMode/current', mode: s.permissionMode });
        this.post({ type: 'reasoningEffort/current', effort: s.reasoningEffort }); this.post({ type: 'cacheTtl/current', ttl: s.cacheTtl });
        this.post({ type: 'subagents/current', enabled: s.subagentsEnabled });
        this.post({ type: 'autoCompact/current', enabled: s.autoCompactEnabled, pending: this.busy && this.applied !== cliSettingsKey(this.currentSettings()) });
        this.post({ type: 'codePreview/current', enabled: s.codePreviewEnabled });
        this.post({ type: 'browser/autoApproveState', supported: false, enabled: false });
    }
    /**
     * Append the user's message to the left Webview before waiting for CLI startup.
     * @param text User prompt or an internal continuation.
     * @param attachments Optional local attachments used to build the CLI prompt and display segments.
     * @param continuation Whether this is an internal task-flow continuation.
     * @param imageResult Optional completed image task delivered to this conversation.
     * @returns Completion after the message is displayed and sent to the owned CLI.
     */
    public async send(text: string, attachments?: import('../chat/protocol').ChatComposerAttachment[], continuation = false, imageResult?: { scope: ImageScope; task: ImageTask }, observe?: CliWriteObserver): Promise<void> {
        await this.submitOwned(text, attachments, continuation, imageResult, undefined, undefined, observe);
    }
    /** Admit one send, fence all asynchronous stages by cancellation and restore unsent UI state on failure. */
    private async submitOwned(text: string, attachments?: import('../chat/protocol').ChatComposerAttachment[], continuation = false, imageResult?: { scope: ImageScope; task: ImageTask }, remoteCommandId?: string, stillAuthorized?: () => boolean, observe?: CliWriteObserver, grant?:Dispatch, resend?:ManagedResend,fileInput?:FileInput): Promise<void> {
        if(this.taskQueue?.execution && this.taskQueue.execution!==grant && (!continuation||imageResult))throw Error('Conversation queue owns this send');
        if (this.sendInProgress || this.cancelling || this.busy || this.closed || this.restarting) throw new Error('Conversation send already in progress');
        const epoch = this.sendEpoch, draftRevision = this.draftRevision;
        const previousAssistant = this.assistant;
        this.sendAttempted = false;
        if (!grant && !resend && !continuation && !imageResult && !remoteCommandId) this.data.draft = { text: '', attachments: [] };
        this.sendInProgress = true; notifyRemoteChange();
        try {
            if (this.initialization) await this.initialization;
            else if (this.initializationRequested && !this.initialized) await this.start();
            if (this.closed || epoch !== this.sendEpoch) return;
            if (!grant && !resend && this.viewReady && this.historyWindow.state(this.data.messages).latest) {
                await this.showHistoryPage(true);
                if (this.closed || epoch !== this.sendEpoch) return;
            }
            await this.sendOwned(text, attachments, continuation, imageResult, remoteCommandId, epoch, stillAuthorized, observe,grant,resend,fileInput);
        }
        catch (error) {
            if (epoch !== this.sendEpoch || this.closed) return;
            this.recovery.cancelRecovery('send failed'); this.notificationRuns.unknown();
            if (this.sendAttempted) await this.stopProcess();
            this.busy = false; this.turnFailed = true; this.data.lastRunState = 'interrupted';
            if (this.assistant && this.assistant !== previousAssistant) {
                this.assistant.pending = false;
                notifyTranscriptChange(this, 'final');
                this.post({ type: 'message/patch', id: this.assistant.id, segments: [], pending: false });
            }
            this.post({ type: 'chat/running', running: false });
            if (this.sendAttempted) await this.persist().catch(() => {});
            if (!grant && !resend && !continuation && !imageResult && !remoteCommandId && !this.sendAttempted && this.draftRevision === draftRevision) {
                this.updateDraft(text, attachments);
                this.post({ type: 'editorSession/mode', conversationId: this.data.conversationId, cwd: this.data.cwd, draft: this.data.draft });
            }
            throw error;
        }
        finally { this.sendInProgress = false; notifyRemoteChange(); this.taskQueue?.wake(); }
    }
    /** Submit a command only to this owned conversation; result identity remains explicit through continuations. */
    public async sendRemote(text: string, commandId: string, stillAuthorized?: () => boolean, images?: import('../chat/protocol').ChatComposerAttachment[],fileInput?:FileInput): Promise<void> {
        if (stillAuthorized && !stillAuthorized()) throw new Error('STALE_TARGET');
        if (this.taskQueue?.hasPending() || this.taskQueue?.execution || this.remoteCommand || this.busy || this.sendInProgress || this.cancelling) throw new Error('UNRESOLVED_TASK');
        this.remoteCommand = commandId; this.legacyTurn = new LegacyTurn();
        try { await this.submitOwned(text, images, false, undefined, commandId, stillAuthorized,undefined,undefined,undefined,fileInput); }
        catch (error) { this.legacyTurn?.finish('unknown'); this.remoteOutcome ??= { commandId, status: 'unknown', text: '' }; throw error; }
    }
    /** Persist the matched tool position only. This never enqueues a prompt or clears a draft. */
    public async persistFileAnchor(call:string,current:()=>boolean):Promise<boolean> {
        const history=this.data.messages;
        await this.events;
        const live=()=>current() && !this.closed && history===this.data.messages && !!this.data.cliSessionId;
        if (!live() || !this.assistant || !hasFileCall([this.assistant],call)) return false;
        await this.persist();
        return live();
    }
    public fileGeneration():string {return this.data.queueGeneration ?? this.data.remoteTargetEpoch ?? 'initial';}
    public remoteTarget(): string { return this.data.conversationId + ':' + (this.data.remoteTargetEpoch ?? 'initial'); }
    /** Confirm model and process capabilities without starting an unrelated or hidden CLI turn. */
    public remoteReady(): boolean {
        const [providerId, ...parts] = this.data.settings.normalModel.split('/');
        return !this.closed && !this.restarting && !this.cancelling && (!!this.cli?.isRunning() || this.stoppedRemoteTarget === this.remoteTarget()) && !!parts.length
            && this.manager.getProvider(providerId)?.enabled !== false && this.manager.isModelEnabled(this.manager.getProviderModel(providerId, parts.join('/')));
    }
    /** Expose the existing private dispatcher without depending on whether its view is open. */
    public remoteQueueReady(): boolean { return !this.closed && !!getExtensionContext()?.storageUri; }
    /** Do not let old direct sends pass a paused or editing task. */
    public remoteQueuePending(): boolean { return this.taskQueue?.hasPending() ?? false; }
    /** Report only the committed revision, not any text or attachment metadata. */
    public remoteQueueVersion(): number | undefined { return this.taskQueue?.version; }
    /** The private service follows this conversation even when another panel takes focus. */
    public remoteTaskFlow() { return this.closed ? undefined : this.service.taskProgress(); }
    /** Expose only this runtime’s durable queue to the current connected owner. */
    public boundQueue(){return this.taskQueue.boundQueue();}
    /** Read only the normal chat lane; model IDs may themselves contain slashes. */
    public remoteChatModel(): import('../types').CurrentModelSelection | null {
        const value = this.data.settings.normalModel, slash = value.indexOf('/');
        return slash > 0 ? {providerId:value.slice(0,slash),modelId:value.slice(slash+1)} : null;
    }
    /** Save on the settings lane owned by receiveRemoteQueue. The next send reconciles the CLI signature. */
    public async saveRemoteChatModel(model:import('../types').CurrentModelSelection, check:()=>void):Promise<void> {
        if (!this.queueReady(false) || this.background.size || this.remoteCommand ||
            (this.service.hasActiveWorkflow() && !this.service.isWorkflowCompleted())) throw Error('BUSY');
        const previous = this.data.settings;
        check();
        const next = {...previous,normalModel:`${model.providerId}/${model.modelId}`};
        this.data.settings = next;
        try { await this.persist(); }
        catch (error) { if (this.data.settings===next) this.data.settings=previous; throw error; }
        this.relay.updateRequestSettings(next);
        this.pushModelChoices();
    }
    /** Apply a model change on the same settings lane as desktop edits, before entering the queue writer. */
    public receiveRemoteQueue(intent: RemoteQueueInput, context: RemoteQueueContext) {
        const receive=()=>this.taskQueue.receiveRemote(intent,context,current => this.stopRemote(current),() => this.remoteRunID());
        if (intent.op!=='setModel') return receive();
        const work=this.settingsQueue.then(receive);
        this.settingsQueue=work.then(()=>{},()=>{});
        return work;
    }
    /** Report only this conversation's sends, continuations and scheduled work for remote status. */
    public remoteTurnBusy(): boolean {
        return !this.closed && (this.busy || this.remotePreparing() || !!this.initialization || this.wakeupQueue.length > 0 || !!this.continuationTimer || this.recovery.hasPendingRecovery());
    }
    public remoteBusy(): boolean { return this.remoteTurnBusy() || (!this.closed && this.isBusy()); }
    /** Mirror this independent chat's own composer state; sibling runtimes are not consulted. */
    public remoteRunID(): string { return this.closed || !this.busy ? '' : this.composerRunId }
    /** Report send preparation and process transitions before an actual generation token exists. */
    public remotePreparing(): boolean { return this.sendInProgress || !!this.cancelling || !!this.starting || this.restarting; }
    /** Restart this idle independent CLI, preserving the session and leaving sibling processes untouched. */
    public async restartRemote(stillCurrent: () => boolean): Promise<void> {
        if (!stillCurrent() || this.remoteBusy() || this.remoteWaitingApproval() || this.relay.inFlight ||
            (await import('../setup/gate')).isCliUpdateInProgress() || !stillCurrent() || this.remoteBusy()) throw new Error('BUSY');
        this.restarting = true;
        try {
            await this.startCli(false, stillCurrent);
            if (!this.cli?.isRunning()) throw new Error('TARGET_UNAVAILABLE');
            this.stoppedRemoteTarget = '';
        } finally { this.restarting = false; notifyRemoteChange(); }
    }
    /** Return input from this conversation's active composer turn only. */
    public remoteComposerInput(): string { return this.remoteRunID() ? this.composerInput : ''; }
    /** A recovery/continuation can retain its dispatch after the composer goes idle. Never adopt a different CLI. */
    private forceTarget(grant:Dispatch):string|undefined {
        const owner=this.recoveryIdentity;
        if (this.queueTurn!==grant || this.taskQueue.execution!==grant || !owner || !this.adapter || !this.cli?.isRunning()
            || this.closed || this.busy || this.remotePreparing() || this.settlingQueue || this.initialization || this.remoteCommand
            || this.adapter.inNotificationTurn || this.background.size || this.relay.inFlight || this.relay.hasNotificationRequests
            || this.wakeupQueue.length || this.remoteWaitingApproval() || isCliUpdateInProgress()) return;
        return JSON.stringify([this.generation,owner.turnId,owner.generation,owner.cycle]);
    }
    /** Reuse the local stop flow after checking the exact run and binding. */
    public async stopRemote(stillCurrent: () => boolean): Promise<void> {
        if (!stillCurrent()) throw new Error('STALE_TARGET');
        await this.cancel(true);
    }
    /** Return only completed local logical runs, never intermediary automatic turns. */
    public runCompletions() { return this.notificationRuns.pending(); }
    /** Clear a run after durable host-journal persistence. */
    public acknowledgeRun(id:string):void { this.notificationRuns.acknowledge(id); }
    /** Expose only a safe wait flag; remote clients cannot approve or inspect tool parameters. */
    public remoteWaitingApproval(): boolean { return this.permissionWaiters.size > 0 || this.permissions.size > 0; }
    /** Expose only this live parallel conversation's actual AskUserQuestion requests. */
    public remoteQuestions() { return remoteQuestions(this); }
    /** Distinguish bounded question snapshots from complete absence when cancelling queued mail. */
    public questionsComplete(): boolean { return questionsComplete(this); }
    /** Use the same atomic pending request for local and remote answers. */
    public answerRemoteQuestion(id: string, selections: unknown, notes?: unknown): Promise<void> { return answerQuestion(this,id,selections,notes); }
    /** Retire local question callbacks and their recovery blockers with the process they belonged to. */
    private clearPermissionWaits(): void {
        this.permissionWaiters.clear();
        const old = [...this.permissions.values()];
        this.permissions.clear();
        clearQuestions(this);
        for (const item of old) item.unblock?.();
    }

    /** Only the adapter generation and conversation which created this presentation may consume it. */
    private questionIsCurrent(id: string, viewId: string): boolean {
        const pending = this.permissions.get(id);
        return !!pending && pending.viewId === viewId && pending.adapter === this.adapter && pending.generation === this.generation && !this.closed && pending.target === this.remoteTarget();
    }

    /** Resolve a presentation ID to its original CLI request once. A stale local answer is never sent to a new process. */
    private async answerQuestionLocally(viewId: string, answers: Record<string,string>, notes?: string, confirmed = false): Promise<void> {
        const entry = [...this.permissions].find(([,pending])=>pending.viewId === viewId);
        if (!entry || !this.questionIsCurrent(entry[0],viewId)) { if (confirmed) throw new Error('QUESTION_EXPIRED'); return; }
        const [id, pending] = entry;
        this.permissions.delete(id); removeQuestion(this,id); pending.unblock?.(); notifyRemoteChange();
        const response = {behavior:'allow' as const,updatedInput:questionUpdatedInput(pending.input,answers,notes)};
        await pending.adapter.respondToToolPermissionConfirmed(id,response);
        await this.finishTurn();
    }
    /** Expose only current-turn names while this exact parallel runtime is active. */
    public remoteToolNames(): string[] { return recentToolNames(this.data.messages, !this.closed && this.busy); }
    /** Return the command that still owns this runtime's result slot. */
    public previousRemoteCommand(): string | undefined { return this.remoteCommand; }
    /** Release only the saved/superseded command; ignore late acknowledgements for a previous turn. */
    public acknowledgeRemote(commandId: string, superseded = false): void {
        if (this.remoteCommand === commandId && (superseded || this.remoteOutcome?.commandId === commandId)) { this.legacyTurn?.finish('unknown'); this.legacyTurn=undefined; this.remoteOutcome = undefined; this.remoteCommand = undefined; this.taskQueue?.wake(); }
    }
    /** Send only the admitted epoch; storage/CLI waits never let a cancelled operation reach stdin. */
    private async sendOwned(text: string, attachments?: import('../chat/protocol').ChatComposerAttachment[], continuation = false, imageResult?: { scope: ImageScope; task: ImageTask }, remoteCommandId?: string, epoch = this.sendEpoch, stillAuthorized?: () => boolean, observe?: CliWriteObserver, grant?:Dispatch, resend?:ManagedResend,fileInput?:FileInput): Promise<void> {
        /** Check both cancellation and the exact remote grant after preparation and before writing to stdin. */
        const current = () => { if (stillAuthorized && !stillAuthorized()) throw new Error('STALE_TARGET'); return !this.closed && epoch === this.sendEpoch; };
        if ((await import('../setup/gate')).isCliUpdateInProgress()) throw new Error('CLI update in progress; send again after restart');
        if (!current()) return;
        if (this.restarting) throw new Error('CLI restart in progress');
        if (this.closed || this.busy) throw new Error('会话忙碌或已关闭');
        if (!text.trim() && !attachments?.length) return;
        const managed=!!grant?.attachments?.length || !!resend || (!!remoteCommandId && !!attachments?.length);
        const prompt = buildPromptWithAttachments(text, attachments, managed); if (!continuation) this.flowPaused = false;
        const displaySegments = imageResult ? undefined : await buildUserDisplaySegments(managed ? text : prompt, attachments, managed);
        if (resend) {
            await this.ensureCli();
            await resend.verify();
        }
        if (!current()) return;
        // The queue already displays the accepted text; don't change the history view or add a turn until preparation succeeds.
        if (grant) {
            await this.ensureCli();
            if (!current()) return;
            if (this.viewReady && this.historyWindow.state(this.data.messages).latest) {
                await this.showHistoryPage(true);
                if (!current()) return;
            }
        }
        if (imageResult) {
            await this.ensureCli(); if (!current()) return;
            const imageScope = await this.imageTaskScope();
            if (!current() || imageScope.id !== imageResult.scope.id || imageScope.cwd !== imageResult.scope.cwd || this.imageDeliveryBusy(true) || !this.imageReceipts) throw new Error('IMAGE_RESULT_DEFERRED');
            if (!await this.imageReceipts.claim(imageResult.scope, imageResult.task)) throw new Error('IMAGE_RESULT_ALREADY_DELIVERED');
            if (!current()) return;
            const latest = await this.imageTaskScope();
            if (!current() || latest.id !== imageResult.scope.id || latest.cwd !== imageResult.scope.cwd || this.imageDeliveryBusy(true)) throw new Error('IMAGE_RESULT_DELIVERY_CHANGED');
        }
        const userId = resend?.id ?? (grant?.attachments?.length ? attachmentRowId(grant) : randomUUID());
        const binding = resend?.binding ?? (grant?.attachments && canBindAttachments(grant.attachments)
            ? bindAttachments(grant,userId) : undefined);
        const user: ChatMessage = imageResult ? imageResultMessage(imageResult.task, this.manager.getResolvedUiLanguage(), this.data.cwd)
            : { id:userId, role: 'user', text: managed ? text : prompt, segments: displaySegments!, createdAt: Date.now(),
                ...(managed ? {privateAttachmentPrompt:true as const,attachmentBinding:binding} : {}), ...(remoteCommandId ? { remoteCommandId } : {}) };
        const existing = imageResult ? this.data.messages.findIndex(message => message.id === user.id) : -1;
        if (existing >= 0) this.data.messages.splice(existing, 1);
        this.data.messages.push(user); this.post({ type: 'message/append', message: user });
        notifyTranscriptChange(this, 'content');
        const activeRemoteCommand = remoteCommandId ?? ((continuation || imageResult) && !this.remoteOutcome ? this.remoteCommand : undefined);
        this.assistant = { id: randomUUID(), role: 'assistant', segments: [], createdAt: Date.now(), pending: true, ...(activeRemoteCommand ? { remoteCommandId: activeRemoteCommand } : {}) };
        this.data.messages.push(this.assistant); this.post({ type: 'message/append', message: this.assistant });
        if (!imageResult && !grant && !resend) {
            await this.ensureCli();
            if (!current()) return;
        }
        this.requestIdentities.clear();
        this.recoveryIdentity = this.recovery.beginTurn({ turnId: randomUUID(), sessionId: this.data.cliSessionId ?? '', cliInstanceId: String(this.generation), route: 'normal', originalPrompt: prompt, deliveryState: 'unknown' },
            (grant ?? (continuation ? this.taskQueue?.execution : undefined))?.executionId);
        if (!grant && !continuation && !imageResult && !remoteCommandId) this.notificationRuns.begin(this.remoteTarget());
        this.busy = true; this.turnFinished = false; this.turnFailed = false; this.relay.active = true;
        const requestGeneration = this.generation, requestSessionId = this.data.cliSessionId;
        this.data.lastRunState = 'running'; await this.persist();
        if (!current() || requestGeneration !== this.generation || (imageResult && requestSessionId !== this.data.cliSessionId)) return;
        this.composerInput = continuation || imageResult ? '' : text;
        this.relay.compactionFailures.reset(this.data.cliSessionId ?? '');
        // Do not expose a stoppable generation before its queue writer owns the actual stdin attempt.
        const write=()=>{
            if(!current()||requestGeneration!==this.generation||!this.adapter)throw Error('CLI target changed');
            if (!continuation && !imageResult) this.continuation.resetMissingToolCounter('新任务输入');
            this.sendAttempted=true;this.queueTurn=grant??(continuation?this.taskQueue?.execution:undefined);this.queueEvidence=undefined;
            const turn = this.replyTurn = Symbol('editor CLI turn');
            if (this.queueTurn && this.assistant) this.taskQueue.trackAssistant(this.queueTurn, this.assistant,turn);
            this.post({ type: 'chat/running', running: true });
            if (this.cli) bindImageSources(this.cli, attachments);
            const context=this.data.queueGeneration,session=this.data.cliSessionId;
            this.cli?.fileChannel?.begin(!resend && !continuation && !imageResult && fileInput?.runtime===this
                && fileInput.text===text ? fileInput : undefined,remoteCommandId ?? userId,()=>
                current() && this.busy && this.replyTurn===turn && requestGeneration===this.generation && !this.cancelling
                && this.hasLeftOwner() && this.data.queueGeneration===context && (!session || session===this.data.cliSessionId)
                && (!grant || (this.taskQueue.execution===grant && this.queueTurn===grant)),grant);
            return this.adapter.sendUserMessage(prompt,observe,turn);
        };
        if (resend) await resend.verify();
        if(grant)await this.taskQueue.write(grant,write);else await write();
    }
    /**
     * Merge CLI events and publish tool results to their original message, rejecting stale process generations.
     * Native compaction requires an explicit result and never invents summary text or token measurements.
     * Silent notifications cannot reopen completed messages; background patches preserve omitted state.
     * Browser MCP skips only this extension's duplicate confirmation; native VS Code checks and question dialogs remain.
     * @param event Parsed event emitted by this conversation's current CLI process.
     */
    private async onEvent(event: ParsedCliEvent): Promise<void> {
        const turn = parsedTurn(event);
        if (event.type === 'segments' || event.type === 'done') {
            if (turn && turn !== this.replyTurn) return;
            const sid = event.turnResult?.sessionId;
            if ((this.queueTurn || this.remoteCommand || turn) && sid && this.data.cliSessionId && sid !== this.data.cliSessionId) return;
            if (event.turnFinished && turn && !this.busy && this.turnFinished) {
                if (this.queueEvidence === 'unknown' && event.turnResult?.reply?.turn === turn) {
                    const generation=this.generation;
                    await this.taskQueue.lateResult(event.turnResult,event.type==='segments'?event.segments:[],
                        owner=>!this.closed && !this.cancelling && generation===this.generation && this.replyTurn===turn
                            && this.assistant===owner && this.data.messages.includes(owner));
                }
                return;
            }
            if (event.turnFinished && (this.queueTurn || this.remoteCommand) && this.turnFinished && this.queueEvidence !== 'unknown') return;
            if (turn && this.queueTurn && this.busy && !this.turnFinished && !this.cancelling) {
                const at = modelResponseAt(event);
                if (at) this.taskQueue.modelResponse(this.queueTurn,at);
            }
        }
        if (event.type === 'session/init') {
            const previousSessionId = this.data.cliSessionId;
            if (getImageService()) await imageScope(this.data.cwd, this.data.conversationId, event.sessionId, this.data.title).catch(() => {});
            if (!this.data.cliSessionId) this.relay.usageRegistry.bindInitialSession(this.data.conversationId, event.sessionId);
            if (previousSessionId && previousSessionId !== event.sessionId) { this.background.clear();
                this.rememberQueueGeneration();this.data.queueGeneration=this.data.historyQueueGenerations?.[event.sessionId]??randomUUID();this.queueTurn=undefined;
                if(getExtensionContext()?.storageUri)await this.taskQueue.receive({type:'queue/read'},this.panelInstanceId,()=>!this.closed);
            }
            this.data.cliSessionId = event.sessionId; this.relay.sessionId = event.sessionId;
            if (this.recoveryIdentity) {
                const old = this.recoveryIdentity;
                const bound = this.recovery.bindSession(old, event.sessionId);
                if (bound) {
                    this.recoveryIdentity = bound;
                    for (const [id, owner] of this.requestIdentities) if (owner === old) this.requestIdentities.set(id, bound);
                }
            }
            if (previousSessionId !== event.sessionId) {
                notifyRemoteChange();
                await this.persist();
            }
        }
        if (event.type === 'segments' && event.segments.length > 0 && this.assistant) {
            const currentSegments: ChatSegment[] = [];
            for (const segment of event.segments) {
                this.bindSegmentUsage(segment, true);
                if (segment.tool) {
                    const filePath = extractFilePathFromToolInput(segment.tool.name, segment.tool.input);
                    if (filePath && !this.closed) void this.opener.observeToolUse({ toolName: segment.tool.name, filePath });
                }
                const index = segment.id ? this.assistant.segments.findIndex(item => item.id === segment.id && item.requestId === segment.requestId) : -1;
                if (index < 0 && segment.kind === 'tool' && segment.id) {
                    const owner = this.data.messages.find(message => message.role === 'assistant' && message.id !== this.assistant!.id && message.segments.some(item => item.id === segment.id && item.requestId === segment.requestId));
                    if (owner) {
                        const ownedIndex = owner.segments.findIndex(item => item.id === segment.id && item.requestId === segment.requestId);
                        rememberAssistantSource(owner, segment, ownedIndex);
                        owner.segments[ownedIndex] = segment;
                        this.post({ type: 'message/patch', id: owner.id, segments: [segment], pending: owner.pending === true, append: true });
                        continue;
                    }
                }
                rememberAssistantSource(this.assistant, segment, index >= 0 ? index : this.assistant.segments.length);
                if (index >= 0) this.assistant.segments[index] = segment; else this.assistant.segments.push(segment);
                currentSegments.push(segment);
            }
            if (currentSegments.length) this.post({ type: 'message/patch', id: this.assistant.id, segments: currentSegments, pending: this.busy && this.assistant.pending === true, append: true });
            if (event.segments.some(s => s.kind === 'tool')) notifyTranscriptChange(this, 'tool');
            else if (currentSegments.some(s => s.kind === 'markdown' && !s.thinking)) notifyTranscriptChange(this, 'content');
        }
        if (event.type === 'backgroundTasks/snapshot' || event.type === 'backgroundTasks/update') this.updateBackgroundTasks(event);
        if (event.type === 'compact/status') {
            this.compacting=event.status==='compacting';
            const sessionId = this.data.cliSessionId ?? '';
            if (event.status === 'compacting') this.post({ type: 'compaction/started', sessionId, beforeTokens: 0 });
            else if (event.compactError || (event.compactResult && event.compactResult !== 'success')) this.post({ type: 'compaction/failed', sessionId, error: event.compactError || event.compactResult || 'Compaction failed' });
            // Like the main sidebar, native completion only clears the busy state; no summary or post-compact usage is available.
            else if (event.compactResult === 'success') this.post({ type: 'compaction/finished', oldSessionId: sessionId, newSessionId: sessionId, beforeTokens: 0, afterTokens: 0, summary: '' });
        }
        if (event.type === 'api/retry' && this.recoveryIdentity) this.recovery.onCliApiRetry(this.recoveryIdentity, { status: event.errorStatus, code: event.errorCode });
        if (event.type === 'error') { this.turnFailed = true; this.post({ type: 'message/error', error: event.message }); }
        if (event.type === 'tool/permissionRequest') {
            const waiter = Symbol(), owner = this.recoveryIdentity;
            this.permissionWaiters.add(waiter); notifyRemoteChange();
            const reason = `permission:${event.requestId}`;
            if (owner) this.recovery.setBlocked(owner, reason, true);
            try {
                if (event.toolName === 'AskUserQuestion') {
                    const questions = parseAskUserQuestions(event.input), adapter = this.adapter, id = event.requestId;
                    if (!adapter) return;
                    if (!questions.length) { adapter.respondToToolPermission(id,{behavior:'deny',message:'Invalid question; no answer was submitted.'}); return; }
                    const existing = this.permissions.get(id);
                    if (existing && this.questionIsCurrent(id,existing.viewId)) return;
                    const viewId = randomUUID();
                    const unblock = owner ? () => this.recovery.setBlocked(owner, reason, false) : undefined;
                    this.permissions.set(id,{input:event.input,viewId,adapter,generation:this.generation,target:this.remoteTarget(),unblock});
                    const current = () => this.questionIsCurrent(id,viewId);
                    registerQuestion(this,id,event.input,current,(answers,notes)=>this.answerQuestionLocally(viewId,answers,notes,true),
                        ()=>this.post({type:'askUser/closed',requestId:viewId}));
                    notifyRemoteChange();
                    const delivered = (await Promise.all([...this.presentations.values()].map(host=>Promise.resolve(host.webview.postMessage({type:'from-extension',message:{type:'askUser/request',requestId:viewId,route:'normal',questions}})).catch(()=>false)))).some(Boolean);
                    if (!delivered && current()) {
                        const decline = '拒绝本次提问';
                        void Promise.resolve(vscode.window.showInformationMessage?.('并行聊天有一条待回答的问题。可重新打开原会话，或在已绑定的远程工作区回答。',decline)).then(choice=>{
                            if (choice !== decline || !current()) return;
                            this.permissions.delete(id); removeQuestion(this,id); unblock?.(); notifyRemoteChange();
                            adapter.respondToToolPermission(id,{behavior:'deny',message:'用户拒绝本次提问。'});
                            this.queueEvent(() => this.finishTurn());
                        }).catch(()=>{});
                    }
                } else if (event.toolName===FILE_TOOL) {
                    const adapter=this.adapter;
                    const decision=await filePermission(this.relay.fileChannel?.(),event);
                    if (!this.closed && adapter===this.adapter) await adapter?.respondToToolPermission(event.requestId,decision);
                } else if (isBuiltinBrowserPermissionTool(event.toolName) || JSON.parse(this.applied || '{}').permissionMode === 'bypassPermissions') this.adapter?.respondToToolPermission(event.requestId, { behavior: 'allow', updatedInput: event.input });
                else {
                    const generation = this.generation;
                    const allow = await vscode.window.showWarningMessage(`${this.data.title}: ${event.toolName}\n${(JSON.stringify(event.input) ?? '（无参数）').slice(0, 2000)}`, { modal: true }, 'Allow once').then(choice => choice, () => undefined);
                    if (!this.closed && generation === this.generation) this.adapter?.respondToToolPermission(event.requestId, allow ? { behavior: 'allow', updatedInput: event.input } : { behavior: 'deny', message: 'Not approved' });
                }
            } finally {
                this.permissionWaiters.delete(waiter);
                if (owner && !this.permissions.has(event.requestId)) this.recovery.setBlocked(owner, reason, false);
                notifyRemoteChange();
            }
        }
        if ((event.type === 'done' || event.type === 'segments') && event.turnFinished) {
            // Some failed compactions end with the CLI result but no compact/status end frame.
            if (this.compacting) {
                this.compacting=false;
                this.post({type:'compaction/failed',sessionId:this.data.cliSessionId ?? '',error:'CLI turn ended without a compaction result.'});
            }
            const status=cliOutcome(event.turnResult);
            this.turnFinished=true;this.turnFailed ||= status==='failed';
            this.queueEvidence=this.turnFailed?'failed':status;
            if (this.queueTurn && this.replyTurn && this.assistant && this.data.messages.includes(this.assistant)) {
                this.taskQueue.observeReply(this.queueTurn,this.assistant,this.replyTurn,this.queueEvidence,event.turnResult?.reply);
            }
        }
        await this.finishTurn();
    }
    /**
     * Merge background activity without treating metadata-only patches as new running tasks.
     * @param event Authoritative active-task snapshot or partial update from this CLI session.
     */
    private updateBackgroundTasks(event: Extract<ParsedCliEvent, { type: 'backgroundTasks/snapshot' | 'backgroundTasks/update' }>): void {
        if (event.sessionId && this.data.cliSessionId && event.sessionId !== this.data.cliSessionId) return;
        if (event.type === 'backgroundTasks/snapshot') {
            this.background.clear();
            for (const task of event.tasks) this.background.add(task.taskId);
            return;
        }
        const { status, end_time: endTime } = event.patch;
        if (['completed', 'failed', 'cancelled', 'canceled', 'killed'].includes(status ?? '')
            || (typeof endTime === 'number' && Number.isFinite(endTime))) {
            this.background.delete(event.taskId);
        } else if (['running', 'pending', 'queued'].includes(status ?? '')) {
            this.background.add(event.taskId);
        }
    }
    /**
     * Complete the visible turn without revoking the still-running CLI's private relay capability.
     * A foreground result releases stdin even if a command timed out into the background.
     * Late CLI side requests remain authorized until cancellation, restart, process exit or host shutdown.
     * @returns Completion after owned work settles and the finished state is persisted.
     */
    private async finishTurn(): Promise<void> {
        if (!this.busy || !this.turnFinished || this.relay.inFlight || this.remoteWaitingApproval()) {this.taskQueue?.wake();return;}
        // Only the foreground result, approvals and its own HTTP drain govern settlement.
        // Only settle a paused workflow after the owning CLI result. The physical turn can
        // succeed while the logical task failed to advance; never release its successors.
        const cliFailed = this.turnFailed;
        if (!this.flowPaused && !cliFailed && this.continuation.pausedForNoProgress && this.service.hasActiveWorkflow()) {
            this.flowPaused = true;
            this.turnFailed = true;
            if (this.queueEvidence === 'succeeded') this.queueEvidence = 'failed';
            this.post({ type: 'toast', level: 'warn', text: this.service.getTexts().missingToolCircuitBreaker });
        }
        const completed=this.queueTurn, evidence=this.queueEvidence;
        this.settlingQueue=true;
        try {
        this.busy = false; this.data.lastRunState = this.turnFailed ? 'interrupted' : 'idle';
        if (this.assistant) { this.assistant.pending = false; this.post({ type: 'message/patch', id: this.assistant.id, segments: [], pending: false }); }
        notifyTranscriptChange(this, 'final');
        this.post({ type: 'chat/running', running: false });
        try { await this.persist(); }
        catch (error) {
            // The composer has already cleared its run ID. A failed history write must not strand
            // the logical execution or release its successors. Only the original CLI result is evidence.
            if (completed && this.queueTurn === completed && !this.cancelling && this.taskQueue.execution === completed) {
                const needsReview = !this.flowPaused && this.service.hasActiveWorkflow() && !this.service.isWorkflowCompleted();
                this.flowPaused = true;
                this.continuation.cancel('history_save_failed');
                this.recovery.cancelRecovery('history_save_failed');
                this.notificationRuns.unknown();
                await this.taskQueue.finish(completed, needsReview ? 'unknown' : evidence ?? 'unknown', true);
                if (this.queueTurn === completed) this.queueTurn = undefined;
            }
            throw error;
        }
        // A logical pause is not a transport error: automatic network recovery must not replay it.
        if (this.recoveryIdentity) this.recovery.onCliTurnFinished(this.recoveryIdentity, cliFailed);
        const wakeup = this.wakeupQueue.shift();
        if (!wakeup && !this.flowPaused && !this.turnFailed && !this.recovery.hasPendingRecovery() && this.continuation.consume() && this.service.hasActiveWorkflow() && !this.service.isWorkflowCompleted()) {
            if (this.continuationTimer) clearTimeout(this.continuationTimer);
            this.continuationTimer = setTimeout(() => { this.continuationTimer = undefined; if (!this.closed && !this.busy && !this.flowPaused) void this.send(this.service.buildContinuePrompt(), undefined, true).catch(error => this.post({ type: 'toast', level: 'error', text: String(error) })); }, 500);
        }
        if (this.remoteCommand && !this.remoteOutcome && !this.continuationTimer && !this.recovery.hasPendingRecovery()) {
            const text = this.assistant?.segments.filter(segment => segment.kind === 'markdown' && !segment.thinking).map(segment => segment.text ?? '').join('\n') ?? '';
            this.legacyTurn?.finish(this.turnFailed ? 'failed' : evidence ?? 'unknown');
            this.remoteOutcome = { commandId: this.remoteCommand, status: this.turnFailed ? 'failed' : 'succeeded', text, finalReply: finalAssistantText(this.assistant) };
            notifyRemoteChange();
        }
        if (!this.continuationTimer && !this.recovery.hasPendingRecovery()) this.notificationRuns.end(this.turnFailed ? 'failed' : 'succeeded', finalAssistantText(this.assistant));
        if(completed && !this.continuationTimer){
            const recovery=this.recovery.getSnapshot()?.state;
            if(evidence==='unknown'||!['native_retry','waiting_recovery','recovering'].includes(recovery??'')){
                await this.taskQueue.finish(completed,evidence??'unknown');if(this.queueTurn===completed)this.queueTurn=undefined;
            }
        }
        if (wakeup) { if (this.closed) wakeup.discard(); else await wakeup.run(); }
        }finally{this.settlingQueue=false;this.taskQueue?.refreshActions();this.taskQueue?.wake();}
    }
    /** Settle claimed but not yet submitted rounds without marking them written or replaying their prompts. */
    private discardQueuedWakeups(): void {
        for (const pending of this.wakeupQueue.splice(0)) pending.discard();
    }
    /** 取消在途发送；只有明确的本地重启可在重新确认所有权后容忍历史写入失败。 */
    public cancel(reportCancellation = false, history?: {leaving:boolean} | 'restart', stranded?:Dispatch): Promise<void> {
        if (stranded && (!reportCancellation || history || !this.forceTarget(stranded))) return Promise.reject(Error('STALE_TARGET'));
        if (this.cancelling) return this.cancelling;
        const live = reportCancellation && (!!this.remoteRunID() || !!stranded);
        const stopped = this.queueTurn, predecessor = this.legacyTurn;
        // Restarts, history changes and pre-write aborts do not imply a confirmed live cancellation.
        const switching = history && history !== 'restart' ? history : undefined;
        const queueStop = live ? undefined : switching ? this.taskQueue?.holdForSwitch(switching.leaving) : this.taskQueue?.stop();
        void queueStop?.catch(()=>{});
        this.discardQueuedWakeups();
        this.sendEpoch++;
        const target = this.remoteTarget();
        // A validated history switch must durably protect unfinished work before discarding its CLI.
        const cancel = switching ? Promise.resolve(queueStop).then(() => this.cancelOwned(reportCancellation))
            : this.cancelOwned(reportCancellation,history==='restart');
        const operation = cancel.then(async saved => {
            await queueStop;
            const same = !this.closed && this.remoteTarget() === target;
            const completion = live && same && saved ? 'stopped' : reportCancellation ? 'cancelled' : 'unknown';
            predecessor?.finish(completion);
            if (this.remoteCommand && !this.remoteOutcome) this.remoteOutcome = { commandId: this.remoteCommand, status: 'cancelled', text: '' };
            await this.taskQueue?.finish(stopped,completion);
            if (this.queueTurn === stopped) this.queueTurn=undefined;
            // Both the local and remote stop buttons can lazily resume this same confirmed-stopped target.
            if (reportCancellation && same) this.stoppedRemoteTarget = target;
        }).finally(() => {
            if (this.cancelling === operation) this.cancelling = undefined;
            this.taskQueue?.wake();
            notifyRemoteChange();
        });
        this.cancelling = operation;
        return operation;
    }
    /** 仅在所属进程退出后清理未完成的卡片；空闲换代时跳过尚未发送的新气泡。 */
    private interruptTools(backgroundOnly = false): boolean {
        let changed = false;
        for (const message of this.data.messages) {
            if (backgroundOnly && message.pending) continue;
            if (!message.pending && !message.segments.length) continue;
            const interrupted = message.segments.filter(segment => segment.tool?.status === 'running' || segment.tool?.status === 'pending');
            if (!message.pending && !interrupted.length) continue;
            interruptHistory([message]); changed = true;
            this.post({type:'message/patch',id:message.id,segments:interrupted,pending:false,append:true});
        }
        if (changed || !backgroundOnly) notifyTranscriptChange(this, 'final');
        return changed;
    }
    /** 必须先确认原进程退出。重启期间的进度只在最后统一保存，不能把写盘失败当作停止失败。 */
    private async cancelOwned(reportCancellation: boolean, restarting = false): Promise<boolean> {
        this.recovery.cancelRecovery('editor cancel');
        this.flowPaused = true; if (this.continuationTimer) clearTimeout(this.continuationTimer); this.continuationTimer = undefined;
        this.continuation.cancel('editor cancel'); await this.stopProcess(); this.busy = false; this.background.clear();
        if (reportCancellation) {
            this.service.cancelWorkflowCreation();
            this.notificationRuns.end('cancelled');
        } else this.notificationRuns.unknown();
        this.data.lastRunState = 'interrupted';
        this.interruptTools();
        this.post({ type: 'chat/running', running: false });
        // A confirmed process stop is authoritative even when the separate history file is full.
        try { await this.persist(); return true; }
        catch (error) {
            if (restarting) {
                // 只放行写盘失败；若锁或最后一次已知检查点被替换，仍禁止启动新进程。
                await this.store.verifyRestartOwner();
                return false;
            }
            if (!reportCancellation) throw error;
            this.post({type:'toast',level:'error',text:'当前任务已停止，但聊天记录未能保存，请检查磁盘空间。'});
            return false;
        }
    }
    /** 在内存和界面同步展示真实进度；重启结束后统一保存，不让第一条进度阻塞停止操作。 */
    private appendRestartNotice(text: string): void {
        if (this.closed) return;
        const message: ChatMessage = { id: randomUUID(), role: 'assistant', createdAt: Date.now(), route: 'normal',
            modelLabel: this.data.settings.normalModel, pending: false, segments: [{ kind: 'markdown', text: `> ${text}\n` }] };
        this.data.messages.push(message);
        this.post({ type: 'message/append', message });
    }
    /** 重启本实例 CLI 与私有中转，逐阶段显示真实进度，保留身份且不重放中断任务。 */
    private async restartConversation(): Promise<void> {
        const labels: Record<string, string[]> = {
            en: ['Stopping Claude CLI process…', 'Stopping local relay HTTP server…', 'Starting local relay HTTP server…', 'Local relay HTTP server started', 'Starting Claude CLI process…', 'Claude CLI restart completed', 'Claude CLI restart failed'],
            'zh-cn': ['正在停止 Claude CLI 子进程…', '正在停止本地中转 HTTP 服务…', '正在启动本地中转 HTTP 服务…', '本地中转 HTTP 服务已启动', '正在启动 Claude CLI 子进程…', 'Claude CLI 已重启完成', 'Claude CLI 重启失败'],
            'zh-tw': ['正在停止 Claude CLI 子程序…', '正在停止本機中轉 HTTP 服務…', '正在啟動本機中轉 HTTP 服務…', '本機中轉 HTTP 服務已啟動', '正在啟動 Claude CLI 子程序…', 'Claude CLI 已重新啟動完成', 'Claude CLI 重新啟動失敗'],
            ja: ['Claude CLI を停止中…', 'ローカルリレー HTTP サーバーを停止中…', 'ローカルリレー HTTP サーバーを起動中…', 'ローカルリレー HTTP サーバーが起動しました', 'Claude CLI を起動中…', 'Claude CLI の再起動が完了しました', 'Claude CLI の再起動に失敗しました'],
            ko: ['Claude CLI 중지 중…', '로컬 릴레이 HTTP 서버 중지 중…', '로컬 릴레이 HTTP 서버 시작 중…', '로컬 릴레이 HTTP 서버 시작됨', 'Claude CLI 시작 중…', 'Claude CLI 재시작 완료', 'Claude CLI 재시작 실패'],
            fr: ['Arrêt du CLI Claude…', 'Arrêt du relais HTTP local…', 'Démarrage du relais HTTP local…', 'Relais HTTP local démarré', 'Démarrage du CLI Claude…', 'Redémarrage du CLI Claude terminé', 'Échec du redémarrage du CLI Claude'],
            de: ['Claude CLI wird gestoppt…', 'Lokaler HTTP-Relay-Server wird gestoppt…', 'Lokaler HTTP-Relay-Server wird gestartet…', 'Lokaler HTTP-Relay-Server gestartet', 'Claude CLI wird gestartet…', 'Neustart der Claude CLI abgeschlossen', 'Neustart der Claude CLI fehlgeschlagen']
        };
        const text = labels[this.manager.getResolvedUiLanguage()] || labels.en;
        this.restarting = true;
        try {
            this.appendRestartNotice(text[0]);
            this.discardQueuedWakeups();
            await this.cancel(false,'restart');
            if (this.closed) return;
            this.appendRestartNotice(text[1]);
            await this.relay.restart(async () => {
                if (this.closed) throw new Error('Editor closed');
                this.appendRestartNotice(text[2]);
            });
            if (this.closed) { this.relay.dispose(); return; }
            this.appendRestartNotice(`${text[3]}: ${new URL(this.relay.url).origin}`);
            this.appendRestartNotice(text[4]);
            await this.ensureCli();
            this.appendRestartNotice(text[5]);
        } catch (error) {
            this.appendRestartNotice(`${text[6]}: ${String(error)}`);
            throw error;
        } finally {
            // 单独报告检查点错误，不覆盖真实的停止/启动错误，也不重新派发任务。
            if (!this.closed) await this.persist().catch(error => this.post({type:'toast',level:'error',text:String(error)}));
            this.restarting = false;
        }
    }
    /**
     * Refresh image MCP schemas only when this running conversation is idle; accepted image tasks stay in the host.
     * @returns True when applied/already stopped, or false while the turn, tools, recovery or CLI update is active.
     */
    private async refreshImageToolsCli(): Promise<boolean> {
        if (this.closed) return true;
        if (this.starting || this.restarting) return false;
        if (!this.cli?.isRunning()) return true;
        if (this.imageDeliveryBusy() || this.imageResultSending || (await import('../setup/gate')).isCliUpdateInProgress()) return false;
        if (this.imageDeliveryBusy() || this.closed) return false;
        this.restarting = true;
        try { await this.ensureCli(); return true; }
        finally { this.restarting = false; }
    }
    /** Report whether switching this host to another conversation would interrupt active work. */
    public isBusy(): boolean { return this.busy || this.remotePreparing() || !!this.initialization || this.background.size > 0 || !!this.adapter?.inNotificationTurn || !!this.relay.hasNotificationRequests; }

    /** Defer result delivery until the entire owned CLI turn, recovery and compaction have settled. */
    private imageDeliveryBusy(ownSend = false): boolean {
        return this.closed || this.busy || (!ownSend && this.sendInProgress) || this.background.size > 0 || !!this.starting || this.restarting || this.relay.inFlight > 0 || this.permissions.size > 0 || this.recovery.hasPendingRecovery();
    }
    /** Send a terminal image result as a user continuation once, without clearing drafts or targeting another history. */
    private async appendImageResult(scope: ImageScope, task: ImageTask): Promise<boolean> {
        if (this.closed || this.imageResultSending) return false;
        const current = await this.imageTaskScope();
        if (current.id !== scope.id || current.cwd !== scope.cwd) return false;
        const existing = this.data.messages.find(message => message.id === `image-result-${task.taskId}`);
        if (this.imageReceipts?.has(scope, task)) {
            if (existing?.role === 'user') {
                const history = this.data.messages;
                const message = hasStoredRows([existing]) ? (await this.store.page([existing]))[0] : existing;
                if (!this.closed && this.data.messages === history) this.post({ type: 'message/append', message });
            }
            return true;
        }
        if (this.imageDeliveryBusy() || !this.imageReceipts) return false;
        this.imageResultSending = true;
        try {
            await this.send(imageResultPrompt(task, scope.cwd), undefined, true, { scope, task }); return true;
        } catch {
            return this.imageReceipts.has(scope, task);
        } finally { this.imageResultSending = false; }
    }
    /** Resolve persistent image task identity independently of global image model selection. */
    private imageTaskScope(): Promise<ImageScope> {
        return imageScope(this.data.cwd, this.data.conversationId, this.data.cliSessionId, this.data.title);
    }
    /** Keep unsubmitted text only in memory; bypass disk/settings queues without notifying remote observers. */
    private updateDraft(text: unknown, attachments: unknown): void {
        this.draftRevision++;
        this.data.draft = { text: typeof text === 'string' ? text : '', attachments: Array.isArray(attachments) ? attachments : [] };
    }
    /** Settle exactly the current blob placeholder, independent of CLI startup/update and other attachments. */
    private async receiveUpload(m: Record<string, any>): Promise<void> {
        if (typeof m.clientId !== 'string' || !m.clientId) return;
        const result: {clientId:string; attachment?:import('../chat/protocol').ChatComposerAttachment} = {clientId:m.clientId};
        try {
            const limit = 20 * 1024 * 1024;
            if (!Number.isSafeInteger(m.size) || m.size < 0 || m.size > limit || typeof m.base64 !== 'string' || m.base64.length !== 4 * Math.ceil(m.size / 3)) throw Error('Invalid attachment size');
            const bytes = Buffer.from(m.base64, 'base64');
            if (bytes.length !== m.size || bytes.toString('base64') !== m.base64) throw Error('Invalid attachment');
            const directory = path.join(os.tmpdir(), 'lls-ccai-editor-uploads', this.data.conversationId);
            await fs.mkdir(directory, {recursive:true, mode:0o700});
            const file = path.join(directory, `${randomUUID()}-${sanitizeUploadFileName(String(m.name), String(m.mime))}`);
            await fs.writeFile(file,bytes,{flag:'wx',mode:0o600});
            result.attachment = {path:file, name:m.displayName || m.name};
        } catch { /* An item without an attachment is the established clientId-scoped failure receipt. */ }
        this.post({type:'composer/clipboardImagesResult', results:[result]});
    }

    /** Route UI operations; drafts and cancellation bypass queues and cancelled queued sends cannot restart work. */
    public async receive(message: WebviewToExtension | Record<string, any>, view:string = this.panelInstanceId): Promise<void> {
        if (this.closed) return;
        const m = message as Record<string, any>;
        if(m.type?.startsWith('queue/')){
            const presentation=this.presentations.get(view),epoch=this.viewEpochs.get(view);
            if(!presentation || view==='*')return;
            if(['queue/continueItem','queue/forceContinue','queue/forceNext'].includes(m.type) && (!epoch || m.viewGeneration!==epoch))return;
            if((m.type==='queue/submissionStatus' || m.type==='queue/submit') && (m.viewGeneration!==undefined || m.receiptKey!==undefined)
                && m.viewGeneration!==epoch)return;
            await this.taskQueue.receive(m as QueueRequest,view,()=>!this.closed && this.presentations.get(view)===presentation && epoch===this.viewEpochs.get(view));
            return;
        }
        if (m.type === 'editorHistory/older' || m.type === 'editorHistory/latest') { await this.showHistoryPage(m.type === 'editorHistory/latest'); return; }
        if (m.type==='fileAssistant/copy') {
            await this.fileViews?.get(view)?.copy(m as CopyFile,value=>vscode.env.clipboard.writeText(value));return;
        }
        if (m.type === 'file/uploadBlob') return this.receiveUpload(m);
        if (m.type === 'webview/ready') { await this.ready(false,view); return; }
        if (m.type.startsWith('imageGeneration/')) { await receiveImageMessage(this.data.conversationId, m as ImageWebviewRequest); return; }
        if (m.type.startsWith('remoteOffice/')) {
            const target = this.remoteTarget();
            await (await import('../remoteWorkspace/entry')).receiveRemoteOffice(this.panelInstanceId,
                m as import('../remoteWorkspace/officeProtocol').RemoteOfficeRequest,
                { cwd: this.data.cwd, chatArea: 'parallel', conversationId: this.data.conversationId }, response => this.post(response),
                () => !this.closed && this.remoteTarget() === target); return;
        }
        if (m.type === 'help/open') { await vscode.commands.executeCommand(COMMANDS.openHelp); return; }
        if (m.type === 'askUser/answers') {
            await this.answerQuestionLocally(m.requestId,m.answers,m.notes); return;
        }
        if (m.type === 'editorSession/draft') {
            if(m.viewGeneration!==undefined && this.viewEpochs.get(view)!==m.viewGeneration)return;
            if(m.queueId!==undefined && !this.taskQueue.matches(m.queueId))return;
            this.updateDraft(m.text,m.attachments);
            if(this.data.draft)this.drafts?.set(view,{...this.data.draft,originalSubmissionId:m.originalSubmissionId});
            return;
        }
        if (m.type === 'user/cancel') {
            if (m.queueItemId !== undefined && (!this.remoteRunID() || m.queueItemId !== this.queueTurn?.itemId)) return;
            await this.cancel(true); return;
        }
        const endSwitch=['session/resume','session/clear','editorSession/reset'].includes(m.type) && getExtensionContext()?.storageUri ? this.taskQueue?.fence():undefined;
        const sendEpoch = this.sendEpoch;
        const work = this.settingsQueue.then(async () => {
            if (m.type !== 'webview/ready' && m.type !== 'user/send' && this.initialization) await this.initialization;
            if (!this.closed && (m.type !== 'user/send' && m.type !== 'user/resend' || sendEpoch === this.sendEpoch)) await this.dispatch(m,view);
        });
        const settled=endSwitch?work.finally(async()=>{
            if(await endSwitch())await this.taskQueue.receive({type:'queue/read'},view,()=>this.presentations.has(view));
        }):work;
        this.settingsQueue = settled.catch(() => {}); await settled;
    }
    /** Resolve native history from this conversation's saved CLI configuration, not the focused view. */
    private historyConfigDir(): string {
        return this.data.cliConfigDir || new ChatCliConfigService(this.manager).getConfig(this.data.cwd).cliEnv.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    }
    /** Keep the private queue generation associated with its confirmed native history, independent of remote grants. */
    private rememberQueueGeneration():void {
        const sid=this.data.cliSessionId;
        if(sid)this.data.historyQueueGenerations={...this.data.historyQueueGenerations,[sid]:this.data.queueGeneration??this.data.remoteTargetEpoch??'initial'};
    }
    /** Stream a complete, standalone archive including paged history; exclude the transient composer draft. */
    private async archiveContext(): Promise<void> {
        await this.store.archive(this.data);
    }
    /** Start fresh in the current tab, retaining its settings and preserving the old history archive. */
    private async newChat(): Promise<void> {
        if (this.closed) return;
        cancelOfficeDialog(this.panelInstanceId);
        await this.cancel(false,{leaving:true}); await this.archiveContext();this.rememberQueueGeneration(); this.data.remoteTargetEpoch = randomUUID();this.drafts.clear();
        await resetImageIdentity(this.data.cwd, this.data.conversationId);
        this.relay.usageRegistry.clearRequestUsageBindings(); this.latestUsage = undefined;
        this.data.queueGeneration=this.data.remoteTargetEpoch;this.data.cliSessionId = undefined; this.data.messages = []; this.assistant = undefined;
        this.data.draft = { text: '', attachments: [] }; this.data.title = 'Chat'; this.panel.title = this.data.title;
        this.service.clear(); this.data.lastRunState = 'idle';
        notifyRemoteChange();
        await this.persist(); await this.ensureCli(); await this.ready(true);
    }
    /** Load even the currently selected native history, publish it before CLI startup and never replay a task. */
    private async resumeNativeHistory(sessionId: string): Promise<void> {
        assertConversationId(sessionId);
        if (this.isBusy()) throw new Error('Stop the current task before loading conversation history.');
        const { routes } = await import('../chatRuntime/routeState');
        if (Object.values(routes).some(route => route.sessionId === sessionId && route.process?.isRunning())) throw new Error('该历史正在主区使用，请先停止对应主区会话。');
        const entries = await EditorConversationStore.list(this.data.cwd);
        if (entries.some(entry => entry.id !== this.data.conversationId && entry.occupied && entry.conversation?.cliSessionId === sessionId)) throw new Error('该历史正在其他编辑区使用，请先关闭对应标签。');
        const file = path.join(editorProjectHistory(this.data.cwd, this.historyConfigDir()), `${sessionId}.jsonl`);
        const messages = await parseSessionJsonl(file, { strict: true, expectedSessionId: sessionId }); const title = await extractSessionTitle(file) || 'Chat';
        if (this.closed) return;
        if (this.isBusy()) throw new Error('Stop the current task before loading conversation history.');
        if (this.data.cliSessionId === sessionId) this.relay.usageRegistry.restoreSegmentUsage(sessionId, messages, this.data.messages);
        cancelOfficeDialog(this.panelInstanceId);
        await this.cancel(false,{leaving:this.data.cliSessionId!==sessionId});
        await this.archiveContext();this.rememberQueueGeneration(); this.data.remoteTargetEpoch = randomUUID();this.drafts.clear();
        await resetImageIdentity(this.data.cwd, this.data.conversationId);
        this.relay.usageRegistry.clearRequestUsageBindings(); this.latestUsage = undefined;
        this.relay.usageRegistry.bindInitialSession(this.data.conversationId, sessionId);
        this.data.queueGeneration=this.data.historyQueueGenerations?.[sessionId]??this.data.remoteTargetEpoch;this.data.cliSessionId = sessionId; this.data.messages = messages; this.assistant = undefined;
        this.data.title = title; this.panel.title = title; this.data.draft = { text: '', attachments: [] };
        this.service.clear(); this.data.lastRunState = 'idle';
        notifyRemoteChange();
        await this.persist(); await this.ready(true); await this.ensureCli();
    }
    /** Clear only this conversation's scheduled continuation and circuit breaker before replacing its workflow. */
    private resetTaskFlowContinuation(reason: string): void {
        this.flowPaused = true;
        if (this.continuationTimer) clearTimeout(this.continuationTimer);
        this.continuationTimer = undefined;
        this.continuation.cancel(reason);
        this.continuation.resetMissingToolCounter(reason);
    }
    /** Prepare this conversation's task-flow draft using the same menu rules as the right main chat; never submit it. */
    private async openTaskFlow(): Promise<void> {
        const target = this.remoteTarget();
        await openTaskFlowMenu({
            service: this.service,
            texts: this.service.getTexts(),
            isCurrent: () => !this.closed && this.remoteTarget() === target,
            fill: async text => {
                this.updateDraft(text, this.data.draft?.attachments ?? []);
                this.post({ type: 'composer/fill', text, focus: true });
            },
            choose: (message, ...choices) => vscode.window.showInformationMessage(message, ...choices),
            reset: reason => this.resetTaskFlowContinuation(reason)
        });
    }
    /** Only host-stored identities may reopen a frozen attachment. View requests
     * supply edited prose, never a filename, resource ID, or replacement files. */
    private readonly resendRequests = new Set<string>();
    private async resendManaged(m:Record<string,any>,view:string,row?:ChatMessage):Promise<void> {
        const {id,requestId,generation}=m;
        const host=this.presentations.get(view), history=this.data.messages, epoch=this.sendEpoch;
        const current=()=>!!host && !this.closed && this.presentations.get(view)===host && this.viewEpochs.get(view)===generation
            && history===this.data.messages && epoch===this.sendEpoch;
        if(!current() || typeof requestId!=='string' || !/^[\w.:-]{1,128}$/.test(requestId) || this.resendRequests.has(requestId))return;
        this.resendRequests.add(requestId);
        if(this.resendRequests.size>256)this.resendRequests.delete(this.resendRequests.values().next().value!);
        let attempted=false, confirmed=false, missing=false;
        try {
            if(!row || m.managed!==true || typeof m.text!=='string' || Buffer.byteLength(m.text)>16*1024*1024 ||
                !Object.keys(m).every(k=>['type','managed','generation','id','requestId','text'].includes(k)) ||
                !this.historyWindow.includes(id) || history.filter(item=>item.id===id).length!==1 || !this.queueReady(false) || this.taskQueue.hasPending())return;
            missing=true;
            const original=cacheAttachmentRow(hasStoredRows([row])?(await this.store.page([row]))[0]:row);
            if(!original.attachmentBinding || !this.taskQueue.matches(original.attachmentBinding.queueId) || !current())return;
            const queue=await this.taskQueue.boundQueue(), nextId=randomUUID();
            const valid=()=>current() && !this.cancelling && !this.taskQueue.hasPending() && !this.taskQueue.execution &&
                this.taskQueue.matches(queue.id) && this.historyWindow.includes(id);
            const resolve=()=>queue.resendAttachments(original,nextId,valid);
            const resolved=await resolve();
            missing=false;
            if(!valid() || !await vscode.window.showWarningMessage('Resend may repeat file or command side effects. Continue?',{modal:true},'Resend'))return;
            if(!valid() || !this.queueReady(false))return;
            const verify=async()=>{
                missing=true;
                const check=await resolve();
                if(check.binding.digest!==resolved.binding.digest)throw Error('STALE_ATTACHMENT');
                missing=false;
            };
            // sendOwned verifies again after CLI startup and at the write boundary.
            await this.submitOwned(m.text,resolved.files,false,undefined,undefined,valid,phase=>{
                if(phase==='attempted'){if(!valid())throw Error('STALE_TARGET');attempted=true;}
                if(phase==='confirmed' && attempted)confirmed=true;
            },undefined,{id:nextId,binding:resolved.binding,verify});
        }catch { /* Never expose a path, CLI error or the composed prompt to a presentation. */ }
        finally {
            if(current()){
                this.toView(view,{type:'user/resendResult',id,requestId,generation,status:confirmed?'confirmed':attempted?'unknown':'rejected',
                    ...(missing?{attachmentUnavailable:true as const}:{})});
                if(confirmed && this.historyWindow.state(history).latest)await this.showHistoryPage(true);
            }
        }
    }

    /** Serialize settings and sends; every saved setting belongs only to this conversation. */
    private async dispatch(m: Record<string, any>, view:string=this.panelInstanceId): Promise<void> {
        if ((await import('../setup/gate')).isCliUpdateInProgress()) throw new Error('CLI update in progress');
        const previous = this.data.settings;
        const settings = { ...previous };
        /** Recheck each submitted identity against the same catalog policy used by all three picker lists. */
        const modelKey = (selection: any): string => {
            if (!selection) return '';
            if (typeof selection.providerId !== 'string' || typeof selection.modelId !== 'string') throw new Error('Invalid model selection');
            const provider = this.manager.getProvider(selection.providerId);
            const model = provider?.models.find(item => item.modelId === selection.modelId);
            if (!provider || !model || !isSelectableModel(provider, model)) throw new Error('Invalid model selection');
            return `${selection.providerId}/${selection.modelId}`;
        };
        switch (m.type) {
            case 'request/retry': {
                const busy=this.busy || this.compacting || this.remotePreparing() || this.settlingQueue || this.taskQueue?.execution ||
                    this.background.size || this.remoteWaitingApproval() || this.relay.inFlight;
                if (!busy && m.identity && m.identity.sessionId===(this.data.cliSessionId ?? '') && this.recovery.retryManually(m.identity)) return;
                const snapshot=this.recovery.getSnapshot();
                if(snapshot){
                    const {originalPrompt:_prompt,lastFailure:_failure,...state}=snapshot;
                    this.post({type:'request/recovery',state});
                }else this.post({type:'request/recovery',state:null});
                this.post({type:'toast',level:'warn',text:busy?'上一轮仍在处理，请等待结束或先停止任务。本次未重试。':'重试目标已变化，本次未发送。'});
                return;
            }
            case 'webview/ready': await this.ready(); return;
            case 'user/send': {
                const text=String(m.text ?? '');
                const input=view?.startsWith('left:') && this.presentations.has(view) ? captureFileInput(this,'parallel',text) : undefined;
                await this.submitOwned(text,m.attachments,false,undefined,undefined,undefined,undefined,undefined,undefined,input);return;
            }
            case 'editorSession/draft': this.updateDraft(m.text, m.attachments); return;
            case 'editorSession/reset': {
                if (this.busy) throw new Error('Stop the current task before resetting context');
                if (!await vscode.window.showWarningMessage('Reset context in this editor? History will be archived; other windows are unaffected.', { modal: true }, 'Reset')) return;
                await this.newChat(); return;
            }
            case 'session/clear': await this.newChat(); return;
            case 'editorSession/new': await this.openNew(); return;
            case 'sessions/list': {
                try { this.post({ type: 'sessions/list/result', sessions: await listEditorNativeHistory(this.data.cwd, this.historyConfigDir()) }); }
                catch (error) { this.post({ type: 'sessions/list/result', sessions: [] }); throw error; }
                return;
            }
            case 'editorSession/list': await this.history(); return;
            case 'session/resume': await this.resumeNativeHistory(String(m.sessionId)); return;
            case 'session/set-title': this.data.title = String(m.title || 'Chat').slice(0, 120); this.panel.title = this.data.title; await this.persist(); this.post({ type: 'session/title', title: this.data.title, sessionId: this.data.conversationId }); return;
            case 'models/applyPair': {
                const normal = modelKey(m.normal), taskFlow = modelKey(m.taskFlow), compaction = modelKey(m.compaction);
                settings.normalModel = normal; settings.taskFlowModel = taskFlow; settings.compactionModel = compaction; break;
            }
            case 'model/select': settings.normalModel = modelKey(m); break;
            case 'taskFlow/model/select': settings.taskFlowModel = String(m.modelId ?? ''); break;
            case 'reasoningEffort/select': if (!['auto','low','medium','high','xhigh'].includes(m.effort)) throw new Error('Invalid effort'); settings.reasoningEffort = m.effort; break;
            case 'permissionMode/select': if (!['acceptEdits','bypassPermissions'].includes(m.mode)) throw new Error('Invalid permissions'); settings.permissionMode = m.mode; break;
            case 'cacheTtl/select': if (!['default','5m','1h'].includes(m.ttl)) throw new Error('Invalid TTL'); settings.cacheTtl = m.ttl; break;
            case 'subagents/select': settings.subagentsEnabled = m.enabled === true; break;
            case 'autoCompact/select': settings.autoCompactEnabled = m.enabled === true; break;
            case 'codePreview/select': settings.codePreviewEnabled = m.enabled === true; break;
            case 'cli/restartOnly': // Compatibility with earlier Webviews; all manual restarts share one flow.
            case 'cli/restart': await this.restartConversation(); return;
            case 'tokenBudget/compactNow': await this.send('/compact', undefined, true); return;
            case 'config/open': await vscode.commands.executeCommand('claudeRouter.openConfigPanel'); return;
            case 'cli/selectPath': await vscode.commands.executeCommand('claudeRouter.chat.selectCli'); return;
            case 'file/open': await openWorkspaceFileReference(m.path, m.line, m.endLine, this.data.cwd, m.markdown === true); return;
            case 'file/pick': {
                const attachments = await selectChatContextFiles();
                if (attachments.length) this.post({ type: 'composer/addAttachments', attachments, focus: true }); return;
            }
            case 'file/importClipboardImages': {
                const results = [];
                for (const image of (Array.isArray(m.images) ? m.images : []).slice(0, 5)) {
                    try {
                        const data = await readClipboardImage(image.src); const directory = path.join(os.tmpdir(), 'lls-ccai-editor-uploads', this.data.conversationId); await fs.mkdir(directory, { recursive: true });
                        const file = path.join(directory, `${randomUUID()}${data.extension}`); await fs.writeFile(file, data.bytes);
                        results.push({ clientId: image.clientId, attachment: { path: file, name: path.basename(file) } });
                    } catch { results.push({ clientId: image.clientId }); }
                }
                this.post({ type: 'composer/clipboardImagesResult', results }); return;
            }
            case 'taskFlow/open': await this.openTaskFlow(); return;
            case 'taskFlow/retryCreate': await this.send(this.service.retryWorkflowCreation()); return;
            case 'user/resend': {
                const history = this.data.messages;
                const row = history.find(item => item.id === m.id && item.role === 'user');
                if (m.managed || row?.privateAttachmentPrompt || row?.attachmentBinding) {
                    await this.resendManaged(m,view,row);return;
                }
                if (!row) throw new Error('Message not found');
                const original = cacheAttachmentRow(hasStoredRows([row]) ? (await this.store.page([row]))[0] : row);
                if (this.closed || history !== this.data.messages) return;
                if (original.privateAttachmentPrompt) { this.toView(view,{type:'toast',level:'warn',text:unavailable});return; }
                const text = m.text === undefined ? original.text : m.text;
                if (typeof text !== 'string' || !text.trim()) return;
                if (!await vscode.window.showWarningMessage('Resend may repeat file or command side effects. Continue?', { modal: true }, 'Resend')) return;
                if (!this.closed && history===this.data.messages && history.includes(row)) await this.send(text);
                return;
            }
            case 'log': return;
            default: return;
        }
        const processChanged = cliSettingsKey(this.currentSettings(previous)) !== cliSettingsKey(this.currentSettings(settings));
        try {
            if (processChanged) await this.prepareCliSettings(this.currentSettings(settings));
            if (this.closed) return;
            this.data.settings = settings;
            await this.persist();
        } catch (error) {
            this.data.settings = previous;
            await this.pushSettings();
            throw error;
        }
        this.relay.updateRequestSettings(settings);
        await this.pushSettings();
        if (processChanged && !this.busy) {
            // A failed initialization disposed the listener. Settings must cross the same start barrier as sends.
            if (this.initializationRequested && !this.initialized) await this.start();
            else await this.ensureCli();
        }
    }
    /** Drain admitted operations before stopping an active process; never replay interrupted prompts. */
    public async prepareCliUpdate(): Promise<boolean> {
        await this.settingsQueue;
        await this.initialization?.catch(() => {});
        await this.starting?.catch(() => {});
        if (this.closed || !this.cli?.isRunning()) return false;
        this.discardQueuedWakeups();
        await this.cancel(); return true;
    }
    /** Resume the same saved CLI session using the newly verified executable. */
    public async applyCliUpdate(cliPath: string): Promise<void> {
        if (this.closed) return;
        this.overrideCliPath = cliPath; await this.ensureCli(true); await this.ready();
    }
    /** Release the guide subscription when the page detaches without stopping the conversation. */
    public detachOfficeGuide(): void {
        this.releaseOfficeGuide?.();
        this.releaseOfficeGuide = undefined;
    }

    /** True only after the owned CLI stopped and final lock release succeeded, even if the checkpoint failed. */
    public ownershipReleased = false;
    /** Close stops owned HTTP/tool admission and guide updates; await process shutdown before unlocking history. */
    public close(): Promise<void> {
        if (this.closePromise) return this.closePromise;
        if (!this.closed) {
            this.detachOfficeGuide();
            for (const view of this.fileViews?.keys() ?? []) this.retireFileView(view);
            this.closed = true; this.providerSubscription?.dispose(); cancelOfficeDialog(this.panelInstanceId); this.releaseRemoteRuntime?.(); this.httpTools.dispose(); this.imageSubscription.dispose(); clearInterval(this.checkpoint); this.recovery.dispose(); this.flowPaused = true; this.continuation.disposeAll(); this.wakeups.dispose(); this.discardQueuedWakeups();
            for (const requestId of this.permissions.keys()) this.adapter?.respondToToolPermission(requestId, { behavior: 'deny', message: 'Editor conversation closed', interrupt: true });
            if (this.continuationTimer) clearTimeout(this.continuationTimer);
            this.relay.abort();
        }
        this.closePromise = this.finishClose().catch(error => {
            if (!this.ownershipReleased) this.closePromise = undefined;
            throw error;
        });
        return this.closePromise;
    }

    /** Confirm the exact owned child's exit before touching its checkpoint or lock. On release failure retry only release. */
    private async finishClose(): Promise<void> {
        const errors: unknown[] = [];
        if (!this.closeFinalized) {
            if (getImageService()) await this.imageTaskScope().then(scope => getImageService()?.closing(scope)).catch(() => {});
            await this.cancelling?.catch(() => {});
            await this.initialization?.catch(() => {});
            await this.starting?.catch(() => {}); await this.stopProcess(); await this.settingsQueue; await this.events;
            this.data.lastRunState = this.busy || this.background.size ? 'interrupted' : 'closed';
            interruptHistory(this.data.messages);
            for (const step of [() => this.service.flush(), () => this.service.dispose(), () => this.persist(),
                () => this.wakeupStore.saveAll([]), () => this.relay.dispose()]) {
                try { await step(); } catch (error) { errors.push(error); }
            }
            this.closeFinalized = true;
        }
        await this.taskQueue?.close();
        await this.store.release();
        this.ownershipReleased = true;
        if (errors.length) throw errors[0];
    }
}
