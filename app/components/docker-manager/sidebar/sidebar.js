import { createInstanceIcon, normalizedInstanceIconId, remoteInstanceVisualSeed, toneForSeed } from "../card-visuals.js";
import { byId } from "../component-utils.js";
import { backgroundOperationForContainer, backgroundOperationLabel, progressLevel } from "../progress-eta.js";

const STORAGE_KEY = "dm-active-tab";
const DEFAULT_TAB = "sessions";
const VALID_TABS = new Set(["versions", "sessions", "plugins", "advanced", "settings"]);
const TAB_ALIASES = new Map([["installs", "versions"]]);
const NAVIGATE_EVENT = "dm:navigate";

let programmaticNavigationBound = false;

function validTab(tab) {
  const normalized = TAB_ALIASES.get(tab) || tab;
  if (VALID_TABS.has(normalized)) return normalized;
  // The page of a plugin is a tab for as long as the plugin shows it.
  const plugin = String(normalized).startsWith("plugin:") && [...document.querySelectorAll(".dm-nav-item")].some((item) => item.dataset.tab === normalized);
  return plugin ? normalized : DEFAULT_TAB;
}

function getActiveTab() {
  const tab = sessionStorage.getItem(STORAGE_KEY) || DEFAULT_TAB;
  return validTab(tab);
}

function setActiveTab(tab) {
  const activeTab = validTab(tab);
  sessionStorage.setItem(STORAGE_KEY, activeTab);
  return activeTab;
}

function applyTab(tab) {
  const activeTab = validTab(tab);
  document.querySelectorAll(".dm-nav-item").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.tab === activeTab);
  });

  document.querySelectorAll(".dm-tab-content").forEach(el => {
    el.classList.toggle("active", el.dataset.tab === activeTab);
  });
}

function navigateToTab(tab, options = {}) {
  const activeTab = setActiveTab(tab);
  applyTab(activeTab);
  window.dispatchEvent(new CustomEvent("dm:nav", {
    detail: {
      tab: activeTab,
      userInitiated: options?.userInitiated === true,
      source: options?.source || ""
    }
  }));
  return activeTab;
}

function bindProgrammaticNavigation() {
  if (programmaticNavigationBound) return;
  programmaticNavigationBound = true;
  window.addEventListener(NAVIGATE_EVENT, (event) => {
    const detail = event?.detail && typeof event.detail === "object" ? event.detail : {};
    navigateToTab(detail.tab || "", {
      userInitiated: detail.userInitiated === true,
      source: detail.source || "programmatic"
    });
  });
}

function bindNav() {
  document.querySelectorAll(".dm-nav-item").forEach(btn => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
      navigateToTab(btn.dataset.tab, { userInitiated: true, source: "sidebar" });
    });
  });
}

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

function isRunning(container) {
  return String(container?.state || "").toLowerCase() === "running";
}

function localInstance(container, state) {
  const containerId = container?.containerId || "";
  const name = container?.instanceName || container?.containerName || containerId.slice(0, 12) || "Instance";
  const color = container?.instanceColor || "";
  const icon = container?.instanceIcon || "";
  const operation = backgroundOperationForContainer(state, containerId);
  const awake = isRunning(container) || operation?.type === "start" || operation?.type === "restart";
  const isOpen = listOf(state?.instanceTabs?.tabs).some((tab) => tab?.kind === "local" && tab.containerId === containerId);
  return {
    key: containerId || name,
    name,
    icon,
    awake,
    tone: toneForSeed(containerId || name, color),
    pending: !!operation,
    word: operation ? backgroundOperationLabel(operation) : awake && isOpen ? "Open" : "",
    target: { kind: "local", containerId, title: name, color, icon }
  };
}

function remoteInstance(instance, state) {
  const isOpen = listOf(state?.instanceTabs?.tabs).some((tab) => tab?.kind === "remote" && tab.instanceId === instance.id);
  return {
    key: instance.id || instance.url,
    name: instance.name || "Remote instance",
    icon: instance.icon || "",
    awake: true,
    tone: toneForSeed(remoteInstanceVisualSeed(instance), instance.color || ""),
    pending: false,
    word: isOpen ? "Open" : "",
    target: { kind: "remote", instanceId: instance.id || "" }
  };
}

