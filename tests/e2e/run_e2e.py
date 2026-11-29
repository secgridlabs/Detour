"""End-to-end tests: real Firefox + the unpacked extension + local test proxies.

Usage:
  python tests/e2e/run_e2e.py --geckodriver /path/to/geckodriver [--headed] [--screenshots DIR]

Requires: selenium==4.25.0 (see requirements.txt), Firefox, geckodriver.
"""

import argparse
import json
import os
import socket
import sys
import tempfile
import time
import traceback

from selenium import webdriver
from selenium.common.exceptions import WebDriverException
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service
from selenium.webdriver.support.ui import Select

sys.path.insert(0, os.path.dirname(__file__))
from servers import DirectServer, HttpProxy, Socks5Proxy  # noqa: E402

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
EXT_ID = "detour@proxy-switcher"
UUID = "0d7a5b1e-6c1e-4f6a-9d3e-5e1f2a3b4c5d"
BASE = f"moz-extension://{UUID}"

PROXY_PORT, DIRECT_PORT, AUTH_PORT, SOCKS_PORT, AUTH2_PORT, DEAD_PORT = 18080, 18081, 18082, 18083, 18084, 18099


def lan_ip():
    """An address of this machine that is not loopback, for 'direct' targets."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("192.0.2.1", 9))  # TEST-NET, nothing is sent
        return s.getsockname()[0]
    finally:
        s.close()


LAN = lan_ip()

BASE_SETTINGS = {
    "enabled": False,
    "activeProfileId": "a",
    "profiles": [
        {"id": "a", "name": "Proxy A", "type": "http", "host": "127.0.0.1", "port": PROXY_PORT},
        {"id": "auth", "name": "Auth proxy", "type": "http", "host": "127.0.0.1", "port": AUTH_PORT,
         "username": "alice", "password": "wonderland"},
        {"id": "socks", "name": "SOCKS", "type": "socks", "host": "127.0.0.1", "port": SOCKS_PORT,
         "username": "bob", "password": "builder", "proxyDNS": True},
        {"id": "auth2", "name": "Auth proxy, wrong password", "type": "http", "host": "127.0.0.1",
         "port": AUTH2_PORT, "username": "alice", "password": "wrong"},
        {"id": "dead", "name": "Nothing listening", "type": "http", "host": "127.0.0.1", "port": DEAD_PORT},
    ],
}


class Skip(Exception):
    pass


def open_privileged(driver, url):
    """Open an extension page in a new tab. WebDriver may not navigate to
    moz-extension:// URLs itself, so the tab is opened from browser chrome."""
    before = set(driver.window_handles)
    with driver.context(driver.CONTEXT_CHROME):
        driver.execute_script(
            "gBrowser.selectedTab = gBrowser.addTab(arguments[0], "
            "{ triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });",
            url,
        )
    wait_for(lambda: set(driver.window_handles) - before)
    handle = (set(driver.window_handles) - before).pop()
    driver.switch_to.window(handle)
    wait_for(lambda: driver.execute_script("return document.readyState") == "complete")
    return handle


class Harness:
    def __init__(self, driver, servers, download_dir):
        self.driver = driver
        self.s = servers
        self.download_dir = download_dir
        self.web_handle = driver.current_window_handle
        self.ext_handle = open_privileged(driver, f"{BASE}/popup.html")

    def open_options(self):
        return open_privileged(self.driver, f"{BASE}/options.html")

    # Run async JS inside the extension's popup page (has `browser` and DetourCore).
    def ext(self, body, *args):
        self.driver.switch_to.window(self.ext_handle)
        script = (
            "const done = arguments[arguments.length - 1];"
            "const args = Array.from(arguments).slice(0, -1);"
            "(async () => {" + body + "})().then("
            "  (value) => done({ ok: true, value }),"
            "  (e) => done({ ok: false, error: String((e && e.message) || e) }));"
        )
        result = self.driver.execute_async_script(script, *args)
        if not result["ok"]:
            raise RuntimeError(result["error"])
        return result["value"]

    def msg(self, message):
        return self.ext("return browser.runtime.sendMessage(args[0]);", message)

    def state(self, tab_id=-1):
        return self.msg({"type": "getState", "tabId": tab_id})

    def settings(self, **patch):
        merged = json.loads(json.dumps(BASE_SETTINGS))
        merged.update(patch)
        return self.msg({"type": "replaceSettings", "settings": merged})

    def visit(self, url):
        self.driver.switch_to.window(self.web_handle)
        try:
            self.driver.get(url)
            return self.driver.find_element(By.TAG_NAME, "body").text
        except WebDriverException as error:
            return "ERROR: " + (error.msg or str(error)).splitlines()[0]

    def badge(self, tab_id=None):
        query = {} if tab_id is None else {"tabId": tab_id}
        return self.ext("return browser.browserAction.getBadgeText(args[0]);", query)

    def bg(self, body, *args):
        return self.ext("const bg = await browser.extension.getBackgroundPage();" + body, *args)

    def reset(self):
        self.settings()
        self.msg({"type": "resetCount"})
        for server in self.s.values():
            server.clear()


