import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Logic = require('../src/logic.js');
const Shop = require('../src/shop.js');
globalThis.BrowserAgentShop = Shop;
const Scan = require('../src/scan.js');
const read = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8');
const shopSrc = read('shop.js');
const scanSrc = read('scan.js');
const pcSrc = read('photoclear.js');
const plusSrc = read('shop-plus.js');
const panelSrc = read('panel.js');

/* P1: separator-less PII detection + redaction */
test('separator-less labelled PII: detected and redacted', () => {
  const leaks = [
    ['Name Rahim Uddin', 'Rahim'],
    ['Applicant Name Rahim Uddin', 'Rahim'],
    ['name rahim uddin', 'rahim'],
    ['নাম রহিম উদ্দিন', 'রহিম'],
    ['পিতার নাম করিম উদ্দিন', 'করিম'],
    ['Father Rahim Uddin', 'Rahim'],
    ['NID 1234567890', '1234567890'],
    ['Mobile 01712345678', '01712345678'],
    ['Email rahim@example.com', 'rahim@example.com'],
    ['Customer Rahim Uddin', 'Rahim'],
    ['কাস্টমার রহিম উদ্দিন', 'রহিম']
  ];
  for (const [text, secret] of leaks) {
    assert.equal(Logic.textHasCustomerData(text), true, text);
    assert.ok(!Logic.redactCustomerText(text).includes(secret),
      text + ' -> ' + Logic.redactCustomerText(text));
    assert.ok(!Logic.redactPersonalGoalText(text).includes(secret),
      'goal: ' + text);
  }
  /* snapshot path: separator-less excerpt blocks the page */
  assert.equal(Logic.snapshotHasCustomerData({
    url: 'https://x.gov.bd/confirm', title: 'Confirmation',
    excerpt: 'Applicant Name Rahim Uddin', elements: []
  }), true);
});

test('separator-less PII: ordinary phrases still pass', () => {
  for (const text of [
    'name is required', 'name field', 'full name required',
    'Product Name Guard', 'Product Name: Guard', 'mobile number',
    'mother tongue', 'email address', 'address book',
    'name of the file', 'customer service research',
    'applicant tracking system', 'client meeting tomorrow',
    'নাম লিখুন', 'নাম দিন', 'কাস্টমার সেবা',
    'research best browser alternatives'
  ]) {
    assert.equal(Logic.textHasCustomerData(text), false, text);
    assert.equal(Logic.redactPersonalGoalText(text), text, text);
  }
});

test('lowercase customer + long names fully redacted in goals', () => {
  assert.equal(
    Logic.redactPersonalGoalText('customer rahim uddin research browser'),
    'customer [গোপন] research browser');
  const long = Logic.redactPersonalGoalText(
    'customer Md Abdul Karim Rahman Chowdhury Sarker research');
  assert.ok(!/Karim|Rahman|Chowdhury|Sarker/.test(long), long);
  assert.ok(long.includes('research'), long);
  const labelled = Logic.redactCustomerText(
    'Name: Md Abdul Karim Rahman Chowdhury Sarker');
  assert.ok(!/Karim|Chowdhury|Sarker/.test(labelled), labelled);
  const bangla = Logic.redactPersonalGoalText(
    'কাস্টমার মোঃ আব্দুল করিম রহমান চৌধুরী সরকার রিসার্চ');
  assert.ok(!bangla.includes('করিম') && !bangla.includes('সরকার'), bangla);
  assert.ok(bangla.includes('রিসার্চ'), bangla);
});

test('Date of Birth in words: detected, whole date redacted', () => {
  for (const text of [
    'Date of Birth 1 January 2000',
    'Date of Birth: 1 January 2000',
    'Date of Birth: January 1, 2000',
    'DOB 1 Jan 2000',
    'জন্ম তারিখ ১২ আগস্ট ২০০৪',
    'জন্ম তারিখ: ১২ আগস্ট ২০০৪'
  ]) {
    assert.equal(Logic.textHasCustomerData(text), true, text);
    const out = Logic.redactCustomerText(text);
    assert.ok(!/January|Jan|আগস্ট|2000|২০০৪/.test(out), text + ' -> ' + out);
  }
  assert.equal(Logic.textHasCustomerData('Date of Birth certificate'), false);
  assert.equal(Logic.textHasCustomerData('Date of Birth is required'), false);
});

