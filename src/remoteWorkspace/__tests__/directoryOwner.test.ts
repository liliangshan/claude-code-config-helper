/** @file Granting, switching and forcing one directory against a scripted controller. All identities are synthetic. */
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({ values: {} });
const client = require('../client') as typeof import('../client');
const owner = require('../directoryOwner') as typeof import('../directoryOwner');
const pairing = require('../hostPairing') as typeof import('../hostPairing');

const copy = owner.ownerCopy('en');
const target = { chatArea: 'main', conversationId: 'main', target: 'main:chat', targetVersion: 4 } as const;
const refused = (code: string, statusCode = 409) => Object.assign(new Error(code), { statusCode });
const task = (state: string, chatArea = 'main') => ({ computer: 'Desk', chatArea, state });
const holder = { computerId: 'desk', computer: 'Desk', relation: 'same', canPair: true, product: 'zonecode' };
const view = (actions: string[], more: object = {}) => ({ code: '', actions, holders: [holder], outstanding: [], confirmation: 'proof-' + actions[0], group: { id: 'group', revision: 2 },
  owner: { bindingId: 'binding', revision: 7, computer: 'Desk', product: 'zonecode' }, ...more });
const busy = (...states: string[]) => view(['force'], { code: 'REVIEW_REQUIRED', outstanding: states.map(state => task(state)) });
const frozen = (revision: string, ...states: string[]) => ({ state: 'frozen', code: states.length ? 'REVIEW_REQUIRED' : '', outstanding: states.map(state => task(state)), outstandingRevision: revision });

