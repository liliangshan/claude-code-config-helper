/** @file Main-chat remote sends reuse the original pipeline without routing into parallel chat. */
import { pathToFileURL } from 'node:url';
import assert from "node:assert/strict";
import { test } from "node:test";
import { installVscodeStub } from "../../chat/__tests__/testUtils/vscodeStub";
const stub = installVscodeStub({ values: {} });
const { mainRemoteRuntime, observeMainRemoteEvent, interruptMainRemote } = require("../mainRuntime") as typeof import("../mainRuntime");
const messaging = require("../../chatRuntime/chatMessaging") as typeof import("../../chatRuntime/chatMessaging");
const lifecycle = require("../../chatRuntime/cliLifecycle") as typeof import("../../chatRuntime/cliLifecycle");
const session = require("../../chatRuntime/chatSession") as typeof import("../../chatRuntime/chatSession");
const { routes, resetAllRouteBusy } = require("../../chatRuntime/routeState") as typeof import("../../chatRuntime/routeState");
const { requestRecoveryController, clearHttpExpectation } = require("../../chatRuntime/selfHealing") as typeof import("../../chatRuntime/selfHealing");

/** Main dispatch uses its owned session and reports authoritative completion without reserving the workspace. */
test("main remote command stays in main and retains exact result provenance", async t => {
  const previous = { ...session.chatSessionState }, old = { ...routes.normal };
  Object.assign(session.chatSessionState,{ cwd:"/main-fixture",sessionId:"main-fixture-session",remoteTargetEpoch:"context",messages:[] });
  routes.normal.sessionId = "main-fixture-session";
  const sent: string[] = [];
  routes.normal.adapter = { sendUserMessage:async (text:string) => { sent.push(text); } } as any;
  t.mock.method(lifecycle,"ensureChatCliStarted",async()=>{});
  session.configureChatSession({getModelLabelForRoute:()=>"model"});
  messaging.configureChatMessaging({openBuiltInChat:async()=>{},switchChatRoute:async()=>{},armHttpExpectation(){},clearHttpExpectation(){},cancelPendingResend(){},showChatToast:async()=>{}});
  try {
    await mainRemoteRuntime.sendRemote("only main", "main-command");
    assert.deepEqual(sent,["only main"]);
    assert.equal(session.chatSessionState.messages.filter(message=>message.remoteCommandId === "main-command").length,2);
    await assert.rejects(mainRemoteRuntime.sendRemote("another remote prompt", "other-command"), /UNRESOLVED_TASK/);
    const assistant = session.chatSessionState.messages.find(message=>message.role === "assistant")!;
    assistant.segments = [{ kind: 'tool', tool: { name: 'Read', status: 'running', input: { path: '/private' } } }];
    assert.deepEqual(mainRemoteRuntime.remoteToolNames?.(), ['Read']);
    assistant.pending = false; assistant.segments = [{kind:"markdown",text:"main answer"}];
    observeMainRemoteEvent({type:"done",turnFinished:true,turnResult:{isError:false}});
    assert.equal(Boolean(mainRemoteRuntime.remoteOutcome),false,"Pending CLI state cannot become a successful result");
    resetAllRouteBusy();
    assert.equal(mainRemoteRuntime.remoteOutcome?.status,"succeeded");
    assert.equal(mainRemoteRuntime.remoteOutcome?.text,"main answer");
    await messaging.sendUserMessageToCli("local message while remote receipt is pending");
    assert.equal(sent.at(-1), "local message while remote receipt is pending");
    assert.equal(session.chatSessionState.messages.at(-1)?.remoteCommandId, undefined);
    assert.equal(mainRemoteRuntime.remoteOutcome?.text, "main answer", "Local replies must not replace the unacknowledged remote result");
    const target = mainRemoteRuntime.remoteTarget();
    session.chatSessionState.remoteTargetEpoch = "new-context";
    assert.notEqual(mainRemoteRuntime.remoteTarget(),target);
  } finally {
    mainRemoteRuntime.acknowledgeRemote("main-command");
    requestRecoveryController.cancelRecovery("cleanup"); clearHttpExpectation("cleanup"); resetAllRouteBusy();
    Object.assign(session.chatSessionState,previous); Object.assign(routes.normal,old);
  }
});

