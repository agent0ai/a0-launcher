import { openAddRemoteInstanceDialog } from "../remote-instance-dialog.js";
import { openCloneInstanceDialog } from "../clone-instance-dialog.js";
import { openCreateLocalInstanceDialog } from "../run-instance-dialog.js";
import { closeDialog, dialogCloseHtml, escapeHtml } from "../component-utils.js";
import { createTopologyCanvas } from "./topology-canvas.js";
import {
  arrange,
  bubbleText,
  canLink,
  cardForNode,
  findTopologyEdge,
  findTopologyNode,
  linkCondition,
  nodeCondition,
  placeNodes,
  topologyState
} from "./topology-model.js";
import { panelHtml } from "./topology-panel.js";

const START_PATIENCE_MS = 5 * 60 * 1000;

const root = document.getElementById("dmTopology");
const panel = document.getElementById("dmTopologyInspector");
const empty = document.getElementById("dmTopologyEmpty");
const status = document.getElementById("dmTopologyStatus");

let canvas = null;
let fitted = "";
let saveTimer = 0;
let panelMarkup = "";
const moved = new Map();
const view = {
  state: window.__dmLastState || {},
  nodeId: "",
  edgeId: "",
  drafts: new Map(),
  purposeDrafts: new Map(),
  replies: new Map(),
  chats: new Map(),
  sending: new Set(),
  checks: new Map(),
  checking: new Set(),
  connecting: new Set(),
  connectWhenReady: new Map(),
  linkErrors: new Map()
};

const actions = () => window.dockerManagerActions || {};
const node = (id) => findTopologyNode(view.state, id);
const edge = (id) => findTopologyEdge(view.state, id);

function select({ nodeId = "", edgeId = "" } = {}) {
  view.nodeId = nodeId;
  view.edgeId = edgeId;
  render();
}

function sendingEdges() {
  return new Set([...view.sending].filter((key) => key.startsWith("edge:")).map((key) => key.slice(5)));
}

function renderMap() {
  const visible = root?.closest(".dm-tab-content")?.classList.contains("active");
  if (!visible || typeof window.cytoscape !== "function") return;
  canvas ||= createTopologyCanvas({
    graphEl: document.getElementById("dmTopologyGraph"),
    cardsEl: document.getElementById("dmTopologyCards"),
    bubblesEl: document.getElementById("dmTopologyBubbles"),
    onSelect: select,
    onLink: link,
    onMove: saveLayout,
    mayLink: (source, target) => canLink(view.state, source, target)
  });
  const { nodes, edges } = topologyState(view.state);
  const busy = sendingEdges();
  canvas.render({
    nodes: nodes.map((item) => cardForNode(item, view.state)),
    edges: edges.map((item) => {
      const { tone, text } = linkCondition(item, view.state);
      const working = view.connecting.has(item.id) || view.connectWhenReady.has(item.id) || busy.has(item.id);
      return { id: item.id, source: item.source, target: item.target, tone, working, label: !working && (tone === "problem" || tone === "note") ? text : "" };
    }),
    positions: placeNodes(nodes, edges, moved),
    selected: view.edgeId || view.nodeId
  });
  const key = nodes.map((item) => item.id).sort().join();
  if (key !== fitted) canvas.fit();
  fitted = key;
}

// State updates arrive all the time. The panel changes only when its content does, and
// then whoever is typing keeps the field, the caret and an unsent draft.
function renderPanel() {
  const html = panelHtml(view);
  if (html === panelMarkup) return;
  panelMarkup = html;
  const focused = panel.contains(document.activeElement) ? document.activeElement : null;
  const keep = focused?.dataset.keep;
  const caret = keep ? [focused.selectionStart, focused.selectionEnd] : null;
  const scroll = panel.scrollTop;
  panel.innerHTML = html;
  panel.scrollTop = scroll;
  const next = keep ? panel.querySelector(`[data-keep="${CSS.escape(keep)}"]`) : null;
  if (!next) return;
  next.focus({ preventScroll: true });
  next.setSelectionRange(...caret);
}

function render() {
  if (view.edgeId && !edge(view.edgeId)) view.edgeId = "";
  if (view.nodeId && !node(view.nodeId)) view.nodeId = "";
  const { nodes, edges } = topologyState(view.state);
  const connected = edges.filter((item) => item.status === "connected").length;
  status.textContent = !nodes.length ? ""
    : connected ? `${nodes.length} Instances, ${connected} ${connected === 1 ? "connection" : "connections"}`
      : "Drag from one Instance to another to let it delegate work";
  empty.classList.toggle("hidden", nodes.length > 0);
  renderMap();
  renderPanel();
}

