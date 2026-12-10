/** @file Stream framing and header defaults for the Messages transport, with no network or CLI. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({values:{}});
const {LlsTaskStreamingInterceptor} = require('../../llsTask/streamingInterceptor') as typeof import('../../llsTask/streamingInterceptor');
const {applyAuthHeaders} = require('../anthropicProxy') as typeof import('../anthropicProxy');

test('LF and CRLF frames drain independently at every split; comments remain comments', () => {
    for (const nl of ['\n','\r\n']) {
        const data = `event: ping${nl}data: {"type":"ping"}${nl}${nl}`;
        const heartbeat = `: alive${nl}${nl}`;
        for (let split=0; split<=data.length; split++) {
            const parser = new LlsTaskStreamingInterceptor({service:{hasActiveWorkflow:()=>false},autoContinueScheduler:{}} as never);
            const out = parser.feed(data.slice(0,split)) + parser.feed(data.slice(split) + heartbeat);
            assert.equal(out, 'event: ping\ndata: {"type":"ping"}\n\n'+heartbeat); assert.equal(parser.end(),'');
        }
    }
});

test('all Messages auth modes get a default version and preserve a custom version', () => {
    for (const authMode of ['none','auth_token','api_key']) {
        const headers:Record<string,string>={}; applyAuthHeaders(headers,{authMode} as never);
        assert.ok(headers['anthropic-version']); headers['anthropic-version']='fixture-version';
        applyAuthHeaders(headers,{authMode} as never); assert.equal(headers['anthropic-version'],'fixture-version');
    }
});

/** Stop aborts the pending waiter itself; a 60 second timeout or compaction event is not needed. */
test('aborting an in-flight compaction wait immediately detaches the listener', async () => {
    const {TokenBudgetService}=require('../tokenBudget/service'); let removed=0;
    const service=Object.assign(Object.create(TokenBudgetService.prototype),{isCompactionInFlight:()=>true,onCompactionStateChanged:()=>({dispose(){removed++;}})});
    const controller=new AbortController(),wait=service.waitForCompactionSettled('fixture',60000,controller.signal);
    controller.abort();await assert.rejects(wait,{name:'AbortError'});assert.equal(removed,1);
});

/** Query strings belong to transport only. No diagnostic for an already-complete endpoint should echo its URL. */
test('already-complete endpoints normalize a trailing slash and retain transport query',()=>{
    const {joinUpstreamUrl}=require('../upstreamUrl');
    for(const endpoint of ['/messages','/responses','/chat/completions']) {
        const url=joinUpstreamUrl('https://fixture.invalid/v1'+endpoint+'/?fixture=marker',endpoint);
        assert.equal(url.pathname,'/v1'+endpoint); assert.equal(url.search,'?fixture=marker');
    }
});
