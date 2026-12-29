import { defaultInstanceName } from "../instance-defaults.js";
import { byId, compactText, fmtBytes, formatDockerFlavor } from "../component-utils.js";

const DEFAULT_IMAGE = "agent0ai/agent-zero";
const DEFAULT_TAG = "latest";
const DEFAULT_PORTS = "0:80";
const ADVANCED_TAB_KEY = "dm-advanced-active-tab";
const ADVANCED_TABS = ["developer", "diagnostics", "storage"];

let lastState = window.__dmLastState || {};
let developerEditor = null;
let editorChangeMuted = false;
let editorRetryTimer = 0;
let activeFileName = "";
let lastDeveloperProgressKey = "";
let project = { token: "", name: "", files: [], warnings: [] };

function splitImageTag(imageValue, tagValue) {
  let image = compactText(imageValue, DEFAULT_IMAGE);
  let tag = compactText(tagValue, "");
  const lastSlash = image.lastIndexOf("/");
  const lastColon = image.lastIndexOf(":");
  let embeddedTag = "";
  if (!tag && lastColon > lastSlash) {
    embeddedTag = image.slice(lastColon + 1).trim();
    image = image.slice(0, lastColon).trim();
  } else if (lastColon > lastSlash) {
    image = image.slice(0, lastColon).trim();
  }
  return {
    image: image || DEFAULT_IMAGE,
    tag: normalizeTagForImage(image || DEFAULT_IMAGE, tag || embeddedTag || DEFAULT_TAG)
  };
}

function normalizeTagForImage(image, tag) {
  const text = compactText(tag, DEFAULT_TAG);
  if (compactText(image, DEFAULT_IMAGE).toLowerCase() === DEFAULT_IMAGE && /^\d+\.\d+(?:\.\d+)?$/.test(text)) return `v${text}`;
  return text;
}

function embeddedImageTag(value) {
  const image = compactText(value, "");
  const lastSlash = image.lastIndexOf("/");
  const lastColon = image.lastIndexOf(":");
  if (lastColon <= lastSlash) return null;
  return {
    image: image.slice(0, lastColon).trim(),
    tag: image.slice(lastColon + 1).trim()
  };
}

function sanitizeName(value, fallback = "agent-zero-dev") {
  const cleaned = String(value || "")
    .trim()
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, 64);
  return cleaned || fallback;
}

function serviceName(value) {
  return String(value || "agent-zero-dev")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, 48) || "agent-zero-dev";
}

