/** @file Reload recovery of the main chat from its exact CLI history, without prompt replay. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { projectAttachmentFrame, projectAttachmentRow } from '../../chatQueue/attachmentProjection';
import type { ChatMessage, ExtensionToWebview } from '../../chat/protocol';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
const vscodeStub = installVscodeStub({ values: {} });
const runtime = require('../../runtime') as typeof import('../../runtime');
const lifecycle = require('../cliLifecycle') as typeof import('../cliLifecycle');
const sessions = require('../chatSession') as typeof import('../chatSession');
const messages = require('../webviewMessages') as typeof import('../webviewMessages');
const { ChatCliSessionStore } = require('../../chat/cli/sessionStore') as typeof import('../../chat/cli/sessionStore');
const { ChatViewHost } = require('../../chat/chatViewHost') as typeof import('../../chat/chatViewHost');
const { routes } = require('../routeState') as typeof import('../routeState');

test('R08: safe cache, replacement, paging, native titles and remote records use the same body', async t=>{
    const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'cache-projection-'));
    const privatePath=path.join(cwd,'chat-queues','c'.repeat(64)+'.attachments',randomUUID()+'.txt');
    const body='@user /project/input.txt', dispatch='@'+JSON.stringify(privatePath)+'\n\n'+body;
    const polluted={filePath:privatePath,sourceText:dispatch,title:privatePath,tooltip:privatePath};
    const legacy:ChatMessage={id:randomUUID(),role:'user',createdAt:1,text:dispatch,segments:[
        {kind:'markdown',text:body,...polluted},{kind:'fileRef',text:'notes.md',...polluted},
        {kind:'image',imageUrl:'data:image/png;base64,AQID',alt:privatePath,...polluted}]};
    const binding={queueId:'c'.repeat(64),itemId:randomUUID(),executionId:randomUUID(),revision:1,digest:'b'.repeat(64)};
    const marked:ChatMessage={...legacy,id:randomUUID(),privateAttachmentPrompt:true,attachmentBinding:binding};
    const cache={version:1,messages:[...Array.from({length:80},(_,i)=>({id:String(i),role:'system',segments:[]})),legacy,marked]};
    let saved:any=cache;const original=structuredClone(cache);
    runtime.setExtensionContext({storageUri:{fsPath:cwd},workspaceState:{get:()=>saved,update:async(_k:string,v:any)=>{saved=v;}}} as never);
    t.after(async()=>{runtime.setExtensionContext(undefined);sessions.restorePersistedChatSession();await fs.rm(cwd,{recursive:true,force:true});});
    const safe=(v:unknown)=>!JSON.stringify(v).includes(privatePath) && !JSON.stringify(v).includes('.attachments');
    sessions.restorePersistedChatSession();const restored=sessions.chatSessionState.messages;
    assert.equal(restored.length,80);assert.ok(safe(restored));assert.deepEqual(cache,original);
    assert.ok(restored[78].privateAttachmentPrompt && restored[78].attachmentUnavailable && !restored[78].attachmentBinding);
    assert.ok(restored[79].privateAttachmentPrompt && !restored[79].attachmentUnavailable);assert.deepEqual(restored[79].attachmentBinding,binding);
    await sessions.flushPersistedChatSession();assert.ok(safe(saved));assert.deepEqual(cache,original);
    for(const message of [legacy,marked,...restored.slice(-2)]){
        const visible=projectAttachmentRow(message);
        assert.ok(visible.text===body && visible.segments[2].imageUrl && !visible.segments[1].filePath && !visible.attachmentBinding);
        for(const frame of [{type:'session/init',messages:[message]},{type:'mainHistory/page',messages:[message]},
            {type:'message/append',message},{type:'messages/truncate',replacement:[message]},{type:'session/title',title:dispatch}]){
            const projected=projectAttachmentFrame(frame as ExtensionToWebview);
            assert.ok(safe(projected) && !JSON.stringify(projected).includes('attachmentBinding'));
        }
    }
    const host=new ChatViewHost({} as never);
    try{
        await host.postMessage({type:'session/title',title:dispatch,sessionId:randomUUID()});
        assert.ok(safe(host.getSessionTitle()));
    }finally{host.dispose();}
    const {visibleRecords}=require('../../remoteWorkspace/service') as typeof import('../../remoteWorkspace/service');
    const records=visibleRecords([marked,legacy]);assert.ok(records.length===2 && safe(records) && records.every(r=>r.text===body));
    const file=path.join(cwd,randomUUID()+'.jsonl');
    const bytes=[dispatch,'@'+privatePath,body].map(text=>JSON.stringify({type:'user',uuid:randomUUID(),message:{role:'user',content:[{type:'text',text}]}}));
    bytes.push(JSON.stringify({type:'last-prompt',lastPrompt:dispatch}));await fs.writeFile(file,bytes.join('\n'));
    const page=await sessions.parseSessionJsonl(file);
    assert.ok(safe(page) && page[0].text===body && page[1].text==='' && page[1].attachmentUnavailable && !page[2].privateAttachmentPrompt);
    const fh=await fs.open(file,'r');try{assert.ok(safe(await sessions.readSessionTitle(fh,(await fh.stat()).size)));}finally{await fh.close();}
    assert.ok((await fs.readFile(file,'utf8'))===bytes.join('\n'));
    for (const text of ['@user',body,'@/project/other.attachments/a.txt','@'+privatePath.replace(cwd,cwd+'-other')]){
        const plain:ChatMessage={id:'normal',role:'user',createdAt:1,text,segments:[{kind:'fileRef',filePath:'/project/input.txt',text}]};
        assert.equal(projectAttachmentRow(plain),plain);
    }
});

test('R04: cache bindings never reattach after a persisted local cut, including an empty display',async t=>{
    const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'cache-cut-')),sid=randomUUID();
    const state=new Map<string,any>();const dir=sessions.resolveClaudeProjectDir(cwd,cwd);
    await fs.mkdir(dir,{recursive:true});const file=path.join(dir,sid+'.jsonl');
    await fs.writeFile(file,JSON.stringify({type:'user',uuid:randomUUID(),sessionId:sid,message:{content:'sample'}}));
    const store=new ChatCliSessionStore();await store.writeSessionId(cwd,sid);
    runtime.setExtensionContext({workspaceState:{get:(k:string)=>state.get(k),update:async(k:string,v:any)=>{state.set(k,structuredClone(v));}}} as never);
    t.mock.method(lifecycle,'getChatCliConfigService',()=>({getConfig:()=>({cwd,cliEnv:{CLAUDE_CONFIG_DIR:cwd}})} as never));
    t.mock.method(lifecycle,'getChatCliSessionStore',()=>store);
    try{
        const rows=await sessions.parseSessionJsonl(file);Object.assign(sessions.chatSessionState,{messages:rows,cwd,sessionId:sid});
        await sessions.flushPersistedChatSession();const cache=()=>state.get('claudeRouter.chat.session.v1');
        assert.ok(cache().nativeBindings.rows[0].span);sessions.truncateMainSession(0);await sessions.flushPersistedChatSession();
        assert.ok(cache().localCut && !cache().nativeBindings);sessions.restorePersistedChatSession();await sessions.ensureSidebarHistoryRestored();
        assert.equal(sessions.chatSessionState.messages.length,0);assert.equal(sessions.mainHistoryFile(sessions.chatSessionState.messages),undefined);
        assert.equal(await store.readSessionId(cwd),sid);
    }finally{runtime.setExtensionContext(undefined);sessions.restorePersistedChatSession();await fs.rm(cwd,{recursive:true,force:true});}
});

/** A cached tool cannot still be executing in the new host, and recovery must not rewrite the original cache. */
test('cached sidebar tools without a final result stop spinning on restore', () => {
    const message = { id: 'before', role: 'assistant', createdAt: 1, pending: true,
        segments: ['running', 'pending', 'success', 'failed'].map(status => ({kind: 'tool', tool: {name:'Read',status}})) };
    runtime.setExtensionContext({workspaceState:{get:()=>({version:1,messages:[message]})}} as any);
    try {
        sessions.restorePersistedChatSession();
        const restored = sessions.chatSessionState.messages[0];
        assert.equal(restored.pending, false);
        assert.deepEqual(restored.segments.map(segment => segment.tool?.status), ['interrupted','interrupted','success','failed']);
        assert.equal(message.segments[0].tool.status,'running');
    } finally { runtime.setExtensionContext(undefined); sessions.restorePersistedChatSession(); }
});