type Reply = [route: string, answer: unknown];
/** Answer the listed requests in order and the listed questions in order. Anything else fails the test. */
async function play(t: TestContext, replies: Reply[], answers: Array<string | undefined>) {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'directory-owner-')));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const calls: Array<{ route: string; body: any }> = [], shown: string[] = [], surplus: string[] = [];
  t.mock.method(client, 'remoteRequest', async (_base: string, route: string, body: any, account: any) => {
    const step = route.replace(/^computers\/pc\/host\//, '');
    calls.push({ route: step, body }); assert.equal(account.host.id, 'product');
    // Counted as well: a failed cancellation is ignored on purpose, so an assertion alone would go unnoticed.
    const [expected, answer] = replies.shift() ?? (surplus.push(step), assert.fail('unexpected ' + step));
    assert.ok(expected.endsWith('*') ? step.startsWith(expected.slice(0, -1)) : step === expected, `${step} instead of ${expected}`);
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const next = (text: string, choices: string[]) => {
    shown.push(text);
    if (!answers.length) assert.fail('unexpected question: ' + text);
    const choice = answers.shift();
    if (choice !== undefined && choices.length) assert.ok(choices.includes(choice), `${choice} is not offered: ${choices}`);
    return choice;
  };
  const ui: any = {
    assertActive() {},
    showWarningMessage: async (text: string, options: any, ...choices: string[]) => { assert.equal(options.modal, true); return next(text, choices); },
    showInputBox: async (options: any) => { assert.equal(options.password, true); assert.equal(options.value, undefined); return next(options.prompt, []); },
    showQuickPick: async (choices: string[], options: any) => next(options.title, choices),
  };
  const account: any = { base: 'https://example.invalid/workspace/', userId: 'user', token: 'SYNTHETIC', computer: { id: 'pc', name: 'Editor', identityVersion: 1 }, host: { id: 'product' } };
  const run = () => owner.settleDirectory(account, { cwd, workspacePath: 'file:///fixture/one' }, target, ui, 'en');
  const done = () => { assert.deepEqual(replies, [], 'every expected request was sent'); assert.deepEqual(surplus, [], 'nothing else was sent'); assert.deepEqual(answers, []); };
  return { run, calls, shown, done, steps: () => calls.map(call => call.route.replace(/^(operations\/).*/, '$1*')) };
}

test('a released directory is granted again without another question, with exactly the facts that were read', async t => {
  const r = await play(t, [['directory', view(['authorize'], { holders: [], owner: { bindingId: 'binding', revision: 2, computer: 'Desk', product: 'zonecode' } })], ['authorize', { state: 'committed' }]], []);
  await r.run(); r.done();
  const { operationId, root, ...body } = r.calls[1].body;
  assert.match(operationId, /^[\w-]{16,64}$/);
  assert.equal(root.workspacePath, 'file:///fixture/one'); assert.deepEqual(root, r.calls[0].body.root);
  assert.deepEqual(body, { targets: [target], confirmation: 'proof-authorize', groupId: 'group', groupRevision: 2, bindingId: 'binding', ownerRevision: 2 });
});

test('a switch names the other app and what stays, needs no password, and is only sent after it is confirmed', async t => {
  const cancelled = await play(t, [['directory', view(['transfer'])]], [undefined]);
  await assert.rejects(cancelled.run(), /REMOTE_OFFICE_CANCELLED/); cancelled.done();
  assert.match(cancelled.shown[0], /ZoneCode on “Desk”.*stay where they are/);
  t.mock.restoreAll();
  const r = await play(t, [['directory', view(['transfer'])], ['transfer', { state: 'committed' }]], [copy.switch]);
  await r.run(); r.done();
  assert.equal('password' in r.calls[1].body, false);
  assert.equal(r.calls[1].body.ownerRevision, 7);
  t.mock.restoreAll();
  // An earlier grant without a record has no owner. The holder on this computer names the app then.
  const legacy = await play(t, [['directory', view(['transfer'], { owner: undefined, holders: [{ ...holder, product: 'later-app' }] })], ['transfer', { state: 'committed' }]], [copy.switch]);
  await legacy.run(); legacy.done();
  assert.ok(legacy.shown[0].startsWith(copy.other)); assert.equal(legacy.calls[1].body.bindingId, ''); assert.equal(legacy.calls[1].body.ownerRevision, 0);
});

test('work that starts during the question keeps the directory with its app, and can end there', async t => {
  const r = await play(t, [['directory', view(['transfer'])], ['transfer', refused('REVIEW_REQUIRED')], ['directory', busy('running', 'inflight')], ['directory', view(['transfer'])], ['transfer', { state: 'committed' }]],
    [copy.switch, copy.recheck, copy.switch]);
  await r.run(); r.done();
  assert.equal(r.shown[1], `${copy.busy}\n\n• Desk · Main chat · Running\n• Desk · Main chat · Outcome unknown`);
  assert.notEqual(r.calls[1].body.operationId, r.calls[4].body.operationId, 'a new decision is a new operation');
});

test('forcing needs the password first and then the listed risk; the list that was shown is the one accepted', async t => {
  const r = await play(t, [['directory', busy('running')], ['transfer/force', frozen('one', 'running')], ['recovery/confirm', refused('REVIEW_REQUIRED')], ['operations/*', frozen('two', 'running', 'pending')],
    ['recovery/confirm', { state: 'committed' }]], [copy.force, 'typed-by-the-user', copy.accept, copy.accept]);
  await r.run(); r.done();
  const [, force, first, , second] = r.calls;
  assert.equal(force.body.password, 'typed-by-the-user'); assert.equal(force.body.confirmation, 'proof-force');
  assert.deepEqual([first.body, second.body], ['one', 'two'].map(accept => ({ operationId: force.body.operationId, accept })));
  assert.ok(r.shown[2].endsWith(copy.risk) && r.shown[3].includes('Waiting to run'));
  assert.ok(r.shown.every(text => !text.includes('typed-by-the-user')));
  t.mock.restoreAll();
  // The other app finished while the password was typed. Nothing is left to accept.
  const idle = await play(t, [['directory', busy('running')], ['transfer/force', frozen('none')], ['recovery/confirm', { state: 'committed' }]], [copy.force, 'typed-by-the-user', copy.switch]);
  await idle.run(); idle.done();
  assert.equal(idle.shown[2], copy.idle);
});

test('leaving a forced takeover lets the other app continue at once', async t => {
  for (const [answers, sent] of [[[undefined], []], [[copy.force, undefined], []], [[copy.force, 'typed-by-the-user', undefined], ['transfer/force', 'recovery/cancel']]] as const) {
    const r = await play(t, [['directory', busy('running')], ...(sent.length ? [['transfer/force', frozen('one', 'running')], ['recovery/cancel', { state: 'cancelled' }]] as Reply[] : [])], [...answers]);
    await assert.rejects(r.run(), /REMOTE_OFFICE_CANCELLED/); r.done();
    assert.deepEqual(r.steps(), ['directory', ...sent]);
    if (sent.length) assert.equal(r.calls[2].body.operationId, r.calls[1].body.operationId);
    t.mock.restoreAll();
  }
  // A wrong password suspended nothing. An operation that can no longer be confirmed is cancelled and read again.
  const wrong = await play(t, [['directory', busy('running')], ['transfer/force', refused('ACCOUNT_VERIFY_FAILED', 403)]], [copy.force, 'wrong']);
  await assert.rejects(wrong.run(), /ACCOUNT_VERIFY_FAILED/); wrong.done();
  t.mock.restoreAll();
  const moved = await play(t, [['directory', busy('running')], ['transfer/force', { ...frozen('one', 'running'), code: 'STALE_OWNER' }], ['recovery/cancel', { state: 'cancelled' }], ['directory', view(['authorize'])], ['authorize', { state: 'committed' }]],
    [copy.force, 'typed-by-the-user']);
  await moved.run(); moved.done();
});

test('a lost reply is looked up once and never sent again', async t => {
  const lost = refused('REMOTE_TRANSPORT_ERROR', 0);
  for (const state of ['committed', 'cancelled', 'frozen', undefined]) {
    const again: Reply[] = state === 'cancelled' ? [['directory', busy('running')]] : [];
    const r = await play(t, [['directory', view(['transfer'])], ['transfer', lost], ['operations/*', state ? { state } : refused('NOT_FOUND', 404)], ...again], [copy.switch, ...(again.length ? [undefined] : [])]);
    if (state === 'committed') await r.run(); else await assert.rejects(r.run(), state === 'cancelled' ? /REMOTE_OFFICE_CANCELLED/ : /REMOTE_TRANSPORT_ERROR/);
    r.done();
    assert.equal(r.calls.filter(call => call.route === 'transfer').length, 1);
    assert.equal(r.calls[2].route, 'operations/' + r.calls[1].body.operationId);
    t.mock.restoreAll();
  }
  // The same for the decision about the list. If even the lookup fails, the other app is not left suspended.
  const settled = await play(t, [['directory', busy('running')], ['transfer/force', frozen('one', 'running')], ['recovery/confirm', lost], ['operations/*', { state: 'committed' }]], [copy.force, 'typed-by-the-user', copy.accept]);
  await settled.run(); settled.done();
  t.mock.restoreAll();
  const silent = await play(t, [['directory', busy('running')], ['transfer/force', frozen('one', 'running')], ['recovery/confirm', lost], ['operations/*', lost], ['recovery/cancel', lost]], [copy.force, 'typed-by-the-user', copy.accept]);
  await assert.rejects(silent.run(), /REMOTE_TRANSPORT_ERROR/); silent.done();
  t.mock.restoreAll();
  const unknown = await play(t, [['directory', busy('running')], ['transfer/force', lost], ['operations/*', refused('NOT_FOUND', 404)], ['recovery/cancel', refused('NOT_FOUND', 404)]], [copy.force, 'typed-by-the-user']);
  await assert.rejects(unknown.run(), /REMOTE_TRANSPORT_ERROR/); unknown.done();
});

test('a computer question comes first, outdated facts are read again, and an app without a proof stops', async t => {
  const pair = pairing.pairingCopy('en'), undecided = { ...holder, relation: 'undecided' };
  const r = await play(t, [['directory', view(['pair'], { holders: [undecided] })], ['devices/preview', { code: '', group: { revision: 1 }, other: { revision: 1 }, affected: [] }], ['devices/link', { state: 'committed' }],
    ['directory', view(['authorize'])], ['authorize', refused('PREVIEW_EXPIRED')], ['directory', view(['authorize'])], ['authorize', { state: 'committed' }]], [pair.same, 'typed-by-the-user']);
  await r.run(); r.done();
  t.mock.restoreAll();
  const open = await play(t, [['directory', view(['pair'], { holders: [undecided] })]], [pair.later]);
  await assert.rejects(open.run(), /REMOTE_OFFICE_CANCELLED/); open.done();
  t.mock.restoreAll();
  const old = await play(t, [['directory', { code: 'EXTENSION_UPGRADE_REQUIRED', holders: [holder], actions: ['recover'] }]], []);
  await assert.rejects(old.run(), /EXTENSION_UPGRADE_REQUIRED/); old.done();
  t.mock.restoreAll();
  // Without any question to the user the same refusal cannot repeat forever.
  const rounds = Array.from({ length: 4 }, () => [['directory', view(['authorize'])], ['authorize', refused('STALE_OWNER')]] as Reply[]).flat();
  const stale = await play(t, rounds, []);
  await assert.rejects(stale.run(), /STALE_OWNER/); stale.done();
});

test('all seven languages have their own complete copy', () => {
  const texts = (language: string) => Object.values(owner.ownerCopy(language)).flatMap(value => typeof value === 'function' ? [(value as (a: string, b: string) => string)('APP', 'DESK')] : value as string | string[]);
  const seen = new Set<string>();
  for (const language of ['en', 'zh-cn', 'zh-tw', 'ja', 'ko', 'fr', 'de']) {
    const list = texts(language);
    assert.equal(list.length, 14); assert.ok(list.every(text => text.length > 1), language);
    assert.ok(list[0].includes('APP') && list[0].includes('DESK') && !seen.has(list[0])); seen.add(list[0]);
    assert.equal(new Set(list).size, list.length, language);
  }
  assert.equal(owner.ownerCopy('unknown'), copy);
});
