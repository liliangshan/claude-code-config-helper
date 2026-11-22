/** @file Local question dialog invalidation from remote answers removes only the exact active/queued request. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {runInNewContext} from 'node:vm';
import {test} from 'node:test';

/** Exercise the real browser cleanup helper without a live CLI, network connection or VS Code window. */
test('remote answer closes only its matching local dialog and leaves other queued questions intact',()=>{
 const source=readFileSync(resolve(__dirname,'../../../media/chat/main.js'),'utf8');
 const start=source.indexOf('    function closeAskUserRequest(requestId) {');
 const end=source.indexOf('\n    /**',start);
 let closes=0;
 const context={askUserQueue:[{requestId:'queued'},{requestId:'other'}],activeAskUserRequest:{requestId:'active'},closeActiveAskUserRequest:()=>{closes++;}};
 const close=runInNewContext(source.slice(start,end)+'\ncloseAskUserRequest;',context);
 close('queued');assert.deepEqual(context.askUserQueue.map(item=>item.requestId),['other']);assert.equal(closes,0);
 close('unknown');assert.equal(closes,0);close('active');assert.equal(closes,1);
 assert.match(source,/case 'askUser\/closed':\s*closeAskUserRequest\(message.requestId\)/);
});
