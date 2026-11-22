/** @file Remote-office messages stay in their original chat and bypass task/settings queues. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { installVscodeStub } from "../../chat/__tests__/testUtils/vscodeStub";
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
const stub = installVscodeStub({ values: {} });
const entry = require("../entry") as typeof import("../entry");
const runtime = require("../../runtime") as typeof import("../../runtime");
const chatSession = require("../../chatRuntime/chatSession") as typeof import("../../chatRuntime/chatSession");
const messages = require("../../chatRuntime/webviewMessages") as typeof import("../../chatRuntime/webviewMessages");
const { EditorChatRuntime } = require("../../editorChat/runtime") as typeof import("../../editorChat/runtime");
const { LeftChatSession } = require("../../editorChat/leftSession") as typeof import("../../editorChat/leftSession");

/** Forged page paths never replace host-owned context, and each response has its own sink. */
test("chat dialog messages are correlated to each host and do not wait for task queues", async t => {
  const calls: Array<{ owner: string; context: unknown; post: Function }> = [];
  t.mock.method(entry, "receiveRemoteOffice", async (owner: string, _message: unknown, context: unknown, post: Function) => { calls.push({ owner, context, post }); });
  const view = { postMessage: async () => true };
  const host = { postMessage: async () => true, getRemoteOfficeTarget: () => view } as any;
  runtime.setChatViewHost(host);
  const previous = chatSession.chatSessionState.cwd;
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'office-main-root-')));
  stub.workspaceFolderFsPath = root;
  t.after(async () => { stub.workspaceFolderFsPath = undefined; await fs.rm(root,{recursive:true,force:true}); });
  const child = path.join(root, 'subproject'); await fs.mkdir(child);
  chatSession.chatSessionState.cwd = child;
  const never = new Promise<void>(() => {});
  const editor = Object.create(EditorChatRuntime.prototype) as InstanceType<typeof EditorChatRuntime>;
  Object.assign(editor, { closed: false, panelInstanceId: "left-host", settingsQueue: never, data: { cwd: "/left-owned", conversationId: "left-target" } });
  const left = Object.create(LeftChatSession.prototype) as InstanceType<typeof LeftChatSession>;
  Object.assign(left, { operations: never, runtime: editor });
  try {
    const forged = { type: "remoteOffice/open", sessionId: "synthetic-session-1234", cwd: "/forged", conversationId: "other" } as any;
    await messages.handleChatWebviewMessage(forged);
    await editor.receive(forged);
    await left.receive({ ...forged, type: "remoteOffice/reply" });
    assert.deepEqual(calls.map(call => ({ owner: call.owner, context: call.context })), [
      { owner: "main", context: { cwd: root, chatArea: "main", conversationId: "main" } },
      { owner: "left-host", context: { cwd: "/left-owned", chatArea: "parallel", conversationId: "left-target" } },
      { owner: "left-host", context: { cwd: "/left-owned", chatArea: "parallel", conversationId: "left-target" } },
    ]);
    assert.equal((editor as any).settingsQueue, never);
    assert.equal((left as any).operations, never);
  } finally { runtime.setChatViewHost(undefined); chatSession.chatSessionState.cwd = previous; }
});
