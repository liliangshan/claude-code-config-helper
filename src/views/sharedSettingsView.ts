/** @file LLS CCAI 共享提示词与任务流设置的 WebviewPanel。 */

import * as vscode from 'vscode';

import { createWebviewNonce } from './webviewNonce';
import { ConfigManager } from '../configManager';
import { COMMANDS } from '../constants';
import type { ResolvedAppLanguage, SharedOpenApiCopilotSettings } from '../types';

/** 共享设置面板打开模式。 */
type SharedSettingsMode = 'global' | 'workspace';

/** Webview 前端发送给共享设置面板的消息。 */
type SharedSettingsMessage =
    | { type: 'ready' }
    | { type: 'switchGlobal' }
    | { type: 'switchWorkspace' }
    | { type: 'saveGlobal' | 'saveWorkspace'; requestId: number; payload: { systemPrompt: string } }
    | { type: 'testSimulateEnter'; requestId: number };

/** 共享设置面板的 Webview viewType。 */
const SHARED_SETTINGS_VIEW_TYPE = 'claudeRouter.sharedOpenApiCopilotSettings';

/** 共享设置面板标题。 */
const SHARED_SETTINGS_TITLE = 'LLS CCAI Setting';

/** 共享设置面板运行时文案集合。 */
interface SharedSettingsTexts {
    /** 页面标题。 */
    title: string;
    /** 页面说明。 */
    description: string;
    /** 全局设置标签页。 */
    globalTab: string;
    /** 工作区设置标签页。 */
    workspaceTab: string;
    /** 全局系统提示词标签。 */
    globalSystemPromptLabel: string;
    /** 全局设置说明。 */
    globalHint: string;
    /** 保存全局设置按钮。 */
    saveGlobal: string;
    /** 工作区系统提示词标签。 */
    workspaceSystemPromptLabel: string;
    /** 工作区设置说明。 */
    workspaceHint: string;
    /** 保存工作区设置按钮。 */
    saveWorkspace: string;
    /** 全局保存成功提示。 */
    globalSaved: string;
    /** 工作区保存成功提示。 */
    workspaceSaved: string;
    /** Localized recovery messages; never echo prompt text or exception details. */
    workspaceUnavailable: string;
    testFailed: string;
    newerDraft: string;
    /** 保存失败前缀。 */
    saveFailedPrefix: string;
    /** 模拟回车测试按钮。 */
    testEnterButton: string;
    /** 模拟回车测试说明。 */
    testEnterHint: string;
}