test('a refused sidebar send reports only its own draft receipt without appending or writing to a CLI', async () => {
    const gate = require('../../setup/gate') as typeof import('../../setup/gate');
    const posted: any[] = [];
    runtime.setChatViewHost({ postMessage: async (message: unknown) => { posted.push(message); return true; } } as ChatViewHostInstance);
    messages.configureWebviewMessages({ cancelPendingResend: () => {} } as any);
    const before = sessions.chatSessionState.messages.length;
    gate.setCliUpdateInProgress(true);
    try {
        await assert.rejects(messages.handleChatWebviewMessage({type:'user/send',text:'fixture',submissionId:'draft-1'}), /未发送/);
        assert.deepEqual(posted, [{type:'composer/sendReceipt',submissionId:'draft-1',accepted:false}]);
        assert.equal(sessions.chatSessionState.messages.length, before);
    } finally { gate.setCliUpdateInProgress(false); runtime.setChatViewHost(undefined); }
});
type ChatViewHostInstance = InstanceType<typeof ChatViewHost>;

test('shell cd does not move the main transcript or pointer; remote scope still follows the reported boundary', async t => {
    const { StreamJsonCliAdapter } = require('../../chat/cli/cliAdapter') as typeof import('../../chat/cli/cliAdapter');
    const { handleParsedCliEvent } = require('../cliEventHandlers') as typeof import('../cliEventHandlers');
    const { mainRemoteWorkspaceRoot } = require('../../remoteWorkspace/mainRuntime') as typeof import('../../remoteWorkspace/mainRuntime');
    const { ChatCliConfigService } = require('../../chat/cli/cliConfig') as typeof import('../../chat/cli/cliConfig');
    const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sidebar-cd-')));
    const root = path.join(temp, 'project'), child = path.join(root, 'web-console');
    await fs.mkdir(child, { recursive: true }); vscodeStub.workspaceFolderFsPath = root;
    const sid = randomUUID(), store = new ChatCliSessionStore();
    const process = { getCwd: () => root, isRunning: () => true, onChunk: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }) };
    const adapter = new StreamJsonCliAdapter(process as any);
    const previous = routes.normal.process; routes.normal.process = process as any;
    t.mock.method(lifecycle, 'getChatCliSessionStore', () => store);
    const config = new ChatCliConfigService(undefined, () => root);
    try {
        for (const reported of [child, temp, child]) {
            const [event] = adapter.parseOutput({ source: 'stdout', receivedAt: 1, text: JSON.stringify({type: 'system', subtype: 'init', session_id: sid, cwd: reported}) + '\n' });
            await handleParsedCliEvent(event);
            assert.equal(sessions.chatSessionState.cwd, root);
            assert.equal(sessions.chatSessionState.reportedCwd, reported);
            assert.equal(mainRemoteWorkspaceRoot(), reported === temp ? '' : root);
            assert.equal(await store.readSessionId(root), sid);
            assert.equal(await store.readSessionId(reported), undefined);
        }
        vscodeStub.workspaceFolderFsPath = temp; // Simulate another folder becoming the default.
        assert.equal(config.getConfig().cwd, root);
        assert.equal(lifecycle.resolveMainResumeId(config.getConfig().cwd, routes.normal.sessionId, sessions.chatSessionState), sid);
        assert.throws(() => lifecycle.resolveMainResumeId(root, randomUUID(), sessions.chatSessionState));
    } finally {
        adapter.dispose(); routes.normal.process = previous; routes.normal.sessionId = routes.taskFlow.sessionId = '';
        await sessions.clearPersistedChatSession(); vscodeStub.workspaceFolderFsPath = undefined;
        await fs.rm(temp, { recursive: true, force: true });
    }
});

