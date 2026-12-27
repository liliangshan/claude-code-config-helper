/** @file Product credential, window races and device relations. Synthetic identities on loopback only. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({ values: {} });
const vscode = require('vscode') as any;
const client = require('../client') as typeof import('../client');
const local = require('../localState') as typeof import('../localState');
const pairing = require('../hostPairing') as typeof import('../hostPairing');
const { RemoteWorkspaceService } = require('../service') as typeof import('../service');
import { remoteRouteURL } from '../routes';

const machine = { id: 'pc', name: 'Editor', credential: 'SYNTHETIC_MACHINE', identityVersion: 2 };
const proof = { id: 'h'.repeat(24), credential: 'SYNTHETIC_PRODUCT', version: 1, computerId: 'pc', identityVersion: 2 };
const refused = (code: string, statusCode = 409) => Object.assign(new Error(code), { statusCode });

/** Encrypted and plain storage are kept apart, so a leaked credential is visible. */
function storage() {
  const secrets = new Map<string, string>(), plain = new Map<string, unknown>();
  const context: any = {
    secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); }, delete: async (k: string) => { secrets.delete(k); } },
    globalState: { get: () => undefined, update: async (k: string, v: unknown) => { plain.set(k, v); } },
    workspaceState: { get: (k: string, v: unknown) => plain.get(k) ?? v, update: async (k: string, v: unknown) => { plain.set(k, v); } },
    globalStorageUri: { fsPath: path.join(os.tmpdir(), 'host-pairing-fixture') },
  };
  return { context, secrets, plain };
}

/** One signed-in window with two directories. Only the listed controller routes exist. */
async function windowFixture(t: TestContext, routes: (route: string, body: any, account: any) => unknown, shared = storage()) {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-pairing-')));
  shared.context.globalStorageUri = shared.context.storageUri = { fsPath: cwd };
  const calls: Array<{ route: string; body: any; host?: string }> = [];
  t.mock.method(client, 'remoteRequest', async (_base: string, route: string, body: any, account: any) => {
    calls.push({ route, body, host: account?.host?.id });
    return await routes(route, body, account);
  });
  const service = new RemoteWorkspaceService(shared.context, { getResolvedUiLanguage: () => 'en', listProviders: () => [] } as any);
  const state = service as any;
  const connected: string[] = [];
  t.mock.method(state, 'connect', () => connected.push(state.account.host?.id ?? ''));
  t.mock.method(state, 'provisionArtifactGrants', async () => {});
  t.after(async () => { await service.close(); await fs.rm(cwd, { recursive: true, force: true }); });
  const account = { base: remoteRouteURL('cn'), userId: 'user', token: 'SYNTHETIC_LOGIN', expiresAt: Date.now() + 3600000, computer: { ...machine } };
  const binding = (name: string) => ({ cwd: path.join(cwd, name), workspacePath: 'file:///fixture/' + name, directoryBinding: true, chatArea: 'main', conversationId: 'main', target: name, targetVersion: 1 });
  const sent = (suffix: string) => calls.filter(call => call.route.endsWith(suffix));
  return { ...shared, service, state, account, binding, calls, sent, connected, cwd };
}

test('the product credential is bound to one computer identity and never leaves its own entry', async () => {
  const { context, secrets, plain } = storage(), cn = remoteRouteURL('cn'), global = remoteRouteURL('global');
  await local.saveMachine(context, cn, 'user', machine, 'host-a');
  await local.saveHostInstance(context, cn, 'user', proof, 'host-a');
  assert.deepEqual(await local.loadHostInstance(context, global, 'user', machine, 'host-a'), proof, 'both official routes are one service');
  for (const [base, user, computer, host] of [[cn, 'other', machine, 'host-a'], [cn, 'user', machine, 'host-b'], ['https://untrusted.example/workspace/', 'user', machine, 'host-a'],
    [cn, 'user', { ...machine, identityVersion: 3 }, 'host-a'], [cn, 'user', { ...machine, id: 'another' }, 'host-a']] as const) {
    assert.equal(await local.loadHostInstance(context, base, user, computer, host), undefined);
  }
  assert.equal([...secrets.values()].filter(value => value.includes(proof.credential)).length, 1);
  assert.doesNotMatch(JSON.stringify([...plain]), /SYNTHETIC/);
  await local.forgetHostInstance(context, cn, 'user', { ...proof, credential: 'SYNTHETIC_OLDER' }, 'host-a');
  assert.ok(await local.loadHostInstance(context, cn, 'user', machine, 'host-a'), 'a newer credential of another window survives');
  await local.forgetMachine(context, cn, 'user', 'host-a', machine);
  assert.equal(secrets.size, 0);
});

