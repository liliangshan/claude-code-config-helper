/** Exact, bounded POST route. Captures both the child and the turn before reading the body. */
import type {IncomingMessage,ServerResponse} from 'node:http';
import {runWhileConnected} from '../mcpKit/httpBridge';
import {FILE_HEADER,FILE_PATH,FILE_SERVER,REQUEST_LIMIT,RESULT_LIMIT,fileArguments,fileError} from './bridge';
import type {FileChannel} from './host';

export async function serveFile(req:IncomingMessage,res:ServerResponse,channel?:FileChannel,
    prefix='',controller=new AbortController(),current=()=>true):Promise<void> {
    const reply=(status:number,value:unknown)=>{
        if (res.destroyed || res.writableEnded) return;
        const data=JSON.stringify(value);
        if (Buffer.byteLength(data)>RESULT_LIMIT) throw Error('FILE_INVALID');
        res.writeHead(status,{'content-type':'application/json','cache-control':'no-store','x-should-retry':'false'});
        res.end(data);
    };
    const execute=channel?.request(req.headers[FILE_HEADER]);
    if (req.method!=='POST' || req.url!==prefix+FILE_PATH || !execute || req.headers['content-type']!=='application/json') {
        reply(403,fileError('FILE_RELAY_DENIED'));return;
    }
    try {
        const result=await runWhileConnected(res,async signal=>{
            if (Number(req.headers['content-length'])>REQUEST_LIMIT) throw Error();
            const chunks:Buffer[]=[];let bytes=0;
            for await (const chunk of req.iterator({destroyOnReturn:false})) {
                if ((bytes+=chunk.length)>REQUEST_LIMIT || signal.aborted) throw Error();
                chunks.push(chunk);
            }
            const body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
            if (!current() || body?.bridge!==FILE_SERVER || body.name!=='upload_file' || !fileArguments(body.arguments)
                || typeof body.requestId!=='string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(body.requestId)
                || Object.keys(body).length!==4) throw Error();
            return execute(body.arguments,signal);
        },controller);
        if (current()) reply(200,result);else reply(403,fileError('FILE_RELAY_DENIED'));
    } catch {reply(400,fileError('FILE_INVALID'));}
}
