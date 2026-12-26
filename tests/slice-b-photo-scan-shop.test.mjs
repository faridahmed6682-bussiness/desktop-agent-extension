import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Shop = require('../src/shop.js');
globalThis.BrowserAgentShop = Shop;
const Scan = require('../src/scan.js');
const Pc = require('../src/photoclear.js');
const shopSrc = readFileSync(new URL('../src/shop.js', import.meta.url), 'utf8');
const scanSrc = readFileSync(new URL('../src/scan.js', import.meta.url), 'utf8');
const pcSrc = readFileSync(new URL('../src/photoclear.js', import.meta.url), 'utf8');

/* Photoclear wrong-customer: identity is content, not the file name */
test('photoclear identity: same photo stable, second customer differs', () => {
  const a = 'data:image/jpeg;base64,' + Buffer.from('customer-a-photo').toString('base64');
  const b = 'data:image/jpeg;base64,' + Buffer.from('customer-b-photo').toString('base64');
  assert.equal(Pc.contentIdentity(a), Pc.contentIdentity(a));
  assert.notEqual(Pc.contentIdentity(a), Pc.contentIdentity(b));
  /* in-page marker keyed to identity; mismatch re-uploads + flags */
  assert.match(pcSrc, /var marker = identity \|\| fileName/);
  assert.match(pcSrc, /if \(existing && existing !== marker\) done\.previousPhoto = true/);
  assert.match(pcSrc, /if \(existing === marker && !preExisting\)/);
  assert.match(pcSrc, /dataset\.baPcUploaded = marker/);
  assert.doesNotMatch(pcSrc, /baPcUploaded === fileName/);
  assert.doesNotMatch(pcSrc, /args: \[dataUrl, 'photo\.jpg'/);
  assert.match(pcSrc, /sentName = 'photo-' \+ identity\.slice\(2, 10\)/);
  assert.match(pcSrc, /placed\.name === fileName && placed\.size === arr\.length/);
  assert.match(pcSrc, /আগের কাস্টমারের ছবি ছিল/);
  assert.match(pcSrc, /পাঠানোর মাঝে ছবি বদলে গেছে/);
});

/* allowed_domains respected by photo / scan / shop paths */
test('allowed_domains semantics match logic.js in all three files', () => {
  for (const api of [Pc, Scan, Shop]) {
    assert.equal(api.domainAllowed('https://gemini.google.com/app', []), true);
    assert.equal(api.domainAllowed('https://gemini.google.com/app', ['gemini.google.com']), true);
    assert.equal(api.domainAllowed('https://gemini.google.com/app', ['*.google.com']), true);
    assert.equal(api.domainAllowed('https://google.com/', ['*.google.com']), false);
    assert.equal(api.domainAllowed('https://evilgemini.google.com/', ['gemini.google.com']), false);
    assert.equal(api.domainAllowed('https://example.com/', ['not a domain!!']), false);
    assert.equal(api.domainAllowed('https://user@example.com/', ['example.com']), false);
    assert.equal(api.domainAllowed('file:///etc/passwd', ['example.com']), false);
  }
  const split = Pc.filterAllowedSites(Pc.SITES, ['gemini.google.com']);
  assert.deepEqual(split.allowed.map((s) => s.id), ['gemini']);
  assert.ok(split.blocked.length >= 5);
  assert.equal(Scan.domainAllowed(Scan.SERVER, ['*.onrender.com']), true);
  assert.equal(Scan.domainAllowed(Scan.SERVER, ['example.gov.bd']), false);
  /* wiring: each path reads the stored list and gates before sending */
  assert.match(pcSrc, /ext\.storage\.local\.get\(\['allowedDomains'\]/);
  assert.match(pcSrc, /filterAllowedSites\(plan\.sites, allowed\)/);
  assert.match(scanSrc, /allowedDomainsStrict\(\)/);
  assert.match(scanSrc, /domainAllowed\(SERVER, allowed\)/);
  assert.match(shopSrc, /allowedDomainsStrict\(\)/);
  assert.match(shopSrc, /domainAllowed\(tab\.url, allowed\)/);
});

/* Scan/shop two-customer mixing */
test('customerConflict: identity mismatch only, formats normalised', () => {
  assert.deepEqual(Shop.customerConflict(
    { name: 'Rahim Uddin', nid: '1234567890', phone: '01712345678' },
    { name: 'Karim Uddin', nid: '1234567890' }), ['name']);
  assert.deepEqual(Shop.customerConflict(
    { phone: '+8801712345678' }, { phone: '01712345678' }), []);
  assert.deepEqual(Shop.customerConflict(
    { nid: '1234 567890' }, { nid: '1234567890' }), []);
  assert.deepEqual(Shop.customerConflict({}, { nid: '1234567890' }), []);
  assert.deepEqual(Shop.customerConflict({ nid: '1234567890' }, {}), []);
  assert.deepEqual(Scan.customerConflict(
    { nameBn: 'রহিম' }, { nameBn: 'করিম' }), ['nameBn']);
  /* wiring: scan-apply and shop OCR clear-or-abort, saved pointer reset */
  assert.match(scanSrc, /customerConflict\(formNow, incoming\)/);
  assert.match(scanSrc, /querySelectorAll\('\[id\^="shop-f-"\]'\)/);
  assert.match(scanSrc, /ba-scan-customer-cleared/);
  assert.match(scanSrc, /দুই কাস্টমারের তথ্য মেশানো হয়নি/);
  assert.match(shopSrc, /customerConflict\(readProfileForm\(\), found\)/);
  assert.match(shopSrc, /ba-scan-customer-cleared/);
  /* consent does not carry across customers */
  assert.match(shopSrc, /Consent is per customer/);
});

/* PIN lock hides scan image/NID (+ photo/OCR material) */
test('PIN lock hides scan image, review NID rows, QR and previews', () => {
  for (const id of ['scan-fallback', 'scan-review', 'scan-apply', 'scan-qr',
    'shop-ocr-text', 'shop-photo-preview', 'pc-before', 'pc-after']) {
    assert.ok(shopSrc.includes("'" + id + "'"), id);
  }
  assert.match(shopSrc, /ba-shop-lock-change/);
  assert.match(shopSrc, /baLockHidden/);
  assert.match(scanSrc, /ba-shop-lock-change/);
  assert.match(scanSrc, /refreshScanVisibility/);
  assert.match(scanSrc, /fallbackBox\.hidden = scanLocked \|\| !retainedImage/);
  assert.match(scanSrc, /review\.hidden = scanLocked \|\| !hasReview/);
  assert.match(scanSrc, /applyBtn\.hidden = scanLocked \|\| !hasReview/);
  assert.match(pcSrc, /ba-shop-lock-change/);
  assert.match(pcSrc, /before\.hidden = pcLocked/);
  /* new work cannot start / refill while locked */
  assert.match(scanSrc, /scan শুরু হয়নি/);
  assert.match(pcSrc, /ছবি পাঠানো হয়নি/);
  assert.match(shopSrc, /never refill a locked form/);
});

/* Scan deletion retry: queue, auto-retry, persisted ids */
test('pending deletions queue: second customer never overwrites first', () => {
  let q = Scan.queuePendingDelete([], 'sess-a', 'tok');
  q = Scan.queuePendingDelete(q, 'sess-b', 'tok');
  assert.deepEqual(q.map((x) => x.id), ['sess-a', 'sess-b']);
  q = Scan.queuePendingDelete(q, 'sess-a', 'tok2'); /* dedupe */
  assert.deepEqual(q.map((x) => x.id), ['sess-b', 'sess-a']);
  q = Scan.removePendingDelete(q, 'sess-b');
  assert.deepEqual(q.map((x) => x.id), ['sess-a']);
  assert.ok(Scan.DELETE_RETRY_DELAYS_MS.length >= 3);
  assert.match(scanSrc, /retryPendingDeletes/);
  assert.match(scanSrc, /scheduleDeleteRetry/);
  assert.match(scanSrc, /baScanPendingDeletes/);
  assert.match(scanSrc, /নিজে নিজে আবার মোছার চেষ্টা চলবে/);
  /* start + cancel both retry the whole queue */
  assert.equal((scanSrc.match(/return retryPendingDeletes\(\);/g) || []).length >= 2, true);
});

/* Profile PIN: plaintext warning + stronger handling */
test('PIN strength, unlock backoff, plaintext warning', () => {
  assert.equal(Shop.pinStrength('12').ok, false);
  assert.equal(Shop.pinStrength('1111').ok, false);
  assert.equal(Shop.pinStrength('1234').ok, false);
  assert.equal(Shop.pinStrength('4321').ok, false);
  assert.equal(Shop.pinStrength('4821').ok, true);
  assert.equal(Shop.pinStrength('4821').weak, true);
  assert.equal(Shop.pinStrength('482913').weak, false);
  assert.equal(Shop.unlockDelayMs(2), 0);
  assert.ok(Shop.unlockDelayMs(3) > 0);
  assert.ok(Shop.unlockDelayMs(6) > Shop.unlockDelayMs(3));
  assert.match(shopSrc, /plaintext \(খোলা লেখা\)/);
  assert.match(shopSrc, /plaintextWarned/);
  assert.match(shopSrc, /pinStrength\(pin\)/);
  assert.match(shopSrc, /unlockDelayMs\(unlockFails\)/);
});
