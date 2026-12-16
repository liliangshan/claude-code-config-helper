/** T17: isolated synthetic requests; real scanners, disk index and S3 signer, no network. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {join} = require('node:path');
const {tmpdir} = require('node:os');
const {randomUUID} = require('node:crypto');
const {performance} = require('node:perf_hooks');
const {spawnSync} = require('node:child_process');
const {Socket} = require('node:net');
const {PNG} = require('pngjs');
const {CloudImageService} = require('../out/cloudStorage/service');
const {RetentionStore} = require('../out/cloudStorage/retentionStore');
const {connection,digest} = require('../out/cloudStorage/config');
const {createObjectStorage} = require('../out/cloudStorage/providers/factory');
const {OfflineBucket} = require('../out/cloudStorage/__tests__/offlineBucket');

// Real RGBA pixels and valid PNG containers. Fixed seeds, no files, photos or model calls.
function image(seed) {
    const png=new PNG({width:512,height:512});
    for (let i=0;i<png.data.length;i++) {
        seed^=seed<<13; seed^=seed>>>17; seed^=seed<<5;
        png.data[i]=seed&255;
    }
    const data=PNG.sync.write(png,{deflateLevel:0,filterType:0}).toString('base64');
    return {type:'image',source:{type:'base64',media_type:'image/png',data}};
}
function input(count) {
    const content=Array.from({length:count},(_,i)=>image(i+1));
    const parsedBody={model:'vision',max_tokens:64,messages:[{role:'user',content}]};
    return {parsedBody,rawBody:JSON.stringify(parsedBody)};
}

// Optional --relay mode measures the actual UTF-8 payload after model routing,
// prompt injection, conversion and the final authorization check. Only the HTTP
// boundary is substituted. No port is opened, even for the synthetic model.
function modelBoundary(protocol,scope,service,count) {
    const {EventEmitter}=require('node:events');
    const http=require('node:http');
    const {installVscodeStub}=require('../out/chat/__tests__/testUtils/vscodeStub');
    installVscodeStub({values:{}});
    const {Logger}=require('../out/logger');
    for (const key of ['info','debug','warn','error']) Logger[key]=()=>{};
    const {authorizedAdapter}=require('../out/cloudStorage/relayAdmission');
    const {makeReply,endpoint}=require('../out/cloudStorage/__tests__/imageFixture');
    const Adapter={anthropic:require('../out/relay/anthropicProxy').AnthropicProxyAdapter,
        'openai-compatible':require('../out/relay/openaiChatProxy').OpenAIChatProxyAdapter,
        'v1-response':require('../out/relay/openaiResponsesProxy').OpenAIResponsesProxyAdapter}[protocol];
    const provider={id:'fixture',name:'fixture',apiType:protocol,enabled:true,models:[{modelId:'vision',cacheMode:'passthrough'}],
        baseUrl:'http://fixture.invalid',authMode:'none',apiKey:'',updatedAt:1,customHeaders:[]};
    const adapter=authorizedAdapter(new Adapter(),{images:service,bind:async()=>scope});
    let posts=0,bytes=0,inline=false,firstLinks;
    http.request=(options,callback)=>{
        const chunks=[];
        const request=new EventEmitter();
        request.write=data=>{chunks.push(Buffer.from(data));return true;};
        request.destroy=()=>{};
        request.end=data=>{
            if (data) request.write(data);
            assert.equal(options.method,'POST');assert.equal(options.path,endpoint[protocol]);
            const raw=Buffer.concat(chunks);
            assert.equal(raw.length,Number(options.headers['content-length']));
            const parsed=JSON.parse(raw.toString());
            const parts=(parsed.messages??parsed.input).find(m=>m.role==='user').content;
            const links=parts.map(p=>p.source?.url??p.image_url?.url??p.image_url??p.source?.data);
            assert.equal(links.length,count);
            assert.ok(links.every(v=>typeof v==='string' && (inline?!v.startsWith('https:'):v.startsWith('https:'))));
            if (!inline) {
                assert.ok(!raw.includes('data:image/') && !raw.includes('"base64"'));
                if (!firstLinks) firstLinks=links;
                else assert.equal(links.every((v,i)=>v===firstLinks[i]),posts<=1+(count===1?20:1));
            }
            posts++;bytes=raw.length;
            queueMicrotask(()=>{
                const res=Object.assign(new EventEmitter(),{headers:{'content-type':'application/json'},statusCode:200,setTimeout(){}});
                callback(res);res.emit('data',Buffer.from(makeReply(protocol,false)));res.emit('end');
            });
        };
        return request;
    };
    return async (input,phase)=>{
        inline=phase==='off';const before=posts;
        const res=Object.assign(new EventEmitter(),{setHeader(){},removeHeader(){},write(){return true;},
            end(){this.writableEnded=true;},writeHead(status){this.statusCode=status;}});
        await adapter.handle({...input,req:{headers:{}},res,modelId:'vision',provider:{...provider,imageTransport:inline?'inline':'workspace'}});
        assert.equal(res.statusCode,200);assert.equal(posts,before+1);
        return bytes;
    };
}

async function measure(count,protocol) {
    const root=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'cloud-t17-')));
    const home=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'cloud-t17-host-')));
    const bucket=new OfflineBucket('aws-s3');bucket.now=Date.now;
    const id=randomUUID(),targetFingerprint=digest([id]);
    const scope={root,storageId:id,workspaceId:randomUUID(),targetFingerprint,grantRevision:1,
        cleanupRevision:1,cleanupEnabled:false,retentionDays:7,
        profile:{...connection({kind:'aws-s3',name:'offline',bucket:'offline-t17',region:'us-east-1',onFailure:'stop'}),
            id,revision:1,credentialRevision:1,targetFingerprint},
        assertCurrent:async()=>{},credentials:async()=>({mode:'long-term',accessKeyId:'synthetic',secretAccessKey:'fixture'})};
    let signs=0;
    const service=new CloudImageService({retention:new RetentionStore(home),createStorage:(profile,credentials,options)=>{
        const storage=createObjectStorage(profile,credentials,{...options,transport:bucket.transport});
        const sign=storage.signRead.bind(storage);
        storage.signRead=(...args)=>{signs++;return sign(...args);};
        return storage;
    }});
    const signal=new AbortController().signal;
    const rows=[];
    try {
        const original=input(count);
        const dispatch=protocol?modelBoundary(protocol,scope,service,count):undefined;
        let firstBody;
        for (const [phase,rounds] of [['off',1],['first',1],['cache',count===1?20:1],['renew',1]]) {
            if (phase==='renew') advance(55*60000);
            const before=bucket.calls.length,previous=signs;
            let modelBytes=0;
            const start=performance.now();
            for (let i=0;i<rounds;i++) {
                if (dispatch) {
                    modelBytes+=await dispatch(original,phase);
                    continue;
                }
                let body=original;
                if (phase!=='off') {
                    const prepared=await service.prepare(scope,original,signal);
                    await prepared.assertReady();
                    assert.equal(prepared.mode,'url');
                    assert.equal(prepared.uniqueCount,count);
                    body=prepared.body;
                    assert.ok(!body.rawBody.includes('base64') && !body.rawBody.includes('"data":'));
                    assert.ok(body.parsedBody.messages[0].content.every(({source})=>source.type==='url'));
                    await prepared.release?.();
                    if (phase==='first') firstBody=body.rawBody;
                    else assert.equal(body.rawBody===firstBody,phase==='cache');
                }
                modelBytes+=Buffer.byteLength(body.rawBody);
            }
            const ms=performance.now()-start;
            const calls=bucket.calls.slice(before);
            const puts=calls.filter(c=>c.method==='PUT').length;
            const heads=calls.filter(c=>c.method==='HEAD').length;
            const signed=signs-previous;
            assert.equal(puts,phase==='first'?count:0);
            assert.equal(signed,phase==='first'||phase==='renew'?count:0);
            assert.equal(heads,signed); // each new PUT is also verified by HEAD
            assert.equal(calls.length,puts+heads);
            rows.push({count,phase,rounds,bytesPerRequest:modelBytes/rounds,modelBytes,puts,heads,signed,
                totalMs:+ms.toFixed(2),peakMiB:+(process.resourceUsage().maxRSS/1024).toFixed(1)});
        }
        return rows;
    } finally {
        await service.dispose();
        await fs.rm(root,{recursive:true,force:true});
        await fs.rm(home,{recursive:true,force:true});
    }
}

// Freeze only the isolated worker's wall clock, including the AWS SDK. Elapsed time
// and RSS are real. Each image count runs in its own process for independent peaks.
let wall=Date.UTC(2026,11,14,10);
function advance(ms) { wall+=ms; }
async function main() {
    const count=Number(process.argv[2]);
    const protocols=['anthropic','openai-compatible','v1-response'];
    const relay=process.argv[2]==='--relay';
    if (process.argv.length>2 && !relay) {
        const protocol=process.argv[3];
        assert.ok([1,5,20].includes(count) && (!protocol || protocols.includes(protocol)));
        Socket.prototype.connect=()=>{ throw new Error('offline only'); };
        global.Date=class extends Date {
            constructor(...args){super(...(args.length?args:[wall]));}
            static now(){return wall;}
        };
        process.stdout.write(JSON.stringify(await measure(count,protocol)));
        return;
    }
    for (const protocol of relay?protocols:[undefined]) for (const n of [1,5,20]) {
        const child=spawnSync(process.execPath,[__filename,String(n),...(protocol?[protocol]:[])],{encoding:'utf8',timeout:120000});
        if (child.status!==0) throw new Error('Benchmark worker failed');
        for (const row of JSON.parse(child.stdout)) console.log(JSON.stringify({protocol,...row}));
    }
}
main().catch(e=>{
    console.error('T17 failed',/^[A-Z_]{2,60}$/.test(e?.code)?e.code:'BENCHMARK_FAILED');
    process.exitCode=1;
});
