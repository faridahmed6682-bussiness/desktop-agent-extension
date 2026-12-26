import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Shop = require('../src/shop.js');
globalThis.BrowserAgentShop = Shop;
const plus = require('../src/shop-plus.js');
globalThis.BrowserAgentShopPlus = plus;
const pc = require('../src/photoclear.js');

test('P2 choice matching: Male/M/পুরুষ, never Male=Female', () => {
  assert.equal(Shop.choiceMatches('Male', 'M', 'M'), true);
  assert.equal(Shop.choiceMatches('Male', '1', 'পুরুষ'), true);
  assert.equal(Shop.choiceMatches('পুরুষ', 'male', 'Male (পুরুষ)'), true);
  assert.equal(Shop.choiceMatches('M', '', 'Male'), true);
  assert.equal(Shop.choiceMatches('Male', 'F', 'Female'), false);
  assert.equal(Shop.choiceMatches('Female', 'M', 'Male'), false);
  assert.equal(Shop.choiceMatches('মহিলা', 'female', 'Female'), true);
  assert.equal(Shop.choiceMatches('Islam', '1', 'Muslim'), true);
  assert.equal(Shop.choiceMatches('মুসলিম', 'islam', 'Islam'), true);
  assert.equal(Shop.choiceMatches('Islam', '2', 'Hindu'), false);
  assert.equal(Shop.choiceMatches('General', 'none', 'Not Applicable'), true);
  assert.equal(Shop.choiceMatches('Freedom Fighter', 'ff', 'মুক্তিযোদ্ধা কোটা'), true);
  assert.equal(Shop.choiceMatches('Dhaka', '', 'Dhaka District'), true);
  assert.equal(Shop.choiceMatches('Rangpur', '', 'Rang'), false);
  assert.equal(Shop.canonicalChoice('non muslim'), null);
});

test('P2 select/radio plan: fill placeholder, never overwrite manual', () => {
  const opts = [
    { value: '', text: 'Select Gender', selected: true },
    { value: 'M', text: 'পুরুষ' },
    { value: 'F', text: 'Female' }
  ];
  assert.deepEqual(Shop.planSelect(opts, 'Male'), { action: 'fill', index: 1, count: 1 });
  const manual = opts.map((o, i) => ({ ...o, selected: i === 2 }));
  assert.equal(Shop.planSelect(manual, 'Male').action, 'skip-existing');
  const siteDefault = [{ value: 'M', text: 'Male', selected: true }, { value: 'F', text: 'Female' }];
  assert.equal(Shop.planSelect(siteDefault, 'Female').action, 'skip-existing');
  assert.equal(Shop.planSelect(opts, 'Other').action, 'no-match');

  const radios = [
    { value: 'general', label: 'General' },
    { value: 'ff', label: 'Freedom Fighter' }
  ];
  assert.deepEqual(Shop.planChoiceGroup(radios, 'মুক্তিযোদ্ধা'),
    { action: 'fill', index: 1, indices: [1], count: 1 });
  const checked = radios.map((o, i) => ({ ...o, checked: i === 0 }));
  assert.equal(Shop.planChoiceGroup(checked, 'Freedom Fighter').action, 'skip-existing');
  assert.equal(Shop.planChoiceGroup(radios, 'Tribal').action, 'no-match');
});

