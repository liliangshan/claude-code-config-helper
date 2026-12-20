/**
 * Chat 用户消息发送链路、附件处理与工作区文件跳转。
 *
 * 拆分自 extension.ts：把「用户输入 → 组装 prompt → 投递给 CLI」这条主链路，
 * 以及围绕它的附件采集（编辑器选区 / 文件选择器 / Webview 上传）、图片段构建、
 * 工作区文件引用跳转收敛到一个模块。
 *
 * 依赖方向：本模块位于 routeState / cliLifecycle / chatSession 之上，
 * 仍留在 extension.ts 的上层协作函数（路由切换、自愈计时、专家子回合）
 * 通过 {@link configureChatMessaging} 注入，避免反向 import 造成循环依赖。
 */
import * as vscode from 'vscode';
import { fileURLToPath } from 'node:url';
import * as path from 'path';
import * as os from 'os';
import { realpath } from 'node:fs/promises';

import type { ChatComposerAttachment, ChatMessage, ChatRoute, ChatSegment, WebviewToExtension } from '../chat/protocol';
import { needsReview, recordResend, resendTarget, ResendStage, retireTurn, type ResendStatus } from './resendStage';
import { cacheAttachmentRow } from '../chatQueue/attachmentProjection';
import type { MainResend } from '../chatQueue/mainHost';
import {bindNativeSend} from './nativeHistoryBinding';
import { getRecoveryAdapterIdentity, requestRecoveryController } from './selfHealing';
import { Logger } from '../logger';
import { trackConversationSend } from '../remoteWorkspace/activity';
import { mainRemoteToken, hasMainRemoteToken, bindMainOutputCommand } from '../remoteWorkspace/mainToken';
import { readClipboardImage } from './clipboardImages';
import { bindImageSources, witnessPreview } from '../cloudStorage/sourcePaths';
import { getCliProcessForRoute } from './routeState';
import { getChatViewHost } from '../runtime';
import { AutoContinueScheduler } from '../llsTask/autoContinue';
import { ensureChatCliStarted, stopMainCliTurn } from './cliLifecycle';
import { beginRecoveryTurn, bindRecoveryAdapter, getInitialAdapterSession } from './selfHealing';
import { admitMainSend, type MainLease } from '../chatQueue/mainAdmission';
import type { RecoveryContext } from './requestRecovery';
import type { CliWriteObserver } from '../chat/cli/types';
import { randomUUID } from 'node:crypto';
/** 为适配器实例分配稳定身份，重建后自动隔离。 */
const recoveryAdapterIds = new WeakMap<object, string>();
import {
    appendAssistantSegments,
    appendLocalChatMessage,
    chatSessionState,
    createActiveAssistantMessage,
    extractPlainTextFromSegments,
    finishActiveAssistantMessage,
    getTokenBudgetServiceRef,
    truncateMainSession, buildAssistantMessage, flushPersistedChatSession, MAX_HISTORY_BYTES,
    schedulePersistChatSession
} from './chatSession';
import { CLAUDE_COMPACT_COMMAND } from '../relay/tokenBudget/service';
import { mainCompactionFailures } from '../relay/compactionFailure';
import { getSessionIdForRoute, noteCliTurn } from './routeState';
import { mainComposerRunID, chatCliCancelState, chatRouteState, getStreamAdapterForRoute, hiddenCliResponseTurnsByRoute } from './routeState';
import type { UpstreamTimeoutKind } from '../relay/upstreamTimeouts';

/** chatMessaging 需要但仍留在 extension.ts 的协作函数集合。 */
export interface ChatMessagingDeps {
    /** 打开（必要时创建）内置 Chat 面板。 */
    openBuiltInChat: () => Promise<void>;
    /** 切换当前活动路由。 */
    switchChatRoute: (route: ChatRoute, reason: string) => Promise<void>;
    /** 提交后启动 Relay 命中等待计时器。 */
    armHttpExpectation: (prompt: string) => void;
    /** 清除 Relay 命中等待计时器。 */
    clearHttpExpectation: (reason: string) => void;
    /** 取消自愈流程排队中的静默重发任务。 */
    cancelPendingResend: (reason: string) => void;
    /** 向 Webview 推送轻提示。 */
    showChatToast: (level: 'info' | 'success' | 'warn' | 'error', text: string) => Promise<void>;
}

/** 已注入的协作函数集合，未装配前访问会抛错。 */
let deps: ChatMessagingDeps | undefined;

/** 装配 chatMessaging 依赖，必须在 activate 早期调用一次。 */
export function configureChatMessaging(value: ChatMessagingDeps): void {
    deps = value;
}

/** 读取已装配的依赖，未装配时抛出明确错误便于定位装配顺序问题。 */
function requireDeps(): ChatMessagingDeps {
    if (!deps) throw new Error('chatMessaging 尚未装配');
    return deps;
}

/** Webview 粘贴/拖放二进制文件写入的临时目录名。 */
const CHAT_UPLOAD_TEMP_DIR = 'lls-ccai-chat-uploads';

/** 单个 Webview 上传文件允许的最大大小，避免异常剪贴板内容撑爆扩展进程。 */
const MAX_CHAT_UPLOAD_BYTES = 20 * 1024 * 1024;

/** 上游超时自动 Continue 的冷却窗口，防止抖动时连续重发。 */
const UPSTREAM_TIMEOUT_CONTINUE_COOLDOWN_MS = 30_000;

/** 上游转发卡死后自动续发的固定英文提示。 */
const UPSTREAM_TIMEOUT_CONTINUE_PROMPT = 'Continue';

/** 编辑器附件与超时续写的可变状态（容器可变字段，避免导出可变 let）。 */
const messagingState: {
    /** 最近一次有效的 Chat 当前编辑器上下文，焦点进入 Webview 时用于保留默认文件。 */
    lastEditorAttachment?: ChatComposerAttachment;
    /** 上一次触发自动 Continue 的时间戳，用于冷却判断。 */
    lastUpstreamTimeoutContinueAt: number;
} = { lastUpstreamTimeoutContinueAt: 0 };

