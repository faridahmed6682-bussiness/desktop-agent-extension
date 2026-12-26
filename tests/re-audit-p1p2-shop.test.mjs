import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Shop = require('../src/shop.js');
globalThis.BrowserAgentShop = Shop;
const plus = require('../src/shop-plus.js');
globalThis.BrowserAgentShopPlus = plus;
const scan = require('../src/scan.js');
const pc = require('../src/photoclear.js');
const Logic = require('../src/logic.js');
const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('নাম (English) -> name, never nameBn (match + scan + page fill)', () => {
  for (const label of ['নাম (English)', 'Name (English)', 'English Name',
    'Name in English', 'ইংরেজি নাম', 'নাম ইংরেজিতে']) {
    assert.equal(Shop.matchField({ label, autocomplete: 'name' }), 'name', label);
    assert.equal(Shop.explicitFieldKey(label), 'name', label);
  }
  for (const label of ['নাম (বাংলা)', 'Name (Bangla)', 'বাংলা নাম', 'নাম']) {
    assert.equal(Shop.matchField({ label, autocomplete: 'name' }), 'nameBn', label);
  }
  assert.equal(Shop.matchField({ name: 'name_en' }), 'name');
  assert.equal(Shop.matchField({ name: 'name_bn' }), 'nameBn');
  assert.deepEqual(scan.extractScanFields('নাম (English): Md Rahim Uddin'),
    { name: 'Md Rahim Uddin' });
  /* Bangla value under an English label is dropped, not rerouted. */
  assert.deepEqual(scan.extractScanFields('নাম (English): মোঃ রহিম'), {});
  const both = scan.extractScanFields('নাম: মোঃ রহিম\nনাম (English): Md Rahim');
  assert.equal(both.nameBn, 'মোঃ রহিম');
  assert.equal(both.name, 'Md Rahim');
  const fill = read('src/shop.js').slice(read('src/shop.js').indexOf('function fillInPage'));
  assert.match(fill, /নাম \\\(english\\\)/);
  assert.match(fill, /function explicitKey\(text\)/);
});

test('placeholder descriptor separation: primary decides, hint is fallback', () => {
  /* Placeholder must not override or block the labelled field. */
  assert.equal(Shop.matchField({ label: 'Name', placeholder: "Father's name" }), 'name');
  assert.equal(Shop.matchField({ label: 'Applicant Name', placeholder: 'Guardian name' }), 'name');
  assert.equal(Shop.matchField({ label: 'Mobile Number', placeholder: 'Guardian mobile' }), 'phone');
  assert.equal(Shop.matchField({ label: "Father's Name", placeholder: 'Your name' }), 'father');
  assert.equal(Shop.matchField({ label: 'Permanent Address', placeholder: 'Present address' }),
    'permanentAddress');
  /* Script qualifier split across label/placeholder. */
  assert.equal(Shop.matchField({ label: 'নাম', placeholder: 'English-এ লিখুন' }), 'name');
  assert.equal(Shop.matchField({ label: 'Name', placeholder: 'বাংলায় লিখুন' }), 'nameBn');
  assert.equal(Shop.matchField({ label: 'নাম (English)', placeholder: 'বাংলায় লিখুন' }), 'name');
  assert.equal(Shop.matchField({ label: 'নাম (বাংলা)', placeholder: 'English' }), 'nameBn');
  /* Placeholder-only fields still match, judged on their own. */
  assert.equal(Shop.matchField({ placeholder: "Father's name" }), 'father');
  assert.equal(Shop.matchField({ placeholder: 'Enter your mobile number' }), 'phone');
  assert.equal(Shop.matchField({ placeholder: 'Guardian name' }), null);
  assert.equal(Shop.matchField({ label: 'Guardian name', placeholder: 'Name' }), null);
  /* No invented cross-segment phrases. */
  assert.equal(Shop.matchField({ label: 'Permanent', placeholder: 'Address' }), null);
  assert.equal(plus.matchGovField({ label: 'SSC', placeholder: 'Roll' }), null);
  assert.equal(plus.matchGovField({ label: 'Quota', placeholder: 'SSC Roll' }), 'quota');
  assert.equal(plus.matchGovField({ placeholder: 'SSC Roll' }), 'sscRoll');
  /* Stop words: strong in placeholder blocks; scoped payment does not
   * block a primary-identified field, but payment-detail does. */
  assert.equal(Shop.isHumanStopField({ label: 'Code', placeholder: 'Enter OTP' }), true);
  assert.equal(Shop.matchField({ label: 'Mobile Number', placeholder: 'payment confirmation-এর জন্য' }),
    'phone');
  assert.equal(Shop.isHumanStopField({ label: 'Mobile Number', placeholder: 'Payment amount' }), true);
  assert.equal(Shop.isHumanStopField({ placeholder: 'Payment mobile number' }), true);
  const src = read('src/shop.js');
  assert.doesNotMatch(src, /\[d\.label, d\.name, d\.id, d\.placeholder\]/);
  assert.doesNotMatch(src, /\[labelText\(el\), el\.name, el\.id, el\.placeholder\]/);
});

