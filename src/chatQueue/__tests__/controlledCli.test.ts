/** @file F00: transport observer evidence and child stdin are independent. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { controlledCli, writeBarrier } from './controlledCli';
installVscodeStub({values:{}});
const {StreamJsonCliAdapter} = require('../../chat/cli/cliAdapter') as typeof import('../../chat/cli/cliAdapter');

test('model receipt clock tracks authored deltas before rendering and excludes bookkeeping',async t=>{
    const {modelResponseAt,parsedTurn}=require('../../chat/cli/replyEvidence') as typeof import('../../chat/cli/replyEvidence');
    const {adapter}=controlledCli(StreamJsonCliAdapter);
    t.after(()=>adapter.dispose());
    const turn=Symbol();await adapter.sendUserMessage('fixture',undefined,turn);
    let at=10000;
    function check(frame:object,output:boolean){
        const [event]=adapter.parseOutput({source:'stdout',text:JSON.stringify(frame)+'\n',receivedAt:++at});
        assert.ok(event);assert.equal(parsedTurn(event),turn);
        assert.equal(modelResponseAt(event),output?at:undefined);
        assert.ok(!('receivedAt' in event));
        return event;
    }
    check({type:'message_start',message:{id:'m',role:'assistant'}},false);
    check({type:'ping'},false);
    check({type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'fixture'}},true);
    check({type:'content_block_start',index:1,content_block:{type:'tool_use',name:'Read',id:'abc'}},true);
    check({type:'content_block_delta',index:1,delta:{type:'input_json_delta',partial_json:'{}'}},true);
    const text=check({type:'content_block_delta',index:2,delta:{type:'text_delta',text:'fixture'}},true);
    assert.ok(text.type==='segments' && text.segments.length===0);
    check({type:'content_block_delta',index:2,delta:{type:'text_delta',text:''}},false);
    check({type:'content_block_stop',index:2},false);
    check({type:'message_delta',usage:{output_tokens:10}},false);
    check({type:'message_stop'},false);
    const wrapper={type:'assistant',message:{id:'m',role:'assistant',content:[{type:'text',text:'fixture'}]}};
    check(wrapper,false);
    check({...wrapper,parent_tool_use_id:'abc',message:{...wrapper.message,id:'nested'}},false);
    check({...wrapper,isApiErrorMessage:true,message:{...wrapper.message,id:'error'}},false);
    check({...wrapper,message:{...wrapper.message,id:'new'}},true);
    check({type:'tool_progress',heartbeat:true},false);
    check({type:'user',message:{content:[{type:'tool_result',tool_use_id:'abc',content:'fixture'}]}},false);
    check({type:'result',is_error:false,usage:{output_tokens:1}},false);
    await adapter.sendUserMessage('next',undefined,turn);
    check({type:'result',is_error:false,result:'fallback'},true);
});

for (const outcome of ['reject','confirm','callbackError','exit'] as const) {
    test(`F00 observer and independent stdin ledger: ${outcome}`,{timeout:12000},async t=>{
        const cli=controlledCli(StreamJsonCliAdapter);
        const before=writeBarrier(),attempted=writeBarrier(),callback=writeBarrier();
        const seen:string[]=[];
        let exitEvents=0;
        const subscription=cli.adapter.onParsedEvent(e=>{if(e.type==='error')exitEvents++;});
        t.after(()=>{ subscription.dispose();cli.adapter.dispose(); });
        cli.plan({before,attempted,callback,outcome});
        const sent=cli.adapter.sendUserMessage('synthetic',phase=>seen.push(phase)).then(()=>true,()=>false);
        try {
            await before.entered;
            assert.deepEqual(seen,[]);assert.equal(cli.inputs.length,0);
            before.release();
            if(outcome!=='reject'){
                await attempted.entered;
                assert.deepEqual(seen,['attempted']);assert.equal(cli.inputs.length,0);
                attempted.release();await callback.entered;
                assert.equal(cli.inputs.length,1);assert.deepEqual(seen,['attempted']);
                callback.release();
            }
            assert.equal(await sent,outcome==='confirm');
            assert.deepEqual(seen,cli.phases);
            assert.equal(exitEvents,Number(outcome==='exit'));
            const count=Number(outcome!=='reject');
            assert.deepEqual(cli.counts(),{attempted:count,confirmed:Number(outcome==='confirm'),stdin:count,
                callbackErrors:Number(outcome==='callbackError'),exits:Number(outcome==='exit')});
            t.diagnostic(`F00 ${outcome} ${JSON.stringify(cli.counts())}`);
        } finally {before.release();attempted.release();callback.release();await sent;}
    });
}
