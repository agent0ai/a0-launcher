import assert from 'node:assert/strict';
import { test } from 'node:test';

class MiniCustomEvent {
  constructor(type, options = {}) {
    this.type = type;
    this.detail = options.detail;
  }
}

class MiniClassList {
  constructor(element) {
    this.element = element;
  }

  values() {
    return String(this.element.className || '').split(/\s+/).filter(Boolean);
  }

  write(values) {
    this.element.className = [...new Set(values)].join(' ');
  }

  contains(value) {
    return this.values().includes(value);
  }

  toggle(value, force) {
    const has = this.contains(value);
    const shouldAdd = force === undefined ? !has : !!force;
    if (shouldAdd) this.write([...this.values(), value]);
    else this.write(this.values().filter((item) => item !== value));
    return shouldAdd;
  }
}

class MiniElement {
  constructor(tab, className = '') {
    this.dataset = { tab };
    this.className = className;
    this.classList = new MiniClassList(this);
    this.listeners = new Map();
  }

  addEventListener(type, handler) {
    const list = this.listeners.get(type) || [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  dispatchEvent(event) {
    const list = this.listeners.get(event.type) || [];
    for (const handler of list) handler(event);
  }
}

class MiniWindow {
  constructor() {
    this.listeners = new Map();
  }

  addEventListener(type, handler) {
    const list = this.listeners.get(type) || [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  dispatchEvent(event) {
    const list = this.listeners.get(event.type) || [];
    for (const handler of list) handler(event);
  }
}

function installDom() {
  const navItems = [
    new MiniElement('sessions', 'dm-nav-item active'),
    new MiniElement('versions', 'dm-nav-item'),
    new MiniElement('advanced', 'dm-nav-item')
  ];
  const panels = [
    new MiniElement('sessions', 'dm-tab-content active'),
    new MiniElement('versions', 'dm-tab-content'),
    new MiniElement('advanced', 'dm-tab-content')
  ];
  const storage = new Map();

  globalThis.CustomEvent = MiniCustomEvent;
  globalThis.sessionStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, value) => storage.set(key, String(value))
  };
  globalThis.document = {
    readyState: 'loading',
    addEventListener: (_type, handler) => { dom.start = handler; },
    querySelectorAll: (selector) => {
      if (selector === '.dm-nav-item') return navItems;
      if (selector === '.dm-tab-content') return panels;
      return [];
    }
  };
  globalThis.window = new MiniWindow();

  return { navItems, panels, storage };
}

const dom = installDom();
const { NAVIGATE_EVENT, bindProgrammaticNavigation, navigateToTab, sidebarModel } = await import('./sidebar.js');

test('empty navigation falls back to Instances as the default tab', () => {
  const events = [];
  window.addEventListener('dm:nav', (event) => events.push(event.detail));

  const tab = navigateToTab('', { userInitiated: false, source: 'initial' });

  assert.equal(tab, 'sessions');
  assert.equal(dom.storage.get('dm-active-tab'), 'sessions');
  assert.equal(dom.navItems[0].classList.contains('active'), true);
  assert.equal(dom.navItems[1].classList.contains('active'), false);
  assert.equal(dom.panels[0].classList.contains('active'), true);
  assert.equal(dom.panels[1].classList.contains('active'), false);
  assert.deepEqual(events.at(-1), {
    tab: 'sessions',
    userInitiated: false,
    source: 'initial'
  });
});

test('the page of a plugin is a tab only while the plugin shows it', () => {
  assert.equal(navigateToTab('plugin:owner/repo'), 'sessions');
  dom.navItems.push(new MiniElement('plugin:owner/repo', 'dm-nav-item'));
  assert.equal(navigateToTab('plugin:owner/repo'), 'plugin:owner/repo');
  assert.equal(dom.navItems.pop().classList.contains('active'), true);
  assert.equal(navigateToTab('plugin:owner/repo'), 'sessions');
});

test('navigateToTab updates the visible tab and publishes navigation detail', () => {
  const events = [];
  window.addEventListener('dm:nav', (event) => events.push(event.detail));

  const tab = navigateToTab('versions', { userInitiated: true, source: 'sidebar' });

  assert.equal(tab, 'versions');
  assert.equal(dom.storage.get('dm-active-tab'), 'versions');
  assert.equal(dom.navItems[0].classList.contains('active'), false);
  assert.equal(dom.navItems[1].classList.contains('active'), true);
  assert.equal(dom.panels[0].classList.contains('active'), false);
  assert.equal(dom.panels[1].classList.contains('active'), true);
  assert.deepEqual(events.at(-1), {
    tab: 'versions',
    userInitiated: true,
    source: 'sidebar'
  });
});

test('legacy tab requests land on Versions', () => {
  const tab = navigateToTab('installs', { userInitiated: false, source: 'legacy' });

  assert.equal(tab, 'versions');
  assert.equal(dom.storage.get('dm-active-tab'), 'versions');
});

test('programmatic navigation requests use the same tab path', () => {
  const events = [];
  window.addEventListener('dm:nav', (event) => events.push(event.detail));
  bindProgrammaticNavigation();

  window.dispatchEvent(new CustomEvent(NAVIGATE_EVENT, {
    detail: { tab: 'advanced', source: 'test' }
  }));

  assert.equal(dom.storage.get('dm-active-tab'), 'advanced');
  assert.equal(dom.navItems[2].classList.contains('active'), true);
  assert.equal(dom.panels[2].classList.contains('active'), true);
  assert.deepEqual(events.at(-1), {
    tab: 'advanced',
    userInitiated: false,
    source: 'test'
  });
});

test('the side panel lists what can be opened, local Instances apart from remote ones', () => {
  const state = {
    stateLoaded: true,
    containers: [
      { containerId: 'a', containerName: 'awake', state: 'running', instanceColor: 'green' },
      { containerId: 'b', containerName: 'waking', state: 'exited' },
      { containerId: 'c', containerName: 'asleep', state: 'exited' },
      { containerId: 'd', containerName: 'leaving', state: 'exited' },
      { containerId: 'e', containerName: 'dozing off', state: 'running' }
    ],
    remoteInstances: [
      { id: 'up', name: 'server', url: 'https://up.example', health: { status: 'online' } },
      { id: 'down', name: 'gone', url: 'https://down.example', health: { status: 'offline' } }
    ],
    backgroundOperations: [
      { containerId: 'b', type: 'start', status: 'running' },
      { containerId: 'd', type: 'delete_instance', status: 'running' },
      { containerId: 'e', type: 'stop', status: 'running' }
    ],
    instanceTabs: { tabs: [{ kind: 'local', containerId: 'a' }, { kind: 'local', containerId: 'c' }] },
    versions: [{ id: 'ready', availability: 'update_available' }, { id: 'latest', availability: 'installed', differsFromPublished: true }]
  };
  const model = sidebarModel(state);
  const rows = (list) => list.map(({ name, word, pending }) => [name, word, pending]);

  assert.deepEqual(rows(model.local), [
    ['awake', 'Open', false],
    ['waking', 'Starting', true],
    ['dozing off', 'Stopping', true]
  ]);
  assert.deepEqual(rows(model.remote), [['server', '', false]]);
  assert.equal(model.local[0].tone.fg, '#86efac');
  assert.equal(model.versionsHint, '', 'an Instance updates itself, so Versions announces no updates');
});

test('a group without Instances is not shown, title included', () => {
  const nodes = {};
  const node = () => ({
    dataset: {}, style: {}, classList: { add() {} },
    append() {}, appendChild() {}, replaceChildren() {}, setAttribute() {}, addEventListener() {}
  });
  document.createElement = node;
  document.getElementById = (id) => (nodes[id] ||= node());
  dom.start();

  const shown = (state) => {
    window.dispatchEvent(new CustomEvent('dm:state', { detail: state }));
    return ['sidebarLocal', 'sidebarRemote'].filter((id) => !nodes[id].hidden);
  };
  const containers = [{ containerId: 'a', state: 'running' }];
  const remoteInstances = [{ id: 'up', url: 'https://up.example', health: { status: 'online' } }];
  assert.deepEqual(shown({ containers, remoteInstances }), ['sidebarLocal', 'sidebarRemote']);
  assert.deepEqual(shown({ containers }), ['sidebarLocal']);
  assert.deepEqual(shown({ remoteInstances }), ['sidebarRemote']);
  assert.deepEqual(shown({ containers: [{ containerId: 'a', state: 'exited' }] }), []);
});

test('Versions shows an image download as one percentage across both phases', () => {
  const hint = (progress) => sidebarModel({
    progress: { status: 'running', type: 'install', ...progress }
  }).versionsHint;
  assert.equal(hint({ downloadProgress: 50, extractProgress: 0, progress: 50 }), '25%');
  assert.equal(hint({ downloadProgress: 100, extractProgress: 0, progress: 0 }), '50%');
  assert.equal(hint({ progress: null }), '');
  assert.equal(hint({ type: 'runtime_setup', progress: 58 }), '');
  assert.equal(hint({ status: 'failed', progress: 58 }), '');
});