test('requests present the product only with its own computer, in headers and never in the address', async t => {
  const seen: Array<{ url: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', part => { body += part; });
    request.on('end', () => { seen.push({ url: request.url!, headers: request.headers, body }); response.end('{}'); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/workspace/`;
  const account = { base, userId: 'user', token: 'SYNTHETIC_LOGIN', expiresAt: 0, computer: machine, host: proof };
  await client.remoteRequest(base, 'workspaces/ensure', { ok: true }, account);
  await client.remoteRequest(base, 'computers', undefined, { token: account.token, host: proof });
  await client.remoteRequest(base, 'workspaces', undefined, { ...account, computer: { ...machine, identityVersion: 3 } });
  await client.remoteRequest(base, 'workspaces', undefined, { ...account, host: undefined });
  assert.deepEqual(seen.map(r => [r.headers['x-host-id'], r.headers['x-host-credential'], r.headers['x-host-version']]),
    [[proof.id, proof.credential, '1'], ...Array(3).fill([undefined, undefined, undefined])]);
  assert.ok(seen.every(r => !(r.url + r.body).includes('SYNTHETIC')));
});

test('an upgraded extension enrolls once after its saved directories were accepted', async t => {
  const enrolled = (route: string) => route === 'workspaces/ensure' ? { ok: true, hostEnrollmentV1: true }
    : route.endsWith('/challenge') ? { challenge: 'c'.repeat(48) } : route.endsWith('/enroll') ? { ...proof, computerId: undefined, product: 'vscode' } : assert.fail(route);
  const f = await windowFixture(t, enrolled);
  f.state.account = f.account; f.state.bindings = [f.binding('one'), f.binding('two')];
  await f.state.saveAccount();
  await f.state.start();
  assert.deepEqual(f.calls.map(call => call.route), ['workspaces/ensure', 'workspaces/ensure', 'computers/pc/host/challenge', 'computers/pc/host/enroll']);
  assert.deepEqual(f.calls[2].body, { product: 'vscode' });
  assert.equal(f.calls[3].body.password, undefined, 'a background enrollment never carries a password');
  assert.deepEqual(f.connected, [proof.id]);
  await f.state.saveAccount();
  assert.equal(f.secrets.get(f.state.accountKey())!.includes(proof.credential), false, 'the saved login holds no product credential');
  assert.ok((await f.state.projectionSecrets(f.state.account)).includes(proof.credential), 'published text redacts it');

  // The next window of this installation finds the credential and asks for nothing.
  f.calls.length = 0; f.state.account = { ...f.account };
  await f.state.start();
  assert.deepEqual(f.calls.map(call => [call.route, call.host]), Array(2).fill(['workspaces/ensure', proof.id]));
});

test('an older controller is never asked, and a failed enrollment does not end remote access', async t => {
  let support = false;
  const f = await windowFixture(t, route => route === 'workspaces/ensure' ? { ok: true, ...(support ? { hostEnrollmentV1: true } : {}) } : Promise.reject(refused('REMOTE_TRANSPORT_ERROR')));
  f.state.account = f.account; f.state.bindings = [f.binding('one')];
  await f.state.start();
  assert.deepEqual(f.calls.map(call => call.route), ['workspaces/ensure']);
  support = true;
  await f.state.start();
  assert.equal(f.sent('/challenge').length, 1);
  assert.deepEqual(f.connected, ['', '']);
});

test('windows that enroll at the same time share one credential; only an explicit login replaces a lost one', async t => {
  let stored = true;
  const f = await windowFixture(t, (route, body) => {
    if (route.endsWith('/challenge')) return { challenge: 'c'.repeat(48) };
    if (body.password) return { ...proof, id: 'replacement-instance-01', credential: 'SYNTHETIC_REPLACED' };
    if (stored) void local.saveHostInstance(f.context, f.account.base, 'user', proof); // The other window won.
    throw refused('HOST_EXISTS');
  });
  await f.state.enroll(f.account);
  assert.equal(f.state.account, undefined);
  assert.equal((f.account as any).host.id, proof.id);
  assert.equal(f.sent('/enroll').length, 1);

  stored = false; f.secrets.clear(); f.calls.length = 0;
  const lost: any = { ...f.account, host: undefined };
  await f.state.enroll(lost);
  assert.equal(lost.host, undefined, 'a background start must not withdraw an instance');
  assert.ok(f.calls.every(call => call.body.password === undefined));
  await f.state.enroll(lost, 'typed-by-the-user');
  assert.equal(lost.host.id, 'replacement-instance-01');
  assert.equal((await local.loadHostInstance(f.context, f.account.base, 'user', machine))?.credential, 'SYNTHETIC_REPLACED');
});

test('one directory managed elsewhere is set aside; its neighbour and an outdated credential recover', async t => {
  let outdated = true;
  const f = await windowFixture(t, (route, body, account) => {
    if (route.endsWith('/challenge')) return { challenge: 'c'.repeat(48) };
    if (route.endsWith('/enroll')) return { ...proof, id: 'second-instance-0001', credential: 'SYNTHETIC_SECOND' };
    assert.equal(route, 'workspaces/ensure');
    if (outdated && account.host) { outdated = false; throw refused('HOST_PROOF_REQUIRED', 403); }
    if (body.workspacePath.endsWith('/taken')) throw refused('DIRECTORY_OWNED');
    return { ok: true, hostEnrollmentV1: true };
  });
  await local.saveHostInstance(f.context, f.account.base, 'user', proof);
  f.state.account = f.account; f.state.bindings = [f.binding('taken'), f.binding('kept')];
  await f.state.start();
  assert.deepEqual(f.sent('ensure').map(call => [call.body.workspacePath, call.host]),
    [['file:///fixture/taken', proof.id], ['file:///fixture/taken', 'second-instance-0001'], ['file:///fixture/kept', 'second-instance-0001']]);
  assert.deepEqual(f.state.bindings.map((b: any) => b.target), ['kept']);
  assert.deepEqual(f.state.inactiveBindings.map((b: any) => b.target), ['taken']);
  assert.deepEqual(f.connected, ['second-instance-0001']);
  assert.ok(f.sent('ensure').every(call => call.body.root === undefined), 'a reconnect reports no volume details');
  f.state.bindings = [f.binding('taken')]; f.state.inactiveBindings = [];
  await f.state.start();
  assert.equal(f.state.lastError, 'DIRECTORY_OWNED');
});

test('a refused handshake renews the product credential once, then stops', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { context } = storage();
  const service = new RemoteWorkspaceService(context, { listProviders: () => [] } as any), state = service as any;
  t.after(() => service.close());
  const sockets: EventEmitter[] = [];
  t.mock.method(client, 'remoteSocket', () => {
    const socket = Object.assign(new EventEmitter(), { readyState: 0, bufferedAmount: 0, send() {}, close(this: EventEmitter) { this.emit('close', 1006); } });
    sockets.push(socket); return socket;
  });
  const renewed = t.mock.method(state, 'renewHost', async (account: any) => { account.host = { ...proof, id: 'renewed' }; });
  state.account = { expiresAt: Date.now() + 3600000, computer: { ...machine }, host: { ...proof } };
  state.bindings = [{ cwd: '/fixture', workspacePath: 'file:///fixture' }];
  state.connect();
  sockets[0].emit('unexpected-response', {}, { statusCode: 403 });
  t.mock.timers.tick(7000);
  assert.equal(sockets.length, 2); assert.equal(renewed.mock.callCount(), 1);
  sockets[1].emit('unexpected-response', {}, { statusCode: 403 });
  t.mock.timers.tick(120000);
  assert.equal(sockets.length, 2); assert.equal(state.reconnect, undefined);
});

/** A dialog that answers from a script and fails on any question the test did not expect. */
function dialog(answers: Record<string, unknown>) {
  const shown: string[] = [], options: any[] = [];
  const answer = (kind: string, text: string, value?: any) => { shown.push(kind + ':' + text); return typeof answers[kind] === 'function' ? (answers[kind] as Function)(text, value) : answers[kind]; };
  const ui: any = {
    assertActive() {},
    showQuickPick: async (items: any[], o: any) => { options.push(items); return answer('pick', o?.title ?? '', items); },
    showInputBox: async (o: any) => { assert.ok(!o.password || o.value === undefined); return answer('input', o.title, o); },
    showWarningMessage: async (text: string, _o: unknown, action: string) => answer('warn', text, action),
    showInformationMessage: async () => undefined,
  };
  return { ui, shown, options };
}

const copy = pairing.pairingCopy('en');
const relation = { code: '', group: { revision: 3 }, other: { revision: 5 }, affected: [] as unknown[] };

test('signing in links another app instead of recovering its computer', async t => {
  let linked = true;
  const f = await windowFixture(t, (route, body) => {
    if (route === 'auth/login') return { userId: 'user', token: 'SYNTHETIC_LOGIN', expiresAt: Date.now() + 60000 };
    if (route === 'computers' && !body) return { items: [{ id: 'desk', name: 'Desk', identityVersion: 1, lastSeen: 1, online: true, products: ['zonecode'] }, { id: 'old', name: 'Old editor', identityVersion: 1, lastSeen: 1, products: [] }], hostEnrollmentV1: true };
    if (route === 'computers') return { ...machine, name: body.name };
    if (route.endsWith('/challenge')) return { challenge: 'c'.repeat(48) };
    if (route.endsWith('/enroll')) return { ...proof, product: 'vscode' };
    if (route.endsWith('/devices/preview')) return linked ? relation : { ...relation, code: 'EXTENSION_UPGRADE_REQUIRED' };
    if (route.endsWith('/devices/link')) return { state: 'committed' };
    return assert.fail(route);
  });
  for (linked of [true, false]) {
    f.calls.length = 0; f.secrets.clear(); f.state.account = undefined;
    const d = dialog({ pick: (_: string, items: any[]) => items.find(item => item.label === copy.link), input: (_: string, o: any) => o.value });
    d.ui.login = async () => ({ route: 'cn', email: 'fixture@example.invalid', password: 'typed-by-the-user' });
    const account = await f.state.loginAccount(d.ui);
    assert.equal(account.computer.id, 'pc'); assert.equal(account.host.id, proof.id);
    assert.deepEqual(d.options[0].map((item: any) => item.label), ['Create a computer', copy.link, 'Old editor'], 'another app is never offered for recovery');
    assert.equal(f.calls.find(call => call.route === 'computers' && call.body)!.body.name, 'Desk · VS Code');
    assert.ok(f.calls.every(call => !call.route.endsWith('/recover')));
    assert.equal(f.sent('/devices/link').length, linked ? 1 : 0);
    if (linked) {
      const { operationId, ...body } = f.sent('/devices/link')[0].body;
      assert.match(operationId, /^[\w-]{16,64}$/);
      assert.deepEqual(body, { otherId: 'desk', same: true, password: 'typed-by-the-user', revision: 3, otherRevision: 5 });
    } else assert.deepEqual(d.shown.filter(line => line.startsWith('warn')), ['warn:' + copy.notLinked('EXTENSION_UPGRADE_REQUIRED')]);
  }
});

/** Ask about one other computer that registered the same path. */
async function review(t: TestContext, answers: Record<string, unknown>, holder: object, routes: (route: string, body: any) => unknown = () => ({ state: 'committed' }), plan: object = {}) {
  const f = await windowFixture(t, (route, body) => route.endsWith('/devices/preview') ? { ...relation, affected: (answers.affected as unknown[]) ?? [], ...plan } : routes(route, body));
  const holders: any[] = [{ computerId: 'desk', computer: 'Desk', relation: 'undecided', canPair: true, ...holder }, { computerId: 'far', computer: 'Far', relation: 'different', canPair: true }];
  const d = dialog(answers);
  const run = () => pairing.reviewDevices({ ...f.account, host: proof } as any, holders, d.ui, 'en');
  return { ...f, ...d, run };
}

for (const same of [true, false]) test(`the user decides whether the other record is this computer: ${same}`, async t => {
  const r = await review(t, { pick: same ? copy.same : copy.different, input: 'typed-by-the-user' }, {});
  assert.equal(await r.run(), true);
  assert.deepEqual(r.calls.map(call => call.route), ['computers/pc/host/devices/preview', 'computers/pc/host/devices/' + (same ? 'link' : 'correct')]);
  assert.equal(r.calls[1].body.same, same); assert.equal(r.calls[1].body.password, 'typed-by-the-user');
  assert.ok(r.shown[0].includes('Desk') && !r.shown.join().includes('Far'), 'a settled computer is not asked again');
});

test('an open question, a missing password or an older app changes nothing', async t => {
  for (const [answers, holder] of [[{ pick: copy.later }, {}], [{ pick: undefined }, {}], [{ pick: copy.same, input: undefined }, {}], [{ pick: copy.same, warn: undefined }, { canPair: false }]] as const) {
    const r = await review(t, answers, holder);
    assert.equal(await r.run(), false);
    assert.deepEqual(r.calls, []);
    if ('canPair' in holder) assert.ok(r.shown.at(-1)!.includes(copy.upgrade('Desk')));
    t.mock.restoreAll();
  }
});

test('every affected directory is confirmed, and a lost reply is looked up instead of sent again', async t => {
  const affected = [{ computer: 'Desk', workspacePath: 'file:///fixture/two' }];
  let state = 'committed';
  const routes = (route: string) => { if (route.includes('/operations/')) return state ? { state } : Promise.reject(refused('NOT_FOUND', 404)); throw refused('REMOTE_TRANSPORT_ERROR'); };
  const cancelled = await review(t, { pick: copy.same, input: 'typed-by-the-user', warn: undefined, affected }, {}, routes);
  await assert.rejects(cancelled.run(), /REMOTE_OFFICE_CANCELLED/);
  assert.equal(cancelled.sent('/devices/link').length, 0);
  assert.ok(cancelled.shown.at(-1)!.includes('Desk: file:///fixture/two'));
  t.mock.restoreAll();
  for (state of ['committed', '']) {
    const r = await review(t, { pick: copy.same, input: 'typed-by-the-user', warn: (_: string, action: string) => action, affected }, {}, routes);
    if (state) assert.equal(await r.run(), true); else await assert.rejects(r.run(), /REMOTE_TRANSPORT_ERROR/);
    assert.equal(r.sent('/devices/link').length, 1);
    assert.equal(r.calls.at(-1)!.route, 'computers/pc/host/operations/' + r.sent('/devices/link')[0].body.operationId);
    t.mock.restoreAll();
  }
});

test('directories both apps hold are named, and nothing is saved until one app has released them', async t => {
  const folder = (computer: string, name: string) => ({ computer, workspacePath: 'file:///fixture/' + name });
  const plan = { code: 'DIRECTORY_OWNED', legacy: [folder('Desk', 'one')], conflicts: [[folder('Editor', 'two'), folder('Desk', 'two')]] };
  const r = await review(t, { pick: copy.same, input: 'typed-by-the-user' }, {}, undefined, plan);
  await assert.rejects(r.run(), /REMOTE_OFFICE_CANCELLED/);
  assert.equal(r.shown.at(-1), `warn:${copy.shared}\nDesk: file:///fixture/one\nDesk: file:///fixture/two`);
  assert.deepEqual(r.calls.map(call => call.route), ['computers/pc/host/devices/preview']);
  t.mock.restoreAll();
  const other = await review(t, { pick: copy.same, input: 'typed-by-the-user' }, {}, undefined, { code: 'REVIEW_REQUIRED' });
  await assert.rejects(other.run(), /REVIEW_REQUIRED/);
  assert.equal(other.calls.length, 1);
});

test('all seven languages explain every refusal in the chat dialog and in the prompts', () => {
  const source = readFileSync(path.resolve(__dirname, '../../../media/chat/remoteOffice.js'), 'utf8');
  const start = source.indexOf('        const errors = {'), end = source.indexOf('        /** Saved-password hints', start);
  assert.ok(start > 0 && end > start);
  const errors = runInNewContext(source.slice(start, end) + '\n;errors;', {}) as Record<string, Record<string, string>>;
  const codes = ['DIRECTORY_OWNED', 'DIRECTORY_REVOKED', 'DIRECTORY_FROZEN', 'DEVICE_REVIEW_REQUIRED', 'DIRECTORY_REVIEW_REQUIRED', 'EXTENSION_UPGRADE_REQUIRED', 'ACCOUNT_VERIFY_FAILED'];
  const languages = ['en', 'zh-cn', 'zh-tw', 'ja', 'ko', 'fr', 'de'];
  for (const language of languages) {
    assert.equal(new Set(codes.map(code => errors[language][code])).size, codes.length, language);
    const texts = Object.values(pairing.pairingCopy(language)).map(value => typeof value === 'function' ? (value as (v: string) => string)('Desk') : value as string);
    assert.ok(texts.every(text => text.length > 1), language);
    if (language !== 'en') assert.notEqual(pairing.pairingCopy(language).link, copy.link);
  }
  assert.equal(pairing.pairingCopy('unknown'), copy);
});
