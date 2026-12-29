import { openAddRemoteInstanceDialog } from "../remote-instance-dialog.js";
import { openCloneInstanceDialog } from "../clone-instance-dialog.js";
import { openCreateLocalInstanceDialog } from "../run-instance-dialog.js";
import { closeDialog, dialogCloseHtml, escapeHtml } from "../component-utils.js";
import {
  activeTopologyNodeIdsFromTabs,
  edgeStatusLabel,
  findTopologyEdge,
  findTopologyNode,
  graphElementsFromState,
  placeNodes,
  topologyStructureKey,
  topologyState
} from "./topology-model.js";

const root = document.getElementById("dmTopology");
const graphEl = document.getElementById("dmTopologyGraph");
const bubblesEl = document.getElementById("dmTopologyBubbles");
const emptyEl = document.getElementById("dmTopologyEmpty");
const inspectorEl = document.getElementById("dmTopologyInspector");
const statusEl = document.getElementById("dmTopologyStatus");
const newNodeBtn = document.getElementById("dmTopologyNewNode");
const linkBtn = document.getElementById("dmTopologyLink");
const fitBtn = document.getElementById("dmTopologyFit");

let cy = null;
let currentState = window.__dmLastState || {};
let selectedNodeId = "";
let selectedEdgeId = "";
let linkSourceId = "";
let saveTimer = 0;
let renderedStructureKey = "";
let bubbleSeq = 0;
let activeBubbles = [];
const edgeProbeResults = new Map();
const probeInFlightEdgeIds = new Set();
const connectingEdgeIds = new Set();
const purposeDrafts = new Map();
const messageDrafts = new Map();
const topologyMessageResults = new Map();
const messageInFlightKeys = new Set();
const positionOverrides = new Map();

function tabIsActive() {
  return root?.closest(".dm-tab-content")?.classList.contains("active") === true;
}

function actions() {
  return window.dockerManagerActions || {};
}

function topology() {
  return topologyState(currentState);
}

function visibleText(value, fallback = "") {
  return String(value || fallback || "").trim();
}

function endpointLabel(node = {}, fallback = "Instance") {
  return visibleText(node.label, fallback);
}

function currentNodePositions() {
  if (!cy) return [];
  return cy.nodes().map((node) => ({
    id: node.id(),
    position: {
      x: Math.round(node.position("x")),
      y: Math.round(node.position("y"))
    }
  }));
}

function rememberNodePositions(nodes = []) {
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const id = typeof node?.id === "string" ? node.id : "";
    const x = Number(node?.position?.x);
    const y = Number(node?.position?.y);
    if (!id || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    positionOverrides.set(id, { x, y });
  }
}

function placedGraphElements() {
  return placeNodes(graphElementsFromState(currentState).map((element) => {
    const override = positionOverrides.get(element.data.id);
    return override ? { ...element, position: { ...override } } : element;
  }));
}

function persistentCommunicationBubbles() {
  return activeTopologyNodeIdsFromTabs(currentState).map((item) => ({
    nodeId: item.nodeId,
    text: item.loading
      ? (item.active ? "User loading UI" : "UI loading")
      : (item.active ? "User viewing" : "UI open"),
    tone: "user"
  }));
}

function updateBubblePositions() {
  if (!cy || !bubblesEl) return;
  const now = Date.now();
  activeBubbles = activeBubbles.filter((bubble) => bubble.expiresAt > now);
  const bubbleNodes = [];
  const allBubbles = [...persistentCommunicationBubbles(), ...activeBubbles];
  const nodeBubbleCounts = new Map();

  for (const bubble of allBubbles) {
    const node = cy.getElementById(bubble.nodeId);
    if (!node || !node.length) continue;
    const nodeCount = nodeBubbleCounts.get(bubble.nodeId) || 0;
    nodeBubbleCounts.set(bubble.nodeId, nodeCount + 1);
    const position = node.renderedPosition();
    const element = document.createElement("div");
    element.className = `dm-topology-bubble dm-topology-bubble-${bubble.tone || "info"}`;
    element.style.left = `${Math.round(position.x)}px`;
    element.style.top = `${Math.round(position.y - 48 - nodeCount * 42)}px`;
    element.textContent = bubble.text;
    bubbleNodes.push(element);
  }

  bubblesEl.replaceChildren(...bubbleNodes);
  bubblesEl.classList.toggle("hidden", !bubbleNodes.length);
}

