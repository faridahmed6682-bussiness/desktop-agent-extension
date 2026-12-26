import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

/* Re-audit P1-1 probes: EXIF strip must not be bypassable by JPEG
 * fill bytes, an APP1 between scans, trailing data, or a malformed
 * container. Parse failure = stripped:false + original bytes, so
 * stripDataUrl falls through to the canvas re-encode; never a
 * verbatim tail or a truncated image labelled stripped. */

const require = createRequire(import.meta.url);
const scan = require('../src/scan.js');
const scanSrc = readFileSync(new URL('../src/scan.js', import.meta.url), 'utf8');

const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
const seg = (marker, payload, fills = 0) => {
  const len = payload.length + 2;
  return [0xFF, ...new Array(fills).fill(0xFF), marker, (len >> 8) & 0xFF, len & 0xFF, ...payload];
};
const SOS = [0xFF, 0xDA, 0x00, 0x08, 1, 1, 0, 0, 0x3F, 0];
const EOI = [0xFF, 0xD9];
const text = (r) => Buffer.from(r.bytes).toString('latin1');
const validJpeg = (middle = []) => new Uint8Array([
  0xFF, 0xD8,
  ...seg(0xE0, ascii('JFIF\0')),
  ...middle,
  ...seg(0xDB, [0, 1, 2, 3]),
  ...SOS, 0x11, 0xFF, 0x00, 0x22, 0xFF, 0xD0, 0x33, // stuffed FF + restart
  ...EOI,
]);

test('P1-1: JPEG fill bytes before APP1/COM do not smuggle EXIF past the strip', () => {
  for (const fills of [1, 2, 8]) {
    const r = scan.stripImageMetadata(validJpeg([
      ...seg(0xE1, ascii('Exif\0\0GPSDATA'), fills),
      ...seg(0xFE, ascii('comment'), fills),
      ...seg(0xED, ascii('GPSDATA'), fills),
    ]));
    assert.equal(r.format, 'jpeg', `fills=${fills}`);
    assert.equal(r.stripped, true, `fills=${fills}`);
    assert.ok(!text(r).includes('Exif'), `fills=${fills}`);
    assert.ok(!text(r).includes('GPSDATA'), `fills=${fills}`);
    assert.ok(!text(r).includes('comment'), `fills=${fills}`);
    assert.ok(text(r).includes('JFIF'), `fills=${fills}`);
    assert.deepEqual([...r.bytes.subarray(-2)], EOI);
  }
  // fill bytes before a KEPT segment / SOS / EOI: normalized, still stripped
  const kept = new Uint8Array([
    0xFF, 0xD8, ...seg(0xE0, ascii('JFIF\0'), 3),
    0xFF, 0xFF, 0xFF, ...SOS.slice(1), 0x11, 0xFF, 0xFF, 0xFF, 0xD9,
  ]);
  const rk = scan.stripImageMetadata(kept);
  assert.equal(rk.stripped, true);
  assert.ok(text(rk).includes('JFIF'));
  assert.deepEqual([...rk.bytes.subarray(-2)], EOI);
  assert.ok(![...rk.bytes].some((b, i, a) => b === 0xFF && a[i + 1] === 0xFF), 'fill bytes normalized away');
});

test('P1-1: APP1 between scans (progressive JPEG) is dropped, both scans kept', () => {
  const input = new Uint8Array([
    0xFF, 0xD8, ...seg(0xE0, ascii('JFIF\0')),
    ...SOS, 0x11, 0xFF, 0x00, 0x22,                 // scan 1 (stuffed FF)
    ...seg(0xE1, ascii('Exif\0\0GPSDATA'), 2),      // APP1 between scans, fill bytes
    ...seg(0xC4, [9, 9]),                            // DHT kept
    ...SOS, 0x33, 0xFF, 0xD3, 0x44,                 // scan 2 (restart marker)
    ...EOI,
  ]);
  const r = scan.stripImageMetadata(input);
  assert.equal(r.stripped, true);
  assert.ok(!text(r).includes('Exif') && !text(r).includes('GPSDATA'));
  assert.ok(text(r).includes('JFIF'));
  assert.equal([...r.bytes].filter((b, i, a) => b === 0xFF && a[i + 1] === 0xDA).length, 2, 'both SOS kept');
});