/** A late main-chat tool result updates its original record and immediately invalidates the remote snapshot. */
test('main tool result publishes in place even after a newer user message', async () => {
  const previous = { ...session.chatSessionState };
  const { handleParsedCliEvent } = await import('../../chatRuntime/cliEventHandlers');
  const { onRemoteChange } = await import('../registry');
  const { visibleRecords } = await import('../service');
  let updates = 0; const release = onRemoteChange(() => { updates++; });
  session.configureChatSession({getModelLabelForRoute:()=> 'fixture'});
  Object.assign(session.chatSessionState, { messages: [
    {id:'old',role:'assistant',createdAt:1,segments:[{id:'call',requestId:'request',kind:'tool',tool:{name:'Bash',status:'running'}}]},
    {id:'new-user',role:'user',createdAt:2,segments:[],text:'next'},
    {id:'current',role:'assistant',createdAt:3,pending:true,segments:[]},
  ], activeAssistantMessageId:'current' });
  try {
    await handleParsedCliEvent({type:'segments',segments:[{id:'call',requestId:'request',kind:'tool',tool:{name:'Bash',status:'success',resultText:'exact output'}}]});
    const tools=visibleRecords(session.chatSessionState.messages).filter(record=>record.role==='tool');
    assert.equal(tools.length,1);assert.equal(tools[0].toolResult,'exact output');assert.ok(updates>0);
  } finally { release();Object.assign(session.chatSessionState,previous); }
});

/** A streamed path-only patch immediately synchronizes its original main-chat call without leaking other arguments. */
test('main tool paths publish immediately and preserve call identity before output exists', async () => {
  const previous = { ...session.chatSessionState };
  const { handleParsedCliEvent } = await import('../../chatRuntime/cliEventHandlers');
  const { onRemoteChange } = await import('../registry');
  const { visibleRecords } = await import('../service');
  let updates = 0; const release = onRemoteChange(() => { updates++; });
  session.configureChatSession({ getModelLabelForRoute: () => 'fixture' });
  Object.assign(session.chatSessionState, { messages: [
    { id: 'owner', role: 'assistant', pending: true, createdAt: 1, segments: [{ id: 'path-call', requestId: 'request', kind: 'tool', tool: { name: 'Read', status: 'running', input: {} } }] },
  ], activeAssistantMessageId: 'owner' });
  try {
    const id = visibleRecords(session.chatSessionState.messages)[0].id;
    await handleParsedCliEvent({ type: 'segments', segments: [{ id: 'path-call', requestId: 'request', kind: 'tool', tool: { name: 'Read', status: 'running', input: { file_path: '/work/main.ts', content: 'PRIVATE_INPUT' } } }] });
    const records = visibleRecords(session.chatSessionState.messages);
    assert.equal(records.length, 1); assert.equal(records[0].id, id);
    assert.deepEqual(records[0].toolPaths, ['/work/main.ts']); assert.ok(updates > 0);
    assert.equal(records[0].toolResult, undefined); assert.doesNotMatch(JSON.stringify(records), /PRIVATE_INPUT/);
  } finally { release(); Object.assign(session.chatSessionState, previous); }
});

/** Main questions retain their original adapter and support remote answers without generic tool approval. */
test('main AskUserQuestion returns answers through the original CLI and rejects replaced adapters', async () => {
  const {handleToolPermissionRequest,handleAskUserAnswers}=await import('../../chatRuntime/cliEventHandlers');
  const {pendingAskUserRequests}=await import('../../chatRuntime/routeState');
  const {clearQuestions}=await import('../questions');
  const previous=routes.normal.adapter;const replies:any[]=[];
  const adapter={respondToToolPermissionConfirmed:async(id:string,response:unknown)=>{replies.push({id,response});},respondToToolPermission:(id:string,response:unknown)=>{replies.push({id,response});}};
  routes.normal.adapter=adapter as any;
  try {
    await handleToolPermissionRequest({type:'tool/permissionRequest',requestId:'main-ask',toolName:'AskUserQuestion',input:{questions:[{question:'Main?',options:[{label:'A'},{label:'B'}]}]}} as any,'normal');
    const question=mainRemoteRuntime.remoteQuestions!()[0];assert.ok(question);
    await mainRemoteRuntime.answerRemoteQuestion!(question.id,[{selected:[0]}],'main notes');
    assert.equal(replies.length,1);assert.equal(replies[0].response.updatedInput.answers['Main?'],'A');
    handleAskUserAnswers({type:'askUser/answers',requestId:'main-ask',route:'normal',answers:{'Main?':'B'}});assert.equal(replies.length,1);
    await handleToolPermissionRequest({type:'tool/permissionRequest',requestId:'stale',toolName:'AskUserQuestion',input:{questions:[{question:'Old?',options:[{label:'A'}]}]}} as any,'normal');
    const stale=mainRemoteRuntime.remoteQuestions!()[0];routes.normal.adapter={} as any;
    await assert.rejects(mainRemoteRuntime.answerRemoteQuestion!(stale.id,[{selected:[0]}]),/QUESTION_EXPIRED/);
  } finally {pendingAskUserRequests.clear();clearQuestions(pendingAskUserRequests);routes.normal.adapter=previous;}
});

