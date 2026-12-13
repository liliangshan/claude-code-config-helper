/** @file Directory-scoped, on-demand choices for the normal chat model. Never serialize provider configuration. */
import { createHmac, randomBytes } from 'node:crypto';
import type { ConfigManager } from '../configManager';
import type { CurrentModelSelection } from '../types';
import type { RemoteRuntime } from './registry';
import { isSelectableModel } from '../chatRuntime/modelSelection';
import { safeToolResult } from './toolResult';

const signingKey = randomBytes(32);
export type ModelChoice = {key:string; label:string; selected:boolean};
export type ModelList = {options:ModelChoice[]; partial:boolean};
export interface RemoteModelPicker {
    /** Public selection only, without generating choices or granting permission to switch. */
    currentLabel(redaction?:string[]): Promise<string>;
    list(): Promise<ModelList>;
    select(key:string, check:()=>void): Promise<void>;
}

/** Ignore secret-bearing labels and addresses instead of exposing a partial or misleading choice. */
function safeLabel(value:string, secrets:string[]):string {
    if (!value || value.length>256 || /[:][/][/]|[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value)) return '';
    const plain=safeToolResult(value,secrets);
    return !plain.truncated && plain.text===value ? value.trim() : '';
}

/** Bind choices to the viewer, directory generation and previous selection. IDs never come from the phone. */
export function remoteModelPicker(manager:ConfigManager, runtime:RemoteRuntime, scope:string,
    secrets:()=>Promise<string[]>, available:()=>boolean):RemoteModelPicker | undefined {
    if (!runtime.remoteChatModel || !runtime.saveRemoteChatModel) return;
    const current=runtime.remoteChatModel.bind(runtime), save=runtime.saveRemoteChatModel.bind(runtime);
    /** Build the local mapping again on each operation, including immediately before committing settings. */
    function catalog() {
        const previous=current();
        const entries=new Map<string,{selection:CurrentModelSelection; provider:string; name:string; selected:boolean}>();
        for (const provider of manager.listProviders()) {
            if (!provider.id || provider.id.includes('/') || provider.id.trim()!==provider.id) continue;
            for (const model of provider.models) {
                if (!isSelectableModel(provider,model) || !model.modelId || model.modelId.trim()!==model.modelId) continue;
                const selection={providerId:provider.id,modelId:model.modelId};
                const name=model.displayName || model.modelId;
                const key=createHmac('sha256',signingKey).update(JSON.stringify([scope,previous,selection,provider.name,name])).digest('hex');
                entries.set(key,{selection,provider:provider.name,name,selected:previous?.providerId===provider.id && previous.modelId===model.modelId});
            }
        }
        return entries;
    }
    /** Apply the same display policy to a single selection and to the on-demand list. */
    function displayLabel(providerName:string,modelName:string,hidden:string[]):string {
        const provider=safeLabel(providerName,hidden), name=safeLabel(modelName,hidden);
        return provider && name ? `${provider} · ${name}` : '';
    }
    /** Return only the selected normal-model label, never historical usage, keys or a fallback choice. */
    async function currentLabel(redaction?:string[]):Promise<string> {
        const hidden=redaction ?? await secrets();
        const selection=current();
        if (!selection) return '';
        const provider=manager.listProviders().find(p=>p.id===selection.providerId);
        const model=provider?.models.find(m=>m.modelId===selection.modelId);
        if (!provider || !model || !isSelectableModel(provider,model)) return '';
        return displayLabel(provider.name,model.displayName || model.modelId,hidden);
    }
    /** Bound the wire response by bytes, leaving room for the authenticated relay envelope. */
    async function choices():Promise<ModelList> {
        const hidden=await secrets(), entries=catalog(), options:ModelChoice[]=[];
        let bytes=0;
        for (const [key,entry] of [...entries].sort((a,b)=>Number(b[1].selected)-Number(a[1].selected))) {
            const label=displayLabel(entry.provider,entry.name,hidden);
            if (!label) continue;
            const option={key,label,selected:entry.selected};
            bytes+=Buffer.byteLength(JSON.stringify(option))+1;
            if (bytes>120*1024) break;
            options.push(option);
        }
        return {options,partial:entries.size!==options.length};
    }
    return {
        currentLabel,
        list:choices,
        /** The picker is not authorization. Recheck the exact binding, idle owner and selected entry at write time. */
        async select(key,check) {
            const visible=await choices();
            const target=catalog().get(key);
            if (!target || !visible.options.some(o=>o.key===key)) throw Error('QUEUE_CONFLICT');
            const verify=()=>{
                check();
                if (!available()) throw Error('BUSY');
                if (!catalog().has(key)) throw Error('QUEUE_CONFLICT');
            };
            verify();
            if (!target.selected) await save(target.selection,verify);
            const applied=current();
            if (applied?.providerId!==target.selection.providerId || applied.modelId!==target.selection.modelId) throw Error('QUEUE_OUTCOME_UNKNOWN');
        }
    };
}