/* P1: allowed_domains shop iframe exact + storage fail-closed */
test('allowed_domains: shop iframe must match list itself', () => {
  assert.match(shopSrc, /cfg\.allowedDomains = allowed;/);
  assert.match(shopSrc, /function frameDomainAllowed\(allowedDomains\)/);
  assert.match(shopSrc, /if \(!frameDomainAllowed\(cfg\.allowedDomains\)\)/);
  assert.match(shopSrc, /domainNotAllowed: true/);
  /* exact entry does not cover subdomain/www twin; wildcard does */
  assert.equal(Shop.domainAllowed('https://apply.example.com/', ['example.com']), false);
  assert.equal(Shop.domainAllowed('https://www.example.com/', ['example.com']), false);
  assert.equal(Shop.domainAllowed('https://apply.example.com/', ['*.example.com']), true);
  assert.equal(Shop.domainAllowed('https://apply.example.com/', ['example.com', 'apply.example.com']), true);
});

test('allowed_domains storage failure fails closed everywhere', () => {
  for (const src of [shopSrc, scanSrc]) {
    assert.match(src, /function allowedDomainsStrict\(\)/);
    assert.match(src, /allowed-domains-unreadable/);
    assert.match(src, /allowed-domains-corrupt/);
    assert.match(src, /allowedDomainsStrict\(\)\.then\(/);
    assert.doesNotMatch(src, /storageGet\(\['allowedDomains'\]\)/);
  }
  assert.match(shopSrc, /allowed_domains তালিকা পড়া যায়নি — নিরাপত্তার জন্য কাস্টমারের তথ্য বসানো হয়নি/);
  assert.match(scanSrc, /allowed_domains তালিকা পড়া যায়নি — নিরাপত্তার জন্য scan শুরু হয়নি/);
  /* photoclear: reject, never resolve [] on error */
  assert.match(pcSrc, /allowed-domains-unreadable/);
  assert.doesNotMatch(pcSrc, /function \(\) \{ res\(\[\]\); \}/);
  assert.match(pcSrc, /allowed_domains তালিকা পড়া যায়নি — নিরাপত্তার জন্য ছবি পাঠানো হয়নি/);
  /* panel: sentinel until read / on error / corrupt */
  assert.match(panelSrc, /allowedDomains: \['__allowed_domains_unreadable__'\]/);
  assert.match(panelSrc, /state\.allowedDomains = \['__allowed_domains_unreadable__'\];/);
  assert.equal(Logic.domainAllowed('https://example.com/',
    ['__allowed_domains_unreadable__']), false);
});

/* P2: two-customer non-identity merge */
test('customerConflict: non-identity leftovers cannot merge silently', () => {
  /* A leftovers (father/DOB/address), B identity: unverified */
  assert.deepEqual(Shop.customerConflict(
    { father: 'Karim', dob: '2000-01-01', address: 'Palashbari' },
    { name: 'Rahim', nid: '1234567890' }), ['unverified']);
  assert.deepEqual(Shop.customerConflict(
    { name: 'Rahim' }, { nid: '1234567890' }), ['unverified']);
  /* non-identity mismatch with matching identity still conflicts */
  assert.deepEqual(Shop.customerConflict(
    { name: 'Rahim', father: 'Karim' },
    { name: 'Rahim', father: 'Selim' }), ['father']);
  assert.deepEqual(Shop.customerConflict(
    { name: 'Rahim', dob: '2000-01-01' },
    { name: 'Rahim', dob: '2001-02-02' }), ['dob']);
  /* matching identity + supplement merges clean */
  assert.deepEqual(Shop.customerConflict(
    { name: 'Rahim', father: 'Karim' },
    { name: 'Rahim', nid: '1234567890' }), []);
  /* format-normalised equals are not conflicts */
  assert.deepEqual(Shop.customerConflict(
    { name: 'Rahim', dob: '2000-01-01', gender: 'Male' },
    { name: 'Rahim', dob: '01/01/2000', gender: 'পুরুষ' }), []);
  assert.deepEqual(Shop.customerConflict({}, { nid: '1' }), []);
  assert.deepEqual(Shop.customerConflict({ nid: '1' }, {}), []);
  /* scan mirror agrees; UI reads whole form + asks same-customer */
  assert.deepEqual(Scan.customerConflict(
    { father: 'Karim' }, { name: 'Rahim' }), ['unverified']);
  assert.match(scanSrc, /querySelectorAll\('\[id\^="shop-f-"\]'\)\.forEach/);
  assert.match(scanSrc, /conflict\[0\] === 'unverified'/);
  assert.match(shopSrc, /conflict\[0\] === 'unverified'/);
  assert.match(scanSrc, /একই কাস্টমার হলে OK চাপুন/);
});

/* PIN lock: paper/PDF/photo/photoclear async */
test('PIN lock covers paper/PDF/photo/photoclear async completions', () => {
  /* controls disabled while locked */
  for (const id of ['shop-photo-make', 'shop-pdf-merge', 'shop-pdf-split',
    'paper-straighten', 'pc-file', 'pc-local', 'pc-run', 'shop-ocr-file']) {
    assert.ok(shopSrc.includes("'" + id + "'"), id);
  }
  /* shop photo/PDF/print recheck after async gaps */
  assert.match(shopSrc, /Auto-lock during processing: never download while locked/);
  assert.match(shopSrc, /Lock হয়ে গেছে — PDF নামানো হয়নি/);
  assert.match(shopSrc, /Lock হয়ে গেছে — শিট নামানো হয়নি/);
  assert.match(shopSrc, /Lock হয়ে গেছে — ছবি নামানো হয়নি/);
  /* save/delete/set-PIN completions do not repopulate while locked */
  assert.match(shopSrc, /never\s*\n?\s*\* repopulate the in-memory list/);
  assert.match(shopSrc, /if \(!profilesLocked\) \{ profileKey = r\.key;/);
  /* paper: lock listener + completion stays hidden */
  assert.match(plusSrc, /ba-shop-lock-change/);
  assert.match(plusSrc, /applyPaperLock\(\);/);
  assert.match(plusSrc, /prev\.hidden = lockedNow/);
  assert.match(plusSrc, /dl\.hidden = lockedNow/);
  /* photoclear: initial lock, mid-run abort before tab/inject */
  assert.match(pcSrc, /applyPcLock\(\); \/\* initial state/);
  assert.match(pcSrc, /lock থাকায় tab খোলা হয়নি/);
  assert.match(pcSrc, /locked: true/);
  assert.match(pcSrc, /lock হয়ে যাওয়ায় ছবি বসানো হয়নি/);
  /* scan paste path locked too */
  assert.match(scanSrc, /scan-paste-run/);
});

/* photoclear pre-existing file fallback */
test('photoclear: pre-existing file never counts as this upload', () => {
  assert.match(pcSrc, /var preExisting = target && target\.files && target\.files\[0\];/);
  assert.match(pcSrc, /preExisting\.name !== fileName/);
  assert.doesNotMatch(pcSrc, /if \(!done\.file\) done\.file = target\.files\.length > 0;/);
  assert.match(pcSrc, /Only\s*\n?\s*\* this exact match counts — no length fallback/);
  /* dispatch only on verified placement, so a leftover is not
   * announced to the site as a fresh upload */
  assert.match(pcSrc, /if \(done\.file\) \{\s*\n\s*target\.dispatchEvent/);
});

/* PIN strength */
test('PIN strength rejects guessable patterns', () => {
  for (const pin of ['1357', '2468', '9753', '123123', '121212',
    '112233', '2211', '1010', '1112', '0001', '1990', '2004', '2020',
    'abcd', 'qwerty', 'asdf', 'password', '123321', '9696',
    '১২৩৪', '12 34', ' 4821', '4821 ', 'aaabbb']) {
    assert.equal(Shop.pinStrength(pin).ok, false, pin);
  }
  assert.equal(Shop.pinStrength('4821').ok, true);
  assert.equal(Shop.pinStrength('4821').weak, true);
  assert.equal(Shop.pinStrength('482913').ok, true);
  assert.equal(Shop.pinStrength('482913').weak, false);
});

/* Final re-audit: role-label colon/dash PII */
test('role label colon/dash: detected and redacted', () => {
  const leaks = [
    ['Applicant: Rahim Uddin', 'Rahim'],
    ['Applicant - Rahim Uddin', 'Rahim'],
    ['Customer: Rahim Uddin', 'Rahim'],
    ['Customer - Rahim Uddin', 'Rahim'],
    ['Client: Rahim Uddin', 'Rahim'],
    ['Client - Rahim Uddin', 'Rahim'],
    ['Candidate: Rahim Uddin', 'Rahim'],
    ['Candidate – Rahim Uddin', 'Rahim'],
    ['আবেদনকারী: রহিম উদ্দিন', 'রহিম'],
    ['আবেদনকারী - রহিম উদ্দিন', 'রহিম'],
    ['কাস্টমার: রহিম উদ্দিন', 'রহিম'],
    ['কাস্টমার - রহিম উদ্দিন', 'রহিম'],
    ['গ্রাহক: রহিম উদ্দিন', 'রহিম'],
    ['Name of Applicant: Rahim Uddin', 'Rahim'],
    ['name of applicant - Rahim Uddin', 'Rahim'],
    ['Name of the Applicant: Rahim Uddin', 'Rahim'],
    ['Name of Customer: Rahim Uddin', 'Rahim']
  ];
  for (const [text, secret] of leaks) {
    assert.equal(Logic.textHasCustomerData(text), true, text);
    assert.ok(!Logic.redactCustomerText(text).includes(secret),
      text + ' -> ' + Logic.redactCustomerText(text));
    assert.ok(!Logic.redactPersonalGoalText(text).includes(secret),
      'goal: ' + text);
    assert.equal(Logic.snapshotHasCustomerData({
      title: '', excerpt: text, elements: []
    }), true, 'excerpt: ' + text);
  }
  for (const text of [
    'Customer service: open 9 to 5', 'Applicant tracking: enabled',
    'Client meeting - tomorrow', 'Candidate selection: done',
    'customer-service research', 'client-side rendering',
    'Customer: service', 'name of applicant is required',
    'Applicant:', 'কাস্টমার সেবা'
  ]) {
    assert.equal(Logic.textHasCustomerData(text), false, text);
    assert.equal(Logic.redactCustomerText(text), text, text);
  }
});

/* Final re-audit: Present/Permanent Address classify + excerpt */
test('present/permanent address: classify, excerpt block, full redact', () => {
  for (const label of ['Present Address', 'Permanent Address',
    'বর্তমান ঠিকানা', 'স্থায়ী ঠিকানা']) {
    assert.equal(Logic.customerFieldCategory(
      { tag: 'textarea', label }), 'address', label);
  }
  const leaks = [
    ['Present Address: House 5, Road 2, Palashbari', 'Palashbari'],
    ['Permanent Address: Village Hasanerpara, Palashbari, Gaibandha',
      'Hasanerpara'],
    ['Present Address - House 5, Palashbari', 'Palashbari'],
    ['বর্তমান ঠিকানা: বাসা ৫, পলাশবাড়ী', 'পলাশবাড়ী'],
    ['স্থায়ী ঠিকানা: হাসানেরপাড়া, পলাশবাড়ী', 'হাসানেরপাড়া']
  ];
  for (const [text, secret] of leaks) {
    assert.equal(Logic.textHasCustomerData(text), true, text);
    assert.equal(Logic.snapshotHasCustomerData({
      title: '', excerpt: text, elements: []
    }), true, 'excerpt: ' + text);
    const out = Logic.redactCustomerText(text);
    assert.ok(!out.includes(secret) && !out.includes('House') &&
      !out.includes('Road'), text + ' -> ' + out);
    assert.ok(!Logic.redactPersonalGoalText(text).includes(secret),
      'goal: ' + text);
  }
  /* next label after a comma address is not swallowed */
  const mixed = Logic.redactCustomerText(
    'Present Address: House 5, Palashbari NID No: 1234567890');
  assert.ok(!mixed.includes('Palashbari') &&
    !mixed.includes('1234567890') && mixed.includes('NID No'), mixed);
  /* generic footer address + bare labels still pass */
  for (const text of ['Address: Dhaka, Bangladesh',
    'Present Address is required', 'present address proof',
    'Present Address field', 'Permanent Address:']) {
    assert.equal(Logic.textHasCustomerData(text), false, text);
  }
});

/* Final re-audit: NID/Passport No, Email ID */
test('NID/Passport No and Email ID: detected and redacted', () => {
  const leaks = [
    ['NID No: 1234567890', '1234567890'],
    ['NID No. 1234567890', '1234567890'],
    ['NID Number: 1234567890', '1234567890'],
    ['NID No 1234567890', '1234567890'],
    ['Passport No: AB1234567', 'AB1234567'],
    ['Passport No. AB1234567', 'AB1234567'],
    ['Passport Number: AB1234567', 'AB1234567'],
    ['Passport AB1234567', 'AB1234567'],
    ['Passport: AB1234567', 'AB1234567'],
    ['পাসপোর্ট নম্বর: AB1234567', 'AB1234567'],
    ['Email ID: rahim@example.com', 'rahim@example.com'],
    ['Email Id rahim@example.com', 'rahim@example.com'],
    ['Email ID - rahim@example.com', 'rahim@example.com'],
    ['E-mail ID: rahim@example.com', 'rahim@example.com'],
    ['ইমেইল আইডি: rahim@example.com', 'rahim@example.com']
  ];
  for (const [text, secret] of leaks) {
    assert.equal(Logic.textHasCustomerData(text), true, text);
    assert.ok(!Logic.redactCustomerText(text).includes(secret),
      text + ' -> ' + Logic.redactCustomerText(text));
    assert.ok(!Logic.redactPersonalGoalText(text).includes(secret),
      'goal: ' + text);
    assert.equal(Logic.snapshotHasCustomerData({
      title: '', excerpt: text, elements: []
    }), true, 'excerpt: ' + text);
  }
  for (const text of ['email id required', 'passport no required',
    'nid no field', 'Email ID: required', 'Passport No: required',
    'passport photo size']) {
    assert.equal(Logic.textHasCustomerData(text), false, text);
    assert.equal(Logic.redactCustomerText(text), text, text);
  }
});

/* Final re-audit: PIN password1 / abc123 / keypad columns */
test('PIN strength: word+digits and keypad columns rejected', () => {
  for (const pin of ['password1', 'Password1', 'password123',
    '123password', 'abc123', 'abc1234', 'abcd1234', 'qwerty123',
    'asdf1234', 'xyz123', 'letmein1', 'admin123', 'welcome1',
    '1470', '2580', '3690', '7410', '8520', '9630',
    '147258', '258369', '369147', '741852', '852963',
    '147852', '258741', '১৪৭২৫৮']) {
    assert.equal(Shop.pinStrength(pin).ok, false, pin);
  }
  assert.equal(Shop.pinStrength('4821').ok, true);
  assert.equal(Shop.pinStrength('482913').ok, true);
  assert.equal(Shop.pinStrength('rahim4829').ok, true);
});
