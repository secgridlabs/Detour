/* global DetourCore */
"use strict";

const core = DetourCore;
const $ = (id) => document.getElementById(id);

const FIELDS = ["scope", "mode", "includeList", "bypassList", "proxyLocalhost", "proxyBrowserTraffic", "showCount", "notifyOnError"];
const LIST_FIELDS = ["includeList", "bypassList"];
const CONTAINER_COLORS = {
  blue: "#37adff", turquoise: "#00c79a", green: "#51cd00", yellow: "#ffcb00",
  orange: "#ff9f00", red: "#ff613d", pink: "#ff4bda", purple: "#af51f5", toolbar: "#7c7c7d",
};

let saved = null; // settings as stored (kept up to date while editing)
let baseline = null; // settings the draft was loaded from
let draft = null; // settings being edited
let containers = null;
let dirty = false;

const clone = (value) => JSON.parse(JSON.stringify(value));
const send = (message) => browser.runtime.sendMessage(message);

// ---------- loading & rendering ----------

async function load() {
  const state = await send({ type: "getState", tabId: -1 });
  saved = state.settings;
  baseline = clone(saved);
  draft = clone(saved);
  containers = state.containers;
  setDirty(false);
  renderAll();
}

function renderAll() {
  renderProfiles();
  for (const key of FIELDS) {
    const el = $(key);
    if (el.type === "checkbox") el.checked = draft[key];
    else if (LIST_FIELDS.includes(key)) el.value = draft[key].join("\n");
    else el.value = draft[key];
  }
  renderContainers();
  validateLists();
}

function renderProfiles() {
  const template = $("profile-template");
  const host = $("profiles");
  host.replaceChildren();
  for (const profile of draft.profiles) {
    const card = template.content.firstElementChild.cloneNode(true);
    card.dataset.id = profile.id;
    fillCard(card, profile);
    host.append(card);
  }
}

function fillCard(card, profile) {
  const active = profile.id === draft.activeProfileId;
  card.classList.toggle("active", active);
  card.querySelector('[data-field="title"]').textContent = profile.name || "Untitled profile";
  card.querySelector('[data-field="active-badge"]').hidden = !active;
  card.querySelector('[data-action="use"]').hidden = active;
  card.querySelector('[data-action="delete"]').disabled = draft.profiles.length === 1;
  for (const input of card.querySelectorAll("[data-key]")) {
    const value = profile[input.dataset.key];
    if (input.type === "checkbox") input.checked = !!value;
    else input.value = value == null ? "" : value;
  }
  card.querySelector("[data-socks-only]").hidden = !profile.type.startsWith("socks");
  card.querySelector('[data-field="error"]').textContent = profileError(profile) || "";
}

function renderContainers() {
  const box = $("containers");
  box.replaceChildren();
  $("containers-off").hidden = containers !== null;
  if (containers === null) return;
  const options = [{ cookieStoreId: "firefox-default", name: "No container (regular tabs)", color: "toolbar" }, ...containers];
  for (const container of options) {
    const label = document.createElement("label");
    label.className = "check";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = container.cookieStoreId;
    input.checked = draft.containers.includes(container.cookieStoreId);
    const swatch = document.createElement("span");
    swatch.className = "swatch";
    swatch.style.background = CONTAINER_COLORS[container.color] || CONTAINER_COLORS.toolbar;
    label.append(input, swatch, document.createTextNode(container.name));
    box.append(label);
  }
}

// ---------- validation ----------

function profileError(profile) {
  if (!core.parseEndpoint(profile.host)) return "Enter a host name or IP address, without spaces.";
  if (!core.validPort(Number(profile.port))) return "Port must be a number from 1 to 65535.";
  if (profile.caUrl && !/^https?:\/\/\S+$/i.test(profile.caUrl)) return "The CA certificate page must be an http:// or https:// address.";
  return null;
}

function validateLists() {
  let ok = true;
  for (const key of LIST_FIELDS) {
    const { invalid } = core.compileList(draft[key]);
    $(`${key}-error`).textContent = invalid.length ? `Not understood: ${invalid.slice(0, 5).join(", ")}` : "";
    if (invalid.length) ok = false;
  }
  return ok;
}

function validateAll() {
  let ok = validateLists();
  for (const card of $("profiles").children) {
    const profile = draft.profiles.find((p) => p.id === card.dataset.id);
    const error = profileError(profile);
    card.querySelector('[data-field="error"]').textContent = error || "";
    if (error) ok = false;
  }
  return ok;
}

// ---------- editing ----------

function setDirty(value, message) {
  dirty = value;
  $("save").disabled = !value;
  $("discard").disabled = !value;
  const status = $("save-status");
  status.className = value ? "dirty" : "";
  status.textContent = message || (value ? "Unsaved changes" : "All changes saved");
}

function draftProfile(card) {
  return draft.profiles.find((p) => p.id === card.dataset.id);
}

$("profiles").addEventListener("input", (event) => {
  const input = event.target.closest("[data-key]");
  if (!input) return;
  const card = input.closest(".card");
  const profile = draftProfile(card);
  const key = input.dataset.key;
  if (input.type === "checkbox") profile[key] = input.checked;
  else if (key === "port") profile[key] = input.value === "" ? "" : Number(input.value);
  else profile[key] = input.value;

  // "127.0.0.1:8081" pasted into Host: move the port into its own field.
  if (key === "host") {
    const endpoint = core.parseEndpoint(input.value);
    if (endpoint && endpoint.port && /:\d+\/?$/.test(input.value.trim())) {
      profile.host = endpoint.host;
      profile.port = endpoint.port;
      card.querySelector('[data-key="port"]').value = endpoint.port;
    }
  }
  card.querySelector('[data-field="title"]').textContent = profile.name || "Untitled profile";
  card.querySelector("[data-socks-only]").hidden = !profile.type.startsWith("socks");
  card.querySelector('[data-field="error"]').textContent = profileError(profile) || "";
  card.querySelector('[data-field="test"]').textContent = "";
  setDirty(true);
});

