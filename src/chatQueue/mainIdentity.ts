/** @file Stable main queue ownership. Only opaque, scoped digests and queue generations go on disk. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {homedir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {OwnedFileLock} from '../sharedFiles/ownedFileLock';
import {replaceCheckpoint} from '../sharedFiles/checkpoint';
import {directoryKey,physicalDirectory} from '../sharedFiles/workspaceRoots';
import {syncQueueDirectory} from './attachments';
import {queueKey, type QueueIdentity} from './model';
import {QueueStore} from './store';

const uuid=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export function validMainSid(value:unknown):value is string { return typeof value==='string' && uuid.test(value); }
const digest=/^[a-f\d]{64}$/;
const hash=(...parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const maxBytes=4*1024*1024;
const missing=(e:unknown)=>(e as NodeJS.ErrnoException)?.code==='ENOENT';
export class MainIdentityConflict extends Error {
    constructor(){super('未能确认原队列归属，已保留原记录。请核对当前会话和工作区。');}
}
export interface MainLocation { root:string; workspaceId:string; cwd:string; configDir?:string }
export interface MainBinding {
    scope:string; owner:string; provisional:boolean; identity:QueueIdentity;
    /** A historical SID without prior evidence must never inherit a neighbouring checkpoint. */
    unverified:boolean;
}
interface Row {scope:string; owner:string; provisional:boolean; generation:string}
interface Index {version:1; rows:Row[]}
interface Evidence {
    /** Only the exact scoped pointer from workspaceState, never the visible messages. */
    pointer?:{scope:string;generation:string};
    /** Set only after checking the old persisted SID, launch root and native transcript. */
    legacyEpoch?:string;
    /** Bind a first CLI announcement to an already owned anonymous queue. */
    promote?:MainBinding;
    /** An explicit clear starts a distinct anonymous context, even without an earlier SID. */
    fresh?:boolean;
}

/** Config roots may not exist until the first CLI launch. Canonicalize the existing
 * ancestor as well, so creating a previously absent child does not change the key. */
async function configRoot(input:string):Promise<string>{
    if(!path.isAbsolute(input))throw new MainIdentityConflict();
    let dir=path.resolve(input);const suffix:string[]=[];
    for(;;){
        try{return directoryKey(path.join(await physicalDirectory(dir),...suffix));}
        catch(e){
            const up=path.dirname(dir);
            if(!missing(e)||up===dir)throw new MainIdentityConflict();
            suffix.unshift(path.basename(dir));dir=up;
        }
    }
}
export async function mainScope(location:MainLocation):Promise<string>{
    const cli=location.configDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(),'.claude');
    return hash('main',location.workspaceId,await physicalDirectory(location.cwd),await configRoot(cli));
}
function validGeneration(value:unknown):value is string {
    return typeof value==='string' && (uuid.test(value) || (value.startsWith('main:') && uuid.test(value.slice(5))));
}
async function readIndex(file:string):Promise<Index>{
    const stat=await fs.lstat(file).catch(e=>{if(!missing(e))throw e;return undefined;});
    if(!stat){
        // An index lost after publication is different from a first installation.
        const marker=await fs.lstat(file+'.created').catch(e=>{if(!missing(e))throw e;return undefined;});
        if(marker)throw new MainIdentityConflict();
        return {version:1,rows:[]};
    }
    if(!stat.isFile() || stat.nlink!==1 || stat.size>maxBytes)throw new MainIdentityConflict();
    const raw=await fs.readFile(file,'utf8');
    let index:Index;
    try{index=JSON.parse(raw);}catch{throw new MainIdentityConflict();}
    if(index?.version!==1 || !Array.isArray(index.rows) || !index.rows.length)throw new MainIdentityConflict();
    const owners=new Set<string>(),generations=new Set<string>();
    for(const r of index.rows){
        if(!r || typeof r.scope!=='string'||!digest.test(r.scope)||typeof r.owner!=='string'||!digest.test(r.owner)
            || typeof r.provisional!=='boolean'||!validGeneration(r.generation)||owners.has(r.owner)||generations.has(r.generation))throw new MainIdentityConflict();
        owners.add(r.owner);generations.add(r.generation);
    }
    return index;
}

