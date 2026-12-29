import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bindDialogEscape } from './component-utils.js';

test('Escape does what the close button of the front dialog does', () => {
  let press;
  const clicked = [];
  let buttons = ['behind', 'front'].map((name) => ({ click: () => clicked.push(name) }));
  globalThis.document = {
    addEventListener: (type, listener) => { press = listener; },
    querySelectorAll: () => buttons
  };
  bindDialogEscape();

  press({ key: 'Enter' });
  press({ key: 'Escape', isComposing: true });
  press({ key: 'Escape', defaultPrevented: true });
  assert.deepEqual(clicked, []);
  press({ key: 'Escape' });
  assert.deepEqual(clicked, ['front']);
  buttons = [];
  press({ key: 'Escape' });
  assert.deepEqual(clicked, ['front']);
});
