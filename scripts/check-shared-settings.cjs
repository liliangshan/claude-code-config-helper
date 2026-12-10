/** @file Exercise the complete shared settings panel offline at two actual browser widths. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {browser} = require('./check-setup-draft.cjs');

/** Capture action metadata only; neither clipboard nor user settings are touched. */
function host() {
    const frames = [];
    window.acquireVsCodeApi = () => ({postMessage: ({type, requestId}) => frames.push({type, requestId})});
    window.flow = {count: type => frames.filter(f => f.type === type).length,
        id: type => frames.filter(f => f.type === type).at(-1)?.requestId,
        send: data => window.dispatchEvent(new MessageEvent('message', {data}))};
}

/** Render the production page with two synthetic prompts and the offline host under its own CSP. */
function pageHtml(language = 'zh-cn') {
    require('../out/chat/__tests__/testUtils/vscodeStub').installVscodeStub({values:{},workspaceFolderFsPath:'/synthetic/shared'});
    const vscode = require('vscode');
    vscode.ViewColumn = {One:1};
    const sub = () => ({dispose(){}}), webview = {onDidReceiveMessage:sub};
    vscode.window.createWebviewPanel = () => ({webview, onDidDispose:sub});
    const {SharedOpenApiCopilotSettingsPanel} = require('../out/views/sharedSettingsView');
    SharedOpenApiCopilotSettingsPanel.show({}, {getResolvedUiLanguage:()=>language,
        getSharedOpenApiCopilotSettings:()=>({globalSystemPrompt:'\nG',workspaceSystemPrompt:'W'})}, 'global');
    const nonce = webview.html.match(/<script nonce="([^"]+)"/)[1];
    return webview.html.replace('</head>', `<style>:root{--vscode-editor-background:#222;--vscode-editor-foreground:#eee;--vscode-sideBar-background:#282828;--vscode-descriptionForeground:#ccc;--vscode-panel-border:#555;--vscode-font-family:system-ui;--vscode-input-background:#333;--vscode-input-foreground:#eee;--vscode-button-background:#2672a3;--vscode-button-foreground:white;--vscode-button-secondaryBackground:#444;--vscode-button-secondaryForeground:white}</style><script nonce="${nonce}">(${host.toString()})()</script></head>`);
}

/** Switch actual cards, edit long drafts, deliver stale and matching receipts, then revoke the project scope. */
async function check(driver, url, width) {
    const {targetId} = await driver.command('Target.createTarget',{url:'about:blank'});
    const {sessionId} = await driver.command('Target.attachToTarget',{targetId,flatten:true});
    const cmd = (method,args) => driver.command(method,args,sessionId);
    const evaluate = async expression => {
        const r = await cmd('Runtime.evaluate',{expression,returnByValue:true});
        if (r.exceptionDetails) throw Error('Page evaluation failed');
        return r.result.value;
    };
    const click = async id => {
        const at = await evaluate(`(()=>{const e=document.getElementById(${JSON.stringify(id)});e.scrollIntoView({block:'center'}); const r=e.getBoundingClientRect(), x=r.x+r.width/2,y=r.y+r.height/2;return document.elementFromPoint(x,y)===e?{x,y}:null;})()`);
        assert.ok(at, `${width}px: unreachable ${id}`);
        for (const type of ['mousePressed','mouseReleased']) await cmd('Input.dispatchMouseEvent',{type,...at,button:'left',clickCount:1});
    };
    const check = async (expr,label) => assert.ok(await evaluate(expr), `${width}px: ${label}`);
    await cmd('Emulation.setDeviceMetricsOverride',{width,height:850,deviceScaleFactor:1,mobile:false});
    await cmd('Page.navigate',{url});
    for(let i=0;i<100&&!await evaluate(`window.flow?.count('ready')`);i++) await new Promise(r=>setTimeout(r,25));
    await evaluate(`window.el=id=>document.getElementById(id);window.g=el('global-system-prompt');window.w=el('workspace-system-prompt');window.styleOf=e=>{let s=getComputedStyle(e);return [s.fontSize,s.padding,s.borderRadius,s.borderWidth,s.backgroundColor].join('|')};window.ref=styleOf(el('section-global'));window.refField=styleOf(g)`);
    await check(`innerWidth===${width} && g.value==='\\nG' && el('section-workspace').hidden`, 'initial mode or leading newline');
    await click('global-system-prompt'); await cmd('Input.insertText',{text:'a'.repeat(480)});
    await evaluate(`window.gv=g.value`); await click('tab-workspace'); await click('workspace-system-prompt');
    await cmd('Input.insertText',{text:'b'.repeat(480)}); await evaluate(`window.wv=w.value`);
    await check(`ref===styleOf(el('section-workspace')) && refField===styleOf(w) && document.documentElement.scrollWidth<=innerWidth`, 'card/field style or narrow layout');
    await click('save-workspace'); await click('tab-global'); await click('save-global');
    await check(`g.value===gv && w.value===wv && el('save-global').disabled && el('save-workspace').disabled`, 'independent drafts or pending saves');
    await evaluate(`window.receipt=(scope,requestId,ok)=>flow.send({type:'saveResult',scope,requestId,ok});window.first=flow.id('saveGlobal');receipt('global',first,false)`);
    await check(`g.value===gv && !el('save-global').disabled && el('status-global').textContent.includes('草稿已保留')`, 'retryable failure');
    await click('save-global'); await evaluate(`receipt('global',first,true)`);
    await check(`el('save-global').disabled`, 'stale receipt unlocked retry');
    await click('global-system-prompt'); await cmd('Input.insertText',{text:'new'});
    await evaluate(`receipt('global',flow.id('saveGlobal'),true)`);
    await check(`el('status-global').textContent.includes('尚未保存') && g.value.length===gv.length+3`, 'newer edits marked saved');
    await click('test-simulate-enter'); await click('test-simulate-enter');
    await check(`flow.count('testSimulateEnter')===1 && el('test-simulate-enter').disabled`, 'duplicate external handoff');
    await evaluate(`flow.send({type:'testBusy',busy:false});flow.send({type:'showMode',mode:'workspace'});receipt('workspace',flow.id('saveWorkspace'),true);flow.send({type:'workspaceScope',available:false})`);
    await check(`el('section-global').hidden && !el('workspace-unavailable').hidden && el('save-workspace').disabled && w.value===wv && !el('test-simulate-enter').disabled && document.documentElement.scrollWidth<=innerWidth`, 'scope or layout after command reveal');
    await driver.command('Target.closeTarget',{targetId});
    console.log(`PASS ${width}px: dual drafts, scoped receipts, retry, single manual handoff and scope guard`);
}

/** Keep all fixtures and the offline browser profile outside the workspace. */
async function main() {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(),'shared-settings-'));
    let driver;
    try {
        const page = path.join(tmp,'panel.html');
        await fs.writeFile(page,pageHtml()); driver = browser(tmp);
        for (const width of [320,760]) await check(driver,pathToFileURL(page).href,width);
    } finally {
        if (driver) await driver.close();
        await fs.rm(tmp,{recursive:true,force:true});
    }
}
module.exports = {pageHtml};
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode=1; });
