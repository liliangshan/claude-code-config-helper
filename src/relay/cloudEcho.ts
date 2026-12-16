/** @file Redact normalized Anthropic response fields before local tools, CLI or history consumers. */
import { SseStreamPrefix } from './sseStreamPrefix';
import type { UpstreamRequestContext } from './router';
import { cloudField, imageSecrets, pendingCloudStart, redactCloudText, signedText, type CloudSecrets } from '../cloudStorage/redaction';

const MASK='[REDACTED]';
const MAX_WORD=64*1024, MAX_FRAME=4*1024*1024, MAX_FIELDS=64;
const failure={type:'error',error:{type:'api_error',message:'Unsafe upstream response omitted.'}};
const frame=(value:object)=>`event: ${(value as {type?:string}).type}\ndata: ${JSON.stringify(value)}\n\n`;

/** JSON is parsed before matching escaped characters. Filter keys too. Work only on
 * a detached response tree, never a streaming converter's prefix/diff state. */
function cleanTree(root:unknown, secrets:CloudSecrets, nestedArguments=true):boolean {
    let changed=false;
    const todo=[root];
    while (todo.length) {
        const node=todo.pop();
        if (!node || typeof node!=='object') continue;
        const record=node as Record<string,unknown>;
        for (const [key,value] of Object.entries(record)) {
            if (signedText(key,secrets)) {delete record[key];changed=true;continue;}
            if (cloudField(key)) {record[key]=MASK;changed=true;continue;}
            if (typeof value==='string') {
                // OpenAI stores tool inputs as an inner JSON string. Redact the
                // decoded arguments, not the JSON syntax the converter must parse.
                if (nestedArguments && key==='arguments' && signedText(value,secrets)) {
                    try {
                        const args=JSON.parse(value);
                        if (!args || typeof args!=='object') throw Error('invalid arguments');
                        cleanTree(args,secrets,false);
                        record[key]=JSON.stringify(args);
                    } catch {record[key]=MASK;}
                    changed=true;
                    continue;
                }
                const safe=redactCloudText(value,secrets);
                if (safe!==value) {record[key]=safe;changed=true;}
            } else if (value && typeof value==='object') todo.push(value);
        }
    }
    return changed;
}

/** Keep byte-for-byte responses when no filtering is necessary. */
export function cleanResponseJson(body:string,ctx:Pick<UpstreamRequestContext,'parsedBody'>):string {
    const secrets=imageSecrets(ctx.parsedBody);
    if (!secrets.length && !signedText(body) && !/x-(?:amz|oss|cos)-|q-signature|accesskey|sessiontoken/i.test(body)) return body;
    try {
        const parsed=JSON.parse(body);
        if (!parsed || typeof parsed!=='object') return JSON.stringify(failure);
        return cleanTree(parsed,secrets)?JSON.stringify(parsed):body;
    } catch {return JSON.stringify(failure);}
}

export function unsafeResponseHeader(key:string,value:string|string[]|undefined, secrets:CloudSecrets):boolean {
    return cloudField(key) || signedText(key,secrets) || (Array.isArray(value)?value:[value]).some(v=>v && signedText(v,secrets));
}

type Field='text'|'thinking'|'partial_json';
const deltaTypes={text:'text_delta',thinking:'thinking_delta',partial_json:'input_json_delta'};
interface Pending {index:number;field:Field;word:string;discard:boolean}

/** Operates on normalized Anthropic SSE, after OpenAI conversion but before any
 * workflow/file tool interceptor. Only the unresolved suffix of each live field
 * is held back. No shared/global stream state or partial credentials on abort. */
export class CloudEchoStream {
    private readonly secrets:CloudSecrets;
    private readonly pending=new Map<string,Pending>();
    // A quote in a JSON delta may be escaped across two frames. For requests with
    // signed images, hold the entire tool field, not a tokenized JSON fragment.
    private toolChars=0;
    private readonly prefix=new SseStreamPrefix();
    private buffer='';
    private stopped=false;
    constructor(ctx:UpstreamRequestContext) {
        this.secrets=imageSecrets(ctx.parsedBody);
        this.reject=()=>{
            ctx.outcome?.disableRetry();
            ctx.outcome?.fail('upstream_stream','unsafe_response');
        };
    }
    private readonly reject:()=>void;
    get failed():boolean {return this.stopped;}

    private fail():string {
        this.stopped=true;this.buffer='';this.pending.clear();this.reject();
        return frame(failure);
    }

