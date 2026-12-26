import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
globalThis.BrowserAgentShop = require('../src/shop.js');
const plus = require('../src/shop-plus.js');

test('gov patterns: teletalk fields, human-stop never', () => {
  assert.equal(plus.matchGovField({ label: 'SSC Roll' }), 'sscRoll');
  assert.equal(plus.matchGovField({ label: 'HSC Passing Year' }), 'hscYear');
  assert.equal(plus.matchGovField({ label: 'Permanent Address' }), 'permanentAddress');
  assert.equal(plus.matchGovField({ label: 'জন্ম নিবন্ধন নম্বর' }), 'birthReg');
  assert.equal(plus.matchGovField({ label: 'Password' }), null);
  assert.equal(plus.matchGovField({ label: 'Quota' }), 'quota');
});
test('approval gate', () => {
  assert.equal(plus.approvalPlan('submit', {}).humanOnly, true);
  assert.match(plus.approvalPlan('fill', { host: 'teletalk.com.bd', customer: 'রহিম' }).message, /teletalk/);
  assert.equal(plus.approvalPlan('nope', {}).ok, false);
});
test('qr one-time expiry 2min', () => {
  assert.equal(plus.qrState(0, 60_000, false).state, 'waiting');
  assert.equal(plus.qrState(0, 121_000, false).state, 'expired');
  assert.equal(plus.qrState(0, 1_000, true).state, 'used');
});
test('ocr plan offline', () => {
  assert.equal(plus.ocrPlan({ tesseract: true }).langs, 'ben+eng');
  assert.equal(plus.ocrPlan({ textDetector: true }).engine, 'textdetector');
  assert.equal(plus.ocrPlan({}).engine, 'paste');
  assert.ok(plus.ocrPlan({ tesseract: true }).offline);
});
test('paper corners + warp', () => {
  const w = 100, h = 100, gray = new Uint8Array(w * h).fill(40);
  for (let y = 20; y < 80; y++) for (let x = 15; x < 85; x++) gray[y * w + x] = 230;
  const c = plus.findPaperCorners(gray, w, h);
  assert.ok(c); assert.ok(Math.abs(c[0].x - 15) <= 1 && Math.abs(c[0].y - 20) <= 1);
  assert.equal(plus.findPaperCorners(new Uint8Array(w * h).fill(40), w, h), null);
  const src = new Uint8ClampedArray(w * h * 4).fill(200);
  const out = plus.warpQuad(src, w, h, c, 50, 70);
  assert.equal(out.length, 50 * 70 * 4); assert.equal(out[0], 200);
});
test('slider clamp + panel wiring', () => {
  assert.equal(plus.sliderClip(150), 100); assert.equal(plus.sliderClip(-5), 0);
  const html = readFileSync(new URL('../src/panel.html', import.meta.url), 'utf8');
  for (const id of ['paper-file', 'paper-straighten', 'pc-slider', 'shop-plus.js']) assert.ok(html.includes(id), id);
  const scan = readFileSync(new URL('../src/scan.js', import.meta.url), 'utf8');
  assert.match(scan, /QR_TTL_MS/); assert.match(scan, /ben\+eng/);
});
