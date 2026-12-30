import { createInstanceIcon, normalizedInstanceIconId, remoteInstanceVisualSeed, toneForSeed } from "../card-visuals.js";
import { openCloneInstanceDialog } from "../clone-instance-dialog.js";
import { closeDialog, dialogCloseHtml, escapeHtml } from "../component-utils.js";
import { backgroundOperationForContainer, backgroundOperationLabel } from "../progress-eta.js";
import { openAddRemoteInstanceDialog } from "../remote-instance-dialog.js";
import { openCreateLocalInstanceDialog } from "../run-instance-dialog.js";
import { bindNav, getActiveTab, navigateToTab } from "../sidebar/sidebar.js";

const pages = new Map(); // plugin name -> its open page

const launcherState = () => window.__dmLastState || {};
const actions = () => window.dockerManagerActions || {};
const tabOf = (name) => `plugin:${name}`;

// The Instances as every plugin page sees them: one shape for local and remote ones, in
// the colours and words the Launcher itself uses.
function instancesFor(state) {
  const local = (state.containers || []).map((container) => {
    const operation = backgroundOperationForContainer(state, container.containerId);
    const name = container.instanceName || container.containerName || "Instance";
    return {
      id: `local:${container.containerId}`,
      kind: "local",
      name,
      icon: container.instanceIcon || "",
      color: toneForSeed(container.containerId || name, container.instanceColor || "").fg,
      running: String(container.state || "").toLowerCase() === "running",
      busy: operation ? backgroundOperationLabel(operation) : "",
      url: container.uiUrl || ""
    };
  });
  const remote = (state.remoteInstances || []).map((instance) => ({
    id: `remote:${instance.id}`,
    kind: "remote",
    name: instance.name || "Remote Instance",
    icon: instance.icon || "",
    color: toneForSeed(remoteInstanceVisualSeed(instance), instance.color || "").fg,
    running: instance.health?.status !== "offline",
    busy: "",
    url: instance.url || ""
  }));
  return [...local, ...remote];
}

function instanceIcon({ icon, busy, color } = {}) {
  const element = document.createElement("span");
  element.className = "dm-rail-icon";
  element.setAttribute("aria-hidden", "true");
  if (color) element.style.color = color;
  if (busy) element.append(createInstanceIcon({ loading: true }));
  else if (normalizedInstanceIconId(icon)) element.append(createInstanceIcon({ icon }));
  else element.classList.add("is-symbol");
  return element;
}

// A dialog like the Launcher's own. Closes by its button, Escape or a click beside it.
function openDialog({ title, html }) {
  const dialog = document.createElement("div");
  dialog.className = "dm-dialog-backdrop";
  dialog.innerHTML = `
    <div class="dm-dialog" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
      <div class="dm-dialog-header"><h2 class="dm-dialog-title">${escapeHtml(title)}</h2>${dialogCloseHtml()}</div>
      <div class="dm-dialog-body">${html}</div>
    </div>`;
  const close = () => closeDialog(dialog);
  dialog.addEventListener("mousedown", (event) => { if (event.target === dialog) close(); });
  dialog.querySelector("[data-dialog-close]").addEventListener("click", close);
  document.body.appendChild(dialog);
  return { element: dialog.querySelector(".dm-dialog-body"), close };
}

function split(id) {
  const [, kind = "", key = ""] = /^(local|remote):(.+)$/.exec(id || "") || [];
  return { kind, key };
}