/** Last submitted default per host (including an explicit clear); invalidate only its own failed attempt. */
const editorDeliveries = new WeakMap<NonNullable<ReturnType<typeof getChatViewHost>>, {attachment?: ChatComposerAttachment}>();

/** Compare the fields sent by buildEditorAttachment, not transient cursor columns on an empty selection. */
function sameEditorAttachment(a?: ChatComposerAttachment, b?: ChatComposerAttachment): boolean {
    return a === b || (!!a && !!b && a.path === b.path && a.name === b.name && a.startLine === b.startLine
        && a.endLine === b.endLine && a.startColumn === b.startColumn && a.endColumn === b.endColumn
        && a.selectedText === b.selectedText);
}

/**
 * 打开 VS Code 文件选择器并把选中文件以 @path 形式填充到输入框。
 */
export async function selectChatContextFiles(): Promise<ChatComposerAttachment[]> {
    const uris = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: true,
        openLabel: '添加到 Chat 上下文'
    });
    return (uris ?? []).map(uri => ({ path: uri.fsPath, name: path.basename(uri.fsPath) }));
}

/** Fill the main composer using the same context picker the queue editor uses. */
export async function pickChatContextFiles(): Promise<void> {
    const attachments = await selectChatContextFiles();
    if (!attachments.length) return;
    await getChatViewHost()?.postMessage({ type: 'composer/addAttachments', attachments, focus: true });
}

/**
 * 保存 Webview 粘贴/拖放上传的二进制文件，并把真实临时文件路径回填到输入框附件。
 *
 * @param message file/uploadBlob 协议消息。
 */
export async function saveChatUploadedBlob(message: Extract<WebviewToExtension, { type: 'file/uploadBlob' }>): Promise<void> {
    try {
        const safeName = sanitizeUploadFileName(message.name, message.mime);
        const size = Number.isFinite(message.size) ? message.size : 0;
        if (size < 0 || size > MAX_CHAT_UPLOAD_BYTES) throw new Error(`文件过大：${size} bytes`);
        const bytes = Buffer.from(message.base64 || '', 'base64');
        if (bytes.byteLength > MAX_CHAT_UPLOAD_BYTES) throw new Error(`文件过大：${bytes.byteLength} bytes`);
        const tempRoot = vscode.Uri.file(path.join(os.tmpdir(), CHAT_UPLOAD_TEMP_DIR));
        await vscode.workspace.fs.createDirectory(tempRoot);
        const target = vscode.Uri.joinPath(tempRoot, `${Date.now()}-${safeName}`);
        await vscode.workspace.fs.writeFile(target, bytes);
        await getChatViewHost()?.postMessage({
            type: 'composer/replaceAttachment',
            clientId: message.clientId,
            attachment: { path: target.fsPath, name: message.displayName || safeName },
            focus: true
        });
        await requireDeps().showChatToast('success', `已添加图片：${safeName}`);
    } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        Logger.error(`保存 Chat 上传文件失败：${detail}`);
        await getChatViewHost()?.postMessage({ type: 'composer/clipboardImagesResult', results: [{ clientId: message.clientId }] });
        await requireDeps().showChatToast('error', `保存粘贴图片失败：${detail}`);
    }
}

/**
 * 读取用户粘贴的 HTML 图片并回填附件，不把下载失败留成永久占位。
 * @param message 本次粘贴图片来源；宿主重新校验数量、来源和图片内容。
 * @returns 全部图片处理及结果回传完成。
 */
export async function importChatClipboardImages(message: Extract<WebviewToExtension, { type: 'file/importClipboardImages' }>): Promise<void> {
    if (!Array.isArray(message.images)) return;
    const images = message.images.slice(0, 5);
    const results: Array<{ clientId: string; attachment?: ChatComposerAttachment }> = [];
    // 串行下载，避免同一次大批粘贴放大内存与网络占用。
    for (const item of images) {
        if (!item || typeof item.clientId !== 'string' || item.clientId.length > 200) continue;
        try {
            const image = await readClipboardImage(item.src);
            const tempRoot = vscode.Uri.file(path.join(os.tmpdir(), CHAT_UPLOAD_TEMP_DIR));
            await vscode.workspace.fs.createDirectory(tempRoot);
            const target = vscode.Uri.joinPath(tempRoot, `pasted-web-${randomUUID()}${image.extension}`);
            await vscode.workspace.fs.writeFile(target, image.bytes);
            results.push({ clientId: item.clientId, attachment: { path: target.fsPath, name: image.mime.slice(6).toUpperCase() } });
        } catch {
            // 不记录带签名的 URL 或响应正文。
            Logger.warn('网页粘贴图片读取失败：格式、地址、权限或下载限制不满足');
            results.push({ clientId: item.clientId });
        }
    }
    await getChatViewHost()?.postMessage({ type: 'composer/clipboardImagesResult', results });
}

/**
 * 清理 Webview 上传文件名，防止路径穿越并在缺少扩展名时按 MIME 补齐。
 *
 * @param name Webview 传入的文件名。
 * @param mime 文件 MIME 类型。
 * @returns 可安全拼接到临时目录中的文件名。
 */
export function sanitizeUploadFileName(name: string, mime: string): string {
    const extensionByMime: Record<string, string> = {
        'image/png': '.png',
        'image/jpeg': '.jpg',
        'image/jpg': '.jpg',
        'image/gif': '.gif',
        'image/webp': '.webp',
        'image/bmp': '.bmp',
        'image/tiff': '.tiff'
    };
    const fallbackExtension = extensionByMime[mime.toLowerCase()] ?? '.bin';
    const fallbackName = `pasted-image-${new Date().toISOString().replace(/[:.]/g, '-')}${fallbackExtension}`;
    const baseName = path.basename(String(name || fallbackName)).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').trim();
    const safeName = baseName || fallbackName;
    if (path.extname(safeName)) return safeName;
    return `${safeName}${fallbackExtension}`;
}

