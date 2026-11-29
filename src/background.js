/* global DetourCore */
"use strict";

const core = DetourCore;
const BRAND_COLOR = "#7048e8";
const ERROR_COLOR = "#e03131";
const TAB_DIRECT_COLOR = "#868e96";
const PROBE_TIMEOUT_MS = 6000;
const NOTIFY_INTERVAL_MS = 60000;
const MAX_TRACKED_REQUESTS = 5000;

let settings = core.normalizeSettings({});
let lists = core.compileLists(settings);
let loaded = false;

const tabOverrides = new Map(); // tabId -> "proxy" | "direct"
const routedRequests = new Map(); // requestId -> profile, for health and proxy auth
const authAttempts = new Set();
let health = { status: "unknown", message: "", at: 0 };
let routedCount = 0;
let probeProfile = null;
let probeToken = null; // secret carried by the running test's request; see core.isOwnProbe
let lastNotifiedAt = 0;

// ---------- settings ----------

function applySettings(next) {
  const previous = core.activeProfile(settings);
  settings = next;
  lists = core.compileLists(settings);
  const current = core.activeProfile(settings);
  if (previous.host !== current.host || previous.port !== current.port || previous.type !== current.type) {
    setHealth("unknown", "");
  }
  refreshUi();
}

async function loadSettings() {
  try {
    const { settings: stored } = await browser.storage.local.get("settings");
    applySettings(core.normalizeSettings(stored));
  } catch (error) {
    console.error("Detour: could not load settings, using defaults.", error);
  }
  loaded = true;
}

const ready = loadSettings();

async function saveSettings(next) {
  const normalized = core.normalizeSettings(next);
  await browser.storage.local.set({ settings: normalized });
  applySettings(normalized);
  return normalized;
}

browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.settings) {
    applySettings(core.normalizeSettings(changes.settings.newValue));
  }
});

// ---------- routing ----------

function route(details) {
  const decision = core.decide(settings, lists, details, tabOverrides.get(details.tabId), probeToken);
  if (!decision.proxy) return { type: "direct" };

  const profile = decision.reason === "probe" && probeProfile ? probeProfile : core.activeProfile(settings);
  trackRequest(details.requestId, profile);
  if (decision.reason !== "probe") {
    routedCount++;
    scheduleBadgeRefresh();
  }
  // The trailing null stops Firefox from falling back to other proxy settings
  // (or going direct) when this proxy is unreachable: the request fails instead.
  return [core.buildProxyInfo(profile), null];
}

// Requests can arrive before stored settings have loaded (session restore at
// startup); hold those until the real settings are known instead of leaking them.
function handleProxyRequest(details) {
  return loaded ? route(details) : ready.then(() => route(details));
}

browser.proxy.onRequest.addListener(handleProxyRequest, { urls: ["<all_urls>"] });

browser.proxy.onError.addListener((error) => {
  console.error("Detour proxy error:", error.message);
  setHealth("error", error.message);
});

function trackRequest(requestId, profile) {
  if (routedRequests.size >= MAX_TRACKED_REQUESTS) {
    routedRequests.delete(routedRequests.keys().next().value);
  }
  routedRequests.set(requestId, profile);
}

function forgetRequest(details) {
  routedRequests.delete(details.requestId);
  authAttempts.delete(details.requestId);
}

// ---------- health ----------

function setHealth(status, message) {
  const changed = health.status !== status || health.message !== message;
  health = { status, message, at: Date.now() };
  if (!changed) return;
  refreshUi();
  if (status === "error" && settings.enabled && settings.notifyOnError) notifyError(message);
}

function notifyError(message) {
  const now = Date.now();
  if (now - lastNotifiedAt < NOTIFY_INTERVAL_MS) return;
  lastNotifiedAt = now;
  const profile = core.activeProfile(settings);
  browser.notifications.create("detour-proxy-error", {
    type: "basic",
    iconUrl: browser.runtime.getURL("icons/on.svg"),
    title: "Detour: proxy unreachable",
    message: `${profile.host}:${profile.port} is not answering (${message}). Proxied requests are being blocked.`,
  });
}

const ALL_URLS = { urls: ["<all_urls>"] };

browser.webRequest.onResponseStarted.addListener((details) => {
  if (routedRequests.has(details.requestId) && probeProfile === null) setHealth("ok", "");
}, ALL_URLS);

browser.webRequest.onCompleted.addListener(forgetRequest, ALL_URLS);

browser.webRequest.onErrorOccurred.addListener((details) => {
  if (routedRequests.has(details.requestId) && probeProfile === null) {
    const kind = core.classifyError(details.error);
    if (kind === "proxy") setHealth("error", details.error);
    else if (kind === "tls") setHealth("tls", details.error);
  }
  forgetRequest(details);
}, ALL_URLS);

