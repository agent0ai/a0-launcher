import { byId, closeDialog, dialogCloseHtml, escapeHtml } from "../component-utils.js";
import { showPluginPages, updatePluginData } from "./plugin-pages.js";

const busy = new Map(); // plugin name -> what is happening to it
let plugins = [];

// Shells from before plugins have no such bridge; the page then stays out of the way.
const api = window.pluginsAPI;

async function ask(request) {
  const { result, error } = await request;
  if (error) throw new Error(error.message);
  return result;
}

function iconButton({ action, symbol, label, disabled }) {
  return `<button class="button dm-icon-button" type="button" data-action="${action}" title="${label}" aria-label="${label}"${disabled ? " disabled" : ""}><span class="material-symbols-outlined" aria-hidden="true">${symbol}</span></button>`;
}

function rowHtml(plugin) {
  const name = escapeHtml(plugin.name);
  const title = escapeHtml(plugin.title);
  const doing = busy.get(plugin.name);
  const problem = plugin.error || plugin.warning;
  return `
    <div class="dm-plugin${plugin.enabled ? "" : " is-off"}" data-plugin="${name}">
      ${plugin.thumbnail
        ? `<img class="dm-plugin-picture" src="${escapeHtml(plugin.thumbnail)}" alt="">`
        : `<span class="material-symbols-outlined dm-plugin-picture" aria-hidden="true">${escapeHtml(plugin.icon)}</span>`}
      <div class="dm-plugin-text">
        <strong>${title}</strong>
        ${plugin.description ? `<span>${escapeHtml(plugin.description)}</span>` : ""}
        <span class="dm-plugin-source">
          <button class="dm-text-button" type="button" data-action="source" title="Open on GitHub">${name}</button>
          ${escapeHtml([plugin.version, plugin.local ? "your own folder" : plugin.revision].filter(Boolean).join(", "))}
        </span>
        ${problem ? `<span class="dm-plugin-problem${plugin.error ? " is-error" : ""}" role="status">${escapeHtml(problem)}</span>` : ""}
      </div>
      <div class="dm-plugin-actions">
        ${doing ? `<span class="dm-plugin-doing" role="status">${escapeHtml(doing)}</span>` : ""}
        ${plugin.local ? "" : iconButton({ action: "update", symbol: "sync", label: `Update ${title}`, disabled: doing })}
        ${plugin.own ? "" : iconButton({ action: "remove", symbol: "delete", label: `Remove ${title}`, disabled: doing })}
        <label class="dm-host-access-switch" title="${plugin.enabled ? "On" : "Off"}">
          <input type="checkbox" data-action="switch" aria-label="Use ${title}"${plugin.enabled ? " checked" : ""}${doing ? " disabled" : ""}>
          <span class="dm-host-access-toggler" aria-hidden="true"></span>
        </label>
      </div>
    </div>`;
}

function render() {
  const list = byId("pluginList");
  if (!list) return;
  const focused = document.activeElement?.closest?.("[data-action]");
  const keep = focused && [focused.closest("[data-plugin]")?.dataset.plugin, focused.dataset.action];
  list.innerHTML = plugins.length ? plugins.map(rowHtml).join("") : '<p class="dm-plugins-empty">No plugins yet. They add pages and abilities to the Launcher.</p>';
  if (keep) list.querySelector(`[data-plugin="${CSS.escape(keep[0] || "")}"] [data-action="${keep[1]}"]`)?.focus();
}

function show(next) {
  plugins = next;
  showPluginPages(plugins);
  render();
}

// One change of one plugin: its row says what is going on until it is done.
async function change(plugin, word, request, done) {
  busy.set(plugin.name, word);
  render();
  try {
    const result = await ask(request());
    if (result.error) window.toastFrontendError?.(result.error, plugin.title);
    else done?.(result);
  } catch (error) {
    window.toastFrontendError?.(error.message, plugin.title);
  } finally {
    busy.delete(plugin.name);
    render();
  }
}

