/** @file Opt-in: one built extension against a loopback controller, started by the controller's TestExtensionPairing and
 * TestExtensionSwitch. It uses synthetic storage and accounts, never VS Code, an installed extension or an official
 * service address. */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: pause } = require('node:timers/promises');

const [build, jobFile] = process.argv.slice(2);
// {base,email,password,name,storage,folders:{name:path},step,link}. With `stay` the window stays open and answers every
// input line with a report; `work` names a folder whose real queue runs one entry; `force` chooses a forced takeover.
const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
const base = new URL(job.base);
if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || base.pathname !== '/workspace/') throw new Error('loopback controller only');
const https = require('node:https');
https.request = https.get = () => { throw new Error('unexpected external request'); };

require('../out/chat/__tests__/testUtils/vscodeStub').installVscodeStub({ values: {} });
const vscode = require('vscode');
const load = name => require(path.join(path.resolve(build), 'out', name));
const version = JSON.parse(fs.readFileSync(path.join(build, 'package.json'), 'utf8')).version;

/** Only the operations that a saved folder needs. The controller receives this text unchanged. */
function folderURI(cwd) {
    return { scheme: 'file', authority: '', fsPath: cwd, path: cwd, with: change => folderURI(change.path), toString: () => pathToFileURL(cwd).href };
}
Object.assign(vscode.Uri, { file: folderURI, parse: text => ({ toString: () => text }) });
const folders = Object.entries(job.folders).map(([name, cwd], index) => ({ name, index, uri: folderURI(cwd) }));
Object.defineProperty(vscode.workspace, 'workspaceFolders', { configurable: true, get: () => folders });
Object.defineProperty(vscode.workspace, 'isTrusted', { configurable: true, value: true });

// The same storage serves both builds, exactly like an update of an installed extension.
const file = path.join(job.storage, 'state.json');
const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { secrets: {}, workspace: {}, global: {} };
const keep = () => fs.writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
const memento = kind => ({ get: (key, fallback) => saved[kind][key] ?? fallback, update: async (key, value) => { saved[kind][key] = value; keep(); } });
const context = {
    storageUri: { fsPath: path.join(job.storage, 'workspace') }, globalStorageUri: { fsPath: path.join(job.storage, 'global') },
    extension: { packageJSON: { version } }, subscriptions: [], workspaceState: memento('workspace'), globalState: memento('global'),
    secrets: { get: async key => saved.secrets[key], store: async (key, value) => { saved.secrets[key] = value; keep(); }, delete: async key => { delete saved.secrets[key]; keep(); } },
};

const routes = load('remoteWorkspace/routes');
routes.remoteRouteURL = () => job.base; // Login offers fixed public routes; this run may only reach the loopback one.
const registry = load('remoteWorkspace/registry');
const runtimes = Object.fromEntries(Object.entries(job.folders).map(([name, cwd]) => [name, {
    data: { cwd, conversationId: name, messages: [] }, remoteTarget: () => name + ':initial', remoteReady: () => true, remoteBusy: () => false,
    remoteWaitingApproval: () => false, remoteQueueReady: () => true, remotePreparing: () => false,
}]));
registry.remoteRuntime = id => runtimes[id];
const { RemoteWorkspaceService } = load('remoteWorkspace/service');
const service = new RemoteWorkspaceService(context, { getResolvedUiLanguage: () => 'en', listProviders: () => [] });

const questions = [], refused = [];
const ui = {
    assertActive() {},
    login: async () => ({ route: 'cn', email: job.email, password: job.password }),
    showQuickPick: async (items, options) => {
        questions.push(options.title);
        // Plain strings are the question about another computer. Every other record in this run is a different one.
        if (typeof items[0] === 'string') return items[1];
        return items.find(item => job.link ? item.link === true : item.id === '' && !item.link);
    },
    showInputBox: async options => {
        if (!options.password) return options.value || job.name;
        questions.push(options.prompt); return job.password;
    },
    // Unfinished work offers another check first and a forced takeover second. Without `force` the question stays open.
    showWarningMessage: async (text, _options, ...actions) => { questions.push(text); return actions.length < 2 ? actions[0] : job.force ? actions[1] : undefined; },
    showInformationMessage: async () => undefined,
    showErrorMessage: async text => { questions.push(text); },
};

/** The folder's own durable queue answers the controller, exactly as in a chat window. No CLI runs its entry. */
async function openQueue(name) {
    const { ChatQueue } = load('chatQueue/queue'), { remoteQueueOperation } = load('chatQueue/remote');
    const always = () => true;
    const queue = await ChatQueue.open(path.join(job.storage, 'queue-' + name), { workspaceId: 'fixture', conversationId: name, generation: 'one' }, { isCurrent: always, canWrite: always, canDispatchRemote: always });
    Object.assign(runtimes[name], { remoteQueueVersion: () => queue.version, receiveRemoteQueue: (intent, context) => remoteQueueOperation(queue, intent, context, async () => undefined, () => undefined, () => undefined) });
    return queue;
}

/** What this build says about itself now. The controller accepts a directory only after its status. */
async function report() {
    for (let i = 0; i < 60 && !service.epoch; i++) await pause(50);
    await service.publish();
    await pause(150);
    const account = service.account;
    return JSON.stringify({
        version, computer: account?.computer.id, host: account?.host?.id ?? '', connected: !!service.epoch, lastError: service.lastError,
        active: service.bindings.map(b => b.conversationId).sort(), inactive: service.inactiveBindings.map(b => b.conversationId).sort(), questions, refused,
    }) + '\n';
}

(async () => {
    const queues = {}, entries = {};
    if (job.stay) for (const name of Object.keys(job.folders)) queues[name] = await openQueue(name);
    if (job.work) {
        const queue = queues[job.work], entry = (await queue.submit('desktop-entry', 'desktop text that stays on this computer')).dispatch;
        if (!await queue.write(entry, () => ({}))) throw new Error('entry did not start');
        entries[job.work] = entry;
    }
    if (job.step === 'bind') {
        for (const [name, cwd] of Object.entries(job.folders)) {
            await service.setup({ cwd, conversationId: name, chatArea: 'parallel' }, ui).catch(error => { refused.push(name + ': ' + error.message); });
        }
    } else await service.initialize();
    if (job.stay) {
        process.stdout.write(await report());
        for await (const line of require('node:readline').createInterface({ input: process.stdin })) {
            if (line === 'finish') await queues[job.work].finish(entries[job.work], 'succeeded');
            process.stdout.write(await report());
        }
    }
    const last = await report();
    await service.close();
    for (const queue of Object.values(queues)) await queue.close();
    process.stdout.write(last);
    process.exit(0);
})().catch(error => { process.stderr.write(String(error?.message ?? error) + '\n'); process.exit(1); });