/**
 * 将当前活动编辑器中的本地文件和选区作为 Chat 默认上下文附件发送给 Webview。
 *
 * 逻辑参考 Claude Code：优先使用 activeTextEditor；当焦点进入 Webview 导致 activeTextEditor 为空、
 * 但仍有可见编辑器时，保留上一次上下文，避免默认文件被误清空。
 * @param options 事件刷新只发变化；若合并期间焦点进入 Webview，仍可读取刚才的可见编辑器。
 *                不传参数时强制重发，供页面 ready 或会话恢复使用。
 */
export async function postActiveEditorAttachmentToChat(options: {onlyIfChanged?: boolean; previousEditor?: vscode.TextEditor} = {}): Promise<void> {
    const active = vscode.window.activeTextEditor;
    const previous = options.previousEditor;
    const editor = active?.document.uri.scheme === 'file' ? active
        : previous && vscode.window.visibleTextEditors.includes(previous) ? previous : undefined;
    if (editor?.document.uri.scheme === 'file') messagingState.lastEditorAttachment = buildEditorAttachment(editor);
    else if (!vscode.window.visibleTextEditors.length) messagingState.lastEditorAttachment = undefined;

    const attachment = messagingState.lastEditorAttachment;
    const host = getChatViewHost();
    if (!host) return;
    const last = editorDeliveries.get(host);
    if (options.onlyIfChanged && last && sameEditorAttachment(last.attachment, attachment)) return;
    const attempt = {attachment};
    editorDeliveries.set(host, attempt);
    let delivered = false;
    try {
        delivered = await host.postMessage({type:'composer/defaultAttachment', attachment});
    } finally {
        if (!delivered && editorDeliveries.get(host) === attempt) editorDeliveries.delete(host);
    }
}

/**
 * 将 VS Code Selection 序列化为日志友好的普通对象。
 *
 * @param selection VS Code 当前选区。
 * @returns 适合 JSON.stringify 的选区对象。
 */
export function serializeSelection(selection: vscode.Selection): Record<string, unknown> {
    return {
        start: { line: selection.start.line, character: selection.start.character },
        end: { line: selection.end.line, character: selection.end.character },
        isEmpty: selection.isEmpty,
        isReversed: selection.isReversed
    };
}

/**
 * 从活动编辑器构造 Claude Code 风格的当前文件/选区上下文。
 *
 * @param editor 当前活动文本编辑器。
 * @returns 带文件路径、光标行或选区信息的默认上下文附件。
 */
export function buildEditorAttachment(editor: vscode.TextEditor): ChatComposerAttachment {
    const selection = editor.selection;
    const attachment: ChatComposerAttachment = {
        path: editor.document.uri.fsPath,
        name: path.basename(editor.document.uri.fsPath),
        startLine: selection.start.line + 1,
        endLine: selection.isEmpty ? selection.start.line + 1 : selection.end.line + 1
    };
    if (!selection.isEmpty) {
        attachment.startColumn = selection.start.character;
        attachment.endColumn = selection.end.character;
        attachment.selectedText = editor.document.getText(selection);
    }
    return attachment;
}

/**
 * 将输入文本和附件合并为发送给 CLI 的提示词。
 *
 * @param text 用户输入的自然语言内容。
 * @param attachments 输入框附带的上下文文件。
 * @returns 包含 @file 引用的完整提示词。
 */
export function buildPromptWithAttachments(text: string, attachments?: ChatComposerAttachment[], privateCopies = false): string {
    const uniqueKeys = new Set<string>();
    const uniqueAttachments: ChatComposerAttachment[] = [];
    for (const item of attachments ?? []) {
        if (!item?.path) continue;
        const key = formatAttachmentForPrompt(item);
        if (uniqueKeys.has(key)) continue;
        uniqueKeys.add(key);
        uniqueAttachments.push(item);
    }
    const attachmentText = uniqueAttachments.map((item) => {
        const reference = formatAttachmentForPrompt(item);
        return `@${privateCopies && /\s/.test(reference) ? JSON.stringify(reference) : reference}`;
    }).join(' ');
    return [attachmentText, text.trim()].filter(Boolean).join('\n\n');
}

/**
 * 为用户本地消息构造展示片段，图片附件会额外转为可直接渲染的 data URL。
 *
 * 发送给 Claude CLI 的真实 prompt 仍保持 `@file` 文本引用；本函数只影响 Webview
 * 本地回显，让用户确认自己刚刚发出的截图/图片确实被提取到了。
 *
 * @param prompt 已合成的发送给 CLI 的 prompt 文本。
 * @param attachments 用户随消息发送的附件。
 * @returns 可用于 ChatMessage 的片段列表。
 */
export async function buildUserDisplaySegments(prompt: string, attachments?: ChatComposerAttachment[], privateCopies = false): Promise<ChatSegment[]> {
    const segments: ChatSegment[] = [{ kind: 'markdown', text: prompt }];
    for (const attachment of attachments ?? []) {
        const image = await buildImageSegmentFromAttachment(attachment, !privateCopies);
        if (image) segments.push(image);
        else if (privateCopies) segments.push({kind:'fileRef',text:attachment.name || '附件'});
    }
    return segments;
}

/**
 * Read only bounded image previews; oversized previews keep the original CLI file reference without inline bytes.
 *
 * @param attachment 用户输入框附件。
 * @returns 图片可读时返回 image 片段；非图片或读取失败时返回 undefined。
 */
