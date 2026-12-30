import { createInstanceIcon, normalizedInstanceIconId } from "../card-visuals.js";
import { CARD } from "./topology-model.js";

const LINE = { on: "#34d399", paused: "#8a8f98", off: "#8a8f98", note: "#5b6068", problem: "#f59e0b" };
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

function graphStyle() {
  const tones = Object.entries(LINE).map(([tone, color]) => ({
    selector: `.tone-${tone}`,
    style: { "line-color": color, "target-arrow-color": color, ...(tone === "on" ? {} : { "line-style": "dashed" }) }
  }));
  return [
    // Cytoscape only handles positions and pointers here; the visible cards are HTML.
    {
      selector: "node",
      style: { "background-opacity": 0, "border-width": 0, "overlay-opacity": 0, height: CARD.height, shape: "round-rectangle", width: CARD.width }
    },
    {
      selector: "edge",
      style: {
        "arrow-scale": 1.2,
        "curve-style": "bezier",
        "color": "#d4d4d4",
        "font-family": "Rubik, Arial, Helvetica, sans-serif",
        "font-size": 11,
        "label": "data(label)",
        "line-dash-pattern": [7, 6],
        "overlay-opacity": 0,
        "target-arrow-shape": "triangle",
        "text-background-color": "#131313",
        "text-background-opacity": 1,
        "text-background-padding": 4,
        "width": 2
      }
    },
    ...tones,
    { selector: "edge.is-hover", style: { width: 3 } },
    { selector: "edge:selected", style: { "line-color": "#f8fafc", "target-arrow-color": "#f8fafc", width: 3 } },
    { selector: "edge.is-working", style: { "line-style": "dashed", width: 3 } }
  ];
}

function cardElement(id) {
  const card = document.createElement("div");
  card.className = "dm-topology-card";
  card.dataset.id = id;
  card.tabIndex = 0;
  card.setAttribute("role", "button");
  card.style.width = `${CARD.width}px`;
  card.style.height = `${CARD.height}px`;
  return card;
}

function fillCard(card, data) {
  const icon = document.createElement("span");
  icon.className = "dm-rail-icon";
  icon.setAttribute("aria-hidden", "true");
  if (data.pending) icon.append(createInstanceIcon({ loading: true }));
  else if (normalizedInstanceIconId(data.icon)) icon.append(createInstanceIcon({ icon: data.icon }));
  else icon.classList.add("is-symbol");

  const text = document.createElement("span");
  text.className = "dm-topology-card-text";
  const name = document.createElement("strong");
  name.textContent = data.label;
  const detail = document.createElement("span");
  detail.textContent = [data.role, data.word].filter(Boolean).join(" · ");
  text.append(name, detail);

  const handle = document.createElement("span");
  handle.className = "dm-topology-handle";
  handle.title = "Drag to another Instance to let this one delegate to it";
  handle.setAttribute("aria-hidden", "true");

  card.replaceChildren(icon, text, ...(data.missing ? [] : [handle]));
  card.title = data.label;
  card.setAttribute("aria-label", `${data.label}, ${detail.textContent}`);
}

