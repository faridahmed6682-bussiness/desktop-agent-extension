import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Shop = require('../src/shop.js');
globalThis.BrowserAgentShop = Shop;
const scan = require('../src/scan.js');
const plus = require('../src/shop-plus.js');
const scanSrc = readFileSync(new URL('../src/scan.js', import.meta.url), 'utf8');
const shopSrc = readFileSync(new URL('../src/shop.js', import.meta.url), 'utf8');

/* (3) Wrong-field fill */
test('father/mother label beats autocomplete=name', () => {
  assert.equal(Shop.matchField({ label: "Father's Name", autocomplete: 'name' }), 'father');
  assert.equal(Shop.matchField({ label: 'Father Name', autocomplete: 'name' }), 'father');
  assert.equal(Shop.matchField({ name: 'father_name', autocomplete: 'name' }), 'father');
  assert.equal(Shop.matchField({ label: 'পিতার নাম', autocomplete: 'name' }), 'father');
  assert.equal(Shop.matchField({ label: "Mother's Name", autocomplete: 'name' }), 'mother');
  assert.equal(Shop.matchField({ label: 'Name', autocomplete: 'name' }), 'name');
  assert.equal(Shop.matchField({ label: "Father's mobile number", autocomplete: 'tel' }), null);
});

test('Bangla name field maps to nameBn, never English name', () => {
  for (const label of ['Name in Bangla', 'Name in Bengali', 'Bangla Name', 'Name (Bangla)', 'নাম (বাংলা)', 'বাংলা নাম', 'নাম']) {
    assert.equal(Shop.matchField({ label, autocomplete: 'name' }), 'nameBn', label);
  }
  assert.equal(Shop.valueFitsField('nameBn', 'মোঃ রহিম উদ্দিন'), true);
  assert.equal(Shop.valueFitsField('nameBn', 'Md Rahim Uddin'), false);
  assert.equal(Shop.valueFitsField('nameBn', 'মোঃ Rahim'), false);
  assert.equal(Shop.valueFitsField('name', 'মোঃ রহিম'), false);
  assert.ok(Shop.validateProfile({ nameBn: 'Md Rahim' }).errors.length >= 1);
  assert.equal(Shop.validateProfile({ name: 'Md Rahim', nameBn: 'মোঃ রহিম' }).errors.length, 0);
});