$("profiles").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const card = button.closest(".card");
  const profile = draftProfile(card);
  switch (button.dataset.action) {
    case "use":
      draft.activeProfileId = profile.id;
      renderProfiles();
      setDirty(true);
      break;
    case "delete":
      draft.profiles = draft.profiles.filter((p) => p.id !== profile.id);
      if (draft.activeProfileId === profile.id) draft.activeProfileId = draft.profiles[0].id;
      renderProfiles();
      setDirty(true);
      break;
    case "test":
      await testProfile(card, profile);
      break;
  }
});

async function testProfile(card, profile) {
  const out = card.querySelector('[data-field="test"]');
  const savedProfile = saved.profiles.find((p) => p.id === profile.id);
  if (dirty || !savedProfile) {
    out.className = "test-out error";
    out.textContent = "Save your changes first, then test.";
    return;
  }
  out.className = "test-out";
  out.textContent = "Testing…";
  const result = await send({ type: "testConnection", profileId: profile.id });
  out.className = `test-out ${result.ok ? "ok" : "error"}`;
  out.textContent = result.ok ? `Proxy answered in ${result.ms} ms (HTTP ${result.status}).` : result.message;
}

$("add-profile").addEventListener("click", () => {
  draft.profiles.push({ ...core.DEFAULT_PROFILE, id: core.newId(), name: `Proxy ${draft.profiles.length + 1}` });
  renderProfiles();
  setDirty(true);
  $("profiles").lastElementChild.querySelector('[data-key="name"]').focus();
});

for (const key of FIELDS) {
  $(key).addEventListener("input", (event) => {
    const el = event.target;
    if (el.type === "checkbox") draft[key] = el.checked;
    else if (LIST_FIELDS.includes(key)) draft[key] = el.value.split("\n");
    else draft[key] = el.value;
    if (LIST_FIELDS.includes(key)) validateLists();
    setDirty(true);
  });
}

$("containers").addEventListener("change", () => {
  draft.containers = [...$("containers").querySelectorAll("input:checked")].map((input) => input.value);
  setDirty(true);
});

async function save() {
  if (!validateAll()) {
    $("save-status").className = "error";
    $("save-status").textContent = "Fix the highlighted problems before saving.";
    return;
  }
  const edited = { ...draft };
  for (const key of LIST_FIELDS) edited[key] = core.normalizeSettings({ [key]: draft[key] })[key];
  // Only fields edited on this page are sent; changes made elsewhere since the
  // page loaded (popup, menus) are kept. The on/off switch belongs to the
  // toolbar; never overwrite it from here.
  const { enabled, ...patch } = core.mergeEdits(baseline, edited, saved);
  await send({ type: "updateSettings", patch });
  await load();
  setDirty(false, "Saved");
}

$("save").addEventListener("click", save);
$("discard").addEventListener("click", load);

document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === "s") {
    event.preventDefault();
    if (dirty) save();
  }
});

window.addEventListener("beforeunload", (event) => {
  if (dirty) event.preventDefault();
});

// Pick up changes made from the toolbar while this page is open.
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.settings) return;
  if (!dirty) load();
  else saved = core.normalizeSettings(changes.settings.newValue);
});

// ---------- keyboard shortcut ----------

async function renderShortcut() {
  const commands = await browser.commands.getAll();
  const toggle = commands.find((c) => c.name === "toggle-proxy");
  $("shortcut").textContent = (toggle && toggle.shortcut) || "not set";
}

$("change-shortcut").addEventListener("click", () => {
  if (browser.commands.openShortcutSettings) browser.commands.openShortcutSettings();
  else $("shortcut-help").hidden = false;
});

// ---------- backup ----------

$("export").addEventListener("click", () => {
  const data = core.exportSettings(saved, $("export-secrets").checked);
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `detour-settings-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

$("import").addEventListener("click", () => $("import-file").click());

$("import-file").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file) return;
  const status = $("import-status");
  try {
    if (file.size > 1024 * 1024) throw new Error("The file is too large to be a Detour settings file.");
    const imported = core.importSettings(await file.text(), saved);
    imported.enabled = saved.enabled;
    await send({ type: "replaceSettings", settings: imported });
    await load();
    status.className = "small";
    status.style.color = "var(--ok)";
    status.textContent = `Imported ${imported.profiles.length} profile(s) from ${file.name}.`;
  } catch (error) {
    status.style.color = "var(--err)";
    status.textContent = `Import failed: ${error.message}`;
  }
});

$("reset").addEventListener("click", () => {
  $("reset").hidden = true;
  $("reset-confirm").hidden = false;
});
$("reset-no").addEventListener("click", () => {
  $("reset").hidden = false;
  $("reset-confirm").hidden = true;
});
$("reset-yes").addEventListener("click", async () => {
  await send({ type: "replaceSettings", settings: core.DEFAULT_SETTINGS });
  $("reset").hidden = false;
  $("reset-confirm").hidden = true;
  await load();
  setDirty(false, "Reset to defaults");
});

load();
renderShortcut();
