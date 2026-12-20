/** @file Allowlisted display-only tool paths; never inspect commands, nested inputs or file contents. */
import type { ChatSegment } from '../chat/protocol';
import { FILE_TOOL,fileArguments } from '../fileAssistant/bridge';
import { sharePath } from '../fileAssistant/source';
import { safeToolResult } from './toolResult';

export const TOOL_PATH_LIMIT = 1024;
export const TOOL_PATH_COUNT = 8;
const PATH_FIELDS = ['file_path', 'filePath', 'notebook_path', 'notebookPath', 'path', 'paths', 'directory', 'directory_path', 'directoryPath', 'file', 'filename'];

/** Accept bounded single-line local paths, including Windows drives, but never URLs or active URI schemes. */
function plainPath(value: string): boolean {
    return value.trim().length > 0 && value.length <= TOOL_PATH_LIMIT
        && !/[\u0000-\u001f\u007f-\u009f\u{2028}\u{2029}\u{202a}-\u{202e}\u{2066}-\u{2069}]/u.test(value)
        && (!/^[a-z][a-z0-9+.-]*:/i.test(value.trim()) || /^[a-z]:[\\/]/i.test(value.trim()));
}

/** Extract only explicit top-level path fields, redact credentials, deduplicate and cap metadata without filesystem access. */
export function transcriptToolPaths(segment: ChatSegment, secrets: string[] = []): string[] {
    const input = segment.tool?.input;
    if (segment.kind !== 'tool' || segment.thinking || !input || typeof input !== 'object' || Array.isArray(input)) return [];
    if (segment.tool?.name===FILE_TOOL) {
        try {
            if (!fileArguments(input)) return [];
            const name=sharePath(input.file_path).split('/').pop()!;
            const safe=safeToolResult(name,secrets,180);
            return !safe.truncated && safe.text===name ? [name] : [];
        } catch {return [];}
    }
    const paths = new Set<string>();
    for (const key of PATH_FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
        const field = (input as Record<string, unknown>)[key];
        for (const value of Array.isArray(field) ? field.slice(0, TOOL_PATH_COUNT) : [field]) {
            if (typeof value !== 'string' || !plainPath(value)) continue;
            const safe = safeToolResult(value, secrets, TOOL_PATH_LIMIT);
            if (!safe.truncated && plainPath(safe.text)) paths.add(safe.text);
            if (paths.size >= TOOL_PATH_COUNT) return [...paths];
        }
    }
    return [...paths];
}
