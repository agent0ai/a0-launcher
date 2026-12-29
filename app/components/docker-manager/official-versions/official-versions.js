import { createVersionVisual } from "../card-visuals.js";
import { defaultInstanceName } from "../instance-defaults.js";
import { openRunInstanceDialog } from "../run-instance-dialog.js";
import { byId } from "../component-utils.js";
import { compareReleaseTags, compareVisibleChannels, isLatestEntry, isVisibleChannelEntry, isTestingEntry, normalizeDate, parseReleaseTagParts } from "../release-entries.js";

function fmtDate(v) {
  if (!v) return "";
  const n = Date.parse(v);
  if (!Number.isFinite(n)) return String(v);
  try { return new Date(n).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }); } catch { return String(v); }
}

function fmtSize(bytes) {
  if (!bytes || !Number.isFinite(Number(bytes))) return "";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let val = Number(bytes);
  while (val >= 1024 && i < units.length - 1) { val /= 1024; i++; }
  return `${val.toFixed(i > 1 ? 1 : 0)} ${units[i]}`;
}

function isHiddenEntry(entry) {
  return isTestingEntry(entry);
}

function isInstalledEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  return !!entry.isActive ||
    entry.availability === "installed" ||
    entry.availability === "update_available" ||
    entry.availability === "installing" ||
    !!entry.differsFromPublished;
}

function normalizeInstallFilter(value) {
  return value === "installed" ? "installed" : "all";
}

function filterInstallEntries(entries, filter = "all") {
  const source = Array.isArray(entries) ? entries : [];
  if (normalizeInstallFilter(filter) !== "installed") return source;
  return source.filter((entry) => isInstalledEntry(entry));
}

function releaseMatchBadgeLabel(tag) {
  return String(tag || "").trim().replace(/^v(?=\d)/i, "");
}

function isReleaseTag(entry) {
  return !!parseReleaseTagParts(entry?.tag);
}

function orderedEntries(entries) {
  return [...entries].sort((left, right) => {
    const channelCompare = compareVisibleChannels(left, right);
    if (channelCompare !== 0) return channelCompare;

    const leftTesting = isTestingEntry(left);
    const rightTesting = isTestingEntry(right);
    if (leftTesting && !rightTesting) return 1;
    if (!leftTesting && rightTesting) return -1;

    const leftIsRelease = isReleaseTag(left);
    const rightIsRelease = isReleaseTag(right);
    if (leftIsRelease && rightIsRelease) {
      const tagCompare = compareReleaseTags(left.tag, right.tag);
      if (tagCompare !== 0) return tagCompare;
      const leftDate = normalizeDate(left.publishedAt);
      const rightDate = normalizeDate(right.publishedAt);
      if (leftDate !== null && rightDate !== null && leftDate !== rightDate) return rightDate - leftDate;
      if (leftDate !== null && rightDate === null) return -1;
      if (leftDate === null && rightDate !== null) return 1;
      return (left.tag || "").localeCompare(right.tag || "", undefined, { numeric: true, sensitivity: "base" });
    }
    if (leftIsRelease && !rightIsRelease) return -1;
    if (!leftIsRelease && rightIsRelease) return 1;

    const leftDate = normalizeDate(left.publishedAt);
    const rightDate = normalizeDate(right.publishedAt);
    if (leftDate !== null && rightDate !== null && leftDate !== rightDate) return rightDate - leftDate;
    if (leftDate !== null && rightDate === null) return -1;
    if (leftDate === null && rightDate !== null) return 1;

    return (left.tag || "").localeCompare(right.tag || "", undefined, { numeric: true, sensitivity: "base" });
  });
}

function latestReleaseEntry(entries) {
  const releases = (Array.isArray(entries) ? entries : []).filter((entry) => isReleaseTag(entry));
  return releases.find((entry) => Array.isArray(entry.badges) && entry.badges.includes("latest")) || releases[0] || null;
}

// The date is about the image on the card: the one installed, or else the one to download.
function displayDateForEntry(entry, entries = []) {
  if (!entry) return null;
  if (entry.category === "local_build") return entry.builtAt ? { label: "Built", value: entry.builtAt } : null;

  let value = entry.publishedAt;
  if (!value && isVisibleChannelEntry(entry)) {
    const installed = canRemoveEntry(entry);
    const releaseTag = entry.matchedReleaseTag || (!installed && isLatestEntry(entry) ? latestReleaseEntry(entries)?.tag : "");
    value = entry.builtAt
      || (!installed && entry.updatedAt)
      || entries.find((candidate) => candidate?.tag === releaseTag)?.publishedAt;
  }
  return value ? { label: "Released", value } : null;
}

