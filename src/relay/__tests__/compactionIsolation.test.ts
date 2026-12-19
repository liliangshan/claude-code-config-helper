/** @file R11: compare the real router/editor and protocol adapters against a loopback-only upstream. */
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { test } from 'node:test';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import type { AddressInfo } from 'node:net';
import type { ApiType } from '../../types';
import { tmpdir } from 'node:os';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';

const stub = installVscodeStub({ workspaceFolderFsPath: tmpdir(), values: {}, inspect: {} });
const { createRelayRouter } = require('../router') as typeof import('../router');
const { EditorRelay } = require('../../editorChat/relay') as typeof import('../../editorChat/relay');
const { AnthropicProxyAdapter } = require('../anthropicProxy') as typeof import('../anthropicProxy');
const { OpenAIChatProxyAdapter } = require('../openaiChatProxy') as typeof import('../openaiChatProxy');
const { OpenAIResponsesProxyAdapter } = require('../openaiResponsesProxy') as typeof import('../openaiResponsesProxy');
const protocols: ApiType[] = ['anthropic','openai-compatible','v1-response'];

/** Bind a synthetic endpoint on an ephemeral loopback port only. */
async function listen(server: http.Server): Promise<string> {
    await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A text-only success normally arms a missing-tool continuation under an active workflow. */
function summary(protocol: ApiType): unknown {
    if (protocol === 'anthropic') return {type:'message',role:'assistant',content:[{type:'text',text:'summary fixture'}],stop_reason:'end_turn'};
    if (protocol === 'openai-compatible') return {choices:[{index:0,message:{role:'assistant',content:'summary fixture'},finish_reason:'stop'}]};
    return {status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'summary fixture'}]}]};
}

/** Encode a complete summary in the selected protocol; missing-tool effects at stream end must also stay isolated. */
function summaryStream(protocol: ApiType): string {
    const data = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    const event = (type: string, fields = {}) => `event: ${type}\n${data({type,...fields})}`;
    if (protocol === 'anthropic') return event('message_start',{message:{id:'m',role:'assistant',content:[]}})
        + event('content_block_start',{index:0,content_block:{type:'text',text:''}})
        + event('content_block_delta',{index:0,delta:{type:'text_delta',text:'summary fixture'}})
        + event('content_block_stop',{index:0}) + event('message_delta',{delta:{stop_reason:'end_turn'}}) + event('message_stop');
    if (protocol === 'openai-compatible') return data({choices:[{index:0,delta:{content:'summary fixture'},finish_reason:'stop'}]}) + 'data: [DONE]\n\n';
    return event('response.output_text.delta',{output_index:0,content_index:0,delta:'summary fixture'}) + event('response.completed',{response:summary(protocol)});
}