function showNodeBubble(nodeId, text, tone = "info", durationMs = 4200) {
  const id = typeof nodeId === "string" ? nodeId : "";
  const label = String(text || "").trim();
  if (!id || !label) return;

  const now = Date.now();
  activeBubbles = activeBubbles
    .filter((bubble) => bubble.expiresAt > now && !(bubble.nodeId === id && bubble.text === label))
    .slice(-7);
  activeBubbles.push({
    id: `bubble_${++bubbleSeq}`,
    nodeId: id,
    text: label.slice(0, 90),
    tone,
    expiresAt: now + durationMs
  });
  updateBubblePositions();
  window.setTimeout(updateBubblePositions, durationMs + 40);
}

function edgeEndpointNodes(edge = {}) {
  return {
    source: findTopologyNode(currentState, edge.source),
    target: findTopologyNode(currentState, edge.target)
  };
}

function renderStatus() {
  const t = topology();
  const localCount = t.nodes.filter((node) => node.kind === "local" && node.available !== false).length;
  const remoteCount = t.nodes.filter((node) => node.kind === "remote" && node.available !== false).length;
  const connectedCount = t.edges.filter((edge) => edge.status === "connected").length;
  statusEl.textContent = linkSourceId
    ? `Choose who ${nodeLabelById(linkSourceId)} can delegate to`
    : `${localCount} local / ${remoteCount} remote / ${connectedCount} connected`;
}

function cytoscapeStyle() {
  return [
    {
      selector: "node",
      style: {
        "background-color": "#181818",
        "border-color": "data(border)",
        "border-width": 2,
        "color": "data(fg)",
        "font-family": "Rubik, Arial, Helvetica, sans-serif",
        "font-size": 12,
        "font-weight": 500,
        "height": 74,
        "label": "data(label)",
        "shape": "round-rectangle",
        "text-halign": "center",
        "text-margin-y": -3,
        "text-max-width": 118,
        "text-valign": "center",
        "text-wrap": "ellipsis",
        "width": 132
      }
    },
    {
      selector: "node:selected",
      style: {
        "border-color": "#ffffff",
        "border-width": 3
      }
    },
    {
      selector: ".remote-node",
      style: {
        "shape": "round-diamond"
      }
    },
    {
      selector: ".missing-node",
      style: {
        "background-color": "#1f242b",
        "border-style": "dashed",
        "color": "#9ca3af",
        "opacity": 0.72
      }
    },
    {
      selector: "edge",
      style: {
        "curve-style": "bezier",
        "color": "#cbd5e1",
        "font-family": "Rubik, Arial, Helvetica, sans-serif",
        "font-size": 10,
        "label": "data(label)",
        "line-color": "#5d6b78",
        "target-arrow-color": "#5d6b78",
        "target-arrow-shape": "triangle",
        "text-background-color": "#11151a",
        "text-background-opacity": 0.92,
        "text-background-padding": 3,
        "text-margin-y": -8,
        "text-rotation": "autorotate",
        "width": 2
      }
    },
    {
      selector: "edge:selected",
      style: {
        "line-color": "#f8fafc",
        "target-arrow-color": "#f8fafc",
        "width": 3
      }
    },
    {
      selector: ".status-connected",
      style: {
        "line-color": "#34d399",
        "target-arrow-color": "#34d399",
        "width": 3
      }
    },
    {
      selector: ".metadata-edge",
      style: {
        "line-style": "dashed",
        "target-arrow-shape": "none"
      }
    },
    {
      selector: ".status-missing-endpoint, .status-missing-network, .status-network-conflict, .status-not-attached",
      style: {
        "line-color": "#f59e0b",
        "target-arrow-color": "#f59e0b",
        "line-style": "dashed"
      }
    }
  ];
}

