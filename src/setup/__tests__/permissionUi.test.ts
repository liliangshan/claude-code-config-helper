/** @file Exercise the real setup and shared permission menu offline, without writing settings or starting a CLI. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

const source = ['chat/permissionPicker.js','setup.js'].map(file => readFileSync(resolve(__dirname, '../../../media', file), 'utf8')).join('\n');

/** Small dialog-capable DOM used only by the offline rendering test. */
class Control {
    public children: Control[] = []; public parent?: Control;
    public id = ''; public textContent = ''; public value = ''; public disabled = false; public isConnected = true;
    public dataset: Record<string,string> = {}; public attrs: Record<string,string> = {}; public style = {};
    public onclick?: () => void;
    public readonly listeners = new Map<string,Function>();
    /** Capture a node created by the real widget. */
    constructor(public readonly tag='div') {}
    /** Append children with their owning element. */
    append(...items:Control[]) { for(const item of items) {item.parent=this; this.children.push(item);} }
    /** Discard a previous step on re-render. */
    replaceChildren() {this.children=[];}
    /** Track ARIA metadata. */
    setAttribute(key:string,val:string) {this.attrs[key]=val;}
    /** No advanced sections start expanded. */
    querySelector() {return null;}
    /** Return wizard action controls for the in-flight submission lock. */
    querySelectorAll(selector:string) {return this.all().filter(c=>selector.split(',').includes(c.tag));}
    /** Flatten live DOM descendants. */
    all():Control[] {return [this,...this.children.flatMap(c=>c.all())];}
    /** Register keyboard/cancel events without a real window. */
    addEventListener(key:string,fn:Function) {this.listeners.set(key,fn);}
    /** Simulated top-layer dialog methods. */
    showModal() {} close() {} focus() {}
    /** Detach the closed dialog. */
    remove() {if(this.parent)this.parent.children=this.parent.children.filter(c=>c!==this);}
    /** Deterministic placement anchor. */
    getBoundingClientRect(){return {left:0,top:100,bottom:128,right:230};}
}

test('both titles and descriptions localize; advanced settings are retained and only Finish posts staged changes',()=>{
    const page=new Control(),body=new Control(),posted:any[]=[];body.append(page);
    const ids:Record<string,Control>={page,title:new Control(),environment:new Control(),error:new Control()};
    let receive!:(e:any)=>void;
    runInNewContext(source,{document:{body,documentElement:{},createElement:(name:string)=>new Control(name),getElementById:(id:string)=>ids[id]??page.all().find(el=>el.id===id)},
        window:{innerWidth:320,innerHeight:700,addEventListener:(k:string,f:any)=>{if(k==='message') receive=f;},removeEventListener(){}},acquireVsCodeApi:()=>({postMessage:(m:any)=>posted.push(m)})});
    const model={providerId:'p',modelId:'m'};
    const render=(language:string,permissionMode?:string)=>receive({data:{type:'setup',language,permissionMode,state:{lastStep:3},models:[model],current:model}});
    const trigger=()=>page.all().find(x=>x.id==='setup-permission-mode')!;
    const open=()=>{trigger().onclick!();return body.children.find(x=>x.tag==='dialog')!;};
    const finish=()=>page.all().find(x=>x.textContent==='Finish and open chat')!.onclick!();
    const translations=new Set<string>();
    for(const lang of ['en','zh-cn','zh-tw','ja','ko','fr','de']) {
        render(lang);const menu=open();assert.equal(menu.children.length,2);
        const [limited,full]=menu.children;
        for (const item of menu.children) {assert.deepEqual(item.children.map(x=>x.tag),['strong','span']);assert.ok(item.children[1].textContent.length>12);}
        assert.equal(limited.attrs['aria-pressed'],'true');assert.equal(full.attrs['aria-pressed'],'false');
        assert.equal(trigger().textContent,limited.children[0].textContent);translations.add(full.children[1].textContent);
        if(lang==='zh-cn'){assert.equal(trigger().textContent,'受限访问');assert.equal(full.children[0].textContent,'完全访问');assert.match(full.children[1].textContent,/当前用户.*已绑定.*远程/);}
        menu.listeners.get('cancel')!({preventDefault(){}});assert.equal(trigger().attrs['aria-expanded'],'false');
    }
    assert.equal(translations.size,7);render('en','plan');assert.equal(trigger().textContent,'Use existing permission settings');
    let menu=open();assert.equal(menu.children.length,2);assert.ok(menu.children.every(x=>x.attrs['aria-pressed']==='false'));
    menu.listeners.get('cancel')!({preventDefault(){}});finish();assert.deepEqual(JSON.parse(JSON.stringify(posted.at(-1))),{type:'finish',requestId:1});
    receive({data:{type:'setup/actionDone',requestId:1}});
    render('en','plan');open().children[1].onclick!();render('en','plan');assert.equal(trigger().textContent,'Full access');finish();
    assert.deepEqual(JSON.parse(JSON.stringify(posted.at(-1))),{type:'finish',permissionMode:'bypassPermissions',previousPermissionMode:'plan',requestId:2});
    receive({data:{type:'setup/actionDone',requestId:2}});
    render('en','dontAsk');finish();assert.deepEqual(posted.map(m=>m.type),['ready','finish','finish','finish']);assert.ok(!('permissionMode' in posted.at(-1)));
});
