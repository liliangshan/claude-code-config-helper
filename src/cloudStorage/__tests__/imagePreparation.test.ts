/** @file D03: offline preflight, copy-on-write, failure and content identity tests. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { encode } from 'jpeg-js';
import { expectedImages, makeRequest } from './imageFixture';
import { CloudError } from '../errors';
import { hasInlineImage, IMAGE_LIMITS, scanImages, type ImageLimits, type ScannedImage } from '../scan';
import { prepareImageRequest } from '../rewrite';
import { convertAnthropicToOpenAIChat } from '../../relay/converters/anthropicToOpenAIChat';
import { convertAnthropicToOpenAIResponses } from '../../relay/converters/anthropicToOpenAIResponses';

const [red, green] = expectedImages;
const image = (data: unknown, media_type: unknown = 'image/png') => ({type:'image', source:{type:'base64',media_type,data}});
const user = (...content: unknown[]) => ({role:'user',content});
const result = (id: string, ...content: unknown[]) => ({type:'tool_result',tool_use_id:id,content});
const request = (parsedBody: unknown) => ({parsedBody, rawBody:JSON.stringify(parsedBody, null, 2)+'\n'});
const urlFor = (n:number) => `https://objects.invalid/fixture/${n}.png?sample=%2B%2F%3D&n=1`;
const resolveUrls = async (images: readonly ScannedImage[]) => new Map(images.map((g,i)=>[g.sha256,urlFor(i)]));

/** Freeze nested inputs to catch accidental mutations in addition to comparing output text. */
function freeze(value:unknown):void {
    if (value && typeof value==='object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const child of Object.values(value)) freeze(child);
    }
}

test('T02: one attachment and two tool results share one digest, preserving IDs, text and positions',async()=>{
    const original=makeRequest();
    const body={...original,messages:[user({type:'text',text:'before'},{...image(red),cache_control:{type:'ephemeral'}}),
        original.messages[1],user(result('read-a',{type:'text',text:'one'},image(red)),result('read-b',image(red),{type:'text',text:'two'}))]};
    const input=request(body);freeze(input);
    let creates=0,signs=0;
    const prepared=await prepareImageRequest(input,{onFailure:'stop',resolveUrls:async groups=>{
        const links=new Map<string,string>();
        for (const group of groups) {
            creates++;
            assert.deepEqual(group.positions,[[0,1],[2,0,1],[2,1,0]]);
            assert.equal(group.bytes.toString('base64'),red);
            for(const name of ['md5','sha256'] as const) {
                assert.equal(group[name],createHash(name).update(Buffer.from(red,'base64')).digest('hex'));
            }
            signs++;links.set(group.sha256,urlFor(0));
        }
        return links;
    }});
    assert.equal(prepared.mode,'url');
    assert.deepEqual([creates,signs,prepared.imageCount,prepared.uniqueCount],[1,1,3,1]);
    const copy=JSON.parse(prepared.body.rawBody);
    assert.deepEqual(copy,prepared.body.parsedBody);
    const replacement={type:'image',source:{type:'url',url:urlFor(0)}};
    assert.deepEqual(copy,{...original,messages:[user({type:'text',text:'before'},{...replacement,cache_control:{type:'ephemeral'}}),
        original.messages[1],user(result('read-a',{type:'text',text:'one'},replacement),result('read-b',replacement,{type:'text',text:'two'}))]});
    assert.equal((prepared.body.parsedBody as typeof body).messages[1],body.messages[1]);
    assert.equal(input.rawBody,request(body).rawBody);
    assert.ok(!prepared.body.rawBody.includes(red));
});

test('T02: different digests, repeated tool parts and both OpenAI URL shapes preserve wire ordering',async()=>{
    const original=makeRequest(true);
    const input=request(original);freeze(input);
    const outcome=await prepareImageRequest(input,{onFailure:'stop',resolveUrls:async images=>{
        assert.deepEqual(images.map(g=>g.positions),[[[0,1],[2,0,2]],[[2,0,1]]]);
        assert.deepEqual(images.map(g=>g.bytes.toString('base64')),[red,green]);
        return resolveUrls(images);
    }});
    assert.equal(outcome.mode,'url');
    assert.deepEqual([outcome.imageCount,outcome.uniqueCount],[3,2]);
    const copy=outcome.body.parsedBody;
    const chat=convertAnthropicToOpenAIChat(copy).body.messages;
    const responses=convertAnthropicToOpenAIResponses(copy).body.input;
    const urls=[urlFor(0),urlFor(1),urlFor(0)];
    assert.deepEqual(chat.flatMap(m=>Array.isArray(m.content)?m.content.flatMap(p=>p.type==='image_url'?[p.image_url.url]:[]):[]),urls);
    assert.deepEqual(chat.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['read-a','read-b']);
    assert.deepEqual(responses.flatMap(m=>'content' in m && Array.isArray(m.content)
        ? m.content.flatMap(p=>p.type==='input_image'?[p.image_url]:[]):[]),urls);
    assert.deepEqual(responses.flatMap(m=>'type' in m && m.type==='function_call_output'?[m.call_id]:[]),['read-a','read-b']);
    assert.equal(input.rawBody,request(original).rawBody);
    assert.ok(!outcome.body.rawBody.includes('base64'));
});