function ensureGraph() {
  if (cy || !graphEl || !tabIsActive()) return cy;
  if (typeof window.cytoscape !== "function") {
    emptyEl?.classList.remove("hidden");
    if (emptyEl) {
      emptyEl.innerHTML = `
        <span class="material-symbols-outlined" aria-hidden="true">error</span>
        <strong>Topology graph unavailable</strong>
      `;
    }
    return null;
  }

  cy = window.cytoscape({
    container: graphEl,
    elements: [],
    minZoom: 0.28,
    maxZoom: 2.2,
    wheelSensitivity: 0.18,
    style: cytoscapeStyle()
  });

  cy.on("tap", "node", (event) => {
    const nodeId = event.target.id();
    if (linkSourceId && linkSourceId !== nodeId) {
      createEdge(linkSourceId, nodeId);
      return;
    }
    selectedNodeId = nodeId;
    selectedEdgeId = "";
    cy.elements().unselect();
    event.target.select();
    renderInspector();
  });

  cy.on("tap", "edge", (event) => {
    selectedNodeId = "";
    selectedEdgeId = event.target.id();
    cy.elements().unselect();
    event.target.select();
    renderInspector();
  });

  cy.on("tap", (event) => {
    if (event.target !== cy) return;
    selectedNodeId = "";
    selectedEdgeId = "";
    renderInspector();
  });

  cy.on("dragfree", "node", scheduleLayoutSave);
  cy.on("pan zoom resize drag position", updateBubblePositions);
  return cy;
}

function fitGraph() {
  if (!cy) return;
  cy.resize();
  cy.fit(undefined, 44);
  if (cy.zoom() > 1) {
    cy.zoom(1);
    cy.center();
  }
  updateBubblePositions();
}

function renderGraph() {
  const t = topology();
  renderStatus();
  if (!tabIsActive() || !ensureGraph()) {
    renderInspector();
    return;
  }

  const elements = placedGraphElements();
  const structureKey = topologyStructureKey(t);
  const structureChanged = renderedStructureKey !== structureKey;
  emptyEl?.classList.toggle("hidden", elements.some((item) => item.group === "nodes"));

  cy.batch(() => {
    cy.elements().remove();
    cy.add(elements);
  });

  if (structureChanged) fitGraph();
  else updateBubblePositions();
  renderedStructureKey = structureKey;
  if (selectedNodeId) cy.getElementById(selectedNodeId).select();
  if (selectedEdgeId) cy.getElementById(selectedEdgeId).select();
  renderInspector();
}

function scheduleLayoutSave() {
  if (!cy) return;
  const nodes = currentNodePositions();
  rememberNodePositions(nodes);
  updateBubblePositions();
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(async () => {
    await actions().saveTopologyLayout?.({ nodes });
  }, 450);
}

function selectedLocalNode() {
  const node = findTopologyNode(currentState, selectedNodeId);
  return node?.kind === "local" && node?.available !== false && node?.containerId ? node : null;
}

async function createEdge(source, target) {
  linkSourceId = "";
  root?.classList.remove("is-linking");
  linkBtn?.classList.remove("active");
  if (!await actions().createTopologyEdge?.({ source, target })) return;
  const edge = topology().edges.find((item) => item.source === source && item.target === target);
  if (!edge) return;
  selectedNodeId = "";
  selectedEdgeId = edge.id;
  renderGraph();
  if (edge.canConnect) await connectEdge(edge);
}

async function connectEdge(edge = {}) {
  if (!edge?.id || connectingEdgeIds.has(edge.id)) return;
  connectingEdgeIds.add(edge.id);
  renderInspector();
  try {
    if (await actions().connectTopologyEdge?.(edge.id)) {
      showNodeBubble(edge.source, `Knows ${nodeLabelById(edge.target)}`, "link");
    }
  } finally {
    connectingEdgeIds.delete(edge.id);
    renderInspector();
  }
}

