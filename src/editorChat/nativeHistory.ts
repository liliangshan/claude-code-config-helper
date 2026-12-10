/** @file Resolve and list native history using the independent conversation's saved CLI configuration. */
import type { SessionListItem } from '../chat/protocol';
import { resolveClaudeProjectDir } from '../chatRuntime/chatSession';
import { listNativeHistory } from '../chatRuntime/nativeHistoryList';

/** Resolve the CLI project directory from the owning conversation, not the focused window. */
export function editorProjectHistory(cwd: string, configDir: string): string {
    return resolveClaudeProjectDir(cwd, configDir);
}

/** List all readable native histories, retaining the session ID fallback for an untitled editor conversation. */
export function listEditorNativeHistory(cwd: string, configDir: string): Promise<SessionListItem[]> {
    return listNativeHistory(editorProjectHistory(cwd, configDir), 'editor');
}
