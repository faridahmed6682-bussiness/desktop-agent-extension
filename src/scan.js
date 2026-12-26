/* Phone scan -> desktop: QR session on Website Builder server,
 * phone uploads one photo, OCR here, REVIEW before any fill,
 * server copy deleted right after download. */
(function () {
  'use strict';
  var SERVER = 'https://website-builder-agent-1vp3.onrender.com';
  var LABELS = [
    ['nameBn', /(?:নাম|name in bengali|bangla name)\s*[:：]?\s*([^\n]{2,60})/i],
    ['name', /(?:^|\n)\s*(?:name|full name|applicant name)\s*[:：]\s*([A-Za-z .'-]{2,60})/i],
    ['father', /(?:father(?:'s)? name|পিতার নাম|পিতা)\s*[:：]?\s*([^\n]{2,60})/i],
    ['mother', /(?:mother(?:'s)? name|মাতার নাম|মাতা)\s*[:：]?\s*([^\n]{2,60})/i],
    ['district', /(?:district|জেলা)\s*[:：]?\s*([^\n,]{2,40})/i],
    ['upazila', /(?:upazila|thana|উপজেলা|থানা)\s*[:：]?\s*([^\n,]{2,40})/i],
    ['address', /(?:address|ঠিকানা)\s*[:：]?\s*([^\n]{4,120})/i]
  ];
  function bnDigits(s) {
    return String(s || '').replace(/[০-৯]/g, function (c) { return String('০১২৩৪৫৬৭৮৯'.indexOf(c)); });
  }
  function extractScanFields(text) {
    var t = bnDigits(text), out = {};
    var shop = (typeof globalThis !== 'undefined' && globalThis.BrowserAgentShop) || null;
    if (shop && shop.extractFieldsFromText) Object.assign(out, shop.extractFieldsFromText(t));
    var birth = t.match(/(?:birth registration|জন্ম নিবন্ধন)[^\d]{0,20}(\d{17})/i);
    if (birth) { out.birthReg = birth[1]; if (out.nid === birth[1]) delete out.nid; }
    LABELS.forEach(function (pair) {
      var m = t.match(pair[1]);
      if (m && !out[pair[0]]) out[pair[0]] = m[1].trim().replace(/\s+/g, ' ');
    });
    return out;
  }
  var api = { extractScanFields: extractScanFields, SERVER: SERVER };
  if (typeof globalThis !== 'undefined') globalThis.BrowserAgentScan = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document === 'undefined') return;
  var $ = function (id) { return document.getElementById(id); };
  if (!$('scan-start')) return;
  var ext = (typeof browser !== 'undefined' && browser.storage) ? browser
    : (typeof chrome !== 'undefined' ? chrome : null);
  function note(m) { var e = $('scan-status'); if (e) e.textContent = m; }
  function token() {
    return new Promise(function (res) {
      if (!ext) return res('');
      try {
        var p = ext.storage.local.get(['baServerPairingId'], function (v) { res((v && v.baServerPairingId) || ''); });
        if (p && p.then) p.then(function (v) { res((v && v.baServerPairingId) || ''); }, function () { res(''); });
      } catch (e) { res(''); }
    });
  }
  function headers(tok) {
    return tok.indexOf('ext_') === 0
      ? { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }
      : { 'Content-Type': 'application/json', 'x-nexus-pairing': tok };
  }
  var timer = null, sessionId = '', tokCache = '', polling = false;
  function stopPoll() { if (timer) { clearInterval(timer); timer = null; } }
  function deleteServer() {
    if (!sessionId || !tokCache) return Promise.resolve();
    var id = sessionId; sessionId = '';
    return fetch(SERVER + '/api/scan/sessions/' + id, { method: 'DELETE', headers: headers(tokCache) }).catch(function () {});
  }
  function showReview(fields) {
    var box = $('scan-review'); box.innerHTML = '';
    var keys = Object.keys(fields);
    if (!keys.length) { note('ছবি থেকে তথ্য পড়া যায়নি — পরিষ্কার আলোয় আবার তুলুন, অথবা নিজে বসান।'); return; }
    keys.forEach(function (k) {
      var row = document.createElement('label'); row.className = 'scan-row';
      var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = ['nid','phone','birthReg'].indexOf(k) === -1; cb.dataset.key = k;
      var inp = document.createElement('input'); inp.type = 'text'; inp.value = fields[k]; inp.dataset.key = k;
      var lab = document.createElement('span'); lab.textContent = k;
      row.appendChild(cb); row.appendChild(lab); row.appendChild(inp);
      box.appendChild(row);
    });
    $('scan-apply').hidden = false;
    note('✓ তথ্য পড়া হয়েছে — যাচাই/ঠিক করে "ফর্মে বসান" চাপুন।');
  }
  function ocr(dataUrl) {
    return fetch(dataUrl).then(function (r) { return r.blob(); }).then(function (blob) {
      if (typeof Tesseract !== 'undefined' && Tesseract.recognize) {
        note('Offline বাংলা OCR চলছে… ছবি computer-এর বাইরে যাচ্ছে না।');
        return Tesseract.recognize(blob, 'ben+eng').then(function (r) {
          showReview(extractScanFields((r && r.data && r.data.text) || ''));
        });
      }
      if (typeof TextDetector === 'undefined') {
        note('এই ব্রাউজারে OCR নেই — ছবি কোথাও সেভ করা হয়নি। লেখা paste করে তথ্য বের করুন।');
        return;
      }
      return createImageBitmap(blob).then(function (bmp) {
        return new TextDetector().detect(bmp);
      }).then(function (blocks) {
        showReview(extractScanFields(blocks.map(function (b) { return b.rawValue; }).join('\n')));
      });
    }).catch(function () { note('ছবি পড়া যায়নি — আবার scan করুন।'); });
  }
  var scanGen = 0;
  $('scan-start').addEventListener('click', function () {
    if (typeof TextDetector === 'undefined') { note('⚠ এই ব্রাউজারে OCR নেই (Chrome/Edge-এ flag লাগতে পারে) — ছবি নষ্ট হবে বলে QR শুরু করা হয়নি। ডকুমেন্টের লেখা paste করে তথ্য বের করুন।'); return; }
    var myGen = ++scanGen;
    stopPoll(); deleteServer();
    token().then(function (tok) {
      if (!tok) { note('আগে সেটিংস থেকে Website Builder server-এ pairing login করুন।'); return; }
      tokCache = tok;
      note('QR বানানো হচ্ছে… (server ঘুমিয়ে থাকলে ১ মিনিট লাগতে পারে)');
      return fetch(SERVER + '/api/scan/sessions', { method: 'POST', headers: headers(tok), body: '{}' })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (myGen !== scanGen) { if (d && d.id) { sessionId = d.id; deleteServer(); } return; }
          if (!d.success) { note('QR হয়নি — pairing আবার করে চেষ্টা করুন।'); return; }
          sessionId = d.id;
          var img = $('scan-qr'); img.src = d.qr; img.hidden = false;
          note('ফোনে QR scan করে কাগজের ছবি তুলে পাঠান। QR একবারই চলবে, মেয়াদ ২ মিনিট।');
          var deadline = Date.now() + ((globalThis.BrowserAgentShopPlus && globalThis.BrowserAgentShopPlus.QR_TTL_MS) || 2 * 60 * 1000);
          timer = setInterval(function () {
            if (polling) return;
            if (Date.now() > deadline) { stopPoll(); deleteServer(); note('মেয়াদ শেষ — নতুন QR নিন।'); return; }
            polling = true;
            fetch(SERVER + '/api/scan/sessions/' + sessionId, { headers: headers(tokCache), credentials: 'omit', redirect: 'error' })
              .then(function (r) { return r.json(); })
              .then(function (s) {
                polling = false;
                if (s.ready && s.image) {
                  stopPoll(); sessionId = '';
                  $('scan-qr').hidden = true;
                  ocr(s.image);
                }
              }).catch(function () { polling = false; });
          }, 3000);
        });
    }).catch(function () { note('Server-এ পৌঁছানো যায়নি — internet দেখে আবার চাপুন।'); });
  });
  $('scan-cancel').addEventListener('click', function () {
    scanGen++; stopPoll(); deleteServer(); $('scan-qr').hidden = true; note('বাতিল — server-এর session মুছে দেওয়া হয়েছে।');
  });
  $('scan-apply').addEventListener('click', function () {
    var gate = globalThis.BrowserAgentShopPlus && globalThis.BrowserAgentShopPlus.approvalPlan('scanApply', {});
    if (gate && gate.ok && !window.confirm(gate.message)) { note('বাতিল করা হয়েছে।'); return; }
    var applied = 0;
    document.querySelectorAll('#scan-review .scan-row').forEach(function (row) {
      var cb = row.querySelector('input[type=checkbox]');
      var inp = row.querySelector('input[type=text]');
      if (!cb.checked) return;
      var el = $('shop-f-' + inp.dataset.key);
      if (el) { el.value = inp.value; applied++; }
    });
    note('✓ ' + applied + 'টি তথ্য কাস্টমার ফর্মে বসেছে — যাচাই করে সেভ/ফর্ম পূরণ করুন।');
  });
})();