export async function buildImageSegmentFromAttachment(attachment: ChatComposerAttachment, exposePath = true): Promise<ChatSegment | undefined> {
    if (!attachment?.path) return undefined;
    const mediaType = getImageMediaTypeFromPath(attachment.path);
    if (!mediaType) return undefined;
    try {
        const uri = vscode.Uri.file(attachment.path);
        const limit = 4 * 1024 * 1024;
        const info = await vscode.workspace.fs.stat(uri);
        if (info.size > limit) return exposePath ? { kind: 'fileRef', filePath: attachment.path, text: attachment.name || path.basename(attachment.path) } : undefined;
        const bytes = await vscode.workspace.fs.readFile(uri);
        if (bytes.byteLength > limit) return exposePath ? { kind: 'fileRef', filePath: attachment.path, text: attachment.name || path.basename(attachment.path) } : undefined;
        if (exposePath && vscode.workspace.isTrusted) {
            // Queued copies have separate, host-only evidence. Never attribute their private paths.
            try { witnessPreview(attachment, await realpath(uri.fsPath), bytes); }
            catch { /* A missing origin must not suppress an otherwise valid preview. */ }
        }
        return {
            kind: 'image',
            imageUrl: `data:${mediaType};base64,${Buffer.from(bytes).toString('base64')}`,
            mediaType,
            alt: attachment.name || path.basename(attachment.path),
            ...(exposePath ? {filePath:attachment.path} : {})
        };
    } catch (err) {
        if (exposePath) Logger.warn(`读取 Chat 图片附件失败：${attachment.path} :: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
    }
}

/**
 * 根据文件扩展名推断图片 MIME 类型。
 *
 * @param filePath 图片文件路径。
 * @returns 支持的图片 MIME；非图片扩展名返回 undefined。
 */
export function getImageMediaTypeFromPath(filePath: string): string | undefined {
    switch (path.extname(filePath).toLowerCase()) {
        case '.png':
            return 'image/png';
        case '.jpg':
        case '.jpeg':
            return 'image/jpeg';
        case '.gif':
            return 'image/gif';
        case '.webp':
            return 'image/webp';
        case '.bmp':
            return 'image/bmp';
        case '.tif':
        case '.tiff':
            return 'image/tiff';
        default:
            return undefined;
    }
}

/**
 * 将附件格式化为 Claude Code 风格的 @file#line 引用。
 *
 * @param attachment Chat 输入框上下文附件。
 * @returns 适合放入 prompt 的文件引用路径。
 */
export function formatAttachmentForPrompt(attachment: ChatComposerAttachment): string {
    const filePath = formatPathForPrompt(attachment.path);
    if (attachment.startLine && attachment.endLine && attachment.startLine !== attachment.endLine) {
        return `${filePath}#${attachment.startLine}-${attachment.endLine}`;
    }
    if (attachment.startLine) return `${filePath}#${attachment.startLine}`;
    return filePath;
}

/**
 * 尽量把文件路径格式化为 workspace 相对路径，保持提示词简洁。
 *
 * @param filePath 待格式化的绝对路径或文件名。
 * @returns 适合放入 prompt 的路径文本。
 */
export function formatPathForPrompt(filePath: string): string {
    const folders = vscode.workspace.workspaceFolders ?? [];
    for (const folder of folders) {
        const relative = path.relative(folder.uri.fsPath, filePath);
        if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) return relative;
    }
    return filePath;
}

/**
 * 打开 Webview 文件引用指向的 workspace 内文件。
 *
 * @param filePath Webview 传回的相对或绝对文件路径。
 * @param line 可选 1-based 起始行号。
 * @param endLine 可选 1-based 结束行号。
 * @param cwd 会话工作目录，未指定时按工作区根目录查找。
 * @param markdown 仅 Markdown 链接按 URI 规则解码；普通文件名保留百分号。
 */
