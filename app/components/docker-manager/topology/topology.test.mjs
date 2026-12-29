import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  activeTopologyNodeIdsFromTabs,
  edgeStatusLabel,
  graphElementsFromState,
  placeNodes,
  topologyStructureKey,
  topologyState
} from './topology-model.js';

test('graphElementsFromState maps topology nodes and edges to Cytoscape elements', () => {
  const state = {
    topology: {
      nodes: [
        {
          id: 'local:abcdef',
          kind: 'local',
          label: 'Local A',
          role: 'coordinator',
          position: { x: 10, y: 20 },
          instanceColor: 'green',
          state: 'running',
          versionTag: 'latest'
        },
        {
          id: 'remote:remote_1',
          kind: 'remote',
          label: 'Remote B',
          role: 'worker',
          url: 'https://a0.example.com/'
        }
      ],
      edges: [
        {
          id: 'edge_1',
          source: 'local:abcdef',
          target: 'remote:remote_1',
          mode: 'metadata',
          status: 'metadata',
          label: 'Reference link'
        }
      ]
    }
  };

  const elements = graphElementsFromState(state);

  assert.equal(elements.length, 3);
  assert.deepEqual(elements[0].position, { x: 10, y: 20 });
  assert.equal(elements[0].data.label, 'Local A');
  assert.equal(elements[0].data.subtitle, 'running - latest');
  assert.equal(elements[1].classes.includes('remote-node'), true);
  assert.equal(elements[2].data.label, 'Reference');
});

test('edgeStatusLabel names connection states', () => {
  assert.equal(edgeStatusLabel({ status: 'connected' }), 'Delegates to');
  assert.equal(edgeStatusLabel({ status: 'missing_network' }), 'Network missing');
  assert.equal(edgeStatusLabel({ mode: 'local_network' }), 'Not connected');
});

test('nodes wear the colour of their Instance card', () => {
  const [custom, missing] = graphElementsFromState({ topology: { nodes: [
    { id: 'local:abcdef', kind: 'local', containerId: 'abcdef', instanceColor: '#ff8800' },
    { id: 'local:beef', kind: 'local', missing: true, instanceColor: 'green' }
  ] } });
  assert.equal(custom.data.border, '#ff8800');
  assert.equal(missing.data.border, '#6b7280');
});

test('unplaced nodes get a stable place below the arranged ones', () => {
  const elements = [
    { group: 'nodes', data: { id: 'a' }, position: { x: 50, y: 80 } },
    { group: 'nodes', data: { id: 'b' } },
    { group: 'nodes', data: { id: 'c' } },
    { group: 'edges', data: { id: 'e' } }
  ];
  assert.deepEqual(placeNodes(elements).map((element) => element.position), [{ x: 50, y: 80 }, { x: 50, y: 220 }, { x: 250, y: 220 }, undefined]);
});

test('topologyStructureKey ignores layout and status-only refresh changes', () => {
  const base = {
    nodes: [
      { id: 'local:a', kind: 'local', label: 'A', position: { x: 10, y: 20 } },
      { id: 'local:b', kind: 'local', label: 'B', position: { x: 80, y: 30 } }
    ],
    edges: [
      { id: 'edge_1', source: 'local:a', target: 'local:b', mode: 'local_network', status: 'ready' }
    ]
  };
  const moved = {
    nodes: [
      { id: 'local:a', kind: 'local', label: 'A', position: { x: 250, y: 180 } },
      { id: 'local:b', kind: 'local', label: 'B', position: { x: 420, y: 210 } }
    ],
    edges: [
      { id: 'edge_1', source: 'local:a', target: 'local:b', mode: 'local_network', status: 'connected' }
    ]
  };
  const added = {
    ...base,
    nodes: [...base.nodes, { id: 'remote:r1', kind: 'remote', label: 'R1' }]
  };

  assert.equal(topologyStructureKey(base), topologyStructureKey(moved));
  assert.notEqual(topologyStructureKey(base), topologyStructureKey(added));
});

test('activeTopologyNodeIdsFromTabs maps open instance tabs to topology nodes', () => {
  assert.deepEqual(activeTopologyNodeIdsFromTabs({
    instanceTabs: {
      activeTabId: 'tab-2',
      tabs: [
        { id: 'tab-1', kind: 'local', containerId: 'abcdef', active: false, loading: false },
        { id: 'tab-2', kind: 'remote', instanceId: 'remote_1', active: false, loading: true },
        { id: 'tab-3', kind: 'local', containerId: 'abcdef', active: false, loading: true },
        { id: 'tab-4', kind: 'unknown', containerId: 'ignored', active: true }
      ]
    }
  }), [
    { nodeId: 'local:abcdef', active: false, loading: true },
    { nodeId: 'remote:remote_1', active: true, loading: true }
  ]);
});
