/** @file Persistent left-side session list and independent chat presentation, without editor tab creation. */
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createWebviewNonce } from '../views/webviewNonce';
import type { ConfigManager } from '../configManager';
import { EditorConversationStore } from './store';
import { postChatAd } from '../chat/topAd';
import { LeftChatSession } from './leftSession';
import { leftSessionLabels } from './leftLabels';
import { SessionOwnerRunningError } from '../sharedFiles/lockHost';

const RESTORE_WINDOW_MS = 10_000;
const RESTORE_INTERVAL_MS = 500;

/** Keep the list and chat in one left Webview, with runtime ownership outside the page lifecycle. */
export class LeftChatView {
    public readonly session: LeftChatSession;
    private view?: vscode.WebviewView;
    private incoming?: vscode.Disposable;
    private visible = false;
    private mode: 'list' | 'chat' = 'chat';
    private chatRenderedFor?: vscode.WebviewView;
    private rendering: Promise<void> = Promise.resolve();
    private generation = 0;
    private restoreTimer?: NodeJS.Timeout;
    private restoreDeadline = 0;
    private restoreFailed = false;
    private readonly subscriptions: vscode.Disposable[] = [];

    /** Bind locale and editor-context updates only to this left presentation, never the right-chat singleton. */
    public constructor(private readonly context: vscode.ExtensionContext, private readonly manager: ConfigManager) {
        this.session = new LeftChatSession(context, manager, () => this.showConversation());
        const refreshEditor = () => {
            if (this.visible && this.mode === 'chat') void this.session.refreshEditorAttachment().catch(error => this.report(error));
        };
        for (const subscription of [
            vscode.window.onDidChangeActiveTextEditor?.(refreshEditor),
            vscode.window.onDidChangeTextEditorSelection?.(event => {
                if (event.textEditor === vscode.window.activeTextEditor) refreshEditor();
            }),
            vscode.window.onDidChangeVisibleTextEditors?.(refreshEditor)
        ]) if (subscription) this.subscriptions.push(subscription);
        this.subscriptions.push(this.session.onDidChange(() => { if (this.visible && this.mode === 'list') void this.refresh().catch(() => {}); }),
            manager.onDidChange(() => {
                if (!this.visible) return;
                if (this.mode === 'list') void this.refresh().catch(() => {});
                else void this.view?.webview.postMessage({ type: 'from-extension', message: { type: 'i18n/update', language: manager.getResolvedUiLanguage() } });
            }));
    }

    /** Mount the left chat directly, restoring its first conversation without an intermediate list page. */
    public mount(view: vscode.WebviewView): vscode.Disposable {
        // A replacement can mount before VS Code disposes the previous renderer.
        if (this.view) this.session.detach();
        this.resetRestore();
        this.view = view; this.visible = true; this.chatRenderedFor = undefined;
        const generation = ++this.generation;
        this.incoming?.dispose();
        this.incoming = view.webview.onDidReceiveMessage(message => {
            if (this.view !== view || this.generation !== generation) return;
            void this.receive(message).catch(error => this.report(error));
        });
        if (this.mode === 'chat' && !this.session.activeId) this.renderRestore(view);
        void this.refresh().catch(() => {});
        return { dispose: () => {
            if (this.view !== view || this.generation !== generation) return;
            this.resetRestore();
            this.generation++; this.visible = false; this.incoming?.dispose(); this.incoming = undefined;
            this.session.detach(); this.view = undefined;
        } };
    }

    /** Focus the first left conversation for either entry; repeated clicks preserve the running UI and CLI. */
    public async showConversation(): Promise<void> {
        if (!await (await import('../setup/gate')).requireSetup()) return;
        this.mode = 'chat';
        const provider = (await import('../runtime')).getConfigViewProvider();
        await provider?.showSessions();
        if (this.visible) await (this.restoreFailed ? this.retryRestore() : this.refresh());
    }

    /** Dispatch native title-bar actions only to the mounted left conversation. */
    public async runToolbarAction(action: 'rename' | 'restart'): Promise<void> {
        if (!this.visible || this.mode !== 'chat') return;
        await this.rendering;
        if (action === 'rename') await this.session.editTitle();
        else await this.session.receive({ type: 'cli/restart' });
    }

    /** Retain the legacy list implementation without exposing it from the parallel-session or plus actions. */
    public async showList(): Promise<void> {
        if (!await (await import('../setup/gate')).requireSetup()) return;
        this.resetRestore();
        this.mode = 'list';
        const provider = (await import('../runtime')).getConfigViewProvider();
        await provider?.showSessions();
        if (this.visible) await this.refresh();
    }

    /** Release only this page's retry, never the session lock or a running task. */
    private resetRestore(): void {
        clearTimeout(this.restoreTimer);
        this.restoreTimer = undefined;
        this.restoreDeadline = 0;
        this.restoreFailed = false;
    }

