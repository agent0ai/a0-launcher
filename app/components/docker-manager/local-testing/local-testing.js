import { createInstanceVisual, remoteInstanceVisualSeed } from "../card-visuals.js";
import { openInstanceAppearanceDialog } from "../instance-appearance-dialog.js";
import { openAddRemoteInstanceDialog, openConfigureRemoteInstanceDialog } from "../remote-instance-dialog.js";
import {
  createLocalInstanceButtonModel,
  openCreateLocalInstanceDialog
} from "../run-instance-dialog.js";
import { byId, closeDialog, dialogCloseHtml, escapeHtml } from "../component-utils.js";
import { createLiveSymbol } from "../live-symbol.js";
import { backgroundOperationForContainer, backgroundOperationLabel, progressPresentedAsToast } from "../progress-eta.js";
import { isVisibleChannelEntry } from "../release-entries.js";

let logsRequestSeq = 0;
let lastInstanceCardDiagnosticsKey = "";

function localUiUrl(value) {
  const raw = String(value || "").trim();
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

function loopbackHost(value) {
  const host = String(value || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return "127.0.0.1";
  return "";
}

function localLoopbackPortKey(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    if (url.username || url.password) return "";
    if (!loopbackHost(url.hostname)) return "";
    return url.port || (url.protocol === "https:" ? "443" : "80");
  } catch {
    return "";
  }
}

function localCloneTargetForRemote(remote, containers) {
  const remotePortKey = localLoopbackPortKey(remote?.url);
  if (!remotePortKey) return null;
  return (Array.isArray(containers) ? containers : []).find((container) =>
    container?.containerId && localLoopbackPortKey(container?.uiUrl) === remotePortKey
  ) || null;
}

function tagFromImageRef(value) {
  const raw = String(value || "").trim();
  if (!raw || !raw.includes(":")) return "";
  return raw.slice(raw.lastIndexOf(":") + 1);
}

function runtimeBranch(c) {
  return c?.runtimeBranch || c?.runtimeSource?.branch || "";
}

function runtimeTag(c) {
  return c?.runtimeTag || c?.runtimeSource?.tag || "";
}

function runtimeVersion(c) {
  return c?.runtimeVersion || c?.runtimeSource?.version || "";
}

function runtimeShortCommit(c) {
  const shortCommit = c?.runtimeShortCommit || c?.runtimeSource?.shortCommit || "";
  if (shortCommit) return shortCommit;
  const commit = c?.runtimeCommit || c?.runtimeSource?.commit || "";
  return commit ? String(commit).slice(0, 12) : "";
}

function imageTagForContainer(c) {
  return c?.versionTag ||
    c?.labels?.["a0.launcher.versionTag"] ||
    c?.tag ||
    tagFromImageRef(c?.imageRef) ||
    "";
}

function releaseTagLabel(tag) {
  return String(tag || "").trim().replace(/^v(?=\d)/i, "");
}

function isReleaseTag(tag) {
  return /^v\d+\.\d+(?:\.\d+)?$/i.test(String(tag || "").trim());
}

function releaseTagParts(tag) {
  const match = String(tag || "").trim().match(/^v(\d+)\.(\d+)(?:\.(\d+))?$/i);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
}

function compareReleaseTagVersions(left, right) {
  const a = releaseTagParts(left);
  const b = releaseTagParts(right);
  if (!a || !b) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function latestAvailableReleaseTag(state = {}) {
  let latest = "";
  for (const version of Array.isArray(state?.versions) ? state.versions : []) {
    const tag = String(version?.id || "").trim();
    if (!isReleaseTag(tag)) continue;
    if (!latest || compareReleaseTagVersions(tag, latest) > 0) latest = tag;
  }
  return latest;
}

function instanceCurrentReleaseTag(c) {
  const sourceTag = runtimeTag(c);
  if (isReleaseTag(sourceTag)) return sourceTag;

  const imageTag = imageTagForContainer(c);
  const matchedReleaseTag = String(c?.matchedReleaseTag || "").trim();
  if (isVisibleChannelEntry({ tag: imageTag, isBackendImage: c?.isBackendImage }) && isReleaseTag(matchedReleaseTag)) {
    return matchedReleaseTag;
  }
  if (isReleaseTag(imageTag)) return imageTag;
  return "";
}

function instanceUpdateModel(c, state = {}) {
  const currentTag = instanceCurrentReleaseTag(c);
  const latestTag = latestAvailableReleaseTag(state);
  const available = !!currentTag && !!latestTag && compareReleaseTagVersions(latestTag, currentTag) > 0;
  return {
    available,
    currentTag,
    latestTag,
    latestLabel: releaseTagLabel(latestTag)
  };
}

// What the Instance runs, said once: its version, and the branch when that adds something.
function instanceVersionModel(c) {
  const branch = runtimeBranch(c);
  const sourceVersion = releaseTagLabel(runtimeVersion(c));
  if (sourceVersion) return { version: sourceVersion, branch };
  const sourceTag = releaseTagLabel(runtimeTag(c));
  if (sourceTag) return { version: sourceTag, branch: "" };
  if (c?.isBackendImage === false) return { version: c?.imageRef || imageTagForContainer(c), branch: "" };

  const imageTag = imageTagForContainer(c);
  const matchedReleaseTag = releaseTagLabel(c?.matchedReleaseTag);
  if (isVisibleChannelEntry({ tag: imageTag, isBackendImage: c?.isBackendImage }) && matchedReleaseTag) {
    return { version: matchedReleaseTag, branch: "" };
  }
  if (isReleaseTag(imageTag)) return { version: releaseTagLabel(imageTag), branch: "" };
  return { version: branch || imageTag, branch: "" };
}

// Docker writes "Exited (0) 3 weeks ago"; only the age means anything here.
function lastRanText(instance) {
  const age = String(instance?.status || "").match(/^Exited \(\d+\) (.+ ago)$/)?.[1];
  return age ? `Last ran ${age.charAt(0).toLowerCase()}${age.slice(1)}` : "";
}

// Where it is, or when it last ran. Still a whole URL, so it can be copied.
function createCardMeta(instance, url) {
  const meta = document.createElement("div");
  meta.className = "dm-card-meta";
  meta.textContent = url ? url.replace(/\/$/, "") : lastRanText(instance);
  return meta;
}

function dockerInstanceRuntimeSummary(c) {
  const branch = runtimeBranch(c) || releaseTagLabel(runtimeTag(c));
  const shortCommit = runtimeShortCommit(c);
  if (branch && shortCommit) return `${branch} @ ${shortCommit}`;
  if (branch || shortCommit) return branch || shortCommit;
  if (c?.isBackendImage === false && c?.imageRef) return c.imageRef;
  const imageTag = imageTagForContainer(c);
  return isReleaseTag(imageTag) ? releaseTagLabel(imageTag) : "";
}

function workspaceMigrationAvailable(c) {
  const storage = c?.workspaceStorage || null;
  return !!(storage && (storage.migrationAvailable || storage.legacy || storage.persistent === false));
}

function workspaceStorageFolderAvailable(c) {
  const storage = c?.workspaceStorage || null;
  return !!(storage?.persistent && typeof storage.hostPath === "string" && storage.hostPath.trim());
}

function storageOpenButtonLabel(platform) {
  const value = String(platform || "").trim().toLowerCase();
  if (value === "darwin") return "Open in Finder";
  if (value === "win32") return "Open in Explorer";
  return "Open folder";
}

function deleteInstanceStorageModel(instance = {}, state = {}) {
  const storage = instance?.workspaceStorage || null;
  const persistent = storage?.persistent === true;
  const removable = storage?.mode !== "custom_mount";
  const hostPath = persistent && removable && typeof storage?.hostPath === "string" ? storage.hostPath.trim() : "";
  const volumeName = persistent && removable && !hostPath && typeof storage?.volumeName === "string" ? storage.volumeName.trim() : "";
  const storageKind = hostPath ? "folder" : volumeName ? "volume" : "";
  return {
    hasStorageChoice: !!storageKind,
    canOpenStorage: !!hostPath,
    storageKind,
    storageValue: hostPath || volumeName,
    deleteStorageLabel: storageKind === "folder"
      ? "Also delete its workspace folder"
      : storageKind === "volume" ? "Also delete its storage volume" : "",
    openLabel: storageOpenButtonLabel(state?.runtime?.platform || state?.environment?.platform)
  };
}

function backgroundOperationCanStop(operation) {
  return operation?.status === "running" && (operation.type === "start" || operation.type === "restart");
}

function isBlockingOperationRunning(state = {}) {
  const progress = state?.progress || null;
  return progress?.status === "running" && !progressPresentedAsToast(progress);
}

function localCardsRenderKey(state = {}) {
  return JSON.stringify({
    loading: !!state?.loading,
    stateLoaded: !!state?.stateLoaded,
    images: Array.isArray(state?.images) ? state.images : [],
    versions: Array.isArray(state?.versions) ? state.versions : [],
    containers: Array.isArray(state?.containers) ? state.containers : [],
    remoteInstances: Array.isArray(state?.remoteInstances) ? state.remoteInstances : [],
    backgroundOperations: Array.isArray(state?.backgroundOperations) ? state.backgroundOperations : [],
    cli: state?.cli || null,
    runtimeReady: localRuntimeReady(state),
    runtimeStopped: runtimeStopped(state),
    blockingOperationRunning: isBlockingOperationRunning(state)
  });
}

function instancePowerMenuConfig({ isRunning, canStart, canStop, containerId, containerOperationRunning } = {}) {
  const hasContainer = !!String(containerId || "").trim();
  const busy = !!containerOperationRunning;
  const stoppingAllowed = isRunning || canStop;
  if (stoppingAllowed) {
    return {
      action: "stop",
      icon: "stop_circle",
      label: "Stop",
      disabled: !hasContainer || (busy && !canStop),
      title: canStop ? "Stop this starting instance" : busy ? "An action is already queued for this instance" : "Stop this instance"
    };
  }
  return {
    action: "start",
    icon: "play_arrow",
    label: "Start",
    disabled: !hasContainer || !canStart || busy,
    title: busy
      ? "An action is already queued for this instance"
      : canStart
        ? "Start this instance"
        : "Start needs a container id"
  };
}

function logInstanceCardDiagnostics(containers, state) {
  const rows = (Array.isArray(containers) ? containers : []).map((c) => {
    const containerId = c?.containerId || "";
    const st = String(c?.state || "unknown").toLowerCase();
    const backgroundOperation = backgroundOperationForContainer(state, containerId);
    const containerOperationRunning = !!backgroundOperation;
    const isRunning = st === "running";
    const canStart = !isRunning && !!containerId;
    const powerMenu = instancePowerMenuConfig({
      isRunning,
      canStart,
      canStop: backgroundOperationCanStop(backgroundOperation),
      containerId,
      containerOperationRunning
    });
    return {
      id: String(containerId).slice(0, 12),
      name: c?.instanceName || c?.containerName || "",
      state: c?.state || "",
      primaryAction: isRunning ? "Open UI" : canStart ? "Start" : "",
      primaryDisabled: isRunning ? containerOperationRunning : canStart ? containerOperationRunning : true,
      menuAction: powerMenu.action,
      menuDisabled: powerMenu.disabled,
      menuTitle: powerMenu.title,
      imageRef: c?.imageRef || "",
      versionTag: imageTagForContainer(c),
      matchedReleaseTag: c?.matchedReleaseTag || "",
      runtimeTag: runtimeTag(c),
      runtimeVersion: runtimeVersion(c),
      runtimeBranch: runtimeBranch(c),
      runtimeCommit: runtimeShortCommit(c),
      uiUrl: c?.uiUrl || ""
    };
  });
  const key = JSON.stringify(rows);
  if (key === lastInstanceCardDiagnosticsKey) return;
  lastInstanceCardDiagnosticsKey = key;
  console.info("[instances] card actions", rows);
}

function bindOpenableCardHeader(header, onOpen, options = {}) {
  if (!header || typeof onOpen !== "function") return;
  header.classList.add("dm-card-open-header");
  header.tabIndex = 0;
  header.setAttribute("role", "button");
  header.setAttribute("aria-label", options.ariaLabel || options.title || "Open instance UI");
  if (options.title) header.title = options.title;
  header.addEventListener("click", () => onOpen());
  header.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault?.();
    onOpen();
  });
}