export async function openWorkspaceFileReference(filePath: string, line?: number, endLine?: number, cwd?: string, markdown = false): Promise<void> {
    const uri = await resolveWorkspaceFileUri(filePath, cwd, markdown);
    if (path.extname(uri.fsPath).toLowerCase() === '.mp4') {
        await vscode.commands.executeCommand('vscode.open', uri, { preview: true, viewColumn: vscode.ViewColumn.One });
        return;
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    const selection = typeof line === 'number' && line > 0
        ? new vscode.Range(line - 1, 0, Math.max((endLine ?? line) - 1, line - 1), 0)
        : undefined;
    await vscode.window.showTextDocument(doc, {
        preview: true,
        viewColumn: vscode.ViewColumn.One,
        selection
    });
}

/**
 * 将 Webview 传入的文件路径解析为 workspace allowlist 内 URI。
 *
 * @param filePath Webview 传回的不可信路径。
 * @returns 通过校验且存在的文件 URI。
 * @throws 路径危险、无 workspace、越界或文件不存在时抛出错误。
 */
export async function resolveWorkspaceFileUri(filePath: string, cwd?: string, markdown = false): Promise<vscode.Uri> {
    if (!filePath || /^(?:javascript|command|data):/i.test(filePath)) {
        throw new Error('拒绝打开不安全的文件路径');
    }
    // Preserve literal percent signs, but decode valid URI escapes exactly once (including encoded traversal before containment checks).
    const encoded = filePath.replace(/%(?![0-9a-f]{2})/gi, '%25');
    let localPath: string;
    try { localPath = /^file:\/\//i.test(filePath) ? fileURLToPath(encoded) : markdown ? decodeURIComponent(encoded) : filePath; }
    catch { throw new Error('文件链接编码无效，未打开文件'); }
    if (localPath.includes('\0')) throw new Error('文件路径无效');
    const normalizedInput = localPath.replace(/\\/g, path.sep);
    const folders = vscode.workspace.workspaceFolders;
    const candidates = buildWorkspaceFileCandidates(normalizedInput, folders);
    if (!folders || folders.length === 0) {
        throw new Error('当前没有 workspace，无法校验文件引用');
    }
    for (const inputCandidate of candidates) {
        for (const folder of folders) {
            const root = folder.uri.fsPath;
            const candidate = path.resolve(cwd || root, inputCandidate);
            if (!isPathInside(candidate, root)) continue;
            const uri = vscode.Uri.joinPath(folder.uri, ...path.relative(root, candidate).split(path.sep));
            try {
                const stat = await vscode.workspace.fs.stat(uri);
                if (!(stat.type & vscode.FileType.File)) continue;
                // On the filesystem served by this host, check the resolved file too (including symlinked parents).
                if (uri.scheme === 'file' || (uri.scheme === 'vscode-remote' && vscode.env.remoteName)) {
                    const [actual, actualRoot] = await Promise.all([realpath(uri.fsPath), realpath(root)]);
                    if (!isPathInside(actual, actualRoot)) continue;
                }
                return uri;
            } catch {
                // Try the remaining workspace-owned candidates; never fall back to an unchecked URI.
            }
        }
    }
    throw new Error(`文件不存在或不在 workspace 内：${filePath}`);
}

/**
 * 构造 Webview 文件引用的候选路径列表。
 *
 * 某些模型或 Markdown 解析链路会把 macOS/Linux 绝对路径 `/Users/a/b.ts`
 * 误写成 `Users/a/b.ts`，少了开头的根斜杠。这里会在安全校验前补充一个
 * `/${input}` 候选；后续仍会经过 workspace allowlist 判断，避免因为自动补斜杠
 * 打开工作区外文件。
 *
 * 同时，如果当前 workspace 根路径去掉开头 `/` 后正好是输入路径前缀，也会生成
 * 对应的绝对候选，解决 `Users/.../workspace/src/a.ts` 这类缺斜杠引用。
 *
 * @param normalizedInput 已把反斜杠归一化后的用户输入路径。
 * @param folders 当前 workspace folders，可能为空。
 * @returns 去重后的候选路径列表，第一项始终是原始归一化输入。
 */
export function buildWorkspaceFileCandidates(
    normalizedInput: string,
    folders: readonly vscode.WorkspaceFolder[] | undefined
): string[] {
    const candidates: string[] = [normalizedInput];
    const addCandidate = (candidate: string): void => {
        if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
    };
    if (!path.isAbsolute(normalizedInput) && !normalizedInput.startsWith(`.${path.sep}`)) {
        addCandidate(`${path.sep}${normalizedInput}`);
    }
    for (const folder of folders ?? []) {
        let rootWithoutLeadingSlash = folder.uri.fsPath;
        while (rootWithoutLeadingSlash.startsWith(path.sep)) {
            rootWithoutLeadingSlash = rootWithoutLeadingSlash.slice(path.sep.length);
        }
        if (rootWithoutLeadingSlash && normalizedInput.startsWith(rootWithoutLeadingSlash)) {
            addCandidate(`${path.sep}${normalizedInput}`);
        }
    }
    return candidates;
}

/**
 * 判断目标路径是否位于 workspace 根目录内。
 *
 * @param target 待判断绝对路径。
 * @param root workspace 根目录绝对路径。
 * @returns target 在 root 内或等于 root 时返回 true。
 */
export function isPathInside(target: string, root: string): boolean {
    const relative = path.relative(root, target);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** 发送前等待在途压缩的单轮等待时长；每轮到期后重新检查在途状态再决定是否继续等。 */
const SEND_WAIT_COMPACTION_ROUND_MS = 60_000;

/** 发送前等待在途压缩的总时长兜底；慢模型压缩很久也不放行，只防止彻底卡死。 */
const SEND_WAIT_COMPACTION_MAX_MS = 60 * 60_000;

/**
 * 发送新消息前，若当前会话有压缩在途则一直等待其结束。
 *
 * 只要压缩没有明确失败就持续等待：每轮等 {@link SEND_WAIT_COMPACTION_ROUND_MS}，
 * 到期后重新检查在途标记（其中包含失真复位逻辑），仍在途则继续下一轮，
 * 直到收到 finished / failed、标记被复位或累计超过 {@link SEND_WAIT_COMPACTION_MAX_MS}。
 * 这样 CLI 排队、慢模型生成摘要都不会被单轮超时误判放行。
 *
 * `/compact` 指令本身不等待（它就是压缩流程的一部分）。等待期间压缩摘要请求
 * 命中 Relay 会清掉调用方先前登记的看门狗，因此可见消息在等待结束后重新登记一次。
 *
 * @param text 即将发送的文本，用于识别压缩指令与重新登记看门狗。
 * @param hidden 是否为隐藏内部消息；隐藏消息不登记看门狗。
 */
async function waitForCompactionBeforeSend(text: string, hidden: boolean, signal?: AbortSignal): Promise<void> {
    if (text.trim() === CLAUDE_COMPACT_COMMAND) return;
    const service = getTokenBudgetServiceRef();
    if (!service) return;
    const sessionId = getSessionIdForRoute('normal');
    if (!sessionId || !service.isCompactionInFlight(sessionId)) return;
    if (!hidden && signal) await requireDeps().showChatToast('info', '正在压缩上下文，本条消息尚未发给 CLI。可点击停止取消等待。');
    const startedAt = Date.now();
    Logger.info(`[compact] 压缩在途，暂缓发送新消息：session=${sessionId}`);
    let result: 'success' | 'failed' | 'timeout' | 'skipped' = 'timeout';
    while (Date.now() - startedAt < SEND_WAIT_COMPACTION_MAX_MS) {
        signal?.throwIfAborted();
        result = await service.waitForCompactionSettled(sessionId, SEND_WAIT_COMPACTION_ROUND_MS, signal);
        if (result !== 'timeout') break;
        if (!service.isCompactionInFlight(sessionId)) { result = 'skipped'; break; }
        Logger.info(`[compact] 压缩仍在进行，继续等待：session=${sessionId}, elapsed=${Math.round((Date.now() - startedAt) / 1000)}s`);
    }
    Logger.info(`[compact] 压缩等待结束（${result}，耗时 ${Math.round((Date.now() - startedAt) / 1000)}s），继续发送新消息`);
    if (!hidden) requireDeps().armHttpExpectation(text);
}

/**
 * 通过 stream-json CLI 适配器发送用户消息。
 *
 * taskFlow 路由复用 normal CLI 进程（仅模型不同），因此适配器与隐藏回合计数
 * 统一挂在 normal 一路；forceRoute 指定本次发送的逻辑路由。只有可见发送才同步切换界面。
 * 显式新提交解除本会话的压缩失败锁；CLI 内部重试不会经过此入口。
 *
 * @param text 用户输入文本。
 * @param options 可选路由、恢复身份及自动通知的投递前守卫；守卫失败不创建新回合。
 */
export async function sendUserMessageToCli(text: string, options: MainSendOptions = {}): Promise<void> {
    const lease = admitMainSend(options.queueLease, options.queueContinuation, options.recovery, options.resend?.ticket);
    const release = trackConversationSend(mainRemoteToken);
    try { await sendUserMessageToCliOwned(text, options, lease); } finally { release(); }
}

interface MainSendOptions {
    userRow?: ChatMessage;
    resend?: {ticket:symbol; stage:ResendStage; assistant:ChatMessage; verify?:()=>Promise<void>};
    observe?: CliWriteObserver; composerInput?: string; hidden?: boolean; suppressResponse?: boolean; forceRoute?: ChatRoute;
    recovery?: Readonly<RecoveryContext>; signal?: AbortSignal; beforeSend?: () => Promise<void>; isTargetCurrent?: () => boolean;
    sourceAttachments?: readonly ChatComposerAttachment[];
    fileInput?:import('../fileAssistant/host').FileInput;
    fileDispatch?:import('../chatQueue/model').Dispatch;
    remoteCommandId?: string; queueLease?: MainLease; queueContinuation?: boolean;
}

/** Prepare the shared physical normal CLI, fencing asynchronous work before the real transport call. */
async function sendUserMessageToCliOwned(text: string, options: MainSendOptions, lease?:MainLease): Promise<void> {
    if ((await import('../setup/gate')).isCliUpdateInProgress()) throw new Error('CLI update in progress');
    // 压缩在途时先等它结束再发：任务流续推、自愈重发、超时 Continue 都走这里，
    // 若不拦截，新请求会与压缩摘要请求并发，压缩结果也可能被新一轮覆盖。
    await waitForCompactionBeforeSend(text, options.hidden === true, options.signal);
    options.signal?.throwIfAborted();
    if (options.isTargetCurrent && !options.isTargetCurrent()) throw new Error('Automatic notification target changed');
    if (options.recovery && getSessionIdForRoute('normal') !== options.recovery.sessionId) throw new Error('Recovery session changed');
    if (options.beforeSend) {
        await ensureChatCliStarted();
        await options.beforeSend();
    }
    chatCliCancelState.requested = false;
    bindMainOutputCommand(options.remoteCommandId);
    if (!options.resend) chatSessionState.activeAssistantMessageId = undefined;

    const route = options.forceRoute ?? chatRouteState.active;
    const outgoingText = text;
    // taskFlow 复用 normal CLI，进程与适配器均挂在 normal 路由下。
    const cliRoute: ChatRoute = 'normal';
    const hidden = options.hidden === true;
    if (options.forceRoute && !hidden) {
        await requireDeps().switchChatRoute(options.forceRoute, 'force-route');
    }

    const suppressResponse = options.suppressResponse === true;
    if (suppressResponse) hiddenCliResponseTurnsByRoute[cliRoute] += 1;

    const assistantMessage = hidden ? undefined : options.resend?.assistant ?? await createActiveAssistantMessage(route);
    if (assistantMessage && hasMainRemoteToken(options.remoteCommandId)) {
        assistantMessage.remoteCommandId = options.remoteCommandId;
    }
    try {
        await ensureChatCliStarted();
        const adapter = getStreamAdapterForRoute(cliRoute);
        if (!adapter) {
            throw new Error(`${cliRoute} Chat CLI adapter 未就绪`);
        }
        options.signal?.throwIfAborted();
        if (options.recovery && getSessionIdForRoute('normal') !== options.recovery.sessionId) throw new Error('Recovery session changed');
        if (options.isTargetCurrent && !options.isTargetCurrent()) throw new Error('Automatic notification target changed');
        if (options.resend?.verify) await options.resend.verify();
        const start = () => {
            options.signal?.throwIfAborted();
            if (adapter !== getStreamAdapterForRoute(cliRoute) || (options.isTargetCurrent && !options.isTargetCurrent())) throw new Error('发送目标已改变');
            admitMainSend(lease, false, undefined, options.resend?.ticket);
            if (!options.recovery && (text.trim() !== CLAUDE_COMPACT_COMMAND || options.queueLease || options.resend)) {
                let cliInstanceId = recoveryAdapterIds.get(adapter);
                if (!cliInstanceId) { cliInstanceId = randomUUID(); recoveryAdapterIds.set(adapter, cliInstanceId); }
                const identity = beginRecoveryTurn({ sessionId: getInitialAdapterSession(adapter) ?? '', cliInstanceId, route, originalPrompt: outgoingText, deliveryState: 'unknown' },lease?.id);
                bindRecoveryAdapter(adapter, identity);
                if (options.resend) {
                    options.resend.stage.begin(identity);
                    requestRecoveryController.setBlocked(identity,'resend-write',true);
                }
                if (lease) { lease.owner = identity; lease.terminal = undefined; }
            } else if (options.recovery) {
                bindRecoveryAdapter(adapter, options.recovery);
                if (lease) { lease.owner = options.recovery; lease.terminal = undefined; }
            }
            // Only an admitted composer submission gets fresh retries. Workflow continuations,
            // hidden messages, image notifications and recovery must not refresh their own budget.
            if (options.composerInput !== undefined && !options.queueContinuation && !options.recovery) AutoContinueScheduler.beginUserTurn();
            const turn = lease ? Symbol('main CLI turn') : undefined;
            if (lease && turn) {
                lease.reply = assistantMessage ? {message:assistantMessage,turn} : undefined;
                if (assistantMessage) lease.trackAssistant?.(assistantMessage,turn);
            }
            noteCliTurn(1, options.composerInput);
            if (lease) lease.runId = mainComposerRunID();
            if (!options.recovery) { mainCompactionFailures.reset(getSessionIdForRoute(cliRoute)); mainCompactionFailures.reset(''); }
            else if (requestRecoveryController.isManualAttempt(options.recovery)) {
                // Unlock the failed summary only for the explicitly retried session at the final send fence.
                mainCompactionFailures.reset(options.recovery.sessionId);
            }
            const sourceOwner = getCliProcessForRoute(cliRoute);
            if (sourceOwner) bindImageSources(sourceOwner, options.sourceAttachments);
            const user=options.queueLease?.user ?? options.userRow;
            if (sourceOwner?.fileChannel) {
                const run=mainComposerRunID();
                const input=!hidden && !suppressResponse && !options.resend && !options.recovery && !options.queueContinuation
                    && options.fileInput?.area==='main' && (!options.fileInput.text || options.fileInput.text===options.composerInput) ? options.fileInput : undefined;
                sourceOwner.fileChannel.begin(input,options.remoteCommandId ?? user?.id ?? '',()=>
                    !!run && run===mainComposerRunID() && sourceOwner===getCliProcessForRoute(cliRoute)
                    && adapter===getStreamAdapterForRoute(cliRoute) && !chatCliCancelState.requested && !lease?.stopping
                    && !options.signal?.aborted && (options.isTargetCurrent?.() ?? true), options.fileDispatch);
            }
            const owner=getRecoveryAdapterIdentity(adapter);
            const confirmed=user && assistantMessage && owner && !options.recovery && !options.queueContinuation && !options.resend
                && chatSessionState.messages.includes(user) && chatSessionState.messages.includes(assistantMessage)
                ? bindNativeSend(user,assistantMessage,owner.turnId) : undefined;
            const observe:CliWriteObserver|undefined=confirmed ? phase=>{
                if(phase==='confirmed')confirmed();
                options.observe?.(phase);
            } : options.observe;
            return adapter.sendUserMessage(outgoingText, observe, turn).catch(error => { noteCliTurn(-1, '', false); throw error; });
        };
        if (options.queueLease) await options.queueLease.write(start); else await start();
    } catch (err) {
        if (suppressResponse) hiddenCliResponseTurnsByRoute[cliRoute] = Math.max(0, hiddenCliResponseTurnsByRoute[cliRoute] - 1);
        const message = err instanceof Error ? err.message : String(err);
        if (!hidden && !options.resend) {
            const visible=options.queueLease?.user?.privateAttachmentPrompt ? '附件发送失败，请检查附件和会话。' : `\n发送到 CLI 失败：${message}\n`;
            await appendAssistantSegments([{ kind: 'error', text:visible }], true);
        }
        throw err;
    }
}

/** 在原会话继续，禁止复用会截断历史的用户重发路径。 */
export async function submitRecoveryMessage(context: Readonly<RecoveryContext>, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!context.sessionId || getSessionIdForRoute('normal') !== context.sessionId) throw new Error('Original recovery session unavailable');
    const manualCompact = requestRecoveryController.isManualAttempt(context) && context.originalPrompt.trim() === CLAUDE_COMPACT_COMMAND;
    const text = context.deliveryState === 'not_sent' || manualCompact ? context.originalPrompt : 'Continue from the interrupted request using existing tool results. Do not repeat completed operations.';
    await sendUserMessageToCli(text, { recovery: context, signal, remoteCommandId: hasMainRemoteToken(mainRemoteToken.commandId) ? mainRemoteToken.commandId : undefined });
}

/**
 * 向内置 Chat 追加用户消息并立即发送到 CLI。
 *
 * @param text 用户消息文本。
 * @param options 发送选项；`forceRoute` 用于任务流等需要显式指定路由的入口。
 */
export async function appendUserMessageAndSend(
    text: string,
    options: { forceRoute?: ChatRoute; isTargetCurrent?: () => boolean; observe?: CliWriteObserver; queueContinuation?:boolean } = {}
): Promise<void> {
    admitMainSend(undefined, options.queueContinuation);
    await requireDeps().openBuiltInChat();
    if (options.isTargetCurrent && !options.isTargetCurrent()) return;
    const userRow=await appendLocalChatMessage('user', text);
    await sendUserMessageToCli(text, {...options,userRow});
}
/**
 * 向 CLI 发送内部消息，不在内置 Chat 中追加用户气泡。
 *
 * @param text 内部消息文本。
 * @param route 本次投递的逻辑目标；省略时取调用瞬间的路由，不改变界面选择。
 * @returns 本次发送完成；启动或写入失败时向调用方传递错误，不重发。
 */
export async function sendHiddenUserMessageToCli(text: string, route: ChatRoute = chatRouteState.active): Promise<void> {
    await ensureChatCliStarted();
    await sendUserMessageToCli(text, { hidden: true, forceRoute: route });
}

/**
 * 将文本填充到内置 Chat 输入框，供用户编辑后手动发送。
 *
 * @param text 需要填充的文本。
 * @param focus 是否聚焦输入框。
 */
export async function fillBuiltInChatComposer(text: string, focus: boolean): Promise<void> {
    await requireDeps().openBuiltInChat();
    await getChatViewHost()?.postMessage({ type: 'composer/fill', text, focus });
}

/**
 * 上游超时仅记录诊断；请求级故障证据由 Relay outcome 上报，等待 CLI 最终状态。
 * 不立即发送 Continue，避免与原生重试并发。
 *
 * @param kind 超时类型。
 */
export async function handleUpstreamTimeoutAutoContinue(kind: UpstreamTimeoutKind): Promise<void> {
    Logger.info(`[request-recovery] 上游超时，等待 CLI 原生重试结束：kind=${kind}`);
}

/** Main-only resend. A confirmed transport write, not stopping the previous run, commits the display cut. */
export async function handleUserResend(row:ChatMessage, edited:string|undefined, requestId:string, target:string,
    reservation:MainResend, current:()=>boolean, unavailable?:()=>void):Promise<ResendStatus> {
    const rows=chatSessionState.messages, index=rows.indexOf(row), host=getChatViewHost();
    const original=cacheAttachmentRow(row);
    const text=edited===undefined ? original.text ?? extractPlainTextFromSegments(original.segments) : edited;
    if (!host || !current() || row.role!=='user' || index<0 || typeof text!=='string' || (!text.trim() && !original.privateAttachmentPrompt)
        || Buffer.byteLength(text)>MAX_HISTORY_BYTES || needsReview(target)) return 'rejected';
    const sourceView=host.getRemoteOfficeTarget();
    const stage=new ResendStage(MAX_HISTORY_BYTES);
    const assistant=buildAssistantMessage();
    let journaled=false, attempted=false, confirmed=false, committed=false;
    const sameSource=()=>rows===chatSessionState.messages && rows[index]===row
        && target===resendTarget(row.id,chatSessionState.cwd,chatSessionState.sessionId,chatSessionState.remoteTargetEpoch);
    try {
        const id=`msg-${randomUUID()}`;
        const resolve=async()=>{
            try { return await reservation.attachments(id); }
            catch(error){if(original.privateAttachmentPrompt && current())unavailable?.();throw error;}
        };
        const resolved=await resolve();
        const attachments=resolved?.files;
        if(!current() || (original.privateAttachmentPrompt && !attachments?.length))return 'rejected';
        const prompt=buildPromptWithAttachments(text,attachments,true);
        const segments=await buildUserDisplaySegments(text,attachments,true);
        if(!current())return 'rejected';
        const user:ChatMessage={id,role:'user',text,segments,createdAt:Date.now(),route:chatRouteState.active,
            ...(resolved?{privateAttachmentPrompt:true as const,attachmentBinding:resolved.binding}:{})};
        const remote=await import('../remoteWorkspace/mainRuntime');
        if(!current())return 'rejected';
        await recordResend(target,requestId,'pending');journaled=true;
        await reservation.transfer(valid=>stopMainCliTurn(valid,()=>{
            chatCliCancelState.requested=true;
            requireDeps().clearHttpExpectation('user_resend');
            requireDeps().cancelPendingResend('user_resend');
        },()=>remote.interruptMainRemote('stopped')));
        if(!reservation.canWrite() || !sameSource())throw Error('STALE_TARGET');
        retireTurn(reservation.owner);
        const verify=resolved?async()=>{
            const checked=await resolve();
            if(!checked || checked.binding.digest!==resolved.binding.digest || !sameSource() || !reservation.canWrite()) throw Error('RESEND_ATTACHMENT');
        }:undefined;
        await sendUserMessageToCli(prompt,{composerInput:text,sourceAttachments:attachments,
            resend:{ticket:reservation.ticket,stage,assistant,verify},isTargetCurrent:reservation.canWrite,
            observe:phase=>{
                if(phase==='attempted'){
                    if(!reservation.valid() || !sameSource())throw Error('STALE_TARGET');
                    attempted=true;
                }else if(phase==='confirmed')confirmed=true;
            }});
        if(!confirmed || !attempted || !sameSource())throw Error('RESEND_UNCERTAIN');
        // Do not yield between retiring the suffix and installing both new rows. No cache
        // flush, output event or Webview delivery can observe an empty intermediate state.
        const sameSourceView=()=>host===getChatViewHost() && host.getRemoteOfficeTarget()===sourceView;
        const sameView=sameSourceView() && current();
        truncateMainSession(index,{user,assistant});
        committed=true;
        const retained=chatSessionState.messages;
        const stillHere=()=>chatSessionState.messages===retained && retained.includes(assistant);
        // A replacement renderer needs a fresh projection, not an old-generation truncation.
        const sent=sameView && await host.postMessage({type:'messages/truncate',fromIndex:index,fromId:row.id,resendRequestId:requestId});
        if((!sent || !sameSourceView()) && stillHere())await getChatViewHost()?.postMessage({type:'session/init',messages:retained,replace:true,cliPath:''});
        await stage.drain(stillHere);
        if(stage.overflow && stillHere())await requireDeps().showChatToast('warn','部分早到输出超出显示上限，请核对会话。');
        if(stillHere())await flushPersistedChatSession();
        await recordResend(target,requestId,'confirmed');
        return 'confirmed';
    } catch {
        if(committed){
            schedulePersistChatSession();
            await requireDeps().showChatToast('warn','消息已发送，显示或保存未完成，请核对会话，勿重复发送。').catch(()=>{});
            return 'confirmed';
        }
        const status=attempted?'unknown':'rejected';
        if(stage.started)requireDeps().cancelPendingResend('resend_not_confirmed');
        if(journaled)await recordResend(target,requestId,status).catch(()=>{});
        return status;
    } finally {
        if(!committed)stage.discard();
        else {
            await stage.drain(()=>chatSessionState.messages.includes(assistant)).catch(()=>{});
            const adapter=getStreamAdapterForRoute('normal'), owner=adapter && getRecoveryAdapterIdentity(adapter);
            if(owner && stage.matches(owner))requestRecoveryController.setBlocked(owner,'resend-write',false);
        }
    }
}
