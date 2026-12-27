/** @file Full chat Webview check of the questions about another app on this computer. The extension's own code asks them
 * against a scripted controller; nothing is signed in, bound or sent. Run after compiling:
 * node scripts/check-owner-dialog.cjs [folder for screenshots] */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
const { pathToFileURL } = require('node:url');
const { browser } = require('./check-setup-draft.cjs');
const { html } = require('./check-chat-long-content.cjs');

const LANGUAGES = ['zh-cn', 'zh-tw', 'en', 'ja', 'ko', 'fr', 'de'];
const COMPUTER = 'Studio-' + 'long-name-'.repeat(5) + 'desk'; // The controller allows long names without a space.
const PASSWORD = 'synthetic-password';

/** Page side: pass only the dialog's own messages to this script. */
function host() {
    window.acquireVsCodeApi = () => ({ getState: () => ({}), setState() {}, postMessage(m) { if (String(m.type).startsWith('remoteOffice/')) officeSend(JSON.stringify(m)); } });
    window.officeReceive = message => dispatchEvent(new MessageEvent('message', { data: { type: 'from-extension', message } }));
}

/** Describe the open dialog as a reader sees it. Every part has to stay inside it, without a horizontal scroll. */
function measure() {
    const dialog = document.querySelector('.remote-office-dialog[open]');
    if (!dialog) return null;
    const box = dialog.getBoundingClientRect(), detail = dialog.querySelector('.remote-office-dialog__detail'), hint = dialog.querySelector('small');
    const buttons = [...dialog.querySelectorAll('.remote-office-dialog__actions button, .remote-office-dialog__choice')];
    const inside = node => { const r = node.getBoundingClientRect(); return r.left >= box.left && r.right <= box.right + 1 && node.scrollWidth <= node.clientWidth + 1; };
    const style = node => { const s = node && getComputedStyle(node); return s && [s.fontSize, s.lineHeight, s.color, s.padding, s.borderRadius, s.backgroundColor].join('|'); };
    return {
        text: detail?.textContent ?? '', hint: hint?.textContent ?? '', title: dialog.querySelector('h2').textContent, secret: !!dialog.querySelector('input[type="password"]'),
        buttons: buttons.map(node => node.textContent), primary: buttons.filter(node => node.matches('.remote-office-dialog__primary')).map(node => node.textContent), busy: !buttons.length,
        fits: box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight && dialog.scrollWidth <= dialog.clientWidth + 1 && [detail, hint, ...buttons].every(node => !node || inside(node)),
        style: { detail: style(detail), button: style(dialog.querySelector('.remote-office-dialog__primary')) },
    };
}

