import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const Logic = require('../src/logic.js');
const panel = fs.readFileSync(new URL('../src/panel.js', import.meta.url), 'utf8');
const content = fs.readFileSync(new URL('../src/content.js', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../src/panel.html', import.meta.url), 'utf8');

test('allowed_domains: exact, wildcard subdomain, apex excluded, empty=open', () => {
  assert.equal(Logic.domainAllowed('https://evil.com/', []), true);
  assert.equal(Logic.domainAllowed('https://example.com/', ['example.com']), true);
  assert.equal(Logic.domainAllowed('https://sub.example.com/', ['example.com']), false);
  assert.equal(Logic.domainAllowed('https://sub.example.com/', ['*.example.com']), true);
  assert.equal(Logic.domainAllowed('https://example.com/', ['*.example.com']), false);
  assert.equal(Logic.domainAllowed('https://example.com.evil.com/', ['*.example.com']), false);
  assert.equal(Logic.domainAllowed('not a url', ['example.com']), false);
  assert.deepEqual(Logic.normalizeAllowedDomains('https://Example.com/x, *.gov.bd, *'),
    ['example.com', '*.gov.bd']);
});

test('confirmationDecision blocks navigate outside allowed_domains', () => {
  const d = Logic.confirmationDecision({
    action: { a: 'navigate', url: 'https://evil.com/' },
    origin: 'https://example.com', siteModes: {},
    allowedDomains: ['example.com'], confirmPolicy: 'standard' });
  assert.equal(d.blocked, 'domain-not-allowed');
  const ok = Logic.confirmationDecision({
    action: { a: 'navigate', url: 'https://example.com/next' },
    origin: 'https://example.com', siteModes: {},
    allowedDomains: ['example.com'], confirmPolicy: 'standard' });
  assert.equal(ok.blocked, undefined);
});

test('per-site approval: block stops click/type, red confirms in allow', () => {
  const blocked = Logic.confirmationDecision({
    action: { a: 'click', ref: 1 }, mode: 'block',
    target: { tag: 'button', label: 'Next' }, confirmPolicy: 'standard' });
  assert.equal(blocked.blocked, 'block-origin');
  assert.equal(Logic.siteApprovalDecision('allow', 'payment-or-delete').confirm, true);
  assert.equal(Logic.siteApprovalDecision('allow', 'consequential').confirm, false);
  assert.equal(Logic.siteApprovalDecision('ask', 'consequential').confirm, true);
  assert.equal(Logic.siteApprovalDecision('block', 'routine').blocked, 'block-origin');
});

test('secret placeholder: no dead resolver, placeholder type is blocked', () => {
  /* No secret store exists and secret typing is forbidden, so the
   * old mask/resolve pair was removed rather than left as dead
   * code claiming a feature; panel blocks the placeholder. */
  assert.equal(Logic.maskSecretsForModel, undefined);
  assert.equal(Logic.resolveSecretPlaceholder, undefined);
  assert.equal(Logic.hasSecretPlaceholder('{{secret:api}}'), true);
  assert.equal(Logic.hasSecretPlaceholder('hello'), false);
  assert.match(panel, /Logic\.hasSecretPlaceholder\(action\.text\)/);
});

test('recipe: start URL saved, expiry enforced, placeholders replay', () => {
  const now = 1_800_000_000_000;
  const r = Logic.makeRecipe('https://a.com/form?x=secret',
    'search "shoes" then next', [
      { a: 'type', label: 'Search', role: 'textbox', value: 'Customer Name' },
      { a: 'click', label: 'Next', role: 'button', context: 'Profile' }],
    now, { finalSignature: 'abcd1234' });
  assert.ok(r);
  assert.equal(r.startUrl, 'https://a.com/form');
  assert.equal(r.expiresAt, now + Logic.RECIPE_TTL_MS);
  assert.equal(JSON.stringify(r).includes('Customer Name'), false);
  assert.equal(JSON.stringify(r).includes('secret'), false);
  assert.equal(r.steps[0].value, '{{input:0}}');
  assert.equal(Logic.makeRecipe('https://a.com/', 'x',
    [{ a: 'click', label: 'Delete' }]), null);
  assert.equal(Logic.makeRecipe('https://a.com/', 'x',
    [{ a: 'navigate', url: 'https://a.com/pay?token=1' }]), null);
  /* Hit only on the START page, only before expiry. */
  assert.equal(Logic.findRecipe([r], 'https://a.com/form',
    'search "shoes" then next', now).key, r.key);
  assert.equal(Logic.findRecipe([r], 'https://a.com/other',
    'search "shoes" then next', now), null);
  /* A different quoted input still hits the placeholder recipe. */
  assert.equal(Logic.findRecipe([r], 'https://a.com/form',
    'search "hats" then next', now).key, r.key);
  assert.equal(Logic.findRecipe([r], 'https://a.com/form',
    'search "shoes" then next', now + Logic.RECIPE_TTL_MS + 1), null);
  assert.deepEqual(Logic.pruneRecipes([r], now + Logic.RECIPE_TTL_MS + 1), []);
  assert.deepEqual(Logic.pruneRecipes(
    [{ ...r, createdAt: now + 10 * 60 * 1000 }], now), []);
  /* Legacy entry without a start URL never replays. */
  const legacy = { ...r }; delete legacy.startUrl;
  assert.equal(Logic.findRecipe([legacy], 'https://a.com/form',
    'search "shoes" then next', now), null);
  /* Placeholder resolves only from the current goal's quotes. */
  const inputs = Logic.recipeInputValues('search "shoes" then next', r.steps);
  assert.deepEqual(inputs, { ok: true, values: { 0: 'shoes' }, missing: [] });
  assert.equal(Logic.recipeInputValues('search shoes', r.steps).ok, false);
  assert.equal(Logic.recipeInputValues(
    'search "01712345678"', r.steps).ok, false);
  const els = [{ ref: 5, tag: 'input', type: 'search',
    role: 'textbox', label: 'Search' }];
  assert.deepEqual(Logic.resolveRecipeStep(r.steps[0], els, inputs.values, 0),
    { ok: true, via: 'role-name', healed: false, locatorIndex: 0,
      action: { a: 'type', ref: 5, text: 'shoes', submit: false } });
  assert.equal(Logic.resolveRecipeStep(r.steps[0], els, {}, 0).reason,
    'unresolved-placeholder');
  assert.equal(Logic.resolveRecipeStep(r.steps[0],
    [{ ref: 6, tag: 'input', type: 'text', label: 'Search',
       name: 'applicant_name' }], inputs.values, 0).ok, false);
  const touched = Logic.touchRecipe([r], r.key, now + 1000);
  assert.equal(touched[0].hits, 1);
  assert.equal(touched[0].lastUsedAt, now + 1000);
});

test('recipe step matching: exactly one locator match or stale', () => {
  const els = [
    { ref: 1, role: 'button', tag: 'button', label: 'Save', contextLabel: 'Profile' },
    { ref: 2, role: 'button', tag: 'button', label: 'Save', contextLabel: 'Billing' }];
  assert.deepEqual(Logic.matchRecipeStep(
    { a: 'click', label: 'Save', role: 'button', context: 'Billing' }, els),
    { ok: true, ref: 2, via: 'role-name', healed: false,
      locatorIndex: 0 });
  assert.equal(Logic.matchRecipeStep({ a: 'click', label: 'Save' }, els).ok, false);
  assert.equal(Logic.matchRecipeStep({ a: 'click', label: 'Missing' }, els).reason, 'not-found');
});

test('actionability + rect stability + snapshot diff', () => {
  assert.equal(Logic.actionabilityDecision(
    { connected: true, visible: true, stable: true, receivesEvents: true }).ok, true);
  assert.equal(Logic.actionabilityDecision(
    { connected: true, visible: true, stable: false }).reason, 'not-stable');
  assert.equal(Logic.actionabilityDecision(
    { connected: true, visible: true, receivesEvents: false }).reason,
    'not-receiving-events');
  assert.equal(Logic.actionabilityDecision(
    { connected: true, visible: true, needsEditable: true, editable: false }).reason,
    'not-editable');
  assert.equal(Logic.rectStable(
    { left: 0, top: 0, width: 10, height: 10 },
    { left: 1, top: 0, width: 10, height: 10 }, 2), true);
  const d = Logic.snapshotDiff(
    { elements: [{ ref: 1, fingerprint: 'a' }, { ref: 2, fingerprint: 'b' }] },
    { elements: [{ ref: 1, fingerprint: 'a2' }, { ref: 3, fingerprint: 'c' }] });
  assert.deepEqual(d, { added: [3], removed: [2], changed: [1], unchanged: false });
});

test('snapshot carries container context, suppressed on customer page', () => {
  const snap = { url: 'https://a.com/', title: 't', elements: [
    { ref: 1, role: 'button', tag: 'button', label: 'Save', contextLabel: 'Profile form' },
    { ref: 2, role: 'button', tag: 'button', label: 'Save', contextLabel: 'Billing form' }] };
  assert.match(Logic.formatSnapshot(snap), /in "Profile form"/);
  assert.match(Logic.formatCompactA11ySnapshot(snap), /in "Profile form"/);
});

test('read-only confirmation page: name/NID blocked from excerpt/screenshot', () => {
  const snap = {
    url: 'https://x.gov.bd/confirm', title: 'Rahim Uddin Confirmation',
    excerpt: 'Applicant Name: Rahim Uddin NID: 1234567890 Mobile: 01712345678',
    outline: [{ role: 'heading', tag: 'h1', text: 'Welcome Rahim Uddin' }],
    elements: [
      { ref: 1, tag: 'h1', role: 'heading', label: 'Rahim Uddin' },
      { ref: 2, tag: 'td', role: 'cell', label: 'NID: 1234567890' },
      { ref: 3, tag: 'button', role: 'button', label: 'Confirm' }]
  };
  assert.equal(Logic.snapshotHasCustomerData(snap), true);
  assert.equal(Logic.textHasCustomerData(snap.excerpt), true);
  assert.equal(Logic.textHasCustomerData('Product Name: Guard'), false);
  assert.equal(Logic.textHasCustomerData('name is required'), false);
  for (const compact of [false, true]) {
    const out = Logic.formatSnapshot(snap, { compact });
    assert.ok(!out.includes('Rahim'), 'name leaked compact=' + compact);
    assert.ok(!out.includes('1234567890'), 'NID leaked');
    assert.ok(!out.includes('01712345678'), 'phone leaked');
    assert.ok(out.includes('Confirm'), 'control label kept');
  }
  assert.deepEqual(Logic.shouldUseVisionFallback({
    visionEnabled: true, customerDataPage: true, elementCount: 0 }),
    { use: false, reason: 'customer-data' });
  /* Panel marks the tab on every snapshot, before vision/preview. */
  assert.match(panel,
    /var customerDataPage = Logic\.snapshotHasCustomerData\(snapshot\);\s+state\.customerDataTabId = customerDataPage \? tab\.id : null;/);
});

test('research/coding goal: raw name/number redacted before search/server', () => {
  const goal = 'customer Rahim Uddin NID: 1234567890 mobile 01712345678 ' +
    'research browser alternatives';
  const safe = Logic.redactPersonalGoalText(goal);
  assert.ok(!safe.includes('Rahim') && !safe.includes('1234567890') &&
    !safe.includes('01712345678'), safe);
  assert.ok(safe.includes('research browser alternatives'), safe);
  assert.equal(Logic.redactPersonalGoalText(
    'research best browser alternatives'),
    'research best browser alternatives');
  for (const u of Logic.buildTablessSearchUrls(goal)) {
    const decoded = decodeURIComponent(u);
    assert.ok(!decoded.includes('Rahim') &&
      !decoded.includes('1234567890') &&
      !decoded.includes('01712345678'), u);
  }
  const grounded = Logic.buildGeminiSearchGroundingRequest(
    { key: 'k', model: 'gemini-2.5-flash' }, goal);
  assert.ok(!grounded.body.includes('Rahim') &&
    !grounded.body.includes('1234567890'));
  const msgs = Logic.buildTablessResearchMessages({ goal });
  assert.ok(!JSON.stringify(msgs).includes('Rahim'));
  const browserMsgs = Logic.buildMessages({
    goal, snapshotText: 'Elements:', history: [] });
  assert.ok(!JSON.stringify(browserMsgs).includes('Rahim'));
  /* Coding + hybrid prompt wiring in panel. */
  assert.match(panel, /Logic\.redactPersonalGoalText\(goal\)/);
  assert.match(panel, /Logic\.redactPersonalGoalText\(m\.content/);
});

test('allowed_domains: back/switch/click-current fail closed early', () => {
  const allow = ['example.com'];
  assert.equal(Logic.confirmationDecision({
    action: { a: 'back' }, allowedDomains: allow }).blocked,
    'domain-not-allowed');
  assert.equal(Logic.confirmationDecision({
    action: { a: 'back' }, allowedDomains: allow,
    backTargetUrl: 'https://evil.com/' }).blocked, 'domain-not-allowed');
  assert.equal(Logic.confirmationDecision({
    action: { a: 'back' }, allowedDomains: allow,
    backTargetUrl: 'https://example.com/a' }).blocked, undefined);
  assert.equal(Logic.confirmationDecision({
    action: { a: 'switch_tab', tabId: 2 },
    allowedDomains: allow }).blocked, 'domain-not-allowed');
  assert.equal(Logic.confirmationDecision({
    action: { a: 'switch_tab', tabId: 2 }, allowedDomains: allow,
    targetUrl: 'https://evil.com/' }).blocked, 'domain-not-allowed');
  assert.equal(Logic.confirmationDecision({
    action: { a: 'switch_tab', tabId: 2 }, allowedDomains: allow,
    targetUrl: 'https://example.com/a' }).blocked, undefined);
  assert.equal(Logic.confirmationDecision({
    action: { a: 'click', ref: 1 }, allowedDomains: allow,
    currentUrl: 'https://evil.com/',
    target: { tag: 'button', label: 'Next' } }).blocked,
    'domain-not-allowed');
  assert.equal(Logic.confirmationDecision({
    action: { a: 'fetch_page', url: 'https://evil.com/' },
    allowedDomains: allow }).blocked, 'domain-not-allowed');
  assert.equal(Logic.confirmationDecision({ confirmPolicy: 'standard',
    action: { a: 'new_tab', url: 'https://evil.com/' },
    allowedDomains: allow }).blocked, 'domain-not-allowed');
  /* Panel wiring: fetch hops, switch/back prefetch, landed check. */
  assert.match(panel,
    /!Logic\.domainAllowed\(currentUrl, state\.allowedDomains\)/);
  assert.match(panel, /targetUrl: switchTargetUrl, backTargetUrl: backTargetUrl/);
  assert.match(panel, /Landed-domain check for EVERY action/);
  assert.match(panel, /preActionTabIds/);
});

test('wiring: panel allowedDomains + recipe learn/replay, content context', () => {
  assert.match(html, /id="allowedDomains"/);
  assert.match(panel, /allowedDomains: state\.allowedDomains/);
  assert.match(panel,
    /Logic\.makeRecipe\(startUrl, goal, recipeSteps,/);
  assert.match(panel, /Logic\.findRecipe\(state\.recipes, cand\.tab\.url, goal, Date\.now\(\)\)/);
  assert.match(panel, /Logic\.resolveRecipeStep\(/);
  assert.match(panel, /Logic\.touchRecipe\(/);
  assert.match(panel, /Logic\.snapshotDiff\(prevSnapshotForDiff, snapshot\)/);
  assert.match(content, /contextLabelOf/);
  assert.match(content, /rectStable/);
  assert.match(content, /receivesEvents/);
});
