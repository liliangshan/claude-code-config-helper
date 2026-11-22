/** @file End-to-end local CLI submission through the real remote dispatch/journal/runtime path. */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID } from "node:crypto";
import { installVscodeStub } from "../../chat/__tests__/testUtils/vscodeStub";
import {
  EditorConversationStore,
  type EditorConversation,
} from "../../editorChat/store";
import { CommandJournal } from "../journal";
const stub = installVscodeStub({ values: { claudeCodeConfigHelper: {} } });
const vscode = require("vscode") as typeof import("vscode");
Object.defineProperty(vscode.workspace, "isTrusted", {
  value: true,
  configurable: true,
});
const { EditorChatRuntime } =
  require("../../editorChat/runtime") as typeof import("../../editorChat/runtime");
const { ChatCliConfigService } =
  require("../../chat/cli/cliConfig") as typeof import("../../chat/cli/cliConfig");
const { RemoteWorkspaceService } =
  require("../service") as typeof import("../service");

/** A modern runtime's stop token gates dispatch independently of background activity and prior result ACKs. */
test('modern composer admission follows the stop token; legacy runtimes retain their busy guard', () => {
  const service = Object.create(RemoteWorkspaceService.prototype) as any;
  service.stopping = new Set();
  service.restarting = new Set();
  const runtime = {remoteBusy: () => true, remoteRunID: () => ''};
  assert.equal(service.composerBlocked(runtime), false);
  assert.equal(service.composerBlocked({ ...runtime, remotePreparing: () => true }), true);
  runtime.remoteRunID = () => 'current-run';
  assert.equal(service.composerBlocked(runtime), true);
  assert.equal(service.composerBlocked({remoteBusy: () => true}), true);
});

