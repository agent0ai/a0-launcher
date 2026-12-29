import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  normalizedOperationDialog,
  renderOperationDialog,
  shouldShowOperationDialog
} from './operation-modal.js';

class MiniEvent {
  constructor(type, options = {}) {
    this.type = type;
    this.key = options.key || '';
    this.shiftKey = !!options.shiftKey;
    this.defaultPrevented = false;
    this.propagationStopped = false;
    this.target = null;
  }

  preventDefault() {
    this.defaultPrevented = true;
  }

  stopPropagation() {
    this.propagationStopped = true;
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

  add(...classes) {
    this.write([...this.values(), ...classes.filter(Boolean)]);
  }

  remove(...classes) {
    const remove = new Set(classes);
    this.write(this.values().filter((item) => !remove.has(item)));
  }

  contains(value) {
    return this.values().includes(value);
  }

  toggle(value, force) {
    const has = this.contains(value);
    const shouldAdd = force === undefined ? !has : !!force;
    if (shouldAdd) this.add(value);
    else this.remove(value);
    return shouldAdd;
  }
}

class MiniElement {
  constructor(tagName, ownerDocument = null) {
    this.tagName = String(tagName || '').toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.dataset = {};
    this.style = {};
    this.className = '';
    this.id = '';
    this.textContent = '';
    this.disabled = false;
    this.hidden = false;
    this.inert = false;
    this.tabIndex = undefined;
    this.listeners = new Map();
    this.classList = new MiniClassList(this);
  }

  appendChild(child) {
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    this.children = this.children.filter((item) => item !== child);
    child.parentNode = null;
    return child;
  }

  remove() {
    this.parentNode?.removeChild(this);
  }

  setAttribute(name, value) {
    const key = String(name || '');
    const text = String(value);
    this.attributes.set(key, text);
    if (key === 'id') this.id = text;
    if (key === 'class') this.className = text;
    if (key === 'disabled') this.disabled = true;
    if (key === 'hidden') this.hidden = true;
    if (key === 'tabindex') this.tabIndex = Number(text);
  }

  getAttribute(name) {
    return this.attributes.get(String(name || '')) || null;
  }

  removeAttribute(name) {
    const key = String(name || '');
    this.attributes.delete(key);
    if (key === 'disabled') this.disabled = false;
    if (key === 'hidden') this.hidden = false;
  }

  addEventListener(type, handler) {
    const key = String(type || '');
    const list = this.listeners.get(key) || [];
    list.push(handler);
    this.listeners.set(key, list);
  }

