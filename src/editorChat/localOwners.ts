/** @file In-process independent conversation owners. Disk locks remain authoritative across windows. */
import type { EditorChatRuntime, IndependentChatHost } from './runtime';
const owners = new Map<string,{runtime:EditorChatRuntime; refs:number}>();
/** Look up only the exact workspace root and conversation, never an active view or CLI SID. */
export function localEditorOwner(cwd:string,id:string):EditorChatRuntime|undefined {return owners.get(JSON.stringify([cwd,id]))?.runtime;}
/** Bind one presentation to one runtime. Only the last presentation owner's release stops the CLI. */
export function retainEditorOwner(runtime:EditorChatRuntime,view:string,host:IndependentChatHost):()=>Promise<void> {
    const key=JSON.stringify([runtime.data.cwd,runtime.data.conversationId]);
    const entry=owners.get(key)??{runtime,refs:0};if(entry.runtime!==runtime)throw Error('Conversation already owned');
    runtime.attachPresentation(view,host);owners.set(key,entry);entry.refs++;let detached=false, last=false;
    return async()=>{
        if(!detached){detached=true;entry.refs--;last=entry.refs===0;if(last)owners.delete(key);if(last){await runtime.close();}else{await runtime.detachPresentation(view);}return;}
        if(last)await runtime.close();
    };
}
