/** @file Physical workspace folder lookup. Keep URI origin separate from the host filesystem path. */
import { realpathSync, statSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { WorkspaceFolder } from 'vscode';

/** Compare canonical spellings without case-folding ordinary path components on case-sensitive volumes. */
export function directoryKey(actual: string, platform = process.platform): string {
    return platform === 'win32' ? actual.replace(/^[a-z]:/i, drive => drive.toUpperCase()) : actual;
}
/** Resolve only absolute, existing physical directories. */
export async function physicalDirectory(input: string): Promise<string> {
    if (!path.isAbsolute(input)) throw new Error('WORKSPACE_DIRECTORY_REQUIRED');
    const actual = await fs.realpath(input);
    if (!(await fs.stat(actual)).isDirectory()) throw new Error('WORKSPACE_DIRECTORY_REQUIRED');
    return directoryKey(actual);
}
/** Synchronous counterpart for the main runtime's synchronous ownership getter. */
export function physicalDirectorySync(input: string | undefined): string {
    if (!input || !path.isAbsolute(input)) return '';
    try { const actual = realpathSync.native(input); return statSync(actual).isDirectory() ? directoryKey(actual) : ''; }
    catch { return ''; }
}
/** Only filesystem-backed URI schemes can authorize host filesystem access. */
export function filesystemFolder(folder: WorkspaceFolder): boolean {
    return folder.uri.scheme === 'file' || folder.uri.scheme === 'vscode-remote';
}
/** A filesystem-backed VS Code resource and its validated physical directory on this host. */
export interface FolderRoot { folder: WorkspaceFolder; cwd: string }
/** Resolve folders independently so a broken sibling is never a grant or a window-wide failure. */
export async function folderRoots(folders: readonly WorkspaceFolder[] = []): Promise<FolderRoot[]> {
    const roots = await Promise.all(folders.filter(filesystemFolder).map(async folder => {
        try { return { folder, cwd: await physicalDirectory(folder.uri.fsPath) }; } catch { return undefined; }
    }));
    return roots.filter((item): item is FolderRoot => !!item);
}
/** Find the most specific physical root; a cwd alone cannot disambiguate two URI origins at that root. */
export function owningFolder(roots: readonly FolderRoot[], cwd: string): FolderRoot | undefined {
    let owner: FolderRoot | undefined, ambiguous = false;
    for (const root of roots) {
        // Both paths are physical. A separator boundary keeps prefix lookalikes and case-sensitive siblings distinct.
        const prefix = root.cwd.endsWith(path.sep) ? root.cwd : root.cwd + path.sep;
        if (cwd !== root.cwd && !cwd.startsWith(prefix)) continue;
        if (!owner || root.cwd.length > owner.cwd.length) { owner = root; ambiguous = false; }
        else if (root.cwd.length === owner.cwd.length && (root.folder.uri.scheme !== owner.folder.uri.scheme || root.folder.uri.authority !== owner.folder.uri.authority)) ambiguous = true;
    }
    return ambiguous ? undefined : owner;
}