    private retryRestore(): Promise<void> {
        if (!this.restoreFailed || !this.view || this.mode !== 'chat') return this.rendering;
        this.resetRestore();
        this.renderRestore(this.view);
        return this.refresh();
    }

    /** An old extension host can still be draining its CLI during reload. Retry
     * normal admission only, and never let a retired mount write to settings. */
    private async refresh(): Promise<void> {
        const { view, generation, mode } = this;
        const current = () => this.visible && this.view === view && this.generation === generation && this.mode === mode;
        const operation = this.rendering.then(async () => {
            if (!view || !current()) return;
            if (mode === 'list') return this.renderList(view);
            if (this.chatRenderedFor === view || this.restoreTimer || this.restoreFailed) return;
            await this.session.openFirst();
            if (!current()) return;
            this.resetRestore();
            if (this.session.activeId) await this.renderChat(view);
            else this.renderRestore(view, 'unavailable');
        });
        this.rendering = operation.catch(error => {
            if (!view || !current()) return;
            if (mode !== 'chat' || this.chatRenderedFor === view) return this.report(error);
            const busy = error instanceof SessionOwnerRunningError;
            if (busy) {
                const now = Date.now();
                if (!this.restoreDeadline) this.restoreDeadline = now + RESTORE_WINDOW_MS;
                if (now < this.restoreDeadline) {
                    this.restoreTimer = setTimeout(() => {
                        if (!current()) return;
                        this.restoreTimer = undefined;
                        void this.refresh();
                    }, Math.min(RESTORE_INTERVAL_MS, this.restoreDeadline - now));
                    return;
                }
            }
            this.renderRestore(view, busy ? 'ownerBusy' : 'unavailable');
            if (!busy) this.report(error);
        });
        return this.rendering;
    }

    /** Render only validated workspace histories; titles and model identifiers are always escaped. */
    private async renderList(view: vscode.WebviewView): Promise<void> {
        const generation = this.generation;
        this.chatRenderedFor = undefined; this.session.detach();
        const labels = leftSessionLabels(this.manager.getResolvedUiLanguage());
        const entries = (await Promise.all((vscode.workspace.workspaceFolders ?? []).map(async folder =>
            (await EditorConversationStore.list(folder.uri.fsPath)).map(entry => ({ ...entry, cwd: folder.uri.fsPath, folder: folder.name || path.basename(folder.uri.fsPath) }))))).flat()
            .sort((a, b) => (b.conversation?.updatedAt ?? 0) - (a.conversation?.updatedAt ?? 0));
        if (!this.visible || this.view !== view || this.generation !== generation) return;
        const escape = escapeHtml;
        const rows = entries.map(entry => {
            const current = entry.id === this.session.activeId;
            const status = current ? labels.active : entry.error ? labels.unavailable : entry.occupied ? labels.occupied : labels.saved;
            return `<button class="session-card" data-action="open" data-id="${escape(entry.id)}" data-cwd="${escape(entry.cwd)}" ${entry.error ? 'disabled data-unavailable="true"' : ''}>
                <span class="session-card__heading"><strong>${escape(entry.conversation?.title || entry.id)}</strong><small>${escape(status)}</small></span>
                <span class="session-card__detail">${escape(entry.folder)} · ${escape(entry.conversation?.settings.normalModel || '')}</span></button>`;
        }).join('');
        view.title = labels.title;
        this.renderSessionPage(view, `<header><h1>${escape(labels.title)}</h1><div class="actions">
            <button data-action="refresh">${escape(labels.refresh)}</button><button data-action="settings">${escape(labels.settings)}</button></div></header>
            <p>${escape(labels.intro)}</p><button class="create" data-action="create">＋ ${escape(labels.create)}</button>
            <section>${rows || `<p class="empty">${escape(labels.empty)}</p>`}</section><p role="status" id="status" data-working="${escape(labels.working)}"></p>`);
    }

    /** Show a localized placeholder before asynchronous setup, disk and ownership checks. */
    private renderRestore(view: vscode.WebviewView, state: 'working' | 'ownerBusy' | 'unavailable' = 'working'): void {
        const labels = leftSessionLabels(this.manager.getResolvedUiLanguage());
        this.restoreFailed = state !== 'working';
        view.title = labels.title;
        this.renderSessionPage(view, `<p role="status" id="status">${escapeHtml(labels[state])}</p>
            ${this.restoreFailed ? `<button data-action="refresh">${escapeHtml(labels.retry)}</button>` : ''}`);
    }

