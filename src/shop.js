/* Computer-shop tools: আবেদন/form fill, upload helper, photo, PDF, print,
 * customer profiles (local only), document text extraction.
 * Safety: password/OTP/CAPTCHA/payment/PIN fields are NEVER filled —
 * human stops and does those steps. Customer data stays in
 * storage.local on this computer; never sent to any model/server.
 * PDF merge/split uses vendored pdf-lib (MIT, see pdf-lib.LICENSE.md),
 * loaded lazily only when a PDF button is pressed. */
(function () {
  'use strict';

  var PROFILE_FIELDS = [
    { key: 'name', bn: 'নাম (English)', aliases: ['name', 'full name', 'applicant name', 'নাম', 'আবেদনকারীর নাম'] },
    { key: 'nameBn', bn: 'নাম (বাংলা)', aliases: ['name in bengali', 'bangla name', 'বাংলা নাম', 'নাম বাংলায়'] },
    { key: 'father', bn: 'পিতার নাম', aliases: ['father', "father's name", 'পিতা', 'পিতার নাম'] },
    { key: 'mother', bn: 'মাতার নাম', aliases: ['mother', "mother's name", 'মাতা', 'মাতার নাম'] },
    { key: 'dob', bn: 'জন্ম তারিখ', aliases: ['date of birth', 'dob', 'birth date', 'জন্ম তারিখ', 'জন্মতারিখ'] },
    { key: 'nid', bn: 'NID নম্বর', aliases: ['nid', 'national id', 'national identity', 'জাতীয় পরিচয়পত্র', 'এনআইডি'] },
    { key: 'phone', bn: 'মোবাইল নম্বর', aliases: ['mobile', 'phone', 'contact number', 'মোবাইল', 'ফোন', 'যোগাযোগ'] },
    { key: 'email', bn: 'ইমেইল', aliases: ['email', 'e-mail', 'ইমেইল'] },
    { key: 'address', bn: 'ঠিকানা', aliases: ['address', 'present address', 'permanent address', 'ঠিকানা', 'বর্তমান ঠিকানা', 'স্থায়ী ঠিকানা'] },
    { key: 'district', bn: 'জেলা', aliases: ['district', 'জেলা'] },
    { key: 'upazila', bn: 'উপজেলা', aliases: ['upazila', 'thana', 'উপজেলা', 'থানা'] },
    { key: 'postOffice', bn: 'ডাকঘর / পোস্ট কোড', aliases: ['post office', 'postal code', 'post code', 'ডাকঘর', 'পোস্ট কোড'] },
    { key: 'gender', bn: 'লিঙ্গ', aliases: ['gender', 'sex', 'লিঙ্গ'] },
    { key: 'religion', bn: 'ধর্ম', aliases: ['religion', 'ধর্ম'] },
    { key: 'birthReg', bn: 'জন্ম নিবন্ধন নম্বর', aliases: ['birth registration', 'জন্ম নিবন্ধন'] },
    { key: 'occupation', bn: 'পেশা', aliases: ['occupation', 'profession', 'পেশা'] }
  ];

  var HUMAN_STOP_RE = /(pass(word|code|phrase)|otp|one[- ]?time|verification|code sent|sent to your|captcha|recaptcha|hcaptcha|turnstile|\bpin\b|mpin|cvv|cvc|card number|card ?holder|name on card|credit card|debit card|bkash|nagad|rocket|upay|mobile banking|payment|pay now|পাসওয়ার্ড|ওটিপি|ক্যাপচা|পিন|কার্ড নম্বর|কার্ড নাম্বার|পেমেন্ট|বিকাশ|নগদ|রকেট|উপায়|মোবাইল ব্যাংকিং)/i;
  var OTHER_PERSON_RE = /(guardian|nominee|spouse|husband|wife|referee|emergency|username|user name|bank|branch|account holder|ip address|website|school|college|institute|university|exam|surname|filename|file name|mother tongue|passport|পাসপোর্ট|অভিভাবক|নমিনি|স্বামী|স্ত্রী|জরুরি|বিদ্যালয়)/i;

  function isHumanStopField(desc) {
    var d = desc || {};
    if (String(d.type || '').toLowerCase() === 'password') return true;
    var ac = String(d.autocomplete || '').toLowerCase();
    if (/one-time-code|cc-|current-password|new-password/.test(ac)) return true;
    var text = normalize([d.label, d.name, d.id, d.placeholder].join(' '));
    return HUMAN_STOP_RE.test(text);
  }

  function normalize(s) {
    return String(s || '').toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  /* Map a page field description to a profile key, or null.
   * Human-stop fields always return null. */
  function matchField(desc) {
    if (isHumanStopField(desc)) return null;
    var d = desc || {};
    var earlyText = normalize([d.label, d.name, d.id, d.placeholder].join(' '));
    if (OTHER_PERSON_RE.test(earlyText)) return null;
    if (/(father|mother|পিতা|মাতা)/.test(earlyText) && !/(father'?s name|mother'?s name|পিতার নাম|মাতার নাম|^\s*(father|mother|পিতা|মাতা)\s*$)/.test(earlyText)) return null;
    var ac = normalize(d.autocomplete);
    if (ac === 'name') return 'name';
    if (ac === 'email') return 'email';
    if (ac === 'tel' || ac === 'tel national') return 'phone';
    if (ac === 'bday') return 'dob';
    if (ac.indexOf('street address') !== -1 || ac === 'address line1') return 'address';
    if (ac === 'postal code') return 'postOffice';
    var text = normalize([d.label, d.name, d.id, d.placeholder].join(' '));
    if (!text) return null;
    if (OTHER_PERSON_RE.test(text)) return null;
    if (/(father|mother|পিতা|মাতা)/.test(text) && /(mobile|phone|email|nid|national|মোবাইল|ফোন|ইমেইল|এনআইডি)/.test(text)) return null;
    if (/email/.test(text)) return 'email';
    var best = null, bestLen = 0;
    PROFILE_FIELDS.forEach(function (f) {
      f.aliases.forEach(function (a) {
        var na = normalize(a);
        if (na && text.indexOf(na) !== -1 && na.length > bestLen) { best = f.key; bestLen = na.length; }
      });
    });
    return best;
  }

  function sanitizeProfile(p) {
    var out = {};
    if (!p || typeof p !== 'object') return out;
    PROFILE_FIELDS.forEach(function (f) {
      var v = p[f.key];
      if (typeof v === 'string' && v.trim()) out[f.key] = v.trim().slice(0, 300);
    });
    return out;
  }

  function validateProfile(p) {
    var s = sanitizeProfile(p), errors = [];
    if (!s.name && !s.nameBn) errors.push('নাম লাগবে');
    if (s.phone && !/^((\+880|880)1[3-9]\d{8}|01[3-9]\d{8})$/.test(s.phone.replace(/[\s-]/g, ''))) errors.push('মোবাইল নম্বর ঠিক মনে হচ্ছে না (01XXXXXXXXX)');
    if (s.nid && !/^(\d{10}|\d{13}|\d{17})$/.test(s.nid.replace(/[\s-]/g, ''))) errors.push('NID ১০/১৩/১৭ অঙ্কের হওয়ার কথা');
    if (s.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.email)) errors.push('ইমেইল ঠিক মনে হচ্ছে না');
    return { profile: s, errors: errors };
  }

  function maskValue(key, v) {
    var s = String(v || '');
    if (!s) return '';
    if (key === 'nid') return s.length > 4 ? '••••••' + s.slice(-4) : '••••';
    if (key === 'phone') return s.length > 4 ? s.slice(0, 3) + '••••' + s.slice(-2) : '••••';
    return s;
  }

  /* "1-3,5, 8-" -> [0,1,2,4,7...] zero-based, within total, deduped. */
  function bnDigits(s){return String(s||'').replace(/[০-৯]/g,function(c){return String('০১২৩৪৫৬৭৮৯'.indexOf(c));});}
  function parsePageRanges(text, total) { text = bnDigits(text);
    var out = [], seen = {};
    String(text || '').split(',').forEach(function (part) {
      var m = part.trim().match(/^(\d+)?\s*-\s*(\d+)?$/) || part.trim().match(/^(\d+)$/);
      if (!m) return;
      var a, b;
      if (m.length === 2) { a = b = Number(m[1]); }
      else { a = m[1] ? Number(m[1]) : 1; b = m[2] ? Number(m[2]) : total; }
      if (a > b) { var t = a; a = b; b = t; }
      a = Math.max(1, a); b = Math.min(total, b);
      for (var i = a; i <= b; i++) {
        if (i >= 1 && i <= total && !seen[i]) { seen[i] = 1; out.push(i - 1); }
      }
    });
    return out;
  }

  var PHOTO_PRESETS = {
    passportBd: { bn: 'পাসপোর্ট ছবি (45×55mm)', w: 531, h: 650 },
    visa: { bn: 'ভিসা ছবি (35×45mm)', w: 413, h: 531 },
    stamp: { bn: 'স্ট্যাম্প ছবি (25×25mm)', w: 295, h: 295 },
    square300: { bn: '300×300 (Teletalk ধরন)', w: 300, h: 300 },
    signature: { bn: 'স্বাক্ষর (300×80)', w: 300, h: 80 }
  };

  /* Center-crop plan to fill target aspect, then scale to target px. */
  function imagePlan(srcW, srcH, targetW, targetH) {
    if (!(srcW > 0 && srcH > 0 && targetW > 0 && targetH > 0)) return null;
    var scale = Math.max(targetW / srcW, targetH / srcH);
    var cropW = Math.round(targetW / scale), cropH = Math.round(targetH / scale);
    return {
      sx: Math.round((srcW - cropW) / 2), sy: Math.round((srcH - cropH) / 2),
      cropW: cropW, cropH: cropH, outW: targetW, outH: targetH
    };
  }

  function fitPlan(srcW, srcH, maxW, maxH) {
    if (!(srcW > 0 && srcH > 0)) return null;
    var scale = Math.min(1, (maxW || srcW) / srcW, (maxH || srcH) / srcH);
    return { outW: Math.max(1, Math.round(srcW * scale)), outH: Math.max(1, Math.round(srcH * scale)) };
  }

  function uploadCheck(file, opts) {
    var o = opts || {}, problems = [], tips = [];
    var sizeKB = Math.ceil((file.size || 0) / 1024);
    if (!file.size) problems.push('ফাইল খালি (0 byte)');
    if (o.maxKB && sizeKB > o.maxKB) {
      problems.push('ফাইল ' + sizeKB + 'KB, সীমা ' + o.maxKB + 'KB');
      tips.push('ছবি হলে নিচের ছবি টুল দিয়ে ছোট করে নিন');
    }
    if (o.accept) {
      var ext = '.' + String(file.name || '').split('.').pop().toLowerCase();
      var ok = o.accept.split(',').some(function (a) {
        a = a.trim().toLowerCase(); if (a && a[0] !== '.' && a.indexOf('/') === -1) a = '.' + a;
        return a === ext || (a.endsWith('/*') && String(file.type || '').indexOf(a.slice(0, -1)) === 0) || a === String(file.type || '').toLowerCase();
      });
      if (!ok) problems.push('এই ধরনের ফাইল (' + ext + ') সাইট নেবে না, লাগবে: ' + o.accept);
    }
    if (o.minKB && sizeKB < o.minKB) problems.push('ফাইল খুব ছোট (' + sizeKB + 'KB), কমপক্ষে ' + o.minKB + 'KB লাগতে পারে');
    return { ok: problems.length === 0, sizeKB: sizeKB, problems: problems, tips: tips };
  }

  var CHECKLISTS = {
    'সাধারণ আবেদন': ['পাসপোর্ট সাইজ ছবি', 'NID কার্ডের কপি', 'মোবাইল নম্বর (চালু)', 'স্বাক্ষর'],
    'চাকরির আবেদন': ['পাসপোর্ট সাইজ ছবি', 'স্বাক্ষর', 'NID কপি', 'শিক্ষাগত সনদ', 'মোবাইল নম্বর', 'ইমেইল'],
    'ভর্তি আবেদন': ['পাসপোর্ট সাইজ ছবি', 'জন্ম নিবন্ধন / NID', 'মার্কশিট', 'পিতা-মাতার NID', 'মোবাইল নম্বর'],
    'পাসপোর্ট আবেদন': ['NID / জন্ম নিবন্ধন', 'ছবি', 'ঠিকানার প্রমাণ (বিলের কপি)', 'মোবাইল নম্বর'],
    'জন্ম নিবন্ধন': ['পিতা-মাতার NID', 'টিকা কার্ড / হাসপাতালের কাগজ', 'মোবাইল নম্বর']
  };

  /* Extract likely fields from OCR/pasted document text. Local only. */
  function extractFieldsFromText(text) {
    var t = bnDigits(String(text || '')), out = {};
    var phone = t.match(/(?:\+?880[\s-]?)?01[3-9]\d{8}/);
    if (phone) out.phone = phone[0].replace(/[\s-]/g, '');
    var email = t.match(/[^\s@]+@[^\s@]+\.[^\s@]+/);
    if (email) out.email = email[0].replace(/[.,;]+$/, '');
    var tNoPhone = phone ? t.replace(phone[0], ' ') : t;
    var nid = tNoPhone.match(/\b\d{17}\b|\b\d{13}\b|\b\d{10}\b/);
    if (nid && nid[0] !== out.phone) out.nid = nid[0];
    var dob = t.match(/\b(19|20)\d{2}[-/]\d{1,2}[-/]\d{1,2}\b|\b\d{1,2}[-/]\d{1,2}[-/](19|20)\d{2}\b/);
    if (dob) out.dob = dob[0];
    return out;
  }

  var api = {
    PROFILE_FIELDS: PROFILE_FIELDS, PHOTO_PRESETS: PHOTO_PRESETS, CHECKLISTS: CHECKLISTS,
    isHumanStopField: isHumanStopField, matchField: matchField,
    sanitizeProfile: sanitizeProfile, validateProfile: validateProfile, maskValue: maskValue,
    parsePageRanges: parsePageRanges, imagePlan: imagePlan, fitPlan: fitPlan,
    uploadCheck: uploadCheck, extractFieldsFromText: extractFieldsFromText
  };
  if (typeof globalThis !== 'undefined') globalThis.BrowserAgentShop = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  /* ---------------- UI (extension page only) ---------------- */
  if (typeof document === 'undefined') return;
  var $ = function (id) { return document.getElementById(id); };
  if (!$('shop-section')) return;

  var ext = (typeof browser !== 'undefined' && browser.storage) ? browser
    : (typeof chrome !== 'undefined' ? chrome : null);
  function storageGet(keys) {
    return new Promise(function (res) {
      if (!ext || !ext.storage) return res({});
      try {
        var p = ext.storage.local.get(keys, function (v) { res((ext.runtime && ext.runtime.lastError) ? {} : (v || {})); });
        if (p && p.then) p.then(function (v) { res(v || {}); }, function () { res({}); });
      } catch (e) { res({}); }
    });
  }
  function storageSet(obj) {
    return new Promise(function (res, rej) {
      if (!ext || !ext.storage) return rej(new Error('no-storage'));
      try {
        var p = ext.storage.local.set(obj, function () {
          if (ext.runtime && ext.runtime.lastError) rej(new Error('storage-failed')); else res();
        });
        if (p && p.then) p.then(res, rej);
      } catch (e) { rej(e); }
    });
  }
  function note(msg) { var el = $('shop-status'); if (el) el.textContent = msg; }
  function download(blob, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  }

  /* ---- Customer profiles (local only) ---- */
  var profiles = [], activeIdx = -1, profilesLoaded = false;
  function renderProfiles() {
    var sel = $('shop-customer'); if (!sel) return;
    sel.innerHTML = '';
    var o0 = document.createElement('option'); o0.value = '-1'; o0.textContent = '— নতুন কাস্টমার —'; sel.appendChild(o0);
    profiles.forEach(function (p, i) {
      var o = document.createElement('option'); o.value = String(i);
      o.textContent = (p.nameBn || p.name || 'কাস্টমার') + (p.phone ? ' · ' + maskValue('phone', p.phone) : '');
      sel.appendChild(o);
    });
    sel.value = String(activeIdx);
  }
  function fillProfileForm(p) {
    PROFILE_FIELDS.forEach(function (f) {
      var el = $('shop-f-' + f.key); if (el) el.value = (p && p[f.key]) || '';
    });
  }
  function readProfileForm() {
    var p = {};
    PROFILE_FIELDS.forEach(function (f) {
      var el = $('shop-f-' + f.key); if (el) p[f.key] = el.value;
    });
    return sanitizeProfile(p);
  }
  storageGet(['baShopProfiles']).then(function (v) {
    profilesLoaded = true;
    profiles = Array.isArray(v.baShopProfiles) ? v.baShopProfiles.map(sanitizeProfile) : [];
    renderProfiles();
  });
  $('shop-customer').addEventListener('change', function () {
    activeIdx = Number(this.value);
    fillProfileForm(activeIdx >= 0 ? profiles[activeIdx] : {});
  });
  $('shop-customer-save').addEventListener('click', function () {
    if (!$('shop-consent').checked) { note('কাস্টমারের অনুমতি নিয়ে টিক দিন, তারপর সেভ করুন। তথ্য শুধু এই কম্পিউটারেই থাকবে।'); return; }
    var v = validateProfile(readProfileForm());
    if (v.errors.length) { note(v.errors.join(' · ')); return; }
    if (!profilesLoaded) { note('কাস্টমার তালিকা এখনো লোড হয়নি — একটু পরে আবার চেষ্টা করুন।'); return; }
    var next = profiles.slice();
    if (activeIdx >= 0) next[activeIdx] = v.profile; else next.push(v.profile);
    storageSet({ baShopProfiles: next }).then(function () {
      profiles = next; if (activeIdx < 0) activeIdx = profiles.length - 1;
      renderProfiles(); $('shop-consent').checked = false;
      note('✓ কাস্টমার সেভ হয়েছে (শুধু এই কম্পিউটারে)।');
    }).catch(function () { note('⚠ সেভ হয়নি — ব্রাউজারের জায়গা/অনুমতি যাচাই করুন।'); });
  });
  $('shop-customer-delete').addEventListener('click', function () {
    if (activeIdx < 0) { note('আগে কাস্টমার বেছে নিন।'); return; }
    if (!window.confirm('এই কাস্টমারের তথ্য মুছে ফেলবেন?')) return;
    var nextDel = profiles.slice(); nextDel.splice(activeIdx, 1);
    storageSet({ baShopProfiles: nextDel }).then(function () {
      profiles = nextDel; activeIdx = -1;
      renderProfiles(); fillProfileForm({}); $('shop-consent').checked = false;
      note('কাস্টমারের তথ্য মুছে ফেলা হয়েছে।');
    }).catch(function () { note('⚠ মোছা সেভ হয়নি।'); });
  });

  /* ---- Form fill on active tab ---- */
  function fillInPage(profile, aliases, expectedHost) {
    if (expectedHost && location.host !== expectedHost) return { filled: 0, skippedSecret: 0, unmatched: 0, skippedExisting: 0, captcha: false, hostMismatch: true };
    // Runs in page. Same rules as matchField/isHumanStopField above.
    var stopRe = /(pass(word|code|phrase)|otp|one[- ]?time|verification|code sent|sent to your|captcha|recaptcha|hcaptcha|turnstile|\bpin\b|mpin|cvv|cvc|card number|card ?holder|name on card|credit card|debit card|bkash|nagad|rocket|upay|mobile banking|payment|pay now|পাসওয়ার্ড|ওটিপি|ক্যাপচা|পিন|কার্ড নম্বর|কার্ড নাম্বার|পেমেন্ট|বিকাশ|নগদ|রকেট|উপায়|মোবাইল ব্যাংকিং)/i;
    var otherRe = /(guardian|nominee|spouse|husband|wife|referee|emergency|username|user name|bank|branch|account holder|ip address|website|school|college|institute|university|exam|surname|filename|file name|mother tongue|passport|পাসপোর্ট|অভিভাবক|নমিনি|স্বামী|স্ত্রী|জরুরি|বিদ্যালয়)/i;
    function norm(x) { return String(x || '').toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim(); }
    var filled = 0, skippedSecret = 0, unmatched = 0, skippedExisting = 0;
    document.querySelectorAll('input, textarea, select').forEach(function (el) {
      var type = (el.getAttribute('type') || '').toLowerCase();
      if (['hidden','submit','button','file','checkbox','radio','image','reset'].indexOf(type) !== -1) return;
      if (el.disabled || el.readOnly) return;
      var rect = el.getBoundingClientRect();
      if (!rect.width && !rect.height) return;
      var cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return;
      var label = '';
      if (el.id) { var l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (l) label = l.textContent; }
      if (!label && el.closest('label')) label = el.closest('label').textContent;
      var ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      var desc = norm([label, el.name, el.id, el.placeholder, el.getAttribute('aria-label')].join(' '));
      if (type === 'password' || /one-time-code|cc-|current-password|new-password/.test(ac) || stopRe.test(desc)) { skippedSecret++; return; }
      if (otherRe.test(desc)) { unmatched++; return; }
      if (/(father|mother|পিতা|মাতা)/.test(desc) && !/(father'?s name|mother'?s name|পিতার নাম|মাতার নাম)/.test(desc)) { unmatched++; return; }
      var formEl = el.closest('form');
      if (formEl && stopRe.test(norm(formEl.textContent).slice(0, 2000))) { skippedSecret++; return; }
      var key = null;
      if (ac === 'name') key = 'name';
      else if (ac === 'email') key = 'email';
      else if (ac === 'tel' || ac === 'tel-national') key = 'phone';
      else if (ac.indexOf('street-address') !== -1 || ac === 'address-line1') key = 'address';
      else if (ac === 'postal-code') key = 'postOffice';
      else if (ac === 'bday') key = 'dob';
      else if (/email/.test(desc)) key = 'email';
      else {
        var best = 0;
        Object.keys(aliases).forEach(function (k) {
          aliases[k].forEach(function (a) {
            if (a && desc.indexOf(a) !== -1 && a.length > best) { best = a.length; key = k; }
          });
        });
      }
      if (!key || !profile[key]) { unmatched++; return; }
      if (el.tagName !== 'SELECT' && el.value && String(el.value).trim()) { skippedExisting++; return; }
      var val = profile[key];
      if (type === 'date') {
        var m = String(val).match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/) || String(val).match(/(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
        if (!m) { unmatched++; return; }
        val = m[1].length === 4
          ? m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2)
          : m[3] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[1]).slice(-2);
      }
      if (el.tagName === 'SELECT') {
        var done = false;
        Array.prototype.forEach.call(el.options, function (o) {
          if (!done && (o.value.toLowerCase() === val.toLowerCase() || o.textContent.trim().toLowerCase() === val.toLowerCase())) { el.value = o.value; done = true; }
        });
        if (!done) { unmatched++; return; }
      } else {
        var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        var setter = Object.getOwnPropertyDescriptor(proto, 'value');
        if (setter && setter.set) setter.set.call(el, val); else el.value = val;
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      if (!el.value || String(el.value).trim() === '') { unmatched++; return; }
      el.setAttribute('data-ba-shop-filled', '1');
      el.style.outline = '2px solid #22c55e';
      filled++;
    });
    var captcha = !!document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], .g-recaptcha, .h-captcha, [class*="captcha" i]');
    return { filled: filled, skippedSecret: skippedSecret, unmatched: unmatched, skippedExisting: skippedExisting, captcha: captcha };
  }

  $('shop-form-fill').addEventListener('click', function () {
    var profile = readProfileForm();
    if (!profile.name && !profile.nameBn) { note('আগে কাস্টমারের নামসহ তথ্য বসান বা সেভ করা কাস্টমার বেছে নিন।'); return; }
    if (!ext || !ext.tabs || !ext.scripting) { note('এই ব্রাউজারে পেজে লেখা যাচ্ছে না।'); return; }
    var aliases = {};
    PROFILE_FIELDS.forEach(function (f) { aliases[f.key] = f.aliases.map(normalize); });
    note('পেজে ফর্ম খুঁজছি…');
    Promise.resolve(ext.tabs.query({ active: true, currentWindow: true })).then(function (tabs) {
      var tab = tabs && tabs[0];
      if (!tab || !tab.id || /^(chrome|edge|about|moz-extension|chrome-extension|file|view-source):/.test(tab.url || '')) {
        note('আবেদনের পেজটা খুলে সেই ট্যাবে থাকুন, তারপর আবার চাপুন। (প্যানেল ট্যাবে থাকলে হবে না — side panel খুলুন।)'); return;
      }
      var host = tab.url;
      try { host = new URL(tab.url).host; } catch (e) {}
      if (!window.confirm('এই সাইটে কাস্টমারের তথ্য বসানো হবে:\n' + host + '\n' + (tab.title || '') + '\nকাস্টমার: ' + (profile.nameBn || profile.name || '') + (profile.phone ? ' · ' + maskValue('phone', profile.phone) : '') + '\n\nঠিক সাইট ও ঠিক কাস্টমার হলে OK চাপুন।')) {
        note('বাতিল করা হয়েছে।'); return;
      }
      return Promise.resolve(ext.scripting.executeScript({
        target: { tabId: tab.id }, func: fillInPage, args: [profile, aliases, host]
      })).then(function (res) {
        var r = res && res[0] && res[0].result;
        if (!r) { note('ফর্ম পাওয়া যায়নি। পেজটা আবার লোড করে চেষ্টা করুন।'); return; }
        if (r.hostMismatch) { note('⚠ পেজ বদলে গেছে — তথ্য বসানো হয়নি। আবার চেষ্টা করুন।'); return; }
        var msg = (r.filled ? '✓ ' : '⚠ ') + r.filled + 'টি ঘর পূরণ হয়েছে (সবুজ দাগ)। নিজে যাচাই করে Submit করুন। এজেন্ট চালাবেন না এই পেজে — কাস্টমারের তথ্য মডেলে যাবে না সেজন্য।';
        if (r.skippedExisting) msg += ' আগে থেকে ভরা ' + r.skippedExisting + 'টি ঘর ছোঁয়া হয়নি।';
        if (r.unmatched) msg += ' ' + r.unmatched + 'টি ঘর মেলেনি — নিজে বসান।';
        if (r.skippedSecret) msg += ' পাসওয়ার্ড/OTP/পেমেন্টের ' + r.skippedSecret + 'টি ঘর ছোঁয়া হয়নি — ওগুলো নিজে বসান।';
        if (r.captcha) msg += ' ⚠ CAPTCHA আছে — নিজে সমাধান করুন।';
        note(msg);
      });
    }).catch(function () { note('পেজে লেখা যায়নি। সাইটের অনুমতি Allow করে আবার চেষ্টা করুন।'); });
  });

  /* ---- Checklist ---- */
  var clSel = $('shop-checklist-type');
  Object.keys(CHECKLISTS).forEach(function (k) {
    var o = document.createElement('option'); o.value = k; o.textContent = k; clSel.appendChild(o);
  });
  function renderChecklist() {
    var ul = $('shop-checklist'); ul.innerHTML = '';
    (CHECKLISTS[clSel.value] || []).forEach(function (item) {
      var li = document.createElement('li');
      var cb = document.createElement('input'); cb.type = 'checkbox';
      li.appendChild(cb); li.appendChild(document.createTextNode(' ' + item));
      ul.appendChild(li);
    });
  }
  clSel.addEventListener('change', renderChecklist); renderChecklist();

  /* ---- Upload helper + photo ---- */
  var lastPhotoBlob = null;
  $('shop-upload-check').addEventListener('click', function () {
    var f = $('shop-upload-file').files[0];
    if (!f) { note('আগে ফাইল বেছে নিন।'); return; }
    var r = uploadCheck(f, {
      maxKB: Number($('shop-upload-maxkb').value) || 0,
      accept: $('shop-upload-accept').value.trim()
    });
    note(r.ok ? '✓ ফাইল ঠিক আছে (' + r.sizeKB + 'KB)। সাইটের Upload বোতামে এই ফাইলটাই বেছে নিন — ব্রাউজারের নিয়মে extension নিজে ফাইল বসাতে পারে না।'
      : '⚠ ' + r.problems.join(' · ') + (r.tips.length ? ' — ' + r.tips.join(' ') : ''));
  });

  function processPhoto() {
    var f = $('shop-photo-file').files[0];
    if (!f) { note('আগে ছবি বেছে নিন।'); return Promise.resolve(null); }
    var preset = PHOTO_PRESETS[$('shop-photo-preset').value];
    var maxKB = Number($('shop-photo-maxkb').value) || 0;
    return createImageBitmap(f).then(function (bmp) {
      var plan = preset ? imagePlan(bmp.width, bmp.height, preset.w, preset.h)
        : fitPlan(bmp.width, bmp.height, 1200, 1200);
      var canvas = document.createElement('canvas');
      canvas.width = plan.outW; canvas.height = plan.outH;
      var ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, plan.outW, plan.outH);
      if (preset) ctx.drawImage(bmp, plan.sx, plan.sy, plan.cropW, plan.cropH, 0, 0, plan.outW, plan.outH);
      else ctx.drawImage(bmp, 0, 0, plan.outW, plan.outH);
      if (bmp.close) bmp.close();
      function encode(q) {
        return new Promise(function (res) { canvas.toBlob(res, 'image/jpeg', q); });
      }
      var qualities = [0.92, 0.85, 0.75, 0.65, 0.55, 0.45, 0.35];
      var chain = Promise.resolve(null);
      qualities.forEach(function (q) {
        chain = chain.then(function (best) {
          if (best && (!maxKB || best.size <= maxKB * 1024)) return best;
          return encode(q).then(function (b) { return b || best; });
        });
      });
      return chain.then(function (blob) {
        lastPhotoBlob = blob;
        var img = $('shop-photo-preview');
        if (img && blob) { img.src = URL.createObjectURL(blob); img.hidden = false; }
        note(blob ? '✓ ছবি তৈরি: ' + plan.outW + '×' + plan.outH + 'px, ' + Math.round(blob.size / 1024) + 'KB' +
          (maxKB && blob.size > maxKB * 1024 ? ' — তবু সীমার উপরে, ছোট preset নিন' : '')
          : 'ছবি বানানো যায়নি।');
        return blob;
      });
    }).catch(function () { note('এই ছবি পড়া যায়নি (HEIC হলে JPG করে আনুন)।'); return null; });
  }
  $('shop-photo-make').addEventListener('click', processPhoto);
  $('shop-photo-download').addEventListener('click', function () {
    processPhoto().then(function (b) { if (b) download(b, 'photo.jpg'); });
  });
  $('shop-photo-sheet').addEventListener('click', function () {
    processPhoto().then(function (b) {
      if (!b) return;
      var img = new Image();
      img.onload = function () {
        var c = document.createElement('canvas'); c.width = 1200; c.height = 1800; /* 4×6in @300dpi */
        var ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 1200, 1800);
        for (var r = 0; r < 2; r++) for (var col = 0; col < 2; col++) {
          ctx.drawImage(img, 60 + col * 560, 60 + r * 860, 531, 650);
        }
        c.toBlob(function (sheet) { if (sheet) download(sheet, 'photo-sheet-4x6.jpg'); }, 'image/jpeg', 0.92);
        note('✓ 4×6 শিটে ৪টি ছবি তৈরি — প্রিন্টের সময় Actual size / 100% বেছে নিন।');
      };
      img.src = URL.createObjectURL(b);
    });
  });

  /* ---- PDF merge/split (pdf-lib lazy) + print ---- */
  var pdfLibPromise = null;
  function loadPdfLib() {
    if (globalThis.PDFLib) return Promise.resolve(globalThis.PDFLib);
    if (!pdfLibPromise) {
      pdfLibPromise = new Promise(function (res, rej) {
        var s = document.createElement('script');
        s.src = 'pdf-lib.min.js';
        s.onload = function () { res(globalThis.PDFLib); };
        s.onerror = function () { pdfLibPromise = null; rej(new Error('pdf-lib load failed')); };
        document.head.appendChild(s);
      });
    }
    return pdfLibPromise;
  }
  function readFiles(input) {
    return Promise.all(Array.prototype.map.call(input.files, function (f) {
      return f.arrayBuffer().then(function (buf) { return { name: f.name, buf: buf }; });
    }));
  }
  $('shop-pdf-merge').addEventListener('click', function () {
    var input = $('shop-pdf-files');
    if (input.files.length < 2) { note('মার্জ করতে কমপক্ষে ২টি PDF বেছে নিন।'); return; }
    note('PDF মার্জ হচ্ছে…');
    Promise.all([loadPdfLib(), readFiles(input)]).then(function (r) {
      var PDFLib = r[0];
      return PDFLib.PDFDocument.create().then(function (out) {
        var chain = Promise.resolve();
        r[1].forEach(function (f) {
          chain = chain.then(function () {
            return PDFLib.PDFDocument.load(f.buf).then(function (src) {
              return out.copyPages(src, src.getPageIndices()).then(function (pages) {
                pages.forEach(function (p) { out.addPage(p); });
              });
            });
          });
        });
        return chain.then(function () { return out.save(); });
      });
    }).then(function (bytes) {
      download(new Blob([bytes], { type: 'application/pdf' }), 'merged.pdf');
      note('✓ merged.pdf তৈরি।');
    }).catch(function () { note('PDF মার্জ হয়নি — পাসওয়ার্ড-দেওয়া PDF খোলা যায় না।'); });
  });
  $('shop-pdf-split').addEventListener('click', function () {
    var input = $('shop-pdf-files');
    if (!input.files.length) { note('আগে PDF বেছে নিন।'); return; }
    var rangeText = $('shop-pdf-pages').value.trim();
    note('PDF ভাগ হচ্ছে…');
    Promise.all([loadPdfLib(), readFiles(input)]).then(function (r) {
      var PDFLib = r[0];
      return PDFLib.PDFDocument.load(r[1][0].buf).then(function (src) {
        var idx = rangeText ? parsePageRanges(rangeText, src.getPageCount()) : src.getPageIndices();
        if (!idx.length) throw new Error('no-pages');
        return PDFLib.PDFDocument.create().then(function (out) {
          return out.copyPages(src, idx).then(function (pages) {
            pages.forEach(function (p) { out.addPage(p); });
            return out.save();
          });
        });
      });
    }).then(function (bytes) {
      download(new Blob([bytes], { type: 'application/pdf' }), 'split.pdf');
      note('✓ split.pdf তৈরি।');
    }).catch(function () { note('PDF ভাগ হয়নি — পৃষ্ঠা নম্বর (যেমন 1-3,5) আর ফাইল যাচাই করুন। পাসওয়ার্ড-দেওয়া PDF হবে না।'); });
  });
  $('shop-print').addEventListener('click', function () {
    var f = $('shop-pdf-files').files[0] || $('shop-photo-file').files[0];
    if (!f) { note('প্রিন্টের জন্য PDF বা ছবি বেছে নিন।'); return; }
    var url = URL.createObjectURL(f);
    var w = window.open(url, '_blank');
    if (!w) { note('নতুন ট্যাব খুলতে দেওয়া হয়নি — popup allow করুন।'); return; }
    note('ফাইল নতুন ট্যাবে খুলেছে — Ctrl+P দিয়ে প্রিন্ট করুন, Actual size / 100% বেছে নিন।');
  });

  /* ---- Document scan / OCR (free, local) ---- */
  $('shop-ocr-run').addEventListener('click', function () {
    var f = $('shop-ocr-file').files[0];
    var pasted = $('shop-ocr-text').value.trim();
    function applyText(text, how) {
      var found = extractFieldsFromText(text);
      var keys = Object.keys(found);
      if (!keys.length) { note(how + ' থেকে NID/মোবাইল/ইমেইল/জন্ম তারিখ পাওয়া যায়নি — নিজে বসান।'); return; }
      keys.forEach(function (k) { var el = $('shop-f-' + k); if (el && !el.value) el.value = found[k]; });
      note('✓ ' + how + ' থেকে পাওয়া গেছে: ' + keys.join(', ') + ' — যাচাই করে সেভ করুন।');
    }
    if (pasted) { applyText(pasted, 'লেখা'); return; }
    if (!f) { note('ডকুমেন্টের ছবি বেছে নিন, অথবা লেখা paste করুন।'); return; }
    if (typeof TextDetector !== 'undefined') {
      createImageBitmap(f).then(function (bmp) {
        return new TextDetector().detect(bmp);
      }).then(function (blocks) {
        applyText(blocks.map(function (b) { return b.rawValue; }).join('\n'), 'স্ক্যান');
      }).catch(function () { note('স্ক্যান পড়া যায়নি — লেখা paste করে চেষ্টা করুন।'); });
    } else {
      note('এই ব্রাউজারে built-in OCR নেই। ছবি থেকে লেখা কপি করে নিচে paste করুন — NID/মোবাইল নিজে বের করে বসিয়ে দেব। (ভারী OCR bundle পরে যোগ করা যাবে।)');
    }
  });
})();
