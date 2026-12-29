import assert from 'node:assert/strict';
import { test } from 'node:test';

globalThis.document = {
  createElement: (tag) => {
    const element = {
      tagName: tag.toUpperCase(),
      children: [],
      className: '',
      textContent: '',
      style: { setProperty: (name, value) => { element.style[name] = String(value); } },
      classList: { add: (name) => { element.className += ` ${name}`; } },
      append: (...children) => { element.children.push(...children); },
      appendChild: (child) => { element.children.push(child); return child; },
      setAttribute: (name, value) => { element[name] = String(value); },
      addEventListener: () => {}
    };
    return element;
  },
  getElementById: () => null
};

let renderVersions = null;
globalThis.window = {
  __dmLastState: null,
  addEventListener: (type, listener) => { if (type === 'dm:state') renderVersions = listener; },
  dockerManagerActions: {}
};

const {
  actionForEntry,
  actionsForEntry,
  buildInstallCatalogModel,
  canRemoveEntry,
  defaultInstanceName,
  displayDateForEntry,
  entryFacts,
  filterInstallEntries,
  installCardsRenderKey,
  isInstalledEntry,
  normalizeVersionEntries,
  renderEntryCard,
  statusForEntry
} = await import('./official-versions.js');

test('Version cards ignore unrelated Docker images', () => {
  assert.deepEqual(
    normalizeVersionEntries({
      versions: [{ id: 'latest', displayVersion: 'latest', availability: 'installed' }],
      images: [
        { imageRef: 'mcp/sqlite-mcp-server:latest', tag: 'latest', isBackendImage: false },
        { imageRef: 'surrealdb/surrealdb:v2', tag: 'v2', isBackendImage: false }
      ]
    }).map((entry) => entry.tag),
    ['latest']
  );
});

test('installed active entries still expose Run for additional instances', () => {
  const action = actionForEntry({
    tag: 'latest',
    availability: 'installed',
    isActive: true,
    activeState: 'running'
  }, {});

  assert.equal(action?.label, 'Run');
  assert.equal(action?.disabled, undefined);
});

test('update-ready version entries expose only Run', () => {
  const actions = actionsForEntry({
    tag: 'ready',
    availability: 'update_available'
  }, {});

  assert.deepEqual(actions.map((action) => action.label), ['Run']);
  assert.equal(actions[0].className, 'button confirm');
});

test('a version on this computer is Installed, even when a newer image is published', () => {
  for (const entry of [
    { availability: 'installed' },
    { availability: 'installed', differsFromPublished: true },
    { availability: 'update_available' }
  ]) assert.deepEqual(statusForEntry({ tag: 'ready', ...entry }), { className: 'status-installed', label: 'Installed' });
  assert.equal(statusForEntry({ tag: 'ready', availability: 'available' }).label, 'Available');
});

test('toast progress does not change the Version card render key', () => {
  const baseState = {
    stateLoaded: true,
    loading: false,
    versions: [{ id: 'latest', displayVersion: 'latest', availability: 'installed' }],
    images: []
  };

  assert.equal(
    installCardsRenderKey({ ...baseState, progress: { status: 'running', presentation: 'toast', progress: 12 } }),
    installCardsRenderKey({ ...baseState, progress: { status: 'running', presentation: 'toast', progress: 47 } })
  );
  assert.notEqual(
    installCardsRenderKey(baseState),
    installCardsRenderKey({ ...baseState, versions: [{ id: 'latest', displayVersion: 'latest', availability: 'update_available' }] })
  );
});

test('running operations still suppress version card actions', () => {
  const action = actionForEntry({
    tag: 'latest',
    availability: 'installing',
    isActive: true
  }, {});

  assert.equal(action, null);
});

test('version cards offer Runtime Setup until Docker becomes reachable', () => {
  const unavailable = { dockerAvailable: false, runtime: { state: 'not_provisioned' } };
  for (const availability of ['available', 'installed']) {
    assert.equal(actionForEntry({ tag: 'latest', availability }, unavailable).label, 'Runtime Setup');
    assert.equal(actionForEntry({ tag: 'latest', availability }, { ...unavailable, dockerAvailable: true }).label,
      availability === 'installed' ? 'Run' : 'Install');
  }
  assert.notEqual(installCardsRenderKey(unavailable), installCardsRenderKey({ ...unavailable, dockerAvailable: true }));
  assert.equal(actionForEntry({ tag: 'latest', availability: 'available' }, { ...unavailable, runtime: { state: 'ready' } }).label, 'Install');
});

