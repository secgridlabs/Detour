# Detour — Proxy Switcher for Firefox

Detour sends Firefox traffic on a detour through a proxy with one click: an intercepting proxy on your machine, a corporate HTTP proxy, or a SOCKS tunnel. You choose exactly which windows, containers, tabs and sites go through it, and Detour makes sure nothing slips past when the proxy is down.

Version 2.0.1 · Firefox 115+ (including ESR) · Manifest V2 · no data collection

Source, issues and releases: **[github.com/SecGridLabs/Detour](https://github.com/SecGridLabs/Detour)**

![Detour popup: one-click switch, proxy profile, window scope, route and per-tab control](docs/screenshots/popup.jpg)

---

## Contents

1. [Install](#install)
2. [Quick start](#quick-start)
3. [Features](#features)
4. [How routing decisions are made](#how-routing-decisions-are-made)
5. [Host pattern syntax](#host-pattern-syntax)
6. [Settings reference](#settings-reference)
7. [Safety guarantees](#safety-guarantees)
8. [Permissions and privacy](#permissions-and-privacy)
9. [Known limitations](#known-limitations)
10. [Troubleshooting](#troubleshooting)
11. [Development](#development)
12. [Testing](#testing)
13. [Releasing](#releasing)
14. [Project layout](#project-layout)
15. [License](#license)

---

## Install

**For development or personal use (temporary, until Firefox restarts)**

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and pick `src/manifest.json` (or the zip that `npm run build` writes to `dist/`).

**Permanently**

Regular Firefox only installs signed add-ons. Either:

- Submit `dist/detour_proxy_switcher-2.0.1.zip` to [addons.mozilla.org](https://addons.mozilla.org/developers/) as an **unlisted** add-on. Mozilla signs it and you get an installable `.xpi`. See [Releasing](#releasing).
- Or use Firefox Developer Edition / Nightly, set `xpinstall.signatures.required` to `false` in `about:config`, and install the zip from `about:addons` → gear → **Install Add-on From File…**.

**Recommended after installing**

- `about:addons` → Detour → **Run in Private Windows: Allow**. Needed if you want private windows proxied.
- For HTTPS interception, install your proxy's CA certificate in Firefox. Detour can open the certificate page for you (see [CA certificate helper](#ca-certificate-helper)).

## Quick start

1. Start your proxy listening on `127.0.0.1:8080` (the default profile).
2. Click the Detour toolbar icon → **Proxy OFF — click to turn on**. The icon turns colour and the badge starts counting proxied requests.
3. Click **Test connection** to confirm the proxy answers.
4. Click again (or press <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd>) to turn it off.

Use a different host/port or several proxies? Open **Settings** and edit or add profiles.

---

## Features

### One-click switch
The big button in the popup turns the proxy on or off for everything that matches your rules. The setting survives browser restarts.

| Toolbar state | Meaning |
| --- | --- |
| Grey icon, no badge | Off, everything goes direct |
| Colour icon, `ON` or a number | On; the number is how many requests were proxied this session |
| Colour icon, red `ERR` | On, but the proxy is not answering; proxied requests are blocked |
| `TAB` badge (on one tab) | That tab is forced through the proxy |
| `OFF` badge (on one tab) | That tab is forced direct |

### Keyboard shortcut
<kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd> (<kbd>Option</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd> on macOS) toggles the proxy. Change it at `about:addons` → gear → **Manage Extension Shortcuts**, or via **Settings → Toolbar & alerts → Change**.

### Proxy profiles
Save any number of proxies and switch between them from the popup's **Proxy profile** dropdown. Each profile has:

| Field | Notes |
| --- | --- |
| Name | Shown in the popup and tooltip |
| Type | HTTP, HTTPS (TLS to the proxy), SOCKS5, SOCKS4 |
| Host, Port | You can paste `http://127.0.0.1:8081/`; the port is split out automatically |
| Username / Password | Optional. SOCKS5 sends them during the handshake. For HTTP/HTTPS proxies Detour answers the proxy's `407` challenge, and only for that exact host and port |
| Resolve DNS through the proxy | SOCKS only, on by default. Sends host names to the proxy instead of looking them up locally, which prevents DNS leaks |
| CA certificate page | Optional URL served by the proxy, e.g. `http://mitm.it` |

### Window scope: normal vs private
**Apply to** chooses which windows are proxied:

- **All windows**
- **Normal windows only**: private windows connect directly.
- **Private windows only**: normal windows connect directly.

Private windows are only visible to Detour after you allow **Run in Private Windows** in `about:addons`. The popup warns you when that's missing.

### Route: everything, or only your target
- **All sites**: everything is proxied except the bypass list.
- **Include list only**: only hosts on the include list are proxied, everything else goes direct. This is ideal for keeping your proxy history limited to the target. The popup warns if the include list is empty.

### Bypass list
Hosts that always connect directly, whatever else is set (including tabs forced through the proxy). Typical entries: update servers, SSO providers, internal tools.

### Per-tab control
In the popup under **This tab**, or by right-clicking a page:

- **Follow switch** (default): the tab does whatever the main switch says.
- **Always proxy**: this tab goes through the proxy even when the main switch is off. The window scope, container filter and include list are ignored for it; the bypass list and localhost rule still apply.
- **Always direct**: this tab never uses the proxy.

Overrides last until the tab is closed.

### Per-container routing
**Settings → Containers** lists your Firefox containers (Multi-Account Containers). Tick some to proxy only those containers. "No container (regular tabs)" covers ordinary tabs. Leave all unticked to proxy every container. The filter applies to normal windows only: private windows have no containers, so they follow only the window scope.

### Context menu
Right-click a page, link or tab:

- **Always send `<host>` direct**: adds the host to the bypass list.
- **Add `<host>` to the include list**
- **This tab: follow the main switch / always use the proxy / always go direct**

### Proxy health and failure alerts
Detour watches the requests it sends to the proxy:

- A successful response marks the proxy **OK** (green dot in the popup).
- A connection failure (refused, timeout, reset, unknown proxy host, rejected credentials) marks it **Unreachable**. The badge turns red `ERR`, the popup explains, and a desktop notification appears (at most once a minute; can be switched off).
- TLS certificate errors on proxied HTTPS pages show **TLS errors** with a hint to install the proxy's CA certificate.

**Test connection** (popup, or per profile in Settings) sends one request through the proxy to `http://detour-probe.invalid/`, a name that can never resolve, so any answer must come from the proxy. It reports the round-trip time. If your proxy holds requests for manual review, the test times out after 6 s and says so.

### Request counter
The badge shows how many requests went through the proxy this session (`1.2k`, `12k`, `1M+` when large). **Reset** in the popup sets it to zero. Turn the count off in Settings to show a plain `ON`.

### CA certificate helper
If the active profile has a **CA certificate page**, the popup shows a **CA certificate** button. It opens that page in a new tab forced through the proxy, even while the main switch is off. Then import the certificate in Firefox: Settings → Privacy & Security → Certificates → **View Certificates** → **Authorities** → **Import**, and tick "Trust this CA to identify websites".

### Localhost
Requests to `localhost`, `*.localhost`, `127.0.0.0/8` and `::1` go direct by default. To proxy local apps, tick **Proxy localhost** in Settings *and* set `network.proxy.allow_hijacking_localhost` to `true` in `about:config`. Firefox blocks proxying local addresses for every proxy source, extensions included, unless that pref is set.

### Firefox background traffic filter
Firefox's own requests (telemetry, update checks, Safe Browsing, certificate revocation checks) and other add-ons' background requests are sent direct by default, so they don't clutter your proxy history. Requests made by web pages, including their service workers, are proxied as normal. Tick **Proxy Firefox's own background traffic** to include them.

### Backup: export / import / reset
- **Export settings** downloads `detour-settings-YYYY-MM-DD.json`. Passwords are left out unless you tick **Include proxy passwords**.
- **Import settings…** loads such a file. It is validated and cleaned before use, the on/off state is kept as it is, and if the file has no password for a profile you already have (same id, type, host, port and username), your saved password is kept.
- **Reset everything to defaults** asks for confirmation inline.

### Settings page

![Detour settings: proxy profiles, include and bypass lists, pattern syntax](docs/screenshots/settings.jpg)

Profiles, routing rules, containers and alerts are edited on one page with a **Save changes** bar (<kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>S</kbd> works). Problems such as a host with spaces, a port out of range or an unreadable pattern are flagged inline and block saving. The page warns before you leave it with unsaved changes. Saving never changes the on/off switch, so toggling from the toolbar while the page is open is safe.

### Light and dark
The popup and settings page follow Firefox's light/dark appearance.

---

## How routing decisions are made

For every request Firefox makes, Detour applies these checks in order. The first one that matches decides.

1. **Probe** (`detour-probe.invalid`): proxied only for Detour's own Test connection request, which has no tab and carries a random token that changes with every test. Any other request to this host, such as one from a web page, goes direct and fails.
2. **Tab forced direct**: direct.
3. Unless the tab is forced through the proxy:
   1. Main switch off: direct.
   2. Window not in **Apply to** scope: direct.
   3. Container filter set, a normal-window request, and its container not ticked: direct. Private windows have no containers and follow only the window scope.
4. **Firefox/add-on background request** and the background-traffic option is off: direct.
5. **Localhost** and the localhost option is off: direct.
6. Host on the **bypass list**: direct.
7. **Include-list mode**, host not on the include list, tab not forced: direct.
8. Otherwise: **proxy**, with no fallback (see below).

## Host pattern syntax

Used by both lists. One pattern per line, case-insensitive. A scheme or path you paste is ignored.

| Pattern | Matches |
| --- | --- |
| `example.com` | exactly `example.com` |
| `*.example.com` | `example.com` **and** every subdomain (`a.example.com`, `a.b.example.com`) |
| `api-*.example.com` | glob: `api-v1.example.com`, `api-staging.example.com` |
| `*` | every host |
| `example.com:8443` | that host on port 8443 only (default ports are 80 for http/ws and 443 for https/wss) |
| `10.0.0.0/8` | IPv4 range (CIDR) |
| `fd00::/8`, `[2001:db8::]/32` | IPv6 range (CIDR) |
| `192.168.1.7` | one IPv4 address |
| `[::1]`, `[::1]:8080` | IPv6 literal, optionally with port |
| `# note` | comment, ignored |

IPv6 addresses match however they're written (`[2001:db8:0:0::1]` matches `2001:db8::1`). A bare address followed by `/` must be a valid CIDR range, otherwise the line is flagged. A URL with a scheme still works; its path is ignored.

Lines that can't be understood are listed under the text box and must be fixed before saving. Each list keeps up to 2,000 entries.

## Settings reference

Stored in `browser.storage.local` under the key `settings` (local to this Firefox profile, never synced):

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `enabled` | boolean | `false` | Main switch |
| `activeProfileId` | string | `"default"` | Profile in use |
| `profiles` | array | one "Local proxy" `http 127.0.0.1:8080` | See [Proxy profiles](#proxy-profiles) |
| `scope` | `all` \| `normal` \| `private` | `all` | Window scope |
| `mode` | `all` \| `include` | `all` | Route mode |
| `includeList` | string[] | `[]` | Include patterns |
| `bypassList` | string[] | `[]` | Bypass patterns |
| `proxyLocalhost` | boolean | `false` | Proxy local addresses |
| `proxyBrowserTraffic` | boolean | `false` | Proxy Firefox/add-on background requests |
| `containers` | string[] | `[]` | Container `cookieStoreId`s to restrict to (empty means all) |
| `showCount` | boolean | `true` | Request count on the badge |
| `notifyOnError` | boolean | `true` | Desktop notification when the proxy fails |

Session-only state (cleared when Firefox restarts): per-tab overrides, the request counter and proxy health.

## Safety guarantees

These are covered by automated tests (see [Testing](#testing)):

- **Fails closed.** Each proxied request is handed to Firefox as `[proxy, null]`. The trailing `null` tells Firefox not to fall back to other proxy settings or a direct connection, so if the proxy is down the request fails instead of leaking.
- **No startup leak.** Requests that arrive while Firefox is restoring tabs, before stored settings have loaded, wait for the settings instead of going direct.
- **Credentials only go to the configured proxy.** HTTP proxy credentials are sent only when the challenge comes from the exact host and port of the profile the request was routed through (the tested profile, for Test connection), once per request. A rejected password cancels the request instead of looping.
- **No remote code, no network calls of its own.** The only request Detour makes itself is the user-triggered Test connection probe. Web pages can't use the probe address to reach your proxy.
- **Untrusted input is cleaned.** Stored data, imported files and form input all pass through one validator. Unknown values fall back to defaults, and certificate-page links must be `http(s)://`.
- **Only Detour's own pages can control it.** Messages from other extensions are ignored.

## Permissions and privacy

| Permission | Why |
| --- | --- |
| `proxy` | Decide the proxy for each request (`proxy.onRequest`) |
| `<all_urls>` | Required for `proxy.onRequest` and webRequest to see requests to any site |
| `webRequest`, `webRequestBlocking` | Answer proxy login challenges; watch for proxy errors and successes (health, counter) |
| `storage` | Save your settings locally |
| `menus` | Right-click actions |
| `contextualIdentities`, `cookies` | List containers and read each request's container |
| `notifications` | Proxy-down alert |

Detour collects nothing and sends nothing anywhere. Settings stay in your Firefox profile. See [PRIVACY.md](PRIVACY.md).

## Known limitations

- **Localhost needs a Firefox pref** (`network.proxy.allow_hijacking_localhost`); see [Localhost](#localhost). An extension can't change it.
- **Changing an HTTP proxy password** takes effect after Firefox's own login cache for that proxy clears (restart Firefox). Firefox reuses a working `Proxy-Authorization` without asking the extension again.
- **Speculative connections.** Firefox may open a TCP/TLS connection early (for example on link hover) through its own logic. Requests themselves always follow Detour's rules.
- **A manual proxy in Firefox settings** (Settings → Network Settings) still applies to requests Detour sends "direct", because Firefox treats a "direct" answer from an extension as "no opinion". Set Firefox's own setting to "No proxy" to avoid surprises.
- **WebRTC** media doesn't go through HTTP proxies. To stop it bypassing the proxy, set `media.peerconnection.ice.proxy_only_if_behind_proxy` to `true` in about:config, or disable WebRTC while testing.
- **Manifest V2.** Firefox supports MV2 with no announced end date. Moving to MV3 later would turn "access all sites" into an opt-in the user must grant after install.
- Proxied requests to Detour's own pages (`moz-extension://`) aren't possible, by design.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Badge shows red `ERR` | Your proxy isn't listening on the profile's host/port. Start it, or pick another profile; health turns green on the next successful request. |
| HTTPS pages show certificate errors | Install the proxy's CA certificate (see [CA certificate helper](#ca-certificate-helper)). |
| Private-window traffic isn't proxied | Allow **Run in Private Windows** for Detour in about:addons, and check **Apply to**. |
| Local app (`localhost:3000`) isn't proxied | Tick **Proxy localhost** and set `network.proxy.allow_hijacking_localhost` to `true`. |
| Nothing is proxied in include mode | The include list is empty or doesn't match: `example.com` doesn't match `www.example.com`; use `*.example.com`. |
| Test connection times out | The proxy may be holding the probe request for manual review. Release it or switch interception off. |
| Telemetry/update noise in proxy history | Untick **Proxy Firefox's own background traffic**, or add the hosts to the bypass list. |
| Keyboard shortcut does nothing | Another add-on or the OS may use it. Change it in Manage Extension Shortcuts. |

---

## Development

Requirements: Firefox, Node.js 20+ (unit tests, lint and build), Python 3.9+ (browser tests).

```sh
npm test          # unit tests (node:test, no dependencies)
npm run lint      # Mozilla web-ext lint, pinned to web-ext@8.3.0
npm run build     # dist/detour_proxy_switcher-<version>.zip
```

Run in a throwaway Firefox profile with auto-reload:

```sh
npx --yes web-ext@8.3.0 run --source-dir src
```

Architecture in one paragraph: `src/lib/core.js` holds all decision logic as pure functions (endpoint parsing, host patterns, the routing decision, settings validation, import/export). It has no browser API calls, so it runs unchanged in Node for unit tests. `src/background.js` wires that logic to Firefox: `proxy.onRequest`, webRequest listeners for health, auth and counting, the toolbar button, context menus, the keyboard command and the message API used by the pages. The popup and settings page never write storage directly. They send `getState` / `updateSettings` / `replaceSettings` / `toggle` / `setTabOverride` / `testConnection` / `resetCount` messages, so the background is the only writer.

## Testing

| Layer | What | How |
| --- | --- | --- |
| Unit (`tests/unit/core.test.js`) | 32 tests: endpoint parsing, every pattern form, every routing rule and their order, proxy info per type, settings validation with hostile input, import/export and password handling, badge formatting, error classification | `npm test` |
| Background (`tests/unit/background.test.js`) | 11 tests running `background.js` against a fake `browser` API: startup race, fail-closed `[proxy, null]`, corrupt storage, health and notification throttling, proxy-auth loop protection and host check, rejecting other extensions' messages | `npm test` |
| Lint | Mozilla's add-on validator (the same checks AMO runs) | `npm run lint` |
| End-to-end (`tests/e2e/run_e2e.py`) | 28 tests in real Firefox with the extension installed, against local test servers: a recording HTTP proxy, an HTTP proxy that requires a login, a SOCKS5 proxy with username/password, and a direct web server. Covers every feature above, including fail-closed with a dead proxy, private windows, containers, per-tab overrides, the popup and settings page UI, and export/import files | see below |

End-to-end setup (one time):

```sh
python3 -m venv .venv
.venv/bin/pip install -r tests/e2e/requirements.txt
# download geckodriver v0.35.0 for your platform from
# https://github.com/mozilla/geckodriver/releases/tag/v0.35.0
```

Run (headless; add `--headed` to watch, `-k name` to filter, `--screenshots DIR` for UI captures, `--addon dist/<zip>` to test the built package):

```sh
.venv/bin/python tests/e2e/run_e2e.py --geckodriver /path/to/geckodriver
```

The test servers listen on `127.0.0.1:18080–18084` and `0.0.0.0:18081`. The tests use made-up `.test` host names, so no internet access is needed. The harness sets `network.proxy.allow_hijacking_localhost` in its throwaway profile and grants private-window access the same way the about:addons toggle does.

Last verified run: Firefox 160.0.1 on macOS (arm64). Unit 43/43, lint 0 errors, end-to-end 28/28 against `dist/detour_proxy_switcher-2.0.1.zip`.

> Lint reports 2 warnings about `commands.openShortcutSettings`. That linter's API list predates the function, which Firefox does provide (checked by the end-to-end tests). The code checks for it before calling and falls back to written instructions.

## Releasing

1. Bump `version` in `src/manifest.json` and `package.json`; add a [CHANGELOG.md](CHANGELOG.md) entry.
2. `npm test && npm run lint && npm run build`, then run the end-to-end suite with `--addon dist/<zip>`.
3. Sign it: upload the zip at addons.mozilla.org → Developer Hub → **Submit a New Add-on** → "On your own" (unlisted). Or use `npx --yes web-ext@8.3.0 sign --channel unlisted --source-dir src` with your AMO API key and secret.
4. The add-on ID is `detour@proxy-switcher`. Keep it unchanged across releases, or Firefox treats the new version as a different add-on and settings are lost.

No minified or generated code ships in the package, so AMO reviewers don't need source uploads.

## Project layout

```
src/                     the extension (this folder is what ships)
  manifest.json
  background.js          Firefox wiring: routing, health, auth, menus, toolbar
  lib/core.js            pure logic shared by everything (and the unit tests)
  popup.html / popup.js  toolbar popup
  options.html / options.js  settings page
  ui.css                 shared styles, light/dark
  icons/on.svg, off.svg
tests/
  unit/                  node:test suites
  e2e/                   Selenium suite + local proxy test servers
docs/screenshots/        images used in this README
dist/                    built packages
README.md  PRIVACY.md  CHANGELOG.md  LICENSE  package.json
```

## License

[MIT](LICENSE)
