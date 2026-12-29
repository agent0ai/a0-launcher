import { progressActionsForState } from "../status-header/status-header.js";
import {
  mountFirstInstanceSetup,
  shouldShowFirstInstanceSetup,
  unmountFirstInstanceSetup
} from "../first-instance-setup/first-instance-setup.js";
import {
  mountSetupShowcase,
  shouldShowSetupShowcase,
  unmountSetupShowcase
} from "../setup-showcase/setup-showcase.js";
import { percentValue, progressLevel, progressMetaText } from "../progress-eta.js";
import { updateLiveSymbol } from "../live-symbol.js";
import { mountSetupPage, syncSetupPath } from "../setup-page.js";
import { asText, clearChildren, focusableWithin, makeButton, setPageBlocked } from "../component-utils.js";

const OPERATION_DIALOG_ID = "operationProgressDialog";

let blockingKeyHandlerDocument = null;
let dismissedOperationKey = "";

function operationKey(progress = null) {
  const opId = asText(progress?.opId);
  const status = asText(progress?.status);
  const finishedAt = asText(progress?.finishedAt);
  return `${opId}:${status}:${finishedAt}`;
}

function operationHeadline(progress = null) {
  const status = asText(progress?.status);
  const type = asText(progress?.type) || "operation";
  if (type === "install" && status === "completed") return "Finish setting up Agent Zero";
  const labels = {
    install: { running: "Installing Agent Zero", failed: "Install failed", canceled: "Install canceled" },
    update: { running: "Downloading Agent Zero", failed: "Download failed", canceled: "Download canceled" },
    activate: { running: "Starting the Instance", failed: "The Instance did not start", canceled: "Start canceled" },
    rollback: { running: "Rolling back Agent Zero", failed: "Rollback failed", canceled: "Rollback canceled" },
    start: { running: "Starting Agent Zero", failed: "Start failed", canceled: "Start canceled" },
    stop: { running: "Stopping Agent Zero", failed: "Stop failed", canceled: "Stop canceled" },
    delete_instance: { running: "Deleting the Instance", failed: "Delete failed", canceled: "Delete canceled" },
    clone_instance: { running: "Cloning the Instance", failed: "Clone failed", canceled: "Clone canceled" },
    migrate_workspace: { running: "Making the workspace persistent", failed: "The workspace could not be made persistent", canceled: "Canceled" },
    backup_workspace: { running: "Backing up the workspace", failed: "Backup failed", canceled: "Backup canceled" },
    restore_workspace: { running: "Restoring the workspace", failed: "Restore failed", canceled: "Restore canceled" },
    developer_run: { running: "Running developer image", failed: "Developer image failed", canceled: "Developer image canceled" },
    developer_project: { running: "Running Docker project", failed: "Docker project failed", canceled: "Docker project canceled" },
    operation: { running: "Working on Agent Zero", failed: "Operation failed", canceled: "Operation canceled" }
  };
  const entry = labels[type] || labels.operation;

  if (status === "failed") return entry.failed;
  if (status === "canceled") return entry.canceled;
  const explicitHeadline = asText(progress?.headline);
  if (explicitHeadline) return explicitHeadline;
  return entry.running;
}

function operationDetail(progress = null) {
  const status = asText(progress?.status);
  if (status === "failed") return asText(progress?.error) || asText(progress?.detail) || asText(progress?.message) || "Operation failed.";
  if (status === "canceled") return asText(progress?.error) || asText(progress?.detail) || asText(progress?.message) || "Operation canceled.";
  if (asText(progress?.type) === "install" && status === "completed") {
    return "Agent Zero is downloaded. Finish the first Instance choices before it starts.";
  }
  return asText(progress?.detail) || asText(progress?.message) || "Working…";
}

function operationPhase(progress = null) {
  const status = asText(progress?.status);
  const detail = operationDetail(progress);
  if (status === "failed" || status === "canceled") return detail;
  return asText(progress?.phase) || asText(progress?.message) || detail;
}

function isBackgroundableImageDownload(state = {}) {
  const progress = state?.progress || null;
  if (!asText(progress?.opId)) return false;
  if (asText(progress?.type) !== "install" || asText(progress?.status) !== "running") return false;
  return shouldShowSetupShowcase(progress);
}

