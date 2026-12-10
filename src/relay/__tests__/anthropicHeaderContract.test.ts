/** @file Compare the actual Anthropic request headers on loopback; all values are synthetic. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ProviderConfig } from '../../types';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';

installVscodeStub({values:{}});
const { AnthropicProxyAdapter } = require('../anthropicProxy') as typeof import('../anthropicProxy');
const { CompactionClient } = require('../tokenBudget/compactor') as typeof import('../tokenBudget/compactor');
const { EXTENSION_USER_AGENT } = require('../../userAgent') as typeof import('../../userAgent');

/** Bind only to loopback; no real provider, account, secret store or session is used. */
async function listen(server: http.Server): Promise<string> {
    await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Dispose test sockets on assertion failure as well as on success. */
async function close(server: http.Server): Promise<void> {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
}

for (const authMode of ['api_key','auth_token','none'] as const) {
    for (const variant of ['defaults','custom','blank-key'] as const) {
        test(`R15 Anthropic ${authMode}/${variant}: ordinary and compaction header contract`, async () => {
            const captured: Array<{headers:http.IncomingHttpHeaders; size:number}> = [];
            const upstream = http.createServer(async (req,res) => {
                let size=0; for await (const chunk of req) size+=chunk.length;
                captured.push({headers:req.headers,size});
                res.setHeader('content-type','application/json');
                res.end(JSON.stringify({type:'message',role:'assistant',content:[{type:'text',text:'fixture '.repeat(12)}],stop_reason:'end_turn'}));
            });
            const baseUrl = await listen(upstream);
            const custom = variant !== 'defaults';
            const provider: ProviderConfig = { id:'p',name:'fixture',apiType:'anthropic',baseUrl,models:[],enabled:true,autoFetchModels:false,
                createdAt:0,updatedAt:0,authMode,apiKey:variant==='blank-key'?'  ':'  managed-fixture  ',customHeaders:!custom?[]:[
                    {key:' X-API-Key ',value:'overwritten-fixture'},{key:'x-api-key',value:'custom-key-fixture'},
                    {key:'AUTHORIZATION',value:'custom-auth-fixture'},{key:'Anthropic-Version',value:'fixture-version'},
                    {key:'X-Fixture-Gateway',value:'configured-fixture'},{key:'Anthropic-Beta',value:'provider-beta'},
                    {key:'User-Agent',value:'provider-agent'},{key:'Host',value:'wrong.invalid'},{key:'Content-Length',value:'1'}]};
            const adapter = new AnthropicProxyAdapter();
            const ordinary = http.createServer((req,res) => {req.resume();const body={model:'m',messages:[{role:'user',content:'fixture'}]};
                void adapter.handle({req,res,provider,modelId:'m',rawBody:JSON.stringify(body),parsedBody:body}).catch(()=>{res.statusCode=500;res.end();});});
            try {
                const url=await listen(ordinary);
                const r=await fetch(url,{method:'POST',body:'{}',headers:{'content-type':'application/json','user-agent':'client-agent',
                    authorization:'inbound-fixture','x-api-key':'inbound-fixture','proxy-authorization':'inbound-fixture','x-auth-token':'inbound-fixture',
                    cookie:'inbound-fixture','api-key':'inbound-fixture','x-lls-http-capability':'inbound-fixture','x-private-gateway':'inbound-fixture',
                    'anthropic-version':'client-version','anthropic-beta':'client-beta'}}); await r.arrayBuffer(); assert.equal(r.status,200);
                assert.equal((await new CompactionClient().run({provider,modelId:'m',messages:[]})).ok,true);
                assert.equal(captured.length,2);
                for (const [index,{headers:h,size}] of captured.entries()) {
                    // Compare booleans so a failed assertion does not dump a header map or credential value.
                    const managed=variant!=='blank-key';
                    assert.ok(h['x-api-key']===(managed&&authMode==='api_key'?'managed-fixture':custom?'custom-key-fixture':undefined),'API-key precedence');
                    assert.ok(h.authorization===(managed&&authMode==='auth_token'?'Bearer managed-fixture':custom?'custom-auth-fixture':undefined),'Bearer precedence');
                    assert.ok(h['x-fixture-gateway']===(custom?'configured-fixture':undefined),'independent custom field');
                    assert.equal(h['anthropic-version'],custom?'fixture-version':'2023-06-01');
                    assert.equal(h['anthropic-beta'],index===0?(custom?'provider-beta, client-beta':'client-beta'):(custom?'provider-beta':undefined));
                    assert.equal(h['user-agent'],[custom?'provider-agent':index===0?'client-agent':'',EXTENSION_USER_AGENT].filter(Boolean).join(' '));
                    assert.equal(h.host,new URL(baseUrl).host); assert.equal(Number(h['content-length']),size);
                }
                for (const {headers} of captured) assert.ok(!Object.values(headers).includes('inbound-fixture'),'client credential reached upstream');
            } finally {await close(ordinary);await close(upstream);}
        });
    }
}