function openNewNodeDialog() {
  const existing = document.getElementById("topologyNodeDialog");
  if (existing) existing.remove();

  const selected = selectedLocalNode();
  const dialog = document.createElement("div");
  dialog.id = "topologyNodeDialog";
  dialog.className = "dm-dialog-backdrop";
  dialog.innerHTML = `
    <div class="dm-dialog dm-topology-node-dialog" role="dialog" aria-modal="true" aria-labelledby="topologyNodeTitle">
      <div class="dm-dialog-header">
        <h2 id="topologyNodeTitle" class="dm-dialog-title">New topology node</h2>
        ${dialogCloseHtml()}
      </div>
      <div class="dm-dialog-body dm-topology-choice-list">
        <button class="dm-topology-choice" type="button" data-choice="fresh">
          <span class="material-symbols-outlined" aria-hidden="true">add_box</span>
          <span>Fresh Instance</span>
        </button>
        <button class="dm-topology-choice" type="button" data-choice="clone"${selected ? "" : " disabled"}>
          <span class="material-symbols-outlined" aria-hidden="true">content_copy</span>
          <span>Clone selected</span>
        </button>
        <button class="dm-topology-choice" type="button" data-choice="remote">
          <span class="material-symbols-outlined" aria-hidden="true">public</span>
          <span>Add remote Instance</span>
        </button>
      </div>
    </div>
  `;

  dialog.querySelectorAll("[data-dialog-close]").forEach((btn) => {
    btn.addEventListener("click", () => closeDialog(dialog));
  });
  dialog.addEventListener("mousedown", (event) => {
    if (event.target === dialog) closeDialog(dialog);
  });
  dialog.querySelector("[data-choice='fresh']")?.addEventListener("click", () => {
    closeDialog(dialog);
    openCreateLocalInstanceDialog(currentState);
  });
  dialog.querySelector("[data-choice='clone']")?.addEventListener("click", async () => {
    closeDialog(dialog);
    const local = selectedLocalNode();
    if (!local) {
      window.toastFrontendWarning?.("Select a local Instance first.", "Agent Zero");
      return;
    }
    openCloneInstanceDialog({
      containerId: local.containerId,
      instanceName: local.label
    });
  });
  dialog.querySelector("[data-choice='remote']")?.addEventListener("click", () => {
    closeDialog(dialog);
    openAddRemoteInstanceDialog({
      title: "Add remote Instance",
      submitLabel: "Add node",
      onAdded: async () => actions().refresh?.()
    });
  });

  document.body.appendChild(dialog);
  window.setTimeout(() => dialog.querySelector(".dm-topology-choice:not([disabled])")?.focus(), 0);
}

function toggleLinkMode() {
  if (!selectedNodeId) {
    window.toastFrontendWarning?.("Select a node first.", "Agent Zero");
    return;
  }
  linkSourceId = linkSourceId ? "" : selectedNodeId;
  root?.classList.toggle("is-linking", !!linkSourceId);
  linkBtn?.classList.toggle("active", !!linkSourceId);
  renderStatus();
}

function renderDelegationNote(edge = {}) {
  const { source, target } = edgeEndpointNodes(edge);
  const sourceLabel = escapeHtml(endpointLabel(source, "Source"));
  const targetLabel = escapeHtml(endpointLabel(target, "Target"));
  if (edge.mode === "metadata") {
    return `<p class="dm-topology-note">This link is only a note: ${sourceLabel} is remote and cannot reach ${targetLabel} on this computer. An arrow the other way can delegate.</p>`;
  }
  if (edge.status !== "connected") return "";
  const hint = target?.purpose
    ? escapeHtml(target.purpose)
    : `Give ${targetLabel} a purpose so ${sourceLabel} knows what to send.`;
  return `<p class="dm-topology-note">${sourceLabel} knows ${targetLabel} as a ${escapeHtml(target?.role || "peer")} and can send it work. ${hint}</p>`;
}

function edgeEndpointLabel(edge = {}, side = "source") {
  const node = findTopologyNode(currentState, side === "target" ? edge.target : edge.source);
  return endpointLabel(node, side === "target" ? "Target" : "Source");
}

function nodeLabelById(nodeId = "") {
  return endpointLabel(findTopologyNode(currentState, nodeId), "Instance");
}

function probeStatusText(probe = {}, label = "Instance", from = "") {
  if (!probe.ok) return `${label}: ${probe.error || "No response"}`;
  const elapsed = Number.isFinite(Number(probe.elapsedMs)) ? ` in ${Number(probe.elapsedMs)} ms` : "";
  return `${label} answered${from}${elapsed}`;
}

function messageDraftKey(kind = "node", id = "") {
  return `${kind}:${id || ""}`;
}

function messageResultKey(edgeId = "", sourceNodeId = "", targetNodeId = "") {
  return edgeId
    ? `edge:${edgeId}:${sourceNodeId || ""}:${targetNodeId || ""}`
    : `node:${targetNodeId || ""}`;
}

function messageResultPending(result = {}) {
  if (result?.pending === true) return true;
  const state = String(result?.state || "").toLowerCase();
  return !!result?.taskId && state && !["completed", "failed", "canceled"].includes(state);
}

function messageStatusText(result = {}) {
  const elapsed = Number.isFinite(Number(result.elapsedMs)) ? ` in ${Number(result.elapsedMs)} ms` : "";
  if (messageResultPending(result)) {
    return `${result.response || "A2A task accepted and still running"}${elapsed}`;
  }
  if (result.ok) {
    return result.response ? `${result.response}${elapsed}` : `Message sent${elapsed}`;
  }
  return result.error || "Message failed";
}