test('T13: strict signature and declared MIME agree for PNG, JPEG, GIF87a/89a, WebP VP8 and VP8L',async()=>{
    const jpg=encode({data:Buffer.from([0,255,0,255]),width:1,height:1},80).data.toString('base64');
    const gif='R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    const gif87=Buffer.from(gif,'base64');gif87.write('GIF87a',0,'ascii');
    const webp='UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
    const lossless='UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==';
    const samples=[[red,'png','png'],[jpg,'jpeg','jpg'],[gif,'gif','gif'],[gif87.toString('base64'),'gif','gif'],
        [webp,'webp','webp'],[lossless,'webp','webp']];
    for (const [data,type,extension] of samples) {
        const [entry]=scanImages({messages:[user(image(data,`image/${type}`))]});
        assert.equal(entry.mime,`image/${type}`);assert.equal(entry.extension,extension);
        assert.equal(entry.bytes.toString('base64'),data);
        assert.throws(()=>scanImages({messages:[user(image(data,type==='png'?'image/jpeg':'image/png'))]}),{code:'IMAGE_INVALID'});
        // Leave the original dimensions intact. For WebP, even a plausible outer size
        // must not hide a truncated inner VP8 chunk.
        const truncated=Buffer.from(data,'base64').subarray(0,-3);
        if (extension==='webp') truncated.writeUInt32LE(truncated.length-8,4);
        await rejected([image(red),result('cut',image(truncated.toString('base64'),`image/${type}`))],'IMAGE_INVALID');
    }
});

test('T13: non-targets are never traversed, downloaded, normalized or re-serialized',async()=>{
    const inline=image(red), url={type:'image',source:{type:'url',url:'https://existing.invalid/photo'}};
    const text={type:'text',text:`data:image/png;base64,${red}`};
    const other=[url,text,{type:'thinking',thinking:'fixture',content:[inline]},
        {type:'redacted_thinking',data:red},{type:'document',source:inline.source},
        {type:'tool_use',input:{photo:inline}},result('unrelated',result('too-deep',inline),text,url)];
    const body={system:[inline],tools:[inline],messages:[{role:'assistant',content:[inline]},
        {role:'system',content:[inline]},user(...other),{role:'user',content:text.text}]};
    const original=request(body);freeze(original);
    assert.equal(hasInlineImage(body),false);
    assert.deepEqual(scanImages(body),[]);
    const unchanged=await prepareImageRequest(original,{onFailure:'stop',resolveUrls:async()=>assert.fail('unexpected storage access')});
    assert.equal(unchanged.mode,'unchanged');assert.equal(unchanged.body,original);
    const mixed={...body,messages:[...body.messages,user(...other,image(green))]};
    const output=await prepareImageRequest(request(mixed),{onFailure:'stop',resolveUrls});
    assert.equal(output.mode,'url');assert.equal(output.imageCount,1);
    const rows=JSON.parse(output.body.rawBody).messages;
    assert.deepEqual(rows.slice(0,-1),body.messages);
    assert.deepEqual(rows.at(-1).content.slice(0,-1),other);
});

/** Synthetic invalid tails always follow a valid first image. Both policies must do zero storage work. */
async function rejected(content:unknown[], reason:string, limits?:Partial<ImageLimits>) {
    const original=request({messages:[user(...content)]});freeze(original);
    let calls=0;
    const resolver=async()=>{calls++;return new Map<string,string>();};
    const result=await prepareImageRequest(original,{onFailure:'inline',limits,resolveUrls:resolver});
    assert.equal(result.mode,'inline');assert.equal(result.reason,reason);assert.equal(result.body,original);
    await assert.rejects(prepareImageRequest(original,{onFailure:'stop',limits,resolveUrls:resolver}),{code:reason,message:reason});
    assert.equal(calls,0);
}

test('T13: reject malformed Base64, wrong padding, MIME lies, active content and signature-only tails before upload',async()=>{
    const svg=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
    const missing={type:'image',source:{type:'base64',data:red}};
    for (const bad of [image(''),image(null),image(42),missing,image(red,'image/jpeg'),image(svg,'image/svg+xml'),image(svg),
        image('data:image/png;base64,'+red),image(red+'\n'),image(red.slice(1)),image(red+'===='),image('A==A'),
        image('A===AAAA'),image('___-'),image('AAAA    '),image('iVBORw0KGgo='),image('R0lGODlh'),image('/9j/'),
        image(Buffer.from('RIFF\x04\x00\x00\x00WEBP','binary').toString('base64'),'image/webp')]) {
        await rejected([image(red),result('bad',bad)],'IMAGE_INVALID');
    }
    // Node's permissive decoder returns the same valid raster for a non-canonical tail.
    const raw='UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==';
    const changed=raw.slice(0,-3)+'B==';
    assert.ok(Buffer.from(raw,'base64').equals(Buffer.from(changed,'base64')));
    await rejected([image(red),image(changed,'image/webp')],'IMAGE_INVALID');
});