function removalText({ running, local }) {
  const what = local
    ? "What it saved in the Launcher is deleted. Your folder and your Instances stay."
    : "Its files and what it saved in the Launcher are deleted. Your Instances stay.";
  return running ? what : `${what} It is not running, so it cannot take back what it may have set up in your Instances. Turn it on first if you want that.`;
}

// Asks again, with the reason, when the plugin could not take back what it had set up.
function askToRemove(plugin, problem = "") {
  const dialog = document.createElement("div");
  dialog.className = "dm-dialog-backdrop";
  dialog.innerHTML = `
    <div class="dm-dialog" role="dialog" aria-modal="true" aria-labelledby="removePluginTitle">
      <div class="dm-dialog-header">
        <h2 id="removePluginTitle" class="dm-dialog-title">Remove ${escapeHtml(plugin.title)}?</h2>
        ${dialogCloseHtml()}
      </div>
      <div class="dm-dialog-body">
        ${problem ? `<p class="dm-dialog-copy">It could not take back everything it set up in your Instances. ${escapeHtml(problem)}</p>` : ""}
        <p class="dm-dialog-copy">${problem ? "Try again later, or remove it and leave the rest as it is." : removalText(plugin)}</p>
      </div>
      <div class="dm-dialog-footer">
        <button class="button" type="button" data-dialog-close>Cancel</button>
        <button class="button cancel" type="button" data-remove>${problem ? "Remove anyway" : "Remove"}</button>
      </div>
    </div>`;
  dialog.addEventListener("click", (event) => {
    const remove = event.target.closest("[data-remove]");
    if (!remove && event.target !== dialog && !event.target.closest("[data-dialog-close]")) return;
    closeDialog(dialog);
    if (!remove) return;
    change(plugin, "Removing", () => api.remove(plugin.name, !!problem), (result) => { if (result.problem) askToRemove(plugin, result.problem); });
  });
  document.body.appendChild(dialog);
  dialog.querySelector(problem ? ".dm-dialog-footer [data-dialog-close]" : "[data-remove]").focus();
}

const rowActions = {
  source: (plugin) => api.openSource(plugin.name),
  update: (plugin) => change(plugin, "Updating", () => api.update(plugin.name), ({ updated, newest, version }) => {
    if (updated) window.toastFrontendSuccess?.(`Updated${version ? ` to ${version}` : ""}.`, plugin.title);
    if (newest) window.toastFrontendSuccess?.("Already the newest.", plugin.title);
  }),
  remove: (plugin) => askToRemove(plugin),
  switch: (plugin) => change(plugin, plugin.enabled ? "Turning off" : "Turning on", () => api.setEnabled(plugin.name, !plugin.enabled))
};

async function add(event) {
  event.preventDefault();
  const input = byId("addPluginSource");
  const button = byId("addPluginButton");
  button.disabled = true;
  button.textContent = "Adding";
  try {
    const { installed, title, error } = await ask(api.install(input.value));
    if (installed) input.value = "";
    if (error) window.toastFrontendError?.(error, title);
    else if (installed) window.toastFrontendSuccess?.("Added.", title);
  } catch (error) {
    window.toastFrontendError?.(error.message);
  } finally {
    button.disabled = false;
    button.textContent = "Add";
  }
}

async function init() {
  if (!api) return;
  byId("addPluginForm").addEventListener("submit", add);
  byId("browsePlugins").addEventListener("click", () => window.dockerManagerActions?.openResourceLink?.("plugins"));
  byId("pluginList").addEventListener("click", (event) => {
    const { action } = event.target.closest("[data-action]")?.dataset || {};
    const plugin = plugins.find((item) => item.name === event.target.closest("[data-plugin]")?.dataset.plugin);
    if (plugin) rowActions[action]?.(plugin);
  });
  api.onList(show);
  api.onData(updatePluginData);
  document.querySelector('.dm-nav-item[data-tab="plugins"]').hidden = false;
  show(await ask(api.list()));
}

init();
