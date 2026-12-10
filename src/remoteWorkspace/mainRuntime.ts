/** @file Main-chat remote adapter; it never redirects commands to a parallel conversation. */
import * as vscode from 'vscode';
import { filesystemFolder, physicalDirectorySync, owningFolder } from '../sharedFiles/workspaceRoots';
import type { ParsedCliEvent } from "../chat/cli/cliAdapter";
import { chatSessionState, appendLocalChatMessage, schedulePersistChatSession } from "../chatRuntime/chatSession";
import { getChatCliConfigService, restartMainCliFromRemote } from "../chatRuntime/cliLifecycle";
import { buildPromptWithAttachments, buildUserDisplaySegments, sendUserMessageToCli } from "../chatRuntime/chatMessaging";
import { routes, isAnyRouteBusy, mainComposerRunID, mainComposerInput, clearMainQuestions, pendingAskUserRequests, chatCliCancelState } from "../chatRuntime/routeState";
import { mainRemoteToken, bindMainOutputCommand } from "./mainToken";
import { AutoContinueScheduler } from "../llsTask/autoContinue";
import { requestRecoveryController } from "../chatRuntime/selfHealing";
import { hasConversationSend } from "./activity";
import { answerQuestion, remoteQuestions, questionsComplete } from './questions';
import { recentToolNames } from './toolProgress';
import { RunNotifications } from './runNotifications';
import { finalAssistantReply } from './finalReply';
import { notifyRemoteChange, type RemoteRuntime } from "./registry";

const localRuns = new RunNotifications();
let localRunFinished = false;
let localRunFailed = false;
let localRunCancelled = false;
let localRunPreviousMessages = new Set<string>();
/** Start a logical local user run; task-flow/image/recovery continuations never call this function. */
export function beginMainNotificationRun(): void {
  localRuns.begin(mainRemoteRuntime.remoteTarget());
  localRunPreviousMessages = new Set(chatSessionState.messages.map(message => message.id));
  localRunFinished = false;
  localRunFailed = false;
  localRunCancelled = false;
}

const background = new Set<string>();
let stoppedMainTarget = "";
const state: { commandId?: string; target?: string; stillAuthorized?: () => boolean; failed?: boolean; finished?: boolean; cancelled?: boolean; outcome?: NonNullable<RemoteRuntime["remoteOutcome"]> } = {};

/** Read only the actual main-chat CLI session, never a modal correlation token. */
export function mainSessionId(): string {
  return chatSessionState.sessionId || routes.normal.sessionId || "";
}

/**
 * Identify the VS Code root of the main CLI, never a directory entered by a tool or a newly focused editor.
 * A running process supplies its fixed launch configuration (including an explicit cliCwd); before launch,
 * check the proposed launch directory against the displayed history rather than authorizing either alone.
 * @returns Canonical root for existing root-scoped grants, or empty if the session has no eligible owner.
 */
export function mainRemoteWorkspaceRoot(): string {
  const roots = (vscode.workspace.workspaceFolders ?? []).filter(filesystemFolder)
    .map(folder => ({folder, cwd: physicalDirectorySync(folder.uri.fsPath)})).filter(root => root.cwd);
  if (!roots.length) return '';
  const process = routes.normal.process;
  const launch = physicalDirectorySync((process?.isRunning() ? process.getCwd() : getChatCliConfigService()?.getConfig().cwd || chatSessionState.cwd) || '');
  if (!launch || (chatSessionState.reportedCwd !== undefined && launch !== physicalDirectorySync(chatSessionState.cwd))) return '';
  const reported = physicalDirectorySync(chatSessionState.reportedCwd ?? chatSessionState.cwd);
  if (!reported) return '';
  const owner = owningFolder(roots, launch);
  return owner && owningFolder(roots, reported)?.cwd === owner.cwd ? owner.cwd : '';
}

