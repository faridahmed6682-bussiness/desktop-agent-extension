import test from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const shopSrc = readFileSync(new URL('../src/shop.js', import.meta.url), 'utf8');
const scanSrc = readFileSync(new URL('../src/scan.js', import.meta.url), 'utf8');
const ctx = { console };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(shopSrc, ctx);
vm.runInContext(scanSrc, ctx);
const scan = ctx.BrowserAgentScan;

test('extracts BN/EN fields from scanned text', () => {
  const f = scan.extractScanFields([
    'নাম: মোঃ রহিম উদ্দিন',
    'Name: Md Rahim Uddin',
    "Father's Name: Abdul Karim",
    'মাতার নাম: ফাতেমা বেগম',
    'জন্ম তারিখ 12/08/2004',
    'মোবাইল ০১৭১২৩৪৫৬৭৮',
    'জেলা: গাইবান্ধা',
  ].join('\n'));
  assert.equal(f.name, 'Md Rahim Uddin');
  assert.equal(f.father, 'Abdul Karim');
  assert.equal(f.phone, '01712345678');
  assert.ok(f.district.includes('গাইবান্ধা'));
});

test('birth registration 17-digit captured', () => {
  const f = scan.extractScanFields('জন্ম নিবন্ধন নম্বর: 20042712345678901');
  assert.equal(f.birthReg, '20042712345678901'); assert.equal(f.nid, undefined);
});

test('review-before-fill and delete-after are wired', () => {
  assert.ok(scanSrc.includes('scan-review'));
  assert.ok(scanSrc.includes("method: 'DELETE'"));
  assert.ok(!scanSrc.includes('shop-form-fill'));
});
