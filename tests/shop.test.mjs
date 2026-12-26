import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Shop from '../src/shop.js';

test('field matching maps common application fields', () => {
  assert.equal(Shop.matchField({ label: "Father's Name" }), 'father');
  assert.equal(Shop.matchField({ label: 'মাতার নাম' }), 'mother');
  assert.equal(Shop.matchField({ name: 'nid_number' }), 'nid');
  assert.equal(Shop.matchField({ label: 'Mobile Number' }), 'phone');
  assert.equal(Shop.matchField({ autocomplete: 'email' }), 'email');
  assert.equal(Shop.matchField({ label: 'Date of Birth' }), 'dob');
  assert.equal(Shop.matchField({ label: 'Favourite colour' }), null);
});

test('human-stop fields are never matched', () => {
  for (const d of [
    { type: 'password', label: 'Password' },
    { label: 'OTP code' },
    { label: 'Enter CAPTCHA' },
    { label: 'bKash PIN' },
    { label: 'Card number' },
    { label: 'পাসওয়ার্ড' },
    { label: 'ওটিপি কোড' }
  ]) {
    assert.equal(Shop.isHumanStopField(d), true, JSON.stringify(d));
    assert.equal(Shop.matchField(d), null, JSON.stringify(d));
  }
});

test('profile sanitize drops unknown/secret keys, validate catches bad data', () => {
  const s = Shop.sanitizeProfile({ name: ' Rahim ', password: 'x', otp: '1234', nid: '1234567890' });
  assert.deepEqual(Object.keys(s).sort(), ['name', 'nid']);
  assert.equal(Shop.validateProfile({ name: 'Rahim', phone: '01712345678', nid: '1234567890' }).errors.length, 0);
  assert.ok(Shop.validateProfile({ phone: '123' }).errors.length >= 2);
  assert.equal(Shop.maskValue('nid', '1234567890'), '••••••7890');
});

test('page ranges parse, dedupe, clamp', () => {
  assert.deepEqual(Shop.parsePageRanges('1-3,5', 10), [0, 1, 2, 4]);
  assert.deepEqual(Shop.parsePageRanges('8-', 10), [7, 8, 9]);
  assert.deepEqual(Shop.parsePageRanges('3-1,2,99', 5), [0, 1, 2]);
  assert.deepEqual(Shop.parsePageRanges('abc', 5), []);
});

test('image plans: passport crop and fit', () => {
  const p = Shop.imagePlan(2000, 2000, 531, 650);
  assert.equal(p.outW, 531); assert.equal(p.outH, 650);
  assert.ok(p.cropW <= 2000 && p.cropH <= 2000 && p.sx >= 0 && p.sy >= 0);
  assert.deepEqual(Shop.fitPlan(2400, 1200, 1200, 1200), { outW: 1200, outH: 600 });
  assert.equal(Shop.PHOTO_PRESETS.passportBd.w, 531);
});

test('upload check size and type', () => {
  assert.equal(Shop.uploadCheck({ name: 'a.jpg', size: 50 * 1024, type: 'image/jpeg' }, { maxKB: 100, accept: '.jpg,.pdf' }).ok, true);
  const bad = Shop.uploadCheck({ name: 'a.exe', size: 500 * 1024, type: '' }, { maxKB: 100, accept: '.jpg' });
  assert.equal(bad.ok, false); assert.equal(bad.problems.length, 2);
});

test('extract fields from document text', () => {
  const f = Shop.extractFieldsFromText('Name: Rahim Mobile 01712345678 NID 1234567890123 DOB 2004-08-12 a@b.com');
  assert.equal(f.phone, '01712345678');
  assert.equal(f.nid, '1234567890123');
  assert.equal(f.email, 'a@b.com');
  assert.equal(f.dob, '2004-08-12');
});

test('panel exposes shop tools inside unified chat, big buttons, human-stop copy; build ships shop+pdf-lib', () => {
  const html = readFileSync(new URL('../src/panel.html', import.meta.url), 'utf8');
  assert.ok(!html.includes('data-mode-tab="shop"'));
  assert.match(html, /data-chat-tool="form"/);
  assert.match(html, /id="shop-section"/);
  assert.match(html, /shop-form-fill/);
  assert.match(html, /পাসওয়ার্ড\/OTP\/CAPTCHA\/পেমেন্ট/);
  const build = readFileSync(new URL('../build.mjs', import.meta.url), 'utf8');
  assert.match(build, /'shop\.js'/);
  assert.match(build, /'pdf-lib\.min\.js'/);
});

test('audit regressions: wrong-person and payment fields never filled', () => {
  assert.equal(Shop.matchField({ label: "Father's mobile number" }), null);
  assert.equal(Shop.matchField({ label: 'Email address' }), 'email');
  assert.equal(Shop.matchField({ label: 'Guardian name' }), null);
  assert.equal(Shop.matchField({ label: 'Username' }), null);
  assert.equal(Shop.matchField({ label: 'Mother tongue' }), null);
  assert.equal(Shop.matchField({ label: 'Enter code sent to your mobile' }), null);
  assert.equal(Shop.matchField({ label: 'Mobile banking number' }), null);
  assert.equal(Shop.matchField({ label: 'Name on card' }), null);
  assert.equal(Shop.matchField({ label: 'Rocket mobile number' }), null);
  assert.equal(Shop.matchField({ label: 'Passport number' }) === null, true); // unmatched, not secret-filled
  assert.equal(Shop.isHumanStopField({ label: 'Passport number' }), false);
  assert.equal(Shop.isHumanStopField({ autocomplete: 'one-time-code', label: 'মোবাইল কোড' }), true);
  assert.equal(Shop.isHumanStopField({ autocomplete: 'cc-number', label: 'নাম' }), true);
  assert.equal(Shop.validateProfile({ name: 'R', phone: '+8801712345678' }).errors.length, 0);
  assert.deepEqual(Shop.parsePageRanges('১-৩,৫', 10), [0,1,2,4]);
  const f = Shop.extractFieldsFromText('+8801712345678');
  assert.equal(f.nid, undefined);
  const src = readFileSync(new URL('../src/shop.js', import.meta.url), 'utf8');
  assert.match(src, /data-ba-shop-filled/);
  assert.doesNotMatch(src, /__baShopAliases/);
  const panel = readFileSync(new URL('../src/panel.js', import.meta.url), 'utf8');
  assert.match(panel, /function openChatTool\(/);
  assert.match(panel, /data-shop-tool/);
  const content = readFileSync(new URL('../src/content.js', import.meta.url), 'utf8');
  assert.match(content, /data-ba-shop-filled/);
});

test('re-audit regressions 2', () => {
  assert.equal(Shop.matchField({ label: 'Guardian name', autocomplete: 'name' }), null);
  assert.equal(Shop.matchField({ label: 'Bank name' }), null);
  assert.equal(Shop.matchField({ label: 'IP address' }), null);
  assert.equal(Shop.matchField({ label: 'Cardholder name' }), null);
  assert.equal(Shop.matchField({ label: 'কার্ড নাম্বার' }), null);
  assert.equal(Shop.matchField({ label: 'পাসপোর্ট নাম্বার' }), null);
  assert.equal(Shop.matchField({ label: 'Husband name' }), null);
});
