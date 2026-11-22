/** @file Tool output redaction, result upserts and payload budgets; no real tool execution or provider calls. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatMessage, ChatSegment } from '../../chat/protocol';
import { safeToolResult } from '../toolResult';
import { assistantTranscript, toolTranscriptFingerprint } from '../toolTranscript';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({values:{}});
const { visibleRecords } = require('../service') as typeof import('../service');

/** Create a fixed owning assistant message with synthetic call metadata. */
function message(segments: ChatSegment[]): ChatMessage { return {id:'assistant',role:'assistant',pending:true,createdAt:1,segments}; }
/** Build a call whose input/detail/summary must never be used as result text. */
function call(id: string, resultText?: string, status: NonNullable<ChatSegment['tool']>['status'] = 'running'): ChatSegment {
    return {id,kind:'tool',requestId:'request',tool:{name:'Read',status,input:{command:'PRIVATE_INPUT'},detail:'PRIVATE_DETAIL',summary:'PRIVATE_SUMMARY',...(resultText===undefined?{}:{resultText})}};
}

test('result arrives on the same call ID, distinguishes absent/empty and preserves failed state',()=>{
    const initial=call('one'),done=call('one','', 'success');
    const before=assistantTranscript(message([initial]));
    assert.equal(before[0].toolResult,undefined);
    const after=assistantTranscript(message([initial,done]));
    assert.equal(after.length,1);assert.equal(after[0].id,before[0].id);assert.equal(after[0].toolResult,'');assert.equal(after[0].toolStatus,'success');
    const failed=assistantTranscript(message([call('one','operation failed','failed'),call('two','not permitted','permission_denied')]));
    assert.equal(failed[0].toolResult,'operation failed');assert.equal(failed[1].toolStatus,'permission_denied');
    assert.doesNotMatch(JSON.stringify(failed),/PRIVATE_INPUT|PRIVATE_DETAIL|PRIVATE_SUMMARY/);
});

test('fingerprints detect late previous-turn results but ignore input-only changes',()=>{
    const old=message([call('one')]);
    const messages:ChatMessage[]=[old,{id:'new-user',role:'user',segments:[],text:'next',createdAt:2}];
    const before=toolTranscriptFingerprint(messages);
    old.segments[0].tool!.input={command:'CHANGED_INPUT'};assert.equal(toolTranscriptFingerprint(messages),before);
    old.segments[0].tool!.resultText='late output';assert.notEqual(toolTranscriptFingerprint(messages),before);
    assert.doesNotMatch(toolTranscriptFingerprint(messages),/late output/);
});

test('output redacts secrets and binary before clipping but preserves ordinary text and JSON',()=>{
    const raw=['{"ok":true,"password":"tiny","api_key":"secret-value","b64_json":"AAAA"}',
        'ANTHROPIC_AUTH_TOKEN=hidden-auth-value','Authorization: Bearer hidden-bearer-value',
        'https://user:pass@example.com/file?signature=hidden-signature',
        'data:image/png;base64,iVBORw0KGgo=', '-----BEGIN PRIVATE KEY-----\nhidden-private-key\n-----END PRIVATE KEY-----',
        'known-value-123','safe output'].join('\n');
    const clean=safeToolResult(raw,['known-value-123']);
    assert.match(clean.text,/safe output/);assert.match(clean.text,/"ok":true/);
    for(const secret of ['tiny','secret-value','AAAA','hidden-auth-value','hidden-bearer-value','hidden-signature','user:pass','iVBOR','hidden-private-key','known-value-123'])assert.equal(clean.text.includes(secret),false,secret);
    assert.equal(clean.truncated,false);
    const clipped=safeToolResult('好'.repeat(15999)+'🙂more');
    assert.equal(clipped.text.length,15999);assert.equal(clipped.truncated,true);
});

test('result windows retain twenty records and reduce output to the original frame budget',()=>{
    const huge=message(Array.from({length:25},(_,index)=>call('call-'+index,'输出 '.repeat(7000),'success')));
    const records=visibleRecords([huge]);
    assert.equal(records.length,20);assert.ok(Buffer.byteLength(JSON.stringify(records))<=240*1024);
    assert.ok(records.every(record=>record.toolResult!==undefined&&record.toolResult.length<=16000&&record.truncated));
    const known=visibleRecords([message([call('secret','secret-in-output')])],undefined,['secret-in-output']);
    assert.equal(known[0].toolResult,'[REDACTED]');
});
