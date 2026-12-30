import { remoteInstanceVisualSeed, toneForSeed } from "../card-visuals.js";
import { escapeHtml } from "../component-utils.js";
import { backgroundOperationForContainer, backgroundOperationLabel } from "../progress-eta.js";

const CARD = Object.freeze({ width: 196, height: 66 });
const COLUMN = CARD.width + 92;
const ROW = CARD.height + 36;
const GRID_COLUMN = CARD.width + 28;
const GRID_COLUMNS = 3;
const MISSING_COLOR = "#9ca3af";

const ROLES = Object.freeze([
  { id: "peer", label: "Teammate", hint: "Does its own work and passes on what fits others better." },
  { id: "coordinator", label: "Coordinator", hint: "Splits the work, hands it out and combines the results." },
  { id: "worker", label: "Worker", hint: "Does the work it gets and replies with the result." },
  { id: "tool", label: "Specialist", hint: "Does one kind of task and replies with only the result." }
]);

function roleOf(node = {}) {
  return ROLES.find((role) => role.id === node?.role) || ROLES[0];
}

function topologyState(state = {}) {
  const topology = state?.topology && typeof state.topology === "object" ? state.topology : {};
  return {
    nodes: Array.isArray(topology.nodes) ? topology.nodes.filter((node) => node?.id) : [],
    edges: Array.isArray(topology.edges) ? topology.edges.filter((edge) => edge?.id && edge.source && edge.target) : []
  };
}

function findTopologyNode(state = {}, nodeId = "") {
  return topologyState(state).nodes.find((node) => node.id === nodeId) || null;
}

function findTopologyEdge(state = {}, edgeId = "") {
  return topologyState(state).edges.find((edge) => edge.id === edgeId) || null;
}

function isMissing(node) {
  return !node || node.missing === true || node.available === false;
}

// What an Instance is doing right now, in one word, and whether it can take part.
function nodeCondition(node, state = {}) {
  if (isMissing(node)) return { word: "Missing", awake: false, pending: false };
  if (node.kind === "remote") {
    const health = (state?.remoteInstances || []).find((remote) => remote?.id === node.instanceId)?.health?.status;
    return health === "offline"
      ? { word: "Offline", awake: false, pending: false }
      : { word: "Remote", awake: true, pending: false };
  }
  const operation = backgroundOperationForContainer(state, node.containerId);
  if (operation) return { word: backgroundOperationLabel(operation), awake: false, pending: true };
  const awake = String(node.state || "").toLowerCase() === "running";
  return { word: awake ? "Running" : "Stopped", awake, pending: false };
}

// A card wears the colour and icon its Instance has everywhere else.
function cardForNode(node, state = {}) {
  const record = node.kind === "remote"
    ? (state?.remoteInstances || []).find((remote) => remote?.id === node.instanceId)
    : (state?.containers || []).find((container) => container?.containerId === node.containerId);
  const seed = node.kind === "remote" ? remoteInstanceVisualSeed({ url: node.url, name: node.label }) : node.containerId || node.label;
  const { word, awake, pending } = nodeCondition(node, state);
  return {
    id: node.id,
    label: node.label || "Instance",
    icon: (node.kind === "remote" ? record?.icon : record?.instanceIcon) || "",
    color: isMissing(node) ? MISSING_COLOR : toneForSeed(seed, node.instanceColor || "").fg,
    word,
    awake,
    pending,
    missing: isMissing(node),
    role: node.role && node.role !== "peer" ? roleOf(node).label : ""
  };
}

// `tone` drives the arrow; `text` says the same in the panel.
function linkCondition(edge, state = {}) {
  const ends = [edge.source, edge.target].map((id) => findTopologyNode(state, id));
  if (edge.status === "missing_endpoint" || ends.some(isMissing)) return { tone: "problem", text: "Instance missing" };
  if (edge.mode === "metadata") return { tone: "note", text: "Note only" };
  // Docker lets go of a stopped Instance and takes it back when it starts again.
  const asleep = ends.find((node) => !nodeCondition(node, state).awake);
  if (asleep && ["connected", "not_attached"].includes(edge.status)) return { tone: "paused", text: `Waiting for ${asleep.label}` };
  if (edge.status === "connected") return { tone: "on", text: "Connected" };
  return edge.canDisconnect ? { tone: "problem", text: "Needs reconnecting" } : { tone: "off", text: "Not connected" };
}

// Nothing remote can reach an Instance on this computer, and one arrow each way is enough.
function canLink(state, sourceId, targetId) {
  const source = findTopologyNode(state, sourceId);
  const target = findTopologyNode(state, targetId);
  if (sourceId === targetId || isMissing(source) || isMissing(target)) return false;
  if (source.kind === "remote" && target.kind === "local") return false;
  return !topologyState(state).edges.some((edge) => edge.source === sourceId && edge.target === targetId);
}