def wait_for(predicate, timeout=6.0, interval=0.1):
    end = time.time() + timeout
    while time.time() < end:
        if predicate():
            return True
        time.sleep(interval)
    return predicate()


def click(driver, element):
    """Click after centring the element, so the fixed save bar can't cover it."""
    driver.execute_script("arguments[0].scrollIntoView({ block: 'center' });", element)
    element.click()


def check(condition, message):
    if not condition:
        raise AssertionError(message)


# ---------------------------------------------------------------- tests

def test_off_means_direct(h):
    body = h.visit(f"http://{LAN}:{DIRECT_PORT}/off")
    check(body.startswith("DIRECT /off"), f"expected direct page, got {body!r}")
    check(not h.s["proxy"].records, f"proxy saw traffic while off: {h.s['proxy'].records}")
    check(h.badge() == "", "badge should be empty while off")


def test_popup_toggle_routes_traffic(h):
    h.driver.switch_to.window(h.ext_handle)
    h.driver.find_element(By.ID, "toggle").click()
    check(wait_for(lambda: h.state()["settings"]["enabled"]), "toggle did not turn the proxy on")
    body = h.visit("http://site-a.test/page")
    check("PROXIED via A: GET http://site-a.test/page" in body, f"not proxied: {body!r}")
    h.driver.switch_to.window(h.ext_handle)
    check(wait_for(lambda: "ON" in h.driver.find_element(By.ID, "toggle").text), "popup button text not updated")
    title = h.ext("return browser.browserAction.getTitle({});")
    check("Detour: ON via Proxy A" in title, f"unexpected title {title!r}")


def test_https_goes_through_connect(h):
    h.settings(enabled=True)
    h.visit("https://tls-site.test/")
    check(wait_for(lambda: h.s["proxy"].seen("CONNECT tls-site.test:443")), f"no CONNECT: {h.s['proxy'].records}")


def test_localhost_direct_by_default(h):
    h.settings(enabled=True)
    body = h.visit(f"http://127.0.0.1:{DIRECT_PORT}/lh-default")
    check(body.startswith("DIRECT"), f"localhost should be direct by default, got {body!r}")
    check(not h.s["proxy"].seen("lh-default"), "localhost request reached the proxy")


def test_localhost_proxied_when_enabled(h):
    h.settings(enabled=True, proxyLocalhost=True)
    body = h.visit(f"http://127.0.0.1:{DIRECT_PORT}/lh-proxied")
    check("PROXIED" in body and h.s["proxy"].seen("/lh-proxied"), f"localhost not proxied: {body!r}")


def test_bypass_list(h):
    h.settings(enabled=True, bypassList=["*.skip.test", f"{LAN}"])
    h.visit("http://www.skip.test/")
    body = h.visit(f"http://{LAN}:{DIRECT_PORT}/bypassed")
    h.visit("http://keep.test/")
    check(body.startswith("DIRECT"), f"bypassed LAN host should load directly, got {body!r}")
    check(not h.s["proxy"].seen("skip.test"), "bypassed host reached the proxy")
    check(h.s["proxy"].seen("http://keep.test/"), "non-bypassed host not proxied")


def test_include_list_mode(h):
    h.settings(enabled=True, mode="include", includeList=["*.target.test", "exact.test:8443"])
    h.visit("http://app.target.test/")
    h.visit("http://target.test/")
    h.visit("http://other.test/")
    h.visit("http://exact.test/")
    h.visit("http://exact.test:8443/")
    p = h.s["proxy"]
    check(p.seen("http://app.target.test/") and p.seen("http://target.test/"), f"include hosts missing: {p.records}")
    check(p.seen("http://exact.test:8443/"), "port-specific include missing")
    check(not p.seen("other.test") and not p.seen("http://exact.test/"), f"non-included host proxied: {p.records}")