function renderMessageResult(key = "") {
  const inFlight = messageInFlightKeys.has(key);
  const result = topologyMessageResults.get(key);
  if (!inFlight && !result) return "";
  const ok = result?.ok === true;
  const pending = messageResultPending(result);
  const toneClass = inFlight || pending ? "is-running" : ok ? "is-ok" : "is-error";
  const icon = inFlight || pending ? "progress_activity" : ok ? "check_circle" : "error";
  const text = inFlight ? "Sending message..." : messageStatusText(result);
  return `
    <div class="dm-topology-message-result ${toneClass}">
      <span class="material-symbols-outlined${inFlight || pending ? " dm-icon-spin" : ""}" aria-hidden="true">${icon}</span>
      <span>${escapeHtml(text)}</span>
    </div>
  `;
}

function renderMessageComposer(id, resultKey, action, buttonLabel) {
  const draftKey = messageDraftKey(selectedEdgeId ? "edge" : "node", id);
  const busy = messageInFlightKeys.has(resultKey);
  return `
    <div class="dm-topology-message-panel">
      <label class="dm-field">
        <span>Message</span>
        <textarea class="dm-text-input dm-topology-message-input" rows="3" maxlength="8000" data-topology-message-text data-message-key="${escapeHtml(draftKey)}">${escapeHtml(messageDrafts.get(draftKey) || "")}</textarea>
      </label>
      <div class="dm-topology-message-actions">
        <button class="button" type="button" data-topology-action="${action}"${busy ? " disabled" : ""}>
          <span class="material-symbols-outlined${busy ? " dm-icon-spin" : ""}" aria-hidden="true">${busy ? "progress_activity" : "send"}</span>
          <span>${escapeHtml(buttonLabel)}</span>
        </button>
      </div>
      ${renderMessageResult(resultKey)}
    </div>
  `;
}

function renderMessageComposerForEdge(edge = {}) {
  if (edge.status !== "connected" || edgeEndpointNodes(edge).source?.kind !== "local") return "";
  const label = `Send from ${edgeEndpointLabel(edge, "source")}`;
  return renderMessageComposer(edge.id, messageResultKey(edge.id, edge.source, edge.target), "message-edge", label);
}

function renderMessageComposerForNode(node = {}) {
  if (!canOpenTopologyNode(node)) return "";
  return renderMessageComposer(node.id, messageResultKey("", "", node.id), "message-node", "Send to Instance");
}

function renderProbeDetails(edge = {}) {
  const inFlight = probeInFlightEdgeIds.has(edge.id);
  const result = edgeProbeResults.get(edge.id);
  if (!inFlight && !result) return "";

  // Nothing can be run on a remote source, so its test only shows that the target answers.
  const isRemoteSource = edgeEndpointNodes(edge).source?.kind === "remote";
  const status = inFlight
    ? "Testing..."
    : result?.ok ? (isRemoteSource ? "Target answers" : "Link works") : "Link does not work";
  const from = isRemoteSource ? " this computer" : "";
  const toneClass = inFlight ? "is-running" : result?.ok ? "is-ok" : "is-error";
  const rows = Array.isArray(result?.probes) ? result.probes : [];
  const rowHtml = rows.map((probe) => `
    <div class="dm-topology-probe-row">
      <span>${escapeHtml(probeStatusText(probe, nodeLabelById(probe.toNodeId), from))}</span>
    </div>
  `).join("");

  return `
    <div class="dm-topology-probe-details ${toneClass}">
      <div class="dm-topology-probe-summary">
        <span class="material-symbols-outlined${inFlight ? " dm-icon-spin" : ""}" aria-hidden="true">${inFlight ? "progress_activity" : result?.ok ? "check_circle" : "error"}</span>
        <strong>${escapeHtml(status)}</strong>
      </div>
      ${rowHtml}
    </div>
  `;
}

function recordProbeResult(result = null) {
  if (!result?.edgeId) return;
  edgeProbeResults.set(result.edgeId, result);
  renderInspector();
}

async function runEdgeProbe(edge = {}) {
  if (!edge?.id || probeInFlightEdgeIds.has(edge.id)) return null;
  probeInFlightEdgeIds.add(edge.id);
  renderInspector();
  try {
    const result = await actions().probeTopologyEdge?.(edge.id);
    if (result) recordProbeResult(result);
    return result || null;
  } finally {
    probeInFlightEdgeIds.delete(edge.id);
    renderInspector();
  }
}

