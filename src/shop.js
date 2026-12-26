/* Computer-shop tools: আবেদন/form fill, upload helper, photo, PDF, print,
 * customer profiles (local only), document text extraction.
 * Safety: password/OTP/CAPTCHA/payment/PIN fields are NEVER filled —
 * human stops and does those steps. Customer profiles stay in
 * storage.local on this computer and are never sent to any model;
 * with a shop PIN set they are AES-GCM encrypted at rest, auto-lock
 * after idle, and expire after PROFILE_TTL_MS (see below).
 * PDF merge/split uses vendored pdf-lib (MIT, see pdf-lib.LICENSE.md),
 * loaded lazily only when a PDF button is pressed. */
(function () {
  'use strict';

  var PROFILE_FIELDS = [
    { key: 'name', bn: 'নাম (English)', aliases: ['name', 'full name', 'applicant name', 'english name', 'name in english', 'name (english)', 'নাম (english)', 'ইংরেজি নাম', 'নাম ইংরেজিতে'] },
    { key: 'nameBn', bn: 'নাম (বাংলা)', aliases: ['name in bengali', 'name in bangla', 'bangla name', 'bengali name', 'name (bangla)', 'name (bengali)', 'বাংলা নাম', 'নাম বাংলায়', 'নাম (বাংলা)'] },
    { key: 'father', bn: 'পিতার নাম', aliases: ['father', "father's name", 'পিতা', 'পিতার নাম'] },
    { key: 'mother', bn: 'মাতার নাম', aliases: ['mother', "mother's name", 'মাতা', 'মাতার নাম'] },
    { key: 'dob', bn: 'জন্ম তারিখ', aliases: ['date of birth', 'dob', 'birth date', 'জন্ম তারিখ', 'জন্মতারিখ'] },
    { key: 'nid', bn: 'NID নম্বর', aliases: ['nid', 'national id', 'national identity', 'জাতীয় পরিচয়পত্র', 'এনআইডি'] },
    { key: 'phone', bn: 'মোবাইল নম্বর', aliases: ['mobile', 'phone', 'contact number', 'মোবাইল', 'ফোন', 'যোগাযোগ'] },
    { key: 'email', bn: 'ইমেইল', aliases: ['email', 'e-mail', 'ইমেইল'] },
    { key: 'address', bn: 'ঠিকানা', aliases: ['address', 'ঠিকানা'] },
    { key: 'presentAddress', bn: 'বর্তমান ঠিকানা', aliases: ['present address', 'current address', 'বর্তমান ঠিকানা'] },
    { key: 'permanentAddress', bn: 'স্থায়ী ঠিকানা', aliases: ['permanent address', 'স্থায়ী ঠিকানা'] },
    { key: 'district', bn: 'জেলা', aliases: ['district', 'জেলা'] },
    { key: 'upazila', bn: 'উপজেলা', aliases: ['upazila', 'thana', 'উপজেলা', 'থানা'] },
    { key: 'postOffice', bn: 'ডাকঘর / পোস্ট কোড', aliases: ['post office', 'postal code', 'post code', 'ডাকঘর', 'পোস্ট কোড'] },
    { key: 'gender', bn: 'লিঙ্গ', aliases: ['gender', 'sex', 'লিঙ্গ'] },
    { key: 'religion', bn: 'ধর্ম', aliases: ['religion', 'ধর্ম'] },
    { key: 'birthReg', bn: 'জন্ম নিবন্ধন নম্বর', aliases: ['birth registration', 'জন্ম নিবন্ধন'] },
    { key: 'occupation', bn: 'পেশা', aliases: ['occupation', 'profession', 'পেশা'] }
  ];

  /* Strong stop words always block. The bare word payment/পেমেন্ট is
   * scoped (P2): it blocks a payment field itself, a payment-detail
   * field, or a field inside a payment group (contextText = immediate
   * fieldset/group label only, never whole-form text) — but not e.g.
   * "Name for payment receipt" in a form that merely mentions payment. */
  var STRONG_STOP_RE = /(pass(word|code|phrase)|otp|one[- ]?time|verification|code sent|sent to your|captcha|recaptcha|hcaptcha|turnstile|\bpin\b|mpin|cvv|cvc|card number|card ?holder|name on card|credit card|debit card|bkash|nagad|rocket|upay|mobile banking|pay now|পাসওয়ার্ড|ওটিপি|ক্যাপচা|পিন|কার্ড নম্বর|কার্ড নাম্বার|বিকাশ|নগদ|রকেট|উপায়|মোবাইল ব্যাংকিং)/i;
  var PAYMENT_WORD_RE = /(payment|পেমেন্ট)/i;
  var PAYMENT_DETAIL_RE = /(amount|method|transaction|trx|account|পরিমাণ|মাধ্যম|হিসাব)/i;
  var OTHER_PERSON_RE = /(guardian|nominee|spouse|husband|wife|referee|emergency|username|user name|bank|branch|account holder|ip address|website|school|college|institute|university|exam|surname|filename|file name|mother tongue|passport|পাসপোর্ট|অভিভাবক|নমিনি|স্বামী|স্ত্রী|জরুরি|বিদ্যালয়)/i;
  /* Gov/Teletalk profile keys (aliases live in shop-plus.js GOV_FIELDS,
   * merged into the fill at click time; keys listed here so profiles
   * save/load even before that module runs). */
  var GOV_PROFILE_KEYS = ['division', 'quota', 'marital', 'blood', 'permanentAddress', 'presentAddress',
    'sscRoll', 'sscReg', 'sscBoard', 'sscYear', 'sscGpa', 'hscRoll', 'hscReg', 'hscBoard', 'hscYear', 'hscGpa'];

  function longestAlias(text, fields) {
    var best = null, bestLen = 0, bestAt = -1;
    (fields || []).forEach(function (f) {
      (f.aliases || []).forEach(function (a) {
        var na = normalize(a), at = na ? text.indexOf(na) : -1;
        if (at !== -1 && na.length > bestLen) { best = f.key; bestLen = na.length; bestAt = at; }
      });
    });
    return best ? { key: best, len: bestLen, at: bestAt } : null;
  }

  /* Descriptor separation: label/name/id are the field's identity;
   * placeholder is only a hint/example. The two are NEVER joined into
   * one string — joining invents phrases that exist in neither
   * (label "Name" + placeholder "Father's name" -> father, label
   * "Mobile" + placeholder "Guardian …" -> blocked, label "নাম" +
   * placeholder "English-এ লিখুন" -> nameBn). Primary decides first;
   * placeholder is a fallback only when primary + autocomplete say
   * nothing, plus one narrow refinement: a script qualifier
   * (English/বাংলা) in the placeholder for a generic name field. */
  function descriptorParts(desc) {
    var d = desc || {};
    return {
      primary: normalize([d.label, d.name, d.id].join(' ')),
      placeholder: normalize(d.placeholder)
    };
  }
  function paymentStopsSegment(text) {
    if (!text || !PAYMENT_WORD_RE.test(text)) return false;
    if (PAYMENT_DETAIL_RE.test(text)) return true;
    var hit = longestAlias(text, PROFILE_FIELDS);
    if (!hit) return true; /* the payment field itself */
    /* "Payment mobile number" blocks; "Mobile number for payment" fills. */
    return text.search(PAYMENT_WORD_RE) < hit.at;
  }
  function isHumanStopField(desc, contextText) {
    var d = desc || {};
    if (String(d.type || '').toLowerCase() === 'password') return true;
    var ac = String(d.autocomplete || '').toLowerCase();
    if (/one-time-code|cc-|current-password|new-password/.test(ac)) return true;
    var parts = descriptorParts(d);
    /* Strong stop words block from either segment: a bland label with
     * placeholder "Enter OTP" is still an OTP field. */
    if (STRONG_STOP_RE.test(parts.primary) ||
        STRONG_STOP_RE.test(parts.placeholder)) return true;
    var ctx = normalize(contextText != null ? contextText : d.context);
    if (ctx && (STRONG_STOP_RE.test(ctx) || PAYMENT_WORD_RE.test(ctx))) return true;
    if (paymentStopsSegment(parts.primary)) return true;
    /* Placeholder payment wording blocks only when it describes a
     * payment-detail field itself, or when the primary segment does
     * not already identify an ordinary field (placeholder is then
     * the descriptor). "Mobile" + "payment confirmation-এর জন্য"
     * still fills; "Mobile" + "payment amount" does not. */
    if (PAYMENT_WORD_RE.test(parts.placeholder)) {
      if (PAYMENT_DETAIL_RE.test(parts.placeholder)) return true;
      if (!longestAlias(parts.primary, PROFILE_FIELDS) &&
          paymentStopsSegment(parts.placeholder)) return true;
    }
    return false;
  }

  function hasBangla(s) { return /[\u0980-\u09FF]/.test(String(s || '')); }
  /* Script guard: a Bangla-name field only ever gets Bangla text, and an
   * English-name field never gets a Bangla-only value (wrong-field fill). */
  function valueFitsField(key, value) {
    var v = String(value || '').trim();
    if (!v) return false;
    if (key === 'nameBn') return hasBangla(v) && !/[A-Za-z]/.test(v);
    if (key === 'name') return /[A-Za-z]/.test(v) && !hasBangla(v);
    return true;
  }
  /* Script qualifier for a name field, or null. "নাম (English)" is the
   * English name — the bare-নাম rule below must never claim it. */
  function nameScriptQualifier(text) {
    var t = normalize(text);
    if (/(english|ইংরেজি)/.test(t)) return 'name';
    if (/(bangla|bengali|বাংলা|বাংলায়)/.test(t)) return 'nameBn';
    return null;
  }
  /* Label-meaning routing that must win over autocomplete hints: a father's
   * name field often carries autocomplete="name", and present/permanent
   * address fields both carry street-address. The visible label decides. */
  function explicitFieldKey(text) {
    var t = normalize(text);
    if (/(father'?s name|father name|পিতার নাম)/.test(t) || t === 'father' || t === 'পিতা') return 'father';
    if (/(mother'?s name|mother name|মাতার নাম)/.test(t) || t === 'mother' || t === 'মাতা') return 'mother';
    if (/(name in (bangla|bengali)|bangla name|bengali name|name \(bangla\)|name \(bengali\)|বাংলা নাম|নাম বাংলায়|নাম \(বাংলা\))/.test(t)) return 'nameBn';
    if (/(name in english|english name|name \(english\)|নাম \(english\)|ইংরেজি নাম|নাম ইংরেজিতে|ইংরেজিতে নাম)/.test(t) ||
        /(^| )(name en|en name)( |$)/.test(t)) return 'name';
    if (/(^| )(name bn|bn name)( |$)/.test(t)) return 'nameBn';
    if (/(present address|current address|বর্তমান ঠিকানা)/.test(t)) return 'presentAddress';
    if (/(permanent address|স্থায়ী ঠিকানা)/.test(t)) return 'permanentAddress';
    if (/(^| )নাম( |$)/.test(t) || /(^| )আবেদনকারীর নাম( |$)/.test(t)) return 'nameBn';
    return null;
  }

  function normalize(s) {
    return String(s || '').toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  /* One descriptor segment -> {key} | {blocked:true} | null.
   * Blocked = this segment names someone/something else (guardian,
   * father's mobile, a bare "Permanent"), so no fallback may fill it. */
  function matchSegment(text) {
    var t = normalize(text);
    if (!t) return null;
    if (OTHER_PERSON_RE.test(t)) return { blocked: true };
    if (/(father|mother|পিতা|মাতা)/.test(t) &&
        !/(father'?s name|mother'?s name|father name|mother name|পিতার নাম|মাতার নাম|^\s*(father|mother|পিতা|মাতা)\s*$)/.test(t)) {
      return { blocked: true };
    }
    if (/(father|mother|পিতা|মাতা)/.test(t) &&
        /(mobile|phone|email|nid|national|মোবাইল|ফোন|ইমেইল|এনআইডি)/.test(t)) {
      return { blocked: true };
    }
    var explicit = explicitFieldKey(t);
    if (explicit) return { key: explicit };
    /* A lone modifier ("Permanent", "Present", "স্থায়ী") is half a
     * label: never let a generic placeholder/address fill it. */
    if (/^(permanent|present|current|স্থায়ী|বর্তমান)$/.test(t)) return { blocked: true };
    if (/email/.test(t)) return { key: 'email' };
    var hit = longestAlias(t, PROFILE_FIELDS);
    /* Gov/Teletalk patterns (shop-plus.js) win when their alias is the
     * longer/more specific one, e.g. permanent address over address. */
    var plus = (typeof globalThis !== 'undefined' && globalThis.BrowserAgentShopPlus) || null;
    if (plus && plus.GOV_FIELDS) {
      var gov = longestAlias(t, plus.GOV_FIELDS);
      if (gov && (!hit || gov.len > hit.len)) return { key: gov.key };
    }
    return hit ? { key: hit.key } : null;
  }
  function isGenericNameSegment(text) {
    var t = normalize(text);
    return /(^| )(name|নাম)( |$)/.test(t) &&
      !/(father|mother|পিতা|মাতা|guardian|অভিভাবক)/.test(t);
  }

  /* Map a page field description to a profile key, or null.
   * Human-stop fields always return null. */
  function matchField(desc) {
    if (isHumanStopField(desc)) return null;
    var d = desc || {};
    var parts = descriptorParts(d);
    var primary = matchSegment(parts.primary);
    if (primary && primary.blocked) return null;
    /* Generic name + script qualifier split across label/placeholder
     * ("নাম" + "English-এ লিখুন", "Name" + "বাংলায় লিখুন",
     * "Bangla" + "Name"): the qualifier decides the script, but a
     * qualifier already in the primary segment wins over the hint. */
    if (!nameScriptQualifier(parts.primary) &&
        nameScriptQualifier(parts.placeholder) &&
        isGenericNameSegment(parts.primary)) {
      return nameScriptQualifier(parts.placeholder);
    }
    if (!nameScriptQualifier(parts.placeholder) &&
        nameScriptQualifier(parts.primary) &&
        isGenericNameSegment(parts.placeholder) &&
        !(primary && primary.key)) {
      return nameScriptQualifier(parts.primary);
    }
    if (primary && primary.key &&
        (primary.key === 'father' || primary.key === 'mother' ||
         primary.key === 'nameBn' || primary.key === 'name' ||
         primary.key === 'presentAddress' ||
         primary.key === 'permanentAddress')) {
      return primary.key; /* label meaning beats autocomplete */
    }
    var ac = normalize(d.autocomplete);
    if (ac === 'name') return 'name';
    if (ac === 'email') return 'email';
    if (ac === 'tel' || ac === 'tel national') return 'phone';
    if (ac === 'bday') return 'dob';
    if (ac.indexOf('street address') !== -1 || ac === 'address line1') return 'address';
    if (ac === 'postal code') return 'postOffice';
    if (primary && primary.key) return primary.key;
    /* Placeholder fallback: only now, and judged on its own. */
    var hint = matchSegment(parts.placeholder);
    if (hint && hint.key) return hint.key;
    return null;
  }

  /* Merge shop-plus GOV_FIELDS aliases into the alias map sent to the
   * page, so the UI fill really uses the gov/Teletalk pattern module. */
  function mergeGovAliases(base, govFields) {
    var out = {};
    Object.keys(base || {}).forEach(function (k) { out[k] = (base[k] || []).slice(); });
    (govFields || []).forEach(function (f) {
      if (!out[f.key]) out[f.key] = [];
      (f.aliases || []).forEach(function (a) {
        var na = normalize(a);
        if (na && out[f.key].indexOf(na) === -1) out[f.key].push(na);
      });
    });
    return out;
  }

  function profileForFill(p) {
    var out = {};
    Object.keys(p || {}).forEach(function (k) { out[k] = p[k]; });
    /* Present/permanent stay separate: a generic address is never copied
     * into either (it is unknown which one it is — wrong-field fill). */
    return out;
  }

  /* ---- Choice matching (select / radio / checkbox) ----
   * Profile "Male" must match option value M, label পুরুষ, "Male (পুরুষ)";
   * token-boundary matching so Male never matches Female. */
  var CHOICE_SYNONYMS = {
    male: ['male', 'm', 'পুরুষ', 'man'],
    female: ['female', 'f', 'মহিলা', 'নারী', 'woman'],
    other: ['other', 'others', 'other gender', 'others gender', 'অন্যান্য', 'third gender', 'third', 'তৃতীয় লিঙ্গ', 'তৃতীয়', 'hijra', 'হিজড়া', 'transgender', 'non binary', 'nonbinary'],
    islam: ['islam', 'muslim', 'ইসলাম', 'মুসলিম'],
    hindu: ['hindu', 'hinduism', 'হিন্দু', 'সনাতন'],
    christian: ['christian', 'christianity', 'খ্রিস্টান', 'খ্রীষ্টান'],
    buddhist: ['buddhist', 'buddhism', 'বৌদ্ধ'],
    general: ['general', 'none', 'no quota', 'not applicable', 'n/a', 'সাধারণ', 'কোটা নেই'],
    freedomFighter: ['freedom fighter', 'freedom fighter quota', 'ff', 'মুক্তিযোদ্ধা', 'মুক্তিযোদ্ধা কোটা'],
    disabled: ['disabled', 'physically disabled', 'physically challenged', 'প্রতিবন্ধী'],
    tribal: ['tribal', 'ethnic', 'ক্ষুদ্র নৃগোষ্ঠী', 'উপজাতি'],
    married: ['married', 'বিবাহিত'],
    unmarried: ['unmarried', 'single', 'অবিবাহিত'],
    divorced: ['divorced', 'তালাকপ্রাপ্ত'],
    widowed: ['widowed', 'widow', 'widower', 'বিধবা']
  };
  /* Blood groups: the minus sign is part of the value. "B-" must
   * canonicalise to b- (it used to normalise to bare "b", matching
   * nothing), while bare "B" stays unknown — never guessed. */
  var BLOOD_BN = { a: 'এ', b: 'বি', o: 'ও', ab: 'এবি' };
  ['a', 'b', 'o', 'ab'].forEach(function (g) {
    CHOICE_SYNONYMS[g + '+'] = [g + '+', g + ' positive', g + ' +ve', g + ' pos',
      g + ' (+)', BLOOD_BN[g] + ' পজিটিভ', BLOOD_BN[g] + '+'];
    CHOICE_SYNONYMS[g + '-'] = [g + '-', g + ' negative', g + ' -ve', g + ' neg',
      g + ' minus', g + ' (-)', BLOOD_BN[g] + ' নেগেটিভ', BLOOD_BN[g] + '-'];
  });
  function normChoice(s) {
    /* Protect a trailing blood-group minus ("B-", "B (-)", "B -ve")
     * from normalize(), which turns hyphens into spaces; hyphens
     * between words ("freedom-fighter") still become spaces. */
    var t = String(s || '').toLowerCase()
      .replace(/\b(ab|a|b|o)\s*\(\s*-\s*\)/g, '$1\u0001')
      .replace(/\b(ab|a|b|o)\s*-\s*ve\b/g, '$1 \u0001ve')
      .replace(/\b(ab|a|b|o)\s*-(?=$|[^a-z0-9])/g, '$1\u0001')
      .replace(/(এবি|এ|বি|ও)\s*-(?=$|[^a-z0-9])/g, '$1\u0001');
    return normalize(t).replace(/[.,;:()\[\]{}'"’]/g, ' ')
      .replace(/\u0001/g, '-').replace(/\s+/g, ' ').trim();
  }
  function canonicalChoice(v) {
    var t = normChoice(v);
    if (!t) return null;
    var keys = Object.keys(CHOICE_SYNONYMS), i, j;
    for (i = 0; i < keys.length; i++) {
      for (j = 0; j < CHOICE_SYNONYMS[keys[i]].length; j++) {
        if (t === normChoice(CHOICE_SYNONYMS[keys[i]][j])) return keys[i];
      }
    }
    if (/^(non|not) /.test(t)) return null; /* "non muslim" is not islam */
    var found = null;
    keys.forEach(function (k) {
      CHOICE_SYNONYMS[k].forEach(function (syn) {
        var ns = normChoice(syn);
        if (ns && (' ' + t + ' ').indexOf(' ' + ns + ' ') !== -1) {
          if (found && found !== k) found = '__ambiguous__'; else found = k;
        }
      });
    });
    return found === '__ambiguous__' ? null : found;
  }
  function choiceMatches(profileVal, optValue, optLabel) {
    var p = normChoice(profileVal);
    if (!p) return false;
    var vals = [optValue, optLabel];
    for (var i = 0; i < vals.length; i++) if (normChoice(vals[i]) === p) return true;
    var pc = canonicalChoice(profileVal);
    if (pc) {
      for (var j = 0; j < vals.length; j++) if (canonicalChoice(vals[j]) === pc) return true;
      return false; /* known choice: no loose substring fallback */
    }
    if (p.length < 3) return false;
    var pt = p.split(' ');
    return vals.some(function (v) {
      var t = normChoice(v);
      if (!t || t.length < 3) return false;
      var tt = t.split(' ');
      return pt.every(function (x) { return tt.indexOf(x) !== -1; }) ||
        tt.every(function (x) { return pt.indexOf(x) !== -1; });
    });
  }
  function isPlaceholderOption(o) {
    if (!o) return true;
    var text = normChoice(o.text), value = normChoice(o.value);
    if (!text && !value) return true;
    if (/^(select|choose|please select|please choose|বেছে নিন|নির্বাচন করুন|--|—|-)$/.test(text)) return true;
    return value === '' && /(select|choose|বেছে|নির্বাচন)/.test(text);
  }
  /* Never overwrite a manually chosen select/radio/checkbox value:
   * a meaningful existing selection is skipped, not replaced. */
  function planSelect(options, profileVal) {
    var opts = options || [];
    var sel = opts.filter(function (o) { return o && o.selected; })[0] || opts[0];
    if (sel && !isPlaceholderOption(sel) &&
        (String(sel.value || '').trim() || String(sel.text || '').trim())) {
      return { action: 'skip-existing' };
    }
    for (var i = 0; i < opts.length; i++) {
      if (!opts[i] || opts[i].disabled || isPlaceholderOption(opts[i])) continue;
      if (choiceMatches(profileVal, opts[i].value, opts[i].text)) return { action: 'fill', index: i };
    }
    return { action: 'no-match' };
  }
  function planChoiceGroup(options, profileVal) {
    var opts = options || [];
    if (opts.some(function (o) { return o && o.checked; })) return { action: 'skip-existing' };
    for (var i = 0; i < opts.length; i++) {
      if (!opts[i] || opts[i].disabled) continue;
      if (choiceMatches(profileVal, opts[i].value, opts[i].label)) return { action: 'fill', index: i };
    }
    return { action: 'no-match' };
  }
  /* Iframe host gate: customer data goes only to the exact host the
   * operator confirmed, its www twin, or a subdomain of that host
   * (www stripped first, so tab www.example.com.bd may fill an
   * apply.example.com.bd gov iframe). NEVER a parent domain
   * (apply.gov.bd tab must not fill a gov.bd / com.bd / bd frame),
   * never a sibling under a public suffix, and the port must match
   * exactly — example.com:8443 is a different origin from
   * example.com. IPs/localhost: exact host+port only. No expected
   * host = no fill (fail closed). */
  var PUBLIC_SUFFIXES = ['bd', 'gov.bd', 'com.bd', 'ac.bd', 'edu.bd',
    'org.bd', 'net.bd', 'co.uk', 'org.uk', 'ac.uk', 'com.au', 'co.in',
    'gov.in', 'ac.in', 'com.pk', 'gov.pk', 'com.np', 'gov.np'];
  function parseHostPort(host) {
    var h = String(host || '').trim().toLowerCase();
    if (!h || /[\s/@?#]/.test(h)) return null;
    var name = h, port = '';
    if (h.charAt(0) === '[') { /* IPv6 literal */
      var close = h.indexOf(']');
      if (close === -1) return null;
      name = h.slice(0, close + 1);
      if (h.length > close + 1) {
        if (h.charAt(close + 1) !== ':') return null;
        port = h.slice(close + 2);
      }
    } else if (h.indexOf(':') !== -1) {
      var at = h.lastIndexOf(':');
      name = h.slice(0, at); port = h.slice(at + 1);
      if (name.indexOf(':') !== -1) return null;
    }
    if (port && !/^\d{1,5}$/.test(port)) return null;
    if (port) port = String(Number(port));
    name = name.replace(/\.$/, '');
    if (!name) return null;
    return { name: name, port: port };
  }
  function hostAllowed(frameHost, expectedHost) {
    var f = parseHostPort(frameHost), e = parseHostPort(expectedHost);
    if (!f || !e) return false;
    if (f.port !== e.port) return false;
    if (f.name === e.name) return true;
    var ipLike = function (n) {
      return n === 'localhost' || n.charAt(0) === '[' ||
        /^\d{1,3}(\.\d{1,3}){3}$/.test(n);
    };
    if (ipLike(f.name) || ipLike(e.name)) return false;
    var base = e.name.indexOf('www.') === 0 ? e.name.slice(4) : e.name;
    if (f.name === base || f.name === 'www.' + base) return true;
    /* Subdomain of the confirmed host (www-stripped): the base must
     * be a real site name, never a public suffix like gov.bd. */
    if (PUBLIC_SUFFIXES.indexOf(base) !== -1) return false;
    if (base.split('.').length < 2) return false;
    return f.name.endsWith('.' + base);
  }
  /* 4x6in sheet @300dpi tiled at the photo's own px size, per type:
   * passport 531x650 -> 2x2, visa 413x531 -> 2x3, stamp/square -> 3x4,
   * signature 300x80 -> 3x4 (capped at 12), oversized -> scaled to fit. */
  function sheetPlan(imgW, imgH) {
    if (!(imgW > 0 && imgH > 0)) return null;
    var sheetW = 1200, sheetH = 1800, gap = 24, minMargin = 36, maxCount = 12;
    var cellW = imgW, cellH = imgH;
    var usableW = sheetW - minMargin * 2, usableH = sheetH - minMargin * 2;
    if (cellW > usableW || cellH > usableH) {
      var scale = Math.min(usableW / cellW, usableH / cellH);
      cellW = Math.max(1, Math.floor(cellW * scale));
      cellH = Math.max(1, Math.floor(cellH * scale));
    }
    var cols = Math.max(1, Math.floor((usableW + gap) / (cellW + gap)));
    var rows = Math.max(1, Math.floor((usableH + gap) / (cellH + gap)));
    while (cols * rows > maxCount && rows > 1) rows--;
    while (cols * rows > maxCount && cols > 1) cols--;
    var totalW = cols * cellW + (cols - 1) * gap;
    var totalH = rows * cellH + (rows - 1) * gap;
    return {
      sheetW: sheetW, sheetH: sheetH, cols: cols, rows: rows, count: cols * rows,
      cellW: cellW, cellH: cellH, gap: gap,
      marginX: Math.round((sheetW - totalW) / 2),
      marginY: Math.round((sheetH - totalH) / 2)
    };
  }
  /* Identity of the current photo settings; a made blob is stale the
   * moment file/preset/maxKB changes away from its signature. */
  function photoSignature(file, preset, maxKB) {
    if (!file) return '';
    return [file.name || '', file.size || 0, file.lastModified || 0,
      preset || '', maxKB || ''].join('|');
  }

  function sanitizeProfile(p) {
    var out = {};
    if (!p || typeof p !== 'object') return out;
    PROFILE_FIELDS.forEach(function (f) {
      var v = p[f.key];
      if (typeof v === 'string' && v.trim()) out[f.key] = v.trim().slice(0, 300);
    });
    GOV_PROFILE_KEYS.forEach(function (k) {
      var v = p[k];
      if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, 300);
    });
    if (typeof p.savedAt === 'number' && isFinite(p.savedAt) && p.savedAt > 0) {
      out.savedAt = Math.floor(p.savedAt);
    }
    return out;
  }

  function validateProfile(p) {
    var s = sanitizeProfile(p), errors = [];
    if (!s.name && !s.nameBn) errors.push('নাম লাগবে');
    if (s.nameBn && !valueFitsField('nameBn', s.nameBn)) errors.push('বাংলা নামের ঘরে শুধু বাংলা লেখা বসবে — English নাম উপরের ঘরে দিন');
    if (s.name && !valueFitsField('name', s.name)) errors.push('English নামের ঘরে শুধু English লেখা বসবে — বাংলা নাম নিচের ঘরে দিন');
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

  /* ---- Profile lock / TTL / encryption at rest ----
   * Feasible in an extension page with WebCrypto: PBKDF2-SHA256
   * (600k iterations, random 16-byte salt) -> AES-GCM-256 with a
   * random 12-byte IV per write. The derived key lives only in
   * panel memory while unlocked; storage.local then holds only
   * ciphertext. Forgotten PIN = profiles unrecoverable (by design,
   * stated in the UI). Without a PIN, legacy plaintext storage
   * keeps working so existing shops are not locked out. */
  var PROFILE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
  var PROFILE_AUTO_LOCK_MS = 5 * 60 * 1000;
  var PROFILE_PBKDF2_ITERATIONS = 600000;
  function pruneProfiles(list, now) {
    var t = typeof now === 'number' ? now : Date.now();
    var kept = [], dropped = 0, stamped = 0;
    (Array.isArray(list) ? list : []).forEach(function (raw) {
      var prof = sanitizeProfile(raw);
      if (!prof.name && !prof.nameBn && !prof.phone && !prof.nid) { dropped++; return; }
      if (!prof.savedAt) { prof.savedAt = t; stamped++; }
      if (t - prof.savedAt > PROFILE_TTL_MS) { dropped++; return; }
      kept.push(prof);
    });
    return { profiles: kept, dropped: dropped, stamped: stamped };
  }
  function bytesToB64(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }
  function b64ToBytes(b64) {
    var bin = atob(String(b64 || ''));
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function subtleCrypto() {
    var c = (typeof globalThis !== 'undefined' && globalThis.crypto) || null;
    if (!c || !c.subtle) throw new Error('webcrypto-unavailable');
    return c;
  }
  function deriveProfileKey(pin, saltBytes) {
    var c = subtleCrypto();
    return c.subtle.importKey('raw', new TextEncoder().encode(String(pin)),
      'PBKDF2', false, ['deriveKey']).then(function (base) {
      return c.subtle.deriveKey(
        { name: 'PBKDF2', salt: saltBytes, iterations: PROFILE_PBKDF2_ITERATIONS, hash: 'SHA-256' },
        base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    });
  }
  function encryptProfilesWithKey(profiles, key, saltBytes) {
    var c = subtleCrypto();
    var iv = c.getRandomValues(new Uint8Array(12));
    var plain = new TextEncoder().encode(JSON.stringify(
      (Array.isArray(profiles) ? profiles : []).map(sanitizeProfile)));
    return c.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, plain)
      .then(function (cipher) {
        return { v: 1, kdf: 'PBKDF2-SHA256', iter: PROFILE_PBKDF2_ITERATIONS,
          salt: bytesToB64(saltBytes), iv: bytesToB64(iv),
          data: bytesToB64(new Uint8Array(cipher)) };
      });
  }
  function encryptProfiles(profiles, pin) {
    if (String(pin || '').length < 4) return Promise.reject(new Error('pin-too-short'));
    var salt = subtleCrypto().getRandomValues(new Uint8Array(16));
    return deriveProfileKey(pin, salt).then(function (key) {
      return encryptProfilesWithKey(profiles, key, salt)
        .then(function (blob) { return { blob: blob, key: key, salt: salt }; });
    });
  }
  function isEncryptedProfilesBlob(x) {
    return !!(x && typeof x === 'object' && x.v === 1 &&
      typeof x.salt === 'string' && typeof x.iv === 'string' &&
      typeof x.data === 'string' && x.data.length > 0);
  }
  function decryptProfiles(blob, pin) {
    if (!isEncryptedProfilesBlob(blob)) return Promise.reject(new Error('bad-blob'));
    var salt = b64ToBytes(blob.salt);
    return deriveProfileKey(pin, salt).then(function (key) {
      return subtleCrypto().subtle.decrypt(
        { name: 'AES-GCM', iv: b64ToBytes(blob.iv) }, key, b64ToBytes(blob.data))
        .then(function (plain) {
          var list = JSON.parse(new TextDecoder().decode(plain));
          if (!Array.isArray(list)) throw new Error('bad-plaintext');
          return { profiles: list.map(sanitizeProfile), key: key, salt: salt };
        });
    });
  }

  var api = {
    PROFILE_FIELDS: PROFILE_FIELDS, PHOTO_PRESETS: PHOTO_PRESETS, CHECKLISTS: CHECKLISTS,
    isHumanStopField: isHumanStopField, matchField: matchField,
    hasBangla: hasBangla, valueFitsField: valueFitsField, explicitFieldKey: explicitFieldKey,
    descriptorParts: descriptorParts, nameScriptQualifier: nameScriptQualifier,
    sanitizeProfile: sanitizeProfile, validateProfile: validateProfile, maskValue: maskValue,
    parsePageRanges: parsePageRanges, imagePlan: imagePlan, fitPlan: fitPlan,
    uploadCheck: uploadCheck, extractFieldsFromText: extractFieldsFromText,
    GOV_PROFILE_KEYS: GOV_PROFILE_KEYS, CHOICE_SYNONYMS: CHOICE_SYNONYMS,
    mergeGovAliases: mergeGovAliases, profileForFill: profileForFill,
    canonicalChoice: canonicalChoice, choiceMatches: choiceMatches,
    isPlaceholderOption: isPlaceholderOption, planSelect: planSelect,
    planChoiceGroup: planChoiceGroup, hostAllowed: hostAllowed,
    sheetPlan: sheetPlan, photoSignature: photoSignature,
    PROFILE_TTL_MS: PROFILE_TTL_MS, PROFILE_AUTO_LOCK_MS: PROFILE_AUTO_LOCK_MS,
    pruneProfiles: pruneProfiles, encryptProfiles: encryptProfiles,
    decryptProfiles: decryptProfiles,
    encryptProfilesWithKey: encryptProfilesWithKey,
    isEncryptedProfilesBlob: isEncryptedProfilesBlob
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

  /* Gov/Teletalk inputs (division/quota/SSC/HSC…): added here so the
   * shop-plus pattern module has profile values to fill with. */
  (function ensureGovInputs() {
    var anchor = $('shop-f-occupation');
    if (!anchor || !anchor.parentNode) return;
    var labels = {
      division: 'বিভাগ (Division)', quota: 'কোটা (Quota)', marital: 'বৈবাহিক অবস্থা',
      blood: 'রক্তের গ্রুপ', sscRoll: 'SSC Roll', sscReg: 'SSC Reg', sscBoard: 'SSC Board',
      sscYear: 'SSC Passing Year', sscGpa: 'SSC GPA', hscRoll: 'HSC Roll', hscReg: 'HSC Reg',
      hscBoard: 'HSC Board', hscYear: 'HSC Passing Year', hscGpa: 'HSC GPA'
    };
    GOV_PROFILE_KEYS.forEach(function (k) {
      if (!labels[k] || $('shop-f-' + k)) return;
      var lab = document.createElement('label');
      lab.className = 'field-label'; lab.htmlFor = 'shop-f-' + k; lab.textContent = labels[k];
      var inp = document.createElement('input');
      inp.id = 'shop-f-' + k; inp.type = 'text'; inp.autocomplete = 'off';
      anchor.parentNode.insertBefore(inp, anchor.nextSibling);
      anchor.parentNode.insertBefore(lab, inp);
      anchor = inp;
    });
  })();

  /* Present/permanent address are separate profile fields; panel.html has
   * only the generic address input, so add the two inputs here. */
  (function ensureAddressInputs() {
    var anchor = $('shop-f-address');
    if (!anchor || !anchor.parentNode) return;
    [['presentAddress', 'বর্তমান ঠিকানা'], ['permanentAddress', 'স্থায়ী ঠিকানা']].forEach(function (pair) {
      if ($('shop-f-' + pair[0])) return;
      var lab = document.createElement('label');
      lab.className = 'field-label'; lab.htmlFor = 'shop-f-' + pair[0]; lab.textContent = pair[1];
      var inp = document.createElement('input');
      inp.id = 'shop-f-' + pair[0]; inp.type = 'text'; inp.autocomplete = 'off';
      anchor.parentNode.insertBefore(inp, anchor.nextSibling);
      anchor.parentNode.insertBefore(lab, inp);
      anchor = inp;
    });
  })();

  /* ---- Customer profiles: PIN lock, TTL, encryption at rest ----
   * No PIN set: legacy plaintext baShopProfiles (existing shops).
   * PIN set: only AES-GCM ciphertext baShopProfilesEnc is stored,
   * plaintext is removed, unlock is required on panel load, and
   * 5 minutes without shop-section activity auto-locks (form and
   * in-memory profiles/key cleared). Profiles expire 30 days
   * after they were saved (pruned on load/unlock). */
  var profiles = [], activeIdx = -1, profilesLoaded = false;
  var profilesLocked = false, profileKey = null, profileSalt = null;
  var autoLockTimer = null;
  function storageRemove(keys) {
    return new Promise(function (res) {
      if (!ext || !ext.storage || !ext.storage.local.remove) return res();
      try {
        var p = ext.storage.local.remove(keys, function () { res(); });
        if (p && p.then) p.then(res, res);
      } catch (e) { res(); }
    });
  }
  function renderLockState() {
    var locked = profilesLocked;
    /* scan.js reads this flag: scan-apply must not write into a
     * locked customer form (programmatic .value ignores disabled). */
    if (typeof globalThis !== 'undefined') {
      globalThis.__baShopProfilesLocked = locked;
    }
    ['shop-customer', 'shop-customer-save', 'shop-customer-delete',
     'shop-form-fill', 'shop-consent', 'scan-apply',
     'shop-ocr-run'].forEach(function (id) {
      var el = $(id); if (el) el.disabled = locked;
    });
    PROFILE_FIELDS.forEach(function (f) {
      var el = $('shop-f-' + f.key); if (el) el.disabled = locked;
    });
    /* Gov/Teletalk + present/permanent inputs lock too — they hold
     * the same customer data (division/quota/blood/SSC/HSC…). */
    GOV_PROFILE_KEYS.forEach(function (k) {
      var el = $('shop-f-' + k); if (el) el.disabled = locked;
    });
    var unlockBtn = $('shop-unlock'), lockBtn = $('shop-lock'),
      setBtn = $('shop-set-pin'), wipeBtn = $('shop-pin-wipe'),
      pinEl = $('shop-pin');
    if (unlockBtn) unlockBtn.hidden = !locked;
    if (lockBtn) lockBtn.hidden = locked || !profileKey;
    /* PIN reset/change while unlocked: re-encrypt under the new PIN. */
    if (setBtn) {
      setBtn.hidden = locked;
      setBtn.textContent = profileKey ? '🔐 PIN বদলান' : '🔐 PIN বসান';
    }
    /* Forgotten-PIN wipe/reset: visible whenever a PIN exists
     * (locked or unlocked). It deletes the encrypted profiles —
     * the only way back in when the PIN is lost. */
    if (wipeBtn) wipeBtn.hidden = !(locked || profileKey);
    if (pinEl) pinEl.placeholder = locked
      ? 'PIN দিয়ে unlock করুন'
      : (profileKey ? 'নতুন PIN (বদলাতে, কমপক্ষে ৪ অক্ষর)'
        : 'নতুন PIN (কমপক্ষে ৪ অক্ষর)');
    var st = $('shop-lock-status');
    if (st) st.textContent = locked
      ? '🔒 কাস্টমার তথ্য lock করা — PIN দিয়ে unlock করুন। PIN ভুলে গেলে নিচের মুছে-নতুন-শুরু বোতামে সব তথ্যসহ PIN মুছে ফেলা যাবে (তথ্য ফেরত আসবে না)।'
      : (profileKey
        ? '🔓 Unlock আছে — ৫ মিনিট নিষ্ক্রিয় থাকলে নিজে lock হবে। তথ্য encrypted অবস্থায় সেভ হয়, ৩০ দিন পর মেয়াদ শেষ। PIN বদলানো বা সব মুছে reset করা যাবে।'
        : 'PIN বসালে কাস্টমার তথ্য encrypted হয়ে সেভ হবে। PIN ভুলে গেলে তথ্য ফেরত পাওয়া যাবে না — তখন সব মুছে নতুন করে শুরু করতে হবে।');
  }
  function armAutoLock() {
    if (autoLockTimer) clearTimeout(autoLockTimer);
    if (!profileKey || profilesLocked) return;
    autoLockTimer = setTimeout(function () { lockProfiles(true); },
      PROFILE_AUTO_LOCK_MS);
  }
  function lockProfiles(auto) {
    if (!profileKey && !profilesLocked) return;
    profiles = []; activeIdx = -1; profileKey = null; profileSalt = null;
    profilesLocked = true;
    if (autoLockTimer) { clearTimeout(autoLockTimer); autoLockTimer = null; }
    var pinEl = $('shop-pin'); if (pinEl) pinEl.value = '';
    renderProfiles(); fillProfileForm({}); renderLockState();
    note(auto ? '🔒 ৫ মিনিট নিষ্ক্রিয় থাকায় কাস্টমার তথ্য নিজে lock হয়েছে।'
      : '🔒 কাস্টমার তথ্য lock করা হয়েছে।');
  }
  function persistProfiles(next) {
    if (profileKey && profileSalt) {
      return encryptProfilesWithKey(next, profileKey, profileSalt)
        .then(function (blob) {
          return storageSet({ baShopProfilesEnc: blob });
        })
        .then(function () { return storageRemove(['baShopProfiles']); });
    }
    return storageSet({ baShopProfiles: next });
  }
  function renderProfiles() {
    var sel = $('shop-customer'); if (!sel) return;
    sel.innerHTML = '';
    var o0 = document.createElement('option'); o0.value = '-1';
    o0.textContent = profilesLocked ? '— lock করা —' : '— নতুন কাস্টমার —';
    sel.appendChild(o0);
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
    GOV_PROFILE_KEYS.forEach(function (k) {
      var el = $('shop-f-' + k); if (el) el.value = (p && p[k]) || '';
    });
  }
  function readProfileForm() {
    var p = {};
    PROFILE_FIELDS.forEach(function (f) {
      var el = $('shop-f-' + f.key); if (el) p[f.key] = el.value;
    });
    GOV_PROFILE_KEYS.forEach(function (k) {
      var el = $('shop-f-' + k); if (el) p[k] = el.value;
    });
    return sanitizeProfile(p);
  }
  storageGet(['baShopProfiles', 'baShopProfilesEnc']).then(function (v) {
    profilesLoaded = true;
    if (isEncryptedProfilesBlob(v.baShopProfilesEnc)) {
      profilesLocked = true; profiles = [];
      /* A plaintext copy beside ciphertext is a migration leftover:
       * remove it so encryption at rest actually holds. */
      if (v.baShopProfiles) storageRemove(['baShopProfiles']);
      renderProfiles(); renderLockState();
      return;
    }
    var pruned = pruneProfiles(
      Array.isArray(v.baShopProfiles) ? v.baShopProfiles : [], Date.now());
    profiles = pruned.profiles;
    renderProfiles(); renderLockState();
    if (pruned.dropped || pruned.stamped) {
      persistProfiles(profiles).catch(function () {});
      if (pruned.dropped) {
        note(pruned.dropped + 'টি পুরনো কাস্টমার তথ্য মেয়াদ (৩০ দিন) শেষে মুছে গেছে।');
      }
    }
  });
  var shopSection = $('shop-section');
  if (shopSection) {
    ['pointerdown', 'keydown', 'input'].forEach(function (ev) {
      shopSection.addEventListener(ev, armAutoLock, true);
    });
  }
  if ($('shop-set-pin')) $('shop-set-pin').addEventListener('click', function () {
    if (!profilesLoaded) { note('কাস্টমার তালিকা এখনো লোড হয়নি।'); return; }
    if (profilesLocked) { note('আগে PIN দিয়ে unlock করুন।'); return; }
    var pin = $('shop-pin').value;
    if (String(pin).length < 4) { note('PIN কমপক্ষে ৪ অক্ষরের দিন।'); return; }
    var changing = !!profileKey;
    if (!window.confirm(changing
      ? 'নতুন PIN দিয়ে কাস্টমার তথ্য আবার encrypted হবে, পুরনো PIN আর চলবে না। নতুন PIN ভুলে গেলে তথ্য ফেরত পাওয়া যাবে না। ঠিক আছে?'
      : 'এই PIN দিয়ে কাস্টমার তথ্য encrypted হবে। PIN ভুলে গেলে তথ্য ফেরত পাওয়া যাবে না। ঠিক আছে?')) return;
    var oldKey = profileKey, oldSalt = profileSalt;
    encryptProfiles(profiles, pin).then(function (r) {
      return storageSet({ baShopProfilesEnc: r.blob }).then(function () {
        /* Switch key only once the new blob is stored; a failed
         * change must keep the old key/blob pair working and must
         * never fall back to plaintext persistence. */
        profileKey = r.key; profileSalt = r.salt;
        return storageRemove(['baShopProfiles']);
      });
    }).then(function () {
      $('shop-pin').value = '';
      renderLockState(); armAutoLock();
      note(changing
        ? '✓ PIN বদলেছে — এখন থেকে নতুন PIN-ই চলবে।'
        : '✓ PIN বসেছে — কাস্টমার তথ্য এখন encrypted অবস্থায় থাকে।');
    }).catch(function () {
      profileKey = oldKey; profileSalt = oldSalt;
      renderLockState();
      note('⚠ PIN বসানো/বদলানো যায়নি (WebCrypto/storage যাচাই করুন)' +
        (changing ? ' — পুরনো PIN-ই এখনো চলছে।' : '।'));
    });
  });
  /* Forgotten PIN / full reset: wipe encrypted + plaintext profiles
   * and the PIN itself, back to a clean no-PIN state. Irreversible,
   * double-confirmed; profiles are NOT recoverable afterwards. */
  if ($('shop-pin-wipe')) $('shop-pin-wipe').addEventListener('click', function () {
    if (!profilesLocked && !profileKey) return;
    if (!window.confirm('সব সেভ করা কাস্টমার তথ্য ও PIN মুছে যাবে। এটা ফেরত আনা যাবে না। সত্যিই মুছবেন?')) return;
    if (!window.confirm('আবার নিশ্চিত করুন: সব কাস্টমার তথ্য চিরতরে মুছে যাবে, তারপর নতুন PIN বসিয়ে নতুন করে শুরু করতে হবে।')) return;
    storageRemove(['baShopProfilesEnc', 'baShopProfiles']).then(function () {
      profiles = []; activeIdx = -1;
      profileKey = null; profileSalt = null; profilesLocked = false;
      profilesLoaded = true;
      if (autoLockTimer) { clearTimeout(autoLockTimer); autoLockTimer = null; }
      var pinEl = $('shop-pin'); if (pinEl) pinEl.value = '';
      var consent = $('shop-consent'); if (consent) consent.checked = false;
      renderProfiles(); fillProfileForm({}); renderLockState();
      note('🗑 সব কাস্টমার তথ্য ও PIN মুছে গেছে — নতুন PIN বসিয়ে নতুন করে শুরু করুন।');
    });
  });
  if ($('shop-unlock')) $('shop-unlock').addEventListener('click', function () {
    var pin = $('shop-pin').value;
    storageGet(['baShopProfilesEnc']).then(function (v) {
      return decryptProfiles(v.baShopProfilesEnc, pin);
    }).then(function (r) {
      var pruned = pruneProfiles(r.profiles, Date.now());
      profiles = pruned.profiles; profileKey = r.key; profileSalt = r.salt;
      profilesLocked = false; activeIdx = -1;
      $('shop-pin').value = '';
      renderProfiles(); fillProfileForm({}); renderLockState(); armAutoLock();
      note('🔓 Unlock হয়েছে।' + (pruned.dropped
        ? ' ' + pruned.dropped + 'টি মেয়াদ-শেষ তথ্য মুছে গেছে।' : ''));
      if (pruned.dropped || pruned.stamped) {
        persistProfiles(profiles).catch(function () {});
      }
    }).catch(function () { note('⚠ PIN মেলেনি — আবার চেষ্টা করুন।'); });
  });
  if ($('shop-lock')) $('shop-lock').addEventListener('click', function () {
    lockProfiles(false);
  });
  $('shop-customer').addEventListener('change', function () {
    if (profilesLocked) return;
    activeIdx = Number(this.value);
    fillProfileForm(activeIdx >= 0 ? profiles[activeIdx] : {});
  });
  $('shop-customer-save').addEventListener('click', function () {
    if (profilesLocked) { note('আগে PIN দিয়ে unlock করুন।'); return; }
    if (!$('shop-consent').checked) { note('কাস্টমারের অনুমতি নিয়ে টিক দিন, তারপর সেভ করুন। তথ্য শুধু এই কম্পিউটারেই থাকবে।'); return; }
    var v = validateProfile(readProfileForm());
    if (v.errors.length) { note(v.errors.join(' · ')); return; }
    if (!profilesLoaded) { note('কাস্টমার তালিকা এখনো লোড হয়নি — একটু পরে আবার চেষ্টা করুন।'); return; }
    v.profile.savedAt = Date.now();
    var next = profiles.slice();
    if (activeIdx >= 0) next[activeIdx] = v.profile; else next.push(v.profile);
    persistProfiles(next).then(function () {
      profiles = next; if (activeIdx < 0) activeIdx = profiles.length - 1;
      renderProfiles(); $('shop-consent').checked = false; armAutoLock();
      note('✓ কাস্টমার সেভ হয়েছে (শুধু এই কম্পিউটারে' +
        (profileKey ? ', encrypted' : '') + '; ৩০ দিন পর মেয়াদ শেষ)।');
    }).catch(function () { note('⚠ সেভ হয়নি — ব্রাউজারের জায়গা/অনুমতি যাচাই করুন।'); });
  });
  $('shop-customer-delete').addEventListener('click', function () {
    if (profilesLocked) { note('আগে PIN দিয়ে unlock করুন।'); return; }
    if (activeIdx < 0) { note('আগে কাস্টমার বেছে নিন।'); return; }
    if (!window.confirm('এই কাস্টমারের তথ্য মুছে ফেলবেন?')) return;
    var nextDel = profiles.slice(); nextDel.splice(activeIdx, 1);
    persistProfiles(nextDel).then(function () {
      profiles = nextDel; activeIdx = -1;
      renderProfiles(); fillProfileForm({}); $('shop-consent').checked = false;
      note('কাস্টমারের তথ্য মুছে ফেলা হয়েছে।');
    }).catch(function () { note('⚠ মোছা সেভ হয়নি।'); });
  });

  /* ---- Form fill on active tab ---- */
  function fillInPage(profile, aliases, expectedHost, cfg) {
    cfg = cfg || {};
    var synonyms = cfg.synonyms || {};
    /* Mirror of hostAllowed above: exact/www/subdomain only, port
     * must match, parent/public-suffix frames rejected, fail closed. */
    function hostOk(frameHost, expectedHost) {
      function parse(h) {
        h = String(h || '').trim().toLowerCase();
        if (!h || /[\s/@?#]/.test(h)) return null;
        var name = h, port = '';
        if (h.charAt(0) === '[') {
          var close = h.indexOf(']');
          if (close === -1) return null;
          name = h.slice(0, close + 1);
          if (h.length > close + 1) {
            if (h.charAt(close + 1) !== ':') return null;
            port = h.slice(close + 2);
          }
        } else if (h.indexOf(':') !== -1) {
          var at = h.lastIndexOf(':');
          name = h.slice(0, at); port = h.slice(at + 1);
          if (name.indexOf(':') !== -1) return null;
        }
        if (port && !/^\d{1,5}$/.test(port)) return null;
        if (port) port = String(Number(port));
        name = name.replace(/\.$/, '');
        return name ? { name: name, port: port } : null;
      }
      var f = parse(frameHost), e = parse(expectedHost);
      if (!f || !e || f.port !== e.port) return false;
      if (f.name === e.name) return true;
      function ipLike(n) {
        return n === 'localhost' || n.charAt(0) === '[' ||
          /^\d{1,3}(\.\d{1,3}){3}$/.test(n);
      }
      if (ipLike(f.name) || ipLike(e.name)) return false;
      var base = e.name.indexOf('www.') === 0 ? e.name.slice(4) : e.name;
      if (f.name === base || f.name === 'www.' + base) return true;
      var suffixes = ['bd', 'gov.bd', 'com.bd', 'ac.bd', 'edu.bd', 'org.bd',
        'net.bd', 'co.uk', 'org.uk', 'ac.uk', 'com.au', 'co.in', 'gov.in',
        'ac.in', 'com.pk', 'gov.pk', 'com.np', 'gov.np'];
      if (suffixes.indexOf(base) !== -1 || base.split('.').length < 2) return false;
      return f.name.endsWith('.' + base);
    }
    if (!hostOk(location.host, expectedHost)) {
      return { filled: 0, skippedSecret: 0, unmatched: 0, skippedExisting: 0, captcha: false, hostMismatch: true };
    }
    // Runs in page (every frame; third-party frames rejected above).
    // Same rules as matchField/isHumanStopField/planSelect above.
    var strongRe = new RegExp(cfg.strong || 'a^', 'i');
    var paymentRe = new RegExp(cfg.payment || 'a^', 'i');
    var paymentDetailRe = new RegExp(cfg.paymentDetail || 'a^', 'i');
    var otherRe = /(guardian|nominee|spouse|husband|wife|referee|emergency|username|user name|bank|branch|account holder|ip address|website|school|college|institute|university|exam|surname|filename|file name|mother tongue|passport|পাসপোর্ট|অভিভাবক|নমিনি|স্বামী|স্ত্রী|জরুরি|বিদ্যালয়)/i;
    function norm(x) { return String(x || '').toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim(); }
    function normChoice(x) {
      var t = String(x || '').toLowerCase()
        .replace(/\b(ab|a|b|o)\s*\(\s*-\s*\)/g, '$1\u0001')
        .replace(/\b(ab|a|b|o)\s*-\s*ve\b/g, '$1 \u0001ve')
        .replace(/\b(ab|a|b|o)\s*-(?=$|[^a-z0-9])/g, '$1\u0001')
        .replace(/(এবি|এ|বি|ও)\s*-(?=$|[^a-z0-9])/g, '$1\u0001');
      return norm(t).replace(/[.,;:()\[\]{}'"’]/g, ' ')
        .replace(/\u0001/g, '-').replace(/\s+/g, ' ').trim();
    }
    function canonical(v) {
      var t = normChoice(v); if (!t) return null;
      var keys = Object.keys(synonyms), i, j;
      for (i = 0; i < keys.length; i++) for (j = 0; j < synonyms[keys[i]].length; j++) {
        if (t === normChoice(synonyms[keys[i]][j])) return keys[i];
      }
      if (/^(non|not) /.test(t)) return null;
      var found = null;
      keys.forEach(function (k) {
        synonyms[k].forEach(function (syn) {
          var ns = normChoice(syn);
          if (ns && (' ' + t + ' ').indexOf(' ' + ns + ' ') !== -1) {
            if (found && found !== k) found = '__ambiguous__'; else found = k;
          }
        });
      });
      return found === '__ambiguous__' ? null : found;
    }
    function choiceMatches(val, optValue, optLabel) {
      var p = normChoice(val); if (!p) return false;
      var vals = [optValue, optLabel], i;
      for (i = 0; i < vals.length; i++) if (normChoice(vals[i]) === p) return true;
      var pc = canonical(val);
      if (pc) {
        for (i = 0; i < vals.length; i++) if (canonical(vals[i]) === pc) return true;
        return false;
      }
      if (p.length < 3) return false;
      var pt = p.split(' ');
      return vals.some(function (v) {
        var t = normChoice(v);
        if (!t || t.length < 3) return false;
        var tt = t.split(' ');
        return pt.every(function (x) { return tt.indexOf(x) !== -1; }) ||
          tt.every(function (x) { return pt.indexOf(x) !== -1; });
      });
    }
    function isPlaceholder(o) {
      var text = normChoice(o.text), value = normChoice(o.value);
      if (!text && !value) return true;
      if (/^(select|choose|please select|please choose|বেছে নিন|নির্বাচন করুন|--|—|-)$/.test(text)) return true;
      return value === '' && /(select|choose|বেছে|নির্বাচন)/.test(text);
    }
    function keyFor(desc) {
      var best = 0, key = null, at = -1;
      Object.keys(aliases).forEach(function (k) {
        aliases[k].forEach(function (a) {
          var i = a ? desc.indexOf(a) : -1;
          if (i !== -1 && a.length > best) { best = a.length; key = k; at = i; }
        });
      });
      return key ? { key: key, at: at } : null;
    }
    /* Scoped payment block: own label / immediate group only, never
     * whole-form text (a "payment slip" note must not block the form). */
    function paymentStops(text, keyHit) {
      if (!paymentRe.test(text)) return false;
      if (paymentDetailRe.test(text)) return true;
      if (!keyHit) return true;
      return text.search(paymentRe) < keyHit.at;
    }
    /* desc = primary segment, hint = placeholder segment (kept apart,
     * mirroring isHumanStopField). */
    function isStop(desc, context, keyHit, hint) {
      if (strongRe.test(desc) || (hint && strongRe.test(hint))) return true;
      var ctx = norm(context);
      if (ctx && (strongRe.test(ctx) || paymentRe.test(ctx))) return true;
      if (paymentStops(desc, keyHit)) return true;
      if (hint && paymentRe.test(hint)) {
        if (paymentDetailRe.test(hint)) return true;
        if (!keyHit && paymentStops(hint, keyFor(hint))) return true;
      }
      return false;
    }
    function scriptQualifier(text) {
      if (/(english|ইংরেজি)/.test(text)) return 'name';
      if (/(bangla|bengali|বাংলা|বাংলায়)/.test(text)) return 'nameBn';
      return null;
    }
    function explicitKey(text) {
      if (/(father'?s name|father name|পিতার নাম)/.test(text) || text === 'father' || text === 'পিতা') return 'father';
      if (/(mother'?s name|mother name|মাতার নাম)/.test(text) || text === 'mother' || text === 'মাতা') return 'mother';
      if (/(name in (bangla|bengali)|bangla name|bengali name|name \(bangla\)|name \(bengali\)|বাংলা নাম|নাম বাংলায়|নাম \(বাংলা\))/.test(text) ||
          /(^| )(name bn|bn name)( |$)/.test(text)) return 'nameBn';
      if (/(name in english|english name|name \(english\)|নাম \(english\)|ইংরেজি নাম|নাম ইংরেজিতে|ইংরেজিতে নাম)/.test(text) ||
          /(^| )(name en|en name)( |$)/.test(text)) return 'name';
      if (/(present address|current address|বর্তমান ঠিকানা)/.test(text)) return 'presentAddress';
      if (/(permanent address|স্থায়ী ঠিকানা)/.test(text)) return 'permanentAddress';
      if (/(^| )নাম( |$)/.test(text)) return 'nameBn';
      return null;
    }
    function segmentBlocked(text) {
      if (otherRe.test(text)) return true;
      if (/(father|mother|পিতা|মাতা)/.test(text) &&
          !/(father'?s name|mother'?s name|father name|mother name|পিতার নাম|মাতার নাম|^\s*(father|mother|পিতা|মাতা)\s*$)/.test(text)) return true;
      if (/(father|mother|পিতা|মাতা)/.test(text) &&
          /(mobile|phone|email|nid|national|মোবাইল|ফোন|ইমেইল|এনআইডি)/.test(text)) return true;
      if (/^(permanent|present|current|স্থায়ী|বর্তমান)$/.test(text)) return true;
      return false;
    }
    function rootOf(el) { return el.getRootNode ? el.getRootNode() : document; }
    function byId(root, id) {
      if (root.getElementById) return root.getElementById(id);
      try { return root.querySelector('#' + CSS.escape(id)); } catch (e) { return null; }
    }
    function labelledByText(el) {
      var lb = el.getAttribute && el.getAttribute('aria-labelledby');
      if (!lb) return '';
      return lb.split(/\s+/).map(function (id) {
        var n = byId(rootOf(el), id);
        return n ? n.textContent : '';
      }).join(' ');
    }
    function cellLabel(cell) {
      if (!cell || cell.querySelector('input, select, textarea')) return '';
      return cell.textContent || '';
    }
    /* Labels from aria-labelledby, label[for], wrapping label,
     * aria-label, adjacent table cell, or preceding sibling. */
    function labelText(el, includeContext) {
      var parts = [labelledByText(el)];
      if (el.id) {
        var l = null;
        try { l = rootOf(el).querySelector('label[for="' + CSS.escape(el.id) + '"]'); } catch (e) {}
        if (l) parts.push(l.textContent);
      }
      var wrap = el.closest && el.closest('label');
      if (wrap) parts.push(wrap.textContent);
      parts.push(el.getAttribute('aria-label') || '');
      /* Explicit label wins; adjacent-cell/sibling text is only a
       * fallback (or group context for radio/checkbox detection). */
      if (!includeContext && parts.join(' ').trim()) return parts.join(' ');
      var cell = el.closest && el.closest('td, th');
      if (cell) {
        parts.push(cellLabel(cell.previousElementSibling));
        var row = cell.parentElement;
        if (row && row.cells && row.cells[0] && row.cells[0] !== cell) parts.push(cellLabel(row.cells[0]));
      }
      var sib = el.previousElementSibling;
      if (sib && !sib.querySelector('input, select, textarea')) parts.push(sib.textContent);
      return parts.join(' ');
    }
    function groupContext(el) {
      var fs = el.closest && el.closest('fieldset');
      if (fs) {
        var legend = fs.querySelector('legend');
        return [legend ? legend.textContent : '', fs.getAttribute('aria-label') || '',
          labelledByText(fs)].join(' ');
      }
      var grp = el.closest && el.closest('[role="group"], [role="radiogroup"]');
      if (grp) return [grp.getAttribute('aria-label') || '', labelledByText(grp)].join(' ');
      return '';
    }
    function collect(root, out) {
      root.querySelectorAll('input, textarea, select').forEach(function (el) { out.push(el); });
      root.querySelectorAll('*').forEach(function (el) {
        if (el.shadowRoot) collect(el.shadowRoot, out);
      });
    }
    var els = [];
    collect(document, els);
    var filled = 0, skippedSecret = 0, unmatched = 0, skippedExisting = 0;

    /* ---- radio / checkbox groups (gender, religion, quota, …) ---- */
    var groups = {}, groupOrder = [];
    els.forEach(function (el) {
      var type = (el.getAttribute('type') || '').toLowerCase();
      if (type !== 'radio' && type !== 'checkbox') return;
      var form = el.closest && el.closest('form');
      var gk = type + '|' + (el.name || el.id || '') + '|' +
        (form ? (form.id || form.name || '') : '') + '|' + groupOrder.length;
      /* same name+form = one group; unnamed controls stand alone */
      if (el.name) {
        gk = type + '|' + el.name + '|' + (form ? (form.id || form.name || 'form') : 'noform');
      }
      if (!groups[gk]) { groups[gk] = []; groupOrder.push(gk); }
      groups[gk].push(el);
    });
    groupOrder.forEach(function (gk) {
      var group = groups[gk], first = group[0];
      var desc = norm([groupContext(first), labelText(first, true), first.name, first.id].join(' '));
      var hit = keyFor(desc);
      if (!hit) return; /* e.g. terms checkbox: not ours, do not count */
      if (isStop(desc, groupContext(first), hit)) { skippedSecret++; return; }
      if (otherRe.test(desc)) { unmatched++; return; }
      var key = hit.key;
      if (group.some(function (el) { return el.checked; })) { skippedExisting++; return; }
      if (!profile[key]) { unmatched++; return; }
      var target = null;
      group.forEach(function (el) {
        if (target || el.disabled) return;
        var optLabel = labelText(el);
        if (!optLabel.trim()) {
          var next = el.nextElementSibling;
          if (next) optLabel = next.textContent;
        }
        if (choiceMatches(profile[key], el.value, optLabel)) target = el;
      });
      if (!target) { unmatched++; return; }
      target.checked = true;
      target.dispatchEvent(new Event('input', { bubbles: true }));
      target.dispatchEvent(new Event('change', { bubbles: true }));
      if (!target.checked) { unmatched++; return; }
      target.setAttribute('data-ba-shop-filled', '1');
      var lab = target.closest && target.closest('label');
      if (lab) lab.style.outline = '2px solid #22c55e';
      filled++;
    });

    /* ---- text / textarea / select ---- */
    els.forEach(function (el) {
      var type = (el.getAttribute('type') || '').toLowerCase();
      if (['hidden','submit','button','file','checkbox','radio','image','reset'].indexOf(type) !== -1) return;
      if (el.disabled || el.readOnly) return;
      var rect = el.getBoundingClientRect();
      if (!rect.width && !rect.height) return;
      var cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return;
      var ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      /* Descriptor separation (mirrors matchField): label/name/id is
       * the identity, placeholder is a hint judged separately and
       * only as a fallback — never joined into one phrase. */
      var desc = norm([labelText(el), el.name, el.id].join(' '));
      var hint = norm(el.placeholder || '');
      var hit = keyFor(desc);
      if (type === 'password' || /one-time-code|cc-|current-password|new-password/.test(ac) ||
          isStop(desc, groupContext(el), hit, hint)) { skippedSecret++; return; }
      if (segmentBlocked(desc)) { unmatched++; return; }
      var key = null;
      var genericName = /(^| )(name|নাম)( |$)/.test(desc) &&
        !/(father|mother|পিতা|মাতা|guardian|অভিভাবক)/.test(desc);
      if (!scriptQualifier(desc) && scriptQualifier(hint) && genericName) {
        key = scriptQualifier(hint);
      } else if (explicitKey(desc)) {
        /* Label meaning beats autocomplete (father's name +
         * autocomplete=name, present/permanent + street-address,
         * "নাম (English)" -> name, "নাম (বাংলা)" -> nameBn). */
        key = explicitKey(desc);
      } else if (ac === 'name') key = 'name';
      else if (ac === 'email') key = 'email';
      else if (ac === 'tel' || ac === 'tel-national') key = 'phone';
      else if (ac.indexOf('street-address') !== -1 || ac === 'address-line1') key = 'address';
      else if (ac === 'postal-code') key = 'postOffice';
      else if (ac === 'bday') key = 'dob';
      else if (/email/.test(desc)) key = 'email';
      else if (hit) key = hit.key;
      else if (!segmentBlocked(hint)) {
        /* Placeholder fallback, on its own terms. */
        var hintHit = keyFor(hint);
        if (explicitKey(hint)) key = explicitKey(hint);
        else if (/email/.test(hint)) key = 'email';
        else if (hintHit) key = hintHit.key;
        else if (scriptQualifier(desc) &&
                 /(^| )(name|নাম)( |$)/.test(hint)) key = scriptQualifier(desc);
      }
      if (!key || !profile[key]) { unmatched++; return; }
      if (key === 'nameBn' && !(/[\u0980-\u09FF]/.test(profile[key]) && !/[A-Za-z]/.test(profile[key]))) { unmatched++; return; }
      if (key === 'name' && !(/[A-Za-z]/.test(profile[key]) && !/[\u0980-\u09FF]/.test(profile[key]))) { unmatched++; return; }
      var val = profile[key];
      if (el.tagName === 'SELECT') {
        var opts = Array.prototype.map.call(el.options, function (o) {
          return { value: o.value, text: o.textContent, selected: o.selected, disabled: o.disabled };
        });
        var sel = opts.filter(function (o) { return o.selected; })[0] || opts[0];
        if (sel && !isPlaceholder(sel) && (String(sel.value || '').trim() || String(sel.text || '').trim())) {
          skippedExisting++; return; /* manual choice: never overwrite */
        }
        var done = false;
        Array.prototype.forEach.call(el.options, function (o) {
          if (!done && !o.disabled && !isPlaceholder({ value: o.value, text: o.textContent }) &&
              choiceMatches(val, o.value, o.textContent)) { el.value = o.value; done = true; }
        });
        if (!done) { unmatched++; return; }
      } else {
        if (el.value && String(el.value).trim()) { skippedExisting++; return; }
        if (type === 'date') {
          var m = String(val).match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/) || String(val).match(/(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
          if (!m) { unmatched++; return; }
          val = m[1].length === 4
            ? m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2)
            : m[3] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[1]).slice(-2);
        }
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
    if (profilesLocked) { note('আগে PIN দিয়ে unlock করুন।'); return; }
    var profile = readProfileForm();
    if (!profile.name && !profile.nameBn) { note('আগে কাস্টমারের নামসহ তথ্য বসান বা সেভ করা কাস্টমার বেছে নিন।'); return; }
    if (!ext || !ext.tabs || !ext.scripting) { note('এই ব্রাউজারে পেজে লেখা যাচ্ছে না।'); return; }
    var baseAliases = {};
    PROFILE_FIELDS.forEach(function (f) { baseAliases[f.key] = f.aliases.map(normalize); });
    /* Wire the gov/Teletalk pattern module (shop-plus.js) into the fill. */
    var plus = (typeof globalThis !== 'undefined' && globalThis.BrowserAgentShopPlus) || null;
    var aliases = mergeGovAliases(baseAliases, plus && plus.GOV_FIELDS);
    var fillProfile = profileForFill(profile);
    var cfg = {
      synonyms: CHOICE_SYNONYMS,
      strong: STRONG_STOP_RE.source,
      payment: PAYMENT_WORD_RE.source,
      paymentDetail: PAYMENT_DETAIL_RE.source
    };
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
      function run(allFrames) {
        return Promise.resolve(ext.scripting.executeScript({
          target: allFrames ? { tabId: tab.id, allFrames: true } : { tabId: tab.id },
          func: fillInPage, args: [fillProfile, aliases, host, cfg]
        }));
      }
      /* allFrames: gov forms often live in a same-site iframe. Frames
       * on other hosts are rejected inside fillInPage and ignored here. */
      return run(true).catch(function () { return run(false); }).then(function (res) {
        var frames = (res || []).map(function (r) { return r && r.result; }).filter(Boolean);
        var usable = frames.filter(function (r) { return !r.hostMismatch; });
        if (!frames.length) { note('ফর্ম পাওয়া যায়নি। পেজটা আবার লোড করে চেষ্টা করুন।'); return; }
        if (!usable.length) { note('⚠ পেজ বদলে গেছে — তথ্য বসানো হয়নি। আবার চেষ্টা করুন।'); return; }
        var r = { filled: 0, skippedSecret: 0, unmatched: 0, skippedExisting: 0, captcha: false };
        usable.forEach(function (f) {
          r.filled += f.filled || 0;
          r.skippedSecret += f.skippedSecret || 0;
          r.unmatched += f.unmatched || 0;
          r.skippedExisting += f.skippedExisting || 0;
          r.captcha = r.captcha || !!f.captcha;
        });
        var msg = (r.filled ? '✓ ' : '⚠ ') + r.filled + 'টি ঘর পূরণ হয়েছে (সবুজ দাগ)। নিজে যাচাই করে Submit করুন। এজেন্ট চালাবেন না এই পেজে — কাস্টমারের তথ্য মডেলে যাবে না সেজন্য।';
        if (r.skippedExisting) msg += ' আগে থেকে ভরা/বেছে নেওয়া ' + r.skippedExisting + 'টি ঘর ছোঁয়া হয়নি।';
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
  /* Stale guard: a made blob is only downloadable while file/preset/
   * maxKB still match its signature; any change (or a slower earlier
   * run finishing late) invalidates it instead of downloading old. */
  var lastPhotoBlob = null, lastPhotoSig = '', photoGen = 0;
  function currentPhotoSig() {
    return photoSignature($('shop-photo-file').files[0],
      $('shop-photo-preset').value, $('shop-photo-maxkb').value);
  }
  function invalidatePhoto() {
    photoGen++;
    lastPhotoBlob = null; lastPhotoSig = '';
    var img = $('shop-photo-preview');
    if (img) { img.hidden = true; img.removeAttribute('src'); }
  }
  ['shop-photo-file', 'shop-photo-preset', 'shop-photo-maxkb'].forEach(function (id) {
    var el = $(id);
    if (el) { el.addEventListener('change', invalidatePhoto); el.addEventListener('input', invalidatePhoto); }
  });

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
    var sig = currentPhotoSig(), gen = ++photoGen;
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
        if (gen !== photoGen || sig !== currentPhotoSig()) return null; /* stale run */
        lastPhotoBlob = blob; lastPhotoSig = sig;
        var img = $('shop-photo-preview');
        if (img && blob) { img.src = URL.createObjectURL(blob); img.hidden = false; }
        note(blob ? '✓ ছবি তৈরি: ' + plan.outW + '×' + plan.outH + 'px, ' + Math.round(blob.size / 1024) + 'KB' +
          (maxKB && blob.size > maxKB * 1024 ? ' — তবু সীমার উপরে, ছোট preset নিন' : '')
          : 'ছবি বানানো যায়নি।');
        return blob;
      });
    }).catch(function () { note('এই ছবি পড়া যায়নি (HEIC হলে JPG করে আনুন)।'); return null; });
  }
  function freshPhotoBlob() {
    if (lastPhotoBlob && lastPhotoSig && lastPhotoSig === currentPhotoSig()) {
      return Promise.resolve(lastPhotoBlob);
    }
    return processPhoto();
  }
  $('shop-photo-make').addEventListener('click', processPhoto);
  $('shop-photo-download').addEventListener('click', function () {
    var sig = currentPhotoSig();
    freshPhotoBlob().then(function (b) {
      if (b && sig === currentPhotoSig()) download(b, 'photo.jpg');
      else if (b) note('ছবি/আকার বদলে গেছে — আবার "ছবি নামান" চাপুন।');
    });
  });
  $('shop-photo-sheet').addEventListener('click', function () {
    var sig = currentPhotoSig();
    freshPhotoBlob().then(function (b) {
      if (!b) return;
      var img = new Image();
      img.onload = function () {
        if (sig !== currentPhotoSig()) { note('ছবি/আকার বদলে গেছে — আবার শিট বানান।'); return; }
        /* Tile at the photo's own size per type (passport/visa/stamp/
         * square/signature), never stretched to passport size. */
        var plan = sheetPlan(img.naturalWidth, img.naturalHeight);
        if (!plan) { note('শিট বানানো যায়নি।'); return; }
        var c = document.createElement('canvas'); c.width = plan.sheetW; c.height = plan.sheetH;
        var ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, plan.sheetW, plan.sheetH);
        for (var r = 0; r < plan.rows; r++) for (var col = 0; col < plan.cols; col++) {
          ctx.drawImage(img,
            plan.marginX + col * (plan.cellW + plan.gap),
            plan.marginY + r * (plan.cellH + plan.gap),
            plan.cellW, plan.cellH);
        }
        c.toBlob(function (sheet) { if (sheet) download(sheet, 'photo-sheet-4x6.jpg'); }, 'image/jpeg', 0.92);
        note('✓ 4×6 শিটে ' + plan.count + 'টি ছবি (' + plan.cellW + '×' + plan.cellH +
          'px করে) তৈরি — প্রিন্টের সময় Actual size / 100% বেছে নিন।');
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
    if (profilesLocked) { note('আগে PIN দিয়ে unlock করুন — lock থাকলে তথ্য ফর্মে বসবে না।'); return; }
    var f = $('shop-ocr-file').files[0];
    var pasted = $('shop-ocr-text').value.trim();
    function applyText(text, how) {
      var scanApi = globalThis.BrowserAgentScan;
      var found = (scanApi && scanApi.extractScanFields) ? scanApi.extractScanFields(text) : extractFieldsFromText(text);
      var keys = Object.keys(found);
      if (!keys.length) { note(how + ' থেকে NID/মোবাইল/ইমেইল/জন্ম তারিখ পাওয়া যায়নি — নিজে বসান।'); return; }
      keys.forEach(function (k) {
        if (!valueFitsField(k, found[k])) return;
        var el = $('shop-f-' + k); if (el && !el.disabled && !el.value) el.value = found[k];
      });
      note('✓ ' + how + ' থেকে পাওয়া গেছে: ' + keys.join(', ') + ' — যাচাই করে সেভ করুন।');
    }
    if (pasted) { applyText(pasted, 'লেখা'); return; }
    if (!f) { note('ডকুমেন্টের ছবি বেছে নিন, অথবা লেখা paste করুন।'); return; }
    if (typeof Tesseract !== 'undefined' && Tesseract.recognize) {
      note('Offline বাংলা OCR চলছে… ছবি computer-এর বাইরে যাচ্ছে না।');
      Tesseract.recognize(f, 'ben+eng').then(function (r) {
        applyText((r && r.data && r.data.text) || '', 'স্ক্যান');
      }).catch(function () { note('স্ক্যান পড়া যায়নি — ছবিটা বেছে রাখা আছে, লেখা paste করে চেষ্টা করুন।'); });
    } else if (typeof TextDetector !== 'undefined') {
      createImageBitmap(f).then(function (bmp) {
        return new TextDetector().detect(bmp);
      }).then(function (blocks) {
        applyText(blocks.map(function (b) { return b.rawValue; }).join('\n'), 'স্ক্যান');
      }).catch(function () { note('স্ক্যান পড়া যায়নি — লেখা paste করে চেষ্টা করুন।'); });
    } else {
      note('এই ব্রাউজারে built-in OCR নেই, তবে ছবিটা হারায়নি — বেছে রাখা আছে। ছবি দেখে লেখা নিচে paste করুন, তথ্য নিজে বের করে বসিয়ে দেব।');
    }
  });
})();