function localRuntimeReady(state = {}) {
  return !!state?.dockerAvailable || state?.runtime?.state === "ready";
}

function runtimeStopped(state = {}) {
  return !localRuntimeReady(state) && state?.runtime?.state === "engine_stopped";
}

function emptyInstancesStateModel(state = {}) {
  const containers = Array.isArray(state?.containers) ? state.containers : [];
  const remoteInstances = Array.isArray(state?.remoteInstances) ? state.remoteInstances : [];
  if (containers.length || remoteInstances.length) return null;
  if (!state?.stateLoaded) {
    return {
      kind: "checking",
      message: "Checking Instances…"
    };
  }
  const operationRunning = isBlockingOperationRunning(state);
  if (!localRuntimeReady(state)) {
    const stopped = runtimeStopped(state);
    return {
      kind: "runtime_setup",
      title: stopped ? "The local runtime is stopped" : "No Instances yet",
      detail: stopped ? "Start it to see the Instances on this computer." : "A local Instance needs a container runtime. A remote one does not.",
      actionLabel: stopped ? "Start runtime" : "Runtime Setup",
      disabled: operationRunning,
      actionTitle: operationRunning ? "Another operation is running" : ""
    };
  }
  const createButton = createLocalInstanceButtonModel(state);
  return {
    kind: "create_local",
    title: "No Instances yet",
    detail: "Create a local or remote Agent Zero Instance.",
    actionLabel: "Create local Instance",
    disabled: operationRunning || !!createButton.disabled,
    actionTitle: operationRunning ? "Another operation is running" : createButton.title
  };
}

function renderEmptyInstances(list, state = {}) {
  const model = emptyInstancesStateModel(state);
  if (!list || !model) return false;
  list.innerHTML = "";
  if (model.kind === "checking") {
    const empty = document.createElement("div");
    empty.className = "dm-empty";
    empty.textContent = model.message;
    list.appendChild(empty);
    return true;
  }

  const banner = document.createElement("div");
  banner.className = "dm-install-empty";
  const content = document.createElement("div");
  content.className = "dm-install-empty-content";
  const title = document.createElement("h3");
  title.className = "dm-install-empty-title";
  title.textContent = model.title;
  const detail = document.createElement("p");
  detail.className = "dm-install-empty-copy";
  detail.textContent = model.detail;
  const action = document.createElement("button");
  action.className = "button confirm dm-install-empty-action";
  action.type = "button";
  action.disabled = !!model.disabled;
  action.title = model.actionTitle;
  const setupRuntime = model.kind === "runtime_setup";
  action.textContent = model.actionLabel;
  action.addEventListener("click", () => {
    if (setupRuntime) window.dockerManagerActions?.openRuntimeSetup?.();
    else openCreateLocalInstanceDialog(window.__dmLastState || state);
  });
  content.appendChild(createLiveSymbol("dm-install-empty-symbol"));
  content.appendChild(title);
  content.appendChild(detail);
  content.appendChild(action);
  banner.appendChild(content);
  list.appendChild(banner);
  return true;
}

const CLONE_WORKSPACE_OPTIONS = Object.freeze([
  {
    id: "auth",
    label: "Logins",
    detail: "Web login, root and RFC passwords."
  },
  {
    id: "secrets",
    label: "Secrets and API keys",
    detail: "Provider keys, secrets, and connected accounts."
  },
  {
    id: "providers",
    label: "Models",
    detail: "Model presets and provider settings."
  },
  {
    id: "mcp",
    label: "MCP and A2A",
    detail: "Client and server settings."
  },
  {
    id: "settings",
    label: "Settings and preferences",
    detail: "Timezone, workdir, and variables."
  },
  {
    id: "agents",
    label: "Agent profiles",
    detail: "Your own agents."
  },
  {
    id: "chats",
    label: "Chats",
    detail: "Conversations and their files."
  },
  {
    id: "skills",
    label: "Skills",
    detail: "Your global skills."
  },
  {
    id: "plugins",
    label: "Plugins",
    detail: "Custom plugin files."
  },
  {
    id: "projects",
    label: "Projects",
    detail: "Folders and repositories."
  },
  {
    id: "memory",
    label: "Memory and knowledge",
    detail: "Also schedules and time travel data."
  },
  {
    id: "files",
    label: "Workspace files",
    detail: "Workdir, uploads, and downloads."
  }
]);

