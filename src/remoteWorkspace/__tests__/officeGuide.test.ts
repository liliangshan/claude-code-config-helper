/** @file Route- and language-aware Remote Office guide regression tests. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { officeGuideLinks, setOfficeGuideRoute, watchOfficeGuide, type OfficeGuideLinks } from '../officeGuide';

/** An explicitly selected route owns the domain, independently of the interface language. */
test('guide links cover both routes and all seven interface languages', () => {
  const locales = ['en', 'zh-cn', 'zh-tw', 'ja', 'ko', 'fr', 'de'] as const;
  for (const [route, domain] of [['cn', 'work.hlwidc.com'], ['global', 'www.zhineng.dev']] as const) {
    const message = officeGuideLinks(route);
    assert.equal(message.type, 'remoteOffice/guideLinks');
    assert.deepEqual(Object.keys(message.links).sort(), [...locales].sort());
    for (const locale of locales) assert.equal(message.links[locale], `https://${domain}/${locale}/remote.html`);
  }
  const unbound = officeGuideLinks();
  for (const locale of locales) {
    const domain = locale === 'zh-cn' ? 'work.hlwidc.com' : 'www.zhineng.dev';
    assert.equal(unbound.links[locale], `https://${domain}/${locale}/remote.html`);
  }
});

/** Mounted views receive changes; repeated routes and detached views do not trigger extra updates. */
test('guide subscriptions follow sign-in, a route switch and sign-out', () => {
  setOfficeGuideRoute();
  const main: OfficeGuideLinks[] = [], parallel: OfficeGuideLinks[] = [];
  const unwatchMain = watchOfficeGuide(message => main.push(message));
  const unwatchParallel = watchOfficeGuide(message => parallel.push(message));
  try {
    setOfficeGuideRoute('cn');
    setOfficeGuideRoute('cn');
    setOfficeGuideRoute('global');
    assert.deepEqual(main, [officeGuideLinks(), officeGuideLinks('cn'), officeGuideLinks('global')]);
    assert.deepEqual(parallel, main);
    unwatchParallel();
    setOfficeGuideRoute();
    assert.deepEqual(main.at(-1), officeGuideLinks());
    assert.equal(parallel.length, 3);
  } finally {
    unwatchMain(); unwatchParallel(); setOfficeGuideRoute();
  }
});
