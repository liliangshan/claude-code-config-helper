/** Offline regressions for model ownership, per-attachment completion and empty resends. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({values:{}, inspect:{claudeCodeConfigHelper:{
    'chat.taskFlow.model':{workspaceValue:'b/shared'}, 'chat.compactionMode.project.model':{workspaceValue:'c/shared'}
}}});
const { EditorChatRuntime } = require('../runtime') as typeof import('../runtime');
const { postModelsSnapshot } = require('../../chatRuntime/webviewMessages') as typeof import('../../chatRuntime/webviewMessages');
const registry = require('../../runtime') as typeof import('../../runtime');

test('main and independent snapshots mark exactly one provider per lane when model IDs collide', async t => {
    const providers = ['a','b','c'].map(id => ({id, name:id, enabled:true, models:[{modelId:'shared', displayName:id}]}));
    const manager = {listProviders:()=>providers, getCurrentModel:()=>({providerId:'a',modelId:'shared'})};
    const snapshots: any[] = [];
    const post = (message: unknown) => { snapshots.push(message); };
    t.mock.method(registry,'getConfigManager',()=>manager as never);
    t.mock.method(registry,'getChatViewHost',()=>({postMessage:post}) as never);
    await postModelsSnapshot();
    const owner = Object.assign(Object.create(EditorChatRuntime.prototype), {manager,post,data:{settings:{normalModel:'a/shared',taskFlowModel:'b/shared',compactionModel:'c/shared'}}});
    owner.pushModelChoices();
    assert.equal(snapshots.length, 2);
    for (const snapshot of snapshots) {
        for (const [key,id] of [['normalModels','a'],['taskFlowModels','b'],['compactionModels','c']]) {
            assert.deepEqual(snapshot[key].filter((m:any)=>m.selected).map((m:any)=>m.providerId),[id]);
        }
    }
});

test('each independent blob settles its own placeholder on success, invalid input and write failure', async () => {
    const id = randomUUID(), results: any[] = [];
    const owner = Object.assign(Object.create(EditorChatRuntime.prototype), {data:{conversationId:id}, post:(m:any)=>{assert.equal(m.type,'composer/clipboardImagesResult');results.push(...m.results);}});
    const dir = join(tmpdir(), 'lls-ccai-editor-uploads', id);
    const message = {type:'file/uploadBlob', name:'fixture.txt', size:3, mime:'text/plain', base64:'YWJj'};
    try {
        await owner.receive({...message, clientId:'one'});
        assert.equal(results[0].clientId, 'one'); assert.equal(await readFile(results[0].attachment.path, 'utf8'),'abc');
        await owner.receive({...message, clientId:'invalid', size:1, base64:'YQ!?'});
        await owner.receive({...message, clientId:'too-large', size:21*1024*1024});
        // A regular file cannot be a directory: deterministic filesystem failure, including as root.
        owner.data.conversationId = join(id,basename(results[0].attachment.path));
        await owner.receive({...message, clientId:'unwritable'});
        assert.deepEqual(results.slice(1),[{clientId:'invalid'},{clientId:'too-large'},{clientId:'unwritable'}]);
    } finally { await rm(dir,{recursive:true,force:true}); }
});

test('an explicitly blank resend never reuses or submits the previous text', async () => {
    let sends = 0;
    const owner = Object.assign(Object.create(EditorChatRuntime.prototype), {data:{settings:{},messages:[{role:'user',id:'m',text:'fixture'}]},send:async()=>{sends++;}});
    for (const text of ['', '   ']) await owner.dispatch({type:'user/resend',id:'m',text});
    assert.equal(sends,0);
});