function runningAction(state = {}) {
  const progress = state?.progress || null;
  const primary = isBackgroundableImageDownload(state)
    ? { kind: "background", label: "Download in background", disabled: false }
    : { kind: "wait", label: operationHeadline(progress), disabled: true };

  if (!asText(progress?.opId) || progress?.canCancel !== true) {
    return { primary, secondary: null };
  }
  const type = asText(progress?.type);
  const cancelLabel = type === "install" || type === "update" || type === "developer_run" ? "Cancel download" : "Cancel";
  return {
    primary,
    secondary: { kind: "cancel", label: cancelLabel, disabled: false }
  };
}

function completedActions(state = {}) {
  const actions = progressActionsForState(state);
  if (actions.length) {
    const [primary, secondary] = actions;
    return {
      primary: primary ? { kind: primary.id, label: primary.label, disabled: !!primary.disabled } : null,
      secondary: secondary ? { kind: secondary.id, label: secondary.label, disabled: !!secondary.disabled } : null
    };
  }
  return {
    primary: { kind: "close", label: "Close", disabled: false },
    secondary: null
  };
}

function operationActions(state = {}) {
  const progress = state?.progress || null;
  const status = asText(progress?.status);
  if (status === "running") return runningAction(state);
  if (status === "failed" || status === "canceled") return completedActions(state);
  return { primary: null, secondary: null };
}

function headerCloseAction(state = {}) {
  const status = asText(state?.progress?.status);
  if (status === "failed" || status === "canceled") return { kind: "close" };
  return null;
}

function shouldShowOperationDialog(state = {}) {
  const progress = state?.progress || null;
  const status = asText(progress?.status);
  if (!progress || progress.type === "runtime_setup") return false;
  if (asText(progress?.presentation) === "toast") return false;
  if (shouldShowFirstInstanceSetup(state)) return true;
  if (status === "running" && dismissedOperationKey === operationKey(progress)) return false;
  if (status === "running") return true;
  if ((status === "failed" || status === "canceled") && dismissedOperationKey !== operationKey(progress)) return true;
  return false;
}

function normalizedOperationDialog(state = {}) {
  const progress = state?.progress || null;
  const numericProgress = percentValue(progress?.progress);
  const status = asText(progress?.status) || "idle";
  const indeterminate = progress?.indeterminate === true || (status === "running" && numericProgress === null);
  const actions = operationActions(state);
  return {
    headline: operationHeadline(progress),
    detail: operationDetail(progress),
    progress: numericProgress,
    indeterminate,
    progressMeta: progressMetaText({
      progress: numericProgress,
      indeterminate,
      startedAt: progress?.progressStartedAt || progress?.startedAt,
      progressStartValue: progress?.progressStartValue,
      status
    }),
    phase: operationPhase(progress),
    stopped: status === "failed" || status === "canceled",
    primary: actions.primary,
    secondary: actions.secondary
  };
}

function createProgressBlock() {
  const block = document.createElement("div");
  block.className = "sv-progress-block dm-runtime-progress";

  const head = document.createElement("div");
  head.className = "sv-progress-head";

  const phase = document.createElement("span");
  phase.className = "dm-operation-phase";

  const percent = document.createElement("span");
  percent.className = "dm-operation-percent dm-progress-meta";

  head.appendChild(phase);
  head.appendChild(percent);

  const track = document.createElement("div");
  track.className = "sv-progress-track";

  const fill = document.createElement("div");
  fill.className = "sv-progress-fill dm-operation-progress-fill";

  track.appendChild(fill);
  block.appendChild(head);
  block.appendChild(track);
  return block;
}

function updateProgress(model, root) {
  const phase = root.querySelector(".dm-operation-phase");
  const percent = root.querySelector(".dm-operation-percent");
  const fill = root.querySelector(".dm-operation-progress-fill");
  if (phase) phase.textContent = model.phase;
  if (percent) percent.textContent = model.progressMeta;
  // A stopped operation has a reason to read, not a bar to watch.
  root.querySelector(".dm-runtime-progress")?.classList?.toggle("is-stopped", !!model.stopped);
  if (fill) {
    fill.className = `sv-progress-fill dm-operation-progress-fill${model.indeterminate ? " indeterminate" : ""}`;
    fill.style.width = model.indeterminate ? "" : `${model.progress === null ? 0 : model.progress}%`;
  }
}