function yamlQuote(value) {
  return `"${String(value || "").replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

function lines(value) {
  return String(value || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

function portTokens(value) {
  return String(value || "")
    .split(/[\s,]+/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function validAdvancedTab(tab) {
  return ADVANCED_TABS.includes(tab) ? tab : "developer";
}

function getAdvancedTab() {
  try {
    return validAdvancedTab(sessionStorage.getItem(ADVANCED_TAB_KEY));
  } catch {
    return "developer";
  }
}

function setStoredAdvancedTab(tab) {
  try {
    sessionStorage.setItem(ADVANCED_TAB_KEY, validAdvancedTab(tab));
  } catch {
    // Session storage may be unavailable in constrained browser contexts.
  }
}

function applyAdvancedTab(tab, { persist = true, focus = false } = {}) {
  const activeTab = validAdvancedTab(tab);
  if (persist) setStoredAdvancedTab(activeTab);

  document.querySelectorAll(".dm-advanced-tab").forEach((button) => {
    const selected = button.dataset.advancedTab === activeTab;
    button.classList.toggle("is-active", selected);
    button.setAttribute("aria-selected", selected ? "true" : "false");
    button.tabIndex = selected ? 0 : -1;
    if (selected && focus) button.focus();
  });

  document.querySelectorAll(".dm-advanced-tab-panel").forEach((panel) => {
    const selected = panel.dataset.advancedPanel === activeTab;
    panel.classList.toggle("is-active", selected);
    panel.hidden = !selected;
  });
  if (activeTab === "developer") window.setTimeout(() => developerEditor?.resize?.(), 0);
}

function bindAdvancedTabs() {
  const buttons = Array.from(document.querySelectorAll(".dm-advanced-tab"));
  if (!buttons.length) return;

  buttons.forEach((button, index) => {
    if (button.dataset.dmTabBound) return;
    button.dataset.dmTabBound = "1";
    button.addEventListener("click", () => applyAdvancedTab(button.dataset.advancedTab));
    button.addEventListener("keydown", (event) => {
      const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      if (!step) return;
      event.preventDefault();
      const nextIndex = (index + step + buttons.length) % buttons.length;
      applyAdvancedTab(buttons[nextIndex]?.dataset.advancedTab, { focus: true });
    });
  });

  applyAdvancedTab(getAdvancedTab(), { persist: false });
}

function readImagePair() {
  const imageInput = byId("advancedImageInput");
  const tagInput = byId("advancedTagInput");
  const imageValue = imageInput?.value || DEFAULT_IMAGE;
  const tagValue = embeddedImageTag(imageValue)?.tag && tagInput?.dataset.dirty !== "1" ? "" : tagInput?.value || "";
  return splitImageTag(imageValue, tagValue);
}

function readQuickRunForm() {
  const pair = readImagePair();
  const name = sanitizeName(byId("advancedInstanceNameInput")?.value || defaultInstanceName(pair.tag, lastState));
  return {
    image: pair.image,
    tag: pair.tag,
    imageRef: `${pair.image}:${pair.tag}`,
    instanceName: name,
    pull: byId("advancedPullToggle")?.checked !== false,
    portsRaw: byId("advancedPortsInput")?.value || DEFAULT_PORTS,
    envRaw: byId("advancedEnvInput")?.value || "",
    mountsRaw: byId("advancedMountsInput")?.value || ""
  };
}

function buildComposeYaml(form) {
  const svc = serviceName(form.instanceName);
  const out = [
    "name: a0-developer",
    "services:",
    `  ${svc}:`,
    `    image: ${yamlQuote(form.imageRef)}`,
    `    container_name: ${yamlQuote(form.instanceName)}`
  ];

  if (form.pull) out.push("    pull_policy: always");

  const ports = portTokens(form.portsRaw || DEFAULT_PORTS);
  if (ports.length) {
    out.push("    ports:");
    for (const port of ports) out.push(`      - ${yamlQuote(port)}`);
  }

  const env = lines(form.envRaw);
  if (env.length) {
    out.push("    environment:");
    for (const entry of env) out.push(`      - ${yamlQuote(entry)}`);
  }

  const mounts = lines(form.mountsRaw);
  if (mounts.length) {
    out.push("    volumes:");
    for (const mount of mounts) out.push(`      - ${yamlQuote(mount)}`);
  }

  return `${out.join("\n")}\n`;
}

function syncDefaultName() {
  const nameInput = byId("advancedInstanceNameInput");
  if (!nameInput || nameInput.dataset.dirty) return;
  const pair = readImagePair();
  nameInput.value = defaultInstanceName(pair.tag, lastState);
}

function syncEmbeddedTagFromImage() {
  const imageInput = byId("advancedImageInput");
  const tagInput = byId("advancedTagInput");
  const split = embeddedImageTag(imageInput?.value || "");
  if (!split?.image || !split?.tag || !imageInput || !tagInput || tagInput.dataset.dirty) return;
  imageInput.value = split.image;
  tagInput.value = normalizeTagForImage(split.image, split.tag);
}

function setInitialFormValues() {
  const imageInput = byId("advancedImageInput");
  const tagInput = byId("advancedTagInput");
  const portsInput = byId("advancedPortsInput");
  const nameInput = byId("advancedInstanceNameInput");

  if (imageInput && !imageInput.value) imageInput.value = DEFAULT_IMAGE;
  if (tagInput && !tagInput.value) tagInput.value = DEFAULT_TAG;
  if (portsInput && !portsInput.value) portsInput.value = DEFAULT_PORTS;
  if (nameInput && !nameInput.value) nameInput.value = defaultInstanceName(DEFAULT_TAG, lastState);
}

function developerFileKind(name) {
  const value = String(name || "").trim();
  if (/\.ya?ml$/i.test(value)) return "compose";
  if (/^(?:Dockerfile|Containerfile)(?:[._-][A-Za-z0-9_-]+)*$/i.test(value)) return "dockerfile";
  if (value === ".dockerignore") return "dockerignore";
  if (value === ".env.example") return "env_example";
  return "";
}

function activeFile() {
  return project.files.find((file) => file.name === activeFileName) || null;
}

function composeFile() {
  const active = activeFile();
  return active?.kind === "compose" ? active : project.files.find((file) => file.kind === "compose") || null;
}

function syncActiveFileFromEditor() {
  const file = activeFile();
  if (file && developerEditor) file.content = developerEditor.getValue();
}

function fileIsDirty(file) {
  return !!file && file.content !== file.savedContent;
}

function hasDirtyFiles() {
  syncActiveFileFromEditor();
  return project.files.some(fileIsDirty);
}

function editorMode(file) {
  if (file?.kind === "compose") return "ace/mode/yaml";
  if (file?.kind === "dockerfile") return "ace/mode/dockerfile";
  if (file?.kind === "dockerignore") return "ace/mode/gitignore";
  if (file?.kind === "env_example") return "ace/mode/sh";
  return "ace/mode/text";
}

function initDeveloperEditor() {
  if (developerEditor) return true;
  if (!window.ace || !byId("developerEditor")) {
    window.clearTimeout(editorRetryTimer);
    editorRetryTimer = window.setTimeout(initDeveloperEditor, 50);
    return false;
  }
  window.ace.config.set("basePath", "a0ui/vendor/ace-min");
  developerEditor = window.ace.edit("developerEditor");
  developerEditor.setTheme("ace/theme/github_dark");
  developerEditor.setOptions({
    fontSize: "13px",
    showPrintMargin: false,
    tabSize: 2,
    useSoftTabs: true,
    wrap: false
  });
  developerEditor.session.setUseWorker(false);
  developerEditor.on("change", () => {
    if (editorChangeMuted) return;
    const file = activeFile();
    if (!file) return;
    file.content = developerEditor.getValue();
    renderFileTabs();
    updateActionState();
  });
  developerEditor.commands.addCommand({
    name: "saveDeveloperFile",
    bindKey: { win: "Ctrl-S", mac: "Command-S" },
    exec: () => { void saveActiveDeveloperFile(); }
  });
  renderDeveloperEditor();
  return true;
}

function setOutput(text, tone = "") {
  const output = byId("developerOutputText");
  if (output) {
    output.textContent = String(text || "");
    output.classList.toggle("is-error", tone === "error");
  }
}

function renderFileTabs() {
  const tabs = byId("developerFileTabs");
  if (!tabs) return;
  tabs.innerHTML = "";
  for (const file of project.files) {
    const button = document.createElement("button");
    const selected = file.name === activeFileName;
    button.type = "button";
    button.className = `dm-developer-file-tab${selected ? " is-active" : ""}`;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-selected", selected ? "true" : "false");
    button.title = file.name;
    const name = document.createElement("span");
    name.textContent = file.name;
    button.appendChild(name);
    if (fileIsDirty(file)) {
      const dirty = document.createElement("span");
      dirty.className = "dm-developer-file-dirty";
      dirty.textContent = "●";
      dirty.setAttribute("aria-label", "Unsaved");
      button.appendChild(dirty);
    }
    button.addEventListener("click", () => setActiveDeveloperFile(file.name));
    tabs.appendChild(button);
  }
}

function renderDeveloperEditor() {
  const file = activeFile();
  const editorEl = byId("developerEditor");
  if (editorEl) editorEl.hidden = !file;
  if (!developerEditor || !file) return;
  editorChangeMuted = true;
  developerEditor.session.setMode(editorMode(file));
  developerEditor.setValue(file.content, -1);
  developerEditor.clearSelection();
  editorChangeMuted = false;
  window.setTimeout(() => developerEditor.resize(), 0);
}

function setActiveDeveloperFile(fileName) {
  syncActiveFileFromEditor();
  activeFileName = project.files.some((file) => file.name === fileName) ? fileName : "";
  renderFileTabs();
  renderDeveloperEditor();
  updateActionState();
}

function defaultDeveloperImageTag() {
  const name = String(project.name || "a0-developer")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "") || "a0-developer";
  return `${name}:latest`;
}

// Without a project there is one thing to do, so the workbench stays away and the
// same project buttons sit under the invitation instead of beside the name.
function renderProject() {
  const open = !!project.token;
  const head = byId("developerProjectHead");
  const empty = byId("developerEmpty");
  const toolbar = byId("developerToolbar");
  if (head && empty && toolbar) {
    head.hidden = !open;
    empty.hidden = open;
    byId("developerWorkbench").hidden = !open;
    byId("developerProjectName").textContent = project.name;
    byId("openDeveloperProjectBtn").classList.toggle("confirm", !open);
    (open ? head : empty).appendChild(toolbar);
  }
  const tagInput = byId("developerImageTagInput");
  if (tagInput && tagInput.dataset.project !== project.token) {
    tagInput.value = defaultDeveloperImageTag();
    tagInput.dataset.project = project.token;
  }
  renderFileTabs();
  renderDeveloperEditor();
  updateActionState();
}

function loadProject(result) {
  const files = Array.isArray(result?.files) ? result.files : [];
  project = {
    token: typeof result?.token === "string" ? result.token : "",
    name: typeof result?.name === "string" ? result.name : "",
    files: files.map((file) => {
      const content = typeof file?.content === "string" ? file.content : "";
      return {
        name: String(file?.name || ""),
        kind: developerFileKind(file?.name),
        content,
        savedContent: content
      };
    }).filter((file) => file.name && file.kind),
    warnings: Array.isArray(result?.warnings) ? result.warnings : []
  };
  activeFileName = project.files.some((file) => file.name === result?.selectedFile)
    ? result.selectedFile
    : project.files[0]?.name || "";
  renderProject();
  if (project.warnings.length) setOutput(project.warnings.join("\n"), "error");
  else setOutput(project.files.length ? "" : "This folder has no Docker file yet. Create one to begin.");
}

function updateActionState() {
  const operationRunning = lastState?.progress?.status === "running";
  const file = activeFile();
  const compose = composeFile();
  const actionable = file?.kind === "compose" || file?.kind === "dockerfile";
  const setDisabled = (id, disabled) => { const button = byId(id); if (button) button.disabled = !!disabled; };
  const setVisible = (id, visible) => { const button = byId(id); if (button) button.hidden = !visible; };
  setDisabled("runCustomImageBtn", operationRunning);
  setVisible("saveDeveloperFileBtn", !!project.token && !!file && fileIsDirty(file));
  setDisabled("saveDeveloperFileBtn", operationRunning);
  setVisible("exportDeveloperFileBtn", !!file);
  setDisabled("exportDeveloperFileBtn", operationRunning);
  for (const id of ["validateDeveloperProjectBtn", "buildDeveloperProjectBtn"]) {
    setVisible(id, !!project.token && actionable);
    setDisabled(id, operationRunning);
  }
  for (const id of ["upDeveloperProjectBtn", "stopDeveloperProjectBtn", "logsDeveloperProjectBtn", "downDeveloperProjectBtn"]) {
    setVisible(id, !!project.token && !!compose);
    setDisabled(id, operationRunning);
  }
  const tagField = byId("developerImageTagField");
  if (tagField) tagField.hidden = file?.kind !== "dockerfile";
  // Compose projects start; a lone Dockerfile can only be built.
  byId("buildDeveloperProjectBtn")?.classList.toggle("confirm", !compose);
}

async function openDeveloperProject(mode = "folder") {
  if (hasDirtyFiles() && !window.confirm("Discard unsaved Docker project changes?")) return false;
  const result = await window.dockerManagerActions?.openDeveloperProject?.(mode);
  if (!result || result.canceled) return false;
  loadProject(result);
  return true;
}

async function createDeveloperFile(kind) {
  if (!project.token && !(await openDeveloperProject("folder"))) return;
  const name = kind === "compose" ? "compose.yaml" : "Dockerfile";
  const existing = project.files.find((file) => file.name === name);
  if (existing) return setActiveDeveloperFile(existing.name);
  const content = kind === "compose"
    ? buildComposeYaml(readQuickRunForm())
    : `FROM ${DEFAULT_IMAGE}:${DEFAULT_TAG}\n\n# Add image customizations here.\n`;
  project.files.push({ name, kind, content, savedContent: null });
  setActiveDeveloperFile(name);
  setOutput(`${name} created. Save it before running Docker.`);
}