/** Complete panel copy for the supported UI languages; English is the fallback for an unknown locale. */
const SHARED_SETTINGS_TEXTS: Record<ResolvedAppLanguage, SharedSettingsTexts> = {
    en: {
        title: SHARED_SETTINGS_TITLE,
        description: 'Configure the global and workspace system prompts.',
        globalTab: 'Global Settings',
        workspaceTab: 'Workspace Settings',
        globalSystemPromptLabel: 'Global System Prompt (openapicopilot.systemPrompt / Global)',
        globalHint: 'The main model creates the task workflow. A dedicated model for later workflow steps is optional.',
        saveGlobal: 'Save Global Settings',
        workspaceSystemPromptLabel: 'Workspace System Prompt (openapicopilot.systemPrompt / Workspace)',
        workspaceHint: 'After saving, this writes openapicopilot.systemPrompt into the current workspace settings.json. Leave it empty if you only want to use the global value.',
        saveWorkspace: 'Save Workspace Settings',
        globalSaved: 'LLS CCAI global shared settings saved',
        workspaceSaved: 'LLS CCAI workspace shared settings saved',
        workspaceUnavailable: 'Open this panel in the intended workspace to save a workspace prompt. Nothing will be written globally.',
        testFailed: 'Could not prepare the test input. Check the target window and try again.',
        newerDraft: 'The submitted text was saved. Your newer edits are not saved yet.',
        saveFailedPrefix: 'Could not save the prompt. Your draft is still here; check settings permissions and retry.',
        testEnterButton: 'Test external input',
        testEnterHint: 'Focuses Claude Code and copies a short test string. Paste it into the intended chat yourself; nothing is sent automatically.'
    },
    'zh-cn': {
        title: SHARED_SETTINGS_TITLE,
        description: '配置全局和当前工作区的系统提示词。',
        globalTab: '全局设置',
        workspaceTab: '工作区设置',
        globalSystemPromptLabel: '全局系统提示词（openapicopilot.systemPrompt / Global）',
        globalHint: '主模型可以创建任务流。后续步骤可选用专用任务流模型，不配置也能继续。',
        saveGlobal: '保存全局设置',
        workspaceSystemPromptLabel: '工作区系统提示词（openapicopilot.systemPrompt / Workspace）',
        workspaceHint: '保存后会写入当前工作区 settings.json 的 openapicopilot.systemPrompt。如果只设置全局值，工作区留空即可。',
        saveWorkspace: '保存工作区设置',
        globalSaved: 'LLS CCAI 全局共享设置已保存',
        workspaceSaved: 'LLS CCAI 工作区共享设置已保存',
        workspaceUnavailable: '请在目标工作区重新打开此面板，再保存工作区提示词。不会写入全局设置。',
        testFailed: '测试输入准备失败。请检查目标窗口后重试。',
        newerDraft: '已保存提交时的内容。之后的修改尚未保存。',
        saveFailedPrefix: '提示词保存失败。草稿已保留，请检查设置写入权限后重试。',
        testEnterButton: '测试外部输入',
        testEnterHint: '聚焦 Claude Code 并复制一段测试文字。请在目标聊天框手动粘贴，不会自动发送。'
    },
    'zh-tw': {
        title: SHARED_SETTINGS_TITLE, description: '設定全域與工作區的系統提示詞。',
        globalTab: '全域設定', workspaceTab: '工作區設定',
        globalSystemPromptLabel: '全域系統提示詞（openapicopilot.systemPrompt / Global）',
        globalHint: '主模型可建立任務流程。後續步驟可選用專用模型，不設定也能繼續。',
        saveGlobal: '儲存全域設定', workspaceSystemPromptLabel: '工作區系統提示詞（openapicopilot.systemPrompt / Workspace）',
        workspaceHint: '儲存後會將 openapicopilot.systemPrompt 寫入目前工作區的 settings.json。若只想使用全域值，請留空。',
        saveWorkspace: '儲存工作區設定', globalSaved: '已儲存全域設定', workspaceSaved: '已儲存工作區設定',
        workspaceUnavailable: '請在目標工作區開啟面板再儲存。不會寫入全域設定。', testFailed: '無法準備測試輸入。請檢查目標視窗後重試。',
        newerDraft: '已儲存送出時的內容。之後的修改尚未儲存。', saveFailedPrefix: '儲存失敗；草稿已保留。請檢查寫入權限後重試。',
        testEnterButton: '測試外部輸入', testEnterHint: '將焦點移至 Claude Code 並複製測試文字。請在目標聊天中手動貼上，不會自動傳送。'
    },
    ja: {
        title: SHARED_SETTINGS_TITLE, description: 'グローバルとワークスペースのシステムプロンプトを設定します。',
        globalTab: 'グローバル設定', workspaceTab: 'ワークスペース設定',
        globalSystemPromptLabel: 'グローバルのシステムプロンプト（openapicopilot.systemPrompt / Global）',
        globalHint: 'メインモデルがタスクフローを作成します。後続ステップの専用モデルは任意です。',
        saveGlobal: 'グローバル設定を保存', workspaceSystemPromptLabel: 'ワークスペースのシステムプロンプト（openapicopilot.systemPrompt / Workspace）',
        workspaceHint: 'このワークスペースの settings.json に openapicopilot.systemPrompt を保存します。グローバル値のみを使う場合は空欄にしてください。',
        saveWorkspace: 'ワークスペース設定を保存', globalSaved: 'グローバル設定を保存しました', workspaceSaved: 'ワークスペース設定を保存しました',
        workspaceUnavailable: '対象のワークスペースでこのパネルを開いて保存してください。グローバル設定には書き込みません。', testFailed: 'テスト入力を準備できませんでした。対象のウィンドウを確認して再試行してください。',
        newerDraft: '送信時の内容を保存しました。その後の変更は未保存です。', saveFailedPrefix: '保存できませんでした。下書きは残っています。書き込み権限を確認して再試行してください。',
        testEnterButton: '外部入力をテスト', testEnterHint: 'Claude Code にフォーカスし、テスト文字列をコピーします。対象チャットに手動で貼り付けてください。自動送信はしません。'
    },
    ko: {
        title: SHARED_SETTINGS_TITLE, description: '전역 및 작업 공간 시스템 프롬프트를 설정합니다.',
        globalTab: '전역 설정', workspaceTab: '작업 공간 설정',
        globalSystemPromptLabel: '전역 시스템 프롬프트 (openapicopilot.systemPrompt / Global)', globalHint: '기본 모델이 작업 흐름을 만듭니다. 이후 단계에 사용할 전용 모델은 선택 사항입니다.',
        saveGlobal: '전역 설정 저장', workspaceSystemPromptLabel: '작업 공간 시스템 프롬프트 (openapicopilot.systemPrompt / Workspace)',
        workspaceHint: '현재 작업 공간의 settings.json에 openapicopilot.systemPrompt를 저장합니다. 전역 값만 사용하려면 비워 두세요.',
        saveWorkspace: '작업 공간 설정 저장', globalSaved: '전역 설정을 저장했습니다', workspaceSaved: '작업 공간 설정을 저장했습니다',
        workspaceUnavailable: '대상 작업 공간에서 이 패널을 열고 저장하세요. 전역 설정에는 쓰지 않습니다.', testFailed: '테스트 입력을 준비하지 못했습니다. 대상 창을 확인하고 다시 시도하세요.',
        newerDraft: '제출 시점의 내용을 저장했습니다. 그 이후 변경 사항은 아직 저장되지 않았습니다.', saveFailedPrefix: '저장하지 못했습니다. 초안은 보존되었습니다. 쓰기 권한을 확인하고 다시 시도하세요.',
        testEnterButton: '외부 입력 테스트', testEnterHint: 'Claude Code로 포커스를 옮기고 테스트 문구를 복사합니다. 대상 채팅에 직접 붙여넣으세요. 자동으로 보내지 않습니다.'
    },
    fr: {
        title: SHARED_SETTINGS_TITLE, description: 'Configurez les prompts système globaux et ceux de l’espace de travail.',
        globalTab: 'Paramètres globaux', workspaceTab: 'Espace de travail',
        globalSystemPromptLabel: 'Prompt système global (openapicopilot.systemPrompt / Global)', globalHint: 'Le modèle principal crée le flux de tâches. Un modèle dédié aux étapes suivantes est facultatif.',
        saveGlobal: 'Enregistrer les paramètres globaux', workspaceSystemPromptLabel: 'Prompt système de l’espace de travail (openapicopilot.systemPrompt / Workspace)',
        workspaceHint: 'Enregistre openapicopilot.systemPrompt dans le fichier settings.json de cet espace de travail. Laissez le champ vide pour utiliser la valeur globale.',
        saveWorkspace: 'Enregistrer pour cet espace', globalSaved: 'Paramètres globaux enregistrés', workspaceSaved: 'Paramètres de l’espace de travail enregistrés',
        workspaceUnavailable: 'Ouvrez ce panneau dans l’espace de travail voulu pour enregistrer son prompt. Les paramètres globaux ne seront pas modifiés.', testFailed: 'Impossible de préparer la saisie de test. Vérifiez la fenêtre cible et réessayez.',
        newerDraft: 'Le texte soumis a été enregistré, mais pas vos modifications ultérieures.', saveFailedPrefix: 'Échec de l’enregistrement. Le brouillon est conservé ; vérifiez les droits d’écriture et réessayez.',
        testEnterButton: 'Tester la saisie externe', testEnterHint: 'Active Claude Code et copie un court texte de test. Collez-le vous-même dans le chat voulu ; rien n’est envoyé automatiquement.'
    },
    de: {
        title: SHARED_SETTINGS_TITLE, description: 'System-Prompts global und für den Arbeitsbereich einstellen.',
        globalTab: 'Globale Einstellungen', workspaceTab: 'Arbeitsbereich',
        globalSystemPromptLabel: 'Globaler System-Prompt (openapicopilot.systemPrompt / Global)', globalHint: 'Das Hauptmodell erstellt den Aufgabenablauf. Ein eigenes Modell für die weiteren Schritte ist optional.',
        saveGlobal: 'Globale Einstellungen speichern', workspaceSystemPromptLabel: 'System-Prompt des Arbeitsbereichs (openapicopilot.systemPrompt / Workspace)',
        workspaceHint: 'Speichert openapicopilot.systemPrompt in der settings.json dieses Arbeitsbereichs. Leer lassen, um nur den globalen Wert zu verwenden.',
        saveWorkspace: 'Für Arbeitsbereich speichern', globalSaved: 'Globale Einstellungen gespeichert', workspaceSaved: 'Arbeitsbereichseinstellungen gespeichert',
        workspaceUnavailable: 'Zum Speichern dieses Prompts das Panel im gewünschten Arbeitsbereich öffnen. Die globalen Einstellungen bleiben unverändert.', testFailed: 'Testeingabe konnte nicht vorbereitet werden. Zielfenster prüfen und erneut versuchen.',
        newerDraft: 'Der übermittelte Text wurde gespeichert. Spätere Änderungen sind noch ungespeichert.', saveFailedPrefix: 'Speichern fehlgeschlagen. Der Entwurf bleibt erhalten. Schreibrechte prüfen und erneut versuchen.',
        testEnterButton: 'Externe Eingabe testen', testEnterHint: 'Fokussiert Claude Code und kopiert einen kurzen Testtext. Bitte selbst in den gewünschten Chat einfügen; nichts wird automatisch gesendet.'
    }
};