function syncActionButton(wrap, action, className, state, actions) {
  if (!wrap) return;
  if (!action) {
    clearChildren(wrap);
    return;
  }

  const key = `${operationKey(state?.progress)}:${action.kind}:${action.label}:${action.disabled ? "disabled" : "enabled"}:${className}`;
  const existing = wrap.querySelector("button");
  if (existing && existing.dataset.operationActionKey === key) return;

  clearChildren(wrap);
  const button = makeButton(action.label, className, action.disabled);
  button.dataset.operationAction = action.kind;
  button.dataset.operationActionKey = key;
  button.addEventListener("click", () => runAction(action.kind, state, actions));
  wrap.appendChild(button);
}

function createOperationDialogShell(firstRun = false) {
  const backdrop = document.createElement("div");
  backdrop.id = OPERATION_DIALOG_ID;
  backdrop.className = "dm-dialog-backdrop dm-operation-backdrop";
  backdrop.setAttribute("role", "presentation");
  backdrop.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });

  const dialog = document.createElement("div");
  dialog.className = "dm-dialog dm-operation-dialog";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-labelledby", "operationDialogTitle");
  dialog.tabIndex = -1;
  dialog.addEventListener("click", (event) => event.stopPropagation());
  if (firstRun) mountSetupPage(backdrop, dialog);

  const header = document.createElement("div");
  header.className = "dm-dialog-header";
  const title = document.createElement("h2");
  title.id = "operationDialogTitle";
  title.className = "dm-dialog-title dm-operation-title";
  header.appendChild(title);

  const close = document.createElement("button");
  close.type = "button";
  close.className = "button dm-dialog-close dm-operation-close";
  close.setAttribute("aria-label", "Close");
  close.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">close</span>';
  close.hidden = true;
  close.disabled = true;
  close.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    runAction(close.dataset.operationAction || "", close._operationState || {}, close._operationActions || {});
  });
  header.appendChild(close);

  const body = document.createElement("div");
  body.className = "dm-dialog-body";

  const footer = document.createElement("div");
  footer.className = "dm-dialog-footer";

  const secondaryWrap = document.createElement("div");
  secondaryWrap.className = "dm-runtime-gate-secondary dm-operation-secondary";
  const primaryWrap = document.createElement("div");
  primaryWrap.className = "dm-runtime-gate-primary dm-operation-primary";

  footer.appendChild(secondaryWrap);
  footer.appendChild(primaryWrap);
  dialog.appendChild(header);
  dialog.appendChild(body);
  dialog.appendChild(createProgressBlock());
  dialog.appendChild(footer);
  backdrop.appendChild(dialog);
  return backdrop;
}

function syncHeaderCloseButton(backdrop, state, actions) {
  const button = backdrop.querySelector(".dm-operation-close");
  if (!button) return;
  const action = headerCloseAction(state);
  button._operationState = state;
  button._operationActions = actions;

  if (!action) {
    button.hidden = true;
    button.disabled = true;
    delete button.dataset.operationAction;
    delete button.dataset.operationActionKey;
    return;
  }

  button.hidden = false;
  button.disabled = !!action.disabled;
  button.dataset.operationAction = action.kind;
  button.dataset.operationActionKey = `${operationKey(state?.progress)}:${action.kind}`;
}

function syncFirstRunPage(backdrop, progress = null) {
  const symbol = backdrop.querySelector(".dm-onboarding-symbol");
  if (!symbol) return;
  const downloading = asText(progress?.type) === "install";
  const running = asText(progress?.status) === "running";
  syncSetupPath(backdrop, downloading ? 1 : 2);
  updateLiveSymbol(symbol, {
    awake: true,
    progress: downloading ? progressLevel(progress) : running ? 100 : null
  });
}