async function saveDeveloperFile(file) {
  if (!project.token || !file) return false;
  if (file.name === activeFileName) syncActiveFileFromEditor();
  if (!fileIsDirty(file)) return true;
  const result = await window.dockerManagerActions?.saveDeveloperProjectFile?.({
    projectToken: project.token,
    fileName: file.name,
    content: file.content
  });
  if (!result) return false;
  file.savedContent = file.content;
  renderFileTabs();
  updateActionState();
  return true;
}

async function saveActiveDeveloperFile() {
  const file = activeFile();
  if (!(await saveDeveloperFile(file))) return false;
  window.toastFrontendSuccess?.(`${file.name} saved.`, "Docker workspace", 2, "dm-developer-save");
  return true;
}

async function saveDirtyDeveloperFiles() {
  syncActiveFileFromEditor();
  for (const file of project.files.filter(fileIsDirty)) {
    if (!(await saveDeveloperFile(file))) return false;
  }
  return true;
}

async function exportActiveDeveloperFile() {
  syncActiveFileFromEditor();
  const file = activeFile();
  if (!file) return;
  const result = await window.dockerManagerActions?.exportDeveloperFile?.({ fileName: file.name, content: file.content });
  if (!result || result.canceled) return;
  window.toastFrontendSuccess?.(`${result.name || file.name} exported.`, "Docker workspace", 2, "dm-developer-export");
}