test('installed and differing version cards can expose remove control', () => {
  assert.equal(canRemoveEntry({ availability: 'installed' }), true);
  assert.equal(canRemoveEntry({ availability: 'update_available' }), true);
  assert.equal(canRemoveEntry({ availability: 'available' }), false);
  assert.equal(canRemoveEntry({ availability: 'installing' }), false);
  assert.equal(canRemoveEntry({ availability: 'available', differsFromPublished: true }), true);
  assert.equal(canRemoveEntry({ availability: 'installed', isBackendImage: false }), false);
});

test('installed filter keeps local or in-progress versions only', () => {
  const entries = [
    { tag: 'latest', availability: 'installed' },
    { tag: 'ready', availability: 'update_available' },
    { tag: 'v2.0', availability: 'available' },
    { tag: 'v1.20', availability: 'available', differsFromPublished: true },
    { tag: 'v1.19', availability: 'installing' },
    { tag: 'v0.9', availability: 'available', isActive: true }
  ];

  assert.equal(isInstalledEntry(entries[0]), true);
  assert.equal(isInstalledEntry(entries[2]), false);
  assert.deepEqual(filterInstallEntries(entries, 'installed').map((entry) => entry.tag), [
    'latest',
    'ready',
    'v1.20',
    'v1.19',
    'v0.9'
  ]);
  assert.deepEqual(filterInstallEntries(entries, 'all').map((entry) => entry.tag), entries.map((entry) => entry.tag));
});

test('default run names use Docker-like random pairs', () => {
  assert.equal(defaultInstanceName('latest', {}, () => 0), 'brave-ada');
});

test('default run names avoid existing random pairs', () => {
  const name = defaultInstanceName('latest', {
    containers: [
      { instanceName: 'brave-ada' }
    ]
  }, () => 0);

  assert.equal(name, 'brave-bohr');
});

test('channel version cards date the published image from channel metadata or matched releases', () => {
  const entries = [
    { tag: 'latest', title: 'latest', matchedReleaseTag: 'v2.0' },
    { tag: 'ready', title: 'ready', updatedAt: '2026-06-25T12:44:56.141Z' },
    { tag: 'v2.0', title: '2.0', publishedAt: '2026-06-24T12:00:00Z', badges: ['latest'] }
  ];

  assert.deepEqual(displayDateForEntry(entries[0], entries), {
    label: 'Released',
    value: '2026-06-24T12:00:00Z'
  });
  assert.deepEqual(displayDateForEntry(entries[1], entries), {
    label: 'Released',
    value: '2026-06-25T12:44:56.141Z'
  });
  assert.deepEqual(displayDateForEntry(entries[2], entries), {
    label: 'Released',
    value: '2026-06-24T12:00:00Z'
  });
});

test('an installed image shows its own date, never that of a newer one', () => {
  const installedAt = Date.parse('2026-12-12T18:11:26Z');
  const channel = { displayVersion: 'v3', availability: 'installed', differsFromPublished: true, updatedAt: '2026-12-25T18:15:34Z' };
  const [v3, build, latest] = normalizeVersionEntries({
    versions: [{ id: 'v3', ...channel }, { id: 'my-build', category: 'local_build', availability: 'installed' }, { id: 'latest', ...channel }],
    images: [
      { tag: 'v3', createdAt: installedAt, isBackendImage: true },
      { tag: 'my-build', createdAt: installedAt, isBackendImage: true },
      { tag: 'latest', createdAt: installedAt, isBackendImage: false }
    ]
  });
  const value = new Date(installedAt).toISOString();
  assert.deepEqual(displayDateForEntry(v3), { label: 'Released', value });
  assert.deepEqual(displayDateForEntry(build), { label: 'Built', value });
  assert.equal(displayDateForEntry(latest), null, 'an unknown date stays out, and another image named latest does not lend its own');
  assert.equal(displayDateForEntry({ ...v3, builtAt: null, availability: 'installing' }).value, channel.updatedAt, 'a first download shows what is coming');
});

const shortDate = (value) => new Date(value).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

