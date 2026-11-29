"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../../src/lib/core.js");

const settingsWith = (patch) => core.normalizeSettings({ enabled: true, ...patch });
const req = (url, extra) => ({ url, tabId: 5, incognito: false, cookieStoreId: "firefox-default", ...extra });
const decide = (settings, details, override, token) =>
  core.decide(settings, core.compileLists(settings), details, override, token);
const probeUrl = (token) => `http://${core.PROBE_HOST}/?${core.PROBE_PARAM}=${token}`;
const ownProbe = (token) => req(probeUrl(token), { tabId: -1, originUrl: "moz-extension://abc/_generated_background_page.html" });

test("parseEndpoint accepts common pasted forms", () => {
  assert.deepEqual(core.parseEndpoint("127.0.0.1"), { host: "127.0.0.1", port: null });
  assert.deepEqual(core.parseEndpoint(" localhost:8080 "), { host: "localhost", port: 8080 });
  assert.deepEqual(core.parseEndpoint("http://127.0.0.1:8080/"), { host: "127.0.0.1", port: 8080 });
  assert.deepEqual(core.parseEndpoint("socks5://Proxy.LAN:1080"), { host: "proxy.lan", port: 1080 });
  assert.deepEqual(core.parseEndpoint("[::1]:8080"), { host: "::1", port: 8080 });
  assert.deepEqual(core.parseEndpoint("::1"), { host: "::1", port: null });
});

