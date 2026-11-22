/** @file Physical folder-boundary regressions for main chat workspace ownership. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { mainWorkspaceOwner } from '../workspaceOwner';

/** The CLI can work in any real child of the same root, never an adjacent or separately opened workspace. */
test('workspace ownership is stable under cd, independent of root order, and rejects physical escapes', async t => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'remote-workspace-owner-')));
    t.after(() => fs.rm(tmp, { recursive: true, force: true }));
    const root = path.join(tmp, 'tools'), sibling = root + '-other', child = path.join(root, 'extension');
    await fs.mkdir(child, { recursive: true }); await fs.mkdir(sibling);
    assert.equal(mainWorkspaceOwner([root], root, child), root);
    assert.equal(mainWorkspaceOwner([root], child, root), root);
    assert.equal(mainWorkspaceOwner([root], child), root);
    for (const roots of [[root, child], [child, root]]) {
        assert.equal(mainWorkspaceOwner(roots, child, child), child);
        assert.equal(mainWorkspaceOwner(roots, root, child), '');
    }
    assert.equal(mainWorkspaceOwner([root], root, sibling), '');
    assert.equal(mainWorkspaceOwner([root], sibling, root), '');
    assert.equal(mainWorkspaceOwner([root], root, path.join(root, 'missing')), '');
    assert.equal(mainWorkspaceOwner([], child), '');
    const link = path.join(root,'link');
    await fs.symlink(sibling, link, 'junction');
    assert.equal(mainWorkspaceOwner([root], root, link), '');
    await fs.unlink(link); await fs.symlink(child, link, 'junction');
    assert.equal(mainWorkspaceOwner([root], root, link), root);
});