def test_fail_closed_when_proxy_down(h):
    h.settings(enabled=True, activeProfileId="dead")
    body = h.visit(f"http://{LAN}:{DIRECT_PORT}/leak-check")
    check(not body.startswith("DIRECT"), f"request leaked directly while proxy was down: {body!r}")
    check(not h.s["direct"].seen("/leak-check"), "direct server received the request")
    check(wait_for(lambda: h.state()["health"]["status"] == "error"), f"health not error: {h.state()['health']}")
    check(wait_for(lambda: h.badge() == "ERR"), f"badge should be ERR, got {h.badge()!r}")


def test_recovers_after_error(h):
    h.settings(enabled=True, activeProfileId="dead")
    h.visit("http://down.test/")
    check(wait_for(lambda: h.state()["health"]["status"] == "error"), "expected error first")
    h.msg({"type": "updateSettings", "patch": {"activeProfileId": "a"}})
    h.visit("http://back-up.test/")
    check(wait_for(lambda: h.state()["health"]["status"] == "ok"), f"health did not recover: {h.state()['health']}")
    check(wait_for(lambda: h.badge() != "ERR"), "badge still ERR after recovery")


def test_test_connection(h):
    h.settings(enabled=False)
    ok = h.msg({"type": "testConnection", "profileId": "a"})
    check(ok["ok"] and ok["status"] == 200, f"test against live proxy failed: {ok}")
    check(h.s["proxy"].seen("detour-probe.invalid"), "probe did not reach the proxy")
    bad = h.msg({"type": "testConnection", "profileId": "dead"})
    check(not bad["ok"], f"test against dead port should fail: {bad}")
    check(h.state()["routedCount"] == 0, "probe requests must not count as proxied traffic")


def test_probe_host_not_usable_by_pages(h):
    # A web page must not be able to push traffic to the proxy via the probe host.
    h.settings(enabled=False)
    h.visit(f"http://{LAN}:{DIRECT_PORT}/probe-page")
    h.driver.execute_script(
        "const i = new Image(); i.src = 'http://detour-probe.invalid/from-img?detour-probe=guess'; document.body.append(i);")
    h.visit("http://detour-probe.invalid/from-nav")
    h.settings(enabled=True)
    h.visit("http://detour-probe.invalid/from-nav-on")
    time.sleep(0.5)
    check(not h.s["proxy"].seen("detour-probe.invalid"), f"page request to the probe host reached the proxy: {h.s['proxy'].records}")
    # Test connection still works with the switch off and restrictive routing settings.
    h.settings(enabled=False, scope="private", mode="include", containers=["firefox-container-1"],
               bypassList=["detour-probe.invalid"])
    ok = h.msg({"type": "testConnection", "profileId": "a"})
    check(ok["ok"] and ok["status"] == 200, f"test connection failed: {ok}")
    check(h.s["proxy"].seen("detour-probe.invalid/?detour-probe="), f"probe did not reach the proxy: {h.s['proxy'].records}")


def test_http_proxy_auth(h):
    h.settings(enabled=True, activeProfileId="auth")
    body = h.visit("http://auth-site.test/")
    check("PROXIED via AUTH" in body, f"authenticated request failed: {body!r}")
    check(h.s["auth"].seen("GET http://auth-site.test/"), f"auth proxy records: {h.s['auth'].records}")


def test_http_proxy_auth_wrong_password(h):
    # A separate proxy: Firefox caches proxy credentials per host:port after success.
    h.settings(enabled=True, activeProfileId="auth2")
    body = h.visit("http://auth-wrong.test/")
    check("PROXIED" not in body, f"wrong password should not succeed: {body!r}")
    health = h.state()["health"]
    check(health["status"] == "error" and "rejected" in health["message"], f"health: {health}")
    attempts = [r for r in h.s["auth2"].records if "auth-wrong.test" in r]
    check(len(attempts) <= 3, f"credential retry loop: {attempts}")


def test_socks5_with_remote_dns_and_auth(h):
    h.settings(enabled=True, activeProfileId="socks")
    body = h.visit("http://socks-site.test/hello")
    check("VIA SOCKS domain:socks-site.test:80" in body, f"SOCKS/remote DNS failed: {body!r}")
    check(not h.s["socks"].seen("AUTH-FAIL"), "SOCKS auth failed")


def test_socks5_without_remote_dns(h):
    s = json.loads(json.dumps(BASE_SETTINGS))
    s["profiles"][2]["proxyDNS"] = False
    s.update(enabled=True, activeProfileId="socks")
    h.msg({"type": "replaceSettings", "settings": s})
    h.visit(f"http://{LAN}:{DIRECT_PORT}/socks-local-dns")
    check(wait_for(lambda: h.s["socks"].seen(f"CONNECT ip:{LAN}")), f"expected IP destination: {h.s['socks'].records}")
    check(not h.s["socks"].seen("domain:"), "domain was sent although remote DNS is off")