function saveLayout() {
  const nodes = canvas.positions();
  for (const { id, position } of nodes) moved.set(id, position);
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => actions().saveTopologyLayout?.({ nodes }), 450);
}

function tidy() {
  const { nodes, edges } = topologyState(view.state);
  if (!canvas || !nodes.length) return;
  canvas.move(arrange(nodes, edges), () => {
    canvas.fit();
    saveLayout();
  });
}

async function link(source, target) {
  if (!await actions().createTopologyEdge?.({ source, target })) return;
  const created = topologyState(view.state).edges.find((item) => item.source === source && item.target === target);
  if (!created) return;
  select({ edgeId: created.id });
  const asleep = [source, target].some((id) => node(id)?.kind === "local" && !nodeCondition(node(id), view.state).awake);
  if (created.canConnect && !asleep) await connect(created.id);
}

async function connect(id) {
  if (!edge(id) || view.connecting.has(id)) return;
  view.connecting.add(id);
  view.connectWhenReady.delete(id);
  view.linkErrors.delete(id);
  view.checks.delete(id);
  render();
  // A connection that lost its network has to be let go before it can be made again.
  if (edge(id).canDisconnect) await actions().disconnectTopologyEdge?.(id);
  const result = await actions().connectTopologyEdge?.(id);
  view.connecting.delete(id);
  if (!result?.ok) view.linkErrors.set(id, result || { message: "The connection could not be made." });
  render();
}

function startAndConnect(id) {
  const { source, target } = edge(id);
  view.linkErrors.delete(id);
  view.connectWhenReady.set(id, Date.now());
  for (const end of [source, target].map(node)) {
    const { awake, pending } = nodeCondition(end, view.state);
    if (end.kind === "local" && !awake && !pending) actions().startLocalInstance?.(end.containerId);
  }
  render();
}

function connectReadyLinks() {
  for (const [id, since] of view.connectWhenReady) {
    const waiting = edge(id);
    const ends = waiting ? [waiting.source, waiting.target].map(node) : [];
    if (waiting && Date.now() - since < START_PATIENCE_MS) {
      if (ends.every((end) => end && nodeCondition(end, view.state).awake)) connect(id);
      continue;
    }
    view.connectWhenReady.delete(id);
    if (waiting) view.linkErrors.set(id, { message: "An Instance took too long to start." });
  }
}

async function check(id) {
  if (view.checking.has(id)) return;
  view.checking.add(id);
  render();
  const result = await actions().probeTopologyEdge?.(id);
  view.checking.delete(id);
  view.checks.set(id, result || { ok: false });
  render();
}