function metaPartsForEntry(entry, entries = []) {
  const parts = [];
  const date = displayDateForEntry(entry, entries);
  if (date?.value) parts.push(`${date.label} ${fmtDate(date.value)}`);
  if (entry?.sizeBytes) parts.push(fmtSize(entry.sizeBytes));

  if (isVisibleChannelEntry(entry)) return parts;

  if (entry?.imageRef) parts.unshift(entry.imageRef);
  if (entry?.matchHint) parts.push(entry.matchHint);
  if (entry?.digestHint) parts.push(entry.digestHint);
  return parts;
}

function buildInstallCatalogModel(entries) {
  const ordered = orderedEntries(Array.isArray(entries) ? entries : []);
  const channels = [];
  const other = [];
  const majorGroups = new Map();

  for (const entry of ordered) {
    if (isVisibleChannelEntry(entry)) {
      channels.push(entry);
      continue;
    }

    const parts = parseReleaseTagParts(entry?.tag);
    if (parts) {
      if (!majorGroups.has(parts.major)) majorGroups.set(parts.major, []);
      majorGroups.get(parts.major).push(entry);
      continue;
    }

    other.push(entry);
  }

  const groups = [...majorGroups.entries()]
    .sort((left, right) => right[0] - left[0])
    .map(([major, groupEntries], index) => ({
      major,
      title: `${major}.x`,
      entries: groupEntries,
      defaultOpen: false
    }));

  return {
    entries: ordered,
    channels,
    groups,
    other
  };
}

function normalizeVersionEntries(state) {
  const versions = Array.isArray(state?.versions) ? state.versions : [];
  const builtAt = new Map((Array.isArray(state?.images) ? state.images : [])
    .filter((image) => image?.isBackendImage && image.createdAt > 0)
    .map((image) => [image.tag, new Date(image.createdAt).toISOString()]));
  return versions.map((v) => ({
    tag: v?.id || "",
    title: v?.displayVersion || v?.id || "unknown",
    category: v?.category || "",
    availability: v?.availability || "available",
    installability: v?.installability || null,
    badges: Array.isArray(v?.channelBadges) ? v.channelBadges : [],
    isActive: !!v?.isActive,
    activeState: v?.activeState || null,
    publishedAt: v?.publishedAt || null,
    sizeBytes: v?.sizeBytes || null,
    matchHint: v?.matchHint || "",
    matchedReleaseTag: v?.matchedReleaseTag || "",
    publishedReleaseTag: v?.publishedReleaseTag || "",
    digestHint: v?.digestHint || "",
    differsFromPublished: !!v?.differsFromPublished,
    updatedAt: v?.updatedAt || null,
    builtAt: builtAt.get(v?.id) || null
  })).filter((entry) => entry.tag);
}

function statusForEntry(entry) {
  if (entry.isActive) {
    return {
      className: "status-active",
      label: entry.activeState === "running" ? "Running" : "Active"
    };
  }

  if (entry.availability === "installing") {
    return { className: "status-installed", label: "Working" };
  }

  if (isInstalledEntry(entry)) {
    return { className: "status-installed", label: "Installed" };
  }

  if (entry.installability === "not_yet_available") {
    return { className: "status-unavailable", label: "Not ready" };
  }

  return { className: "status-available", label: "Available" };
}

function actionForEntry(entry, state) {
  return actionsForEntry(entry, state)[0] || null;
}

function actionsForEntry(entry, state) {
  if (entry.availability === "installing") return [];

  if (state?.dockerAvailable === false && state?.runtime?.state !== "ready") {
    return [{
      label: "Runtime Setup",
      className: "button",
      handler: () => window.dockerManagerActions?.openRuntimeSetup?.()
    }];
  }

  if (entry.availability === "installed" || entry.availability === "update_available" || entry.differsFromPublished) {
    return [{
      label: "Run",
      className: "button confirm",
      handler: () => openRunInstanceDialog({ entry, state })
    }];
  }

  if (entry.installability === "not_yet_available") {
    return [{
      label: "Not ready",
      className: "button",
      disabled: true,
      handler: () => {}
    }];
  }

  return [{
    label: "Install",
    className: "button confirm",
    handler: () => window.dockerManagerActions?.installOrSync?.(entry.tag)
  }];
}