function remoteInstanceStatusModel(remote) {
  const status = String(remote?.health?.status || "").trim().toLowerCase();
  if (status === "online") {
    return {
      className: "status-online",
      label: "Online",
      title: "Remote health check is online"
    };
  }
  if (status === "offline") {
    const error = typeof remote?.health?.error === "string" ? remote.health.error.trim() : "";
    return {
      className: "status-offline",
      label: "Offline",
      title: error ? `Remote health check failed: ${error}` : "Remote health check failed"
    };
  }
  return {
    className: "status-checking",
    label: "Checking",
    title: "Checking remote health"
  };
}

function remoteCliMenuConfig(remote, state = {}) {
  if (state?.cli?.installed !== true) return null;
  const cliInstalling = state?.cli?.installing === true;
  const operationRunning = isBlockingOperationRunning(state);
  const instanceId = typeof remote?.id === "string" ? remote.id : "";
  return {
    icon: "terminal",
    label: "Open A0 CLI",
    disabled: cliInstalling || !instanceId || operationRunning,
    title: cliInstalling
      ? "A0 CLI is being prepared"
      : instanceId
        ? "Choose a folder and open A0 CLI for this remote instance"
        : "A saved remote Instance is required",
    onSelect: () => {
      if (!cliInstalling) window.dockerManagerActions?.openCliTerminal?.({ kind: "remote", instanceId });
    }
  };
}

function clamp(value, min, max) {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function computeCardMenuPlacement({
  triggerRect,
  popoverWidth,
  popoverHeight,
  viewportWidth,
  viewportHeight,
  headerHeight = 0,
  footerHeight = 0,
  edgeGap = 12,
  menuGap = 6
}) {
  const safeTrigger = triggerRect || { top: 0, right: 0, bottom: 0 };
  const triggerTop = Number(safeTrigger.top) || 0;
  const triggerRight = Number(safeTrigger.right) || 0;
  const triggerBottom = Number(safeTrigger.bottom) || 0;
  const safeViewportWidth = Math.max(0, Number(viewportWidth) || 0);
  const safeViewportHeight = Math.max(0, Number(viewportHeight) || 0);
  const safeHeaderHeight = Math.max(0, Number(headerHeight) || 0);
  const safeFooterHeight = Math.max(0, Number(footerHeight) || 0);
  const safePopoverWidth = Math.max(0, Number(popoverWidth) || 0);
  const safePopoverHeight = Math.max(0, Number(popoverHeight) || 0);
  const safeEdgeGap = Math.max(0, Number(edgeGap) || 0);
  const safeMenuGap = Math.max(0, Number(menuGap) || 0);

  const usableTop = safeHeaderHeight + safeEdgeGap;
  const usableBottom = Math.max(usableTop, safeViewportHeight - safeFooterHeight - safeEdgeGap);
  const usableHeight = Math.max(0, usableBottom - usableTop);
  const height = Math.min(safePopoverHeight, usableHeight);
  const spaceBelow = Math.max(0, usableBottom - triggerBottom - safeMenuGap);
  const spaceAbove = Math.max(0, triggerTop - usableTop - safeMenuGap);
  const openDown = safePopoverHeight <= spaceBelow
    ? true
    : safePopoverHeight <= spaceAbove
      ? false
      : spaceBelow >= spaceAbove;

  const preferredTop = openDown
    ? triggerBottom + safeMenuGap
    : triggerTop - safeMenuGap - height;
  const top = clamp(preferredTop, usableTop, usableBottom - height);
  const maxLeft = Math.max(safeEdgeGap, safeViewportWidth - safeEdgeGap - safePopoverWidth);
  const left = clamp(triggerRight - safePopoverWidth, safeEdgeGap, maxLeft);

  return {
    openDown,
    top: Math.floor(top),
    left: Math.floor(left),
    maxHeight: Math.floor(height)
  };
}

function resetCardMenuPosition(menu) {
  if (!menu) return;
  menu.classList.remove("open-up", "open-down", "measuring", "settling");
  menu.closest?.(".dm-card")?.classList.remove("menu-open");
  const popover = menu.querySelector(".dm-card-menu-popover");
  if (popover) {
    popover.style.left = "";
    popover.style.top = "";
    popover.style.maxHeight = "";
  }
}

function closeCardMenus(except = null) {
  document.querySelectorAll(".dm-card-menu.open, .dm-card-menu.measuring, .dm-card-menu.settling").forEach((menu) => {
    if (menu === except) return;
    closeCardMenu(menu, menu.querySelector(".dm-card-menu-trigger"));
  });
}

function positionCardMenu(menu) {
  const trigger = menu?.querySelector(".dm-card-menu-trigger");
  const popover = menu?.querySelector(".dm-card-menu-popover");
  if (!trigger || !popover) return false;

  const edgeGap = 12;
  const menuGap = 6;

  const triggerRect = trigger.getBoundingClientRect();
  const popoverRect = popover.getBoundingClientRect();
  const viewportWidth = window.innerWidth || document.documentElement?.clientWidth || 0;
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
  // The Instance tab strip is a fixed overlay above the menu layer.
  const tabStrip = document.querySelector?.(".dm-instance-tabs.has-tabs .dm-instance-tab-strip");
  const placement = computeCardMenuPlacement({
    triggerRect,
    popoverWidth: popoverRect.width || popover.scrollWidth || 0,
    // The scroll height leaves out the border, which would cost a needless scrollbar.
    popoverHeight: (popover.scrollHeight || popoverRect.height || 0) + (popover.offsetHeight - popover.clientHeight || 0),
    viewportWidth,
    viewportHeight,
    headerHeight: tabStrip?.getBoundingClientRect().bottom || 0,
    footerHeight: 0,
    edgeGap,
    menuGap
  });

  menu.classList.toggle("open-down", placement.openDown);
  menu.classList.toggle("open-up", !placement.openDown);
  popover.style.left = `${placement.left}px`;
  popover.style.top = `${placement.top}px`;
  popover.style.maxHeight = placement.maxHeight ? `${placement.maxHeight}px` : "";
  return true;
}

function positionOpenCardMenus() {
  document.querySelectorAll(".dm-card-menu.open").forEach((menu) => positionCardMenu(menu));
}

function cssPixelValue(value) {
  const number = Number.parseFloat(String(value || ""));
  return Number.isFinite(number) ? number : 0;
}

// A hovered card transform can briefly remap fixed descendants to the card.
function revealSettledCardMenu(menu, attempt = 0) {
  if (!menu?.classList?.contains("settling")) return;
  positionCardMenu(menu);
  const popover = menu.querySelector?.(".dm-card-menu-popover");
  const rect = popover?.getBoundingClientRect?.();
  const settled = rect && Math.abs(rect.left - cssPixelValue(popover.style.left)) < 1 &&
    Math.abs(rect.top - cssPixelValue(popover.style.top)) < 1;
  if (!settled && attempt < 8) {
    window.requestAnimationFrame(() => revealSettledCardMenu(menu, attempt + 1));
    return;
  }
  window.requestAnimationFrame(() => {
    if (!menu?.classList?.contains("settling")) return;
    positionCardMenu(menu);
    menu.classList.remove("settling");
  });
}

function finishOpenCardMenu(menu, trigger, settleBeforeReveal = false) {
  if (!menu?.classList?.contains("measuring")) return;
  positionCardMenu(menu);
  menu.classList.remove("measuring");
  if (settleBeforeReveal) menu.classList.add("settling");
  menu.classList.add("open");
  trigger?.setAttribute("aria-expanded", "true");
  if (settleBeforeReveal) {
    window.requestAnimationFrame(() => revealSettledCardMenu(menu));
  }
}

function openCardMenu(menu, trigger) {
  if (!menu) return;
  const card = menu.closest?.(".dm-card");
  card?.classList.add("menu-open");
  menu.classList.add("measuring");
  positionCardMenu(menu);
  finishOpenCardMenu(menu, trigger, typeof window.requestAnimationFrame === "function");
}

function closeCardMenu(menu, trigger) {
  if (!menu) return;
  menu.classList.remove("open", "measuring");
  resetCardMenuPosition(menu);
  trigger?.setAttribute("aria-expanded", "false");
}

function bindCardMenuDismissal() {
  if (document.body.dataset.dmCardMenuDismissalBound) return;
  document.body.dataset.dmCardMenuDismissalBound = "1";
  document.addEventListener("click", () => closeCardMenus());
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeCardMenus();
  });
  window.addEventListener("resize", positionOpenCardMenus);
  document.addEventListener("scroll", positionOpenCardMenus, true);
}