test('P1-1: trailing bytes after EOI are dropped, not kept verbatim', () => {
  const input = new Uint8Array([...validJpeg(), ...seg(0xE1, ascii('Exif\0\0GPSDATA')), ...ascii('GPSDATA')]);
  const r = scan.stripImageMetadata(input);
  assert.equal(r.stripped, true);
  assert.ok(!text(r).includes('GPSDATA'));
  assert.deepEqual([...r.bytes.subarray(-2)], EOI);
});

test('P1-1: JPEG parse failure => stripped:false + original bytes (canvas path), never verbatim/truncated', () => {
  const cases = {
    'garbage at segment boundary before APP1': [0xFF, 0xD8, 0x00, ...seg(0xE1, ascii('Exif\0\0GPSDATA')), ...SOS, 0x11, ...EOI],
    'APP1 length beyond EOF': [0xFF, 0xD8, 0xFF, 0xE1, 0xFF, 0xFF, ...ascii('Exif\0\0GPSDATA')],
    'segment length < 2': [0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x01, ...ascii('GPSDATA')],
    'truncated segment header': [0xFF, 0xD8, 0xFF, 0xE1, 0x00],
    'fill bytes then EOF': [0xFF, 0xD8, 0xFF, 0xFF, 0xFF],
    'stuffed FF00 in header': [0xFF, 0xD8, 0xFF, 0x00, ...seg(0xE1, ascii('GPSDATA')), ...SOS, 0x11, ...EOI],
    'nested SOI': [0xFF, 0xD8, 0xFF, 0xD8, ...SOS, 0x11, ...EOI],
    'EOF before SOS': [0xFF, 0xD8, ...seg(0xE0, ascii('JFIF\0'))],
    'EOI with no scan': [0xFF, 0xD8, ...seg(0xE0, ascii('JFIF\0')), ...EOI],
    'EOF inside scan, no EOI': [0xFF, 0xD8, ...seg(0xE0, ascii('JFIF\0')), ...SOS, 0x11, 0x22],
    'SOI only': [0xFF, 0xD8],
  };
  for (const [name, bytes] of Object.entries(cases)) {
    const input = new Uint8Array(bytes);
    const r = scan.stripImageMetadata(input);
    assert.equal(r.format, 'jpeg', name);
    assert.equal(r.stripped, false, name);
    assert.deepEqual([...r.bytes], [...input], `${name}: original bytes, not a partial/truncated strip`);
  }
});

const pngChunk = (type, data, declaredLen = data.length) => [
  (declaredLen >> 24) & 255, (declaredLen >> 16) & 255, (declaredLen >> 8) & 255, declaredLen & 255,
  ...ascii(type), ...data, 0, 0, 0, 0,
];
const PNG_SIG = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
const validPng = (middle = []) => new Uint8Array([
  ...PNG_SIG,
  ...pngChunk('IHDR', new Array(13).fill(0)),
  ...middle,
  ...pngChunk('IDAT', [9, 9]),
  ...pngChunk('IEND', []),
]);

