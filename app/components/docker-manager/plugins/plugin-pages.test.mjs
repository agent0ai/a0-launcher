import assert from 'node:assert/strict';
import { test } from 'node:test';

globalThis.document = { readyState: 'loading', addEventListener: () => {}, querySelectorAll: () => [] };
globalThis.window = { addEventListener: () => {}, dispatchEvent: () => {} };

const { instancesFor } = await import('./plugin-pages.js');

test('plugins see local and remote Instances in one shape', () => {
  const instances = instancesFor({
    containers: [
      { containerId: 'abc', containerName: 'agent-zero', instanceName: 'Planner', instanceIcon: 'code', state: 'running', uiUrl: 'http://127.0.0.1:5000/' },
      { containerId: 'def', containerName: 'spare', state: 'exited' }
    ],
    remoteInstances: [{ id: 'r1', name: 'VPS', url: 'https://vps.example/', health: { status: 'offline' } }],
    backgroundOperations: [{ containerId: 'def', type: 'start', status: 'running' }]
  });
  assert.deepEqual(instances.map(({ id, kind, name, icon, running, url }) => [id, kind, name, icon, running, url]), [
    ['local:abc', 'local', 'Planner', 'code', true, 'http://127.0.0.1:5000/'],
    ['local:def', 'local', 'spare', '', false, ''],
    ['remote:r1', 'remote', 'VPS', '', false, 'https://vps.example/']
  ]);
  assert.deepEqual(instances.map(({ busy }) => busy !== ''), [false, true, false]);
  assert.ok(instances.every(({ color }) => color));
  assert.deepEqual(instancesFor({}), []);
});
