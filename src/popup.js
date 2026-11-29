/* global DetourCore */
"use strict";

const core = DetourCore;
const $ = (id) => document.getElementById(id);

const SCOPE_TEXT = { all: "all windows", normal: "normal windows", private: "private windows" };
const HEALTH_TEXT = { unknown: "Not checked", ok: "Proxy OK", error: "Unreachable", tls: "TLS errors" };

let state = null;
let tab = null;
let renderedProfiles = "";

function send(message) {
  return browser.runtime.sendMessage(message);
}

function render() {
  const { settings, health, routedCount, tabOverride, privateAllowed } = state;
  const profile = core.activeProfile(settings);
  const on = settings.enabled;

  $("toggle").textContent = on ? "Proxy ON — click to turn off" : "Proxy OFF — click to turn on";
  $("toggle").classList.toggle("on", on);
  $("toggle").setAttribute("aria-pressed", String(on));

  // Rebuilt only when profiles change, so the 1s refresh doesn't close an open dropdown.
  const profilesKey = JSON.stringify(settings.profiles.map((p) => [p.id, p.name, p.type, p.host, p.port]));
  if (profilesKey !== renderedProfiles) {
    renderedProfiles = profilesKey;
    $("profile").replaceChildren(...settings.profiles.map((p) => new Option(`${p.name} — ${p.type} ${p.host}:${p.port}`, p.id)));
  }
  $("profile").value = profile.id;
  $("scope").value = settings.scope;
  $("mode").value = settings.mode;

  for (const button of $("tab-override").querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String((tabOverride || "") === button.dataset.value));
    button.disabled = !tab;
  }

  let status;
  if (tabOverride === "proxy") status = `This tab always uses ${profile.host}:${profile.port}`;
  else if (tabOverride === "direct") status = "This tab always connects directly";
  else if (!on) status = "Direct connection";
  else {
    const what = settings.mode === "include" ? "include-list sites" : "traffic";
    status = `Routing ${what} in ${SCOPE_TEXT[settings.scope]} via ${profile.host}:${profile.port}`;
    if (settings.containers.length && settings.scope !== "private") {
      const where = settings.scope === "all" ? " in normal windows" : "";
      status += ` (${settings.containers.length} container(s) only${where})`;
    }
  }
  $("status-text").textContent = status;
  $("count-text").textContent = `${routedCount} request${routedCount === 1 ? "" : "s"} proxied this session`;

  $("health-dot").className = `dot ${health.status}`;
  $("health-text").textContent = HEALTH_TEXT[health.status] || health.status;
  $("health").title = health.message || "";

  $("private-warning").hidden = privateAllowed || settings.scope === "normal";
  $("include-warning").hidden = !(on && settings.mode === "include" && settings.includeList.length === 0);
  const errorNote = $("error-note");
  if (health.status === "error" && (on || tabOverride === "proxy")) {
    errorNote.textContent = `Can't reach ${profile.host}:${profile.port}. Proxied requests are blocked until it is back. ${health.message}`;
    errorNote.hidden = false;
  } else if (health.status === "tls") {
    errorNote.textContent = "HTTPS pages fail certificate checks. Install your proxy's CA certificate in Firefox.";
    errorNote.hidden = false;
  } else {
    errorNote.hidden = true;
  }
  $("ca").hidden = !profile.caUrl;
}

async function refresh() {
  state = await send({ type: "getState", tabId: tab ? tab.id : -1 });
  render();
}

async function init() {
  [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  await refresh();
  setInterval(refresh, 1000);
}

$("toggle").addEventListener("click", async () => {
  await send({ type: "toggle" });
  refresh();
});

$("profile").addEventListener("change", async (event) => {
  await send({ type: "updateSettings", patch: { activeProfileId: event.target.value } });
  $("test-result").textContent = "";
  refresh();
});

$("scope").addEventListener("change", async (event) => {
  await send({ type: "updateSettings", patch: { scope: event.target.value } });
  refresh();
});

$("mode").addEventListener("change", async (event) => {
  await send({ type: "updateSettings", patch: { mode: event.target.value } });
  refresh();
});

$("tab-override").addEventListener("click", async (event) => {
  const button = event.target.closest("button");
  if (!button || !tab) return;
  await send({ type: "setTabOverride", tabId: tab.id, value: button.dataset.value || null });
  refresh();
});

$("reset-count").addEventListener("click", async () => {
  await send({ type: "resetCount" });
  refresh();
});

$("test").addEventListener("click", async () => {
  const result = $("test-result");
  const button = $("test");
  button.disabled = true;
  result.className = "";
  result.textContent = "Testing…";
  const outcome = await send({ type: "testConnection", profileId: state.settings.activeProfileId });
  button.disabled = false;
  result.className = outcome.ok ? "ok" : "error";
  result.textContent = outcome.ok
    ? `Proxy answered in ${outcome.ms} ms (HTTP ${outcome.status}).`
    : outcome.message;
  refresh();
});

// The certificate page is served by the proxy itself, so that tab is forced
// through the proxy even while the main switch is off.
$("ca").addEventListener("click", async () => {
  const profile = core.activeProfile(state.settings);
  const caTab = await browser.tabs.create({ url: "about:blank" });
  await send({ type: "setTabOverride", tabId: caTab.id, value: "proxy" });
  await browser.tabs.update(caTab.id, { url: profile.caUrl });
  window.close();
});

$("settings").addEventListener("click", async () => {
  await browser.runtime.openOptionsPage();
  window.close();
});

init();