def test_browser_traffic_filter(h):
    # Sent from the background page: no tab, no web page behind it.
    h.settings(enabled=True)
    h.bg("try { await bg.fetch('http://internal-1.test/'); } catch (e) {}")
    check(not h.s["proxy"].seen("internal-1.test"), "add-on background request was proxied by default")
    h.settings(enabled=True, proxyBrowserTraffic=True)
    h.bg("try { await bg.fetch('http://internal-2.test/'); } catch (e) {}")
    check(h.s["proxy"].seen("internal-2.test"), "background request not proxied when enabled")


def test_tab_overrides(h):
    h.settings(enabled=False)
    tab_id = h.ext("return (await browser.tabs.create({ url: 'about:blank', active: false })).id;")
    h.msg({"type": "setTabOverride", "tabId": tab_id, "value": "proxy"})
    h.ext("await browser.tabs.update(args[0], { url: 'http://forced.test/' });", tab_id)
    check(wait_for(lambda: h.s["proxy"].seen("http://forced.test/")), "forced tab not proxied while switch off")
    h.visit("http://not-forced.test/")
    check(not h.s["proxy"].seen("not-forced.test"), "other tab proxied while switch off")
    check(wait_for(lambda: h.badge(tab_id) == "TAB"), f"tab badge {h.badge(tab_id)!r}")

    h.msg({"type": "updateSettings", "patch": {"enabled": True}})
    h.msg({"type": "setTabOverride", "tabId": tab_id, "value": "direct"})
    h.ext("await browser.tabs.update(args[0], { url: 'http://forced-direct.test/' });", tab_id)
    time.sleep(1.5)
    h.visit("http://global-on.test/")
    check(not h.s["proxy"].seen("forced-direct.test"), "direct-forced tab was proxied")
    check(h.s["proxy"].seen("global-on.test"), "normal tab not proxied with switch on")
    check(wait_for(lambda: h.badge(tab_id) == "OFF"), f"tab badge {h.badge(tab_id)!r}")

    h.ext("await browser.tabs.remove(args[0]);", tab_id)
    check(h.state(tab_id)["tabOverride"] is None, "override not cleared after tab closed")


def test_private_window_scope(h):
    if not h.state()["privateAllowed"]:
        raise Skip("extension not allowed in private windows in this profile")
    h.settings(enabled=True, scope="normal")
    win = h.ext("return (await browser.windows.create({ incognito: true, url: 'http://private-a.test/' })).id;")
    time.sleep(2)
    h.visit("http://normal-a.test/")
    check(h.s["proxy"].seen("normal-a.test"), "normal window not proxied with scope=normal")
    check(not h.s["proxy"].seen("private-a.test"), "private window proxied with scope=normal")
    h.ext("await browser.windows.remove(args[0]);", win)

    h.settings(enabled=True, scope="private")
    win = h.ext("return (await browser.windows.create({ incognito: true, url: 'http://private-b.test/' })).id;")
    check(wait_for(lambda: h.s["proxy"].seen("private-b.test")), "private window not proxied with scope=private")
    h.visit("http://normal-b.test/")
    check(not h.s["proxy"].seen("normal-b.test"), "normal window proxied with scope=private")
    h.ext("await browser.windows.remove(args[0]);", win)


def test_private_window_ignores_container_filter(h):
    if not h.state()["privateAllowed"]:
        raise Skip("extension not allowed in private windows in this profile")
    for scope in ("all", "private"):
        h.settings(enabled=True, scope=scope, containers=["firefox-default"])
        url = f"http://private-{scope}-c.test/"
        win = h.ext("return (await browser.windows.create({ incognito: true, url: args[0] })).id;", url)
        check(wait_for(lambda: h.s["proxy"].seen(url)), f"private window not proxied with scope={scope} and a container filter")
        h.ext("await browser.windows.remove(args[0]);", win)