function actionFile(action) {
  if (["up", "stop", "down", "logs"].includes(action)) return composeFile();
  const file = activeFile();
  return file?.kind === "compose" || file?.kind === "dockerfile" ? file : null;
}

async function inspectDeveloperProject(action) {
  const file = actionFile(action);
  if (!file || !(await saveDirtyDeveloperFiles())) return;
  setOutput(action === "logs" ? "Loading logs…" : `Validating ${file.name}…`);
  const result = await window.dockerManagerActions?.inspectDeveloperProject?.({
    projectToken: project.token,
    fileName: file.name,
    action
  });
  if (!result) {
    setOutput(`${action === "logs" ? "Log request" : "Validation"} failed.`, "error");
    return;
  }
  setOutput(result.output);
}

function confirmDeveloperAction(action) {
  if (action === "build") {
    return window.confirm(`Build ${project.name}? Dockerfiles can run commands and send this project folder to the selected Docker runtime.`);
  }
  if (action === "up") {
    return window.confirm(`Start ${project.name}? Compose can access host paths and use the permissions declared in the project.`);
  }
  if (action === "down") {
    return window.confirm(`Take ${project.name} down? Project containers and networks will be removed. Storage volumes are kept.`);
  }
  return true;
}

async function runDeveloperProject(action) {
  const file = actionFile(action);
  if (!file || !confirmDeveloperAction(action) || !(await saveDirtyDeveloperFiles())) return;
  const result = await window.dockerManagerActions?.runDeveloperProject?.({
    projectToken: project.token,
    fileName: file.name,
    action,
    imageTag: byId("developerImageTagInput")?.value || ""
  });
  if (!result?.opId) {
    setOutput("Docker project action was not started.", "error");
    return;
  }
  setOutput(`${action === "build" ? "Build" : action === "up" ? "Start" : action === "stop" ? "Stop" : "Take down"} requested.`);
}