test('present vs permanent address are separate fields', () => {
  assert.equal(Shop.matchField({ label: 'Present Address', autocomplete: 'street-address' }), 'presentAddress');
  assert.equal(Shop.matchField({ label: 'Permanent Address', autocomplete: 'street-address' }), 'permanentAddress');
  assert.equal(Shop.matchField({ label: 'বর্তমান ঠিকানা' }), 'presentAddress');
  assert.equal(Shop.matchField({ label: 'স্থায়ী ঠিকানা' }), 'permanentAddress');
  assert.equal(Shop.matchField({ label: 'Address', autocomplete: 'street-address' }), 'address');
  const s = Shop.sanitizeProfile({ address: 'A', presentAddress: 'P', permanentAddress: 'Q' });
  assert.deepEqual(s, { address: 'A', presentAddress: 'P', permanentAddress: 'Q' });
  if (Shop.profileForFill) {
    const pf = Shop.profileForFill({ address: 'Generic only' });
    assert.equal(pf.presentAddress, undefined);
    assert.equal(pf.permanentAddress, undefined);
  }
  // profile inputs for the two fields are injected by shop.js
  assert.match(shopSrc, /shop-f-' \+ pair\[0\]/);
  assert.match(shopSrc, /'presentAddress', 'বর্তমান ঠিকানা'/);
  assert.match(shopSrc, /'permanentAddress', 'স্থায়ী ঠিকানা'/);
  // in-page fill mirrors the label-over-autocomplete + script guards
  const fill = shopSrc.slice(shopSrc.indexOf('function fillInPage'));
  assert.ok(fill.indexOf("key = 'father'") < fill.indexOf("ac === 'name'"));
  assert.ok(fill.indexOf("key = 'presentAddress'") < fill.indexOf("ac === 'name'"));
  assert.match(fill, /key === 'nameBn' && !/);
});

test('scan extraction: father/mother never land in nameBn', () => {
  assert.deepEqual(scan.extractScanFields('পিতার নাম: আব্দুল করিম'), { father: 'আব্দুল করিম' });
  assert.deepEqual(scan.extractScanFields("Father's Name: Abdul Karim"), { father: 'Abdul Karim' });
  assert.deepEqual(scan.extractScanFields('মাতার নাম: ফাতেমা বেগম'), { mother: 'ফাতেমা বেগম' });
  const f = scan.extractScanFields([
    'নাম: মোঃ রহিম উদ্দিন', 'Name: Md Rahim Uddin',
    'পিতার নাম: আব্দুল করিম', 'মাতার নাম: ফাতেমা বেগম',
  ].join('\n'));
  assert.equal(f.nameBn, 'মোঃ রহিম উদ্দিন');
  assert.equal(f.name, 'Md Rahim Uddin');
  assert.equal(f.father, 'আব্দুল করিম');
  // inline labels on one OCR line
  const inline = scan.extractScanFields('নাম: মোঃ রহিম পিতার নাম: আব্দুল করিম');
  assert.equal(inline.nameBn, 'মোঃ রহিম');
  assert.equal(inline.father, 'আব্দুল করিম');
});

test('scan extraction: script routing and separate addresses', () => {
  assert.deepEqual(scan.extractScanFields('নাম: Md Rahim Uddin'), { name: 'Md Rahim Uddin' });
  assert.deepEqual(scan.extractScanFields('Name in Bangla: Md Rahim Uddin'), {});
  assert.deepEqual(scan.extractScanFields('Name in Bangla: মোঃ রহিম'), { nameBn: 'মোঃ রহিম' });
  const a = scan.extractScanFields('Present Address: Dhaka\nPermanent Address: Gaibandha\nAddress: Generic');
  assert.equal(a.presentAddress, 'Dhaka');
  assert.equal(a.permanentAddress, 'Gaibandha');
  assert.equal(a.address, 'Generic');
  const b = scan.extractScanFields('বর্তমান ঠিকানা: ঢাকা\nস্থায়ী ঠিকানা: গাইবান্ধা');
  assert.equal(b.presentAddress, 'ঢাকা');
  assert.equal(b.permanentAddress, 'গাইবান্ধা');
  assert.equal(b.address, undefined);
});

/* (1) Stock Chrome: no TextDetector must not block the QR scan */
test('OCR fallback: scan proceeds without TextDetector, image retained', () => {
  assert.deepEqual(scan.ocrEngineFor({}), { engine: 'paste', langs: '', canScan: true });
  assert.equal(scan.ocrEngineFor({ textDetector: true }).engine, 'textdetector');
  assert.equal(scan.ocrEngineFor({ tesseract: true }).langs, 'ben+eng');
  assert.equal(plus.ocrPlan({}).canScan, true);
  assert.equal(plus.ocrPlan({}).engine, 'paste');
  // the old hard-block is gone; paste fallback + retained preview/download exist
  assert.doesNotMatch(scanSrc, /QR শুরু করা হয়নি/);
  assert.doesNotMatch(scanSrc, /if \(typeof TextDetector === 'undefined'\) \{ note/);
  for (const id of ['scan-consent', 'scan-preview', 'scan-download', 'scan-paste', 'scan-paste-run']) {
    assert.ok(scanSrc.includes(id), id);
  }
  assert.match(scanSrc, /showPasteFallback/);
  assert.match(scanSrc, /showRetained\(clean\.dataUrl/);
  // image is never sent to a server/free-lane OCR
  assert.doesNotMatch(scanSrc, /\/api\/(gemini|chat|ocr)/);
});

/* (2) Consent, deletion, EXIF strip, cancel race */
test('consent gate runs before any scan session is created', () => {
  const gate = scanSrc.indexOf('if (!consentBox.checked)');
  const post = scanSrc.indexOf("method: 'POST'");
  assert.ok(gate !== -1 && post !== -1 && gate < post);
  assert.match(scanSrc, /consentBox\.checked = false; \/\* one consent = one scan \*\//);
  assert.equal(plus.approvalPlan('scan', {}).ok, true);
});

test('client DELETE after download, before OCR; failure is retryable', () => {
  assert.match(scanSrc, /method: 'DELETE'/);
  const ready = scanSrc.indexOf('s.ready && s.image');
  const del = scanSrc.indexOf('deleteServer(myId, myTok).then', ready);
  const ocrCall = scanSrc.indexOf('ocr(image, myGen)', ready);
  assert.ok(ready !== -1 && del !== -1 && ocrCall !== -1 && del < ocrCall);
  assert.match(scanSrc, /queuePendingDelete\(pendingDeletes, id, tok\)/);
  // cancel/supersede races: generation checks + orphan/late-image deletion
  assert.match(scanSrc, /var myGen = \+\+scanGen/);
  assert.match(scanSrc, /if \(d && d\.id\) deleteServer\(d\.id, tok\)/);
  assert.match(scanSrc, /if \(s && s\.ready\) deleteServer\(myId, myTok\)/);
  assert.match(scanSrc, /if \(gen !== scanGen\) return;/);
});

function jpegWithExif() {
  const seg = (marker, payload) => {
    const len = payload.length + 2;
    return [0xFF, marker, (len >> 8) & 0xFF, len & 0xFF, ...payload];
  };
  const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
  return new Uint8Array([
    0xFF, 0xD8,
    ...seg(0xE0, ascii('JFIF\0')),                    // APP0 kept
    ...seg(0xE1, ascii('Exif\0\0GPSDATA')),          // APP1 EXIF/GPS dropped
    ...seg(0xFE, ascii('comment')),                  // COM dropped
    ...seg(0xDB, [0, 1, 2, 3]),                      // DQT kept
    0xFF, 0xDA, 0x00, 0x08, 1, 1, 0, 0, 0x3F, 0,     // SOS header
    0x11, 0x22, 0xFF, 0x00, 0x33,                    // scan data (stuffed FF)
    0xFF, 0xD9,
  ]);
}

test('EXIF/GPS strip: JPEG APP1/COM removed, image data preserved', () => {
  const input = jpegWithExif();
  const r = scan.stripImageMetadata(input);
  assert.equal(r.format, 'jpeg');
  assert.equal(r.stripped, true);
  const text = Buffer.from(r.bytes).toString('latin1');
  assert.ok(!text.includes('Exif'));
  assert.ok(!text.includes('GPSDATA'));
  assert.ok(!text.includes('comment'));
  assert.ok(text.includes('JFIF'));
  assert.equal(r.bytes[0], 0xFF); assert.equal(r.bytes[1], 0xD8);
  assert.equal(r.bytes[r.bytes.length - 2], 0xFF);
  assert.equal(r.bytes[r.bytes.length - 1], 0xD9);
  assert.ok(r.bytes.length < input.length);
});

test('EXIF strip: PNG eXIf/tEXt and WebP EXIF/XMP removed', () => {
  const chunk = (type, data) => {
    const len = data.length;
    return [(len >> 24) & 255, (len >> 16) & 255, (len >> 8) & 255, len & 255,
      ...[...type].map((c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0];
  };
  const png = new Uint8Array([
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
    ...chunk('IHDR', new Array(13).fill(0)),
    ...chunk('eXIf', [1, 2, 3]),
    ...chunk('tEXt', [...'GPS'].map((c) => c.charCodeAt(0))),
    ...chunk('IDAT', [9, 9]),
    ...chunk('IEND', []),
  ]);
  const rp = scan.stripImageMetadata(png);
  assert.equal(rp.format, 'png');
  const ptext = Buffer.from(rp.bytes).toString('latin1');
  assert.ok(!ptext.includes('eXIf') && !ptext.includes('tEXt') && !ptext.includes('GPS'));
  assert.ok(ptext.includes('IDAT') && ptext.includes('IEND'));

  const wchunk = (type, data) => {
    const pad = data.length % 2 ? [0] : [];
    return [...[...type].map((c) => c.charCodeAt(0)),
      data.length & 255, (data.length >> 8) & 255, 0, 0, ...data, ...pad];
  };
  const body = [
    ...wchunk('VP8X', [0x0C, 0, 0, 0, 0, 0, 0, 0, 0, 0]), // EXIF+XMP flags set
    ...wchunk('EXIF', [1, 2, 3]),
    ...wchunk('VP8 ', [7, 7, 7, 7]),
  ];
  const webp = new Uint8Array([
    ...[...'RIFF'].map((c) => c.charCodeAt(0)),
    (4 + body.length) & 255, ((4 + body.length) >> 8) & 255, 0, 0,
    ...[...'WEBP'].map((c) => c.charCodeAt(0)), ...body,
  ]);
  const rw = scan.stripImageMetadata(webp);
  assert.equal(rw.format, 'webp');
  const wtext = Buffer.from(rw.bytes).toString('latin1');
  assert.ok(!wtext.includes('EXIF'));
  assert.ok(wtext.includes('VP8 '));
  const riffSize = rw.bytes[4] | (rw.bytes[5] << 8) | (rw.bytes[6] << 16) | (rw.bytes[7] << 24);
  assert.equal(riffSize, rw.bytes.length - 8);

  const unknown = scan.stripImageMetadata(new Uint8Array([1, 2, 3]));
  assert.equal(unknown.stripped, false);
  assert.equal(unknown.format, 'unknown');
  // strip is applied to the downloaded image before retention/OCR
  assert.match(scanSrc, /stripDataUrl\(dataUrl\)/);
  assert.match(scanSrc, /stripImageMetadata\(parsed\.bytes\)/);
});