// What a click can open now, then what it can start. An unreachable server is neither.
function sidebarModel(state = {}) {
  const local = listOf(state?.containers).map((container) => localInstance(container, state));
  const remote = listOf(state?.remoteInstances);
  const download = progressLevel(state?.progress);
  return {
    running: [
      ...local.filter((instance) => instance.awake),
      ...remote.filter((instance) => instance?.health?.status === "online").map((instance) => remoteInstance(instance, state))
    ],
    stopped: local.filter((instance) => !instance.awake),
    showRunning: !!state?.stateLoaded && local.length + remote.length > 0,
    versionsHint: download !== null ? `${Math.round(download)}%` : ""
  };
}

function useInstance(instance) {
  if (instance.pending) return;
  if (instance.awake) window.dockerManagerActions?.openInstanceUi?.(instance.target);
  else window.dockerManagerActions?.startLocalInstance?.(instance.target.containerId);
}

function createRow(instance) {
  const row = document.createElement("button");
  row.type = "button";
  row.className = `dm-rail-item${instance.awake ? "" : " is-stopped"}`;
  row.dataset.key = instance.key;
  row.title = instance.pending ? `${instance.name}: ${instance.word}` : `${instance.awake ? "Open" : "Start"} ${instance.name}`;
  row.setAttribute("aria-label", row.title);
  // Not `disabled`, which would drop the focus while the Instance is starting.
  if (instance.pending) row.setAttribute("aria-disabled", "true");

  const icon = document.createElement("span");
  icon.className = "dm-rail-icon";
  if (instance.awake) icon.style.color = instance.tone.fg;
  if (instance.pending) icon.appendChild(createInstanceIcon({ loading: true }));
  else if (normalizedInstanceIconId(instance.icon)) icon.appendChild(createInstanceIcon({ icon: instance.icon }));
  else icon.classList.add("is-symbol");

  const name = document.createElement("span");
  name.className = "dm-rail-name";
  name.textContent = instance.name;
  row.append(icon, name);

  if (instance.word) {
    const word = document.createElement("span");
    word.className = "dm-rail-word";
    word.textContent = instance.word;
    row.appendChild(word);
  }
  row.addEventListener("click", () => useInstance(instance));
  return row;
}

let lastRowsKey = "";

function renderRows({ running, stopped }) {
  const key = JSON.stringify([running, stopped]);
  if (key === lastRowsKey) return;
  lastRowsKey = key;
  const focusedKey = document.activeElement?.closest?.(".dm-rail-item")?.dataset.key;
  byId("sidebarRunningList").replaceChildren(...running.map(createRow));
  byId("sidebarStoppedList").replaceChildren(...stopped.map(createRow));
  if (!running.length) {
    const empty = document.createElement("p");
    empty.className = "dm-rail-empty";
    empty.textContent = "Nothing is running";
    byId("sidebarRunningList").appendChild(empty);
  }
  // The focus follows an Instance from one list to the other.
  if (focusedKey) [...document.querySelectorAll(".dm-rail-item")].find((row) => row.dataset.key === focusedKey)?.focus();
}

function render(state = window.__dmLastState || {}) {
  const section = byId("sidebarRunning");
  if (!section) return;
  const model = sidebarModel(state);

  const hint = byId("versionsNavHint");
  if (hint) {
    hint.hidden = !model.versionsHint;
    hint.textContent = model.versionsHint;
  }

  section.hidden = !model.showRunning;
  byId("sidebarStopped").hidden = !model.showRunning || !model.stopped.length;
  renderRows(model);
}

function init() {
  bindProgrammaticNavigation();
  bindNav();
  window.addEventListener("dm:state", (event) => render(event.detail || {}));
  render();
  navigateToTab(getActiveTab(), { userInitiated: false, source: "initial" });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}

export {
  NAVIGATE_EVENT,
  bindNav,
  getActiveTab,
  bindProgrammaticNavigation,
  navigateToTab,
  sidebarModel
};
