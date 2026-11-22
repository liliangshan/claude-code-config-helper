/** @file Fixed remote-office route defaults, labels and URL allowlist regression tests. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultRemoteRoute, remoteRouteURL, remoteRouteForURL, remoteRouteLabels } from "../routes";

/** Only simplified Chinese defaults to mainland; traditional Chinese and all other languages use global. */
test("route defaults follow simplified versus other UI languages", () => {
  for (const language of ["zh-cn", "zh-CN", "zh_CN", "zh-sg", "zh-Hans", "zh-Hans-CN"]) assert.equal(defaultRemoteRoute(language), "cn");
  for (const language of ["en", "zh-tw", "zh-Hant", "zh-HK", "ja", "ko", "fr", "de", "", "unknown"]) assert.equal(defaultRemoteRoute(language), "global");
});

/** Host mapping cannot accept a submitted URL, prototype key, alternate host or URL suffix. */
test("route identifiers resolve only to the two fixed HTTPS service bases", () => {
  assert.equal(remoteRouteURL("cn"), "https://work.hlwidc.com/workspace/");
  assert.equal(remoteRouteURL("global"), "https://www.zhineng.dev/workspace/");
  for (const route of ["", "CN", "__proto__", "constructor", "https://untrusted.example/workspace/"]) assert.throws(() => remoteRouteURL(route), /INVALID_REMOTE_ROUTE/);
  assert.equal(remoteRouteForURL(remoteRouteURL("cn")), "cn");
  assert.equal(remoteRouteForURL(remoteRouteURL("global")), "global");
  assert.equal(remoteRouteForURL(remoteRouteURL("cn") + "?token=test"), undefined);
  assert.equal(remoteRouteForURL(undefined), undefined);
});

/** Every supported locale supplies complete selector labels without embedding a service URL. */
test("route labels cover all seven UI languages", () => {
  for (const language of ["zh-cn", "zh-tw", "en", "ja", "ko", "fr", "de"]) {
    const labels = remoteRouteLabels(language);
    assert.deepEqual(Object.keys(labels), ["title", "cn", "global"]);
    assert.ok(Object.values(labels).every(value => value.length > 0 && !value.includes("https:")));
  }
  assert.equal(remoteRouteLabels("zh-cn").cn, "中国大陆");
  assert.equal(remoteRouteLabels("zh-cn").global, "非中国大陆");
  assert.deepEqual(remoteRouteLabels("unknown"), remoteRouteLabels("en"));
});
