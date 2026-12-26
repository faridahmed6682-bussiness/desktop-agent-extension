import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Shop = require('../src/shop.js');
globalThis.BrowserAgentShop = Shop;
const plus = require('../src/shop-plus.js');
const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('shop planners carry slice-C semantics (same answers as shop-plus)', () => {
  const district = [
    { value: '-1', text: 'Select District', selected: true },
    { value: '17', text: 'Gaibandha' },
    { value: '32', text: 'Rangpur' },
  ];
  assert.deepEqual(Shop.planSelect(district, 'Gaibandha'),
    plus.planSelect(district, 'Gaibandha'));
  assert.deepEqual(Shop.planSelect(district, 'Gaibandha'),
    { action: 'fill', index: 1, count: 1 });
  /* Real value 0 with a real label is an existing choice. */
  assert.equal(Shop.isPlaceholderOption({ value: '0', text: 'Gaibandha' }), false);
  assert.equal(Shop.planSelect([
    { value: '0', text: 'Gaibandha', selected: true },
    { value: '17', text: 'Rangpur' },
  ], 'Rangpur').action, 'skip-existing');
  /* Duplicates: ambiguous, never first-hit guess. */
  assert.equal(Shop.planSelect([
    { value: '-1', text: 'Select District', selected: true },
    { value: '17', text: 'Gaibandha' },
    { value: '99', text: 'Gaibandha' },
  ], 'Gaibandha').action, 'ambiguous');
  const quota = [
    { value: 'ff', label: 'Freedom Fighter', checked: true },
    { value: 'tribal', label: 'Tribal' },
    { value: 'gen', label: 'General' },
  ];
  assert.deepEqual(Shop.planChoiceGroup(quota, 'Freedom Fighter, Tribal', 'checkbox'),
    { action: 'fill', index: 1, indices: [1], count: 1, alreadyChecked: 1 });
  assert.deepEqual(Shop.planChoiceGroup(quota, 'Freedom Fighter, Tribal', 'checkbox'),
    plus.planChoiceGroup(quota, 'Freedom Fighter, Tribal', 'checkbox'));
});

test('fillInPage mirrors planners; filled counts verified controls', () => {
  const src = read('src/shop.js');
  const fill = src.slice(src.indexOf('function fillInPage'),
    src.indexOf("$('shop-form-fill')"));
  assert.match(fill, /function isPlaceholder\(o\)/);
  assert.match(fill, /value === '-1'/);
  assert.match(fill, /function planSelect\(options, profileVal\)/);
  assert.match(fill, /function planChoiceGroup\(options, profileVal, type\)/);
  assert.match(fill, /planChoiceGroup\(groupOpts, profile\[key\], groupType\)/);
  assert.match(fill, /groupPlan\.indices/);
  assert.match(fill, /filled \+= newlyChecked/);
  assert.match(fill, /var selPlan = planSelect\(opts, val\)/);
  assert.match(fill, /el\.selectedIndex = selectIndex/);
  assert.match(fill, /filled \+= fillCount/);
  /* No first-hit select/checkbox fill left in the page filler. */
  assert.doesNotMatch(fill, /if \(!done && !o\.disabled/);
  assert.doesNotMatch(fill, /var target = null/);
});

test('processPhoto: face crop via shop-plus, guidance in status note', () => {
  const src = read('src/shop.js');
  const photo = src.slice(src.indexOf('function processPhoto'),
    src.indexOf('function freshPhotoBlob'));
  assert.match(photo, /plus\.detectFaceBox\(bmp\)/);
  assert.match(photo, /plus\.passportCropPlan\(bmp\.width, bmp\.height/);
  assert.match(photo, /passport\|visa\|stamp\|square/);
  assert.match(photo, /plan\.guidance/);
  /* Fallback when the module/preset is absent stays imagePlan. */
  assert.match(photo, /imagePlan\(bmp\.width, bmp\.height, preset\.w, preset\.h\)/);
});

test('vision capture: tabId named and rechecked, wrong tab discarded', () => {
  const panel = read('src/panel.js');
  const bg = read('src/background.js');
  assert.equal([...panel.matchAll(/type: 'capture-visible-tab',\n\s+tabId:/g)].length, 2);
  const vision = panel.slice(panel.indexOf('async function requestVisionCapture'),
    panel.indexOf('function budgetExtendCard'));
  assert.match(vision, /afterTab\.id !== tab\.id/);
  assert.match(vision, /afterTab\.active !== true/);
  const cap = bg.slice(bg.indexOf("msg.type === 'capture-visible-tab'"),
    bg.indexOf("msg.type === 'github-device-start'"));
  assert.match(cap, /typeof msg\.tabId === 'number'/);
  assert.match(cap, /error: 'wrong-tab'/);
  /* Active-tab verification on BOTH sides of the capture. */
  assert.equal([...cap.matchAll(/activeIsWanted\(capWinId\)/g)].length, 2);
  assert.match(cap, /tabs\[0\]\.id === wantTabId/);
});

test('SSRF scope is stated honestly (literal host, no DNS claim)', () => {
  const logic = read('src/logic.js');
  const panel = read('src/panel.js');
  const readme = read('README.md');
  assert.match(logic, /does NOT resolve DNS/);
  assert.match(logic, /rebinding\s*\n?\s*\*? ?to a private address passes/);
  assert.match(panel, /Do\s*\n?\s*\*? ?not describe this as full DNS-rebinding protection/);
  assert.match(readme, /DNS\s*\n?\s*rebinding/);
});
