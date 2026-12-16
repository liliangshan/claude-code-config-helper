/** @file Synthetic, repeatable Messages inputs. No CLI history, paths to real files or cloud credentials. */
import type { ApiType } from '../../types';

export const protocols: readonly ApiType[] = ['anthropic', 'openai-compatible', 'v1-response'];
export const endpoint: Record<ApiType, string> = {
    anthropic: '/messages', 'openai-compatible': '/chat/completions', 'v1-response': '/responses'
};

/** Generate distinct, decodable 1×1 RGBA images entirely in memory. */
export function pixel(red: number, green: number): string {
    const { PNG } = require('pngjs');
    const png = new PNG({width:1, height:1});
    png.data.set([red, green, 0, 255]);
    return PNG.sync.write(png).toString('base64');
}
const first = pixel(255, 0), second = pixel(0, 255);
export const expectedImages = [first, second, first] as const;
const image = (data: string) => ({type:'image', source:{type:'base64', media_type:'image/png', data}});
const text = (value: string) => ({type:'text', text:value});

/** Same bytes in an attachment and a Read result, plus a different screenshot and a text sibling. */
export function makeRequest(stream = false) {
    return {model:'fixture/vision', max_tokens:64, stream, messages:[
        {role:'user', content:[text('附件'), image(first)]},
        {role:'assistant', content:[
            {type:'tool_use', id:'read-a', name:'Read', input:{file_path:'synthetic/a.png'}},
            {type:'tool_use', id:'read-b', name:'Read', input:{file_path:'synthetic/b.txt'}}
        ]},
        {role:'user', content:[
            {type:'tool_result', tool_use_id:'read-a', content:[text('多图'), image(second), image(first)]},
            {type:'tool_result', tool_use_id:'read-b', content:'text-only'}
        ]}
    ]};
}

/** Non-billable success envelopes for local HTTP tests, including CLI streaming. */
export function makeReply(protocol: ApiType, stream: boolean): string {
    const output = 'fixture-ok';
    const base = {id:'fixture-id', model:'vision'};
    const frame = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
    const event = (type:string, fields:object = {}) => `event: ${type}\n${frame({type,...fields})}`;
    if (protocol === 'anthropic') {
        const message = {...base, type:'message', role:'assistant', content:[text(output)], stop_reason:'end_turn'};
        if (!stream) return JSON.stringify(message);
        return event('message_start',{message:{...message,content:[],stop_reason:null}})
            + event('content_block_start',{index:0,content_block:text('')})
            + event('content_block_delta',{index:0,delta:{type:'text_delta',text:output}})
            + event('content_block_stop',{index:0}) + event('message_delta',{delta:{stop_reason:'end_turn'}})
            + event('message_stop');
    }
    if (protocol === 'openai-compatible') {
        const choice = {index:0, finish_reason:'stop'};
        return stream ? frame({...base,choices:[{...choice,delta:{content:output}}]}) + 'data: [DONE]\n\n'
            : JSON.stringify({...base,choices:[{...choice,message:{role:'assistant',content:output}}]});
    }
    const response = {...base,status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:output}]}]};
    return stream ? event('response.created',{response:base})
        + event('response.output_text.delta',{output_index:0,content_index:0,delta:output})
        + event('response.completed',{response}) : JSON.stringify(response);
}
