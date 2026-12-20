/** @file 内置 Chat WebviewPanel 宿主。 */

import * as fs from 'fs/promises';
import * as vscode from 'vscode';
import { createWebviewNonce } from '../views/webviewNonce';

import { fileResults } from '../cloudStorage/entry';
import { FilePresentation,type CopyFile } from '../fileAssistant/results';
import { postChatAd } from './topAd';
import { cancelOfficeDialog } from '../remoteWorkspace/officeDialog';
import { watchOfficeGuide } from '../remoteWorkspace/officeGuide';
import { CHAT_SECONDARY_VIEW_ID } from '../constants';
import { Logger } from '../logger';
import { attachImageView, imageScope } from '../imageTools/entry';
import { imageResultMessage, imageResultPrompt } from '../imageTools/results';
import { ImageResultReceipts } from '../imageTools/delivery';
import { sendUserMessageToCli } from '../chatRuntime/chatMessaging';
import { requestRecoveryController } from '../chatRuntime/selfHealing';
import { chatSessionState, flushPersistedChatSession, getTokenBudgetServiceRef, pushLiveChatMessage } from '../chatRuntime/chatSession';
import { hideManagedPaths, projectAttachmentFrame } from '../chatQueue/attachmentProjection';
import { MainHistoryWindow } from '../chatRuntime/mainHistoryWindow';
import { isCliUpdateInProgress } from '../setup/gate';
import { getChatViewHost, getConfigManager } from '../runtime';
import type { ImageScope, ImageTask } from '../imageTools/types';
import { getChatCliConfigService } from '../chatRuntime/cliLifecycle';
import { routes, isAnyRouteBusy, pendingAskUserRequests } from '../chatRuntime/routeState';
import type { ChatMessage, ExtensionToWebview, MainHistoryRequest, MainHistoryViewport, WebviewToExtension } from './protocol';

/** 内置 Chat WebviewPanel 的 viewType，保留给旧会话或调试兜底使用。 */
export const CHAT_WEBVIEW_VIEW_TYPE = 'claudeRouter.chatPanel';

/** 当前 Chat WebviewView 实例及其 Webview。 */
type ChatWebviewTarget = { view: vscode.WebviewView; webview: vscode.Webview };

/**
 * 管理右侧 Chat WebviewView 生命周期和扩展/Webview 消息收发。
 *
 * 会话标题显示在 VS Code 原生视图标题栏，编辑区独立聊天保留自己的页面标题；
 * 该类只负责视图创建、HTML 注入、postMessage 和 Webview 消息转发，
 * 不直接包含 CLI 协议、任务流注入或解析器业务逻辑。
 */
export class ChatViewHost implements vscode.WebviewViewProvider, vscode.Disposable {
    private readonly imageReceipts: ImageResultReceipts;
    private imageResultSending = false;
    private disposed = false;
    private imageSubscription?: vscode.Disposable;
    private releaseOfficeGuide?: () => void;
    private pendingSetupView?: vscode.WebviewView;
    private pendingSetupMessages?: vscode.Disposable;
    private pendingSetupVisibility?: vscode.Disposable;
    /** 当前已解析的 Chat Webview 宿主。 */
    private target: ChatWebviewTarget | undefined;
    private history?: MainHistoryWindow;
    private files?: FilePresentation;
    private readyView?: vscode.Webview;
    private rendererId?:string;
    /** Fence only the retiring generation. A just-restored window may page while CLI startup finishes. */
    private readonly historySwitches = new Map<MainHistoryWindow, number>();

    /** 最近一次用于初始化 Webview 的消息列表。 */
    private initialMessages: ChatMessage[] = [];

    /** 最近一次用于初始化 Webview 的 CLI 路径。 */
    private cliPath = '';

    /** Latest sidebar title and identity, retained when the view has not yet resolved. */
    private sessionTitle = { title: '', sessionId: '' };

    /** 最近一次任务流状态消息，用于 Webview 延迟创建后补发顶部 Todo 卡片状态。 */
    private lastTaskFlowStatus: Extract<ExtensionToWebview, { type: 'taskFlow/status' }> | undefined;

