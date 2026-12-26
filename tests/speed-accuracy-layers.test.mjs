import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const Logic = require('../src/logic.js');
const panel = fs.readFileSync(new URL('../src/panel.js', import.meta.url), 'utf8');
const content = fs.readFileSync(new URL('../src/content.js', import.meta.url), 'utf8');

/* ---- Layer 2: accessible name (clean-room accName order) ---- */

test('accName: aria-labelledby beats aria-label beats native label', () => {
  assert.deepEqual(Logic.computeAccessibleName({
    labelledby: ['Billing', 'address'], ariaLabel: 'Ignored',
    nativeLabel: 'Also ignored', tag: 'input', role: 'textbox'
  }), { name: 'Billing address', source: 'aria-labelledby' });
  assert.deepEqual(Logic.computeAccessibleName({
    ariaLabel: 'Search', nativeLabel: 'Ignored',
    tag: 'input', role: 'searchbox'
  }), { name: 'Search', source: 'aria-label' });
  assert.deepEqual(Logic.computeAccessibleName({
    nativeLabel: 'Full name', placeholder: 'e.g. Rahim',
    tag: 'input', role: 'textbox'
  }), { name: 'Full name', source: 'native-label' });
});

test('accName: content only for name-from-content roles; placeholder before title', () => {
  assert.equal(Logic.computeAccessibleName({
    contentText: 'Save changes', tag: 'button', role: 'button'
  }).name, 'Save changes');
  /* A textbox never takes its name from subtree text. */
  assert.equal(Logic.computeAccessibleName({
    contentText: 'typed junk', placeholder: 'Search products',
    title: 'Title', tag: 'input', role: 'textbox'
  }).name, 'Search products');
  assert.equal(Logic.computeAccessibleName({
    title: 'Only title', tag: 'input', role: 'textbox'
  }).source, 'title');
});

test('accName: empty alt is decorative and never falls through to title', () => {
  assert.deepEqual(Logic.computeAccessibleName({
    tag: 'img', altPresent: true, alt: '', title: 'Logo'
  }), { name: '', source: 'alt' });
  assert.equal(Logic.computeAccessibleName({
    tag: 'img', altPresent: true, alt: 'Company logo', title: 'x'
  }).name, 'Company logo');
  assert.equal(Logic.computeAccessibleName({
    tag: 'input', type: 'submit', value: 'Place order', role: 'button'
  }).source, 'value');
});

test('accDescription: describedby > aria-description > title (not if title is name)', () => {
  assert.equal(Logic.computeAccessibleDescription({
    describedby: ['We never share it'], ariaDescription: 'x', title: 'y'
  }, 'native-label').description, 'We never share it');
  assert.equal(Logic.computeAccessibleDescription({
    title: 'Hint'
  }, 'title').description, '');
  assert.equal(Logic.computeAccessibleDescription({
    title: 'Hint'
  }, 'aria-label').description, 'Hint');
});

test('content.js gathers accName parts without reading field values', () => {
  assert.match(content, /Logic\.computeAccessibleName\(parts\)/);
  assert.match(content, /accName: Logic\.cleanText\(acc\.name, 300\)/);
  /* textAlternativeOf skips select/textarea and non-button inputs */
  assert.match(content, /tag === 'select' \|\| tag === 'textarea'/);
});

/* ---- Layer 1: Playwright-style aria snapshot ---- */

const snap = {
  url: 'https://shop.example.com/items',
  title: 'Shop',
  outline: [{ tag: 'h1', role: 'heading', text: 'Featured', level: 1 }],
  elements: [
    { ref: 1, role: 'button', tag: 'button', label: 'Save',
      accName: 'Save changes', contextLabel: 'Profile form' },
    { ref: 2, role: 'button', tag: 'button', label: 'Cancel',
      accName: 'Cancel', contextLabel: 'Profile form' },
    { ref: 3, role: 'link', tag: 'a', label: 'Docs', accName: 'Docs',
      href: 'https://shop.example.com/docs' },
    { ref: 4, role: 'textbox', tag: 'input', label: 'Password',
      accName: 'Password', secret: true, value: 'hunter2pass' },
    { ref: 5, role: 'checkbox', tag: 'input', label: 'Agree',
      accName: 'Agree', checked: true },
    { ref: 6, role: 'combobox', tag: 'select', label: 'Category',
      accName: 'Category',
      options: [{ label: 'Laptops', selected: true },
        { label: 'Phones', selected: false }] }
  ],
  excerpt: 'Browse items'
};

