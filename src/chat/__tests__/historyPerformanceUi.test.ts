/** @file Execute actual shared Webview functions to verify lazy tool bodies and history state preservation. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
const source = readFileSync(resolve(__dirname, '../../../media/chat/main.js'), 'utf8');

/** Minimal DOM retains the production card's click callbacks and visibility state. */
class Element {
    public className = ''; public textContent = ''; public type = '';
    public dataset: Record<string, string> = {};
    public children: Element[] = [];
    public handlers: Record<string, () => void> = {};
    public attributes: Record<string, string> = {};
    public classList = {
        toggle: (name: string) => { const values = new Set(this.className.split(' ')); const add = !values.has(name); if (add) values.add(name); else values.delete(name); this.className = [...values].join(' '); return add; }
    };
    /** Append literal child elements, never parse provider HTML. */
    public appendChild(value: Element): Element { this.children.push(value); return value; }
    /** Retain ARIA state for assertion. */
    public setAttribute(key: string, value: string): void { this.attributes[key] = value; }
    /** Retain handlers so test clicks execute the real implementation. */
    public addEventListener(event: string, action: () => void): void { this.handlers[event] = action; }
}

/** Extract a complete production function using its neighboring documentation boundary. */
function extract(name: string): string {
    const start = source.indexOf('    function ' + name + '(');
    const end = source.indexOf('\n    /**', start);
    assert.ok(start >= 0 && end > start); return source.slice(start, end);
}

test('thousands of collapsed tools never construct output until each explicit expansion', () => {
    let bodies = 0;
    const sandbox = { historyReplayMode: true, document: { createElement: () => new Element() }, tryParseJSON: () => undefined,
        sanitizeToolClassName: () => 'read', pickToolStatusIcon: () => 'ok', createChatToolIcon: () => new Element(),
        buildToolSummaryText: () => 'Read fixture', pickToolStatusLabel: () => 'Done',
        renderToolBody: () => { bodies++; }, updateClaudeTodoStatus() {} };
    const render = runInNewContext(extract('appendToolCard') + '\nappendToolCard;', sandbox);
    const container = new Element();
    for (let i = 0; i < 5830; i++) render(container, { id: String(i), tool: { name: 'Read', status: 'success', input: { file_path: '/fixture' }, resultText: 'output' } });
    assert.equal(bodies, 0);
    const button = container.children[0].children[0];
    button.handlers.click(); assert.equal(bodies, 1); assert.equal(button.attributes['aria-expanded'], 'true');
    button.handlers.click(); button.handlers.click(); assert.equal(bodies, 1);
    assert.match(source, /newNode\.ensureToolBody\(\)/);
    assert.match(source, /node\.ensureToolBody\(\)/);
});

test('sidebar send waits for the matching CLI receipt and never clears intervening edits', () => {
    class TextArea { value = 'fixture'; }
    const input = new TextArea(), file = {path:'fixture.png',source:'manual'};
    const state = {attachments:[file],chatRunning:false,backendRunning:false};
    const frames: {submissionId:string;queueId:string;draftRevision:number}[] = [];
    const vm = { desktopQueueView:true, editorConversationId:undefined, queuePanel:{state:{queueId:"q"}}, composerEl:input, HTMLTextAreaElement:TextArea, composerState:state,
        document:{createElement:()=>({dataset:{},replaceChildren(){}})}, contextPanelEl:null, mainHistory:null, currentLanguage:'en',
        window:{clearTimeout(){},setTimeout(){}},crypto:{randomUUID:()=>String(frames.length+1)},
        post:(message:typeof frames[number])=>frames.push(message),updateComposerAction(){},renderAttachments(){}, autoResizeComposer(){} };
    const recovery=source.slice(source.indexOf('    let pendingSidebarSend;'),source.indexOf('    function sendComposerText()'));
    const harness = runInNewContext('let scrollAfterNextPendingAssistant=false;'+recovery+extract('sendComposerText')+
        '\n({send:sendComposerText, receipt:settleSidebarSend, edit:()=>composerRevision++});',vm);
    harness.send(); harness.send(); assert.equal(frames.length,1); assert.equal(input.value,'fixture');
    harness.receipt({submissionId:'stale',accepted:true}); assert.equal(input.value,'fixture');
    harness.receipt({...frames[0],accepted:false}); assert.equal(input.value,'fixture'); assert.equal(state.attachments[0],file); assert.equal(state.chatRunning,false);
    harness.send(); harness.edit(); input.value='new draft'; harness.receipt({...frames[1],kind:'saved',accepted:true}); assert.equal(input.value,'new draft');
    state.chatRunning=false; harness.send(); harness.receipt({...frames[2],kind:'saved',accepted:true}); assert.equal(input.value,''); assert.equal(state.attachments.length,0);
});

/** A batched patch may arrive on either side of the end of a turn; bubble state never overrules host state. */
test('late pending and finished patches cannot flip a host-confirmed composer state', () => {
    const state = {chatRunning:false,backendRunning:false,hasHostRunningState:false};
    const hostCase = source.slice(source.indexOf("case 'chat/running':"), source.indexOf("case 'route/changed':", source.indexOf("case 'chat/running':")));
    const controls = runInNewContext(extract('setChatPendingFromMessage')+
        `\n({ patch:setChatPendingFromMessage, host:(running)=>{const message={running};switch('chat/running'){${hostCase}}} });`,
        {composerState:state,setChatRunning:(running:boolean)=>{state.chatRunning=running;}});
    controls.host(true); controls.patch(false); assert.equal(state.chatRunning,true);
    controls.host(false); controls.patch(true); assert.equal(state.chatRunning,false);
    controls.host(true); assert.equal(state.chatRunning,true);
});

test('duplicate initialization skips the deep copy and history navigation keeps running/recovery untouched', () => {
    const start = source.indexOf("            case 'session/init':"), end = source.indexOf("            case 'request/usage':", start);
    const block = source.slice(start + "            case 'session/init':".length, end);
    let clones = 0, running = 0, recovery = 0, appended = 0;
    const context: any = { lastSessionInitSignature: 'same', currentCliPath: '/kept', currentCliStatus: 'running', currentCliDetail: '', renderedMessagesCache: [], historyReplayMode: false,
        message: { messages: [{ id: 'same', role: 'assistant', segments: [] }], historyOnly: true, historyPosition: 'older' },
        updateRequestRecoveryStatus: () => { recovery++; }, setChatRunning: () => { running++; }, updateCliStatusText() {},
        buildSessionInitSignature: () => 'same', cloneMessagesForCache: (value: unknown) => { clones++; return value; },
        messagesEl: { querySelector: () => ({}), scrollTop: 100 }, findIncrementalInitStart: () => -1,
        chatClipboard: { reset() {} }, renderEmptyState() {}, syncClaudeTodoFromMessages() {}, appendMessage: () => { appended++; },
        finalizeHistoryReplayAskUser() {}, forceScrollToBottomSettled() {}, syncSessionInitSignatureFromDom() {} };
    runInNewContext('do {' + block + '} while(false);', context);
    assert.equal(clones, 0); assert.equal(appended, 0);
    context.message.replace = true;
    runInNewContext('do {' + block + '} while(false);', context);
    assert.equal(clones, 1); assert.equal(appended, 1); assert.equal(running, 0); assert.equal(recovery, 0);
    assert.equal(context.currentCliPath, '/kept'); assert.equal(context.messagesEl.scrollTop, 0);
});
