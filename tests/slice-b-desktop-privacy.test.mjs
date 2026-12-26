import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Logic from '../src/logic.js';
import Shop from '../src/shop.js';
import { chromeManifest, firefoxManifest } from '../build.mjs';

const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

const customerElements = () => ([
  { ref: 1, tag: 'input', type: 'text', label: 'Applicant Name', value: 'Rahim Uddin' },
  { ref: 2, tag: 'input', type: 'text', label: 'Mobile Number', value: '01712345678' },
  { ref: 3, tag: 'select', type: '', label: 'District', value: 'Gaibandha',
    options: [{ label: 'Dhaka', selected: false }, { label: 'Gaibandha', selected: true }] },
  { ref: 4, tag: 'input', type: 'text', label: 'Search', value: 'jobs' }
]);

test('customer page: reload-prefilled personal fields detected, search alone is not', () => {
  assert.equal(Logic.detectCustomerDataPage(customerElements()), true);
  assert.equal(Logic.detectCustomerDataPage([
    { tag: 'input', type: 'search', label: 'Search', value: 'rahim' },
    { tag: 'input', type: 'text', label: 'Coupon code', value: 'X1' }
  ]), false);
  /* ANY single personal field with a value blocks (re-audit P1-2):
   * a reload that restored only the name/mobile must not leak. */
  assert.equal(Logic.detectCustomerDataPage([
    { tag: 'input', type: 'text', label: 'NID Number', value: '1234567890' }
  ]), true);
  assert.equal(Logic.detectCustomerDataPage([
    { tag: 'input', type: 'text', label: 'Applicant Name', value: 'Rahim' }
  ]), true);
  for (const el of [
    { tag: 'input', type: 'text', label: 'Mobile Number', value: '01712345678' },
    { tag: 'input', type: 'email', label: 'Contact', value: 'a@b.com' },
    { tag: 'textarea', label: 'Present Address', value: 'Palashbari' },
    { tag: 'input', type: 'text', label: 'Date of Birth', value: '01/01/2000' },
    { tag: 'input', type: 'text', label: 'Father Name', value: 'Karim' },
    { tag: 'select', label: 'District', value: '5',
      options: [{ label: 'Select district', selected: false },
        { label: 'Gaibandha', selected: true }] },
    /* safety-scan descriptor: raw value nulled, boolean flag only */
    { tag: 'input', type: 'text', label: 'Mobile Number', value: null, hasValue: true }
  ]) {
    assert.equal(Logic.detectCustomerDataPage([el]), true, el.label);
  }
  /* empty / placeholder-only / non-person fields do not block */
  for (const el of [
    { tag: 'input', type: 'text', label: 'Mobile Number', value: '' },
    { tag: 'input', type: 'text', label: 'Mobile Number', value: null, hasValue: false },
    { tag: 'select', label: 'District', value: '0',
      options: [{ label: 'Select district', selected: true }] },
    { tag: 'input', type: 'text', label: 'Display name', name: 'displayName', value: 'Farid' },
    { tag: 'input', type: 'text', label: 'Mother tongue', value: 'Bangla' },
    { tag: 'input', type: 'text', label: 'Product name', value: 'Guard' },
    /* পাসওয়ার্ড contains ওয়ার্ড, প্রোগ্রাম contains গ্রাম: no substring match */
    { tag: 'input', type: 'password', label: 'পাসওয়ার্ড', value: 'hunter2pass' },
    { tag: 'input', type: 'text', label: 'প্রোগ্রামের নাম', value: 'x' }
  ]) {
    assert.equal(Logic.detectCustomerDataPage([el]), false, el.label);
  }
  /* empty application form is not a customer page yet */
  assert.equal(Logic.detectCustomerDataPage([
    { tag: 'input', type: 'text', label: 'Applicant Name', value: '' },
    { tag: 'select', label: 'District', value: '',
      options: [{ label: 'Select district', selected: true }] }
  ]), false);
  assert.equal(Logic.detectCustomerDataPage([
    { tag: 'input', type: 'text', label: 'Anything', value: null, shopFilled: true }
  ]), true);
});

