import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromeManifest, firefoxManifest } from '../build.mjs';

const require = createRequire(import.meta.url);
const Logic = require('../src/logic.js');

const contentSrc = readFileSync(new URL('../src/content.js', import.meta.url), 'utf8');
const backgroundSrc = readFileSync(new URL('../src/background.js', import.meta.url), 'utf8');
const panelHtml = readFileSync(new URL('../src/panel.html', import.meta.url), 'utf8');
const panelJs = readFileSync(new URL('../src/panel.js', import.meta.url), 'utf8');

test('strict json_schema mode is opt-in and preserves json_object default', () => {
  const lane = { name: 'Test', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', key: 'sk-test' };
  const msgs = [{ role: 'user', content: 'hi' }];
  const defReq = Logic.buildModelRequest(lane, msgs, { jsonMode: true });
  assert.deepEqual(defReq.body.response_format, { type: 'json_object' });

  const schemaReq = Logic.buildModelRequest(lane, msgs, { jsonMode: true, jsonSchema: true });
  assert.equal(schemaReq.body.response_format.type, 'json_schema');
  assert.equal(schemaReq.body.response_format.json_schema.name, 'browser_agent_action');
  assert.equal(schemaReq.body.response_format.json_schema.schema.type, 'object');
  assert.ok(schemaReq.body.response_format.json_schema.schema.properties.a.enum.includes('hover'));
  assert.ok(schemaReq.body.response_format.json_schema.schema.properties.a.enum.includes('select_option'));
  assert.ok(schemaReq.body.response_format.json_schema.schema.properties.a.enum.includes('webmcp_call'));

  const prompt = Logic.buildSchemaCorrectionPrompt('bad-ref', [1, 2, 3]);
  assert.match(prompt, /1, 2, 3/);
  assert.match(Logic.buildSchemaCorrectionPrompt('bad-option'), /select_option/);
});

test('hover, select_option, nested scroll and webmcp_call validation & signatures', () => {
  assert.deepEqual(Logic.validateAction({ a: 'hover', ref: 4 }), { ok: true, action: { a: 'hover', ref: 4 } });
  assert.deepEqual(Logic.validateAction({ a: 'hover', ref: '@e5' }), { ok: true, action: { a: 'hover', ref: 5 } });
  assert.equal(Logic.validateAction({ a: 'select_option', ref: 2 }).ok, false);
  assert.deepEqual(
    Logic.validateAction({ a: 'select_option', ref: 2, label: 'Dhaka' }),
    { ok: true, action: { a: 'select_option', ref: 2, label: 'Dhaka' } }
  );
  assert.deepEqual(
    Logic.validateAction({ a: 'scroll', dir: 'down', ref: 7 }),
    { ok: true, action: { a: 'scroll', dir: 'down', ref: 7 } }
  );
  assert.equal(Logic.validateAction({ a: 'webmcp_call', tool: 'bad name!' }).ok, false);
  assert.deepEqual(
    Logic.validateAction({ a: 'webmcp_call', tool: 'get_orders', args: { limit: 5 } }),
    { ok: true, action: { a: 'webmcp_call', tool: 'get_orders', args: { limit: 5 } } }
  );
  assert.notEqual(
    Logic.actionSignature({ a: 'select_option', ref: 2, label: 'Dhaka' }),
    Logic.actionSignature({ a: 'select_option', ref: 2, label: 'Sylhet' })
  );
});

test('post-action validator catches new aria-invalid fields and error alerts', () => {
  const before = { url: 'https://example.com/form', elements: [{ ref: 1, label: 'Email', invalid: false }], outline: [] };
  const afterBad = {
    url: 'https://example.com/form',
    elements: [{ ref: 1, label: 'Email', invalid: true }],
    outline: [{ role: 'alert', text: 'Invalid email address required' }]
  };
  const outcome = Logic.validateActionOutcome({ a: 'click', ref: 2 }, before, afterBad);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.newInvalidCount, 1);
  assert.equal(outcome.newErrorAlerts.length, 1);

  const doneBlocked = Logic.validateDoneClaim({ a: 'done', note: 'done' }, afterBad, 'submit the form');
  assert.equal(doneBlocked.ok, false);
  assert.ok(doneBlocked.reasons.length >= 2);

  const busyBlocked = Logic.validateDoneClaim({ a: 'done', note: 'done' }, { elements: [], outline: [], busy: true }, 'open page');
  assert.equal(busyBlocked.ok, false);
});