/** Own the main chat's stable workspace identity and preserve context fencing across reset/history changes. */
export const mainRemoteRuntime: RemoteRuntime = {
  /** Keep session/history data unchanged; resolve the owning root only when a caller needs authorization. */
  get data() {
    return { get cwd() { return mainRemoteWorkspaceRoot(); }, conversationId: "main", cliSessionId: mainSessionId(), messages: chatSessionState.messages };
  },
  /** Use the persisted context generation, not the UI's current focus. */
  remoteTarget() { return "main:" + (chatSessionState.remoteTargetEpoch || "initial"); },
  /** Allow the same explicitly stopped session to resume lazily on the next new send. */
  remoteReady() { return (!!routes.normal.process?.isRunning() && !!routes.normal.adapter) || stoppedMainTarget === this.remoteTarget(); },
  /** Surface the interval before the local composer receives a generation token. */
  remotePreparing() { return hasConversationSend(mainRemoteToken); },
  /** Restart the main process only, leaving the relay and independent sessions intact. */
  async restartRemote(stillCurrent) {
    await restartMainCliFromRemote(() => stillCurrent() && !mainHasRemoteActivity());
    stoppedMainTarget = '';
  },
  /** Observe only main-chat activity; parallel chats and image queues never block this target. */
  remoteBusy() { return mainHasRemoteActivity(); },
  /** Read the same generation token used by the main send/stop button. */
  remoteRunID() { return mainComposerRunID(); },
  /** Project only the current main run's submitted input. */
  remoteComposerInput() { return mainComposerInput(); },
  /** Queue a stop against this main turn without opening or redirecting another conversation. */
  async stopRemote(stillCurrent) {
    const target = this.remoteTarget();
    await (await import('../chatRuntime/webviewMessages')).stopMainFromRemote(stillCurrent);
    if (this.remoteTarget() === target) stoppedMainTarget = target;
    notifyRemoteChange();
  },
  /** Report only a boolean; authorization still happens locally. */
  remoteWaitingApproval() { return pendingAskUserRequests.size > 0; },
  /** Publish names only while this main runtime is active, never another area's directory-wide activity. */
  remoteToolNames() { return recentToolNames(chatSessionState.messages, mainHasRemoteActivity()); },
  /** Return only live main-chat questions bound to the original adapter. */
  remoteQuestions() { return remoteQuestions(pendingAskUserRequests); },
  /** Let notification rechecks distinguish a full question list from a bounded partial list. */
  questionsComplete() { return questionsComplete(pendingAskUserRequests); },
  /** Answer through the same single-winner pending request used by the local question dialog. */
  answerRemoteQuestion(id, selections, notes) { return answerQuestion(pendingAskUserRequests, id, selections, notes); },
  /** Emit only this logical run's final prose, skipping usage-only tails without falling back across message-window trimming. */
  runCompletions() {
    if (localRunFinished && !mainHasRemoteActivity() && !pendingAskUserRequests.size) {
      const messages = chatSessionState.messages.filter(message => !localRunPreviousMessages.has(message.id));
      localRuns.end(localRunCancelled ? 'cancelled' : localRunFailed ? 'failed' : 'succeeded', finalAssistantReply(messages));
      localRunFinished = false;
      localRunPreviousMessages.clear();
    }
    return localRuns.pending();
  },
  /** Drop only host-journal persisted completion metadata. */
  acknowledgeRun(id) { localRuns.acknowledge(id); },
  /** Deliver only while the originating directory grant and conversation generation still match. */
  async sendRemote(text, commandId, stillAuthorized, images) {
    if (state.commandId || mainComposerRunID() || hasConversationSend(mainRemoteToken)) throw new Error("UNRESOLVED_TASK");
    const target = this.remoteTarget();
    const current = () => this.remoteTarget() === target && (stillAuthorized?.() ?? true);
    if (!current()) throw new Error('STALE_TARGET');
    state.commandId = commandId; state.target = target; state.stillAuthorized = stillAuthorized; state.failed = false; state.finished = false; state.cancelled = false;
    Object.assign(mainRemoteToken, { owner: this, commandId, target, completed: false });
    try {
      const prompt = images?.length ? buildPromptWithAttachments(text, images) : text;
      await sendUserMessageToCli(prompt, { composerInput: text, remoteCommandId: commandId, isTargetCurrent: current, beforeSend: async () => {
        if (!current()) throw new Error("STALE_TARGET");
        await appendLocalChatMessage("user", prompt, images?.length ? await buildUserDisplaySegments(prompt,images) : undefined);
        const message = chatSessionState.messages.at(-1);
        if (message) message.remoteCommandId = commandId;
        schedulePersistChatSession();
      } });
    } catch (error) {
      state.outcome ??= { commandId, status: "unknown", text: "" }; mainRemoteToken.completed = true; notifyRemoteChange(); throw error;
    }
  },
  /** An explicit new input may supersede the old owner after its evidence is saved. */
  previousRemoteCommand() { return state.commandId; },
  /** Clear only the named command, never a newer turn receiving a delayed acknowledgement. */
  acknowledgeRemote(commandId, superseded = false) {
    if (state.commandId === commandId && (superseded || state.outcome?.commandId === commandId)) { state.commandId = undefined; state.target = undefined; state.stillAuthorized = undefined; state.outcome = undefined; mainRemoteToken.commandId = undefined; mainRemoteToken.completed = true; }
  },
  /** Settle the owned remote turn from all its split messages, excluding trailing usage rows from the mail-only final reply. */
  get remoteOutcome() {
    if (state.commandId && state.target !== this.remoteTarget() && !state.outcome) {
      state.outcome = { commandId: state.commandId, status: 'unknown', text: '' };
      mainRemoteToken.completed = true;
    }
    if (state.commandId && state.finished && !state.outcome && !isAnyRouteBusy() && background.size === 0 && !AutoContinueScheduler.hasPendingWork() && !requestRecoveryController.hasPendingRecovery() && !hasConversationSend(mainRemoteToken)) {
      const text = chatSessionState.messages.filter(message => message.role === "assistant" && message.remoteCommandId === state.commandId)
        .flatMap(message => message.segments.filter(segment => segment.kind === "markdown" && !segment.thinking).map(segment => segment.text || "")).join("\n");
      const messages = chatSessionState.messages.filter(message => message.role === 'assistant' && message.remoteCommandId === state.commandId);
      state.outcome = { commandId: state.commandId, status: state.cancelled ? "cancelled" : state.failed ? "failed" : "succeeded", text, finalReply: state.cancelled ? '' : finalAssistantReply(messages) };
      mainRemoteToken.completed = true;
    }
    return state.outcome;
  },
};

