/** @file Execute actual shared Webview functions to verify lazy tool bodies and history state preservation. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
const source = readFileSync(resolve(__dirname, '../../../media/chat/main.js'), 'utf8');

/** Minimal DOM retains the production card's click callbacks and visibility state. */
class Element {
    public className = ''; public textContent = ''; public type = '';
    public dataset: Record<string, string> = {};
    public children: Element[] = [];
    public handlers: Record<string, () => void> = {};
    public attributes: Record<string, string> = {};
    public classList = {
        toggle: (name: string) => { const values = new Set(this.className.split(' ')); const add = !values.has(name); if (add) values.add(name); else values.delete(name); this.className = [...values].join(' '); return add; }
    };
    /** Append literal child elements, never parse provider HTML. */
    public appendChild(value: Element): Element { this.children.push(value); return value; }
    /** Retain ARIA state for assertion. */
    public setAttribute(key: string, value: string): void { this.attributes[key] = value; }
    /** Retain handlers so test clicks execute the real implementation. */
    public addEventListener(event: string, action: () => void): void { this.handlers[event] = action; }
}

/** Extract a complete production function using its neighboring documentation boundary. */
function extract(name: string): string {
    const start = source.indexOf('    function ' + name + '(');
    const end = source.indexOf('\n    /**', start);
    assert.ok(start >= 0 && end > start); return source.slice(start, end);
}

test('thousands of collapsed tools never construct output until each explicit expansion', () => {
    let bodies = 0;
    const sandbox = { historyReplayMode: true, document: { createElement: () => new Element() }, tryParseJSON: () => undefined,
        sanitizeToolClassName: () => 'read', pickToolStatusIcon: () => 'ok', createChatToolIcon: () => new Element(),
        buildToolSummaryText: () => 'Read fixture', pickToolStatusLabel: () => 'Done',
        renderToolBody: () => { bodies++; }, updateClaudeTodoStatus() {} };
    const render = runInNewContext(extract('appendToolCard') + '\nappendToolCard;', sandbox);
    const container = new Element();
    for (let i = 0; i < 5830; i++) render(container, { id: String(i), tool: { name: 'Read', status: 'success', input: { file_path: '/fixture' }, resultText: 'output' } });
    assert.equal(bodies, 0);
    const button = container.children[0].children[0];
    button.handlers.click(); assert.equal(bodies, 1); assert.equal(button.attributes['aria-expanded'], 'true');
    button.handlers.click(); button.handlers.click(); assert.equal(bodies, 1);
    assert.match(source, /newNode\.ensureToolBody\(\)/);
    assert.match(source, /node\.ensureToolBody\(\)/);
});

test('duplicate initialization skips the deep copy and history navigation keeps running/recovery untouched', () => {
    const start = source.indexOf("            case 'session/init':"), end = source.indexOf("            case 'request/usage':", start);
    const block = source.slice(start + "            case 'session/init':".length, end);
    let clones = 0, running = 0, recovery = 0, appended = 0;
    const context: any = { lastSessionInitSignature: 'same', currentCliPath: '/kept', currentCliStatus: 'running', currentCliDetail: '', renderedMessagesCache: [], historyReplayMode: false,
        message: { messages: [{ id: 'same', role: 'assistant', segments: [] }], historyOnly: true, historyPosition: 'older' },
        updateRequestRecoveryStatus: () => { recovery++; }, setChatRunning: () => { running++; }, updateCliStatusText() {},
        buildSessionInitSignature: () => 'same', cloneMessagesForCache: (value: unknown) => { clones++; return value; },
        messagesEl: { querySelector: () => ({}), scrollTop: 100 }, findIncrementalInitStart: () => -1,
        chatClipboard: { reset() {} }, renderEmptyState() {}, syncClaudeTodoFromMessages() {}, appendMessage: () => { appended++; },
        finalizeHistoryReplayAskUser() {}, forceScrollToBottomSettled() {}, syncSessionInitSignatureFromDom() {} };
    runInNewContext('do {' + block + '} while(false);', context);
    assert.equal(clones, 0); assert.equal(appended, 0);
    context.message.replace = true;
    runInNewContext('do {' + block + '} while(false);', context);
    assert.equal(clones, 1); assert.equal(appended, 1); assert.equal(running, 0); assert.equal(recovery, 0);
    assert.equal(context.currentCliPath, '/kept'); assert.equal(context.messagesEl.scrollTop, 0);
});
