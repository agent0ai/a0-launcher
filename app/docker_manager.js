import { dockerManagerStore as store } from "./components/docker-manager/docker-manager-store.js";
import {
  buildInstanceEnvText,
  defaultInstanceName,
  normalizeInstanceDefaults
} from "./components/docker-manager/instance-defaults.js";
import { renderOperationDialog } from "./components/docker-manager/operation-modal/operation-modal.js";
import { progressMetaText } from "./components/docker-manager/progress-eta.js";
import { openRuntimeSetup, renderRuntimeGate } from "./components/docker-manager/runtime-gate/runtime-gate.js";
import { openHostAccessDialog } from "./components/docker-manager/host-access-dialog.js";
import { bindDialogEscape } from "./components/docker-manager/component-utils.js";

function isErrorResponse(obj) {
  return !!obj && typeof obj === "object" && typeof obj.message === "string";
}

function toastIcon(type) {
  if (type === "error") return "error";
  if (type === "success") return "check_circle";
  if (type === "warning") return "warning";
  return "info";
}

function getToastStack() {
  let stack = document.getElementById("dmToastStack");
  if (stack) return stack;
  stack = document.createElement("div");
  stack.id = "dmToastStack";
  stack.className = "dm-toast-stack";
  stack.setAttribute("aria-live", "polite");
  document.body.appendChild(stack);
  return stack;
}