test('iframe host: exact/www/subdomain only, port must match, no parent', () => {
  const ok = [
    ['example.com.bd', 'example.com.bd'],
    ['apply.example.com.bd', 'example.com.bd'],
    ['example.com.bd', 'www.example.com.bd'],
    ['www.example.com.bd', 'example.com.bd'],
    ['apply.example.com.bd', 'www.example.com.bd'], /* gov iframe */
    ['apply.teletalk.com.bd', 'www.teletalk.com.bd'],
    ['EXAMPLE.com.bd.', 'example.com.bd'],
    ['apply.example.com:8443', 'www.example.com:8443'],
    ['127.0.0.1:8080', '127.0.0.1:8080'],
  ];
  for (const [f, e] of ok) assert.equal(Shop.hostAllowed(f, e), true, f + ' vs ' + e);
  const blocked = [
    ['gov.bd', 'apply.gov.bd'],          /* parent */
    ['com.bd', 'apply.example.com.bd'],  /* public suffix */
    ['bd', 'example.com.bd'],
    ['com', 'example.com'],
    ['example.com', 'apply.example.com'], /* parent, not www twin */
    ['apply.gov.bd', 'gov.bd'],           /* subdomain of public suffix */
    ['ads.evil.com', 'example.com.bd'],
    ['example.com.evil.com', 'example.com'],
    ['apply.example.com:8443', 'example.com'],   /* port differs */
    ['example.com:8443', 'example.com'],
    ['example.com', 'example.com:443'],
    ['x.127.0.0.1', '127.0.0.1'],
    ['', 'example.com'],
    ['example.com', ''],                  /* fail closed */
    ['example.com:bad', 'example.com'],
  ];
  for (const [f, e] of blocked) assert.equal(Shop.hostAllowed(f, e), false, f + ' vs ' + e);
  const fill = read('src/shop.js').slice(read('src/shop.js').indexOf('function fillInPage'));
  assert.doesNotMatch(fill, /e\.endsWith\('\.' \+ f\)/);
  assert.match(fill, /f\.port !== e\.port/);
});

test('PIN wipe/reset + lock covers gov inputs and scan-apply', () => {
  const html = read('src/panel.html');
  assert.ok(html.includes('id="shop-pin-wipe"'));
  const shop = read('src/shop.js');
  const render = shop.slice(shop.indexOf('function renderLockState'),
    shop.indexOf('function armAutoLock'));
  assert.match(render, /GOV_PROFILE_KEYS\.forEach/);
  assert.match(render, /'scan-apply'/);
  assert.match(render, /'shop-ocr-run'/);
  assert.match(render, /__baShopProfilesLocked = locked/);
  assert.match(render, /wipeBtn\.hidden = !\(locked \|\| profileKey\)/);
  assert.match(render, /PIN বদলান/); /* change/reset while unlocked */
  const wipe = shop.slice(shop.indexOf("$('shop-pin-wipe')"));
  assert.match(wipe, /storageRemove\(\['baShopProfilesEnc', 'baShopProfiles'\]\)/);
  assert.match(wipe, /profilesLocked = false/);
  assert.match(wipe, /profileKey = null/);
  /* Failed PIN change keeps the old key (no plaintext fallback). */
  assert.match(shop, /profileKey = oldKey; profileSalt = oldSalt;/);
  const scanSrc = read('src/scan.js');
  assert.match(scanSrc, /if \(scanLocked \|\| globalThis\.__baShopProfilesLocked\)/);
  assert.match(scanSrc, /applyBtn\.disabled = scanLocked/);
  assert.match(scanSrc, /if \(!el \|\| el\.disabled\)/);
});