function canRemoveEntry(entry) {
  if (!entry || entry.isBackendImage === false || entry.availability === "installing") return false;
  return entry.availability === "installed" || entry.availability === "update_available" || !!entry.differsFromPublished;
}

function confirmRemoveInstall(entry) {
  const label = entry?.title || entry?.tag || "this version";
  return window.confirm(
    `Remove ${label} from Versions?\n\nDocker will refuse if any Instance still uses this image. Delete those Instances first, then remove the version.`
  );
}

function isAwaitingFirstInventory(state, entries) {
  return !state?.stateLoaded || (!!state?.loading && !entries.length);
}

const versionGroupOpenState = new Map();
let currentInstallFilter = "all";
let lastInstallRenderKey = "";

function installCardsRenderKey(state = {}, filter = currentInstallFilter) {
  return JSON.stringify({
    loading: !!state?.loading,
    stateLoaded: !!state?.stateLoaded,
    dockerAvailable: state?.dockerAvailable,
    runtimeState: state?.runtime?.state,
    filter: normalizeInstallFilter(filter),
    images: Array.isArray(state?.images) ? state.images : [],
    versions: Array.isArray(state?.versions) ? state.versions : []
  });
}

function setInstallFilter(value) {
  const next = normalizeInstallFilter(value);
  if (currentInstallFilter === next) return;
  currentInstallFilter = next;
  render(window.__dmLastState || {});
}