test('customer page: snapshot masks values + select choice, drops excerpt/outline', () => {
  const snap = {
    url: 'https://example.gov.bd/apply', title: 'Application',
    elements: customerElements(),
    outline: [{ tag: 'h1', role: 'heading', text: 'Welcome Rahim Uddin' }],
    excerpt: 'Rahim Uddin 01712345678 Gaibandha full address here'
  };
  for (const compact of [false, true]) {
    const out = Logic.formatSnapshot(snap, { compact });
    assert.ok(!out.includes('Rahim Uddin'), 'name leaked compact=' + compact);
    assert.ok(!out.includes('01712345678'), 'phone leaked');
    assert.ok(!out.includes('Gaibandha*') && !out.includes('"Gaibandha"*'),
      'selected select option marked');
    assert.ok(!out.includes('full address here'), 'excerpt leaked');
    assert.ok(out.includes('val=(hidden)'), 'values masked');
    assert.match(out, /কাস্টমারের তথ্যসহ পেজ/);
  }
  /* ordinary page keeps values, selected marker and excerpt */
  const plain = Logic.formatSnapshot({
    url: 'https://example.com/', title: 'Shop',
    elements: [{ ref: 1, tag: 'select', label: 'Colour', value: 'Red',
      options: [{ label: 'Red', selected: true }, { label: 'Blue', selected: false }] }],
    excerpt: 'hello page text'
  }, {});
  assert.ok(plain.includes('"Red"*'));
  assert.ok(plain.includes('hello page text'));
});

test('customer page: checked radio/checkbox categories block, unchecked do not', () => {
  const radio = (over) => ({ tag: 'input', type: 'radio', value: 'male', ...over });
  /* group word in name / legend context, option label bare */
  assert.equal(Logic.detectCustomerDataPage([
    radio({ label: 'Male', name: 'gender', checked: true })]), true);
  assert.equal(Logic.detectCustomerDataPage([
    radio({ label: 'Married', name: 'g1', contextText: 'Marital status', checked: true })]), true);
  assert.equal(Logic.detectCustomerDataPage([
    radio({ label: 'Islam', name: 'religion', checked: true })]), true);
  assert.equal(Logic.detectCustomerDataPage([
    radio({ label: 'A+', name: 'blood_group', checked: true })]), true);
  assert.equal(Logic.detectCustomerDataPage([
    { tag: 'div', role: 'radio', label: 'Female', name: 'sex', checked: true }]), true);
  assert.equal(Logic.detectCustomerDataPage([
    { tag: 'input', type: 'checkbox', label: 'Freedom fighter quota',
      value: 'on', checked: true }]), true);
  /* unchecked choice: value attribute alone is not data */
  assert.equal(Logic.detectCustomerDataPage([
    radio({ label: 'Male', name: 'gender', checked: false }),
    radio({ label: 'Female', name: 'gender', checked: false })]), false);
  assert.equal(Logic.elementHasCustomerValue(
    radio({ label: 'Male', name: 'gender', checked: false })), false);
  /* preference/consent boxes are not customer data */
  assert.equal(Logic.detectCustomerDataPage([
    { tag: 'input', type: 'checkbox', label: 'Email notifications',
      name: 'email_notifications', value: 'on', checked: true }]), false);
  assert.equal(Logic.detectCustomerDataPage([
    { tag: 'input', type: 'checkbox', label: 'I agree to the terms',
      value: 'on', checked: true }]), false);
  /* the checked choice itself never reaches the model text */
  const snap = {
    url: 'https://example.gov.bd/apply', title: 'Application',
    elements: [
      { ref: 1, tag: 'input', type: 'radio', role: 'radio', label: 'Male',
        name: 'gender', value: 'male', checked: true },
      { ref: 2, tag: 'input', type: 'radio', role: 'radio', label: 'Female',
        name: 'gender', value: 'female', checked: false },
      { ref: 3, tag: 'input', type: 'checkbox', role: 'checkbox', label: 'Islam',
        name: 'religion', value: 'islam', checked: true }
    ],
    excerpt: 'Male Islam Rahim'
  };
  for (const compact of [false, true]) {
    const out = Logic.formatSnapshot(snap, { compact });
    assert.ok(!out.includes('(checked)'), 'checked mark leaked compact=' + compact);
    assert.ok(!out.includes('val="male"') && !out.includes('val="islam"'),
      'choice value leaked');
    assert.ok(!out.includes('Male Islam Rahim'), 'excerpt leaked');
    assert.match(out, /শনাক্ত হওয়া কাস্টমারের তথ্যসহ পেজ/);
  }
  /* ordinary checked choice still shows its state */
  const plain = Logic.formatSnapshot({
    url: 'https://example.com/', title: 'Prefs',
    elements: [{ ref: 1, tag: 'input', type: 'checkbox', role: 'checkbox',
      label: 'Dark mode', value: 'on', checked: true }]
  }, {});
  assert.ok(plain.includes('(checked)'), plain);
});

