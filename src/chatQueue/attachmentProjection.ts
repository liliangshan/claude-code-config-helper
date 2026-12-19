/** @file One-way projection of host-owned queue attachments. Never read a path found in a transcript. */
import {createHash} from 'node:crypto';
import * as path from 'node:path';
import type {ChatMessage, ChatSegment, ExtensionToWebview} from '../chat/protocol';
import {getExtensionContext} from '../runtime';
import type {Dispatch} from './model';
import type {QueueAttachment} from './attachments';

type Binding = NonNullable<ChatMessage['attachmentBinding']>;
const digest = (data:unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const hash = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const unavailable = '附件不可用，请重新选择。已保留编辑稿。';
/** Larger submissions still dispatch normally, but must not create unbounded history evidence. */
export function canBindAttachments(files:readonly QueueAttachment[]):boolean {
    return files.length>0 && files.length<=128 && files.every(a=>!a.remoteImage && !a.remoteMarkdown && a.name.length<=255);
}
export const attachmentRowId = (grant:Pick<Dispatch,'queueId'|'executionId'|'itemId'|'revision'>) => `msg-${digest([grant.queueId,grant.executionId,grant.itemId,grant.revision])}`;

/** A selection copy already contains exactly the selected bytes. It requires
 * neither the source pathname nor its range when it is dispatched again. */
export function frozenFiles(files:readonly QueueAttachment[]):QueueAttachment[] {
    return files.map(a=>({id:a.id,name:a.name,size:a.size,sha256:a.sha256,
        ...(a.sourcePath===undefined ? {startLine:a.startLine,endLine:a.endLine,startColumn:a.startColumn,endColumn:a.endColumn} : {})}));
}
export function bindAttachments(grant:Pick<Dispatch,'queueId'|'itemId'|'revision'|'executionId'|'attachments'>,messageId:string):Binding {
    const {queueId,itemId,revision,executionId}=grant;
    return {queueId,itemId,revision,executionId,digest:digest([queueId,itemId,revision,executionId,messageId,frozenFiles(grant.attachments ?? [])])};
}
function checkedBinding(value:ChatMessage['attachmentBinding']):Binding|undefined {
    if (!value || typeof value.queueId!=='string' || typeof value.digest!=='string' || typeof value.itemId!=='string' || typeof value.executionId!=='string'
        || !hash.test(value.queueId) || !hash.test(value.digest) || !uuid.test(value.itemId) ||
        !uuid.test(value.executionId) || !Number.isSafeInteger(value.revision) || value.revision<1) return;
    const {queueId,itemId,revision,executionId,digest}=value;
    return {queueId,itemId,revision,executionId,digest};
}

/** Match only the host's private resource namespace, not arbitrary @ paths,
 * user filenames or a similarly named directory in a different workspace. */
function resourcePattern():RegExp|undefined {
    const storage=getExtensionContext()?.storageUri?.fsPath;
    if (!storage || !path.isAbsolute(storage)) return;
    const prefix=path.join(storage,'chat-queues',path.sep).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    return new RegExp(prefix+String.raw`[a-f0-9]{64}\.attachments[/\\][a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}(?:\.[a-z0-9_-]{1,32})?(?:#\d+(?:-\d+)?)?(?![\w/-])`,process.platform==='win32'?'gi':'g');
}
export function hideManagedPaths(value:string):string {
    if (!value.includes('.attachments')) return value;
    const pattern=resourcePattern();
    if(!pattern)return value;
    const plain=value.replace(pattern,'〔附件〕');
    if(process.platform!=='win32' || !plain.includes('\\\\'))return plain;
    const escaped=new RegExp(pattern.source.split('\\\\').join('\\\\\\\\'),pattern.flags);
    return plain.replace(escaped,'〔附件〕');
}

/** Only the exact synthetic first line is dispatch metadata. Never resolve
 * a path supplied by a JSONL row, including when it names an existing file. */
function oldBody(text:string):string|undefined {
    if (!text.startsWith('@') || !text.includes('.attachments')) return;
    const split=text.indexOf('\n\n'), header=split<0?text:text.slice(0,split);
    // Preserve prose that merely contains a private path. Only an entire
    // dispatch header can be removed, including quoted references with spaces.
    const redacted=hideManagedPaths(header);
    if (redacted===header || !/^@(?:〔附件〕|"〔附件〕")(?: @(?:〔附件〕|"〔附件〕"))*$/.test(redacted)) return;
    return split<0?'':text.slice(split+2);
}
function label(value:unknown):string {
    return typeof value==='string' && value.trim() && !/[\\/\x00-\x1f\x7f]/.test(value) && value!=='.' && value!=='..'
        ? value.slice(0,255) : '附件';
}

function safeFile(part:ChatSegment):ChatSegment {
    const name=label(part.kind==='image'?part.alt:part.text);
    const url=part.imageUrl;
    if (part.kind==='image' && typeof url==='string' && url.length<=5592440 &&
        /^data:image\/(?:png|jpeg|gif|webp|bmp|tiff);base64,[a-z0-9+/]+=*$/i.test(url)) {
        return {kind:'image',imageUrl:url,mediaType:url.slice(5,url.indexOf(';')),alt:name};
    }
    return {kind:'fileRef',text:name};
}

/** Preserve only the body and inert display segments. Keep an opaque binding on
 * the host cache, never on a transport row. Ordinary file links are unchanged. */
function project(row:ChatMessage, host:boolean):ChatMessage {
    if(row.role!=='user')return row;
    const source=typeof row.text==='string'?row.text:'';
    const parts=Array.isArray(row.segments)?row.segments:[];
    const body=oldBody(source);
    const binding=checkedBinding(row.attachmentBinding);
    const managed=row.privateAttachmentPrompt===true || row.attachmentBinding!==undefined || body!==undefined || hideManagedPaths(source)!==source ||
        parts.some(s=>s && [s.filePath,s.sourceText,s.text,s.alt,s.imageUrl,(s as {title?:unknown}).title,(s as {tooltip?:unknown}).tooltip]
            .some(v=>typeof v==='string' && hideManagedPaths(v)!==v));
    if(!managed)return row;
    const files=parts.filter(s=>s?.kind==='fileRef' || s?.kind==='image').map(safeFile);
    const authored=parts.find(s=>s?.kind==='markdown' && typeof s.text==='string')?.text;
    // A placeholder in a legacy segment was never input. A literal typed
    // placeholder on a new bound message, on the other hand, is user content.
    const candidate=authored!==undefined ? oldBody(authored) ?? authored
        : body ?? (binding || hideManagedPaths(source)!==source ? source : '');
    const text=candidate==='〔附件〕' && (!binding || source==='') ? '' : hideManagedPaths(candidate);
    const segments:ChatSegment[]=[{kind:'markdown',text},...files];
    return {id:row.id,role:'user',createdAt:row.createdAt,pending:!!row.pending,
        ...(row.route==='normal'||row.route==='taskFlow'?{route:row.route}:{}),
        ...(host && row.remoteCommandId?{remoteCommandId:row.remoteCommandId}:{}),
        privateAttachmentPrompt:true, text,segments,
        ...(binding ? host?{attachmentBinding:binding}:{} : {attachmentUnavailable:true})};
}
export const cacheAttachmentRow=(row:ChatMessage):ChatMessage=>project(row,true);
export const projectAttachmentRow=(row:ChatMessage):ChatMessage=>project(row,false);

/** Preserve identity when the renderer was supplied an ordinary array of rows. */
function projectRows(rows:ChatMessage[]):ChatMessage[] {
    let visible:ChatMessage[]|undefined;
    rows.forEach((row,i)=>{
        const projected=projectAttachmentRow(row);
        if(projected!==row)(visible ??= rows.slice())[i]=projected;
    });
    return visible ?? rows;
}

/** The last transport boundary also covers historical replacement and native pages. */
export function projectAttachmentFrame(message:ExtensionToWebview):ExtensionToWebview {
    switch(message.type){
        case 'session/init': case 'mainHistory/page': return {...message,messages:projectRows(message.messages)};
        case 'message/append': return {...message,message:projectAttachmentRow(message.message)};
        case 'messages/truncate': return message.replacement ? {...message,replacement:projectRows(message.replacement)} : message;
        case 'session/title': return {...message,title:hideManagedPaths(message.title)};
        default: return message;
    }
}