function syncInstallFilterControls() {
  const filter = byId("officialInstallFilter");
  if (!filter) return;
  filter.querySelectorAll("[data-install-filter]").forEach((button) => {
    const selected = normalizeInstallFilter(button.dataset.installFilter) === currentInstallFilter;
    button.classList.toggle("is-active", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
}

function bindInstallFilterControls() {
  const filter = byId("officialInstallFilter");
  if (!filter || filter.dataset.bound === "true") return;
  filter.dataset.bound = "true";
  filter.addEventListener("click", (event) => {
    const button = event.target?.closest?.("[data-install-filter]");
    if (!button || !filter.contains(button)) return;
    setInstallFilter(button.dataset.installFilter);
  });
}

function renderEntryCard(entry, state, entries) {
  const card = document.createElement("div");
  card.className = "dm-card";

  const visual = createVersionVisual(entry.title || entry.tag, { seed: entry.tag || entry.title });

  const body = document.createElement("div");
  body.className = "dm-card-body";
  const title = document.createElement("div");
  title.className = "dm-card-title";
  title.textContent = entry.tag === "v3" ? "v3 - testing" : entry.title;
  for (const badgeName of entry.badges || []) {
    const badge = document.createElement("span");
    badge.className = `badge badge-${badgeName}`;
    badge.textContent = badgeName;
    title.appendChild(badge);
  }
  if (entry.category === "local_build") {
    const badge = document.createElement("span");
    badge.className = "badge badge-canonical";
    badge.textContent = "local";
    title.appendChild(badge);
  }
  if (isVisibleChannelEntry(entry) && entry.matchedReleaseTag) {
    const badge = document.createElement("span");
    badge.className = "badge badge-release-match";
    badge.textContent = releaseMatchBadgeLabel(entry.matchedReleaseTag);
    title.appendChild(badge);
  }
  if (!title.children.length && title.textContent === visual.textContent) {
    title.classList.add("is-redundant");
  }
  body.appendChild(title);

  const meta = document.createElement("div");
  meta.className = "dm-card-meta";
  const parts = metaPartsForEntry(entry, entries);
  meta.textContent = parts.join(" · ");
  body.appendChild(meta);

  const footer = document.createElement("div");
  footer.className = "dm-card-footer";

  const status = statusForEntry(entry);
  if (status) {
    const statusEl = document.createElement("span");
    statusEl.className = "status";
    statusEl.classList.add(status.className);
    statusEl.textContent = status.label;
    footer.appendChild(statusEl);
  }

  const actions = document.createElement("div");
  actions.className = "dm-card-actions";

  const cardActions = actionsForEntry(entry, state) || [];
  for (const action of cardActions) {
    const actionBtn = document.createElement("button");
    actionBtn.className = action.className;
    actionBtn.type = "button";
    actionBtn.textContent = action.label;
    actionBtn.disabled = !!action.disabled;
    actionBtn.addEventListener("click", action.handler);
    actions.appendChild(actionBtn);
  }

  if (canRemoveEntry(entry)) {
    const removeBtn = document.createElement("button");
    removeBtn.className = "button cancel dm-icon-button";
    removeBtn.type = "button";
    removeBtn.title = "Remove version";
    removeBtn.setAttribute("aria-label", `Remove ${entry.title || entry.tag} version`);
    removeBtn.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">delete</span>';
    removeBtn.addEventListener("click", () => {
      if (!confirmRemoveInstall(entry)) return;
      window.dockerManagerActions?.removeInstalledImage?.(entry.tag);
    });
    actions.appendChild(removeBtn);
  }

  footer.appendChild(actions);

  card.appendChild(visual);
  card.appendChild(body);
  card.appendChild(footer);
  return card;
}

function appendVersionGroup(list, group, state, entries) {
  const key = `major:${group.major}`;
  const details = document.createElement("details");
  details.className = "dm-version-group";
  const storedOpen = versionGroupOpenState.get(key);
  details.open = typeof storedOpen === "boolean" ? storedOpen : group.defaultOpen;

  const summary = document.createElement("summary");
  summary.className = "dm-version-group-summary";

  const title = document.createElement("span");
  title.className = "dm-version-group-title";
  title.textContent = group.title;
  summary.appendChild(title);

  const count = document.createElement("span");
  count.className = "dm-version-group-count";
  count.textContent = `${group.entries.length} ${group.entries.length === 1 ? "version" : "versions"}`;
  summary.appendChild(count);

  const icon = document.createElement("span");
  icon.className = "material-symbols-outlined dm-version-group-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = "expand_more";
  summary.appendChild(icon);

  const groupGrid = document.createElement("div");
  groupGrid.className = "dm-cards-grid dm-version-group-grid";
  for (const entry of group.entries) {
    groupGrid.appendChild(renderEntryCard(entry, state, entries));
  }

  details.addEventListener("toggle", () => {
    versionGroupOpenState.set(key, details.open);
  });

  details.appendChild(summary);
  details.appendChild(groupGrid);
  list.appendChild(details);
}

function render(state) {
  const subtitle = byId("officialSubtitle");
  const list = byId("officialList");
  if (!list) return;
  const renderKey = installCardsRenderKey(state);
  if (renderKey === lastInstallRenderKey) return;
  lastInstallRenderKey = renderKey;

  bindInstallFilterControls();
  syncInstallFilterControls();

  const allEntries = orderedEntries(normalizeVersionEntries(state).filter((entry) => !isHiddenEntry(entry)));
  const filteredEntries = filterInstallEntries(allEntries, currentInstallFilter);
  const catalog = buildInstallCatalogModel(filteredEntries);
  const entries = catalog.entries;
  const installedCount = allEntries.filter((entry) => isInstalledEntry(entry)).length;
  const availableCount = allEntries.filter((entry) => entry.availability === "available").length;
  const awaitingFirstInventory = isAwaitingFirstInventory(state, allEntries);
  if (subtitle) {
    subtitle.textContent = awaitingFirstInventory
      ? "Checking versions..."
      : allEntries.length
      ? `${installedCount} installed, ${availableCount} available`
      : "0 versions detected";
  }

  list.innerHTML = "";
  if (awaitingFirstInventory) {
    list.innerHTML = '<div class="dm-empty">Checking Agent Zero releases...</div>';
    return;
  }

  if (!entries.length) {
    const empty = document.createElement("div");
    empty.className = "dm-empty";
    empty.textContent = "No versions installed yet.";
    if (!allEntries.length) {
      empty.textContent = "The list of versions could not be loaded.";
      const retry = document.createElement("button");
      retry.className = "button";
      retry.type = "button";
      retry.textContent = "Try again";
      retry.addEventListener("click", () => window.dockerManagerActions?.refresh?.());
      empty.appendChild(retry);
    }
    list.appendChild(empty);
    return;
  }

  for (const entry of catalog.channels) {
    list.appendChild(renderEntryCard(entry, state, entries));
  }

  for (const group of catalog.groups) {
    appendVersionGroup(list, group, state, entries);
  }

  for (const entry of catalog.other) {
    list.appendChild(renderEntryCard(entry, state, entries));
  }
}

export {
  actionForEntry,
  actionsForEntry,
  buildInstallCatalogModel,
  canRemoveEntry,
  defaultInstanceName,
  displayDateForEntry,
  filterInstallEntries,
  installCardsRenderKey,
  isInstalledEntry,
  metaPartsForEntry,
  normalizeVersionEntries,
  releaseMatchBadgeLabel,
  statusForEntry
};

window.addEventListener("dm:state", (e) => render(e.detail || {}));
if (window.__dmLastState) render(window.__dmLastState);