function menuButton(icon, label, onSelect, options = {}) {
  const button = document.createElement("button");
  button.className = `dm-card-menu-item${options.danger ? " danger" : ""}`;
  button.type = "button";
  button.setAttribute("role", "menuitem");
  button.disabled = !!options.disabled;
  if (options.title) button.title = options.title;

  const glyph = document.createElement("span");
  glyph.className = "material-symbols-outlined";
  glyph.setAttribute("aria-hidden", "true");
  glyph.textContent = icon;

  const text = document.createElement("span");
  text.textContent = label;

  button.appendChild(glyph);
  button.appendChild(text);
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    closeCardMenus();
    if (button.disabled) return;
    await onSelect?.();
  });
  return button;
}

// Items come in groups of related actions, with a hairline between groups.
function createCardMenu(groups) {
  const menu = document.createElement("div");
  menu.className = "dm-card-menu";

  const trigger = document.createElement("button");
  trigger.className = "button dm-icon-button dm-card-menu-trigger";
  trigger.type = "button";
  trigger.title = "Instance actions";
  trigger.setAttribute("aria-label", "Instance actions");
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  trigger.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">more_horiz</span>';
  trigger.addEventListener("click", (event) => {
    event.stopPropagation();
    const open = !menu.classList.contains("open") && !menu.classList.contains("measuring");
    closeCardMenus(menu);
    if (open) {
      openCardMenu(menu, trigger);
    } else {
      closeCardMenu(menu, trigger);
    }
  });

  const popover = document.createElement("div");
  popover.className = "dm-card-menu-popover";
  popover.setAttribute("role", "menu");
  popover.addEventListener("click", (event) => event.stopPropagation());
  groups.map((group) => group.filter(Boolean)).filter((group) => group.length).forEach((group, index) => {
    if (index) {
      const divider = document.createElement("div");
      divider.className = "dm-card-menu-divider";
      divider.setAttribute("role", "separator");
      popover.appendChild(divider);
    }
    popover.append(...group);
  });

  menu.appendChild(trigger);
  menu.appendChild(popover);
  return menu;
}

function openRenameInstanceDialog({ title, currentName, onRename }) {
  const existing = document.getElementById("renameInstanceDialog");
  if (existing) existing.remove();

  const dialog = document.createElement("div");
  dialog.id = "renameInstanceDialog";
  dialog.className = "dm-dialog-backdrop";
  dialog.setAttribute("role", "presentation");

  dialog.innerHTML = `
    <form class="dm-dialog" role="dialog" aria-modal="true" aria-labelledby="renameInstanceTitle">
      <div class="dm-dialog-header">
        <h2 id="renameInstanceTitle" class="dm-dialog-title">${title || "Rename Instance"}</h2>
        ${dialogCloseHtml()}
      </div>
      <div class="dm-dialog-body">
        <div class="dm-field">
          <label for="renameInstanceName">Name</label>
          <input id="renameInstanceName" class="dm-text-input" type="text" maxlength="80" autocomplete="off">
        </div>
      </div>
      <div class="dm-dialog-footer">
        <button class="button" type="button" data-dialog-close>Cancel</button>
        <button class="button confirm" type="submit">Rename</button>
      </div>
    </form>
  `;

  const form = dialog.querySelector("form");
  const input = dialog.querySelector("#renameInstanceName");
  if (input) input.value = currentName || "";

  dialog.querySelectorAll("[data-dialog-close]").forEach((btn) => {
    btn.addEventListener("click", () => closeDialog(dialog));
  });
  dialog.addEventListener("mousedown", (event) => {
    if (event.target === dialog) closeDialog(dialog);
  });
  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const nextName = String(input?.value || "").trim();
    if (!nextName) {
      window.toastFrontendError?.("Enter a name.", "Agent Zero");
      input?.focus();
      return;
    }
    closeDialog(dialog);
    await onRename?.(nextName);
  });

  document.body.appendChild(dialog);
  window.setTimeout(() => {
    input?.focus();
    input?.select?.();
  }, 0);
}

function openInstanceCredentialsDialog({ displayName, credentials = null, onSave, onClear }) {
  const existing = document.getElementById("instanceCredentialsDialog");
  if (existing) existing.remove();

  const saved = credentials?.saved === true;
  const username = String(credentials?.username || "");
  const dialog = document.createElement("div");
  dialog.id = "instanceCredentialsDialog";
  dialog.className = "dm-dialog-backdrop";
  dialog.setAttribute("role", "presentation");

  dialog.innerHTML = `
    <form class="dm-dialog" role="dialog" aria-modal="true" aria-labelledby="instanceCredentialsTitle">
      <div class="dm-dialog-header">
        <h2 id="instanceCredentialsTitle" class="dm-dialog-title">Save credentials for ${escapeHtml(displayName || "this Instance")}</h2>
        ${dialogCloseHtml()}
      </div>
      <div class="dm-dialog-body">
        <div class="dm-field">
          <label for="instanceCredentialsUsername">Username</label>
          <input id="instanceCredentialsUsername" class="dm-text-input" type="text" maxlength="256" autocomplete="username" value="${escapeHtml(username)}">
        </div>
        <div class="dm-field">
          <label for="instanceCredentialsPassword">Password</label>
          <input id="instanceCredentialsPassword" class="dm-text-input" type="password" maxlength="4096" autocomplete="new-password">
          <div class="dm-field-hint">${saved ? "A password is saved. Enter a new one to replace it." : "Kept in your system's secure storage."}</div>
        </div>
      </div>
      <div class="dm-dialog-footer">
        ${saved ? '<button class="button dm-dialog-aside" type="button" data-clear-credentials>Remove saved</button>' : ''}
        <button class="button" type="button" data-dialog-close>Cancel</button>
        <button class="button confirm" type="submit">Save</button>
      </div>
    </form>
  `;

  const form = dialog.querySelector("form");
  const usernameInput = dialog.querySelector("#instanceCredentialsUsername");
  const passwordInput = dialog.querySelector("#instanceCredentialsPassword");

  dialog.querySelectorAll("[data-dialog-close]").forEach((btn) => {
    btn.addEventListener("click", () => closeDialog(dialog));
  });
  dialog.addEventListener("mousedown", (event) => {
    if (event.target === dialog) closeDialog(dialog);
  });
  dialog.querySelector("[data-clear-credentials]")?.addEventListener("click", async () => {
    closeDialog(dialog);
    await onClear?.();
  });
  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const nextUsername = String(usernameInput?.value || "").trim();
    const nextPassword = String(passwordInput?.value || "").replace(/[\r\n]+/g, " ");
    if (!nextUsername || !nextPassword) {
      window.toastFrontendError?.("Enter both username and password to save credentials.", "Agent Zero");
      (!nextUsername ? usernameInput : passwordInput)?.focus();
      return;
    }
    closeDialog(dialog);
    await onSave?.({ username: nextUsername, password: nextPassword });
  });

  document.body.appendChild(dialog);
  window.setTimeout(() => {
    if (usernameInput && !usernameInput.value) usernameInput.focus();
    else passwordInput?.focus();
  }, 0);
}

function openDeleteInstanceDialog({ instance, state }) {
  const existing = document.getElementById("deleteInstanceDialog");
  if (existing) existing.remove();

  const containerId = String(instance?.containerId || "").trim();
  if (!containerId) return;
  const displayName = instance?.instanceName || instance?.containerName || containerId.slice(0, 12) || "this instance";
  const isRunning = String(instance?.state || "").toLowerCase() === "running";
  const storage = deleteInstanceStorageModel(instance, state);
  const dialog = document.createElement("div");
  dialog.id = "deleteInstanceDialog";
  dialog.className = "dm-dialog-backdrop";
  dialog.setAttribute("role", "presentation");

  // The workspace outlives its Instance unless the user asks otherwise right here.
  const storageChoice = storage.hasStorageChoice
    ? `<div class="dm-delete-storage">
          <label class="dm-checkbox-line">
            <input type="checkbox" data-delete-storage>
            <span>${escapeHtml(storage.deleteStorageLabel)}</span>
          </label>
          <div class="dm-delete-storage-path">${escapeHtml(storage.storageValue)}</div>
          ${storage.canOpenStorage ? `<button class="dm-text-button" type="button" data-open-storage>${escapeHtml(storage.openLabel)}</button>` : ""}
        </div>`
    : "";

  dialog.innerHTML = `
    <div class="dm-dialog" role="dialog" aria-modal="true" aria-labelledby="deleteInstanceTitle">
      <div class="dm-dialog-header">
        <h2 id="deleteInstanceTitle" class="dm-dialog-title">Delete ${escapeHtml(displayName)}?</h2>
        ${dialogCloseHtml()}
      </div>
      <div class="dm-dialog-body">
        <p class="dm-dialog-copy">${isRunning ? "This stops the Instance and removes its container." : "This removes its container."}</p>
        ${storageChoice}
      </div>
      <div class="dm-dialog-footer">
        <button class="button" type="button" data-dialog-close>Cancel</button>
        <button class="button cancel" type="button" data-delete-instance>Delete</button>
      </div>
    </div>
  `;

  const close = () => closeDialog(dialog);
  dialog.querySelectorAll("[data-dialog-close]").forEach((btn) => {
    btn.addEventListener("click", close);
  });
  dialog.addEventListener("mousedown", (event) => {
    if (event.target === dialog) close();
  });
  dialog.querySelector("[data-open-storage]")?.addEventListener("click", async () => {
    await window.dockerManagerActions?.openLocalInstanceStorageFolder?.(containerId);
  });
  dialog.querySelector("[data-delete-instance]")?.addEventListener("click", async () => {
    const removeStorage = dialog.querySelector("[data-delete-storage]")?.checked === true;
    close();
    await window.dockerManagerActions?.deleteLocalInstance?.(containerId, { removeStorage });
  });

  document.body.appendChild(dialog);
  window.setTimeout(() => dialog.querySelector(".dm-dialog-footer [data-dialog-close]")?.focus?.(), 0);
}