function renderDeveloperProgress(state) {
  const progress = state?.progress;
  if (progress?.type !== "developer_project" || !progress?.opId) return;
  const key = `${progress.opId}:${progress.status}:${progress.developerOutput || progress.detail || progress.message || ""}`;
  if (key === lastDeveloperProgressKey) return;
  lastDeveloperProgressKey = key;
  const tone = progress.status === "failed" ? "error" : "";
  setOutput(progress.developerOutput || progress.detail || progress.message || "Working…", tone);
}

async function runCustomImage() {
  const form = readQuickRunForm();
  const ok = await window.dockerManagerActions?.runCustomImage?.({
    image: form.image,
    tag: form.tag,
    instanceName: form.instanceName,
    portMappings: form.portsRaw,
    envText: form.envRaw,
    mountsText: form.mountsRaw,
    pull: form.pull
  });
  if (ok === false) updateActionState();
}

function displayText(value, fallback = "Unknown") {
  const text = String(value ?? "").trim();
  return text || fallback;
}

function yesNo(value) {
  if (value === true) return "Yes";
  if (value === false) return "No";
  return "Unknown";
}

function formatHost(value, fallback = "Default Docker host") {
  const text = String(value || "").trim();
  return text || fallback;
}

function formatRuntimeCount(value) {
  const n = Number(value);
  return Number.isFinite(n) ? String(Math.floor(n)) : "Unknown";
}

function formatCpuCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "Unknown";
  return `${Math.floor(n)} CPU${Math.floor(n) === 1 ? "" : "s"}`;
}

function joinList(value, fallback = "None reported") {
  const items = Array.isArray(value) ? value.map((item) => String(item || "").trim()).filter(Boolean) : [];
  return items.length ? items.join(", ") : fallback;
}

function diagnosticRow(label, value, isPath = false) {
  const row = document.createElement("div");
  row.className = "dm-diagnostic-row";
  const labelEl = document.createElement("dt");
  labelEl.textContent = label;
  const valueEl = document.createElement("dd");
  valueEl.className = isPath ? "is-path" : "";
  valueEl.textContent = displayText(value);
  row.append(labelEl, valueEl);
  return row;
}

function diagnosticSection(title, rows) {
  const section = document.createElement("section");
  const heading = document.createElement("h3");
  heading.className = "dm-group-title";
  heading.textContent = title;
  const list = document.createElement("dl");
  list.className = "dm-diagnostic-rows";
  list.append(...rows.map(([label, value, isPath]) => diagnosticRow(label, value, isPath)));
  section.append(heading, list);
  return section;
}

function renderRuntimeSummary(box, state, diagnostic) {
  const runtimeDiagnostics = state?.runtimeDiagnostics || {};
  const flavor = formatDockerFlavor(runtimeDiagnostics.dockerFlavor || state?.runtime?.dockerFlavor || state?.environment?.dockerFlavor);
  const available = state?.dockerAvailable || runtimeDiagnostics.reachable === true;
  const status = document.createElement("div");
  status.className = `status dm-diagnostic-status ${available ? "status-running" : "status-offline"}`;
  status.textContent = `${flavor} ${available ? "is reachable" : "is unavailable"}`;
  box.appendChild(status);
  if (available) return;
  const detail = document.createElement("p");
  detail.className = "dm-panel-copy";
  detail.textContent = diagnostic;
  box.appendChild(detail);
}

function renderDiagnostics(state) {
  const box = byId("advancedDiagnostics");
  const env = state?.environment || {};
  const runtime = state?.runtime || {};
  const runtimeDiagnostics = state?.runtimeDiagnostics || {};
  const diagnostic = compactText(
    runtimeDiagnostics.diagnosticMessage || env.diagnosticMessage || runtime.detail || state?.error,
    "No diagnostic message"
  );

  if (!box) return;
  box.innerHTML = "";
  renderRuntimeSummary(box, state, diagnostic);
  box.appendChild(diagnosticSection("Engine", [
    ["Endpoint", formatHost(runtimeDiagnostics.dockerHost || runtime.dockerHost || env.dockerHost?.raw), true],
    ["Server version", runtimeDiagnostics.serverVersion || env.daemonVersion],
    ["API version", runtimeDiagnostics.apiVersion],
    ["Operating system", runtimeDiagnostics.operatingSystem || runtimeDiagnostics.os],
    ["Architecture", runtimeDiagnostics.arch || env.arch],
    ["Kernel", runtimeDiagnostics.kernelVersion],
    ["Docker root", runtimeDiagnostics.dockerRootDir, true]
  ]));
  box.appendChild(diagnosticSection("Configuration", [
    ["Storage driver", runtimeDiagnostics.storageDriver],
    ["Cgroup", [runtimeDiagnostics.cgroupDriver, runtimeDiagnostics.cgroupVersion && `v${runtimeDiagnostics.cgroupVersion}`].filter(Boolean).join(", ")],
    ["Logging driver", runtimeDiagnostics.loggingDriver],
    ["Rootless", yesNo(runtimeDiagnostics.rootless)],
    ["Live restore", yesNo(runtimeDiagnostics.liveRestoreEnabled)],
    ["Security", joinList(runtimeDiagnostics.securityOptions)]
  ]));
  box.appendChild(diagnosticSection("Resources", [
    ["Containers", [
      `${formatRuntimeCount(runtimeDiagnostics.containers?.running)} running`,
      `${formatRuntimeCount(runtimeDiagnostics.containers?.paused)} paused`,
      `${formatRuntimeCount(runtimeDiagnostics.containers?.stopped)} stopped`
    ].join(", ")],
    ["Images", formatRuntimeCount(runtimeDiagnostics.images ?? (state?.images || []).length)],
    ["CPUs", formatCpuCount(runtimeDiagnostics.cpus)],
    ["Memory", fmtBytes(runtimeDiagnostics.memoryBytes)],
    ["Docker free", fmtBytes(state?.storage?.freeBytes)],
    ["Images used", fmtBytes(state?.storage?.usedBytes)]
  ]));
  box.appendChild(diagnosticSection("Launcher inventory", [
    ["Versions", String((state?.images || []).length || 0)],
    ["Instances", String((state?.containers || []).length || 0)],
    ["Storage volumes", String((state?.volumes || []).length || 0)]
  ]));

  const warnings = Array.isArray(runtimeDiagnostics.warnings) ? runtimeDiagnostics.warnings : [];
  if (warnings.length) {
    box.appendChild(diagnosticSection("Warnings", warnings.map((warning) => ["Docker", warning])));
  }
}

