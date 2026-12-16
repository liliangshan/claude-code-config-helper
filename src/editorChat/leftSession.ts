/** @file Independent left-side conversation ownership; hiding or detaching its UI never stops a task. */
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { ConfigManager } from '../configManager';
import { cancelOfficeDialog } from '../remoteWorkspace/officeDialog';
import { COMMANDS } from '../constants';
import { ChatCliConfigService } from '../chat/cli/cliConfig';
import { independentChatDefaults } from './defaults';
import { leftSessionLabels } from './leftLabels';
import { EditorChatRuntime, type IndependentChatHost } from './runtime';
import { EditorConversationStore, type EditorConversation } from './store';
import type { ChatComposerAttachment } from '../chat/protocol';
import { buildEditorAttachment, isPathInside } from '../chatRuntime/chatMessaging';

import { localEditorOwner,retainEditorOwner } from './localOwners';
const LEFT_SESSION_KEY = 'claudeRouter.leftConversation.v1';

/** One independent runtime serves the left view; presentation attachment is separate from process ownership. */
export class LeftChatSession {
    private runtime?: EditorChatRuntime;
    private host?: IndependentChatHost;
    private releaseOwner?:()=>Promise<void>;
    private viewId='left:'+randomUUID();
    private operations: Promise<void> = Promise.resolve();
    private closing = false;
    private cancelEpoch = 0;
    private editorContextVersion = 0;
    private editorAttachment?: { runtime: EditorChatRuntime; attachment: ChatComposerAttachment };
    private readonly changed = new vscode.EventEmitter<void>();
    public readonly onDidChange = this.changed.event;

    /** Bind shared providers while retaining private conversation settings, identity and history. */
    public constructor(private readonly context: vscode.ExtensionContext, private readonly manager: ConfigManager,
        private readonly showList: () => Promise<void>) {}

    /** Return the active conversation identity, independent of which Webview is currently visible. */
    public get activeId(): string | undefined { return this.runtime?.data.conversationId; }

    /** Return the saved left-side selection without creating a process. */
    public saved(): { cwd: string; id: string } | undefined {
        return this.context.workspaceState.get<{ cwd: string; id: string }>(LEFT_SESSION_KEY);
    }