function openDeleteRemoteInstanceDialog(remote) {
  const existing = document.getElementById("deleteRemoteInstanceDialog");
  if (existing) existing.remove();

  const id = String(remote?.id || "").trim();
  if (!id) return;
  const displayName = remote?.name || "Remote instance";
  const dialog = document.createElement("div");
  dialog.id = "deleteRemoteInstanceDialog";
  dialog.className = "dm-dialog-backdrop";
  dialog.setAttribute("role", "presentation");

  dialog.innerHTML = `
    <div class="dm-dialog" role="dialog" aria-modal="true" aria-labelledby="deleteRemoteInstanceTitle">
      <div class="dm-dialog-header">
        <h2 id="deleteRemoteInstanceTitle" class="dm-dialog-title">Delete ${escapeHtml(displayName)}?</h2>
        ${dialogCloseHtml()}
      </div>
      <div class="dm-dialog-body">
        <p class="dm-dialog-copy">This removes it from the Launcher. The server and its data stay as they are.</p>
      </div>
      <div class="dm-dialog-footer">
        <button class="button" type="button" data-dialog-close>Cancel</button>
        <button class="button cancel" type="button" data-delete-remote>Delete</button>
      </div>
    </div>
  `;

  const close = () => closeDialog(dialog);
  dialog.querySelectorAll("[data-dialog-close]").forEach((btn) => {
    btn.addEventListener("click", close);
  });
  dialog.addEventListener("mousedown", (event) => {
    if (event.target === dialog) close();
  });
  dialog.querySelector("[data-delete-remote]")?.addEventListener("click", async () => {
    close();
    await window.dockerManagerActions?.deleteRemoteInstance?.(id);
  });

  document.body.appendChild(dialog);
  window.setTimeout(() => dialog.querySelector(".dm-dialog-footer [data-dialog-close]")?.focus?.(), 0);
}

function openCloneInstanceDialog(instance) {
  const existing = document.getElementById("cloneInstanceDialog");
  if (existing) existing.remove();

  const containerId = instance?.containerId || "";
  const displayName = instance?.instanceName || instance?.containerName || "this instance";
  const dialog = document.createElement("div");
  dialog.id = "cloneInstanceDialog";
  dialog.className = "dm-dialog-backdrop";
  dialog.setAttribute("role", "presentation");

  const optionRows = CLONE_WORKSPACE_OPTIONS.map((option) => `
    <label class="dm-clone-option">
      <input type="checkbox" name="cloneWorkspaceCategory" value="${escapeHtml(option.id)}" checked>
      <span class="dm-clone-option-copy">
        <span class="dm-clone-option-label">${escapeHtml(option.label)}</span>
        <span class="dm-clone-option-detail">${escapeHtml(option.detail)}</span>
      </span>
    </label>
  `).join("");

  dialog.innerHTML = `
    <form class="dm-dialog is-wide" role="dialog" aria-modal="true" aria-labelledby="cloneInstanceTitle">
      <div class="dm-dialog-header">
        <h2 id="cloneInstanceTitle" class="dm-dialog-title">Clone ${escapeHtml(displayName)}</h2>
        ${dialogCloseHtml()}
      </div>
      <div class="dm-dialog-body">
        <p class="dm-dialog-copy">The clone runs the same version, with its own copy of the workspace.</p>
        <details class="dm-advanced">
          <summary>Workspace copy <span data-clone-selection-summary>Everything</span></summary>
          <div class="dm-advanced-body">
            <div class="dm-clone-toolbar">
              <button class="dm-text-button" type="button" data-clone-select-all>Select all</button>
              <button class="dm-text-button" type="button" data-clone-clear>Clear all</button>
            </div>
            <div class="dm-clone-options">
              ${optionRows}
            </div>
          </div>
        </details>
      </div>
      <div class="dm-dialog-footer">
        <button class="button" type="button" data-dialog-close>Cancel</button>
        <button class="button confirm" type="submit" data-clone-submit>Clone</button>
      </div>
    </form>
  `;

  const form = dialog.querySelector("form");
  const boxes = () => [...dialog.querySelectorAll('input[name="cloneWorkspaceCategory"]')];
  const selectionSummary = dialog.querySelector("[data-clone-selection-summary]");
  const updateSelectionSummary = () => {
    if (!selectionSummary) return;
    const categoryBoxes = boxes();
    const selectedCount = categoryBoxes.filter((box) => box.checked).length;
    if (selectedCount === categoryBoxes.length) {
      selectionSummary.textContent = "Everything";
    } else if (selectedCount === 0) {
      selectionSummary.textContent = "Nothing, starts empty";
    } else {
      selectionSummary.textContent = `${selectedCount} of ${categoryBoxes.length}`;
    }
  };

  dialog.querySelectorAll("[data-dialog-close]").forEach((btn) => {
    btn.addEventListener("click", () => closeDialog(dialog));
  });
  dialog.querySelector("[data-clone-select-all]")?.addEventListener("click", () => {
    boxes().forEach((box) => { box.checked = true; });
    updateSelectionSummary();
  });
  dialog.querySelector("[data-clone-clear]")?.addEventListener("click", () => {
    boxes().forEach((box) => { box.checked = false; });
    updateSelectionSummary();
  });
  boxes().forEach((box) => {
    box.addEventListener("change", updateSelectionSummary);
  });
  dialog.addEventListener("mousedown", (event) => {
    if (event.target === dialog) closeDialog(dialog);
  });
  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const selected = boxes()
      .filter((box) => box.checked)
      .map((box) => box.value);
    closeDialog(dialog);
    await window.dockerManagerActions?.cloneLocalInstance?.(containerId, {
      workspaceCategories: selected
    });
  });

  document.body.appendChild(dialog);
  updateSelectionSummary();
  window.setTimeout(() => {
    dialog.querySelector("[data-clone-submit]")?.focus();
  }, 0);
}

function closeLogsPanel() {
  const panel = document.getElementById("localInstanceLogsPanel");
  if (panel) panel.remove();
}

function logsCopyText(lines) {
  return (Array.isArray(lines) ? lines : [])
    .map((evt) => {
      const stream = evt?.stream === "stderr" ? "err" : "out";
      return `${stream} ${String(evt?.line || "")}`;
    })
    .join("\n");
}

function setLogsCopyState(backdrop, text, title = "No logs to copy") {
  if (backdrop) backdrop._dmLogsCopyText = text || "";
  const copyBtn = backdrop?.querySelector("[data-dm-logs-copy]");
  if (!copyBtn) return;
  const hasText = !!text;
  copyBtn.disabled = !hasText;
  copyBtn.title = hasText ? "Copy logs" : title;
  copyBtn.setAttribute("aria-label", copyBtn.title);
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to the selection-based copy path.
    }
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.left = "-1000px";
  textarea.style.top = "-1000px";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) throw new Error("copy failed");
}

async function copyLogs(backdrop) {
  const text = backdrop?._dmLogsCopyText || "";
  if (!text) return;
  try {
    await copyText(text);
    window.toastFrontendSuccess?.("Logs copied.", "Agent Zero", 2, "dm-local-instance-logs");
  } catch {
    window.toastFrontendError?.("Unable to copy logs.", "Agent Zero");
  }
}