function readMessageDraft(key = "") {
  return String(messageDrafts.get(key) || "").trim();
}

function bubblePreview(prefix = "", text = "", fallback = "") {
  const value = String(text || fallback || "").trim().replace(/\s+/g, " ");
  const label = prefix ? `${prefix}: ` : "";
  return `${label}${value}`.slice(0, 90);
}

function showMessageBubbles(result = {}) {
  if (!result?.targetNodeId) return;
  const ok = result.ok === true;
  const pending = messageResultPending(result);
  const messageText = bubblePreview("Sent", result.message, "Message sent");
  const responseText = pending
    ? bubblePreview("", result.response, "Still working")
    : bubblePreview("Reply", result.response, "Message received");
  if (result.direction === "node_to_node") {
    if (result.sourceNodeId) {
      showNodeBubble(result.sourceNodeId, ok ? messageText : "Message failed", ok ? "link" : "error", ok ? 9000 : 4200);
    }
    showNodeBubble(result.targetNodeId, ok ? responseText : "No delivery", ok ? "link" : "error", ok ? 9000 : 4200);
    return;
  }
  showNodeBubble(result.targetNodeId, ok ? bubblePreview("User", result.message, "Message received") : "Message failed", ok ? "user" : "error", ok ? 9000 : 4200);
}

async function sendInspectorMessage(payload = {}, draftKey = "", resultKey = "") {
  const message = readMessageDraft(draftKey);
  if (!message) {
    window.toastFrontendWarning?.("Enter a message first.", "Agent Zero");
    return null;
  }
  if (messageInFlightKeys.has(resultKey)) return null;

  messageInFlightKeys.add(resultKey);
  renderInspector();
  try {
    const result = await actions().sendTopologyMessage?.({ ...payload, message });
    if (result) {
      topologyMessageResults.set(resultKey, result);
      if (result.ok) messageDrafts.set(draftKey, "");
      showMessageBubbles({ ...result, message });
    }
    return result || null;
  } finally {
    messageInFlightKeys.delete(resultKey);
    renderInspector();
  }
}

function canOpenTopologyNode(node = null) {
  if (!node || node.available === false) return false;
  if (node.kind === "remote") return !!node.instanceId;
  if (node.kind === "local") return !!node.containerId;
  return false;
}

function renderInspectorActionGroup(title = "", icon = "tune", bodyHtml = "") {
  const body = String(bodyHtml || "").trim();
  if (!body) return "";
  return `
    <section class="dm-topology-control-group">
      <div class="dm-topology-control-title">
        <span class="material-symbols-outlined" aria-hidden="true">${escapeHtml(icon)}</span>
        <span>${escapeHtml(title)}</span>
      </div>
      <div class="dm-topology-inspector-actions">
        ${body}
      </div>
    </section>
  `;
}

// State refreshes redraw the panel, so put the caret back where someone was typing.
function setInspectorHtml(html) {
  const focused = inspectorEl.contains(document.activeElement) ? document.activeElement : null;
  const key = focused?.dataset?.messageKey ? `[data-message-key="${CSS.escape(focused.dataset.messageKey)}"]`
    : focused?.matches?.("[data-topology-purpose]") ? `[data-topology-purpose="${CSS.escape(focused.dataset.topologyPurpose)}"]` : "";
  const caret = key ? [focused.selectionStart, focused.selectionEnd] : null;
  inspectorEl.innerHTML = html;
  const next = key ? inspectorEl.querySelector(key) : null;
  if (!next) return;
  next.focus({ preventScroll: true });
  next.setSelectionRange(...caret);
}

function actionButton({ action, icon, label, enabled = true, busy = false, tone = "" }) {
  return `
    <button class="button${tone ? ` ${tone}` : ""}" type="button" data-topology-action="${action}"${enabled && !busy ? "" : " disabled"}>
      <span class="material-symbols-outlined${busy ? " dm-icon-spin" : ""}" aria-hidden="true">${busy ? "progress_activity" : icon}</span>
      <span>${escapeHtml(label)}</span>
    </button>
  `;
}