/** One chat page connected to the extension's own dialog host. */
async function open(driver, url, listeners, width) {
    const { targetId } = await driver.command('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await driver.command('Target.attachToTarget', { targetId, flatten: true });
    const cmd = (name, args) => driver.command(name, args, sessionId);
    const ev = async expression => {
        const r = await cmd('Runtime.evaluate', { expression, returnByValue: true });
        if (r.exceptionDetails) throw Error('Dialog fixture exception');
        return r.result.value;
    };
    await cmd('Runtime.enable'); await cmd('Runtime.addBinding', { name: 'officeSend' });
    await cmd('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false });
    await cmd('Page.navigate', { url });
    const until = async (read, what) => { for (let i = 0; i < 200; i++) { const value = await read(); if (value) return value; await new Promise(r => setTimeout(r, 20)); } throw Error('Not shown: ' + what); };
    const click = async (selector, index = 0) => {
        const at = await ev(`(()=>{const e=document.querySelectorAll(${JSON.stringify(selector)})[${index}];e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:null})()`);
        assert.ok(at, 'not reachable: ' + selector);
        for (const type of ['mousePressed', 'mouseReleased']) await cmd('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
    };
    await until(() => ev(`!!document.querySelector('[data-role="remote-office-open"]')`), 'chat page');
    const { receiveOfficeDialog } = require('../out/remoteWorkspace/officeDialog');
    let run, finished;
    const view = { context: {}, current: () => true, post: message => { ev(`officeReceive(${JSON.stringify(message)})`).catch(() => undefined); } };
    listeners.set(sessionId, text => { const message = JSON.parse(text), done = receiveOfficeDialog(sessionId, message, view, ui => run(ui)); if (message.type === 'remoteOffice/open') finished = done; });
    return {
        cmd, ev, close: () => driver.command('Target.closeTarget', { targetId }),
        /** Click through one conversation. Each step is [part of the text, button to choose]. */
        async play(ask, steps, language, shot) {
            run = ask;
            await ev(`officeReceive({type:'i18n/update',language:${JSON.stringify(language)}})`);
            await click('[data-role="remote-office-open"]');
            const seen = [];
            for (const [part, button] of steps) {
                const now = await until(async () => { const m = await ev(`(${measure})()`); return m && !m.busy && (m.text + m.hint + m.title).includes(part) && m; }, part);
                assert.ok(now.fits, `${language} ${width}px: ${part}`);
                seen.push(now); await shot?.(seen.length, cmd);
                if (now.secret) { await click('.remote-office-dialog[open] input[type="password"]'); await cmd('Input.insertText', { text: PASSWORD }); }
                const index = now.buttons.indexOf(button);
                assert.ok(index >= 0, `${button} is not offered: ${now.buttons}`);
                await click('.remote-office-dialog[open] .remote-office-dialog__choice, .remote-office-dialog[open] .remote-office-dialog__actions button', index);
            }
            await until(async () => !await ev(`(${measure})()`), 'closed dialog'); await finished;
            assert.equal(await ev(`document.documentElement.outerHTML.includes(${JSON.stringify(PASSWORD)})`), false);
            return seen;
        },
    };
}

/** Ask every question of one language at one width, in the order in which a person meets them. */
async function check(page, language, shots) {
    const client = require('../out/remoteWorkspace/client'), { settleDirectory, ownerCopy } = require('../out/remoteWorkspace/directoryOwner');
    const { pairingCopy } = require('../out/remoteWorkspace/hostPairing'), { remoteOfficeLabels } = require('../out/remoteWorkspace/status');
    const copy = ownerCopy(language), pair = pairingCopy(language);
    const text = await page.ev(`(()=>{const f=${JSON.stringify(language)};officeReceive({type:'i18n/update',language:f});return document.documentElement.lang})()`);
    assert.equal(typeof text, 'string');
    const holder = { computerId: 'desk', computer: COMPUTER, relation: 'same', canPair: true, product: 'zonecode' };
    const work = (...states) => states.map((state, i) => ({ computer: COMPUTER, chatArea: ['main', 'parallel', ''][i % 3], state }));
    const view = (action, more) => ({ code: '', actions: [action], holders: [holder], outstanding: [], confirmation: 'proof', group: { id: 'group', revision: 1 }, owner: { bindingId: 'binding', revision: 1, computer: COMPUTER, product: 'zonecode' }, ...more });
    const states = ['running', 'pending', 'unverified', 'inflight'], account = { base: 'https://example.invalid/workspace/', token: 'SYNTHETIC', computer: { id: 'pc', name: 'Editor', identityVersion: 1 } };
    const cancel = { 'zh-cn': '取消', 'zh-tw': '取消', en: 'Cancel', ja: 'キャンセル', ko: '취소', fr: 'Annuler', de: 'Abbrechen' }[language];
    const next = { 'zh-cn': '继续', 'zh-tw': '繼續', en: 'Continue', ja: '続ける', ko: '계속', fr: 'Continuer', de: 'Weiter' }[language];
    const ask = replies => {
        client.remoteRequest = async (_base, route) => {
            const [step, answer] = replies.shift() ?? [];
            assert.equal(route.replace('computers/pc/host/', ''), step); return structuredClone(answer);
        };
        return ui => settleDirectory(account, { cwd: os.tmpdir(), workspacePath: 'file:///fixture' }, { chatArea: 'main', conversationId: 'main', target: 'main:chat', targetVersion: 1 }, ui, language);
    };
    const name = part => shots && (async (step, cmd) => { const { data } = await cmd('Page.captureScreenshot', { format: 'png' }); await fs.writeFile(path.join(shots, `${part}-${step}.png`), Buffer.from(data, 'base64')); });

    // The established confirmation of this dialog is the reference for text and buttons.
    const access = remoteOfficeLabels(language).directoryAccess;
    const [reference] = await page.play(async ui => { await ui.showWarningMessage(access, { modal: true }, copy.switch); }, [[access.slice(0, 20), cancel]], language, name('reference'));
    const switched = await page.play(ask([['directory', view('transfer')], ['transfer', { state: 'committed' }]]), [[COMPUTER, copy.switch]], language, name('switch'));
    assert.deepEqual(switched[0].buttons, [copy.switch, cancel]);
    const list = work(...states), frozen = (revision, ...left) => ({ state: 'frozen', code: left.length ? 'REVIEW_REQUIRED' : '', outstanding: work(...left), outstandingRevision: revision });
    const forced = await page.play(ask([['directory', view('force', { outstanding: list })], ['transfer/force', frozen('one', ...states)], ['recovery/confirm', { state: 'committed' }]]),
        [[copy.busy, copy.force], [copy.hint, next], [copy.risk, copy.accept]], language, name('forced'));
    assert.deepEqual([forced[0].buttons, forced[0].primary], [[copy.recheck, copy.force, cancel], [copy.recheck]], 'the exception must not look like the advice');
    assert.equal(forced[0].text.split('\n').filter(line => line.startsWith('• ')).length, 4);
    assert.ok(forced[1].secret && copy.states.every(state => forced[2].text.includes(state)));
    const idle = await page.play(ask([['directory', view('force', { outstanding: list })], ['transfer/force', frozen('none')], ['recovery/cancel', { state: 'cancelled' }]]),
        [[copy.busy, copy.force], [copy.hint, next], [copy.idle, cancel]], language, name('idle'));
    assert.deepEqual(idle[2].buttons, [copy.switch, cancel]);
    const folder = '/fixture/' + 'nested-folder/'.repeat(9), plan = { group: { revision: 1 }, other: { revision: 1 }, affected: [] };
    const shared = await page.play(ask([['directory', view('pair', { holders: [{ ...holder, relation: 'undecided' }] })], ['devices/preview', { ...plan, code: 'OWNER_CHOICE_REQUIRED', legacy: [{ computer: COMPUTER, workspacePath: folder }] }]]),
        [[COMPUTER, pair.same], [pair.passwordHint, next], [folder, cancel]], language, name('shared'));
    for (const seen of [switched[0], forced[0], forced[2], idle[2], shared[2]]) assert.deepEqual(seen.style, reference.style, language + ': text or buttons differ from the existing confirmation');
    // Refusals of an ordinary binding or login. Each one has its own words in this language, not the generic failure.
    const refuse = code => page.play(ui => ui.showErrorMessage(code, code), [[`(${code})`, cancel]], language, name('refused-' + code));
    const [generic] = await refuse('FIXTURE_UNKNOWN'), hints = [];
    for (const code of ['DIRECTORY_OWNED', 'DIRECTORY_REVOKED', 'DIRECTORY_FROZEN', 'DEVICE_REVIEW_REQUIRED', 'DIRECTORY_REVIEW_REQUIRED', 'EXTENSION_UPGRADE_REQUIRED', 'ACCOUNT_VERIFY_FAILED'])
        hints.push((await refuse(code))[0].text.replace(` (${code})`, ''));
    assert.equal(new Set([...hints, generic.text.replace(' (FIXTURE_UNKNOWN)', '')]).size, 8, language);
    return hints;
}

/** Use a disposable browser profile and private local files only. */
async function main() {
    const shots = process.argv[2] && path.resolve(process.argv[2]), tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'owner-dialog-'));
    let driver;
    try {
        const file = path.join(tmp, 'chat.html'), listeners = new Map();
        await fs.writeFile(file, await html(host));
        if (shots) await fs.mkdir(shots, { recursive: true });
        driver = browser(tmp, event => { if (event.method === 'Runtime.bindingCalled') listeners.get(event.sessionId)?.(event.params.payload); });
        const words = new Map();
        for (const width of [320, 760]) for (const language of LANGUAGES) {
            const page = await open(driver, pathToFileURL(file).href, listeners, width);
            const folder = shots && path.join(shots, `${language}-${width}`);
            if (folder) await fs.mkdir(folder, { recursive: true });
            for (const hint of await check(page, language, folder)) {
                assert.equal(words.get(hint) ?? language, language, 'words of another language: ' + hint);
                words.set(hint, language);
            }
            await page.close();
            console.log(`PASS ${language} ${width}px`);
        }
    } finally { if (driver) await driver.close(); await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); }
}
main().catch(e => { console.error(e.stack || e.message); process.exitCode = 1; });