function ensureLogsPanel(c) {
  const displayName = c?.instanceName || c?.containerName || c?.containerId?.slice(0, 12) || "this Instance";
  const existing = document.getElementById("localInstanceLogsPanel");
  if (existing) existing.remove();

  const backdrop = document.createElement("div");
  backdrop.id = "localInstanceLogsPanel";
  backdrop.className = "dm-logs-backdrop";
  backdrop.setAttribute("role", "presentation");
  backdrop.addEventListener("mousedown", (event) => {
    if (event.target === backdrop) closeLogsPanel();
  });

  const panel = document.createElement("section");
  panel.className = "dm-logs-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "false");
  panel.setAttribute("aria-labelledby", "localInstanceLogsTitle");

  const header = document.createElement("div");
  header.className = "dm-logs-header";

  const titleBlock = document.createElement("div");
  titleBlock.className = "dm-logs-title-block";
  const title = document.createElement("h3");
  title.id = "localInstanceLogsTitle";
  title.className = "dm-logs-title";
  title.textContent = `Logs of ${displayName}`;
  const meta = document.createElement("span");
  meta.className = "dm-logs-meta";
  titleBlock.append(title, meta);

  const actions = document.createElement("div");
  actions.className = "dm-logs-actions";
  const copyBtn = document.createElement("button");
  copyBtn.className = "button";
  copyBtn.type = "button";
  copyBtn.disabled = true;
  copyBtn.dataset.dmLogsCopy = "1";
  copyBtn.title = "No logs to copy";
  copyBtn.setAttribute("aria-label", "No logs to copy");
  copyBtn.textContent = "Copy";
  copyBtn.addEventListener("click", () => copyLogs(backdrop));

  const refreshBtn = document.createElement("button");
  refreshBtn.className = "button";
  refreshBtn.type = "button";
  refreshBtn.title = "Refresh logs";
  refreshBtn.textContent = "Refresh";
  refreshBtn.addEventListener("click", () => openLogsPanel(c));

  const closeBtn = document.createElement("button");
  closeBtn.className = "button dm-dialog-close";
  closeBtn.type = "button";
  closeBtn.title = "Close logs";
  closeBtn.setAttribute("aria-label", "Close logs");
  closeBtn.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">close</span>';
  closeBtn.addEventListener("click", closeLogsPanel);

  actions.appendChild(copyBtn);
  actions.appendChild(refreshBtn);
  actions.appendChild(closeBtn);
  header.appendChild(titleBlock);
  header.appendChild(actions);

  const body = document.createElement("div");
  body.className = "dm-logs-body";
  body.setAttribute("aria-live", "polite");

  panel.appendChild(header);
  panel.appendChild(body);
  backdrop.appendChild(panel);
  document.body.appendChild(backdrop);
  setLogsCopyState(backdrop, "");
  return backdrop;
}

function renderLogsLoading(backdrop) {
  const body = backdrop?.querySelector(".dm-logs-body");
  const meta = backdrop?.querySelector(".dm-logs-meta");
  setLogsCopyState(backdrop, "", "Logs are loading");
  if (meta) meta.textContent = "";
  if (!body) return;
  body.innerHTML = "";
  const state = document.createElement("div");
  state.className = "dm-logs-state";
  state.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">progress_activity</span><span>Loading logs…</span>';
  body.appendChild(state);
}

function renderLogsError(backdrop, message) {
  const body = backdrop?.querySelector(".dm-logs-body");
  const meta = backdrop?.querySelector(".dm-logs-meta");
  setLogsCopyState(backdrop, "", "No logs to copy");
  if (meta) meta.textContent = "";
  if (!body) return;
  body.innerHTML = "";
  const state = document.createElement("div");
  state.className = "dm-logs-state error";
  const icon = document.createElement("span");
  icon.className = "material-symbols-outlined";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = "error";
  const text = document.createElement("span");
  text.textContent = message || "Unable to load logs.";
  state.appendChild(icon);
  state.appendChild(text);
  body.appendChild(state);
}

function renderLogsResult(backdrop, result) {
  const body = backdrop?.querySelector(".dm-logs-body");
  const meta = backdrop?.querySelector(".dm-logs-meta");
  const lines = Array.isArray(result?.lines) ? result.lines : [];
  const copy = logsCopyText(lines);
  setLogsCopyState(backdrop, copy, "No logs to copy");

  if (meta) {
    const parts = [`${lines.length} line${lines.length === 1 ? "" : "s"}`];
    if (result?.fetchedAt) {
      const d = new Date(result.fetchedAt);
      if (!Number.isNaN(d.getTime())) parts.push(d.toLocaleTimeString());
    }
    meta.textContent = parts.join(" at ");
  }

  if (!body) return;
  body.innerHTML = "";
  if (!lines.length) {
    const state = document.createElement("div");
    state.className = "dm-logs-state";
    state.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">article</span><span>No logs yet.</span>';
    body.appendChild(state);
    return;
  }

  const list = document.createElement("div");
  list.className = "dm-log-lines";
  for (const evt of lines) {
    const row = document.createElement("div");
    row.className = `dm-log-line ${evt?.stream === "stderr" ? "stderr" : "stdout"}`;
    const stream = document.createElement("span");
    stream.className = "dm-log-stream";
    stream.textContent = evt?.stream === "stderr" ? "err" : "";
    const text = document.createElement("code");
    text.className = "dm-log-text";
    text.textContent = String(evt?.line || "");
    row.appendChild(stream);
    row.appendChild(text);
    list.appendChild(row);
  }
  body.appendChild(list);
  body.scrollTop = body.scrollHeight;
}

async function openLogsPanel(c) {
  const containerId = c?.containerId || "";
  if (!containerId) {
    window.toastFrontendError?.("Instance logs are not available.", "Agent Zero");
    return;
  }
  const seq = logsRequestSeq + 1;
  logsRequestSeq = seq;
  const backdrop = ensureLogsPanel(c);
  renderLogsLoading(backdrop);

  const result = await window.dockerManagerActions?.getLocalInstanceLogs?.(containerId, { maxLines: 500 });
  if (logsRequestSeq !== seq) return;
  if (!result) {
    renderLogsError(backdrop, "Unable to load logs.");
    return;
  }
  renderLogsResult(backdrop, result);
}

function bindActions() {
  bindCardMenuDismissal();
  const runtimeBtn = byId("runtimeSetupBtn");
  if (runtimeBtn && !runtimeBtn.dataset.bound) {
    runtimeBtn.dataset.bound = "1";
    runtimeBtn.addEventListener("click", () => window.dockerManagerActions?.openRuntimeSetup?.());
  }
  const createBtn = byId("createLocalInstanceBtn");
  if (createBtn && !createBtn.dataset.bound) {
    createBtn.dataset.bound = "1";
    createBtn.addEventListener("click", () => {
      openCreateLocalInstanceDialog(window.__dmLastState || {});
    });
  }
  const addBtn = byId("addRemoteInstanceBtn");
  if (addBtn && !addBtn.dataset.bound) {
    addBtn.dataset.bound = "1";
    addBtn.addEventListener("click", openAddRemoteInstanceDialog);
  }
}