  dispatchEvent(event) {
    event.target ||= this;
    const list = this.listeners.get(event.type) || [];
    for (const handler of list) handler(event);
    return !event.defaultPrevented;
  }

  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  querySelectorAll(selector) {
    const selectors = String(selector || '').split(',').map((item) => item.trim()).filter(Boolean);
    const out = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (selectors.some((item) => matches(child, item))) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

class MiniDocument extends MiniElement {
  constructor() {
    super('#document', null);
    this.ownerDocument = this;
    this.activeElement = null;
    this.body = new MiniElement('body', this);
    this.appendChild(this.body);
  }

  createElement(tagName) {
    return new MiniElement(tagName, this);
  }

  getElementById(id) {
    const target = String(id || '');
    return this.find((node) => node.id === target);
  }

  find(predicate) {
    const visit = (node) => {
      if (predicate(node)) return node;
      for (const child of node.children) {
        const found = visit(child);
        if (found) return found;
      }
      return null;
    };
    return visit(this);
  }
}

function matches(element, selector) {
  if (!selector) return false;
  if (selector === 'button:not([disabled])') return element.tagName === 'BUTTON' && !element.disabled;
  if (selector === '[href]') return !!element.getAttribute('href');
  if (selector === 'input' || selector === 'select' || selector === 'textarea') return element.tagName === selector.toUpperCase();
  if (selector === "[tabindex]:not([tabindex='-1'])") return element.tabIndex !== undefined && element.tabIndex !== -1;
  if (selector.startsWith('#')) return element.id === selector.slice(1);
  if (selector.startsWith('.')) return element.classList.contains(selector.slice(1));
  if (/^[a-z]+$/i.test(selector)) return element.tagName === selector.toUpperCase();
  return false;
}

function installDom() {
  const document = new MiniDocument();
  const page = document.createElement('div');
  page.className = 'dm-page';
  document.body.appendChild(page);
  globalThis.document = document;
  globalThis.window = { __dmLastState: null };
  return document;
}

function buttons(document) {
  return document.querySelectorAll('button');
}

function buttonByText(document, text) {
  return buttons(document).find((button) => button.textContent === text) || null;
}

test('running post-onboarding install can download in the background', () => {
  const document = installDom();
  const state = {
    containers: [{ containerId: 'existing-instance' }],
    progress: {
      opId: 'op-install',
      type: 'install',
      status: 'running',
      targetTag: 'latest',
      message: 'Downloading',
      canCancel: true
    }
  };

  const model = normalizedOperationDialog(state);
  assert.equal(model.headline, 'Installing Agent Zero');
  const newerImage = (status) => normalizedOperationDialog({ ...state, progress: { ...state.progress, type: 'update', status } }).headline;
  assert.deepEqual(['running', 'failed', 'canceled'].map(newerImage), ['Downloading Agent Zero', 'Download failed', 'Download canceled']);
  assert.equal(model.primary?.label, 'Download in background');
  assert.equal(model.primary?.disabled, false);
  assert.equal(model.secondary?.label, 'Cancel download');
  assert.equal(shouldShowOperationDialog(state), true);

  let canceled = '';
  let backgrounded = '';
  const actions = {
    cancelOperation: (opId) => { canceled = opId; },
    backgroundOperation: (opId) => { backgrounded = opId; }
  };
  renderOperationDialog(state, actions);
  assert.ok(document.getElementById('operationProgressDialog'));
  assert.equal(document.querySelector('.dm-page').inert, true);
  assert.ok(document.querySelector('.dm-setup-showcase'));
  assert.equal(document.querySelector('.dm-setup-showcase-count'), null);
  assert.ok(document.querySelector('.dm-operation-dialog').classList.contains('has-setup-showcase'));
  assert.equal(document.querySelector('.dm-operation-detail'), null);
  assert.equal(document.querySelector('.dm-operation-phase')?.textContent, 'Downloading');
  assert.equal(document.querySelector('.dm-operation-close')?.hidden, true);
  const cancelButton = buttonByText(document, 'Cancel download');
  const backgroundButton = buttonByText(document, 'Download in background');

  renderOperationDialog({
    containers: state.containers,
    progress: {
      ...state.progress,
      progress: 42,
      downloadProgress: 42
    }
  }, actions);

  assert.equal(buttonByText(document, 'Cancel download'), cancelButton);
  assert.equal(buttonByText(document, 'Download in background'), backgroundButton);
  cancelButton.dispatchEvent(new MiniEvent('click'));
  assert.equal(canceled, 'op-install');
  backgroundButton.dispatchEvent(new MiniEvent('click'));
  assert.equal(backgrounded, 'op-install');
  assert.equal(document.getElementById('operationProgressDialog'), null);
  assert.equal(document.querySelector('.dm-page').inert, false);
  assert.equal(renderOperationDialog(state, actions), false);
});

test('running image pull shows a minute-level ETA near the percentage', () => {
  const originalNow = Date.now;
  Date.now = () => Date.parse('2026-06-16T12:05:00.000Z');

  try {
    const document = installDom();
    const state = {
      progress: {
        opId: 'op-install-eta',
        type: 'install',
        status: 'running',
        startedAt: '2026-06-16T12:00:00.000Z',
        message: 'Downloading',
        progress: 50,
        downloadProgress: 50,
        canCancel: true
      }
    };

    const model = normalizedOperationDialog(state);
    assert.equal(model.progressMeta, '50%, about 5 min left');

    renderOperationDialog(state, {});
    assert.equal(document.querySelector('.dm-operation-percent')?.textContent, '50%, about 5 min left');
  } finally {
    Date.now = originalNow;
  }
});

test('extraction renders its own percentage and ETA after overlapping downloads', () => {
  const originalNow = Date.now;
  Date.now = () => Date.parse('2026-09-07T12:06:00Z');
  try {
    const document = installDom();
    const state = { progress: {
      opId: 'op-extract', type: 'install', status: 'running',
      startedAt: '2026-09-07T12:00:00Z',
      progressStartedAt: '2026-09-07T12:05:00Z',
      progressStartValue: 40,
      message: 'Extracting', progress: 60, downloadProgress: 100, extractProgress: 60
    } };
    renderOperationDialog(state, {});
    assert.equal(document.querySelector('.dm-operation-phase').textContent, 'Extracting');
    assert.equal(document.querySelector('.dm-operation-percent').textContent, '60%, about 2 min left');
    assert.equal(document.querySelector('.dm-operation-progress-fill').style.width, '60%');

    state.progress.progress = 40;
    assert.equal(normalizedOperationDialog(state).progressMeta, '40%');
    state.progress.progress = null;
    assert.equal(normalizedOperationDialog(state).indeterminate, true);
    assert.equal(normalizedOperationDialog(state).progressMeta, '');
  } finally {
    Date.now = originalNow;
  }
});

test('install availability check stays compact before image pull starts', () => {
  const document = installDom();
  const state = {
    progress: {
      opId: 'op-install-check',
      type: 'install',
      status: 'running',
      message: 'Checking availability',
      canCancel: false
    }
  };

  renderOperationDialog(state, {});

  assert.ok(document.getElementById('operationProgressDialog'));
  assert.equal(document.querySelector('.dm-setup-showcase'), null);
  assert.equal(document.querySelector('.dm-operation-dialog').classList.contains('has-setup-showcase'), false);
  assert.equal(buttonByText(document, 'Download in background'), null);
});

test('first image pull offers background progress without separate launch choices', () => {
  const document = installDom();
  const state = {
    containers: [],
    cli: { installed: false, command: '' },
    progress: {
      opId: 'op-first-install',
      type: 'install',
      status: 'running',
      targetTag: 'latest',
      message: 'Downloading',
      progress: 18,
      downloadProgress: 18,
      canCancel: true
    }
  };

  renderOperationDialog(state, {});

  assert.equal(document.querySelector('.dm-first-instance-setup'), null);
  assert.ok(document.querySelector('.dm-setup-showcase'));
  assert.equal(document.querySelector('.dm-operation-dialog').classList.contains('has-first-instance-setup'), false);
  assert.ok(document.querySelector('.dm-operation-dialog').classList.contains('has-setup-showcase'));
  assert.ok(buttonByText(document, 'Download in background'));
  assert.ok(buttonByText(document, 'Cancel download'));
  assert.equal(buttonByText(document, 'Skip'), null);
  assert.equal(document.getElementById('firstSetupRunInstance'), null);
  assert.equal(document.getElementById('firstSetupStorageMode'), null);
});

test('the first download continues the first-run page and later ones stay a dialog', () => {
  const progress = { opId: 'op', type: 'install', status: 'running', message: 'Downloading', progress: 40, downloadProgress: 40, canCancel: true };
  let document = installDom();
  renderOperationDialog({ onboarding: 'local', containers: [], progress }, {});
  const backdrop = document.getElementById('operationProgressDialog');
  const path = () => document.querySelectorAll('.dm-setup-path-step').map((item) => item.textContent);
  assert.ok(backdrop.classList.contains('is-onboarding'));
  assert.deepEqual(path(), ['Runtime ready', 'Agent Zero', 'First Instance']);
  assert.ok(document.querySelector('.dm-onboarding-symbol').classList.contains('is-filling'));

  // The new container completes onboarding while the same operation is still finishing.
  renderOperationDialog({ onboarding: 'complete', containers: [{ containerId: 'a' }], progress: { opId: 'op', type: 'activate', status: 'running' } }, {});
  assert.ok(document.getElementById('operationProgressDialog').classList.contains('is-onboarding'));
  assert.deepEqual(path(), ['Runtime ready', 'Agent Zero ready', 'First Instance']);

  document = installDom();
  renderOperationDialog({ onboarding: 'complete', containers: [], progress }, {});
  assert.equal(document.getElementById('operationProgressDialog').classList.contains('is-onboarding'), false);
});

test('first download can stay in the background through extraction and still surface failure', () => {
  const document = installDom();
  let canceled = false;
  let backgrounded = '';
  const actions = { cancelOperation: () => { canceled = true; }, backgroundOperation: (id) => { backgrounded = id; } };
  const state = { containers: [], progress: { opId: 'first-background', type: 'install',
    status: 'running', phase: 'Downloading', downloadProgress: 40, progress: 40, canCancel: true } };
  renderOperationDialog(state, actions);
  buttonByText(document, 'Download in background').dispatchEvent(new MiniEvent('click'));
  assert.equal(backgrounded, 'first-background');
  assert.equal(canceled, false);
  state.progress = { ...state.progress, phase: 'Extracting', downloadProgress: 100, extractProgress: 60, progress: 60 };
  assert.equal(normalizedOperationDialog(state).primary?.kind, 'background');
  assert.equal(renderOperationDialog(state, actions), false);
  assert.equal(document.querySelector('.dm-page').inert, false);
  state.progress = { ...state.progress, status: 'failed', error: 'Extraction failed' };
  assert.equal(renderOperationDialog(state, actions), true);
  assert.equal(document.querySelector('.dm-operation-phase').textContent, 'Extraction failed');
});

test('completed first image pull does not open a separate launch wizard', () => {
  const document = installDom();
  const state = {
    containers: [],
    cli: { installed: true, command: 'a0' },
    progress: {
      opId: 'op-fast-install',
      type: 'install',
      status: 'completed',
      targetTag: 'latest',
      message: 'Completed',
      progress: 100,
      downloadProgress: 100,
      extractProgress: 100,
      finishedAt: '2026-06-23T10:00:00.000Z'
    }
  };

  assert.equal(shouldShowOperationDialog(state), false);

  assert.equal(renderOperationDialog(state, {}), false);
  assert.equal(document.getElementById('operationProgressDialog'), null);
  assert.equal(document.querySelector('.dm-setup-showcase'), null);
});

test('first image pull has no skip-only setup step', () => {
  const document = installDom();
  const state = {
    containers: [],
    progress: {
      opId: 'op-first-install-skip',
      type: 'install',
      status: 'running',
      targetTag: 'latest',
      message: 'Downloading',
      progress: 18,
      downloadProgress: 18,
      canCancel: true
    }
  };

  renderOperationDialog(state, {});

  assert.equal(document.querySelector('.dm-first-instance-setup'), null);
  assert.ok(document.querySelector('.dm-setup-showcase'));
  assert.equal(buttonByText(document, 'Skip'), null);
});

test('running operation without cancel support shows no cancel action', () => {
  installDom();
  const state = {
    progress: {
      opId: 'op-install',
      type: 'install',
      status: 'running',
      message: 'Checking availability',
      canCancel: false
    }
  };

  const model = normalizedOperationDialog(state);
  assert.equal(model.primary?.label, 'Installing Agent Zero');
  assert.equal(model.secondary, null);
});

test('toast-presented update progress does not show the blocking operation modal', () => {
  const document = installDom();
  const state = {
    progress: {
      opId: 'op-update-toast',
      type: 'update',
      status: 'running',
      presentation: 'toast',
      targetTag: 'ready',
      message: 'Downloading',
      progress: 40
    }
  };

  assert.equal(shouldShowOperationDialog(state), false);
  assert.equal(renderOperationDialog(state, {}), false);
  assert.equal(document.getElementById('operationProgressDialog'), null);
});

test('running clone operation shows source-specific headline', () => {
  installDom();
  const state = {
    progress: {
      opId: 'op-clone',
      type: 'clone_instance',
      status: 'running',
      headline: 'Cloning agent-zero-latest',
      message: 'Snapshotting container',
      canCancel: false
    }
  };

  const model = normalizedOperationDialog(state);
  assert.equal(model.headline, 'Cloning agent-zero-latest');
  assert.equal(model.primary?.label, 'Cloning agent-zero-latest');
  assert.equal(model.detail, 'Snapshotting container');
});

test('workspace persistence operation uses persistence wording', () => {
  installDom();
  const model = normalizedOperationDialog({
    progress: {
      opId: 'op-persist',
      type: 'migrate_workspace',
      status: 'running',
      message: 'Creating persistent replacement',
      canCancel: false
    }
  });

  assert.equal(model.headline, 'Making the workspace persistent');
  assert.equal(model.primary?.label, 'Making the workspace persistent');
  assert.equal(model.detail, 'Creating persistent replacement');
});

test('workspace backup and restore operations name the workspace', () => {
  installDom();
  const backup = normalizedOperationDialog({
    progress: {
      opId: 'op-backup',
      type: 'backup_workspace',
      status: 'running',
      message: 'Reading /a0/usr data'
    }
  });
  const restore = normalizedOperationDialog({
    progress: {
      opId: 'op-restore',
      type: 'restore_workspace',
      status: 'running',
      message: 'Writing /a0/usr data'
    }
  });

  assert.equal(backup.headline, 'Backing up the workspace');
  assert.equal(backup.primary?.label, 'Backing up the workspace');
  assert.equal(backup.detail, 'Reading /a0/usr data');
  assert.equal(restore.headline, 'Restoring the workspace');
  assert.equal(restore.primary?.label, 'Restoring the workspace');
  assert.equal(restore.detail, 'Writing /a0/usr data');
});

test('rate-limited install failure shows docker login and retry actions in modal', () => {
  const document = installDom();
  const state = {
    progress: {
      opId: 'op-fail',
      type: 'install',
      status: 'failed',
      errorCode: 'DOCKER_PULL_RATE_LIMIT',
      error: 'Docker Hub pull limit reached. Sign in to Docker or try again later.',
      targetTag: 'v1.20',
      finishedAt: '2026-06-16T12:00:00.000Z'
    }
  };
  window.__dmLastState = state;

  let loginCount = 0;
  let retryTag = '';
  renderOperationDialog(state, {
    openDockerLoginTerminal: () => { loginCount += 1; },
    retryInstall: (tag) => { retryTag = tag; }
  });

  assert.ok(document.querySelector('.dm-operation-close'));
  buttonByText(document, 'Docker Login').dispatchEvent(new MiniEvent('click'));
  assert.equal(loginCount, 1);
  buttonByText(document, 'Retry').dispatchEvent(new MiniEvent('click'));
  assert.equal(retryTag, 'v1.20');
});

test('failed operation header close dismisses the modal', () => {
  const document = installDom();
  const state = {
    progress: {
      opId: 'op-fail-close',
      type: 'install',
      status: 'failed',
      errorCode: 'DOCKER_PULL_RATE_LIMIT',
      error: 'Docker Hub pull limit reached. Sign in to Docker or try again later.',
      targetTag: 'v1.20',
      finishedAt: '2026-06-16T12:05:00.000Z'
    }
  };

  renderOperationDialog(state, {});
  const closeButton = document.querySelector('.dm-operation-close');
  assert.ok(closeButton);
  assert.equal(closeButton.hidden, false);
  assert.equal(closeButton.getAttribute('aria-label'), 'Close');

  closeButton.dispatchEvent(new MiniEvent('click'));
  assert.equal(document.getElementById('operationProgressDialog'), null);
});

test('generic failed operation can be dismissed and completed operations do not show the modal', () => {
  const document = installDom();
  const failed = {
    progress: {
      opId: 'op-stop',
      type: 'stop',
      status: 'failed',
      message: 'Stopping',
      error: 'The runtime could not be started.',
      finishedAt: '2026-06-16T12:00:00.000Z'
    }
  };

  renderOperationDialog(failed, {});
  assert.ok(buttonByText(document, 'Close'));
  assert.equal(document.querySelector('.dm-operation-phase')?.textContent, 'The runtime could not be started.');
  buttonByText(document, 'Close').dispatchEvent(new MiniEvent('click'));
  assert.equal(document.getElementById('operationProgressDialog'), null);

  const completed = {
    progress: {
      opId: 'op-done',
      type: 'install',
      status: 'completed'
    }
  };
  assert.equal(shouldShowOperationDialog(completed), false);
});