test("parseEndpoint rejects unusable input", () => {
  for (const bad of ["", "   ", "local host", "user@host", "host:99999", "host:0", "host:abc", "a:b:c:zz", null]) {
    assert.equal(core.parseEndpoint(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test("requestTarget fills default ports and strips IPv6 brackets", () => {
  assert.deepEqual(core.requestTarget("https://Example.com/x"), { host: "example.com", port: 443 });
  assert.deepEqual(core.requestTarget("http://example.com:8080/"), { host: "example.com", port: 8080 });
  assert.deepEqual(core.requestTarget("ws://[::1]:9000/"), { host: "::1", port: 9000 });
  assert.equal(core.requestTarget("not a url"), null);
});

test("isLocalhost covers names and loopback ranges", () => {
  for (const host of ["localhost", "app.localhost", "127.0.0.1", "127.8.9.10", "::1"]) assert.ok(core.isLocalhost(host), host);
  for (const host of ["example.com", "128.0.0.1", "10.0.0.1", "localhost.example.com"]) assert.ok(!core.isLocalhost(host), host);
});

test("host patterns: exact, wildcard, glob, port, CIDR, IPv6, comments", () => {
  const { patterns, invalid } = core.compileList([
    "exact.com", "*.wild.com", "api-*.glob.com", "port.com:8443", "10.0.0.0/8", "[::1]:8080", "# comment", "",
  ]);
  assert.deepEqual(invalid, []);
  const m = (host, port) => core.matchesAny(patterns, { host, port });
  assert.ok(m("exact.com", 443));
  assert.ok(!m("sub.exact.com", 443));
  assert.ok(m("wild.com", 80));
  assert.ok(m("a.b.wild.com", 80));
  assert.ok(!m("notwild.com", 80));
  assert.ok(m("api-v2.glob.com", 443));
  assert.ok(!m("www.glob.com", 443));
  assert.ok(m("port.com", 8443));
  assert.ok(!m("port.com", 443));
  assert.ok(m("10.200.3.4", 80));
  assert.ok(!m("11.0.0.1", 80));
  assert.ok(m("::1", 8080));
  assert.ok(!m("::1", 80));
});

test("host patterns: CIDR edge cases and invalid lines", () => {
  const all = core.compileList(["0.0.0.0/0"]).patterns;
  assert.ok(core.matchesAny(all, { host: "8.8.8.8", port: 53 }));
  assert.ok(!core.matchesAny(all, { host: "example.com", port: 80 }));
  const one = core.compileList(["192.168.1.7/32"]).patterns;
  assert.ok(core.matchesAny(one, { host: "192.168.1.7", port: 80 }));
  assert.ok(!core.matchesAny(one, { host: "192.168.1.8", port: 80 }));
  assert.deepEqual(core.compileList(["bad host", "x.com:port", "1.2.3.4/40", "a.com:70000"]).invalid,
    ["bad host", "x.com:port", "1.2.3.4/40", "a.com:70000"]);
});

test("patterns ignore scheme and path, and are case-insensitive", () => {
  const { patterns, invalid } = core.compileList(["https://Shop.Example.com/cart", "plain.example.com/x/y", "https://10.1.2.3/8"]);
  assert.deepEqual(invalid, []);
  assert.ok(core.matchesAny(patterns, { host: "shop.example.com", port: 443 }));
  assert.ok(core.matchesAny(patterns, { host: "plain.example.com", port: 443 }));
  assert.ok(core.matchesAny(patterns, { host: "10.1.2.3", port: 443 }));
  assert.ok(!core.matchesAny(patterns, { host: "10.9.9.9", port: 443 }), "a URL path is not a prefix length");
});

test("host patterns: IPv6 CIDR ranges", () => {
  const { patterns, invalid } = core.compileList(["fd00::/8", "[2001:db8::]/32", "::1/128"]);
  assert.deepEqual(invalid, []);
  const m = (host) => core.matchesAny(patterns, { host, port: 443 });
  assert.ok(m("fd00::1"));
  assert.ok(m("fdff:ffff::abcd"));
  assert.ok(!m("fe80::1"));
  assert.ok(m("2001:db8:1234::5"));
  assert.ok(!m("2001:db9::1"));
  assert.ok(m("::1"));
  assert.ok(!m("::2"));
  assert.ok(!m("10.0.0.1"));
  assert.ok(!m("fd00.example.com"));
  const odd = core.compileList(["2001:db8:8000::/33"]).patterns;
  assert.ok(core.matchesAny(odd, { host: "2001:db8:8000::1", port: 80 }));
  assert.ok(!core.matchesAny(odd, { host: "2001:db8:7fff::1", port: 80 }));
  assert.ok(core.matchesAny(core.compileList(["::/0"]).patterns, { host: "2a00::1", port: 80 }));
});

test("host patterns: IPv6 literals match regardless of spelling", () => {
  const s = settingsWith({ bypassList: ["[2001:db8:0:0::1]", "[::ffff:10.0.0.1]:8080"] });
  assert.equal(decide(s, req("http://[2001:db8::1]/")).reason, "bypass");
  assert.equal(decide(s, req("http://[2001:0db8:0000::0001]/")).reason, "bypass");
  assert.equal(decide(s, req("http://[2001:db8::2]/")).reason, "rule");
  assert.equal(decide(s, req("http://[::ffff:a00:1]:8080/")).reason, "bypass");
  assert.equal(decide(s, req("http://[::ffff:a00:1]:8081/")).reason, "rule");
});

test("host patterns: malformed CIDR and IPv6 are reported, not silently accepted", () => {
  const bad = ["10.0.0/8", "10.0.0.0/33", "10.0.0.0/8x", "fd00::/129", "fd00::/x8", "[10.0.0.0]/8", "1::2::3/64",
    "[1:2:3:4:5:6:7:8:9]", "12345::1", "1:2:3:4:5:6:7::8"];
  assert.deepEqual(core.compileList(bad).invalid, bad);
});

test("decide: switch off sends everything direct", () => {
  const s = core.normalizeSettings({ enabled: false });
  assert.deepEqual(decide(s, req("https://a.com/")), { proxy: false, reason: "disabled" });
});

test("decide: switch on proxies ordinary page requests", () => {
  assert.deepEqual(decide(settingsWith({}), req("https://a.com/")), { proxy: true, reason: "rule" });
});

test("decide: window scope", () => {
  const normal = settingsWith({ scope: "normal" });
  const priv = settingsWith({ scope: "private" });
  assert.equal(decide(normal, req("https://a.com/")).proxy, true);
  assert.equal(decide(normal, req("https://a.com/", { incognito: true })).proxy, false);
  assert.equal(decide(priv, req("https://a.com/")).proxy, false);
  assert.equal(decide(priv, req("https://a.com/", { incognito: true })).proxy, true);
});

test("decide: container filter", () => {
  const s = settingsWith({ containers: ["firefox-container-2"] });
  assert.equal(decide(s, req("https://a.com/")).reason, "container");
  assert.equal(decide(s, req("https://a.com/", { cookieStoreId: "firefox-container-2" })).proxy, true);
});

test("decide: container filter does not apply to private windows", () => {
  const privateTab = req("https://a.com/", { incognito: true, cookieStoreId: "firefox-private" });
  for (const scope of ["all", "private"]) {
    const s = settingsWith({ scope, containers: ["firefox-default"] });
    assert.deepEqual(decide(s, privateTab), { proxy: true, reason: "rule" }, scope);
  }
  assert.equal(decide(settingsWith({ scope: "normal", containers: ["firefox-default"] }), privateTab).reason, "scope");
  assert.equal(decide(settingsWith({ scope: "all", containers: ["firefox-container-2"] }), req("https://a.com/")).reason, "container");
});

test("decide: bypass list beats everything except the probe", () => {
  const s = settingsWith({ bypassList: ["*.skip.com"] });
  assert.equal(decide(s, req("https://www.skip.com/")).reason, "bypass");
  assert.equal(decide(s, req("https://www.skip.com/"), "proxy").reason, "bypass");
  assert.equal(decide(s, ownProbe("tok1"), undefined, "tok1").proxy, true);
});

test("decide: include mode only proxies listed hosts", () => {
  const s = settingsWith({ mode: "include", includeList: ["*.target.com"] });
  assert.equal(decide(s, req("https://app.target.com/")).proxy, true);
  assert.equal(decide(s, req("https://other.com/")).reason, "not-included");
});

test("decide: localhost goes direct unless enabled", () => {
  assert.equal(decide(settingsWith({}), req("http://127.0.0.1:3000/")).reason, "localhost");
  assert.equal(decide(settingsWith({ proxyLocalhost: true }), req("http://127.0.0.1:3000/")).proxy, true);
});

test("decide: Firefox background traffic goes direct unless enabled", () => {
  const internal = req("https://incoming.telemetry.mozilla.org/", { tabId: -1 });
  const serviceWorker = req("https://api.a.com/", { tabId: -1, originUrl: "https://a.com/sw.js" });
  assert.equal(decide(settingsWith({}), internal).reason, "browser-traffic");
  assert.equal(decide(settingsWith({}), serviceWorker).proxy, true);
  assert.equal(decide(settingsWith({ proxyBrowserTraffic: true }), internal).proxy, true);
});

test("decide: tab overrides", () => {
  const off = core.normalizeSettings({ enabled: false, scope: "private", mode: "include" });
  assert.deepEqual(decide(off, req("https://a.com/"), "proxy"), { proxy: true, reason: "tab-proxy" });
  assert.equal(decide(off, req("http://localhost/"), "proxy").reason, "localhost");
  assert.deepEqual(decide(settingsWith({}), req("https://a.com/"), "direct"), { proxy: false, reason: "tab-direct" });
});

test("decide: the extension's own probe is proxied, even when off, out of scope or container", () => {
  const off = core.normalizeSettings({ enabled: false, scope: "private", containers: ["firefox-container-9"], mode: "include" });
  assert.deepEqual(decide(off, ownProbe("tok1"), undefined, "tok1"), { proxy: true, reason: "probe" });
  assert.deepEqual(decide(settingsWith({ bypassList: [core.PROBE_HOST] }), ownProbe("tok1"), undefined, "tok1"),
    { proxy: true, reason: "probe" });
});

test("decide: requests to the probe host from anything else go direct", () => {
  const off = core.normalizeSettings({ enabled: false });
  const on = settingsWith({});
  const foreign = { proxy: false, reason: "probe-foreign" };
  const page = req(probeUrl("tok1"), { tabId: 7, originUrl: "https://evil.example/", documentUrl: "https://evil.example/" });
  // A web page (e.g. <img src="http://detour-probe.invalid/">), even guessing the token.
  assert.deepEqual(decide(off, req(`http://${core.PROBE_HOST}/x.png`)), foreign);
  assert.deepEqual(decide(off, page, undefined, "tok1"), foreign);
  assert.deepEqual(decide(on, page, "proxy", "tok1"), foreign);
  // A service worker (no tab, web origin).
  assert.deepEqual(decide(off, req(probeUrl("tok1"), { tabId: -1, originUrl: "https://evil.example/sw.js" }), undefined, "tok1"), foreign);
  // No test running, or a stale/wrong token.
  assert.deepEqual(decide(off, ownProbe("tok1")), foreign);
  assert.deepEqual(decide(off, ownProbe("old"), undefined, "tok1"), foreign);
  assert.deepEqual(decide(off, req(`http://${core.PROBE_HOST}/`, { tabId: -1 }), undefined, "tok1"), foreign);
});

test("decide: unparseable URLs go direct", () => {
  assert.equal(decide(settingsWith({}), req("about:blank")).proxy, false);
});

test("buildProxyInfo per proxy type", () => {
  const base = { ...core.DEFAULT_PROFILE };
  assert.deepEqual(core.buildProxyInfo(base), { type: "http", host: "127.0.0.1", port: 8080, failoverTimeout: 5 });
  const socks = core.buildProxyInfo({ ...base, type: "socks", username: "u", password: "p", proxyDNS: true });
  assert.equal(socks.proxyDNS, true);
  assert.equal(socks.username, "u");
  assert.equal(socks.password, "p");
  const socks4 = core.buildProxyInfo({ ...base, type: "socks4", username: "u", proxyDNS: false });
  assert.equal(socks4.proxyDNS, false);
  assert.equal(socks4.username, undefined);
  const httpAuth = core.buildProxyInfo({ ...base, username: "u", password: "p" });
  assert.equal(httpAuth.username, undefined, "HTTP credentials are supplied via onAuthRequired, not ProxyInfo");
});

test("normalizeSettings fills defaults from nothing", () => {
  const s = core.normalizeSettings(undefined);
  assert.equal(s.enabled, false);
  assert.equal(s.profiles.length, 1);
  assert.equal(s.activeProfileId, "default");
  assert.equal(s.scope, "all");
  assert.equal(s.mode, "all");
});

test("normalizeSettings sanitises hostile or broken input", () => {
  const s = core.normalizeSettings({
    enabled: "yes",
    scope: "everything",
    mode: 7,
    profiles: [
      { id: "a", host: "http://10.0.0.5:3128/", type: "http" },
      { id: "a", host: "proxy.lan", port: 1080, type: "socks" },
      { id: "bad id!", host: "has space", port: 1 },
      { host: "x.com", port: 99999 },
      "nonsense",
      { host: "y.com", port: 8080, type: "ftp", caUrl: "javascript:alert(1)" },
    ],
    activeProfileId: "missing",
    includeList: "a.com\n\n a.com \nb.com",
    bypassList: [1, null, "c.com"],
    containers: ["firefox-default", 5, "firefox-default"],
  });
  assert.equal(s.enabled, false);
  assert.equal(s.scope, "all");
  assert.equal(s.mode, "all");
  assert.equal(s.profiles.length, 3);
  assert.deepEqual([s.profiles[0].host, s.profiles[0].port], ["10.0.0.5", 3128]);
  assert.notEqual(s.profiles[1].id, "a", "duplicate ids are replaced");
  assert.equal(s.profiles[2].type, "http");
  assert.equal(s.profiles[2].caUrl, "");
  assert.equal(s.activeProfileId, "a");
  assert.deepEqual(s.includeList, ["a.com", "b.com"]);
  assert.deepEqual(s.bypassList, ["c.com"]);
  assert.deepEqual(s.containers, ["firefox-default"]);
});

test("normalizeSettings caps list length", () => {
  const huge = Array.from({ length: 5000 }, (_, i) => `h${i}.com`);
  assert.equal(core.normalizeSettings({ bypassList: huge }).bypassList.length, 2000);
});

test("export strips passwords unless asked; import restores them", () => {
  const current = core.normalizeSettings({
    profiles: [{ id: "p1", name: "Corp", host: "proxy.corp", port: 3128, username: "me", password: "s3cret" }],
  });
  const exported = core.exportSettings(current, false);
  assert.equal(exported.format, "detour-settings");
  assert.equal(exported.settings.profiles[0].password, "");
  assert.equal(core.exportSettings(current, true).settings.profiles[0].password, "s3cret");

  const reimported = core.importSettings(JSON.stringify(exported), current);
  assert.equal(reimported.profiles[0].password, "s3cret");

  const moved = JSON.parse(JSON.stringify(exported));
  moved.settings.profiles[0].host = "other.corp";
  assert.equal(core.importSettings(JSON.stringify(moved), current).profiles[0].password, "",
    "password is not carried over to a different proxy");

  const downgraded = JSON.parse(JSON.stringify(exported));
  downgraded.settings.profiles[0].type = "https";
  const httpsCurrent = core.importSettings(JSON.stringify(downgraded), null);
  httpsCurrent.profiles[0].password = "s3cret";
  downgraded.settings.profiles[0].type = "http";
  assert.equal(core.importSettings(JSON.stringify(downgraded), httpsCurrent).profiles[0].password, "",
    "password is not carried over when the proxy type changes");
});

test("mergeEdits keeps changes made elsewhere for fields the page did not edit", () => {
  const baseline = core.normalizeSettings({ profiles: [{ id: "a", host: "a.lan", port: 1 }, { id: "b", host: "b.lan", port: 2 }] });
  const draft = JSON.parse(JSON.stringify(baseline));
  draft.bypassList = ["edited.test"];
  draft.profiles[1].name = "Renamed";
  const latest = { ...baseline, activeProfileId: "b", scope: "private", mode: "include", enabled: true };
  const merged = core.mergeEdits(baseline, draft, latest);
  assert.equal(merged.activeProfileId, "b", "profile switched in the popup survives");
  assert.equal(merged.scope, "private");
  assert.equal(merged.mode, "include");
  assert.deepEqual(merged.bypassList, ["edited.test"], "page edit applied");
  assert.equal(merged.profiles[1].name, "Renamed");
  assert.equal(merged.enabled, true);
  const both = core.mergeEdits(baseline, { ...draft, scope: "normal" }, latest);
  assert.equal(both.scope, "normal", "the page's own edit wins over a concurrent one");
  assert.ok(core.deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }));
  assert.ok(!core.deepEqual({ a: [1] }, { a: [1, 2] }));
  assert.ok(!core.deepEqual({ a: 1 }, { b: 1 }));
});

test("import rejects junk and foreign files", () => {
  assert.throws(() => core.importSettings("{nope", null), /not valid JSON/);
  assert.throws(() => core.importSettings("42", null), /does not contain settings/);
  assert.throws(() => core.importSettings('{"format":"other-tool"}', null), /not a Detour settings file/);
  const bare = core.importSettings('{"enabled":true,"bypassList":["a.com"]}', null);
  assert.deepEqual(bare.bypassList, ["a.com"]);
});

test("formatCount fits the badge", () => {
  assert.equal(core.formatCount(0), "0");
  assert.equal(core.formatCount(999), "999");
  assert.equal(core.formatCount(1000), "1k");
  assert.equal(core.formatCount(1250), "1.2k");
  assert.equal(core.formatCount(9999), "9.9k");
  assert.equal(core.formatCount(12345), "12k");
  assert.equal(core.formatCount(999999), "999k");
  assert.equal(core.formatCount(5000000), "1M+");
  for (const n of [0, 5, 999, 1000, 1999, 9999, 10000, 99999, 999999, 1e7]) {
    assert.ok(core.formatCount(n).length <= 4, `${n} -> ${core.formatCount(n)}`);
  }
});

test("classifyError separates proxy, TLS and irrelevant errors", () => {
  assert.equal(core.classifyError("NS_ERROR_PROXY_CONNECTION_REFUSED"), "proxy");
  assert.equal(core.classifyError("NS_ERROR_UNKNOWN_PROXY_HOST"), "proxy");
  assert.equal(core.classifyError("NS_ERROR_NET_TIMEOUT"), "proxy");
  assert.equal(core.classifyError("SEC_ERROR_UNKNOWN_ISSUER"), "tls");
  assert.equal(core.classifyError("MOZILLA_PKIX_ERROR_SELF_SIGNED_CERT"), "tls");
  assert.equal(core.classifyError("NS_BINDING_ABORTED"), null);
  assert.equal(core.classifyError("NS_ERROR_FAILURE"), null);
});
