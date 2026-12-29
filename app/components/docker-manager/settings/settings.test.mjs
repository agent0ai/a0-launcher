import assert from 'node:assert/strict';
import { test } from 'node:test';

function fakeElement(value = '') {
  return {
    value,
    dataset: {},
    disabled: false,
    children: [],
    addEventListener() {},
    appendChild(child) { this.children.push(child); },
    replaceChildren() { this.children = []; }
  };
}

const calls = [];
const listeners = {};
let savedExtra = {};
let elements;

function fakeDocument(elements) {
  return {
    createElement() { return fakeElement(); },
    getElementById(id) {
      return elements.get(id) || null;
    },
    querySelector(selector) {
      if (selector.endsWith('[data-dirty]')) return [...elements.values()].find((element) => element.dataset?.dirty) || null;
      return elements.get(selector) || null;
    },
    querySelectorAll() {
      return [];
    }
  };
}

test('Settings save persists every sub-tab payload and a disabled Host access default at once', async () => {
  const hostConfigured = fakeElement();
  hostConfigured.checked = false;
  const hostFolder = fakeElement('/home/eclypso');
  const hostScopes = {
    files: Object.assign(fakeElement(), { checked: true }),
    file_write: Object.assign(fakeElement(), { checked: true }),
    code_execution: Object.assign(fakeElement(), { checked: true }),
    browser: Object.assign(fakeElement(), { checked: false }),
    computer_use: Object.assign(fakeElement(), { checked: false })
  };
  const hostRoot = {
    dataset: { rendered: '1' },
    querySelector(selector) {
      const key = selector.match(/data-host-scope="([^"]+)"/)?.[1];
      return key ? hostScopes[key] || null : null;
    },
    querySelectorAll(selector) {
      return selector === 'input' ? [hostConfigured, hostFolder, ...Object.values(hostScopes)] : [];
    }
  };
  elements = new Map([
    ['uiPortInput', fakeElement('7777')],
    ['sshPortInput', fakeElement('')],
    ['workspaceStorageMode', fakeElement('named_volume')],
    ['workspaceHostRoot', fakeElement('/tmp/agent-zero')],
    ['workspaceHostPathMode', fakeElement('exact')],
    ['workspaceVolumePrefix', fakeElement('custom-a0')],
    ['settingsHostAccessDefaults', hostRoot],
    ['settingsHostAccessConfigured', hostConfigured],
    ['settingsHostAccessFolder', hostFolder],
    ['a0TagEnabled', Object.assign(fakeElement(), { checked: true })],
    ['a0TagInstance', fakeElement('local:abc123')],
    ['a0TagProfile', fakeElement('developer')],
    ['a0TagStatus', fakeElement()],
    ['settingsTabStartup', fakeElement()],
    ['restoreInstanceTabs', Object.assign(fakeElement(), { checked: true })],
    ['saveSettingsBtn', fakeElement()]
  ]);
  for (const id of ['uiPortInput', 'workspaceStorageMode', 'workspaceHostRoot', 'settingsHostAccessConfigured']) {
    elements.get(id).dataset.dirty = '1';
  }

  globalThis.document = fakeDocument(elements);
  globalThis.sessionStorage = { getItem: () => null, setItem: () => {} };
  globalThis.window = {
    __dmLastState: {
      storagePreferences: {
        mode: 'named_volume',
        hostRoot: '/tmp/agent-zero',
        hostPathMode: 'exact',
        volumePrefix: 'custom-a0'
      },
      hostAccess: {
        defaults: {
          configured: true,
          masterEnabled: true,
          folder: '/home/eclypso',
          scopes: {
            files: true,
            file_write: true,
            code_execution: true,
            browser: false,
            computer_use: false
          },
          browserSelection: 'chromium:default'
        }
      },
      a0Tag: {
        config: {
          enabled: true,
          instanceKey: 'local:abc123',
          defaultProfile: 'developer'
        },
        status: 'ready',
        profiles: [{ key: 'developer', label: 'Developer' }]
      }
    },
    addEventListener(type, listener) { listeners[type] = listener; },
    dockerManagerActions: {
      async saveSettings(payload) {
        calls.push(['settings', payload, elements.get('saveSettingsBtn').disabled]);
        return {
          portPreferences: true,
          storagePreferences: true,
          hostAccess: true,
          instanceDefaults: true,
          a0Tag: true,
          ...savedExtra
        };
      }
    },
    toastFrontendSuccess(message, title) {
      calls.push(['success', { message, title }]);
    },
    toastFrontendWarning(message, title) {
      calls.push(['warning', { message, title }]);
    },
    toastFrontendError(message, title) {
      calls.push(['error', { message, title }]);
    }
  };

  const { saveAllSettings } = await import('./settings.js');
  await saveAllSettings();

  assert.deepEqual(calls[0], [
    'settings',
    {
      portPreferences: { ui: 7777, ssh: undefined },
      storagePreferences: {
        mode: 'named_volume',
        hostRoot: '/tmp/agent-zero',
        hostPathMode: 'exact',
        volumePrefix: 'custom-a0'
      },
      instanceDefaults: {
        models: {
          Main: { provider: 'openrouter', model: '', apiKey: '' },
          Utility: { provider: 'openrouter', model: '', apiKey: '' },
          Embedding: { provider: 'huggingface', model: '', apiKey: '' }
        }
      },
      hostAccess: {
        onboardingComplete: true,
        defaults: {
          configured: false,
          masterEnabled: false,
          folder: '/home/eclypso',
          scopes: {
            files: true,
            file_write: true,
            code_execution: true,
            browser: false,
            computer_use: false
          },
          browserSelection: 'chromium:default'
        }
      },
      a0Tag: {
        version: 1,
        enabled: true,
        instanceKey: 'local:abc123',
        defaultProfile: 'developer'
      }
    },
    true
  ]);
  assert.deepEqual(calls.at(-1), ['success', { message: 'Settings saved.', title: 'Agent Zero' }]);
  assert.equal(elements.get('saveSettingsBtn').disabled, true, 'nothing is left to save');
  assert.equal(elements.get('uiPortInput').dataset.dirty, undefined);
  assert.equal(elements.get('workspaceStorageMode').dataset.dirty, undefined);
  assert.equal(elements.get('workspaceHostRoot').dataset.dirty, undefined);
  assert.equal(elements.get('settingsHostAccessConfigured').dataset.dirty, undefined);
});

