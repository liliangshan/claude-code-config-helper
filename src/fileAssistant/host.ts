/** Host-only admission. No capability, queue grant, or CLI identity is ever accepted from the model. */
import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {isAbsolute,relative,sep} from 'node:path';
import type {Deliverable} from './intent';
import type {ChatCliConfig,McpServerConfig} from '../chat/cli/types';
import type {ToolPermissionRequestEvent} from '../chat/cli/cliAdapter';
import type {Dispatch} from '../chatQueue/model';
import {notifyTranscriptChange,type RemoteRuntime} from '../remoteWorkspace/registry';
import type {McpToolResult} from '../mcpKit/types';
import {digest} from '../cloudStorage/config';
import type {FileTask,FileTurn} from './service';
import {FILE_SERVER,FILE_TOOL,FILE_CAPABILITY_ENV,fileArguments,fileError} from './bridge';
import {fileAnswer,fileIntent} from './intent';
import {sharePath} from './source';

const builtins=new WeakSet<McpServerConfig>();
export function ownsFileBridge(config:ChatCliConfig):boolean {
    const server=config.mcpServers?.[FILE_SERVER];
    return !!server && builtins.has(server) && filePolicy(config);
}
export function ownedFileServer(server:McpServerConfig) {
    builtins.add(server);return server;
}

// Resolve at the gesture, not from an old settings page. Lazy import keeps CLI tests and queue-only consumers host-free.
const storage=()=>require('../cloudStorage/entry') as typeof import('../cloudStorage/entry');
export async function fileToolEnabled():Promise<boolean> {
    try {return (await storage().fileAssistantAuthorization()?.fileAssistantSnapshot())?.enabled===true;}
    catch {return false;}
}

type Remote=NonNullable<FileTask['remote']>;
type Resolver=(runtime:RemoteRuntime)=>Remote|undefined;
let resolveRemote:Resolver|undefined;
export function registerFileOwner(resolve:Resolver) {
    resolveRemote=resolve;
    return ()=>{if (resolveRemote===resolve) resolveRemote=undefined;};
}
export function fileAudience(owner:Remote) {return digest([owner.account,owner.computerId,owner.binding,owner.target,owner.targetVersion]);}
export function fileRemoteOwner(runtime:RemoteRuntime) {return resolveRemote?.(runtime);}
export function fileGeneration(runtime:RemoteRuntime) {return runtime.fileGeneration?.() || runtime.remoteTarget();}
let gesture=0;
const fileRoot=(runtime:RemoteRuntime,remote:boolean)=>!remote && runtime.localFileRoot ? runtime.localFileRoot() : runtime.data.cwd;
export interface FileInput {
    readonly sequence:number;
    readonly text:string;
    readonly runtime:RemoteRuntime;
    readonly area:FileTask['area'];
    readonly target:string;
    readonly cwd:string;
    readonly pinned:Promise<{key:string;revision:number}|undefined>;
    readonly remote?:Remote;
    readonly audience?:Remote;
    readonly error?:string;
}
/** In-memory only. Restoring a queue checkpoint must not recreate an upload instruction. */
export function captureFileInput(runtime:RemoteRuntime,area:FileTask['area'],text:string,remoteBinding?:string):FileInput|undefined {
    try {
        if (typeof text!=='string' || !text.trim()) return;
        const sequence=++gesture;
        const auth=storage().fileAssistantAuthorization();
        if (!auth) return;
        const intent=fileIntent(text);
        let relevant=!!intent;
        if (!intent) try {relevant=!!fileAnswer(text);} catch { /* ordinary text, not a path */ }
        const cwd=fileRoot(runtime,remoteBinding!==undefined),target=runtime.remoteTarget();
        const audience=remoteBinding!==undefined || relevant ? resolveRemote?.(runtime) : undefined;
        const remote=remoteBinding!==undefined ? audience : undefined;
        if (remoteBinding!==undefined && (!remote || remote.binding!==remoteBinding)) {
            return relevant ? {sequence,text,runtime,area,cwd,target,pinned:Promise.resolve(undefined),error:'FILE_REMOTE_UPGRADE_REQUIRED'} : undefined;
        }
        // A normal turn may produce a file. Do not read the catalog or store a second prompt for that reason.
        const pinned=relevant ? auth.captureFileGrant(cwd,()=>runtime.remoteTarget()===target && fileRoot(runtime,!!remote)===cwd)
            .then(grant=>grant && {key:grant.key,revision:grant.grantRevision}).catch(()=>undefined) : Promise.resolve(undefined);
        return {sequence,text:relevant ? text : '',runtime,area,cwd,target,pinned,remote,audience};
    } catch {return;}
}

export function filePolicy(config:ChatCliConfig):boolean {
    if (config.permissionMode==='plan' || config.permissionMode==='dontAsk') return false;
    let deny=false;
    for (const arg of config.cliArgs) {
        if (/^--(?:mcp-config|agent|permission-prompt-tool)(?:=|$)/.test(arg) || /^(?:--permission-mode=)?(?:plan|dontAsk)$/.test(arg)) return false;
        if (arg.startsWith('-')) deny=/^--disallowed(?:Tools|-tools)(?:=|$)/.test(arg);
        if (deny && arg.replace(/^--[^=]+=/,'').split(/[\s,]+/).some(rule=>{
            const name=rule.split('(')[0];
            return name===`mcp__${FILE_SERVER}` || name===FILE_TOOL || (name.includes('*') && FILE_TOOL.startsWith(name.split('*')[0]));
        })) return false;
    }
    return true;
}