test('photoclear: avatar-only page is rejected, never uploaded to', () => {
  for (const label of ['Upload avatar photo', 'Upload profile picture',
    'Change banner image', 'Upload logo', 'Profile photo upload']) {
    assert.equal(pc.scoreUploadTarget({ accept: 'image/*', label, visible: true }),
      -100, label);
    assert.equal(pc.pickUploadTarget([{ accept: 'image/*', label, visible: true }]),
      -1, label);
  }
  assert.equal(pc.pickUploadTarget([
    { accept: 'image/*', label: 'Upload avatar photo', visible: true },
    { accept: 'image/*', label: 'Upload photo', visible: true },
  ]), 1);
  const src = read('src/photoclear.js');
  assert.doesNotMatch(src, /avatar\|profile\|banner\|cover\|logo\|background\|favicon\/\.test\(text\)\) score -= 60/);
  assert.equal((src.match(/avatar\|profile\|banner\|cover\|logo\|background\|favicon\/\.test\(text\)\) return -100/g) || []).length, 2);
});

test('preview screenshot blocked: customer/tainted/pause, stale cleared', () => {
  const key = Logic.shopTaintKey('https://example.gov.bd/apply');
  const taint = { [key]: Date.now() };
  assert.deepEqual(Logic.previewScreenshotAllowed({
    tabActive: true, tabId: 7, customerDataTabId: 7, url: 'https://x.com/' }),
    { allowed: false, reason: 'customer-data' });
  assert.deepEqual(Logic.previewScreenshotAllowed({
    tabActive: true, tabId: 7, url: 'https://example.gov.bd/apply?x=1',
    taintMap: taint }),
    { allowed: false, reason: 'shop-tainted' });
  assert.equal(Logic.previewScreenshotAllowed({
    tabActive: true, tabId: 7, pauseCardOpen: true }).allowed, false);
  assert.equal(Logic.previewScreenshotAllowed({
    tabActive: false, tabId: 7 }).allowed, false);
  assert.equal(Logic.previewScreenshotAllowed({
    tabActive: true, tabId: 7, customerDataTabId: 8,
    url: 'https://example.com/', taintMap: taint }).allowed, true);
  const panel = read('src/panel.js');
  const fn = panel.slice(panel.indexOf('async function refreshPreview'),
    panel.indexOf('function timelineTick'));
  assert.match(fn, /previewScreenshotAllowed\(gateOpts\(taintMap\)\)/);
  assert.match(fn, /Re-check after capture/);
  assert.match(fn, /clearPreviewImage\(\)/);
  assert.match(panel, /if \(customerDataPage\) \{\s+clearPreviewImage\(\);/);
  assert.match(panel, /state\.customerDataTabId != null && tab\.id === state\.customerDataTabId\) return '';/);
});

test('blood B- and gender Other synonyms', () => {
  for (const v of ['B-', 'B -', 'B (-)', 'B -ve', 'B Negative', 'B neg',
    'বি নেগেটিভ', 'বি-']) {
    assert.equal(Shop.canonicalChoice(v), 'b-', v);
  }
  assert.equal(Shop.canonicalChoice('B'), null); /* bare group never guessed */
  assert.equal(Shop.canonicalChoice('AB-'), 'ab-');
  assert.equal(Shop.choiceMatches('B-', '1', 'B Negative'), true);
  assert.equal(Shop.choiceMatches('B Negative', 'b-', 'B-'), true);
  assert.equal(Shop.choiceMatches('B-', '2', 'B+'), false);
  assert.equal(Shop.choiceMatches('B+', '3', 'B-'), false);
  assert.deepEqual(Shop.planSelect([
    { value: '', text: 'Select blood group', selected: true },
    { value: '1', text: 'B+' },
    { value: '2', text: 'B-' },
  ], 'B Negative'), { action: 'fill', index: 2, count: 1 });
  for (const v of ['Other', 'Others', 'Other Gender', 'Others Gender',
    'Third Gender', 'অন্যান্য', 'তৃতীয় লিঙ্গ', 'হিজড়া', 'Hijra']) {
    assert.equal(Shop.canonicalChoice(v), 'other', v);
  }
  assert.equal(Shop.choiceMatches('Other', '3', 'হিজড়া'), true);
  assert.equal(Shop.choiceMatches('হিজড়া', 'other', 'Other'), true);
  assert.equal(Shop.choiceMatches('Other', '1', 'Male'), false);
  assert.equal(Shop.choiceMatches('Male', '3', 'Other'), false);
  /* Page filler mirrors the blood-minus normalisation. */
  const fill = read('src/shop.js').slice(read('src/shop.js').indexOf('function fillInPage'));
  assert.match(fill, /ab\|a\|b\|o/);
});