function renderDockerInstance(list, c, state) {
  const operationRunning = isBlockingOperationRunning(state);
  const containerId = c?.containerId || "";
  const backgroundOperation = backgroundOperationForContainer(state, containerId);
  const containerOperationRunning = !!backgroundOperation;
  const displayName = c?.instanceName || c?.containerName || c?.containerId?.slice(0, 12) || "instance";
  const cliHost = localUiUrl(c?.uiUrl);
  const cliInstalled = state?.cli?.installed === true;
  const cliInstalling = state?.cli?.installing === true;
  const launcherCredentials = c?.launcherCredentials && typeof c.launcherCredentials === "object" ? c.launcherCredentials : null;
  const card = document.createElement("div");
  card.className = "dm-card";

  const versionModel = instanceVersionModel(c);
  const visual = createInstanceVisual(displayName, {
    ...versionModel,
    source: dockerInstanceRuntimeSummary(c),
    seed: containerId || displayName,
    color: c?.instanceColor || ""
  });

  const body = document.createElement("div");
  body.className = "dm-card-body";
  const title = document.createElement("div");
  title.className = "dm-card-title";
  title.textContent = [displayName, versionModel.version, versionModel.branch].filter(Boolean).join(", ");
  body.appendChild(title);

  body.appendChild(createCardMeta(c, c?.uiUrl));

  const footer = document.createElement("div");
  footer.className = "dm-card-footer";

  const statusEl = document.createElement("span");
  statusEl.className = "status";
  const st = (c?.state || "unknown").toLowerCase();
  if (backgroundOperation) {
    statusEl.classList.add("status-update");
    statusEl.textContent = backgroundOperationLabel(backgroundOperation);
  } else if (st === "running") {
    statusEl.classList.add("status-running");
    statusEl.textContent = "Running";
  } else if (st === "exited" || st === "stopped") {
    statusEl.classList.add("status-exited");
    statusEl.textContent = "Stopped";
  } else {
    statusEl.textContent = c?.state || "Unknown";
  }
  footer.appendChild(statusEl);

  const actions = document.createElement("div");
  actions.className = "dm-card-actions";
  const isRunning = st === "running";
  const canStartLocalInstance = !isRunning && !!containerId;
  const canStopStartingInstance = backgroundOperationCanStop(backgroundOperation);
  const powerMenuItem = instancePowerMenuConfig({
    isRunning,
    canStart: canStartLocalInstance,
    canStop: canStopStartingInstance,
    containerId,
    containerOperationRunning
  });
  const openLocalInstanceUi = (section = "") => {
    window.dockerManagerActions?.openInstanceUi?.({
      kind: "local",
      containerId: c?.containerId || "",
      title: displayName,
      color: c?.instanceColor || "",
      icon: c?.instanceIcon || "",
      section
    });
  };
  const updateModel = instanceUpdateModel(c, state);
  const openLocalInstanceUpdate = () => {
    if (isRunning) {
      openLocalInstanceUi("self-update");
      return;
    }
    window.dockerManagerActions?.startLocalInstance?.(containerId);
  };

  if (isRunning && !containerOperationRunning) {
    bindOpenableCardHeader(visual, openLocalInstanceUi, {
      title: "Open this instance",
      ariaLabel: `Open ${displayName}`
    });
  }

  if (updateModel.available && !canStopStartingInstance) {
    const updateBtn = document.createElement("button");
    updateBtn.className = "button";
    updateBtn.type = "button";
    updateBtn.textContent = "Update";
    updateBtn.disabled = !containerId || containerOperationRunning;
    updateBtn.title = isRunning
      ? `Open Agent Zero self update to ${updateModel.latestLabel || "the latest version"}`
      : "Start this instance before updating";
    updateBtn.addEventListener("click", openLocalInstanceUpdate);
    actions.appendChild(updateBtn);
  }

  if (canStopStartingInstance) {
    const stopBtn = document.createElement("button");
    stopBtn.className = "button cancel";
    stopBtn.type = "button";
    stopBtn.textContent = "Stop";
    stopBtn.title = "Stop this starting instance";
    stopBtn.addEventListener("click", () => {
      window.dockerManagerActions?.stopLocalInstance?.(containerId);
    });
    actions.appendChild(stopBtn);
  } else if (isRunning) {
    const openBtn = document.createElement("button");
    openBtn.className = "button confirm";
    openBtn.type = "button";
    openBtn.textContent = "Open UI";
    openBtn.disabled = containerOperationRunning;
    openBtn.title = containerOperationRunning ? "An action is already queued for this instance" : "Open this instance";
    openBtn.addEventListener("click", () => openLocalInstanceUi());
    actions.appendChild(openBtn);
  } else if (canStartLocalInstance && !updateModel.available) {
    const startBtn = document.createElement("button");
    startBtn.className = "button";
    startBtn.type = "button";
    startBtn.textContent = "Start";
    startBtn.disabled = containerOperationRunning;
    startBtn.addEventListener("click", () => {
      window.dockerManagerActions?.startLocalInstance?.(containerId);
    });
    actions.appendChild(startBtn);
  }

  const menu = createCardMenu([
    [
      menuButton("edit", "Rename", () => {
        openRenameInstanceDialog({
          title: "Rename Instance",
          currentName: displayName,
          onRename: (name) => window.dockerManagerActions?.renameLocalInstance?.(containerId, name)
        });
      }, {
        disabled: !containerId || containerOperationRunning,
        title: "Rename this instance"
      }),
      menuButton("palette", "Colour and icon", () => {
        openInstanceAppearanceDialog({
          title: "Colour and icon",
          currentColor: c?.instanceColor || "",
          currentIcon: c?.instanceIcon || "",
          favicon: window.__dmLastState?.instanceTabs?.tabs?.find((tab) => tab.containerId === containerId)?.favicon,
          onSave: (appearance) => window.dockerManagerActions?.setLocalInstanceAppearance?.(containerId, appearance)
        });
      }, {
        disabled: !containerId || backgroundOperation?.type === "delete_instance",
        title: "Choose this Instance colour and icon"
      }),
      menuButton("key", "Save credentials", () => {
        openInstanceCredentialsDialog({
          displayName,
          credentials: launcherCredentials,
          onSave: (credentials) => window.dockerManagerActions?.setLocalInstanceCredentials?.(containerId, credentials),
          onClear: () => window.dockerManagerActions?.clearLocalInstanceCredentials?.(containerId)
        });
      }, {
        disabled: !containerId || backgroundOperation?.type === "delete_instance",
        title: launcherCredentials?.saved
          ? "Update or clear saved credentials"
          : "Save credentials"
      })
    ],
    [
      workspaceStorageFolderAvailable(c) ? menuButton("folder_open", "Open workspace folder", () => {
        window.dockerManagerActions?.openLocalInstanceStorageFolder?.(containerId);
      }, {
        disabled: !containerId,
        title: "Open the persistent /a0/usr folder on this computer"
      }) : null,
      menuButton("archive", "Back up workspace", () => {
        window.dockerManagerActions?.backupLocalInstance?.(containerId);
      }, {
        disabled: !containerId || operationRunning || containerOperationRunning,
        title: "Save an Agent Zero backup zip from this instance"
      }),
      menuButton("upload_file", "Restore workspace", async () => {
        if (!window.confirm(`Restore a backup into ${displayName}?\n\nThis writes files into /a0/usr and can overwrite existing files. Restart Agent Zero afterward so restored settings fully load.`)) return;
        await window.dockerManagerActions?.restoreLocalInstance?.(containerId);
      }, {
        disabled: !containerId || operationRunning || containerOperationRunning,
        title: "Restore an Agent Zero backup zip into this instance"
      }),
      workspaceMigrationAvailable(c) ? menuButton("drive_file_move", "Make workspace persistent", async () => {
        if (!window.confirm(`Create persistent /a0/usr storage for ${displayName}?\n\nThe source container will be paused and resumed during the snapshot. Any running AI work stops and must be resumed manually.\n\nThe existing container will be kept until the persistent replacement starts successfully.`)) return;
        await window.dockerManagerActions?.migrateLocalInstanceStorage?.(containerId);
      }, {
        disabled: !containerId || operationRunning || containerOperationRunning,
        title: "Create persistent /a0/usr storage"
      }) : null,
      menuButton("content_copy", "Clone", () => {
        openCloneInstanceDialog(c);
      }, {
        disabled: !containerId || operationRunning || containerOperationRunning,
        title: "Clone this instance on open ports"
      })
    ],
    [
      menuButton("article", "See logs", () => {
        openLogsPanel(c);
      }, {
        disabled: !containerId,
        title: "See recent Docker logs"
      }),
      cliInstalled ? menuButton("terminal", "Open A0 CLI", () => {
        if (!cliInstalling) window.dockerManagerActions?.openCliTerminal?.({ host: cliHost, containerId });
      }, {
        disabled: cliInstalling || !isRunning || !cliHost || operationRunning || containerOperationRunning,
        title: cliInstalling
          ? "A0 CLI is being prepared"
          : !isRunning
            ? "Start this instance before opening A0 CLI"
            : cliHost
              ? "Choose a folder and open A0 CLI for this instance"
              : "A0 CLI requires a running local Web UI"
      }) : menuButton("download", "Install A0 CLI", () => {
        window.dockerManagerActions?.installCli?.();
      }, {
        disabled: cliInstalling,
        title: cliInstalling ? "A0 CLI is being prepared" : "Install A0 CLI on this computer"
      })
    ],
    [
      isRunning ? menuButton("restart_alt", "Restart", () => {
        window.dockerManagerActions?.restartLocalInstance?.(containerId);
      }, {
        disabled: !containerId || containerOperationRunning,
        title: containerOperationRunning ? "An action is already queued for this instance" : "Force restart this container"
      }) : null,
      menuButton(powerMenuItem.icon, powerMenuItem.label, () => {
        if (powerMenuItem.action === "start") {
          window.dockerManagerActions?.startLocalInstance?.(containerId);
          return;
        }
        window.dockerManagerActions?.stopLocalInstance?.(containerId);
      }, {
        disabled: powerMenuItem.disabled,
        title: powerMenuItem.title
      })
    ],
    [
      menuButton("delete", "Delete", async () => {
        openDeleteInstanceDialog({ instance: c, state });
      }, {
        danger: true,
        disabled: !containerId || containerOperationRunning,
        title: containerOperationRunning ? "An action is already queued for this instance" : "Delete this container"
      })
    ]
  ]);
  actions.appendChild(menu);

  footer.appendChild(actions);

  card.appendChild(visual);
  card.appendChild(body);
  card.appendChild(footer);
  list.appendChild(card);
}

