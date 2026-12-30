import { escapeHtml } from "../component-utils.js";
import {
  ROLES,
  canLink,
  cardForNode,
  findTopologyEdge,
  findTopologyNode,
  linkCondition,
  nodeCondition,
  replyHtml,
  roleOf,
  secondsText,
  topologyState
} from "./topology-model.js";

// Every function returns HTML from `view`: the Launcher state plus what the page
// remembers itself (drafts, replies, checks and running work).

function icon(name, spin = false) {
  return `<span class="material-symbols-outlined${spin ? " dm-icon-spin" : ""}" aria-hidden="true">${name}</span>`;
}

function button({ action, label, symbol, id = "", tone = "", busy = false, disabled = false }) {
  return `
    <button class="button${tone ? ` ${tone}` : ""}" type="button" data-action="${action}" data-id="${escapeHtml(id)}"${busy || disabled ? " disabled" : ""}>
      ${icon(busy ? "progress_activity" : symbol, busy)}<span>${escapeHtml(label)}</span>
    </button>`;
}

function section(title, body) {
  return body ? `<section class="dm-topology-section">${title ? `<h3>${escapeHtml(title)}</h3>` : ""}${body}</section>` : "";
}

function notice(tone, text) {
  const symbols = { ok: "check_circle", error: "error", busy: "progress_activity" };
  return `<p class="dm-topology-notice is-${tone}" role="status">${icon(symbols[tone], tone === "busy")}<span>${escapeHtml(text)}</span></p>`;
}

function linkRow(view, edge, label) {
  const { tone, text } = linkCondition(edge, view.state);
  return `
    <button class="dm-topology-row" type="button" data-action="show-edge" data-id="${escapeHtml(edge.id)}">
      <span class="dm-topology-dot is-${tone}" aria-hidden="true"></span>
      <span class="dm-topology-row-name">${escapeHtml(label)}</span>
      ${tone === "on" ? "" : `<span class="dm-topology-row-word">${escapeHtml(text)}</span>`}
    </button>`;
}

function purposeField(view, node, label, hint = "") {
  return `
    <label class="dm-field">
      <span class="dm-field-label">${escapeHtml(label)}</span>
      <textarea class="dm-text-input" rows="2" maxlength="200" placeholder="For example: runs code and fixes failing tests" data-purpose="${escapeHtml(node.id)}" data-keep="purpose:${escapeHtml(node.id)}">${escapeHtml(view.purposeDrafts.get(node.id) ?? node.purpose ?? "")}</textarea>
      ${hint ? `<span class="dm-field-hint">${escapeHtml(hint)}</span>` : ""}
    </label>`;
}

function composer(view, key, placeholder, disabled = false) {
  const busy = view.sending.has(key);
  const reply = view.replies.get(key);
  return `
    <form class="dm-topology-composer" data-send="${escapeHtml(key)}">
      <textarea class="dm-text-input" rows="2" maxlength="8000" aria-label="Message" placeholder="${escapeHtml(placeholder)}" data-draft="${escapeHtml(key)}" data-keep="draft:${escapeHtml(key)}"${disabled ? " disabled" : ""}>${escapeHtml(view.drafts.get(key) || "")}</textarea>
      <button class="button dm-icon-button confirm" type="submit" title="Send" aria-label="Send"${busy || disabled ? " disabled" : ""}>${icon(busy ? "progress_activity" : "arrow_upward", busy)}</button>
    </form>
    ${busy ? notice("busy", "Working on it. This can take a few minutes.") : reply ? answerHtml(reply, key, view.chats.has(key)) : ""}`;
}

function answerHtml(reply, key, followUp) {
  if (!reply.ok) return notice("error", reply.error || "No reply.");
  if (reply.pending) return notice("busy", `${reply.from} accepted the work and is still on it. Open it to follow along.`);
  const time = secondsText(reply.elapsedMs);
  return `
    <div class="dm-topology-reply">
      <div class="dm-topology-reply-from">
        <span>${escapeHtml(reply.from)}${time ? `, ${escapeHtml(time)}` : ""}</span>
        ${followUp ? `<button class="dm-text-button" type="button" data-action="new-chat" data-id="${escapeHtml(key)}">New chat</button>` : ""}
      </div>
      ${replyHtml(reply.response || "Done, without a written reply.")}
    </div>`;
}

