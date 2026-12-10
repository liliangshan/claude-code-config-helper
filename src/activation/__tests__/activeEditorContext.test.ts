/** @file R35: count actual default-attachment frames from the main editor subscriptions, without running a Webview or CLI. */
import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
import type {ChatComposerAttachment} from '../../chat/protocol';

installVscodeStub({values:{}});
const vscode = require('vscode');
const {subscribeActiveEditorContext} = require('../wiring') as typeof import('../wiring');
const {postActiveEditorAttachmentToChat} = require('../../chatRuntime/chatMessaging') as typeof import('../../chatRuntime/chatMessaging');
const runtime = require('../../runtime') as typeof import('../../runtime');

/** Attach real main-chat wiring to a fake clock, two editor event sources and a receipt-producing host. */
function fixture(t: TestContext) {
    t.mock.timers.enable({apis:['setTimeout']});
    let active!: () => void, visible!: () => void, selection!: (e:{textEditor:unknown}) => void;
    let reads = 0, accept = true;
    const frames: Array<ChatComposerAttachment | undefined> = [];
    const makeEditor = (file:string) => ({document:{uri:{scheme:'file', fsPath:file}, getText() { reads++; return this.text; }, text:'xx'},
        selection:{start:{line:0, character:0}, end:{line:0, character:0}, isEmpty:true}});
    const a = makeEditor('/fixture/a'), b = makeEditor('/fixture/b');
    Object.assign(vscode.window,{activeTextEditor:a, visibleTextEditors:[a,b],
        onDidChangeVisibleTextEditors(fn:typeof visible) { visible=fn; return {dispose(){}}; },
        onDidChangeActiveTextEditor(fn:typeof active) { active=fn; return {dispose(){}}; },
        onDidChangeTextEditorSelection(fn:typeof selection) { selection=fn; return {dispose(){}}; }});
    runtime.setChatViewHost({postMessage: async (m:{type:string;attachment?:ChatComposerAttachment}) => {
        assert.equal(m.type,'composer/defaultAttachment'); frames.push(m.attachment); return accept;
    }} as never);
    const context = {subscriptions:[]} as unknown as import('vscode').ExtensionContext;
    subscribeActiveEditorContext(context);
    const dispose = () => { for (const d of context.subscriptions.splice(0)) d.dispose(); };
    t.after(() => { dispose(); runtime.setChatViewHost(undefined); });
    return {a, b, frames, reads:()=>reads, dispose, accepting:(v:boolean)=>{accept=v;},
        tick:async(ms=150) => { t.mock.timers.tick(ms); await new Promise<void>(r=>setImmediate(r)); },
        closeVisible:() => {vscode.window.visibleTextEditors=[]; visible();},
        focus:(editor?:typeof a, visible=[a,b]) => {vscode.window.activeTextEditor=editor; vscode.window.visibleTextEditors=visible; active();},
        select:(editor:typeof a,start:number,end=start,line=0) => {editor.selection={start:{line,character:start},end:{line,character:end},isEmpty:start===end}; selection({textEditor:editor});}};
}

/** Empty cursor columns have no wire representation, but selected columns, text and both clear states do. */
test('R35 wiring coalesces cursor and selection bursts without losing meaningful changes', async t => {
    const f=fixture(t); await f.tick(300);
    assert.equal(f.frames.length,1);
    for(let i=1;i<=60;i++) f.select(f.a,i);
    await f.tick(); assert.equal(f.frames.length,1,'redundant same-line cursor frames');
    for(let i=1;i<=40;i++) f.select(f.a,i,i+2);
    await f.tick(); assert.equal(f.frames.length,2); assert.equal(f.reads(),1);
    assert.equal(f.frames.at(-1)?.endColumn,42);
    f.select(f.a,41,43); await f.tick(); assert.equal(f.frames.at(-1)?.startColumn,41);
    f.a.document.text='yy'; f.select(f.a,41,43); await f.tick(); assert.ok(f.frames.at(-1)?.selectedText==='yy');
    f.select(f.a,43); await f.tick(); assert.equal(f.frames.length,5); assert.equal(f.frames.at(-1)?.selectedText,undefined);
    f.select(f.a,0,0,3); await f.tick(); assert.equal(f.frames.at(-1)?.startLine,4);
    f.select(f.a,2,4); f.focus(f.b); await f.tick(); assert.equal(f.frames.length,7); assert.equal(f.frames.at(-1)?.path,f.b.document.uri.fsPath);
    f.select(f.a,1,3); await f.tick(); assert.equal(f.frames.length,7);
    f.select(f.b,3,5); f.focus(undefined); await f.tick(); assert.equal(f.frames.at(-1)?.endColumn,5,'focus moved to Webview during a gesture');
    f.closeVisible(); await f.tick(); assert.equal(f.frames.at(-1),undefined);
    f.closeVisible(); await f.tick(); assert.equal(f.frames.length,9);
});

/** A failed delivery isn't a receipt; explicit Webview initialization can replay an unchanged attachment. */
test('R35 retries on the next refresh, replays explicitly, and cancels pending timers on disposal',async t=>{
    const f=fixture(t); f.accepting(false); f.focus(f.a); await f.tick();
    f.accepting(true); f.select(f.a,2); await f.tick();
    assert.equal(f.frames.length,2);
    await postActiveEditorAttachmentToChat(); assert.equal(f.frames.length,3);
    f.select(f.a,3); await f.tick(); assert.equal(f.frames.length,3);
    f.select(f.a,0,2); f.dispose(); await f.tick(1000); assert.equal(f.frames.length,3);
});

/** Late negative receipts cannot evict a newer delivered selection; disposal cancels startup and drag timers. */
test('R35 an old receipt cannot invalidate the current host snapshot', async t => {
    const f = fixture(t);
    let release!: (delivered:boolean) => void, attempts = 0;
    runtime.setChatViewHost({postMessage: async () => ++attempts === 1
        ? new Promise<boolean>(resolve => {release=resolve;}) : true} as never);
    f.focus(f.a); f.select(f.a,1,3); await f.tick(100);
    assert.equal(attempts,2);
    release(false); await f.tick(0);
    f.select(f.a,1,3); await f.tick(100); assert.equal(attempts,2);
    f.select(f.a,3,5); f.dispose(); await f.tick(500); assert.equal(attempts,2);
});