function identity(location:MainLocation,generation:string):QueueIdentity {
    return {workspaceId:location.workspaceId,conversationId:'main',generation};
}

/** Resolve one complete binding under the index lock. Never enumerate or rename queue files.
 * A newly allocated checkpoint is empty and not dispatchable until its mapping is durable. */
export async function resolveMainBinding(location:MainLocation, sid?:string, evidence:Evidence={}):Promise<MainBinding>{
    if(sid!==undefined && !uuid.test(sid))throw new MainIdentityConflict();
    const scope=await mainScope(location);
    const dir=path.join(location.root,'chat-queues');
    await fs.mkdir(dir,{recursive:true,mode:0o700});
    if(!(await fs.lstat(dir)).isDirectory())throw new MainIdentityConflict();
    const file=path.join(dir,'main-bindings.v1.json');
    const lock=new OwnedFileLock(file+'.lock','chat');
    await lock.acquire();
    try {
        const index=await readIndex(file);
        const pointer=evidence.pointer?.scope===scope ? evidence.pointer : undefined;
        if(evidence.fresh && (sid || pointer || evidence.promote))throw new MainIdentityConflict();
        // A deliberately cleared session must not adopt an older anonymous conversation.
        const anonymous=pointer?.generation ?? (evidence.fresh ? randomUUID() : undefined);
        const provisional=anonymous && index.rows.find(r=>r.scope===scope && r.generation===anonymous && r.provisional);
        const owner=sid ? hash(scope,'session',sid.toLowerCase()) : provisional ? provisional.owner : hash(scope,'pending',anonymous ?? '');
        let row=index.rows.find(r=>r.owner===owner);
        let changed=false,unverified=false;
        const prior=evidence.promote;
        if(prior){
            if(!sid || prior.scope!==scope || !prior.provisional || prior.identity.workspaceId!==location.workspaceId)throw new MainIdentityConflict();
            const entry=index.rows.find(r=>r.generation===prior.identity.generation);
            if(!entry || entry.scope!==scope || (row && row!==entry))throw new MainIdentityConflict();
            if(!row){
                if(entry.owner!==prior.owner || !entry.provisional)throw new MainIdentityConflict();
                entry.owner=owner;entry.provisional=false;row=entry;changed=true;
            }
        }
        if(pointer && (!row || row.generation!==pointer.generation))throw new MainIdentityConflict();
        if(row && (row.scope!==scope || row.provisional!==!sid))throw new MainIdentityConflict();
        if(!row){
            let generation:string|undefined;
            if(sid && evidence.legacyEpoch && uuid.test(evidence.legacyEpoch)){
                const legacy='main:'+evidence.legacyEpoch;
                const key=queueKey(identity(location,legacy));
                const old=await fs.lstat(path.join(dir,key+'.json')).catch(e=>{if(!missing(e))throw e;return undefined;});
                if(old){
                    if(!old.isFile() || old.nlink!==1 || index.rows.some(r=>r.generation===legacy))throw new MainIdentityConflict();
                    const store=new QueueStore(location.root,key);
                    await store.acquire();
                    try{await store.read(true);}finally{await store.release();}
                    generation=legacy;
                }
            }
            if(!generation){
                generation=randomUUID();unverified=!!sid;
                const store=new QueueStore(location.root,queueKey(identity(location,generation)));
                await store.acquire();
                try{
                    const initial=await store.read();
                    if(initial.queueVersion || initial.items.length)throw new MainIdentityConflict();
                    await store.save(initial);
                }finally{await store.release();}
            }
            row={scope,owner,provisional:!sid,generation};index.rows.push(row);changed=true;
        }
        if(changed){
            const body=JSON.stringify(index);
            if(Buffer.byteLength(body)>maxBytes)throw new MainIdentityConflict();
            await replaceCheckpoint(file,body,()=>lock.check());
            await syncQueueDirectory(dir);
        }
        const stamp=file+'.created';
        const present=await fs.lstat(stamp).catch(e=>{if(!missing(e))throw e;return undefined;});
        if(!present){await replaceCheckpoint(stamp,'1',()=>lock.check());await syncQueueDirectory(dir);}
        else if(!present.isFile())throw new MainIdentityConflict();
        return {owner,scope,provisional:row.provisional,identity:identity(location,row.generation),unverified};
    } finally {await lock.release();}
}
