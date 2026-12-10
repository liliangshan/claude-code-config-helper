/** @file VS Code 診斷資料整理純函式。 */

import { posix, win32 } from 'node:path';

/** VS Code 診斷嚴重性。 */
export type RawDiagSeverity = 'error' | 'warning' | 'information' | 'hint';

/** 原始診斷資料。 */
export interface RawDiag {
    /** 檔案絕對路徑。 */
    filePath: string;
    /** 診斷嚴重性。 */
    severity: RawDiagSeverity;
    /** 診斷訊息。 */
    message: string;
    /** 起始列，1-based。 */
    line: number;
    /** 起始欄，1-based。 */
    character: number;
    /** 診斷來源。 */
    source?: string;
    /** 診斷代碼。 */
    code?: string;
}

/** get_errors 工具回傳結果。 */
export interface GetErrorsResult {
    /** 摘要文字。 */
    summary: string;
    /** 是否因數量過多被截斷。 */
    truncated: boolean;
    /** 總診斷數量。 */
    total: number;
    /** 錯誤數量。 */
    errors: number;
    /** 警告數量。 */
    warnings: number;
    /** 已回傳的診斷明細。 */
    diagnostics: RawDiag[];
}

/** get_errors 選項。 */
export interface GetErrorsOptions {
    /** 指定要保留的絕對或工作區相對檔案路徑。 */
    filePaths?: readonly string[];
    /** 工作區根目錄，用於相對路徑過濾。 */
    workspaceRoots?: readonly string[];
    /** 最大回傳診斷數。 */
    limit?: number;
}

/** Raised only for a caller-correctable file filter; never contains paths or provider errors. */
export class DiagnosticFilterError extends Error {}

/** 預設最大回傳診斷數。 */
const DEFAULT_DIAGNOSTIC_LIMIT = 10;

/** 嚴重性排序權重。 */
const SEVERITY_ORDER: Record<RawDiagSeverity, number> = {
    error: 0,
    warning: 1,
    information: 2,
    hint: 3
};

/** 建立空集合 get_errors 結果。 */
export function emptyErrorResult(): GetErrorsResult {
    return {
        summary: 'No VS Code diagnostics found.',
        truncated: false,
        total: 0,
        errors: 0,
        warnings: 0,
        diagnostics: []
    };
}

/** 依過濾、排序與截斷規則整理 VS Code 診斷結果。 */
export function buildGetErrorsResult(rawDiagnostics: readonly RawDiag[], options: GetErrorsOptions = {}): GetErrorsResult {
    const limit = Number.isFinite(options.limit) && Number(options.limit) > 0 ? Math.floor(Number(options.limit)) : DEFAULT_DIAGNOSTIC_LIMIT;
    const roots = options.workspaceRoots ?? [];
    const { filters, relative } = normalizeFileFilters(options.filePaths, roots);
    const filtered = filters.size > 0
        ? rawDiagnostics.filter(diag => filters.has(normalizePath(diag.filePath)))
        : [...rawDiagnostics];
    const sorted = filtered.sort(compareDiagnostics);
    const diagnostics = sorted.slice(0, limit);
    const errors = filtered.filter((diag) => diag.severity === 'error').length;
    const warnings = filtered.filter((diag) => diag.severity === 'warning').length;
    const truncated = filtered.length > diagnostics.length;
    const scope = relative && roots.length > 1 ? ' Relative filters apply to all workspace folders; use an absolute path to select one folder.' : '';
    if (filtered.length === 0) {
        const result = emptyErrorResult();
        return { ...result, summary: result.summary + scope };
    }
    return {
        summary: buildSummary(filtered.length, errors, warnings, truncated, diagnostics.length) + scope,
        truncated,
        total: filtered.length,
        errors,
        warnings,
        diagnostics
    };
}

/** 建立診斷摘要文字。 */
function buildSummary(total: number, errors: number, warnings: number, truncated: boolean, returned: number): string {
    const base = `Found ${total} VS Code diagnostic${total === 1 ? '' : 's'} (${errors} error${errors === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'}).`;
    return truncated ? `${base} Showing first ${returned}.` : base;
}

/** 比較兩筆診斷的顯示順序。 */
function compareDiagnostics(a: RawDiag, b: RawDiag): number {
    return SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
        || a.filePath.localeCompare(b.filePath)
        || a.line - b.line
        || a.character - b.character
        || a.message.localeCompare(b.message);
}

/** Expand a relative filter against every open folder; absolute filters always name exactly one file. */
function normalizeFileFilters(filePaths: readonly string[] | undefined, roots: readonly string[]): { filters: Set<string>; relative: boolean } {
    const filters = new Set<string>();
    let relative = false;
    for (const filePath of filePaths ?? []) {
        const input = filePath.trim();
        if (!input) continue;
        const key = normalizePath(input);
        if (key.startsWith('/') || /^[a-z]:\//.test(key)) filters.add(key);
        else {
            if (!roots.length) throw new DiagnosticFilterError('Relative file filters require an open workspace folder; use an absolute path.');
            relative = true;
            for (const root of roots) filters.add(normalizePath(`${root.replace(/[\\/]+$/, '')}/${key}`));
        }
    }
    return { filters, relative };
}

/** Normalize dot segments and separators, preserving UNC prefixes and filename case. Only drive letters fold. */
function normalizePath(filePath: string): string {
    const slash = filePath.replace(/\\/g, '/');
    const normalized = /^(?:[a-z]:\/|\/\/[^/])/i.test(slash)
        ? win32.normalize(slash).replace(/\\/g, '/').replace(/^[A-Z](?=:)/, drive => drive.toLowerCase())
        : posix.normalize(slash);
    return normalized.replace(/\/+$/, '') || '/';
}
