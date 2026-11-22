/** @file Skip only duplicate extension confirmation for built-in browser MCP tools; retain other authorization paths. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';

installVscodeStub({ values: { claudeCodeConfigHelper: {} } });
const vscode = require('vscode') as typeof import('vscode');
const { BROWSER_FULL_TOOL_PREFIX, BROWSER_TOOL_SCHEMAS, isBuiltinBrowserPermissionTool } = require('../tools') as typeof import('../tools');
const { handleToolPermissionRequest, configureCliEventHandlers } = require('../../chatRuntime/cliEventHandlers') as typeof import('../../chatRuntime/cliEventHandlers');
const lifecycle = require('../../chatRuntime/cliLifecycle') as typeof import('../../chatRuntime/cliLifecycle');
const { routes } = require('../../chatRuntime/routeState') as typeof import('../../chatRuntime/routeState');

/** Similar names and other MCP servers must not inherit the built-in browser exception. */
test('browser confirmation exception uses exact registered server and tool names', () => {
    for (const tool of BROWSER_TOOL_SCHEMAS) assert.equal(isBuiltinBrowserPermissionTool(BROWSER_FULL_TOOL_PREFIX + tool.name), true);
    for (const name of [undefined, null, '', 'browser_open', 'Bash', 'AskUserQuestion', 'mcp__other__browser_open',
        'mcp__llsccaiBrowser__unknown', 'mcp__llsccaiBrowser__browser_open_extra', 'mcp__llsccaiBrowser__browser_open\n',
        'mcp__llsccaiBrowserOther__browser_open', 'mcp__llsccaiBrowser__*']) {
        assert.equal(isBuiltinBrowserPermissionTool(name), false, String(name));
    }
});

/** Main-chat browser approval writes only the original input, without an extension modal or global configuration change. */
test('main browser MCP permissions do not prompt in acceptEdits mode', async t => {
    const previous = routes.normal.adapter;
    const responses: Array<{ id: string; response: any }> = [];
    const configReads: unknown[] = [];
    let modals = 0;
    (vscode.window as any).showWarningMessage = async () => { modals++; return undefined; };
    routes.normal.adapter = { respondToToolPermission: (id: string, response: unknown) => responses.push({ id, response }) } as any;
    t.mock.method(lifecycle, 'getChatCliConfigService', () => ({ getConfig: () => { configReads.push('read'); return { permissionMode: 'acceptEdits' }; } }) as any);
    try {
        for (const [index, tool] of BROWSER_TOOL_SCHEMAS.entries()) {
            const input = { url: 'https://example.invalid/', script: 'return page.title();', forceNew: true };
            await handleToolPermissionRequest({ type: 'tool/permissionRequest', requestId: 'browser-' + index,
                toolName: BROWSER_FULL_TOOL_PREFIX + tool.name, input, rawRequest: {} }, 'normal');
            assert.equal(responses.at(-1)?.id, 'browser-' + index);
            assert.equal(responses.at(-1)?.response.behavior, 'allow');
            assert.equal(responses.at(-1)?.response.updatedInput, input);
            assert.deepEqual(responses.at(-1)?.response.updatedPermissions, []);
        }
        assert.equal(modals, 0);
        assert.equal(configReads.length, 0, 'Browser handling does not alter or depend on the general permission mode');
    } finally { routes.normal.adapter = previous; }
});

/** Other tools still honor the existing reject/cancel behavior, even if their name resembles a browser tool. */
test('main non-browser tools retain extension confirmation and denial', async t => {
    const previous = routes.normal.adapter;
    const responses: any[] = [], prompts: string[] = [];
    routes.normal.adapter = { respondToToolPermission: (_id: string, response: unknown) => responses.push(response) } as any;
    (vscode.window as any).showWarningMessage = async (text: string) => { prompts.push(text); return undefined; };
    configureCliEventHandlers({ showChatToast: async () => {} });
    t.mock.method(lifecycle, 'getChatCliConfigService', () => ({ getConfig: () => ({ permissionMode: 'acceptEdits' }) }) as any);
    try {
        for (const toolName of ['Bash', 'mcp__other__browser_open', 'mcp__llsccaiBrowser__browser_unknown']) {
            await handleToolPermissionRequest({ type: 'tool/permissionRequest', requestId: toolName, toolName, input: {}, rawRequest: {} }, 'normal');
        }
        assert.equal(prompts.length, 3);
        assert.ok(responses.every(response => response.behavior === 'deny'));
    } finally { routes.normal.adapter = previous; }
});
