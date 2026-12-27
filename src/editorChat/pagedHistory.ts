/** @file Bounded parallel history: the atomic checkpoint owns a hot tail and immutable message bodies. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { cacheAttachmentRow } from '../chatQueue/attachmentProjection';
import type { ChatMessage } from '../chat/protocol';
import type { EditorConversation } from './store';
import { checkedChunks, planChunks, readChunks, type Body, type ChunkedBody } from './historyChunks';

const MiB = 1024 * 1024;
export const HISTORY_PAGE_BYTES = 8 * MiB;
const HOT_BYTES = 16 * MiB;
const HOT_COUNT = 160;
const MAX_HEADER = 8 * MiB;
/** 仅限制旧版单文件记录，分块后的消息不再依赖单个 64 MiB 缓冲区。 */
const MAX_MESSAGE = 64 * MiB;
/** v1 用字节偏移，v2 用单文件，v3 允许在同一清单中混用单文件和分块引用。 */
type Location = (Body | ChunkedBody) & {offset?: number};
const locations = new WeakMap<ChatMessage, Location>();
/** 只在检查点提交后记录消息已经写入的不可变块。 */
const stored = new WeakMap<ChatMessage, Location>();
const summaries = new WeakSet<ChatMessage[]>();
const sizes = new WeakMap<ChatMessage, number>();

/** One JSON message is the unit of paging. Keep at least one even if it exceeds the page target. */
export function pageEndingAt(messages:ChatMessage[], end:number, count:number):ChatMessage[] {
    let start=end, bytes=0;
    while (start>0 && end-start<count) {
        const message=messages[start-1];
        const size=locations.get(message)?.bytes ?? sizes.get(message) ?? Buffer.byteLength(JSON.stringify(message));
        if (start<end && bytes+size>HISTORY_PAGE_BYTES) break;
        bytes+=size; start--;
    }
    return messages.slice(start,end);
}

/** A disk reference is host-private. An empty segment array cannot be mistaken for a complete historical message. */
function stub(message:ChatMessage, location:Location):ChatMessage {
    const row:ChatMessage={id:message.id,role:message.role,createdAt:message.createdAt,segments:[],
        ...(message.privateAttachmentPrompt===true?{privateAttachmentPrompt:true as const}:{})};
    locations.set(row,location);
    return row;
}

/** JSON syntax errors may contain excerpts of private history. Never forward them to a picker or toast. */
function parseHistoryJson<T>(text: string): T {
    try { return JSON.parse(text) as T; }
    catch { throw new Error('Invalid history JSON; original file preserved'); }
}

/** Reject a malformed entry rather than silently dropping or truncating a user's history. */
function messageRow(value:ChatMessage):ChatMessage {
    if (!value || typeof value.id!=='string' || !value.id || !Array.isArray(value.segments) ||
        !['user','assistant','system','tool'].includes(value.role)) throw Error('Invalid history message');
    return value;
}

/** 分块记录只写 v3，旧版会拒绝打开，不能误把分块引用当作空消息保存。 */
function decode(raw:Record<string,unknown>, metadataOnly:boolean):EditorConversation {
    if (!Array.isArray(raw.messages)) throw Error('Invalid history array');
    if (raw.version===2 || raw.version===3) {
        raw.messages=raw.messages.map((item:ChatMessage & {historyBody?:Body | ChunkedBody})=>{
            const body=item?.historyBody;
            if (body===undefined) return messageRow(item);
            if (!body || typeof body.sha256!=='string' || !/^[a-f0-9]{64}$/.test(body.sha256) ||
                !Number.isSafeInteger(body.bytes) || body.bytes<=0 || messageRow(item).segments.length) {
                throw Error('Invalid history reference');
            }
            if ('chunks' in body) {
                if (raw.version!==3) throw Error('Invalid history version');
                return stub(item,checkedChunks(body));
            }
            if (body.bytes>MAX_MESSAGE) throw Error('Invalid history reference');
            return stub(item,{sha256:body.sha256,bytes:body.bytes});
        });
        raw.version=1;
    }
    if (metadataOnly) raw.messages=[];
    else raw.messages=(raw.messages as ChatMessage[]).map(row=>locations.has(row)?row:cacheAttachmentRow(messageRow(row)));
    return raw as unknown as EditorConversation;
}

/** Parse a large legacy object without ever building a file-sized string. Skip escaped strings, nested
 * arrays and nested objects when splitting the top-level messages array. Byte offsets are UTF-8 offsets. */
