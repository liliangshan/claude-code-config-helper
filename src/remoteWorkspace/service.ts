/** @file Opt-in computer/path remote connection; absent credentials produce no network traffic. */
import * as vscode from "vscode";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { ConfigManager } from "../configManager";
import { notifyRemoteChange, onRemoteChange, remoteRuntime, registerQueueDirectoryOwner, registerRemoteRuntime, type RemoteRuntime } from "./registry";
import { directoryKey, filesystemFolder, folderRoots, physicalDirectory, owningFolder } from '../sharedFiles/workspaceRoots';
import { fileLabels,manageFiles } from '../fileAssistant/settings';
import { fileAssistantAuthorization,fileResults } from '../cloudStorage/entry';
import { placements } from '../fileAssistant/results';
import { indexFiles,type FileIndex,type FileMetadata } from './fileRecords';
import { captureFileInput,registerFileOwner } from '../fileAssistant/host';
import { mainRemoteRuntime } from "./mainRuntime";
import { getLeftChatView } from "../editorChat/entry";
import { projectUser, userSource } from './userTranscript';
import { getChatViewHost } from "../runtime";
import { ensureChatCliStarted } from "../chatRuntime/cliLifecycle";
import { bindingScope, type RemoteChatArea } from "./identity";
import {
  remoteRequest,
  remoteSocket,
  systemURL, temporaryStatus,
  type Account,
  type Machine,
  type SocketLike,
} from "./client";
import { CommandJournal, type JournalEntry } from "./journal";
import { recoveryLabels, recoverPassword } from './passwordReset';
import { registrationLabels, verifyRegistration } from './registration';
import { pairLabels, showPairLogin } from './pairLogin';
import { remoteLabels } from "./labels";
import { remoteOfficeLabels, type RemoteOfficeContext } from "./status";
import { getImageService } from '../imageTools/entry';
import { redactKnown } from './publicProse';
import { clipToolText } from './toolResult';
import { taskTitle } from './taskTitle';
import { fitMailFrame, safeMailReply } from './mailReply';
import { assistantTranscript, type RemoteRecordUsage } from './toolTranscript';
import { imageCompletion, type RemoteImage, type RemoteImageRecord } from './imageRecords';
import { FRAME_BYTES } from './splitBudget';
import { FrameBudget, type FrameClass, type SendResult } from './frameBudget';
import { SplitPublisher, type TranscriptRoute } from './splitPublisher';
import { selectTranscriptSlots, projectSplitSnapshot } from './splitTranscript';
import {ArtifactIndex,type ArtifactEvent} from '../artifacts/index';
import {serveArtifact} from '../artifacts/transport';
import type { ChatMessage } from '../chat/protocol';
import { sendQueuePreview, downloadQueueImage, materializeInputImage, validInputImage } from './inputImage';
import { uploadRemoteImage } from './imageUpload';
import { publicImageUrl } from '../imageTools/outputSources';
import { RemoteSocketDiagnostics } from "./socketDiagnostics";
import { TranscriptDiagnostics, isSnapshotFrame } from './transcriptDiagnostics';
import { OfficeCancelled, officeErrorCode, type OfficePrompts } from "./officeProtocol";
import { defaultRemoteRoute, remoteRouteForURL, remoteRouteLabels, remoteRouteURL, routeSwitchLabels, type RemoteRouteKey } from "./routes";
import { setOfficeGuideRoute } from './officeGuide';
import { parseRemoteQueueInput } from '../chatQueue/remote';
import { remoteModelPicker } from './modelPicker';
import { ConfirmedQueues } from './queueAuthority';
import { registerQueueAuthority } from '../chatQueue/link';
import { openSubscriptionPanel, subscriptionLabel } from './subscription';
import { forgetRememberedLogin, readRememberedLogin, rememberLogin, reusableMachine, saveMachine, forgetMachine, loadHostInstance, saveHostInstance, forgetHostInstance, serviceScope, type ComputerSummary } from "./localState";
import { enrollHost, linkable, pairingCopy, relateComputer } from './hostPairing';
import { settleDirectory, SETTLED_HERE } from './directoryOwner';
import { describeWorkspaceRoot } from './directoryKey';

/** Saved authorization for one chat, independently of other areas in the same directory. */
interface Binding {
  /** Private signing generation; keep the old storage field so existing indexes remain readable. */
  artifactOptIn?: string;
  /** One directory opt-in authorizes its two presentation channels. */
  directoryBinding?: boolean;
  /** Stable v1 digest seed for already-issued receipts; never used as a transport destination. */
  legacyRoute?: RemoteRouteKey;
  /** Persisted locally across reconnects; replaced after unbind, not by a fresh socket. */
  queueGrant?: string;
  /** Follow a replacement in the left parallel view only for bindings originating in that view. */
  followLeft?: boolean;
  chatArea?: RemoteChatArea;
  sessionId?: string;
  cwd: string;
  workspacePath: string;
  target: string;
  conversationId: string;
  targetVersion: number;
}
interface ConflictMarker { firstProbeSeq?: number }
interface StatusProbe {
  binding: Binding;
  marker: ConflictMarker;
}
interface PresenceRow {
  directoryBinding?: boolean;
  computerId: string; workspacePath: string; chatArea?: RemoteChatArea; conversationId?: string;
  target: string; targetVersion: number; online: boolean; statusEpoch: string; statusSeq: number;
}
interface Dispatch {
  chatArea?: RemoteChatArea;
  conversationId?: string;
  type: string;
  commandId: string;
  computerId: string;
  workspacePath: string;
  target: string;
  targetVersion: number;
  prompt: string;
  inputImage?: string;
  inputImageRefs?: string[] | null;
  deadline: number;
  epoch: string;
}
const ACCOUNT_KEY = "remoteWorkspace.account.v1",
  BINDINGS_KEY = "remoteWorkspace.bindings.v1";
/** Hash only stable private storage identities, not the computer's display label. */
function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
/** The product credential has its own encrypted entry and is never copied into a saved login. */
function accountRecord({ host: _host, ...login }: Account): string {
  return JSON.stringify(login);
}
/** Refusals about one directory. Every other directory of this window stays connected. */
const DIRECTORY_REFUSALS = ['DIRECTORY_OWNED', 'DIRECTORY_REVOKED', 'DIRECTORY_FROZEN', 'DEVICE_REVIEW_REQUIRED', 'DIRECTORY_REVIEW_REQUIRED', 'EXTENSION_UPGRADE_REQUIRED'];
/** Network selection is not a grant. Only an existing v1 record may keep its old digest seed. */
function identitySeed(base: string, legacy?: RemoteRouteKey): string {
  return legacy && remoteRouteForURL(base) ? remoteRouteURL(legacy) : serviceScope(base);
}
function ownerScope(account: Pick<Account,'base'|'userId'|'computer'>, legacy?: RemoteRouteKey): string {
  return hash(JSON.stringify([identitySeed(account.base,legacy),account.userId,account.computer.id]));
}

/** Directory bindings have one target per area; old chat-only bindings are per conversation. */
function bindingSlot(b:Binding):string {
  return b.directoryBinding && b.chatArea ? JSON.stringify([b.workspacePath,b.chatArea]) : bindingScope(b);
}

/** Canonicalize this extension host's real root while retaining its remote execution authority. */
export function workspaceURI(
  folder: vscode.WorkspaceFolder,
): Promise<{ cwd: string; workspacePath: string }> {
  if (!filesystemFolder(folder)) return Promise.reject(new Error('WORKSPACE_DIRECTORY_REQUIRED'));
  return physicalDirectory(folder.uri.fsPath).then((cwd) => ({
    cwd,
    workspacePath: folder.uri
      .with({ path: vscode.Uri.file(cwd).path })
      .toString(),
  }));
}
/** Project text, images, safe tool paths and results in chat order, then enforce record and frame limits. */
export function visibleRecords(
  messages: import("../chat/protocol").ChatMessage[],
  generated = new Map<string, RemoteImageRecord>(),
  secrets: string[] = [],
  files?:FileIndex,
): Array<{
  fileResult?:FileMetadata;
  id: string;
  role: 'assistant' | 'tool' | 'user';
  text: string;
  createdAt: number;
  truncated: boolean;
  commandId?: string;
  images?: RemoteImage[];
  toolName?: string;
  toolPaths?: string[];
  toolStatus?: string;
  toolResult?: string;
  usage?: RemoteRecordUsage;
}> {
  const records: ReturnType<typeof visibleRecords> = [];
  const displayedUsage = new Set<string>();
  for (let index = messages.length - 1; index >= 0 && records.length < 20; index--) {
    const message = messages[index];
    if (message.role === 'assistant') {
      records.unshift(...assistantTranscript(message, secrets, 20 - records.length, displayedUsage,files));
    } else if (message.role === 'user' && !message.pending) {
      const source = userSource(message, m => generated.get(m.id) || imageCompletion(m));
      if (source) records.unshift(projectUser(message, source, secrets));
    }
    if (records.length > 20) records.splice(0, records.length - 20);
  }
  while (Buffer.byteLength(JSON.stringify(records)) > 240 * 1024) {
    const largest = records.filter(record=>!record.fileResult).reduce<(typeof records)[number] | undefined>((best, record) =>
      !best || JSON.stringify(record).length > JSON.stringify(best).length ? record : best, undefined);
    if (largest?.images?.length) { largest.images.pop(); largest.truncated = true; continue; }
    if (largest?.toolResult?.length) { largest.toolResult = clipToolText(largest.toolResult, Math.floor(largest.toolResult.length / 2)); largest.truncated = true; continue; }
    if (largest?.toolPaths?.length) { largest.toolPaths.pop(); largest.truncated = true; continue; }
    if (!largest?.text.length) break;
    largest.text = clipToolText(largest.text, Math.floor(largest.text.length / 2));
    largest.truncated = true;
  }
  return records;
}