function updateOperationDialog(backdrop, model, state, actions) {
  const title = backdrop.querySelector(".dm-operation-title");
  if (title) title.textContent = model.headline;
  syncHeaderCloseButton(backdrop, state, actions);
  const dialog = backdrop.querySelector(".dm-operation-dialog");
  const body = backdrop.querySelector(".dm-dialog-body");
  const showFirstSetup = shouldShowFirstInstanceSetup(state);
  const showShowcase = shouldShowSetupShowcase(state?.progress) && !showFirstSetup;
  dialog?.classList?.toggle("has-setup-showcase", showShowcase);
  dialog?.classList?.toggle("has-first-instance-setup", showFirstSetup);
  if (showFirstSetup) {
    unmountSetupShowcase(body);
    mountFirstInstanceSetup(body, state, actions, () => {
      renderOperationDialog(state, actions);
    });
  } else {
    unmountFirstInstanceSetup(body);
    if (showShowcase) mountSetupShowcase(body);
    else unmountSetupShowcase(body);
  }
  updateProgress(model, backdrop);
  syncFirstRunPage(backdrop, state?.progress);

  syncActionButton(backdrop.querySelector(".dm-operation-secondary"), model.secondary, "button", state, actions);

  // The title already says what is running, so waiting needs no button.
  const primary = model.primary?.kind === "wait" ? null : model.primary;
  const primaryClass = primary?.kind === "close" ? "button" : "button confirm";
  syncActionButton(backdrop.querySelector(".dm-operation-primary"), primary, primaryClass, state, actions);
  const footer = backdrop.querySelector(".dm-dialog-footer");
  if (footer) footer.hidden = !primary && !model.secondary;
}

function hasOtherBlockingDialog() {
  return !!document.getElementById("runtimeSetupDialog");
}

function focusFirstControl(root) {
  if (root.querySelector(".dm-setup-showcase")) {
    root.querySelector(".dm-operation-dialog")?.focus?.();
    return;
  }
  const actionControl =
    root.querySelector(".dm-operation-secondary")?.querySelector("button:not([disabled])") ||
    root.querySelector(".dm-operation-primary")?.querySelector("button:not([disabled])");
  const control = actionControl || root.querySelector("button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex='-1'])");
  const target = control || root.querySelector(".dm-operation-dialog");
  target?.focus?.();
}

function blockModalKeyboard(event) {
  const root = document.getElementById(OPERATION_DIALOG_ID);
  if (!root) return;

  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    root.querySelector(".dm-operation-close:not([hidden])")?.click();
    return;
  }

  if (event.key !== "Tab") return;
  const controls = focusableWithin(root);
  if (!controls.length) {
    event.preventDefault();
    return;
  }
  const first = controls[0];
  const last = controls[controls.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function bindBlockingKeys() {
  if (blockingKeyHandlerDocument === document) return;
  document.addEventListener("keydown", blockModalKeyboard, true);
  blockingKeyHandlerDocument = document;
}

function removeOperationDialog() {
  const existing = document.getElementById(OPERATION_DIALOG_ID);
  if (existing) existing.remove();
  if (!hasOtherBlockingDialog()) setPageBlocked(false);
}

function dismissOperation(state = {}) {
  dismissedOperationKey = operationKey(state?.progress);
  removeOperationDialog();
}

function runAction(kind, state, actions) {
  if (!kind) return;
  if (kind === "cancel") {
    actions?.cancelOperation?.(state?.progress?.opId || "");
    return;
  }
  if (kind === "background") {
    actions?.backgroundOperation?.(state?.progress?.opId || "");
    dismissOperation(state);
    return;
  }
  if (kind === "docker-login") {
    actions?.openDockerLoginTerminal?.();
    return;
  }
  if (kind === "retry-install") {
    actions?.retryInstall?.(state?.progress?.targetTag || "");
    dismissOperation(state);
    return;
  }
  if (kind === "close") {
    dismissOperation(state);
  }
}

function renderOperationDialog(state = {}, actions = {}) {
  if (!shouldShowOperationDialog(state)) {
    removeOperationDialog();
    return false;
  }

  bindBlockingKeys();
  setPageBlocked(true);

  const model = normalizedOperationDialog(state);
  let backdrop = document.getElementById(OPERATION_DIALOG_ID);
  const isNew = !backdrop;
  if (!backdrop) {
    // Decided once per dialog: finding the new Instance completes onboarding mid-operation.
    backdrop = createOperationDialogShell(state?.onboarding === "local");
    document.body.appendChild(backdrop);
  }
  updateOperationDialog(backdrop, model, state, actions);
  if (isNew) focusFirstControl(backdrop);
  return true;
}

export {
  OPERATION_DIALOG_ID,
  normalizedOperationDialog,
  renderOperationDialog,
  shouldShowOperationDialog
};
