/* Bangladesh Shop Service Playbook (SOP) engine + Pre-Payment & Local Receipt Ledger.
 * Zero dependencies. Strictly local: customer profiles & ledger entries stay on
 * this computer, never sent to AI models, and secrets (password/OTP/PIN/card) are
 * never accepted or stored. */
(function () {
  'use strict';

  var LEDGER_MAX = 200;

  var FIELD_LABELS_BN = {
    name: 'নাম (English)',
    nameBn: 'নাম (বাংলা)',
    father: 'পিতার নাম',
    mother: 'মাতার নাম',
    dob: 'জন্ম তারিখ',
    nid: 'NID নম্বর',
    phone: 'মোবাইল নম্বর',
    email: 'ইমেইল',
    address: 'ঠিকানা',
    presentAddress: 'বর্তমান ঠিকানা',
    permanentAddress: 'স্থায়ী ঠিকানা',
    division: 'বিভাগ',
    district: 'জেলা',
    upazila: 'উপজেলা / থানা',
    circle: 'সার্কেল / ভূমি অফিস',
    union: 'ইউনিয়ন / পৌরসভা',
    mouza: 'মৌজা',
    jlNo: 'জেএল নম্বর',
    holding: 'হোল্ডিং নম্বর',
    khatian: 'খতিয়ান নম্বর',
    dag: 'দাগ নম্বর',
    birthReg: 'জন্ম নিবন্ধন নম্বর',
    gender: 'লিঙ্গ',
    religion: 'ধর্ম',
    marital: 'বৈবাহিক অবস্থা',
    blood: 'রক্তের গ্রুপ',
    quota: 'কোটা',
    sscRoll: 'SSC রোল',
    sscReg: 'SSC রেজিস্ট্রেশন',
    sscBoard: 'SSC বোর্ড',
    sscYear: 'SSC পাসের সাল',
    sscGpa: 'SSC GPA',
    hscRoll: 'HSC রোল',
    hscReg: 'HSC রেজিস্ট্রেশন',
    hscBoard: 'HSC বোর্ড',
    hscYear: 'HSC পাসের সাল',
    hscGpa: 'HSC GPA'
  };

  var SERVICE_PLAYBOOKS = [
    {
      id: 'ldtax',
      titleBn: 'জমির খাজনা (ভূমি উন্নয়ন কর)',
      shortBn: 'খাজনা',
      url: 'https://ldtax.gov.bd',
      origin: 'https://ldtax.gov.bd',
      pattern: /(খাজনা|ভূমি\s*উন্নয়ন\s*কর|ই[\s-]?দাখিলা|দাখিলা|হোল্ডিং\s*কর|ldtax|ld\s*tax|khajna|land\s*tax|dakhila)/i,
      requiredFields: ['nid', 'dob', 'phone'],
      optionalFields: ['division', 'district', 'upazila', 'circle', 'union', 'mouza', 'jlNo', 'holding', 'khatian', 'dag'],
      cascadeOrder: ['division', 'district', 'upazila', 'circle', 'union', 'mouza'],
      documentsBn: [
        'জাতীয় পরিচয়পত্র (NID) ও জন্মতারিখ',
        'সচল মোবাইল নম্বর (OTP-এর জন্য)',
        'খতিয়ান / হোল্ডিং নম্বর (বা আগের দাখিলা)'
      ],
      stepsBn: [
        'ldtax.gov.bd-এ প্রবেশ ও নাগরিক লগইন (ক্যাপচা/OTP আপনি দেবেন)',
        'হোল্ডিং/খতিয়ান খুঁজে বের করা বা বিভাগ→জেলা→উপজেলা→মৌজা চেইন পূরণ',
        'বকেয়া ও হাল দাবি (মোট টাকা) দেখে কাস্টমারকে প্রি-পেমেন্ট কার্ড দেখানো',
        'EkPay / বিকাশ / নগদ পেমেন্ট (PIN ও OTP আপনি সম্পন্ন করবেন)',
        'সফল বার্তা + TrxID যাচাই করে ই-দাখিলা PDF ডাউনলোড, প্রিন্ট ও খাতায় এন্ট্রি'
      ],
      handoversBn: ['লগইন ক্যাপচা ও পাসওয়ার্ড', 'মোবাইল SMS OTP', 'EkPay / বিকাশ / নগদ PIN ও চূড়ান্ত পেমেন্ট'],
      outputBn: 'QR-কোডযুক্ত ই-দাখিলা PDF + প্রিন্ট + লোকাল খাতায় হিসাব',
      goalTemplate: function () {
        return 'ldtax.gov.bd খুলে নাগরিক লগইন পেজে যাও। ক্যাপচা/পাসওয়ার্ড/OTP ধাপে থেমে আমাকে জানাও। লগইন হলে হোল্ডিং/খতিয়ান তালিকা ও বকেয়া করের (হাল দাবি ও বকেয়া) পরিমাণ পড়ে জানাও। পেমেন্ট বাটন নিজে সাবমিট করবে না।';
      }
    },
    {
      id: 'mutation',
      titleBn: 'ই-নামজারি (মিউটেশন)',
      shortBn: 'নামজারি',
      url: 'https://mutation.land.gov.bd',
      origin: 'https://mutation.land.gov.bd',
      pattern: /(নামজারি|মিউটেশন|খারিজ|mutation\.land|e[\s-]?mutation|mutation|namjari|kharij)/i,
      requiredFields: ['nameBn', 'nid', 'dob', 'phone'],
      optionalFields: ['division', 'district', 'upazila', 'mouza', 'khatian', 'dag'],
      cascadeOrder: ['division', 'district', 'upazila', 'mouza'],
      documentsBn: [
        'আবেদনকারীর NID ও পাসপোর্ট সাইজ ছবি',
        'দলিল / খতিয়ান / ওয়ারিশ সনদ (PDF)',
        'সর্বশেষ খাজনার দাখিলা'
      ],
      stepsBn: [
        'mutation.land.gov.bd-এ আবেদন ফর্ম খোলা',
        'বিভাগ→জেলা→উপজেলা→মৌজা ও খতিয়ান/দাগ পূরণ',
        'কাগজপত্রের সাইজ চেক ও আপলোড প্রস্তুতি',
        'কাস্টমারের তথ্য রিভিউ ও আবেদন ফি পেমেন্ট হ্যান্ডওভার',
        'ট্র্যাকিং নম্বর ও আবেদনের PDF কপি সেভ ও খাতায় এন্ট্রি'
      ],
      handoversBn: ['NID/OTP যাচাই', 'কাগজপত্র আপলোড নিশ্চিতকরণ', 'সরকারি ফি পেমেন্ট'],
      outputBn: 'ট্র্যাকিং নম্বর + আবেদনের PDF কপি + খাতায় হিসাব',
      goalTemplate: function () {
        return 'mutation.land.gov.bd খুলে ই-নামজারি আবেদন ফর্ম পর্যন্ত যাও। OTP, ডকুমেন্ট আপলোড নিশ্চিতকরণ ও পেমেন্ট ধাপে থেমে আমাকে জানাও।';
      }
    },
    {
      id: 'bdris',
      titleBn: 'জন্ম নিবন্ধন (নতুন / সংশোধন)',
      shortBn: 'জন্ম নিবন্ধন',
      url: 'https://bdris.gov.bd',
      origin: 'https://bdris.gov.bd',
      pattern: /(জন্ম\s*নিবন্ধন|জন্ম\s*সনদ|bdris|birth\s*(reg|certificate))/i,
      requiredFields: ['name', 'nameBn', 'father', 'mother', 'dob'],
      optionalFields: ['division', 'district', 'upazila', 'union', 'gender', 'birthReg'],
      cascadeOrder: ['division', 'district', 'upazila', 'union'],
      documentsBn: [
        'হাসপাতালের জন্ম সনদ / টিকা কার্ড বা SSC সনদ',
        'পিতা ও মাতার NID / জন্ম নিবন্ধন নম্বর',
        'ঠিকানা ও ওয়ার্ড/ইউনিয়ন তথ্য'
      ],
      stepsBn: [
        'bdris.gov.bd-এ নতুন আবেদন বা সংশোধন পেজ খোলা',
        'বিভাগ→জেলা→উপজেলা→ইউনিয়ন/পৌরসভা চেইন সিলেক্ট',
        'বাংলা ও ইংরেজি নাম, পিতা-মাতার তথ্য পূরণ',
        'ক্যাপচা ও চূড়ান্ত সাবমিটের আগে কাস্টমারকে রিভিউ দেখানো',
        'আবেদন আইডি সেভ, প্রিন্ট ও খাতায় এন্ট্রি'
      ],
      handoversBn: ['ক্যাপচা সমাধান', 'চূড়ান্ত তথ্য যাচাই ও সাবমিট'],
      outputBn: 'আবেদন আইডি + প্রিন্ট কপি + খাতায় হিসাব',
      goalTemplate: function () {
        return 'bdris.gov.bd খুলে জন্ম নিবন্ধন আবেদন/সংশোধন ফর্মে যাও। ক্যাপচা ও চূড়ান্ত সাবমিটে থেমে আমাকে জানাও।';
      }
    },
    {
      id: 'epassport',
      titleBn: 'ই-পাসপোর্ট আবেদন',
      shortBn: 'ই-পাসপোর্ট',
      url: 'https://www.epassport.gov.bd',
      origin: 'https://www.epassport.gov.bd',
      pattern: /(পাসপোর্ট|ই[\s-]?পাসপোর্ট|epassport|e[\s-]?passport|passport)/i,
      requiredFields: ['name', 'father', 'mother', 'dob', 'nid', 'phone'],
      optionalFields: ['presentAddress', 'permanentAddress', 'district', 'upazila', 'email', 'marital'],
      cascadeOrder: ['district', 'upazila'],
      documentsBn: [
        'NID বা জন্ম নিবন্ধন সনদ',
        'পুরনো পাসপোর্ট (নবায়নের ক্ষেত্রে)',
        'ইমেইল ও সচল মোবাইল নম্বর'
      ],
      stepsBn: [
        'epassport.gov.bd পোর্টালে প্রবেশ ও লগইন হ্যান্ডওভার',
        'ব্যক্তিগত তথ্য ও স্থায়ী/বর্তমান ঠিকানা পূরণ',
        'অ্যাপয়েন্টমেন্ট তারিখ ও ফি-র পরিমাণ যাচাই',
        'পেমেন্ট ও চূড়ান্ত সাবমিট হ্যান্ডওভার',
        'সামারি PDF ডাউনলোড, প্রিন্ট ও খাতায় এন্ট্রি'
      ],
      handoversBn: ['লগইন ও ক্যাপচা', 'বায়োমেট্রিক/ফি পেমেন্ট', 'চূড়ান্ত সাবমিট'],
      outputBn: 'আবেদন সামারি PDF + সিরিয়াল নোট + খাতায় হিসাব',
      goalTemplate: function () {
        return 'epassport.gov.bd খুলে লগইন/আবেদন শুরু করার পেজে যাও। লগইন, ক্যাপচা ও পেমেন্ট ধাপে থেমে আমাকে জানাও।';
      }
    },
    {
      id: 'teletalk',
      titleBn: 'চাকরির আবেদন (Teletalk)',
      shortBn: 'চাকরির আবেদন',
      url: 'https://alljobs.teletalk.com.bd',
      origin: 'https://alljobs.teletalk.com.bd',
      pattern: /(চাকরির?\s*আবেদন|টেলিটক|teletalk|alljobs|job\s*apply)/i,
      requiredFields: ['name', 'father', 'mother', 'dob', 'nid', 'phone'],
      optionalFields: ['district', 'upazila', 'quota', 'sscRoll', 'sscReg', 'sscBoard', 'sscYear', 'sscGpa', 'hscRoll', 'hscBoard', 'hscYear', 'hscGpa'],
      cascadeOrder: ['district', 'upazila'],
      documentsBn: [
        'ছবি 300×300 (সর্বোচ্চ 100 KB)',
        'স্বাক্ষর 300×80 (সর্বোচ্চ 60 KB)',
        'SSC/HSC রোল, রেজিস্ট্রেশন ও পাসের সাল'
      ],
      stepsBn: [
        'Teletalk জব ফর্ম খোলা ও প্রোফাইল তথ্য অটো-ফিল',
        '300×300 ছবি ও 300×80 স্বাক্ষর প্রস্তুত করা',
        'কাস্টমারের সাথে প্রিভিউ ও কোটা/ঠিকানা মিলিয়ে নেওয়া',
        'চূড়ান্ত সাবমিট ও SMS ফি পেমেন্ট হ্যান্ডওভার',
        'Applicant Copy PDF সেভ, User ID ও প্রিন্ট নোট খাতায় রাখা'
      ],
      handoversBn: ['ছবি/স্বাক্ষর আপলোড যাচাই', 'ক্যাপচা ও সাবমিট', 'Teletalk SMS ফি পেমেন্ট'],
      outputBn: 'Applicant Copy PDF + User ID + খাতায় হিসাব',
      goalTemplate: function () {
        return 'alljobs.teletalk.com.bd খুলে আবেদন ফর্ম পর্যন্ত যাও। ছবি আপলোড, ক্যাপচা ও পেমেন্ট ধাপে থেমে আমাকে জানাও।';
      }
    },
    {
      id: 'nid',
      titleBn: 'NID সংশোধন / রি-ইস্যু',
      shortBn: 'NID সেবা',
      url: 'https://services.nidw.gov.bd',
      origin: 'https://services.nidw.gov.bd',
      pattern: /(nid\s*(সংশোধন|কার্ড|রি[\s-]?ইস্যু|কপি|উত্তোলন)|এনআইডি\s*(সংশোধন|কার্ড|রি[\s-]?ইস্যু)|services\.nidw|nidw)/i,
      requiredFields: ['nid', 'dob', 'phone'],
      optionalFields: ['name', 'nameBn', 'father', 'mother', 'presentAddress', 'permanentAddress'],
      cascadeOrder: ['division', 'district', 'upazila'],
      documentsBn: [
        'NID নম্বর ও জন্মতারিখ',
        'সহায়ক সনদ (SSC/জন্ম নিবন্ধন/পাসপোর্ট — PDF)',
        'সচল মোবাইল নম্বর (OTP)'
      ],
      stepsBn: [
        'services.nidw.gov.bd পোর্টালে প্রবেশ',
        'লগইন, ক্যাপচা, SMS OTP ও ফেস ভেরিফিকেশন হ্যান্ডওভার',
        'সংশোধনের ঘর ও সহায়ক PDF প্রস্তুত',
        'ফি পেমেন্ট ও চূড়ান্ত সাবমিট হ্যান্ডওভার',
        'রসিদ PDF সেভ, প্রিন্ট ও খাতায় এন্ট্রি'
      ],
      handoversBn: ['ক্যাপচা/পাসওয়ার্ড', 'OTP ও ফেস ভেরিফিকেশন', 'সরকারি ফি পেমেন্ট'],
      outputBn: 'আবেদন রসিদ PDF + ডেলিভারি স্ট্যাটাস নোট',
      goalTemplate: function () {
        return 'services.nidw.gov.bd খুলে লগইন পেজে যাও। ক্যাপচা, OTP, ফেস ভেরিফিকেশন ও পেমেন্ট ধাপে থেমে আমাকে জানাও।';
      }
    }
  ];

  function bnToEnDigits(s) {
    return String(s == null ? '' : s).replace(/[০-৯]/g, function (c) {
      return String('০১২৩৪৫৬৭৮৯'.indexOf(c));
    });
  }

  function cleanStr(s, maxLen) {
    var out = String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
    return maxLen ? out.slice(0, maxLen) : out;
  }

  var SECRET_NOTE_RE = /\b(password|passwd|pwd|otp|pin|mpin|cvv|cvc)\b\s*[:=-]?\s*\S+|(পাসওয়ার্ড|ওটিপি|পিন)\s*[:=-]?\s*\S+/gi;

  function stripSecrets(s) {
    return String(s == null ? '' : s).replace(SECRET_NOTE_RE, '[গোপন]');
  }

  function parseMoney(v) {
    var cleaned = bnToEnDigits(String(v == null ? '' : v)).replace(/[^\d.]/g, '');
    if (!cleaned) return 0;
    var n = Number(cleaned);
    if (!isFinite(n) || n < 0) return 0;
    return Math.round(Math.min(n, 10000000) * 100) / 100;
  }

  function fieldLabelBn(key) {
    return FIELD_LABELS_BN[key] || String(key || '');
  }

  function getSkillsCatalog() {
    if (typeof globalThis !== 'undefined' && globalThis.BrowserAgentSkillsCatalog) {
      return globalThis.BrowserAgentSkillsCatalog;
    }
    if (typeof require === 'function') {
      try { return require('./skills-catalog.js'); } catch (e) { return null; }
    }
    return null;
  }

  function withGoalTemplate(pb) {
    if (!pb || typeof pb.goalTemplate === 'function') return pb;
    var url = pb.url || '';
    var titleBn = pb.titleBn || pb.shortBn || 'সেবা';
    var handovers = Array.isArray(pb.handoversBn) && pb.handoversBn.length
      ? pb.handoversBn.join(', ')
      : 'লগইন, ক্যাপচা, OTP ও পেমেন্ট';
    return Object.assign({}, pb, {
      goalTemplate: function () {
        return url + ' খুলে "' + titleBn + '" সেবার মূল ধাপে যাও। ' + handovers + ' ধাপে থেমে আমাকে জানাও।';
      }
    });
  }

  function getAllPlaybooks() {
    var cat = getSkillsCatalog();
    if (!cat || typeof cat.getAllSiteSkills !== 'function') {
      return SERVICE_PLAYBOOKS.slice();
    }
    return cat.getAllSiteSkills(SERVICE_PLAYBOOKS).map(withGoalTemplate);
  }

  function getPlaybookById(id) {
    var list = getAllPlaybooks();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return null;
  }

  function detectServicePlaybook(text) {
    var t = cleanStr(text, 400);
    if (!t) return null;
    var list = getAllPlaybooks();
    for (var i = 0; i < list.length; i++) {
      if (list[i].pattern && list[i].pattern.test(t)) return list[i];
    }
    return null;
  }

  function matchSkillHint(ctx) {
    var cat = getSkillsCatalog();
    if (!cat || typeof cat.matchSkillForContext !== 'function' || typeof cat.formatMatchedSkillsHint !== 'function') {
      return '';
    }
    return cat.formatMatchedSkillsHint(cat.matchSkillForContext(ctx, SERVICE_PLAYBOOKS));
  }

  function checkPlaybookReadiness(playbook, profile) {
    var pb = typeof playbook === 'string' ? getPlaybookById(playbook) : playbook;
    if (!pb) return { ready: false, missingRequired: [], presentRequired: [], missingOptional: [], presentOptional: [] };
    var p = profile || {};
    var has = function (k) { return String(p[k] == null ? '' : p[k]).trim().length > 0; };
    var missingReq = [];
    var presentReq = [];
    (pb.requiredFields || []).forEach(function (k) {
      if (has(k)) presentReq.push({ key: k, bn: fieldLabelBn(k) });
      else missingReq.push({ key: k, bn: fieldLabelBn(k) });
    });
    var missingOpt = [];
    var presentOpt = [];
    (pb.optionalFields || []).forEach(function (k) {
      if (has(k)) presentOpt.push({ key: k, bn: fieldLabelBn(k) });
      else missingOpt.push({ key: k, bn: fieldLabelBn(k) });
    });
    return {
      ready: missingReq.length === 0,
      missingRequired: missingReq,
      presentRequired: presentReq,
      missingOptional: missingOpt,
      presentOptional: presentOpt
    };
  }

  function buildPrePaymentSummary(input) {
    input = input || {};
    var pb = getPlaybookById(input.serviceId) || null;
    var govFee = parseMoney(input.govFee);
    var serviceCharge = parseMoney(input.serviceCharge);
    var total = Math.round((govFee + serviceCharge) * 100) / 100;
    return {
      serviceId: pb ? pb.id : cleanStr(input.serviceId || 'other', 32),
      serviceBn: pb ? pb.titleBn : cleanStr(input.serviceBn || 'দোকানের সেবা', 80),
      customerLabel: cleanStr(stripSecrets(input.customerLabel || 'কাস্টমার'), 60),
      refNo: cleanStr(stripSecrets(input.refNo || ''), 60),
      fiscalYear: cleanStr(input.fiscalYear || '', 32),
      govFee: govFee,
      serviceCharge: serviceCharge,
      totalAmount: total,
      note: cleanStr(stripSecrets(input.note || ''), 200)
    };
  }

  function sanitizeLedgerEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var summary = buildPrePaymentSummary(raw);
    var status = String(raw.status || 'pending').toLowerCase();
    if (status !== 'pending' && status !== 'paid' && status !== 'printed') status = 'pending';
    var trxId = cleanStr(stripSecrets(raw.trxId || ''), 64);
    var dakhilaName = cleanStr(stripSecrets(raw.dakhilaName || ''), 80);
    var createdAt = Number(raw.createdAt);
    if (!isFinite(createdAt) || createdAt <= 0) createdAt = Date.now();
    var id = cleanStr(raw.id || ('ldg_' + createdAt + '_' + Math.random().toString(36).slice(2, 7)), 48);
    return {
      id: id,
      createdAt: createdAt,
      serviceId: summary.serviceId,
      serviceBn: summary.serviceBn,
      customerLabel: summary.customerLabel,
      refNo: summary.refNo,
      fiscalYear: summary.fiscalYear,
      govFee: summary.govFee,
      serviceCharge: summary.serviceCharge,
      totalAmount: summary.totalAmount,
      trxId: trxId,
      dakhilaName: dakhilaName,
      status: status,
      note: summary.note
    };
  }

  function sanitizeLedgerList(list) {
    if (!Array.isArray(list)) return [];
    var out = [];
    for (var i = 0; i < list.length && out.length < LEDGER_MAX; i++) {
      var item = sanitizeLedgerEntry(list[i]);
      if (item) out.push(item);
    }
    return out;
  }

  function addLedgerEntry(list, raw) {
    var entry = sanitizeLedgerEntry(raw);
    if (!entry) return sanitizeLedgerList(list);
    var cur = sanitizeLedgerList(list);
    cur.unshift(entry);
    return cur.slice(0, LEDGER_MAX);
  }

  function ledgerTotals(list, nowMs) {
    var cur = sanitizeLedgerList(list);
    var todayStart = new Date(nowMs || Date.now());
    todayStart.setHours(0, 0, 0, 0);
    var cutoff = todayStart.getTime();
    var count = cur.length;
    var todayCount = 0;
    var govFeeTotal = 0;
    var serviceChargeTotal = 0;
    var grandTotal = 0;
    for (var i = 0; i < cur.length; i++) {
      var e = cur[i];
      govFeeTotal += e.govFee;
      serviceChargeTotal += e.serviceCharge;
      grandTotal += e.totalAmount;
      if (e.createdAt >= cutoff) todayCount++;
    }
    return {
      count: count,
      todayCount: todayCount,
      govFeeTotal: Math.round(govFeeTotal * 100) / 100,
      serviceChargeTotal: Math.round(serviceChargeTotal * 100) / 100,
      grandTotal: Math.round(grandTotal * 100) / 100
    };
  }

  function escapeCsvCell(val) {
    var s = String(val == null ? '' : val);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  }

  function ledgerToCsv(list) {
    var cur = sanitizeLedgerList(list);
    var header = ['Date', 'Service', 'Customer', 'Ref/Holding', 'Year', 'GovFee', 'ServiceCharge', 'Total', 'TrxID', 'Receipt', 'Status', 'Note'];
    var rows = [header.map(escapeCsvCell).join(',')];
    for (var i = 0; i < cur.length; i++) {
      var e = cur[i];
      var d = new Date(e.createdAt).toISOString().slice(0, 16).replace('T', ' ');
      rows.push([
        d, e.serviceBn, e.customerLabel, e.refNo, e.fiscalYear,
        e.govFee, e.serviceCharge, e.totalAmount, e.trxId,
        e.dakhilaName, e.status, e.note
      ].map(escapeCsvCell).join(','));
    }
    return rows.join('\n');
  }

  var api = {
    LEDGER_MAX: LEDGER_MAX,
    FIELD_LABELS_BN: FIELD_LABELS_BN,
    SERVICE_PLAYBOOKS: SERVICE_PLAYBOOKS,
    bnToEnDigits: bnToEnDigits,
    parseMoney: parseMoney,
    fieldLabelBn: fieldLabelBn,
    getAllPlaybooks: getAllPlaybooks,
    getPlaybookById: getPlaybookById,
    detectServicePlaybook: detectServicePlaybook,
    matchSkillHint: matchSkillHint,
    checkPlaybookReadiness: checkPlaybookReadiness,
    buildPrePaymentSummary: buildPrePaymentSummary,
    sanitizeLedgerEntry: sanitizeLedgerEntry,
    sanitizeLedgerList: sanitizeLedgerList,
    addLedgerEntry: addLedgerEntry,
    ledgerTotals: ledgerTotals,
    ledgerToCsv: ledgerToCsv
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof globalThis !== 'undefined') globalThis.BrowserAgentPlaybooks = api;
})();
