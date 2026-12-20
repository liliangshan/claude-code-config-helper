/** Host-free, non-retrying local transport for both owned CLI areas. */
import {randomUUID} from 'node:crypto';
import type {McpToolResult} from '../mcpKit/types';
import {startStdioServerFromEnv} from '../mcpKit/stdioServer';
import {FILE_BRIDGE,FILE_CAPABILITY_ENV,FILE_HEADER,FILE_PATH,FILE_SERVER,REQUEST_LIMIT,RESULT_LIMIT,fileArguments,fileError} from './bridge';

export async function forwardFile(endpoint:URL,name:string,args:unknown,signal?:AbortSignal):Promise<McpToolResult> {
    const capability=process.env[FILE_CAPABILITY_ENV];
    if (!capability || !/^[a-f0-9]{64}$/.test(capability) || !/^http:\/\/127\.0\.0\.1:\d{1,5}(?:\/[a-f0-9-]{36})?\/tools\/file-assistant$/.test(endpoint.href)) return fileError('FILE_RELAY_DENIED');
    if (name!=='upload_file' || !fileArguments(args)) return fileError('FILE_INVALID');
    const body=JSON.stringify({bridge:FILE_SERVER,name,arguments:args,requestId:randomUUID()});
    if (Buffer.byteLength(body)>REQUEST_LIMIT) return fileError('FILE_INVALID');
    const deadline=AbortSignal.timeout(115000);
    try {
        const response=await fetch(endpoint,{method:'POST',headers:{[FILE_HEADER]:capability,'content-type':'application/json'},
            body,redirect:'error',signal:signal ? AbortSignal.any([signal,deadline]) : deadline});
        if (response.status!==200 || !response.body || Number(response.headers.get('content-length'))>RESULT_LIMIT) {
            await response.body?.cancel();return fileError('FILE_RELAY_DENIED');
        }
        const reader=response.body.getReader();const chunks:Buffer[]=[];let bytes=0;
        for (;;) {
            const chunk=await reader.read();if (chunk.done) break;
            if ((bytes+=chunk.value.byteLength)>RESULT_LIMIT) {await reader.cancel();return fileError('FILE_INVALID');}
            chunks.push(Buffer.from(chunk.value));
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {return fileError(signal?.aborted ? 'CLIENT_ABORTED' : 'FILE_RELAY_UNAVAILABLE');}
}

export function startFileAssistant() {
    return startStdioServerFromEnv(FILE_BRIDGE,{createRelayHost:port=>({execute:(name,args,signal)=>
        forwardFile(new URL(`http://127.0.0.1:${port}${FILE_PATH}`),name,args,signal)})});
}
if (require.main===module) startFileAssistant();