test('P1-1: PNG parse failure => stripped:false + original; trailing after IEND dropped', () => {
  const ok = scan.stripImageMetadata(new Uint8Array([...validPng(), ...pngChunk('eXIf', ascii('GPSDATA'))]));
  assert.equal(ok.stripped, true);
  assert.ok(!text(ok).includes('GPSDATA') && text(ok).includes('IEND'));

  const cases = {
    'truncated eXIf chunk': [...PNG_SIG, ...pngChunk('IHDR', new Array(13).fill(0)), ...pngChunk('eXIf', ascii('GPS'), 9999)],
    'missing IEND': [...PNG_SIG, ...pngChunk('IHDR', new Array(13).fill(0)), ...pngChunk('IDAT', [9, 9])],
    'no IDAT': [...PNG_SIG, ...pngChunk('IHDR', new Array(13).fill(0)), ...pngChunk('IEND', [])],
    'first chunk not IHDR': [...PNG_SIG, ...pngChunk('eXIf', ascii('GPSDATA')), ...pngChunk('IDAT', [9]), ...pngChunk('IEND', [])],
    'signature only': [...PNG_SIG],
  };
  for (const [name, bytes] of Object.entries(cases)) {
    const input = new Uint8Array(bytes);
    const r = scan.stripImageMetadata(input);
    assert.equal(r.format, 'png', name);
    assert.equal(r.stripped, false, name);
    assert.deepEqual([...r.bytes], [...input], `${name}: original bytes, not truncated output`);
  }
});

const webpChunk = (type, data, declaredSize = data.length) => [
  ...ascii(type),
  declaredSize & 255, (declaredSize >> 8) & 255, (declaredSize >> 16) & 255, (declaredSize >> 24) & 255,
  ...data, ...(data.length % 2 ? [0] : []),
];
const webp = (body, riffSize = 4 + body.length) => new Uint8Array([
  ...ascii('RIFF'),
  riffSize & 255, (riffSize >> 8) & 255, (riffSize >> 16) & 255, (riffSize >> 24) & 255,
  ...ascii('WEBP'), ...body,
]);
const VP8X = webpChunk('VP8X', [0x0C, 0, 0, 0, 0, 0, 0, 0, 0, 0]); // EXIF+XMP flags
const VP8 = webpChunk('VP8 ', [7, 7, 7, 7]);

test('P1-1: WebP parse failure => stripped:false + original; trailing after RIFF dropped', () => {
  const okBody = [...VP8X, ...webpChunk('EXIF', ascii('GPS')), ...VP8];
  const ok = scan.stripImageMetadata(new Uint8Array([...webp(okBody), ...webpChunk('EXIF', ascii('GPSDATA'))]));
  assert.equal(ok.stripped, true);
  assert.ok(!text(ok).includes('EXIF') && !text(ok).includes('GPSDATA') && text(ok).includes('VP8 '));
  assert.equal(ok.bytes[4] | (ok.bytes[5] << 8), ok.bytes.length - 8, 'RIFF size recomputed');

  const cases = {
    'truncated EXIF chunk (size beyond RIFF)': webp([...VP8X, ...webpChunk('EXIF', ascii('GPS'), 9999), ...VP8]),
    'RIFF size beyond file': webp([...VP8X, ...VP8], 9999),
    'incomplete chunk header': webp([...VP8X, ...VP8, 0x45, 0x58]),
    'no image chunk': webp([...VP8X, ...webpChunk('EXIF', ascii('GPS'))]),
    'malformed VP8X size': webp([...webpChunk('VP8X', [0x0C, 0, 0]), ...VP8]),
    'header only': webp([]),
  };
  for (const [name, input] of Object.entries(cases)) {
    const r = scan.stripImageMetadata(input);
    assert.equal(r.format, 'webp', name);
    assert.equal(r.stripped, false, name);
    assert.deepEqual([...r.bytes], [...input], `${name}: original bytes, not clamped/truncated output`);
  }
});

test('P1-1: stripped:false falls through to canvas re-encode in stripDataUrl', () => {
  const fn = scanSrc.slice(scanSrc.indexOf('function stripDataUrl'));
  const body = fn.slice(0, fn.indexOf('\n  function ocr'));
  assert.match(body, /if \(r\.stripped\) return Promise\.resolve/);
  const canvasAt = body.indexOf('createImageBitmap');
  assert.ok(canvasAt > body.indexOf('if (r.stripped)'), 'canvas path after the stripped check');
  assert.match(body, /toDataURL\('image\/jpeg'/);
  // canvas failure keeps the original preview-only: no download offered
  assert.match(body, /exifStripped: false/);
  assert.match(scanSrc, /else downloadLink\.hidden = true/);
});
