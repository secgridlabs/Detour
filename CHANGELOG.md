# Changelog

## 2.0.1

Fixed
- Web pages could send requests through the proxy, even while it was off, by loading `detour-probe.invalid`. Now only Detour's own Test connection request (with a random token for each test) is proxied.
- With a container filter set, private-window traffic went direct. The container filter now applies to normal windows only; private windows follow the window scope.
- IPv6 ranges (`fd00::/8`) and malformed ranges (`10.0.0/8`) were silently treated as exact hosts. IPv6 CIDR is now supported, IPv6 addresses match however they're written, and invalid ranges are flagged.
- Importing settings kept a saved password when the proxy type changed (for example HTTPS to HTTP).
- Saving the settings page could undo profile, scope or mode changes made in the popup while the page was open. Only fields edited on the page are saved now.

## 2.0.0

New
- Proxy profiles (HTTP, HTTPS, SOCKS5, SOCKS4) with optional username/password and remote DNS for SOCKS.
- Include-list mode ("proxy only my target") and a bypass list, with wildcard, port and CIDR patterns.
- Per-tab overrides (always proxy / always direct), from the popup or the right-click menu.
- Per-container routing.
- Context-menu actions: bypass this site, add this site to the include list, tab overrides.
- Keyboard shortcut Alt+Shift+D to toggle.
- Proxy health: Test connection, live OK/unreachable/TLS status, red ERR badge, desktop alert.
- Request counter on the badge.
- CA certificate helper that opens the proxy's certificate page through the proxy.
- Settings page with validation, export/import (passwords opt-in) and reset.
- Option to proxy localhost; option to proxy Firefox's own background traffic (off by default).
- Dark mode.

Fixed
- Requests at Firefox startup could go direct before settings loaded; they now wait.
- With the proxy down, requests could fall back to other proxy settings or go direct; they now fail (fail closed).
- Host field accepted values like `http://host:port` and broke every request; input is now parsed and validated.
- Typed host/port changes could be lost when the popup closed; editing moved to the settings page with an explicit Save.

Changed
- Add-on ID is now `detour@proxy-switcher`. Firefox treats this as a new add-on, so earlier settings are not carried over.
- Minimum Firefox version is 115 (ESR).

## 1.0.0
- One-click proxy toggle for 127.0.0.1:8080 with host/port and window-scope options.
