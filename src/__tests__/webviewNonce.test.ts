/** @file Verify per-document CSP and resource binding on the real Webview HTML render paths. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {join, resolve} from 'node:path';
import {installVscodeStub} from '../chat/__tests__/testUtils/vscodeStub';

installVscodeStub({values:{}});
const vs = require('vscode');
const context = {extensionUri:{fsPath:resolve(__dirname,'../..')}};
const sub = () => ({dispose(){}});
Object.assign(vs,{ViewColumn:{Active:1,One:1}});
vs.Uri.joinPath = (base:{fsPath:string}, ...parts:string[]) => ({fsPath:join(base.fsPath,...parts)});
const manager = {onDidChange:sub, getResolvedUiLanguage:()=>'en', getSharedOpenApiCopilotSettings:()=>({globalSystemPrompt:'',workspaceSystemPrompt:''})};
const {ConfigWebviewController} = require('../views/configView');
const {SharedOpenApiCopilotSettingsPanel} = require('../views/sharedSettingsView');
const {ChatViewHost} = require('../chat/chatViewHost');
const {EditorChatManager} = require('../editorChat/manager');
const {LeftChatView} = require('../editorChat/leftView');
const {SetupController} = require('../setup/controller');

/** An inert panel that resolves only the checked-in media assets. */
function panel() {
    return {webview:{html:'',cspSource:'fixture:',asWebviewUri:(u:{fsPath:string})=>u.fsPath,onDidReceiveMessage:sub,postMessage:async()=>true},onDidDispose:sub};
}

const chatPolicy = "default-src 'none'; img-src fixture: https: data:; style-src fixture: 'nonce-N'; script-src 'nonce-N'; font-src fixture:; connect-src 'none';";
/** Inspect the effective policy and every executable/stylesheet nonce. Never include generated values in diagnostics. */
function checkPage(html:string, policy:string, scripts:number, sheets:number) {
    const content = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/i)?.[1];
    const nonce = content?.match(/script-src 'nonce-([A-Za-z0-9+/=_-]+)'/)?.[1];
    assert.ok(content && nonce,'missing script nonce');
    assert.equal(content.split(nonce).join('N'),policy);
    const scriptTags = html.match(/<script\b[^>]*>/gi) ?? [];
    const styleTags = html.match(/<(?:style\b|link\b(?=[^>]*\brel="stylesheet"))[^>]*>/gi) ?? [];
    assert.equal(scriptTags.length,scripts); assert.equal(styleTags.length,sheets);
    const bound = (tag:string) => tag.includes(`nonce="${nonce}"`);
    assert.ok(scriptTags.every(bound),'unbound script');
    if (policy === chatPolicy) {
        assert.equal(scriptTags.filter(tag => tag.includes('taskHistory.js')).length, 1, 'one local history controller');
        assert.equal(scriptTags.filter(tag => tag.includes('fileResults.js')).length, 1, 'one host-only file result renderer');
    }
    if (/style-src[^;]*'nonce-N'/.test(policy)) assert.ok(styleTags.every(bound),'unbound stylesheet');
    assert.ok(!/\{\{(?:nonce|\w+Uri)\}\}/.test(html),'unresolved template resource');
    return nonce;
}

type RenderCase = {name:string; policy:string; scripts:number; sheets:number; render:()=>string|Promise<string>};

