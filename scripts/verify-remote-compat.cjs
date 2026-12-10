/** @file V06 offline compatibility checks: synthetic records and in-memory device state only. */
'use strict';
const {randomUUID} = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {pathToFileURL}=require('node:url');
require('../out/chat/__tests__/testUtils/vscodeStub').installVscodeStub({values:{}});
const vs=require('vscode');
const client=require('../out/remoteWorkspace/client');
const {RemoteWorkspaceService}=require('../out/remoteWorkspace/service');
const {Logger}=require('../out/logger');

/** Allocate only fixture-local account, directory and journal data; no registered transport may dial. */
function fixture(cwd){
    const kv=new Map(),vault=new Map();
    const context={storageUri:{fsPath:cwd},workspaceState:{get:(k,d)=>kv.get(k)??d,update:async(k,v)=>kv.set(k,v)},
        secrets:{get:async k=>vault.get(k),delete:async k=>vault.delete(k)}};
    const service=new RemoteWorkspaceService(context,{getResolvedUiLanguage:()=>'en',listProviders:()=>[]});
    const tag=randomUUID().replace(/-/g,'');
    const account={base:'https://fixture.invalid/workspace/',userId:'one',token:tag+'"/\\?end',expiresAt:Date.now()+60000,computer:{id:'pc-one',credential:randomUUID()}};
    const binding={cwd,workspacePath:pathToFileURL(cwd).href,conversationId:'parallel-fixture',chatArea:'parallel',directoryBinding:true,target:'parallel-fixture:initial',targetVersion:1};
    service.account=account;service.bindings=[binding];service.epoch='fixture';service.journal={get:()=>undefined,pending:()=>[],flush:async()=>{}};
    service.start=async()=>{}; // Restarting a socket is out of scope for this isolated state test.
    vault.set(service.accountKey(),'fixture login');
    return {service,account,binding,tag,kv,vault};
}

/** Observe the actual serialized publication in memory; record only pass flags and case names. */
async function prose(cwd,record){
    const {service,account,binding,tag}=fixture(cwd);
    let payload, messages=[];
    const rt={data:{cwd,get messages(){return messages;}},remoteTarget:()=>binding.target,remoteReady:()=>true,remoteBusy:()=>false,remoteWaitingApproval:()=>false};
    service.bindingRuntime=()=>rt;
    service.socket={readyState:1,bufferedAmount:0,send(raw){const f=JSON.parse(raw);if(f.type==='records.snapshot')payload=f.records;},removeAllListeners(){},on(){},close(){}};
    const publish=async(role,lines)=>{
        messages=lines.map((text,i)=>({id:'row-'+i,role,createdAt:i,segments:[{kind:'markdown',text}]}));
        payload=undefined;service.sentSnapshots.clear();await service.publish();
        if(!Array.isArray(payload)||payload.length!==lines.length||!payload.every((r,i)=>r.id==='row-'+i&&r.role===role))throw Error('fixture snapshot missing or misattributed');
        return payload;
    };
    try{
        for(const role of ['user','assistant']){
            const plain='plain "quoted" / path \\ and emoji 🙂';
            record(role+'/literal-control',(await publish(role,[plain]))[0].text===plain);
            // Locate the actual post-serialization batch cutoff with harmless, fixed-width text first.
            const fill='中'.repeat(16000), ref=await publish(role,Array(20).fill(fill));
            const batchCut=ref[0].text.length;
            if(!ref[0].truncated || batchCut<100 || batchCut>=16000)throw Error('batch cutoff not exercised');
            for(const [form,value] of [['raw',account.token],['json',JSON.stringify(account.token).slice(1,-1)],['url',encodeURIComponent(account.token)]]){
                const short=(await publish(role,['left '+value+' right']))[0];
                record(role+'/'+form+'/short',short.text==='left [REDACTED] right'&&!short.truncated);
                const single=(await publish(role,['中'.repeat(15988)+value+fill]))[0];
                record(role+'/'+form+'/item-limit',single.truncated&&single.text.length<=16000&&!single.text.includes(tag.slice(0,8)));
                const batch=await publish(role,Array(20).fill('中'.repeat(batchCut-12)+value+fill));
                record(role+'/'+form+'/batch-limit',batch.some(r=>r.truncated)&&Buffer.byteLength(JSON.stringify(batch))<=240*1024&&batch.every(r=>!r.text.includes(tag.slice(0,8))));
            }
        }
    }finally{await service.close();}
}

