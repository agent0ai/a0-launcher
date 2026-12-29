import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const css = (await readFile(new URL('./docker_manager.css', import.meta.url), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');
const declarations = [...css.matchAll(/([\w-]+)\s*:\s*([^;{}]+);/g)].map(([, property, value]) => [property, value.trim()]);
const values = (pattern) => declarations.filter(([property]) => pattern.test(property)).map(([, value]) => value);

test('spacing stays on one grid: 4px steps, plus 2, 6, 10, and 14px inside controls', () => {
  const off = values(/^(?:padding|margin|gap|row-gap|column-gap)(?:-|$)/)
    .flatMap((value) => [...value.matchAll(/(-?[\d.]+)(rem|px)\b/g)].map(([text, size, unit]) => [text, Math.abs(size) * (unit === 'rem' ? 16 : 1)]))
    .filter(([, px]) => px % 4 !== 0 && ![1, 2, 6, 10, 14].includes(px))
    .map(([text]) => text);
  assert.deepEqual([...new Set(off)], []);
});

test('text comes in four sizes and two weights', () => {
  // Display sizes are the name on an Instance card, the name on a Version card, and the first-run
  // heading; the other two are glyphs, the first-run icons and the editor's unsaved mark.
  const display = ['clamp(1.5rem, 10.2cqi, 1.75rem)', 'clamp(1.5rem, calc(165cqi / var(--dm-name-length)), 3.5rem)', 'clamp(1.75rem, 3.2vw, 2.5rem)', '2rem', '0.55rem', 'inherit'];
  const sizes = values(/^font-size$/).filter((value) => !/^var\(--dm-(?:text|icon)-/.test(value) && !display.includes(value));
  assert.deepEqual(sizes, []);
  const weights = [...values(/^font-weight$/), ...values(/^font$/).flatMap((value) => value.match(/^\d{3}/) || [])];
  // The name on a card is the one bold text.
  assert.match(css, /\.dm-card-name \{[^}]*font-weight: 700;/);
  assert.equal(weights.filter((weight) => weight === '700').length, 1);
  assert.deepEqual([...new Set(weights)].sort(), ['400', '500', '700']);
});

test('Instance tabs stay neutral: the colour of an Instance belongs to its card', () => {
  assert.match(css, /\.dm-card-visual \{[^}]*--dm-version-bg/);
  assert.doesNotMatch(css, /\.dm-instance-tab[^{}]*\{[^}]*--dm-version/);
});

test('dialogs of the page start below the strip of open tabs, and size themselves to what is left', () => {
  assert.match(css, /body\.dm-instance-home-active \{\s*--dm-page-top: var\(--dm-tab-strip-h\);/);
  assert.match(css, /\.dm-dialog-backdrop \{[^}]*inset: var\(--dm-page-top, 0\) 0 0;/);
  assert.match(css, /\.dm-dialog \{[^}]*max-height: min\([^;]*100%\);/);
  assert.doesNotMatch(css, /dialog \{[^}]*100vh/);
});

test('nothing decorates: no gradients, capitals, tracking, catch-all transitions, or growing buttons', () => {
  assert.doesNotMatch(css, /gradient\(|text-transform\s*:\s*uppercase|letter-spacing|transition\s*:\s*all|scale\(1\.\d/);
});