function showToast(type, message, title = "", displayTime = 4, group = "") {
  const text = String(message || "").trim();
  if (!text) return Promise.resolve("");

  const stack = getToastStack();
  if (group) {
    stack.querySelectorAll("[data-toast-group]").forEach((el) => {
      if (el.dataset.toastGroup === group) el.remove();
    });
  }

  const toast = document.createElement("div");
  const id = `dm-toast-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  toast.id = id;
  toast.className = `dm-toast ${type || "info"}`;
  if (group) toast.dataset.toastGroup = group;

  const icon = document.createElement("span");
  icon.className = "material-symbols-outlined dm-toast-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = toastIcon(type);

  const content = document.createElement("div");
  // The product's name on its own window says nothing; a real title does.
  if (title && title !== "Agent Zero") {
    const titleEl = document.createElement("div");
    titleEl.className = "dm-toast-title";
    titleEl.textContent = title;
    content.appendChild(titleEl);
  }
  const msg = document.createElement("div");
  msg.className = "dm-toast-message";
  msg.textContent = text;
  content.appendChild(msg);

  const dismiss = document.createElement("button");
  dismiss.className = "dm-toast-dismiss dm-close-button";
  dismiss.type = "button";
  dismiss.title = "Dismiss";
  dismiss.setAttribute("aria-label", "Dismiss");
  dismiss.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">close</span>';
  dismiss.addEventListener("click", () => toast.remove());

  toast.appendChild(icon);
  toast.appendChild(content);
  toast.appendChild(dismiss);
  stack.appendChild(toast);

  const timeoutMs = Math.max(1000, Number(displayTime || 4) * 1000);
  window.setTimeout(() => toast.remove(), timeoutMs);
  return Promise.resolve(id);
}

window.toastFrontendInfo = (message, title = "Agent Zero", displayTime = 3, group = "") =>
  showToast("info", message, title, displayTime, group);
window.toastFrontendError = (message, title = "Agent Zero", displayTime = 8, group = "") =>
  showToast("error", message, title, displayTime, group);
window.toastFrontendSuccess = (message, title = "Agent Zero", displayTime = 3, group = "") =>
  showToast("success", message, title, displayTime, group);
window.toastFrontendWarning = (message, title = "Agent Zero", displayTime = 5, group = "") =>
  showToast("warning", message, title, displayTime, group);

const shownWorkspacePersistedOps = new Set();
const shownBackgroundOperationFailures = new Set();
const dismissedBackgroundProgressOps = new Set();
const backgroundedProgressOps = new Set();
const BACKGROUND_PROGRESS_TOAST_ID = "dmBackgroundProgressToast";
let workspacePersistedDialogKeyHandler = null;
let backgroundProgressToastTimer = 0;

function cleanDialogText(value, fallback = "") {
  const text = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  return (text || fallback).slice(0, 160);
}

function progressPercentValue(value) {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return null;
  return Math.max(0, Math.min(100, numeric));
}

function progressPresentation(value) {
  return typeof value === "string" && value.trim() === "toast" ? "toast" : "";
}

function migrationDisplayName(name, containerName, fallback) {
  const label = cleanDialogText(name, fallback);
  const dockerName = cleanDialogText(containerName);
  if (dockerName && dockerName !== label) return `${label} (${dockerName})`;
  return label;
}

function removeWorkspacePersistedDialog() {
  if (workspacePersistedDialogKeyHandler) {
    document.removeEventListener("keydown", workspacePersistedDialogKeyHandler);
    workspacePersistedDialogKeyHandler = null;
  }
  document.getElementById("workspacePersistedDialog")?.remove();
}

function showWorkspacePersistedDialog(progress = {}) {
  const opId = cleanDialogText(progress?.opId);
  if (!opId || shownWorkspacePersistedOps.has(opId)) return;
  shownWorkspacePersistedOps.add(opId);

  const migration = progress?.workspaceMigration && typeof progress.workspaceMigration === "object"
    ? progress.workspaceMigration
    : {};
  const mountTarget = cleanDialogText(migration.mountTarget, "/a0/usr");
  const replacement = migrationDisplayName(
    migration.replacementName,
    migration.replacementContainerName,
    "the new persistent Instance"
  );
  const source = migrationDisplayName(
    migration.sourceName,
    migration.sourceContainerName,
    "the old ephemeral Instance"
  );

  removeWorkspacePersistedDialog();

  const backdrop = document.createElement("div");
  backdrop.id = "workspacePersistedDialog";
  backdrop.className = "dm-dialog-backdrop dm-workspace-persisted-backdrop";
  backdrop.setAttribute("role", "presentation");

  const dialog = document.createElement("div");
  dialog.className = "dm-dialog dm-workspace-persisted-dialog";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-labelledby", "workspacePersistedTitle");

  const header = document.createElement("div");
  header.className = "dm-dialog-header";
  const title = document.createElement("h2");
  title.id = "workspacePersistedTitle";
  title.className = "dm-dialog-title";
  title.textContent = "The workspace is persistent now";
  header.appendChild(title);

  const body = document.createElement("div");
  body.className = "dm-dialog-body";
  const summary = document.createElement("p");
  summary.className = "dm-dialog-copy";
  summary.textContent = `Open ${replacement} and check that your files in ${mountTarget} are there.`;
  const next = document.createElement("p");
  next.className = "dm-dialog-copy";
  next.textContent = `Then you can delete ${source}. It was kept so you can compare.`;
  body.appendChild(summary);
  body.appendChild(next);

  const footer = document.createElement("div");
  footer.className = "dm-dialog-footer";
  const ok = document.createElement("button");
  ok.className = "button confirm";
  ok.type = "button";
  ok.textContent = "OK";
  const close = () => {
    removeWorkspacePersistedDialog();
  };
  const keyHandler = (event) => {
    if (event.key === "Escape") close();
  };
  workspacePersistedDialogKeyHandler = keyHandler;
  ok.addEventListener("click", close);
  footer.appendChild(ok);

  dialog.appendChild(header);
  dialog.appendChild(body);
  dialog.appendChild(footer);
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);
  document.addEventListener("keydown", keyHandler);
  window.setTimeout(() => ok.focus(), 0);
}

function snapshot() {
  return {
    loading: !!store.loading,
    stateLoaded: !!store.stateLoaded,
    onboarding: store.onboarding,
    banner: store.banner || { type: "", message: "" },
    meta: store.meta || { appVersion: "", contentVersion: "" },
    dockerAvailable: !!store.dockerAvailable,
    uiUrl: store.uiUrl || "",
    error: store.error || "",
    environment: store.environment || null,
    images: Array.isArray(store.images) ? store.images : [],
    versions: Array.isArray(store.versions) ? store.versions : [],
    containers: Array.isArray(store.containers) ? store.containers : [],
    remoteInstances: Array.isArray(store.remoteInstances) ? store.remoteInstances : [],
    topology: store.topology || { version: 1, nodes: [], edges: [] },
    backgroundOperations: Array.isArray(store.backgroundOperations) ? store.backgroundOperations : [],
    volumes: Array.isArray(store.volumes) ? store.volumes : [],
    retainedInstances: Array.isArray(store.retainedInstances) ? store.retainedInstances : [],
    storage: store.storage || null,
    runtime: store.runtime || null,
    runtimeDiagnostics: store.runtimeDiagnostics || null,
    progress: store.progress || null,
    portPreferences: store.portPreferences || null,
    storagePreferences: store.storagePreferences || null,
    instanceDefaults: normalizeInstanceDefaults(store.instanceDefaults),
    hostAccess: store.hostAccess || null,
    a0Tag: store.a0Tag || null,
    restoreInstanceTabs: store.restoreInstanceTabs ?? null,
    cli: store.cli || { installed: false, installing: false, command: "" },
    retentionPolicy: store.retentionPolicy || null,
    instanceTabs: store.instanceTabs || { tabs: [], activeTabId: "" }
  };
}

function backgroundOperationFailureLabel(operation = {}) {
  if (operation.type === "start") return "Start failed";
  if (operation.type === "stop") return "Stop failed";
  if (operation.type === "restart") return "Restart failed";
  if (operation.errorCode === "INSTANCE_DELETED_STORAGE_REMAINS") return "Folder cleanup failed";
  if (operation.type === "delete_instance") return "Delete failed";
  return "Instance action failed";
}

function notifyBackgroundOperationFailures(state = {}) {
  const operations = Array.isArray(state?.backgroundOperations) ? state.backgroundOperations : [];
  for (const operation of operations) {
    const opId = typeof operation?.opId === "string" ? operation.opId : "";
    if (!opId || operation.status !== "failed" || shownBackgroundOperationFailures.has(opId)) continue;
    shownBackgroundOperationFailures.add(opId);
    const message = typeof operation.error === "string" && operation.error.trim()
      ? operation.error
      : backgroundOperationFailureLabel(operation);
    window.toastFrontendError?.(message, backgroundOperationFailureLabel(operation), 8, `dm-bg-op-${opId}`);
  }
}

function backgroundProgressToastTone(progress = {}) {
  const status = typeof progress?.status === "string" ? progress.status : "";
  if (status === "failed") return "error";
  if (status === "completed") return "success";
  if (status === "canceled") return "warning";
  return "info";
}

// Fetching a newer image is a download: only an Instance updates, and it does so itself.
function imageOperationWord(type) {
  return type === "update" ? "Download" : "Install";
}

function backgroundProgressToastTitle(progress = {}) {
  const status = typeof progress?.status === "string" ? progress.status : "";
  const tag = cleanDialogText(progress?.targetTag);
  const suffix = tag ? ` ${tag.replace(/^v(?=\d)/, "")}` : "";
  const word = imageOperationWord(progress?.type);
  if (status === "failed") return `${word} failed`;
  if (status === "completed") return `${word} complete`;
  if (status === "canceled") return `${word} canceled`;
  return `${word}ing Agent Zero${suffix}`;
}

function backgroundProgressPhase(progress = {}) {
  const status = typeof progress?.status === "string" ? progress.status : "";
  const word = imageOperationWord(progress?.type);
  if (status === "failed") return cleanDialogText(progress?.error, `${word} failed`);
  if (status === "completed") return `${word}ed`;
  if (status === "canceled") return cleanDialogText(progress?.error, "Canceled");
  return cleanDialogText(progress?.phase || progress?.message || progress?.detail, "Working…");
}

function backgroundProgressCanCancel(progress = {}) {
  return cleanDialogText(progress?.status) === "running" &&
    !!cleanDialogText(progress?.opId) &&
    progress?.canCancel === true;
}

function backgroundProgressCancelLabel(progress = {}) {
  const type = cleanDialogText(progress?.type);
  return type === "install" || type === "update" || type === "developer_run" ? "Cancel download" : "Cancel";
}

function removeBackgroundProgressToast() {
  window.clearTimeout(backgroundProgressToastTimer);
  backgroundProgressToastTimer = 0;
  const toast = document.getElementById(BACKGROUND_PROGRESS_TOAST_ID);
  const opId = cleanDialogText(toast?.dataset?.opId);
  if (opId) backgroundedProgressOps.delete(opId);
  toast?.remove();
}

function createBackgroundProgressToast(opId) {
  removeBackgroundProgressToast();
  const stack = getToastStack();
  const toast = document.createElement("div");
  toast.id = BACKGROUND_PROGRESS_TOAST_ID;
  toast.dataset.opId = opId;
  toast.className = "dm-toast info dm-background-progress-toast";

  const icon = document.createElement("span");
  icon.className = "material-symbols-outlined dm-toast-icon";
  icon.setAttribute("aria-hidden", "true");

  const content = document.createElement("div");
  content.className = "dm-toast-content";

  const title = document.createElement("div");
  title.className = "dm-toast-title";

  const progressBlock = document.createElement("div");
  progressBlock.className = "sv-progress-block dm-toast-progress";

  const progressHead = document.createElement("div");
  progressHead.className = "sv-progress-head";

  const phase = document.createElement("span");
  phase.className = "dm-toast-progress-phase";

  const meta = document.createElement("span");
  meta.className = "dm-progress-meta dm-toast-progress-meta";

  const track = document.createElement("div");
  track.className = "sv-progress-track";

  const fill = document.createElement("div");
  fill.className = "sv-progress-fill dm-toast-progress-fill";

  progressHead.appendChild(phase);
  progressHead.appendChild(meta);
  track.appendChild(fill);
  progressBlock.appendChild(progressHead);
  progressBlock.appendChild(track);

  const progressActions = document.createElement("div");
  progressActions.className = "dm-toast-progress-actions";
  progressActions.hidden = true;
  const cancel = document.createElement("button");
  cancel.className = "button dm-toast-progress-cancel";
  cancel.type = "button";
  cancel.hidden = true;
  cancel.disabled = true;
  cancel.textContent = "Cancel download";
  cancel.addEventListener("click", () => {
    const targetOpId = cleanDialogText(toast.dataset.opId || opId);
    if (!targetOpId) return;
    cancel.disabled = true;
    window.dockerManagerActions?.cancelOperation?.(targetOpId);
  });
  progressActions.appendChild(cancel);

  content.appendChild(title);
  content.appendChild(progressBlock);
  content.appendChild(progressActions);

  const dismiss = document.createElement("button");
  dismiss.className = "dm-toast-dismiss dm-close-button";
  dismiss.type = "button";
  dismiss.title = "Dismiss";
  dismiss.setAttribute("aria-label", "Dismiss");
  dismiss.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">close</span>';
  dismiss.addEventListener("click", () => {
    dismissedBackgroundProgressOps.add(opId);
    removeBackgroundProgressToast();
  });

  toast.appendChild(icon);
  toast.appendChild(content);
  toast.appendChild(dismiss);
  stack.appendChild(toast);
  return toast;
}

function shouldRenderBackgroundProgressToast(progress = null, opId = "") {
  if (!progress || !opId) return false;
  if (progressPresentation(progress?.presentation) === "toast") return true;
  if (!backgroundedProgressOps.has(opId)) return false;
  return cleanDialogText(progress?.status) !== "failed";
}

function renderBackgroundProgressToast(progress = null) {
  const opId = cleanDialogText(progress?.opId);
  if (!shouldRenderBackgroundProgressToast(progress, opId)) {
    removeBackgroundProgressToast();
    return;
  }

  if (dismissedBackgroundProgressOps.has(opId)) return;

  const toast = document.getElementById(BACKGROUND_PROGRESS_TOAST_ID)?.dataset?.opId === opId
    ? document.getElementById(BACKGROUND_PROGRESS_TOAST_ID)
    : createBackgroundProgressToast(opId);
  if (!toast) return;

  const status = typeof progress?.status === "string" ? progress.status : "";
  const tone = backgroundProgressToastTone(progress);
  toast.className = `dm-toast ${tone} dm-background-progress-toast`;
  toast.querySelector(".dm-toast-icon").textContent = toastIcon(tone);
  toast.querySelector(".dm-toast-title").textContent = backgroundProgressToastTitle(progress);
  const message = toast.querySelector(".dm-toast-message");
  if (message) message.textContent = backgroundProgressPhase(progress);

  const numericProgress = progressPercentValue(status === "completed" ? 100 : progress?.progress);
  const indeterminate = progress?.indeterminate === true || (status === "running" && numericProgress === null);
  const meta = progressMetaText({
    progress: numericProgress,
    indeterminate,
    startedAt: progress?.progressStartedAt || progress?.startedAt,
    progressStartValue: progress?.progressStartValue,
    status,
    fallbackProgress: progressPercentValue(progress?.downloadProgress)
  });
  const metaEl = toast.querySelector(".dm-toast-progress-meta");
  if (metaEl) metaEl.textContent = meta;
  const phaseEl = toast.querySelector(".dm-toast-progress-phase");
  if (phaseEl) phaseEl.textContent = backgroundProgressPhase(progress);
  const fill = toast.querySelector(".dm-toast-progress-fill");
  if (fill) {
    fill.className = `sv-progress-fill dm-toast-progress-fill${indeterminate ? " indeterminate" : ""}`;
    fill.style.width = indeterminate ? "" : `${numericProgress === null ? 0 : numericProgress}%`;
  }
  const cancel = toast.querySelector(".dm-toast-progress-cancel");
  const cancelActions = toast.querySelector(".dm-toast-progress-actions");
  if (cancel) {
    const canCancel = !!backgroundProgressCanCancel(progress);
    if (cancelActions) cancelActions.hidden = !canCancel;
    cancel.hidden = !canCancel;
    cancel.disabled = !canCancel;
    cancel.textContent = backgroundProgressCancelLabel(progress);
  }

  if (status === "completed" || status === "failed" || status === "canceled") {
    const finishKey = `${opId}:${status}:${progress?.finishedAt || ""}`;
    if (toast.dataset.finishKey !== finishKey) {
      window.clearTimeout(backgroundProgressToastTimer);
      toast.dataset.finishKey = finishKey;
      backgroundProgressToastTimer = window.setTimeout(() => {
        if (document.getElementById(BACKGROUND_PROGRESS_TOAST_ID)?.dataset?.finishKey === finishKey) {
          removeBackgroundProgressToast();
        }
      }, status === "failed" ? 9000 : 5500);
    }
  } else {
    window.clearTimeout(backgroundProgressToastTimer);
    backgroundProgressToastTimer = 0;
    delete toast.dataset.finishKey;
  }
}

function applyOnboarding(state) {
  if (store.onboarding === "complete" || (store.onboarding === "local" && state?.onboarding === "new")) return;
  if (["new", "local", "complete"].includes(state?.onboarding)) {
    store.onboarding = state.onboarding;
  }
}

function emitState() {
  const next = snapshot();
  window.__dmLastState = next;
  window.dispatchEvent(new CustomEvent("dm:state", { detail: next }));
  notifyBackgroundOperationFailures(next);
  renderBackgroundProgressToast(next.progress);
  renderRuntimeGate(next, window.dockerManagerActions || {});
  renderOperationDialog(next, window.dockerManagerActions || {});
  const setupTab = next?.instanceTabs?.tabs?.find((tab) => tab?.hostAccess?.openComputerUseSetup === true);
  if (setupTab && !document.getElementById("hostAccessDialog")) openHostAccessDialog(setupTab, next);
}

function applyInstanceTabsSnapshot(snap) {
  const tabs = Array.isArray(snap?.tabs) ? snap.tabs : [];
  store.instanceTabs = {
    tabs,
    activeTabId: typeof snap?.activeTabId === "string" ? snap.activeTabId : ""
  };
  emitState();
}

function localUrl(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return "";

  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    if (url.username || url.password) return "";
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) return "";
    return url.toString();
  } catch {
    return "";
  }
}

function setBanner(type, message) {
  store.setBanner(type || "", message || "");
  if (message) {
    const fn = type === "error" ? window.toastFrontendError : window.toastFrontendInfo;
    fn?.(message, "Agent Zero", type === "error" ? 8 : 3, `dm-${type || "info"}`);
  }
  emitState();
}

function upsertRemoteInstance(remote = null) {
  if (!remote || typeof remote !== "object") return;
  const id = typeof remote.id === "string" ? remote.id.trim() : "";
  const url = typeof remote.url === "string" ? remote.url.trim() : "";
  if (!id || !url) return;
  const current = Array.isArray(store.remoteInstances) ? store.remoteInstances : [];
  const existing = current.find((item) => item?.id === id) || {};
  store.remoteInstances = [
    ...current.filter((item) => item?.id !== id),
    { ...existing, ...remote, allowUntrustedCertificate: remote.allowUntrustedCertificate === true }
  ];
}

function patchLocalInstance(containerId, patch = {}) {
  const id = typeof containerId === "string" ? containerId.trim() : "";
  if (!id) return;
  store.containers = (Array.isArray(store.containers) ? store.containers : []).map((container) =>
    container?.containerId === id ? { ...container, ...patch } : container
  );
}

function patchRemoteInstance(instanceId, patch = {}) {
  const id = typeof instanceId === "string" ? instanceId.trim() : "";
  if (!id) return;
  store.remoteInstances = (Array.isArray(store.remoteInstances) ? store.remoteInstances : []).map((remote) =>
    remote?.id === id ? { ...remote, ...patch } : remote
  );
}

async function loadMeta() {
  try {
    const v = await window.electronAPI?.getContentVersion?.();
    store.meta.contentVersion = v || "";
  } catch {
    store.meta.contentVersion = "";
  }

  try {
    const v = await window.electronAPI?.getAppVersion?.();
    store.meta.appVersion = v || "";
  } catch {
    store.meta.appVersion = "";
  }
}

let lastRefreshAt = 0;

async function refresh(options = {}) {
  const api = window.dockerManagerAPI;
  const forceRefresh = options?.forceRefresh !== false;
  const recheckRuntime = options?.recheckRuntime === true;
  let refreshedState = null;
  if (!api) {
    store.error = "Agent Zero controls are not available.";
    store.dockerAvailable = false;
    store.stateLoaded = true;
    setBanner("error", store.error);
    return;
  }

  lastRefreshAt = Date.now();
  store.error = "";
  if (!options?.quiet) {
    store.loading = true;
    emitState();
  }

  try {
    const stateRequest = typeof api.refresh === "function"
      ? api.refresh({ forceRefresh, recheckRuntime })
      : typeof api.getState === "function" ? api.getState() : null;
    const [inventory, state] = await Promise.all([
      typeof api.getInventory === "function" ? api.getInventory() : null,
      stateRequest
    ]);
    // The runtime may have stopped since it was found, so look for it again before reporting a failure.
    if (isErrorResponse(state) && !forceRefresh && !recheckRuntime) return await refresh({ ...options, recheckRuntime: true });

    applyOnboarding(inventory);
    applyOnboarding(state);
    if (isErrorResponse(inventory)) {
      store.error = inventory.message;
      store.dockerAvailable = false;
      store.stateLoaded = true;
      setBanner("error", inventory.message);
      store.loading = false;
      emitState();
      return;
    }

    if (isErrorResponse(state)) {
      store.error = state.message;
      setBanner("error", state.message);
    } else {
      refreshedState = state;
      store.uiUrl = state?.uiUrl || "";
      store.versions = Array.isArray(state?.versions) ? state.versions : [];
      store.retainedInstances = Array.isArray(state?.retainedInstances) ? state.retainedInstances : [];
      store.remoteInstances = Array.isArray(state?.remoteInstances) ? state.remoteInstances : [];
      store.topology = state?.topology || null;
      store.backgroundOperations = Array.isArray(state?.backgroundOperations) ? state.backgroundOperations : [];
      store.storage = state?.storage || null;
      store.runtime = state?.runtime || null;
      store.runtimeDiagnostics = state?.runtimeDiagnostics || store.runtimeDiagnostics || null;
      store.portPreferences = state?.portPreferences || null;
      store.storagePreferences = state?.storagePreferences || null;
      store.instanceDefaults = state?.instanceDefaults || null;
      store.hostAccess = state?.hostAccess || null;
      store.a0Tag = state?.a0Tag || null;
      store.restoreInstanceTabs = state?.restoreInstanceTabs ?? null;
      store.cli = state?.cli || { installed: false, installing: false, command: "" };
      store.retentionPolicy = state?.retentionPolicy || null;
      if (!store.error) setBanner("", "");
    }

    store.dockerAvailable = !!inventory?.dockerAvailable;
    store.environment = inventory?.environment || null;
    store.runtime = state?.runtime || inventory?.runtime || null;
    store.runtimeDiagnostics = inventory?.runtimeDiagnostics || state?.runtimeDiagnostics || null;
    store.images = Array.isArray(inventory?.images) ? inventory.images : [];
    if (!Array.isArray(state?.containers) && Array.isArray(inventory?.containers)) store.containers = inventory.containers;
    if (!Array.isArray(state?.remoteInstances) && Array.isArray(inventory?.remoteInstances)) store.remoteInstances = inventory.remoteInstances;
    if (!Array.isArray(state?.backgroundOperations) && Array.isArray(inventory?.backgroundOperations)) store.backgroundOperations = inventory.backgroundOperations;
    if (!state?.hostAccess && inventory?.hostAccess) store.hostAccess = inventory.hostAccess;
    if (!state?.a0Tag && inventory?.a0Tag) store.a0Tag = inventory.a0Tag;
    store.volumes = Array.isArray(inventory?.volumes) ? inventory.volumes : [];
  } catch (e) {
    store.error = e?.message || "Failed to load Docker inventory.";
    store.dockerAvailable = false;
    setBanner("error", store.error);
  } finally {
    store.loading = false;
    store.stateLoaded = true;
    emitState();
    maybeStartPendingFirstInstanceFromState(snapshot());
  }
  return refreshedState;
}

const NAV_REFRESH_TABS = new Set(["versions", "sessions", "advanced", "topology"]);
const INSTANCE_TAB = "sessions";
let navRefreshTimer = 0;
const handledRunCompletionOps = new Set();

function scheduleNavRefresh(tab) {
  if (!NAV_REFRESH_TABS.has(tab)) return;
  window.clearTimeout(navRefreshTimer);
  navRefreshTimer = window.setTimeout(() => {
    navRefreshTimer = 0;
    refresh({ forceRefresh: false });
  }, 0);
}

function navigateToInstancesAfterRun(progress = null) {
  const type = typeof progress?.type === "string" ? progress.type : "";
  const status = typeof progress?.status === "string" ? progress.status : "";
  const opId = typeof progress?.opId === "string" ? progress.opId.trim() : "";
  if (type !== "activate" || status !== "completed" || progress?.uiReady !== true || !opId) return;
  if (handledRunCompletionOps.has(opId)) return;
  handledRunCompletionOps.add(opId);
  window.dispatchEvent(new CustomEvent("dm:navigate", {
    detail: { tab: INSTANCE_TAB, userInitiated: false, source: "run-completed" }
  }));
  scheduleNavRefresh(INSTANCE_TAB);
}

async function openInstanceUi(target = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.openInstanceUi !== "function") {
    if (api && target?.kind === "remote" && typeof api.openRemoteInstance === "function") {
      const res = await api.openRemoteInstance(target.instanceId || "");
      if (isErrorResponse(res)) setBanner("error", res.message);
      return;
    }
    if (api && target?.kind === "local") {
      const fn = target.containerId && typeof api.openContainerUi === "function"
        ? () => api.openContainerUi(target.containerId)
        : typeof api.openUi === "function" ? () => api.openUi() : null;
      if (fn) {
        const res = await fn();
        if (isErrorResponse(res)) setBanner("error", res.message);
      }
    }
    return;
  }
  let openingToastId = "";
  let openingFinished = false;
  const openingToastTimer = window.setTimeout(() => {
    void showToast("info", "Connecting to the Instance UI…", "Agent Zero", 30, "dm-open-ui").then((id) => {
      if (openingFinished) document.getElementById(id)?.remove();
      else openingToastId = id;
    });
  }, 300);
  try {
    const payload = target && typeof target === "object" ? target : {};
    const res = await api.openInstanceUi(payload);
    if (isErrorResponse(res)) setBanner("error", res.message);
  } catch (e) {
    setBanner("error", e?.message || "Unable to open UI");
  } finally {
    openingFinished = true;
    window.clearTimeout(openingToastTimer);
    if (openingToastId) document.getElementById(openingToastId)?.remove();
  }
}

async function openUi(containerId = "") {
  return openInstanceUi({ kind: "local", containerId: containerId || "" });
}

async function selectInstanceTab(id) {
  await window.dockerManagerAPI?.selectInstanceTab?.(id);
}

async function selectInstanceHome() {
  await window.dockerManagerAPI?.selectInstanceHome?.();
}

async function reorderInstanceTabs(ids) {
  await window.dockerManagerAPI?.reorderInstanceTabs?.(ids);
}

async function closeInstanceTab(id) {
  await window.dockerManagerAPI?.closeInstanceTab?.(id);
}

async function reloadInstanceTab(id) {
  await window.dockerManagerAPI?.reloadInstanceTab?.(id);
}

async function navigateInstanceTab(id, action) {
  await window.dockerManagerAPI?.navigateInstanceTab?.(id, action);
}

async function detachInstanceTab(id) {
  return await window.dockerManagerAPI?.detachInstanceTab?.(id);
}

async function openHomepage() {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.openHomepage !== "function") return;
  try {
    const res = await api.openHomepage();
    if (isErrorResponse(res)) setBanner("error", res.message);
  } catch (e) {
    setBanner("error", e?.message || "Unable to open API Dashboard");
  }
}

function resourceLinkLabel(id) {
  if (id === "docs") return "Docs";
  if (id === "apiDashboard") return "API Dashboard";
  if (id === "support") return "Support";
  return "resource";
}

async function openResourceLink(id = "") {
  const linkId = typeof id === "string" ? id.trim() : "";
  const api = window.dockerManagerAPI;
  if (!api || typeof api.openResourceLink !== "function") {
    if (linkId === "apiDashboard") return openHomepage();
    setBanner("error", `Unable to open ${resourceLinkLabel(linkId)}`);
    return;
  }
  try {
    const res = await api.openResourceLink(linkId);
    if (isErrorResponse(res)) setBanner("error", res.message);
  } catch (e) {
    setBanner("error", e?.message || `Unable to open ${resourceLinkLabel(linkId)}`);
  }
}

async function removeVolume(volumeName) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.removeVolume !== "function") return;
  if (!volumeName) return;
  try {
    const res = await api.removeVolume(volumeName);
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return;
    }
    setBanner("info", `Removed volume ${volumeName}`);
    await refresh({ forceRefresh: false });
  } catch (e) {
    setBanner("error", e?.message || "Failed to remove volume");
  }
}

async function setStoragePreferences(preferences = {}, options = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.setStoragePreferences !== "function") return null;
  const payload = preferences && typeof preferences === "object" ? preferences : {};
  const result = await api.setStoragePreferences(payload);
  if (isErrorResponse(result)) {
    setBanner("error", result.message || "Unable to save workspace storage preferences.");
    return null;
  }
  store.storagePreferences = result || store.storagePreferences;
  if (!options?.quiet) setBanner("success", "Workspace storage preferences saved.");
  emitState();
  return result;
}

async function migrateLocalInstanceStorage(containerId, options = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.migrateLocalInstanceStorage !== "function") return null;
  return runDockerOperation(
    "Make workspace persistent",
    () => api.migrateLocalInstanceStorage(containerId, options),
    "Making the workspace persistent."
  );
}

async function pruneVolumes() {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.pruneVolumes !== "function") return;
  try {
    const res = await api.pruneVolumes();
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return;
    }
    setBanner("info", "Unused volumes cleared.");
    await refresh({ forceRefresh: false });
  } catch (e) {
    setBanner("error", e?.message || "Failed to prune volumes");
  }
}

async function openDockerDownload(url = "") {
  const targetUrl = typeof url === "string" && /^https?:\/\//i.test(url)
    ? url
    : "https://www.docker.com/products/docker-desktop/";
  const api = window.dockerManagerAPI;
  if (!url && api && typeof api.installDocker === "function") {
    try {
      const res = await api.installDocker();
      if (isErrorResponse(res)) {
        setBanner("error", res.message);
        return;
      }
      setBanner("info", "Docker installer opened.");
      return;
    } catch (e) {
      setBanner("error", e?.message || "Unable to start Docker installer");
      return;
    }
  }
  window.open(targetUrl, "_blank");
}

async function beginLocalSetup() {
  try {
    const result = await window.dockerManagerAPI?.beginLocalSetup?.();
    if (!result || isErrorResponse(result)) {
      setBanner("error", result?.message || "Unable to save setup choice.");
      return false;
    }
    applyOnboarding(result);
    emitState();
    return true;
  } catch (error) {
    setBanner("error", error?.message || "Unable to save setup choice.");
    return false;
  }
}

async function provisionRuntime() {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.provisionRuntime !== "function") {
    return openDockerDownload();
  }

  return runDockerOperation(
    "Runtime Setup",
    () => api.provisionRuntime(),
    "Runtime Setup requested."
  );
}

async function selectRuntimeEndpoint(id) {
  const api = window.dockerManagerAPI;
  const endpointId = typeof id === "string" ? id.trim() : "";
  if (!endpointId) return true;
  if (!api || typeof api.selectRuntimeEndpoint !== "function") return false;
  try {
    const res = await api.selectRuntimeEndpoint(endpointId);
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    return res;
  } catch (e) {
    setBanner("error", e?.message || "Unable to select runtime");
    return false;
  }
}

async function installOrSync(tag, options = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.installOrSync !== "function") return;
  const payload = options && typeof options === "object" ? options : {};
  return runDockerOperation(
    imageOperationWord(payload.operationType),
    () => api.installOrSync(tag, payload),
    payload.operationType === "update" ? "" : "Install requested."
  );
}

function runAfterPullMatches(progress = null) {
  const pending = pendingRunAfterPull;
  if (!pending) return false;
  const opId = typeof progress?.opId === "string" ? progress.opId.trim() : "";
  const targetTag = typeof progress?.targetTag === "string" ? progress.targetTag.trim() : "";
  return !!opId && pending.opId === opId && (!targetTag || pending.targetTag === targetTag);
}

function clearRunAfterPull(progress = null) {
  if (!progress || runAfterPullMatches(progress)) pendingRunAfterPull = null;
}

async function startRunAfterPull(progress = null) {
  if (!runAfterPullMatches(progress)) return false;
  const pending = pendingRunAfterPull;
  if (Date.now() - Number(pending.createdAtMs || 0) > RUN_AFTER_PULL_TTL_MS) {
    pendingRunAfterPull = null;
    return false;
  }
  pendingRunAfterPull = null;
  await activateTag(pending.targetTag, pending.options || {});
  return true;
}

async function runAfterPull(tag, options = {}, operationType = "update") {
  const targetTag = typeof tag === "string" ? tag.trim() : "";
  if (!targetTag) {
    setBanner("error", "Choose a version before creating an Instance.");
    return false;
  }
  const res = await installOrSync(targetTag, { operationType });
  if (isErrorResponse(res) || !res?.opId) return res;
  pendingRunAfterPull = {
    opId: res.opId,
    targetTag,
    options: options && typeof options === "object" ? { ...options } : {},
    createdAtMs: Date.now()
  };
  return res;
}

function backgroundOperation(opId = "") {
  const id = cleanDialogText(opId);
  if (!id) return false;
  backgroundedProgressOps.add(id);
  emitState();
  return true;
}

async function removeInstalledImage(tag) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.removeInstalledImage !== "function") return false;
  try {
    const res = await api.removeInstalledImage(tag || "");
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    setBanner("success", "Install removed.");
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to remove install");
    return false;
  }
}

const FIRST_INSTANCE_RUN_KEY = "a0Launcher.pendingFirstInstanceRun.v1";
const FIRST_INSTANCE_RUN_TTL_MS = 24 * 60 * 60 * 1000;
const RUN_AFTER_PULL_TTL_MS = 24 * 60 * 60 * 1000;

const handledFirstInstanceRunOps = new Set();
let pendingRunAfterPull = null;

function normalizeWorkspaceStorageMode(value) {
  const mode = typeof value === "string" ? value.trim() : "";
  return mode === "host_directory" || mode === "named_volume" || mode === "ephemeral" ? mode : "";
}

function storageAvailable() {
  try {
    return typeof window.localStorage?.getItem === "function";
  } catch {
    return false;
  }
}

function normalizePendingFirstInstanceRun(value) {
  const input = value && typeof value === "object" ? value : {};
  const opId = typeof input.opId === "string" ? input.opId.trim() : "";
  const targetTag = typeof input.targetTag === "string" ? input.targetTag.trim() : "";
  if (!opId || !targetTag) return null;

  const now = Date.now();
  const createdAtMs = Number(input.createdAtMs);
  const createdAt = Number.isFinite(createdAtMs) && createdAtMs > 0 ? createdAtMs : now;
  if (now - createdAt > FIRST_INSTANCE_RUN_TTL_MS) return null;

  const pending = {
    opId,
    targetTag,
    instanceName: typeof input.instanceName === "string" ? input.instanceName.trim() : "",
    storageMode: normalizeWorkspaceStorageMode(input.storageMode),
    readyToRun: input.readyToRun === true,
    createdAtMs: createdAt
  };
  return pending;
}

function loadPendingFirstInstanceRun() {
  if (!storageAvailable()) return null;
  try {
    const pending = normalizePendingFirstInstanceRun(JSON.parse(window.localStorage.getItem(FIRST_INSTANCE_RUN_KEY) || "null"));
    if (!pending) window.localStorage.removeItem(FIRST_INSTANCE_RUN_KEY);
    return pending;
  } catch {
    try {
      window.localStorage.removeItem(FIRST_INSTANCE_RUN_KEY);
    } catch {
      // ignore
    }
    return null;
  }
}

function savePendingFirstInstanceRun(pending) {
  if (!storageAvailable()) return;
  try {
    if (!pending) {
      window.localStorage.removeItem(FIRST_INSTANCE_RUN_KEY);
      return;
    }
    const stored = {
      opId: pending.opId,
      targetTag: pending.targetTag,
      instanceName: pending.instanceName || "",
      storageMode: pending.storageMode || "",
      readyToRun: pending.readyToRun === true,
      createdAtMs: pending.createdAtMs || Date.now()
    };
    window.localStorage.setItem(FIRST_INSTANCE_RUN_KEY, JSON.stringify(stored));
  } catch {
    // Best-effort only; the in-memory copy still covers the current renderer.
  }
}

let pendingFirstInstanceRun = loadPendingFirstInstanceRun();

function hasLocalInstance(state = {}) {
  return Array.isArray(state?.containers) && state.containers.some((container) =>
    (typeof container?.containerId === "string" && container.containerId.trim()) ||
    (typeof container?.containerName === "string" && container.containerName.trim())
  );
}

function stateHasInstalledTag(state = {}, targetTag = "") {
  const tag = typeof targetTag === "string" ? targetTag.trim() : "";
  if (!tag) return false;

  const versions = Array.isArray(state?.versions) ? state.versions : [];
  return versions.some((version) => {
    if (version?.id !== tag) return false;
    if (version?.isActive === true) return true;
    return ["installed", "update_available"].includes(version?.availability);
  });
}

async function setInstanceDefaults(instanceDefaults, options = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.setInstanceDefaults !== "function") return false;
  try {
    const defaults = normalizeInstanceDefaults(instanceDefaults);
    const envResult = buildInstanceEnvText(defaults);
    if (!envResult.ok) {
      setBanner("error", envResult.message);
      return false;
    }
    const res = await api.setInstanceDefaults(defaults);
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    store.instanceDefaults = normalizeInstanceDefaults(res);
    if (!options?.quiet) setBanner("info", "Instance defaults saved.");
    emitState();
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Failed to save Instance defaults");
    return false;
  }
}

async function setHostAccessSettings(settings = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.setHostAccessSettings !== "function") return false;
  try {
    const res = await api.setHostAccessSettings(settings);
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    store.hostAccess = res;
    emitState();
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to save Host access defaults");
    return false;
  }
}

async function saveSettings(settings = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.saveSettings !== "function") return null;
  try {
    const result = await api.saveSettings(settings);
    if (isErrorResponse(result)) {
      setBanner("error", result.message);
      return null;
    }
    store.portPreferences = result?.portPreferences || store.portPreferences;
    store.storagePreferences = result?.storagePreferences || store.storagePreferences;
    store.instanceDefaults = normalizeInstanceDefaults(result?.instanceDefaults || store.instanceDefaults);
    store.hostAccess = result?.hostAccess || store.hostAccess;
    store.a0Tag = result?.a0Tag || store.a0Tag;
    if (typeof result?.restoreInstanceTabs === "boolean") store.restoreInstanceTabs = result.restoreInstanceTabs;
    emitState();
    return {
      portPreferences: result?.saved?.portPreferences === true,
      storagePreferences: result?.saved?.storagePreferences === true,
      instanceDefaults: result?.saved?.instanceDefaults === true,
      hostAccess: result?.saved?.hostAccess === true,
      a0Tag: result?.saved?.a0Tag === true,
      restoreInstanceTabs: result?.saved?.restoreInstanceTabs === true
    };
  } catch (error) {
    setBanner("error", error?.message || "Unable to save Settings");
    return null;
  }
}

async function setInstanceHostAccess(target = {}, config = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.setInstanceHostAccess !== "function") return false;
  const kind = target?.kind === "remote" ? "remote" : "local";
  const id = kind === "remote" ? target?.instanceId || target?.id : target?.containerId || target?.id;
  try {
    const res = await api.setInstanceHostAccess({ tabId: target?.id || target?.tabId || "", kind, id }, config);
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    const key = typeof res?.key === "string" && res.key ? res.key : id ? `${kind}:${id}` : "";
    const saved = res && typeof res === "object" ? { ...res } : { ...config };
    delete saved.key;
    if (key) {
      store.hostAccess = store.hostAccess && typeof store.hostAccess === "object"
        ? store.hostAccess
        : { version: 1, defaults: {}, instances: {} };
      store.hostAccess.instances = {
        ...(store.hostAccess.instances || {}),
        [key]: saved
      };
      store.instanceTabs.tabs = (store.instanceTabs.tabs || []).map((tab) => {
        const tabId = tab?.kind === "remote" ? tab?.instanceId : tab?.containerId;
        return `${tab?.kind === "remote" ? "remote" : "local"}:${tabId || ""}` === key
          ? { ...tab, hostAccess: { ...(tab.hostAccess || {}), config: saved } }
          : tab;
      });
      emitState();
    }
    setBanner("info", "Host access settings saved.");
    return res || true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to save Host access settings");
    return false;
  }
}

async function getA0TagProfiles(instanceKey) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.getA0TagProfiles !== "function") return null;
  try {
    const result = await api.getA0TagProfiles(instanceKey);
    if (isErrorResponse(result)) {
      setBanner("error", result.message);
      return null;
    }
    store.a0Tag = {
      ...(store.a0Tag || {}),
      profiles: Array.isArray(result?.profiles) ? result.profiles : []
    };
    emitState();
    return result;
  } catch (error) {
    setBanner("error", error?.message || "Unable to load Agent profiles");
    return null;
  }
}

async function chooseHostAccessFolder(defaultPath = "") {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.chooseHostAccessFolder !== "function") return false;
  try {
    const res = await api.chooseHostAccessFolder(defaultPath);
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    return res;
  } catch (e) {
    setBanner("error", e?.message || "Unable to choose a Host access folder");
    return false;
  }
}

async function retryHostGateway(tabId) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.retryHostGateway !== "function") return false;
  try {
    const res = await api.retryHostGateway(tabId);
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to retry Host access");
    return false;
  }
}

async function hostGatewayCommand(tabId, action, options = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.hostGatewayCommand !== "function") return false;
  try {
    const res = await api.hostGatewayCommand(tabId, action, options);
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    return res || true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to update Host access");
    return false;
  }
}

async function confirmFirstInstanceSetup(payload = {}) {
  const input = payload && typeof payload === "object" ? payload : {};
  const defaults = normalizeInstanceDefaults(input.instanceDefaults || input.defaults);
  const envResult = buildInstanceEnvText(defaults);
  if (!envResult.ok) {
    setBanner("error", envResult.message);
    return false;
  }

  const ok = await setInstanceDefaults(defaults, { quiet: true });
  if (!ok) return false;

  const opId = typeof input.opId === "string" ? input.opId.trim() : "";
  const targetTag = typeof input.targetTag === "string" ? input.targetTag.trim() : "";
  if (input.runFirstInstance === true && opId && targetTag) {
    pendingFirstInstanceRun = {
      opId,
      targetTag,
      instanceName: typeof input.instanceName === "string" ? input.instanceName.trim() : "",
      storageMode: normalizeWorkspaceStorageMode(input.storageMode),
      instanceDefaults: defaults,
      readyToRun: false,
      createdAtMs: Date.now()
    };
    savePendingFirstInstanceRun(pendingFirstInstanceRun);
    setBanner("info", "Defaults saved. Your first Instance will start when the download finishes.");
  } else {
    if (pendingFirstInstanceRun?.opId === opId) {
      pendingFirstInstanceRun = null;
      savePendingFirstInstanceRun(null);
    }
    setBanner("info", "Instance defaults saved.");
  }
  return true;
}

function skipFirstInstanceSetup(payload = {}) {
  const opId = typeof payload?.opId === "string" ? payload.opId.trim() : "";
  if (opId && pendingFirstInstanceRun?.opId === opId) {
    pendingFirstInstanceRun = null;
    savePendingFirstInstanceRun(null);
  }
  return true;
}

async function startPendingFirstInstance(progress = null, startOptions = {}) {
  const opId = typeof progress?.opId === "string" ? progress.opId.trim() : "";
  const pending = pendingFirstInstanceRun;
  if (!pending) return;
  if (pending.readyToRun !== true) return;
  if (opId && pending.opId !== opId) return;
  if (!opId && startOptions?.allowInstalledState !== true) return;

  const runKey = opId || `installed:${pending.opId}:${pending.targetTag}`;
  if (handledFirstInstanceRunOps.has(runKey)) return;
  handledFirstInstanceRunOps.add(runKey);
  pendingFirstInstanceRun = null;
  savePendingFirstInstanceRun(null);

  const targetTag = pending.targetTag || (typeof progress?.targetTag === "string" ? progress.targetTag.trim() : "");
  if (!targetTag) {
    handledFirstInstanceRunOps.delete(runKey);
    return;
  }

  const defaults = normalizeInstanceDefaults(pending.instanceDefaults || store.instanceDefaults);
  const envResult = buildInstanceEnvText(defaults);
  if (!envResult.ok) {
    setBanner("error", envResult.message);
    handledFirstInstanceRunOps.delete(runKey);
    return;
  }

  const state = snapshot();
  const options = {
    instanceName: pending.instanceName || defaultInstanceName(targetTag, state),
    portMappings: "0:80",
    envText: envResult.value || "",
    dataLossAck: "proceed_without_backup"
  };
  if (pending.storageMode) options.storageMode = pending.storageMode;

  const res = await activateTag(targetTag, options);
  if (isErrorResponse(res)) {
    pendingFirstInstanceRun = pending;
    savePendingFirstInstanceRun(pending);
    handledFirstInstanceRunOps.delete(runKey);
  }
}

function clearPendingFirstInstanceRun(progress = null) {
  const opId = typeof progress?.opId === "string" ? progress.opId.trim() : "";
  if (opId && pendingFirstInstanceRun?.opId === opId) {
    pendingFirstInstanceRun = null;
    savePendingFirstInstanceRun(null);
  }
}

function finishFirstInstanceSetup(payload = {}) {
  const opId = typeof payload?.opId === "string" ? payload.opId.trim() : "";
  if (opId && pendingFirstInstanceRun?.opId === opId) {
    pendingFirstInstanceRun = {
      ...pendingFirstInstanceRun,
      readyToRun: true
    };
    savePendingFirstInstanceRun(pendingFirstInstanceRun);
    maybeStartPendingFirstInstanceFromState(snapshot());
  }
  return true;
}

function maybeStartPendingFirstInstanceFromState(state = {}) {
  const pending = pendingFirstInstanceRun;
  if (!pending?.targetTag) return;
  if (hasLocalInstance(state)) {
    pendingFirstInstanceRun = null;
    savePendingFirstInstanceRun(null);
    return;
  }

  const progress = state?.progress || null;
  if (progress?.status === "running") return;
  if (!stateHasInstalledTag(state, pending.targetTag)) return;

  startPendingFirstInstance(null, { allowInstalledState: true }).catch((e) => {
    setBanner("error", e?.message || "Unable to start the first Instance");
  });
}

let postOperationRefreshTimer = 0;
let postOperationRefreshTimers = [];

function clearPostOperationRefreshTimers() {
  window.clearTimeout(postOperationRefreshTimer);
  postOperationRefreshTimer = 0;
  for (const timer of postOperationRefreshTimers) {
    window.clearTimeout(timer);
  }
  postOperationRefreshTimers = [];
}

function schedulePostOperationRefresh(progress = null) {
  clearPostOperationRefreshTimers();
  const isCompletedInstall = progress?.type === "install" && progress?.status === "completed";
  const delays = isCompletedInstall ? [350, 1500, 3500] : [350];
  postOperationRefreshTimers = delays.map((delay, index) => window.setTimeout(() => {
    if (index === 0) postOperationRefreshTimer = 0;
    refresh({ forceRefresh: false });
  }, delay));
  postOperationRefreshTimer = postOperationRefreshTimers[0] || 0;
}

async function runDockerOperation(label, action, successMessage) {
  try {
    const res = await action();
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return res;
    }
    if (res?.background === true) {
      const queuedMessage = `${label} queued.`;
      setBanner("info", res?.queued ? queuedMessage : successMessage);
      return res;
    }
    if (successMessage) setBanner("info", successMessage);
    if (res?.opId) return res;
    await refresh({ forceRefresh: false });
    return res;
  } catch (e) {
    const message = e?.message || `${label} failed`;
    setBanner("error", message);
    return { message };
  }
}

async function startActive() {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.startActive !== "function") return;
  return runDockerOperation("Start", () => api.startActive(), "Instance start requested.");
}

async function stopActive() {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.stopActive !== "function") return;
  return runDockerOperation("Stop", () => api.stopActive(), "Instance stop requested.");
}

async function stopLocalInstance(containerId) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.stopLocalInstance !== "function") return stopActive();
  return runDockerOperation(
    "Stop",
    () => api.stopLocalInstance(containerId || ""),
    "Instance stop requested."
  );
}

async function startLocalInstance(containerId) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.startLocalInstance !== "function") return startActive();
  return runDockerOperation(
    "Start",
    () => api.startLocalInstance(containerId || ""),
    "Instance start requested."
  );
}

async function restartLocalInstance(containerId) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.restartLocalInstance !== "function") return;
  return runDockerOperation(
    "Restart",
    () => api.restartLocalInstance(containerId || ""),
    "Instance restart requested."
  );
}

async function cloneLocalInstance(containerId, options = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.cloneLocalInstance !== "function") return false;
  const payload = options && typeof options === "object" ? options : {};
  const res = await runDockerOperation(
    "Clone",
    () => api.cloneLocalInstance(containerId || "", payload),
    "Clone requested."
  );
  return !isErrorResponse(res);
}

async function backupLocalInstance(containerId) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.backupLocalInstance !== "function") return false;
  try {
    const res = await api.backupLocalInstance(containerId || "");
    if (res?.canceled) return false;
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    setBanner("info", "Backup requested.");
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to start backup");
    return false;
  }
}

async function restoreLocalInstance(containerId) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.restoreLocalInstance !== "function") return false;
  try {
    const res = await api.restoreLocalInstance(containerId || "");
    if (res?.canceled) return false;
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    setBanner("info", "Restore requested.");
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to start restore");
    return false;
  }
}

async function deleteLocalInstance(containerId, options = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.deleteLocalInstance !== "function") return false;
  const opts = options && typeof options === "object" ? options : {};
  const res = await runDockerOperation(
    "Delete",
    () => api.deleteLocalInstance(containerId || "", { removeStorage: opts.removeStorage === true }),
    "Instance delete requested."
  );
  return !isErrorResponse(res);
}

async function renameLocalInstance(containerId, name) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.renameLocalInstance !== "function") return false;
  try {
    const res = await api.renameLocalInstance(containerId || "", name || "");
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    patchLocalInstance(res?.containerId || containerId, { instanceName: res?.instanceName || name || "" });
    setBanner("info", "Instance renamed.");
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to rename instance");
    return false;
  }
}

async function setLocalInstanceAppearance(containerId, appearance = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.setLocalInstanceAppearance !== "function") return false;
  try {
    const res = await api.setLocalInstanceAppearance(containerId || "", appearance);
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    patchLocalInstance(res?.containerId || containerId, {
      instanceColor: res?.color || "",
      instanceIcon: res?.icon || ""
    });
    setBanner("info", "Instance appearance saved.");
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to save Instance appearance");
    return false;
  }
}

async function setLocalInstanceCredentials(containerId, credentials = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.setLocalInstanceCredentials !== "function") return false;
  const payload = credentials && typeof credentials === "object" ? credentials : {};
  try {
    const res = await api.setLocalInstanceCredentials(containerId || "", {
      username: payload.username || "",
      password: payload.password || ""
    });
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    patchLocalInstance(res?.containerId || containerId, { launcherCredentials: res });
    setBanner("info", "Instance credentials saved.");
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to save instance credentials");
    return false;
  }
}

async function clearLocalInstanceCredentials(containerId) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.clearLocalInstanceCredentials !== "function") return false;
  try {
    const res = await api.clearLocalInstanceCredentials(containerId || "");
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    patchLocalInstance(res?.containerId || containerId, { launcherCredentials: null });
    setBanner("info", "Instance credentials cleared.");
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to clear instance credentials");
    return false;
  }
}

async function setRemoteInstanceCredentials(id, credentials = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.setRemoteInstanceCredentials !== "function") return false;
  const payload = credentials && typeof credentials === "object" ? credentials : {};
  try {
    const res = await api.setRemoteInstanceCredentials(id || "", {
      username: payload.username || "",
      password: payload.password || ""
    });
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    patchRemoteInstance(res?.instanceId || id, { launcherCredentials: res });
    setBanner("info", "Instance credentials saved.");
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to save instance credentials");
    return false;
  }
}

async function clearRemoteInstanceCredentials(id) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.clearRemoteInstanceCredentials !== "function") return false;
  try {
    const res = await api.clearRemoteInstanceCredentials(id || "");
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    patchRemoteInstance(res?.instanceId || id, { launcherCredentials: null });
    setBanner("info", "Instance credentials cleared.");
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to clear instance credentials");
    return false;
  }
}

async function getLocalInstanceLogs(containerId, options = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.getLocalInstanceLogs !== "function") return null;
  try {
    const res = await api.getLocalInstanceLogs(containerId || "", options && typeof options === "object" ? options : {});
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return null;
    }
    return res && typeof res === "object" ? res : null;
  } catch (e) {
    setBanner("error", e?.message || "Unable to load logs");
    return null;
  }
}

async function openLocalInstanceStorageFolder(containerId) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.openLocalInstanceStorageFolder !== "function") return false;
  try {
    const res = await api.openLocalInstanceStorageFolder(containerId || "");
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    setBanner("info", "Storage folder opened.");
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to open storage folder");
    return false;
  }
}

async function activateTag(tag, options = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.activateTag !== "function") return;
  const payload = options && typeof options === "object" ? options : {};
  const dataLossAck = payload.dataLossAck || "proceed_without_backup";
  return runDockerOperation(
    "Run",
    () => api.activateTag(tag, dataLossAck, payload),
    "Instance run requested."
  );
}

async function runCustomImage(options = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.runCustomImage !== "function") return false;
  const payload = options && typeof options === "object" ? options : {};
  const res = await runDockerOperation(
    "Run custom image",
    () => api.runCustomImage(payload),
    "Developer image run requested."
  );
  return !isErrorResponse(res);
}

async function openDeveloperProject(mode = "folder") {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.openDeveloperProject !== "function") return null;
  try {
    const result = await api.openDeveloperProject(mode);
    if (isErrorResponse(result)) {
      setBanner("error", result.message);
      return null;
    }
    return result || null;
  } catch (error) {
    setBanner("error", error?.message || "Unable to open Docker project");
    return null;
  }
}

async function saveDeveloperProjectFile(options = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.saveDeveloperProjectFile !== "function") return null;
  try {
    const result = await api.saveDeveloperProjectFile(options);
    if (isErrorResponse(result)) {
      setBanner("error", result.message);
      return null;
    }
    return result || null;
  } catch (error) {
    setBanner("error", error?.message || "Unable to save Docker project file");
    return null;
  }
}

async function exportDeveloperFile(options = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.exportDeveloperFile !== "function") return null;
  try {
    const result = await api.exportDeveloperFile(options);
    if (isErrorResponse(result)) {
      setBanner("error", result.message);
      return null;
    }
    return result || null;
  } catch (error) {
    setBanner("error", error?.message || "Unable to export Docker project file");
    return null;
  }
}

async function inspectDeveloperProject(options = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.inspectDeveloperProject !== "function") return null;
  try {
    const result = await api.inspectDeveloperProject(options);
    if (isErrorResponse(result)) {
      setBanner("error", result.message);
      return null;
    }
    return result || null;
  } catch (error) {
    setBanner("error", error?.message || "Docker project check failed");
    return null;
  }
}

async function runDeveloperProject(options = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.runDeveloperProject !== "function") return null;
  const action = typeof options?.action === "string" ? options.action : "";
  const label = action === "build" ? "Build" : action === "up" ? "Start" : action === "stop" ? "Stop" : "Take down";
  return runDockerOperation(
    `${label} Docker project`,
    () => api.runDeveloperProject(options),
    `${label} requested.`
  );
}

async function openCliTerminal(target = "") {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.openCliTerminal !== "function") return;
  const request = target && typeof target === "object" ? target : { host: target };
  const kind = typeof request.kind === "string" ? request.kind.trim() : "";
  let payload = null;
  if (kind === "remote") {
    const instanceId = typeof request.instanceId === "string" ? request.instanceId.trim() : "";
    if (!instanceId) {
      setBanner("error", "Open the A0 CLI from a saved remote Instance.");
      return false;
    }
    payload = { kind: "remote", instanceId };
  } else {
    const host = localUrl(request.host || "");
    if (!host) {
      setBanner("error", "Open the A0 CLI from a running local instance.");
      return false;
    }
    payload = {
      host,
      containerId: typeof request.containerId === "string" ? request.containerId : ""
    };
  }
  try {
    const res = await api.openCliTerminal(payload);
    if (res?.canceled) return false;
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    setBanner("info", "A0 CLI terminal opened.");
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to open A0 CLI terminal");
    return false;
  }
}

async function installCli() {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.installCli !== "function") return false;
  try {
    setBanner("info", "Installing or updating A0 CLI…");
    const res = await api.installCli();
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    setBanner("info", "A0 CLI is ready.");
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to install or update A0 CLI");
    return false;
  }
}

async function openDockerLoginTerminal() {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.openDockerLoginTerminal !== "function") return false;
  try {
    const res = await api.openDockerLoginTerminal();
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    const target = typeof res?.command === "string" && res.command ? ` in ${res.command}` : "";
    setBanner("info", `Docker login opened${target}. Finish sign-in, then click Retry.`);
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to open a Docker login terminal");
    return false;
  }
}

async function retryInstall(tag = "") {
  const targetTag = typeof tag === "string" ? tag.trim() : "";
  if (!targetTag) {
    setBanner("error", "Choose a version to install.");
    return false;
  }
  await installOrSync(targetTag);
  return true;
}

async function cancelOperation(opId = "") {
  const api = window.dockerManagerAPI;
  const id = typeof opId === "string" ? opId.trim() : "";
  if (!api || typeof api.cancel !== "function" || !id) return false;
  try {
    const res = await api.cancel(id);
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    if (!res?.canceled) {
      setBanner("warning", "This operation cannot be canceled right now.");
      return false;
    }
    setBanner("info", "Cancel requested.");
    return !!res?.canceled;
  } catch (e) {
    setBanner("error", e?.message || "Unable to cancel the current operation");
    return false;
  }
}

async function addRemoteInstance(remote = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.addRemoteInstance !== "function") return false;
  try {
    const res = await api.addRemoteInstance(remote);
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    upsertRemoteInstance(res);
    setBanner("info", "Remote Instance added.");
    return res || true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to add remote Instance");
    return false;
  }
}

async function deleteRemoteInstance(id) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.deleteRemoteInstance !== "function") return false;
  try {
    const res = await api.deleteRemoteInstance(id);
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    store.remoteInstances = (Array.isArray(store.remoteInstances) ? store.remoteInstances : [])
      .filter((remote) => remote?.id !== id);
    setBanner("info", "Remote instance removed.");
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to remove remote instance");
    return false;
  }
}

async function renameRemoteInstance(id, name) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.renameRemoteInstance !== "function") return false;
  try {
    const res = await api.renameRemoteInstance(id || "", name || "");
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    upsertRemoteInstance(res);
    setBanner("info", "Remote instance renamed.");
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to rename remote instance");
    return false;
  }
}

async function updateRemoteInstance(id, patch = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.updateRemoteInstance !== "function") return false;
  try {
    const res = await api.updateRemoteInstance(id || "", patch);
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    upsertRemoteInstance(res);
    setBanner("info", "Remote Instance saved.");
    return res || true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to save remote Instance");
    return false;
  }
}

async function certificateTrustRestartRequired(url) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.certificateTrustRestartRequired !== "function") return false;
  try {
    return (await api.certificateTrustRestartRequired(url || "")) === true;
  } catch {
    return false;
  }
}

async function restartLauncher() {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.restartLauncher !== "function") return false;
  try {
    await api.restartLauncher();
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to restart the Launcher");
    return false;
  }
}

async function setRemoteInstanceAppearance(id, appearance = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.setRemoteInstanceAppearance !== "function") return false;
  try {
    const res = await api.setRemoteInstanceAppearance(id || "", appearance);
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return false;
    }
    upsertRemoteInstance(res);
    setBanner("info", "Instance appearance saved.");
    return true;
  } catch (e) {
    setBanner("error", e?.message || "Unable to save Instance appearance");
    return false;
  }
}

async function openRemoteInstance(id) {
  return openInstanceUi({ kind: "remote", instanceId: id || "" });
}

function applyTopologyResult(result, successMessage = "") {
  if (isErrorResponse(result)) {
    setBanner("error", result.message);
    return false;
  }
  if (result && typeof result === "object") store.topology = result;
  if (successMessage) setBanner("info", successMessage);
  emitState();
  return true;
}

async function saveTopologyLayout(layout = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.saveTopologyLayout !== "function") return false;
  try {
    const res = await api.saveTopologyLayout(layout && typeof layout === "object" ? layout : {});
    return applyTopologyResult(res);
  } catch (e) {
    setBanner("error", e?.message || "Unable to save topology layout");
    return false;
  }
}

async function createTopologyEdge(edge = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.createTopologyEdge !== "function") return false;
  try {
    const res = await api.createTopologyEdge(edge && typeof edge === "object" ? edge : {});
    return applyTopologyResult(res, "Topology link created.");
  } catch (e) {
    setBanner("error", e?.message || "Unable to create topology link");
    return false;
  }
}

async function deleteTopologyEdge(edgeId = "") {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.deleteTopologyEdge !== "function") return false;
  try {
    const res = await api.deleteTopologyEdge(edgeId || "");
    return applyTopologyResult(res, "Topology link removed.");
  } catch (e) {
    setBanner("error", e?.message || "Unable to remove topology link");
    return false;
  }
}

async function connectTopologyEdge(edgeId = "") {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.connectTopologyEdge !== "function") return false;
  try {
    const res = await api.connectTopologyEdge(edgeId || "");
    return applyTopologyResult(res, "Local Instances connected.");
  } catch (e) {
    setBanner("error", e?.message || "Unable to connect Instances");
    return false;
  }
}

async function probeTopologyEdge(edgeId = "") {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.probeTopologyEdge !== "function") return null;
  try {
    const res = await api.probeTopologyEdge(edgeId || "");
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return null;
    }
    return res && typeof res === "object" ? res : null;
  } catch (e) {
    setBanner("error", e?.message || "Unable to test A2A link");
    return null;
  }
}

async function prepareTopologyA2aEdge(edgeId = "") {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.prepareTopologyA2aEdge !== "function") return null;
  try {
    const res = await api.prepareTopologyA2aEdge(edgeId || "");
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return null;
    }
    return res && typeof res === "object" ? res : null;
  } catch (e) {
    setBanner("error", e?.message || "Unable to prepare A2A link");
    return null;
  }
}

async function sendTopologyMessage(payload = {}) {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.sendTopologyMessage !== "function") return null;
  try {
    const res = await api.sendTopologyMessage(payload && typeof payload === "object" ? payload : {});
    if (isErrorResponse(res)) {
      setBanner("error", res.message);
      return null;
    }
    return res && typeof res === "object" ? res : null;
  } catch (e) {
    setBanner("error", e?.message || "Unable to send topology message");
    return null;
  }
}

async function disconnectTopologyEdge(edgeId = "") {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.disconnectTopologyEdge !== "function") return false;
  try {
    const res = await api.disconnectTopologyEdge(edgeId || "");
    return applyTopologyResult(res, "Local link disconnected.");
  } catch (e) {
    setBanner("error", e?.message || "Unable to disconnect Instances");
    return false;
  }
}

async function setTopologyNodeRole(nodeId = "", role = "peer") {
  const api = window.dockerManagerAPI;
  if (!api || typeof api.setTopologyNodeRole !== "function") return false;
  try {
    const res = await api.setTopologyNodeRole(nodeId || "", role || "peer");
    return applyTopologyResult(res, "Topology role saved.");
  } catch (e) {
    setBanner("error", e?.message || "Unable to save topology role");
    return false;
  }
}

let instanceTabBoundsTimer = 0;

function readInstanceTabViewportBounds() {
  if (document.getElementById("hostAccessDialog") || document.getElementById("instanceAppearanceDialog")) return null;
  const el = document.getElementById("dmInstanceTabViewport");
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  return {
    x: rect.left,
    y: rect.top,
    width: rect.width,
    height: rect.height
  };
}

function hideInstanceTabView() {
  window.clearTimeout(instanceTabBoundsTimer);
  void window.dockerManagerAPI?.setInstanceTabBounds?.(null);
}

function syncInstanceTabBounds() {
  window.clearTimeout(instanceTabBoundsTimer);
  instanceTabBoundsTimer = window.setTimeout(() => {
    const bounds = readInstanceTabViewportBounds();
    if (bounds) window.dockerManagerAPI?.setInstanceTabBounds?.(bounds);
  }, 40);
}

function initInstanceTabBoundsObserver() {
  window.addEventListener("resize", syncInstanceTabBounds);
  const el = document.getElementById("dmInstanceTabViewport");
  if (!el) return;
  syncInstanceTabBounds();
  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(syncInstanceTabBounds);
    observer.observe(el);
  }
}

window.dockerManagerActions = {
  refresh,
  openUi,
  openHomepage,
  openResourceLink,
  removeVolume,
  pruneVolumes,
  openDockerDownload,
  provisionRuntime,
  beginLocalSetup,
  openRuntimeSetup: () => openRuntimeSetup(snapshot(), window.dockerManagerActions),
  selectRuntimeEndpoint,
  installOrSync,
  runAfterPull,
  backgroundOperation,
  removeInstalledImage,
  startActive,
  startLocalInstance,
  restartLocalInstance,
  cloneLocalInstance,
  backupLocalInstance,
  restoreLocalInstance,
  migrateLocalInstanceStorage,
  renameLocalInstance,
  setLocalInstanceAppearance,
  chooseInstanceIcon: () => window.dockerManagerAPI?.chooseInstanceIcon?.(),
  setLocalInstanceCredentials,
  clearLocalInstanceCredentials,
  setRemoteInstanceCredentials,
  clearRemoteInstanceCredentials,
  stopActive,
  stopLocalInstance,
  deleteLocalInstance,
  getLocalInstanceLogs,
  openLocalInstanceStorageFolder,
  activateTag,
  runCustomImage,
  openDeveloperProject,
  saveDeveloperProjectFile,
  exportDeveloperFile,
  inspectDeveloperProject,
  runDeveloperProject,
  setStoragePreferences,
  openCliTerminal,
  installCli,
  openDockerLoginTerminal,
  retryInstall,
  cancelOperation,
  confirmFirstInstanceSetup,
  skipFirstInstanceSetup,
  finishFirstInstanceSetup,
  addRemoteInstance,
  deleteRemoteInstance,
  renameRemoteInstance,
  updateRemoteInstance,
  certificateTrustRestartRequired,
  restartLauncher,
  setRemoteInstanceAppearance,
  openRemoteInstance,
  saveTopologyLayout,
  createTopologyEdge,
  deleteTopologyEdge,
  connectTopologyEdge,
  probeTopologyEdge,
  prepareTopologyA2aEdge,
  sendTopologyMessage,
  disconnectTopologyEdge,
  setTopologyNodeRole,
  openInstanceUi,
  selectInstanceHome,
  selectInstanceTab,
  reorderInstanceTabs,
  closeInstanceTab,
  reloadInstanceTab,
  ...(typeof window.dockerManagerAPI?.navigateInstanceTab === "function" ? { navigateInstanceTab } : {}),
  detachInstanceTab,
  hideInstanceTabView,
  syncInstanceTabBounds,
  setInstanceDefaults,
  setHostAccessSettings,
  ...(typeof window.dockerManagerAPI?.saveSettings === "function" ? { saveSettings } : {}),
  setInstanceHostAccess,
  chooseHostAccessFolder,
  retryHostGateway,
  hostGatewayCommand,
  getA0TagProfiles,
  async setPortPreferences(prefs, options = {}) {
    const api = window.dockerManagerAPI;
    if (!api || typeof api.setPortPreferences !== "function") return false;
    try {
      const res = await api.setPortPreferences(prefs);
      if (isErrorResponse(res)) { setBanner("error", res.message); return false; }
      store.portPreferences = res;
      if (!options?.quiet) setBanner("info", "Port preferences saved.");
      else emitState();
      return true;
    } catch (e) {
      setBanner("error", e?.message || "Failed to save port preferences");
      return false;
    }
  },
  async setRetentionPolicy(keepCount) {
    const api = window.dockerManagerAPI;
    if (!api || typeof api.setRetentionPolicy !== "function") return false;
    try {
      const res = await api.setRetentionPolicy(keepCount);
      if (isErrorResponse(res)) { setBanner("error", res.message); return false; }
      store.retentionPolicy = res;
      setBanner("info", "Retention policy saved.");
      return true;
    } catch (e) {
      setBanner("error", e?.message || "Failed to save retention policy");
      return false;
    }
  }
};

function initSubscriptions() {
  const api = window.dockerManagerAPI;
  if (!api) return;

  if (typeof api.onStateChange === "function") {
    api.onStateChange((state) => {
      if (!isErrorResponse(state)) {
        applyOnboarding(state);
        store.stateLoaded = true;
        store.uiUrl = state?.uiUrl || "";
        store.versions = Array.isArray(state?.versions) ? state.versions : [];
        if (Array.isArray(state?.containers)) store.containers = state.containers;
        store.retainedInstances = Array.isArray(state?.retainedInstances) ? state.retainedInstances : [];
        store.remoteInstances = Array.isArray(state?.remoteInstances) ? state.remoteInstances : [];
        store.topology = state?.topology || null;
        store.backgroundOperations = Array.isArray(state?.backgroundOperations) ? state.backgroundOperations : [];
        store.storage = state?.storage || null;
        store.runtime = state?.runtime || null;
        store.runtimeDiagnostics = state?.runtimeDiagnostics || store.runtimeDiagnostics || null;
        store.portPreferences = state?.portPreferences || null;
        store.instanceDefaults = state?.instanceDefaults || null;
        store.hostAccess = state?.hostAccess || null;
        store.a0Tag = state?.a0Tag || null;
        store.restoreInstanceTabs = state?.restoreInstanceTabs ?? null;
        store.cli = state?.cli || { installed: false, installing: false, command: "" };
        store.retentionPolicy = state?.retentionPolicy || null;
        emitState();
        maybeStartPendingFirstInstanceFromState(snapshot());
      }
    });
  }

  if (typeof api.onProgress === "function") {
    api.onProgress((progress) => {
      store.progress = progress && typeof progress === "object" ? progress : null;
      emitState();
      const status = typeof progress?.status === "string" ? progress.status : "";
      if (status === "completed" || status === "failed" || status === "canceled") {
        let handledRunAfterPull = false;
        if ((progress?.type === "install" || progress?.type === "update") && runAfterPullMatches(progress)) {
          handledRunAfterPull = true;
          if (status === "completed") {
            startRunAfterPull(progress).catch((e) => {
              setBanner("error", e?.message || "Unable to create the Instance");
            });
          } else {
            clearRunAfterPull(progress);
          }
        }
        if (!handledRunAfterPull && progress?.type === "install" && status === "completed") {
          startPendingFirstInstance(progress).catch((e) => {
            setBanner("error", e?.message || "Unable to start the first Instance");
          });
        } else if (!handledRunAfterPull && progress?.type === "install") {
          clearPendingFirstInstanceRun(progress);
        }
        if (progress?.type === "migrate_workspace" && status === "completed") {
          showWorkspacePersistedDialog(progress);
        }
        navigateToInstancesAfterRun(progress);
        schedulePostOperationRefresh(progress);
      }
    });
  }

  if (typeof api.onInstanceTabsChange === "function") {
    api.onInstanceTabsChange((tabsSnapshot) => {
      applyInstanceTabsSnapshot(tabsSnapshot);
    });
  }

}

// Coming back to the Launcher shows what changed meanwhile: a runtime, or an Instance started from a terminal.
function initReturnRefresh() {
  window.addEventListener("focus", () => {
    if (store.loading || store.progress?.status === "running" || Date.now() - lastRefreshAt < 10_000) return;
    refresh({ forceRefresh: false, recheckRuntime: true, quiet: true });
  });
}

function initNavigationRefresh() {
  window.addEventListener("dm:nav", (event) => {
    const detail = event?.detail && typeof event.detail === "object" ? event.detail : {};
    if (!detail.userInitiated) return;
    scheduleNavRefresh(detail.tab || "");
  });
}

function initResourceLinks() {
  document.querySelectorAll("[data-resource-link]").forEach((button) => {
    if (button.dataset.boundResourceLink) return;
    button.dataset.boundResourceLink = "1";
    button.addEventListener("click", () => {
      window.dockerManagerActions?.openResourceLink?.(button.dataset.resourceLink || "");
    });
  });
}

document.addEventListener("DOMContentLoaded", async () => {
  await loadMeta();
  emitState();
  initSubscriptions();
  initNavigationRefresh();
  initReturnRefresh();
  initResourceLinks();
  initInstanceTabBoundsObserver();
  bindDialogEscape();
  if (typeof window.dockerManagerAPI?.getInstanceTabs === "function") {
    try {
      const tabsSnapshot = await window.dockerManagerAPI.getInstanceTabs();
      if (!isErrorResponse(tabsSnapshot)) applyInstanceTabsSnapshot(tabsSnapshot);
    } catch {
      // ignore; tab state can still arrive through the live subscription
    }
  }
  const refreshStartedAt = Date.now();
  const initialState = await refresh({ forceRefresh: false });
  const initialSyncMs = Date.parse(initialState?.lastSyncedAt || "");
  if (!Number.isFinite(initialSyncMs) || initialSyncMs < refreshStartedAt) {
    window.setTimeout(() => {
      const request = window.dockerManagerAPI?.refresh?.({ forceRefresh: true });
      request?.catch?.(() => {});
    }, 0);
  }
});