/** Verify directory removal against an in-memory controller, keeping unrelated grants and receipts observable. */
async function unbind(cwd,record){
    const ui={assertActive(){},showWarningMessage:async(_m,_o,confirm)=>confirm};
    for(const mode of ['success','offline','rejected','account-changed']){
        const {service,account,binding,kv}=fixture(cwd);
        const other={...binding,workspacePath:binding.workspacePath+'/other',cwd:path.join(cwd,'other')};
        service.bindings=[binding,other];
        const replacement={...account,userId:'two',computer:{id:'pc-two',credential:randomUUID()}};
        const newGrant={...binding,target:'replacement:initial'};
        const receipt={id:'pending-fixture',target:binding.target,acked:false};
        service.awaitingReceipts.add(receipt.id);service.journal.pending=()=>[receipt];
        let calls=0,ownerOK=false;
        client.remoteRequest=async(base,route,body,owner,method)=>{
            calls++;ownerOK=owner===account && base===account.base && route==='computers/'+account.computer.id+'/workspaces' && method==='DELETE' && body.workspacePath===binding.workspacePath;
            if(mode==='offline')throw Error('REMOTE_TRANSPORT_ERROR');
            if(mode==='rejected')throw Object.assign(Error('COMPUTER_AUTH_REQUIRED'),{statusCode:403});
            if(mode==='account-changed'){service.disconnect();service.setAccount(replacement);service.bindings=[newGrant];}
            return {};
        };
        try{
            let rejected=false;try{await service.unbind({cwd,conversationId:binding.conversationId},ui);}catch{rejected=true;}
            const grantsOK=mode==='success'?service.account===account && service.bindings.length===1 && service.bindings[0]===other:
                mode==='account-changed'?service.account===replacement && service.bindings.includes(newGrant) && kv.size===0:
                rejected && service.account===account && service.bindings.includes(binding) && service.bindings.includes(other) && kv.size===0;
            record('unbind/'+mode,calls===1 && ownerOK && grantsOK && (mode!=='success'||!rejected));
            record('pending/'+mode,service.awaitingReceipts.has(receipt.id) && service.journal.pending()[0]===receipt && !receipt.acked && receipt.target===binding.target);
        }finally{await service.close();}
    }
}

/** Test local sign-out ordering only with fake credentials and a transport that never leaves this process. */
async function signout(cwd,record){
    for(const mode of ['confirmed','offline','expired']){
        const {service,account,vault}=fixture(cwd);const scope=service.accountScope(),key=service.accountKey();
        service.awaitingReceipts.add('pending-fixture');let calls=0,localFirst=false;
        client.remoteRequest=async(base,route,_body,owner)=>{
            calls++;localFirst=owner===account && base===account.base && route==='auth/logout' && !service.account && !service.bindings.length && !vault.has(key);
            if(mode==='offline')throw Error('REMOTE_TRANSPORT_ERROR');
            if(mode==='expired')throw Object.assign(Error('UNAUTHORIZED'),{statusCode:401});
            return {};
        };
        try{
            let rejected=false;try{await service.logout();}catch{rejected=true;}
            record('local-signout/'+mode,calls===1 && localFirst && rejected===(mode!=='confirmed') && service.unresolvedAccountScope===scope && service.awaitingReceipts.has('pending-fixture'));
        }finally{await service.close();}
    }
}

/** Run all cases offline; output labels and booleans only, even on a failed assertion. */
async function main(){
    const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'remote-compat-'));
    const originalRequest=client.remoteRequest,originalSocket=client.remoteSocket;
    const methods=['debug','info','warn','error'], loggers=methods.map(k=>Logger[k]);
    const results=[];let unexpected=0;
    const rejectTransport=()=>{unexpected++;throw Error('unexpected transport');};
    try{
        client.remoteRequest=rejectTransport;client.remoteSocket=rejectTransport;
        for(const key of methods)Logger[key]=()=>{};
        vs.workspace.isTrusted=true;
        const cwd=await fs.realpath(tmp), record=(name,ok)=>results.push({name,ok:!!ok});
        for(const [name,run] of [['prose',prose],['unbind',unbind],['signout',signout]]){
            try{await run(cwd,record);}catch{record(name+'/fixture-incomplete',false);}
        }
        record('transport/no-unexpected-calls',unexpected===0);
        const failed=results.filter(r=>!r.ok).map(r=>r.name);
        console.log(JSON.stringify({total:results.length,passed:results.length-failed.length,failed}));
        if(failed.length)process.exitCode=1;
    }finally{
        client.remoteRequest=originalRequest;client.remoteSocket=originalSocket;
        methods.forEach((key,i)=>{Logger[key]=loggers[i];});
        await fs.rm(tmp,{recursive:true,force:true});
    }
}
if(require.main===module)main().catch(()=>{console.error('V06 fixture did not complete');process.exitCode=2;});
