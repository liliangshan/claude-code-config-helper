/** @file Host-facing image orchestration: global config, validated direct submission and scoped task ownership. */
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { ConfigManager } from '../configManager';
import { Logger } from '../logger';
import { CONFIG_NAMESPACE } from '../constants';
import type { McpToolResult } from '../mcpKit/types';
import { ImageConfigStore } from './configStore';
import { ImageTaskManager } from './taskManager';
import { ImageTaskStore } from './taskStore';
import { folderRoots, owningFolder, physicalDirectory } from '../sharedFiles/workspaceRoots';
import { safeDirectory } from './storage';
import { loadLocalImageSources } from './localImages';
import { imageToolSchemas, isImageToolName } from './tools';
import { imageOutputOptions, enabledImageFormats } from './formats';
import { isImageTaskTerminal } from './results';
import { withImageSources } from './resultSources';
import { imageFailureText, imageErrorDetail } from './errorDetail';
import { IMAGE_BODY_LIMIT, ImageError, imageErrorCode, type ImageScope, type ImageSubmission, type ImageTask, type ImageWebviewMessage, type ImageWebviewRequest } from './types';

/** A bound presentation supplies its own current task scope and never selects a global model itself. */
export interface ImageViewBinding {
    scope(): Promise<ImageScope>; post(message: ImageWebviewMessage): void;
    /** Reload this running conversation's tool schemas at a safe idle point; return false while busy. */
    refreshCli?(): Promise<boolean>;
    /** Cheap local readiness hint before reading saved images; complete() must still check at send time. */
    readyForResult?(): boolean;
    /** Read the durable result-delivery receipt for this exact conversation and task. */
    delivered?(scope: ImageScope, task: ImageTask): boolean;
    /** Persist a completion user event and deliver it once; return false while this conversation is busy or changed. */
    complete?(scope: ImageScope, task: ImageTask): Promise<boolean>;
}
const lifecycleLabels: Record<string, { background: string; stop: string; running: string; restoreFailed: string }> = {
    en: { background: 'Continue in background', stop: 'Stop locally', running: 'Image tasks are still running; stopping locally does not guarantee provider cancellation.', restoreFailed: 'Image task recovery failed. Check workspace storage and locks.' },
    'zh-cn': { background: '继续后台执行', stop: '本地中止', running: '图片任务仍在运行；本地中止不保证服务商停止或免于计费。', restoreFailed: '图片任务恢复失败，请检查工作区存储和锁文件。' },
    'zh-tw': { background: '繼續背景執行', stop: '本機中止', running: '圖片任務仍在執行；本機中止不保證服務商停止或免於計費。', restoreFailed: '圖片任務恢復失敗，請檢查工作區儲存與鎖定檔案。' },
    ja: { background: 'バックグラウンドで続行', stop: 'ローカルで停止', running: '画像処理中です。ローカル停止はプロバイダー側の取消や無料を保証しません。', restoreFailed: '画像タスクを復元できません。保存先とロックを確認してください。' },
    ko: { background: '백그라운드 계속', stop: '로컬 중지', running: '이미지 작업 실행 중입니다. 로컬 중지는 제공자의 취소나 요금 면제를 보장하지 않습니다.', restoreFailed: '이미지 작업 복원 실패. 작업 공간 저장소와 잠금을 확인하세요.' },
    fr: { background: 'Continuer en arrière-plan', stop: 'Arrêter localement', running: 'Des tâches image sont actives. L’arrêt local ne garantit pas l’annulation ni l’absence de frais.', restoreFailed: 'Restauration des tâches image impossible. Vérifiez le stockage et les verrous.' },
    de: { background: 'Im Hintergrund fortsetzen', stop: 'Lokal stoppen', running: 'Bildaufgaben laufen noch. Lokales Stoppen garantiert weder Abbruch beim Anbieter noch Kostenfreiheit.', restoreFailed: 'Bildaufgaben konnten nicht wiederhergestellt werden. Speicher und Sperren prüfen.' }
};
/** Extension-lifetime service owns queues and result listeners independently of CLI processes. */
export class ImageToolHost {
    public readonly config: ImageConfigStore;
    private readonly queues = new Map<string, ImageTaskManager>();
    private readonly views = new Set<ImageViewBinding>();
    private readonly delivered = new WeakMap<ImageViewBinding, Set<string>>();
    private readonly delivering = new WeakMap<ImageViewBinding, Set<string>>();
    private readonly retryTimers = new Map<ImageViewBinding, { timer: NodeJS.Timeout; scope: ImageScope }>();
    private readonly calls = new Map<string, { fingerprint: string; result: Promise<McpToolResult> }>();
    private readonly openedImages = new Set<string>();
    private readonly providerSubscription: vscode.Disposable;
    private stopped = false;
    private updateTimer?: NodeJS.Timeout;
    private refreshTimer?: NodeJS.Timeout;
    private refreshRunning = false;
    private configRevision?: number;
    private readonly pendingRefresh = new Map<ImageViewBinding, number>();
    private mainRefreshRevision?: number;
    /** Bind global storage and debounce committed revisions without copying credentials into CLI environments. */
    public constructor(private readonly context: vscode.ExtensionContext, private readonly manager: ConfigManager) {
        this.config = new ImageConfigStore(context.globalStorageUri.fsPath, context.secrets, manager);
        this.config.on('change', () => {
            if (this.updateTimer) clearTimeout(this.updateTimer);
            this.updateTimer = setTimeout(() => { void this.broadcast(); }, 80);
        });
        this.providerSubscription = manager.onDidChange(() => this.config.refresh());
    }
    /**
     * Prepare global settings and existing output directories without claiming or recovering another host's tasks.
     * @returns Completion after local initialization; no image requests are replayed.
     */
    public async initialize(): Promise<void> {
        await this.config.initialize();
        try { this.configRevision = (await this.config.read()).revision; } catch { this.configRevision ??= 0; /* A later repaired save must still refresh running CLIs. */ }
        for (const folder of vscode.workspace.workspaceFolders ?? []) {
            if (!vscode.workspace.isTrusted || !['file', 'vscode-remote'].includes(folder.uri.scheme)) continue;
            try {
                await safeDirectory(folder.uri.fsPath, ['.LLSOAI', 'openapi-image-generation'], false);
                await (await this.queue(folder.uri.fsPath)).restore();
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                    const labels = lifecycleLabels[this.manager.getResolvedUiLanguage()] || lifecycleLabels.en;
                    void vscode.window.showWarningMessage(`${labels.restoreFailed} (${imageErrorCode(error)})`);
                }
            }
        }
    }
    /** Attach a chat without retaining its Webview or pending schema refresh after disposal. */
    public attach(view: ImageViewBinding): vscode.Disposable {
        this.views.add(view);
        const delivered = this.delivered.get(view); if (delivered) delivered.clear();
        return { dispose: () => { this.views.delete(view); this.pendingRefresh.delete(view); this.cancelResultRetry(view); } };
    }
    /** Broadcast committed configuration and schedule one safe CLI refresh per new revision. */
    private async broadcast(): Promise<void> {
        if (this.stopped) return;
        try {
            const state = await this.config.publicState();
            for (const queue of this.queues.values()) queue.configure(state.config.maxConcurrent, state.config.maxQueue);
            for (const view of this.views) view.post({ type: 'imageGeneration/state', state });
            if (state.config.revision > (this.configRevision ?? state.config.revision)) {
                this.configRevision = state.config.revision;
                this.mainRefreshRevision = state.config.revision;
                for (const view of this.views) if (view.refreshCli) this.pendingRefresh.set(view, state.config.revision);
                this.scheduleCliRefresh();
            } else if (this.configRevision === undefined) this.configRevision = state.config.revision;
        } catch { /* The next explicit read reports storage failure without leaking internal errors. */ }
    }
    /** Coalesce saved revisions; the timer only waits for safe local CLI restart admission, never polls a provider. */
    private scheduleCliRefresh(): void {
        if (this.stopped || this.refreshTimer || this.refreshRunning) return;
        this.refreshTimer = setTimeout(() => {
            this.refreshTimer = undefined;
            void this.refreshClis();
        }, 250);
        this.refreshTimer.unref?.();
    }
    /** Refresh each running CLI independently; busy conversations retain their newest pending revision. */
    private async refreshClis(): Promise<void> {
        if (this.stopped || this.refreshRunning) return;
        this.refreshRunning = true;
        try {
            const revision = this.mainRefreshRevision;
            if (revision !== undefined) {
                try {
                    const { refreshImageToolsCli } = await import('../chatRuntime/cliLifecycle');
                    if (await refreshImageToolsCli() && this.mainRefreshRevision === revision) this.mainRefreshRevision = undefined;
                } catch { if (this.mainRefreshRevision === revision) this.mainRefreshRevision = undefined; Logger.warn('[image-config] Main CLI refresh failed; restart the chat CLI manually.'); }
            }
            for (const [view, revision] of this.pendingRefresh) {
                if (this.stopped) break;
                if (!this.views.has(view)) { this.pendingRefresh.delete(view); continue; }
                try {
                    if (await view.refreshCli?.() && this.pendingRefresh.get(view) === revision) this.pendingRefresh.delete(view);
                } catch { if (this.pendingRefresh.get(view) === revision) this.pendingRefresh.delete(view); Logger.warn('[image-config] Independent CLI refresh failed; restart the chat CLI manually.'); }
            }
        } finally {
            this.refreshRunning = false;
            if (this.mainRefreshRevision !== undefined || this.pendingRefresh.size) this.scheduleCliRefresh();
        }
    }
    /** Resolve a real workspace directory; virtual/absent/untrusted workspaces cannot receive generated files. */
    private async workspace(cwd: string, writable = true): Promise<string> {
        if (!vscode.workspace.isTrusted || !path.isAbsolute(cwd)) throw new ImageError('IMAGE_WORKSPACE_REQUIRED');
        const root = await physicalDirectory(cwd).catch(() => undefined);
        if (!root || !owningFolder(await folderRoots(vscode.workspace.workspaceFolders), root)) throw new ImageError('IMAGE_WORKSPACE_REQUIRED');
        await fs.access(root, writable ? fs.constants.W_OK : fs.constants.R_OK); return root;
    }
    /**
     * Reuse this host's workspace scheduler, auto-open newly completed images and report safe diagnostics.
     * @param cwd Conversation workspace resolved independently of the focused editor.
     * @returns A local scheduler that does not lock other hosts out of the workspace.
     */
    private async queue(cwd: string): Promise<ImageTaskManager> {
        const root = await this.workspace(cwd); let queue = this.queues.get(root);
        if (!queue) {
            queue = new ImageTaskManager(new ImageTaskStore(root)); this.queues.set(root, queue);
            queue.on('change', (scopeId: string) => { void this.notifyTasks(root, scopeId); });
            queue.on('completed', (task: ImageTask) => {
                void this.autoOpenImages(root, task).catch(error => Logger.warn(`[image-task] auto-open task=${task.taskId} code=${imageErrorCode(error)}`));
            });
            queue.on('storageFailure', (diagnostic: { taskId: string; stage: string; code: string; errno?: string }) => {
                Logger.error(`[image-task] task=${diagnostic.taskId} stage=${diagnostic.stage} code=${diagnostic.code}${diagnostic.errno ? ` errno=${diagnostic.errno}` : ''}`);
            });
        }
        return queue;
    }
    /**
     * Preserve the owning remote workspace authority and URI path when revealing a verified image file.
     * @param file Canonical, validated local path on the extension host.
     * @returns The corresponding local or remote VS Code resource URI.
     */
    private async imageUri(file: string): Promise<vscode.Uri> {
        const owner = owningFolder(await folderRoots(vscode.workspace.workspaceFolders), file);
        if (!owner) throw new ImageError('IMAGE_WORKSPACE_REQUIRED');
        if (owner.folder.uri.scheme === 'vscode-remote') {
            return vscode.Uri.joinPath(owner.folder.uri, ...path.relative(owner.cwd, file).split(path.sep));
        }
        return vscode.Uri.file(file);
    }
    /**
     * Open newly completed images as pinned tabs, forcing validated SVG into the default text editor.
     * @param cwd The workspace bound to the local queue, not the currently focused conversation.
     * @param task Newly persisted terminal task; history reads never invoke this method.
     * @returns Completion of best-effort editor actions, independent of model-result delivery.
     */
    private async autoOpenImages(cwd: string, task: ImageTask): Promise<void> {
        if (this.stopped || !['succeeded', 'partially_failed'].includes(task.status) || !task.images.length) return;
        const root = await this.workspace(cwd, false);
        const store = new ImageTaskStore(root);
        for (const image of task.images) {
            const key = `${root}:${task.scopeId}:${task.taskId}:${image.id}`;
            if (this.stopped || this.openedImages.has(key)) continue;
            // Reserve before awaiting file validation so duplicate completion events cannot open twice.
            this.openedImages.add(key);
            try {
                const file = await store.imagePath(task.scopeId, task.taskId, image.id);
                const uri = await this.imageUri(file);
                if (this.stopped || !vscode.workspace.isTrusted
                    || !vscode.workspace.getConfiguration(CONFIG_NAMESPACE, uri).get<boolean>('editor.autoOpenReadWriteFiles', true)) continue;
                if (image.mimeType === 'image/svg+xml') await vscode.commands.executeCommand('vscode.openWith', uri, 'default', { preview: false, preserveFocus: true });
                else await vscode.commands.executeCommand('vscode.open', uri, { preview: false, preserveFocus: true });
            } catch (error) {
                Logger.warn(`[image-task] auto-open task=${task.taskId} image=${image.id} code=${imageErrorCode(error)}`);
            }
        }
    }
    /** Forget this view's pending retry on disposal, a scope change or a fresh task notification. */
    private cancelResultRetry(view: ImageViewBinding): void {
        const pending = this.retryTimers.get(view);
        if (pending) { clearTimeout(pending.timer); this.retryTimers.delete(view); }
    }
    /** Busy ticks check only the view's local readiness; rescan and validate ownership once it can receive. */
    private scheduleResultDelivery(view: ImageViewBinding, scope: ImageScope): void {
        if (this.stopped || !this.views.has(view)) return;
        const pending = this.retryTimers.get(view);
        if (pending?.scope.id === scope.id && pending.scope.cwd === scope.cwd) return;
        this.cancelResultRetry(view);
        const timer = setTimeout(() => {
            this.retryTimers.delete(view);
            if (this.stopped || !this.views.has(view)) return;
            if (view.readyForResult?.() === false) this.scheduleResultDelivery(view, scope);
            else void this.publishTasks(view, scope).catch(() => {});
        }, 750);
        timer.unref?.(); this.retryTimers.set(view, {timer, scope});
    }
    /**
     * Deliver durable or locally failed task snapshots once, rechecking conversation ownership before display.
     * @param view Target view binding.
     * @param scope Expected conversation identity and workspace.
     * @param requestId Optional explicit refresh request identifier.
     * @param replay Whether existing terminal messages may be restored to the current history.
     * @returns Completion after safe task updates and eligible result messages are published.
     */
    private async publishTasks(view: ImageViewBinding, scope: ImageScope, requestId?: string, replay = false): Promise<void> {
        const cwd = await this.workspace(scope.cwd, false); const records = await new ImageTaskStore(cwd).list(scope.id);
        const tasks = this.queues.get(cwd)?.visibleTasks(scope.id, records) ?? records;
        const current = await view.scope();
        if (current.id !== scope.id || this.stopped || !vscode.workspace.isTrusted || await physicalDirectory(current.cwd) !== cwd) return;
        view.post({ type: 'imageGeneration/taskUpdate', scopeId: scope.id, tasks: tasks.slice(0, 100), requestId });
        const delivered = this.delivered.get(view) ?? new Set<string>(); this.delivered.set(view, delivered);
        const delivering = this.delivering.get(view) ?? new Set<string>(); this.delivering.set(view, delivering);
        const resultTasks = tasks.slice(0, 100).filter(isImageTaskTerminal).reverse();
        const undelivered = resultTasks.filter(task => !delivered.has(task.taskId) && !view.delivered?.(scope, task));
        const candidates = undelivered.length ? undelivered : replay ? resultTasks : [];
        for (const task of candidates) {
            if (!view.complete) continue;
            // The owning attempt schedules its own retry if deferred. A second notifier need not poll it.
            if (delivering.has(task.taskId)) continue;
            const receipted = view.delivered?.(scope, task) === true;
            if (!replay && (receipted || delivered.has(task.taskId))) continue;
            if (!receipted && view.readyForResult?.() === false) { this.scheduleResultDelivery(view, scope); return; }
            delivering.add(task.taskId);
            try {
                // Restoring an already claimed message uses chat history, not a fresh inline copy of the image.
                const result = receipted ? task : await withImageSources(cwd, task);
                const latest = await view.scope();
                if (this.stopped || latest.id !== scope.id || !vscode.workspace.isTrusted || await physicalDirectory(latest.cwd) !== cwd) return;
                if (await view.complete(latest, result)) delivered.add(task.taskId);
                else { this.scheduleResultDelivery(view, scope); return; }
            } finally { delivering.delete(task.taskId); }
        }
    }
    /** Refresh task cards and append terminal results only in the owning conversation, even when the dialog is closed. */
    private async notifyTasks(cwd: string, scopeId: string): Promise<void> {
        for (const view of this.views) {
            try {
                const scope = await view.scope();
                if (scope.id === scopeId && await physicalDirectory(scope.cwd) === cwd) await this.publishTasks(view, scope);
            } catch { /* Saved task results remain available for the next ready/refresh if a view disappears. */ }
        }
    }
    /** Enforce the complete format field allowlist; current switches are validated again before paid admission. */
    private validate(name: string, args: Record<string, unknown>): void {
        const schema = imageToolSchemas({ supportsPng: true, supportsJpg: true, supportsGif: true, supportsSvg: true }).find(item => item.name === name);
        if (!schema || !args || Array.isArray(args) || typeof args !== 'object') throw new ImageError('IMAGE_ARGUMENT_INVALID');
        if (Object.keys(args).some(key => !Object.hasOwnProperty.call(schema.inputSchema.properties, key))) throw new ImageError('IMAGE_ARGUMENT_INVALID');
        if (Buffer.byteLength(JSON.stringify({ name, arguments: args })) > IMAGE_BODY_LIMIT) throw new ImageError('IMAGE_PAYLOAD_TOO_LARGE');
    }
    /** Deduplicate only a stable bridge request identity and report submission failures at the submit stage. */
    public execute(scope: ImageScope, name: string, args: Record<string, unknown>, requestId: string, stillCurrent: () => boolean): Promise<McpToolResult> {
        const byteLength = Buffer.byteLength(JSON.stringify({ name, arguments: args }));
        if (byteLength > IMAGE_BODY_LIMIT) return Promise.resolve({ isError: true, content: [{ type: 'text', text: 'IMAGE_PAYLOAD_TOO_LARGE' }] });
        if (name !== 'openapi_generate_image' && name !== 'openapi_edit_image') {
            return this.dispatch(scope, name, args, stillCurrent).then(value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] }),
                error => ({ isError: true, content: [{ type: 'text', text: imageFailureText(error) }] }));
        }
        const key = `${scope.cwd}:${scope.id}:${requestId}`; const fingerprint = createHash('sha256').update(JSON.stringify({ name, args })).digest('hex');
        const old = this.calls.get(key);
        if (old) return old.fingerprint === fingerprint ? old.result : Promise.resolve({ isError: true, content: [{ type: 'text', text: 'IMAGE_ARGUMENT_INVALID' }] });
        const result = this.dispatch(scope, name, args, stillCurrent).then(value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] } as McpToolResult),
            error => ({ isError: true, content: [{ type: 'text', text: imageFailureText(error, 'submit') }] } as McpToolResult));
        this.calls.set(key, { fingerprint, result });
        if (this.calls.size > 10000) this.calls.delete(this.calls.keys().next().value!);
        return result;
    }
    /**
     * Dispatch scoped tasks and merge task-local storage failures into read-only queries.
     * @param scope Trusted conversation identity and workspace.
     * @param name Allowlisted image tool name.
     * @param args Validated tool arguments; editing sources are explicit local paths.
     * @param stillCurrent Guard against submitting work for a detached conversation.
     * @returns The scoped query result or one asynchronous task acknowledgement.
     */
    private async dispatch(scope: ImageScope, name: string, args: Record<string, unknown>, stillCurrent: () => boolean): Promise<unknown> {
        if (this.stopped || !stillCurrent() || !isImageToolName(name)) throw new ImageError('IMAGE_PERMISSION_DENIED');
        this.validate(name, args);
        if (name === 'openapi_image_generation_info') {
            const state = await this.config.publicState(); const c = state.config;
            return { enabled: c.enabled, configured: !state.error && !!c.modelId, model: c.modelId, sizeRequired: true,
                supportsPng: c.supportsPng, supportsJpg: c.supportsJpg, supportsGif: c.supportsGif, supportsSvg: c.supportsSvg,
                outputFormats: enabledImageFormats(c), defaultOutputFormat: null, // The upstream provider decides when no format was specified.
                ...(c.supportsGif ? { gif: { output_format: 'gif', sizeMultiple: 16, frame_count: { min: 2, max: 64, default: 9 }, frame_duration_ms: { min: 20, max: 2000, default: 200 } } } : {}),
                storageDirectory: '.LLSOAI/openapi-image-generation',
                editEnabled: c.editEnabled, editInput: 'local-file-paths-only', sourcePathsOutsideWorkspace: true, timeoutMs: c.timeoutMs, maxConcurrent: c.maxConcurrent, maxQueue: c.maxQueue,
                maxResponseBytes: c.maxResponseBytes, maxFileBytes: c.maxFileBytes, error: state.error };
        }
        const cwd = await this.workspace(scope.cwd, name === 'openapi_generate_image' || name === 'openapi_edit_image'); const store = new ImageTaskStore(cwd);
        if (name === 'openapi_get_image_task') {
            const local = this.queues.get(cwd)?.visibleTasks(scope.id, []).find(task => task.taskId === args.taskId);
            return withImageSources(cwd, local ?? await store.get(scope.id, String(args.taskId ?? '')));
        }
        if (name === 'openapi_list_images' || name === 'openapi_search_images') {
            const offset = args.offset ?? 0, limit = args.limit ?? 20;
            if (!Number.isSafeInteger(offset) || (offset as number) < 0 || !Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 100) throw new ImageError('IMAGE_ARGUMENT_INVALID');
            const records = await store.list(scope.id);
            let tasks = this.queues.get(cwd)?.visibleTasks(scope.id, records) ?? records;
            if (name === 'openapi_search_images') {
                if (typeof args.query !== 'string' || !args.query.trim() || args.query.trim().length > 1000) throw new ImageError('IMAGE_ARGUMENT_INVALID');
                const query = args.query.trim().toLowerCase(); tasks = tasks.filter(task => task.prompt.toLowerCase().includes(query));
            }
            return { total: tasks.length, offset, limit, items: tasks.slice(offset as number, (offset as number) + (limit as number)) };
        }
        const config = await this.config.read();
        if (!config.enabled) throw new ImageError('IMAGE_CONFIG_REQUIRED');
        const snapshot = await this.config.resolve(config);
        const operation = name === 'openapi_edit_image' ? 'edit' : 'generate';
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
        const size = args.size;
        if (!prompt || prompt.length > 10000 || typeof size !== 'string' || !/^[1-9]\d{0,5}x[1-9]\d{0,5}$/.test(size)) throw new ImageError('IMAGE_ARGUMENT_INVALID');
        const input: ImageSubmission = { prompt, size, operation, ...imageOutputOptions(args, size, config) };
        if (operation === 'edit') {
            if (!config.editEnabled) throw new ImageError('IMAGE_EDIT_DISABLED');
            input.image = await loadLocalImageSources(args.image, scope.cwd, config.maxFileBytes, () => {
                if (this.stopped || !stillCurrent()) throw new ImageError('IMAGE_PERMISSION_DENIED');
            });
        }
        if (this.stopped || !stillCurrent()) throw new ImageError('IMAGE_PERMISSION_DENIED');
        const latest = await this.config.resolve(await this.config.read());
        if (JSON.stringify(latest) !== JSON.stringify(snapshot) || !latest.config.enabled) throw new ImageError('IMAGE_CONFIG_CONFLICT');
        const queue = await this.queue(cwd); queue.configure(config.maxConcurrent, config.maxQueue);
        const task = await queue.submit(scope.id, snapshot, input, async () => {
            if (this.stopped || !stillCurrent()) throw new ImageError('IMAGE_PERMISSION_DENIED');
            if (JSON.stringify(await this.config.resolve(await this.config.read())) !== JSON.stringify(snapshot)) throw new ImageError('IMAGE_CONFIG_CONFLICT');
            if (this.stopped || !stillCurrent()) throw new ImageError('IMAGE_PERMISSION_DENIED');
        });
        return { taskId: task.taskId, status: task.status, createdAt: task.createdAt, completionNotification: 'automatic', pollingRequired: false };
    }
    /**
     * Handle configuration and explicit image actions with the same local/remote URI resolution as auto-open.
     * @param request The bound view's image-only message.
     * @param view The originating conversation binding used to validate task ownership.
     * @returns Completion after saving and scheduling safe CLI refresh, without changing chat model selection.
     */
    public async receive(request: ImageWebviewRequest, view: ImageViewBinding): Promise<void> {
        if (!request || typeof request.requestId !== 'string' || request.requestId.length > 100 || this.stopped) return;
        try {
            if (request.type === 'imageGeneration/configGet') {
                view.post({ type: 'imageGeneration/state', state: await this.config.publicState(), requestId: request.requestId }); return;
            }
            if (request.type === 'imageGeneration/configSave' || request.type === 'imageGeneration/configCheck') {
                if (!vscode.workspace.isTrusted) throw new ImageError('IMAGE_WORKSPACE_REQUIRED');
                if (request.type === 'imageGeneration/configCheck') {
                    await this.config.check(request.input); await this.workspace((await view.scope()).cwd);
                } else { await this.config.save(request.input); await this.broadcast(); }
                view.post({ type: 'imageGeneration/state', state: await this.config.publicState() });
                view.post({ type: 'imageGeneration/saveResult', requestId: request.requestId, ok: true, checked: request.type === 'imageGeneration/configCheck' }); return;
            }
            const scope = await view.scope(); const cwd = await this.workspace(scope.cwd, false); const store = new ImageTaskStore(cwd);
            if (request.type === 'imageGeneration/tasksList') {
                await this.publishTasks(view, scope, request.requestId, true); return;
            }
            if (request.type === 'imageGeneration/imageOpen') {
                if (request.scopeId !== undefined && request.scopeId !== scope.id) throw new ImageError('IMAGE_TASK_NOT_FOUND');
                const file = await store.imagePath(scope.id, request.taskId, request.imageId);
                const uri = await this.imageUri(file);
                if (this.stopped) return;
                if (path.extname(file) === '.svg') await vscode.commands.executeCommand('vscode.openWith', uri, 'default');
                else await vscode.commands.executeCommand('vscode.open', uri);
            }
        } catch (error) { view.post({ type: 'imageGeneration/saveResult', requestId: request.requestId, ok: false, error: imageErrorCode(error), errorDetail: imageErrorDetail(error, 'query') }); }
    }
    /** Ask only when a user closes a chat with accepted work; extension shutdown skips this prompt. */
    public async closing(scope: ImageScope): Promise<void> {
        if (this.stopped) return;
        const queue = this.queues.get(await fs.realpath(scope.cwd)); if (!queue?.hasPending(scope.id)) return;
        const labels = lifecycleLabels[this.manager.getResolvedUiLanguage()] || lifecycleLabels.en;
        const choice = await vscode.window.showWarningMessage(labels.running, { modal: true }, labels.background, labels.stop);
        if (choice === labels.stop) await queue.interruptScope(scope.id);
    }
    /** Stop admissions and schema-refresh timers before draining this host's image-task writes. */
    public async close(): Promise<void> {
        this.stopped = true; if (this.updateTimer) clearTimeout(this.updateTimer);
        if (this.refreshTimer) clearTimeout(this.refreshTimer); this.pendingRefresh.clear(); this.mainRefreshRevision = undefined;
        for (const {timer} of this.retryTimers.values()) clearTimeout(timer); this.retryTimers.clear();
        this.providerSubscription.dispose(); this.config.dispose(); this.views.clear();
        const pendingAtClose = [...this.queues.values()];
        const outcomes = await Promise.allSettled(pendingAtClose.map(queue => queue.close())); this.queues.clear(); this.calls.clear();
        if (outcomes.some(outcome => outcome.status === 'rejected')) throw new ImageError('IMAGE_STORAGE_FAILED');
    }
}
