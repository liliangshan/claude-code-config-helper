/** @file Verify the subscription panel's public QR and USD handoffs without connecting to a service. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { remoteRouteURL } from '../routes';

installVscodeStub({ values: {} });
const vs = require('vscode');
vs.ViewColumn = { Active: 1 };
Object.assign(vs.Uri, { joinPath: (base: string, ...parts: string[]) => [base, ...parts].join('/'), parse: (url: string) => url });
const { openSubscriptionPanel } = require('../subscription') as typeof import('../subscription');

/** Build a tiny DOM tree for the compiled webview script, keeping dialogs and user clicks observable. */
function element(tag: string) {
  const handlers: Record<string, () => void> = {};
  return { tag, children: [] as any[], textContent: '', src: '', open: false, disabled: false, attrs: {} as Record<string, string>,
    append(child: any) { this.children.push(child); }, replaceChildren() { this.children = []; },
    setAttribute(key: string, value: string) { this.attrs[key] = value; },
    addEventListener(event: string, cb: () => void) { handlers[event] = cb; },
    click() { assert.ok(!this.disabled); handlers.click(); }, showModal() { this.open = true; },
  };
}

/** Visit rendered elements in document order. */
function descendants(node: ReturnType<typeof element>): ReturnType<typeof element>[] {
  return [node, ...node.children.flatMap(descendants)];
}

/** Exercise the actual webview code and its fenced host IPC without launching a browser. */
for (const [language, route, initial] of [['zh-cn','global','CNY'], ['en','cn','USD']] as const) {
  test(`${language} on ${route}: QR only on click, public USD checkout, no order created`, async t => {
    let receive!: (message: any) => Promise<void>, dispose!: () => void, current = true;
    const opened: string[] = [], sent: any[] = [];
    vs.env.openExternal = async (url: string) => { opened.push(url); return true; };
    vs.window.createWebviewPanel = () => ({ webview: { html: '', cspSource: 'local', asWebviewUri: String, onDidReceiveMessage(fn: typeof receive) { receive = fn; return { dispose() {} }; } }, onDidDispose(fn: () => void) { dispose = fn; }, dispose() { dispose(); } });
    const base = remoteRouteURL(route);
    const panel = openSubscriptionPanel({ base, expiresAt: Date.now() + 60000, token: 'fixture-private' } as any, language, () => current, 'media-root' as any);
    t.after(() => panel.dispose());
    const root = element('main'); let load!: (event: any) => void;
    const script = panel.webview.html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1];
    runInNewContext(script, { acquireVsCodeApi: () => ({ postMessage: (msg: any) => sent.push(msg) }), document: { getElementById: () => root, createElement: element }, window: { addEventListener(_: string, fn: typeof load) { load = fn; } } });
    const prices = ['CNY','USD'].flatMap(currency => ['month','year'].map(period => ({ currency, period, amountMinor: 990 })));
    load({ data: { id: sent[0].id, result: { planCode: 'standard', source: 'purchase', plans: [{code:'standard', prices}] } } });
    const findButton = (name: string) => descendants(root).find(n => n.tag === 'button' && (n.textContent === name || (language === 'zh-cn' && ['CNY','USD'].includes(name) && n.textContent.endsWith(' · '+name))))!;
    const renew = language === 'en' ? 'Renew' : '续费';
    assert.equal(findButton(initial).attrs['aria-pressed'], 'true');
    findButton('CNY').click(); findButton(language === 'en' ? 'Yearly' : '年付').click();
    assert.ok(!descendants(root).some(n => n.tag === 'dialog'));
    findButton(renew).click();
    assert.ok(descendants(root).some(n => n.tag === 'dialog' && n.open));
    assert.ok(descendants(root).some(n => n.tag === 'img' && n.src.endsWith('/cn-subscription.png')));
    assert.equal(sent.length, 1);
    findButton('USD').click(); findButton(renew).click();
    const choice = sent[1]; assert.equal(choice.kind, 'usdCheckout');
    const ticket='d'.repeat(48);
    t.mock.method(require('../client'),'remoteRequest',async (target:string,path:string,body:unknown,auth:unknown)=>{assert.equal(target,base);assert.equal(path,'subscriptions/checkout/handoff');assert.deepEqual(body,{});assert.deepEqual(auth,{token:'fixture-private'});return {ticket};});
    await receive(choice); assert.deepEqual(opened, [base + `checkout?currency=USD&plan=standard&period=year&lang=${language==='en'?'en':'zh-CN'}&via=handoff#ticket=`+ticket]);
    findButton(language==='en'?'Buy with Dodo':'通过 Dodo 购买').click();
    const voice=sent.at(-1);assert.equal(voice.plan,'voice');await receive(voice);
    assert.equal(opened[1],base+`checkout?currency=USD&item=voice&lang=${language==='en'?'en':'zh-CN'}&via=handoff#ticket=`+ticket);
    await receive({ ...choice, plan: 'free' }); await receive({ ...choice, period: 'unexpected' });
    // Hosted USD checkout, not the extension, decides eligibility even for a lifetime gift or missing quotes.
    load({data:{id:sent[0].id,result:{planCode:'unlimited',source:'gift',expiresAt:'2999-12-31T16:00:00Z',plans:[{code:'unlimited',prices:[]}]}}});
    findButton(renew).click(); assert.equal(sent.at(-1).kind,'usdCheckout');
    findButton('CNY').click(); assert.ok(findButton(renew).disabled);
    current = false; await receive(choice); assert.equal(opened.length, 2);
  });
}