function headerHtml(card, title, detail) {
  return `
    <header class="dm-topology-inspector-header"${card ? ` style="--card-color:${escapeHtml(card.color)}"` : ""}>
      <h2>${title}</h2>
      <p>${escapeHtml(detail)}</p>
    </header>`;
}

function overviewHtml(view) {
  const { nodes, edges } = topologyState(view.state);
  if (!nodes.length) return "";
  const name = (id) => findTopologyNode(view.state, id)?.label || "Missing";
  const steps = [
    ["Draw an arrow", "Point at an Instance, then drag its blue dot to another one."],
    ["Say what each is good at", "Select an Instance and describe it in a few words."],
    ["Ask the first one", "It brings in its teammates when they fit the work."]
  ];
  return `
    ${edges.length ? section("Who delegates to whom", `<div class="dm-topology-rows">${edges.map((edge) => linkRow(view, edge, `${name(edge.source)} → ${name(edge.target)}`)).join("")}</div>`) : ""}
    <section class="dm-topology-section">
      <h3>${edges.length ? "How it works" : "Let your Instances work together"}</h3>
      <ol class="dm-topology-steps">${steps.map(([title, text]) => `<li><strong>${title}</strong><span>${text}</span></li>`).join("")}</ol>
    </section>`;
}

function nodeHtml(view, node) {
  const { state } = view;
  const { nodes, edges } = topologyState(state);
  const condition = nodeCondition(node, state);
  const card = cardForNode(node, state);
  const label = card.label;
  if (card.missing) {
    return `${headerHtml(card, escapeHtml(label), "This Instance no longer exists. Remove its arrows to clear it from the map.")}
      ${section("Arrows", `<div class="dm-topology-rows">${edges.filter((edge) => edge.source === node.id || edge.target === node.id).map((edge) => linkRow(view, edge, findTopologyNode(state, edge.source === node.id ? edge.target : edge.source)?.label || "Missing")).join("")}</div>`)}`;
  }

  const name = (id) => findTopologyNode(state, id)?.label || "Missing";
  const outgoing = edges.filter((edge) => edge.source === node.id);
  const incoming = edges.filter((edge) => edge.target === node.id);
  const candidates = nodes.filter((other) => canLink(state, node.id, other.id));
  const asleep = !condition.awake;
  const role = roleOf(node);
  const add = candidates.length ? `
    <select class="dm-text-input" data-add-target aria-label="Let ${escapeHtml(label)} delegate to another Instance">
      <option value="">${outgoing.length ? "Add another..." : "Choose an Instance..."}</option>
      ${candidates.map((other) => `<option value="${escapeHtml(other.id)}">${escapeHtml(other.label)}</option>`).join("")}
    </select>` : "";

  return `
    ${headerHtml(card, escapeHtml(label), node.kind === "remote" ? `${condition.word}, ${node.url || ""}`.replace(/, $/, "") : condition.word)}
    <div class="dm-topology-buttons">
      ${node.kind === "local" && !condition.awake ? button({ action: "start", id: node.id, label: condition.pending ? condition.word : "Start", symbol: "play_arrow", tone: "confirm", busy: condition.pending }) : button({ action: "open", id: node.id, label: "Open UI", symbol: "open_in_new" })}
      ${node.kind === "local" ? button({ action: "clone", id: node.id, label: "Clone", symbol: "content_copy" }) : ""}
    </div>
    ${section("", `
      ${purposeField(view, node, "What is it good at?")}
      <label class="dm-field">
        <span class="dm-field-label">Role</span>
        <select class="dm-text-input" data-role="${escapeHtml(node.id)}">
          ${ROLES.map((option) => `<option value="${option.id}"${option === role ? " selected" : ""}>${option.label}</option>`).join("")}
        </select>
        <span class="dm-field-hint">${role.hint}</span>
      </label>`)}
    ${section("Can delegate to", `${outgoing.length ? `<div class="dm-topology-rows">${outgoing.map((edge) => linkRow(view, edge, name(edge.target))).join("")}</div>` : ""}${add}`)}
    ${incoming.length ? section("Gets work from", `<div class="dm-topology-rows">${incoming.map((edge) => linkRow(view, edge, name(edge.source))).join("")}</div>`) : ""}
    ${section(`Ask ${label}`, composer(view, `node:${node.id}`, asleep ? `${label} is not running` : outgoing.length ? "It can bring in its teammates" : "What should it do?", asleep))}`;
}