for (const protocol of protocols) for (const host of ['main','editor'] as const) {
    test(`R11 ${host}/${protocol}: compare ordinary, native and dedicated compaction`, async t => {
        const bodies: Record<string,any>[] = [];
        const upstream = http.createServer(async (req,res) => {
            const parts: Buffer[] = []; for await (const chunk of req) parts.push(chunk);
            const body = JSON.parse(Buffer.concat(parts).toString()); bodies.push(body);
            res.setHeader('content-type',body.stream ? 'text/event-stream' : 'application/json');
            res.end(body.stream ? summaryStream(protocol) : JSON.stringify(summary(protocol)));
        });
        const baseUrl = await listen(upstream);
        t.after(() => { upstream.closeAllConnections(); upstream.close(); });
        const models = ['main','summary'].map(modelId => ({modelId,cacheMode:'passthrough'}));
        const manager = {getCurrentModel:()=>({providerId:'p',modelId:'main'}),getProviderModel:()=>models[0],isModelEnabled:()=>true,
            getProviderWithSecret:async()=>({id:'p',baseUrl,apiType:protocol,enabled:true,models,authMode:'none',customHeaders:[]}),
            getChatReasoningEffort:()=>'high',getChatCacheTtl:()=>'1h',getGlobalSystemPrompt:()=>'SHARED_FIXTURE',getWorkspaceSystemPrompt:()=>'',getResolvedUiLanguage:()=>'en'} as any;
        let active=true;
        const effects: string[] = [];
        const service = {hasActiveWorkflow:()=>active,hasPendingWorkflowCreation:()=>false,consumePreContinueCompactionPending:()=>false,
            markWorkflowCreationPending:()=>effects.push('creation'),markWorkflowUpdateMissing:()=>effects.push('missing')} as any;
        const scheduler = {notifyRequestStarted:()=>effects.push('start'),cancel:()=>effects.push('cancel'),schedule:()=>effects.push('schedule')} as any;
        const deps = {configManager:manager,llsTaskService:service,autoContinueScheduler:scheduler};
        const adapter = new ({anthropic:AnthropicProxyAdapter,'openai-compatible':OpenAIChatProxyAdapter,'v1-response':OpenAIResponsesProxyAdapter}[protocol])(undefined,deps);
        const root = await realpath(await mkdtemp(join(tmpdir(), 'relay-capture-')));
        stub.workspaceFolderFsPath = root;
        const workspace = require('vscode').workspace;
        workspace.isTrusted = true;
        t.after(async () => { delete workspace.isTrusted; stub.workspaceFolderFsPath = undefined; await rm(root, {recursive:true,force:true}); });
        const { captureRequestArchive } = require('../requestArchive') as typeof import('../requestArchive');
        const area = host === 'main' ? 'main' : 'parallel';
        let provisional = host === 'editor';
        const capture = () => {
            const target = captureRequestArchive(root, area, 'fixture');
            return target && { ...target, pendingCliSession: provisional };
        };
        const router = createRelayRouter({...deps,adapters:[adapter],captureArchiveTarget:capture});
        const main = http.createServer((req,res)=>{void Promise.resolve(router(req,res)).catch(()=>{res.statusCode=500;res.end();});});
        const editor = new EditorRelay(manager,service,scheduler,()=>{},capture);
        const archived = new Set<string>();
        let previous: Record<string, unknown> | undefined;
        const sessionId = 'e41ecebc-7a5d-45c1-bf28-2eb9c7bfea75';
        const image = Buffer.from('synthetic-test-image').toString('base64');
        const provisionalId = '5cef2a95-fd4a-4878-af96-7d733445cd63';
        const url = host === 'main' ? await listen(main) : (await editor.start(), editor.active=true, editor.sessionId=provisionalId, editor.url);
        t.after(()=>{main.closeAllConnections();main.close();editor.dispose();stub.inspect={};});
        for (const stream of [false,true]) for (const mode of ['ordinary','native','dedicated','compact-with-trigger','ordinary-again'] as const) {
            const compact=!mode.startsWith('ordinary'), dedicated=mode==='dedicated', afterSummary=mode==='ordinary-again';
            const configured=dedicated || afterSummary; active=mode!=='compact-with-trigger';
            stub.inspect={claudeCodeConfigHelper:{'chat.compactionMode.project.enabled':{workspaceValue:configured},'chat.compactionMode.project.model':{workspaceValue:'p/summary'}}};
            editor.configure({normalModel:'p/main',compactionModel:configured?'p/summary':'',taskFlowModel:'',reasoningEffort:'high',cacheTtl:'1h',permissionMode:'default',subagentsEnabled:false,autoCompactEnabled:false,codePreviewEnabled:false});
            const prompt = mode==='compact-with-trigger' ? '@llsccai-task <command-name>/compact</command-name>' : compact ? '/compact' : 'ordinary';
            const body={model:'p/main',max_tokens:256,stream,system:[{type:'text',text:'BASE_FIXTURE',cache_control:{type:'ephemeral'}}],
                metadata: { user_id: JSON.stringify({session_id:host === 'editor' && !provisional ? provisionalId : sessionId}) },
                ...(mode==='compact-with-trigger' ? {tools:['create_llsccai_task_workflow','update_llsccai_task_workflow'].map(name=>({name,input_schema:{type:'object',properties:{}}}))} : {}),
                messages:[{role:'user',content:[{type:'image',source:{type:'base64',media_type:'image/png',data:image}},
                    ...(afterSummary ? [{type:'text',text:'This session is being continued from a previous conversation.\nSummary:\n'
                        +'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools. Your task is to create a detailed summary of the conversation so far.'},
                        {type:'text',text:'<command-name>/compact</command-name>'}] : []),
                    {type:'text',text:prompt,cache_control:{type:'ephemeral'}}]}]};
            effects.length=0;
            const response=await fetch((host==='editor'?editor.url:url)+'/v1/messages',{method:'POST',body:JSON.stringify(body)});
            await response.arrayBuffer(); assert.equal(response.status,200,mode);
            const sent=bodies.pop(); assert.ok(sent); assert.equal(sent.model,dedicated?'summary':'main');
            // Compare disk to what our loopback provider actually received, not an intermediate CLI body.
            const chat = join(root, '.LLSOAI', 'chat');
            const days = await readdir(chat);
            assert.equal(days.length, 1);
            assert.match(days[0], /^\d{4}-\d{2}-\d{2}$/);
            const base = join(chat, days[0]);
            assert.deepEqual(await readdir(base), [sessionId]);
            const dir = join(base, sessionId);
            if (compact) {
                const fresh = (await readdir(dir)).filter(name => name.startsWith('compact-') && !archived.has(name));
                assert.equal(fresh.length, 1);
                archived.add(fresh[0]);
                assert.deepEqual(JSON.parse(await readFile(join(dir, fresh[0], 'request.json'), 'utf8')), sent);
                assert.deepEqual(JSON.parse(await readFile(join(dir, fresh[0], 'before.json'), 'utf8')), previous);
            } else previous = sent;
            assert.deepEqual(JSON.parse(await readFile(join(dir, 'latest.json'), 'utf8')), previous);
            // The first parallel request arrives before session/init. After confirmation, the
            // runtime owns the ID even if stale metadata names a different conversation.
            if (provisional) { editor.sessionId = sessionId; provisional = false; }
            const wire=JSON.stringify(sent);
            assert.ok(wire.includes(image), 'the real converted request must contain the image bytes');
            assert.equal(wire.includes('"ttl":"1h"'),true,'preserve applicable cache policy');
            assert.equal(wire.includes('SHARED_FIXTURE'),!compact,mode+' system');
            assert.equal(wire.includes('update_llsccai_task_workflow'),!compact,mode+' update tool');
            assert.equal(wire.includes('create_llsccai_task_workflow'),false,mode+' create tool');
            const effort=sent.output_config?.effort ?? sent.reasoning_effort ?? sent.reasoning?.effort;
            assert.equal(effort,compact?undefined:'high',mode+' effort');
            if (compact) assert.deepEqual(effects,[],mode+' scheduling');
            else {assert.ok(effects.includes('start'));assert.ok(effects.includes('cancel'));assert.ok(effects.includes('schedule'));}
        }
    });
}