/** Use the English baseline for unknown locales or individual missing labels. */
function getSharedSettingsTexts(language: ResolvedAppLanguage): SharedSettingsTexts {
    return {...SHARED_SETTINGS_TEXTS.en, ...SHARED_SETTINGS_TEXTS[language]};
}

/**
 * LLS CCAI 共享设置面板。
 *
 * 系统提示词继续使用 openapicopilot.systemPrompt 与 LLS OAI 共享；任务流由当前主模型工具创建。
 */
export class SharedOpenApiCopilotSettingsPanel implements vscode.Disposable {
    /** 当前打开的共享设置面板单例。 */
    private static currentPanel: SharedOpenApiCopilotSettingsPanel | undefined;

    /** WebviewPanel 实例。 */
    private readonly panel: vscode.WebviewPanel;

    /** 待释放资源集合。 */
    private readonly disposables: vscode.Disposable[] = [];
    private readonly workspaceAtOpen = this.workspaceIdentity();
    private readonly saving = new Set<SharedSettingsMode>();
    /** External handoff remains single-flight even if its originating panel is closed. */
    private static testing = false;
    private disposed = false;

    /** Identify the workspace that supplied the displayed project draft, independent of editor focus. */
    private workspaceIdentity(): string | undefined {
        const file = vscode.workspace.workspaceFile;
        const roots = file ? [file] : (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri);
        return roots.length ? JSON.stringify(roots.map(uri => [uri.scheme, uri.authority, uri.path ?? uri.fsPath])) : undefined;
    }

