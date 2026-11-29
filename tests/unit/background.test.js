"use strict";

// Runs background.js against a fake `browser` object to check behaviour that
// is hard to trigger in a real browser, such as requests arriving at startup.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SRC = path.join(__dirname, "..", "..", "src");

function event() {
  const listeners = [];
  return { listeners, addListener: (fn) => listeners.push(fn) };
}

function loadBackground({ stored, storageDelayMs = 0, fetch = async () => ({ status: 200 }) }) {
  let storageData = stored === undefined ? {} : { settings: stored };
  const calls = { badge: [], notifications: [] };
  const browser = {
    storage: {
      local: {
        get: () => new Promise((resolve) => setTimeout(() => resolve({ ...storageData }), storageDelayMs)),
        set: async (data) => { storageData = { ...storageData, ...data }; },
      },
      onChanged: event(),
    },
    proxy: { onRequest: event(), onError: event() },
    webRequest: { onResponseStarted: event(), onCompleted: event(), onErrorOccurred: event(), onAuthRequired: event() },
    browserAction: {
      setIcon: async () => {},
      setTitle: async () => {},
      setBadgeText: async (d) => { calls.badge.push(d); },
      setBadgeBackgroundColor: async () => {},
    },
    notifications: { create: (...args) => calls.notifications.push(args) },
    runtime: { id: "detour@test", getURL: (p) => p, onMessage: event() },
    tabs: { onRemoved: event(), onUpdated: event() },
    commands: { onCommand: event() },
    menus: { removeAll: async () => {}, create: () => {}, update: () => {}, refresh: () => {}, onShown: event(), onClicked: event() },
    contextualIdentities: { query: async () => [] },
    extension: { isAllowedIncognitoAccess: async () => true },
  };
  const context = vm.createContext({ browser, console, setTimeout, clearTimeout, URL, AbortController, crypto, fetch });
  context.self = context;
  vm.runInContext(fs.readFileSync(path.join(SRC, "lib", "core.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(SRC, "background.js"), "utf8"), context);
  return { browser, context, calls, onRequest: browser.proxy.onRequest.listeners[0] };
}

const ON = {
  enabled: true,
  profiles: [{ id: "a", name: "A", type: "http", host: "127.0.0.1", port: 8080 }],
  activeProfileId: "a",
};
const pageRequest = (url) => ({ url, tabId: 3, requestId: String(Math.random()), incognito: false, cookieStoreId: "firefox-default" });

test("requests during startup wait for stored settings instead of going direct", async () => {
  const bg = loadBackground({ stored: ON, storageDelayMs: 50 });
  const early = bg.onRequest(pageRequest("http://restored-tab.test/"));
  assert.ok(early && typeof early.then === "function", "early request should be held with a promise");
  const result = await early;
  assert.ok(Array.isArray(result), `expected proxy list, got ${JSON.stringify(result)}`);
  assert.equal(result[0].host, "127.0.0.1");
  assert.equal(result[0].port, 8080);
  assert.equal(result[1], null, "list must end with null so Firefox does not fail over");
});

test("after load, requests are answered synchronously", async () => {
  const bg = loadBackground({ stored: ON });
  await new Promise((r) => setTimeout(r, 10));
  const result = bg.onRequest(pageRequest("http://a.test/"));
  assert.ok(Array.isArray(result));
});

test("switched off: direct", async () => {
  const bg = loadBackground({ stored: { ...ON, enabled: false } });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual({ ...bg.onRequest(pageRequest("http://a.test/")) }, { type: "direct" });
});

test("corrupt stored settings fall back to safe defaults (off)", async () => {
  const bg = loadBackground({ stored: "garbage" });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual({ ...bg.onRequest(pageRequest("http://a.test/")) }, { type: "direct" });
});

test("proxy errors on routed requests flip health to error and notify once", async () => {
  const bg = loadBackground({ stored: ON });
  await new Promise((r) => setTimeout(r, 10));
  const onError = bg.browser.webRequest.onErrorOccurred.listeners[0];
  for (let i = 0; i < 3; i++) {
    const details = pageRequest(`http://down-${i}.test/`);
    bg.onRequest(details);
    onError({ requestId: details.requestId, error: "NS_ERROR_PROXY_CONNECTION_REFUSED" });
  }
  assert.equal(bg.calls.notifications.length, 1, "notifications are throttled");
  assert.ok(bg.calls.badge.some((b) => b.text === "ERR"), "badge shows ERR");
});

test("errors on requests that were not proxied are ignored", async () => {
  const bg = loadBackground({ stored: { ...ON, enabled: false } });
  await new Promise((r) => setTimeout(r, 10));
  const details = pageRequest("http://a.test/");
  bg.onRequest(details);
  bg.browser.webRequest.onErrorOccurred.listeners[0]({ requestId: details.requestId, error: "NS_ERROR_CONNECTION_REFUSED" });
  assert.equal(bg.calls.notifications.length, 0);
});

test("proxy auth supplies credentials once, then cancels instead of looping", async () => {
  const stored = { ...ON, profiles: [{ ...ON.profiles[0], username: "u", password: "p" }] };
  const bg = loadBackground({ stored });
  await new Promise((r) => setTimeout(r, 10));
  const details = pageRequest("http://a.test/");
  bg.onRequest(details);
  const onAuth = bg.browser.webRequest.onAuthRequired.listeners[0];
  const challenge = { requestId: details.requestId, isProxy: true, challenger: { host: "127.0.0.1", port: 8080 } };
  assert.deepEqual({ ...onAuth(challenge).authCredentials }, { username: "u", password: "p" });
  assert.deepEqual({ ...onAuth(challenge) }, { cancel: true });
  assert.deepEqual({ ...onAuth({ ...challenge, isProxy: false }) }, {}, "server (non-proxy) auth is left alone");
  assert.deepEqual({ ...onAuth({ ...challenge, requestId: "x", challenger: { host: "evil.test", port: 8080 } }) }, {},
    "credentials are only sent to the configured proxy");
});

test("messages from other extensions are ignored", async () => {
  const bg = loadBackground({ stored: ON });
  const onMessage = bg.browser.runtime.onMessage.listeners[0];
  assert.equal(onMessage({ type: "toggle" }, { id: "someone-else@evil" }), undefined);
  assert.equal(typeof onMessage({ type: "getState", tabId: -1 }, { id: "detour@test" }).then, "function");
});

// The background page's own fetch: no tab, extension origin.
const backgroundRequest = (url) => ({
  url, tabId: -1, requestId: String(Math.random()), incognito: false, cookieStoreId: "firefox-default",
  originUrl: "moz-extension://uuid/_generated_background_page.html", documentUrl: "moz-extension://uuid/_generated_background_page.html",
});

test("Test connection routes its own probe through the tested profile, whatever the routing settings", async () => {
  const stored = {
    ...ON, enabled: false, scope: "private", mode: "include", containers: ["firefox-container-1"], bypassList: ["detour-probe.invalid"],
    profiles: [...ON.profiles, { id: "b", name: "B", type: "socks", host: "10.0.0.2", port: 1080 }],
  };
  const seen = [];
  let bg;
  bg = loadBackground({
    stored,
    fetch: async (url) => {
      seen.push({ url, routed: bg.onRequest(backgroundRequest(url)) });
      // While the test runs, a web page hitting the probe host is not proxied.
      const page = { ...pageRequest(url), originUrl: "https://evil.test/", documentUrl: "https://evil.test/" };
      seen.push({ url, routed: bg.onRequest(page) });
      return { status: 200 };
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  const onMessage = bg.browser.runtime.onMessage.listeners[0];
  for (const profileId of ["a", "b"]) {
    const result = await onMessage({ type: "testConnection", profileId }, { id: "detour@test" });
    assert.equal(result.ok, true, JSON.stringify(result));
  }
  assert.equal(seen.length, 4);
  assert.match(seen[0].url, /^http:\/\/detour-probe\.invalid\/\?detour-probe=[0-9a-f]{32}$/);
  assert.notEqual(seen[0].url, seen[2].url, "each test uses a fresh token");
  assert.equal(seen[0].routed[0].host, "127.0.0.1");
  assert.equal(seen[2].routed[0].host, "10.0.0.2");
  assert.deepEqual({ ...seen[1].routed }, { type: "direct" });
  assert.deepEqual({ ...seen[3].routed }, { type: "direct" });

  // After the test, even the exact same probe URL from the background is not proxied.
  assert.deepEqual({ ...bg.onRequest(backgroundRequest(seen[0].url)) }, { type: "direct" });
});

test("web pages cannot route requests through the proxy via the probe host", async () => {
  for (const stored of [{ ...ON, enabled: false }, ON]) {
    const bg = loadBackground({ stored });
    await new Promise((r) => setTimeout(r, 10));
    const onMessage = bg.browser.runtime.onMessage.listeners[0];
    await onMessage({ type: "setTabOverride", tabId: 3, value: "direct" }, { id: "detour@test" });
    for (const url of ["http://detour-probe.invalid/", "http://detour-probe.invalid/?detour-probe=x", "https://detour-probe.invalid/a.png"]) {
      assert.deepEqual({ ...bg.onRequest(pageRequest(url)) }, { type: "direct" }, url);
      assert.deepEqual({ ...bg.onRequest(backgroundRequest(url)) }, { type: "direct" }, url);
    }
  }
});

test("private-window requests are not dropped by the container filter", async () => {
  const bg = loadBackground({ stored: { ...ON, scope: "all", containers: ["firefox-default"] } });
  await new Promise((r) => setTimeout(r, 10));
  const result = bg.onRequest({ ...pageRequest("http://private.test/"), incognito: true, cookieStoreId: "firefox-private" });
  assert.ok(Array.isArray(result), `expected proxy, got ${JSON.stringify(result)}`);
  assert.equal(result[0].host, "127.0.0.1");
});