function edgeHtml(view, edge) {
  const { state } = view;
  const source = findTopologyNode(state, edge.source);
  const target = findTopologyNode(state, edge.target);
  const from = source?.label || "Missing";
  const to = target?.label || "Missing";
  const { tone, text } = linkCondition(edge, state);
  const connecting = view.connecting.has(edge.id);
  const waiting = view.connectWhenReady.has(edge.id);
  const error = view.linkErrors.get(edge.id);
  const asleep = [source, target].filter((node) => node?.kind === "local" && !nodeCondition(node, state).awake);
  const stopped = asleep.filter((node) => !nodeCondition(node, state).pending);
  const title = `${escapeHtml(from)} <span aria-label="delegates to">&rarr;</span> ${escapeHtml(to)}`;
  const remove = button({ action: "remove", id: edge.id, label: "Remove arrow", symbol: "delete", disabled: connecting });

  if (tone === "note") {
    return `${headerHtml(null, title, text)}
      <p class="dm-topology-note">${escapeHtml(from)} is remote and cannot reach ${escapeHtml(to)} on this computer. Draw the arrow the other way to delegate.</p>
      <div class="dm-topology-buttons">${remove}</div>`;
  }

  if (tone === "off" || tone === "problem" || connecting || waiting) {
    const names = stopped.map((node) => node.label).join(" and ");
    const connect = waiting && !connecting ? notice("busy", `Starting ${asleep.map((node) => node.label).join(" and ") || "up"}, then connecting.`)
      : connecting ? notice("busy", `Introducing ${to} to ${from}.`)
        : text === "Instance missing" ? ""
          : stopped.length ? button({ action: "start-connect", id: edge.id, label: `Start ${names} and connect`, symbol: "play_arrow", tone: "confirm" })
            : button({ action: "connect", id: edge.id, label: error ? "Try again" : tone === "problem" ? "Reconnect" : "Connect", symbol: "link", tone: "confirm" });
    const signIn = String(error?.code || "").startsWith("TOPOLOGY_SIGN_IN");
    return `
      ${headerHtml(null, title, connecting ? "Connecting" : waiting ? "Starting" : text)}
      ${!connecting && !waiting ? `<p class="dm-topology-note">${escapeHtml(names ? `Both need to be running to connect.` : `Once connected, ${from} can send work to ${to}.`)}</p>` : ""}
      ${error && !connecting && !waiting ? notice("error", error.message) : ""}
      ${connect}
      <div class="dm-topology-buttons">
        ${signIn ? [source, target].map((node) => button({ action: "open", id: node.id, label: `Open ${node.label}`, symbol: "open_in_new" })).join("") : ""}
        ${connecting ? "" : remove}
      </div>`;
  }

  const check = view.checks.get(edge.id);
  const checking = view.checking.has(edge.id);
  return `
    ${headerHtml(null, title, text)}
    <p class="dm-topology-note">${escapeHtml(tone === "paused" ? `${from} knows ${to}, but both need to be running.` : `${from} can send work to ${to} on its own.`)}</p>
    ${asleep.map((node) => button({ action: "start", id: node.id, label: stopped.includes(node) ? `Start ${node.label}` : `${node.label} is starting`, symbol: "play_arrow", tone: "confirm", busy: !stopped.includes(node) })).join("")}
    ${section("", purposeField(view, target, `What is ${to} good at?`, `${from} uses this to decide what to send.`))}
    ${source.kind === "local" ? section("Try it", composer(view, `edge:${edge.id}`, `Send ${to} a message as ${from}`, tone === "paused")) : ""}
    ${checking ? notice("busy", "Checking the connection.") : check ? notice(check.ok ? "ok" : "error", checkText(check, source, to)) : ""}
    <div class="dm-topology-buttons">
      ${button({ action: "check", id: edge.id, label: "Check", symbol: "network_check", disabled: checking || tone === "paused" })}
      ${remove}
    </div>`;
}

// Nothing can be run on a remote source, so its check only shows that the target answers.
function checkText(check, source, to) {
  if (!check.ok) return check.error || `${to} does not answer.`;
  return source?.kind === "remote" ? `${to} answers this computer.` : `${source?.label} reaches ${to}.`;
}

function panelHtml(view) {
  const edge = findTopologyEdge(view.state, view.edgeId);
  if (edge) return edgeHtml(view, edge);
  const node = findTopologyNode(view.state, view.nodeId);
  return node ? nodeHtml(view, node) : overviewHtml(view);
}

export { panelHtml };