    /** Load the remembered identity directly; fallback enumeration is used only when it is genuinely absent. */
    public openFirst(): Promise<void> {
        const action = this.operations.then(async () => {
            if (this.closing || this.runtime) return;
            if (!await (await import('../setup/gate')).requireSetup()) return;
            if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before starting a CLI');
            const folders = vscode.workspace.workspaceFolders ?? [];
            const roots = await Promise.all(folders.map(folder => fs.realpath(folder.uri.fsPath)));
            const saved = this.saved();
            if (saved && typeof saved.cwd === 'string' && typeof saved.id === 'string') {
                let cwd: string | undefined;
                try { cwd = await fs.realpath(saved.cwd); }
                catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
                if (cwd && roots.includes(cwd)) {
                    if (await EditorConversationStore.exists(cwd, saved.id)) { await this.activate(cwd, saved.id); return; }
                }
            }
            const folder = vscode.window.activeTextEditor ? vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri) : undefined;
            const cwd = (folder ?? folders[0])?.uri.fsPath;
            if (!cwd) throw new Error('Open a workspace folder first');
            const entries = await EditorConversationStore.list(cwd);
            const first = entries.filter(entry => !entry.error && entry.conversation)
                .sort((a, b) => (a.conversation!.createdAt - b.conversation!.createdAt) || a.id.localeCompare(b.id))[0];
            if (!first && entries.some(entry => entry.error)) throw new Error('Saved conversation is unavailable; history was preserved');
            await this.activate(cwd, first?.id);
        });
        this.operations = action.catch(() => {}); return action;
    }

    /** Restore/create only the explicitly authorized directory when selected from the remote parallel tab. */
    public openRemoteDirectory(cwd: string): Promise<void> {
        const action = this.operations.then(async () => {
            cwd = await fs.realpath(cwd);
            if (this.runtime?.data.cwd === cwd) { await this.runtime.ready(false,this.viewId); return; }
            const saved = this.saved();
            const entries = await EditorConversationStore.list(cwd);
            const selected = saved?.cwd === cwd ? entries.find(entry => entry.id === saved.id && !entry.error && entry.conversation) : undefined;
            const first = selected || entries.filter(entry => !entry.error && entry.conversation).sort((a,b) => a.conversation!.createdAt - b.conversation!.createdAt)[0];
            if (!first && entries.some(entry => entry.error)) throw new Error('TARGET_UNAVAILABLE');
            await this.activate(cwd, first?.id);
        });
        this.operations = action.catch(() => {}); return action;
    }

    /** Validate workspace membership, then serialize switching so two clicks cannot start duplicate owners. */
    public open(cwd: string, id?: string): Promise<void> {
        const action = this.operations.then(() => this.activate(cwd, id));
        this.operations = action.catch(() => {}); return action;
    }

    /** Restore one selected history or create a new conversation, never replaying an interrupted prompt. */
    private async activate(cwd: string, id?: string): Promise<void> {
        if (this.closing || !await (await import('../setup/gate')).requireSetup()) return;
        if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before starting a CLI');
        cwd = await fs.realpath(cwd);
        const roots = await Promise.all((vscode.workspace.workspaceFolders ?? []).map(folder => fs.realpath(folder.uri.fsPath)));
        if (!roots.includes(cwd)) throw new Error('Conversation is outside this workspace');
        if (id && this.runtime?.data.cwd === cwd && this.runtime.data.conversationId === id) { await this.runtime.ready(false,this.viewId); return; }
        if (this.runtime?.isBusy()) throw new Error(leftSessionLabels(this.manager.getResolvedUiLanguage()).switchBusy);
        const store = new EditorConversationStore(cwd, id ?? randomUUID());
        const shared = localEditorOwner(cwd, store.id);
        if (!shared) try { await store.acquire(); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            await store.recover(); await store.acquire();
        }
        let data: EditorConversation;
        try {
            // A legacy page can still reference byte ranges in meta.json. Pin its writer before reading it.
            data = shared?.data ?? (id ? await store.load() : { version: 1, conversationId: store.id, cwd, title: 'Chat',
                createdAt: Date.now(), updatedAt: Date.now(), revision: 0, settings: independentChatDefaults(this.context, this.manager),
                messages: [], lastRunState: 'idle' });
            if (!new ChatCliConfigService(this.manager).getConfig().cliPath || !data.settings.normalModel) {
                await vscode.commands.executeCommand('claudeRouter.openConfigPanel'); throw new Error('Configure CLI and model first');
            }
            if (!shared && data.cliSessionId) {
                const { routes } = await import('../chatRuntime/routeState');
                if (Object.values(routes).some(route => route.sessionId === data.cliSessionId && route.process?.isRunning())) throw new Error('CLI history is already active in the main chat');
                await EditorConversationStore.assertSessionAvailable(cwd, data.conversationId, data.cliSessionId);
            }
            if (this.closing) { await store.release(); return; }
            if (this.runtime?.isBusy()) throw new Error(leftSessionLabels(this.manager.getResolvedUiLanguage()).switchBusy);
            if (!id) await store.save(data);
            await (this.releaseOwner?this.releaseOwner():this.runtime?.close()); this.runtime = undefined;this.releaseOwner=undefined;
        } catch (error) { await store.release(); throw error; }
        const owner = this;
        const presentation: IndependentChatHost = {
            get title() { return data.title; },
            set title(value: string) { if (owner.host) owner.host.title = value; owner.changed.fire(); },
            webview: { postMessage: message => owner.host?.webview.postMessage(message) ?? Promise.resolve(false) }
        };
        this.viewId='left:'+randomUUID();
        this.runtime = shared ?? new EditorChatRuntime(data, store, presentation, this.manager, this.showList, this.showList);
        this.releaseOwner=retainEditorOwner(this.runtime,this.viewId,presentation);
        await this.context.workspaceState.update(LEFT_SESSION_KEY, { cwd, id: data.conversationId });
        this.changed.fire();
        // Start in the background so the caller can mount history immediately; no prompts are replayed.
        const runtime = this.runtime;
        void runtime.start().catch(error => {
            if (!this.closing && this.runtime === runtime) void vscode.window.showErrorMessage(`Chat initialization failed: ${String(error)}`);
        });
    }

    /** Attach this page without restarting the owner, then restore only its editor-context preview. */
    public async attach(host: IndependentChatHost): Promise<void> {
        this.host = host;
        if (this.runtime) { host.title = this.runtime.data.title; await this.runtime.ready(false,this.viewId); }
        await this.refreshEditorAttachment();
    }

    /** Refresh this left owner's file/selection preview without changing manual attachments, drafts or either CLI. */
    public async refreshEditorAttachment(): Promise<void> {
        const version = ++this.editorContextVersion;
        const host = this.host, runtime = this.runtime;
        if (this.closing || !host || !runtime) return;
        const current = () => !this.closing && this.host === host && this.runtime === runtime && version === this.editorContextVersion;
        const publish = async (attachment?: ChatComposerAttachment): Promise<void> => {
            if (!current()) return;
            this.editorAttachment = attachment ? { runtime, attachment } : undefined;
            await host.webview.postMessage({ type: 'from-extension', message: { type: 'composer/defaultAttachment', attachment } });
        };
        if (!vscode.workspace.isTrusted) { await publish(); return; }
        let candidates = [vscode.window.activeTextEditor].filter((editor): editor is vscode.TextEditor => !!editor);
        const visible = vscode.window.visibleTextEditors ?? [];
        if (!candidates.length || candidates[0].document.uri.scheme !== 'file') {
            const cached = this.editorAttachment;
            const previous = cached?.runtime === runtime ? visible.find(value => value.document.uri.scheme === 'file'
                && value.document.uri.fsPath === cached.attachment.path) : undefined;
            // Focus may already be inside the Webview. Check visible candidates against the owner's real root below.
            candidates = previous ? [previous] : visible.filter(value => value.document.uri.scheme === 'file');
        }
        if (!candidates.length) { await publish(); return; }
        // Capture selection before async filesystem checks; a newer event invalidates this whole projection.
        const attachments = candidates.filter(editor => editor.document.uri.scheme === 'file').map(buildEditorAttachment);
        try {
            const root = await fs.realpath(runtime.data.cwd);
            for (const attachment of attachments) {
                if (!current()) return;
                const file = await fs.realpath(attachment.path).catch(() => undefined);
                if (file && isPathInside(file, root)) { await publish(attachment); return; }
            }
        } catch { /* A missing/moved owner root clears only its own transient preview. */ }
        await publish();
    }

    /** Open the shared title dialog for this left conversation, without targeting the right main session. */
    public async editTitle(): Promise<void> {
        const data = this.runtime?.data;
        if (data) await this.host?.webview.postMessage({ type: 'from-extension', message: {
            type: 'session/edit-title', title: data.title, sessionId: data.conversationId
        } });
    }

    /** Detach this page and its guide updates without stopping its independent CLI. */
    public detach(): void {
        this.editorContextVersion++;
        if (this.runtime) {
            cancelOfficeDialog(this.runtime.panelInstanceId);
            this.runtime.detachOfficeGuide?.();
            void this.runtime.detachQueueEditor?.(this.viewId).catch(()=>{});
        }
        this.host = undefined;
    }

    /** Keep drafts and cancellation out of the queue; serialize identity-changing operations against the owning runtime. */
    public receive(message: Record<string, any>): Promise<void> {
        if (message.type === 'user/cancel') { this.cancelEpoch++; return this.runtime?.receive(message,this.viewId) ?? Promise.resolve(); }
        if(message.type?.startsWith('queue/'))return this.runtime?.receive(message,this.viewId)??Promise.resolve();
        if (message.type === 'editorSession/draft') return this.runtime?.receive(message,this.viewId) ?? Promise.resolve();
        if (message.type === 'webview/ready') {
            const runtime = this.runtime;
            return (runtime?.receive(message,this.viewId) ?? Promise.resolve()).then(async () => { if (this.runtime === runtime) await this.refreshEditorAttachment(); });
        }
        if (message.type === 'editorHistory/older' || message.type === 'editorHistory/latest') return this.runtime?.receive(message,this.viewId) ?? Promise.resolve();
        if (message.type?.startsWith('remoteOffice/')) return this.runtime?.receive(message,this.viewId) ?? Promise.resolve();
        if (message.type?.startsWith('imageGeneration/')) return this.runtime?.receive(message,this.viewId) ?? Promise.resolve();
        if (message.type === 'help/open') return Promise.resolve(vscode.commands.executeCommand(COMMANDS.openHelp)).then(() => {});
        const runtime = this.runtime, cancelEpoch = this.cancelEpoch;
        const action = this.operations.then(async () => {
            if (this.runtime !== runtime || (message.type === 'user/send' && cancelEpoch !== this.cancelEpoch)) return;
            await runtime?.receive(message,this.viewId);
            if (this.runtime === runtime && message.type === 'webview/ready') await this.refreshEditorAttachment();
        });
        this.operations = action.catch(() => {}); return action;
    }

    /** Pause the left runtime during an explicitly confirmed shared CLI update. */
    public async prepareCliUpdate(): Promise<{ resume: (path: string) => Promise<string[]>; errors: string[] }> {
        await this.operations;
        const runtime = this.runtime;
        try {
            const stopped = runtime ? await runtime.prepareCliUpdate() : false;
            return { errors: [], resume: async cliPath => {
                if (!runtime || !stopped) return [];
                try { await runtime.applyCliUpdate(cliPath); return []; }
                catch (error) { return [`${runtime.data.title}: ${String(error)}`]; }
            } };
        } catch (error) { return { errors: [String(error)], resume: async () => [] }; }
    }

    /** Flush and release ownership only on explicit shutdown, never when the sidebar is hidden. */
    public async shutdown(): Promise<void> {
        this.closing = true; this.detach(); await this.operations;
        await (this.releaseOwner?this.releaseOwner():this.runtime?.close()); this.runtime = undefined;this.releaseOwner=undefined; this.changed.dispose();
    }
}