    /** Never reinterpret a project draft as a global setting, or as another project's draft. */
    private get workspaceAvailable(): boolean {
        return this.workspaceAtOpen !== undefined && this.workspaceAtOpen === this.workspaceIdentity();
    }

    /** Send only presentation state and receipts to this panel; ignore late completions after disposal. */
    private post(message: object): void {
        if (!this.disposed) void this.panel.webview.postMessage(message);
    }

    /**
     * 打开或聚焦共享设置面板。
     *
     * @param context 扩展上下文。
     * @param manager 配置管理器。
     * @param mode 打开的初始设置模式，全局或工作区。
     */
    public static show(context: vscode.ExtensionContext, manager: ConfigManager, mode: SharedSettingsMode): void {
        if (SharedOpenApiCopilotSettingsPanel.currentPanel) {
            SharedOpenApiCopilotSettingsPanel.currentPanel.reveal(mode);
            return;
        }
        SharedOpenApiCopilotSettingsPanel.currentPanel = new SharedOpenApiCopilotSettingsPanel(context, manager, mode);
    }

    /**
     * 创建共享设置面板。
     *
     * @param context 扩展上下文。
     * @param manager 配置管理器。
     * @param mode 初始设置模式。
     */
    private constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly manager: ConfigManager,
        private mode: SharedSettingsMode
    ) {
        this.panel = vscode.window.createWebviewPanel(
            SHARED_SETTINGS_VIEW_TYPE,
            SHARED_SETTINGS_TITLE,
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true
            }
        );
        this.panel.webview.html = this.renderHtml();
        this.disposables.push(
            this.panel.webview.onDidReceiveMessage((message: SharedSettingsMessage) => {
                void this.handleMessage(message);
            }),
            this.panel.onDidDispose(() => {
                SharedOpenApiCopilotSettingsPanel.currentPanel = undefined;
                this.dispose();
            })
        );
        // A folder change can revoke the visible draft's write target without destroying its text.
        const foldersChanged = vscode.workspace.onDidChangeWorkspaceFolders?.(() => this.postScope());
        if (foldersChanged) this.disposables.push(foldersChanged);
    }

    /** Publish scope availability without sending either prompt or replacing either input. */
    private postScope(): void {
        this.post({type:'workspaceScope', available:this.workspaceAvailable});
    }

    /** Reveal the existing panel rather than rebuilding its two draft fields. */
    private reveal(mode: SharedSettingsMode): void {
        this.mode = mode;
        this.panel.reveal(vscode.ViewColumn.One);
        this.post({type:'showMode', mode});
        this.postScope();
    }

    /** 释放面板资源。 */
    public dispose(): void {
        this.disposed = true;
        while (this.disposables.length > 0) {
            this.disposables.pop()?.dispose();
        }
    }

    /** Handle scoped saves and the existing manual handoff; no command or write is triggered by navigation. */
    private async handleMessage(message: SharedSettingsMessage): Promise<void> {
        if (this.disposed || !message) return;
        switch (message.type) {
            case 'ready':
                this.post({type:'showMode', mode:this.mode});
                this.postScope();
                this.post({type:'testBusy', busy:SharedOpenApiCopilotSettingsPanel.testing});
                return;
            case 'switchGlobal':
            case 'switchWorkspace':
                this.mode = message.type === 'switchGlobal' ? 'global' : 'workspace';
                this.postScope();
                return;
            case 'saveGlobal':
            case 'saveWorkspace': {
                const scope = message.type === 'saveGlobal' ? 'global' : 'workspace';
                const {requestId} = message;
                if (!Number.isSafeInteger(requestId) || this.saving.has(scope)) return;
                if (typeof message.payload?.systemPrompt !== 'string') return;
                if (scope === 'workspace' && !this.workspaceAvailable) {
                    this.postScope();
                    this.post({type:'saveResult', scope, requestId, ok:false, unavailable:true});
                    return;
                }
                this.saving.add(scope);
                let ok = false;
                try {
                    if (scope === 'global') await this.manager.updateGlobalSystemPrompt(message.payload.systemPrompt);
                    else await this.manager.updateWorkspaceSystemPrompt(message.payload.systemPrompt);
                    ok = true;
                } catch { /* Expose a retryable, localized failure, not raw settings data. */ }
                finally {
                    this.saving.delete(scope);
                    this.post({type:'saveResult', scope, requestId, ok});
                }
                return;
            }
            case 'testSimulateEnter': {
                if (!Number.isSafeInteger(message.requestId) || SharedOpenApiCopilotSettingsPanel.testing) return;
                SharedOpenApiCopilotSettingsPanel.testing = true;
                this.post({type:'testBusy', busy:true});
                try {
                    await vscode.commands.executeCommand(COMMANDS.testSimulateEnter);
                } catch { this.post({type:'testError'}); }
                finally {
                    SharedOpenApiCopilotSettingsPanel.testing = false;
                    // Closing and reopening the panel does not cancel an already admitted external handoff.
                    SharedOpenApiCopilotSettingsPanel.currentPanel?.post({type:'testBusy', busy:false});
                }
                return;
            }
        }
    }

    /** 渲染面板 HTML。 */
    private renderHtml(): string {
        const nonce = createWebviewNonce();
        const settings = this.manager.getSharedOpenApiCopilotSettings();
        const language = this.manager.getResolvedUiLanguage();
        const texts = getSharedSettingsTexts(language);
        // Mount both panels once. Their textarea nodes own the unsaved drafts for this Webview's lifetime.
        const modeHtml = this.renderGlobalSettings(settings, texts) + this.renderWorkspaceSettings(settings, texts);
        return `<!DOCTYPE html>
<html lang="${this.escapeHtml(language)}">
<head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${this.escapeHtml(texts.title)}</title>
    <style>
        body { margin: 0; padding: 20px; color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); }
        .shell { max-width: 960px; margin: 0 auto; }
        .header { margin-bottom: 16px; }
        .header h1 { margin: 0 0 8px; font-size: 24px; }
        .hint { color: var(--vscode-descriptionForeground); line-height: 1.6; }
        .tabs { display: flex; gap: 8px; margin-bottom: 16px; }
        button { border: 0; border-radius: 4px; padding: 7px 12px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; }
        button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
        .card { border: 1px solid var(--vscode-panel-border); border-radius: 10px; padding: 16px; background: var(--vscode-sideBar-background); }
        .field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 14px; }
        label { color: var(--vscode-descriptionForeground); font-size: 12px; }
        input, select, textarea { border: 1px solid var(--vscode-input-border, transparent); border-radius: 4px; padding: 8px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); font-family: var(--vscode-font-family); }
        textarea { min-height: 220px; resize: vertical; }
        .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
        .actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 16px; }
        .card { overflow-wrap: anywhere; }
        .status:empty { margin: 0; }
        button:disabled { opacity: .65; cursor: default; }
        code { color: var(--vscode-textPreformat-foreground); }
    </style>
</head>
<body>
    <main class="shell">
        <section class="header">
            <h1>${this.escapeHtml(texts.title)}</h1>
            <p class="hint">${this.escapeHtml(texts.description)}</p>
        </section>
        <div class="tabs">
            <button id="tab-global" class="${this.mode === 'global' ? '' : 'secondary'}">${this.escapeHtml(texts.globalTab)}</button>
            <button id="tab-workspace" class="${this.mode === 'workspace' ? '' : 'secondary'}">${this.escapeHtml(texts.workspaceTab)}</button>
        </div>
        ${modeHtml}
    </main>
    <script nonce="${nonce}">
        const vscode = acquireVsCodeApi();
        const byId = id => document.getElementById(id);
        const copy = ${this.toScriptJson(texts)};
        const scopes = ['global', 'workspace'];
        const pending = new Map();
        const revisions = {global: 0, workspace: 0};
        let nextId = 0, available = ${this.workspaceAvailable};
        /** Switch visibility only; the two fields remain independent and never leave panel memory until saved. */
        function showMode(scope) {
            if (!scopes.includes(scope)) return;
            for (const key of scopes) {
                byId('section-' + key).hidden = key !== scope;
                byId('tab-' + key).classList.toggle('secondary', key !== scope);
                byId('tab-' + key).setAttribute('aria-pressed', String(key === scope));
            }
        }
        /** Refresh admission without touching either textarea's value or selection. */
        function updateButtons() {
            for (const scope of scopes) byId('save-' + scope).disabled = pending.has(scope) || (scope === 'workspace' && !available);
            byId('workspace-unavailable').hidden = available;
            byId('workspace-system-prompt').readOnly = !available;
        }
        for (const scope of scopes) {
            const field = byId(scope + '-system-prompt'), status = byId('status-' + scope);
            const suffix = scope === 'global' ? 'Global' : 'Workspace';
            byId('tab-' + scope).onclick = () => { showMode(scope); vscode.postMessage({type:'switch' + suffix}); };
            field.oninput = () => { revisions[scope]++; status.textContent = ''; };
            byId('save-' + scope).onclick = () => {
                if (pending.has(scope) || (scope === 'workspace' && !available)) return;
                const requestId = ++nextId;
                pending.set(scope, {requestId, revision:revisions[scope]});
                status.textContent = ''; updateButtons();
                vscode.postMessage({type:'save' + suffix, requestId, payload:{systemPrompt:field.value}});
            };
        }
        const test = byId('test-simulate-enter');
        test.onclick = () => {
            if (test.disabled) return;
            test.disabled = true; byId('status-global').textContent = '';
            vscode.postMessage({type:'testSimulateEnter', requestId:++nextId});
        };
        window.addEventListener('message', ({data:m}) => {
            if (!m) return;
            if (m.type === 'showMode') showMode(m.mode);
            else if (m.type === 'workspaceScope') { available = m.available === true; updateButtons(); }
            else if (m.type === 'testBusy') test.disabled = m.busy;
            else if (m.type === 'testError') byId('status-global').textContent = copy.testFailed;
            else if (m.type === 'saveResult') {
                const op = pending.get(m.scope);
                if (!op || op.requestId !== m.requestId) return;
                pending.delete(m.scope); updateButtons();
                byId('status-' + m.scope).textContent = m.unavailable ? '' : !m.ok ? copy.saveFailedPrefix
                    : op.revision !== revisions[m.scope] ? copy.newerDraft : copy[m.scope + 'Saved'];
            }
        });
        showMode(${this.toScriptJson(this.mode)}); updateButtons();
        vscode.postMessage({type:'ready'});
    </script>
</body>
</html>`;
    }

    /**
     * 渲染全局设置区域。
     *
     * @param settings 当前共享设置。
     */
    private renderGlobalSettings(settings: SharedOpenApiCopilotSettings, texts: SharedSettingsTexts): string {
        return `<section class="card" id="section-global" aria-labelledby="tab-global" ${this.mode === 'global' ? '' : 'hidden'}>
            <div class="field">
                <label for="global-system-prompt">${this.escapeHtml(texts.globalSystemPromptLabel)}</label>
                <textarea id="global-system-prompt">\n${this.escapeHtml(settings.globalSystemPrompt)}</textarea>
            </div>
            <p class="hint">${this.escapeHtml(texts.globalHint)}</p>
            <p class="hint">${this.escapeHtml(texts.testEnterHint)}</p>
            <p id="status-global" class="hint status" role="status"></p>
            <div class="actions">
                <button id="test-simulate-enter" class="secondary" ${SharedOpenApiCopilotSettingsPanel.testing ? 'disabled' : ''}>${this.escapeHtml(texts.testEnterButton)}</button>
                <button id="save-global">${this.escapeHtml(texts.saveGlobal)}</button>
            </div>
        </section>`;
    }

    /**
     * 渲染工作区设置区域。
     *
     * @param settings 当前共享设置。
     */
    private renderWorkspaceSettings(settings: SharedOpenApiCopilotSettings, texts: SharedSettingsTexts): string {
        return `<section class="card" id="section-workspace" aria-labelledby="tab-workspace" ${this.mode === 'workspace' ? '' : 'hidden'}>
            <div class="field">
                <label for="workspace-system-prompt">${this.escapeHtml(texts.workspaceSystemPromptLabel)}</label>
                <textarea id="workspace-system-prompt">\n${this.escapeHtml(settings.workspaceSystemPrompt)}</textarea>
            </div>
            <p class="hint">${this.escapeHtml(texts.workspaceHint)}</p>
            <p class="hint" id="workspace-unavailable" ${this.workspaceAvailable ? 'hidden' : ''}>${this.escapeHtml(texts.workspaceUnavailable)}</p>
            <p id="status-workspace" class="hint status" role="status"></p>
            <div class="actions"><button id="save-workspace" ${this.workspaceAvailable ? '' : 'disabled'}>${this.escapeHtml(texts.saveWorkspace)}</button></div>
        </section>`;
    }

    /** 转义 HTML 文本，避免用户提示词破坏页面结构。 */
    private escapeHtml(value: string): string {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    /** 转义嵌入脚本标签中的 JSON，避免用户配置内容提前结束 script。 */
    private toScriptJson(value: unknown): string {
        return JSON.stringify(value).replace(/</g, '\\u003c');
    }
}