/** A failed webview post can be recovered on ready; stale desktop/fallback actions cannot answer a reused CLI request ID. */
test('undelivered main question survives ready and keeps exactly one original answer', async () => {
  const handlers = await import('../../chatRuntime/cliEventHandlers');
  const route = await import('../../chatRuntime/routeState');
  const runtime = await import('../../runtime');
  const window = require('vscode').window;
  const previousHost = runtime.getChatViewHost(), previousAdapter = routes.normal.adapter, previousPrompt = window.showInformationMessage;
  const frames: any[] = [], replies: any[] = [], decisions: Array<(value:string)=>void> = [];
  let delivered = false;
  window.showInformationMessage = () => new Promise(resolve => decisions.push(resolve));
  runtime.setChatViewHost({postMessage:async (m:unknown)=>{frames.push(m);return delivered;}} as never);
  const adapter = () => ({respondToToolPermission:(id:string,r:any)=>replies.push([id,r.behavior]),
    respondToToolPermissionConfirmed:async(id:string,r:any)=>{replies.push([id,r.behavior]);}});
  const ask = {type:'tool/permissionRequest' as const,rawRequest:{},requestId:'same-cli-id',toolName:'AskUserQuestion',input:{questions:[{question:'Choose?',options:[{label:'A'}]}]}};
  const local = (requestId:string) => handlers.handleAskUserAnswers({type:'askUser/answers',route:'normal',requestId,answers:{'Choose?':'A'}});
  try {
    routes.normal.adapter=adapter() as never;
    await handlers.handleToolPermissionRequest(ask,'normal'); const stale=frames.at(-1).requestId;
    assert.equal(decisions.length,1); assert.equal(replies.length,0);
    route.clearMainQuestions(); routes.normal.adapter=adapter() as never;
    await handlers.handleToolPermissionRequest(ask,'normal'); const id=frames.at(-1).requestId;
    assert.notEqual(stale,id); delivered=true; await handlers.replayMainQuestions(); assert.equal(frames.at(-1).requestId,id);
    decisions[0]('拒绝本次提问');local(stale);await Promise.resolve();assert.equal(replies.length,0);
    await mainRemoteRuntime.answerRemoteQuestion!(mainRemoteRuntime.remoteQuestions!()[0].id,[{selected:[0]}]);
    decisions[1]('拒绝本次提问');local(id);await Promise.resolve();assert.deepEqual(replies,[['same-cli-id','allow']]);
    await handlers.handleToolPermissionRequest({...ask,input:undefined},'normal');assert.deepEqual(replies.at(-1),['same-cli-id','deny']);
    delivered=false;await handlers.handleToolPermissionRequest(ask,'normal');decisions[2]('拒绝本次提问');await Promise.resolve();
    assert.equal(route.pendingAskUserRequests.size,0);assert.deepEqual(replies.at(-1),['same-cli-id','deny']);
  } finally {route.clearMainQuestions();routes.normal.adapter=previousAdapter;runtime.setChatViewHost(previousHost);window.showInformationMessage=previousPrompt;}
});