function renderRemoteInstance(list, remote, state) {
  const operationRunning = isBlockingOperationRunning(state);
  const cloneTarget = localCloneTargetForRemote(remote, state?.containers);
  const displayName = remote?.name || "Remote instance";
  const launcherCredentials = remote?.launcherCredentials && typeof remote.launcherCredentials === "object" ? remote.launcherCredentials : null;
  const card = document.createElement("div");
  card.className = "dm-card";

  const versionModel = instanceVersionModel(remote);
  const visual = createInstanceVisual(displayName, {
    ...versionModel,
    source: dockerInstanceRuntimeSummary(remote),
    seed: remoteInstanceVisualSeed(remote),
    color: remote?.color || ""
  });

  const body = document.createElement("div");
  body.className = "dm-card-body";
  const title = document.createElement("div");
  title.className = "dm-card-title";
  title.textContent = [displayName, versionModel.version, versionModel.branch].filter(Boolean).join(", ");
  body.appendChild(title);

  body.appendChild(createCardMeta(remote, remote?.url));

  const footer = document.createElement("div");
  footer.className = "dm-card-footer";

  const statusEl = document.createElement("span");
  const remoteStatus = remoteInstanceStatusModel(remote);
  statusEl.className = `status ${remoteStatus.className}`;
  statusEl.textContent = remoteStatus.label;
  statusEl.title = remoteStatus.title;
  footer.appendChild(statusEl);

  const actions = document.createElement("div");
  actions.className = "dm-card-actions";
  const openRemoteInstanceUi = () => {
    window.dockerManagerActions?.openInstanceUi?.({ kind: "remote", instanceId: remote?.id || "" });
  };
  bindOpenableCardHeader(visual, openRemoteInstanceUi, {
    title: "Open this remote instance",
    ariaLabel: `Open ${displayName}`
  });

  const openBtn = document.createElement("button");
  openBtn.className = remoteStatus.className === "status-online" ? "button confirm" : "button";
  openBtn.type = "button";
  openBtn.textContent = "Open UI";
  openBtn.addEventListener("click", openRemoteInstanceUi);
  actions.appendChild(openBtn);

  const identityItems = [];
  identityItems.push(menuButton("edit", "Rename", () => {
    openRenameInstanceDialog({
      title: "Rename Instance",
      currentName: displayName,
      onRename: (name) => window.dockerManagerActions?.renameRemoteInstance?.(remote?.id || "", name)
    });
  }, {
    disabled: !remote?.id,
    title: "Rename this saved remote instance"
  }));
  identityItems.push(menuButton("palette", "Colour and icon", () => {
    openInstanceAppearanceDialog({
      title: "Colour and icon",
      currentColor: remote?.color || "",
      currentIcon: remote?.icon || "",
      favicon: window.__dmLastState?.instanceTabs?.tabs?.find((tab) => tab.instanceId === remote?.id)?.favicon,
      onSave: (appearance) => window.dockerManagerActions?.setRemoteInstanceAppearance?.(remote?.id || "", appearance)
    });
  }, {
    disabled: !remote?.id,
    title: "Choose this Instance colour and icon"
  }));
  identityItems.push(menuButton("key", "Save credentials", () => {
    openInstanceCredentialsDialog({
      displayName,
      credentials: launcherCredentials,
      onSave: (credentials) => window.dockerManagerActions?.setRemoteInstanceCredentials?.(remote?.id || "", credentials),
      onClear: () => window.dockerManagerActions?.clearRemoteInstanceCredentials?.(remote?.id || "")
    });
  }, {
    disabled: !remote?.id,
    title: launcherCredentials?.saved
      ? "Update or clear saved credentials"
      : "Save credentials"
  }));

  identityItems.push(menuButton("tune", "Configure", () => {
    openConfigureRemoteInstanceDialog(remote);
  }, {
    disabled: !remote?.id,
    title: "Edit this Instance"
  }));

  const toolItems = [];
  const cliMenu = remoteCliMenuConfig(remote, state);
  if (cliMenu) {
    toolItems.push(menuButton(cliMenu.icon, cliMenu.label, cliMenu.onSelect, {
      disabled: cliMenu.disabled,
      title: cliMenu.title
    }));
  } else {
    toolItems.push(menuButton("download", "Install A0 CLI", () => {
      window.dockerManagerActions?.installCli?.();
    }, {
      disabled: state?.cli?.installing === true,
      title: state?.cli?.installing === true
        ? "A0 CLI is being prepared"
        : "Install A0 CLI on this computer"
    }));
  }

  if (cloneTarget?.containerId) {
    toolItems.push(menuButton("content_copy", "Clone locally", () => {
      openCloneInstanceDialog({
        ...cloneTarget,
        instanceName: remote?.name || cloneTarget.instanceName || cloneTarget.containerName || displayName
      });
    }, {
      disabled: operationRunning,
      title: "Clone this local loopback instance on open ports"
    }));
  }

  const deleteItem = menuButton("delete", "Delete", async () => {
    openDeleteRemoteInstanceDialog(remote);
  }, {
    danger: true,
    disabled: !remote?.id,
    title: "Delete this saved remote instance"
  });

  const menu = createCardMenu([identityItems, toolItems, [deleteItem]]);
  actions.appendChild(menu);

  footer.appendChild(actions);

  card.appendChild(visual);
  card.appendChild(body);
  card.appendChild(footer);
  list.appendChild(card);
}

let lastLocalRenderKey = "";

function render(state) {
  const list = byId("localList");
  if (!list) return;
  const runtimeBtn = byId("runtimeSetupBtn");
  if (runtimeBtn) {
    // Without cards the page itself offers this, in its middle.
    runtimeBtn.hidden = !state?.stateLoaded || localRuntimeReady(state) || !!emptyInstancesStateModel(state);
    runtimeBtn.textContent = runtimeStopped(state) ? "Start runtime" : "Runtime Setup";
    runtimeBtn.disabled = isBlockingOperationRunning(state);
  }
  const renderKey = localCardsRenderKey(state);
  if (renderKey === lastLocalRenderKey) return;
  lastLocalRenderKey = renderKey;
  const createBtn = byId("createLocalInstanceBtn");
  if (createBtn) {
    const buttonModel = createLocalInstanceButtonModel(state);
    createBtn.disabled = !!buttonModel.disabled;
    createBtn.title = buttonModel.title || "";
  }
  const containers = Array.isArray(state?.containers) ? state.containers : [];
  const remoteInstances = Array.isArray(state?.remoteInstances) ? state.remoteInstances : [];
  logInstanceCardDiagnostics(containers, state);

  list.innerHTML = "";
  if (!containers.length && !remoteInstances.length) {
    renderEmptyInstances(list, state);
    return;
  }

  for (const c of containers) {
    renderDockerInstance(list, c, state);
  }
  for (const remote of remoteInstances) {
    renderRemoteInstance(list, remote, state);
  }
}

export {
  bindOpenableCardHeader,
  backgroundOperationCanStop,
  backgroundOperationLabel,
  computeCardMenuPlacement,
  deleteInstanceStorageModel,
  emptyInstancesStateModel,
  lastRanText,
  instancePowerMenuConfig,
  instanceUpdateModel,
  remoteInstanceStatusModel,
  remoteCliMenuConfig,
  dockerInstanceRuntimeSummary,
  instanceVersionModel,
  isBlockingOperationRunning,
  latestAvailableReleaseTag,
  localCardsRenderKey,
  openCardMenu,
  storageOpenButtonLabel,
  workspaceStorageFolderAvailable
};

window.addEventListener("dm:state", (e) => render(e.detail || {}));
bindActions();
if (window.__dmLastState) render(window.__dmLastState);
