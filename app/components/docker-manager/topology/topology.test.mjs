import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CARD, arrange, bubbleText, canLink, cardForNode, linkCondition, placeNodes, replyHtml, secondsText } from './topology-model.js';
import { panelHtml } from './topology-panel.js';

const local = (id, extra = {}) => ({ id: `local:${id}`, kind: 'local', containerId: id, label: id.toUpperCase(), role: 'peer', state: 'running', ...extra });
const link = (source, target, extra = {}) => ({ id: `${source}>${target}`, source: `local:${source}`, target: `local:${target}`, mode: 'local_network', status: 'ready', canConnect: true, ...extra });
const connected = { status: 'connected', canConnect: false, canDisconnect: true };
const remote = { id: 'remote:r1', kind: 'remote', instanceId: 'r1', label: 'VPS', url: 'https://vps.example/' };

function viewOf(topology, extra = {}) {
  return {
    state: { topology }, nodeId: '', edgeId: '',
    drafts: new Map(), purposeDrafts: new Map(), replies: new Map(), chats: new Map(), checks: new Map(), linkErrors: new Map(), connectWhenReady: new Map(),
    sending: new Set(), checking: new Set(), connecting: new Set(), ...extra
  };
}

test('a card shows the name, role and state its Instance has now', () => {
  const state = {
    containers: [{ containerId: 'a', instanceIcon: 'code' }],
    backgroundOperations: [{ containerId: 'b', type: 'start', status: 'running' }]
  };
  const card = cardForNode(local('a', { role: 'coordinator' }), state);
  assert.deepEqual([card.label, card.role, card.word, card.icon, card.awake], ['A', 'Coordinator', 'Running', 'code', true]);
  assert.equal(cardForNode(local('a'), state).role, '', 'the usual role needs no mention');
  assert.equal(cardForNode(local('a', { state: 'exited' }), state).word, 'Stopped');
  assert.deepEqual([cardForNode(local('b', { state: 'exited' }), state).pending, cardForNode(local('b'), state).awake], [true, false]);
  assert.equal(cardForNode(remote, { remoteInstances: [{ id: 'r1', health: { status: 'offline' } }] }).word, 'Offline');
});

test('an arrow says what it can do, not how Docker sees it', () => {
  const nodes = [local('a'), local('b'), local('c', { state: 'exited' }), remote];
  const state = { topology: { nodes } };
  const tone = (edge) => linkCondition(edge, state);
  assert.equal(tone(link('a', 'b', connected)).tone, 'on');
  assert.deepEqual(tone(link('a', 'c', connected)), { tone: 'paused', text: 'Waiting for C' });
  assert.equal(tone(link('a', 'c', { ...connected, status: 'not_attached' })).tone, 'paused', 'stopping is not a fault');
  assert.equal(tone(link('a', 'b', { ...connected, status: 'not_attached' })).tone, 'problem');
  assert.equal(tone(link('a', 'b')).tone, 'off');
  assert.equal(tone(link('a', 'b', { status: 'missing_network', canDisconnect: true })).text, 'Needs reconnecting');
  assert.equal(tone({ ...link('a', 'b'), source: 'remote:r1', mode: 'metadata', status: 'metadata' }).tone, 'note');
  assert.equal(tone(link('a', 'gone')).text, 'Instance missing');
});

test('only arrows that can work may be drawn', () => {
  const state = { topology: { nodes: [local('a'), local('b'), remote], edges: [link('a', 'b')] } };
  assert.equal(canLink(state, 'local:a', 'local:b'), false, 'already there');
  assert.equal(canLink(state, 'local:b', 'local:a'), true, 'the other direction is its own arrow');
  assert.equal(canLink(state, 'local:a', 'remote:r1'), true);
  assert.equal(canLink(state, 'remote:r1', 'local:a'), false);
  assert.equal(canLink(state, 'local:a', 'local:a'), false);
});