test('P2 gov/Teletalk module wired into fill aliases + profile', () => {
  const aliases = Shop.mergeGovAliases({ name: ['name'] }, plus.GOV_FIELDS);
  assert.ok(aliases.sscRoll.includes('ssc roll'));
  assert.ok(aliases.quota.includes('quota'));
  assert.ok(aliases.permanentAddress.includes('permanent address'));
  assert.equal(Shop.matchField({ label: 'SSC Roll' }), 'sscRoll');
  assert.equal(Shop.matchField({ label: 'Permanent Address' }), 'permanentAddress');
  assert.equal(Shop.matchField({ label: 'Quota' }), 'quota');
  const s = Shop.sanitizeProfile({ name: 'R', quota: 'General', sscRoll: '123', password: 'x' });
  assert.equal(s.quota, 'General'); assert.equal(s.sscRoll, '123');
  assert.equal(s.password, undefined);
  /* Generic address is never guessed into present/permanent. */
  const filled = Shop.profileForFill({ address: 'Gaibandha', permanentAddress: 'Palashbari' });
  assert.equal(filled.permanentAddress, 'Palashbari');
  assert.equal(filled.presentAddress, undefined);
  const src = readFileSync(new URL('../src/shop.js', import.meta.url), 'utf8');
  assert.match(src, /mergeGovAliases\(baseAliases, plus && plus\.GOV_FIELDS\)/);
  assert.match(src, /ensureGovInputs/);
  assert.match(src, /shop-f-' \+ k/);
});

test('P2 iframe/shadow/table labels + radio/checkbox in page filler', () => {
  const src = readFileSync(new URL('../src/shop.js', import.meta.url), 'utf8');
  assert.match(src, /aria-labelledby/);
  assert.match(src, /shadowRoot/);
  assert.match(src, /previousElementSibling/); /* adjacent table cell */
  assert.match(src, /closest\('td, th'\)/);
  assert.match(src, /allFrames: true/);
  assert.match(src, /type !== 'radio' && type !== 'checkbox'/);
  assert.match(src, /target\.checked = true/);
  assert.equal(Shop.hostAllowed('apply.example.com.bd', 'example.com.bd'), true);
  assert.equal(Shop.hostAllowed('example.com.bd', 'www.example.com.bd'), true);
  assert.equal(Shop.hostAllowed('ads.evil.com', 'example.com.bd'), false);
  assert.equal(Shop.hostAllowed('', 'example.com.bd'), false);
});

test('P2 payment word scoped, not whole-form block', () => {
  assert.equal(Shop.isHumanStopField({ label: 'Name for payment receipt' }), false);
  assert.equal(Shop.matchField({ label: 'Name for payment receipt' }), 'name');
  assert.equal(Shop.isHumanStopField({ label: 'Mobile number for payment confirmation' }), false);
  assert.equal(Shop.isHumanStopField({ label: 'Payment mobile number' }), true);
  assert.equal(Shop.isHumanStopField({ label: 'Payment amount' }), true);
  assert.equal(Shop.isHumanStopField({ label: 'Payment method' }), true);
  assert.equal(Shop.isHumanStopField({ label: 'Name' }, 'Payment details'), true);
  assert.equal(Shop.isHumanStopField({ label: 'bKash PIN' }), true);
  const src = readFileSync(new URL('../src/shop.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /formEl\.textContent/); /* no whole-form text block */
});

test('P2 photo sheet size per type + stale signature', () => {
  const passport = Shop.sheetPlan(531, 650);
  assert.deepEqual([passport.cols, passport.rows, passport.count, passport.cellW, passport.cellH], [2, 2, 4, 531, 650]);
  const visa = Shop.sheetPlan(413, 531);
  assert.deepEqual([visa.cols, visa.rows, visa.count], [2, 3, 6]);
  assert.equal(Shop.sheetPlan(295, 295).count, 12);
  assert.equal(Shop.sheetPlan(300, 300).count, 12);
  const sig = Shop.sheetPlan(300, 80);
  assert.deepEqual([sig.cellW, sig.cellH], [300, 80]); /* not stretched to passport */
  assert.ok(Shop.sheetPlan(2400, 1200).cellW <= 1128);
  assert.equal(Shop.sheetPlan(0, 10), null);
  const f = { name: 'a.jpg', size: 10, lastModified: 1 };
  assert.notEqual(Shop.photoSignature(f, 'visa', 100), Shop.photoSignature(f, 'stamp', 100));
  assert.notEqual(Shop.photoSignature(f, 'visa', 100), Shop.photoSignature({ ...f, size: 11 }, 'visa', 100));
  const src = readFileSync(new URL('../src/shop.js', import.meta.url), 'utf8');
  assert.match(src, /sheetPlan\(img\.naturalWidth, img\.naturalHeight\)/);
  assert.match(src, /invalidatePhoto/);
  assert.match(src, /lastPhotoSig === currentPhotoSig\(\)/);
  const html = readFileSync(new URL('../src/panel.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /4×6 শিট \(৪টি\)/);
});

test('P2 AI photo upload target selection + retry wait + stale local', () => {
  const inputs = [
    { accept: 'image/*', label: 'Profile avatar', visible: true },
    { accept: 'image/*', label: 'Upload photo', visible: false },
    { accept: '.pdf', label: 'Upload document' }
  ];
  assert.equal(pc.pickUploadTarget(inputs), 1);
  assert.equal(pc.pickUploadTarget([inputs[0]]), -1); /* avatar only: human uploads */
  const boxes = [
    { placeholder: 'Search chats', contentEditable: true, visible: true },
    { placeholder: 'Message Gemini', contentEditable: true, visible: true }
  ];
  assert.equal(pc.pickPromptBox(boxes), 1);
  assert.equal(pc.pickPromptBox([boxes[0]]), -1);
  assert.equal(pc.shouldRetry({ file: true, prompt: false }, 1), true);
  assert.equal(pc.shouldRetry({ file: true, prompt: true }, 1), false);
  assert.equal(pc.shouldRetry({ file: false, prompt: false, captcha: true }, 1), false);
  assert.equal(pc.shouldRetry({ file: false, prompt: false }, pc.RETRY_DELAYS_MS.length), false);
  assert.ok(pc.RETRY_DELAYS_MS.length >= 4);
  const src = readFileSync(new URL('../src/photoclear.js', import.meta.url), 'utf8');
  assert.match(src, /baPcUploaded/); /* idempotent across retries */
  assert.match(src, /shouldRetry\(d, attempt\)/);
  assert.match(src, /lastLocalSig === fileSignature/);
  assert.doesNotMatch(src, /setTimeout\(res, 6000\)/);
});
