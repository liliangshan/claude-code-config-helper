/** @file L01: compare the shipped manifest, command titles and actual panel text with the English baseline. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {runInNewContext} from 'node:vm';
import {installVscodeStub} from '../chat/__tests__/testUtils/vscodeStub';

const root=resolve(__dirname,'../..');
const read=(path:string)=>readFileSync(resolve(root,path),'utf8');
const locales=['en','zh-cn','zh-tw','ja','ko','fr','de'];
const nls=(lang:string):Record<string,string>=>JSON.parse(read(lang==='en'?'package.nls.json':`package.nls.${lang}.json`));

/** Check real manifest references, including implicit VS Code fallback to the unqualified NLS file. */
test('L01 all manifest commands and contribution keys have localized text',()=>{
    const manifest=JSON.parse(read('package.json')), base=nls('en');
    for(const command of manifest.contributes.commands) assert.match(command.title,/^%command\..+\.title%$/,command.command);
    const refs=[...JSON.stringify(manifest).matchAll(/"%([\w.]+)%"/g)].map(m=>m[1]);
    for(const lang of locales){const labels=nls(lang);for(const key of refs){assert.ok(base[key]?.trim(),key);assert.ok(labels[key]?.trim(),`${lang}: ${key}`);}}
    assert.doesNotMatch(nls('zh-cn')['configuration.chat.skills.description'],/filenameApp/);
});

/** Capture the genuine shared panel and a settings toast; no settings files or external commands are touched. */
test('L01 shared prompts and settings notifications follow the chosen UI language, with English fallback',async()=>{
    installVscodeStub({values:{},workspaceFolderFsPath:'/fixture'});
    const {SharedOpenApiCopilotSettingsPanel:Panel}=require('../views/sharedSettingsView');
    const {ConfigWebviewController:Config}=require('../views/configView');
    const buttons=new Set<string>(),notices=new Set<string>(); let englishButton='',englishToast='';
    for(const lang of [...locales,'not-a-locale']){
        const manager={getResolvedUiLanguage:()=>lang,getSharedOpenApiCopilotSettings:()=>({globalSystemPrompt:'',workspaceSystemPrompt:''})};
        const page=Object.assign(Object.create(Panel.prototype),{manager,mode:'global'}).renderHtml();
        const button=page.match(/id="save-global"[^>]*>([^<]+)</)?.[1];assert.ok(button);
        let toast='';const controller=Object.assign(Object.create(Config.prototype),{manager,postToast:(_:string,m:string)=>{toast=m;}});
        await controller.handleMessage({type:'fixture/unknown'});assert.ok(toast);
        if(lang==='en'){englishButton=button;englishToast=toast;}
        if(lang==='not-a-locale'){assert.equal(button,englishButton);assert.equal(toast,englishToast);}else{buttons.add(button);notices.add(toast);}
    }
    assert.equal(buttons.size,7);assert.equal(notices.size,7);
});

/** English shell text is visible before the runtime dictionary is applied. */
test('L01 chat context meter has an English pre-render fallback',()=>{
    const page=read('media/chat/index.html');
    for(const [key,value] of Object.entries({contextWindowTitle:'Context window',contextWindowReserved:'Reserved for response',contextWindowCompact:'Compact conversation'})) assert.ok(page.includes(`data-i18n="${key}">${value}<`),key);
});

/** Exercise the actual Webview lookup functions with an incomplete locale, not a copy of their logic. */
test('L01 a missing key falls back to English without replacing an existing translation',()=>{
    const labels={en:{present:'Original',missing:'English fallback'},fr:{present:'Traduction'}};
    for(const file of ['media/chat/main.js','media/configView.js']){
        const fn=read(file).match(/    function t\(key\) \{[\s\S]*?\n    \}/)?.[0]; assert.ok(fn);
        const result=runInNewContext(`${fn}; [t('present'),t('missing')]`,{currentLanguage:'fr',translations:labels,chatTranslations:labels});
        assert.deepEqual(Array.from(result),['Traduction','English fallback']);
    }
});

/** Permission dialog headings are localized; untrusted names and paths stay literal, not dictionary keys. */
test('L01 permission copy localizes labels and preserves literal values',()=>{
    installVscodeStub({values:{}});
    const {permissionLabels}=require('../chatRuntime/permissionLabels');
    const {buildToolPermissionPromptMessage}=require('../chatRuntime/cliEventHandlers');
    const labels=permissionLabels('fr');
    const text=buildToolPermissionPromptMessage({toolName:'Tool_$&',blockedPath:'/fixture/{value}',input:{}},labels);
    assert.ok(text.includes('Outil: Tool_$&') && text.includes('Chemin: /fixture/{value}'));
    assert.equal(permissionLabels('unknown').allow,permissionLabels('en').allow);
    const {configNotice}=require('../views/configNotices');
    assert.equal(configNotice('fr','renamed','$&/{value}'),'Fichier renommé : $&/{value}.');
});