async function send(key) {
  const message = String(view.drafts.get(key) || "").trim();
  if (!message || view.sending.has(key)) return;
  const via = key.startsWith("edge:") ? edge(key.slice(5)) : null;
  const targetId = via ? via.target : key.slice(5);
  view.sending.add(key);
  view.replies.delete(key);
  if (via) canvas?.say(via.source, message, "sent");
  render();
  const result = await actions().sendTopologyMessage?.({
    ...(via ? { edgeId: via.id, sourceNodeId: via.source } : {}),
    targetNodeId: targetId,
    contextId: view.chats.get(key) || "",
    message
  }) || { ok: false };
  view.sending.delete(key);
  // Follow-up questions stay in the chat the first one opened.
  if (!via && result.contextId) view.chats.set(key, result.contextId);
  view.replies.set(key, { ...result, from: node(targetId)?.label || "Instance" });
  if (result.ok && view.drafts.get(key)?.trim() === message) view.drafts.delete(key);
  if (result.ok && !result.pending) canvas?.say(targetId, bubbleText(result.response), "reply");
  render();
  panel.querySelector(".dm-topology-reply")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

async function saveProfile(id, patch) {
  const current = node(id);
  if (!current) return;
  if (await actions().setTopologyNodeProfile?.(id, { role: current.role || "peer", purpose: current.purpose || "", ...patch })) {
    view.purposeDrafts.delete(id);
    render();
  }
}

function openInstance(id) {
  const target = node(id);
  if (target?.kind === "remote") actions().openRemoteInstance?.(target.instanceId);
  else if (target) actions().openUi?.(target.containerId);
}

function openAddDialog() {
  document.getElementById("topologyAddDialog")?.remove();
  const selected = node(view.nodeId);
  const local = selected?.kind === "local" && !selected.missing ? selected : null;
  const choices = [
    { id: "new", symbol: "add_box", title: "New Instance", text: "Run another Agent Zero on this computer.", run: () => openCreateLocalInstanceDialog(view.state) },
    ...(local ? [{ id: "clone", symbol: "content_copy", title: `Clone ${local.label}`, text: "Start from a copy of the selected Instance.", run: () => openCloneInstanceDialog({ containerId: local.containerId, instanceName: local.label }) }] : []),
    { id: "remote", symbol: "public", title: "Remote Instance", text: "Add one that runs on a server, by its web address.", run: () => openAddRemoteInstanceDialog({ title: "Add remote Instance", onAdded: async () => actions().refresh?.() }) }
  ];
  const dialog = document.createElement("div");
  dialog.id = "topologyAddDialog";
  dialog.className = "dm-dialog-backdrop";
  dialog.innerHTML = `
    <div class="dm-dialog dm-topology-add-dialog" role="dialog" aria-modal="true" aria-labelledby="topologyAddTitle">
      <div class="dm-dialog-header">
        <h2 id="topologyAddTitle" class="dm-dialog-title">Add Instance</h2>
        ${dialogCloseHtml()}
      </div>
      <div class="dm-dialog-body dm-topology-choices">
        ${choices.map((choice) => `
          <button class="dm-topology-choice" type="button" data-choice="${choice.id}">
            <span class="material-symbols-outlined" aria-hidden="true">${choice.symbol}</span>
            <span><strong>${escapeHtml(choice.title)}</strong><span>${choice.text}</span></span>
          </button>`).join("")}
      </div>
    </div>`;
  dialog.addEventListener("mousedown", (event) => { if (event.target === dialog) closeDialog(dialog); });
  dialog.addEventListener("keydown", (event) => { if (event.key === "Escape") closeDialog(dialog); });
  dialog.addEventListener("click", (event) => {
    if (event.target.closest("[data-dialog-close]")) closeDialog(dialog);
    const choice = choices.find((item) => item.id === event.target.closest("[data-choice]")?.dataset.choice);
    if (!choice) return;
    closeDialog(dialog);
    choice.run();
  });
  document.body.appendChild(dialog);
  dialog.querySelector("[data-choice]")?.focus();
}

const panelActions = {
  "show-edge": (id) => select({ edgeId: id }),
  "start-connect": startAndConnect,
  start: (id) => actions().startLocalInstance?.(node(id)?.containerId),
  clone: (id) => openCloneInstanceDialog({ containerId: node(id)?.containerId, instanceName: node(id)?.label }),
  open: openInstance,
  remove: (id) => actions().deleteTopologyEdge?.(id),
  connect,
  check,
  "new-chat": (key) => {
    view.chats.delete(key);
    view.replies.delete(key);
    render();
    panel.querySelector(`[data-draft="${CSS.escape(key)}"]`)?.focus();
  }
};

function init() {
  document.getElementById("dmTopologyAdd").addEventListener("click", openAddDialog);
  document.getElementById("dmTopologyTidy").addEventListener("click", tidy);
  document.getElementById("dmTopologyFit").addEventListener("click", () => canvas?.fit());
  panel.addEventListener("click", (event) => {
    const target = event.target.closest("[data-action]");
    if (target) panelActions[target.dataset.action]?.(target.dataset.id);
  });
  panel.addEventListener("input", ({ target }) => {
    if (target.dataset.draft) view.drafts.set(target.dataset.draft, target.value);
    if (target.dataset.purpose) view.purposeDrafts.set(target.dataset.purpose, target.value);
  });
  panel.addEventListener("change", ({ target }) => {
    if (target.dataset.role) saveProfile(target.dataset.role, { role: target.value });
    if (target.dataset.purpose) saveProfile(target.dataset.purpose, { purpose: target.value });
    if (target.matches("[data-add-target]") && target.value) link(view.nodeId, target.value);
  });
  panel.addEventListener("submit", (event) => {
    event.preventDefault();
    send(event.target.dataset.send);
  });
  panel.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || !event.target.dataset.draft) return;
    event.preventDefault();
    send(event.target.dataset.draft);
  });
  window.addEventListener("dm:state", (event) => {
    view.state = event.detail || {};
    connectReadyLinks();
    render();
  });
  window.addEventListener("dm:nav", (event) => {
    if (event?.detail?.tab === "topology") window.setTimeout(() => { render(); canvas?.fit(); }, 0);
  });
  render();
}

init();