def test_container_filter(h):
    csid = h.ext(
        "return (await browser.contextualIdentities.create({ name: 'Detour test', color: 'blue', icon: 'fingerprint' })).cookieStoreId;"
    )
    try:
        containers = h.state()["containers"]
        check(any(c["cookieStoreId"] == csid for c in containers or []), f"container not listed: {containers}")
        h.settings(enabled=True, containers=[csid])
        tab_id = h.ext(
            "return (await browser.tabs.create({ cookieStoreId: args[0], url: 'http://in-container.test/', active: false })).id;",
            csid,
        )
        check(wait_for(lambda: h.s["proxy"].seen("in-container.test")), "container tab not proxied")
        h.visit("http://no-container.test/")
        check(not h.s["proxy"].seen("no-container.test"), "tab outside the container was proxied")
        h.ext("await browser.tabs.remove(args[0]);", tab_id)
    finally:
        h.ext("await browser.contextualIdentities.remove(args[0]);", csid)


def test_context_menu_actions(h):
    h.settings(enabled=True)
    tab = {"id": 999999, "url": "http://menu-site.test/page"}
    h.bg("await bg.handleMenuClick({ menuItemId: 'detour-bypass-host', pageUrl: args[0].url }, args[0]);", tab)
    h.bg("await bg.handleMenuClick({ menuItemId: 'detour-include-host', linkUrl: 'https://linked.test/x' }, args[0]);", tab)
    s = h.state()["settings"]
    check("menu-site.test" in s["bypassList"], f"bypass not added: {s['bypassList']}")
    check("linked.test" in s["includeList"], f"include not added from link: {s['includeList']}")
    h.visit("http://menu-site.test/")
    check(not h.s["proxy"].seen("menu-site.test"), "host added via menu still proxied")

    real_tab = h.ext("return (await browser.tabs.create({ url: 'about:blank', active: false })).id;")
    h.bg("await bg.handleMenuClick({ menuItemId: 'detour-tab-direct' }, { id: args[0] });", real_tab)
    check(h.state(real_tab)["tabOverride"] == "direct", "menu did not force tab direct")
    h.bg("await bg.handleMenuClick({ menuItemId: 'detour-tab-follow' }, { id: args[0] });", real_tab)
    check(h.state(real_tab)["tabOverride"] is None, "menu did not reset tab")
    h.ext("await browser.tabs.remove(args[0]);", real_tab)


def test_keyboard_shortcut(h):
    commands = h.ext("return await browser.commands.getAll();")
    toggle = next((c for c in commands if c["name"] == "toggle-proxy"), None)
    check(toggle and toggle["shortcut"] == "Alt+Shift+D", f"shortcut not registered: {commands}")
    has_open = h.ext("return typeof browser.commands.openShortcutSettings;")
    check(has_open == "function", f"openShortcutSettings is {has_open}")
    h.settings(enabled=False)
    h.bg("await bg.toggle();")
    check(h.state()["settings"]["enabled"], "command handler did not toggle on")
    h.bg("await bg.toggle();")
    check(not h.state()["settings"]["enabled"], "command handler did not toggle off")


def test_request_counter_and_badge(h):
    h.settings(enabled=True)
    for i in range(3):
        h.visit(f"http://count-{i}.test/")
    count = h.state()["routedCount"]
    check(count >= 3, f"count {count}")
    check(wait_for(lambda: h.badge() == str(h.state()["routedCount"])), f"badge {h.badge()!r} vs count {count}")
    h.msg({"type": "updateSettings", "patch": {"showCount": False}})
    check(wait_for(lambda: h.badge() == "ON"), f"badge with count hidden: {h.badge()!r}")
    h.msg({"type": "resetCount"})
    check(h.state()["routedCount"] == 0, "count not reset")


def test_popup_controls(h):
    h.driver.switch_to.window(h.ext_handle)
    h.driver.refresh()
    time.sleep(0.5)
    Select(h.driver.find_element(By.ID, "profile")).select_by_value("socks")
    Select(h.driver.find_element(By.ID, "scope")).select_by_value("normal")
    Select(h.driver.find_element(By.ID, "mode")).select_by_value("include")
    h.driver.switch_to.window(h.ext_handle)
    h.driver.find_element(By.CSS_SELECTOR, '#tab-override button[data-value="direct"]').click()
    time.sleep(0.5)
    s = h.state()["settings"]
    check((s["activeProfileId"], s["scope"], s["mode"]) == ("socks", "normal", "include"), f"popup selects: {s}")
    popup_tab = h.ext("return (await browser.tabs.getCurrent()).id;")
    check(h.state(popup_tab)["tabOverride"] == "direct", "popup tab override not applied")
    h.msg({"type": "updateSettings", "patch": {"enabled": True}})
    h.driver.switch_to.window(h.ext_handle)
    check(wait_for(lambda: h.driver.find_element(By.ID, "include-warning").is_displayed()),
          "empty include-list warning not shown")
    h.driver.find_element(By.CSS_SELECTOR, '#tab-override button[data-value=""]').click()
    time.sleep(0.3)
    check(h.state(popup_tab)["tabOverride"] is None, "popup tab override not cleared")


