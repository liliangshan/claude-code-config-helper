/** @file Offline regression checks for the route-specific scan cards, packaged media and acknowledged URL copying. */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { remoteRouteURL } from '../routes';

const media = resolve(__dirname, '../../../media/chat');

/** Exercise the actual scan panel renderer without opening VS Code, the OS clipboard or remote endpoints. */
function panelFixture(route: 'cn' | 'global', failCopy = false) {
  const source = readFileSync(resolve(media, 'remoteOffice.js'), 'utf8');
  const start = source.indexOf('        function dismissScan(');
  const end = source.indexOf('        /** Build mutually exclusive route buttons', start);
  assert.ok(start >= 0 && end > start);
  const copied: string[] = [];
  const popups: any[] = [];
  /** Track the stacked dialog and its content without requiring a browser or issuing any request. */
  function node(tag: string, className: string, textContent?: string) {
    return { tag, className, textContent, children: [] as any[], attributes: {} as Record<string, string>, open: false,
      append(...children: any[]) { this.children.push(...children); },
      setAttribute(key: string, value: string) { this.attributes[key] = value; },
      addEventListener() {}, focus() {}, showModal() { this.open = true; }, close() { this.open = false; },
      remove() { const i = popups.indexOf(this); if (i >= 0) popups.splice(i, 1); }
    };
  }
  const sites = { cn: remoteRouteURL('cn'), global: remoteRouteURL('global') };
  const labels = ['Access', 'Web', 'Mini', 'Android', 'Web hint', 'Copy', 'Copied', 'Failed', 'Unavailable', 'Mini hint', 'Android hint'];
  const render = runInNewContext('let scanDialog;\n' + source.slice(start, end) + '\nmobileEntries;', { node, t: () => 'Close', language: 'en', scanCopy: { en: labels }, subscribeLabels: { en: 'Order a plan (WeChat)' }, URL,
    document: { body: { append(popup: any) { popups.push(popup); } } }, scanRoot: new URL('https://example.invalid/extension/media/chat/mobile-access/'),
    async writeClipboard(text: string) { copied.push(text); if (failCopy) throw Error('unavailable'); }
  });
  const panel = render(route, sites);
  const [, grid, addressRow] = panel.children;
  return { buttons: grid.children as any[], popups, address: addressRow.children[0], copy: addressRow.children[1], copied, status: addressRow.children[2] };
}

/** Both fixed routes must display the matching bundled files and copy exactly the public site URL. */
for (const route of ['cn', 'global'] as const) {
  test('scan launchers, individual dialogs and address copying: ' + route, async () => {
    const f = panelFixture(route);
    const names = [`${route}-web.png`, ...(route === 'cn' ? ['cn-miniapp.jpg'] : []), `${route}-android.png`, ...(route === 'cn' ? ['cn-subscription.png'] : [])];
    assert.equal(f.popups.length, 0);
    assert.equal(f.buttons.length, names.length);
    assert.ok(f.buttons.every(b => b.type === 'button' && b.attributes['aria-haspopup'] === 'dialog' && !b.children.length));
    for (const [i, name] of names.entries()) {
      assert.ok(existsSync(resolve(media, 'mobile-access', name)));
      f.buttons[i].onclick(); assert.equal(f.popups.length, 1);
      const popup = f.popups[0], [header, content] = popup.children;
      assert.equal(popup.open, true); assert.equal(popup.attributes['aria-label'], f.buttons[i].textContent);
      assert.equal(new URL(content.children[0].src).pathname.split('/').pop(), name);
      if (i === 0) assert.equal(content.children[2].children[0].textContent, remoteRouteURL(route));
      else assert.equal(content.children.length, 2);
      header.children[1].onclick(); assert.equal(f.popups.length, 0);
    }
    assert.equal(f.address.textContent, remoteRouteURL(route));
    assert.equal(f.copy.type, 'button'); await f.copy.onclick();
    assert.deepEqual(f.copied, [remoteRouteURL(route)]); assert.equal(f.status.textContent, 'Copied');
  });
}

/** A denied clipboard write leaves the visible URL available for manual selection instead of claiming success. */
test('scan URL remains selectable when clipboard acknowledgement fails', async () => {
  const f = panelFixture('cn', true); await f.copy.onclick();
  assert.equal(f.status.textContent, 'Failed'); assert.equal(f.address.textContent, remoteRouteURL('cn'));
});
