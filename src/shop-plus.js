/* Research-ideas pack (clean-room, no copied code):
 * paper straighten, offline OCR plan, one-time QR expiry,
 * before/after slider, BD gov form patterns, approval gate. */
(function () {
  'use strict';
  /* --- BD government / Teletalk form patterns --- */
  var GOV_FIELDS = [
    { key: 'division', aliases: ['division', 'বিভাগ'] },
    { key: 'permanentAddress', aliases: ['permanent address', 'স্থায়ী ঠিকানা'] },
    { key: 'presentAddress', aliases: ['present address', 'বর্তমান ঠিকানা'] },
    { key: 'quota', aliases: ['quota', 'কোটা'] },
    { key: 'sscRoll', aliases: ['ssc roll', 'ssc/dakhil roll'] },
    { key: 'sscReg', aliases: ['ssc registration', 'ssc reg'] },
    { key: 'sscBoard', aliases: ['ssc board', 'ssc/dakhil board'] },
    { key: 'sscYear', aliases: ['ssc passing year', 'ssc year'] },
    { key: 'sscGpa', aliases: ['ssc gpa', 'ssc result'] },
    { key: 'hscRoll', aliases: ['hsc roll', 'hsc/alim roll'] },
    { key: 'hscReg', aliases: ['hsc registration', 'hsc reg'] },
    { key: 'hscBoard', aliases: ['hsc board', 'hsc/alim board'] },
    { key: 'hscYear', aliases: ['hsc passing year', 'hsc year'] },
    { key: 'hscGpa', aliases: ['hsc gpa', 'hsc result'] },
    { key: 'birthReg', aliases: ['birth registration', 'জন্ম নিবন্ধন'] },
    { key: 'marital', aliases: ['marital status', 'বৈবাহিক অবস্থা'] },
    { key: 'blood', aliases: ['blood group', 'রক্তের গ্রুপ'] }
  ];
  function norm(s) { return String(s || '').toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim(); }
  function matchGovField(desc) {
    var shop = (typeof globalThis !== 'undefined' && globalThis.BrowserAgentShop) || null;
    if (shop && shop.isHumanStopField && shop.isHumanStopField(desc)) return null;
    var d = desc || {};
    /* Descriptor separation: label/name/id first; placeholder is a
     * hint judged separately, only as a fallback (never joined, so
     * label "SSC" + placeholder "Roll" cannot invent "ssc roll",
     * and a placeholder example cannot override the label). */
    function bestIn(text) {
      var best = null, len = 0;
      GOV_FIELDS.forEach(function (f) { f.aliases.forEach(function (a) {
        var na = norm(a); if (na && text.indexOf(na) !== -1 && na.length > len) { best = f.key; len = na.length; }
      }); });
      return best;
    }
    return bestIn(norm([d.label, d.name, d.id].join(' '))) ||
      bestIn(norm(d.placeholder));
  }
  /* --- Approval gate: one clear Bengali confirm before consequential acts --- */
  function approvalPlan(action, detail) {
    var d = detail || {};
    var titles = { fill: 'ফর্মে তথ্য বসানো হবে', upload: 'ছবি বাইরের site-এ যাবে',
      scan: 'ফোন scan শুরু হবে — ছবি server হয়ে এই computer-এ আসবে, নামার পর server-এর কপি মুছে দেওয়ার অনুরোধ যাবে',
      scanApply: 'স্ক্যানের তথ্য ফর্মে বসবে', submit: 'Submit মানুষ নিজে করবে', delete: 'তথ্য মুছে যাবে' };
    if (!titles[action]) return { ok: false, error: 'অজানা কাজ' };
    if (action === 'submit') return { ok: false, humanOnly: true, error: titles[action] + ' — extension submit করবে না।' };
    var lines = [titles[action]];
    if (d.host) lines.push('সাইট: ' + d.host);
    if (d.customer) lines.push('কাস্টমার: ' + d.customer);
    if (d.sites) lines.push(d.sites.map(function (s) { return '• ' + s; }).join('\n'));
    lines.push('ঠিক থাকলে OK চাপুন।');
    return { ok: true, message: lines.join('\n') };
  }
  /* --- One-time QR: 2-minute expiry, single use --- */
  var QR_TTL_MS = 2 * 60 * 1000;
  function qrState(createdAt, now, used) {
    if (used) return { state: 'used', leftMs: 0 };
    var left = QR_TTL_MS - (now - createdAt);
    return left <= 0 ? { state: 'expired', leftMs: 0 } : { state: 'waiting', leftMs: left };
  }
  /* --- OCR plan: Tesseract if bundled, else TextDetector, else paste.
   * Stock Chrome has no TextDetector: that must NEVER block the QR scan.
   * The image still arrives, is kept (preview/download, EXIF stripped),
   * and the operator pastes the text for local field extraction. --- */
  function ocrPlan(env) {
    var e = env || {};
    if (e.tesseract) return { engine: 'tesseract', langs: 'ben+eng', offline: true, canScan: true,
      note: 'Offline বাংলা+English OCR (Tesseract) — ছবি computer-এর বাইরে যাবে না।' };
    if (e.textDetector) return { engine: 'textdetector', langs: 'auto', offline: true, canScan: true,
      note: 'Browser-এর built-in OCR — ছবি বাইরে যাবে না।' };
    return { engine: 'paste', langs: '', offline: true, canScan: true,
      note: 'এই browser-এ built-in OCR নেই, তবু QR scan চলবে — ছবি এই computer-এ থাকবে (preview/download), লেখা paste করলেই তথ্য বের হবে।' };
  }
  /* --- Paper straighten: bright-paper quad from grayscale --- */
  function findPaperCorners(gray, w, h) {
    if (!gray || !(w > 8 && h > 8) || gray.length < w * h) return null;
    var hist = new Array(256).fill(0), i;
    for (i = 0; i < w * h; i++) hist[gray[i]]++;
    var total = w * h, acc = 0, thresh = 160;
    for (i = 0; i < 256; i++) { acc += hist[i]; if (acc > total * 0.72) { thresh = Math.max(90, i); break; } }
    var tl = null, tr = null, br = null, bl = null, count = 0;
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      if (gray[y * w + x] < thresh) continue;
      count++;
      var s = x + y, d = x - y;
      if (!tl || s < tl.s) tl = { x: x, y: y, s: s };
      if (!br || s > br.s) br = { x: x, y: y, s: s };
      if (!tr || d > tr.d) tr = { x: x, y: y, d: d };
      if (!bl || d < bl.d) bl = { x: x, y: y, d: d };
    }
    if (count < total * 0.15 || count > total * 0.97) return null;
    var pts = [tl, tr, br, bl].map(function (p) { return { x: p.x, y: p.y }; });
    var area = Math.abs(pts.reduce(function (a, p, j) {
      var q = pts[(j + 1) % 4]; return a + p.x * q.y - q.x * p.y;
    }, 0)) / 2;
    if (area < total * 0.12) return null;
    return pts;
  }
  /* Perspective warp via per-pixel inverse bilinear quad mapping. */
  function warpQuad(src, sw, sh, corners, outW, outH) {
    if (!src || !corners || corners.length !== 4) return null;
    var out = new Uint8ClampedArray(outW * outH * 4);
    function lerp(a, b, t) { return a + (b - a) * t; }
    for (var y = 0; y < outH; y++) {
      var v = outH === 1 ? 0 : y / (outH - 1);
      var lx = lerp(corners[0].x, corners[3].x, v), ly = lerp(corners[0].y, corners[3].y, v);
      var rx = lerp(corners[1].x, corners[2].x, v), ry = lerp(corners[1].y, corners[2].y, v);
      for (var x = 0; x < outW; x++) {
        var u = outW === 1 ? 0 : x / (outW - 1);
        var sx = Math.round(lerp(lx, rx, u)), sy = Math.round(lerp(ly, ry, u));
        sx = Math.max(0, Math.min(sw - 1, sx)); sy = Math.max(0, Math.min(sh - 1, sy));
        var si = (sy * sw + sx) * 4, di = (y * outW + x) * 4;
        out[di] = src[si]; out[di + 1] = src[si + 1]; out[di + 2] = src[si + 2]; out[di + 3] = 255;
      }
    }
    return out;
  }
  /* Before/after slider clip percent, clamped. */
  function sliderClip(pct) { return Math.max(0, Math.min(100, Number(pct) || 0)); }

  var api = { GOV_FIELDS: GOV_FIELDS, matchGovField: matchGovField, approvalPlan: approvalPlan,
    QR_TTL_MS: QR_TTL_MS, qrState: qrState, ocrPlan: ocrPlan,
    findPaperCorners: findPaperCorners, warpQuad: warpQuad, sliderClip: sliderClip };
  if (typeof globalThis !== 'undefined') globalThis.BrowserAgentShopPlus = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document === 'undefined') return;
  var $ = function (id) { return document.getElementById(id); };
  /* Slider wiring (photoclear before/after) */
  var slider = $('pc-slider');
  if (slider) slider.addEventListener('input', function () {
    var after = $('pc-after');
    if (after) after.style.clipPath = 'inset(0 ' + (100 - sliderClip(slider.value)) + '% 0 0)';
  });
  /* Paper straighten UI */
  var btn = $('paper-straighten');
  if (!btn) return;
  function note(m) { var e = $('paper-status'); if (e) e.textContent = m; }
  /* Stale guard: a new paper file invalidates the old download. */
  var paperFile = $('paper-file');
  if (paperFile) paperFile.addEventListener('change', function () {
    var dl = $('paper-download'), prev = $('paper-preview');
    if (dl) { dl.hidden = true; dl.removeAttribute('href'); }
    if (prev) { prev.hidden = true; prev.removeAttribute('src'); }
  });
  btn.addEventListener('click', function () {
    var f = $('paper-file').files[0];
    if (!f) { note('আগে কাগজের ছবি বেছে নিন।'); return; }
    note('কাগজ খুঁজে সোজা করা হচ্ছে… ছবি computer-এর বাইরে যাচ্ছে না।');
    createImageBitmap(f).then(function (bmp) {
      var scale = Math.min(1, 900 / Math.max(bmp.width, bmp.height));
      var w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
      var c = document.createElement('canvas'); c.width = w; c.height = h;
      var ctx = c.getContext('2d'); ctx.drawImage(bmp, 0, 0, w, h);
      var img = ctx.getImageData(0, 0, w, h), gray = new Uint8Array(w * h);
      for (var i = 0; i < w * h; i++) gray[i] = (img.data[i * 4] * 0.3 + img.data[i * 4 + 1] * 0.59 + img.data[i * 4 + 2] * 0.11) | 0;
      var corners = findPaperCorners(gray, w, h);
      if (!corners) { note('কাগজের ধার পাওয়া যায়নি — গাঢ় পেছনে, পুরো কাগজ দেখা যায় এমন ছবি দিন।'); return; }
      var outW = 900, outH = Math.round(900 * 1.414);
      var warped = warpQuad(img.data, w, h, corners, outW, outH);
      var oc = document.createElement('canvas'); oc.width = outW; oc.height = outH;
      oc.getContext('2d').putImageData(new ImageData(warped, outW, outH), 0, 0);
      oc.toBlob(function (blob) {
        var prev = $('paper-preview');
        if (blob && prev) { prev.src = URL.createObjectURL(blob); prev.hidden = false; }
        var dl = $('paper-download');
        if (dl && blob) { dl.href = URL.createObjectURL(blob); dl.download = 'paper-scan.jpg'; dl.hidden = false; }
        var plan = ocrPlan({ tesseract: typeof Tesseract !== 'undefined', textDetector: typeof TextDetector !== 'undefined' });
        note('✓ কাগজ সোজা হয়েছে। ' + plan.note);
      }, 'image/jpeg', 0.92);
      if (bmp.close) bmp.close();
    }).catch(function () { note('ছবি পড়া যায়নি (HEIC হলে JPG করে আনুন)।'); });
  });
})();