test('aria snapshot: Playwright-style tree with refs, group, url, options', () => {
  const out = Logic.formatSnapshot(snap, { aria: true });
  assert.match(out, /- document "Shop":/);
  assert.match(out, /- heading "Featured" \[level=1\]/);
  assert.match(out, /- group "Profile form":/);
  assert.match(out, /- button "Save changes" \[ref=e1\]/);
  assert.match(out, /- link "Docs" \[ref=e3\]:\n\s+- \/url: \/docs/);
  assert.match(out, /- checkbox "Agree" \[ref=e5\] \[checked\]/);
  assert.match(out, /- option "Laptops" \[selected\]/);
  assert.match(out, /- text: Browse items/);
});

test('aria snapshot: secret value hidden, same as compact/verbose', () => {
  for (const opts of [{ aria: true }, { compact: true }, {}]) {
    const out = Logic.formatSnapshot(snap, opts);
    assert.ok(!out.includes('hunter2pass'), JSON.stringify(opts));
  }
  assert.match(Logic.formatSnapshot(snap, { aria: true }),
    /- textbox "Password" \[ref=e4\] \[value hidden\]/);
});

test('aria snapshot: customer page masks values, choices, title, excerpt', () => {
  const cust = {
    url: 'https://shop.example.com/order/confirm',
    title: 'Order for Rahim Uddin',
    customerDataPage: true,
    elements: [
      { ref: 1, role: 'textbox', tag: 'input', label: 'Customer name',
        accName: 'Customer name', value: 'Rahim Uddin' },
      { ref: 2, role: 'radio', tag: 'input', label: 'Male',
        accName: 'Male', checked: true },
      { ref: 3, role: 'button', tag: 'button', label: 'Confirm',
        accName: 'Confirm' }
    ],
    excerpt: 'Rahim Uddin 01712345678'
  };
  const out = Logic.formatSnapshot(cust, { aria: true });
  assert.ok(!out.includes('Rahim'), out);
  assert.ok(!out.includes('01712345678'), out);
  assert.ok(!out.includes('[checked]'), out);
  assert.match(out, /\[value hidden\]/);
  assert.match(out, /- button "Confirm" \[ref=e3\]/);
});