test('a version card says each fact once and leaves digests out', () => {
  const updatedAt = '2026-06-25T12:44:56.141Z';
  const ready = {
    tag: 'ready',
    title: 'ready',
    updatedAt,
    sizeBytes: 12348030976,
    matchHint: 'Differs from published ready',
    digestHint: 'Published: 648b9703656b / Local: dea8d7301edd'
  };

  assert.deepEqual(entryFacts(ready, [ready]), { note: '', date: `Released ${shortDate(updatedAt)}`, size: '11.5 GB' });
  assert.equal(entryFacts({ tag: 'latest', publishedReleaseTag: 'v2.16' }).note, '2.16');
  assert.equal(entryFacts({ tag: 'latest', matchedReleaseTag: 'v2.15', publishedReleaseTag: 'v2.16' }).note, '2.15', 'an installed channel names what is installed');
  assert.equal(entryFacts({ tag: 'latest', availability: 'installed', publishedReleaseTag: 'v2.16' }).note, '', 'an older copy does not claim the newest release');
  assert.equal(entryFacts({ tag: 'v3' }).note, 'testing');
  assert.equal(entryFacts({ tag: 'v2.16', badges: ['latest'] }).note, 'latest');
  assert.equal(entryFacts({ tag: 'dev', category: 'local_build' }).note, 'local build');
});

test('a version is a card: its name as artwork, its date and size, then status, main action, and Remove', () => {
  const builtAt = '2026-12-12T18:11:26.000Z';
  const v3 = { tag: 'v3', title: 'v3', category: 'official_release', availability: 'installed', builtAt, sizeBytes: 2098709381 };
  const card = renderEntryCard(v3, { dockerAvailable: true });
  const [visual, body, footer] = card.children;
  const [status, actions] = footer.children;

  assert.equal(card.className, 'dm-card');
  assert.equal(card['aria-label'], 'v3, testing');
  assert.equal(visual.className, 'dm-card-visual dm-card-version-visual');
  assert.deepEqual([visual.children[0].children.join(''), visual.children[1].textContent], ['v3', 'testing']);
  assert.deepEqual(body.children[0].children.map((fact) => fact.textContent), [`Released ${shortDate(builtAt)}`, '2.0 GB']);
  assert.equal(status.textContent, 'Installed');
  assert.deepEqual(actions.children.map((button) => [button.textContent || button['aria-label'], button.className]), [
    ['Run', 'button confirm'],
    ['Remove v3 version', 'button cancel dm-icon-button']
  ]);

  const [notReady, noActions] = renderEntryCard({ tag: 'v2.17', title: '2.17', availability: 'available', installability: 'not_yet_available' }, { dockerAvailable: true }).children[2].children;
  assert.equal(notReady.textContent, 'Not ready');
  assert.equal(noActions.children.length, 0);
});

test('the main images stand apart: their cards first, then one group per series, then local builds', (t) => {
  const list = document.createElement('div');
  t.mock.method(document, 'getElementById', (id) => (id === 'officialList' ? list : null));
  renderVersions({ detail: { stateLoaded: true, versions: [
    { id: 'my-build', category: 'local_build', availability: 'installed' },
    { id: 'v1.20', displayVersion: '1.20' },
    { id: 'v3' },
    { id: 'v2.16', displayVersion: '2.16', channelBadges: ['latest'] },
    { id: 'latest', publishedReleaseTag: 'v2.16' }
  ] } });

  const names = (grid) => grid.children.map((card) => card['aria-label']);
  assert.deepEqual(list.children.map((section) => section.tagName === 'DETAILS'
    ? [...section.children[0].children.map((part) => part.textContent), ...names(section.children[1])]
    : names(section)), [
    ['latest, 2.16', 'v3, testing'],
    ['2.x', '1 version', '2.16, latest'],
    ['1.x', '1 version', '1.20'],
    ['my-build, local build']
  ]);
});

test('version catalog pins v3 and collapses numbered version groups by default', () => {
  const model = buildInstallCatalogModel([
    { tag: 'v1.20', title: '1.20' },
    { tag: 'v3', title: 'v3', availability: 'available' },
    { tag: 'ready', title: 'ready' },
    { tag: 'v0.9', title: '0.9' },
    { tag: 'v2.0', title: '2.0' },
    { tag: 'latest', title: 'latest' },
    { tag: 'v1.19', title: '1.19' }
  ]);

  assert.deepEqual(model.channels.map((entry) => entry.tag), ['latest', 'ready', 'v3']);
  assert.equal(actionForEntry(model.channels[2], { dockerAvailable: true }).label, 'Install');
  assert.deepEqual(model.groups.map((group) => group.major), [2, 1, 0]);
  assert.deepEqual(model.groups.map((group) => group.defaultOpen), [false, false, false]);
  assert.deepEqual(model.groups[1].entries.map((entry) => entry.tag), ['v1.20', 'v1.19']);
});
