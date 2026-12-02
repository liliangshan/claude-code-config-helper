/** @file Public chat-header advertising tests; no real network, credentials or chat input. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseChatAd, createChatAdLoader } from '../topAd';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

const image = 'https://www.zhineng.dev/starmodel-top.gif';

/** Check public route resolution, image-only placeholders and rejection of non-web destinations. */
test('chat header accepts local artwork independently of a usable destination', () => {
    for (const link of ['链接地址', '', 'command:test', 'https://user:pass@example.com']) {
        assert.deepEqual(parseChatAd({image:'starmodel-top.gif', link}), {image, link:null});
    }
    assert.deepEqual(parseChatAd({image:'/starmodel-top.gif',link:'https://example.org/offer'}),{image,link:'https://example.org/offer'});
    for (const src of ['https://other.invalid/top.gif','//other.invalid/a.jpg','../foo.html','data:image/gif;base64,AAA','']) assert.equal(parseChatAd({image:src}), null);
});

/** Multiple views share one anonymous request; malformed responses are never delivered to a view. */
test('chat ad requests coalesce, do not carry credentials, and fail independently of chat', async () => {
    let calls=0;
    const load = createChatAdLoader(async (url, options) => {
        assert.equal(url,'https://www.zhineng.dev/ad.json'); assert.equal(options?.credentials,'omit'); assert.equal(options?.redirect,'error');
        assert.equal(options?.headers,undefined); calls++; return new Response(JSON.stringify({image,link:'链接地址'}));
    });
    assert.deepEqual(await Promise.all([load(),load()]), [{image,link:null},{image,link:null}]);
    await load(); assert.equal(calls,1);
    for (const response of [new Response('Not found',{status:404}),new Response('not JSON'),new Response(' '.repeat(8200)+JSON.stringify({image}))]) {
        assert.equal(await createChatAdLoader(async () => response)(), null);
    }
});

/** Exercise the packaged viewer renderer without contact with the website or a real chat session. */
test('chat header waits for image load; only a real destination becomes an anchor', () => {
    const source=readFileSync(resolve(__dirname,'../../../media/chat/main.js'),'utf8');
    const start=source.indexOf('    function renderTopAd('); assert.ok(start>0);
    const code=source.slice(start,source.indexOf('\n    /**',start));
    const slot={hidden:true,child:undefined as any,replaceChildren(child?:any){this.child=child;}};
    let img:any; const document={querySelector:()=>slot, createElement:(tag:string)=>{const el={tag,appendChild() {}}; if(tag==='img') img=el;return el;}};
    const render=runInNewContext(code+';renderTopAd',{URL,document,currentLanguage:'zh-cn'});
    render({image,link:null}); assert.equal(slot.hidden,true); assert.equal(img.src,image); img.onload(); assert.equal(slot.child.tag,'img'); assert.equal(slot.hidden,false);
    render({image,link:'https://example.org/offer'}); img.onload(); assert.equal(slot.child.href,'https://example.org/offer');
    img.onerror(); assert.equal(slot.hidden,true); assert.equal(slot.child,undefined);
});