function renderEdgeInspector(edge = {}) {
  const connected = edge.status === "connected";
  const connecting = connectingEdgeIds.has(edge.id);
  const probing = probeInFlightEdgeIds.has(edge.id);
  const { source, target } = edgeEndpointNodes(edge);
  const sourceLabel = edgeEndpointLabel(edge, "source");
  const targetLabel = edgeEndpointLabel(edge, "target");
  const canDelegate = edge.mode !== "metadata";
  return `
    <div class="dm-topology-inspector-header">
      <span class="material-symbols-outlined" aria-hidden="true">conversion_path</span>
      <div>
        <h2>${escapeHtml(sourceLabel)} &rarr; ${escapeHtml(targetLabel)}</h2>
        <p>${escapeHtml(connecting ? "Connecting..." : connected ? "Connected" : edgeStatusLabel(edge))}</p>
      </div>
    </div>
    ${renderDelegationNote(edge)}
    ${renderProbeDetails(edge)}
    ${renderMessageComposerForEdge(edge)}
    <div class="dm-topology-control-groups">
      ${renderInspectorActionGroup("Link", "lan", `
        ${canDelegate && !edge.canDisconnect ? actionButton({ action: "connect", icon: "lan", label: "Connect", enabled: edge.canConnect, busy: connecting, tone: "confirm" }) : ""}
        ${canDelegate && edge.canDisconnect ? actionButton({ action: "probe", icon: "wifi_tethering", label: "Test", enabled: connected, busy: probing }) : ""}
        ${canDelegate && edge.canDisconnect ? actionButton({ action: "disconnect", icon: "link_off", label: "Disconnect" }) : ""}
        ${actionButton({ action: "delete-edge", icon: "delete", label: "Delete link", enabled: !connecting, tone: "danger" })}
      `)}
      ${renderInspectorActionGroup("Instances", "open_in_new", `
        ${actionButton({ action: "open-source", icon: "open_in_new", label: `Open ${sourceLabel}`, enabled: canOpenTopologyNode(source) })}
        ${actionButton({ action: "open-target", icon: "open_in_new", label: `Open ${targetLabel}`, enabled: canOpenTopologyNode(target) })}
      `)}
    </div>
  `;
}

function renderNodeInspector(node = {}) {
  const role = node.role || "peer";
  const canUseLocalActions = node.kind === "local" && node.available !== false && !!node.containerId;
  return `
    <div class="dm-topology-inspector-header">
      <span class="material-symbols-outlined" aria-hidden="true">${node.kind === "remote" ? "public" : "deployed_code"}</span>
      <div>
        <h2>${escapeHtml(node.label || "Instance")}</h2>
        <p>${escapeHtml(node.kind === "remote" ? "Remote Instance" : node.state || "Local Instance")}</p>
      </div>
    </div>
    <label class="dm-field dm-topology-role-field">
      <span>Role</span>
      <select class="dm-text-input" data-topology-role>
        ${["peer", "coordinator", "worker", "tool"].map((option) =>
          `<option value="${option}"${option === role ? " selected" : ""}>${option}</option>`
        ).join("")}
      </select>
    </label>
    <label class="dm-field dm-topology-role-field">
      <span>Purpose</span>
      <textarea class="dm-text-input dm-topology-message-input" rows="2" maxlength="200" placeholder="What should teammates send here?" data-topology-purpose="${escapeHtml(node.id)}">${escapeHtml(purposeDrafts.get(node.id) ?? node.purpose ?? "")}</textarea>
    </label>
    ${renderMessageComposerForNode(node)}
    <div class="dm-topology-control-groups">
      ${renderInspectorActionGroup("Instance", "deployed_code", `
        ${actionButton({ action: "open-ui", icon: "open_in_new", label: "Open UI", enabled: node.available !== false, tone: "confirm" })}
        ${actionButton({ action: "start", icon: "play_arrow", label: "Start", enabled: canUseLocalActions && node.state !== "running" })}
        ${actionButton({ action: "clone", icon: "content_copy", label: "Clone", enabled: canUseLocalActions })}
      `)}
    </div>
  `;
}

function renderInspector() {
  if (!inspectorEl) return;
  const node = findTopologyNode(currentState, selectedNodeId);
  const edge = findTopologyEdge(currentState, selectedEdgeId);
  setInspectorHtml(edge ? renderEdgeInspector(edge) : node ? renderNodeInspector(node) : `
    <div class="dm-topology-inspector-empty">
      <span class="material-symbols-outlined" aria-hidden="true">ads_click</span>
      <strong>Select a node or link</strong>
    </div>
  `);
}

