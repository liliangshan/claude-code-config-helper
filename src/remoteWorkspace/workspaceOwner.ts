/** @file Canonical VS Code folder ownership for the main remote chat; never derive a grant from a shell path alone. */
import { physicalDirectorySync } from '../sharedFiles/workspaceRoots';
import * as path from 'node:path';

/**
 * Resolve the owning open folder without consulting editor focus or accepting an arbitrary cwd as a grant.
 * A live process' launch directory anchors ownership; its displayed conversation must still be inside
 * the same folder. Nested open workspaces are independent (the nearest root wins).
 * @param roots VS Code workspace folders in this extension host.
 * @param launchCwd Actual launch directory, or the restored session directory before startup.
 * @param sessionCwd Latest directory reported by this conversation; absent before initialization.
 * @returns A canonical root suitable for comparison with the saved binding, or empty on ambiguity/error.
 */
export function mainWorkspaceOwner(roots: readonly string[], launchCwd: string, sessionCwd?: string): string {
    if (!roots.length || !path.isAbsolute(launchCwd) || (sessionCwd && !path.isAbsolute(sessionCwd))) return '';
    try {
        const canonical = roots.map(physicalDirectorySync).filter(Boolean);
        /** Identify the most specific open root containing the physical directory, not a prefix lookalike. */
        const ownerOf = (cwd: string): string => {
            const actual = physicalDirectorySync(cwd);
            if (!actual) return '';
            let owner = '';
            for (const root of canonical) {
                const relative = path.relative(root, actual);
                if (root.length > owner.length && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) owner = root;
            }
            return owner;
        };
        const launchOwner = ownerOf(launchCwd);
        return launchOwner && (!sessionCwd || sessionCwd === launchCwd || ownerOf(sessionCwd) === launchOwner) ? launchOwner : '';
    } catch { return ''; } // Missing, inaccessible or broken symlink: no remote owner.
}