async function readLarge(handle:fs.FileHandle,metadataOnly:boolean):Promise<EditorConversation> {
    const buffer=Buffer.allocUnsafe(128*1024);
    let offset=0, inString=false, escaped=false, depth=0, phase:'header'|'array'|'trailer'='header';
    let header='', fragment:Buffer[]=[], length=0, start=-1, needValue=true, count=0, hot=0, first=0;
    const rows:ChatMessage[]=[];
    /** Retain only the current token across block boundaries, not the entire underlying read buffer. */
    function add(part:Buffer,limit:number):void {
        if (!part.length) return;
        length+=part.length;
        if (length>limit) throw Error('History record exceeds the safe in-memory size; original file preserved');
        fragment.push(Buffer.from(part));
    }
    /** Complete a single JSON object or header fragment without keeping slices of earlier messages. */
    function take():Buffer {
        const value=fragment.length===1 ? fragment[0] : Buffer.concat(fragment,length);
        fragment=[];length=0;return value;
    }
    for (;;) {
        const {bytesRead:n}=await handle.read(buffer,0,buffer.length,offset);
        if (!n) break;
        let from=0;
        for(let i=0;i<n;i++) {
            if(phase==='trailer') break;
            const b=buffer[i];
            if(inString) {
                if(escaped) escaped=false;
                else if(b===92) escaped=true;
                else if(b===34) inString=false;
                continue;
            }
            if(phase==='array' && depth===2) {
                if(b===32 || b===10 || b===13 || b===9) continue;
                if(b===93 && (!needValue || !count)) { phase='trailer';from=i+1;continue; }
                if(b===44 && !needValue) {needValue=true;continue;}
                if(!needValue || b!==123) throw Error('Invalid history message boundary');
                start=offset+i;from=i;
            }
            if(b===34) inString=true;
            else if(b===123 || b===91) {
                if(phase==='header' && depth===1 && b===91) {
                    add(buffer.subarray(from,i+1),MAX_HEADER);
                    const prefix=take();from=i+1;
                    if(/"messages"\s*:\s*\[$/.test(prefix.toString('utf8'))) {
                        header=prefix.toString('utf8')+']';phase='array';
                    } else add(prefix,MAX_HEADER);
                }
                depth++;
            } else if(b===125 || b===93) {
                depth--;
                if(phase==='array' && depth===2) {
                    if(b!==125 || start<0) throw Error('Invalid history record');
                    if(!metadataOnly) {
                        add(buffer.subarray(from,i+1),MAX_MESSAGE);
                        const bytes=take(), message=cacheAttachmentRow(messageRow(parseHistoryJson<ChatMessage>(bytes.toString('utf8'))));
                        sizes.set(message,bytes.length);
                        locationsForLegacy.set(message,{offset:start,bytes:bytes.length,sha256:digest(bytes)});
                        rows.push(message);hot+=bytes.length;
                        while(first<rows.length-1 && (hot>HOT_BYTES || rows.length-first>HOT_COUNT)) {
                            const old=rows[first],location=locationsForLegacy.get(old)!;
                            hot-=location.bytes;rows[first++]=stub(old,location);
                        }
                    }
                    count++;start=-1;from=i+1;needValue=false;
                }
            }
        }
        if(phase!=='array')add(buffer.subarray(from,n),MAX_HEADER);
        else if(start>=0 && !metadataOnly)add(buffer.subarray(from,n),MAX_MESSAGE);
        offset+=n;
    }
    if(phase!=='trailer')throw Error('Incomplete conversation checkpoint');
    const parsed=parseHistoryJson<EditorConversation>(header+take().toString('utf8'));
    if(parsed.version!==1 || !Array.isArray(parsed.messages) || parsed.messages.length) throw Error('Invalid legacy history');
    parsed.messages=rows;return parsed;
}

const locationsForLegacy=new WeakMap<ChatMessage,Location>();
/** 只有旧版大文件需要流式扫描；v2/v3 只预热有限的最新消息。 */
export async function readConversation(file:string, metadataOnly=false):Promise<EditorConversation> {
    const info=await fs.lstat(file);
    if(!info.isFile())throw Error('Invalid conversation metadata file');
    const handle=await fs.open(file,'r');
    try {
        const stat=await handle.stat();
        if(stat.ino!==info.ino || stat.dev!==info.dev)throw Error('Conversation changed during open');
        let value:EditorConversation;
        const prefix=Buffer.alloc(32);
        await handle.read(prefix,0,prefix.length,0);
        if(stat.size>HOT_BYTES && !/^\{"version":[23],/.test(prefix.toString())) {
            value=await readLarge(handle,metadataOnly);
        } else {
            if(stat.size>MAX_HEADER+MAX_MESSAGE+HOT_BYTES) throw Error('Oversized history manifest');
            value=decode(parseHistoryJson<Record<string,unknown>>(await handle.readFile('utf8')),metadataOnly);
        }
        if(metadataOnly) summaries.add(value.messages);
        else if (hasStoredRows(value.messages) && value.messages.every(row=>locations.get(row)?.offset===undefined)) {
            // The compact manifest stores even recent completed messages by digest. Only hydrate a bounded tail.
            let budget=HOT_BYTES;
            for(let i=value.messages.length-1; i>=0 && value.messages.length-i<=HOT_COUNT; i--){
                const row=value.messages[i], ref=locations.get(row);
                const length=ref?.bytes ?? Buffer.byteLength(JSON.stringify(row));
                if(length>budget && i<value.messages.length-1)break;
                budget-=length;
                if(!ref)continue;
                const [loaded]=await readPage(path.dirname(file),[row]);
                value.messages[i]=loaded;
                sizes.set(loaded,length);
                stored.set(loaded,ref);
            }
        }
        return value;
    } finally {await handle.close();}
}

/** Address stored bodies by their content, never a client-supplied path. */
function digest(bytes:Buffer):string {return createHash('sha256').update(bytes).digest('hex');}

/** Only an already verified digest is used as a basename, inside this conversation's private folder. */
async function bodyPath(directory:string, sha:string, create=false):Promise<string> {
    const folder=path.join(directory,'history-bodies');
    if(create)await fs.mkdir(folder,{recursive:true,mode:0o700});
    if(!(await fs.lstat(folder)).isDirectory() || !/^[a-f0-9]{64}$/.test(sha))throw Error('Invalid history storage');
    return path.join(folder,sha+'.json');
}

/** Read exactly one range. Reject replaced, shortened or damaged inputs before using them for any page. */
async function readBytes(file:string,ref:Body,offset?:number):Promise<Buffer> {
    const stat=await fs.lstat(file);
    if(!stat.isFile() || (offset===undefined ? stat.size!==ref.bytes : stat.size<offset+ref.bytes))throw Error('Invalid history file');
    const fh=await fs.open(file,'r');
    try {
        const current=await fh.stat();
        if(current.ino!==stat.ino || current.dev!==stat.dev)throw Error('History file changed');
        const bytes=Buffer.allocUnsafe(ref.bytes);
        for(let n=0;n<bytes.length;){
            const part=await fh.read(bytes,n,bytes.length-n,(offset??0)+n);
            if(!part.bytesRead)throw Error('Incomplete history body');
            n+=part.bytesRead;
        }
        if(digest(bytes)!==ref.sha256)throw Error('History body checksum mismatch');
        return bytes;
    } finally {await fh.close();}
}

/** Migration publishes immutable bodies before replacing meta.json. A concurrent page can straddle that rename. */
async function bytesFor(directory:string,ref:Location):Promise<Buffer> {
    if(ref.offset!==undefined){
        try {return await readBytes(path.join(directory,'meta.json'),ref,ref.offset);}
        catch(error){if(ref.offset!==undefined)throw error;}
    }
    return readBytes(await bodyPath(directory,ref.sha256),ref);
}

/** Mark incomplete tool cards as interrupted, never successful or failed. A completed result stays authoritative. */
export function interruptHistory(messages:ChatMessage[]):boolean {
    let changed=false;
    for(const message of messages){
        if(message.pending){message.pending=false;changed=true;}
        for(const segment of message.segments){
            const tool=segment.tool;
            if(tool && (tool.status==='running' || tool.status==='pending')){
                tool.status='interrupted';changed=true;
            }
        }
    }
    return changed;
}

/** 每块沿用只读校验，合并后还要核对消息身份；磁盘引用不能进入界面或归档。 */
async function loadBody(directory:string, row:ChatMessage, ref:Location):Promise<ChatMessage> {
    const msg=messageRow('chunks' in ref
        ? await readChunks(ref, part=>bytesFor(directory,part))
        : parseHistoryJson<ChatMessage>((await bytesFor(directory,ref)).toString('utf8')));
    if(msg.id!==row.id || msg.role!==row.role || msg.createdAt!==row.createdAt) throw Error('History message identity mismatch');
    return msg;
}

/** 只读选中页；旧进程的未完成卡片按中断展示，不影响当前进程里可回填的对象。 */
export async function readPage(directory:string,rows:ChatMessage[]):Promise<ChatMessage[]> {
    const page:ChatMessage[]=[];
    for(const row of rows){
        const ref=locations.get(row);
        if(!ref){page.push(row);continue;}
        const msg=await loadBody(directory,row,ref);
        interruptHistory([msg]);page.push(cacheAttachmentRow(msg));
    }
    return page;
}

/** The live page is already resident in most cases. Do not defer synchronous UI initialization unnecessarily. */
export function hasStoredRows(rows:ChatMessage[]):boolean {return rows.some(row=>locations.has(row));}

/** Save an immutable body with a private, exclusive temporary file. Orphans are harmless on interrupted migration. */
async function putBody(directory:string,ref:Body,bytes:Buffer):Promise<void> {
    const file=await bodyPath(directory,ref.sha256,true);
    try {await readBytes(file,ref);return;}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    const temp=path.join(path.dirname(file),randomUUID()+'.tmp');
    const handle=await fs.open(temp,'wx',0o600);
    try {
        try {await handle.writeFile(bytes);await handle.sync();} finally {await handle.close();}
        await fs.rename(temp,file);
    } finally {await fs.rm(temp,{force:true});}
}

/** 小消息保留原格式。大回复第一次保存时按片段探测上限，之后直接走分块，不拼整条 JSON。 */
function singleBody(row:ChatMessage, limit:number):string|undefined {
    // 常规小气泡只序列化一次；长轮次在触及阈值时停止探测，不生成整条字符串。
    if (row.segments.length>128) {
        let bytes=0;
        for (const segment of row.segments) {
            bytes+=Buffer.byteLength(JSON.stringify(segment));
            if (bytes>limit) return undefined;
        }
    }
    const encoded=JSON.stringify(row);
    return Buffer.byteLength(encoded)<=limit ? encoded : undefined;
}

/** 在入队时冻结消息。可变消息即使已有磁盘分块也保留原对象，允许迟到的工具结果继续回填。 */
export function planHistory(value:EditorConversation) {
    if (summaries.has(value.messages)) throw Error('Cannot save a list entry without its history');
    const source=value.messages, entries=source.slice();
    const header=JSON.stringify({...value,messages:undefined,draft:undefined});
    if(Buffer.byteLength(header)>MAX_HEADER)throw Error('Conversation metadata too large');
    const parts:string[]=[], writes:Array<{index:number;ref:Location;bytes?:Buffer;evict?:boolean}>=[];
    const blocks=new Map<string,Buffer>();
    let hot=0, inline=0, chunked=false;
    let paged=entries.length>HOT_COUNT || entries.some(row=>locations.has(row) || stored.has(row));
    for(let index=entries.length-1;index>=0;index--){
        const row=entries[index];let ref=locations.get(row);
        if(!ref){
            const message=cacheAttachmentRow(messageRow(row)), old=stored.get(row);
            const mutable=row.pending || row.segments.some(s=>s.tool?.status==='running'||s.tool?.status==='pending');
            const previous=old && 'chunks' in old ? old : undefined;
            const encoded=previous ? undefined : singleBody(message,mutable ? HISTORY_PAGE_BYTES : MAX_MESSAGE);
            if(encoded===undefined){
                const plan=planChunks(message,previous,mutable ? HOT_BYTES-inline : 0);
                ref=plan.ref;
                for(const [sha,bytes] of plan.writes)blocks.set(sha,bytes);
                if(plan.ref.tail) inline+=Buffer.byteLength(JSON.stringify(plan.ref.tail));
            }
            const length=ref?.bytes ?? Buffer.byteLength(encoded!);
            sizes.set(row,length);
            const keep=!!mutable || index===entries.length-1 || (entries.length-index<=HOT_COUNT && hot+length<=HOT_BYTES);
            if(keep)hot+=length;
            if(ref || inline+length>HOT_BYTES || !keep)paged=true;
            if(!ref && (!paged || (mutable && inline+length<=HOT_BYTES))){
                inline+=length;
                parts[index]=encoded!;continue;
            }
            if(!ref)ref={sha256:createHash('sha256').update(encoded!).digest('hex'),bytes:length};
            if(old?.sha256!==ref.sha256 || !keep) {
                const bytes=old?.sha256!==ref.sha256 && encoded!==undefined ? Buffer.from(encoded) : undefined;
                writes.push({index,ref,bytes,evict:!keep});
            }
        } else if(ref.offset!==undefined)writes.push({index,ref});
        const historyBody='chunks' in ref ? ref : {bytes:ref.bytes,sha256:ref.sha256};
        if('chunks' in ref)chunked=true;
        parts[index]=JSON.stringify({id:row.id,role:row.role,createdAt:row.createdAt,segments:[],
            ...(row.privateAttachmentPrompt===true?{privateAttachmentPrompt:true}:{}),historyBody});
    }
    const version=chunked ? 3 : paged || hot>HOT_BYTES ? 2 : 1;
    const {version: _version,...meta}=JSON.parse(header);
    const prefix=JSON.stringify({version,...meta}).slice(0,-1);
    const serialized=prefix+',"messages":['+parts.join(',')+']}';
    if(Buffer.byteLength(serialized)>MAX_HEADER+MAX_MESSAGE+HOT_BYTES)throw Error('Too much active history; previous checkpoint preserved');
    return {
        serialized,
        /** 先发布新增块和旧版范围；只有全部成功后调用方才会原子替换清单。 */
        async prepare(directory:string){
            for(const [sha256,bytes] of blocks)await putBody(directory,{sha256,bytes:bytes.length},bytes);
            for(const {ref,bytes} of writes){
                if(!bytes && ref.offset===undefined)continue;
                await putBody(directory,ref,bytes??await bytesFor(directory,ref));
                delete ref.offset;
            }
        },
        /** 仅在清单落盘后更新缓存；异步写入期间收到的补丁不能被旧快照淘汰。 */
        committed(){
            for(const {index,ref,evict} of writes){
                const row=entries[index];
                if (source[index]!==row || locations.has(row)) continue;
                stored.set(row,ref);
                if (!evict) continue;
                const current=cacheAttachmentRow(row);
                const sha='chunks' in ref ? planChunks(current,ref).ref.sha256
                    : createHash('sha256').update(JSON.stringify(current)).digest('hex');
                if (sha===ref.sha256)source[index]=stub(row,ref);
            }
        }
    };
}

/** 归档保持独立 v1 格式。分块消息逐段写出，避免再分配整条回复的 JSON 字符串。 */
async function archiveRow(handle:fs.FileHandle,directory:string,row:ChatMessage):Promise<void> {
    const ref=locations.get(row);
    if(ref && !('chunks' in ref))return handle.writeFile(await bytesFor(directory,ref));
    const message=ref ? await loadBody(directory,row,ref) : cacheAttachmentRow(row);
    if(!ref && !stored.has(row) && !message.segments.length)return handle.writeFile(JSON.stringify(message));
    await handle.writeFile(JSON.stringify({...message,segments:undefined}).slice(0,-1)+',"segments":[');
    let buffer='';
    for(const [index,segment] of message.segments.entries()) {
        buffer+=(index?',':'')+JSON.stringify(segment);
        if(buffer.length>=128*1024){await handle.writeFile(buffer);buffer='';}
    }
    await handle.writeFile(buffer+']}');
}

/** 先写私有临时文件并校验分块；损坏或缺失时不发布残缺归档。 */
export async function writeHistoryArchive(directory:string,value:EditorConversation):Promise<void> {
    const folder=path.join(directory,'archive');
    await fs.mkdir(folder,{recursive:true,mode:0o700});
    if(!(await fs.lstat(folder)).isDirectory())throw Error('Invalid history archive directory');
    const destination=path.join(folder,randomUUID()+'.json');
    const tmp=destination+'.tmp';
    const rows=value.messages.slice();
    const header=JSON.stringify({...value,draft:undefined,messages:undefined}).slice(0,-1);
    const handle=await fs.open(tmp,'wx',0o600);
    try {
        try {
            await handle.writeFile(header+',"messages":[');
            for(const [index,row] of rows.entries()){
                if(index)await handle.writeFile(',');
                await archiveRow(handle,directory,row);
            }
            await handle.writeFile(']}');
            await handle.sync();
        } finally {await handle.close();}
        await fs.rename(tmp,destination);
    } finally {await fs.rm(tmp,{force:true});}
}
