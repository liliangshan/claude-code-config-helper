/** @file Sending performance regressions: transient drafts, cancellation fences and atomic submitted checkpoints. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { EditorConversationStore, type EditorConversation } from '../store';
installVscodeStub({ values: {} });
const { EditorChatRuntime } = require('../runtime') as typeof import('../runtime');
const { EditorContinuation } = require('../continuation') as typeof import('../continuation');
const { LlsTaskService } = require('../../llsTask/service') as typeof import('../../llsTask/service');
const { LeftChatSession } = require('../leftSession') as typeof import('../leftSession');

/** Yield only to queued microtasks and I/O callbacks; no polling of real work or model calls. */
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

/** Create production queue/send methods with deterministic fake storage and no CLI/network side effects. */
function fixture() {
    const owner = Object.create(EditorChatRuntime.prototype) as any;
    const saves: Array<() => void> = [], posts: any[] = [], sent: string[] = [];
    const data = { conversationId: 'fixture', cwd: '/fixture', settings: {}, messages: [], draft: { text: '', attachments: [] }, revision: 0 };
    const manager = { getResolvedUiLanguage: () => 'en' } as import('../../configManager').ConfigManager;
    const service = new LlsTaskService(manager);
    Object.assign(owner, { data, wakeupQueue: [], closed: false, busy: false, restarting: false, sendInProgress: false, sendEpoch: 0,
        generation: 1, draftRevision: 0, settingsQueue: Promise.resolve(), manager, service,
        requestIdentities: new Map(), recovery: { beginTurn: () => ({}), cancelRecovery() {} }, notificationRuns: { begin() {}, unknown() {}, end() {} },
        relay: { active: false, compactionFailures: { reset() {} } }, continuation: new EditorContinuation(service), background: new Set(),
        post: (message: unknown) => posts.push(message), ensureCli: async () => {},
        store: { save: () => new Promise<void>(resolve => saves.push(resolve)) },
        adapter: { sendUserMessage: async (prompt: string) => { sent.push(prompt); } },
        stopProcess: async () => { owner.generation++; }
    });
    const left = Object.create(LeftChatSession.prototype) as any;
    Object.assign(left, { runtime: owner, operations: Promise.resolve(), cancelEpoch: 0 });
    return { owner, left, saves, posts, sent };
}

test('one hundred input events stay in memory and sending creates exactly one checkpoint', async () => {
    const f = fixture();
    await Promise.all(Array.from({ length: 100 }, (_, index) => f.left.receive({ type: 'editorSession/draft', text: 'draft-' + index, attachments: [] })));
    assert.equal(f.saves.length, 0); assert.equal(f.owner.data.draft.text, 'draft-99'); assert.equal(f.owner.data.revision, 0);
    const send = f.left.receive({ type: 'user/send', text: 'final submitted text', attachments: [] });
    await tick();
    assert.equal(f.saves.length, 1); assert.equal(f.sent.length, 0);
    assert.equal(f.posts.filter(item => item.type === 'message/append').length, 2);
    f.saves[0](); await send;
    assert.deepEqual(f.sent, ['final submitted text']);
});

test('left cancellation bypasses an in-flight checkpoint and never resumes the cancelled stdin write', async () => {
    const f = fixture();
    const send = f.left.receive({ type: 'user/send', text: 'not executed', attachments: [] }); await tick();
    const cancel = f.left.receive({ type: 'user/cancel' }); await tick();
    assert.equal(f.saves.length, 2, 'Cancellation reached its own checkpoint without waiting for the send checkpoint');
    assert.equal(f.owner.sendEpoch, 1); assert.equal(f.owner.busy, false);
    assert.ok(f.posts.some(item => item.type === 'chat/running' && item.running === false));
    f.saves[0](); f.saves[1](); await Promise.all([send, cancel]);
    assert.deepEqual(f.sent, []);
});