// These run after the test above, which loads the component against the fake page.
async function saveWithState(patch) {
  const state = { ...globalThis.window.__dmLastState, ...patch };
  globalThis.window.__dmLastState = state;
  listeners['dm:state']({ detail: state });
  calls.length = 0;
  const { saveAllSettings } = await import('./settings.js');
  await saveAllSettings();
  return calls;
}

test('a shell without tab restore hides the Startup tab and saves the other Settings cleanly', async () => {
  const saved = await saveWithState({});

  assert.equal(elements.get('settingsTabStartup').hidden, true);
  assert.equal('restoreInstanceTabs' in saved[0][1], false);
  assert.deepEqual(saved.at(-1), ['success', { message: 'Settings saved.', title: 'Agent Zero' }]);
});

test('the Startup switch follows the saved choice, keeps an unsaved edit, and saves what it shows', async () => {
  const input = elements.get('restoreInstanceTabs');
  savedExtra = { restoreInstanceTabs: true };

  let saved = await saveWithState({ restoreInstanceTabs: false });
  assert.equal(elements.get('settingsTabStartup').hidden, false);
  assert.equal(input.checked, false);
  assert.equal(saved[0][1].restoreInstanceTabs, false);
  assert.deepEqual(saved.at(-1), ['success', { message: 'Settings saved.', title: 'Agent Zero' }]);

  saved = await saveWithState({ restoreInstanceTabs: true });
  assert.equal(input.checked, true);
  assert.equal(saved[0][1].restoreInstanceTabs, true);

  // An edit the user has not saved yet survives a state refresh, then is sent and cleared.
  input.checked = false;
  input.dataset.dirty = '1';
  saved = await saveWithState({ restoreInstanceTabs: true });
  assert.equal(saved[0][1].restoreInstanceTabs, false);
  assert.equal(input.dataset.dirty, undefined);
});

test('a Startup switch the shell did not save is reported and stays marked as unsaved', async () => {
  const input = elements.get('restoreInstanceTabs');
  savedExtra = {};
  input.checked = false;
  input.dataset.dirty = '1';

  const saved = await saveWithState({ restoreInstanceTabs: true });
  assert.deepEqual(saved.at(-1), ['warning', { message: 'Some settings could not be saved.', title: 'Agent Zero' }]);
  assert.equal(input.dataset.dirty, '1');
  assert.equal(input.checked, false);
});

test('the Startup tab and switch are part of the Settings page', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('./index.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('./settings.js', import.meta.url), 'utf8');

  assert.match(html, /id="settingsTabStartup"[^>]*aria-controls="settingsPanelStartup"[^>]*data-settings-tab="startup"/);
  assert.match(html, /id="settingsPanelStartup"[^>]*aria-labelledby="settingsTabStartup"[^>]*data-settings-panel="startup"[^>]*hidden/);
  assert.match(html, /<label class="dm-host-access-switch-line" for="restoreInstanceTabs">/);
  assert.match(html, /<input id="restoreInstanceTabs" type="checkbox" checked>/);
  assert.match(script, /SETTINGS_TABS = \[[^\]]*"startup"\]/);
});

test('Save waits for an edit, and for the Launcher to be free', () => {
  const save = elements.get('saveSettingsBtn');
  const input = elements.get('uiPortInput');
  for (const element of elements.values()) delete element.dataset?.dirty;
  const show = (state) => listeners['dm:state']({ detail: { ...globalThis.window.__dmLastState, ...state } });

  show({});
  assert.equal(save.disabled, true);
  input.dataset.dirty = '1';
  show({});
  assert.equal(save.disabled, false);
  show({ progress: { status: 'running' } });
  assert.equal(save.disabled, true);
  delete input.dataset.dirty;
});
