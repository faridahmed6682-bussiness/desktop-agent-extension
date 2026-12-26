import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Logic = require('../src/logic.js');

test('press_key and click_at are validated strictly in Logic.validateAction and ACTION_JSON_SCHEMA', () => {
  const k1 = Logic.validateAction({ a: 'press_key', key: 'enter' });
  assert.equal(k1.ok, true);
  assert.equal(k1.action.key, 'Enter');

  const k2 = Logic.validateAction({ a: 'press_key', key: 'ArrowDown', ref: '@e4' });
  assert.equal(k2.ok, true);
  assert.equal(k2.action.key, 'ArrowDown');
  assert.equal(k2.action.ref, 4);

  const kBad = Logic.validateAction({ a: 'press_key', key: 'F12' });
  assert.equal(kBad.ok, false);
  assert.equal(kBad.error, 'bad-key');

  const c1 = Logic.validateAction({ a: 'click_at', x: 500, y: 250, normalized: true });
  assert.equal(c1.ok, true);
  assert.equal(c1.action.x, 500);
  assert.equal(c1.action.y, 250);
  assert.equal(c1.action.normalized, true);

  const cBad = Logic.validateAction({ a: 'click_at', x: 1500, y: 250, normalized: true });
  assert.equal(cBad.ok, false);
  assert.equal(cBad.error, 'bad-coords');

  assert.ok(Logic.ACTION_JSON_SCHEMA.properties.a.enum.includes('press_key'));
  assert.ok(Logic.ACTION_JSON_SCHEMA.properties.a.enum.includes('click_at'));
  assert.ok(Logic.ACTION_JSON_SCHEMA.properties.key);
  assert.ok(Logic.ACTION_JSON_SCHEMA.properties.x);
  assert.ok(Logic.ACTION_JSON_SCHEMA.properties.y);
});

test('formatDiagnosticsSummary redacts secrets and buildMessages wraps diagnostics & axTree in untrusted delimiters', () => {
  const summary = Logic.formatDiagnosticsSummary({
    dialogs: [{ type: 'confirm', message: 'আপনি কি এগিয়ে যাবেন?' }],
    networkErrors: [{ status: 500, url: 'https://example.com/api/submit?token=secret123' }],
    consoleErrors: [{ text: 'TypeError: cannot read property of null' }]
  });
  assert.match(summary, /ডায়ালগ \(confirm\)/);
  assert.match(summary, /HTTP 500/);
  assert.match(summary, /JS ত্রুটি/);
  assert.equal(summary.includes('secret123'), false);

  const msgs = Logic.buildMessages({
    goal: 'ফর্ম সাবমিট করো',
    snapshotText: '- button "Save" [ref=e1]',
    diagnosticsText: summary,
    axTreeText: '- button "Submit"',
    imageDataUrl: 'data:image/png;base64,iVBORw0KGgo='
  });
  assert.match(msgs[0].content, /press_key/);
  assert.match(msgs[0].content, /click_at/);
  const userText = Array.isArray(msgs[1].content) ? msgs[1].content[0].text : msgs[1].content;
  assert.match(userText, /ব্রাউজার ত্রুটি\/ডায়ালগ সারাংশ/);
  assert.match(userText, /অতিরিক্ত AXTree সারাংশ/);
  assert.match(userText, /<untrusted_page_data>/);
});

test('schema correction prompts cover bad-key and bad-coords', () => {
  assert.match(Logic.buildSchemaCorrectionPrompt('bad-key', [1, 2]), /press_key/);
  assert.match(Logic.buildSchemaCorrectionPrompt('bad-coords', [1, 2]), /click_at/);
});

test('background.js, content.js, and panel.js wire all 7 accuracy upgrades while preserving safety boundaries', () => {
  const bg = fs.readFileSync(new URL('../src/background.js', import.meta.url), 'utf8');
  const ct = fs.readFileSync(new URL('../src/content.js', import.meta.url), 'utf8');
  const pn = fs.readFileSync(new URL('../src/panel.js', import.meta.url), 'utf8');
  const build = fs.readFileSync(new URL('../build.mjs', import.meta.url), 'utf8');

  // Keep manifest strictly safe: all_frames false and debugger optional
  assert.match(build, /all_frames:\s*false/);
  assert.match(build, /optional_permissions\s*=\s*\['debugger'\]/);

  // Expanded CDP handlers in background.js
  for (const h of [
    'cdp-dispatch-key', 'cdp-handle-dialog', 'cdp-get-diagnostics',
    'cdp-get-ax-tree', 'cdp-list-frames', 'cdp-set-file-path',
    'Page.javascriptDialogOpening', 'Accessibility.getFullAXTree', 'DOM.setFileInputFiles'
  ]) {
    assert.ok(bg.includes(h), `missing ${h} in background.js`);
  }
  assert.match(bg, /dialog-confirm-required/);
  assert.match(bg, /file-confirm-required/);

  // content.js handlers and fallback coords
  for (const marker of ['action.a === \'press_key\'', 'action.a === \'click_at\'', 'list-cross-origin-frames', 'coords: { x:']) {
    assert.ok(ct.includes(marker), `missing ${marker} in content.js`);
  }

  // panel.js wiring & safety gates
  for (const marker of [
    'ensureCdpAttached', 'cdp-mouse-click', 'cdp-insert-text', 'cdp-dispatch-key',
    'cdp-get-diagnostics', 'cdp-get-ax-tree', 'cdp-list-frames', 'list-cross-origin-frames',
    'diagnosticsText', 'axTreeText', 'প্রাইভেসি কারণে আটকানো হয়েছে'
  ]) {
    assert.ok(pn.includes(marker), `missing ${marker} in panel.js`);
  }
});
