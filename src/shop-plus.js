/* Research-ideas pack (clean-room, no copied code):
 * paper straighten, offline OCR plan, one-time QR expiry,
 * before/after slider, BD gov form patterns, approval gate. */
(function () {
  'use strict';
  /* --- BD government / Teletalk form patterns --- */
  var GOV_FIELDS = [
    { key: 'division', aliases: ['division', 'বিভাগ'] },
    { key: 'district', aliases: ['district', 'জেলা', 'home district'] },
    { key: 'upazila', aliases: ['upazila', 'thana', 'উপজেলা', 'থানা'] },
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
    { key: 'blood', aliases: ['blood group', 'রক্তের গ্রুপ'] },
    { key: 'holding', aliases: ['holding', 'holding no', 'holding number', 'হোল্ডিং', 'হোল্ডিং নম্বর', 'হোল্ডিং নং'] },
    { key: 'khatian', aliases: ['khatian', 'khatian no', 'khatian number', 'খতিয়ান', 'খতিয়ান নম্বর', 'খতিয়ান নং'] },
    { key: 'dag', aliases: ['dag', 'dag no', 'dag number', 'plot no', 'দাগ', 'দাগ নম্বর', 'দাগ নং'] },
    { key: 'mouza', aliases: ['mouza', 'mouja', 'মৌজা'] },
    { key: 'jlNo', aliases: ['jl no', 'j.l. no', 'jl number', 'জেএল নং', 'জে.এল. নং'] },
    { key: 'circle', aliases: ['circle', 'land office', 'সার্কেল', 'ভূমি অফিস'] },
    { key: 'union', aliases: ['union', 'paurashava', 'municipality', 'ইউনিয়ন', 'পৌরসভা'] }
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

  /* --- Choice fill planning (select / radio / checkbox) ---
   * Canonical planner for the shop form fill. shop.js owns the
   * synonym table (BrowserAgentShop.choiceMatches) and the in-page
   * filler; that filler is serialised into the page, so its
   * isPlaceholder/plan logic MUST mirror this section exactly
   * (same contract as the existing normChoice mirroring).
   *
   * Gov/Teletalk selects ship a placeholder like
   * <option value="-1" selected>Select District</option>. Treating
   * "-1" as a real manual choice made planSelect skip-existing and
   * the district never filled. A sentinel value (-1, or 0/empty
   * with placeholder text) or placeholder text at ANY value is
   * "nothing chosen yet", never an existing choice and never a
   * match target. A real option that merely has value "0" with a
   * real label (a district code) is NOT a placeholder. */
  function isPlaceholderOption(o) {
    if (!o) return true;
    var value = String(o.value == null ? '' : o.value).trim();
    var text = norm(o.text != null ? o.text : o.label);
    if (value === '-1') return true;
    if (!text && !value) return true;
    if (/^(-+|—|–|\.+)$/.test(text)) return true;
    if (/(^| )(select|choose|please select|please choose)( |$)/.test(text) ||
        /বেছে নিন|নির্বাচন করুন|নির্বাচন করুন|বাছাই করুন/.test(text)) return true;
    if ((value === '' || value === '0') && !text) return true;
    return false;
  }
  function choiceMatches(val, optValue, optLabel) {
    var shop = (typeof globalThis !== 'undefined' && globalThis.BrowserAgentShop) || null;
    if (shop && shop.choiceMatches) return shop.choiceMatches(val, optValue, optLabel);
    var p = norm(val);
    return !!p && (norm(optValue) === p || norm(optLabel) === p);
  }
  /* count = how many controls the caller will newly fill, so the
   * filled tally is honest (a 2-box checkbox group counts 2, a
   * radio/select counts 1, skip/no-match/ambiguous count 0). */
  function planSelect(options, profileVal) {
    var opts = options || [];
    var sel = opts.filter(function (o) { return o && o.selected; })[0] || opts[0];
    if (sel && !isPlaceholderOption(sel) &&
        (String(sel.value == null ? '' : sel.value).trim() ||
         String(sel.text == null ? '' : sel.text).trim())) {
      return { action: 'skip-existing', count: 0 };
    }
    var hits = [];
    opts.forEach(function (o, i) {
      if (!o || o.disabled || isPlaceholderOption(o)) return;
      if (choiceMatches(profileVal, o.value, o.text)) hits.push(i);
    });
    if (hits.length === 1) return { action: 'fill', index: hits[0], count: 1 };
    if (hits.length > 1) return { action: 'ambiguous', count: 0 };
    return { action: 'no-match', count: 0 };
  }
  function planChoiceGroup(options, profileVal, type) {
    var kind = (type && type.type) || type || 'radio';
    var opts = options || [];
    if (kind !== 'checkbox') {
      if (opts.some(function (o) { return o && o.checked; })) {
        return { action: 'skip-existing', count: 0 };
      }
      var rhits = [];
      opts.forEach(function (o, i) {
        if (!o || o.disabled) return;
        if (choiceMatches(profileVal, o.value, o.label)) rhits.push(i);
      });
      if (rhits.length === 1) return { action: 'fill', index: rhits[0], indices: rhits, count: 1 };
      if (rhits.length > 1) return { action: 'ambiguous', count: 0 };
      return { action: 'no-match', count: 0 };
    }
    /* Checkbox: profile may name several boxes ("Freedom Fighter,
     * Tribal" or an array). Fill every matching unchecked box,
     * never uncheck anything, and count only newly checked boxes;
     * an already-checked matching box does not block the rest. */
    var vals = Array.isArray(profileVal) ? profileVal
      : String(profileVal || '').split(/[,;|]/);
    vals = vals.map(function (v) { return String(v || '').trim(); }).filter(Boolean);
    if (!vals.length) return { action: 'no-match', count: 0 };
    var indices = [], alreadyChecked = 0;
    opts.forEach(function (o, i) {
      if (!o || o.disabled) return;
      var hit = vals.some(function (v) { return choiceMatches(v, o.value, o.label); });
      if (!hit) return;
      if (o.checked) alreadyChecked++; else indices.push(i);
    });
    if (indices.length) {
      return { action: 'fill', index: indices[0], indices: indices,
        count: indices.length, alreadyChecked: alreadyChecked };
    }
    if (alreadyChecked) return { action: 'skip-existing', count: 0, alreadyChecked: alreadyChecked };
    return { action: 'no-match', count: 0 };
  }
  /* --- Passport/photo crop: face-aware, never blind ---
   * With a face box, size/place the crop around the face (head
   * ~65% of crop height, ~12% headroom, face centred across).
   * Without one, do NOT silently centre-crop and call it done:
   * return an upper-biased centre plan flagged needsCheck with
   * Bengali guidance to verify the preview / re-centre the face.
   * shop.js processPhoto must call detectFaceBox + this plan
   * (falling back to its imagePlan only if this module is absent)
   * and surface `guidance` in its status note. */
  var PASSPORT_GUIDANCE_FACE = 'মুখ অনুযায়ী crop করা হয়েছে — preview-তে মুখ মাঝখানে ও পুরোটা দেখা যাচ্ছে কিনা যাচাই করুন।';
  var PASSPORT_GUIDANCE_CENTER = 'মুখ শনাক্ত হয়নি — মাঝখান ধরে crop করা হয়েছে, অন্ধভাবে বিশ্বাস করবেন না। preview দেখুন; মুখ কেটে গেলে মুখ মাঝখানে ও উপরের দিকে রেখে আবার ছবি দিন।';
  function passportCropPlan(srcW, srcH, targetW, targetH, face) {
    if (!(srcW > 0 && srcH > 0 && targetW > 0 && targetH > 0)) return null;
    var aspect = targetW / targetH;
    var cropW = Math.min(srcW, Math.round(srcH * aspect));
    var cropH = Math.round(cropW / aspect);
    if (cropH > srcH) { cropH = srcH; cropW = Math.round(cropH * aspect); }
    var f = null;
    if (face && isFinite(face.x) && isFinite(face.y) &&
        face.w > 0 && face.h > 0) {
      var fx = Math.max(0, Math.min(srcW, face.x));
      var fy = Math.max(0, Math.min(srcH, face.y));
      var fw = Math.min(face.w, srcW - fx), fh = Math.min(face.h, srcH - fy);
      if (fw > 0 && fh > 0) f = { x: fx, y: fy, w: fw, h: fh };
    }
    if (!f) {
      return { sx: Math.round((srcW - cropW) / 2),
        sy: Math.round((srcH - cropH) * 0.3),
        cropW: cropW, cropH: cropH, outW: targetW, outH: targetH,
        mode: 'center-guidance', needsCheck: true,
        guidance: PASSPORT_GUIDANCE_CENTER };
    }
    var wantH = f.h / 0.65, wantW = Math.max(wantH * aspect, f.w / 0.62);
    cropW = Math.max(1, Math.min(Math.round(wantW), srcW, Math.round(srcH * aspect)));
    cropH = Math.max(1, Math.min(Math.round(cropW / aspect), srcH));
    cropW = Math.max(1, Math.min(Math.round(cropH * aspect), srcW));
    var sx = Math.round(f.x + f.w / 2 - cropW / 2);
    var sy = Math.round(f.y - cropH * 0.12);
    sx = Math.max(0, Math.min(srcW - cropW, sx));
    sy = Math.max(0, Math.min(srcH - cropH, sy));
    var clipped = f.x < sx || f.y < sy ||
      f.x + f.w > sx + cropW || f.y + f.h > sy + cropH;
    return { sx: sx, sy: sy, cropW: cropW, cropH: cropH,
      outW: targetW, outH: targetH, mode: 'face',
      needsCheck: clipped, faceClipped: clipped,
      guidance: clipped
        ? 'মুখ crop-এর ধারে কেটে যাচ্ছে — মুখ থেকে একটু দূরে/মাঝখানে রেখে আবার ছবি দিন, preview যাচাই করুন।'
        : PASSPORT_GUIDANCE_FACE };
  }
  /* Local FaceDetector when the browser has one (stock Chrome may
   * not); largest face wins. Never throws, never uploads: any
   * failure is null and the caller uses centre guidance. */
  function detectFaceBox(source, DetectorCtor) {
    var Ctor = DetectorCtor ||
      (typeof globalThis !== 'undefined' && globalThis.FaceDetector);
    if (!Ctor || !source) return Promise.resolve(null);
    try {
      return Promise.resolve(new Ctor().detect(source)).then(function (faces) {
        var best = null;
        (faces || []).forEach(function (face) {
          var b = face && face.boundingBox;
          if (b && b.width > 0 && b.height > 0 &&
              (!best || b.width * b.height > best.w * best.h)) {
            best = { x: b.x, y: b.y, w: b.width, h: b.height };
          }
        });
        return best;
      }).catch(function () { return null; });
    } catch (e) { return Promise.resolve(null); }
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
    isPlaceholderOption: isPlaceholderOption, planSelect: planSelect,
    planChoiceGroup: planChoiceGroup, passportCropPlan: passportCropPlan,
    detectFaceBox: detectFaceBox,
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

  /* Passport crop guidance at pick time (not after a blind crop):
   * tell the operator to centre the face / check the preview. */
  var photoFile = $('shop-photo-file'), photoPreset = $('shop-photo-preset');
  function photoGuidance() {
    var status = $('shop-status');
    if (!status || !photoPreset) return;
    if (/passport|visa|stamp|square/.test(photoPreset.value || '')) {
      status.textContent = 'ছবিতে মুখ মাঝখানে ও উপরের দিকে রাখুন। ' +
        PASSPORT_GUIDANCE_CENTER;
    }
  }
  if (photoFile) photoFile.addEventListener('change', photoGuidance);
  if (photoPreset) photoPreset.addEventListener('change', photoGuidance);
  /* Paper straighten UI */
  var btn = $('paper-straighten');
  if (!btn) return;
  function note(m) { var e = $('paper-status'); if (e) e.textContent = m; }
  /* PIN lock (shop.js) covers the paper scan too: the preview /
   * download are customer documents. A run finishing WHILE locked
   * stays hidden (stashed for unlock), never un-hides itself. */
  var paperLocked = !!globalThis.__baShopProfilesLocked;
  function applyPaperLock() {
    ['paper-preview', 'paper-download'].forEach(function (id) {
      var el = $(id); if (!el || !el.dataset) return;
      if (paperLocked) {
        if (!el.hidden) el.dataset.baLockHidden = '1';
        el.hidden = true;
      } else if (el.dataset.baLockHidden) {
        delete el.dataset.baLockHidden;
        el.hidden = false;
      }
    });
    btn.disabled = paperLocked;
    if (paperFile) paperFile.disabled = paperLocked;
  }
  document.addEventListener('ba-shop-lock-change', function (e) {
    paperLocked = !!(e && e.detail && e.detail.locked);
    applyPaperLock();
  });
  /* Stale guard: a new paper file invalidates the old download. */
  var paperFile = $('paper-file');
  if (paperFile) paperFile.addEventListener('change', function () {
    var dl = $('paper-download'), prev = $('paper-preview');
    if (dl) { dl.hidden = true; dl.removeAttribute('href'); }
    if (prev) { prev.hidden = true; prev.removeAttribute('src'); }
    if (dl && dl.dataset) delete dl.dataset.baLockHidden;
    if (prev && prev.dataset) delete prev.dataset.baLockHidden;
  });
  applyPaperLock();
  btn.addEventListener('click', function () {
    if (paperLocked || globalThis.__baShopProfilesLocked) {
      note('🔒 Lock করা — আগে PIN দিয়ে unlock করুন।'); return;
    }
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
        var lockedNow = paperLocked || !!globalThis.__baShopProfilesLocked;
        var prev = $('paper-preview');
        if (blob && prev) {
          prev.src = URL.createObjectURL(blob);
          prev.hidden = lockedNow;
          if (lockedNow && prev.dataset) prev.dataset.baLockHidden = '1';
        }
        var dl = $('paper-download');
        if (dl && blob) {
          dl.href = URL.createObjectURL(blob); dl.download = 'paper-scan.jpg';
          dl.hidden = lockedNow;
          if (lockedNow && dl.dataset) dl.dataset.baLockHidden = '1';
        }
        if (lockedNow) {
          note('🔒 Lock হয়ে গেছে — কাগজের ছবি লুকানো আছে, unlock করলে দেখা/নামানো যাবে।');
          return;
        }
        var plan = ocrPlan({ tesseract: typeof Tesseract !== 'undefined', textDetector: typeof TextDetector !== 'undefined' });
        note('✓ কাগজ সোজা হয়েছে। ' + plan.note);
      }, 'image/jpeg', 0.92);
      if (bmp.close) bmp.close();
    }).catch(function () { note('ছবি পড়া যায়নি (HEIC হলে JPG করে আনুন)।'); });
  });
})();