interface Active {
    turn:Promise<FileTurn|undefined>;
    current():boolean;
    calls:Map<string,string>;
    root:string;
    runtime:RemoteRuntime;
    audience?:Remote;
    remoteSession?:string;
    requiresRemote:boolean;
    scope:string;
    writes:Map<string,Deliverable|undefined>;
    outputs:Map<string,Deliverable>;
    ambiguous:boolean;
    completedAt?:number;
    error?:string;
}

/** No plugin, project JSON, or copied object can manufacture this registration. */
export function spawnFileChannel(config:ChatCliConfig,current:()=>boolean,env:NodeJS.ProcessEnv) {
    delete env[FILE_CAPABILITY_ENV];
    if (!ownsFileBridge(config)) return;
    const secret=randomBytes(32);
    env[FILE_CAPABILITY_ENV]=secret.toString('hex');
    return new FileChannel(secret,current);
}

/** Physical child lifetime; the credential and the user turn have separate lifetimes. */
export class FileChannel {
    private readonly generation=randomUUID();
    private active?:Active;
    private closed=false;
    constructor(private readonly secret:Buffer,private readonly running:()=>boolean) {}
    close() {
        this.closed=true;this.secret.fill(0);
        void this.active?.turn.then(turn=>turn?.cancel());this.active=undefined;
    }
    /** Called at the same synchronous boundary as stdin, including for non-user turns. */
    begin(input:FileInput|undefined,userId:string,live:()=>boolean,dispatch?:Dispatch) {
        const prior=this.active;this.active=undefined;
        const cancel=()=>{void prior?.turn.then(turn=>turn?.cancel());};
        if (this.closed || !input || !userId || dispatch?.continuationId || (dispatch && input.text && dispatch.text!==input.text)) {cancel();return;}
        const {runtime,cwd,target,area,remote}=input;
        const generation=fileGeneration(runtime);
        const task:FileTask={area,cwd,conversationId:runtime.data.conversationId,generation,cliGeneration:this.generation,
            taskId:dispatch?.itemId ?? userId,executionId:dispatch?.executionId ?? randomUUID(),revision:dispatch?.revision ?? 1,
            queueId:dispatch?.queueId,remote};
        const current=()=>{
            try {
                return !this.closed && this.active===active && !active.completedAt && this.running() && live() && fileRoot(runtime,!!remote)===cwd
                    && runtime.data.conversationId===task.conversationId && runtime.remoteTarget()===target
                    && fileGeneration(runtime)===generation
                    && (!remote || ((!active.remoteSession || runtime.data.cliSessionId===active.remoteSession)
                        && JSON.stringify(resolveRemote?.(runtime))===JSON.stringify(remote)));
            } catch {return false;}
        };
        const scope=JSON.stringify([task.conversationId,area,cwd,target,remote]);
        const previous=prior?.scope===scope && prior.completedAt && prior.completedAt<input.sequence ? prior : undefined;
        const outputs=previous && !previous.ambiguous && previous.outputs.size===1 ? [...previous.outputs.values()] : [];
        const active:Active={turn:Promise.resolve(undefined),runtime,root:cwd,audience:input.audience,scope,
            requiresRemote:!!remote,remoteSession:remote ? runtime.data.cliSessionId : undefined,writes:new Map(),outputs:new Map(),ambiguous:false,
            calls:new Map(),current,error:input.error};
        this.active=active;
        active.turn=(async()=>{
            try {
                const pinned=await input.pinned;
                if (!pinned || !current()) return;
                const clarificationOf=await previous?.turn;
                if (!current()) return;
                return await storage().fileAssistantService()?.admit({source:'user',text:input.text,task,outputs,
                    notify:()=>notifyTranscriptChange(area==='main'?'main':runtime,'final'),
                    current:()=>current()?task:undefined,clarificationOf,pinned});
            } catch {return;} finally {cancel();}
        })();
    }
    /** A reference may only mean the preceding completed turn’s single successful Write.
     * Pin the exact UTF-8 bytes the CLI wrote. An edit, unsupported output or ambiguous set needs clarification. */
    observe(id:unknown,name:unknown,args:unknown) {
        const active=this.active;
        if (!active || (name!==FILE_TOOL && name!=='Write' && name!=='Edit') || !active.current()
            || typeof id!=='string' || !id || id.length>256) return;
        if (name!==FILE_TOOL) {
            if (active.writes.size>=16) {active.ambiguous=true;return;}
            try {
                const {file_path,content}=args as {file_path:string;content:string};
                if (name!=='Write' || typeof content!=='string' || !content || content.length>2097152 || !isAbsolute(file_path)) throw Error();
                const path=sharePath(relative(active.root,file_path).split(sep).join('/'));
                active.writes.set(id,{path,sha256:createHash('sha256').update(content,'utf8').digest('hex')});
            } catch {active.writes.set(id,undefined);}
            return;
        }
        if (!fileArguments(args) || active.calls.size>=16) return;
        try {active.calls.set(id,sharePath(args.file_path));} catch {active.calls.delete(id);}
    }
    finishCall(id:unknown,success=false) {
        const active=this.active;
        if (!active || typeof id!=='string') return;
        active.calls.delete(id);
        if (!active.writes.has(id)) return;
        const output=active.writes.get(id);active.writes.delete(id);
        if (!success || !active.current()) return;
        if (output && active.outputs.size===0) active.outputs.set(output.path,output);
        else active.ambiguous=true;
    }
    finishTurn(success:boolean) {
        const active=this.active;
        if (!active?.current()) return;
        active.calls.clear();
        if (success && !active.writes.size) active.completedAt=++gesture;
        else {this.active=undefined;void active.turn.then(turn=>turn?.cancel());}
    }
    private async check(active:Active,args:unknown,id?:string) {
        if (!active.current() || !fileArguments(args)) return;
        try {
            const path=sharePath(args.file_path);
            const turn=await active.turn;
            if (!turn || !await turn.permits(args) || !active.current()) return;
            const use=id ?? [...active.calls].find(([,value])=>value===path)?.[0];
            if (use && active.calls.get(use)===path) return {turn,use};
        } catch { /* Invalid file requests never fall through to broad approval. */ }
        return;
    }
    get rejection() {return this.active?.error;}
    async permission(event:ToolPermissionRequestEvent) {
        const active=this.active,raw=event.rawRequest;
        if (!active || event.toolName!==FILE_TOOL || !event.toolUseId || event.blockedPath || raw?.agent_id || raw?.agentId
            || raw?.unowned || raw?.parent_tool_use_id || raw?.parentToolUseId || raw?.permission_mode==='plan' || raw?.permissionMode==='plan'
            || /deny|denied|policy|managed|explicit|blocked|plan mode|organization/i.test(event.decisionReason??'')) {
            if (event.toolName===FILE_TOOL) this.finishCall(event.toolUseId);
            return false;
        }
        const allowed=await this.check(active,event.input,event.toolUseId);
        if (!allowed) active.calls.delete(event.toolUseId);
        return !!allowed && active.current();
    }
    /** Take the current turn before yielding to read a request body. Never attach an old POST to a new turn. */
    request(header:unknown) {
        const active=this.active;
        if (!active?.current() || typeof header!=='string' || !/^[a-f0-9]{64}$/.test(header)
            || !timingSafeEqual(this.secret,Buffer.from(header,'hex'))) return;
        return async (args:unknown,signal:AbortSignal):Promise<McpToolResult>=>{
            const allowed=await this.check(active,args);
            if (!allowed || signal.aborted || !active.current() || !active.calls.delete(allowed.use)) {
                return fileError(active.error ?? 'UPLOAD_INTENT_REQUIRED');
            }
            const live=()=>!signal.aborted && active.current();
            try {
                if (active.runtime.persistFileAnchor && !await active.runtime.persistFileAnchor(allowed.use,live)) return fileError('FILE_ANCHOR_UNAVAILABLE');
            } catch {return fileError('FILE_ANCHOR_UNAVAILABLE');}
            if (!live()) return fileError('CLIENT_ABORTED');
            const sid=active.runtime.data.cliSessionId;
            const audience=sid && active.audience && JSON.stringify(active.audience)===JSON.stringify(fileRemoteOwner(active.runtime)) ? active.audience : undefined;
            if (active.requiresRemote) {
                if (!audience || !sid) return fileError('FILE_REMOTE_UPGRADE_REQUIRED');
                active.remoteSession=sid;
            }
            const result=await allowed.turn.invoke(args,signal,{callHash:digest([allowed.use]),sessionHash:sid ? digest([sid]) : undefined,
                audience:audience && fileAudience(audience),audienceEpoch:audience?.epoch});
            if (!active.current() || signal.aborted) return fileError('CLIENT_ABORTED');
            // A signed address belongs only to the host result. Do not return a link on an error.
            if (result.status!=='ready' || result.access!=='public') delete result.url;
            return {isError:result.status!=='ready',content:[{type:'text',text:JSON.stringify(result)}]};
        };
    }
}

export async function filePermission(channel:FileChannel|undefined,event:ToolPermissionRequestEvent) {
    if (await channel?.permission(event)) return {behavior:'allow' as const,updatedInput:event.input,updatedPermissions:[]};
    if (channel?.rejection==='FILE_REMOTE_UPGRADE_REQUIRED') return {behavior:'deny' as const,
        message:'FILE_REMOTE_UPGRADE_REQUIRED: no file uploaded. Explain that a compatible workspace host and controller are required. Do not retry or use another uploader.'};
    return {behavior:'deny' as const,message:'FILE_PERMISSION_DENIED: an enabled built-in tool and one explicit file are required. If the file is ambiguous, ask only which file. Do not retry or use another uploader.'};
}