async function testConnection(profileId) {
  if (probeProfile) return { ok: false, message: "A test is already running." };
  const profile = settings.profiles.find((p) => p.id === profileId) || core.activeProfile(settings);
  probeProfile = profile;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  probeToken = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const started = Date.now();
  try {
    const response = await fetch(`http://${core.PROBE_HOST}/?${core.PROBE_PARAM}=${probeToken}`, {
      cache: "no-store",
      credentials: "omit",
      redirect: "manual",
      signal: controller.signal,
    });
    const result = { ok: true, status: response.status, ms: Date.now() - started };
    if (response.status === 407) {
      return { ok: false, message: "The proxy is reachable but rejected the credentials (407)." };
    }
    return result;
  } catch (error) {
    if (controller.signal.aborted) {
      return {
        ok: false,
        message: `No answer within ${PROBE_TIMEOUT_MS / 1000}s. The proxy may be holding the request (intercept on?) or be unreachable.`,
      };
    }
    return { ok: false, message: `Could not reach ${profile.host}:${profile.port}.` };
  } finally {
    clearTimeout(timer);
    probeProfile = null;
    probeToken = null;
  }
}

async function testAndRecord(profileId) {
  const result = await testConnection(profileId);
  const tested = settings.profiles.find((p) => p.id === profileId) || core.activeProfile(settings);
  if (tested.id === core.activeProfile(settings).id) {
    setHealth(result.ok ? "ok" : "error", result.ok ? "" : result.message);
  }
  return result;
}

// ---------- proxy authentication (HTTP / HTTPS proxies) ----------

browser.webRequest.onAuthRequired.addListener(
  (details) => {
    if (!details.isProxy) return {};
    const profile = routedRequests.get(details.requestId) || core.activeProfile(settings);
    const challenger = details.challenger || {};
    if (!profile.username || challenger.host !== profile.host || challenger.port !== profile.port) return {};
    if (authAttempts.has(details.requestId)) {
      setHealth("error", "The proxy rejected the saved username or password.");
      return { cancel: true };
    }
    authAttempts.add(details.requestId);
    return { authCredentials: { username: profile.username, password: profile.password } };
  },
  ALL_URLS,
  ["blocking"]
);

// ---------- toolbar button ----------

let badgeTimer = null;

function scheduleBadgeRefresh() {
  if (badgeTimer || !settings.showCount) return;
  badgeTimer = setTimeout(() => {
    badgeTimer = null;
    refreshUi();
  }, 400);
}

function refreshUi() {
  const on = settings.enabled;
  const profile = core.activeProfile(settings);
  const action = browser.browserAction;

  let text = "";
  let color = BRAND_COLOR;
  let title = "Detour: OFF";
  if (on) {
    title = `Detour: ON via ${profile.name} (${profile.host}:${profile.port})`;
    if (health.status === "error") {
      text = "ERR";
      color = ERROR_COLOR;
      title += ` - proxy unreachable`;
    } else {
      text = settings.showCount && routedCount > 0 ? core.formatCount(routedCount) : "ON";
    }
  }
  action.setIcon({ path: on ? "icons/on.svg" : "icons/off.svg" });
  action.setTitle({ title });
  action.setBadgeText({ text });
  action.setBadgeBackgroundColor({ color });
  for (const tabId of tabOverrides.keys()) applyTabBadge(tabId);
}

function applyTabBadge(tabId) {
  const override = tabOverrides.get(tabId);
  const action = browser.browserAction;
  const ignore = () => {}; // the tab may have closed in the meantime
  if (!override) {
    action.setIcon({ tabId }).catch(ignore);
    action.setTitle({ tabId, title: null }).catch(ignore);
    action.setBadgeText({ tabId, text: null }).catch(ignore);
    action.setBadgeBackgroundColor({ tabId, color: null }).catch(ignore);
    return;
  }
  const proxied = override === "proxy";
  action.setIcon({ tabId, path: proxied ? "icons/on.svg" : "icons/off.svg" }).catch(ignore);
  action.setTitle({ tabId, title: proxied ? "Detour: this tab is forced through the proxy" : "Detour: this tab is forced direct" }).catch(ignore);
  action.setBadgeText({ tabId, text: proxied ? "TAB" : "OFF" }).catch(ignore);
  action.setBadgeBackgroundColor({ tabId, color: proxied ? BRAND_COLOR : TAB_DIRECT_COLOR }).catch(ignore);
}