// Docker names a volume with 64 hex digits when nobody did.
function isUnnamedVolume(volume) {
  return /^[0-9a-f]{64}$/.test(volume?.name || "");
}

function volumeDate(volume) {
  const date = new Date(volume?.createdAt || "");
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

// `usedBy` is null when no volume belongs to an Instance, which drops that column.
function volumeRow(volume, usedBy) {
  const name = volume?.name || "";
  const row = document.createElement("div");
  row.className = "dm-row";
  const title = document.createElement("span");
  title.className = "dm-row-name";
  title.title = name;
  const label = document.createElement("strong");
  label.textContent = isUnnamedVolume(volume) ? name.slice(0, 12) : name || "volume";
  title.appendChild(label);
  const cells = [volumeDate(volume), usedBy].filter((text) => text !== null).map((text) => {
    const cell = document.createElement("span");
    cell.className = "dm-row-value";
    cell.textContent = text;
    return cell;
  });

  const actions = document.createElement("span");
  actions.className = "dm-row-actions";
  const remove = document.createElement("button");
  remove.className = "button cancel dm-icon-button";
  remove.type = "button";
  remove.title = "Remove volume";
  remove.setAttribute("aria-label", `Remove volume ${name}`);
  remove.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">delete</span>';
  remove.addEventListener("click", async () => {
    if (!name || !window.confirm(`Remove volume ${name}?`)) return;
    await window.dockerManagerActions?.removeVolume?.(name);
  });
  actions.appendChild(remove);
  row.append(title, ...cells, actions);
  return row;
}

let unnamedVolumesOpen = false;

function renderVolumes(state) {
  const list = byId("advancedVolumesList");
  if (!list) return;
  const volumes = Array.isArray(state?.volumes) ? state.volumes : [];
  const containers = Array.isArray(state?.containers) ? state.containers : [];
  const owners = (volume) => containers
    .filter((container) => container?.workspaceStorage?.volumeName && container.workspaceStorage.volumeName === volume?.name)
    .map((container) => container.instanceName || container.containerName)
    .join(", ");
  const hasOwners = volumes.some(owners);
  const usedBy = (volume) => (hasOwners ? owners(volume) : null);
  const newest = (left, right) => Date.parse(right?.createdAt || 0) - Date.parse(left?.createdAt || 0);
  const named = volumes.filter((volume) => !isUnnamedVolume(volume)).sort(newest);
  const unnamed = volumes.filter(isUnnamedVolume).sort(newest);

  list.replaceChildren();
  list.classList.toggle("has-use", hasOwners);
  if (!volumes.length) {
    const empty = document.createElement("div");
    empty.className = "dm-empty";
    empty.textContent = "No storage volumes yet.";
    list.appendChild(empty);
    return;
  }
  const head = document.createElement("div");
  head.className = "dm-row dm-row-head";
  head.append(...["Name", "Created", ...(hasOwners ? ["Used by"] : [])].map((text) => {
    const cell = document.createElement("span");
    cell.textContent = text;
    return cell;
  }));
  list.append(head, ...named.map((volume) => volumeRow(volume, usedBy(volume))));
  if (!unnamed.length) return;

  const group = document.createElement("details");
  group.className = "dm-row-group";
  group.open = unnamedVolumesOpen || !named.length;
  group.addEventListener("toggle", () => { unnamedVolumesOpen = group.open; });
  const summary = document.createElement("summary");
  summary.textContent = `${unnamed.length} unnamed volume${unnamed.length === 1 ? "" : "s"}`;
  group.append(summary, ...unnamed.map((volume) => volumeRow(volume, usedBy(volume))));
  list.appendChild(group);
}

function render(state) {
  lastState = state || {};
  renderDiagnostics(lastState);
  renderVolumes(lastState);
  renderDeveloperProgress(lastState);
  updateActionState();
}

function bind() {
  if (document.body.dataset.dmAdvancedBound) return;
  document.body.dataset.dmAdvancedBound = "1";
  setInitialFormValues();
  bindAdvancedTabs();

  const imageInput = byId("advancedImageInput");
  const tagInput = byId("advancedTagInput");
  const nameInput = byId("advancedInstanceNameInput");

  imageInput?.addEventListener("input", () => {
    syncEmbeddedTagFromImage();
    syncDefaultName();
  });
  tagInput?.addEventListener("input", () => {
    tagInput.dataset.dirty = "1";
    const pair = readImagePair();
    if (tagInput.value.trim() && tagInput.value !== pair.tag) tagInput.value = pair.tag;
    syncDefaultName();
  });
  nameInput?.addEventListener("input", () => {
    nameInput.dataset.dirty = "1";
  });

  byId("newComposeBtn")?.addEventListener("click", () => {
    document.querySelector(".dm-developer-new-file")?.removeAttribute("open");
    void createDeveloperFile("compose");
  });
  byId("newDockerfileBtn")?.addEventListener("click", () => {
    document.querySelector(".dm-developer-new-file")?.removeAttribute("open");
    void createDeveloperFile("dockerfile");
  });
  byId("openDeveloperProjectBtn")?.addEventListener("click", () => { void openDeveloperProject("folder"); });
  byId("openDeveloperFileBtn")?.addEventListener("click", () => { void openDeveloperProject("file"); });
  byId("saveDeveloperFileBtn")?.addEventListener("click", () => { void saveActiveDeveloperFile(); });
  byId("exportDeveloperFileBtn")?.addEventListener("click", () => { void exportActiveDeveloperFile(); });
  byId("validateDeveloperProjectBtn")?.addEventListener("click", () => { void inspectDeveloperProject("validate"); });
  byId("buildDeveloperProjectBtn")?.addEventListener("click", () => { void runDeveloperProject("build"); });
  byId("upDeveloperProjectBtn")?.addEventListener("click", () => { void runDeveloperProject("up"); });
  byId("stopDeveloperProjectBtn")?.addEventListener("click", () => { void runDeveloperProject("stop"); });
  byId("logsDeveloperProjectBtn")?.addEventListener("click", () => { void inspectDeveloperProject("logs"); });
  byId("downDeveloperProjectBtn")?.addEventListener("click", () => { void runDeveloperProject("down"); });
  byId("runCustomImageBtn")?.addEventListener("click", runCustomImage);
  byId("advancedPruneVolumesBtn")?.addEventListener("click", async () => {
    if (!window.confirm("Clear unused Docker volumes?")) return;
    await window.dockerManagerActions?.pruneVolumes?.();
  });
  window.addEventListener("resize", () => developerEditor?.resize?.());
  window.addEventListener("beforeunload", (event) => {
    if (!hasDirtyFiles()) return;
    event.preventDefault();
    event.returnValue = "";
  });
  initDeveloperEditor();
  renderProject();
}

window.addEventListener("dm:state", (event) => render(event.detail || {}));
bind();
if (window.__dmLastState) render(window.__dmLastState);
