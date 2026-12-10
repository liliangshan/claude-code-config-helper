/** @file Offline R25 publication measurements. Emit only aggregate read counts and elapsed time; no keys, values or frames. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { PROVIDER_API_KEY_SECRET_PREFIX, PROVIDERS_STATE_KEY } from '../../constants';
installVscodeStub({values:{}});
const {RemoteWorkspaceService} = require('../service') as typeof import('../service');
const {ConfigManager} = require('../../configManager') as typeof import('../../configManager');
const {notifyRemoteChange} = require('../registry') as typeof import('../registry');
const image = require('../../imageTools/entry') as typeof import('../../imageTools/entry');
const vscode = require('vscode');

/** Drive production debounce and heartbeat timers, without ever opening a socket or native keychain. */
for (const n of [1, 3]) test(`R25 publication reads with ${n} binding(s)`, async t => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'r25-publish-')));
    const map = new Map<string,string>(), providers = [{id:'first'}, {id:'second'}];
    const imageRef='test-image', grantRef='artifact.key.test-grant';
    for (const ref of [...providers.map(p=>PROVIDER_API_KEY_SECRET_PREFIX+p.id), imageRef, grantRef]) map.set(ref,randomUUID());
    let counts={provider:0,image:0,grant:0}, elapsed=0, statuses=0, snapshots=0, leaked=false;
    const vault={get:async(key:string)=>{
        const start=performance.now();
        try { await new Promise<void>(r=>setImmediate(r));
            if (key===imageRef) counts.image++; else if(key===grantRef) counts.grant++; else if(key.startsWith(PROVIDER_API_KEY_SECRET_PREFIX)) counts.provider++; else throw Error('Unexpected credential category');
            return map.get(key);
        } finally {elapsed+=performance.now()-start;}
    }};
    const ctx={secrets:vault,globalStorageUri:{fsPath:cwd},globalState:{get:(k:string,v:unknown)=>k===PROVIDERS_STATE_KEY?providers:v},workspaceState:{get:(_k:string,v:unknown)=>v,update:async()=>{}}};
    // Use the real provider lookup methods, without starting configuration watchers or touching settings.
    const manager=Object.assign(Object.create(ConfigManager.prototype),{context:ctx});
    const service=new RemoteWorkspaceService(ctx as never,manager), state=service as any;
    const bindings=Array.from({length:n},(_,i)=>({cwd,workspacePath:'file:///fixture',chatArea:'parallel',conversationId:'c'+i,target:'t'+i,targetVersion:1,directoryBinding:true,artifactOptIn:'test-grant'}));
    let busy=false;
    const runtimes=new Map(bindings.map(b=>[b.conversationId,{data:{cwd,conversationId:b.conversationId,messages:[{id:'m',role:'user',createdAt:1,segments:[],text:''}]},remoteReady:()=>true,remoteBusy:()=>busy,remoteWaitingApproval:()=>false,remoteTarget:()=>b.target}]));
    state.account={expiresAt:Date.UTC(2026,11,12,1),computer:{id:'test',credential:randomUUID()},token:randomUUID()};
    state.journal={pending:()=>[],flush:async()=>{}};state.bindings=bindings;
    state.bindingRuntime=(b:typeof bindings[number])=>runtimes.get(b.conversationId);
    t.mock.method(image,'getImageService',()=>({config:{read:async()=>({secretRef:imageRef})}} as never));
    t.mock.method(state,'ensure',async()=>{});
    t.mock.method(state,'connect',()=>{if(state.bindings.length) state.epoch='fixture';});
    t.mock.method(state,'send',(frame:{type:string})=>{
        if(frame.type==='workspace.status') statuses++; if(frame.type==='records.snapshot') snapshots++;
        // Only retain a boolean. No payload, credential or reference appears in any diagnostic.
        if([...map.values()].some(value=>JSON.stringify(frame).includes(value))) leaked=true;
    });
    const previous=vscode.workspace.isTrusted;vscode.workspace.isTrusted=true;
    t.mock.timers.enable({apis:['setInterval','setTimeout','Date'],now:Date.UTC(2026,11,8,1)});
    const tick=async(ms:number)=>{t.mock.timers.tick(ms);await state.publishing;};
    const measure=(phase:string)=>{const value={...counts};t.diagnostic(JSON.stringify({phase,bindings:n,...value,readMs:Number(elapsed.toFixed(3))}));counts={provider:0,image:0,grant:0};elapsed=0;return value;};
    try {
        await state.resumeConnection(state.account,state.generation,bindings);
        // Provisioning/handshake is outside the publication measurement.
        counts={provider:0,image:0,grant:0};elapsed=0;state.artifactServer=true;
        await tick(59999);assert.deepEqual(measure('idleBeforeHeartbeat'),{provider:0,image:0,grant:0});
        await tick(1);const heartbeat=measure('idleHeartbeat');assert.equal(statuses,n);
        busy=true;
        for(let burst=0;burst<3;burst++) {
            for(let i=0;i<40;i++) {
                for (const runtime of runtimes.values()) runtime.data.messages[0].text+='.';
                notifyRemoteChange();
            }
            await tick(n*600-1);assert.equal(statuses,(burst+1)*n);await tick(1);
        }
        busy=false;
        const streaming=measure('threeStreamBursts');assert.equal(statuses,4*n);
        // The next pass must see rotated provider and image values, even with the same provider IDs and image ref.
        const key=PROVIDER_API_KEY_SECRET_PREFIX+providers[0].id;map.set(key,randomUUID());map.set(imageRef,randomUUID());
        for(const runtime of runtimes.values()) runtime.data.messages[0].text=[map.get(key),map.get(imageRef)].join(' ');
        const before=snapshots;await state.publish();const rotated=measure('rotation');assert.equal(snapshots-before,n);assert.equal(leaked,false);
        // Real artifact access still reads the live signing key even after today's maintenance is complete.
        const b=bindings[0], runtime=runtimes.get(b.conversationId);
        await fs.writeFile(path.join(cwd,'fixture.md'),'fixture');
        const opened=await state.artifactIndex(b,runtime);
        assert.ok(await opened.index.capture({call:'fixture-write',name:'Write',input:{file_path:'fixture.md'},content:[]}));
        map.set(grantRef,randomUUID());
        const reopened=await state.artifactIndex(b,runtime);
        await assert.rejects(reopened.index.list(0),/INVALID_INDEX/);
        assert.deepEqual(measure('twoExplicitIndexOperations'),{provider:0,image:0,grant:2});
        // A new signing generation needs maintenance again, even on the same day.
        for(const b of bindings) b.targetVersion++;await state.publish();const changed=measure('newTargetGeneration');
        // Remove the actual directory grant through the normal path. Only its controller transport is fake.
        const client=require('../client') as typeof import('../client');
        let deletes=0;
        t.mock.method(client,'remoteRequest',async (_base:string,_route:string,_body:unknown,_account:unknown,method:string)=>{
            assert.equal(method,'DELETE');deletes++;return {};
        });
        const last=statuses, staleBinding=bindings[0], staleRuntime=runtimes.get(staleBinding.conversationId);
        await state.unbind({cwd,conversationId:staleBinding.conversationId},{assertActive(){},showWarningMessage:async(_text:string,_opts:unknown,yes:string)=>yes});
        assert.equal(deletes,1);assert.equal(state.bindings.length,0);
        await assert.rejects(state.artifactIndex(staleBinding,staleRuntime),/STALE_TARGET/);
        notifyRemoteChange();await tick(60000);await state.publish();
        assert.equal(statuses,last);assert.deepEqual(measure('afterUnbind'),{provider:0,image:0,grant:0});
        assert.deepEqual(heartbeat,{provider:2,image:1,grant:n});assert.deepEqual(changed,{provider:2,image:1,grant:n});
        assert.deepEqual(streaming,{provider:6,image:3,grant:0});assert.deepEqual(rotated,{provider:2,image:1,grant:0});
    } finally {await service.close();vscode.workspace.isTrusted=previous;await fs.rm(cwd,{recursive:true,force:true});}
});
