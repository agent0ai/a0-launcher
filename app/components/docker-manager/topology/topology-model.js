import { remoteInstanceVisualSeed, toneForSeed } from "../card-visuals.js";

const MISSING_TONE = { fg: "#9ca3af", border: "#6b7280" };

function topologyState(state = {}) {
  const topology = state?.topology && typeof state.topology === "object" ? state.topology : {};
  return {
    version: 1,
    networkName: typeof topology.networkName === "string" ? topology.networkName : "a0-launcher-topology",
    nodes: Array.isArray(topology.nodes) ? topology.nodes : [],
    edges: Array.isArray(topology.edges) ? topology.edges : []
  };
}

// A node wears the colour of its Instance card.
function nodeTone(node = {}) {
  if (node.missing || node.available === false) return MISSING_TONE;
  const seed = node.kind === "remote" ? remoteInstanceVisualSeed({ url: node.url, name: node.label }) : node.containerId || node.label;
  const { fg } = toneForSeed(seed, node.instanceColor || "");
  return { fg, border: fg };
}

function shortNodeKind(node = {}) {
  if (node.kind === "remote") return "Remote";
  return "Local";
}

function nodeSubtitle(node = {}) {
  if (node.missing || node.available === false) return "Missing";
  if (node.kind === "remote") return node.url || "Remote";
  const state = typeof node.state === "string" && node.state ? node.state : "local";
  const version = typeof node.versionTag === "string" && node.versionTag ? node.versionTag : "";
  return version ? `${state} - ${version}` : state;
}

function edgeStatusLabel(edge = {}) {
  const status = typeof edge.status === "string" ? edge.status : "";
  if (status === "connected") return "Delegates to";
  if (status === "metadata") return "Reference";
  if (status === "missing_endpoint") return "Missing endpoint";
  if (status === "missing_network") return "Network missing";
  if (status === "network_conflict") return "Name conflict";
  if (status === "not_attached") return "Not attached";
  return edge.mode === "local_network" ? "Not connected" : "Reference";
}

function edgeClasses(edge = {}) {
  const classes = ["topology-edge"];
  const status = typeof edge.status === "string" ? edge.status : "";
  if (status) classes.push(`status-${status.replace(/_/g, "-")}`);
  if (edge.mode === "metadata") classes.push("metadata-edge");
  return classes.join(" ");
}

function graphElementsFromState(state = {}) {
  const topology = topologyState(state);
  const elements = [];

  for (const node of topology.nodes) {
    if (!node?.id) continue;
    const tone = nodeTone(node);
    elements.push({
      group: "nodes",
      data: {
        id: node.id,
        label: node.label || "Instance",
        subtitle: nodeSubtitle(node),
        role: node.role || "peer",
        kind: shortNodeKind(node),
        fg: tone.fg,
        border: tone.border,
        missing: node.missing === true || node.available === false
      },
      classes: [
        "topology-node",
        node.kind === "remote" ? "remote-node" : "local-node",
        node.missing || node.available === false ? "missing-node" : "",
        `role-${node.role || "peer"}`
      ].filter(Boolean).join(" "),
      position: node.position && Number.isFinite(Number(node.position.x)) && Number.isFinite(Number(node.position.y))
        ? { x: Number(node.position.x), y: Number(node.position.y) }
        : undefined
    });
  }

  for (const edge of topology.edges) {
    if (!edge?.id || !edge.source || !edge.target) continue;
    elements.push({
      group: "edges",
      data: {
        id: edge.id,
        source: edge.source,
        target: edge.target,
        label: edgeStatusLabel(edge),
        name: edge.label || edgeStatusLabel(edge)
      },
      classes: edgeClasses(edge)
    });
  }

  return elements;
}

// Nodes nobody has placed yet line up in rows of three below the ones that are.
function placeNodes(elements = []) {
  const placed = elements.filter((element) => element.position);
  const top = placed.length ? Math.max(...placed.map((element) => element.position.y)) + 140 : 0;
  const left = placed.length ? Math.min(...placed.map((element) => element.position.x)) : 0;
  let index = 0;
  return elements.map((element) => {
    if (element.group !== "nodes" || element.position) return element;
    const position = { x: left + (index % 3) * 200, y: top + Math.floor(index / 3) * 140 };
    index += 1;
    return { ...element, position };
  });
}

function topologyStructureKey(topology = {}) {
  const normalized = topologyState({ topology });
  const nodeKey = normalized.nodes
    .map((node) => [
      node?.id || "",
      node?.kind || "",
      node?.available === false || node?.missing === true ? "missing" : "available"
    ].join(":"))
    .sort()
    .join(",");
  const edgeKey = normalized.edges
    .map((edge) => [
      edge?.id || "",
      edge?.source || "",
      edge?.target || "",
      edge?.mode || ""
    ].join(":"))
    .sort()
    .join(",");
  return `${nodeKey}|${edgeKey}`;
}

function findTopologyNode(state = {}, nodeId = "") {
  return topologyState(state).nodes.find((node) => node?.id === nodeId) || null;
}

function findTopologyEdge(state = {}, edgeId = "") {
  return topologyState(state).edges.find((edge) => edge?.id === edgeId) || null;
}

function activeTopologyNodeIdsFromTabs(state = {}) {
  const snapshot = state?.instanceTabs && typeof state.instanceTabs === "object" ? state.instanceTabs : {};
  const tabs = Array.isArray(snapshot.tabs) ? snapshot.tabs : [];
  const activeTabId = typeof snapshot.activeTabId === "string" ? snapshot.activeTabId : "";
  const byNodeId = new Map();

  for (const tab of tabs) {
    if (!tab || typeof tab !== "object") continue;
    const kind = typeof tab.kind === "string" ? tab.kind : "";
    if (kind !== "local" && kind !== "remote") continue;
    const id = kind === "remote"
      ? (typeof tab.instanceId === "string" ? tab.instanceId : "")
      : (typeof tab.containerId === "string" ? tab.containerId : "");
    if (!id) continue;

    const nodeId = `${kind === "remote" ? "remote" : "local"}:${id}`;
    const existing = byNodeId.get(nodeId) || { nodeId, active: false, loading: false };
    const isActive = tab.active === true || (activeTabId && tab.id === activeTabId);
    byNodeId.set(nodeId, {
      nodeId,
      active: existing.active || isActive,
      loading: existing.loading || tab.loading === true
    });
  }

  return [...byNodeId.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId));
}

export {
  activeTopologyNodeIdsFromTabs,
  edgeStatusLabel,
  findTopologyEdge,
  findTopologyNode,
  graphElementsFromState,
  placeNodes,
  topologyStructureKey,
  topologyState
};