test('T13: charge decoded bytes for every occurrence, including duplicates in long histories',async()=>{
    const bytes=Buffer.from(red,'base64').length;
    const pair=[image(red),result('again',image(red))];
    const exact={maxImageBytes:bytes,maxTotalBytes:2*bytes};
    const [group]=scanImages({messages:[user(...pair)]},exact);
    assert.equal(group.bytes.length,bytes);
    assert.equal(group.positions.length,2);
    for (const limits of [{maxImageBytes:bytes-1},{maxTotalBytes:2*bytes-1},
        {maxImageBytes:NaN},{maxTotalBytes:-1},{maxTotalBytes:1.5}]) {
        await rejected(pair,'LIMIT_EXCEEDED',limits);
    }
    assert.deepEqual(IMAGE_LIMITS,{maxImageBytes:10*1024*1024,maxTotalBytes:32*1024*1024});
    const history=[...Array(32).fill(image(red)),result('more',...Array(96).fill(image(red)))];
    const input=request({messages:[user(...history)]});
    const output=await prepareImageRequest(input,{onFailure:'inline',resolveUrls,limits:{maxTotalBytes:128*bytes}});
    assert.equal(output.mode,'url');
    assert.equal(output.imageCount,128);assert.equal(output.uniqueCount,1);
    assert.ok(!hasInlineImage(output.body.parsedBody));
    await rejected(history,'LIMIT_EXCEEDED',{maxTotalBytes:128*bytes-1});
    await rejected([...history,image('invalid')],'IMAGE_INVALID');
});

test('T13: actual MiB ceilings apply before even the first raster is decoded',()=>{
    // A non-image with valid Base64 would fail the *second* pass. The later over-limit
    // position must instead stop the *first* pass. Do not serialize these large fixtures.
    const mib=1024*1024;
    const tooBig='A'.repeat(Math.ceil((10*mib+1)/3)*4-1)+'=';
    assert.throws(()=>scanImages({messages:[user(image('AQID'),image(tooBig))]},
        {maxImageBytes:11*mib}),{code:'LIMIT_EXCEEDED'});
    const repeated=image('A'.repeat(Math.ceil((8*mib+1)/3)*4));
    assert.throws(()=>scanImages({messages:[user(repeated,repeated,result('tail',repeated,repeated))]},
        {maxTotalBytes:64*mib}),{code:'LIMIT_EXCEEDED'});
});

test('partial signing, invalid links and resolver errors restore the complete original or stop before dispatch',async()=>{
    const input=request(makeRequest());freeze(input);
    for(const bad of [undefined,'','http://objects.invalid/x','https://user@objects.invalid/x',
        'https://objects.invalid/x#fragment','https://objects.invalid/x\n','https://objects.invalid/']) {
        const partial=async (groups:readonly ScannedImage[])=>{
            const links=new Map([[groups[0].sha256,urlFor(0)]]);
            if(bad!==undefined) links.set(groups[1].sha256,bad);
            return links;
        };
        const outcome=await prepareImageRequest(input,{onFailure:'inline',resolveUrls:partial});
        assert.equal(outcome.mode,'inline');assert.equal(outcome.reason,'SIGN_FAILED');
        assert.equal(outcome.body,input);assert.equal(outcome.body.parsedBody,input.parsedBody);
        assert.equal(outcome.body.rawBody,request(makeRequest()).rawBody);
        await assert.rejects(prepareImageRequest(input,{onFailure:'stop',resolveUrls:partial}),{code:'SIGN_FAILED'});
    }
    const failed=async()=>{throw Error('synthetic upstream failure with untrusted details');};
    const fallback=await prepareImageRequest(input,{onFailure:'inline',resolveUrls:failed});
    assert.equal(fallback.mode,'inline');assert.equal(fallback.reason,'IMAGE_PREPARE_FAILED');assert.equal(fallback.body,input);
    await assert.rejects(prepareImageRequest(input,{onFailure:'stop',resolveUrls:failed}),{message:'IMAGE_PREPARE_FAILED'});
});

test('cancellation and revoked authorization are never converted to an inline send',async()=>{
    const input=request(makeRequest());
    const controller=new AbortController();
    let calls=0;
    const cancel=async(groups:readonly ScannedImage[])=>{calls++;controller.abort();return resolveUrls(groups);};
    const opts={onFailure:'inline' as const,resolveUrls:cancel,signal:controller.signal};
    await assert.rejects(prepareImageRequest(input,opts),{code:'CLIENT_ABORTED'});
    await assert.rejects(prepareImageRequest(input,opts),{code:'CLIENT_ABORTED'});
    assert.equal(calls,1);
    for (const fail of [true,false]) {
        let current=true;
        await assert.rejects(prepareImageRequest(input,{onFailure:'inline',
            assertCurrent:async()=>{if (!current) throw new CloudError('SCOPE_CHANGED');},
            resolveUrls:async groups=>{current=false;if (fail) throw Error('synthetic failure');return resolveUrls(groups);}
        }),{code:'SCOPE_CHANGED'});
    }
});
