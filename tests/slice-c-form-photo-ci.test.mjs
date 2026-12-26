import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
globalThis.BrowserAgentShop = require('../src/shop.js');
const plus = require('../src/shop-plus.js');
const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('gov district select: value=-1 placeholder is not an existing choice', () => {
  const district = [
    { value: '-1', text: 'Select District', selected: true },
    { value: '17', text: 'Gaibandha' },
    { value: '32', text: 'Rangpur' },
  ];
  assert.deepEqual(plus.planSelect(district, 'Gaibandha'),
    { action: 'fill', index: 1, count: 1 });
  assert.deepEqual(plus.planSelect([
    { value: '0', text: '-- Select --', selected: true },
    { value: '17', text: 'Gaibandha' },
  ], 'Gaibandha'), { action: 'fill', index: 1, count: 1 });
  assert.deepEqual(plus.planSelect([
    { value: '-1', text: 'জেলা বেছে নিন', selected: true },
    { value: '17', text: 'Gaibandha' },
  ], 'Gaibandha'), { action: 'fill', index: 1, count: 1 });
  /* A real manual choice is still never overwritten. */
  assert.equal(plus.planSelect(district.map((o, i) =>
    ({ ...o, selected: i === 2 })), 'Gaibandha').action, 'skip-existing');
  /* The placeholder itself is never a match target. */
  assert.equal(plus.planSelect(district, 'Select District').action, 'no-match');
  /* Duplicate matching options: ambiguous, never guess. */
  assert.equal(plus.planSelect([
    { value: '-1', text: 'Select District', selected: true },
    { value: '17', text: 'Gaibandha' },
    { value: '99', text: 'Gaibandha' },
  ], 'Gaibandha').action, 'ambiguous');
  assert.equal(plus.matchGovField({ label: 'District' }), 'district');
  assert.equal(plus.matchGovField({ label: 'জেলা' }), 'district');
});

test('placeholder detection: sentinel vs real value 0', () => {
  assert.equal(plus.isPlaceholderOption({ value: '-1', text: 'Select' }), true);
  assert.equal(plus.isPlaceholderOption({ value: '5', text: '--- Select ---' }), true);
  assert.equal(plus.isPlaceholderOption({ value: '', text: '' }), true);
  assert.equal(plus.isPlaceholderOption({ value: '0', text: 'Gaibandha' }), false);
  assert.equal(plus.isPlaceholderOption({ value: '17', text: 'Gaibandha' }), false);
});

test('radio fill + count; checkbox fills all named boxes and counts each', () => {
  const gender = [
    { value: '1', label: 'Male' }, { value: '2', label: 'Female' },
  ];
  assert.deepEqual(plus.planChoiceGroup(gender, 'Female', 'radio'),
    { action: 'fill', index: 1, indices: [1], count: 1 });
  assert.equal(plus.planChoiceGroup(
    gender.map((o, i) => ({ ...o, checked: i === 0 })), 'Female', 'radio').action,
    'skip-existing');
  const quota = [
    { value: 'ff', label: 'Freedom Fighter' },
    { value: 'tribal', label: 'Tribal' },
    { value: 'gen', label: 'General' },
  ];
  assert.deepEqual(plus.planChoiceGroup(quota, 'Freedom Fighter, Tribal', 'checkbox'),
    { action: 'fill', index: 0, indices: [0, 1], count: 2, alreadyChecked: 0 });
  /* One already checked: fill only the missing box, count only it,
   * never uncheck the checked one. */
  assert.deepEqual(plus.planChoiceGroup(
    quota.map((o, i) => ({ ...o, checked: i === 0 })),
    'Freedom Fighter, Tribal', 'checkbox'),
    { action: 'fill', index: 1, indices: [1], count: 1, alreadyChecked: 1 });
  assert.equal(plus.planChoiceGroup(
    quota.map((o, i) => ({ ...o, checked: i === 0 })),
    'Freedom Fighter', 'checkbox').action, 'skip-existing');
  assert.equal(plus.planChoiceGroup(quota, 'Disabled', 'checkbox').action, 'no-match');
});

test('passport crop: face-aware placement, centre only with guidance', async () => {
  /* Face on the right of a wide photo: crop follows the face,
   * contains it, and leaves headroom above it. */
  const face = { x: 1400, y: 300, w: 400, h: 520 };
  const plan = plus.passportCropPlan(2000, 1500, 531, 650, face);
  assert.equal(plan.mode, 'face');
  assert.ok(plan.sx > (2000 - plan.cropW) / 2, 'crop shifted toward face');
  assert.ok(plan.sx <= face.x && face.x + face.w <= plan.sx + plan.cropW);
  assert.ok(plan.sy < face.y, 'headroom above face');
  assert.equal(plan.faceClipped, false);
  /* No face: upper-biased centre, explicitly flagged + guidance,
   * never presented as a confident blind crop. */
  const blind = plus.passportCropPlan(1000, 2000, 531, 650, null);
  assert.equal(blind.mode, 'center-guidance');
  assert.equal(blind.needsCheck, true);
  assert.ok(blind.sy < (2000 - blind.cropH) / 2, 'upper-biased, not dead centre');
  assert.match(blind.guidance, /মুখ শনাক্ত হয়নি/);
  assert.equal(plus.passportCropPlan(1000, 2000, 531, 650,
    { x: -5, y: -5, w: 0, h: 0 }).mode, 'center-guidance');
  assert.equal(plus.passportCropPlan(0, 100, 531, 650, null), null);
  /* FaceDetector helper: largest face, failures are null. */
  class FakeDetector {
    async detect() {
      return [
        { boundingBox: { x: 0, y: 0, width: 10, height: 10 } },
        { boundingBox: { x: 5, y: 6, width: 100, height: 120 } },
      ];
    }
  }
  assert.deepEqual(await plus.detectFaceBox({}, FakeDetector),
    { x: 5, y: 6, w: 100, h: 120 });
  class BrokenDetector { async detect() { throw new Error('no'); } }
  assert.equal(await plus.detectFaceBox({}, BrokenDetector), null);
  assert.equal(await plus.detectFaceBox(null, FakeDetector), null);
});

test('CI: every action SHA-pinned (same SHAs both workflows), jobs timed out', () => {
  const ci = read('.github/workflows/ci.yml');
  const auto = read('.github/workflows/auto-fix.yml');
  const pins = (y) => Object.fromEntries(
    [...y.matchAll(/uses: (actions\/[\w-]+)@(\S+)/g)].map((m) => [m[1], m[2]]));
  for (const y of [ci, auto]) {
    for (const [name, ref] of Object.entries(pins(y))) {
      assert.match(ref, /^[0-9a-f]{40}$/, name + ' pinned to full SHA');
    }
    /* Every job carries a timeout (no 6h default burn). */
    const jobs = y.split(/^jobs:$/m)[1];
    const jobCount = [...jobs.matchAll(/^  [\w-]+:\n    (?:name:|needs:|if:|runs-on:)/gm)].length;
    const timeouts = [...jobs.matchAll(/^    timeout-minutes: \d+$/gm)].length;
    assert.ok(jobCount > 0 && timeouts >= jobCount,
      `timeouts ${timeouts} >= jobs ${jobCount}`);
  }
  assert.deepEqual(pins(ci), pins(auto));
});