/** Include this conversation's pending sends, continuations and recovery, not other workspace activity. */
export function mainHasRemoteActivity(): boolean {
  return hasConversationSend(mainRemoteToken) || isAnyRouteBusy() || background.size > 0 || AutoContinueScheduler.hasPendingWork() || requestRecoveryController.hasPendingRecovery();
}

/** Continue the originating remote turn only while both its grant and its scheduler intent remain current. */
export async function continueMainRemote(text: string, isCurrent: () => boolean): Promise<boolean> {
  if (!state.commandId || state.outcome || state.target !== mainRemoteRuntime.remoteTarget()) return false;
  const commandId = state.commandId, target = state.target;
  const current = () => isCurrent() && state.commandId === commandId && state.target === target && mainRemoteRuntime.remoteTarget() === target && (state.stillAuthorized?.() ?? true);
  if (!current()) throw new Error('STALE_TARGET');
  state.finished = false;
  await sendUserMessageToCli(text, { remoteCommandId: commandId, isTargetCurrent: current, beforeSend: async () => {
    if (!current()) throw new Error('STALE_TARGET');
    await appendLocalChatMessage("user", text);
    const message = chatSessionState.messages.at(-1);
    if (message) message.remoteCommandId = commandId;
  } });
  return true;
}

/** Observe authoritative CLI completion rather than equating HTTP or text completion with task success. */
export function observeMainRemoteEvent(event: ParsedCliEvent): void {
  if (event.type === 'error') localRunFailed = true;
  if ((event.type === 'segments' || event.type === 'done') && event.turnFinished) {
    localRunFinished = true;
    localRunFailed ||= event.turnResult?.isError === true;
    localRunCancelled ||= chatCliCancelState.requested;
    bindMainOutputCommand();
    notifyRemoteChange();
  }
  if (event.type === "backgroundTasks/snapshot" || event.type === "backgroundTasks/update") {
    if (event.sessionId && mainSessionId() && event.sessionId !== mainSessionId()) return;
    if (event.type === "backgroundTasks/snapshot") { background.clear(); event.tasks.forEach(task => background.add(task.taskId)); }
    else if (["completed", "failed", "cancelled", "canceled", "killed"].includes(event.patch.status || "") || typeof event.patch.end_time === "number" && Number.isFinite(event.patch.end_time)) background.delete(event.taskId);
    else if (["pending", "running", "queued"].includes(event.patch.status || "")) background.add(event.taskId);
    notifyRemoteChange();
  }
  if (!state.commandId || state.outcome) return;
  if (event.type === "error") state.failed = true;
  if ((event.type === "done" || event.type === "segments") && event.turnFinished) {
    state.finished = true; state.failed ||= event.turnResult?.isError === true; state.cancelled ||= chatCliCancelState.requested;
    notifyRemoteChange();
  }
}

/** Preserve uncertainty until a real result/confirmed process exit; SIGINT alone never reports local cancellation. */
export function interruptMainRemote(cancelled: boolean, preserveLocalRun = false): void {
  // Capture an already finished turn while its original messages and busy evidence still exist.
  const known = mainRemoteRuntime.remoteOutcome;
  bindMainOutputCommand();
  if (!preserveLocalRun) {
    if (cancelled) localRuns.end('cancelled');
    else localRuns.unknown();
    localRunPreviousMessages.clear();
    localRunFinished = false;
  }
  clearMainQuestions();
  if (!preserveLocalRun) background.clear();
  if (!state.commandId || known || state.outcome) return;
  state.outcome = { commandId: state.commandId, status: cancelled ? "cancelled" : "unknown", text: "" };
  mainRemoteToken.completed = true;
  notifyRemoteChange();
}