    private part(index:number,field:Field,input:string):string {
        const key=`${index}:${field}`;
        const state=this.pending.get(key) ?? {index,field,word:'',discard:false};
        if (field==='partial_json' && this.secrets.length) {
            this.toolChars+=input.length;
            if (this.toolChars>MAX_FRAME || (!this.pending.has(key) && this.pending.size>=MAX_FIELDS)) throw Error('tool limit');
            state.word+=input;
            this.pending.set(key,state);
            return '';
        }
        // Visible text stays incremental. Only a possible credential suffix has
        // to wait for the next delimiter, block boundary or EOF.
        const pieces=input.split(/([\s"]+)/);
        let out='';
        for (let i=0;i<pieces.length;i+=2) {
            const word=pieces[i],delimiter=pieces[i+1];
            if (!state.discard) {
                if (state.word.length+word.length>MAX_WORD && (state.word || pendingCloudStart(word,this.secrets))) {
                    out+=MASK;state.word='';state.discard=true;
                } else if (delimiter || (state.word.length<32 && !pendingCloudStart(state.word+word,this.secrets))) {
                    out+=redactCloudText(state.word+word,this.secrets);
                    state.word='';
                } else state.word+=word;
            }
            if (delimiter) {out+=delimiter;state.discard=false;}
        }
        if (state.word || state.discard) this.pending.set(key,state);else this.pending.delete(key);
        if (this.pending.size>MAX_FIELDS) throw Error('field limit');
        return out;
    }

    private flush(index?:number):string {
        let out='';
        for (const [key,value] of this.pending) {
            if (index!==undefined && value.index!==index) continue;
            this.pending.delete(key);
            const {field,word}=value;
            if (!word) continue;
            let safe:string;
            if (field==='partial_json' && this.secrets.length) {
                this.toolChars-=word.length;
                // Parsing happens before the closing event is released. A malformed
                // field must never end up looking like an empty successful tool call.
                const args=JSON.parse(word);
                if (!args || typeof args!=='object' || Array.isArray(args)) throw Error('invalid tool input');
                safe=cleanTree(args,this.secrets) ? JSON.stringify(args) : word;
            } else safe=redactCloudText(word,this.secrets);
            out+=frame({type:'content_block_delta',index:value.index,
                delta:{type:deltaTypes[field],[field]:safe}});
        }
        return out;
    }

    private event(raw:string, separator:string):string {
        const lines=raw.split(/\r?\n/);
        const data=lines.filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trim()).join('\n');
        if (!data || data==='[DONE]') {
            return (data?this.flush():'')+(signedText(raw,this.secrets)?'':raw+separator);
        }
        let event;
        try {event=JSON.parse(data);}
        catch {return this.secrets.length || signedText(raw) ? this.fail() : raw+separator;}
        if (!event || typeof event!=='object') return signedText(raw,this.secrets)?this.fail():raw+separator;
        const {type,index=0}=event;
        let prefix='';
        if (type==='content_block_stop') prefix=this.flush(index);
        else if (type==='message_stop' || type==='message_delta') prefix=this.flush();
        else if (type==='error') this.pending.clear();
        const carrier=type==='content_block_start'?event.content_block:type==='content_block_delta'?event.delta:undefined;
        let changed=false;
        if (carrier && typeof carrier==='object') {
            for (const field of ['text','thinking','partial_json'] as const) {
                if (typeof carrier[field]!=='string') continue;
                if (!Number.isSafeInteger(index)) return this.fail();
                const safe=this.part(index,field,carrier[field]);
                if (safe!==carrier[field]) {carrier[field]=safe;changed=true;}
            }
        }
        changed=cleanTree(event,this.secrets) || changed;
        if (!changed && !signedText(raw,this.secrets)) return prefix+raw+separator;
        const headers=lines.filter(line=>!line.startsWith('data:') && !signedText(line,this.secrets));
        return prefix+[...headers,`data: ${JSON.stringify(event)}`].join('\n')+separator;
    }

    feed(chunk:string):string {
        if (this.stopped || !chunk) return '';
        this.buffer+=this.prefix.feed(chunk);
        let output='';
        try {
            let match:RegExpExecArray|null;
            while ((match=/\r?\n\r?\n/.exec(this.buffer))) {
                if (match.index>MAX_FRAME) return output+this.fail();
                const raw=this.buffer.slice(0,match.index);
                this.buffer=this.buffer.slice(match.index+match[0].length);
                output+=this.event(raw,match[0]);
                if (this.stopped) return output;
            }
            return this.buffer.length>MAX_FRAME ? output+this.fail() : output;
        } catch {return output+this.fail();}
    }
    end():string {
        if (this.stopped) return '';
        const raw=this.buffer;this.buffer='';
        try {
            const last=raw?this.event(raw,''):'';
            const tail=this.flush();
            return last+(last && tail?'\n\n':'')+tail;
        } catch {return this.fail();}
    }
}