test('cancellation invalidates sends queued before admission and leaves another conversation untouched', async () => {
    const f = fixture(), other = fixture();
    f.owner.service.markWorkflowCreationPending();
    other.owner.service.markWorkflowCreationPending();
    let release!: () => void;
    f.left.operations = new Promise<void>(resolve => { release = resolve; });
    const send = f.left.receive({ type: 'user/send', text: 'queued', attachments: [] });
    const cancel = f.left.receive({ type: 'user/cancel' }); await tick();
    assert.equal(f.saves.length, 1); f.saves[0](); await cancel;
    release(); await send;
    assert.deepEqual(f.sent, []); assert.equal(f.owner.data.messages.length, 0);
    assert.equal(other.owner.sendEpoch, 0); assert.equal(other.saves.length, 0);
    assert.equal(f.owner.service.hasPendingWorkflowCreation(), false);
    assert.equal(other.owner.service.hasPendingWorkflowCreation(), true);
});

test('cancellation during CLI readiness cannot create a submitted checkpoint or restart sending', async () => {
    const f = fixture(); let release!: () => void;
    f.owner.ensureCli = () => new Promise<void>(resolve => { release = resolve; });
    const send = f.left.receive({ type: 'user/send', text: 'waiting', attachments: [] }); await tick();
    const cancel = f.left.receive({ type: 'user/cancel' }); await tick();
    f.saves[0](); await cancel; release(); await send;
    assert.equal(f.saves.length, 1); assert.deepEqual(f.sent, []);
});

test('save failure restores the current draft and stopped UI without executing or auto-retrying', async () => {
    const f = fixture(); f.owner.store.save = async () => { throw new Error('fixture disk failure'); };
    await assert.rejects(f.left.receive({ type: 'user/send', text: 'keep me', attachments: [{ path: '/fixture/file.ts', name: 'file.ts' }] }), /fixture disk failure/);
    assert.deepEqual(f.sent, []); assert.equal(f.owner.busy, false); assert.equal(f.owner.sendInProgress, false);
    assert.equal(f.owner.data.draft.text, 'keep me'); assert.equal(f.owner.data.draft.attachments.length, 1);
    assert.ok(f.posts.some(item => item.type === 'chat/running' && item.running === false));
});

test('a newer in-memory draft survives a late send failure', async () => {
    const f = fixture(); let reject!: (error: Error) => void;
    f.owner.store.save = () => new Promise<void>((_resolve, fail) => { reject = fail; });
    const sending = f.left.receive({ type: 'user/send', text: 'old submitted text', attachments: [] }); await tick();
    await f.left.receive({ type: 'editorSession/draft', text: 'new unsent text', attachments: [] });
    reject(new Error('disk failure'));
    await assert.rejects(sending, /disk failure/);
    assert.equal(f.owner.data.draft.text, 'new unsent text');
    assert.equal(f.posts.some(item => item.type === 'editorSession/mode'), false);
});

test('every durable checkpoint omits drafts without mutating live text or losing submitted messages', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'lls-transient-draft-'));
    const value: EditorConversation = { version: 1, conversationId: randomUUID(), cwd, title: 'fixture', createdAt: 1, updatedAt: 1, revision: 1,
        lastRunState: 'idle', settings: { normalModel: 'p/m', taskFlowModel: '', compactionModel: '', reasoningEffort: 'auto', permissionMode: 'acceptEdits', subagentsEnabled: false, autoCompactEnabled: false, codePreviewEnabled: false, cacheTtl: 'default' },
        messages: [{ id: 'sent', role: 'user', text: 'already submitted', segments: [], createdAt: 1 }], draft: { text: 'UNSENT_PRIVATE', attachments: [{ path: '/UNSENT_ATTACHMENT' }] } };
    const store = new EditorConversationStore(cwd, value.conversationId);
    try {
        await store.acquire();
        for (const state of ['idle', 'running', 'interrupted', 'closed'] as const) {
            value.revision++; value.lastRunState = state;
            await store.save(value);
            const raw = await fs.readFile(path.join(cwd, '.LLSOAI/editor-sessions', value.conversationId, 'meta.json'), 'utf8');
            assert.doesNotMatch(raw, /UNSENT/); assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(raw), 'draft'), false); assert.match(raw, /already submitted/);
            assert.equal(value.draft?.text, 'UNSENT_PRIVATE');
            assert.equal((await store.load()).lastRunState, state);
        }
    } finally { await store.release(); await fs.rm(cwd, { recursive: true, force: true }); }
});