    /** 按消息 ID 合并的流式 patch 队列。 */
    private readonly patchQueue = new Map<string, {message: Extract<ExtensionToWebview, { type: 'message/patch' }>; owner?:ChatMessage}>();

    /** Destination captured at enqueue, so a delayed patch cannot follow a recreated Webview. */
    private patchTarget?: vscode.Webview;

    /** patch 队列刷新定时器。 */
    private patchFlushTimer: NodeJS.Timeout | undefined;

    /**
     * 微批合并的最大保留时长（毫秒）。
     *
     * 取值 50ms 大致对应 ~20Hz 的合并节奏：
     * - 用户感知不到额外延迟。
     * - 足以把同一段 CLI 解析中相邻产出的多个 segment 合并成单条 message/patch，
     *   避免流式高峰期对 webview postMessage 通道造成抖动。
     */
    private static readonly PATCH_FLUSH_WINDOW_MS = 50;

    /** Webview 消息事件发送器。 */
    private readonly messageEmitter = new vscode.EventEmitter<WebviewToExtension>();

    /** Webview 发给扩展宿主的消息事件。 */
    public readonly onDidReceiveMessage = this.messageEmitter.event;

    /**
     * 创建 Chat Webview 宿主。
     *
     * @param context VS Code 扩展上下文，用于解析扩展资源路径。
     */
    public constructor(private readonly context: vscode.ExtensionContext) { this.imageReceipts = new ImageResultReceipts(context.workspaceState); }

