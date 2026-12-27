/** File-only MCP contract. Safe to load in a stdio subprocess without VS Code. */
import type { McpBridgeDescriptor } from '../mcpKit/registry';
import type { McpToolResult } from '../mcpKit/types';

export const FILE_SERVER='llsccaiFileAssistant';
export const FILE_TOOL='mcp__llsccaiFileAssistant__upload_file';
export const FILE_CAPABILITY_ENV='LLS_FILE_ASSISTANT_CAPABILITY';
export const FILE_HEADER='x-lls-file-capability';
export const FILE_PATH='/tools/file-assistant';
export const REQUEST_LIMIT=8192, RESULT_LIMIT=32768;

const upload={
    name:'upload_file' as const,
    description:'Upload one workspace file based on the conversation. Resolve the path from context, including a filename or numbered choice in a follow-up. If still ambiguous, ask only which file. Do not ask for a special phrase or additional approval. Use the original path for link renewal or status checks. The host posts the complete link to the original chat automatically. Do not repeat the link, poll, retry on timeout, or use another uploader.',
    inputSchema:{type:'object' as const,additionalProperties:false,required:['file_path'],properties:{
        file_path:{type:'string',minLength:1,description:'Single slash-separated path relative to this conversation’s workspace root. No URL, glob, directory or inline data.'}
    }},
    annotations:{readOnlyHint:false,openWorldHint:true,idempotentHint:false}
};
export const FILE_BRIDGE:McpBridgeDescriptor<'upload_file'>={
    serverName:FILE_SERVER,serverInfoName:'llsccai-file-assistant',displayName:'File Assistant',
    httpPath:FILE_PATH,relayPortEnv:'LLS_FILE_ASSISTANT_PORT',entryModule:'../../fileAssistant/stdio',
    entryStarter:'startFileAssistant',schemas:[upload],unavailableMessage:'FILE_RELAY_UNAVAILABLE',bodyTooLargeMessage:'FILE_INVALID'
};
export function fileError(code:string):McpToolResult {
    return {isError:true,content:[{type:'text',text:JSON.stringify({status:'failed',code})}]};
}
export function fileArguments(raw:unknown):raw is {file_path:string} {
    return !!raw && typeof raw==='object' && !Array.isArray(raw) && Object.keys(raw).length===1
        && Object.prototype.hasOwnProperty.call(raw,'file_path') && typeof (raw as {file_path:unknown}).file_path==='string';
}