/** Unexpected process exit is unknown rather than a fabricated success or retry. */
test("main remote interruption preserves uncertainty", async t => {
  const previous = { ...session.chatSessionState };
  Object.assign(session.chatSessionState,{cwd:"/main-exit",messages:[],remoteTargetEpoch:"exit-context"});
  t.mock.method(messaging,"sendUserMessageToCli",async()=>{});
  try {
    await mainRemoteRuntime.sendRemote("synthetic","exit-command");
    interruptMainRemote(false);
    assert.equal(mainRemoteRuntime.remoteOutcome?.status,"unknown");
    await assert.rejects(mainRemoteRuntime.sendRemote("not a retry","other-command"),/UNRESOLVED_TASK/);
  } finally { mainRemoteRuntime.acknowledgeRemote("exit-command"); Object.assign(session.chatSessionState,previous); }
});

/** Real CLI message_stop boundaries must preserve remote ownership and ignore the final usage-only assistant row. */
test('main streamed remote reply survives tool and usage message splits', async t => {
  const previous = { ...session.chatSessionState }, old = { ...routes.normal };
  const { StreamJsonCliAdapter } = await import('../../chat/cli/cliAdapter');
  const { handleParsedCliEvent } = await import('../../chatRuntime/cliEventHandlers');
  const { mainOutputCommandId } = await import('../mainToken');
  const { RemoteWorkspaceService } = await import('../service');
  const { CommandJournal } = await import('../journal');
  const fs = await import('node:fs/promises'), os = await import('node:os'), path = await import('node:path');
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'main-mail-stream-')));
  stub.workspaceFolderFsPath = directory;
  t.after(() => { stub.workspaceFolderFsPath = undefined; });
  const service = new RemoteWorkspaceService({ workspaceState: { get: (_key: string, fallback: unknown) => fallback }, secrets: { get: async () => undefined } } as any, { listProviders: () => [] } as any);
  const journal = new CommandJournal(path.join(directory, 'commands.json'));
  await journal.load();
  const frames: any[] = [];
  const owned = service as any;
  owned.account = { token: 'PRIVATE_FIXTURE_TOKEN', computer: { id: 'pc', credential: 'PRIVATE_FIXTURE_CREDENTIAL' } };
  owned.epoch = 'mail-owner'; owned.journal = journal;
  owned.bindings = [{ cwd: directory, workspacePath: pathToFileURL(directory).href, chatArea: 'main', conversationId: 'main', target: 'main:stream-context', targetVersion: 1 }];
  t.mock.method(owned, 'send', (frame: unknown) => frames.push(frame));
  Object.assign(session.chatSessionState, { cwd: directory, sessionId: 'stream-session', messages: [], activeAssistantMessageId: undefined, remoteTargetEpoch: 'stream-context' });
  const adapter = new StreamJsonCliAdapter({ onChunk: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }), getCwd: () => directory } as any);
  routes.normal.sessionId = 'stream-session';
  routes.normal.adapter = { sendUserMessage: async () => {} } as any;
  session.configureChatSession({ getModelLabelForRoute: () => 'fixture' });
  messaging.configureChatMessaging({ openBuiltInChat: async () => {}, switchChatRoute: async () => {}, armHttpExpectation() {}, clearHttpExpectation() {}, cancelPendingResend() {}, showChatToast: async () => {} });
  t.mock.method(lifecycle, 'ensureChatCliStarted', async () => {});
  /** Deliver genuine serialized stdout through the production parser and main-chat event handler. */
  const feed = async (record: Record<string, unknown>) => {
    for (const event of adapter.parseOutput({ source: 'stdout', text: JSON.stringify(record) + '\n', receivedAt: Date.now() })) await handleParsedCliEvent(event);
  };
  try {
    resetAllRouteBusy();
    await mainRemoteRuntime.sendRemote('remote fixture', 'stream-command');
    await feed({ type: 'tool_use', id: 'call-one', name: 'Read', input: { file_path: '/private/file' } });
    await feed({ type: 'message_stop' });
    await feed({ type: 'message_start', message: { id: 'final-message', role: 'assistant', content: [] } });
    await feed({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    await feed({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ACTUAL_FINAL_REPLY' } });
    await feed({ type: 'content_block_stop', index: 0 });
    await feed({ type: 'message_stop' });
    assert.equal(Boolean(mainRemoteRuntime.remoteOutcome), false, 'message_stop alone cannot complete a task');
    await feed({ type: 'result', subtype: 'success', is_error: false, result: 'ACTUAL_FINAL_REPLY', session_id: 'stream-session', usage: { input_tokens: 10, output_tokens: 5 } });
    const outcome = mainRemoteRuntime.remoteOutcome;
    assert.equal(outcome?.status, 'succeeded');
    assert.equal(outcome?.finalReply, 'ACTUAL_FINAL_REPLY');
    assert.match(outcome?.text || '', /ACTUAL_FINAL_REPLY/);
    const messages = session.chatSessionState.messages.filter(message => message.role === 'assistant');
    assert.equal(messages.length, 1, 'API message boundaries must not create an orphan usage bubble');
    assert.ok(messages.every(message => message.remoteCommandId === 'stream-command'));
    assert.ok(messages[0].segments.some(segment => segment.kind === 'usage'));
    assert.equal(messages[0].pending,false);assert.equal(session.chatSessionState.activeAssistantMessageId,undefined);
    assert.equal(mainOutputCommandId(), undefined, 'terminal evidence releases current-send ownership');
    await journal.put({ id: 'stream-command', hash: 'fixture', path: pathToFileURL(directory).href, chatArea: 'main', conversationId: 'main', target: 'main:stream-context', targetVersion: 1, status: 'running', seq: 1 });
    await owned.publish();
    const published = frames.find(frame => frame.type === 'task.result');
    assert.equal(published?.finalReply, 'ACTUAL_FINAL_REPLY');
    assert.match(published?.result || '', /ACTUAL_FINAL_REPLY/);
    const restored = new CommandJournal(path.join(directory, 'commands.json'));
    await restored.load();
    assert.equal(restored.get('stream-command')?.finalReply, 'ACTUAL_FINAL_REPLY', 'the actual mail payload survives durable journal replay');
    await messaging.sendUserMessageToCli('new local message while old receipt is pending');
    await feed({ type: 'message_stop' });
    await session.appendAssistantSegments([{ kind: 'markdown', text: 'UNRELATED_LOCAL_REPLY' }], true);
    assert.equal(session.chatSessionState.messages.at(-1)?.remoteCommandId, undefined);
    assert.equal(mainRemoteRuntime.remoteOutcome?.finalReply, 'ACTUAL_FINAL_REPLY');
  } finally {
    adapter.dispose(); mainRemoteRuntime.acknowledgeRemote('stream-command'); interruptMainRemote(false);
    await service.close(); await fs.rm(directory, { recursive: true, force: true });
    requestRecoveryController.cancelRecovery('cleanup'); clearHttpExpectation('cleanup'); resetAllRouteBusy();
    Object.assign(session.chatSessionState, previous); Object.assign(routes.normal, old);
  }
});

/** Background work protects the process, not the foreground notification. */
test('local main completion still requires a CLI result and answered questions', () => {
  const previous = { ...session.chatSessionState };
  const { beginMainNotificationRun } = require('../mainRuntime') as typeof import('../mainRuntime');
  const { pendingAskUserRequests, chatCliCancelState } = require('../../chatRuntime/routeState') as typeof import('../../chatRuntime/routeState');
  Object.assign(session.chatSessionState, { sessionId: 'local-mail-session', remoteTargetEpoch: 'local-mail', messages: [
    { id: 'old-assistant', role: 'assistant', createdAt: 1, segments: [{ kind: 'markdown', text: 'OLD_REPLY_MUST_NOT_BE_MAILED' }] },
  ] });
  try {
    resetAllRouteBusy();
    beginMainNotificationRun();
    assert.deepEqual(mainRemoteRuntime.runCompletions?.(), []);
    session.chatSessionState.messages.push({ id: 'current-assistant', role: 'assistant', createdAt: 2, segments: [
      { kind: 'markdown', text: 'intermediate text' },
      { kind: 'tool', tool: { name: 'Read', status: 'success', resultText: 'PRIVATE_TOOL' } },
      { kind: 'markdown', text: 'CURRENT_FINAL_REPLY' },
    ] });
    observeMainRemoteEvent({ type: 'backgroundTasks/snapshot', sessionId: 'local-mail-session', tasks: [{ taskId: 'local-background' }] } as any);
    observeMainRemoteEvent({ type: 'done', turnFinished: true, turnResult: { isError: false } });
    assert.equal(mainRemoteRuntime.remoteBusy(), true);
    assert.equal(mainRemoteRuntime.remoteTurnBusy?.(), false);
    pendingAskUserRequests.set('local-question', { route: 'normal', input: {}, viewId:'local-test', adapter:routes.normal.adapter!,epoch:session.chatSessionState.remoteTargetEpoch });
    assert.deepEqual(mainRemoteRuntime.runCompletions?.(), []);
    observeMainRemoteEvent({ type: 'backgroundTasks/update', taskId: 'local-background', patch: { status: 'completed' }, sessionId: 'local-mail-session' } as any);
    assert.deepEqual(mainRemoteRuntime.runCompletions?.(), []);
    session.chatSessionState.messages.push({ id: 'usage-tail', role: 'assistant', createdAt: 3, segments: [{ kind: 'usage', usage: { inputTokens: 5, outputTokens: 5 } }] });
    pendingAskUserRequests.delete('local-question');
    const completed = mainRemoteRuntime.runCompletions!();
    assert.equal(completed.length, 1);
    assert.equal(completed[0].status, 'succeeded');
    assert.equal(completed[0].result, 'CURRENT_FINAL_REPLY');
    mainRemoteRuntime.acknowledgeRun!(completed[0].runId);
    assert.deepEqual(mainRemoteRuntime.runCompletions?.(), []);
    beginMainNotificationRun();
    chatCliCancelState.requested = true;
    interruptMainRemote(false, true);
    assert.deepEqual(mainRemoteRuntime.runCompletions?.(), [], 'SIGINT alone is not cancellation evidence');
    observeMainRemoteEvent({ type: 'done', turnFinished: true, turnResult: { isError: true } });
    const cancelled = mainRemoteRuntime.runCompletions!();
    assert.equal(cancelled[0].status, 'cancelled');
    mainRemoteRuntime.acknowledgeRun!(cancelled[0].runId);
    beginMainNotificationRun();
    interruptMainRemote(true);
    const stopped = mainRemoteRuntime.runCompletions!();
    assert.equal(stopped[0].status, 'cancelled', 'Confirmed process exit can settle an explicit cancellation');
    mainRemoteRuntime.acknowledgeRun!(stopped[0].runId);
  } finally {
    chatCliCancelState.requested = false;
    pendingAskUserRequests.delete('local-question');
    interruptMainRemote(false);
    Object.assign(session.chatSessionState, previous);
  }
});

/** The main message window is bounded; trimming older entries must not shift a run-start array index beyond its real final reply. */
test('local main mail retains final reply after the message window is trimmed', () => {
  const previous = { ...session.chatSessionState };
  const { beginMainNotificationRun } = require('../mainRuntime') as typeof import('../mainRuntime');
  Object.assign(session.chatSessionState, { messages: Array.from({ length: 160 }, (_, index) => ({
    id: 'prior-' + index, role: 'assistant', createdAt: index, segments: [{ kind: 'markdown', text: 'OLD_REPLY' }],
  })), activeAssistantMessageId: undefined, remoteTargetEpoch: 'trim-fixture' });
  try {
    resetAllRouteBusy();
    beginMainNotificationRun();
    session.chatSessionState.messages.push({ id: 'trimmed-run-final', role: 'assistant', createdAt: 161, segments: [{ kind: 'markdown', text: 'FINAL_AFTER_WINDOW_TRIM' }] });
    session.trimInMemoryChatMessages();
    session.chatSessionState.messages.push({ id: 'trimmed-run-usage', role: 'assistant', createdAt: 162, segments: [{ kind: 'usage', usage: { outputTokens: 5 } }] });
    session.trimInMemoryChatMessages();
    observeMainRemoteEvent({ type: 'done', turnFinished: true, turnResult: { isError: false } });
    const events = mainRemoteRuntime.runCompletions!();
    assert.equal(events.length, 1);
    assert.equal(events[0].result, 'FINAL_AFTER_WINDOW_TRIM');
    mainRemoteRuntime.acknowledgeRun!(events[0].runId);
  } finally {
    interruptMainRemote(false); Object.assign(session.chatSessionState, previous);
  }
});

/** Remote message state must never participate in image submission or workspace storage admission. */
test("image generation remains independent before, during and after remote main messages", async t => {
  const fs = await import("node:fs/promises"), os = await import("node:os"), path = await import("node:path");
  const { randomUUID } = await import("node:crypto");
  const { RemoteWorkspaceService } = await import("../service");
  const { ImageToolHost } = await import("../../imageTools/imageToolHost");
  const { defaultImageConfig } = await import("../../imageTools/types");
  const vscode = require("vscode");
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "main-remote-image-")));
  const previous = { ...session.chatSessionState };
  const oldFolders = Object.getOwnPropertyDescriptor(vscode.workspace, "workspaceFolders");
  const oldTrusted = vscode.workspace.isTrusted;
  const state = new Map<string, unknown>();
  const context = {
    globalStorageUri: { fsPath: root },
    secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} },
    workspaceState: { get: (key: string, fallback: unknown) => state.get(key) ?? fallback, update: async (key: string, value: unknown) => { state.set(key, value); } },
  } as unknown as import("vscode").ExtensionContext;
  const manager = { listProviders: () => [], onDidChange: () => ({ dispose() {} }), getResolvedUiLanguage: () => "en" } as unknown as import("../../configManager").ConfigManager;
  Object.assign(session.chatSessionState, { cwd: root, messages: [], remoteTargetEpoch: "image-context" });
  Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, get: () => [{ uri: { fsPath: root, scheme: "file" } }] });
  vscode.workspace.isTrusted = true;
  t.mock.method(messaging, "sendUserMessageToCli", async () => {});
  const remote = new RemoteWorkspaceService(context, manager);
  const host = new ImageToolHost(context, manager);
  t.mock.method(host as any, "autoOpenImages", async () => {});
  const commandId = randomUUID(), scope = { cwd: root, id: "a".repeat(64), title: "Main image" };
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  let calls = 0;
  try {
    await host.initialize();
    await host.config.save({ expectedRevision: 0, keyAction: "keep", config: { ...defaultImageConfig(), enabled: true, modelId: "fixture", baseUrl: "https://example.invalid", authMode: "none" } });
    const queue = await (host as any).queue(root);
    queue.client.generate = async () => { calls++; return [{}]; };
    queue.client.load = async () => png;
    const initial = await host.execute(scope, "openapi_generate_image", { prompt: "fixture", size: "1x1" }, randomUUID(), () => true);
    assert.equal(initial.isError, undefined); await queue.idle(); assert.equal(calls, 1);
    await mainRemoteRuntime.sendRemote("synthetic image request", commandId);
    assert.equal(routes.normal.busy, false, "Image calls may arrive between relay requests");
    const source = path.join(root, "reference.png"); await fs.writeFile(source, png);
    for (const name of ["openapi_generate_image", "openapi_edit_image"]) {
      const requestId = randomUUID();
      const args = { prompt: "fixture", size: "1x1", ...(name === "openapi_edit_image" ? { image: source } : {}) };
      const accepted = await host.execute(scope, name, args, requestId, () => true);
      assert.equal(accepted.isError, undefined, JSON.stringify(accepted));
      await queue.idle();
      const task = await queue.store.get(scope.id, JSON.parse(String(accepted.content[0].text)).taskId);
      assert.equal(task.status, "succeeded"); assert.equal(task.images.length, 1);
      assert.deepEqual(await host.execute(scope, name, args, requestId, () => true), accepted);
    }
    assert.equal(calls, 3, "Only mock generation runs, once for each distinct submission");
    interruptMainRemote(false);
    const later = await host.execute({ ...scope, id: "b".repeat(64) }, "openapi_generate_image", { prompt: "fixture", size: "1x1" }, randomUUID(), () => true);
    assert.equal(later.isError, undefined); await queue.idle(); assert.equal(calls, 4);
    assert.equal(mainRemoteRuntime.remoteOutcome?.status, "unknown", "Image work must not erase remote receipt evidence");
  } finally {
    interruptMainRemote(false); mainRemoteRuntime.acknowledgeRemote(commandId);
    await host.close(); await remote.close();
    Object.assign(session.chatSessionState, previous);
    if (oldFolders) Object.defineProperty(vscode.workspace, "workspaceFolders", oldFolders);
    vscode.workspace.isTrusted = oldTrusted;
    await fs.rm(root, { recursive: true, force: true });
  }
});