async function saveNodeProfile(patch = {}) {
  const node = findTopologyNode(currentState, selectedNodeId);
  if (!node) return;
  const profile = { role: node.role || "peer", purpose: node.purpose || "", ...patch };
  if (await actions().setTopologyNodeProfile?.(node.id, profile)) purposeDrafts.delete(node.id);
}

async function handleInspectorAction(action) {
  const node = findTopologyNode(currentState, selectedNodeId);
  const edge = findTopologyEdge(currentState, selectedEdgeId);
  if (action === "connect" && edge) {
    await connectEdge(edge);
    return;
  }
  if (action === "probe" && edge) {
    await runEdgeProbe(edge);
    return;
  }
  if (action === "message-edge" && edge) {
    await sendInspectorMessage(
      { edgeId: edge.id, sourceNodeId: edge.source, targetNodeId: edge.target },
      messageDraftKey("edge", edge.id),
      messageResultKey(edge.id, edge.source, edge.target)
    );
    return;
  }
  if (action === "disconnect" && edge) {
    edgeProbeResults.delete(edge.id);
    await actions().disconnectTopologyEdge?.(edge.id);
    return;
  }
  if (action === "delete-edge" && edge) {
    selectedEdgeId = "";
    await actions().deleteTopologyEdge?.(edge.id);
    return;
  }
  if ((action === "open-source" || action === "open-target") && edge) {
    const nodeId = action === "open-target" ? edge.target : edge.source;
    const endpoint = findTopologyNode(currentState, nodeId);
    if (!canOpenTopologyNode(endpoint)) return;
    if (endpoint?.kind === "remote") await actions().openRemoteInstance?.(endpoint.instanceId);
    else if (endpoint?.kind === "local") await actions().openUi?.(endpoint.containerId);
    showNodeBubble(nodeId, "User opened UI", "user");
    return;
  }
  if (action === "open-ui" && node) {
    if (node.kind === "remote") await actions().openRemoteInstance?.(node.instanceId);
    else await actions().openUi?.(node.containerId);
    showNodeBubble(node.id, "User opened UI", "user");
    return;
  }
  if (action === "message-node" && node) {
    await sendInspectorMessage(
      { targetNodeId: node.id },
      messageDraftKey("node", node.id),
      messageResultKey("", "", node.id)
    );
    return;
  }
  if (action === "start" && node?.kind === "local" && node.available !== false && node.containerId) {
    await actions().startLocalInstance?.(node.containerId);
    showNodeBubble(node.id, "Starting", "info");
    return;
  }
  if (action === "clone" && node?.kind === "local" && node.available !== false && node.containerId) {
    openCloneInstanceDialog({
      containerId: node.containerId,
      instanceName: node.label
    });
  }
}

function bindControls() {
  newNodeBtn?.addEventListener("click", openNewNodeDialog);
  linkBtn?.addEventListener("click", toggleLinkMode);
  fitBtn?.addEventListener("click", fitGraph);
  inspectorEl?.addEventListener("click", (event) => {
    const button = event.target?.closest?.("[data-topology-action]");
    if (!button) return;
    handleInspectorAction(button.dataset.topologyAction || "");
  });
  inspectorEl?.addEventListener("input", (event) => {
    const input = event.target;
    if (input?.matches?.("[data-topology-message-text]")) messageDrafts.set(input.dataset.messageKey || "", input.value);
    if (input?.matches?.("[data-topology-purpose]")) purposeDrafts.set(input.dataset.topologyPurpose, input.value);
  });
  inspectorEl?.addEventListener("change", (event) => {
    const input = event.target;
    if (input?.matches?.("[data-topology-role]")) saveNodeProfile({ role: input.value });
    if (input?.matches?.("[data-topology-purpose]") && input.dataset.topologyPurpose === selectedNodeId) {
      saveNodeProfile({ purpose: input.value });
    }
  });
}

function init() {
  bindControls();
  window.addEventListener("dm:state", (event) => {
    currentState = event.detail || {};
    renderGraph();
  });
  window.addEventListener("dm:nav", (event) => {
    if (event?.detail?.tab !== "topology") return;
    window.setTimeout(() => {
      ensureGraph();
      if (cy) {
        cy.resize();
        renderGraph();
        updateBubblePositions();
          }
    }, 0);
  });
  renderGraph();
}

init();