    /**
     * Resolve the right chat, gate incomplete setup, and deliver public guide links after the Webview reports ready.
     * @param webviewView Host-created right-side view; no CLI is started before the setup gate succeeds.
     */
    public async resolveWebviewView(webviewView: vscode.WebviewView): Promise<void> {
        this.releaseSetupPlaceholder();
        this.releaseOfficeGuide?.();
        this.releaseOfficeGuide = undefined;
        if (!await (await import('../setup/gate')).requireSetup()) {
            const nonce = createWebviewNonce();
            webviewView.webview.options = { enableScripts: true };
            webviewView.webview.html = `<html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'"></head><body><p>请先完成安装配置 / Complete setup first</p><button id="setup">打开引导 / Open setup</button><script nonce="${nonce}">const api=acquireVsCodeApi();document.getElementById('setup').onclick=()=>api.postMessage({type:'setup/open'});</script></body></html>`;
            this.pendingSetupMessages = webviewView.webview.onDidReceiveMessage(message => { if (message?.type === 'setup/open') void vscode.commands.executeCommand('claudeRouter.setup.open'); });
            this.pendingSetupVisibility = webviewView.onDidChangeVisibility?.(() => {
                if (webviewView.visible && this.pendingSetupView === webviewView) {
                    void (async () => {
                        const setup = (await import('../setup/entry')).getSetupController();
                        if (setup && !setup.completed()) await setup.show();
                    })().catch(error => Logger.warn(`打开安装引导失败：${String(error)}`));
                }
            });
            this.pendingSetupView = webviewView;
            webviewView.onDidDispose(() => { if (this.pendingSetupView === webviewView) this.releaseSetupPlaceholder(); });
            return;
        }
        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [
                vscode.Uri.joinPath(this.context.extensionUri, 'media', 'chat'),
                vscode.Uri.joinPath(this.context.extensionUri, 'media')
            ]
        };
        this.files?.dispose();this.files=undefined;
        this.history = undefined;
        this.readyView = undefined;
        const target = this.target = { view: webviewView, webview: webviewView.webview };
        this.imageSubscription?.dispose();
        this.imageSubscription = attachImageView('main', {
            scope: () => imageScope(getChatCliConfigService()?.getConfig().cwd ?? '', 'main', routes.normal.sessionId || chatSessionState.sessionId, this.sessionTitle.title || 'Chat'),
            post: message => { void this.postMessage(message); },
            readyForResult: () => !this.imageResultSending && !this.imageDeliveryBusy(),
            delivered: (scope, task) => this.imageReceipts.has(scope, task),
            complete: (scope, task) => this.appendImageResult(scope, task)
        });
        this.updateNativeTitle();
        const html = await this.buildHtml(webviewView.webview);
        if (this.target !== target) return;
        webviewView.webview.onDidReceiveMessage((message: WebviewToExtension | Record<string, unknown>) => {
            // A disposed renderer may still have a queued event. Never redirect it to a replacement.
            if (this.target !== target) return;
            if (message.type === 'topAd/load') {
                if (this.target?.view === webviewView) postChatAd(webviewView.webview);
                return;
            }
            if (message.type === 'webview/ready') {
                const renderer=typeof message.rendererId==='string' && /^[a-f0-9-]{36}$/.test(message.rendererId) ? message.rendererId : undefined;
                if (this.readyView !== target.webview || (renderer && this.rendererId!==renderer)) {
                    // A Webview object may outlive its document. Only a new renderer needs the bounded page again.
                    this.files?.dispose();this.files=undefined;
                    this.history = undefined;
                    this.rendererId=renderer;
                    this.readyView = target.webview;
                }
                this.releaseOfficeGuide?.();
                this.releaseOfficeGuide = watchOfficeGuide(update => { void this.postMessage(update); });
            }
            if (message.type === 'leftSessions/show' || message.type === 'leftSessions/list' || message.type === 'editorSession/new' || message.type === 'editorSession/list') {
                void vscode.commands.executeCommand('claudeRouter.chat.openParallelSessions'); return;
            }
            if (message.type==='fileAssistant/copy') {
                void this.files?.copy(message as CopyFile,value=>vscode.env.clipboard.writeText(value));
                return;
            }
            if (message.type === 'clipboard/write') {
                void this.writeClipboard(webviewView.webview, message as Record<string, unknown>);
                return;
            }
            // React 前端发送的消息类型可能不匹配 WebviewToExtension 协议，
            // 这里透传给上层处理，上层会忽略未知类型
            this.messageEmitter.fire(message as WebviewToExtension);
        });
        webviewView.onDidDispose(() => {
            if (this.target === target) {
                cancelOfficeDialog('main');
                void import('../chatQueue/mainHost').then(m=>m.detachMainQueueEditor()).catch(()=>{});
                this.releaseOfficeGuide?.(); this.releaseOfficeGuide = undefined;
                this.imageSubscription?.dispose(); this.imageSubscription = undefined;
                this.target = undefined;
                this.files?.dispose();this.files=undefined;
                this.history = undefined;
                this.readyView = undefined;
            }
        });
        webviewView.webview.html = html;
        // Keep the early delivery for clients that resolved before the ready subscription was installed.
        await this.postMessage({ type: 'session/init', messages: this.initialMessages, cliPath: this.cliPath });
        await this.postLastTaskFlowStatus();
    }

    /**
     * 打开或聚焦默认右侧主聊天；保留用户手动调整后的视图位置。
     *
     * @param initialMessages 初始会话消息列表。
     * @param cliPath 当前 CLI 路径，用于显示状态栏提示。
     */
    public async open(initialMessages: ChatMessage[], cliPath: string): Promise<void> {
        this.initialMessages = initialMessages;
        this.cliPath = cliPath;
        if (this.pendingSetupView) await this.resolveWebviewView(this.pendingSetupView);
        if (this.target) {
            this.target.view.show(false);
            await this.postMessage({ type: 'session/init', messages: initialMessages, cliPath });
            await this.postLastTaskFlowStatus();
            return;
        }
        await this.revealSidebarView();
        await this.postMessage({ type: 'session/init', messages: initialMessages, cliPath });
        await this.postLastTaskFlowStatus();
    }

    /** Reveal the existing main view only when hidden; do not restart CLI, reset history or steal settings focus. */
    public async ensureVisible(preserveFocus = true): Promise<void> {
        const view = this.target?.view ?? this.pendingSetupView;
        if (view) {
            if (!view.visible) view.show(preserveFocus);
            return;
        }
        await vscode.commands.executeCommand(`${CHAT_SECONDARY_VIEW_ID}.focus`, { preserveFocus });
    }

    /** Check turn-level idleness; relay gaps are not safe to inject an image-result user turn. */
    private imageDeliveryBusy(): boolean {
        return this.disposed || isCliUpdateInProgress() || isAnyRouteBusy() || pendingAskUserRequests.size > 0
            || requestRecoveryController.hasPendingRecovery()
            || !!getTokenBudgetServiceRef()?.isCompactionInFlight(routes.normal.sessionId);
    }
    /** Send an image completion through the same user-input channel as task-flow continuation, once and only when idle. */
    private async appendImageResult(scope: ImageScope, task: ImageTask): Promise<boolean> {
        if (this.imageResultSending || this.disposed) return false;
        const current = await imageScope(getChatCliConfigService()?.getConfig().cwd ?? '', 'main', routes.normal.sessionId || chatSessionState.sessionId, this.sessionTitle.title || 'Chat');
        if (current.id !== scope.id || current.cwd !== scope.cwd) return false;
        const result = imageResultMessage(task, getConfigManager()?.getResolvedUiLanguage() ?? 'en', scope.cwd);
        const existing = chatSessionState.messages.find(message => message.id === result.id);
        if (this.imageReceipts.has(scope, task)) {
            if (existing?.role === 'user') await this.postMessage({ type: 'message/append', message: existing });
            return true;
        }
        if (this.imageDeliveryBusy()) return false;
        this.imageResultSending = true;
        const targetMessages = chatSessionState.messages, targetSessionId = routes.normal.sessionId || chatSessionState.sessionId;
        const isTargetCurrent = () => !this.disposed && targetMessages === chatSessionState.messages
            && targetSessionId === (routes.normal.sessionId || chatSessionState.sessionId) && scope.cwd === getChatCliConfigService()?.getConfig().cwd
            && routes.normal.pendingTurns <= 1 && !routes.normal.busy && !routes.taskFlow.busy;
        try {
            await sendUserMessageToCli(imageResultPrompt(task, scope.cwd), { isTargetCurrent, beforeSend: async () => {
                const latest = await imageScope(getChatCliConfigService()?.getConfig().cwd ?? '', 'main', routes.normal.sessionId || chatSessionState.sessionId, this.sessionTitle.title || 'Chat');
                if (!isTargetCurrent() || latest.id !== scope.id || latest.cwd !== scope.cwd || this.imageDeliveryBusy()) throw new Error('IMAGE_RESULT_DEFERRED');
                if (!await this.imageReceipts.claim(scope, task)) throw new Error('IMAGE_RESULT_ALREADY_DELIVERED');
                const owner = await imageScope(getChatCliConfigService()?.getConfig().cwd ?? '', 'main', routes.normal.sessionId || chatSessionState.sessionId, this.sessionTitle.title || 'Chat');
                if (owner.id !== scope.id || owner.cwd !== scope.cwd || this.imageDeliveryBusy()) throw new Error('IMAGE_RESULT_DELIVERY_CHANGED');
                const index = chatSessionState.messages.findIndex(message => message.id === result.id);
                if (index < 0) {
                    pushLiveChatMessage(result);
                    await this.postMessage({ type: 'message/append', message: result });
                }
                await flushPersistedChatSession();
                if (!isTargetCurrent() || this.imageDeliveryBusy()) throw new Error('IMAGE_RESULT_DELIVERY_CHANGED');
            } });
            return true;
        } catch (error) {
            if (!this.imageReceipts.has(scope, task)) return false;
            Logger.warn(`Image result delivery was attempted; not replaying: task=${task.taskId}`);
            return true;
        } finally { this.imageResultSending = false; }
    }

    /** Return the full current title and identity for the native title-bar rename action. */
    public getSessionTitle(): { title: string; sessionId: string } { return { ...this.sessionTitle }; }

    /** Display the current conversation in the native VS Code title bar, with a stable untitled fallback. */
    private updateNativeTitle(): void {
        if (!this.target) return;
        this.target.view.title = this.sessionTitle.title.trim() || 'LLS CLAUDE CHAT';
    }

    /**
     * Write explicitly requested text using the host clipboard and acknowledge the real outcome.
     * Clipboard content is never logged; replies go to the originating Webview only.
     * @param webview Originating chat view.
     * @param message Untrusted Webview request with an opaque request identifier.
     */
    private async writeClipboard(webview: vscode.Webview, message: Record<string, unknown>): Promise<void> {
        if (typeof message.requestId !== 'string' || message.requestId.length > 100) return;
        let ok = false;
        if (typeof message.text === 'string' && message.text.length <= 10 * 1024 * 1024) {
            try { await vscode.env.clipboard.writeText(message.text); ok = true; }
            catch { /* Report failure without exposing selected text. */ }
        }
        try { await webview.postMessage({ type: 'from-extension', message: { type: 'clipboard/result', requestId: message.requestId, ok } }); }
        catch { /* A disposed originating view needs no reply. */ }
    }

    /** Capture the resolved Webview identity so a modal response cannot follow a replacement page. */
    public getRemoteOfficeTarget(): vscode.Webview | undefined { return this.target?.webview; }

    /**
     * 判断当前 Chat Webview 是否已经由 VS Code 创建并解析。
     *
     * @returns 已存在可直接 postMessage 的 Webview 时返回 true。
     */
    public hasResolvedView(): boolean {
        return !!this.target;
    }

    /** Paging is not an execution action. Pin every delivery to the renderer that requested it. */
    private createHistory(rows: ChatMessage[], webview: vscode.Webview): MainHistoryWindow {
        const target = this.target;
        const owner = getChatViewHost();
        const current = (): boolean => !this.disposed && target === this.target && this.history === history
            && (!owner || owner === getChatViewHost());
        const history: MainHistoryWindow = new MainHistoryWindow(rows, current, async message => {
            if (!current()) return false;
            this.flushPatchQueue();
            return this.deliver(webview, message);
        });
        this.history = history;
        this.files?.dispose();
        const ledger=fileResults();
        this.files=ledger && new FilePresentation(ledger,require('../remoteWorkspace/mainRuntime').mainRemoteRuntime,'main',
            id=>current() && history.owns(chatSessionState.messages) && history.displays(id),async frame=>{
                if (!current() || !history.owns(chatSessionState.messages)) return false;
                try {return await webview.postMessage({type:'from-extension',message:frame});} catch {return false;}
            });
        return history;
    }

    /** Fence pending page reads before an ordered switch starts, even if it ultimately fails. */
    public beginHistorySwitch(): () => void {
        const history = this.history;
        if (!history) return () => {};
        this.historySwitches.set(history, (this.historySwitches.get(history) ?? 0) + 1);
        history.cancelRead();
        return () => {
            const remaining = (this.historySwitches.get(history) ?? 1) - 1;
            if (remaining) this.historySwitches.set(history, remaining);
            else this.historySwitches.delete(history);
        };
    }

    public async receiveMainHistory(request: MainHistoryRequest | MainHistoryViewport): Promise<void> {
        const history = this.history;
        if (history && !this.historySwitches.has(history)) await history.receive(request);
    }

    /** Copy only identity witnesses before the live array drops its oldest objects. */
    public retainHistoryRows(rows:ChatMessage[]):void {
        if(this.history?.owns(chatSessionState.messages))this.history.retain(rows);
    }
    /** Do not delay turn settlement on an optional display read. */
    public refreshNativeHistory():void {
        if(this.history && !this.historySwitches.has(this.history))this.history.refresh();
    }

    public get mainHistoryReadOnly():boolean {return this.history?.readOnly===true;}
    public get mainHistoryGeneration(): string | undefined { return this.history?.generation; }
    public canResend(id: string, generation?: string): boolean {
        return this.history?.canResend(id, generation) === true;
    }

    /** The first CLI init can bind a formerly anonymous live array to a native file. */
    public async bindMainHistory(): Promise<void> {
        if (!this.history || this.history.matches(chatSessionState.messages)) return;
        await this.postMessage({ type: 'session/init', messages: chatSessionState.messages, cliPath: this.cliPath });
    }

    /**
     * 向当前 Webview 发送消息。
     *
     * 注意：React 前端只识别 type="from-extension" 的消息格式，
     * 因此所有消息都需要包装在 {type: "from-extension", message: original} 结构中。
     *
     * @param message 扩展宿主到 Webview 的协议消息。
     * @returns Webview 不存在时返回 false，否则返回 postMessage 结果。
     */
    public async postMessage(message: ExtensionToWebview): Promise<boolean> {
        if (message.type === 'session/init') {
            this.initialMessages = message.messages;
            this.cliPath = message.cliPath;
        }
        if (message.type === 'session/title') {
            this.sessionTitle = { title: hideManagedPaths(message.title), sessionId: message.sessionId };
            this.updateNativeTitle();
        }
        if (message.type === 'taskFlow/status') {
            this.lastTaskFlowStatus = message;
        }
        const webview = this.target?.webview;
        if (!webview) return false;
        if (message.type === 'session/init') {
            if (!message.replace && this.history?.matches(message.messages)) return true;
            this.flushPatchQueue();
            const history = this.createHistory(message.messages, webview);
            const posted = await history.initialize(message);
            if (!posted && this.history === history) this.history = undefined;
            return posted;
        }
        const history = this.history;
        let patchOwner: ChatMessage | undefined;
        if (message.type === 'messages/truncate' && history) {
            // The array was sliced before this event. Flush only patches whose original objects survived.
            this.flushPatchQueue(true);
            this.initialMessages = chatSessionState.messages;
            message = this.createHistory(this.initialMessages, webview).truncate(history, message);
        } else if (history && (message.type === 'messages/dropHead' || message.type === 'message/append' || message.type === 'message/patch')) {
            if (!history.owns(chatSessionState.messages)) return false;
            if (message.type === 'messages/dropHead') {
                // The live array was already shifted. Advance its start before checking queued patch owners.
                message = history.dropped(message.ids ?? []);
                this.flushPatchQueue();
            } else if (message.type === 'message/append') {
                this.flushPatchQueue();
                const update = history.append(message.message);
                if (!update) return true;
                message = update;
            } else {
                const observed = history.observePatch(message);
                if (!observed) return true;
                patchOwner = observed.owner;
                if (!history.includes(message.id)) {
                    const notice = history.outside(observed.contentRevision);
                    return notice ? this.deliver(webview, notice) : true;
                }
                const active = chatSessionState.activeAssistantMessageId;
                message = { ...message, generation: history.generation, contentRevision:observed.contentRevision,
                    nativeTodo:observed.nativeTodo,
                    ...(history.browsing || (active && active !== message.id) ? { historyOnly: true } : {}) };
            }
        }
        if (message.type === 'message/patch') {
            // Recreating the view does not transfer the previous renderer's incremental patches.
            if (this.patchTarget !== webview) this.patchQueue.clear();
            this.patchTarget = webview;
            this.enqueuePatchMessage(message,patchOwner);
            return true;
        }
        // Preserve the last patch before a boundary. In particular, truncation may retain some of the patched rows.
        if (message.type === 'messages/truncate' || message.type === 'message/append'
            || (message.type === 'chat/running' && !message.running)) this.flushPatchQueue();
        const posted = await this.deliver(webview, message);
        if (!posted && message.type === 'message/append') history?.undelivered(message.nextRevision);
        return posted;
    }

    private async deliver(webview: vscode.Webview, message: ExtensionToWebview): Promise<boolean> {
        try {
            // React 前端监听 message 事件并仅处理 type === "from-extension" 的消息
            // 参考实现：window.addEventListener("message", (G) => { if (G.data.type === "from-extension") ... })
            const projected=message.type.startsWith('queue/') && this.history
                ? {...message,viewGeneration:this.history.generation} : projectAttachmentFrame(message);
            const fileView=this.files?.observe(projected as Parameters<FilePresentation['observe']>[0]);
            const wrappedMessage = {type:'from-extension',message:fileView ? {...projected,fileView} : projected};
            return await webview.postMessage(wrappedMessage);
        } catch (err) {
            Logger.error('Chat Webview postMessage 失败', err);
            return false;
        }
    }

    /** Release only the setup placeholder subscriptions before chat rebinds the same right-side view. */
    private releaseSetupPlaceholder(): void {
        this.pendingSetupMessages?.dispose(); this.pendingSetupMessages = undefined;
        this.pendingSetupVisibility?.dispose(); this.pendingSetupVisibility = undefined;
        this.pendingSetupView = undefined;
    }

    /** Release the chat view, guide subscription and event resources. */
    public dispose(): void {
        this.disposed = true;
        cancelOfficeDialog('main');
        this.releaseOfficeGuide?.(); this.releaseOfficeGuide = undefined;
        this.imageSubscription?.dispose(); this.imageSubscription = undefined;
        this.releaseSetupPlaceholder();
        this.flushPatchQueue();
        if (this.patchFlushTimer) clearTimeout(this.patchFlushTimer);
        this.patchFlushTimer = undefined;
        this.target = undefined;
        this.files?.dispose();this.files=undefined;
        this.history = undefined;
        this.readyView = undefined;
        this.messageEmitter.dispose();
    }

    /** Focus the stable main-chat view ID wherever VS Code restored or the user moved it. */
    private async revealSidebarView(): Promise<void> {
        await vscode.commands.executeCommand(`${CHAT_SECONDARY_VIEW_ID}.focus`);
    }

    /**
     * 将缓存的最近一次任务流状态补发给 Webview。
     *
     * 任务流工具可能在 Chat Webview 尚未 resolve 时已经创建 workflow；此时
     * `postMessage` 会因为没有 target 而返回 false。缓存后在视图创建或重新打开时
     * 补发，可确保用户看到 “Workflow created ...” 后顶部 Todo 卡片不会丢失。
     */
    private async postLastTaskFlowStatus(): Promise<void> {
        if (!this.lastTaskFlowStatus) return;
        await this.postMessage(this.lastTaskFlowStatus);
    }

    /**
     * 把高频 message/patch 按消息 ID 合并到短周期队列中。
     *
     * 合并时按 `segment.id` 去重：工具卡片在 tool_use / input_json_delta / tool_result
     * 各阶段会被适配器就地改写并反复投递同一个对象引用，若直接 push，一次 flush 就会
     * 把同一张卡片的多份快照发给 Webview，导致卡片在同一帧内被重建多次（视觉抖动）。
     *
     * @param message 待合并的 patch 消息。
     */
    private enqueuePatchMessage(message: Extract<ExtensionToWebview, { type: 'message/patch' }>, owner?: ChatMessage): void {
        const batch = this.patchQueue.get(message.id);
        const existing = batch && batch.owner === owner && batch.message.generation === message.generation ? batch.message : undefined;
        if (existing) {
            for (const segment of message.segments) {
                const index = segment.id
                    ? existing.segments.findIndex((item) => item.id === segment.id && item.requestId === segment.requestId)
                    : -1;
                if (index >= 0) existing.segments[index] = segment;
                else existing.segments.push(segment);
            }
            existing.pending = message.pending ?? existing.pending;
            existing.contentRevision = message.contentRevision ?? existing.contentRevision;
            existing.nativeTodo = message.nativeTodo ?? existing.nativeTodo;
            existing.historyOnly = message.historyOnly;
        } else {
            this.patchQueue.set(message.id, {owner, message:{ ...message, segments: [...message.segments] }});
        }
        if (!this.patchFlushTimer) {
            this.patchFlushTimer = setTimeout(() => this.flushPatchQueue(), ChatViewHost.PATCH_FLUSH_WINDOW_MS);
        }
    }

    /**
     * 将合并后的 patch 队列发送给 Webview。
     *
     * 消息需要包装为 React 前端可识别的格式：{type: "from-extension", message: original}。
     */
    private flushPatchQueue(retainPrefix = false): void {
        if (this.patchFlushTimer) clearTimeout(this.patchFlushTimer);
        this.patchFlushTimer = undefined;
        const webview = this.patchTarget;
        this.patchTarget = undefined;
        if (!webview || this.target?.webview !== webview || this.patchQueue.size === 0) {
            this.patchQueue.clear();
            return;
        }
        const pendingMessages = Array.from(this.patchQueue.values());
        this.patchQueue.clear();
        for (const {message,owner} of pendingMessages) {
            if (message.generation) {
                const history = this.history;
                if (!history || message.generation !== history.generation || !owner ||
                    (!retainPrefix && !history.owns(chatSessionState.messages))) continue;
                const current = chatSessionState.messages.find(row => row.id === message.id);
                if (current && current !== owner) continue;
                if (!retainPrefix) {
                    const notice = history.flushPatch(message);
                    if (notice) void this.deliver(webview,notice);
                }
                if (!history.includes(message.id,retainPrefix ? chatSessionState.messages : undefined)) continue;
            }
            this.files?.observe(message);
            void webview.postMessage({ type: 'from-extension', message }).then(undefined, (err: unknown) => {
                Logger.error('Chat Webview 合并 patch 发送失败', err);
            });
        }
    }

    /**
     * Load shared chat layout, visual polish, visible-thinking disclosures and selection-safe clipboard assets.
     *
     * main.js consumes the host's from-extension envelopes directly.
     *
     * @param webview 当前 Panel 的 Webview 实例。
     * @returns 可赋给 webview.html 的完整 HTML。
     */
    private async buildHtml(webview: vscode.Webview): Promise<string> {
        const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'chat');
        const htmlUri = vscode.Uri.joinPath(mediaRoot, 'index.html');
        const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'style.css'));
        const cacheSolutionScriptUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'cacheSolution.js'));
        const clipboardUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'clipboard.js'));
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'main.js'));
        const nonce = createWebviewNonce();
        const html = await fs.readFile(htmlUri.fsPath, 'utf8');
        return html
            .replace('<body>', '<body class="sidebar-chat">')
            .replace(/{{cspSource}}/g, webview.cspSource)
            .replace(/{{nonce}}/g, nonce)
            .replace(/{{remoteOfficeStyleUri}}/g, String(webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'remoteOffice.css'))))
            .replace(/{{remoteOfficeScriptUri}}/g, String(webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'remoteOffice.js'))))
            .replace(/{{imageStyleUri}}/g, String(webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'imageGeneration.css'))))
            .replace(/{{fileResultsScriptUri}}/g, String(webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'fileResults.js'))))
            .replace(/{{imageScriptUri}}/g, String(webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'imageGeneration.js'))))
            .replace(/{{chatPolishStyleUri}}/g, String(webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'chatPolish.css'))))
            .replace(/{{thinkingScriptUri}}/g, String(webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'thinking.js'))))
            .replace(/{{permissionStyleUri}}/g, String(webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'permissionPicker.css'))))
            .replace(/{{permissionScriptUri}}/g, String(webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'permissionPicker.js'))))
            .replace(/{{styleUri}}/g, String(styleUri))
            .replace(/{{cacheSolutionScriptUri}}/g, String(cacheSolutionScriptUri))
            .replace(/{{clipboardUri}}/g, String(clipboardUri))
            .replace(/{{markdownLinksUri}}/g, String(webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'markdownLinks.js'))))
            .replace(/{{taskQueueScriptUri}}/g, String(webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'taskQueue.js'))))
            .replace(/{{taskHistoryScriptUri}}/g, String(webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'taskHistory.js'))))
            .replace(/{{scriptUri}}/g, String(scriptUri));
    }
}
