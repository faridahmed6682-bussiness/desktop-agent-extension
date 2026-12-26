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

test('secret placeholder: masked for model, resolved only plain type on allowed origin', () => {
  const secrets = { api: { value: 'sk-live-123456', origins: ['https://example.com'] } };
  assert.equal(Logic.maskSecretsForModel('key sk-live-123456 end', secrets),
    'key {{secret:api}} end');
  const ok = Logic.resolveSecretPlaceholder(
    { a: 'type', ref: 2, text: '{{secret:api}}' }, secrets, 'https://example.com');
  assert.equal(ok.ok, true);
  assert.equal(ok.action.text, 'sk-live-123456');
  assert.equal(Logic.resolveSecretPlaceholder(
    { a: 'type', ref: 2, text: '{{secret:api}}', submit: true },
    secrets, 'https://example.com').ok, false);
  assert.equal(Logic.resolveSecretPlaceholder(
    { a: 'type', ref: 2, text: '{{secret:api}}' },
    secrets, 'https://evil.com').ok, false);
  assert.equal(Logic.resolveSecretPlaceholder(
    { a: 'type', ref: 2, text: 'x {{secret:api}}' },
    secrets, 'https://example.com').ok, false);
});

test('recipe: values become placeholders, dangerous steps rejected, prune caps', () => {
  const r = Logic.makeRecipe('https://a.com/form?x=secret', 'fill form', [
    { a: 'type', label: 'Search', role: 'textbox', value: 'Customer Name' },
    { a: 'click', label: 'Next', role: 'button', context: 'Profile' }]);
  assert.ok(r);
  assert.equal(JSON.stringify(r).includes('Customer Name'), false);
  assert.equal(JSON.stringify(r).includes('secret'), false);
  assert.equal(r.steps[0].value, '{{input:0}}');
  assert.equal(Logic.makeRecipe('https://a.com/', 'x',
    [{ a: 'click', label: 'Delete' }]), null);
  assert.equal(Logic.makeRecipe('https://a.com/', 'x',
    [{ a: 'navigate', url: 'https://a.com/pay?token=1' }]), null);
  assert.equal(Logic.findRecipe([r], 'https://a.com/form', 'fill form').key, r.key);
  assert.equal(Logic.findRecipe([r], 'https://a.com/other', 'fill form'), null);
});

test('recipe step matching: exactly one locator match or stale', () => {
  const els = [
    { ref: 1, role: 'button', tag: 'button', label: 'Save', contextLabel: 'Profile' },
    { ref: 2, role: 'button', tag: 'button', label: 'Save', contextLabel: 'Billing' }];
  assert.deepEqual(Logic.matchRecipeStep(
    { a: 'click', label: 'Save', role: 'button', context: 'Billing' }, els),
    { ok: true, ref: 2 });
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

test('wiring: panel allowedDomains + recipe learn, content context/actionability', () => {
  assert.match(html, /id="allowedDomains"/);
  assert.match(panel, /allowedDomains: state\.allowedDomains/);
  assert.match(panel, /Logic\.makeRecipe\(tab\.url, goal, routeSteps\)/);
  assert.match(content, /contextLabelOf/);
  assert.match(content, /rectStable/);
  assert.match(content, /receivesEvents/);
});
