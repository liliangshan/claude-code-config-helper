/** @file Theme button regressions: foreground/background pairs must stay aligned across light, dark and custom palettes. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

/** Read the shipped stylesheet, not a copied test palette or generated artifact. */
function css(file: string): string {
  return readFileSync(resolve(__dirname, '../../../media', file), 'utf8');
}

/** Extract a single declared selector block for a targeted pairing assertion. */
function rule(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const result = source.match(new RegExp('(?:^|\\n)' + escaped + '\\s*\\{([^}]+)\\}'));
  assert.ok(result, 'Missing rule: ' + selector);
  return result[1];
}

/** A secondary theme may deliberately use white text on a dark surface even in an otherwise light theme. */
test('remote-office and configuration secondary buttons use the matching foreground', () => {
  const remote = css('chat/remoteOffice.css');
  const config = css('configView.css');
  assert.match(rule(remote, '.remote-office-dialog button'), /color:\s*var\(--vscode-button-secondaryForeground/);
  assert.match(rule(config, 'button.secondary'), /color:\s*var\(--vscode-button-secondaryForeground/);
  assert.match(remote, /remote-office-dialog__primary:not\(:disabled\):hover[\s\S]*?--vscode-button-hoverBackground/);
  assert.match(rule(remote, '.remote-office-dialog .remote-office-dialog__close'), /color:\s*var\(--vscode-foreground/);
  assert.match(remote, /remote-office-dialog__close:not\(:disabled\):hover[^}]*--vscode-toolbar-hoverBackground/);
});

/** Hover/focus cannot inherit dark menu text over a selection background designed for white text. */
test('selection hover and focus use the paired menu foreground', () => {
  const menu = rule(css('chat/style.css'), '.chat-copy-menu button:hover, .chat-copy-menu button:focus-visible');
  assert.match(menu, /--vscode-menu-selectionBackground/);
  assert.match(menu, /--vscode-menu-selectionForeground/);
});

/** Decorative warning/icon colors are not used as low-contrast small text or translucent white-text surfaces. */
test('warning shortcuts and remote office guide badges remain readable on light backgrounds', () => {
  const source = css('chat/style.css');
  assert.match(rule(source, '.composer-shortcut-button--hint'), /color:\s*var\(--lls-fg\)/);
  assert.match(rule(source, '.composer-shortcut-button--hint:hover'), /color:\s*var\(--lls-fg\)/);
  const badge = rule(source, '.remoteOfficeGuideBadge_07S1Yg');
  assert.match(badge, /background:\s*var\(--lls-accent\)/);
  assert.match(badge, /color:\s*var\(--lls-accent-fg\)/);
});

/** Onboarding shares settings CSS: provider creation must pair real button colors, not the focus-ring color. */
test('onboarding provider creation and parallel navigation do not use focus colors as foregrounds', () => {
  const config = css('configView.css');
  const create = rule(config, '#btn-new-provider');
  assert.match(create, /background:\s*var\(--button\)/);
  assert.match(create, /color:\s*var\(--button-fg\)/);
  assert.doesNotMatch(create, /background:\s*var\(--ent-accent\)/);
  assert.match(rule(config, '.header .toolbar-actions .toolbar-btn-accent'), /--vscode-textLink-foreground/);
  assert.match(rule(config, '.toolbar-actions .toolbar-btn-accent'), /--vscode-textLink-foreground/);
  assert.match(rule(config, '#btn-new-provider:not(:disabled):hover'), /--vscode-button-hoverBackground/);
  const setup = css('setup.css');
  assert.match(rule(setup, '.status'), /--vscode-badge-foreground/);
  assert.match(rule(setup, 'button'), /white-space:\s*normal/);
  assert.match(rule(setup, 'button'), /overflow-wrap:\s*anywhere/);
});

/** A session row is a card with its own canvas, so secondary-button white text must not leak into it. */
test('parallel-session cards keep their own foreground and hover surface pair', () => {
  const source = css('leftSessions.css');
  assert.match(rule(source, '.session-card'), /color:\s*var\(--vscode-foreground\)/);
  const hover = rule(source, '.session-card:not(:disabled):hover');
  assert.match(hover, /--vscode-list-hoverBackground/);
  assert.match(hover, /color:\s*var\(--vscode-foreground\)/);
  assert.match(rule(source, '.create:not(:disabled):hover'), /--vscode-button-hoverBackground/);
});

/** Provider/table action overrides must win over shared secondary-hover rules in settings and onboarding. */
test('embedded provider actions and danger actions retain readable hover pairs', () => {
  const config = css('configView.css');
  const secondary = rule(config, '.provider-head .card-actions button.secondary:not(:disabled):hover,\n.model-table .row-actions button.secondary:not(:disabled):hover');
  assert.match(secondary, /color:\s*var\(--fg\)/);
  assert.match(secondary, /--vscode-toolbar-hoverBackground/);
  const danger = rule(config, '.provider-head .card-actions button.danger:not(:disabled):hover,\n.model-table .row-actions button.danger:not(:disabled):hover');
  assert.match(danger, /background:\s*var\(--bg\)/);
  assert.match(danger, /color:\s*var\(--danger-label\)/);
  assert.match(rule(config, '.switch input:checked + .switch-slider'), /background:\s*var\(--button\)/);
  assert.match(css('setup.css'), /button\.secondary:where\(:not\(\.embedded-providers \*\)\):not\(:disabled\):hover/);
});
