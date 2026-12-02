/** Remote connection recovery tests: no real account, network or command dispatch. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({values:{}});
const client = require('../client') as typeof import('../client');
const { RemoteWorkspaceService } = require('../service') as typeof import('../service');

/** Provide only private in-memory state and a synthetic non-expired binding. */
function fixture() {
    const host = new RemoteWorkspaceService({workspaceState:{get:(_:string,v:unknown)=>v}, secrets:{get:async()=>undefined}} as any, {listProviders:()=>[]} as any);
    const state = host as any;
    state.account = {expiresAt:Date.now()+3600000, computer:{id:'pc'}};
    state.bindings = [{cwd:'/fixture', workspacePath:'file:///fixture'}];
    return {host,state};
}

/** The same retry queue handles startup offline, failed upgrade, successful upgrade, and permanent rejection. */
test('offline restore and handshake 503 recover without re-binding; 401 stops reconnecting', async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const {host,state} = fixture();
    let verifies=0;
    state.ensure = async () => { if (++verifies===1) throw Error('REMOTE_TRANSPORT_ERROR'); };
    const sockets: EventEmitter[]=[];
    t.mock.method(client,'remoteSocket',()=>{
        const socket=Object.assign(new EventEmitter(), {readyState:0, bufferedAmount:0, send(){},close(this: EventEmitter){this.emit('close',1006);}});
        sockets.push(socket); return socket;
    });
    try {
        await state.resumeConnection(state.account,state.generation,state.bindings);
        assert.ok(state.reconnect); assert.equal(sockets.length,0);
        t.mock.timers.tick(7000); await new Promise<void>(resolve=>setImmediate(resolve));
        assert.equal(verifies,2); assert.equal(sockets.length,1);
        sockets[0].emit('unexpected-response',{}, {statusCode:503});
        t.mock.timers.tick(12000); assert.equal(sockets.length,2);
        sockets[1].emit('message', Buffer.from('{"type":"hello","epoch":"fixture"}'));
        assert.equal(state.epoch,'fixture'); assert.equal(state.reconnectAttempts,0);
        sockets[1].emit('close'); t.mock.timers.tick(7000);
        sockets[2].emit('unexpected-response',{}, {statusCode:401});
        t.mock.timers.tick(120000); assert.equal(sockets.length,3); assert.equal(state.reconnect,undefined);
    } finally { await host.close(); }
});

/** A live socket is not an ownership ACK. Probe on the existing heartbeat, not on editor churn. */
test('a transient receiver conflict recovers on the same socket; a different owner is never treated as ours', async t => {
    t.mock.timers.enable({apis:['setInterval']});
    const {host,state}=fixture();
    const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));
    const binding=Object.assign(state.bindings[0],{chatArea:'parallel',conversationId:'one',target:'one:x',targetVersion:7});
    const scope=JSON.stringify([binding.workspacePath,'parallel','one']);
    state.account.token='fixture'; state.account.computer.credential='fixture';
    state.ensure=async()=>{}; state.journal={pending:()=>[],flush:async()=>{}};
    state.bindingRuntime=()=>({data:{cwd:binding.cwd,messages:[]},remoteTarget:()=>binding.target,remoteBusy:()=>false,remoteReady:()=>true,remoteWaitingApproval:()=>false});
    const sent:any[]=[];
    const socket=Object.assign(new EventEmitter(),{readyState:1,bufferedAmount:0,send(raw:string){sent.push(JSON.parse(raw));},close(){}});
    const dial=t.mock.method(client,'remoteSocket',()=>socket);
    const replies:Array<(v:unknown)=>void>=[];
    const http=t.mock.method(client,'remoteRequest',async (_base:string,route:string,body?:unknown)=>{
        assert.equal(route,'workspaces');assert.equal(body,undefined);return await new Promise(resolve=>replies.push(resolve));
    });
    const conflict=()=>socket.emit('message',Buffer.from(JSON.stringify({...binding,type:'error',code:'RECEIVER_CONFLICT'})));
    const page=(epoch:string)=>({items:[{...binding,computerId:'pc',online:true,statusEpoch:epoch,statusSeq:state.seq}],nextAfter:''});
    try {
        await state.resumeConnection(state.account,state.generation,state.bindings);
        socket.emit('message',Buffer.from('{"type":"hello","epoch":"new"}')); await turn();
        assert.ok(sent.some(f=>f.type==='records.snapshot'));sent.length=0;
        conflict(); for(let i=0;i<8;i++)await state.publish();assert.equal(sent.length,0);assert.equal(http.mock.callCount(),0);
        t.mock.timers.tick(60000);await turn();assert.deepEqual(sent.map(f=>f.type),['workspace.status']);
        replies.shift()!(page('old'));await turn();assert.ok(state.conflicts.has(scope));sent.length=0;
        t.mock.timers.tick(60000);await turn();conflict();replies.shift()!(page('new'));await turn();assert.ok(state.conflicts.has(scope));
        t.mock.timers.tick(60000);await turn();replies.shift()!(page('new'));await turn();assert.equal(state.conflicts.size,0);
        assert.equal(state.lastError,'');assert.ok(sent.some(f=>f.type==='records.snapshot'));assert.ok(sent.every(f=>['workspace.status','records.snapshot'].includes(f.type)));assert.equal(dial.mock.callCount(),1);
        conflict();t.mock.timers.tick(60000);await turn();state.disconnect();const n=sent.length;replies.shift()!(page('new'));await turn();assert.equal(sent.length,n);assert.equal(state.epoch,'');
    } finally { await host.close(); }
});

/** Revocation, logout or workspace changes invalidate any pending restore callback. */
test('disconnect cancels a pending offline restore', async t => {
    t.mock.timers.enable({apis:['setTimeout']}); const {host,state}=fixture(); let calls=0;
    state.ensure=async()=>{calls++;throw Error('REMOTE_TRANSPORT_ERROR');};
    try { await state.resumeConnection(state.account,state.generation,state.bindings); state.disconnect(); t.mock.timers.tick(120000); assert.equal(calls,1); }
    finally { await host.close(); }
});