def test_options_page_editing(h):
    d = h.driver
    page = h.open_options()
    check(wait_for(lambda: len(d.find_elements(By.CSS_SELECTOR, "#profiles .card")) == 5), "profiles not rendered")
    check(d.find_element(By.ID, "save").get_attribute("disabled") is not None, "save enabled with no changes")

    click(d, d.find_element(By.ID, "add-profile"))
    cards = d.find_elements(By.CSS_SELECTOR, "#profiles .card")
    check(len(cards) == 6, "profile not added")
    new = cards[-1]
    name = new.find_element(By.CSS_SELECTOR, '[data-key="name"]')
    name.clear()
    name.send_keys("Pasted endpoint")
    host = new.find_element(By.CSS_SELECTOR, '[data-key="host"]')
    host.clear()
    host.send_keys("http://127.0.0.1:18090/")
    check(new.find_element(By.CSS_SELECTOR, '[data-key="port"]').get_attribute("value") == "18090", "port not split out of host")

    host.clear()
    host.send_keys("bad host")
    click(d, d.find_element(By.ID, "save"))
    check("Fix the highlighted" in d.find_element(By.ID, "save-status").text, "invalid profile was not blocked")
    check(new.find_element(By.CSS_SELECTOR, '[data-field="error"]').text != "", "no inline error for bad host")
    check(len(h.state()["settings"]["profiles"]) == 5, "invalid profile was saved")

    d.switch_to.window(page)
    host = d.find_elements(By.CSS_SELECTOR, "#profiles .card")[-1].find_element(By.CSS_SELECTOR, '[data-key="host"]')
    host.clear()
    host.send_keys("proxy.example.test")
    include = d.find_element(By.ID, "includeList")
    include.send_keys("*.ok.test\nbad:port")
    check("bad:port" in d.find_element(By.ID, "includeList-error").text, "invalid pattern not flagged")
    include.clear()
    include.send_keys("*.ok.test\n10.0.0.0/8")
    click(d, d.find_element(By.ID, "proxyLocalhost"))
    click(d, d.find_element(By.ID, "save"))
    check(wait_for(lambda: len(h.state()["settings"]["profiles"]) == 6), "new profile not saved")
    s = h.state()["settings"]
    p = s["profiles"][-1]
    check((p["name"], p["host"], p["port"]) == ("Pasted endpoint", "proxy.example.test", 18090), f"saved profile {p}")
    check(s["includeList"] == ["*.ok.test", "10.0.0.0/8"] and s["proxyLocalhost"], f"saved routing {s}")

    # The options page must not overwrite the toolbar switch.
    h.msg({"type": "updateSettings", "patch": {"enabled": True}})
    d.switch_to.window(page)
    time.sleep(0.5)
    click(d, d.find_element(By.ID, "showCount"))
    click(d, d.find_element(By.ID, "save"))
    time.sleep(0.5)
    s = h.state()["settings"]
    check(s["enabled"] and not s["showCount"], f"options save clobbered the switch: {s}")

    d.switch_to.window(page)
    click(d, d.find_elements(By.CSS_SELECTOR, "#profiles .card")[-1].find_element(By.CSS_SELECTOR, '[data-action="delete"]'))
    click(d, d.find_element(By.ID, "save"))
    check(wait_for(lambda: len(h.state()["settings"]["profiles"]) == 5), "profile not deleted")
    d.switch_to.window(page)
    d.close()


def test_options_save_keeps_popup_changes(h):
    d = h.driver
    page = h.open_options()
    check(wait_for(lambda: len(d.find_elements(By.CSS_SELECTOR, "#profiles .card")) == 5), "profiles not rendered")
    click(d, d.find_element(By.ID, "showCount"))  # unsaved edit on the page
    h.msg({"type": "updateSettings", "patch": {"activeProfileId": "socks", "scope": "private", "mode": "include"}})
    d.switch_to.window(page)
    time.sleep(0.3)
    click(d, d.find_element(By.ID, "save"))
    time.sleep(0.5)
    s = h.state()["settings"]
    check((s["activeProfileId"], s["scope"], s["mode"]) == ("socks", "private", "include"),
          f"options save reverted popup changes: {s}")
    check(not s["showCount"], f"page edit not saved: {s}")
    d.switch_to.window(page)
    d.close()


