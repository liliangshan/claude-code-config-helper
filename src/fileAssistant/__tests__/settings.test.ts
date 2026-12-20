/** D05: exercise the same host flow used by native and chat management, with no network. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
import type {FileAssistantSnapshot} from '../../cloudStorage/types';
import {fileLabels,manageFiles} from '../settings';
import {CloudError} from '../../cloudStorage/errors';
import type {OfficePrompts,OfficePrompt} from '../../remoteWorkspace/officeProtocol';
installVscodeStub({values:{}});
const {ChatOfficePrompts}=require('../../remoteWorkspace/officeDialog') as typeof import('../../remoteWorkspace/officeDialog');
const {RemoteWorkspaceService}=require('../../remoteWorkspace/service') as typeof import('../../remoteWorkspace/service');
const {remoteOfficeLabels}=require('../../remoteWorkspace/status') as typeof import('../../remoteWorkspace/status');
const entry=require('../../cloudStorage/entry') as typeof import('../../cloudStorage/entry');
function state():FileAssistantSnapshot {
    return {revision:1,enabled:false,profiles:['A','B'].map(name=>({name,id:randomUUID(),kind:'aws-s3',maskedBucket:'st…',region:'us-east-1'}))};
}
for (const lang of ['zh-cn','zh-tw','en','ja','ko','fr','de']) {
    test(`D05 ${lang}: signed out, choose, synthetic test, one global consent and disable via opaque options`,async t=>{
        const l=fileLabels(lang),view=state(),id=view.profiles[1].id;
        assert.ok(Object.values(l).every(value=>value.length>0));assert.ok(remoteOfficeLabels(lang).directoryAccess.includes(l.notice));
        const calls:string[]=[],prompts:OfficePrompt[]=[];
        const auth:NonNullable<Parameters<typeof manageFiles>[2]>={
            fileAssistantSnapshot:async()=>structuredClone(view),
            async selectFileTarget(rev,target,live){assert.equal(target,id);assert.ok(live());assert.equal(rev,view.revision++);
                view.storageId=view.defaultId=target;calls.push('select');},
            async probeFileTarget(rev,target,live,signal){assert.equal(target,id);assert.ok(live() && !signal.aborted && !view.enabled);assert.equal(rev,view.revision++);
                calls.push('probe');return view.tested={access:'signed',testedAt:Date.now(),policyRevision:1,extensions:['pdf','txt'],ttlMinutes:35};},
            async setFileAssistant(rev,enabled,live,accept){assert.equal(rev,view.revision++);assert.ok(live());
                if (enabled) assert.ok(await accept!(view));
                view.enabled=enabled;calls.push(enabled?'on':'off');}
        };
        t.mock.method(entry,'fileAssistantAuthorization',()=>auth as any);
        const service=Object.assign(Object.create(RemoteWorkspaceService.prototype),{manager:{getResolvedUiLanguage:()=>lang}});
        const steps=[l.title,l.choose,'B',l.probe,l.probe,l.enable,l.enable,l.disable];
        const ui=new ChatOfficePrompts(randomUUID(),{context:{},current:()=>true,post(message){
            if (message.type!=='remoteOffice/prompt') return;
            const {prompt,promptId}=message;prompts.push(prompt);
            if (!steps.length) {queueMicrotask(()=>ui.cancel());return;}
            const label=steps.shift();
            const choice=(prompt.options ?? prompt.actions)?.find(c=>c.label===label);
            assert.ok(choice);queueMicrotask(()=>ui.reply(promptId,{action:choice.id}));
        }});
        await service.manage({},ui);assert.ok(!steps.length && !view.enabled && ui.signal.aborted);
        assert.deepEqual(calls,['select','probe','on','off']);
        const warnings=prompts.filter(p=>p.kind==='warning');assert.equal(warnings.length,2);
        assert.ok(warnings[0].detail?.includes(l.cost));
        for (const value of [l.notice,l.scope,l.refresh,'35','pdf','st…']) assert.ok(warnings[1].detail?.includes(value));
        assert.ok(!JSON.stringify(prompts).includes(id));
    });
}

test('D05: public read warning contains no artificial TTL; a cancelled probe and stale picker do not authorize',async()=>{
    const l=fileLabels('zh-cn'),view=state(),controller=new AbortController();
    view.defaultId=view.storageId=view.profiles[0].id;
    view.tested={access:'public',ttlMinutes:null,policyRevision:1,testedAt:Date.now(),extensions:['pdf']};
    let key='switch',errors=0,probes=0;
    const ui={assertActive(){},signal:controller.signal,showQuickPick:async(items:any[])=>items.find(item=>item.key===key),
        showWarningMessage:async(message:string)=>{
            if (key==='switch') {assert.ok(message.includes(l.public));assert.ok(!message.includes('分钟'));return;}
            return l.probe;
        },showErrorMessage:async(message:string)=>{assert.ok(message.includes(l.changed));errors++;}} as unknown as OfficePrompts;
    const auth:NonNullable<Parameters<typeof manageFiles>[2]>={
        fileAssistantSnapshot:async()=>structuredClone(view),selectFileTarget:async()=>assert.fail(),
        async probeFileTarget(_rev,_target,live,signal){probes++;assert.ok(live());controller.abort();assert.ok(signal.aborted && !live());throw new CloudError('CLIENT_ABORTED');},
        async setFileAssistant(_rev,_enabled,_live,confirm){assert.ok(!await confirm!(view));throw new CloudError('NOT_CONFIRMED');}
    };
    await manageFiles(ui,'zh-cn',auth);assert.equal(errors,0);
    await manageFiles(ui,'zh-cn',{...auth,setFileAssistant:async()=>{throw new CloudError('CONFIG_CONFLICT');}});assert.equal(errors,1);
    key='probe';await manageFiles(ui,'zh-cn',auth);assert.equal(probes,1);assert.equal(errors,1);
});