// Teams read left to right, from who asks to who does the work. Instances without
// arrows wait in a grid below, so no arrow has to pass behind them.
function arrange(nodes = [], edges = []) {
  const ids = nodes.map((node) => node.id);
  const known = new Set(ids);
  const links = edges.filter((edge) => known.has(edge.source) && known.has(edge.target));
  const depth = new Map();
  const team = new Map();
  for (const { source, target } of links) for (const id of [source, target]) if (!team.has(id)) team.set(id, id);
  const find = (id) => (team.get(id) === id ? id : find(team.get(id)));
  for (const { source, target } of links) team.set(find(source), find(target));

  // Breadth first from the Instances nobody delegates to, so a loop still ends.
  const visit = (starts) => {
    const queue = starts.filter((id) => !depth.has(id));
    for (const id of queue) depth.set(id, 0);
    while (queue.length) {
      const id = queue.shift();
      for (const { source, target } of links) {
        if (source !== id || depth.has(target)) continue;
        depth.set(target, depth.get(id) + 1);
        queue.push(target);
      }
    }
  };
  const targets = new Set(links.map((edge) => edge.target));
  visit(ids.filter((id) => team.has(id) && !targets.has(id)));
  for (const id of ids) if (team.has(id)) visit([id]);

  const positions = new Map();
  let top = 0;
  for (const root of new Set([...team.keys()].map(find))) {
    const columns = [];
    for (const id of ids) if (team.has(id) && find(id) === root) (columns[depth.get(id)] ||= []).push(id);
    const height = Math.max(...columns.map((column) => column?.length || 0));
    columns.forEach((column, x) => column.forEach((id, y) => {
      positions.set(id, { x: x * COLUMN, y: top + (y + (height - column.length) / 2) * ROW });
    }));
    top += height * ROW;
  }
  if (top) top += ROW / 2;
  ids.filter((id) => !team.has(id)).forEach((id, index) => {
    positions.set(id, { x: (index % GRID_COLUMNS) * GRID_COLUMN, y: top + Math.floor(index / GRID_COLUMNS) * ROW });
  });
  return positions;
}

function savedPosition(node) {
  const x = Number(node?.position?.x);
  const y = Number(node?.position?.y);
  return node?.position && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

// Positions people chose stay. A new Instance lands below them; a map nobody has
// touched yet is arranged as a whole.
function placeNodes(nodes = [], edges = [], overrides = new Map()) {
  const positions = new Map();
  for (const node of nodes) {
    const position = overrides.get(node.id) || savedPosition(node);
    if (position) positions.set(node.id, position);
  }
  if (!positions.size) return arrange(nodes, edges);
  const placed = [...positions.values()];
  const left = Math.min(...placed.map((position) => position.x));
  const top = Math.max(...placed.map((position) => position.y)) + ROW * 1.5;
  nodes.filter((node) => !positions.has(node.id)).forEach((node, index) => {
    positions.set(node.id, { x: left + (index % GRID_COLUMNS) * GRID_COLUMN, y: top + Math.floor(index / GRID_COLUMNS) * ROW });
  });
  return positions;
}

// Agents answer in Markdown. The panel shows its common parts; everything is escaped
// first, so a reply can never add markup of its own.
function replyHtml(text) {
  const inline = (line) => line
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  const source = String(text || "").replace(/<\/?latex>/g, "").trim();
  return source.split(/^```.*$/m).map((part, index) => {
    if (index % 2) return `<pre>${escapeHtml(part.replace(/^\n|\n$/g, ""))}</pre>`;
    return escapeHtml(part).trim().split(/\n{2,}/).filter(Boolean).map((block) => `<p>${block.split("\n").map((line) => {
      const heading = line.match(/^#{1,6}\s+(.*)$/);
      return heading ? `<strong>${heading[1].replaceAll("**", "")}</strong>` : inline(line.replace(/^(\s*)[-*]\s+/, "$1• "));
    }).join("\n")}</p>`).join("");
  }).join("");
}

// One line for a speech bubble: the answer without its headings and marks.
function bubbleText(text) {
  const lines = String(text || "").replace(/<\/?latex>|\*\*|`/g, "").split("\n");
  const body = lines.filter((line) => line.trim() && !/^#{1,6}\s/.test(line));
  return (body.length ? body : lines).join(" ").replace(/\s+/g, " ").trim();
}

function secondsText(ms) {
  const value = ms === null || ms === undefined ? NaN : Number(ms);
  if (!Number.isFinite(value) || value < 0) return "";
  if (value < 1000) return "under a second";
  const seconds = Math.round(value / 1000);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

export {
  CARD,
  ROLES,
  arrange,
  bubbleText,
  canLink,
  cardForNode,
  findTopologyEdge,
  findTopologyNode,
  isMissing,
  linkCondition,
  nodeCondition,
  placeNodes,
  replyHtml,
  roleOf,
  secondsText,
  topologyState
};