def test_options_import_export(h):
    d = h.driver
    page = h.open_options()
    time.sleep(0.5)
    for f in os.listdir(h.download_dir):
        os.remove(os.path.join(h.download_dir, f))
    click(d, d.find_element(By.ID, "export"))
    check(wait_for(lambda: any(f.endswith(".json") for f in os.listdir(h.download_dir)), timeout=8),
          f"no export file in {os.listdir(h.download_dir)}")
    path = os.path.join(h.download_dir, next(f for f in os.listdir(h.download_dir) if f.endswith(".json")))
    with open(path) as f:
        exported = json.load(f)
    check(exported["format"] == "detour-settings", "wrong export format")
    check(all(p["password"] == "" for p in exported["settings"]["profiles"]), "passwords exported without opt-in")

    exported["settings"]["profiles"].append({"id": "imported", "name": "Imported", "type": "http", "host": "10.9.9.9", "port": 3128})
    exported["settings"]["bypassList"] = ["imported.test"]
    import_path = os.path.join(h.download_dir, "to-import.json")
    with open(import_path, "w") as f:
        json.dump(exported, f)
    d.execute_script("document.getElementById('import-file').hidden = false;")
    d.find_element(By.ID, "import-file").send_keys(import_path)
    check(wait_for(lambda: "Imported 6 profile" in d.find_element(By.ID, "import-status").text),
          f"import status: {d.find_element(By.ID, 'import-status').text!r}")
    s = h.state()["settings"]
    check(any(p["id"] == "imported" for p in s["profiles"]) and s["bypassList"] == ["imported.test"], f"import result {s}")
    auth = next(p for p in s["profiles"] if p["id"] == "auth")
    check(auth["password"] == "wonderland", "saved password lost on import of a password-less file")

    bad_path = os.path.join(h.download_dir, "bad.json")
    with open(bad_path, "w") as f:
        f.write("{not json")
    d.switch_to.window(page)
    d.find_element(By.ID, "import-file").send_keys(bad_path)
    check(wait_for(lambda: "Import failed" in d.find_element(By.ID, "import-status").text), "bad import not reported")

    d.switch_to.window(page)
    click(d, d.find_element(By.ID, "reset"))
    click(d, d.find_element(By.ID, "reset-yes"))
    check(wait_for(lambda: len(h.state()["settings"]["profiles"]) == 1), "reset did not restore defaults")
    d.switch_to.window(page)
    d.close()


def test_settings_survive_extension_restart(h):
    h.settings(enabled=True, bypassList=["persist.test"])
    h.ext("await browser.storage.local.get('settings');")
    stored = h.ext("return (await browser.storage.local.get('settings')).settings;")
    check(stored["enabled"] and stored["bypassList"] == ["persist.test"], f"not persisted: {stored}")


TESTS = [
    test_off_means_direct,
    test_popup_toggle_routes_traffic,
    test_https_goes_through_connect,
    test_localhost_direct_by_default,
    test_localhost_proxied_when_enabled,
    test_bypass_list,
    test_include_list_mode,
    test_fail_closed_when_proxy_down,
    test_recovers_after_error,
    test_test_connection,
    test_probe_host_not_usable_by_pages,
    test_http_proxy_auth,
    test_http_proxy_auth_wrong_password,
    test_socks5_with_remote_dns_and_auth,
    test_socks5_without_remote_dns,
    test_browser_traffic_filter,
    test_tab_overrides,
    test_private_window_scope,
    test_private_window_ignores_container_filter,
    test_container_filter,
    test_context_menu_actions,
    test_keyboard_shortcut,
    test_request_counter_and_badge,
    test_popup_controls,
    test_options_page_editing,
    test_options_save_keeps_popup_changes,
    test_options_import_export,
    test_settings_survive_extension_restart,
]


ADDON = os.path.join(ROOT, "src")