/** Real child process executes one synthetic turn; duplicate commandId never appends a second prompt. */
test(
  "remote dispatch uses the owned real CLI once and returns its final visible result",
  { timeout: 15000 },
  async (t) => {
    const cwd = await fs.mkdtemp(
      path.join(os.tmpdir(), "remote-runtime-dispatch-"),
    );
    const executable = path.join(cwd, "cli");
    await fs.copyFile(
      path.resolve(__dirname, "../../../fixtures/editor-chat-cli.cjs"),
      executable,
    );
    await fs.chmod(executable, 0o700);
    stub.workspaceFolderFsPath = cwd;
    t.mock.method(ChatCliConfigService.prototype, "getConfig", () => ({
      enabled: true,
      cliPath: executable,
      cwd,
      cliArgs: [],
      cliEnv: { CLAUDE_CONFIG_DIR: path.join(cwd, "config") },
      transport: "streamJsonStdio" as const,
    }));
    const manager = {
      getProvider: () => ({ enabled: true }),
      getProviderModel: () => ({ modelId: "m", contextLength: 200000 }),
      isModelEnabled: () => true,
      getGlobalSystemPrompt: () => "",
      getWorkspaceSystemPrompt: () => "",
      getResolvedUiLanguage: () => "en",
      listProviders: () => [],
    } as any;
    const data: EditorConversation = {
      version: 1,
      conversationId: randomUUID(),
      cwd,
      title: "Remote target",
      revision: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
      lastRunState: "idle",
      settings: {
        normalModel: "p/m",
        taskFlowModel: "",
        compactionModel: "",
        reasoningEffort: "auto",
        permissionMode: "acceptEdits",
        subagentsEnabled: false,
        autoCompactEnabled: false,
        codePreviewEnabled: false,
        cacheTtl: "default",
      },
    };
    const store = new EditorConversationStore(cwd, data.conversationId);
    await store.acquire();
    await store.save(data);
    const runtime = new EditorChatRuntime(
      data,
      store,
      { webview: { postMessage: async () => true } },
      manager,
      async () => {},
      async () => {},
    );
    const context = {
      workspaceState: {
        get: (_key: string, fallback: any) => fallback,
        update: async () => {},
      },
      globalStorageUri: { fsPath: cwd },
      secrets: { get: async () => undefined },
    } as any;
    const service = new RemoteWorkspaceService(context, manager),
      owned = service as any,
      frames: any[] = [];
    const { registerRemoteRuntime } = await import("../registry");
    const other = { data: { cwd, conversationId: "other-conversation", messages: [] }, remoteTarget: () => "other:initial",
      remoteReady: () => true, remoteBusy: () => true, remoteWaitingApproval: () => false,
      sendRemote: async () => assert.fail("Must not route into the other conversation"), acknowledgeRemote() {} };
    const { routes } = await import("../../chatRuntime/routeState");
    const previousPending = routes.normal.pendingTurns;
    routes.normal.pendingTurns = 1;
    const unregisterOther = registerRemoteRuntime(other);
    try {
      await runtime.start();
      const journal = new CommandJournal(
        path.join(cwd, "private", "host", "commands.json"),
      );
      await journal.load();
      owned.account = {
        base: "http://127.0.0.1/workspace/",
        userId: "fixture",
        token: "synthetic",
        expiresAt: Date.now() + 100000,
        computer: {
          id: "computer",
          name: "fixture",
          credential: "synthetic",
          identityVersion: 1,
        },
      };
      owned.bindings = [
        {
          cwd,
          workspacePath: "file:///fixture",
          target: runtime.remoteTarget(),
          conversationId: data.conversationId,
          targetVersion: 1,
        },
      ];
      owned.epoch = "epoch";
      owned.generation = 1;
      owned.journal = journal;
      t.mock.method(owned, "send", (value: unknown) => {
        frames.push(value);
      });
      const dispatch = {
        type: "task.dispatch",
        commandId: randomUUID(),
        computerId: "computer",
        workspacePath: "file:///fixture",
        target: runtime.remoteTarget(),
        targetVersion: 1,
        prompt: "Remote fixture",
        deadline: Date.now() + 30000,
        epoch: "epoch",
      };
      await owned.dispatch(dispatch, 1);
      const deadline = Date.now() + 5000;
      while (!runtime.remoteOutcome && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(runtime.remoteOutcome?.status, "succeeded");
      await owned.publish();
      const result = frames.find((frame) => frame.type === "task.result");
      assert.equal(result.commandId, dispatch.commandId);
      assert.ok(result.result.includes("Reply Remote fixture"));
      assert.equal(result.status, "succeeded");
      const count = data.messages.filter(
        (message) => message.role === "user",
      ).length;
      await owned.dispatch(dispatch, 1);
      assert.equal(
        data.messages.filter((message) => message.role === "user").length,
        count,
      );
      assert.equal(
        data.messages.find((message) => message.role === "user")
          ?.remoteCommandId,
        dispatch.commandId,
      );
      const beforeLocal = JSON.stringify(runtime.remoteOutcome);
      const localStarted = new Promise<void>(resolve => {
        const original = (runtime as any).adapter.sendUserMessage.bind((runtime as any).adapter);
        t.mock.method((runtime as any).adapter, "sendUserMessage", async (text: string) => { await original(text); resolve(); });
      });
      await runtime.send("Local message before remote receipt"); await localStarted;
      const localDeadline = Date.now() + 5000;
      while (runtime.isBusy() && Date.now() < localDeadline) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(runtime.isBusy(), false);
      await (runtime as any).events; // Completion persistence follows the visible busy=false transition.
      assert.equal(data.messages.at(-1)?.remoteCommandId, undefined);
      assert.equal(JSON.stringify(runtime.remoteOutcome), beforeLocal);
      assert.equal(runtime.runCompletions().length, 1, 'A local run emits metadata separately from the remote command');
      await owned.publish();
      const localCompletion = frames.find(frame => frame.type === 'run.ended');
      assert.ok(localCompletion);
      assert.equal(localCompletion.status, 'succeeded');
      assert.equal(localCompletion.target, runtime.remoteTarget());
      assert.equal(localCompletion.prompt, undefined);
      assert.match(localCompletion.result, /Reply Local message before remote receipt/);
      assert.doesNotMatch(localCompletion.result, /Reply Remote fixture/);
      assert.equal(journal.get(localCompletion.runId)?.kind, 'run');
      assert.deepEqual(runtime.runCompletions(), [], 'The journal owns replay after runtime acknowledgement');
      const restoredJournal = new CommandJournal(path.join(cwd, 'private', 'host', 'commands.json'));
      await restoredJournal.load();
      assert.equal(restoredJournal.get(localCompletion.runId)?.status, 'succeeded');
      await runtime.cancel();
      assert.equal(JSON.stringify(runtime.remoteOutcome), beforeLocal, "Later local cancellation cannot replace remote results");
      await owned.dispatch(dispatch, 1);
      assert.equal(data.messages.filter(message => message.role === "user").length, count + 1);
      runtime.acknowledgeRemote(dispatch.commandId);
      // Restart only the bound child's process; leave its history and sibling state intact.
      const oldCli = (runtime as any).cli;
      const beforeRestart = data.messages.slice();
      const restart = { ...dispatch, type: 'task.restart', requestId: 'restart-fixture-001', browserId: 'test-view' };
      await owned.restartFrame({ ...restart, target: 'stale-target' }, 1);
      assert.equal(frames.at(-1).code, 'STALE_TARGET');
      await owned.restartFrame(restart, 1);
      assert.equal(frames.at(-1).type, 'task.restartAck');
      assert.equal(frames.at(-1).code, '');
      assert.notEqual((runtime as any).cli, oldCli);
      assert.equal(runtime.remoteTarget(), dispatch.target);
      assert.deepEqual(data.messages, beforeRestart);
      await runtime.cancel();
      t.mock.method(runtime, "remoteBusy", () => true);
      const blocked = { ...dispatch, commandId: randomUUID() };
      await owned.dispatch(blocked, 1);
      assert.equal(journal.get(blocked.commandId)?.status, "rejected");
      assert.equal(data.messages.filter(message => message.role === "user").length, count + 1);
    } finally {
      routes.normal.pendingTurns = previousPending;
      unregisterOther();
      await service.close();
      await runtime.close();
      await fs.rm(cwd, { recursive: true, force: true });
    }
  },
);
