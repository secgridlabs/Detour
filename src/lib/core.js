/*
 * Detour core: pure routing and settings logic, shared by the background
 * script, the extension pages and the Node unit tests. No browser APIs here.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DetourCore = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const PROXY_TYPES = ["http", "https", "socks", "socks4"];
  const SCOPES = ["all", "normal", "private"];
  const MODES = ["all", "include"];
  const TAB_OVERRIDES = ["proxy", "direct"];
  // "Test connection" fetches this host through the profile under test. Only the
  // extension's own probe (no tab, no web page, carrying the per-test token in
  // PROBE_PARAM) is proxied; any other request to it goes direct and fails.
  // The .invalid TLD never resolves, so any HTTP answer must come from the proxy.
  const PROBE_HOST = "detour-probe.invalid";
  const PROBE_PARAM = "detour-probe";
  const FAILOVER_TIMEOUT_SECONDS = 5;
  const MAX_LIST_ENTRIES = 2000;
  const DEFAULT_PORTS = { "http:": 80, "ws:": 80, "https:": 443, "wss:": 443, "ftp:": 21 };

  const DEFAULT_PROFILE = Object.freeze({
    id: "default",
    name: "Local proxy",
    type: "http",
    host: "127.0.0.1",
    port: 8080,
    username: "",
    password: "",
    proxyDNS: true,
    caUrl: "",
  });

  const DEFAULT_SETTINGS = Object.freeze({
    version: 1,
    enabled: false,
    activeProfileId: DEFAULT_PROFILE.id,
    profiles: [DEFAULT_PROFILE],
    scope: "all",
    mode: "all",
    includeList: [],
    bypassList: [],
    proxyLocalhost: false,
    proxyBrowserTraffic: false,
    containers: [],
    showCount: true,
    notifyOnError: true,
  });

  // ---------- small helpers ----------

  function validPort(port) {
    return Number.isInteger(port) && port >= 1 && port <= 65535;
  }

  function bool(value, fallback) {
    return typeof value === "boolean" ? value : fallback;
  }

  function escapeRegex(text) {
    return text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }

  function ipv4ToInt(text) {
    const parts = String(text).split(".");
    if (parts.length !== 4) return null;
    let value = 0;
    for (const part of parts) {
      if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
      value = value * 256 + Number(part);
    }
    return value >>> 0;
  }

  // Parses an IPv6 address (no brackets, no zone) into 8 16-bit words, expanding
  // "::" and an embedded IPv4 tail. Returns null when it is not valid IPv6.
  function ipv6ToWords(text) {
    text = String(text).toLowerCase();
    if (!/^[0-9a-f:.]+$/.test(text) || !text.includes(":")) return null;
    const halves = text.split("::");
    if (halves.length > 2) return null;
    const parse = (part) => {
      if (part === "") return [];
      const groups = part.split(":");
      const words = [];
      for (let i = 0; i < groups.length; i++) {
        const group = groups[i];
        if (i === groups.length - 1 && group.includes(".")) {
          const v4 = ipv4ToInt(group);
          if (v4 === null) return null;
          words.push(v4 >>> 16, v4 & 0xffff);
        } else if (/^[0-9a-f]{1,4}$/.test(group)) {
          words.push(parseInt(group, 16));
        } else {
          return null;
        }
      }
      return words;
    };
    const head = parse(halves[0]);
    const tail = halves.length === 2 ? parse(halves[1]) : [];
    if (!head || !tail) return null;
    if (halves.length === 1) return head.length === 8 ? head : null;
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    return [...head, ...new Array(missing).fill(0), ...tail];
  }

  function ipv6InRange(words, base, bits) {
    for (let i = 0; i < 8 && bits > 0; i++, bits -= 16) {
      const mask = bits >= 16 ? 0xffff : (0xffff << (16 - bits)) & 0xffff;
      if ((words[i] & mask) !== (base[i] & mask)) return false;
    }
    return true;
  }

  function newId() {
    return "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function isWebUrl(url) {
    return typeof url === "string" && /^(https?|wss?):/i.test(url);
  }

  // ---------- endpoints ----------

  // Accepts what people paste into a host field ("http://127.0.0.1:8080/",
  // "localhost:8080", "[::1]:8080", "proxy.lan") and returns { host, port }.
  // port is null when the input carried none. Returns null when unusable.
  function parseEndpoint(input) {
    let text = String(input == null ? "" : input).trim();
    text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/\/.*$/, "");
    if (!text || /\s/.test(text)) return null;

    let host = text;
    let port = null;
    const bracketed = text.match(/^\[([0-9a-f:.]+)\](?::(\d*))?$/i);
    if (bracketed) {
      host = bracketed[1];
      port = bracketed[2] || null;
    } else if ((text.match(/:/g) || []).length === 1) {
      [host, port] = text.split(":");
      port = port || null;
    } else if (text.includes(":") && !/^[0-9a-f:.]+$/i.test(text)) {
      return null;
    }

    if (!host || !/^[a-z0-9.\-_:]+$/i.test(host)) return null;
    if (port !== null) {
      if (!/^\d+$/.test(port)) return null;
      port = Number(port);
      if (!validPort(port)) return null;
    }
    return { host: host.toLowerCase(), port };
  }

  // { host, port } for a request URL, with the scheme's default port filled in.
  function requestTarget(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (e) {
      return null;
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!host) return null;
    const port = parsed.port ? Number(parsed.port) : DEFAULT_PORTS[parsed.protocol] || null;
    return { host, port };
  }

  function isLocalhost(host) {
    if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
    const ip = ipv4ToInt(host);
    return ip !== null && ip >>> 24 === 127;
  }

  // ---------- host patterns (include / bypass lists) ----------

  // Supported forms, one per line (# starts a comment):
  //   example.com          exact host
  //   *.example.com        example.com and every subdomain
  //   api-*.example.com    glob; * matches any run of characters
  //   example.com:8443     any of the above restricted to one port
  //   10.0.0.0/8           IPv4 CIDR range
  //   fd00::/8             IPv6 CIDR range (brackets optional: [2001:db8::]/32)
  //   [::1]:8080           IPv6 literal (optionally with port)
  // A pasted URL keeps working: its scheme and path are ignored.
  function parsePattern(line) {
    const source = String(line == null ? "" : line).trim();
    let text = source.toLowerCase();
    if (!text || text.startsWith("#")) return null;
    const hadScheme = /^[a-z][a-z0-9+.-]*:\/\//.test(text);
    text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");

    // Bare address/prefix input must be a valid IPv4 or IPv6 CIDR range.
    const cidr = hadScheme ? null : text.match(/^(\[[0-9a-f:.]*\]|[0-9a-f.]*:[0-9a-f.]*:[0-9a-f:.]*|[\d.]+)\/(.+)$/);
    if (cidr) {
      const address = cidr[1].replace(/^\[|\]$/g, "");
      const bits = /^\d{1,3}$/.test(cidr[2]) ? Number(cidr[2]) : Infinity;
      const base = ipv4ToInt(address);
      if (base !== null && !cidr[1].startsWith("[") && bits <= 32) {
        return { kind: "cidr", base, bits, port: null, source };
      }
      const words = ipv6ToWords(address);
      if (words && bits <= 128) return { kind: "cidr6", words, bits, port: null, source };
      return { error: true, source };
    }

    text = text.replace(/\/.*$/, "");
    let host = text;
    let port = null;
    const bracketed = text.match(/^\[([0-9a-f:.]+)\](?::(\d+))?$/);
    if (bracketed) {
      host = bracketed[1];
      port = bracketed[2] ? Number(bracketed[2]) : null;
    } else if ((text.match(/:/g) || []).length === 1) {
      const [h, p] = text.split(":");
      if (!/^\d+$/.test(p)) return { error: true, source };
      host = h;
      port = Number(p);
    }
    if (!host || !/^[a-z0-9.*\-_:]+$/.test(host) || (port !== null && !validPort(port))) {
      return { error: true, source };
    }
    // IPv6 literal: compare addresses, not spellings ([2001:db8:0:0::1] == 2001:db8::1).
    if (host.includes(":") && !host.includes("*")) {
      const words = ipv6ToWords(host);
      if (!words) return { error: true, source };
      return { kind: "cidr6", words, bits: 128, port, source };
    }

    const glob = (g) => g.split("*").map(escapeRegex).join(".*");
    const regex = host.startsWith("*.")
      ? new RegExp("^(?:.*\\.)?" + glob(host.slice(2)) + "$")
      : new RegExp("^" + glob(host) + "$");
    return { kind: "host", regex, port, source };
  }

  // Returns { patterns, invalid } where invalid lists the lines that could not be parsed.
  function compileList(lines) {
    const patterns = [];
    const invalid = [];
    for (const line of lines || []) {
      const pattern = parsePattern(line);
      if (!pattern) continue;
      if (pattern.error) invalid.push(pattern.source);
      else patterns.push(pattern);
    }
    return { patterns, invalid };
  }

  function matchesPattern(pattern, target) {
    if (pattern.port !== null && pattern.port !== target.port) return false;
    if (pattern.kind === "cidr") {
      const ip = ipv4ToInt(target.host);
      if (ip === null) return false;
      const mask = pattern.bits === 0 ? 0 : (0xffffffff << (32 - pattern.bits)) >>> 0;
      return ((ip ^ pattern.base) & mask) >>> 0 === 0;
    }
    if (pattern.kind === "cidr6") {
      const words = ipv6ToWords(target.host);
      return !!words && ipv6InRange(words, pattern.words, pattern.bits);
    }
    return pattern.regex.test(target.host);
  }

  function matchesAny(patterns, target) {
    return patterns.some((pattern) => matchesPattern(pattern, target));
  }

  function compileLists(settings) {
    return {
      include: compileList(settings.includeList).patterns,
      bypass: compileList(settings.bypassList).patterns,
    };
  }

  // ---------- routing decision ----------

  function inScope(scope, incognito) {
    if (scope === "normal") return !incognito;
    if (scope === "private") return !!incognito;
    return true;
  }

  // Firefox's own background requests (telemetry, updates, Safe Browsing,
  // OCSP) and other extensions' requests: no tab and no web page behind them.
  // Service-worker requests have no tab either but carry a web originUrl.
  function isBrowserInternal(details) {
    return details.tabId === -1 && !isWebUrl(details.originUrl) && !isWebUrl(details.documentUrl);
  }

  // True only for the extension's own "Test connection" request: no tab, no web
  // page behind it, and the unguessable token of the test currently running.
  function isOwnProbe(details, probeToken) {
    if (!probeToken || !isBrowserInternal(details)) return false;
    try {
      return new URL(details.url).searchParams.get(PROBE_PARAM) === probeToken;
    } catch (e) {
      return false;
    }
  }

  // Decides whether one request goes to the proxy. Returns { proxy, reason }.
  // Order: probe > tab "direct" > global switch/scope/containers (skipped for
  // tabs forced to "proxy") > browser traffic > localhost > bypass > include.
  // probeToken is the token of the running connection test, if any.
  function decide(settings, lists, details, tabOverride, probeToken) {
    const target = requestTarget(details.url);
    if (!target) return { proxy: false, reason: "unsupported-url" };
    if (target.host === PROBE_HOST) {
      return isOwnProbe(details, probeToken) ? { proxy: true, reason: "probe" } : { proxy: false, reason: "probe-foreign" };
    }
    if (tabOverride === "direct") return { proxy: false, reason: "tab-direct" };

    const forced = tabOverride === "proxy";
    if (!forced) {
      if (!settings.enabled) return { proxy: false, reason: "disabled" };
      if (!inScope(settings.scope, details.incognito)) return { proxy: false, reason: "scope" };
      // Containers do not exist in private windows; those follow the window scope only.
      if (settings.containers.length && !details.incognito && !settings.containers.includes(details.cookieStoreId)) {
        return { proxy: false, reason: "container" };
      }
    }
    if (!settings.proxyBrowserTraffic && isBrowserInternal(details)) {
      return { proxy: false, reason: "browser-traffic" };
    }
    if (!settings.proxyLocalhost && isLocalhost(target.host)) return { proxy: false, reason: "localhost" };
    if (matchesAny(lists.bypass, target)) return { proxy: false, reason: "bypass" };
    if (!forced && settings.mode === "include" && !matchesAny(lists.include, target)) {
      return { proxy: false, reason: "not-included" };
    }
    return { proxy: true, reason: forced ? "tab-proxy" : "rule" };
  }

  function buildProxyInfo(profile) {
    const info = {
      type: profile.type,
      host: profile.host,
      port: profile.port,
      failoverTimeout: FAILOVER_TIMEOUT_SECONDS,
    };
    if (profile.type === "socks" || profile.type === "socks4") {
      info.proxyDNS = profile.proxyDNS;
    }
    if (profile.type === "socks" && profile.username) {
      info.username = profile.username;
      info.password = profile.password;
    }
    return info;
  }

  // ---------- settings ----------

  function normalizeList(value) {
    const lines = typeof value === "string" ? value.split(/\r?\n/) : Array.isArray(value) ? value : [];
    const seen = new Set();
    const out = [];
    for (const raw of lines) {
      if (typeof raw !== "string") continue;
      const line = raw.trim().slice(0, 255);
      if (!line || seen.has(line)) continue;
      seen.add(line);
      out.push(line);
      if (out.length >= MAX_LIST_ENTRIES) break;
    }
    return out;
  }

  function normalizeCaUrl(value) {
    if (typeof value !== "string" || !value.trim()) return "";
    try {
      const url = new URL(value.trim());
      return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
    } catch (e) {
      return "";
    }
  }

  // Returns a clean profile, or null if it has no usable host/port.
  function normalizeProfile(raw) {
    if (!raw || typeof raw !== "object") return null;
    const endpoint = parseEndpoint(raw.host);
    if (!endpoint) return null;
    const port = validPort(Number(raw.port)) ? Number(raw.port) : endpoint.port;
    if (!validPort(port)) return null;
    const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
    const id = typeof raw.id === "string" && /^[a-z0-9_-]{1,40}$/i.test(raw.id) ? raw.id : newId();
    return {
      id,
      name: str(raw.name, 60).trim() || `${endpoint.host}:${port}`,
      type: PROXY_TYPES.includes(raw.type) ? raw.type : "http",
      host: endpoint.host,
      port,
      username: str(raw.username, 255),
      password: str(raw.password, 255),
      proxyDNS: bool(raw.proxyDNS, true),
      caUrl: normalizeCaUrl(raw.caUrl),
    };
  }

  // Turns anything (stored data, an imported file, a partial update) into a
  // complete, valid settings object.
  function normalizeSettings(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const d = DEFAULT_SETTINGS;

    const profiles = [];
    const ids = new Set();
    for (const candidate of Array.isArray(src.profiles) ? src.profiles : []) {
      const profile = normalizeProfile(candidate);
      if (!profile) continue;
      while (ids.has(profile.id)) profile.id = newId();
      ids.add(profile.id);
      profiles.push(profile);
    }
    if (!profiles.length) profiles.push({ ...DEFAULT_PROFILE });
    const activeProfileId = ids.has(src.activeProfileId) ? src.activeProfileId : profiles[0].id;

    const containers = Array.isArray(src.containers)
      ? [...new Set(src.containers.filter((c) => typeof c === "string" && c.length <= 100))]
      : [];

    return {
      version: 1,
      enabled: bool(src.enabled, d.enabled),
      activeProfileId,
      profiles,
      scope: SCOPES.includes(src.scope) ? src.scope : d.scope,
      mode: MODES.includes(src.mode) ? src.mode : d.mode,
      includeList: normalizeList(src.includeList),
      bypassList: normalizeList(src.bypassList),
      proxyLocalhost: bool(src.proxyLocalhost, d.proxyLocalhost),
      proxyBrowserTraffic: bool(src.proxyBrowserTraffic, d.proxyBrowserTraffic),
      containers,
      showCount: bool(src.showCount, d.showCount),
      notifyOnError: bool(src.notifyOnError, d.notifyOnError),
    };
  }

  function activeProfile(settings) {
    return settings.profiles.find((p) => p.id === settings.activeProfileId) || settings.profiles[0];
  }

  // ---------- backup ----------

  const EXPORT_FORMAT = "detour-settings";

  function exportSettings(settings, includeSecrets) {
    const copy = normalizeSettings(settings);
    if (!includeSecrets) {
      for (const profile of copy.profiles) profile.password = "";
    }
    return { format: EXPORT_FORMAT, version: 1, exportedAt: new Date().toISOString(), settings: copy };
  }

  // Parses an exported file (or a bare settings object). Passwords left out
  // of the file are kept from `current` when the profile is otherwise the same.
  function importSettings(text, current) {
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      throw new Error("The file is not valid JSON.");
    }
    if (!data || typeof data !== "object") throw new Error("The file does not contain settings.");
    if (data.format !== undefined && data.format !== EXPORT_FORMAT) {
      throw new Error("This is not a Detour settings file.");
    }
    const imported = normalizeSettings(data.format === EXPORT_FORMAT ? data.settings : data);
    if (current) {
      for (const profile of imported.profiles) {
        const old = current.profiles.find((p) => p.id === profile.id);
        if (!profile.password && old && old.host === profile.host && old.port === profile.port &&
            old.username === profile.username && old.type === profile.type) {
          profile.password = old.password;
        }
      }
    }
    return imported;
  }

  // ---------- settings page ----------

  function deepEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]));
  }

  // Field-level merge for the settings page: keys the user edited (draft differs
  // from the baseline the page loaded) come from the draft, everything else from
  // the latest stored settings, so changes made elsewhere meanwhile survive.
  function mergeEdits(baseline, draft, latest) {
    const merged = { ...latest };
    for (const key of Object.keys(draft)) {
      if (!deepEqual(draft[key], baseline[key])) merged[key] = draft[key];
    }
    return merged;
  }

  // ---------- display ----------

  // Fits a request count into the 4-character toolbar badge.
  function formatCount(n) {
    if (n < 1000) return String(n);
    if (n < 10000) return (Math.floor(n / 100) / 10).toFixed(1).replace(/\.0$/, "") + "k";
    if (n < 1000000) return Math.floor(n / 1000) + "k";
    return "1M+";
  }

  // Classifies a webRequest error string seen on a proxied request.
  function classifyError(error) {
    const text = String(error || "");
    if (/BINDING_ABORTED|NS_ERROR_ABORT/.test(text)) return null;
    if (/SEC_ERROR|MOZILLA_PKIX|SSL_ERROR/.test(text)) return "tls";
    if (/PROXY|SOCKS|CONNECTION_REFUSED|UNKNOWN_HOST|NET_TIMEOUT|NET_RESET|NET_INTERRUPT|CONNECTION_CLOSED/.test(text)) {
      return "proxy";
    }
    return null;
  }

  return {
    PROXY_TYPES,
    SCOPES,
    MODES,
    TAB_OVERRIDES,
    PROBE_HOST,
    PROBE_PARAM,
    DEFAULT_PROFILE,
    DEFAULT_SETTINGS,
    newId,
    validPort,
    parseEndpoint,
    requestTarget,
    isLocalhost,
    parsePattern,
    compileList,
    compileLists,
    matchesAny,
    inScope,
    isBrowserInternal,
    isOwnProbe,
    decide,
    buildProxyInfo,
    normalizeProfile,
    normalizeSettings,
    activeProfile,
    exportSettings,
    importSettings,
    deepEqual,
    mergeEdits,
    formatCount,
    classifyError,
  };
});