test('tidying puts teams left to right and never stacks two cards', () => {
  const nodes = ['a', 'b', 'c', 'd', 'e', 'x', 'y', 'z', 'w'].map((id) => local(id));
  const edges = [link('a', 'b'), link('a', 'c'), link('b', 'c'), link('d', 'e'), link('e', 'd')];
  const at = arrange(nodes, edges);
  assert.equal(at.size, nodes.length);
  assert.ok(at.get('local:a').x < at.get('local:b').x);
  assert.notEqual(at.get('local:d').x, at.get('local:e').x, 'a loop still has two columns');
  const spots = [...at.values()];
  for (const [i, p] of spots.entries()) {
    for (const q of spots.slice(i + 1)) assert.ok(Math.abs(p.x - q.x) >= CARD.width || Math.abs(p.y - q.y) >= CARD.height);
  }
  assert.ok(Math.min(...['x', 'y', 'z', 'w'].map((id) => at.get(`local:${id}`).y)) > at.get('local:d').y);
});

test('chosen places stay and new Instances land below them', () => {
  const nodes = [local('a', { position: { x: 10, y: 20 } }), local('b')];
  const at = placeNodes(nodes, [], new Map([['local:a', { x: 50, y: 60 }]]));
  assert.deepEqual(at.get('local:a'), { x: 50, y: 60 });
  assert.ok(at.get('local:b').y > 60 + CARD.height);
});

test('the panel offers the one step that helps', () => {
  const nodes = [local('a'), local('b', { state: 'exited' }), remote];
  const stopped = link('a', 'b');
  assert.match(panelHtml(viewOf({ nodes, edges: [stopped] }, { edgeId: stopped.id })), /Start B and connect/);

  const locked = { ...link('a', 'b'), id: 'e', target: 'remote:r1', mode: 'web' };
  const linkErrors = new Map([['e', { code: 'TOPOLOGY_SIGN_IN_REQUIRED', message: 'VPS asks for a sign-in.' }]]);
  const html = panelHtml(viewOf({ nodes, edges: [locked] }, { edgeId: 'e', linkErrors }));
  assert.match(html, /VPS asks for a sign-in/);
  assert.match(html, /Open VPS/);
  assert.match(html, /Try again/);

  assert.match(panelHtml(viewOf({ nodes, edges: [] })), /Draw an arrow/);
  assert.doesNotMatch(panelHtml(viewOf({ nodes, edges: [] }, { nodeId: 'remote:r1' })), /data-add-target/, 'a remote cannot reach this computer');
});

test('names and replies cannot inject markup into the panel', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const nodes = [local('a', { label: evil, purpose: evil }), local('b', { label: evil })];
  const edges = [link('a', 'b', connected)];
  const replies = new Map([['edge:a>b', { ok: true, response: evil, from: evil }], ['node:local:a', { ok: false, error: evil }]]);
  for (const extra of [{}, { nodeId: 'local:a' }, { edgeId: 'a>b' }]) {
    assert.doesNotMatch(panelHtml(viewOf({ nodes, edges }, { replies, ...extra })), /<img/);
  }
});

test('a reply reads like text, not like Markdown', () => {
  const reply = '## Result\n\nThe sum of <latex>2^{1000}</latex> is **1366**.\n\n- ran `sum()`\n\n```python\nprint("**<b>**")\n```';
  assert.equal(replyHtml(reply), '<p><strong>Result</strong></p><p>The sum of 2^{1000} is <strong>1366</strong>.</p><p>• ran <code>sum()</code></p><pre>print(&quot;**&lt;b&gt;**&quot;)</pre>');
  assert.equal(bubbleText(reply).slice(0, 29), 'The sum of 2^{1000} is 1366. ');
});

test('durations read like a person would say them', () => {
  assert.deepEqual([secondsText(400), secondsText(2050), secondsText(61000), secondsText(null)], ['under a second', '2 s', '1 min 1 s', '']);
});
