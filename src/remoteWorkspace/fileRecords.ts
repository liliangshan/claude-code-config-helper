/** File delivery is separate from the assistant text and tool projections. */
import {createHash} from 'node:crypto';
import type {ChatMessage} from '../chat/protocol';
import type {FileDisplay,FileResult} from '../fileAssistant/results';
import type {CallSlot,ToolTranscriptRecord} from './toolTranscript';
import {FILE_TOOL} from '../fileAssistant/bridge';

const captions:Record<FileResult['status'],string>={ready:'File uploaded',expired:'Link expired',unavailable:'Link unavailable',
    uploaded_no_link:'Uploaded without a link',unknown:'Upload status unknown',failed:'Upload failed',verified:'Upload verified'};
export type FileMetadata=Omit<FileResult,'expiresAt'> & {expiresAt:string|null;linkRef?:string};
export type FileSlot={role:'file';record:ToolTranscriptRecord};
export type FileIndex=ReadonlyMap<string,ToolTranscriptRecord>;
export interface FileLink {id:string;url:string}
const key=(message:string,segment:string,request?:string)=>JSON.stringify([message,segment,request??'']);
const fingerprint=(url:string)=>createHash('sha256').update(url).digest('hex');

/** Only pass this index into the transcript builder, never the original display object or signed URL. */
export function indexFiles(rows:readonly FileDisplay[],secrets:string[]=[]):FileIndex {
    const out=new Map<string,ToolTranscriptRecord>();
    for (const row of rows) {
        const {id,createdAt,fileResult:f}=row;
        if (secrets.some(s=>s.length>=8 && (f.name.includes(s) || f.url?.includes(s)))) continue;
        const meta:FileMetadata={version:1,status:f.status,name:f.name,mime:f.mime,size:f.size,access:f.access,
            expiresAt:f.expiresAt ? new Date(f.expiresAt).toISOString() : null};
        if (f.status==='ready') {
            if (!f.url || f.url.length>4096 || !f.url.startsWith('https://')) continue;
            if (f.access==='signed') meta.linkRef=fingerprint(f.url);
            else if (!f.url.includes('?') && !f.url.includes('#')) meta.url=f.url;
            else continue;
        }
        out.set(key(row.messageId,row.segmentId,row.requestId),{role:'assistant',id,createdAt,truncated:false,
            text:captions[f.status]+' · '+f.name,fileResult:meta});
    }
    return out;
}

export function afterTool(files:FileIndex|undefined,message:ChatMessage,slot:CallSlot):FileSlot|undefined {
    if (!files?.size || slot.name!==FILE_TOOL) return;
    const segment=slot.calls[0];
    const record=segment?.id && files.get(key(message.id,segment.id,segment.requestId));
    return record ? {role:'file',record} : undefined;
}

/** Rejoin only the selected IDs, after both window and frame budgets. The overlay is not part of a snapshot. */
export function fileDelivery(rows:readonly FileDisplay[],snapshot:{records:readonly {id:string;fileResult?:FileMetadata}[];legacyHead?:{id:string;fileResult?:FileMetadata}}) {
    const ids:string[]=[],links:FileLink[]=[];
    const selected=snapshot.legacyHead ? [snapshot.legacyHead,...snapshot.records] : snapshot.records;
    for (const {id,fileResult:f} of selected) {
        if (!f) continue;
        ids.push(id);
        if (!f.linkRef) continue;
        const original=rows.find(row=>row.id===id)?.fileResult;
        if (!original?.url || !original.expiresAt || original.expiresAt<=Date.now() || fingerprint(original.url)!==f.linkRef) throw Error('FILE_LINK_UNAVAILABLE');
        links.push({id,url:original.url});
    }
    return {ids,links};
}