test('taint load race: snapshot waits, unknown taint fails closed, panel copy honest', () => {
  const content = read('src/content.js');
  assert.match(content, /awaitShopTaint\(2000\)\.then/);
  assert.match(content, /takeSnapshot\(!taintKnown\)/);
  assert.match(content, /return true; \/\* async sendResponse \*\//);
  assert.match(content, /taintUnknown \|\|/);
  /* pre-load writes merge with stored map, storage write deferred */
  assert.match(content, /merged\[k\] = shopTaint\[k\]/);
  assert.match(content, /loadShopTaint\(\)\.then\(function \(ok\)/);
  /* safety/nested descriptors carry checked + boolean hasValue,
   * and radio/switch roles join the safety scan */
  assert.match(content, /info\.hasValue = \(function \(\)/);
  /* nested hasValue is computed after secret classification so
   * a secret value is never read for a filled boolean */
  assert.match(content, /info\.secret = Logic\.isSecretElement\(info\);[\s\S]{0,400}info\.hasValue = \(function \(\) \{\s*if \(info\.secret \|\| info\.sensitiveValue\) return false;/);
  assert.match(content, /\[role="radio"\], \[role="switch"\]/);
  const html = read('src/panel.html');
  assert.match(html, /শনাক্ত হওয়া কাস্টমার-তথ্যের পেজে/);
  assert.match(html, /ধরা নাও পড়তে পারে/);
  assert.match(html, /ঠিকানা, শিরোনাম ও ঘরের লেবেল মডেলে যায়/);
  assert.ok(!html.includes('কাস্টমারের তথ্য AI মডেলে পাঠানো হয় না'),
    'absolute no-leak claim must be gone');
  const panel = read('src/panel.js');
  assert.match(panel, /শনাক্ত হওয়া কাস্টমারের তথ্যসহ পেজ/);
});

test('vision screenshot blocked on customer page, allowed otherwise', () => {
  assert.deepEqual(
    Logic.shouldUseVisionFallback({ visionEnabled: true, customerDataPage: true, elementCount: 0 }),
    { use: false, reason: 'customer-data' });
  assert.equal(Logic.shouldUseVisionFallback(
    { visionEnabled: true, elementCount: 0 }).use, true);
  const panel = read('src/panel.js');
  assert.match(panel, /customerDataPage: customerDataPage/);
  assert.match(panel, /state\.customerDataTabId/);
  const content = read('src/content.js');
  assert.match(content, /customerDataPage: customerDataPage/);
  assert.match(content, /excerpt: customerDataPage \? '' : excerpt/);
  assert.match(content, /selected: !!o\.selected && !info\.shopFilled/);
});

test('shop taint: hashed origin+path only, TTL prune, reload still blocked', () => {
  const url = 'https://example.gov.bd/apply?nid=1234567890#x';
  const key = Logic.shopTaintKey(url);
  assert.match(key, /^[0-9a-f]{8}$/);
  assert.equal(key, Logic.shopTaintKey('https://example.gov.bd/apply'));
  const now = 1_800_000_000_000;
  assert.equal(Logic.isShopTainted({ [key]: now - 1000 }, url, now), true);
  assert.equal(Logic.isShopTainted(
    { [key]: now - Logic.SHOP_TAINT_TTL_MS - 1 }, url, now), false);
  assert.deepEqual(Logic.pruneShopTaint({ bad: now, [key]: 'x' }, now), {});
  assert.equal(Logic.shopTaintKey('file:///etc/passwd'), '');
});

test('profile TTL prune: 30 days, legacy stamped, empty dropped', () => {
  const now = 1_800_000_000_000;
  const r = Shop.pruneProfiles([
    { name: 'Fresh', savedAt: now - 1000 },
    { name: 'Old', savedAt: now - Shop.PROFILE_TTL_MS - 1 },
    { name: 'Legacy' },
    { phone: '' }
  ], now);
  assert.deepEqual(r.profiles.map((p) => p.name), ['Fresh', 'Legacy']);
  assert.equal(r.dropped, 2);
  assert.equal(r.profiles[1].savedAt, now);
  assert.equal(Shop.PROFILE_AUTO_LOCK_MS, 5 * 60 * 1000);
});

test('profile encryption at rest: roundtrip, wrong PIN fails, no plaintext in blob', async () => {
  const profiles = [{ name: 'Rahim Uddin', nid: '1234567890', phone: '01712345678', savedAt: 123 }];
  const { blob } = await Shop.encryptProfiles(profiles, '4821');
  assert.equal(Shop.isEncryptedProfilesBlob(blob), true);
  const stored = JSON.stringify(blob);
  assert.ok(!stored.includes('Rahim') && !stored.includes('1234567890') &&
    !stored.includes('01712345678'), 'plaintext in stored blob');
  const back = await Shop.decryptProfiles(blob, '4821');
  assert.equal(back.profiles[0].name, 'Rahim Uddin');
  assert.equal(back.profiles[0].savedAt, 123);
  await assert.rejects(() => Shop.decryptProfiles(blob, '9999'));
  await assert.rejects(() => Shop.encryptProfiles(profiles, '12'), /pin-too-short/);
  /* lock UI + auto-lock wiring */
  const html = read('src/panel.html');
  for (const id of ['shop-pin', 'shop-set-pin', 'shop-unlock', 'shop-lock']) {
    assert.ok(html.includes('id="' + id + '"'), id);
  }
  const shop = read('src/shop.js');
  assert.match(shop, /baShopProfilesEnc/);
  assert.match(shop, /lockProfiles\(true\)/);
  assert.match(shop, /storageRemove\(\['baShopProfiles'\]\)/);
});

test('desktop identity: manifest, gecko id, Fix CI repo, release assets', () => {
  assert.match(chromeManifest('1.0.0').name, /^Desktop Browser Agent/);
  const ff = firefoxManifest('1.0.0');
  assert.equal(ff.browser_specific_settings.gecko.id, 'desktop@farid.browseragent');
  assert.ok(ff.browser_specific_settings.gecko.data_collection_permissions
    .required.includes('personallyIdentifyingInfo'));
  assert.deepEqual(ff.browser_specific_settings.gecko
    .data_collection_permissions.optional, ['personalCommunications']);
  const html = read('src/panel.html');
  assert.ok(html.includes(
    'github.com/faridahmed6682-bussiness/desktop-agent-extension/actions/workflows/auto-fix.yml'));
  assert.ok(!html.includes('browser-agent-extension/actions'));
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /desktop-agent-extension-chrome-v1\.0\./);
  assert.match(ci, /desktop-agent-extension-firefox-unsigned-v1\.0\./);
  assert.ok(!ci.includes('browser-agent-extension-'), 'old asset name in CI');
  const meta = JSON.parse(read('metadata.json'));
  assert.match(meta.name, /Desktop/);
});

test('privacy docs declare shop/scan/photo + desktop identity', () => {
  const privacy = read('docs/privacy-policy.md');
  for (const needle of ['কম্পিউটার দোকান', 'personallyIdentifyingInfo',
    'AES-GCM', '৩০ দিন', 'ফোনে স্ক্যান', 'website-builder-agent-1vp3.onrender.com',
    'vision স্ক্রিনশট মডেলে পাঠানো হয় না', 'desktop-agent-extension',
    'Computer-shop flows']) {
    assert.ok(privacy.includes(needle), 'privacy missing: ' + needle);
  }
  assert.ok(!privacy.includes('faridahmed6682-bussiness/browser-agent-extension'));
  for (const f of ['docs/listing-text.md', 'docs/store-listing.md',
    'docs/reviewer-notes.md', 'docs/amo-signing-prep.md']) {
    const text = read(f);
    assert.ok(text.includes('personallyIdentifyingInfo'), f);
    assert.ok(!text.includes('faridahmed6682-bussiness/browser-agent-extension'), f);
  }
  assert.ok(read('docs/amo-signing-prep.md').includes('desktop@farid.browseragent'));
});
