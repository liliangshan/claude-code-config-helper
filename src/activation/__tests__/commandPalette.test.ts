/** @file Verify palette discoverability separately from compatibility command registration and dispatch. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {test} from 'node:test';
import {COMMANDS} from '../../constants';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';

const aliases = [COMMANDS.newProvider, COMMANDS.editProviderItem, COMMANDS.deleteProviderItem,
    COMMANDS.setCurrentModel, COMMANDS.clearCurrentModel, COMMANDS.importConfig, COMMANDS.exportConfig];
const internal = [...aliases, COMMANDS.refreshProviders, COMMANDS.testSimulateEnter];
const settings = [COMMANDS.openConfigPanel, COMMANDS.openGlobalSharedSettings, COMMANDS.openWorkspaceSharedSettings];

/** Without an explicit commandPalette rule VS Code shows a contributed command by default. */
test('R34 only genuine settings entry points are discoverable among the audited commands', () => {
    type Menu = {command: string; when?: string};
    const manifest = JSON.parse(readFileSync(resolve(__dirname, '../../../package.json'), 'utf8')).contributes;
    const palette: Menu[] = manifest.menus.commandPalette;
    const listed = (id: string) => manifest.commands.some((c: Menu) => c.command === id);
    const visible = (id: string) => {
        const rules = palette.filter(entry => entry.command === id);
        return listed(id) && (!rules.length || rules.some(entry => entry.when !== 'false'));
    };
    assert.deepEqual(internal.filter(visible), []);
    for (const id of internal) assert.ok(listed(id), `missing compatibility ID ${id}`);
    for (const id of settings) assert.ok(visible(id), `missing settings entry ${id}`);
});

/** Exercise registered handlers in memory. The manual-input command stops at a stubbed handoff. */
test('R34 hidden IDs remain callable and settings aliases focus the real settings entry', async t => {
    installVscodeStub({values:{}});
    const vscode = require('vscode');
    const handlers = new Map<string, () => unknown>();
    vscode.commands = {
        registerCommand(id: string, handler: () => unknown) {
            handlers.set(id, handler);
            return {dispose: () => handlers.delete(id)};
        },
        async executeCommand(id: string) {
            assert.equal(id, COMMANDS.openConfigPanel, 'unexpected command dispatch');
            return handlers.get(id)!();
        }
    };
    const paster = require('../../llsTask/paster') as typeof import('../../llsTask/paster');
    const handoff = t.mock.method(paster, 'prepareExternalPrompt', async () => {});
    const runtime = require('../../runtime') as typeof import('../../runtime');
    const {registerAllCommands} = require('../commands') as typeof import('../commands');
    let focused = 0;
    t.mock.method(runtime, 'getConfigViewProvider', () => ({focus: async () => { focused++; }}));
    const context = {subscriptions: []} as unknown as import('vscode').ExtensionContext;
    registerAllCommands(context);
    t.after(() => { for (const d of context.subscriptions) d.dispose(); });
    for (const id of [...internal, ...settings]) assert.equal(typeof handlers.get(id), 'function', id);
    for (const id of aliases) await handlers.get(id)!();
    assert.equal(focused, aliases.length);
    assert.equal(handoff.mock.callCount(), 0);
    await handlers.get(COMMANDS.testSimulateEnter)!();
    assert.equal(handoff.mock.callCount(), 1);
});
