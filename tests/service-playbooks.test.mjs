import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Shop = require('../src/shop.js');
const ShopPlus = require('../src/shop-plus.js');
const Playbooks = require('../src/playbooks.js');

const contentSrc = readFileSync(new URL('../src/content.js', import.meta.url), 'utf8');
const buildSrc = readFileSync(new URL('../build.mjs', import.meta.url), 'utf8');
const panelHtml = readFileSync(new URL('../src/panel.html', import.meta.url), 'utf8');
const panelJs = readFileSync(new URL('../src/panel.js', import.meta.url), 'utf8');

test('shop and shop-plus include land and খাজনা profile fields', () => {
  const keys = Shop.PROFILE_FIELDS.map(f => f.key);
  for (const k of ['holding', 'khatian', 'dag', 'mouza', 'jlNo', 'circle', 'union']) {
    assert.ok(keys.includes(k), `missing PROFILE_FIELDS key: ${k}`);
    assert.ok(Shop.GOV_PROFILE_KEYS.includes(k), `missing GOV_PROFILE_KEYS key: ${k}`);
  }
  assert.equal(ShopPlus.matchGovField({ label: 'হোল্ডিং নম্বর' }), 'holding');
  assert.equal(ShopPlus.matchGovField({ label: 'Khatian No' }), 'khatian');
  assert.equal(ShopPlus.matchGovField({ label: 'মৌজা' }), 'mouza');
});

test('detectServicePlaybook matches Bengali, Banglish and English service intents', () => {
  assert.equal(Playbooks.detectServicePlaybook('খাজনা দিয়ে দাও')?.id, 'ldtax');
  assert.equal(Playbooks.detectServicePlaybook('khajna payment ldtax')?.id, 'ldtax');
  assert.equal(Playbooks.detectServicePlaybook('ই-নামজারি আবেদন করবো')?.id, 'mutation');
  assert.equal(Playbooks.detectServicePlaybook('জন্ম নিবন্ধন সংশোধন')?.id, 'bdris');
  assert.equal(Playbooks.detectServicePlaybook('ই-পাসপোর্ট আবেদন')?.id, 'epassport');
  assert.equal(Playbooks.detectServicePlaybook('Teletalk চাকরির আবেদন')?.id, 'teletalk');
  assert.equal(Playbooks.detectServicePlaybook('NID সংশোধন করতে চাই')?.id, 'nid');
  assert.equal(Playbooks.detectServicePlaybook('আজকের আবহাওয়া কেমন'), null);
});

test('checkPlaybookReadiness reports missing and present fields', () => {
  const partial = Playbooks.checkPlaybookReadiness('ldtax', { nid: '1234567890', holding: '452' });
  assert.equal(partial.ready, false);
  assert.deepEqual(partial.missingRequired.map(x => x.key), ['dob', 'phone']);
  assert.deepEqual(partial.presentOptional.map(x => x.key), ['holding']);

  const full = Playbooks.checkPlaybookReadiness('ldtax', { nid: '1234567890', dob: '1990-01-01', phone: '01700000000' });
  assert.equal(full.ready, true);
  assert.equal(full.missingRequired.length, 0);
});

test('pre-payment summary parses Bengali digits and strips secrets', () => {
  const s = Playbooks.buildPrePaymentSummary({
    serviceId: 'ldtax',
    customerLabel: 'করিম মিয়া',
    refNo: 'হোল্ডিং ৪৫২',
    govFee: '১২৫০',
    serviceCharge: '৫০',
    note: 'pin: 1234 otp=998877'
  });
  assert.equal(s.govFee, 1250);
  assert.equal(s.serviceCharge, 50);
  assert.equal(s.totalAmount, 1300);
  assert.ok(!s.note.includes('1234'));
  assert.ok(!s.note.includes('998877'));

  assert.equal(Playbooks.parseMoney('-500'), 500);
  assert.equal(Playbooks.parseMoney('abc'), 0);
});

test('local receipt ledger tracks totals and neutralizes CSV formula injection', () => {
  let ledger = [];
  ledger = Playbooks.addLedgerEntry(ledger, {
    serviceId: 'ldtax',
    customerLabel: '=SUM(A1)',
    refNo: 'H-452',
    govFee: 1000,
    serviceCharge: 100,
    trxId: 'TRX99',
    dakhilaName: 'dakhila-452.pdf',
    status: 'paid'
  });
  const totals = Playbooks.ledgerTotals(ledger, Date.now());
  assert.equal(totals.count, 1);
  assert.equal(totals.todayCount, 1);
  assert.equal(totals.govFeeTotal, 1000);
  assert.equal(totals.serviceChargeTotal, 100);
  assert.equal(totals.grandTotal, 1100);

  const csv = Playbooks.ledgerToCsv(ledger);
  assert.match(csv, /"'=SUM\(A1\)"/);
  assert.match(csv, /TRX99/);
  assert.match(csv, /dakhila-452\.pdf/);
});

test('cascade waiter, playbook bundle, and ledger UI are wired safely', () => {
  assert.match(contentSrc, /msg\.type === 'select-cascade'/);
  assert.ok(buildSrc.includes("'playbooks.js'"));
  assert.ok(panelHtml.includes('src="playbooks.js"'));
  for (const id of ['services-section', 'pb-detail-card', 'pb-start-btn', 'ldg-save-btn', 'ldg-print-btn', 'ldg-csv-btn', 'ldg-list']) {
    assert.ok(panelHtml.includes(`id="${id}"`), `missing panel.html #${id}`);
  }
  assert.match(panelJs, /initServicesUi\(\)/);
  assert.match(panelJs, /baShopLedger/);
  assert.match(panelJs, /detectServicePlaybook/);
  assert.ok(!panelHtml.includes('Muse'), 'must not contain literal Muse brand word');
});