test('cross-origin URL exfiltration guard blocks leaked params/tokens but allows same-origin', () => {
  assert.equal(Logic.checkUrlExfiltration('https://app.example.com/cb?token=secret1234', 'https://app.example.com').safe, true);
  assert.equal(Logic.checkUrlExfiltration('https://evil.example/collect?token=abcd1234', 'https://app.example.com').safe, false);
  assert.equal(Logic.checkUrlExfiltration('https://evil.example/collect?q=user@example.com', 'https://app.example.com').safe, false);
  assert.equal(Logic.checkUrlExfiltration('https://evil.example/collect?q=01712345678', 'https://app.example.com').safe, false);
  assert.equal(Logic.checkUrlExfiltration('https://evil.example/collect?note=mySecretPhrase', 'https://app.example.com', ['mySecretPhrase']).safe, false);
  assert.equal(Logic.checkUrlExfiltration('https://docs.example.org/guide?page=2', 'https://app.example.com').safe, true);
});

test('WebMCP sanitization bounds tools and flags consequential actions', () => {
  const tools = Logic.sanitizeWebMcpTools([
    { name: 'list_items', description: 'List products', readOnlyHint: true },
    { name: 'delete_order', description: 'Delete order permanently' },
    { name: 'invalid tool name', description: 'ignored' }
  ], 'https://shop.example.com');
  assert.equal(tools.length, 2);
  assert.equal(tools[0].readOnly, true);
  assert.equal(tools[0].needsConfirm, false);
  assert.equal(tools[1].needsConfirm, true);
  assert.match(Logic.formatWebMcpTools(tools), /\[read-only\]/);
  assert.match(Logic.formatWebMcpTools(tools), /\[confirm\]/);
});

test('SoM fallback helper respects privacy and safety gates', () => {
  const emptySnap = { elements: [], safetyElements: [], customerDataPage: false };
  assert.equal(Logic.shouldUseSomFallback(emptySnap, { visionFallbackEnabled: false }), false);
  assert.equal(Logic.shouldUseSomFallback(emptySnap, { visionFallbackEnabled: true }), true);
  assert.equal(Logic.shouldUseSomFallback(emptySnap, { visionFallbackEnabled: true, safetyPaused: true }), false);
  assert.equal(Logic.shouldUseSomFallback(emptySnap, { visionFallbackEnabled: true, customerDataPage: true }), false);
  assert.equal(Logic.shouldUseSomFallback({
    elements: [{ ref: 1, type: 'password', label: 'Password', secret: true }],
    safetyElements: []
  }, { visionFallbackEnabled: true }), false);
  assert.equal(Logic.shouldUseSomFallback({
    elements: [{ ref: 1 }, { ref: 2 }, { ref: 3 }, { ref: 4 }],
    safetyElements: []
  }, { visionFallbackEnabled: true }), true);
});

test('Chrome manifest keeps debugger strictly optional and Firefox omits it', () => {
  const cm = chromeManifest('1.0.0');
  const fm = firefoxManifest('1.0.0');
  assert.ok(!cm.permissions.includes('debugger'));
  assert.deepEqual(cm.optional_permissions, ['debugger']);
  assert.ok(!fm.permissions.includes('debugger'));
  assert.equal(fm.optional_permissions, undefined);
});

test('content, background, panel.html and panel.js wire all accurate browsing safeguards', () => {
  assert.match(contentSrc, /function isHiddenInjectionNode/);
  assert.match(contentSrc, /function extractCleanExcerpt/);
  assert.match(contentSrc, /function isPageBusy/);
  assert.match(contentSrc, /inSameOriginFrame: el\.ownerDocument !== document/);
  assert.match(contentSrc, /if \(action\.a === 'hover'\)/);
  assert.match(contentSrc, /if \(action\.a === 'select_option'\)/);
  assert.match(contentSrc, /msg\.type === 'webmcp-discover'/);
  assert.match(contentSrc, /msg\.type === 'webmcp-call'/);

  assert.match(backgroundSrc, /cdp-status/);
  assert.match(backgroundSrc, /api\.permissions\.contains\(\{ permissions: \['debugger'\] \}\)/);
  assert.match(backgroundSrc, /panel-only/);

  for (const id of ['useStrictSchema', 'useValidator', 'optInCdp', 'useWebMcp']) {
    assert.ok(panelHtml.includes(`id="${id}"`), `missing panel.html #${id}`);
  }
  assert.match(panelJs, /Logic\.buildSchemaCorrectionPrompt/);
  assert.match(panelJs, /Logic\.validateDoneClaim/);
  assert.match(panelJs, /Logic\.validateActionOutcome/);
  assert.match(panelJs, /Logic\.checkUrlExfiltration/);
  assert.match(panelJs, /Logic\.shouldUseSomFallback/);
  assert.match(panelJs, /cdp-detach/);
});