// What a plugin's page gets to work with.
function launcherFor(page) {
  return Object.freeze({
    name: page.plugin.name,
    get data() { return page.data; },
    instances: () => instancesFor(launcherState()),
    onChange: (handler) => { page.changeHandlers.push(handler); },
    onShow: (handler) => { page.showHandlers.push(handler); },
    async call(action, payload) {
      const { result, error } = await window.pluginsAPI.call(page.plugin.name, action, payload);
      if (error) throw Object.assign(new Error(error.message), { code: error.code || "" });
      return result;
    },
    startInstance: (id) => actions().startLocalInstance?.(split(id).key),
    openInstance: (id) => (split(id).kind === "remote" ? actions().openRemoteInstance : actions().openUi)?.(split(id).key),
    createInstance: () => openCreateLocalInstanceDialog(launcherState()),
    cloneInstance: ({ id, name }) => openCloneInstanceDialog({ containerId: split(id).key, instanceName: name }),
    addRemoteInstance: () => openAddRemoteInstanceDialog({ title: "Add remote Instance", onAdded: async () => actions().refresh?.() }),
    notify: (message, type = "info") => (type === "error" ? window.toastFrontendError : window.toastFrontendInfo)?.(message, page.plugin.title),
    openDialog,
    instanceIcon
  });
}

function tell(handlers) {
  for (const handler of handlers) {
    try {
      handler();
    } catch (error) {
      console.error("[plugins] a page failed", error);
    }
  }
}

function showError(page, error) {
  console.error(`[plugins] the page of ${page.plugin.name} could not open`, error);
  page.root.innerHTML = `<section class="section sv-card"><p class="dm-plugins-empty">${escapeHtml(page.plugin.title)} could not open: ${escapeHtml(error?.message || error)}</p></section>`;
}

// Loaded at the first visit, so an unused page costs nothing.
async function visit(page) {
  if (!page.mounted) {
    page.mounted = true;
    try {
      const { default: mount } = await import(page.plugin.page);
      if (pages.get(page.plugin.name) !== page) return;
      page.unmount = await mount(page.root, launcherFor(page));
    } catch (error) {
      showError(page, error);
    }
  }
  tell(page.showHandlers);
}

function navButton(plugin) {
  const button = document.createElement("button");
  button.className = "dm-nav-item";
  button.type = "button";
  button.dataset.tab = tabOf(plugin.name);
  button.title = plugin.title;
  button.innerHTML = '<span class="material-symbols-outlined dm-nav-icon" aria-hidden="true"></span><span class="dm-nav-label"></span>';
  button.querySelector(".dm-nav-icon").textContent = plugin.icon;
  button.querySelector(".dm-nav-label").textContent = plugin.title;
  return button;
}

function open(plugin) {
  const panel = document.createElement("div");
  panel.className = "dm-tab-content";
  panel.dataset.tab = tabOf(plugin.name);
  const root = document.createElement("div");
  root.className = "dm-plugin-page";
  panel.append(root);
  document.querySelector(".dm-main").append(panel);
  pages.set(plugin.name, { plugin, data: plugin.data, panel, root, button: navButton(plugin), changeHandlers: [], showHandlers: [] });
}

function close(page) {
  try {
    page.unmount?.();
  } catch (error) {
    console.error(`[plugins] ${page.plugin.name} did not close cleanly`, error);
  }
  page.panel.remove();
  page.button.remove();
  pages.delete(page.plugin.name);
}

// An update or a restart gives a page a new address, which replaces the old one in place.
function showPluginPages(plugins) {
  const active = getActiveTab();
  const wanted = plugins.filter((plugin) => plugin.page);
  for (const page of [...pages.values()]) {
    if (!wanted.some((plugin) => plugin.page === page.plugin.page)) close(page);
  }
  for (const plugin of wanted) if (!pages.has(plugin.name)) open(plugin);
  document.querySelector('.dm-nav-item[data-tab="sessions"]').after(...wanted.map((plugin) => pages.get(plugin.name).button));
  bindNav();
  if (active.startsWith("plugin:")) navigateToTab(active, { source: "plugins" });
}

function updatePluginData({ name, data }) {
  const page = pages.get(name);
  if (!page) return;
  page.data = data;
  tell(page.changeHandlers);
}

window.addEventListener("dm:state", () => { for (const page of pages.values()) tell(page.changeHandlers); });
window.addEventListener("dm:nav", ({ detail }) => {
  const page = [...pages.values()].find(({ plugin }) => tabOf(plugin.name) === detail?.tab);
  if (page) visit(page);
});

export { instancesFor, showPluginPages, updatePluginData };