function setTabOverride(tabId, value) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  if (core.TAB_OVERRIDES.includes(value)) tabOverrides.set(tabId, value);
  else tabOverrides.delete(tabId);
  applyTabBadge(tabId);
}

browser.tabs.onRemoved.addListener((tabId) => tabOverrides.delete(tabId));
browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading" && tabOverrides.has(tabId)) applyTabBadge(tabId);
});

async function toggle() {
  return saveSettings({ ...settings, enabled: !settings.enabled });
}

browser.commands.onCommand.addListener((command) => {
  if (command === "toggle-proxy") toggle();
});

// ---------- context menu ----------

const MENU = {
  bypass: "detour-bypass-host",
  include: "detour-include-host",
  separator: "detour-separator",
  follow: "detour-tab-follow",
  proxy: "detour-tab-proxy",
  direct: "detour-tab-direct",
};

function hostOf(url) {
  const target = core.requestTarget(url || "");
  return target && /^https?:/.test(url) ? target.host : null;
}

function menuHost(info, tab) {
  return hostOf(info.linkUrl) || hostOf(info.pageUrl) || hostOf(tab && tab.url);
}

async function createMenus() {
  await browser.menus.removeAll();
  const contexts = ["page", "link", "tab"];
  browser.menus.create({ id: MENU.bypass, title: "Always send this site direct", contexts });
  browser.menus.create({ id: MENU.include, title: "Add this site to the include list", contexts });
  browser.menus.create({ id: MENU.separator, type: "separator", contexts: ["page", "tab"] });
  browser.menus.create({ id: MENU.follow, type: "radio", title: "This tab: follow the main switch", contexts: ["page", "tab"], checked: true });
  browser.menus.create({ id: MENU.proxy, type: "radio", title: "This tab: always use the proxy", contexts: ["page", "tab"] });
  browser.menus.create({ id: MENU.direct, type: "radio", title: "This tab: always go direct", contexts: ["page", "tab"] });
}

browser.menus.onShown.addListener((info, tab) => {
  const host = menuHost(info, tab);
  const override = tab ? tabOverrides.get(tab.id) : undefined;
  browser.menus.update(MENU.bypass, { title: host ? `Always send ${host} direct` : "Always send this site direct", enabled: !!host });
  browser.menus.update(MENU.include, { title: host ? `Add ${host} to the include list` : "Add this site to the include list", enabled: !!host });
  browser.menus.update(MENU.follow, { checked: !override });
  browser.menus.update(MENU.proxy, { checked: override === "proxy" });
  browser.menus.update(MENU.direct, { checked: override === "direct" });
  browser.menus.refresh();
});

async function handleMenuClick(info, tab) {
  const host = menuHost(info, tab);
  switch (info.menuItemId) {
    case MENU.bypass:
      if (host) await saveSettings({ ...settings, bypassList: [...settings.bypassList, host] });
      break;
    case MENU.include:
      if (host) await saveSettings({ ...settings, includeList: [...settings.includeList, host] });
      break;
    case MENU.follow:
      setTabOverride(tab.id, null);
      break;
    case MENU.proxy:
      setTabOverride(tab.id, "proxy");
      break;
    case MENU.direct:
      setTabOverride(tab.id, "direct");
      break;
  }
}

browser.menus.onClicked.addListener(handleMenuClick);

// ---------- messages from the popup and settings page ----------

async function listContainers() {
  try {
    const identities = await browser.contextualIdentities.query({});
    return identities.map(({ cookieStoreId, name, color }) => ({ cookieStoreId, name, color }));
  } catch (error) {
    return null; // containers are turned off in Firefox
  }
}

async function getState(tabId) {
  await ready;
  return {
    settings,
    health,
    routedCount,
    tabOverride: tabOverrides.get(tabId) || null,
    privateAllowed: await browser.extension.isAllowedIncognitoAccess(),
    containers: await listContainers(),
  };
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (sender.id !== browser.runtime.id || !message || typeof message !== "object") return undefined;
  switch (message.type) {
    case "getState":
      return getState(message.tabId);
    case "updateSettings":
      return ready.then(() => saveSettings({ ...settings, ...message.patch }));
    case "replaceSettings":
      return ready.then(() => saveSettings(message.settings));
    case "toggle":
      return ready.then(toggle);
    case "setTabOverride":
      setTabOverride(message.tabId, message.value);
      return Promise.resolve(tabOverrides.get(message.tabId) || null);
    case "testConnection":
      return ready.then(() => testAndRecord(message.profileId));
    case "resetCount":
      routedCount = 0;
      refreshUi();
      return Promise.resolve(0);
    default:
      return undefined;
  }
});

createMenus();