test('panel sends aria snapshot by default and delta when small', () => {
  assert.match(panel, /aria: !!state\.compactA11y/);
  assert.match(panel, /Logic\.shouldSendDelta\(prevSentSnapshot, snapshot/);
  assert.match(panel, /Logic\.formatSnapshotDelta\(prevSentSnapshot, snapshot\)/);
});

/* ---- Layer 3: rrweb-style DOM delta ---- */

function el(ref, label, fp, extra) {
  return Object.assign({ ref, role: 'button', tag: 'button',
    label, accName: label, fingerprint: fp }, extra || {});
}
const prevSnap = {
  url: 'https://a.com/page', title: 'Page', excerpt: 'hello',
  elements: [el(1, 'Home', 'f1'), el(2, 'Save', 'f2'), el(3, 'Old', 'f3')]
};
const currSnap = {
  url: 'https://a.com/page', title: 'Page', excerpt: 'hello world',
  mutations: { addedNodes: 2, removedNodes: 1, attributeChanges: 3,
    attributes: { class: 2, disabled: 1 }, textChanges: 1 },
  elements: [el(1, 'Home', 'f1'), el(2, 'Save now', 'f2b'),
    el(4, 'New', 'f4')]
};

test('snapshotDelta: added/changed/removed by stable ref', () => {
  const d = Logic.snapshotDelta(prevSnap, currSnap);
  assert.deepEqual(d.added.map(e => e.ref), [4]);
  assert.deepEqual(d.changed.map(e => e.ref), [2]);
  assert.deepEqual(d.removed.map(e => e.ref), [3]);
  assert.equal(d.unchangedCount, 1);
});

test('formatSnapshotDelta: only changed parts, mutation counts, no values', () => {
  const out = Logic.formatSnapshotDelta(prevSnap, currSnap);
  assert.match(out, /- button "Save now" \[ref=e2\] \[changed\]/);
  assert.match(out, /- button "New" \[ref=e4\] \[added\]/);
  assert.match(out, /- button "Old" \[ref=e3\] \[removed\]/);
  assert.ok(!out.includes('"Home"'), out);
  assert.match(out, /DOM mutations: \+2 nodes, -1 nodes, 3 attribute changes \(class,disabled\), 1 text changes/);
});

test('shouldSendDelta: full snapshot on URL change, customer page, cadence, big change', () => {
  assert.equal(Logic.shouldSendDelta(prevSnap, currSnap,
    { stepsSinceFull: 0 }), true);
  assert.equal(Logic.shouldSendDelta(prevSnap,
    Object.assign({}, currSnap, { url: 'https://a.com/other' }),
    { stepsSinceFull: 0 }), false);
  assert.equal(Logic.shouldSendDelta(prevSnap,
    Object.assign({}, currSnap, { customerDataPage: true }),
    { stepsSinceFull: 0 }), false);
  assert.equal(Logic.shouldSendDelta(prevSnap, currSnap,
    { stepsSinceFull: Logic.DELTA_MAX_STEPS }), false);
  const many = { url: prevSnap.url, title: 'Page',
    elements: Array.from({ length: 20 }, (_, i) =>
      el(100 + i, 'B' + i, 'x' + i)) };
  assert.equal(Logic.shouldSendDelta(prevSnap, many,
    { stepsSinceFull: 0 }), false);
  assert.equal(Logic.shouldSendDelta(null, currSnap, {}), false);
  assert.equal(Logic.shouldSendDelta(prevSnap,
    Object.assign({}, currSnap,
      { iframes: [{ src: 'https://pay.example.com/', crossOrigin: true }] }),
    { stepsSinceFull: 0 }), false);
});

test('formatSnapshotDelta fails safe to full masked snapshot on customer page', () => {
  const cust = Object.assign({}, currSnap, { customerDataPage: true,
    title: 'Rahim Uddin order' });
  const out = Logic.formatSnapshotDelta(prevSnap, cust);
  assert.match(out, /- document/);
  assert.ok(!out.includes('Rahim'), out);
});

test('content.js: stable refs + counts-only mutation observer', () => {
  assert.match(content, /refByNode: new WeakMap\(\)/);
  assert.match(content, /state\.refByNode\.get\(item\.el\)/);
  assert.match(content, /mutations: drainMutationSummary\(\)/);
  assert.match(content, /attributeFilter: MUTATION_ATTR_ALLOWLIST/);
  /* No attribute values / text are ever recorded. */
  assert.ok(!/oldValue/.test(content.split('ensureMutationObserver')[1]
    .split('drainMutationSummary')[0]));
});

/* ---- Layer 4: alternative locators + self-heal ---- */

const target = { role: 'button', tag: 'button', label: 'Save',
  accName: 'Save changes', id: 'saveBtn', name: 'save',
  testId: 'save-btn', cssPath: 'body > div:nth-of-type(2) > button',
  contextLabel: 'Profile form' };

test('buildAlternativeLocators: Selenium-style ordered set', () => {
  const locs = Logic.buildAlternativeLocators(target);
  assert.deepEqual(locs.map(l => l.kind),
    ['testid', 'id', 'name', 'role-name', 'label', 'text', 'css']);
  assert.equal(locs[3].name, 'Save changes');
  assert.equal(locs[3].context, 'Profile form');
});

test('buildAlternativeLocators: secret/customer targets get none; dynamic ids dropped', () => {
  assert.deepEqual(Logic.buildAlternativeLocators(
    Object.assign({}, target, { secret: true })), []);
  assert.deepEqual(Logic.buildAlternativeLocators(
    { role: 'textbox', tag: 'input', type: 'password',
      label: 'Password', id: 'pw' }), []);
  const dyn = Logic.buildAlternativeLocators(
    Object.assign({}, target, { id: 'btn-123456789', testId: '' }));
  assert.ok(!dyn.some(l => l.kind === 'id'), JSON.stringify(dyn));
});

test('recipe step persists locators; personal locator values dropped', () => {
  const r = Logic.makeRecipe('https://a.com/form', 'save profile',
    [{ a: 'click', label: 'Save', role: 'button', tag: 'button',
       context: 'Profile form',
       locators: Logic.buildAlternativeLocators(target).concat([
         { kind: 'label', value: 'Customer mobile number' },
         { kind: 'css', value: 'input[value="01712345678"]' }]) }],
    1800000000000);
  assert.ok(r);
  const kinds = r.steps[0].locators.map(l => l.kind);
  assert.ok(kinds.includes('testid') && kinds.includes('css'));
  assert.ok(!JSON.stringify(r).includes('01712345678'));
  assert.ok(!JSON.stringify(r).includes('mobile'));
});

test('matchRecipeStep: primary locator wins without heal flag', () => {
  const step = { a: 'click', label: 'Save', role: 'button',
    locators: Logic.buildAlternativeLocators(target) };
  const m = Logic.matchRecipeStep(step, [
    { ref: 5, role: 'button', tag: 'button', label: 'Save',
      accName: 'Save changes', testId: 'save-btn' }]);
  assert.deepEqual([m.ok, m.ref, m.via, m.healed],
    [true, 5, 'testid', false]);
});

test('matchRecipeStep: self-heal via role-name when id/testid changed', () => {
  const step = { a: 'click', label: 'Save', role: 'button',
    locators: Logic.buildAlternativeLocators(target) };
  const m = Logic.matchRecipeStep(step, [
    { ref: 7, role: 'button', tag: 'button', label: 'Save',
      accName: 'Save changes', id: 'renamedBtn',
      contextLabel: 'Profile form' },
    { ref: 8, role: 'button', tag: 'button', label: 'Delete',
      accName: 'Delete' }]);
  assert.equal(m.ok, true);
  assert.equal(m.ref, 7);
  assert.equal(m.healed, true);
  assert.equal(m.via, 'role-name');
});

test('matchRecipeStep: ambiguous primary falls through to unique css', () => {
  const step = { a: 'click', label: 'Save', role: 'button',
    locators: [{ kind: 'text', value: 'Save' },
      { kind: 'css', value: 'body > div:nth-of-type(2) > button' }] };
  const m = Logic.matchRecipeStep(step, [
    { ref: 1, role: 'button', tag: 'button', label: 'Save',
      accName: 'Save', cssPath: 'body > div:nth-of-type(1) > button' },
    { ref: 2, role: 'button', tag: 'button', label: 'Save',
      accName: 'Save', cssPath: 'body > div:nth-of-type(2) > button' }]);
  assert.deepEqual([m.ok, m.ref, m.via, m.healed], [true, 2, 'css', true]);
});

test('matchRecipeStep: identity locator never heals onto payment/delete', () => {
  const step = { a: 'click', label: 'Save', role: 'button',
    locators: [{ kind: 'id', value: 'saveBtn' }] };
  const m = Logic.matchRecipeStep(step, [
    { ref: 3, role: 'button', tag: 'button', label: 'Pay now',
      accName: 'Pay now', id: 'saveBtn' }]);
  assert.equal(m.ok, false);
});

test('matchRecipeStep: secret/customer fields never match any locator', () => {
  const step = { a: 'type', label: 'Code', role: 'textbox',
    locators: [{ kind: 'id', value: 'codeField' },
      { kind: 'placeholder', value: 'Enter code' }] };
  const m = Logic.matchRecipeStep(step, [
    { ref: 4, role: 'textbox', tag: 'input', type: 'password',
      label: 'Code', id: 'codeField', placeholder: 'Enter code',
      secret: true }]);
  assert.equal(m.ok, false);
});

test('promoteRecipeLocator moves the healed winner first', () => {
  const step = { a: 'click', label: 'Save',
    locators: [{ kind: 'id', value: 'a' },
      { kind: 'text', value: 'Save' }] };
  const promoted = Logic.promoteRecipeLocator(step, 1);
  assert.equal(promoted.locators[0].kind, 'text');
  assert.equal(step.locators[0].kind, 'id'); /* original untouched */
});

test('resolveRecipeStep reports via/healed; legacy steps still match', () => {
  const step = { a: 'click', label: 'Save', role: 'button',
    locators: [{ kind: 'id', value: 'gone' },
      { kind: 'text', value: 'Save' }] };
  const r = Logic.resolveRecipeStep(step, [
    { ref: 9, role: 'button', tag: 'button', label: 'Save',
      accName: 'Save' }], {}, 0);
  assert.deepEqual([r.ok, r.action.ref, r.via, r.healed],
    [true, 9, 'text', true]);
  const legacy = Logic.matchRecipeStep(
    { a: 'click', label: 'Save', role: 'button' },
    [{ ref: 2, role: 'button', tag: 'button', label: 'Save' }]);
  assert.deepEqual([legacy.ok, legacy.ref], [true, 2]);
});

test('panel wires locators into learning and heal promotion into replay', () => {
  assert.match(panel, /Logic\.buildAlternativeLocators\(target\)/);
  assert.match(panel, /Logic\.promoteRecipeLocator\(/);
  assert.match(panel, /recipe self-heal/);
});