def make_driver(geckodriver, headed, download_dir, dark=None):
    options = Options()
    if not headed:
        options.add_argument("-headless")
    prefs = {
        "extensions.webextensions.uuids": json.dumps({EXT_ID: UUID}),
        "privacy.userContext.enabled": True,
        # Firefox never proxies localhost unless this is set (applies to extensions too).
        # With it on, the localhost tests exercise Detour's own rule.
        "network.proxy.allow_hijacking_localhost": True,
        "browser.download.folderList": 2,
        "browser.download.dir": download_dir,
        "browser.download.useDownloadDir": True,
        "browser.download.always_ask_before_handling_new_types": False,
        "browser.helperApps.neverAsk.saveToDisk": "application/json",
        "browser.download.alwaysOpenPanel": False,
    }
    if dark is not None:
        prefs["layout.css.prefers-color-scheme.content-override"] = 0 if dark else 1
    for key, value in prefs.items():
        options.set_preference(key, value)
    # System access lets open_privileged() use the browser-chrome context.
    service = Service(executable_path=geckodriver, env={**os.environ, "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS": "1"})
    driver = webdriver.Firefox(options=options, service=service)
    driver.set_page_load_timeout(15)
    driver.set_script_timeout(20)
    driver.install_addon(ADDON, temporary=True)
    allow_private_windows(driver)
    time.sleep(1)
    return driver


def allow_private_windows(driver):
    """Same as switching on 'Run in Private Windows' in about:addons."""
    with driver.context(driver.CONTEXT_CHROME):
        driver.execute_async_script(
            """
            const done = arguments[arguments.length - 1];
            const { ExtensionPermissions } = ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs");
            const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
            (async () => {
              await ExtensionPermissions.add(arguments[0], { permissions: ["internal:privateBrowsingAllowed"], origins: [] });
              const addon = await AddonManager.getAddonByID(arguments[0]);
              await addon.reload();
            })().then(() => done(null), (e) => done(String(e)));
            """,
            EXT_ID,
        )


def screenshots(geckodriver, out_dir, download_dir):
    for dark in (False, True):
        driver = make_driver(geckodriver, False, download_dir, dark=dark)
        print("screenshots:", "dark" if dark else "light", flush=True)
        try:
            suffix = "dark" if dark else "light"
            driver.set_window_size(1100, 1400)
            open_privileged(driver, f"{BASE}/options.html")
            time.sleep(1)
            driver.save_screenshot(os.path.join(out_dir, f"options-{suffix}.png"))
            driver.set_window_size(500, 700)
            open_privileged(driver, f"{BASE}/popup.html")
            time.sleep(1.2)
            driver.find_element(By.ID, "toggle").click()
            time.sleep(1.2)
            driver.save_screenshot(os.path.join(out_dir, f"popup-{suffix}.png"))
        finally:
            driver.quit()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--geckodriver", required=True)
    parser.add_argument("--headed", action="store_true")
    parser.add_argument("--screenshots", help="directory to save UI screenshots into")
    parser.add_argument("-k", help="only run tests whose name contains this")
    parser.add_argument("--only-screenshots", action="store_true")
    parser.add_argument("--addon", help="extension to test: src/ folder (default) or a built .zip/.xpi")
    args = parser.parse_args()
    global ADDON
    if args.addon:
        ADDON = os.path.abspath(args.addon)

    servers = {
        "proxy": HttpProxy(PROXY_PORT, "A").start(),
        "auth": HttpProxy(AUTH_PORT, "AUTH", "alice", "wonderland").start(),
        "auth2": HttpProxy(AUTH2_PORT, "AUTH2", "alice", "wonderland").start(),
        "socks": Socks5Proxy(SOCKS_PORT, "bob", "builder").start(),
        "direct": DirectServer(DIRECT_PORT).start(),
    }
    download_dir = tempfile.mkdtemp(prefix="detour-e2e-")
    if args.only_screenshots:
        screenshots(args.geckodriver, args.screenshots, download_dir)
        return
    driver = make_driver(args.geckodriver, args.headed, download_dir)
    results = []
    try:
        h = Harness(driver, servers, download_dir)
        for test in TESTS:
            if args.k and args.k not in test.__name__:
                continue
            try:
                h.reset()
                test(h)
                results.append((test.__name__, "PASS", ""))
            except Skip as reason:
                results.append((test.__name__, "SKIP", str(reason)))
            except Exception as error:  # noqa: BLE001 - report every failure and keep going
                detail = f"{type(error).__name__}: {error}"
                if not isinstance(error, AssertionError):
                    detail += "\n" + traceback.format_exc(limit=3)
                results.append((test.__name__, "FAIL", detail))
            print(f"{results[-1][1]:4}  {results[-1][0]}  {results[-1][2]}", flush=True)
    finally:
        driver.quit()
    if args.screenshots:
        screenshots(args.geckodriver, args.screenshots, download_dir)
    for server in servers.values():
        server.stop()

    failed = [r for r in results if r[1] == "FAIL"]
    print(f"\n{len(results) - len(failed)} passed/skipped, {len(failed)} failed, of {len(results)}")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