test('empty cache reloads native history and manual resume persists identity before another reload', async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'sidebar-restore-'));
    const configDir = path.join(cwd, 'private-config'); const sid = randomUUID(); const second = randomUUID();
    const state = new Map<string, any>([['claudeRouter.chat.session.v1', { version: 1, updatedAt: Date.now(), messages: [] }]]);
    const context = { workspaceState: { get: (key: string) => state.get(key), update: async (key: string, value: unknown) => { state.set(key, value); } } } as unknown as import('vscode').ExtensionContext;
    const store = new ChatCliSessionStore(); const posted: any[] = [];
    const host = new ChatViewHost(context); (host as any).target = { view: { title: '' }, webview: { postMessage: async (message: any) => { posted.push(message.message); return true; } } };
    runtime.setExtensionContext(context); runtime.setChatViewHost(host);
    t.mock.method(lifecycle, 'getChatCliConfigService', () => ({ getConfig: () => ({ cwd, cliPath: '/synthetic/cli', cliEnv: { CLAUDE_CONFIG_DIR: configDir } }) } as any));
    t.mock.method(lifecycle, 'getChatCliSessionStore', () => store);
    let stopped = 0; let restarted = 0;
    t.mock.method(lifecycle, 'stopSidebarForHistorySwitch', async () => { stopped++; });
    t.mock.method(lifecycle, 'restartChatCliPair', async () => { restarted++; });
    const directory = sessions.resolveClaudeProjectDir(cwd, configDir); await fs.mkdir(directory, { recursive: true });
    /** Create isolated native history; it never invokes a CLI or upstream API. */
    const history = (title: string, sessionId: string) => [
        { type: 'custom-title', customTitle: title },
        { type: 'user', sessionId, uuid: randomUUID(), timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'saved question' }] } },
        { type: 'assistant', sessionId, uuid: randomUUID(), timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'saved answer' }] } }
    ].map(value => JSON.stringify(value)).join('\n') + '\n';
    try {
        await fs.writeFile(path.join(directory, `${sid}.jsonl`), history('Original task', sid));
        await fs.writeFile(path.join(directory, `${second}.jsonl`), history('Second task', second));
        await store.writeSessionId(cwd, sid);
        routes.normal.sessionId = ''; routes.taskFlow.sessionId = '';
        sessions.restorePersistedChatSession(); assert.equal(sessions.chatSessionState.messages.length, 0);
        await Promise.all([sessions.ensureSidebarHistoryRestored(), sessions.ensureSidebarHistoryRestored()]);
        assert.equal(sessions.chatSessionState.messages.length, 2);
        assert.equal(sessions.chatSessionState.sessionId, sid);
        assert.equal(host.getSessionTitle().title, 'Original task');
        assert.equal(state.get('claudeRouter.chat.session.v1').sessionId, sid);
        assert.equal(state.get('claudeRouter.chat.session.v1').messages.length, 2);
        // Simulate 3.2.113 persisting a child cwd on the last init of a successful turn.
        vscodeStub.workspaceFolderFsPath = cwd;
        const child = path.join(cwd, 'web-console'); await fs.mkdir(child);
        const legacy = { ...state.get('claudeRouter.chat.session.v1'), cwd: child, reportedCwd: undefined };
        state.set('claudeRouter.chat.session.v1', legacy);
        sessions.restorePersistedChatSession();
        const originalCache = sessions.chatSessionState.messages;
        const originalFile = path.join(directory, `${sid}.jsonl`);
        await fs.unlink(originalFile);
        await sessions.ensureSidebarHistoryRestored();
        assert.equal(sessions.chatSessionState.cwd, child, 'Missing launch history cannot repair the binding');
        await fs.writeFile(originalFile, history('Conflicting native identity', second));
        await sessions.ensureSidebarHistoryRestored();
        assert.equal(sessions.chatSessionState.cwd, child, 'The JSONL filename alone is not evidence of identity');
        await fs.writeFile(originalFile, history('Original task', sid));
        await sessions.ensureSidebarHistoryRestored();
        assert.equal(sessions.chatSessionState.messages, originalCache);
        assert.equal(sessions.chatSessionState.cwd, cwd); assert.equal(sessions.chatSessionState.reportedCwd, child);
        assert.equal(await store.readSessionId(child), undefined);
        assert.equal(state.get('claudeRouter.chat.session.v1').remoteTargetEpoch, legacy.remoteTargetEpoch);
        sessions.restorePersistedChatSession();
        assert.equal(sessions.chatSessionState.cwd, cwd); assert.equal(sessions.chatSessionState.reportedCwd, child);
        const restoredCache = sessions.chatSessionState.messages;
        await sessions.ensureSidebarHistoryRestored(); assert.equal(sessions.chatSessionState.messages, restoredCache, 'Do not reset a populated matching cache');
        messages.configureWebviewMessages({ clearHttpExpectation: () => {}, cancelPendingResend: () => {} } as any);
        await messages.handleChatWebviewMessage({ type: 'session/resume', sessionId: second });
        assert.equal(state.get('claudeRouter.chat.session.v1').sessionId, second);
        assert.equal(state.get('claudeRouter.chat.session.v1').messages.length, 2);
        assert.equal(posted.filter(item => item.type === 'session/title').at(-1)?.title, 'Second task');
        assert.equal(posted.filter(item => item.type === 'session/init').at(-1)?.replace, true);
        assert.equal(stopped, 1); assert.equal(restarted, 1);
        const originalMessages = sessions.chatSessionState.messages;
        const stopFailure = t.mock.method(lifecycle, 'stopSidebarForHistorySwitch', async () => { throw new Error('synthetic history stop failure'); });
        try {
            await assert.rejects(messages.handleChatWebviewMessage({ type: 'session/resume', sessionId: sid }), /synthetic history stop failure/);
            assert.equal(sessions.chatSessionState.messages, originalMessages);
            assert.equal(await store.readSessionId(cwd, 'normal'), second, 'A failed stop cannot publish or persist another session');
        } finally { stopFailure.mock.restore(); }
        await assert.rejects(messages.handleChatWebviewMessage({ type: 'session/resume', sessionId: randomUUID() }), { code: 'ENOENT' });
        assert.equal(sessions.chatSessionState.messages, originalMessages); assert.equal(stopped, 1);
        assert.equal(await store.readSessionId(cwd, 'normal'), second, 'Failed reads preserve the previous persisted history');
        await messages.handleChatWebviewMessage({ type: 'session/resume', sessionId: second });
        assert.equal(stopped, 2); assert.equal(restarted, 2, 'Selecting the same native history reloads it instead of returning early');
        sessions.restorePersistedChatSession(); await sessions.ensureSidebarHistoryRestored();
        assert.equal(sessions.chatSessionState.sessionId, second); assert.equal(sessions.chatSessionState.messages.length, 2);
        const stale = state.get('claudeRouter.chat.session.v1'); stale.sessionId = sid;
        sessions.restorePersistedChatSession(); await sessions.ensureSidebarHistoryRestored();
        assert.equal(sessions.chatSessionState.sessionId, second, 'Native resume identity wins over an unrelated message cache');
        const preserved = state.get('claudeRouter.chat.session.v1');
        routes.normal.sessionId = ''; routes.taskFlow.sessionId = '';
        const missing = randomUUID(); await store.writeSessionId(cwd, missing);
        for (const unavailable of ['missing', 'empty']) {
            if (unavailable === 'empty') await fs.writeFile(path.join(directory, `${missing}.jsonl`), '{}\n');
            await sessions.ensureSidebarHistoryRestored();
            assert.equal(state.get('claudeRouter.chat.session.v1'), preserved);
            assert.equal(sessions.chatSessionState.sessionId, second);
            assert.equal(sessions.chatSessionState.messages.length, 2);
        }
        assert.throws(() => lifecycle.resolveMainResumeId(cwd, missing, preserved));
        assert.equal(lifecycle.resolveMainResumeId(cwd, undefined, preserved), second);
        assert.throws(() => lifecycle.resolveMainResumeId('/other-workspace', undefined, preserved));
    } finally {
        sessions.chatSessionState.messages = []; sessions.chatSessionState.sessionId = undefined; sessions.chatSessionState.cwd = undefined;
        routes.normal.sessionId = ''; routes.taskFlow.sessionId = '';
        runtime.setExtensionContext(undefined); runtime.setChatViewHost(undefined); host.dispose(); await fs.rm(cwd, { recursive: true, force: true });
    }
});
