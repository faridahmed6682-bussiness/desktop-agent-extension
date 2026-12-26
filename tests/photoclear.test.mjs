import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pc = require('../src/photoclear.js');

test('sites include Gemini Grok and free tools, https only', () => {
  const ids = pc.SITES.map(s => s.id);
  for (const id of ['gemini','grok','openpixels','pixelcut','bigjpg','waifu2x']) assert.ok(ids.includes(id), id);
  for (const s of pc.SITES) assert.match(s.url, /^https:\/\//);
});
test('planRun requires file, site and consent', () => {
  assert.equal(pc.planRun(['gemini'], true, false).ok, false);
  assert.equal(pc.planRun([], true, true).ok, false);
  assert.equal(pc.planRun(['gemini'], false, true).ok, false);
  const ok = pc.planRun(['gemini','grok','bogus'], true, true);
  assert.equal(ok.ok, true); assert.equal(ok.sites.length, 2);
  assert.match(ok.prompt, /exactly the same/);
});
test('localPlan caps size', () => {
  assert.deepEqual([pc.localPlan(4800,2400).outW, pc.localPlan(4800,2400).outH], [2400,1200]);
  assert.equal(pc.localPlan(0,10), null);
});
test('panel + build wire photoclear, consent present', () => {
  const html = readFileSync(new URL('../src/panel.html', import.meta.url), 'utf8');
  const build = readFileSync(new URL('../build.mjs', import.meta.url), 'utf8');
  assert.match(html, /id="pc-run"/); assert.match(html, /id="pc-consent"/);
  assert.match(html, /photoclear\.js/); assert.match(build, /'photoclear\.js'/);
});
test('audit fixes: no prechecked site, captcha blocks upload, EXIF strip', () => {
  const src = readFileSync(new URL('../src/photoclear.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /cb\.checked = true/);
  assert.match(src, /if \(done\.captcha\) return done/);
  assert.match(src, /EXIF\/GPS/);
  assert.match(src, /pcRunning/);
});