/** Build twice through each producer, replacing only platform UI, account transport and CLI startup. */
test('L03 real Webview documents keep their exact CSP and mint a fresh nonce on every render', async t => {
    const main = Object.assign(Object.create(ChatViewHost.prototype),{context});
    const shared = Object.assign(Object.create(SharedOpenApiCopilotSettingsPanel.prototype),{context,manager,mode:'global'});
    const gate = require('../setup/gate'); t.mock.method(gate,'requireSetup',async()=>false);
    // Replace the constructor itself: no editor runtime owns a process, store or subscription in this test.
    const runtime = require('../editorChat/runtime');
    const originalRuntime = runtime.EditorChatRuntime;
    runtime.EditorChatRuntime = class {async start() { /* HTML only */ }};
    t.after(() => {runtime.EditorChatRuntime = originalRuntime;});
    // The renderer needs a presentation lease, not a real process or persistence layer.
    t.mock.method(require('../editorChat/localOwners'),'retainEditorOwner',()=>async()=>{});
    const editor = new EditorChatManager(context,manager);
    const pop = () => {
        const view = panel(); let close = () => {};
        return {...view,onDidDispose:(callback:()=>void)=>{close=callback;return sub();},dispose:()=>close()};
    };
    vs.window.createWebviewPanel = pop;
    const account = {base:'https://work.hlwidc.com/workspace/',computer:{id:'fixture'},expiresAt:Date.now()+60000};
    t.mock.method(require('../remoteWorkspace/client'),'remoteRequest',async (_base:string,action:string)=>{
        if (action.endsWith('/cancel')) return {};
        assert.ok(action.endsWith('/create-account-qr')); return {ticket:'a'.repeat(48),image:'iVBOR'+ 'A'.repeat(8),expiresAt:account.expiresAt};
    });
    const cases:RenderCase[] = [
        {name:'settings',policy:"default-src 'none'; img-src fixture: https: data:; style-src fixture: 'unsafe-inline'; script-src 'nonce-N';",scripts:2,sheets:1,render:()=>{
            const host=panel();const html=Object.assign(Object.create(ConfigWebviewController.prototype),{context,host}).renderHtml();
            assert.ok(html.includes('cloudStorageSettings.js') && html.indexOf('cloudStorageSettings.js')<html.indexOf('configView.js'));
            return html;}},
        {name:'shared settings',policy:"default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-N';",scripts:1,sheets:1,render:()=>shared.renderHtml()},
        {name:'right chat',policy:chatPolicy,scripts:11,sheets:5,render:()=>main.buildHtml(panel().webview)},
        {name:'right setup placeholder',policy:"default-src 'none'; script-src 'nonce-N'",scripts:1,sheets:0,render:async()=>{
            const view=panel();await main.resolveWebviewView(view);return view.webview.html;}},
        {name:'editor chat including identity bootstrap',policy:chatPolicy,scripts:12,sheets:5,render:async()=>{
            const view=panel();await editor.createPanel({conversationId:'fixture',cwd:'/fixture'}, {},view);return view.webview.html;}},
        ...(['chat','list','working','ownerBusy'] as const).map(mode=>({name:`left ${mode}`,policy:mode==='chat'?chatPolicy:"default-src 'none'; style-src fixture:; script-src 'nonce-N'",
            scripts:mode==='chat'?11:1,sheets:mode==='chat'?5:1,render:async()=>{
                const view=panel(),left=Object.assign(Object.create(LeftChatView.prototype),{context,manager,view,visible:true,session:{attach:async()=>{},detach(){}}});
                if(mode==='chat')await left.renderChat(view);
                else if(mode==='list')await left.renderList(view);
                else left.renderRestore(view,mode);
                return view.webview.html;}})),
        {name:'setup wizard',policy:"default-src 'none'; script-src 'nonce-N'; style-src fixture:;",scripts:3,sheets:3,render:()=>{
            const view=panel();SetupController.prototype.attach.call({context,manager},view).dispose();return view.webview.html;}},
        {name:'subscription',policy:"default-src 'none'; img-src fixture:; script-src 'nonce-N'; style-src 'nonce-N'",scripts:1,sheets:1,render:()=>{
            const view=require('../remoteWorkspace/subscription').openSubscriptionPanel(account,'en',()=>true,context.extensionUri);
            try{return view.webview.html;}finally{view.dispose();}}},
        {name:'pairing',policy:"default-src 'none'; img-src data:; script-src 'nonce-N'; style-src 'nonce-N'",scripts:1,sheets:1,render:async()=>{
            let view!:ReturnType<typeof pop>;await require('../remoteWorkspace/pairLogin').showPairLogin(account,undefined,'cn','en',()=>true,(p:typeof view)=>{view=p;});
            try{return view.webview.html;}finally{view.dispose();}}}
    ];
    for (const c of cases) await t.test(c.name, async subtest => {
        // HTML rendering must not depend on the non-cryptographic PRNG, even when it is constant.
        subtest.mock.method(Math,'random',()=>0.5);
        const first = checkPage(await c.render(),c.policy,c.scripts,c.sheets);
        const next = checkPage(await c.render(),c.policy,c.scripts,c.sheets);
        assert.ok(first !== next,'nonce reused across renders');
    });
});
