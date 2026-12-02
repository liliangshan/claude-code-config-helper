/** @file 从真实前端源码验证代码预览开关顺序、七语言和状态回填。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

const source = readFileSync(resolve(__dirname, '../../../media/chat/main.js'), 'utf8');

/** 提供动态工具栏构建所需的最小 DOM，不复制产品实现。 */
class TestElement {
    public dataset: Record<string, string> = {};
    public children: TestElement[] = [];
    public checked = false;
    public disabled = false;
    public textContent = '';
    public handlers: Record<string, () => void> = {};
    /** 添加 DOM 子节点。 */
    public append(...children: TestElement[]): void { this.children.push(...children); }
    /** 添加单个 DOM 子节点。 */
    public appendChild(child: TestElement): void { this.children.push(child); }
    /** 属性值不影响本测试的状态逻辑。 */
    public setAttribute(): void {}
    /** 保存点击/变更监听器供测试驱动。 */
    public addEventListener(name: string, handler: () => void): void { this.handlers[name] = handler; }
    /** 保存插入的工具栏。 */
    public insertAdjacentElement(_position: string, child: TestElement): void { this.children.push(child); }
}

/** 从源码提取指定函数。 */
function extract(name: string): string {
    const start = source.indexOf(`    function ${name}(`);
    const end = source.indexOf('\n    /**', start);
    assert.ok(start >= 0 && end > start);
    return source.slice(start, end);
}

test('七种语言均有名称与提示，代码预览位于自动压缩后且默认关闭', () => {
    const languages = ['en', 'zh-cn', 'zh-tw', 'ko', 'ja', 'fr', 'de'];
    const start = source.indexOf('    /** 代码预览开关标签');
    const end = source.indexOf('    /** 缓存低命中', start);
    const translations: Record<string, Record<string, string>> = Object.fromEntries(languages.map(language => [language, {}]));
    runInNewContext(source.slice(start, end), { chatTranslations: translations });
    for (const language of languages) {
        assert.ok(translations[language].codePreviewLabel);
        assert.ok(translations[language].codePreviewTitle);
        const composer = new TestElement();
        const sent: unknown[] = [];
        const sandbox = {
            document: { querySelector: (selector: string) => selector === '.composer-box' ? composer : null, createElement: () => new TestElement() },
            HTMLElement: TestElement,
            tokenMeterWrapEl: null,
            composerState: { subagentsEnabled: false, autoCompactEnabled: false, codePreviewEnabled: false, chatRunning: true },
            createComposerShortcutButton: (key: string, click: () => void) => {
                const button = new TestElement(); button.dataset.i18n = key; button.textContent = translations[language][key] ?? key;
                button.addEventListener('click', click); return button;
            },
            t: (key: string) => translations[language][key] ?? key,
            post: (message: unknown) => sent.push(message),
            remoteOfficeUi: { open: () => sent.push({ type: 'remoteOffice/open' }) },
            renderBrowserAutoApproveHint: () => {}, applyI18n: () => {}, applyRunningDisabledControls: () => {}
        };
        runInNewContext(extract('ensureComposerShortcutBar') + '\nensureComposerShortcutBar();', sandbox);
        const bar = composer.children[0];
        const roles = bar.children.flatMap(label => label.children.filter(item => item.dataset.role?.endsWith('-toggle')).map(item => item.dataset.role));
        assert.deepEqual(roles, ['subagents-toggle', 'auto-compact-toggle', 'code-preview-toggle']);
        const label = bar.children.find(item => item.children[0]?.dataset.role === 'code-preview-toggle')!;
        const input = label.children[0];
        assert.equal(label.children[1].textContent, translations[language].codePreviewLabel);
        assert.equal(input.checked, false);
        input.checked = true;
        input.handlers.change();
        assert.equal(input.disabled, true);
        assert.equal(JSON.stringify(sent), JSON.stringify([{ type: 'codePreview/select', enabled: true }]));
        const [office, voice] = bar.children.at(-1)!.children;
        assert.ok(translations[language].remoteOfficeVoiceHint);
        assert.equal(voice.dataset.i18nTitle, 'remoteOfficeVoiceHint');
        assert.equal(voice.dataset.i18nAriaLabel, 'remoteOfficeVoiceHint');
        assert.deepEqual(Object.keys(voice.handlers), []);
        assert.equal(office.dataset.role, 'remote-office-open');
        assert.equal(office.textContent, translations[language].remoteOfficeLabel);
        assert.equal(office.dataset.i18nTitle, 'remoteOfficeTitle');
        assert.equal(office.dataset.i18nAriaLabel, 'remoteOfficeLabel');
        office.handlers.click();
        assert.equal(JSON.stringify(sent.at(-1)), JSON.stringify({ type: 'remoteOffice/open' }));
    }
});

test('远程办公按钮不会随运行态禁用，且共享资源适用于两侧聊天', () => {
    const task = new TestElement();
    const office = new TestElement();
    const permission = new TestElement(); let pickerClosed = false;
    const sandbox = {
        window: { llsAccessPicker: { close: () => { pickerClosed = true; } } },
        document: { querySelectorAll: (selector: string) => {
            if (selector === '[data-role="permission-mode-select"]') return [permission];
            if (selector.includes('composer-shortcut-button')) return selector.includes(':not([data-role="remote-office-open"])') ? [task] : [task, office];
            return [];
        } },
        HTMLElement: class {}, HTMLButtonElement: TestElement, HTMLSelectElement: class {}, HTMLInputElement: class {}
    };
    runInNewContext(extract('applyRunningDisabledControls') + '\napplyRunningDisabledControls(true);', sandbox);
    assert.equal(task.disabled, true);
    assert.equal(permission.disabled, true);
    assert.equal(pickerClosed, true);
    assert.equal(office.disabled, false);
    const left = readFileSync(resolve(__dirname, '../../editorChat/leftView.ts').replace('/out/', '/src/'), 'utf8');
    assert.ok(left.includes("scriptUri: 'main.js'"));
});

test('宿主回填更新开关并解除等待状态，运行中也允许切换', () => {
    const input = new TestElement();
    input.disabled = true;
    const state = { codePreviewEnabled: false };
    const start = source.indexOf("            case 'codePreview/current':");
    const end = source.indexOf("            case 'autoCompact/current':", start);
    const sandbox = {
        composerState: state, message: { type: 'codePreview/current', enabled: true },
        document: { querySelector: () => input }, HTMLInputElement: TestElement
    };
    runInNewContext('switch (message.type) {\n' + source.slice(start, end) + '\n}', sandbox);
    assert.equal(state.codePreviewEnabled, true);
    assert.equal(input.checked, true);
    assert.equal(input.disabled, false);
    assert.equal(extract('applyRunningDisabledControls').includes('code-preview-toggle'), false);
});