// Draws the map and turns pointer work into three intents: select, link and move.
function createTopologyCanvas({ graphEl, cardsEl, bubblesEl, onSelect, onLink, onMove, mayLink }) {
  const cy = window.cytoscape({
    container: graphEl,
    elements: [],
    minZoom: 0.35,
    maxZoom: 1.8,
    style: [...graphStyle(), { selector: "core", style: { "active-bg-opacity": 0 } }]
  });
  const cards = new Map();
  const bubbles = new Map();
  let linking = null;
  let frame = 0;

  const line = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  line.setAttribute("class", "dm-topology-draft");
  line.innerHTML = "<path />";
  cardsEl.append(line);

  function placeBubbles() {
    for (const [id, element] of bubbles) {
      const node = cy.getElementById(id);
      if (!node.length) continue;
      const { x, y } = node.renderedPosition();
      element.style.left = `${Math.round(x)}px`;
      element.style.top = `${Math.round(y - (CARD.height / 2) * cy.zoom() - 8)}px`;
    }
  }

  function follow() {
    const { x, y } = cy.pan();
    cardsEl.style.transform = `translate(${x}px, ${y}px) scale(${cy.zoom()})`;
    placeBubbles();
  }

  function placeCard(node) {
    const card = cards.get(node.id());
    const { x, y } = node.position();
    if (card) card.style.translate = `${x - CARD.width / 2}px ${y - CARD.height / 2}px`;
  }

  function animate(time) {
    const working = cy.edges(".is-working");
    frame = working.length && !reducedMotion.matches ? requestAnimationFrame(animate) : 0;
    working.style("line-dash-offset", -Math.round(time / 30) % 1300);
  }

  cy.on("viewport resize", follow);
  cy.on("position", "node", (event) => { placeCard(event.target); placeBubbles(); });
  cy.on("dragfree", "node", () => onMove());
  cy.on("tap", (event) => {
    if (event.target === cy) onSelect({});
    else onSelect(event.target.isNode() ? { nodeId: event.target.id() } : { edgeId: event.target.id() });
  });
  cy.on("mouseover mouseout", "node, edge", (event) => {
    const over = event.type === "mouseover";
    graphEl.style.cursor = over ? "pointer" : "";
    if (event.target.isNode()) cards.get(event.target.id())?.classList.toggle("is-hover", over);
    else event.target.toggleClass("is-hover", over);
  });

  function modelPoint(event) {
    const box = graphEl.getBoundingClientRect();
    const pan = cy.pan();
    return { x: (event.clientX - box.left - pan.x) / cy.zoom(), y: (event.clientY - box.top - pan.y) / cy.zoom() };
  }

  function nodeAt({ x, y }) {
    return cy.nodes().toArray().find((node) => {
      const at = node.position();
      return Math.abs(at.x - x) <= CARD.width / 2 + 6 && Math.abs(at.y - y) <= CARD.height / 2 + 6;
    })?.id() || "";
  }

  function endLink(done = false) {
    if (!linking) return;
    const { source, target } = linking;
    linking = null;
    cardsEl.classList.remove("is-linking");
    line.classList.remove("is-visible");
    for (const card of cards.values()) card.classList.remove("can-receive", "is-target");
    if (done && target) onLink(source, target);
    else if (done) onSelect({ nodeId: source });
  }

  cardsEl.addEventListener("pointerdown", (event) => {
    const handle = event.target.closest(".dm-topology-handle");
    if (!handle || event.button !== 0) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    linking = { source: handle.closest(".dm-topology-card").dataset.id, target: "" };
    cardsEl.classList.add("is-linking");
    for (const [id, card] of cards) card.classList.toggle("can-receive", mayLink(linking.source, id));
  });
  cardsEl.addEventListener("pointermove", (event) => {
    if (!linking) return;
    const point = modelPoint(event);
    const over = nodeAt(point);
    linking.target = over && mayLink(linking.source, over) ? over : "";
    for (const [id, card] of cards) card.classList.toggle("is-target", id === linking.target);
    const from = cy.getElementById(linking.source).position();
    const start = { x: from.x + CARD.width / 2, y: from.y };
    line.classList.add("is-visible");
    line.firstChild.setAttribute("d", `M ${start.x} ${start.y} L ${point.x} ${point.y}`);
  });
  cardsEl.addEventListener("pointerup", () => endLink(true));
  cardsEl.addEventListener("pointercancel", () => endLink());
  window.addEventListener("keydown", (event) => { if (event.key === "Escape") endLink(); });
  cardsEl.addEventListener("keydown", (event) => {
    if ((event.key !== "Enter" && event.key !== " ") || !event.target.matches(".dm-topology-card")) return;
    event.preventDefault();
    onSelect({ nodeId: event.target.dataset.id });
  });

  return {
    // Changes only what differs, so a refresh never interrupts a drag or takes the focus.
    render({ nodes, edges, positions, selected }) {
      const wanted = new Set([...nodes, ...edges].map((item) => item.id));
      cy.batch(() => {
        cy.elements().filter((element) => !wanted.has(element.id())).remove();
        for (const node of nodes) {
          const existing = cy.getElementById(node.id);
          const position = positions.get(node.id);
          if (!existing.length) cy.add({ group: "nodes", data: { id: node.id }, position: { ...position } });
          else if (!existing.grabbed()) existing.position({ ...position });
        }
        for (const { id, source, target, tone, label, working } of edges) {
          const classes = `tone-${tone}${working ? " is-working" : ""}`;
          const existing = cy.getElementById(id);
          if (existing.length) existing.data("label", label).classes(classes);
          else cy.add({ group: "edges", data: { id, source, target, label }, classes });
        }
        cy.elements().unselect();
        if (selected) cy.getElementById(selected).select();
      });
      for (const [id, card] of cards) if (!wanted.has(id)) { card.remove(); cards.delete(id); }
      for (const data of nodes) {
        let card = cards.get(data.id);
        if (!card) {
          card = cardElement(data.id);
          cards.set(data.id, card);
          cardsEl.append(card);
        }
        const key = JSON.stringify(data);
        if (card.dataset.key !== key) {
          card.dataset.key = key;
          card.style.setProperty("--card-color", data.color);
          card.classList.toggle("is-asleep", !data.awake && !data.pending);
          fillCard(card, data);
        }
        card.classList.toggle("is-selected", data.id === selected);
        placeCard(cy.getElementById(data.id));
      }
      if (!frame && cy.edges(".is-working").length) frame = requestAnimationFrame(animate);
      follow();
    },
    fit() {
      cy.resize();
      if (!cy.nodes().length) return;
      cy.fit(undefined, 48);
      if (cy.zoom() > 1) {
        cy.zoom(1);
        cy.center();
      }
      follow();
    },
    move(positions, done) {
      const nodes = cy.nodes();
      if (reducedMotion.matches) {
        nodes.positions((node) => positions.get(node.id()) || node.position());
        done();
        return;
      }
      Promise.all(nodes.map((node) => node.animation({ position: positions.get(node.id()) || node.position() }, { duration: 260 }).play().promise())).then(done);
    },
    positions() {
      return cy.nodes().map((node) => ({ id: node.id(), position: { x: Math.round(node.position("x")), y: Math.round(node.position("y")) } }));
    },
    say(nodeId, text, tone = "reply", duration = 8000) {
      const value = String(text || "").replace(/\s+/g, " ").trim();
      if (!value || !cy.getElementById(nodeId).length) return;
      bubbles.get(nodeId)?.remove();
      const element = document.createElement("div");
      element.className = `dm-topology-bubble is-${tone}`;
      element.textContent = value.length > 90 ? `${value.slice(0, 89)}…` : value;
      bubbles.set(nodeId, element);
      bubblesEl.append(element);
      placeBubbles();
      window.setTimeout(() => {
        element.remove();
        if (bubbles.get(nodeId) === element) bubbles.delete(nodeId);
      }, duration);
    }
  };
}

export { createTopologyCanvas };
