/** @file Owned runtime registry for opt-in remote access; no UI-focus routing or CLI history probing. */
import type { ChatMessage } from "../chat/protocol";

/** Minimal owned chat contract shared by the main chat and independent parallel runtimes. */
export interface RemoteRuntime {
  /** cwd is the canonical owning workspace for remote authorization, not a tool's current directory. */
  readonly data: { cwd: string; conversationId: string; cliSessionId?: string; messages: ChatMessage[] };
  remoteTarget(): string;
  /** Only for the first local file instruction, before the CLI reports a session. Not a remote binding. */
  localFileRoot?():string;
  /** Stable across a native-history switch back to this conversation, unlike remoteTarget(). */
  fileGeneration?():string;
  /** The outbox cannot be made visible on recovery without a durable tool position. */
  persistFileAnchor?(call:string,current:()=>boolean):Promise<boolean>;
  remoteReady(): boolean;
  /** Remote queue uses the existing owned dispatcher; availability is independent of a running turn. */
  remoteQueueReady?(): boolean;
  remoteQueuePending?(): boolean;
  /** Open only this runtime's private queue, even when no queue panel is visible. */
  boundQueue?():Promise<import('../chatQueue/queue').ChatQueue>;
  /** Current queue change marker, with no item data or stable storage identifier. */
  remoteQueueVersion?(): number | undefined;
  /** Only the workflow of this exact runtime; callers must project it before transport. */
  remoteTaskFlow?(): import('./taskFlow').LiveTaskFlow | undefined;
  receiveRemoteQueue?(intent: import('../chatQueue/remote').RemoteQueueInput, context: import('../chatQueue/remote').RemoteQueueContext): Promise<Record<string,unknown>>;
  /** Read the normal model of the bound area, never an active editor or usage record. */
  remoteChatModel?(): import('../types').CurrentModelSelection | null;
  /** Save the validated choice to this area only. Recheck ownership at the actual settings write. */
  saveRemoteChatModel?(model:import('../types').CurrentModelSelection, check:()=>void):Promise<void>;
  /** Report transient send preparation separately from an already generating turn. */
  remotePreparing?(): boolean;
  /** Restart only this idle, still-authorized CLI without replaying work. */
  restartRemote?(stillCurrent: () => boolean): Promise<void>;
  /** Observe only this conversation's work, without imposing a directory-wide lock. */
  remoteBusy(): boolean;
  /** Foreground status only. Background jobs still prevent destructive lifecycle changes via remoteBusy. */
  remoteTurnBusy?(): boolean;
  /** Return the same active generation shown by the local composer, with an opaque turn token. */
  remoteRunID?(): string;
  /** Return explicit composer text for title projection only while the same run is active. */
  remoteComposerInput?(): string;
  /** Stop only the admitted turn; recheck the grant immediately before acting. */
  stopRemote?(stillCurrent: () => boolean): Promise<void>;
  remoteWaitingApproval(): boolean;
  /** Return only this runtime's current-turn tool identifiers; optional for older runtime implementations. */
  remoteToolNames?(): string[];
  /** Expose only real pending AskUserQuestion interactions, not arbitrary tool permissions. */
  remoteQuestions?(): import('./questions').RemoteQuestion[];
  questionsComplete?(): boolean;
  /** Submit validated choices to this runtime's original pending question. */
  answerRemoteQuestion?(id: string, selections: unknown, notes?: unknown): Promise<void>;
  /** Metadata-only local run completions, persisted by the explicitly bound host. */
  runCompletions?(): import('./runNotifications').RunCompletion[];
  acknowledgeRun?(id:string):void;
  /** Deliver one admitted command; main CLI sends recheck the grant after asynchronous preparation. */
  sendRemote(text: string, commandId: string, stillAuthorized?: () => boolean, images?: import('../chat/protocol').ChatComposerAttachment[],fileInput?:import('../fileAssistant/host').FileInput): Promise<void>;
  /** Older remote command whose outcome must be journaled before admitting a different explicit turn. */
  previousRemoteCommand?(): string | undefined;
  /** Detach only this command, after its result is durable or after a superseding send has recorded uncertainty. */
  acknowledgeRemote(commandId: string, superseded?: boolean): void;
  readonly remoteOutcome?: { commandId: string; status: "succeeded" | "failed" | "cancelled" | "unknown"; text: string; finalReply?: string };
}
const runtimes = new Map<string, RemoteRuntime>();

/** Only the local workspace service may identify a directory grant for a desktop submission. */
let directoryOwner: ((runtime: RemoteRuntime) => string | undefined) | undefined;
/** Install the current workspace's resolver; an older service cannot revoke its replacement. */
export function registerQueueDirectoryOwner(resolve: (runtime: RemoteRuntime) => string | undefined): () => void {
  directoryOwner = resolve;
  return () => { if (directoryOwner === resolve) directoryOwner = undefined; };
}
/** Snapshot an opaque grant, never a connection ID. Local scheduling works without a remote login. */
export function desktopQueueBinding(runtime: RemoteRuntime): string | undefined {
  return directoryOwner?.(runtime);
}
export interface TranscriptChange {
  owner: RemoteRuntime | 'main';
  reason: 'content' | 'tool' | 'usage' | 'final';
}
const listeners = new Set<(change?: TranscriptChange) => void>();
/** Register one live owned runtime and return an exact-owner cleanup callback. */
export function registerRemoteRuntime(runtime: RemoteRuntime): () => void {
  runtimes.set(runtime.data.conversationId, runtime);
  notifyRemoteChange();
  return () => {
    if (runtimes.get(runtime.data.conversationId) === runtime)
      runtimes.delete(runtime.data.conversationId);
    notifyRemoteChange();
  };
}
/** Retrieve only the explicitly bound conversation, never the active tab. */
export function remoteRuntime(id: string): RemoteRuntime | undefined {
  return runtimes.get(id);
}
/** Publish lifecycle changes without transmitting any content until explicit binding. */
export function notifyRemoteChange(): void { invalidate(); }
/** Invalidate by owner, never by active editor or by passing message content to observers. */
export function notifyTranscriptChange(owner: TranscriptChange['owner'], reason: TranscriptChange['reason']): void {
  invalidate({owner,reason});
}
function invalidate(change?: TranscriptChange): void {
  for (const listener of listeners) {
    try {
      listener(change);
    } catch {
      /* Optional presentation observers cannot fail CLI persistence. */
    }
  }
}
/** Subscribe to state invalidation without polling remote services or spawning processes. */
export function onRemoteChange(listener: (change?: TranscriptChange) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