    /** Both pages use the existing local session controls and a fresh script nonce. */
    private renderSessionPage(view: vscode.WebviewView, content: string): void {
        const nonce = createWebviewNonce();
        const root = vscode.Uri.joinPath(this.context.extensionUri, 'media');
        view.webview.options = { enableScripts: true, localResourceRoots: [root] };
        const style = view.webview.asWebviewUri(vscode.Uri.joinPath(root, 'leftSessions.css'));
        const script = view.webview.asWebviewUri(vscode.Uri.joinPath(root, 'leftSessions.js'));
        view.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; script-src 'nonce-${nonce}'">
            <link rel="stylesheet" href="${style}"></head><body><main>${content}</main>
            <script nonce="${nonce}" src="${script}"></script></body></html>`;
    }

    /** Present shared polished chat and visible-thinking assets with this left session's owned runtime. */
    private async renderChat(view: vscode.WebviewView): Promise<void> {
        const generation = this.generation;
        const root = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'chat');
        const nonce = createWebviewNonce();
        let html = await fs.readFile(vscode.Uri.joinPath(root, 'index.html').fsPath, 'utf8');
        const replacements: Record<string, string> = { cspSource: view.webview.cspSource, nonce };
        for (const [key, file] of Object.entries({ permissionStyleUri: 'permissionPicker.css', permissionScriptUri: 'permissionPicker.js', chatPolishStyleUri: 'chatPolish.css', thinkingScriptUri: 'thinking.js', remoteOfficeStyleUri: 'remoteOffice.css', remoteOfficeScriptUri: 'remoteOffice.js', imageStyleUri: 'imageGeneration.css', imageScriptUri: 'imageGeneration.js', fileResultsScriptUri: 'fileResults.js', styleUri: 'style.css', cacheSolutionScriptUri: 'cacheSolution.js', clipboardUri: 'clipboard.js', markdownLinksUri: 'markdownLinks.js', taskQueueScriptUri: 'taskQueue.js', taskHistoryScriptUri: 'taskHistory.js', scriptUri: 'main.js' })) {
            replacements[key] = String(view.webview.asWebviewUri(vscode.Uri.joinPath(root, file)));
        }
        html = html.replace(/{{(\w+)}}/g, (match, key: string) => replacements[key] ?? match)
            .replace('<body>', '<body class="left-chat">');
        if (!this.visible || this.view !== view || this.generation !== generation) return;
        view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')] };
        view.webview.html = html;
        this.chatRenderedFor = view;
        await this.session.attach(view);
    }

    /** Handle list actions locally; chat messages never enter the right main-chat dispatcher. */
    private async receive(message: Record<string, any>): Promise<void> {
        if (!message || typeof message.type !== 'string') return;
        if (['leftSessions/show', 'leftSessions/list', 'editorSession/new', 'editorSession/list'].includes(message.type)) { await this.showConversation(); return; }
        if (this.mode === 'chat') {
            if (message.type === 'leftSessions/refresh') { await this.retryRestore(); return; }
            if (message.type === 'topAd/load') { if (this.view) postChatAd(this.view.webview); return; }
            if (message.type === 'clipboard/write') {
                let ok = false;
                try { if (typeof message.text === 'string' && message.text.length <= 10 * 1024 * 1024) { await vscode.env.clipboard.writeText(message.text); ok = true; } } catch { /* Never log copied text. */ }
                await this.view?.webview.postMessage({ type: 'from-extension', message: { type: 'clipboard/result', requestId: message.requestId, ok } });
                return;
            }
            await this.session.receive(message); return;
        }
        if (message.type === 'leftSessions/ready' || message.type === 'leftSessions/refresh') { await this.refresh(); return; }
        if (message.type === 'leftSessions/settings') { await vscode.commands.executeCommand('claudeRouter.openConfigPanel'); return; }
        if (!['leftSessions/create', 'leftSessions/open'].includes(message.type)) return;
        const folder = vscode.window.activeTextEditor ? vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri) : undefined;
        const cwd = message.type === 'leftSessions/open' ? message.cwd : (folder ?? vscode.workspace.workspaceFolders?.[0])?.uri.fsPath;
        if (typeof cwd !== 'string' || (message.type === 'leftSessions/open' && typeof message.id !== 'string')) throw new Error('Invalid conversation selection');
        const generation = this.generation;
        await this.session.open(cwd, message.type === 'leftSessions/open' ? message.id : undefined);
        if (!this.visible || generation !== this.generation || !this.session.activeId) return;
        this.mode = 'chat'; this.chatRenderedFor = undefined; await this.refresh();
    }

    /** Keep errors visible without destroying the list, changing the main chat or losing a running task. */
    private report(error: unknown): void {
        const text = error instanceof Error ? error.message : String(error);
        if (this.mode === 'list') void this.view?.webview.postMessage({ type: 'leftSessions/error', text });
        else void vscode.window.showErrorMessage(text);
    }

    /** Dispose presentation subscriptions; the coordinator separately awaits session shutdown. */
    public dispose(): void {
        this.resetRestore();
        this.generation++; this.visible = false; this.session.detach(); this.incoming?.dispose(); this.view = undefined;
        for (const subscription of this.subscriptions) subscription.dispose();
    }
}

/** Escape all persisted or translated text before inserting it into Webview HTML or attributes. */
export function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]!));
}
