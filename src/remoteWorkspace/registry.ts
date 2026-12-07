/** @file Owned runtime registry for opt-in remote access; no UI-focus routing or CLI history probing. */
import type { ChatMessage } from "../chat/protocol";

/** Minimal owned chat contract shared by the main chat and independent parallel runtimes. */
export interface RemoteRuntime {
  /** cwd is the canonical owning workspace for remote authorization, not a tool's current directory. */
  readonly data: { cwd: string; conversationId: string; cliSessionId?: string; messages: ChatMessage[] };
  remoteTarget(): string;
  remoteReady(): boolean;
  /** Report transient send preparation separately from an already generating turn. */
  remotePreparing?(): boolean;
  /** Restart only this idle, still-authorized CLI without replaying work. */
  restartRemote?(stillCurrent: () => boolean): Promise<void>;
  /** Observe only this conversation's work, without imposing a directory-wide lock. */
  remoteBusy(): boolean;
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
  sendRemote(text: string, commandId: string, stillAuthorized?: () => boolean, images?: import('../chat/protocol').ChatComposerAttachment[]): Promise<void>;
  /** Older remote command whose outcome must be journaled before admitting a different explicit turn. */
  previousRemoteCommand?(): string | undefined;
  /** Detach only this command, after its result is durable or after a superseding send has recorded uncertainty. */
  acknowledgeRemote(commandId: string, superseded?: boolean): void;
  readonly remoteOutcome?: { commandId: string; status: "succeeded" | "failed" | "cancelled" | "unknown"; text: string; finalReply?: string };
}
const runtimes = new Map<string, RemoteRuntime>();
const listeners = new Set<() => void>();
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
export function notifyRemoteChange(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* Optional presentation observers cannot fail CLI persistence. */
    }
  }
}
/** Subscribe to state invalidation without polling remote services or spawning processes. */
export function onRemoteChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