/** Own one account/computer opt-in, directory channel routing, durable receipts and a single authenticated socket. */
export class RemoteWorkspaceService {
  private account?: Account;
  private unresolvedAccountScope?: string;
  private bindings: Binding[] = [];
  /** Retain rejected rows for an explicit repair without publishing or granting them to the live socket. */
  private inactiveBindings: Binding[] = [];
  private socket?: SocketLike;
  private socketDiagnostics?: RemoteSocketDiagnostics;
  private transcriptDiagnostics?: TranscriptDiagnostics;
  private fileResultServer=false;
  private splitServer=false;
  private releaseFileWatch?:()=>void;
  private artifactServer=false;
  private queueServer = false;
  private unifiedQueue = false;
  /** Only the owner of a fresh controller-accepted status may dispatch persisted remote revisions. */
  private readonly queueAuthority = new ConfirmedQueues(
    runtime => this.activeQueueBinding(runtime),
    route => this.unifiedQueue && this.epoch===route.epoch && this.account?.computer.id===route.computerId && this.socket?.readyState===1,
    () => { this.forceStatus = true; void this.publish().catch(()=>{}); }, frame => this.send(frame),
    async () => { if (!this.account) throw Error('QUEUE_OFFLINE'); return this.projectionSecrets(this.account); }
  );
  private modelServer = false;
  private flowServer = false;
  private resultsServer = false;
  private recentResultsServer = false;
  private forceNextServer = false;
  private continueItemServer = false;
  private queueConnection = '';
  private queueRequests: Promise<void> = Promise.resolve();
  private readonly queueEdits = new Map<string,{prefix:string; detach:()=>Promise<void>; timer:NodeJS.Timeout}>();
  private epoch = "";
  private seq = 0;
  private disposed = false;
  private reconnect?: NodeJS.Timeout;
  private reconnectAttempts = 0;
  private timer?: NodeJS.Timeout;
  private debounce?: NodeJS.Timeout;
  private unsubscribe?: () => void;
  private journal?: CommandJournal;
  private publishing: Promise<void> = Promise.resolve();
  private publishActive = false;
  private publishDirty = false;
  private dispatching: Promise<void> = Promise.resolve();
  private readonly awaitingReceipts = new Set<string>();
  private generation = 0;
  private sentSnapshots = new Map<string, string>(); // legacy only, no ACK on v0
  private split?: SplitPublisher;
  private budget = new FrameBudget();
  private readonly sentStatuses = new Map<string,{digest:string; at:number; runtime?: RemoteRuntime; sessionId?: string; fileGrant?:string}>();
  private limitedRetry?: NodeJS.Timeout;
  private forceStatus = false;
  private readonly waitingImages = new Map<Binding, () => void>();
  private readonly rejectedLegacy = new Map<string,string>();
  private uploadedImages = new Map<string, RemoteImage>();
  private imageJobs = new Map<string, Promise<void>>();
  private imageFailures = new Map<string, { attempts: number; retryAfter: number }>();
  private imageCompletions = new WeakMap<ChatMessage, { text: string | undefined; key: string; value: RemoteImageRecord | undefined }>();
  // Each rejection gets a fresh marker so a late ownership read cannot clear a newer conflict.
  private conflicts = new Map<string, ConflictMarker>();
  private retryConflictsOnPublish = false;
  private ownershipRead?: object;
  private hostEnrollment = false; // Announced by the controller; an older one is never asked.
  private hostRenewed = false;
  private lastError = "";
  private officeOperation?: Promise<void>;
  private subscriptionPanel?: vscode.WebviewPanel;
  private pairPanel?: vscode.WebviewPanel;
  private selecting: Promise<void> = Promise.resolve();
  /** Serialize automatic and explicit registration, without holding the queue while publishing snapshots. */
  private registering: Promise<void> = Promise.resolve();
  private selectedRequests = new Map<string, unknown>();
  private stopping = new Set<RemoteRuntime>();
  private restarting = new Set<RemoteRuntime>();
  private questionReplies = new Map<string, { fingerprint: string; response: Record<string,unknown> }>();
  private readonly releaseRuntime: () => void;
  private readonly workspaceSubscription: vscode.Disposable;
  /**
   * Register message routing without starting network traffic or changing local workspace admission.
   * @param context Extension-owned persistence and secret storage.
   * @param manager Provider configuration used after explicit remote-workspace opt-in.
   */
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly manager: ConfigManager,
  ) {
    const releaseMain = registerRemoteRuntime(mainRemoteRuntime);
    const releaseDirectory = registerQueueDirectoryOwner(runtime => this.directoryQueueBinding(runtime));
    const releaseQueue = registerQueueAuthority(this.queueAuthority);
    const releaseFiles=registerFileOwner(runtime=>{
      const account=this.account, binding=this.directoryQueueBinding(runtime);
      if (!this.fileResultServer || !this.epoch || this.socket?.readyState!==1 || !account || !binding) return;
      const row=this.bindings.find(b=>b.directoryBinding && b.chatArea && this.bindingRuntime(b)===runtime
        && this.queueBinding(account,b)===binding && b.target===runtime.remoteTarget() && b.cwd===runtime.data.cwd);
      if (!row || !row.targetVersion || !this.split?.enabled({computerId:account.computer.id, workspacePath:row.workspacePath,
        chatArea:row.chatArea,conversationId:row.conversationId,sessionId:runtime.data.cliSessionId,target:row.target,targetVersion:row.targetVersion})) return;
      return {account:hash(this.accountScope(row)),computerId:account.computer.id,binding,target:row.target,targetVersion:row.targetVersion,epoch:this.epoch};
    });
    this.releaseRuntime = () => { releaseFiles(); releaseQueue(); releaseDirectory(); releaseMain(); };
    context.subscriptions?.push(vscode.workspace.onDidGrantWorkspaceTrust?.(() => {
      if (!this.account || !this.artifactServer || !this.epoch) return;
      void this.provisionArtifactGrants().then(() => this.publish()).catch(() => { this.lastError = 'ARTIFACT_UNAVAILABLE'; });
    }) ?? { dispose() {} });
    this.workspaceSubscription = vscode.workspace.onDidChangeWorkspaceFolders?.(
      () => {
        this.disconnect();
        void this.restoreBindings()
          .then(() => this.start())
          .catch(() => {
            this.lastError = "WORKSPACE_CHANGED";
          });
      },
    ) ?? { dispose() {} };
  }
  /** Isolate login revocation per host workspace while reusing the global machine identity. */
  private accountKey(): string {
    return (
      ACCOUNT_KEY +
      "." +
      hash(
        this.context.storageUri?.fsPath ??
          this.context.extensionUri?.fsPath ??
          JSON.stringify(
            vscode.workspace.workspaceFolders?.map(
              (folder) => folder.uri.fsPath,
            ),
          ),
      )
    );
  }
  /** Keep the public guide route in sync without exposing the account or its service credentials. */
  private setAccount(account?: Account): void {
    if (this.account !== account) { this.subscriptionPanel?.dispose(); this.pairPanel?.dispose(); }
    if (!account || !this.account || ownerScope(account)!==ownerScope(this.account)) this.inactiveBindings=[];
    this.account = account;
    fileResults()?.refresh();
    setOfficeGuideRoute(remoteRouteForURL(account?.base));
  }
  /** Restore private credentials and only this workspace's explicitly selected bindings. */
  async initialize(): Promise<void> {
    const raw = await this.context.secrets.get(this.accountKey());
    if (this.disposed || !raw) return;
    const account = JSON.parse(raw) as Account;
    if (!account.token || account.expiresAt <= Date.now()) return;
    systemURL(account.base);
    this.setAccount(account);
    await this.restoreBindings();
    await this.start();
  }
  /** Import only this user/computer's grants, keeping the digest used by old queues.
   * A shared bucket (even an empty one after unbinding) supersedes both v1 buckets. */
  private savedBindings(account: Account, all: Record<string,Binding[]>): Binding[] {
    const key=ownerScope(account);
    if (Object.prototype.hasOwnProperty.call(all,key) || !remoteRouteForURL(account.base)) return all[key] ?? [];
    const rows:Binding[]=[];
    for (const legacyRoute of ['cn','global'] as const) {
      for (const row of all[ownerScope(account,legacyRoute)] ?? []) {
        if (row) rows.push({...row,legacyRoute});
      }
    }
    return rows;
  }
  /** Only grants for the same physical root and URI authority are usable. */
  private async restoreBindings(): Promise<void> {
    const account=this.account, generation=this.generation;
    this.bindings = [];
    this.inactiveBindings = [];
    if (!account) return;
    const roots = await folderRoots(vscode.workspace.workspaceFolders);
    const grants = new Map(roots.filter(root => owningFolder(roots, root.cwd)).map(({folder, cwd}) =>
      [folder.uri.with({path: vscode.Uri.file(cwd).path}).toString(), cwd]));
    if (this.disposed || this.generation !== generation || this.account!==account) return;
    const saved=this.savedBindings(account,this.context.workspaceState.get<Record<string,Binding[]>>(BINDINGS_KEY,{}));
    const slots=new Map<string,Binding[]>();
    for (const row of saved) {
      if (!row || typeof row.cwd!=='string' || grants.get(row.workspacePath)!==directoryKey(row.cwd) ||
          (row.chatArea && !['main','parallel'].includes(row.chatArea)) || typeof row.target!=='string' || !row.conversationId) continue;
      const slot=bindingSlot(row);
      const candidates=slots.get(slot) ?? [];
      if (!candidates.length || row.targetVersion>candidates[0].targetVersion) slots.set(slot,[row]);
      else if (row.targetVersion===candidates[0].targetVersion && !candidates.some(b=>b.target===row.target && b.conversationId===row.conversationId)) {
        candidates.push(row);
      }
    }
    const rows=[...slots.values()].flat();
    const normalize=(row:Binding)=>({...row,cwd:directoryKey(row.cwd),queueGrant:row.queueGrant ?? randomUUID()});
    for (const candidates of slots.values()) {
      if (candidates.length===1) this.bindings.push(normalize(candidates[0]));
      else this.inactiveBindings.push(...candidates.map(normalize));
    }
    if (rows.some(row=>!row.queueGrant)) await this.saveBindings();
  }
  /** The active connection URL never changes ownership; legacy seeds apply to old receipts only. */
  private accountScope(binding?: Binding): string {
    if (!this.account) throw Error('UNAUTHORIZED');
    return ownerScope(this.account,binding?.legacyRoute);
  }
  /** Save opt-in directory metadata only in extension storage, never project settings or Settings Sync. */
  private async saveBindings(): Promise<void> {
    const all = {
      ...this.context.workspaceState.get<Record<string, Binding[]>>(
        BINDINGS_KEY,
        {},
      ),
    };
    all[this.accountScope()] = [...this.bindings,...this.inactiveBindings];
    fileResults()?.refresh();
    await this.context.workspaceState.update(BINDINGS_KEY, all);
  }
  /** Retain command-palette presentation while chat actions inject an isolated Webview prompt adapter. */
  private nativePrompts(): OfficePrompts {
    return {
      assertActive() {},
      showInputBox: options => vscode.window.showInputBox(options),
      showQuickPick: async <T extends string | vscode.QuickPickItem>(items: readonly T[], options?: vscode.QuickPickOptions): Promise<T | undefined> => {
        const choices = items.map(item => ({ label: typeof item === "string" ? item : item.label, description: typeof item === "string" ? undefined : item.description, detail: typeof item === "string" ? undefined : item.detail, value: item }));
        const picked = await vscode.window.showQuickPick(choices, { ...options, canPickMany: false });
        return picked?.value;
      },
      showInformationMessage: (text, options, ...items) => vscode.window.showInformationMessage(text, options, ...items),
      showWarningMessage: (text, options, ...items) => options ? vscode.window.showWarningMessage(text, options, ...items) : vscode.window.showWarningMessage(text, ...items),
      showErrorMessage: text => vscode.window.showErrorMessage(text),
      showWorkspaceFolderPick: options => vscode.window.showWorkspaceFolderPick(options),
    };
  }
  /** Admit only one host mutation flow; other chat dialogs receive a safe busy response. */
  openOffice(context: RemoteOfficeContext = {}, ui: OfficePrompts = this.nativePrompts()): Promise<void> {
    if (this.officeOperation) return Promise.reject(new Error("REMOTE_OFFICE_BUSY"));
    const operation = this.showOffice(context, ui).finally(() => {
      if (this.officeOperation === operation) this.officeOperation = undefined;
    });
    this.officeOperation = operation;
    return operation;
  }
  /** Reuse a directory opt-in from either toolbar while keeping older chat-specific grants explicit. */
  private matchesContext(binding: Binding, context: RemoteOfficeContext): boolean {
    const area = context.chatArea || (context.conversationId ? "parallel" : "main");
    return binding.directoryBinding === true || binding.chatArea === area && binding.conversationId === (area === "main" ? "main" : context.conversationId);
  }
  /** Render non-secret business identities consistently in authorization and status dialogs. */
  private identityText(area: RemoteChatArea | undefined, conversationId: string, sessionId?: string): string {
    const labels = remoteOfficeLabels(this.manager.getResolvedUiLanguage());
    return [`${labels.area}: ${area === "main" ? labels.main : area === "parallel" ? labels.parallel : labels.legacy}`, `${labels.conversation}: ${conversationId}`, `${labels.session}: ${sessionId || labels.notInitialized}`].join("\n");
  }
  /** Provision signing keys for server-confirmed directory bindings; never expand legacy chat-only access.
   * Preserve an existing signed index on upgrade, and use a fresh generation if its secret was lost.
   * A changed account, binding set or trust state invalidates unfinished provisioning.
   */
  private async provisionArtifactGrants(): Promise<void> {
    const account = this.account, bindings = this.bindings, generation = this.generation;
    const current = () => !this.disposed && this.generation === generation && this.account === account &&
      !!account && account.expiresAt > Date.now() && vscode.workspace.isTrusted && bindings === this.bindings;
    if (!current()) return;
    const directories = new Map<string, Binding[]>();
    for (const b of bindings) {
      if (b.directoryBinding !== true) continue;
      const group = directories.get(b.workspacePath) ?? [];
      group.push(b); directories.set(b.workspacePath, group);
    }
    const updates = new Map<Binding, string>();
    for (const group of directories.values()) {
      let sharedGrant: string | undefined;
      const missing: Binding[] = [];
      for (const binding of group) {
        const id = binding.artifactOptIn;
        if (id && await this.context.secrets.get('artifact.key.' + id)) sharedGrant = id;
        else missing.push(binding);
      }
      if (!current()) return;
      if (!missing.length) continue;
      if (!sharedGrant) {
        sharedGrant = randomUUID();
        await this.context.secrets.store('artifact.key.' + sharedGrant, randomUUID() + randomUUID());
      }
      for (const binding of missing) updates.set(binding, sharedGrant);
    }
    if (!current() || !updates.size) return;
    for (const [binding, id] of updates) binding.artifactOptIn = id;
    await this.saveBindings();
  }

  /** Construct an index only for a trusted directory binding, rechecking the grant after secret reads. */
  private async artifactIndex(binding:Binding,runtime:RemoteRuntime){
    const account=this.account, grant=binding.artifactOptIn, generation=this.generation;
    const check=()=>{if(!binding.directoryBinding||!account||!grant||this.disposed||this.generation!==generation||this.account!==account||account.expiresAt<=Date.now()||!this.bindings.includes(binding)||binding.artifactOptIn!==grant||binding.cwd!==runtime.data.cwd||this.bindingRuntime(binding)!==runtime||runtime.remoteTarget()!==binding.target||!vscode.workspace.isTrusted)throw Error('STALE_TARGET');};check();
    const key=await this.context.secrets.get('artifact.key.'+grant);check();if(!key)throw Error('NOT_FOUND');return {index:new ArtifactIndex(binding.cwd,this.artifactScope(binding),key,check,binding.cwd),check};
  }
  /** Keep independent grants and conversations separate across account, route and target changes. */
  private artifactScope(b:Binding){return hash(JSON.stringify([this.accountScope(b),b.artifactOptIn,b.workspacePath,b.chatArea,b.conversationId,b.target,b.targetVersion]));}
  /** Capture original tool output locally; never invoke the network simply because a screenshot was taken. */
  async captureArtifact(runtime:RemoteRuntime,event:ArtifactEvent){const binding=this.bindings.find(b=>b.directoryBinding&&b.artifactOptIn&&this.bindingRuntime(b)===runtime&&runtime.data.cwd===b.cwd&&runtime.remoteTarget()===b.target);if(!binding)return;const {index}=await this.artifactIndex(binding,runtime);if(await index.capture(event))notifyRemoteChange();}
  /** Serve only a controller request for this exact, still-enabled desktop binding. */
  private async artifactFrame(f:any){const binding=this.bindings.find(b=>b.directoryBinding&&b.artifactOptIn&&bindingScope(b)===bindingScope(f)&&b.target===f.target&&b.targetVersion===f.targetVersion&&this.artifactScope(b)===f.grant);const runtime=binding&&this.bindingRuntime(binding),a=this.account;if(!binding||!runtime||!a||a.computer.id!==f.computerId||this.epoch!==f.epoch)return;const {index,check}=await this.artifactIndex(binding,runtime);await serveArtifact(a,f,index,()=>{check();if(this.epoch!==f.epoch||Date.now()>f.deadline)throw Error('STALE_TARGET');});}
  /** Derive the same host-only binding digest for desktop admission and authenticated viewer requests. */
  private queueBinding(account: Account, binding: Binding): string {
    return hash(JSON.stringify([identitySeed(account.base,binding.legacyRoute),account.userId,account.computer.id,account.computer.identityVersion,
      binding.queueGrant,bindingScope(binding),binding.target,binding.targetVersion]));
  }
  /** Resolve the exact original directory or legacy scope; a local record alone never grants dispatch. */
  private activeQueueBinding(runtime:RemoteRuntime):string|undefined {
    const a=this.account;
    if(!a || this.disposed || a.expiresAt<=Date.now() || !vscode.workspace.isTrusted || !runtime.remoteQueueReady?.())return;
    const b=this.bindings.find(row=>row.queueGrant && this.bindingRuntime(row)===runtime && row.cwd===runtime.data.cwd
      && row.target===runtime.remoteTarget() && !this.conflicts.has(bindingScope(row)));
    return b && this.queueBinding(a,b);
  }
  /** Resolve the trusted directory's exact runtime without relying on which editor happens to have focus. */
  private directoryQueueBinding(runtime: RemoteRuntime): string | undefined {
    const account = this.account;
    if (!account || this.disposed || account.expiresAt <= Date.now() || !vscode.workspace.isTrusted) return;
    const binding = this.bindings.find(b => b.directoryBinding === true && b.chatArea && b.queueGrant
      && b.cwd === runtime.data.cwd && b.conversationId === runtime.data.conversationId && this.bindingRuntime(b) === runtime
      && b.target === runtime.remoteTarget() && !this.conflicts.has(bindingScope(b)));
    return binding && this.queueBinding(account,binding);
  }
  /** Resolve only the registered owner of the saved conversation, never the focused UI. */
  private bindingRuntime(binding: Binding): RemoteRuntime | undefined {
    return binding.chatArea === "main" ? mainRemoteRuntime : remoteRuntime(binding.conversationId);
  }
  /** Open only the current account’s subscription panel, closing it on account changes. */
  private showSubscription(ui: OfficePrompts): void {
    ui.assertActive();
    const account = this.account;
    if (!account || account.expiresAt <= Date.now()) throw new Error('UNAUTHORIZED');
    if (this.subscriptionPanel) {
      this.subscriptionPanel.reveal();
      return;
    }
    const panel = openSubscriptionPanel(account, this.manager.getResolvedUiLanguage(), () => !this.disposed && this.account === account, this.context.extensionUri);
    this.subscriptionPanel = panel;
    panel.onDidDispose(() => { if (this.subscriptionPanel === panel) this.subscriptionPanel = undefined; });
  }
  /** Present a one-use account QR on the authenticated route. A workspace, if present, is only a landing preference. */
  private async pairAccount(account: Account, ui: OfficePrompts, hint?: Binding): Promise<void> {
    ui.assertActive();
    const route = remoteRouteForURL(account.base);
    if (!route) throw new Error('INVALID_REMOTE_ROUTE');
    if (this.pairPanel) { this.pairPanel.reveal(); return; }
    await showPairLogin(account, hint, route, this.manager.getResolvedUiLanguage(),
      () => !this.disposed && this.account === account && account.expiresAt > Date.now(), panel => {
        this.pairPanel = panel;
        panel.onDidDispose(() => { if (this.pairPanel === panel) this.pairPanel = undefined; });
      });
  }

  /** Offer account actions when the invoking window has no bound conversation, without creating or starting one. */
  private async showUnboundAccount(account: Account, context: RemoteOfficeContext, ui: OfficePrompts, canBind: boolean): Promise<void> {
    const lang=this.manager.getResolvedUiLanguage(), labels=remoteOfficeLabels(lang), pair=pairLabels(lang)[0];
    const route=remoteRouteForURL(account.base);
    const files=fileLabels(lang).title;
    const action=await ui.showInformationMessage(`${labels.computer}: ${account.computer.name}\n${labels.system}: ${account.base}\n${labels.unbound}`, {modal:true,boundRoute:route},
      ...(route?[pair]:[]), ...(canBind?[labels.bind]:[]), labels.manage, files);
    ui.assertActive();
    if(this.account!==account || account.expiresAt<=Date.now())return;
    if(action===files)await manageFiles(ui,lang,fileAssistantAuthorization());
    else if(action===pair && route)await this.pairAccount(account,ui);
    else if(action===labels.bind && canBind)await this.setup(context,ui);
    else if(action===labels.manage)await this.manage(context,ui);
  }
  /** Show account-level mobile sign-in regardless of chat readiness; only binding management resolves a target. */
  private async showOffice(context: RemoteOfficeContext, ui: OfficePrompts): Promise<void> {
    const lang = this.manager.getResolvedUiLanguage();
    const labels = remoteOfficeLabels(lang);
    const files = fileLabels(lang).title;
    try {
      // No account or directory grant is needed to turn off the global assistant.
      if (ui.login && fileAssistantAuthorization() && (!this.account || this.account.expiresAt<=Date.now())) {
        const login=(remoteLabels[lang] || remoteLabels.en)[0];
        const action=await ui.showQuickPick([login,labels.manage,files],{title:labels.title});
        if (action===files) return await manageFiles(ui,lang,fileAssistantAuthorization());
        if (action===labels.manage) return await this.manage(context,ui);
        if (action!==login) return;
      }
      const folders = vscode.workspace.workspaceFolders ?? [];
      if (!folders.length || (context.chatArea === 'main' && context.cwd === '')) {
        const account = await this.loginAccount(ui);
        if (account) await this.showUnboundAccount(account,context,ui,false);
        return;
      }
      const signedIn=this.account && this.account.expiresAt>Date.now()?this.account:undefined;
      if(signedIn && !context.cwd && folders.length>1){await this.showUnboundAccount(signedIn,context,ui,true);return;}
      const requested = context.cwd ? await physicalDirectory(context.cwd).catch(()=>undefined) : undefined;
      const available = await folderRoots(folders);
      const selected = context.cwd ? (requested && available.some(item => item.cwd === requested) ? owningFolder(available,requested)?.folder : undefined)
        : available.length === 1 ? available[0].folder : available.length ? await ui.showWorkspaceFolderPick({ placeHolder: labels.directory }) : undefined;
      if (!selected) {
        if(signedIn)await this.showUnboundAccount(signedIn,context,ui,false);
        else if(context.cwd)await ui.showWarningMessage(labels.noWorkspace);
        return;
      }
      ui.assertActive();
      const root = await workspaceURI(selected);
      if (owningFolder(available, root.cwd)?.cwd !== root.cwd || (requested && requested !== root.cwd)) return;
      const scoped = { ...context, cwd: root.cwd };
      const account = await this.loginAccount(ui);
      if (!account) return;
      ui.assertActive();
      const desiredArea = context.chatArea || (context.conversationId ? 'parallel' : 'main');
      const binding = this.bindings.find(item => item.workspacePath === root.workspacePath && item.chatArea === desiredArea && item.conversationId === (desiredArea === 'main' ? 'main' : context.conversationId))
        ?? this.bindings.find(item => item.workspacePath === root.workspacePath && this.matchesContext(item, scoped));
      if (!binding) { await this.showUnboundAccount(account, scoped, ui, true); return; }
      const runtime = this.bindingRuntime(binding);
      const ready = runtime?.data.cwd === binding.cwd && runtime.remoteTarget() === binding.target && runtime.remoteReady() && vscode.workspace.isTrusted;
      const phase = this.socket?.readyState !== 1 || !this.epoch ? 'disconnected' : this.conflicts.has(bindingScope(binding)) ? 'registering' : 'connected';
      const state = [
        `${labels.title}: ${labels.bound}`,
        binding.directoryBinding ? labels.directoryAccess : this.identityText(binding.chatArea, binding.conversationId, runtime?.remoteTarget() === binding.target ? runtime.data.cliSessionId : binding.sessionId),
        `${labels.computer}: ${account.computer.name}`,
        `${labels.directory}: ${root.cwd}`,
        `${labels.system}: ${account.base}`,
        labels[phase],
        ready ? labels.ready : labels.unavailable,
      ].join("\n");
      const route = remoteRouteForURL(account.base);
      const pairLabel = pairLabels(lang)[0];
      const subscription = subscriptionLabel(lang);
      const action = await ui.showInformationMessage(state, { modal: true, boundRoute: route }, labels.manage, files, labels.website, ...(route ? [pairLabel] : []), subscription, labels.copyDiagnostics);
      if (action === files) return await manageFiles(ui,lang,fileAssistantAuthorization());
      if (action === labels.copyDiagnostics) {
        ui.assertActive();
        // Construct from allowlisted metadata, never copy the status dialog (it contains a path and device name).
        const version = this.context.extension?.packageJSON.version;
        await vscode.env.clipboard.writeText(JSON.stringify({ version: typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) ? version : 'unknown', phase, at: new Date().toISOString(), code: phase === 'registering' ? 'RECEIVER_CONFLICT' : phase === 'disconnected' ? 'OFFLINE' : 'OK' }));
        return;
      }
      if (action === subscription) {
        if (this.account === account) this.showSubscription(ui);
        return;
      }
      if(action===pairLabel && route){
        await this.pairAccount(account, ui, binding.directoryBinding ? binding : undefined);
        return;
      }
      if (action === labels.manage) await this.manage(scoped, ui);
      else if (action === labels.website) await vscode.env.openExternal(vscode.Uri.parse(account.base));
    } catch (error) {
      if (error instanceof OfficeCancelled) return;
      const code = officeErrorCode(error);
      await ui.showErrorMessage(labels.title + ": " + code, code);
    }
  }
  /** Manage this host's binding and explicit identity recovery without altering sibling folders' live credentials. */
  async manage(context: RemoteOfficeContext = {}, ui: OfficePrompts = this.nativePrompts()): Promise<void> {
    const l =
      remoteLabels[this.manager.getResolvedUiLanguage()] || remoteLabels.en;
    try {
      const account = this.account;
      const pair = pairLabels(this.manager.getResolvedUiLanguage())[0];
      const subscription = subscriptionLabel(this.manager.getResolvedUiLanguage());
      const lang=this.manager.getResolvedUiLanguage(), files=fileLabels(lang).title;
      const switchRoute=routeSwitchLabels(lang).title;
      const action = await ui.showQuickPick(
        account && account.expiresAt > Date.now() ? [l[11], ...(remoteRouteForURL(account.base)?[switchRoute,pair]:[]), l[12], l[13], l[14], l[19], l[5], subscription,files] : [l[0],files],
        {
          title: [l[0], this.account?.computer.name, this.lastError]
            .filter(Boolean)
            .join(" · "),
        },
      );
      if (!action) return;
      if (action===files) return await manageFiles(ui,lang,fileAssistantAuthorization());
      if (action === l[0]) {
        const signedIn = await this.loginAccount(ui);
        if (signedIn) {
          if (this.bindings.length) await this.showOffice(context,ui);
          else await this.showUnboundAccount(signedIn,context,ui,!!vscode.workspace.workspaceFolders?.length);
        }
        return;
      }
      if (action === switchRoute && account) {
        if (await this.switchRoute(account,ui,lang)) await this.showOffice(context,ui);
        return;
      }
      if (action === pair && account) { await this.pairAccount(account,ui); return; }
      if (action === subscription) {
        if (this.account === account) this.showSubscription(ui);
        return;
      }
      if (action === l[12]) {
        await vscode.env.openExternal(vscode.Uri.parse(this.account!.base));
        return;
      }
      if (action === l[13]) {
        ui.assertActive();
        await this.logout();
        return;
      }
      if (action === l[14]) {
        await this.unbind(context, ui);
        return;
      }
      if (action === l[5]) {
        if (!account || this.account !== account) throw new OfficeCancelled();
        const a = account;
        const hasReceipts = () => this.awaitingReceipts.size > 0 || !!this.journal?.pending().length;
        if (hasReceipts()) throw new Error('UNRESOLVED_TASK');
        ui.assertActive();
        this.disconnect(); // Fence new admissions, then drain any already-admitted dispatch before retiring its owner.
        const generation = this.generation;
        const current = () => !this.disposed && this.generation === generation && this.account === a;
        try {
          await this.dispatching;
          if (!current()) throw new OfficeCancelled();
          if (hasReceipts()) throw new Error('UNRESOLVED_TASK');
          ui.assertActive();
          try { await remoteRequest(a.base, 'auth/logout', {}, a); }
          catch (error) {
            const status = (error as {statusCode?: number})?.statusCode;
            if (!(error instanceof Error && ((status === 401 && error.message === 'UNAUTHORIZED') ||
                (status === 403 && error.message === 'COMPUTER_AUTH_REQUIRED')))) throw error;
            // Explicitly rejected credentials cannot revoke a session. Continue local recovery, not a remote-success claim.
          }
        } catch (error) {
          if (current() && this.journal) void this.resumeConnection(a, generation, this.bindings).catch(() => {});
          throw error;
        }
        if (!current()) throw new OfficeCancelled();
        await this.context.secrets.delete(this.accountKey());
        if (!current()) throw new OfficeCancelled();
        await forgetMachine(this.context, a.base, a.userId, undefined, a.computer);
        if (!current()) throw new OfficeCancelled();
        this.setAccount();
        this.bindings = [];
        ui.assertActive();
        await this.setup(context, ui, remoteRouteForURL(a.base));
        return;
      }
      if (action === l[19]) {
        const name = await ui.showInputBox({
          title: l[19],
          value: this.account!.computer.name,
        });
        if (name) {
          ui.assertActive();
          await remoteRequest(
            this.account!.base,
            "computers/" + this.account!.computer.id,
            { name },
            this.account,
            "PATCH",
          );
          this.account!.computer.name = name;
          await this.saveAccount();
        }
        return;
      }
      await this.setup(context, ui);
    } catch (error) {
      if (error instanceof OfficeCancelled) return;
      const code = officeErrorCode(error);
      await ui.showErrorMessage(l[18] + ": " + code, code);
    }
  }
  /** Preflight a selected official host without changing the current binding or sending a machine secret. */
  private async computers(base:string,token:string):Promise<{items:ComputerSummary[];enrollment:boolean}> {
    const items:ComputerSummary[]=[];
    let after='';
    for (;;) {
      const page=await remoteRequest<{items:ComputerSummary[];nextAfter?:string;hostEnrollmentV1?:boolean}>(base,
        'computers'+(after?'?after='+encodeURIComponent(after):''),undefined,{token});
      if (!Array.isArray(page?.items)) throw Error('INVALID_RESPONSE');
      items.push(...page.items);
      if (!page.nextAfter) return {items,enrollment:page.hostEnrollmentV1===true};
      if (typeof page.nextAfter!=='string' || page.nextAfter<=after) throw Error('INVALID_RESPONSE');
      after=page.nextAfter;
    }
  }

  /** The user's picker changes only this host's transport. Old socket ACKs never authorize a new connection. */
  private async switchRoute(account:Account,ui:OfficePrompts,lang:string):Promise<boolean> {
    const current=remoteRouteForURL(account.base);
    if (!current || this.account!==account) return false;
    const labels=remoteRouteLabels(lang), copy=routeSwitchLabels(lang);
    const other=current==='cn'?'global':'cn';
    const choice=await ui.showQuickPick([
      {label:labels[current],route:current,description:copy.current},
      {label:labels[other],route:other}
    ] as const,{title:copy.title});
    if (!choice) return false;
    const base=remoteRouteURL(choice.route);
    const busy=()=>this.stopping.size || this.restarting.size || this.queueEdits.size || this.bindings.some(b=>{
      const runtime=this.bindingRuntime(b);
      return runtime && (runtime.remoteBusy() || runtime.remotePreparing?.() || runtime.remoteWaitingApproval());
    });
    const generation=this.generation, bindings=this.bindings;
    const check=()=>{
      ui.assertActive();
      if (this.disposed || this.generation!==generation || this.account!==account || this.bindings!==bindings) throw new OfficeCancelled();
      if (account.expiresAt<=Date.now()) throw Error('UNAUTHORIZED');
    };
    check();
    if (base===account.base && this.socket?.readyState===1 && this.epoch) return true;
    if (busy()) {await ui.showWarningMessage(copy.busy);return false;}
    const {items:computers}=await this.computers(base,account.token);
    check();
    if (!computers.some(c=>c.id===account.computer.id && c.identityVersion===account.computer.identityVersion)) {
      throw Error('COMPUTER_AUTH_REQUIRED');
    }
    if (busy()) {await ui.showWarningMessage(copy.busy);return false;}
    const next={...account,base};
    this.disconnect();
    const stopped=this.generation;
    try {
      await Promise.all([this.registering,this.selecting,this.dispatching,this.queueRequests,this.publishing]);
      await this.journal?.flush();
      ui.assertActive();
      if (this.disposed || this.generation!==stopped || this.account!==account || this.bindings!==bindings) throw new OfficeCancelled();
      if (busy()) throw Error('BUSY');
      if (account.expiresAt<=Date.now()) throw Error('UNAUTHORIZED');
      await this.context.secrets.store(this.accountKey(),accountRecord(next));
      if (this.disposed || this.generation!==stopped || this.account!==account) return false;
      this.setAccount(next);
      await this.start();
      return this.account===next && !this.disposed;
    } catch (error) {
      // Failed preflight never disconnects. A permanent registration failure after cutover
      // must not strand the next activation on the rejected route.
      if (!this.disposed && this.account===next) {
        await this.context.secrets.store(this.accountKey(),accountRecord(account));
        if (!this.disposed && this.account===next) this.setAccount(account);
      }
      if (!this.disposed && this.account===account) await this.start();
      throw error;
    }
  }

  /** Give this installation its own identity. Without one, remote access keeps working under the older rules. */
  private async enroll(a:Account,password?:string):Promise<void> {
    const issue=async(proof?:string)=>{
      a.host=await enrollHost(a,proof);
      await saveHostInstance(this.context,a.base,a.userId,a.host);
    };
    try {await issue();}
    catch (error) {
      if (!(error instanceof Error) || !['HOST_EXISTS','HOST_CHALLENGE_EXPIRED'].includes(error.message)) throw error;
      // Another window of this installation may be enrolling as well. It saves the credential right after the reply.
      for (let i=0;i<4 && !a.host;i++) {
        await new Promise(resolve=>setTimeout(resolve,250));
        a.host=await loadHostInstance(this.context,a.base,a.userId,a.computer);
      }
      if (!a.host && password) await issue(password);
    }
  }

  /** A refused credential is never presented twice. Another window may have saved its replacement already. */
  private async renewHost(a:Account):Promise<void> {
    const refused=a.host;
    a.host=undefined;
    if (refused) await forgetHostInstance(this.context,a.base,a.userId,refused);
    a.host=await loadHostInstance(this.context,a.base,a.userId,a.computer);
    if (!a.host) await this.enroll(a).catch(()=>{});
  }

  /** Authenticate independently of computer binding; a recovery return keeps its selected public route. */
  private async loginAccount(ui: OfficePrompts, recoveryRoute?: 'cn' | 'global'): Promise<Account | undefined> {
    const language = this.manager.getResolvedUiLanguage();
    const l = remoteLabels[language] || remoteLabels.en;
    if (this.account && this.account.expiresAt <= Date.now()) {
      // Expired credentials are cleared locally even when the server no longer accepts logout.
      await this.logout().catch(() => {});
    }
    if (!this.account) {
      // A language change never migrates a live account; new logins default by the current UI language.
      const originalRoute = this.unresolvedAccountScope
        ? remoteRouteForURL(this.context.globalState.get<string>("remoteWorkspace.lastBase")) : undefined;
      const defaultRoute = originalRoute || recoveryRoute || defaultRemoteRoute(language);
      const routes = remoteRouteLabels(language);
      const remembered = await readRememberedLogin(this.context);
      ui.assertActive();
      const reg = registrationLabels(language);
      const credentials = ui.login ? await ui.login(defaultRoute, l, routes, remembered, language) : undefined;
      if (ui.login && !credentials) return;
      const route = credentials?.route ?? (await ui.showQuickPick(
        [defaultRoute, defaultRoute === "cn" ? "global" : "cn"].map(key => ({ label: key === "cn" ? routes.cn : routes.global, route: key })),
        { title: routes.title },
      ))?.route;
      if (!route) return;
      const base = systemURL(remoteRouteURL(route));
      let register = credentials?.register === true, recover = credentials?.recover === true;
      if (!ui.login) {
        const intent = await ui.showQuickPick([
          {label:reg[8],action:'login'}, ...(!this.unresolvedAccountScope ? [{label:reg[0],action:'register'}] : []),
          {label:recoveryLabels(language).forgot,action:'recover'},
        ],{title:l[0]});
        if (!intent) return;
        register = intent.action === 'register'; recover = intent.action === 'recover';
      }
      if (recover) {
        const mailbox = await recoverPassword(base, credentials?.email || remembered?.email || '', ui, language, l[2]);
        if (!mailbox) return;
        await forgetRememberedLogin(this.context, mailbox);
        ui.assertActive(); await ui.showInformationMessage(recoveryLabels(language).resetDone, {modal:true});
        // Recovery is not a login. Begin a fresh prompt with no password taken from the recovery form.
        ui.assertActive(); return this.loginAccount(ui, route === 'cn' ? 'cn' : 'global');
      }
      if (register && this.unresolvedAccountScope) throw new Error('RELOGIN_ORIGINAL_ACCOUNT_REQUIRED');
      const emailInput = credentials?.email ?? await ui.showInputBox({ title: l[2], value: register ? undefined : remembered?.email });
      if (!emailInput) return;
      const email = emailInput.trim();
      const password = credentials?.password ?? await ui.showInputBox({ title: l[3], password: true, ignoreFocusOut: true,
        validateInput: v => !v ? recoveryLabels(language).passwordRequired : register && (Buffer.byteLength(v)<12 || Buffer.byteLength(v)>1024) ? reg[4] : undefined,
        value: !register && remembered?.email.toLowerCase() === email.toLowerCase() ? remembered.password : undefined });
      if (!password) return;
      if (register) {
        if (!ui.login) {
          const repeat = await ui.showInputBox({title:reg[2],password:true,ignoreFocusOut:true,validateInput:v=>v===password?undefined:reg[3]});
          if (!repeat || repeat !== password) return;
        }
        if (!await verifyRegistration(base,email,password,ui,reg,language)) return;
      }
      ui.assertActive();
      const session = await remoteRequest<{
        userId: string;
        token: string;
        expiresAt: number;
      }>(base, "auth/login", { email, password, kind: "extension" });
      ui.assertActive();
      // Authentication success, not successful computer recovery, defines the last remembered account.
      await rememberLogin(this.context, { email, password });
      const { items: list, enrollment } = await this.computers(base, session.token);
      ui.assertActive();
      let computer = await reusableMachine(this.context, base, session.userId, list);
      ui.assertActive();
      if (!computer && this.unresolvedAccountScope)
        throw new Error("RESTORE_ORIGINAL_COMPUTER_REQUIRED");
      const pairing = pairingCopy(language);
      let related: ComputerSummary | undefined;
      if (!computer) {
        // Recovering another product's record would sign that product out. It can only be linked.
        const others = enrollment ? linkable(list) : [];
        const selected = await ui.showQuickPick(
          [
            { label: l[4], id: "" },
            ...(others.length ? [{ label: pairing.link, description: others.map(item => item.name).join(", "), id: "", link: true }] : []),
            ...list.filter(item => !others.includes(item)).map((item) => ({
              label: item.name,
              description: item.id.slice(0, 10),
              detail: item.lastSeen
                ? new Date(item.lastSeen).toLocaleString()
                : undefined,
              id: item.id,
            })),
          ],
          { title: l[0] },
        );
        if (!selected) return;
        if ("link" in selected) {
          related = others.length === 1 ? others[0]
            : (await ui.showQuickPick(others.map(item => ({ label: item.name, description: item.id.slice(0, 10), item })), { title: pairing.choose }))?.item;
          if (!related) return;
        }
        if (selected.id) {
          // Another window may have saved this host's credential while the computer picker was open.
          const latest = await reusableMachine(this.context, base, session.userId, list);
          if (latest?.id === selected.id) computer = latest;
          else {
            if (list.find(item => item.id === selected.id)?.online) throw new Error("LOCAL_COMPUTER_CREDENTIAL_REQUIRED");
            if ((await ui.showWarningMessage(l[7], { modal: true }, l[8])) !== l[8]) return;
            ui.assertActive();
            computer = await remoteRequest<Machine>(
              base,
              "computers/" + selected.id + "/recover",
              { confirmed: true },
              { token: session.token },
            );
          }
        } else {
          const name = await ui.showInputBox({
            title: l[6],
            ...(related ? { prompt: pairing.choose, value: `${related.name} · VS Code`.slice(0, 64) } : {}),
            validateInput: (value) =>
              !value.trim() || value.trim().length > 64 ? l[6] : undefined,
          });
          if (!name) return;
          ui.assertActive();
          computer = await remoteRequest<Machine>(
            base,
            "computers",
            { name, requestID: randomUUID() },
            { token: session.token },
          );
        }
      }
      if (this.unresolvedAccountScope && this.unresolvedAccountScope !== ownerScope({base,userId:session.userId,computer}))
        throw new Error("RELOGIN_ORIGINAL_ACCOUNT_REQUIRED");
      await saveMachine(this.context, base, session.userId, computer);
      ui.assertActive();
      const signedIn: Account = { ...session, base, computer };
      this.setAccount(signedIn);
      await this.saveAccount();
      await this.context.globalState.update("remoteWorkspace.lastBase", base);
      if (enrollment) {
        signedIn.host = await loadHostInstance(this.context, base, session.userId, computer);
        if (!signedIn.host) await this.enroll(signedIn, password).catch(() => {});
      }
      if (related) {
        // The login and the new record are already saved. A refused link leaves two separate records, not a failed login.
        try {
          if (!signedIn.host) throw new Error("HOST_PROOF_REQUIRED");
          await relateComputer(signedIn, related.id, true, password, ui, language);
        } catch (error) {
          ui.assertActive();
          await ui.showWarningMessage(pairing.notLinked(officeErrorCode(error)), { modal: true });
        }
      }
      await this.restoreBindings();
      // A login from the status panel need not be followed by a new binding gesture.
      if (this.bindings.length || this.inactiveBindings.length) await this.start();
    }
    return this.account;
  }
  /** Rebind only the invoking directory after login; an explicit recovery defaults to the original service route. */
  private async setup(context: RemoteOfficeContext = {}, ui: OfficePrompts = this.nativePrompts(), recoveryRoute?: 'cn' | 'global'): Promise<void> {
    const language = this.manager.getResolvedUiLanguage();
    const l = remoteLabels[language] || remoteLabels.en;
    const requested = context.cwd ? await physicalDirectory(context.cwd) : undefined;
    const candidates = await folderRoots(vscode.workspace.workspaceFolders);
    const folder = requested
      ? (candidates.some(item => item.cwd === requested) ? owningFolder(candidates, requested)?.folder : undefined)
      : await ui.showWorkspaceFolderPick({ placeHolder: l[17] });
    if (!vscode.workspace.isTrusted) {
      await ui.showWarningMessage(remoteOfficeLabels(this.manager.getResolvedUiLanguage()).untrusted);
      return;
    }
    if (!folder) return;
    const root = await workspaceURI(folder);
    if (owningFolder(candidates, root.cwd)?.cwd !== root.cwd || (requested && requested !== root.cwd)) return;
    ui.assertActive();
    const account=await this.loginAccount(ui, recoveryRoute);
    if (!account) return;
    const chatArea = context.chatArea || (context.conversationId ? "parallel" : "main");
    const runtime = chatArea === "main" ? mainRemoteRuntime : context.conversationId ? remoteRuntime(context.conversationId) : undefined;
    if (!runtime || runtime.data.cwd !== root.cwd) throw new Error("TARGET_UNAVAILABLE");
    const identity = { chatArea, conversationId: runtime.data.conversationId };
    // A directory opt-in covers both tabs, but one tab can never donate its version or queue grant to the other.
    const sameArea=[...this.bindings,...this.inactiveBindings].filter(b=>b.workspacePath===root.workspacePath && b.chatArea===chatArea);
    const existing=sameArea.find(b=>b.conversationId===identity.conversationId && b.target===runtime.remoteTarget())
      ?? sameArea.find(b=>b.conversationId===identity.conversationId) ?? sameArea.find(b=>b.directoryBinding);
    const target=runtime.remoteTarget(), generation=this.generation;
    const current=()=>this.account===account && !this.disposed && this.generation===generation && vscode.workspace.isTrusted &&
      runtime.remoteTarget()===target && runtime.data.cwd===root.cwd && runtime.data.conversationId===identity.conversationId;
    const details = remoteOfficeLabels(this.manager.getResolvedUiLanguage()).directoryAccess;
    if ((await ui.showWarningMessage(l[9] + "\n\n" + details, { modal: true }, l[10])) !== l[10]) return;
    if (existing && existing.target !== runtime.remoteTarget()) {
      const label = remoteOfficeLabels(this.manager.getResolvedUiLanguage());
      if ((await ui.showWarningMessage(label.replace + "\n\n" + details, { modal: true }, l[20])) !== l[20]) return;
    }
    const binding: Binding = {
      directoryBinding: true,
      queueGrant: existing?.queueGrant ?? randomUUID(),
      legacyRoute: existing?.legacyRoute,
      followLeft: chatArea === 'parallel' && getLeftChatView()?.session.activeId === runtime.data.conversationId,
      ...(existing?.directoryBinding && existing.artifactOptIn ? {artifactOptIn:existing.artifactOptIn} : {}),
      ...root,
      ...identity,
      sessionId: runtime.data.cliSessionId,
      target: runtime.remoteTarget(),
      targetVersion: existing
        ? existing.target === runtime.remoteTarget()
          ? existing.targetVersion
          : existing.targetVersion + 1
        : 1,
    };
    ui.assertActive();
    if (!current()) throw Error('STALE_TARGET');
    try {
      await this.ensure(binding,true).catch(async error => {
        if (!(error instanceof Error) || !SETTLED_HERE.includes(error.message) || !account.host || !current()) throw error;
        await settleDirectory(account,root,{chatArea,conversationId:binding.conversationId,target:binding.target,targetVersion:binding.targetVersion},ui,language);
        if (!current()) throw Error('STALE_TARGET');
      });
    }
    catch (error) {
      if (!(error instanceof Error) || error.message!=='STALE_TARGET' || !current()) throw error;
      // Only an explicit bind can repair a missing or outdated version, never an automatic reconnect.
      const known=await this.registeredTargets(account,[binding],current);
      const row=known.get(bindingScope(binding));
      if (!row || row.targetVersion<=binding.targetVersion) throw error;
      ui.assertActive();
      if (row.target!==binding.target) {
        const labels=remoteOfficeLabels(language);
        if ((await ui.showWarningMessage(labels.replace+'\n\n'+details,{modal:true},l[20]))!==l[20]) return;
      }
      ui.assertActive();
      if (!current()) throw Error('STALE_TARGET');
      binding.targetVersion=row.targetVersion+(row.target===binding.target?0:1);
      await this.ensure(binding,true);
    }
    if (this.account!==account || this.disposed || this.generation!==generation) return;
    // Once explicit registration commits, retain its local evidence even if the modal was just closed.
    this.inactiveBindings=this.inactiveBindings.filter(item=>bindingSlot(item)!==bindingSlot(binding) && bindingScope(item)!==bindingScope(binding));
    this.bindings = this.bindings
      .filter(item => bindingScope(item)!==bindingScope(binding) &&
        !(item.directoryBinding && item.workspacePath===binding.workspacePath && item.chatArea===binding.chatArea))
      .concat(binding);
    await this.saveBindings();
    await this.start();
    await ui.showInformationMessage(l[15], { modal: false });
  }
  /** Store the account token separately from non-secret machine identity metadata. */
  private async saveAccount(): Promise<void> {
    if (!this.account) return;
    await this.context.secrets.store(this.accountKey(), accountRecord(this.account));
    if (this.account)
      await this.context.globalState.update(
        "remoteWorkspace.computer." +
          hash(this.account.base + this.account.userId),
        { id: this.account.computer.id, name: this.account.computer.name },
      );
  }
  /** Ensure only an explicitly saved computer/path/target identity is registered remotely. */
  private async ensure(binding: Binding, confirmed = false, previous?: Binding): Promise<void> {
    const a = this.account!;
    const register = async () => remoteRequest<{hostEnrollmentV1?: boolean}>(
      a.base,
      "workspaces/ensure",
      {
        // How this volume compares names matters only for a new grant, and only a verified product may report it.
        ...(confirmed && a.host ? { root: await describeWorkspaceRoot(binding) } : {}),
        directoryBinding: binding.directoryBinding,
        computerID: a.computer.id,
        confirmed,
        ...(previous ? { previous: { conversationId: previous.conversationId, target: previous.target, targetVersion: previous.targetVersion, epoch: this.epoch } } : {}),
        workspacePath: binding.workspacePath,
        chatArea: binding.chatArea,
        conversationId: binding.chatArea ? binding.conversationId : undefined,
        sessionId: binding.chatArea ? binding.sessionId : undefined,
        target: binding.target,
        targetVersion: binding.targetVersion,
      },
      a,
    );
    const receipt = await register().catch(async error => {
      if (!(error instanceof Error) || error.message !== 'HOST_PROOF_REQUIRED' || !a.host) throw error;
      await this.renewHost(a);
      return register();
    });
    this.hostEnrollment = receipt?.hostEnrollmentV1 === true;
  }
  /** Initialize durable receipts and coalesce live progress without starving updates or replaying prompts. */
  private async start(): Promise<void> {
    if (this.disposed || !this.account) return;
    this.disconnect();
    this.reconnectAttempts = 0;
    const a = this.account, generation = this.generation, bindings = this.bindings;
    const directory=hash(this.context.storageUri?.fsPath ?? JSON.stringify(this.context.workspaceState.get(BINDINGS_KEY, {})));
    const journalFile=(scope:string)=>path.join(this.context.globalStorageUri.fsPath,'remote-workspace',scope,directory,'commands.json');
    const legacy=remoteRouteForURL(a.base) ? [journalFile(ownerScope(a,'cn')),journalFile(ownerScope(a,'global'))] : [];
    const journal=new CommandJournal(journalFile(this.accountScope()),legacy);
    await journal.load();
    a.host ??= await loadHostInstance(this.context,a.base,a.userId,a.computer).catch(()=>undefined);
    if (this.disposed || this.generation!==generation || this.account!==a || this.bindings!==bindings) return;
    this.journal=journal;
    await this.resumeConnection(a, generation, bindings);
  }
  /** A conflicting pair of old route records must not race to overwrite the live directory. */
  private async registeredTargets(a:Account,rows:Binding[],current:()=>boolean):Promise<Map<string,PresenceRow>> {
    const targets=new Map<string,PresenceRow>();
    let after='';
    do {
      const page=await remoteRequest<{items:PresenceRow[];nextAfter?:string}>(a.base,
        'workspaces'+(after?'?after='+encodeURIComponent(after):''),undefined,a);
      if (!current()) throw new OfficeCancelled();
      if (!Array.isArray(page?.items)) throw Error('INVALID_RESPONSE');
      for (const row of page.items) {
        if (row.computerId!==a.computer.id || !Number.isSafeInteger(row.targetVersion) || row.targetVersion<1) continue;
        for (const binding of rows) {
          if (bindingScope(row)===bindingScope(binding) && !!row.directoryBinding===!!binding.directoryBinding) targets.set(bindingScope(row),row);
        }
      }
      if (!page.nextAfter) break;
      if (typeof page.nextAfter!=='string' || page.nextAfter<=after) throw Error('INVALID_RESPONSE');
      after=page.nextAfter;
    } while (current());
    return targets;
  }

  /** Retry only directory verification, never journal loading or command dispatch. */
  private async resumeConnection(a: Account, generation: number, bindings: Binding[]): Promise<void> {
    const current = () => !this.disposed && this.account === a && this.generation === generation && this.bindings === bindings;
    const accepted:Binding[]=[], rejected:Binding[]=[];
    let refusal='';
    try {
      const candidates=[...bindings];
      if (this.inactiveBindings.length) {
        const known=await this.registeredTargets(a,this.inactiveBindings,current);
        if (!current()) return;
        for (const binding of this.inactiveBindings) {
          const row=known.get(bindingScope(binding));
          if (row && row.target===binding.target && row.targetVersion===binding.targetVersion) candidates.push(binding);
          else rejected.push(binding);
        }
      }
      for (const binding of candidates) {
        if (!current()) return;
        try { await this.ensure(binding); accepted.push(binding); }
        catch (error) {
          if (!(error instanceof Error) || !['STALE_TARGET','BIND_CONFIRM_REQUIRED','UNRESOLVED_TASK',...DIRECTORY_REFUSALS].includes(error.message)) throw error;
          if (DIRECTORY_REFUSALS.includes(error.message)) refusal=error.message;
          rejected.push(binding);
        }
      }
    } catch (error) {
      if (!current()) return;
      if (!(error instanceof Error) || !(error.message === 'REMOTE_TRANSPORT_ERROR' || error.message === 'REMOTE_TIMEOUT' || temporaryStatus((error as {statusCode?: number}).statusCode))) throw error;
      this.lastError = 'REMOTE_TRANSPORT_ERROR';
      this.scheduleReconnect(() => { void this.resumeConnection(a, generation, bindings).catch(() => { if (current()) this.lastError = 'REMOTE_BINDING_UNAVAILABLE'; }); });
      return;
    }
    if (!current()) return;
    if (rejected.length || this.inactiveBindings.length) {
      const activeSlots=new Set(accepted.map(bindingSlot));
      this.inactiveBindings=rejected.filter(b=>!activeSlots.has(bindingSlot(b)));
      this.bindings=bindings=accepted;
      if (!accepted.length) {this.lastError=refusal || 'REMOTE_BINDING_UNAVAILABLE';return;}
    }
    // An upgraded extension enrolls once here, after the controller has answered. It changes no binding.
    if (!a.host && this.hostEnrollment) await this.enroll(a).catch(()=>{});
    if (!current()) return;
    // Restore and new setup both reach this point only after the controller confirms the saved directories.
    await this.provisionArtifactGrants().catch(() => { this.lastError = 'ARTIFACT_UNAVAILABLE'; });
    if (this.disposed || this.account !== a || this.generation !== generation || this.bindings !== bindings) return;
    this.unsubscribe = onRemoteChange(change => {
      if (change) {
        const owner = change.owner === 'main' ? mainRemoteRuntime : change.owner;
        if (this.split) {
          const scheduled = this.split.change(owner, change.reason === 'final');
          // Tool names also drive workspace status. Plain text and usage never
          // need to renew every binding's queue lease or resend task receipts.
          if (scheduled && (change.reason === 'content' || change.reason === 'usage')) return;
          if (!scheduled && !this.bindings.some(b => this.bindingRuntime(b) === owner)) return;
        } else if (change.reason !== 'tool' && change.reason !== 'usage') return;
      }
      if (this.debounce) return;
      this.debounce = setTimeout(() => { this.debounce = undefined; void this.publish(); }, Math.max(250, this.bindings.length * 600));
    });
    this.timer = setInterval(() => {
      this.forceStatus = true;
      this.retryConflictsOnPublish = this.conflicts.size > 0;
      void this.publish();
    }, 60000);
    this.connect();
  }
  /** Schedule exactly one generation-fenced retry; authentication and revocation never enter this path. */
  private scheduleReconnect(retry: () => void): void {
    const generation = this.generation, account = this.account;
    if (this.disposed || this.reconnect || !account || (!this.bindings.length && !this.inactiveBindings.length) || account.expiresAt <= Date.now()) return;
    const delay = Math.min(60000, 5000 * 2 ** Math.min(this.reconnectAttempts++, 4)) + Math.random() * 2000;
    this.socketDiagnostics?.retry(delay);
    this.reconnect = setTimeout(() => {
      this.reconnect = undefined;
      if (!this.disposed && this.generation === generation && this.account === account && account.expiresAt > Date.now() && (this.bindings.length || this.inactiveBindings.length)) retry();
    }, delay);
  }
  /** Establish one authenticated socket; transient handshake failures share the close retry policy. */
  private connect(): void {
    if (this.disposed || !this.account || !this.bindings.length) return;
    const generation = ++this.generation;
    const socket = remoteSocket(this.account);
    this.budget = FrameBudget.forSession(this.account);
    this.budget.attach();
    const diagnostics = new RemoteSocketDiagnostics(socket);
    this.socketDiagnostics = diagnostics;
    this.socket = socket;
    socket.on("message", (bytes: Buffer) => {
      if (this.disposed || generation !== this.generation || this.socket !== socket || bytes.length > FRAME_BYTES) return;
      let frame: any;
      try {
        frame = JSON.parse(bytes.toString("utf8"));
      } catch {
        return;
      }
      if (frame.type === "hello") {
        this.reconnectAttempts = 0;
        this.artifactServer=frame.artifactPreview===true;
        this.queueServer = frame.remoteQueueV1 === true && typeof frame.connectionId === 'string'
          && frame.identityVersion === this.account?.computer.identityVersion;
        this.queueAuthority.reset();
        this.fileResultServer=frame.fileResultV1===true;
        this.splitServer=frame.splitRecordsV1===true;
        this.unifiedQueue = this.queueServer && frame.unifiedQueueV1===true;
        this.modelServer = this.queueServer && frame.remoteModelsV1 === true;
        this.flowServer = this.queueServer && frame.remoteTaskFlowV1 === true;
        this.resultsServer = this.unifiedQueue && frame.remoteResultsV1 === true;
        this.recentResultsServer = this.resultsServer && frame.recentResultsV1 === true;
        this.forceNextServer = this.unifiedQueue && frame.queueForceNextV1 === true;
        this.continueItemServer = this.unifiedQueue && frame.queueContinueItemV1 === true;
        this.queueConnection = this.queueServer ? frame.connectionId : '';
        diagnostics.hello(frame.connectionId);
        this.resetTranscripts();
        if (typeof frame.epoch !== 'string' || !frame.epoch || !this.account) { socket.close(); return; }
        this.epoch = frame.epoch;
        this.seq = 0;
        this.transcriptDiagnostics = new TranscriptDiagnostics(frame.connectionId);
        const account = this.account;
        if (this.splitServer || this.fileResultServer) {
          this.split = new SplitPublisher(this.epoch, {
            diagnostics: this.transcriptDiagnostics,
            wait: kind => this.budget.wait(kind), nextSeq: () => ++this.seq,
            secrets: () => this.projectionSecrets(account), send: (value, kind) => this.send(value,kind),
            refresh: scope => { this.sentStatuses.delete(scope); this.sentSnapshots.delete(scope); void this.publish(); },
            failure: code => { this.lastError = code; },
          });
        }
        this.uploadedImages.clear();
        this.imageFailures.clear();
        this.conflicts.clear();
        this.ownershipRead = undefined;
        this.hostRenewed = false;
        this.retryConflictsOnPublish = false;
        this.lastError = "";
        fileResults()?.refresh();
        if (this.fileResultServer) this.releaseFileWatch=fileResults()?.watch(() => {
          // Expiry and catalog revocation may arrive without another model or UI event.
          if (this.epoch && generation === this.generation && !this.disposed) void this.publish();
        });
        void this.publish();
      } else if (frame.type === 'records.saved') {
        if (this.split?.reply(frame) && this.lastError === 'TRANSCRIPT_RETRY') this.lastError = '';
      } else if (frame.type === 'queue.registered') {
        if(this.unifiedQueue)this.queueAuthority.registered(frame);
      } else if (frame.type === 'queue.saved') {
        if(this.unifiedQueue)void this.queueAuthority.saved(frame).catch(()=>{this.lastError='QUEUE_OUTCOME_UNKNOWN';});
      } else if (frame.type === 'queue.request' || frame.type === 'queue.preview' || frame.type === 'queue.detach') {
        this.queueRequests = this.queueRequests.then(() => this.receiveQueueFrame(frame,generation)).catch(() => {});
      } else if (frame.type === 'run.saved') {
        const journal = this.journal, entry = journal?.get(String(frame.runId));
        if (journal && entry?.kind === 'run' && bindingScope({...entry,workspacePath:entry.path})===bindingScope(frame)) void journal.put({...entry,acked:true}).catch(()=>{});
      } else if (frame.type === "question.answer") {
        this.selecting = this.selecting.then(() => this.answerQuestionFrame(frame, generation)).catch(() => {});
      } else if (frame.type === "chat.select") {
        this.selecting = this.selecting.then(() => this.selectChat(frame, generation)).catch(() => {});
      } else if(frame.type==='artifact.request'){ void this.artifactFrame(frame).catch(()=>{});
      } else if (frame.type === "task.stop") {
        void this.stopFrame(frame, generation);
      } else if (frame.type === "task.restart") {
        void this.restartFrame(frame, generation);
      } else if (frame.type === "task.dispatch") {
        this.dispatching = this.dispatching
          .then(() => this.dispatch(frame as Dispatch, generation))
          .catch(() => {});
      } else if (
        frame.type === "task.resultSaved" ||
        frame.type === "task.resolved"
      ) {
        const journal = this.journal;
        const entry = journal?.get(String(frame.commandId));
        if (
          entry &&
          journal &&
          (frame.type === 'task.resolved' || (frame.status === entry.status && frame.seq === entry.seq) ||
            (frame.status === undefined && frame.seq === undefined && entry.status !== 'unknown')) &&
          bindingScope({ workspacePath: frame.workspacePath, chatArea: frame.chatArea, conversationId: frame.conversationId }) === bindingScope({ ...entry, workspacePath: entry.path })
        ) {
          // A new dispatch may follow this ACK immediately; clear the old runtime reservation before admitting it.
          this.dispatching = this.dispatching.then(async () => {
            if (generation !== this.generation || this.journal !== journal) return;
            const latest = journal.get(entry.id);
            if (!latest || latest.seq !== entry.seq || latest.status !== entry.status) return;
            await journal.put({ ...latest, acked: true });
            if (generation !== this.generation || this.journal !== journal) return;
            this.awaitingReceipts.delete(entry.id);
            if (!this.awaitingReceipts.size) this.unresolvedAccountScope = undefined;
            remoteRuntime(entry.target.split(":")[0])?.acknowledgeRemote(entry.id);
            notifyRemoteChange();
          }).catch(() => {});
        }
      } else if (frame.type === "workspace.revoked") {
        this.queueAuthority.invalidate(frame);
        this.releaseQueueEdits();
        const revokedBinding=(binding:Binding)=>frame.directoryBinding ? binding.workspacePath === frame.workspacePath : bindingScope(binding) === bindingScope(frame);
        this.inactiveBindings=this.inactiveBindings.filter(binding=>!revokedBinding(binding));
        this.bindings = this.bindings.filter(binding => {
          const revoked = revokedBinding(binding);
          if (revoked) this.dropTranscript(bindingScope(binding));
          return !revoked;
        });
        void this.saveBindings();
      } else if (frame.type === "error") {
        const code = String(frame.code);
        if (frame.recordsVersion === undefined && typeof frame.workspacePath === 'string' && !frame.commandId &&
            ['INVALID_RECORD','INVALID_IMAGE','SNAPSHOT_TOO_LARGE'].includes(code)) {
          this.transcriptDiagnostics?.legacy(frame, code);
        }
        if (frame.recordsVersion !== undefined && !['COMPUTER_AUTH_REQUIRED','UNAUTHORIZED'].includes(code)) {
          if (!this.split?.reply(frame)) return;
          if (!['RECEIVER_CONFLICT','STALE_TARGET','NOT_FOUND','FORBIDDEN'].includes(code)) return;
        } else if (frame.workspacePath && !frame.commandId && code === 'INTERNAL_ERROR') {
          this.sentStatuses.delete(bindingScope(frame));
          this.retryPublication('status');
        }
        if (frame.workspacePath && ['STALE_TARGET','NOT_FOUND','RECEIVER_CONFLICT','FORBIDDEN','DIRECTORY_OWNED'].includes(code)) {
          this.queueAuthority.invalidate(frame);
          this.dropTranscript(bindingScope(frame));
        } else if (typeof frame.workspacePath === 'string' && !frame.commandId) {
          // A legacy peer has no positive record ACK. Clear its optimistic digest on rejection.
          const scope = bindingScope(frame), rejected = this.sentSnapshots.get(scope);
          if (rejected && ['INVALID_RECORD','INVALID_IMAGE','SNAPSHOT_TOO_LARGE'].includes(code)) this.rejectedLegacy.set(scope,rejected);
          this.sentSnapshots.delete(scope);
          this.sentStatuses.delete(scope);
        }
        this.lastError = code;
        if (code === 'RECEIVER_CONFLICT' && typeof frame.workspacePath === 'string') {
          const scope = bindingScope(frame);
          if (this.bindings.some(binding => bindingScope(binding) === scope)) {
            if (!this.conflicts.has(scope)) diagnostics.binding('receiver_conflict');
            this.conflicts.set(scope, {});
            this.sentSnapshots.delete(scope); // The controller may have rejected the initial snapshot too.
          }
        }
        if (["COMPUTER_AUTH_REQUIRED", "UNAUTHORIZED"].includes(code))
          this.disconnect();
      }
    });
    socket.on(
      "unexpected-response",
      (_request: unknown, response: { statusCode?: number }) => {
        if (generation !== this.generation) return;
        this.lastError = 'REMOTE_HTTP_' + response.statusCode;
        if (response.statusCode === 403 && this.account?.host && !this.hostRenewed) {
          // Only the product credential may be outdated. Renew it once and reconnect; a refused login still ends here.
          this.hostRenewed = true;
          void this.renewHost(this.account).catch(() => {});
          socket.close();
          return;
        }
        if (!temporaryStatus(response.statusCode)) { this.disconnect(); return; }
        // ws delegates rejected upgrades to this listener; closing aborts the handshake.
        socket.close();
      },
    );
    socket.on("error", () => {});
    socket.on("close", () => {
      if (generation !== this.generation || this.socket !== socket) return;
      this.epoch = "";
      this.resetTranscripts();
      this.queueAuthority.reset();this.unifiedQueue=false;this.fileResultServer=false;fileResults()?.disconnect();
      this.queueConnection = '';
      this.queueServer = false;
      this.modelServer = false; this.flowServer = false; this.resultsServer = false; this.recentResultsServer = false; this.forceNextServer = false; this.continueItemServer = false;
      this.releaseQueueEdits();
      this.budget.detach();
      this.socket = undefined;
      this.scheduleReconnect(() => this.connect());
    });
  }
  private dropTranscript(scope: string): void {
    this.transcriptDiagnostics?.remove(scope);
    this.split?.remove(scope);
    this.sentStatuses.delete(scope);
    this.sentSnapshots.delete(scope);
    this.rejectedLegacy.delete(scope);
    for (const b of this.waitingImages.keys()) if (bindingScope(b) === scope) this.waitingImages.delete(b);
  }
  private resetTranscripts(): void {
    this.transcriptDiagnostics = undefined;
    this.releaseFileWatch?.(); this.releaseFileWatch=undefined;
    this.split?.close(); this.split = undefined;
    this.sentSnapshots.clear(); this.sentStatuses.clear();
    this.rejectedLegacy.clear(); this.waitingImages.clear();
    this.forceStatus = false;
    if (this.limitedRetry) clearTimeout(this.limitedRetry);
    this.limitedRetry = undefined;
  }
  /** Rebuild status/legacy data from the current owner, never replay an old control frame. */
  private retryPublication(kind: FrameClass): void {
    if (this.disposed || this.limitedRetry || !this.epoch) return;
    this.limitedRetry = setTimeout(() => {
      this.limitedRetry = undefined;
      if (!this.disposed && this.epoch) void this.publish();
    }, Math.max(1000, this.budget.wait(kind)));
    this.limitedRetry.unref?.();
  }
  /** All application sends share the same login budget. Socket admission is not persistence. */
  private send(value: unknown, kind: FrameClass = 'control'): SendResult {
    const socket = this.socket;
    if (socket?.readyState !== 1 || !this.epoch) return 'offline';
    const raw = JSON.stringify(value);
    const bytes = Buffer.byteLength(raw);
    const diagnostics = this.transcriptDiagnostics;
    const result = this.writeFrame(socket, raw, bytes, kind);
    if (diagnostics && isSnapshotFrame(value)) diagnostics.snapshot(value, bytes, result);
    return result;
  }
  private writeFrame(socket: SocketLike, raw: string, bytes: number, kind: FrameClass): SendResult {
    if (bytes > FRAME_BYTES) { this.lastError = 'FRAME_TOO_LARGE'; return 'oversize'; }
    if (socket.bufferedAmount > 512 * 1024) {
      this.lastError = 'REMOTE_BACKPRESSURE';
      socket.close(); return 'failed';
    }
    if (!this.budget.take(kind)) {
      if (kind !== 'snapshot' && kind !== 'final') this.retryPublication(kind);
      if (kind === 'control') this.lastError = 'REMOTE_FRAME_LIMIT';
      return 'limited';
    }
    try { socket.send(raw); return 'sent'; }
    catch {
      this.lastError = 'REMOTE_TRANSPORT_ERROR';
      socket.close(); return 'failed';
    }
  }
  private cachedCompletion(message: ChatMessage, binding: Binding) {
    let entry = this.imageCompletions.get(message);
    if (!entry || entry.text !== message.text) {
      entry = { text: message.text, key: randomUUID(), value: imageCompletion(message) };
      this.imageCompletions.set(message, entry);
      if (entry.value || message.text?.startsWith('[image-generation-result]\n')) {
        this.transcriptDiagnostics?.image(binding, entry.value?.images);
      }
    }
    return entry;
  }
  /** Project cached image envelopes immediately; at most two uploads run outside status/result publication. */
  private projectImages(message: ChatMessage, binding: Binding, account: Account, generation: number,
    selected?: () => boolean, changed = notifyRemoteChange): RemoteImageRecord | undefined {
    if (message.role !== 'user' || message.pending) return undefined;
    const entry = this.cachedCompletion(message, binding);
    const result = entry.value;
    if (!result) return undefined;
    const images: RemoteImage[] = [];
    let unavailable = false;
    for (const [index, image] of result.images.entries()) {
      if (!image.src.startsWith('data:')) { images.push(image); continue; }
      const key = hash(JSON.stringify([generation, bindingScope(binding), binding.target, binding.targetVersion, entry.key, index]));
      const cached = this.uploadedImages.get(key);
      if (cached) { images.push(cached); continue; }
      unavailable = true;
      const failure = this.imageFailures.get(key);
      // The existing heartbeat revisits visible images; no per-image timers or stale-grant uploads.
      if (this.imageJobs.has(key) || (failure && Date.now() < failure.retryAfter)) continue;
      if (this.imageJobs.size >= 2) {
        if (selected) this.waitingImages.set(binding,changed);
        continue;
      }
      /** Reject stale uploads without sending their references into a changed account or conversation. */
      const current = () => !this.disposed && generation === this.generation && this.account === account && this.bindings.includes(binding)
        && this.bindingRuntime(binding)?.remoteTarget() === binding.target && entry.text === message.text
        && !this.conflicts.has(bindingScope(binding)) && (!selected || selected());
      const diagnostics = this.transcriptDiagnostics, attempts = (failure?.attempts ?? 0) + 1;
      const job = Promise.resolve().then(async () => {
        if (!current()) return;
        diagnostics?.upload(binding, 'started', attempts);
        try {
          const uploaded = await uploadRemoteImage(account, binding, image.src, image.mimeType);
          if (current()) {
            diagnostics?.upload(binding, 'uploaded', attempts, 200);
            this.imageFailures.delete(key);
            this.uploadedImages.set(key, uploaded);
            if (this.uploadedImages.size > 320) this.uploadedImages.delete(this.uploadedImages.keys().next().value!);
          } else diagnostics?.upload(binding, 'discarded', attempts);
        } catch (error) {
          if (current()) {
            const retry = error instanceof Error && error.message === 'IMAGE_OUTPUT_UNAVAILABLE' && attempts < 3;
            diagnostics?.upload(binding, retry ? 'retry' : 'failed', attempts, error instanceof Error ? (error as {statusCode?:number}).statusCode : undefined);
            this.imageFailures.set(key, { attempts, retryAfter: retry ? Date.now() + 5000 * 2 ** (attempts - 1) : Infinity });
          } else diagnostics?.upload(binding, 'discarded', attempts);
        }
      }).finally(() => {
        this.imageJobs.delete(key);
        if (current()) changed();
        // One owner can occupy both slots. Wake the next waiting binding even
        // if the previous upload completed after its source left the window.
        const next = this.waitingImages.entries().next().value;
        if (next) { this.waitingImages.delete(next[0]); next[1](); }
      });
      this.imageJobs.set(key, job);
    }
    return { text: result.text + (unavailable ? '\nIMAGE_OUTPUT_UNAVAILABLE' : ''), images };
  }
  /** Coalesce repeated invalidations into one active pass and one latest follow-up, never a growing promise queue. */
  private publish(): Promise<void> {
    this.publishDirty = true;
    if (this.publishActive) return this.publishing;
    this.publishActive = true;
    this.publishing = Promise.resolve().then(async () => {
      try {
        while (this.publishDirty && !this.disposed) {
          this.publishDirty = false;
          await this.publishLatest();
          // Yield to cancellation, CLI output and transport callbacks before another pass.
          if (this.publishDirty) await new Promise<void>(resolve => setImmediate(resolve));
        }
      } finally { this.publishActive = false; }
    });
    return this.publishing;
  }
  /** Check only after a status probe. The controller has no status ACK; its authenticated
   * workspace list exposes the accepted connection epoch and sequence. A ping or a quiet
   * socket is not proof that we own a binding. Late reads cannot revive a revoked binding. */
  private async confirmStatusProbes(probes: Map<string, StatusProbe>, account: Account, generation: number, epoch: string): Promise<void> {
    if (this.ownershipRead || !probes.size) return;
    const read = this.ownershipRead = {};
    const current = () => this.ownershipRead === read && !this.disposed && this.generation === generation && this.epoch === epoch && this.account === account;
    let after = '', restored = false;
    try {
      do {
        const page = await remoteRequest<{items: PresenceRow[]; nextAfter: string}>(account.base,
          'workspaces' + (after ? '?after=' + encodeURIComponent(after) : ''), undefined, account);
        if (!current() || !Array.isArray(page?.items)) return;
        for (const row of page.items) {
          if (!row || row.computerId !== account.computer.id || row.online !== true || row.statusEpoch !== epoch) continue;
          const scope = bindingScope(row), probe = probes.get(scope);
          if (!probe || !this.bindings.includes(probe.binding) || this.conflicts.get(scope) !== probe.marker ||
              row.target !== probe.binding.target || row.targetVersion !== probe.binding.targetVersion ||
              !Number.isSafeInteger(row.statusSeq) || row.statusSeq < probe.marker.firstProbeSeq!) continue;
          this.conflicts.delete(scope);
          probes.delete(scope);
          restored = true;
          this.socketDiagnostics?.binding('ownership_restored');
        }
        if (typeof page.nextAfter !== 'string' || page.nextAfter <= after) break;
        after = page.nextAfter;
      } while (probes.size && current());
    } catch { /* Keep the conflict; the next normal heartbeat can confirm the same epoch. */ }
    finally {
      if (current() && restored) {
        if (!this.conflicts.size && this.lastError === 'RECEIVER_CONFLICT') this.lastError = '';
        void this.publish();
      }
      if (this.ownershipRead === read) this.ownershipRead = undefined;
    }
  }

  /** Register exactly the runtime observed in this authorized area. Queue competing selections and
   * keep the committed version as the base for a subsequent rapid switch, never replaying input. */
  private registerArea(grant: Binding, area: RemoteChatArea, runtime: RemoteRuntime, current: () => boolean, followLeft: boolean): Promise<Binding> {
    const target = runtime.remoteTarget();
    const action = this.registering.then(async () => {
      if (!current() || runtime.remoteTarget() !== target || runtime.data.cwd !== grant.cwd || !vscode.workspace.isTrusted) throw Error('STALE_TARGET');
      if (this.inactiveBindings.some(b=>b.workspacePath===grant.workspacePath && b.chatArea===area)) throw Error('STALE_TARGET');
      const previous = this.bindings.find(b => b.workspacePath === grant.workspacePath && b.chatArea === area);
      const changed = previous && (previous.target !== target || previous.conversationId !== runtime.data.conversationId);
      const binding: Binding = { ...grant, chatArea: area, conversationId: runtime.data.conversationId, sessionId: runtime.data.cliSessionId,
        target, targetVersion: previous ? previous.targetVersion + (changed ? 1 : 0) : 1, followLeft,
        queueGrant: previous?.queueGrant ?? randomUUID(), legacyRoute: previous?.legacyRoute };
      // Preserve the exact grant (including older optional fields) for a no-op confirmation.
      const unchanged = previous && !changed && previous.directoryBinding && previous.sessionId === binding.sessionId && !!previous.followLeft === followLeft && previous.artifactOptIn === binding.artifactOptIn;
      await this.ensure(unchanged ? previous : binding, false, changed && previous.directoryBinding ? previous : undefined);
      if (!current()) throw Error('STALE_TARGET');
      if (unchanged) return previous;
      if (previous) this.dropTranscript(bindingScope(previous));
      this.bindings = this.bindings.filter(item => item !== previous).concat(binding);
      this.dropTranscript(bindingScope(binding));
      await this.saveBindings();
      return binding;
    });
    this.registering = action.then(() => {}, () => {});
    return action;
  }

  /** Follow desktop context changes without opening a view, starting a CLI or broadening any directory grant. */
  private async followDesktop(generation: number, account: Account): Promise<void> {
    if (!vscode.workspace.isTrusted) return;
    for (const grant of this.bindings) {
      if (!grant.directoryBinding || !grant.chatArea || this.conflicts.has(bindingScope(grant))) continue;
      const current = () => generation === this.generation && account === this.account && !!this.epoch && this.bindings.includes(grant);
      const left = grant.chatArea === 'parallel' ? getLeftChatView()?.session.activeId : undefined;
      const followLeft = !!grant.followLeft || !!left && left === grant.conversationId;
      const runtime = followLeft && left ? remoteRuntime(left) : this.bindingRuntime(grant);
      if (!current() || !runtime || runtime.data.cwd !== grant.cwd || (runtime.remoteTarget() === grant.target && !!grant.followLeft === followLeft)) continue;
      try { await this.registerArea(grant, grant.chatArea, runtime, current, followLeft); }
      catch (error) { if (current()) this.lastError = error instanceof Error ? error.message : 'REMOTE_TRANSPORT_ERROR'; }
    }
  }

  /** Reuse the existing transcript redaction inputs for on-demand desktop queue projections. */
  private async projectionSecrets(a: Account): Promise<string[]> {
    const secrets = [a.token, a.computer.credential, ...(a.host ? [a.host.credential] : [])];
    for (const provider of this.manager.listProviders()) {
      const configured = await this.manager.getProviderWithSecret(provider.id);
      if (configured?.apiKey) secrets.push(configured.apiKey);
      for (const { key: name, value } of configured?.customHeaders || []) {
        if (typeof value === 'string' && !['content-type', 'accept', 'user-agent'].includes(name.toLowerCase())) secrets.push(value, value.replace(/^(?:Bearer|Basic)\s+/i, ''));
      }
    }
    const imageService = getImageService();
    if (imageService) {
      const imageConfig = await imageService.config.read();
      if (imageConfig.secretRef) {
        const key = await this.context.secrets.get(imageConfig.secretRef);
        if (key) secrets.push(key);
      }
    }
    return secrets;
  }

  /** Re-check the exact runtime and session both at projection and after asynchronous uploads. */
  private queueTranscript(publisher: SplitPublisher, route: TranscriptRoute, runtime: RemoteRuntime,
    binding: Binding, account: Account, generation: number, fileGrant?:string): void {
    const scope=bindingScope(binding), area=binding.chatArea, ledger=fileResults();
    const current = () => !this.disposed && this.split === publisher && this.generation === generation && this.account === account
      && account.expiresAt > Date.now() && vscode.workspace.isTrusted && this.bindings.includes(binding)
      && !this.conflicts.has(scope) && publisher.enabled(route) && binding.targetVersion === route.targetVersion
      && this.bindingRuntime(binding) === runtime && runtime.data.cwd === binding.cwd && runtime.remoteTarget() === route.target
      && (!area || runtime.data.cliSessionId === route.sessionId) && this.sentStatuses.get(scope)?.fileGrant === fileGrant;
    const files = fileGrant && ledger && area ? async () => {
      const anchors=placements(runtime.data.messages);
      if (!anchors.length) return [];
      const view=await ledger.list(runtime,area,anchors,current,fileGrant);
      if (!view.current()) {
        if (current()) this.retryPublication('status');
        throw Error('FILE_SCOPE_CHANGED');
      }
      return view.rows;
    } : undefined;
    const synced=fileGrant && ledger && area ? (ids:readonly string[])=>ledger.synced(runtime,area,fileGrant,ids,current) : undefined;
    publisher.register({route, runtime, current, fileGrant, files, synced, project:(secrets, envelope, rows) => {
      const index=rows.length ? indexFiles(rows,secrets) : undefined;
      if (!this.splitServer) return {snapshot:{records:this.mixedRecords(binding,runtime,account,generation,secrets,index)}};
      const select = () => selectTranscriptSlots(runtime.data.messages, secrets, message => this.cachedCompletion(message, binding).value,index);
      const selected = select();
      const generated = new Map<string, RemoteImageRecord>();
      for (const message of selected.imageSources) {
        const result = this.projectImages(message, binding, account, generation,
          () => current() && select().imageSources.includes(message), () => { publisher.change(runtime); });
        if (result) generated.set(message.id, result);
      }
      return projectSplitSnapshot(selected, secrets, generated, envelope);
    }});
  }
  private mixedRecords(binding: Binding, runtime: RemoteRuntime, account: Account, generation: number, secrets: string[], files?:FileIndex) {
    const generated = new Map<string, RemoteImageRecord>();
    for (const message of runtime.data.messages.slice(-20)) {
      const result = this.projectImages(message, binding, account, generation);
      if (result) generated.set(message.id, { ...result, images: result.images.filter(image => image.src.startsWith('/workspace/api/v1/') || !!publicImageUrl(image.src, secrets)) });
    }
    return visibleRecords(runtime.data.messages, generated, secrets, files);
  }
  /** Unnegotiated and withdrawn bindings use the original mixed projection, without v1 fields. */
  private publishLegacy(binding: Binding, runtime: RemoteRuntime, account: Account, generation: number, secrets: string[]): void {
    const scope = bindingScope(binding);
    const records = this.mixedRecords(binding,runtime,account,generation,secrets);
    const fingerprint = hash(JSON.stringify([binding.target,binding.targetVersion,runtime.data.cliSessionId,records]));
    if (this.sentSnapshots.get(scope) === fingerprint) return;
    if (this.rejectedLegacy.get(scope) === fingerprint) {
      this.transcriptDiagnostics?.suppressedLegacy(binding);
      return;
    }
    this.rejectedLegacy.delete(scope);
    if (this.split) {
      const ids = new Set<string>();
      for (const record of records) {
        if (!record.id || Buffer.byteLength(record.id)>128 || ids.has(record.id) || (record.images?.length ?? 0)>16) {
          this.transcriptDiagnostics?.invalidLegacy(binding);
          this.lastError = 'TRANSCRIPT_INVALID'; return;
        }
        ids.add(record.id);
      }
    }
    const result = this.send({ type:'records.snapshot', computerId:account.computer.id, workspacePath:binding.workspacePath,
      chatArea:binding.chatArea, conversationId:binding.chatArea ? binding.conversationId : undefined,
      target:binding.target, targetVersion:binding.targetVersion, seq:++this.seq, records }, 'legacy');
    if (result === 'sent') this.sentSnapshots.set(scope,fingerprint);
    else if (result === 'oversize') this.lastError = 'TRANSCRIPT_TOO_LARGE';
  }
  /** Manual queue reads share the normal status projection, but never follow a different
   * desktop, flush transcripts/receipts, or consume a pending heartbeat for other areas. */
  private async publishLatest(probe?: {binding:Binding; current():boolean}): Promise<boolean> {
    const generation = this.generation, epoch = this.epoch, publisher = this.split;
    const forceStatus = !!probe || this.forceStatus;
    const probeConflicts = !probe && this.retryConflictsOnPublish;
    if (!probe) this.forceStatus = this.retryConflictsOnPublish = false;
    const account = this.account;
    const current = () => !this.disposed && generation === this.generation && this.account === account && !!epoch
      && this.epoch === epoch && publisher === this.split && (!probe || probe.current());
    const journal = this.journal;
    let published = false;
    await Promise.resolve().then(async () => {
        if (!current() || !account || !journal || account.expiresAt <= Date.now()) return;
        const a = account;
        const secrets = await this.projectionSecrets(a);
        if (!current()) return;
        if (!probe) await this.followDesktop(generation, account);
        if (!current()) return;
        const probes = new Map<string, StatusProbe>();
        for (const binding of probe ? [probe.binding] : this.bindings) {
          if (!current()) return;
          if (!this.bindings.includes(binding)) continue;
          const scope = bindingScope(binding), conflict = this.conflicts.get(scope);
          if (conflict && !probeConflicts) continue;
          const runtime = this.bindingRuntime(binding),
            same =
              runtime?.data.cwd === binding.cwd &&
              runtime.remoteTarget() === binding.target;
          const route: TranscriptRoute = {
            computerId: a.computer.id,
            workspacePath: binding.workspacePath,
            chatArea: binding.chatArea,
            conversationId: binding.chatArea ? binding.conversationId : undefined,
            sessionId: binding.chatArea ? same ? runtime.data.cliSessionId : binding.sessionId : undefined,
            target: binding.target,
            targetVersion: binding.targetVersion,
          };
          const eligible = !!publisher && !!same && !conflict && vscode.workspace.isTrusted && publisher.enabled(route);
          const split = this.splitServer && eligible;
          if (publisher && (!same || !vscode.workspace.isTrusted || conflict)) this.dropTranscript(scope);
          let fileGrant:string|undefined;
          if (eligible && this.fileResultServer && binding.directoryBinding && binding.chatArea && route.sessionId && runtime) {
            const live=()=>current() && this.bindings.includes(binding) && !this.conflicts.has(scope) && this.bindingRuntime(binding)===runtime
              && binding.targetVersion===route.targetVersion && runtime.remoteTarget()===route.target && runtime.data.cwd===binding.cwd
              && runtime.data.cliSessionId===route.sessionId && this.directoryQueueBinding(runtime)===this.queueBinding(a,binding);
            if (live()) {
              try {fileGrant=await fileResults()?.channel(runtime,binding.chatArea,live);}
              catch { /* Withdraw the previous proof if the local catalog is unavailable. */ }
              if (!live()) { if (current()) this.retryPublication('status'); continue; }
            }
          }
          // Sample the run and version together, after any asynchronous grant check.
          if (!current()) return;
          const runId = same && vscode.workspace.isTrusted ? runtime.remoteRunID?.() || "" : "";
          const running = !!same && ((runtime.remoteTurnBusy?.() ?? runtime.remoteBusy()) || this.stopping.has(runtime) || !!runId);
          const ready = !!same && runtime.remoteReady() && vscode.workspace.isTrusted && !runtime.remotePreparing?.() && !this.restarting.has(runtime);
          const status = {
            type: 'workspace.status', ...route,
            ...(split ? {splitRecordsV1:true} : {}),
            ...(fileGrant ? {fileResultV1:true,fileGrant,epoch} : {}),
            isRunning: running,
            inputImages: ready, maxInputImages: ready ? 5 : 0,
            inputMarkdown: !!same && vscode.workspace.isTrusted,
            artifactGrant:this.artifactServer && same && binding.directoryBinding && binding.artifactOptIn && vscode.workspace.isTrusted ? this.artifactScope(binding):undefined,
            isGenerating: runtime?.remoteRunID ? !!runId : undefined,
            runId: runId || undefined,
            taskTitle: runId && runtime ? taskTitle(runtime.remoteComposerInput?.() || '', secrets) || undefined : undefined,
            questionsComplete: !!same && (runtime.questionsComplete?.() ?? false),
            questions: same && vscode.workspace.isTrusted ? (runtime.remoteQuestions?.() || []).filter(question => {
              const raw = JSON.stringify(question);
              return !secrets.some(secret => secret.length >= 8 && raw.includes(secret));
            }) : [],
            waitingApproval: !!same && runtime.remoteWaitingApproval(),
            toolNames: same && running ? (runtime.remoteToolNames?.() || []).filter(name => /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/.test(name) && !secrets.some(secret => secret.length >= 8 && name.includes(secret))).slice(-8) : [],
            ready,
            remoteQueueV1: this.queueServer && !!binding.queueGrant && !!same && vscode.workspace.isTrusted && !!runtime.remoteQueueReady?.(),
            queueVersion: this.queueServer && binding.queueGrant && same && vscode.workspace.isTrusted ? runtime.remoteQueueVersion?.() : undefined,
            taskFlowVersion: this.flowServer && this.queueServer && same && binding.directoryBinding && binding.queueGrant
              && this.directoryQueueBinding(runtime) === this.queueBinding(a, binding) ? runtime.remoteTaskFlow?.()?.version : undefined,
            canRestartCli: !!same && vscode.workspace.isTrusted && !!runtime.restartRemote && !running && !runtime.remoteBusy() && !runtime.remotePreparing?.() && !runtime.remoteWaitingApproval() && !this.restarting.has(runtime),
          };
          const previousStatus = this.sentStatuses.get(scope);
          const digest = publisher ? hash(JSON.stringify(status)) : '';
          if (!publisher || forceStatus || conflict || !previousStatus || previousStatus.digest !== digest ||
              previousStatus.runtime !== runtime || Date.now()-previousStatus.at >= 60000) {
            const statusSeq = ++this.seq;
            const requestId = this.unifiedQueue && same && binding.queueGrant && runtime.remoteQueueReady?.() && vscode.workspace.isTrusted
              ? this.queueAuthority.probe({runtime,binding:this.queueBinding(a,binding),route:{...route,epoch}}) : undefined;
            const sent = this.send({...status,seq:statusSeq,requestId,...(probe ? {refreshStatus:true} : {})}, 'status');
            if (sent === 'limited' || sent === 'offline' || sent === 'failed' || sent === 'oversize') {
              this.sentStatuses.delete(scope);
              if (publisher) publisher.remove(scope);
              continue;
            }
            published=true;
            if (publisher) this.sentStatuses.set(scope,{digest,at:Date.now(),runtime,sessionId:route.sessionId,fileGrant});
            if (fileGrant !== previousStatus?.fileGrant) {
              this.sentSnapshots.delete(scope); this.rejectedLegacy.delete(scope);
            }
            if (probe) return;
            if (conflict) {
              conflict.firstProbeSeq ??= statusSeq;
              probes.set(scope, { binding, marker: conflict });
              continue; // Only the ordinary status frame may probe a held binding.
            }
          }
          if (same) {
            for (const event of runtime.runCompletions?.() || []) {
              if (event.target !== binding.target) continue;
              const reply = safeMailReply(event.result || '', secrets);
              if (!journal.get(event.runId)) await journal.put({kind:'run',id:event.runId,hash:hash(JSON.stringify([event.runId,event.target,event.status,event.occurredAt])),path:binding.workspacePath,chatArea:binding.chatArea,conversationId:binding.conversationId,target:binding.target,targetVersion:binding.targetVersion,status:event.status,seq:1,occurredAt:event.occurredAt,result:reply.text,truncated:!!event.truncated||reply.truncated});
              runtime.acknowledgeRun?.(event.runId);
            }
            if (!current() || runtime.data.cwd !== binding.cwd || runtime.remoteTarget() !== binding.target) return;
            // The retention day is not a credential or an authorization. Only open a signed index for maintenance
            // when it has work to do; captures and user-requested reads still check the live grant and key.
            if (this.artifactServer && binding.directoryBinding && binding.artifactOptIn && vscode.workspace.isTrusted &&
                ArtifactIndex.needsCleanup(binding.cwd, this.artifactScope(binding))) {
              try { const {index} = await this.artifactIndex(binding, runtime); await index.cleanup(); }
              catch { /* An unavailable private index must not block ordinary chat. */ }
            }
            if (!current() || !this.bindings.includes(binding) || runtime.remoteTarget() !== binding.target || this.conflicts.has(scope)) continue;
            if ((split || fileGrant) && publisher) this.queueTranscript(publisher, route, runtime, binding, account, generation, fileGrant);
            else if (!publisher || vscode.workspace.isTrusted) this.publishLegacy(binding, runtime, account, generation, secrets);
            if (runtime.remoteOutcome) {
              const previous = journal.get(runtime.remoteOutcome.commandId);
              // Wait for the dispatch's durable running receipt before publishing a terminal result.
              if (previous && !previous.acked && (previous.status === 'running' || previous.status === 'unknown' && runtime.remoteOutcome.status !== 'unknown')) {
                const status = runtime.remoteOutcome.status;
                const finalReply = runtime.remoteOutcome.finalReply === undefined ? undefined : safeMailReply(runtime.remoteOutcome.finalReply, secrets);
                await journal.put({
                  ...previous,
                  status,
                  ...(finalReply ? {finalReply:finalReply.text,finalReplyTruncated:finalReply.truncated} : {}),
                  result: redactKnown(
                    runtime.remoteOutcome.text,
                    secrets,
                  ).slice(0, 16000),
                  truncated: runtime.remoteOutcome.text.length > 16000,
                  seq: previous.seq + 1,
                });
              }
            }
          }
          if (generation !== this.generation || this.account !== account)
            return;
        }
        if (probe) return;
        if (probes.size && this.epoch && generation === this.generation && this.account === account) {
          this.socketDiagnostics?.binding('status_probe');
          void this.confirmStatusProbes(probes, account, generation, this.epoch);
        }
        for (const entry of journal.pending()) {
          if (!current()) return;
          if (this.conflicts.has(bindingScope({workspacePath: entry.path, chatArea: entry.chatArea, conversationId: entry.conversationId}))) continue;
          if (entry.kind === 'run') {
            if (Date.now()-(entry.occurredAt||0)>86400000) { await journal.put({...entry,acked:true});continue; }
            const reply = safeMailReply(entry.result || '', secrets);
            this.send(fitMailFrame({type:'run.ended',runId:entry.id,computerId:a.computer.id,workspacePath:entry.path,chatArea:entry.chatArea,conversationId:entry.conversationId,target:entry.target,targetVersion:entry.targetVersion,status:entry.status,occurredAt:entry.occurredAt,result:reply.text,truncated:!!entry.truncated||reply.truncated}, 'result', 'truncated'));continue;
          }
          if (["pending", "running"].includes(entry.status)) continue;
          const finalReply = entry.finalReply === undefined ? undefined : safeMailReply(entry.finalReply, secrets);
          // A result is evidence for its own command, not permission to send the next turn.
          this.send(fitMailFrame({
            type: "task.result",
            commandId: entry.id,
            computerId: a.computer.id,
            workspacePath: entry.path,
            chatArea: entry.chatArea,
            conversationId: entry.conversationId,
            target: entry.target,
            targetVersion: entry.targetVersion,
            seq: entry.seq,
            status: entry.status,
            code: entry.code,
            result: entry.result ?? "",
            truncated: entry.truncated,
            ...(finalReply ? {finalReply:finalReply.text,finalReplyTruncated:!!entry.finalReplyTruncated||finalReply.truncated} : {}),
          }, 'finalReply', 'finalReplyTruncated'));
        }
        if (current()) await publisher?.flush(secrets);
      })
      .catch(() => {
        if (!probe && current() && publisher) {
          this.transcriptDiagnostics?.failure({}, 'TRANSCRIPT_RETRY', 'prepare');
          this.lastError = 'TRANSCRIPT_RETRY'; this.retryPublication('status');
        }
      });
    return published;
  }
  /** Reply only to an existing local AskUserQuestion, fenced by binding, owner epoch and delivery deadline. */
  private async answerQuestionFrame(frame: any, generation: number): Promise<void> {
    const account = this.account;
    if (!account || generation !== this.generation || frame.epoch !== this.epoch || frame.computerId !== account.computer.id
      || typeof frame.requestId !== 'string' || !/^[A-Za-z0-9_-]{16,80}$/.test(frame.requestId) || typeof frame.browserId !== 'string' || frame.browserId.length > 128) return;
    const key = frame.epoch + ':' + frame.browserId + ':' + frame.requestId;
    const fingerprint = hash(JSON.stringify([bindingScope(frame),frame.target,frame.targetVersion,frame.questionId,frame.selections,frame.notes]));
    const old = this.questionReplies.get(key);
    if (old) { if (old.fingerprint === fingerprint) this.send(old.response); return; }
    let code = '';
    try {
      const binding = this.bindings.find(item => bindingScope(item) === bindingScope(frame) && item.target === frame.target && item.targetVersion === frame.targetVersion);
      const runtime = binding && this.bindingRuntime(binding);
      if (!binding || !runtime || runtime.data.cwd !== binding.cwd || runtime.remoteTarget() !== binding.target || !runtime.answerRemoteQuestion
        || !vscode.workspace.isTrusted || !Number.isFinite(frame.deadline) || frame.deadline < Date.now()) throw new Error('TARGET_UNAVAILABLE');
      await runtime.answerRemoteQuestion(frame.questionId,frame.selections,frame.notes);
    } catch (error) { code = error instanceof Error && ['INVALID_ANSWER','QUESTION_EXPIRED','TARGET_UNAVAILABLE'].includes(error.message) ? error.message : 'REMOTE_TRANSPORT_ERROR'; }
    if (generation !== this.generation || this.account !== account || frame.epoch !== this.epoch) return;
    const response = { type:'question.answered',requestId:frame.requestId,browserId:frame.browserId,questionId:frame.questionId,computerId:frame.computerId,workspacePath:frame.workspacePath,chatArea:frame.chatArea,conversationId:frame.conversationId,epoch:frame.epoch,code };
    this.questionReplies.set(key,{fingerprint,response});
    if (this.questionReplies.size>256) this.questionReplies.delete(this.questionReplies.keys().next().value!);
    this.send(response); void this.publish();
  }

  /** Stop only the live runtime and turn authorized by the server; never replay or select another area. */
  private async stopFrame(frame: Dispatch & { runId: string; requestId: string; browserId: string }, generation: number): Promise<void> {
    const account = this.account, epoch = this.epoch;
    if (!account || generation !== this.generation || frame.epoch !== epoch || frame.computerId !== account.computer.id ||
      !/^[A-Za-z0-9_-]{16,80}$/.test(frame.requestId || '') || !/^[A-Za-z0-9_-]{16,80}$/.test(frame.runId || '') ||
      typeof frame.browserId !== 'string' || !frame.browserId || frame.browserId.length > 128 || !Number.isFinite(frame.deadline)) return;
    const binding = this.bindings.find(item => bindingScope(item) === bindingScope(frame) && item.target === frame.target && item.targetVersion === frame.targetVersion);
    const runtime = binding && this.bindingRuntime(binding);
    const current = () => generation === this.generation && this.account === account && this.epoch === epoch &&
      Date.now() <= frame.deadline && vscode.workspace.isTrusted && !!binding && this.bindings.includes(binding) &&
      this.bindingRuntime(binding) === runtime && runtime?.data.cwd === binding.cwd && runtime.remoteTarget() === binding.target &&
      runtime.remoteRunID?.() === frame.runId;
    let code = '';
    if (!runtime?.stopRemote || !current() || this.stopping.has(runtime)) code = 'STALE_TARGET';
    else {
      this.stopping.add(runtime);
      try { await runtime.stopRemote(current); }
      catch (error) { code = error instanceof Error && error.message === 'STALE_TARGET' ? 'STALE_TARGET' : 'REMOTE_TRANSPORT_ERROR'; }
      finally { this.stopping.delete(runtime); }
    }
    if (generation === this.generation && this.account === account && this.epoch === epoch) {
      this.send({type:'task.stopAck',browserId:frame.browserId,requestId:frame.requestId,computerId:frame.computerId,
        workspacePath:frame.workspacePath,chatArea:frame.chatArea,conversationId:frame.conversationId,target:frame.target,targetVersion:frame.targetVersion,runId:frame.runId,epoch,code});
      void this.publish();
    }
  }

  /** Restart only the idle CLI authorized by this exact live channel and short-lived request. */
  private async restartFrame(frame: Dispatch & { requestId: string; browserId: string }, generation: number): Promise<void> {
    const account = this.account, epoch = this.epoch;
    if (!account || generation !== this.generation || frame.epoch !== epoch || frame.computerId !== account.computer.id ||
        !/^[A-Za-z0-9_-]{16,80}$/.test(frame.requestId || '') || !/^[A-Za-z0-9_-]{1,128}$/.test(frame.browserId || '') || !Number.isFinite(frame.deadline)) return;
    const binding = this.bindings.find(item => bindingScope(item) === bindingScope(frame) && item.target === frame.target && item.targetVersion === frame.targetVersion);
    const runtime = binding && this.bindingRuntime(binding);
    const current = () => generation === this.generation && this.account === account && this.epoch === epoch &&
      Date.now() <= frame.deadline && vscode.workspace.isTrusted && !!binding && this.bindings.includes(binding) &&
      this.bindingRuntime(binding) === runtime && runtime?.data.cwd === binding.cwd && runtime.remoteTarget() === binding.target;
    let code = '';
    if (!runtime?.restartRemote || !current()) code = 'STALE_TARGET';
    else if (runtime.remoteBusy() || runtime.remoteWaitingApproval() || this.composerBlocked(runtime)) code = 'BUSY';
    else {
      this.restarting.add(runtime);
      void this.publish();
      try { await runtime.restartRemote(current); }
      catch (error) { code = error instanceof Error && ['BUSY','STALE_TARGET','TARGET_UNAVAILABLE'].includes(error.message) ? error.message : 'REMOTE_TRANSPORT_ERROR'; }
      finally { this.restarting.delete(runtime); }
    }
    if (generation === this.generation && this.account === account && this.epoch === epoch) {
      // Publish refreshed readiness before acknowledging the completed operation.
      await this.publish();
      if (generation !== this.generation || this.epoch !== epoch) return;
      this.send({type:'task.restartAck',browserId:frame.browserId,requestId:frame.requestId,computerId:frame.computerId,
        workspacePath:frame.workspacePath,chatArea:frame.chatArea,conversationId:frame.conversationId,target:frame.target,targetVersion:frame.targetVersion,epoch,code});
    }
  }

  /** Open/create the requested existing local area under a single authorized directory, never a browser-supplied session. */
  private async selectChat(frame: { requestId: string; browserId: string; computerId: string; workspacePath: string; chatArea: RemoteChatArea; epoch: string; deadline: number }, generation: number): Promise<void> {
    const account = this.account;
    if (!account || generation !== this.generation || frame.epoch !== this.epoch || frame.computerId !== account.computer.id || !/^[a-zA-Z0-9-]{16,80}$/.test(frame.requestId) || !["main", "parallel"].includes(frame.chatArea) || !Number.isFinite(frame.deadline) || frame.deadline < Date.now()) return;
    const key = frame.browserId + ":" + frame.requestId;
    const cached = this.selectedRequests.get(key);
    if (cached) { this.send(cached); return; }
    const authorized = this.bindings.find(binding => binding.directoryBinding && binding.workspacePath === frame.workspacePath);
    if (!authorized) return;
    const current = () => generation === this.generation && this.account === account && Date.now() <= frame.deadline && this.bindings.includes(authorized) && vscode.workspace.isTrusted;
    let result: Record<string, unknown> = { type: "chat.selected", requestId: frame.requestId, browserId: frame.browserId, computerId: frame.computerId, workspacePath: frame.workspacePath, chatArea: frame.chatArea, epoch: frame.epoch };
    try {
      if (!current()) throw new Error("TARGET_UNAVAILABLE");
      let runtime: RemoteRuntime | undefined;
      if (frame.chatArea === "main") {
        if (mainRemoteRuntime.data.cwd !== authorized.cwd) throw new Error("TARGET_UNAVAILABLE");
        await getChatViewHost()?.ensureVisible(false);
        // Selecting an already live main chat must not rebuild its adapter using the focused editor's config.
        if (!mainRemoteRuntime.remoteReady()) await ensureChatCliStarted();
        runtime = mainRemoteRuntime;
      } else {
        const view = getLeftChatView();
        if (!view) throw new Error("TARGET_UNAVAILABLE");
        await view.session.openRemoteDirectory(authorized.cwd);
        if (!current()) throw new Error("TARGET_UNAVAILABLE");
        await view.showConversation();
        runtime = view.session.activeId ? remoteRuntime(view.session.activeId) : undefined;
      }
      if (!current() || !runtime || runtime.data.cwd !== authorized.cwd) throw new Error("TARGET_UNAVAILABLE");
      const binding = await this.registerArea(authorized, frame.chatArea, runtime, current, frame.chatArea === 'parallel');
      await this.publish();
      if (!this.bindings.includes(binding) || runtime.remoteTarget() !== binding.target) throw Error('STALE_TARGET');
      result = { ...result, conversationId: binding.conversationId, sessionId: binding.sessionId, target: binding.target, targetVersion: binding.targetVersion };
    } catch (error) {
      const code = error instanceof Error && ["BUSY", "UNRESOLVED_TASK", "REMOTE_TRANSPORT_ERROR"].includes(error.message) ? error.message : "TARGET_UNAVAILABLE";
      result = { ...result, code };
    }
    if (generation !== this.generation || this.account !== account) return;
    this.selectedRequests.set(key, result);
    if (this.selectedRequests.size > 128) this.selectedRequests.delete(this.selectedRequests.keys().next().value!);
    this.send(result);
  }

  /** Release abandoned edit leases without changing the saved body or implicitly resuming the queue. */
  private releaseQueueEdits(prefix?: string): void {
    for (const [key, edit] of this.queueEdits) {
      if (prefix !== undefined && edit.prefix !== prefix) continue;
      clearTimeout(edit.timer);
      this.queueEdits.delete(key);
      void edit.detach().catch(() => {});
    }
  }

  /** Apply only authenticated controller intents for the exact currently bound runtime and machine generation. */
  private async receiveQueueFrame(frame: any, generation: number): Promise<void> {
    const account = this.account, epoch = this.epoch, connection = this.queueConnection;
    const opaque = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{16,80}$/.test(v);
    if (!account || !this.queueServer || !epoch || !connection || this.generation !== generation
      || frame.epoch !== epoch || frame.computerId !== account.computer.id || !opaque(frame.browserId)
      || typeof frame.workspacePath !== 'string' || typeof frame.target !== 'string'
      || !Number.isSafeInteger(frame.targetVersion)) return;
    const scope = bindingScope(frame);
    const prefix = hash(JSON.stringify([connection,frame.browserId,scope,frame.target,frame.targetVersion]));
    if (frame.type === 'queue.detach') { this.releaseQueueEdits(prefix); return; }
    if (!opaque(frame.requestId) || !opaque(frame.relayId) || !Number.isSafeInteger(frame.deadline) || frame.identityVersion !== account.computer.identityVersion) return;
    const binding = this.bindings.find(b => bindingScope(b) === scope && b.target === frame.target && b.targetVersion === frame.targetVersion);
    const runtime = binding && this.bindingRuntime(binding);
    const transportCurrent = () => this.generation === generation && this.account === account && this.epoch === epoch
      && this.queueConnection === connection && this.socket?.readyState === 1;
    const liveGrant = () => transportCurrent() && !this.disposed && account.expiresAt > Date.now() && vscode.workspace.isTrusted
      && !this.conflicts.has(scope) && !!binding?.queueGrant && !!runtime?.remoteQueueReady?.() && this.bindingRuntime(binding) === runtime
      && runtime.data.cwd === binding.cwd && runtime.remoteTarget() === binding.target
      && this.bindings.some(b => bindingScope(b) === scope && b.target === binding.target
        && b.targetVersion === binding.targetVersion && b.cwd === binding.cwd && b.queueGrant === binding.queueGrant);
    const current = () => liveGrant() && Date.now() <= frame.deadline;
    const route = {computerId:frame.computerId,workspacePath:frame.workspacePath,chatArea:frame.chatArea,
      conversationId:frame.conversationId,target:frame.target,targetVersion:frame.targetVersion,epoch};
    let code = '', result: Record<string,unknown> | undefined, start: (()=>void) | undefined;
    try {
      if (!current() || !runtime?.receiveRemoteQueue) throw Error('STALE_TARGET');
      const intent = parseRemoteQueueInput(frame.queue);
      if ((intent.op === 'preview') !== (frame.type === 'queue.preview')) throw Error('INVALID_REQUEST');
      if (frame.refreshStatus && intent.op !== 'read') throw Error('INVALID_REQUEST');
      const manual = frame.refreshStatus === true && intent.op === 'read';
      const key = `${prefix}:${intent.itemId ?? ''}`;
      const endEdit = () => {
        const old = this.queueEdits.get(key);
        if (old) clearTimeout(old.timer);
        this.queueEdits.delete(key);
      };
      if (intent.op === 'begin' && this.queueEdits.size >= 128) throw Error('BUSY');
      const grant = this.queueBinding(account,binding!);
      const models = this.modelServer && binding?.directoryBinding === true && this.directoryQueueBinding(runtime)===grant
        ? remoteModelPicker(this.manager,runtime,JSON.stringify([prefix,grant]),()=>this.projectionSecrets(account),
            ()=>this.directoryQueueBinding(runtime)===grant && !this.stopping.has(runtime) && !this.restarting.has(runtime)
              && !runtime.remoteBusy() && !runtime.remotePreparing?.() && !runtime.remoteWaitingApproval()) : undefined;
      const currentDirectory=()=>current() && binding?.directoryBinding===true && this.directoryQueueBinding(runtime)===grant
        && !this.stopping.has(runtime) && !this.restarting.has(runtime) && !runtime.remoteWaitingApproval();
      result = await runtime.receiveRemoteQueue(intent,{
        recentResults:this.recentResultsServer,
        forceAllowed:()=>this.forceNextServer && currentDirectory(),
        continueAllowed:()=>this.continueItemServer && currentDirectory() && this.queueAuthority.allowed(runtime,grant),
        resultsAllowed:()=>this.resultsServer && current() && this.directoryQueueBinding(runtime)===grant,
        models,unified:this.unifiedQueue,
        taskFlow:this.flowServer && binding?.directoryBinding === true ? () =>
          this.directoryQueueBinding(runtime) === grant ? runtime.remoteTaskFlow?.() : undefined : undefined,
        account:hash(JSON.stringify([identitySeed(account.base,binding!.legacyRoute),account.userId])),
        binding:grant,
        desktopSecrets:binding?.directoryBinding === true ? () => this.projectionSecrets(account) : undefined,
        editor:`remote:${prefix}`,current,liveGrant,runAfterReply:fn => {if (!manual) start=fn;},endEdit,
        sendPreview:bytes=>sendQueuePreview(account,frame.relayId,frame.deadline,bytes,intent.resourceId?.endsWith('.md')),
        downloadImage:(ref,index) => downloadQueueImage(account,frame.relayId,ref,index,frame.deadline),
        trackEdit:detach => {
          if (!liveGrant()) { void detach().catch(() => {}); return; }
          endEdit();
          const timer = setTimeout(() => { endEdit(); void detach().catch(() => {}); },120000);
          timer.unref(); this.queueEdits.set(key,{prefix,detach,timer});
        }
      });
      // On this ordered socket the controller processes the fresh status before queue.reply.
      // Do not dispatch, release edits or replay a task to make a stale display look idle.
      if (manual && current() && binding && !await this.publishLatest({binding,current})) {
        code = 'QUEUE_UNAVAILABLE'; result = undefined;
      }
      if (!current()) { code = 'QUEUE_OUTCOME_UNKNOWN'; result = undefined; }
    } catch (error) {
      const detail = error instanceof Error ? error.message : '';
      code = ['STALE_TARGET','QUEUE_CONFLICT','SUBMISSION_CONFLICT','NOT_FOUND','REVIEW_REQUIRED','INVALID_REQUEST',
        'INVALID_TASK','QUEUE_COMMAND_UNSUPPORTED','INVALID_IMAGE','INPUT_IMAGE_UNAVAILABLE','BUSY','QUEUE_OFFLINE','QUEUE_TARGET_CHANGED'].includes(detail) ? detail : 'QUEUE_OUTCOME_UNKNOWN';
    }
    try {
      if (frame.type === 'queue.preview') {
        if (code && transportCurrent()) await sendQueuePreview(account,frame.relayId,frame.deadline,undefined,frame.queue?.resourceId?.endsWith('.md')).catch(()=>{});
        return;
      }
      if (transportCurrent()) this.send({type:'queue.reply',...route,browserId:frame.browserId,requestId:frame.requestId,relayId:frame.relayId,code,queue:result});
    } finally { start?.(); }
  }

  /** Use the local send/stop button for modern runtimes; legacy runtimes only expose the broad busy flag. */
  private composerBlocked(runtime: RemoteRuntime): boolean {
    return !!runtime.remoteQueuePending?.() || this.stopping.has(runtime) || this.restarting.has(runtime) || !!runtime.remotePreparing?.() || (runtime.remoteRunID ? !!runtime.remoteRunID() : runtime.remoteBusy());
  }

  /** Persist and deduplicate remote messages, checking only the selected conversation before delivery. */
  private async dispatch(frame: Dispatch, generation: number): Promise<void> {
    const a = this.account,
      journal = this.journal;
    if (
      !a ||
      !journal ||
      generation !== this.generation ||
      frame.epoch !== this.epoch ||
      frame.computerId !== a.computer.id
    )
      return;
    const binding = this.bindings.find(
      (item) =>
        bindingScope(item) === bindingScope(frame) &&
        item.target === frame.target &&
        item.targetVersion === frame.targetVersion,
    );
    if (!binding) return;
    const digest = hash(
      JSON.stringify([
        ...(frame.chatArea ? [bindingScope(frame)] : []),
        frame.workspacePath,
        frame.target,
        frame.targetVersion,
        frame.prompt,
        ...(frame.inputImageRefs != null ? [frame.inputImageRefs] : frame.inputImage ? [frame.inputImage] : []),
      ]),
    );
    const old = journal.get(frame.commandId);
    if (old) {
      if (old.hash === digest) await this.publish();
      return;
    }
    const runtime = this.bindingRuntime(binding);
    // Selecting the same area refreshes the Binding object, but does not revoke its exact grant.
    const stillAuthorized = () => generation === this.generation && this.epoch === frame.epoch && this.account === a && vscode.workspace.isTrusted &&
      !!runtime && this.bindingRuntime(binding) === runtime && runtime.data.cwd === binding.cwd && runtime.remoteTarget() === binding.target &&
      this.bindings.some(item => item.cwd === binding.cwd && bindingScope(item) === bindingScope(binding) &&
        item.conversationId === binding.conversationId && item.target === binding.target && item.targetVersion === binding.targetVersion);
    let entry: JournalEntry = {
      id: frame.commandId,
      hash: digest,
      path: binding.workspacePath,
      chatArea: binding.chatArea,
      conversationId: binding.chatArea ? binding.conversationId : undefined,
      target: binding.target,
      targetVersion: binding.targetVersion,
      status: "pending",
      seq: 1,
    };
    try {
      if (
        !runtime ||
        runtime.data.cwd !== binding.cwd ||
        runtime.remoteTarget() !== binding.target ||
        !runtime.remoteReady() ||
        !frame.commandId ||
        !/^[a-zA-Z0-9-]{16,128}$/.test(frame.commandId) ||
        typeof frame.prompt !== "string" ||
        (!frame.prompt.trim() && !frame.inputImage && !frame.inputImageRefs?.length) ||
        (frame.inputImageRefs != null && (frame.inputImage || !Array.isArray(frame.inputImageRefs) || frame.inputImageRefs.length < 2 || frame.inputImageRefs.length > 5 || !frame.inputImageRefs.every(validInputImage))) ||
        (frame.inputImage !== undefined && frame.inputImage !== '' && !validInputImage(frame.inputImage)) ||
        !Number.isFinite(frame.deadline) ||
        frame.deadline < Date.now() ||
        !vscode.workspace.isTrusted ||
        frame.prompt.length > 16000
      )
        throw new Error("TARGET_UNAVAILABLE");
      if (this.composerBlocked(runtime)) throw new Error("BUSY");
      const fileInput=binding.chatArea && binding.directoryBinding && !('scheduled' in frame) && !('scheduleId' in frame)
        ? captureFileInput(runtime,binding.chatArea,frame.prompt,this.queueBinding(a,binding)) : undefined;
      const deadline = frame.deadline;
      // Resolve the attachment before acknowledging or invoking the CLI; an unavailable image is never a text-only send.
      const refs = frame.inputImageRefs ?? (frame.inputImage ? [frame.inputImage] : []);
      const images = [];
      for (const [index, ref] of refs.entries()) {
        if (!stillAuthorized()) throw new Error('STALE_TARGET');
        images.push(await materializeInputImage(a, frame.commandId, ref, this.context.globalStorageUri.fsPath, deadline, frame.inputImageRefs ? index : undefined));
      }
      if (!stillAuthorized() || Date.now() > deadline) throw new Error('STALE_TARGET');
      if (this.composerBlocked(runtime)) throw new Error('BUSY');
      const claimed = await journal.claim(entry);
      if (!claimed) {
        await journal.put({ ...entry, status: "unknown", seq: 2 });
        await this.publish();
        return;
      }
      // The journal retains old outcomes independently of the runtime's single current-turn slot.
      const prior = runtime.previousRemoteCommand?.();
      if (prior && prior !== frame.commandId) {
        await this.publish();
        const saved = journal.get(prior);
        // The previous slot can belong to a replaced main target. Preserve its own journal provenance.
        if (!saved) throw new Error('UNRESOLVED_TASK');
        if (!stillAuthorized() || Date.now() > deadline) throw new Error('STALE_TARGET');
        if (this.composerBlocked(runtime)) throw new Error('BUSY');
        if (saved.status === 'pending' || saved.status === 'running') await journal.put({...saved,status:'unknown',seq:saved.seq+1});
        runtime.acknowledgeRemote(prior,true);
      }
      await journal.put(entry);
      if (!stillAuthorized() || Date.now() > deadline || !runtime.remoteReady() || this.composerBlocked(runtime)) {
        await journal.put({ ...entry, status: "rejected", code: this.composerBlocked(runtime) ? "BUSY" : "STALE_TARGET", seq: 2 });
        await this.publish();
        return;
      }
      this.awaitingReceipts.add(frame.commandId);
      this.send({
        type: "task.ack",
        computerId: a.computer.id,
        workspacePath: binding.workspacePath,
        chatArea: binding.chatArea,
        conversationId: binding.chatArea ? binding.conversationId : undefined,
        sessionId: binding.chatArea ? binding.sessionId : undefined,
        target: binding.target,
        targetVersion: binding.targetVersion,
        commandId: frame.commandId,
        seq: entry.seq,
        status: "accepted",
      });
      // CLI preparation may await a restart: revalidate the exact grant before writing to stdin.
      await runtime.sendRemote(frame.prompt, frame.commandId, stillAuthorized, images.length ? images : undefined,fileInput);
      entry = { ...entry, status: "running", seq: 2 };
      await journal.put(entry);
      if (generation !== this.generation || this.account !== a) return;
      this.send({
        type: "task.status",
        computerId: a.computer.id,
        workspacePath: binding.workspacePath,
        chatArea: binding.chatArea,
        conversationId: binding.chatArea ? binding.conversationId : undefined,
        sessionId: binding.chatArea ? binding.sessionId : undefined,
        target: binding.target,
        targetVersion: binding.targetVersion,
        commandId: frame.commandId,
        seq: 2,
        status: "running",
      });
      await this.publish();
    } catch (error) {
      const uncertain = !!journal.get(frame.commandId);
      const reason = error instanceof Error && ["BUSY", "STALE_TARGET", "TARGET_UNAVAILABLE", "UNRESOLVED_TASK", "INPUT_IMAGE_TIMEOUT", "INPUT_IMAGE_UNAVAILABLE", "INVALID_IMAGE", "IMAGE_TOO_LARGE"].includes(error.message) ? error.message : "TARGET_UNAVAILABLE";
      entry = {
        ...entry,
        status: uncertain ? "unknown" : "rejected",
        code: uncertain ? undefined : reason,
        seq: Math.max(entry.seq, journal.get(frame.commandId)?.seq ?? 0) + 1,
        result: "",
      };
      await journal.put(entry).catch(() => {});
      if (!uncertain) this.awaitingReceipts.delete(frame.commandId);
      await this.publish();
    }
  }
  /** Revoke this host's login without pretending local operations have been cancelled. */
  private async logout(): Promise<void> {
    const previous = this.account;
    if (this.awaitingReceipts.size) this.unresolvedAccountScope = this.accountScope();
    this.disconnect();
    this.setAccount();
    this.bindings = [];
    await this.context.secrets.delete(this.accountKey());
    if (previous)
      await remoteRequest(previous.base, "auth/logout", {}, previous);
  }
  /** Unbind only the invoking or explicitly selected directory; local work remains untouched. */
  private async unbind(context: RemoteOfficeContext = {}, ui: OfficePrompts = this.nativePrompts()): Promise<void> {
    const a = this.account, generation = this.generation;
    if (!a) return;
    const stillOwner = () => !this.disposed && this.account === a && this.generation === generation;
    const requested = context.cwd ? await fs.realpath(context.cwd) : undefined;
    if (!stillOwner()) throw new OfficeCancelled();
    const scoped = requested ? this.bindings.find(item => item.cwd === requested && this.matchesContext(item, context)) : undefined;
    const binding = requested
      ? scoped ? { value: scoped } : undefined
      : await ui.showQuickPick(this.bindings.map(item => ({ label: item.cwd, detail: this.identityText(item.chatArea, item.conversationId, item.sessionId), value: item })));
    if (!binding) return;
    const l =
      remoteLabels[this.manager.getResolvedUiLanguage()] || remoteLabels.en;
    if (
      (await ui.showWarningMessage(
        l[14],
        { modal: true },
        l[20],
      )) !== l[20]
    )
      return;
    ui.assertActive();
    if (!stillOwner() || !this.bindings.includes(binding.value)) throw new OfficeCancelled();
    await remoteRequest(
      a.base,
      "computers/" + a.computer.id + "/workspaces",
      { workspacePath: binding.value.workspacePath, chatArea: binding.value.chatArea, conversationId: binding.value.chatArea ? binding.value.conversationId : undefined },
      a,
      "DELETE",
    );
    // A successful DELETE belongs to its original owner, not the account active on receipt.
    if (!stillOwner() || !this.bindings.includes(binding.value)) return;
    const keep=(item:Binding)=>binding.value.directoryBinding ? item.workspacePath!==binding.value.workspacePath : item!==binding.value;
    this.inactiveBindings=this.inactiveBindings.filter(keep);
    this.bindings = this.bindings.filter(keep);
    await this.saveBindings();
    if (stillOwner()) await this.start();
  }
  /** Attribute local disconnects, then fence callbacks without blocking or cancelling local work. */
  private disconnect(): void {
    this.resetTranscripts();
    this.socketDiagnostics?.dispose();
    this.socketDiagnostics = undefined;
    this.ownershipRead = undefined;
    this.retryConflictsOnPublish = false;
    this.conflicts.clear();
    this.queueAuthority.reset();this.unifiedQueue=false;this.fileResultServer=false;fileResults()?.disconnect();
    this.artifactServer=false;
    this.queueServer = false;
    this.modelServer = false; this.flowServer = false; this.resultsServer = false; this.recentResultsServer = false; this.forceNextServer = false; this.continueItemServer = false;
    this.queueConnection = '';
    this.generation++;
    this.epoch = "";
    this.releaseQueueEdits();
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = undefined;
    if (this.reconnect) clearTimeout(this.reconnect);
    this.reconnect = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    const socket = this.socket;
    if (socket) this.budget.detach();
    this.socket = undefined;
    socket?.removeAllListeners();
    socket?.on("error", () => {});
    socket?.close();
  }
  /** Close account views and flush receipts without cancelling or replaying task execution. */
  async close(): Promise<void> {
    this.disposed = true;
    this.split?.close();
    this.pairPanel?.dispose();
    this.subscriptionPanel?.dispose();
    if (this.socket?.readyState === 1 && this.account) {
      for (const binding of this.bindings)
        this.send({
          type: "workspace.status",
          computerId: this.account.computer.id,
          workspacePath: binding.workspacePath,
          chatArea: binding.chatArea,
          conversationId: binding.chatArea ? binding.conversationId : undefined,
          target: binding.target,
          targetVersion: binding.targetVersion,
          sessionId: this.split && binding.chatArea ? this.sentStatuses.get(bindingScope(binding))?.sessionId ?? binding.sessionId : undefined,
          seq: ++this.seq,
          isRunning: this.bindingRuntime(binding)?.remoteBusy() ?? false,
          ready: false,
        });
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    this.disconnect();
    setOfficeGuideRoute();
    this.releaseRuntime();
    this.workspaceSubscription.dispose();
    await this.publishing;
    await this.dispatching;
    await this.journal?.flush();
  }
}
