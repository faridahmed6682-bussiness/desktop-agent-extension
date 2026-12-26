/* Phone scan -> desktop: QR session on Website Builder server,
 * phone uploads one photo, OCR here, REVIEW before any fill,
 * client explicitly DELETEs the server session right after download.
 *
 * Stock Chrome has no TextDetector (Shape Detection is flag-gated) and
 * no Tesseract bundle ships in this extension, so OCR absence must
 * NEVER hard-block the QR scan: the photo still arrives, its EXIF/GPS
 * metadata is stripped here before any onward use, the stripped image
 * is kept on screen (preview + download, never lost), and the operator
 * pastes the document text for local field extraction. If a Tesseract
 * bundle (ben+eng) or TextDetector is present, it is used instead.
 * The scanned image is never sent to a server/free-lane OCR. */
(function () {
  'use strict';
  var SERVER = 'https://website-builder-agent-1vp3.onrender.com';

  function hasBangla(s) { return /[\u0980-\u09FF]/.test(String(s || '')); }
  /* Bangla-name values only: Bangla script, no Latin letters. */
  function isBanglaNameValue(s) {
    var v = String(s || '').trim();
    return !!v && hasBangla(v) && !/[A-Za-z]/.test(v);
  }
  function bnDigits(s) {
    return String(s || '').replace(/[০-৯]/g, function (c) { return String('০১২৩৪৫৬৭৮৯'.indexOf(c)); });
  }
  /* OCR engine choice. canScan is always true: paste fallback included. */
  function ocrEngineFor(env) {
    var e = env || {};
    if (e.tesseract) return { engine: 'tesseract', langs: 'ben+eng', canScan: true };
    if (e.textDetector) return { engine: 'textdetector', langs: 'auto', canScan: true };
    return { engine: 'paste', langs: '', canScan: true };
  }

  /* Insert line breaks before known labels so inline OCR text
   * ("নাম: X পিতার নাম: Y") parses line-by-line. The generic নাম split
   * must not fire inside পিতার নাম / মাতার নাম. */
  function splitLabels(t) {
    var out = String(t || '').replace(
      /\s+(?=(?:father(?:'s)? name|mother(?:'s)? name|পিতার নাম|মাতার নাম|present address|permanent address|current address|বর্তমান ঠিকানা|স্থায়ী ঠিকানা|name in bangla|name in bengali|bangla name|bengali name|বাংলা নাম|name in english|english name|নাম \(english\)|নাম \(বাংলা\)|ইংরেজি নাম)\s*[:：])/gi,
      '\n');
    out = out.replace(/\s+(নাম\s*[:：])/g, function (m, g, offset, whole) {
      var before = whole.slice(Math.max(0, offset - 12), offset);
      return /(পিতার|মাতার)\s*$/.test(before) ? m : '\n' + g;
    });
    return out;
  }

  function cleanVal(v) { return String(v || '').trim().replace(/\s+/g, ' ').replace(/[,;]+$/, ''); }

  /* Extract fields from OCR/pasted text. Father/mother/present/permanent
   * lines are classified FIRST and exclusively, so a father's name can
   * never land in nameBn (the old unanchored নাম regex matched inside
   * "পিতার নাম:"). Generic নাম/Name routes by script: Bangla -> nameBn,
   * Latin -> name. An explicit Bangla-name label with a Latin value is
   * dropped rather than filled into the Bangla field. */
  function extractScanFields(text) {
    var t = splitLabels(bnDigits(text)), out = {};
    var shop = (typeof globalThis !== 'undefined' && globalThis.BrowserAgentShop) || null;
    if (shop && shop.extractFieldsFromText) Object.assign(out, shop.extractFieldsFromText(t));
    var birth = t.match(/(?:birth registration|জন্ম নিবন্ধন)[^\d]{0,20}(\d{17})/i);
    if (birth) { out.birthReg = birth[1]; if (out.nid === birth[1]) delete out.nid; }
    t.split(/\r?\n/).forEach(function (rawLine) {
      var line = rawLine.trim();
      if (!line) return;
      var m;
      if ((m = line.match(/^(?:(?:father(?:'s)? name|পিতার নাম)\s*[:：]?\s*|(?:father|পিতা)\s*[:：]\s*)(.{2,60})$/i))) {
        if (!out.father) out.father = cleanVal(m[1]); return;
      }
      if ((m = line.match(/^(?:(?:mother(?:'s)? name|মাতার নাম)\s*[:：]?\s*|(?:mother|মাতা)\s*[:：]\s*)(.{2,60})$/i))) {
        if (!out.mother) out.mother = cleanVal(m[1]); return;
      }
      if ((m = line.match(/^(?:present address|current address|বর্তমান ঠিকানা)\s*[:：]?\s*(.{4,120})$/i))) {
        if (!out.presentAddress) out.presentAddress = cleanVal(m[1]); return;
      }
      if ((m = line.match(/^(?:permanent address|স্থায়ী ঠিকানা)\s*[:：]?\s*(.{4,120})$/i))) {
        if (!out.permanentAddress) out.permanentAddress = cleanVal(m[1]); return;
      }
      if ((m = line.match(/^(?:name in english|english name|name \(english\)|নাম \(english\)|ইংরেজি নাম|নাম ইংরেজিতে)\s*[:：]?\s*(.{2,60})$/i))) {
        /* "নাম (English):" is the English name, never nameBn; a Bangla
         * value under an English label is dropped, not rerouted. */
        var ev = cleanVal(m[1]);
        if (/[A-Za-z]/.test(ev) && !hasBangla(ev) && !out.name) out.name = ev;
        return;
      }
      if ((m = line.match(/^(?:name in bangla|name in bengali|bangla name|bengali name|বাংলা নাম|নাম \(বাংলা\))\s*[:：]?\s*(.{2,60})$/i))) {
        var bv = cleanVal(m[1]);
        if (isBanglaNameValue(bv) && !out.nameBn) out.nameBn = bv;
        return;
      }
      if ((m = line.match(/^(?:name|full name|applicant name|নাম|আবেদনকারীর নাম)\s*[:：]\s*(.{2,60})$/i))) {
        var nv = cleanVal(m[1]);
        if (isBanglaNameValue(nv)) { if (!out.nameBn) out.nameBn = nv; }
        else if (/[A-Za-z]/.test(nv) && !hasBangla(nv) && !out.name) out.name = nv;
        return;
      }
      if ((m = line.match(/^(?:district|জেলা)\s*[:：]?\s*([^,]{2,40})$/i))) {
        if (!out.district) out.district = cleanVal(m[1]); return;
      }
      if ((m = line.match(/^(?:upazila|thana|উপজেলা|থানা)\s*[:：]?\s*([^,]{2,40})$/i))) {
        if (!out.upazila) out.upazila = cleanVal(m[1]); return;
      }
      if ((m = line.match(/^(?:address|ঠিকানা)\s*[:：]?\s*(.{4,120})$/i))) {
        if (!out.address) out.address = cleanVal(m[1]); return;
      }
    });
    return out;
  }

  /* ---- EXIF/GPS metadata strip (pure bytes, no re-encode) ----
   * JPEG: drop APP1 (Exif/XMP), APP13 (Photoshop IRB), COM segments.
   * PNG: drop eXIf / tEXt / iTXt / zTXt chunks.
   * WebP: drop EXIF / XMP chunks, clear VP8X feature flags.
   * Fail closed (re-audit P1-1): ANY parse failure -- garbage at a
   * segment boundary, bad/truncated length, missing SOS/EOI, IEND or
   * image chunk -- returns the ORIGINAL bytes with stripped=false so
   * the caller canvas re-encodes instead of trusting the bytes. An
   * unparsed tail is never appended verbatim and a truncated image
   * is never returned as stripped: both let EXIF/GPS ride through
   * while claiming success. Trailing bytes after EOI / IEND / the
   * RIFF end are dropped, not kept. */
  function stripImageMetadata(input) {
    var bytes = input instanceof Uint8Array ? input : new Uint8Array(input || []);
    function done(out, stripped, format) { return { bytes: out, stripped: stripped, format: format }; }
    function fail(format) { return done(bytes, false, format); }
    function join(parts, total) {
      var out = new Uint8Array(total), at = 0;
      parts.forEach(function (part) { out.set(part, at); at += part.length; });
      return out;
    }
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xD8) {
      var parts = [bytes.subarray(0, 2)], total = 2, i = 2, sawScan = false;
      for (;;) {
        /* A marker is 0xFF, then ANY number of 0xFF fill bytes, then a
         * non-zero marker code. Reading only bytes[i+1] misreads
         * FF FF E1 as marker 0xFF, derails the parse, and the APP1
         * EXIF segment survives. Skip every fill byte. */
        if (i >= bytes.length || bytes[i] !== 0xFF) return fail('jpeg');
        while (i < bytes.length && bytes[i] === 0xFF) i++;
        if (i >= bytes.length) return fail('jpeg');
        var marker = bytes[i]; i++;
        /* 0x00 is a stuffed data byte and 0xD8 a nested SOI; neither
         * is a header marker, so this is not a parseable JPEG. */
        if (marker === 0x00 || marker === 0xD8) return fail('jpeg');
        if (marker === 0xD9) { /* EOI: image ends here, trailing bytes dropped */
          if (!sawScan) return fail('jpeg');
          parts.push(new Uint8Array([0xFF, 0xD9])); total += 2;
          return done(join(parts, total), true, 'jpeg');
        }
        if ((marker >= 0xD0 && marker <= 0xD7) || marker === 0x01) {
          parts.push(new Uint8Array([0xFF, marker])); total += 2; continue;
        }
        if (i + 2 > bytes.length) return fail('jpeg');
        var segLen = (bytes[i] << 8) | bytes[i + 1];
        if (segLen < 2 || i + segLen > bytes.length) return fail('jpeg');
        var segEnd = i + segLen;
        if (marker === 0xDA) { /* SOS: header, then entropy-coded data */
          parts.push(new Uint8Array([0xFF, 0xDA])); total += 2;
          parts.push(bytes.subarray(i, segEnd)); total += segLen;
          /* Entropy data ends at the next real marker: FF00 is a
           * stuffed data byte, FFD0-D7 are restart markers, extra
           * FFs are fill. Resume segment parsing there instead of
           * copying SOS-to-EOF verbatim, so an APP1 between scans
           * (progressive JPEG) is still dropped. */
          var j = segEnd, scanEnd = -1;
          while (j < bytes.length) {
            if (bytes[j] !== 0xFF) { j++; continue; }
            var k = j;
            while (k < bytes.length && bytes[k] === 0xFF) k++;
            if (k >= bytes.length) return fail('jpeg');
            var code = bytes[k];
            if (code === 0x00 || (code >= 0xD0 && code <= 0xD7)) { j = k + 1; continue; }
            scanEnd = j; break;
          }
          if (scanEnd < 0) return fail('jpeg'); /* EOF inside scan, no EOI */
          parts.push(bytes.subarray(segEnd, scanEnd)); total += scanEnd - segEnd;
          sawScan = true; i = scanEnd; continue;
        }
        if (marker !== 0xE1 && marker !== 0xED && marker !== 0xFE) {
          parts.push(new Uint8Array([0xFF, marker])); total += 2;
          parts.push(bytes.subarray(i, segEnd)); total += segLen;
        }
        i = segEnd;
      }
    }
    var PNG_SIG = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    if (bytes.length >= 8 && PNG_SIG.every(function (b, j) { return bytes[j] === b; })) {
      var pparts = [bytes.subarray(0, 8)], ptotal = 8, p = 8, first = true, sawIdat = false;
      for (;;) {
        if (p + 12 > bytes.length) return fail('png'); /* EOF before IEND */
        var len = ((bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3]) >>> 0;
        var type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
        if (!/^[A-Za-z]{4}$/.test(type)) return fail('png');
        var chunkEnd = p + 12 + len;
        if (chunkEnd > bytes.length) return fail('png'); /* truncated chunk: never clamp */
        if (first && (type !== 'IHDR' || len !== 13)) return fail('png');
        first = false;
        if (type === 'IDAT') sawIdat = true;
        if (type === 'IEND' && (len !== 0 || !sawIdat)) return fail('png');
        if (['eXIf', 'tEXt', 'iTXt', 'zTXt'].indexOf(type) === -1) {
          pparts.push(bytes.subarray(p, chunkEnd)); ptotal += chunkEnd - p;
        }
        p = chunkEnd;
        if (type === 'IEND') return done(join(pparts, ptotal), true, 'png');
      }
    }
    function asciiAt(off, n) {
      var s = '';
      for (var j = 0; j < n; j++) s += String.fromCharCode(bytes[off + j]);
      return s;
    }
    if (bytes.length >= 12 && asciiAt(0, 4) === 'RIFF' && asciiAt(8, 4) === 'WEBP') {
      var riffSize = (bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24)) >>> 0;
      var riffEnd = 8 + riffSize;
      if (riffSize < 4 || riffEnd > bytes.length) return fail('webp');
      var wparts = [], wtotal = 12, w = 12, sawImage = false;
      while (w < riffEnd) {
        if (w + 8 > riffEnd) return fail('webp'); /* incomplete chunk header */
        var fourcc = asciiAt(w, 4);
        var size = (bytes[w + 4] | (bytes[w + 5] << 8) | (bytes[w + 6] << 16) | (bytes[w + 7] << 24)) >>> 0;
        var end = w + 8 + size + (size % 2);
        if (end > riffEnd) return fail('webp'); /* truncated chunk: never clamp */
        if (fourcc === 'VP8X' && size !== 10) return fail('webp');
        if (fourcc === 'VP8 ' || fourcc === 'VP8L' || fourcc === 'ANMF') sawImage = true;
        if (fourcc !== 'EXIF' && fourcc !== 'XMP ') {
          var chunk = bytes.subarray(w, end);
          if (fourcc === 'VP8X') {
            chunk = new Uint8Array(chunk);
            chunk[8] &= ~(0x08 | 0x04); /* clear EXIF/XMP feature flags */
          }
          wparts.push(chunk); wtotal += chunk.length;
        }
        w = end;
      }
      if (!sawImage) return fail('webp');
      var head = new Uint8Array(12);
      head.set(bytes.subarray(0, 12));
      var outRiffSize = wtotal - 8;
      head[4] = outRiffSize & 0xFF; head[5] = (outRiffSize >> 8) & 0xFF;
      head[6] = (outRiffSize >> 16) & 0xFF; head[7] = (outRiffSize >> 24) & 0xFF;
      return done(join([head].concat(wparts), wtotal), true, 'webp');
    }
    return done(bytes, false, 'unknown');
  }
  /* allowed_domains (mirror of logic.js domainAllowed): empty list =
   * unrestricted; exact host or "*.domain" subdomains only; an
   * invalid-only list fails closed. The scan server must be listed
   * before a customer image is routed through it. */
  function normalizeAllowedDomains(list) {
    var out = [];
    (Array.isArray(list) ? list : String(list || '').split(/[\s,]+/))
      .forEach(function (raw) {
        var d = String(raw || '').trim().toLowerCase()
          .replace(/^https?:\/\//, '').split('/')[0].split(':')[0].replace(/\.$/, '');
        if (!d || d === '*') return;
        if (!/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d) &&
            !/^\d+\.\d+\.\d+\.\d+$/.test(d)) return;
        if (out.indexOf(d) === -1 && out.length < 50) out.push(d);
      });
    return out;
  }
  function domainAllowed(url, allowedDomains) {
    var rawCount = (Array.isArray(allowedDomains) ? allowedDomains
      : String(allowedDomains || '').split(/[\s,]+/))
      .filter(function (x) { return String(x || '').trim(); }).length;
    var list = normalizeAllowedDomains(allowedDomains);
    if (!rawCount) return true;
    if (!list.length) return false;
    var host;
    try {
      var du = new URL(String(url || ''));
      if (du.protocol !== 'https:' && du.protocol !== 'http:') return false;
      if (du.username || du.password) return false;
      host = du.hostname.toLowerCase().replace(/\.$/, '');
    } catch (e) { return false; }
    if (!host) return false;
    return list.some(function (d) {
      if (d.indexOf('*.') === 0) {
        var base = d.slice(2);
        return host.length > base.length + 1 &&
          host.slice(-(base.length + 1)) === '.' + base;
      }
      return host === d;
    });
  }

  /* Two-customer mixing guard (mirror of shop.js customerConflict):
   * any profile key differing on both sides conflicts, and a merge
   * with data on both sides but no matching identity key is
   * 'unverified' — non-identity leftovers (father/DOB/address)
   * must not silently merge with the next customer's scan. */
  var IDENTITY_KEYS = ['nid', 'birthReg', 'phone', 'email', 'name', 'nameBn'];
  var CONFLICT_KEYS = ['name', 'nameBn', 'father', 'mother', 'dob', 'nid',
    'phone', 'email', 'address', 'presentAddress', 'permanentAddress',
    'district', 'upazila', 'postOffice', 'gender', 'religion', 'birthReg',
    'occupation', 'division', 'quota', 'marital', 'blood', 'sscRoll',
    'sscReg', 'sscBoard', 'sscYear', 'sscGpa', 'hscRoll', 'hscReg',
    'hscBoard', 'hscYear', 'hscGpa'];
  function customerConflict(form, incoming) {
    var shop = (typeof globalThis !== 'undefined' && globalThis.BrowserAgentShop) || null;
    if (shop && shop.customerConflict) return shop.customerConflict(form, incoming);
    function norm(key, v) {
      var s = bnDigits(String(v || '')).trim().toLowerCase()
        .replace(/[.,;:()[\]{}'"’]/g, ' ').replace(/\s+/g, ' ').trim();
      if (key === 'nid' || key === 'birthReg' || key === 'phone') {
        s = s.replace(/[\s-]/g, '').replace(/^\+880/, '0').replace(/^880(?=1)/, '0');
      } else if (key === 'dob') {
        var m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/) ||
          s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
        if (m) {
          var y = m[1].length === 4 ? m[1] : m[3];
          var d = m[1].length === 4 ? m[3] : m[1];
          s = y + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + d).slice(-2);
        }
      }
      return s;
    }
    var keys = [], identityMatch = false, formHas = false, incomingHas = false;
    CONFLICT_KEYS.forEach(function (k) {
      var a = norm(k, form && form[k]), b = norm(k, incoming && incoming[k]);
      if (a) formHas = true;
      if (b) incomingHas = true;
      if (a && b && a !== b) keys.push(k);
      if (a && b && a === b && IDENTITY_KEYS.indexOf(k) !== -1) identityMatch = true;
    });
    if (!keys.length && formHas && incomingHas && !identityMatch) {
      return ['unverified'];
    }
    return keys;
  }

  /* Pending server deletions: a QUEUE, not one slot — customer A's
   * failed DELETE must not be overwritten (and forgotten) when
   * customer B's also fails. Pure helpers; UI persists ids only. */
  var DELETE_RETRY_DELAYS_MS = [2000, 5000, 15000, 30000, 60000];
  function queuePendingDelete(list, id, tok) {
    var out = (Array.isArray(list) ? list : []).filter(function (x) {
      return x && x.id && x.id !== id;
    });
    if (id) out.push({ id: id, tok: tok || '', attempts: 0 });
    return out;
  }
  function removePendingDelete(list, id) {
    return (Array.isArray(list) ? list : []).filter(function (x) {
      return x && x.id !== id;
    });
  }

  var api = {
    extractScanFields: extractScanFields, SERVER: SERVER,
    hasBangla: hasBangla, isBanglaNameValue: isBanglaNameValue,
    ocrEngineFor: ocrEngineFor, stripImageMetadata: stripImageMetadata,
    domainAllowed: domainAllowed, normalizeAllowedDomains: normalizeAllowedDomains,
    customerConflict: customerConflict,
    queuePendingDelete: queuePendingDelete,
    removePendingDelete: removePendingDelete,
    DELETE_RETRY_DELAYS_MS: DELETE_RETRY_DELAYS_MS
  };
  if (typeof globalThis !== 'undefined') globalThis.BrowserAgentScan = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document === 'undefined') return;
  var $ = function (id) { return document.getElementById(id); };
  if (!$('scan-start')) return;
  var ext = (typeof browser !== 'undefined' && browser.storage) ? browser
    : (typeof chrome !== 'undefined' ? chrome : null);
  function note(m) { var e = $('scan-status'); if (e) e.textContent = m; }

  /* Consent gate + retained-image/paste fallback UI, injected here
   * because panel.html belongs to another slice. */
  var consentBox = null, fallbackBox = null, previewImg = null,
    downloadLink = null, pasteWrap = null, pasteText = null;
  (function ensureScanExtras() {
    var startBtn = $('scan-start');
    var lab = document.createElement('label');
    lab.className = 'toggle-row'; lab.htmlFor = 'scan-consent';
    consentBox = document.createElement('input');
    consentBox.type = 'checkbox'; consentBox.id = 'scan-consent';
    var sp = document.createElement('span');
    sp.textContent = 'কাস্টমারের অনুমতি নিয়েছি — ছবি server হয়ে এই computer-এ আসবে, নামার পরপরই server-এর কপি মুছে দেওয়ার অনুরোধ যাবে, আর এখানে ছবির EXIF/GPS তথ্য মুছে রাখা হবে';
    lab.appendChild(consentBox); lab.appendChild(sp);
    startBtn.parentNode.insertBefore(lab, startBtn);

    fallbackBox = document.createElement('div');
    fallbackBox.id = 'scan-fallback'; fallbackBox.hidden = true;
    previewImg = document.createElement('img');
    previewImg.id = 'scan-preview'; previewImg.alt = 'স্ক্যান করা কাগজের ছবি';
    previewImg.style.cssText = 'width:240px;max-width:100%;border-radius:8px';
    downloadLink = document.createElement('a');
    downloadLink.id = 'scan-download'; downloadLink.textContent = '⬇ স্ক্যানের ছবি নামান (EXIF/GPS মোছা)';
    downloadLink.className = 'btn-secondary btn-full shop-big'; downloadLink.download = 'scan.jpg';
    pasteWrap = document.createElement('div');
    pasteWrap.id = 'scan-paste-wrap'; pasteWrap.hidden = true;
    pasteText = document.createElement('textarea');
    pasteText.id = 'scan-paste'; pasteText.rows = 4;
    pasteText.placeholder = 'ছবি দেখে ডকুমেন্টের লেখা এখানে paste করুন (নাম / পিতার নাম / ঠিকানা…)';
    pasteText.setAttribute('aria-label', 'স্ক্যানের লেখা paste করুন');
    var pasteBtn = document.createElement('button');
    pasteBtn.type = 'button'; pasteBtn.id = 'scan-paste-run';
    pasteBtn.className = 'btn-secondary btn-full shop-big';
    pasteBtn.textContent = 'paste করা লেখা থেকে তথ্য বের করুন';
    pasteBtn.addEventListener('click', function () {
      if (scanLocked || globalThis.__baShopProfilesLocked) {
        note('🔒 Lock করা — আগে PIN দিয়ে unlock করুন।'); return;
      }
      var fields = extractScanFields(pasteText.value);
      if (!Object.keys(fields).length) { note('লেখা থেকে তথ্য পাওয়া যায়নি — "নাম: …" এভাবে লাইন ধরে paste করুন। ছবিটা উপরে রাখা আছে।'); return; }
      showReview(fields);
    });
    pasteWrap.appendChild(pasteText); pasteWrap.appendChild(pasteBtn);
    fallbackBox.appendChild(previewImg);
    fallbackBox.appendChild(downloadLink);
    fallbackBox.appendChild(pasteWrap);
    var review = $('scan-review');
    review.parentNode.insertBefore(fallbackBox, review);
  })();

  function storageGet(keys) {
    return new Promise(function (res) {
      if (!ext) return res({});
      try {
        var p = ext.storage.local.get(keys, function (v) { res(v || {}); });
        if (p && p.then) p.then(function (v) { res(v || {}); }, function () { res({}); });
      } catch (e) { res({}); }
    });
  }
  /* allowed_domains read that FAILS CLOSED: a storage error (or a
   * corrupt non-list value) must never look like "empty list =
   * unrestricted" — that silently dropped the operator's domain
   * restriction exactly when storage hiccuped. Resolves the raw
   * stored value (array, string, or undefined when never set);
   * rejects on any read failure. */
  function allowedDomainsStrict() {
    return new Promise(function (res, rej) {
      if (!ext || !ext.storage || !ext.storage.local) {
        return rej(new Error('allowed-domains-unreadable'));
      }
      var settled = false;
      function done(v) {
        if (settled) return; settled = true;
        var val = v && v.allowedDomains;
        if (val !== undefined && !Array.isArray(val) &&
            typeof val !== 'string') {
          return rej(new Error('allowed-domains-corrupt'));
        }
        res(val);
      }
      function fail() {
        if (settled) return; settled = true;
        rej(new Error('allowed-domains-unreadable'));
      }
      try {
        var p = ext.storage.local.get(['allowedDomains'], function (v) {
          if (ext.runtime && ext.runtime.lastError) return fail();
          done(v || {});
        });
        if (p && p.then) p.then(function (v) { done(v || {}); }, fail);
      } catch (e) { fail(); }
    });
  }
  function token() {
    return storageGet(['baServerPairingId']).then(function (v) {
      return v.baServerPairingId || '';
    });
  }
  function headers(tok) {
    return tok.indexOf('ext_') === 0
      ? { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }
      : { 'Content-Type': 'application/json', 'x-nexus-pairing': tok };
  }
  var timer = null, sessionId = '', tokCache = '', polling = false;
  var scanGen = 0, pendingDeletes = [], retainedImage = '';
  var deleteRetryTimer = null;
  function stopPoll() { if (timer) { clearInterval(timer); timer = null; } }
  /* Persist pending deletion IDS (never the image, never a second
   * copy of the token) so a panel reload still retries them. */
  function persistPendingDeletes() {
    if (!ext || !ext.storage) return;
    try {
      var p = ext.storage.local.set({
        baScanPendingDeletes: pendingDeletes.map(function (x) { return x.id; })
      }, function () {});
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  }
  function scheduleDeleteRetry(attempts) {
    if (deleteRetryTimer) return;
    if (attempts > DELETE_RETRY_DELAYS_MS.length) return; /* manual/start retry */
    var wait = DELETE_RETRY_DELAYS_MS[Math.min(attempts - 1,
      DELETE_RETRY_DELAYS_MS.length - 1)] || DELETE_RETRY_DELAYS_MS[0];
    deleteRetryTimer = setTimeout(function () {
      deleteRetryTimer = null;
      retryPendingDeletes();
    }, wait);
  }
  /* Explicit client DELETE of a server scan session. 404 = already
   * gone. Failure joins the pending queue (one entry per session,
   * never overwritten by the next customer) and auto-retries with
   * backoff; বাতিল/মুছুন and the next scan start retry it too. */
  function deleteServer(id, tok) {
    if (!id) return Promise.resolve(true);
    if (!tok) {
      pendingDeletes = queuePendingDelete(pendingDeletes, id, '');
      persistPendingDeletes();
      return Promise.resolve(false);
    }
    var opts = { method: 'DELETE', headers: headers(tok), credentials: 'omit', redirect: 'error' };
    var ctl = null;
    if (typeof AbortController !== 'undefined') {
      ctl = new AbortController(); opts.signal = ctl.signal;
      setTimeout(function () { try { ctl.abort(); } catch (e) {} }, 8000);
    }
    return fetch(SERVER + '/api/scan/sessions/' + encodeURIComponent(id), opts)
      .then(function (r) {
        var ok = r.ok || r.status === 404;
        if (ok) {
          pendingDeletes = removePendingDelete(pendingDeletes, id);
          persistPendingDeletes();
        } else queueFailedDelete(id, tok);
        return ok;
      })
      .catch(function () { queueFailedDelete(id, tok); return false; });
  }
  function queueFailedDelete(id, tok) {
    var prev = pendingDeletes.filter(function (x) { return x.id === id; })[0];
    var attempts = (prev ? prev.attempts || 0 : 0) + 1;
    pendingDeletes = queuePendingDelete(pendingDeletes, id, tok);
    pendingDeletes.forEach(function (x) {
      if (x.id === id) x.attempts = attempts;
    });
    persistPendingDeletes();
    scheduleDeleteRetry(attempts);
  }
  function retryPendingDeletes() {
    if (!pendingDeletes.length) return Promise.resolve(true);
    var jobs = pendingDeletes.slice().map(function (x) {
      return deleteServer(x.id, tokCache || x.tok);
    });
    return Promise.all(jobs).then(function (results) {
      return results.every(Boolean);
    });
  }
  function deleteCurrent() {
    var id = sessionId, tok = tokCache;
    sessionId = '';
    return deleteServer(id, tok);
  }
  /* Panel (re)load: retry deletions a previous panel session owed. */
  storageGet(['baScanPendingDeletes', 'baServerPairingId']).then(function (v) {
    var ids = Array.isArray(v.baScanPendingDeletes) ? v.baScanPendingDeletes : [];
    if (!ids.length) return;
    tokCache = v.baServerPairingId || tokCache;
    ids.forEach(function (id) {
      if (typeof id === 'string' && id) {
        pendingDeletes = queuePendingDelete(pendingDeletes, id, tokCache);
      }
    });
    retryPendingDeletes();
  });
  function clearRetained() {
    retainedImage = '';
    pasteWanted = false;
    if (previewImg) previewImg.removeAttribute('src');
    if (downloadLink) downloadLink.removeAttribute('href');
    if (fallbackBox) fallbackBox.hidden = true;
    if (pasteWrap) pasteWrap.hidden = true;
    if (pasteText) pasteText.value = '';
  }
  /* PIN lock hides the scan image + review (NID) rows. shop.js also
   * hides these elements centrally; this flag is what stops a scan
   * finishing WHILE locked from un-hiding them, and unlock restores
   * exactly what this scan still holds. */
  var scanLocked = !!globalThis.__baShopProfilesLocked;
  var pasteWanted = false;
  function refreshScanVisibility() {
    var review = $('scan-review');
    var hasReview = !!(review && review.querySelector('.scan-row'));
    if (fallbackBox) fallbackBox.hidden = scanLocked || !retainedImage;
    if (pasteWrap) pasteWrap.hidden = scanLocked || !pasteWanted;
    if (review) review.hidden = scanLocked || !hasReview;
    var applyBtn = $('scan-apply');
    if (applyBtn) {
      applyBtn.hidden = scanLocked || !hasReview;
      applyBtn.disabled = scanLocked;
    }
    var qr = $('scan-qr');
    if (qr) qr.hidden = scanLocked || !sessionId;
    var startBtn = $('scan-start');
    if (startBtn) startBtn.disabled = scanLocked;
    if (consentBox) consentBox.disabled = scanLocked;
    var pasteBtn = $('scan-paste-run');
    if (pasteBtn) pasteBtn.disabled = scanLocked;
    if (pasteText) pasteText.disabled = scanLocked;
    if (downloadLink && retainedImage && downloadLink.getAttribute('href')) {
      downloadLink.hidden = scanLocked;
    }
  }
  document.addEventListener('ba-shop-lock-change', function (e) {
    scanLocked = !!(e && e.detail && e.detail.locked);
    refreshScanVisibility();
    if (scanLocked && retainedImage) {
      note('🔒 Lock হয়েছে — স্ক্যানের ছবি ও তথ্য লুকানো আছে, unlock করলে আবার দেখা যাবে।');
    }
  });
  function showRetained(dataUrl, exifStripped) {
    retainedImage = dataUrl;
    previewImg.src = dataUrl;
    if (exifStripped) { downloadLink.href = dataUrl; downloadLink.hidden = false; }
    else downloadLink.hidden = true;
    refreshScanVisibility();
  }
  function showPasteFallback(message) {
    pasteWanted = true;
    refreshScanVisibility();
    note(message);
    if (!scanLocked && pasteText.focus) pasteText.focus();
  }
  function showReview(fields) {
    var box = $('scan-review'); box.innerHTML = '';
    var keys = Object.keys(fields);
    if (!keys.length) {
      showPasteFallback('ছবি থেকে তথ্য পড়া যায়নি — ছবিটা উপরে রাখা আছে, লেখা paste করুন অথবা পরিষ্কার আলোয় আবার তুলুন।');
      return;
    }
    pasteWanted = false;
    keys.forEach(function (k) {
      var row = document.createElement('label'); row.className = 'scan-row';
      var cb = document.createElement('input'); cb.type = 'checkbox';
      cb.checked = ['nid', 'phone', 'birthReg'].indexOf(k) === -1 &&
        !(k === 'nameBn' && !isBanglaNameValue(fields[k]));
      cb.dataset.key = k;
      var inp = document.createElement('input'); inp.type = 'text'; inp.value = fields[k]; inp.dataset.key = k;
      var lab = document.createElement('span'); lab.textContent = k;
      row.appendChild(cb); row.appendChild(lab); row.appendChild(inp);
      box.appendChild(row);
    });
    /* Locked: review (NID rows) + image stay hidden until unlock. */
    refreshScanVisibility();
    note(scanLocked
      ? '🔒 কাস্টমার তথ্য lock করা — স্ক্যানের ছবি ও তথ্য লুকানো আছে, আগে PIN দিয়ে unlock করুন।'
      : '✓ তথ্য পড়া হয়েছে — যাচাই/ঠিক করে "ফর্মে বসান" চাপুন। ছবিটা উপরে রাখা আছে।');
  }

  function bytesFromDataUrl(dataUrl) {
    var m = String(dataUrl || '').match(/^data:([^;,]*)(;base64)?,([\s\S]*)$/);
    if (!m || !m[2]) return null;
    var bin = atob(m[3].replace(/\s/g, ''));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { mime: m[1] || 'image/jpeg', bytes: bytes };
  }
  function dataUrlFromBytes(mime, bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return 'data:' + mime + ';base64,' + btoa(bin);
  }
  /* Strip EXIF/GPS before the image is retained, downloaded or OCR'd.
   * Unknown container OR any parse failure (stripped=false): canvas
   * re-encode (also strips) -- the unparsed bytes are never retained
   * as "stripped". Last resort if canvas also fails: keep the
   * original in memory only, no download offered. */
  function stripDataUrl(dataUrl) {
    var parsed = null;
    try { parsed = bytesFromDataUrl(dataUrl); } catch (e) { parsed = null; }
    if (parsed) {
      var r = stripImageMetadata(parsed.bytes);
      if (r.stripped) return Promise.resolve({ dataUrl: dataUrlFromBytes(parsed.mime, r.bytes), exifStripped: true });
    }
    return fetch(dataUrl).then(function (resp) { return resp.blob(); })
      .then(function (blob) { return createImageBitmap(blob); })
      .then(function (bmp) {
        var c = document.createElement('canvas');
        c.width = bmp.width; c.height = bmp.height;
        c.getContext('2d').drawImage(bmp, 0, 0);
        if (bmp.close) bmp.close();
        return { dataUrl: c.toDataURL('image/jpeg', 0.92), exifStripped: true };
      })
      .catch(function () { return { dataUrl: dataUrl, exifStripped: false }; });
  }

  function ocr(dataUrl, gen) {
    return stripDataUrl(dataUrl).then(function (clean) {
      if (gen !== scanGen) return;
      showRetained(clean.dataUrl, clean.exifStripped);
      var warn = clean.exifStripped ? '' : '⚠ এই ছবির EXIF মোছা যায়নি — download দেওয়া হয়নি, ছবি শুধু এই পর্দায় আছে। ';
      var plan = ocrEngineFor({
        tesseract: typeof Tesseract !== 'undefined' && !!(typeof Tesseract !== 'undefined' && Tesseract.recognize),
        textDetector: typeof TextDetector !== 'undefined'
      });
      if (plan.engine === 'paste') {
        showPasteFallback(warn + 'ছবি এসেছে ও উপরে রাখা আছে — এই browser-এ built-in OCR নেই বলে লেখা paste করুন, তথ্য এখানেই বের হবে। ছবি কোথাও পাঠানো হয়নি।');
        return;
      }
      return fetch(clean.dataUrl).then(function (r) { return r.blob(); }).then(function (blob) {
        if (plan.engine === 'tesseract') {
          note(warn + 'Offline বাংলা OCR চলছে… ছবি computer-এর বাইরে যাচ্ছে না।');
          return Tesseract.recognize(blob, 'ben+eng').then(function (r) {
            return (r && r.data && r.data.text) || '';
          });
        }
        return createImageBitmap(blob).then(function (bmp) {
          return new TextDetector().detect(bmp);
        }).then(function (blocks) {
          return blocks.map(function (b) { return b.rawValue; }).join('\n');
        });
      }).then(function (text) {
        if (gen !== scanGen) return;
        showReview(extractScanFields(text));
      }).catch(function () {
        if (gen !== scanGen) return;
        showPasteFallback(warn + 'OCR-এ পড়া যায়নি — ছবিটা উপরে রাখা আছে, লেখা paste করুন।');
      });
    });
  }

  $('scan-start').addEventListener('click', function () {
    if (scanLocked || globalThis.__baShopProfilesLocked) {
      note('🔒 কাস্টমার তথ্য lock করা — আগে PIN দিয়ে unlock করুন, scan শুরু হয়নি।');
      return;
    }
    if (!consentBox.checked) {
      note('আগে কাস্টমারের অনুমতির টিক দিন, তারপর QR শুরু করুন। অনুমতি ছাড়া scan হবে না।');
      return;
    }
    consentBox.checked = false; /* one consent = one scan */
    var myGen = ++scanGen;
    stopPoll();
    /* Previous customer's server copy first: current session plus
     * every queued failed deletion, before a new session exists. */
    var previousDelete = deleteCurrent().then(function () {
      return retryPendingDeletes();
    });
    clearRetained();
    $('scan-review').innerHTML = '';
    refreshScanVisibility();
    var plan = ocrEngineFor({
      tesseract: typeof Tesseract !== 'undefined' && !!(typeof Tesseract !== 'undefined' && Tesseract.recognize),
      textDetector: typeof TextDetector !== 'undefined'
    });
    Promise.all([token(), allowedDomainsStrict().then(
      function (v) { return { ok: true, allowed: v }; },
      function () { return { ok: false }; })]).then(function (both) {
      var tok = both[0], allowed = both[1] && both[1].allowed;
      if (!both[1] || !both[1].ok) {
        note('⛔ allowed_domains তালিকা পড়া যায়নি — নিরাপত্তার জন্য scan শুরু হয়নি, ছবি কোথাও যায়নি। আবার চেষ্টা করুন।');
        return;
      }
      if (myGen !== scanGen) return;
      if (!tok) { note('আগে সেটিংস থেকে Website Builder server-এ pairing login করুন।'); return; }
      /* allowed_domains: customer image must not route through a
       * server outside the operator's list. */
      if (!domainAllowed(SERVER, allowed)) {
        note('⛔ Scan server (' + new URL(SERVER).host + ') allowed_domains-এর তালিকায় নেই — scan শুরু হয়নি, ছবি কোথাও যায়নি। তালিকায় এই domain যোগ করুন বা তালিকা খালি করুন।');
        return;
      }
      tokCache = tok;
      note('QR বানানো হচ্ছে… (server ঘুমিয়ে থাকলে ১ মিনিট লাগতে পারে)' +
        (plan.engine === 'paste' ? ' এই browser-এ OCR নেই, তবু scan চলবে — ছবি এখানে থাকবে, লেখা paste করতে হবে।' : ''));
      return previousDelete.then(function (deletesOk) {
        if (!deletesOk && myGen === scanGen) {
          note('⚠ আগের scan-এর server কপি মোছা এখনো নিশ্চিত হয়নি — নিজে নিজে আবার চেষ্টা চলবে, তবু নতুন QR বানানো হচ্ছে।');
        }
        return fetch(SERVER + '/api/scan/sessions', {
          method: 'POST', headers: headers(tok), body: '{}',
          credentials: 'omit', redirect: 'error'
        });
      }).then(function (r) { return r.json(); })
        .then(function (d) {
          if (myGen !== scanGen) {
            /* Cancelled/superseded while creating: delete the orphan. */
            if (d && d.id) deleteServer(d.id, tok);
            return;
          }
          if (!d.success || !d.id) { note('QR হয়নি — pairing আবার করে চেষ্টা করুন।'); return; }
          sessionId = d.id;
          var myId = d.id, myTok = tok;
          var img = $('scan-qr'); img.src = d.qr; img.hidden = scanLocked;
          note('ফোনে QR scan করে কাগজের ছবি তুলে পাঠান। QR একবারই চলবে, মেয়াদ ২ মিনিট।');
          var deadline = Date.now() + ((globalThis.BrowserAgentShopPlus && globalThis.BrowserAgentShopPlus.QR_TTL_MS) || 2 * 60 * 1000);
          timer = setInterval(function () {
            if (polling) return;
            if (myGen !== scanGen || sessionId !== myId) { stopPoll(); return; }
            if (Date.now() > deadline) {
              stopPoll();
              deleteCurrent().then(function (ok) {
                if (myGen === scanGen) note(ok ? 'মেয়াদ শেষ — server-এর session মুছে দেওয়া হয়েছে, নতুন QR নিন।'
                  : 'মেয়াদ শেষ — server থেকে মোছা নিশ্চিত হয়নি, "বাতিল / মুছুন" চেপে আবার চেষ্টা করুন।');
              });
              $('scan-qr').hidden = true;
              return;
            }
            polling = true;
            fetch(SERVER + '/api/scan/sessions/' + encodeURIComponent(myId), {
              headers: headers(myTok), credentials: 'omit', redirect: 'error'
            }).then(function (r) { return r.json(); })
              .then(function (s) {
                polling = false;
                if (myGen !== scanGen || sessionId !== myId) {
                  /* Cancel race: a late image must not be shown/OCR'd,
                   * and its server copy is deleted right away. */
                  if (s && s.ready) deleteServer(myId, myTok);
                  return;
                }
                if (s && s.ready && s.image) {
                  stopPoll();
                  sessionId = '';
                  $('scan-qr').hidden = true;
                  var image = s.image;
                  /* Explicit client DELETE after download, before OCR. */
                  deleteServer(myId, myTok).then(function (ok) {
                    if (myGen !== scanGen) return;
                    if (!ok) note('⚠ ছবি এসেছে, কিন্তু server থেকে মোছা নিশ্চিত হয়নি — নিজে নিজে আবার মোছার চেষ্টা চলবে (ছবি এখানে থাকবে)।');
                    ocr(image, myGen);
                  });
                } else if (s && (s.expired || s.success === false)) {
                  stopPoll();
                  deleteCurrent();
                  $('scan-qr').hidden = true;
                  note('QR-এর মেয়াদ শেষ বা session নেই — নতুন QR নিন।');
                }
              }).catch(function () { polling = false; });
          }, 3000);
        });
    }).catch(function () {
      if (myGen === scanGen) note('Server-এ পৌঁছানো যায়নি — internet দেখে আবার চাপুন।');
    });
  });
  $('scan-cancel').addEventListener('click', function () {
    var myGen = ++scanGen;
    stopPoll();
    $('scan-qr').hidden = true;
    clearRetained();
    $('scan-review').innerHTML = '';
    refreshScanVisibility();
    /* Current session AND every queued failed deletion retry here. */
    var deletion = deleteCurrent().then(function () {
      return retryPendingDeletes();
    });
    note('বাতিল করা হচ্ছে…');
    deletion.then(function (ok) {
      if (myGen !== scanGen) return;
      note(ok ? 'বাতিল — server-এর session মুছে দেওয়া হয়েছে, ছবিও এখান থেকে সরানো হয়েছে।'
        : '⚠ বাতিল হয়েছে, কিন্তু server থেকে মোছা নিশ্চিত হয়নি — নিজে নিজে আবার চেষ্টা চলবে, আবার "বাতিল / মুছুন"ও চাপতে পারেন।');
    });
  });
  $('scan-apply').addEventListener('click', function () {
    if (scanLocked || globalThis.__baShopProfilesLocked) {
      note('🔒 কাস্টমার তথ্য lock করা — আগে PIN দিয়ে unlock করুন, তথ্য ফর্মে বসানো হয়নি।');
      return;
    }
    var rows = [];
    document.querySelectorAll('#scan-review .scan-row').forEach(function (row) {
      var cb = row.querySelector('input[type=checkbox]');
      var inp = row.querySelector('input[type=text]');
      if (cb && inp && cb.checked) rows.push(inp);
    });
    /* Two-customer guard: applying this scan over a form that still
     * holds a different customer would mix them (unchecked/leftover
     * fields keep the old values). Clear everything or abort. */
    var incoming = {}, formNow = {};
    rows.forEach(function (inp) { incoming[inp.dataset.key] = inp.value; });
    /* Whole form, not identity boxes only: father/DOB/address
     * leftovers are exactly what used to merge silently. */
    document.querySelectorAll('[id^="shop-f-"]').forEach(function (el) {
      formNow[el.id.slice('shop-f-'.length)] = el.value;
    });
    var conflict = customerConflict(formNow, incoming);
    if (conflict.length === 1 && conflict[0] === 'unverified') {
      /* No identity key matches, so same-customer cannot be
       * proven from the data: operator confirms, else clear/abort
       * below. Never a silent merge. */
      if (window.confirm('⚠ ফর্মে আগের তথ্য আছে, কিন্তু এই scan-এর সঙ্গে মিলিয়ে একই কাস্টমার কিনা নিশ্চিত হওয়া যাচ্ছে না। একই কাস্টমার হলে OK চাপুন — তথ্য মিলিয়ে বসবে। অন্য কাস্টমার হলে Cancel চাপুন।')) {
        conflict = [];
      }
    }
    if (conflict.length) {
      if (!window.confirm('⚠ ফর্মে আগের কাস্টমারের তথ্য আছে (' + conflict.join(', ') +
          ' মিলছে না)। OK চাপলে আগের কাস্টমারের সব তথ্য মুছে এই scan-এর তথ্য বসবে; Cancel চাপলে কিছুই বসবে না।')) {
        note('বাতিল — দুই কাস্টমারের তথ্য মেশানো হয়নি।');
        return;
      }
      document.querySelectorAll('[id^="shop-f-"]').forEach(function (el) {
        el.value = '';
      });
      try {
        document.dispatchEvent(new CustomEvent('ba-scan-customer-cleared'));
      } catch (e) {}
    }
    var gate = globalThis.BrowserAgentShopPlus && globalThis.BrowserAgentShopPlus.approvalPlan('scanApply', {});
    if (gate && gate.ok && !window.confirm(gate.message)) { note('বাতিল করা হয়েছে।'); return; }
    var applied = 0, skipped = 0;
    rows.forEach(function (inp) {
      if (inp.dataset.key === 'nameBn' && !isBanglaNameValue(inp.value)) { skipped++; return; }
      if (inp.dataset.key === 'name' &&
          !(/[A-Za-z]/.test(inp.value) && !hasBangla(inp.value))) { skipped++; return; }
      var el = $('shop-f-' + inp.dataset.key);
      if (!el || el.disabled) { skipped++; return; }
      el.value = inp.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      applied++;
    });
    note('✓ ' + applied + 'টি তথ্য কাস্টমার ফর্মে বসেছে — যাচাই করে সেভ/ফর্ম পূরণ করুন।' +
      (skipped ? ' ' + skipped + 'টি বসেনি (বাংলা নামের ঘরে বাংলা নয় / ঘর নেই)।' : ''));
  });
})();
