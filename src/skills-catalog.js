/* Verified 3-layer Skill Catalog (zero dependencies, lazy-matched).
 * Layer 1: 18 Universal Pattern Skills (work on any website).
 * Layer 2: Verified Bangladesh Government & Shop Site Skills (merged with playbooks.js = 32+ core sites).
 * Only the single best matching site skill + up to 2 universal pattern skills are injected per step. */
(function () {
  'use strict';

  var CATEGORIES = [
    { id: 'all', bn: 'সব' },
    { id: 'pattern', bn: 'প্যাটার্ন' },
    { id: 'land-citizen', bn: 'জমি ও নাগরিক' },
    { id: 'education-job', bn: 'শিক্ষা ও চাকরি' },
    { id: 'tax-finance', bn: 'কর ও চালান' },
    { id: 'transport-police', bn: 'ভ্রমণ ও পুলিশ' },
    { id: 'utility-post', bn: 'বিল ও পোস্ট' }
  ];

  /* Layer 1: 18 Universal Pattern Skills (any website) */
  var UNIVERSAL_PATTERN_SKILLS = [
    {
      id: 'pat-login-otp',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'লগইন, ক্যাপচা ও OTP হ্যান্ডওভার',
      pattern: /(login|sign\s*in|otp|captcha|verify|লগইন|পাসওয়ার্ড|ওটিপি|ক্যাপচা)/i,
      hintBn: 'লগইন/ক্যাপচা/OTP ঘরে কখনো লিখবে না; ব্যবহারকারীকে হ্যান্ডওভার করে লগইন শেষ হলে কাজ এগোবে।'
    },
    {
      id: 'pat-cascading-select',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'ক্যাসকেডিং ড্রপডাউন চেইন',
      pattern: /(বিভাগ|জেলা|উপজেলা|ইউনিয়ন|মৌজা|division|district|upazila|union|mouza|dropdown|select)/i,
      hintBn: 'ধাপে ধাপে select_option দিয়ে বাছাই করে পরের ড্রপডাউনে নতুন অপশন আসা পর্যন্ত অপেক্ষা করো।'
    },
    {
      id: 'pat-photo-upload',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'ছবি ও স্বাক্ষর আপলোড প্রস্তুতি',
      pattern: /(upload|photo|signature|resize|kb|ছবি|স্বাক্ষর|আপলোড)/i,
      hintBn: 'ফাইলের সাইজ/আকার (যেমন 300×300, 300×80) যাচাই করো; ফাইল আপলোড নিশ্চিতকরণের ধাপে ব্যবহারকারীকে দেখাও।'
    },
    {
      id: 'pat-payment-handover',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'প্রি-পেমেন্ট ও গেটওয়ে হ্যান্ডওভার',
      pattern: /(pay|payment|checkout|bkash|nagad|rocket|ekpay|card|পেমেন্ট|বিকাশ|নগদ|খাজনা|ফি|বিল)/i,
      hintBn: 'মোট টাকা ও প্রাপক পড়ে আগে দেখাও; পেমেন্ট/PIN/OTP কখনো নিজে সাবমিট করবে না, TrxID দেখে নিশ্চিত করো।'
    },
    {
      id: 'pat-pdf-receipt',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'PDF রসিদ/দাখিলা ডাউনলোড ও প্রিন্ট',
      pattern: /(pdf|receipt|dakhila|certificate|print|download|রসিদ|দাখিলা|সনদ|প্রিন্ট|ডাউনলোড)/i,
      hintBn: 'কাজ শেষে Download/PDF/Print বাটন খুঁজে রসিদ বা কপি সংরক্ষণের অবস্থা নিশ্চিত করো।'
    },
    {
      id: 'pat-table-extract',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'টেবিল ও তালিকা থেকে ডেটা তোলা',
      pattern: /(table|list|csv|json|export|extract|তালিকা|টেবিল|ডেটা|এক্সপোর্ট)/i,
      hintBn: 'টেবিলের সব কলাম পড়ে সংক্ষিপ্ত সারসংক্ষেপ দাও; দরকার হলে CSV/JSON এক্সপোর্ট ব্যবহার করো।'
    },
    {
      id: 'pat-multi-research',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'একাধিক সোর্স রিসার্চ ও তুলনা',
      pattern: /(research|compare|best|alternative|review|রিসার্চ|তুলনা|খুঁজো|বিকল্প|কোনটা\s*ভালো)/i,
      hintBn: 'একটি পেজ দেখে থামবে না; ৩–৫টি ভিন্ন সোর্স fetch_page বা new_tab দিয়ে যাচাই করে তুলনাসহ উত্তর দাও।'
    },
    {
      id: 'pat-search-filter',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'সার্চ, ফিল্টার ও সর্টিং',
      pattern: /(search|filter|sort|find|খোঁজ|ফিল্টার|সাজাও)/i,
      hintBn: 'আগে সঠিক সার্চ বক্সে মূল কিওয়ার্ড লিখে Enter দাও, তারপর প্রাসঙ্গিক ফিল্টার প্রয়োগ করে ফলাফল পড়ো।'
    },
    {
      id: 'pat-pagination-scroll',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'পেজিনেশন ও নেস্টেড স্ক্রল',
      pattern: /(next\s*page|load\s*more|scroll|page\s*\d|পরের\s*পেজ|স্ক্রল|আরও\s*দেখাও)/i,
      hintBn: 'বাইরের পেজ না নড়লে নির্দিষ্ট container-এর ref সহ scroll ব্যবহার করো; লোডিং শেষ হওয়া পর্যন্ত অপেক্ষা করো।'
    },
    {
      id: 'pat-ecommerce-prep',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'ই-কমার্স কার্ট ও অর্ডার প্রস্তুতি',
      pattern: /(buy|cart|order|price|shop|কিনব|অর্ডার|দাম|কার্ট)/i,
      hintBn: 'দাম, ভ্যারিয়েন্ট ও ডেলিভারি চার্জ যাচাই করে চেকআউট রিভিউ পর্যন্ত যাও; চূড়ান্ত পেমেন্টে থামো।'
    },
    {
      id: 'pat-appointment',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'অ্যাপয়েন্টমেন্ট ও সিডিউল বুকিং',
      pattern: /(appointment|book|slot|schedule|date|অ্যাপয়েন্টমেন্ট|বুকিং|সিরিয়াল|তারিখ)/i,
      hintBn: 'ফাঁকা স্লট ও তারিখ পড়ে ব্যবহারকারীকে দেখাও; চূড়ান্ত বুকিং কনফার্মেশনের আগে অনুমতি নাও।'
    },
    {
      id: 'pat-modal-dialog',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'পপআপ ও ডায়ালগ হ্যান্ডলিং',
      pattern: /(popup|modal|dialog|listbox|menu|পপআপ|ডায়ালগ|মেনু)/i,
      hintBn: 'খোলা ডায়ালগ/মেনুর ভেতরের উপাদানে আগে ফোকাস করো; অপ্রয়োজনীয় ব্যানার বন্ধ করে মূল কাজ এগোও।'
    },
    {
      id: 'pat-validation-fix',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'ফর্ম ত্রুটি (aria-invalid) শনাক্ত ও সংশোধন',
      pattern: /(error|invalid|required|fix|ভুল|ত্রুটি|ফর্ম|সাবমিট)/i,
      hintBn: 'সাবমিটের পর নতুন error বা aria-invalid দেখা দিলে সেটা ঠিক করো — সমস্যা থাকা অবস্থায় done বলবে না।'
    },
    {
      id: 'pat-customer-safe-fill',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'গোপনীয়তা-সুরক্ষিত ফর্ম পূরণ',
      pattern: /(form|fill|profile|customer|আবেদন|ফর্ম|প্রোফাইল|কাস্টমার)/i,
      hintBn: 'কাস্টমারের ব্যক্তিগত তথ্য শুধু লোকাল প্রোফাইল থেকে বসাও; পাসওয়ার্ড/OTP/PIN কখনোই টাইপ করবে না।'
    },
    {
      id: 'pat-doc-ocr',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'ডকুমেন্ট স্ক্যান ও তথ্য বের করা',
      pattern: /(ocr|scan|nid|document|extract\s*text|স্ক্যান|ডকুমেন্ট|লেখা\s*বের)/i,
      hintBn: 'স্ক্যান করা লেখা থেকে শুধু দরকারি ফিল্ড যাচাই করে নাও; ফর্মে বসানোর আগে ব্যবহারকারীর নিশ্চিতকরণ রাখো।'
    },
    {
      id: 'pat-tracking-status',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'ট্র্যাকিং ও আবেদনের অবস্থা যাচাই',
      pattern: /(track|status|check|verify|চালান\s*যাচাই|স্ট্যাটাস|অবস্থা|ট্র্যাক)/i,
      hintBn: 'ট্র্যাকিং/রেজিস্ট্রেশন নম্বর বসিয়ে ফলাফল পড়ে মূল স্ট্যাটাস ও তারিখ বাংলায় স্পষ্ট করে জানাও।'
    },
    {
      id: 'pat-multitab-compare',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'একাধিক ট্যাব তুলনা',
      pattern: /(tab|side\s*by\s*side|parallel|ট্যাব|পাশাপাশি)/i,
      hintBn: 'প্রয়োজনমতো new_tab খুলে switch_tab দিয়ে তুলনা করো; অকারণে ট্যাব বন্ধ করবে না।'
    },
    {
      id: 'pat-recipe-replay',
      kind: 'pattern',
      category: 'pattern',
      titleBn: 'শেখা রেসিপি ও সেল্ফ-হিলিং',
      pattern: /(repeat|again|workflow|recipe|আগের\s*মতো|আবার|ওয়ার্কফ্লো|রেসিপি)/i,
      hintBn: 'আগে সফল হওয়া যাচাইকৃত ধাপ (baRecipes) অগ্রাধিকার দাও; locator বদলালে বর্তমান DOM দেখে নিজে ঠিক করো।'
    }
  ];

  /* Layer 2: Additional Verified Official Bangladesh Site Skills (researched via live web search).
   * Combined with the 6 flagship playbooks in playbooks.js = 32 verified Bangladesh portals. */
  var BD_EXTRA_SITE_SKILLS = [
    {
      id: 'educationboardresults',
      kind: 'site',
      category: 'education-job',
      titleBn: 'শিক্ষা বোর্ড রেজাল্ট (SSC/HSC/JSC)',
      shortBn: 'বোর্ড রেজাল্ট',
      url: 'https://www.educationboardresults.gov.bd',
      origin: 'https://www.educationboardresults.gov.bd',
      domains: ['educationboardresults.gov.bd'],
      pattern: /(বোর্ড\s*রেজাল্ট|এসএসসি\s*রেজাল্ট|এইচএসসি\s*রেজাল্ট|educationboardresults|ssc\s*result|hsc\s*result)/i,
      requiredFields: ['sscRoll', 'sscReg', 'sscBoard', 'sscYear'],
      optionalFields: ['hscRoll', 'hscReg', 'hscBoard', 'hscYear'],
      documentsBn: ['রোল নম্বর ও রেজিস্ট্রেশন নম্বর', 'পরীক্ষার বোর্ড ও পাসের সাল'],
      stepsBn: ['পরীক্ষা, সাল ও বোর্ড বাছাই', 'রোল ও রেজিস্ট্রেশন নম্বর পূরণ', 'ক্যাপচা যোগফল সমাধান করে সাবমিট (হ্যান্ডওভার)', 'রেজাল্ট প্রিন্ট/PDF সেভ'],
      handoversBn: ['গণিত ক্যাপচা সমাধান'],
      outputBn: 'রেজাল্ট শিট প্রিন্ট / PDF'
    },
    {
      id: 'eboardresults',
      kind: 'site',
      category: 'education-job',
      titleBn: 'ওয়েব-বেসড রেজাল্ট ও মার্কশিট (eBoardResults)',
      shortBn: 'মার্কশিট রেজাল্ট',
      url: 'https://www.eboardresults.com',
      origin: 'https://www.eboardresults.com',
      domains: ['eboardresults.com'],
      pattern: /(মার্কশিট|eboardresults|marksheet|institution\s*result|eiin\s*result)/i,
      requiredFields: ['sscRoll', 'sscReg', 'sscBoard', 'sscYear'],
      optionalFields: [],
      documentsBn: ['রোল, রেজিস্ট্রেশন ও বোর্ড (বা EIIN নম্বর)'],
      stepsBn: ['Individual / Institution Result বাছাই', 'তথ্য পূরণ ও ক্যাপচা হ্যান্ডওভার', 'মার্কশিট প্রিন্ট/PDF সেভ'],
      handoversBn: ['সিকিউরিটি ক্যাপচা'],
      outputBn: 'বিস্তারিত মার্কশিট PDF / প্রিন্ট'
    },
    {
      id: 'bteb-result',
      kind: 'site',
      category: 'education-job',
      titleBn: 'কারিগরি শিক্ষা বোর্ড রেজাল্ট (BTEB)',
      shortBn: 'BTEB রেজাল্ট',
      url: 'https://result.bteb.gov.bd',
      origin: 'https://result.bteb.gov.bd',
      domains: ['result.bteb.gov.bd', 'bteb.gov.bd'],
      pattern: /(কারিগরি\s*রেজাল্ট|ডিপ্লোমা\s*রেজাল্ট|bteb)/i,
      requiredFields: ['sscRoll'],
      optionalFields: [],
      documentsBn: ['পরীক্ষার রোল নম্বর ও ধরন/সাল'],
      stepsBn: ['BTEB রেজাল্ট পোর্টালে প্রবেশ', 'রোল ও পরীক্ষা নির্বাচন', 'ফলাফল প্রিন্ট/সেভ'],
      handoversBn: ['প্রয়োজনে ক্যাপচা'],
      outputBn: 'BTEB রেজাল্ট কপি'
    },
    {
      id: 'xiclassadmission',
      kind: 'site',
      category: 'education-job',
      titleBn: 'একাদশ শ্রেণিতে ভর্তি (XI Class Admission)',
      shortBn: 'একাদশ ভর্তি',
      url: 'https://xiclassadmission.gov.bd',
      origin: 'https://xiclassadmission.gov.bd',
      domains: ['xiclassadmission.gov.bd'],
      pattern: /(একাদশ\s*ভর্তি|কলেজ\s*ভর্তি|xiclassadmission|xi\s*admission)/i,
      requiredFields: ['sscRoll', 'sscReg', 'sscBoard', 'sscYear', 'phone'],
      optionalFields: [],
      documentsBn: ['SSC রোল, রেজিস্ট্রেশন, বোর্ড ও সাল', 'পছন্দের কলেজ তালিকা ও মোবাইল নম্বর'],
      stepsBn: ['ভর্তি পোর্টালে লগইন/পেমেন্ট যাচাই', 'কলেজ চয়েস তালিকা সাজানো', 'চূড়ান্ত সাবমিট ও প্রিন্ট'],
      handoversBn: ['OTP/পাসওয়ার্ড', 'ভর্তি ফি পেমেন্ট', 'চূড়ান্ত কনফার্ম'],
      outputBn: 'ভর্তি আবেদনের প্রিন্ট কপি'
    },
    {
      id: 'nu-admission',
      kind: 'site',
      category: 'education-job',
      titleBn: 'জাতীয় বিশ্ববিদ্যালয় ভর্তি (NU)',
      shortBn: 'NU ভর্তি',
      url: 'https://www.nu.ac.bd',
      origin: 'https://www.nu.ac.bd',
      domains: ['nu.ac.bd'],
      pattern: /(জাতীয়\s*বিশ্ববিদ্যালয়|অনার্স\s*ভর্তি|ডিগ্রি\s*ভর্তি|nu\s*admission|nu\.ac\.bd)/i,
      requiredFields: ['name', 'sscRoll', 'sscBoard', 'sscYear', 'hscRoll', 'hscBoard', 'hscYear', 'phone'],
      optionalFields: ['district'],
      documentsBn: ['SSC ও HSC তথ্য', 'পাসপোর্ট ছবি ও মোবাইল নম্বর'],
      stepsBn: ['NU Admissions অংশে প্রবেশ', 'রোল/বোর্ড ও ব্যক্তিগত তথ্য পূরণ', 'ছবি আপলোড ও ফর্ম প্রিন্ট'],
      handoversBn: ['ছবি আপলোড যাচাই', 'চূড়ান্ত সাবমিট ও ফি'],
      outputBn: 'আবেদন ফর্ম PDF'
    },
    {
      id: 'du-admission',
      kind: 'site',
      category: 'education-job',
      titleBn: 'ঢাকা বিশ্ববিদ্যালয় ভর্তি (DU)',
      shortBn: 'DU ভর্তি',
      url: 'https://admission.eis.du.ac.bd',
      origin: 'https://admission.eis.du.ac.bd',
      domains: ['admission.eis.du.ac.bd'],
      pattern: /(ঢাকা\s*বিশ্ববিদ্যালয়|ঢাবি\s*ভর্তি|du\s*admission|eis\.du\.ac\.bd)/i,
      requiredFields: ['name', 'sscRoll', 'hscRoll', 'phone'],
      optionalFields: [],
      documentsBn: ['SSC/HSC রোল ও বোর্ড', 'ছবি ও সচল মোবাইল নম্বর'],
      stepsBn: ['লগইন ও ইউনিট বাছাই', 'তথ্য ও ছবি প্রস্তুতি', 'ফি পেমেন্ট ও প্রবেশপত্র প্রিন্ট'],
      handoversBn: ['লগইন/OTP', 'আবেদন ফি পেমেন্ট'],
      outputBn: 'আবেদন রসিদ ও প্রবেশপত্র PDF'
    },
    {
      id: 'bpsc-teletalk',
      kind: 'site',
      category: 'education-job',
      titleBn: 'বিসিএস ও নন-ক্যাডার আবেদন (BPSC)',
      shortBn: 'BCS / BPSC',
      url: 'https://bpsc.teletalk.com.bd',
      origin: 'https://bpsc.teletalk.com.bd',
      domains: ['bpsc.teletalk.com.bd', 'bpsc.gov.bd'],
      pattern: /(বিসিএস|নন[\s-]?ক্যাডার|\bbcs\b|\bbpsc\b)/i,
      requiredFields: ['name', 'father', 'mother', 'dob', 'nid', 'phone'],
      optionalFields: ['sscRoll', 'hscRoll', 'district', 'quota'],
      documentsBn: ['300×300 ছবি ও 300×80 স্বাক্ষর', 'SSC/HSC/স্নাতক তথ্য ও NID'],
      stepsBn: ['BPSC-Teletalk ফর্ম খোলা', 'ব্যক্তিগত ও শিক্ষা তথ্য অটো-ফিল', 'ছবি/স্বাক্ষর ও প্রিভিউ যাচাই', 'User ID ও পেমেন্ট হ্যান্ডওভার'],
      handoversBn: ['ছবি আপলোড', 'ক্যাপচা ও সাবমিট', 'Teletalk SMS ফি'],
      outputBn: 'Applicant Copy PDF + User ID'
    },
    {
      id: 'etin',
      kind: 'site',
      category: 'tax-finance',
      titleBn: 'ই-টিন নিবন্ধন ও সার্টিফিকেট (e-TIN)',
      shortBn: 'e-TIN',
      url: 'https://secure.incometax.gov.bd/TINHome',
      origin: 'https://secure.incometax.gov.bd',
      domains: ['secure.incometax.gov.bd'],
      pattern: /(ই[\s-]?টিন|টিন\s*সার্টিফিকেট|e[\s-]?tin|tin\s*registration|incometax\.gov\.bd)/i,
      requiredFields: ['name', 'nid', 'dob', 'phone'],
      optionalFields: ['presentAddress', 'permanentAddress', 'district'],
      documentsBn: ['NID ও জন্মতারিখ', 'সচল মোবাইল নম্বর (OTP)'],
      stepsBn: ['লগইন/রেজিস্ট্রেশন (OTP হ্যান্ডওভার)', 'আয়কর তথ্য ও ঠিকানা পূরণ', 'ই-টিন সার্টিফিকেট PDF ডাউনলোড ও প্রিন্ট'],
      handoversBn: ['লগইন পাসওয়ার্ড/ক্যাপচা', 'মোবাইল OTP', 'চূড়ান্ত সাবমিট'],
      outputBn: 'e-TIN সার্টিফিকেট PDF + প্রিন্ট'
    },
    {
      id: 'ereturn',
      kind: 'site',
      category: 'tax-finance',
      titleBn: 'অনলাইন আয়কর রিটার্ন (e-Return)',
      shortBn: 'ই-রিটার্ন',
      url: 'https://etaxnbr.gov.bd',
      origin: 'https://etaxnbr.gov.bd',
      domains: ['etaxnbr.gov.bd'],
      pattern: /(ই[\s-]?রিটার্ন|আয়কর\s*রিটার্ন|e[\s-]?return|etaxnbr|tax\s*return)/i,
      requiredFields: ['nid', 'phone'],
      optionalFields: [],
      documentsBn: ['TIN নম্বর ও নিবন্ধিত মোবাইল', 'আয়/সম্পদের সারাংশ কাগজপত্র'],
      stepsBn: ['etaxnbr.gov.bd-এ লগইন হ্যান্ডওভার', 'আয়/ব্যয় ঘর যাচাই', 'স্বীকৃতিপত্র/রিটার্ন PDF ডাউনলোড'],
      handoversBn: ['পাসওয়ার্ড/OTP/ক্যাপচা', 'চূড়ান্ত রিটার্ন সাবমিট ও পেমেন্ট'],
      outputBn: 'Acknowledgement Slip PDF'
    },
    {
      id: 'nbr',
      kind: 'site',
      category: 'tax-finance',
      titleBn: 'জাতীয় রাজস্ব বোর্ড (NBR)',
      shortBn: 'NBR',
      url: 'https://nbr.gov.bd',
      origin: 'https://nbr.gov.bd',
      domains: ['nbr.gov.bd'],
      pattern: /(\bnbr\b|জাতীয়\s*রাজস্ব|ভ্যাট\s*পোর্টাল)/i,
      requiredFields: [],
      optionalFields: ['phone'],
      documentsBn: ['প্রয়োজনীয় TIN/BIN নম্বর'],
      stepsBn: ['NBR পোর্টাল থেকে সঠিক সেবা লিংকে যাওয়া', 'ফর্ম বা নির্দেশিকা পড়া'],
      handoversBn: ['যেকোনো লগইন/OTP'],
      outputBn: 'সংশ্লিষ্ট সেবা লিংক / তথ্য সারাংশ'
    },
    {
      id: 'achallan',
      kind: 'site',
      category: 'tax-finance',
      titleBn: 'এ-চালান সরকারি ফি পরিশোধ (A-Challan)',
      shortBn: 'এ-চালান',
      url: 'https://www.achallan.gov.bd',
      origin: 'https://www.achallan.gov.bd',
      domains: ['achallan.gov.bd'],
      pattern: /(এ[\s-]?চালান|সরকারি\s*চালান|ট্রেজারি\s*চালান|a[\s-]?challan|achallan)/i,
      requiredFields: ['name', 'nid', 'phone'],
      optionalFields: ['address'],
      documentsBn: ['ফি-র খাত ও কোড', 'NID/নাম/মোবাইল নম্বর'],
      stepsBn: ['সঠিক মন্ত্রণালয়/অফিস ও ফি কোড বাছাই', 'কাস্টমারের তথ্য পূরণ', 'মোট টাকার প্রি-পেমেন্ট কার্ড ও পেমেন্ট হ্যান্ডওভার', 'চালান PDF ডাউনলোড ও প্রিন্ট'],
      handoversBn: ['ক্যাপচা', 'EkPay/ব্যাংক/MFS পেমেন্ট PIN'],
      outputBn: 'এ-চালান কপি PDF + TrxID'
    },
    {
      id: 'challan-verify',
      kind: 'site',
      category: 'tax-finance',
      titleBn: 'চালান যাচাই (Challan Verification)',
      shortBn: 'চালান যাচাই',
      url: 'https://challanverification.finance.gov.bd',
      origin: 'https://challanverification.finance.gov.bd',
      domains: ['challanverification.finance.gov.bd'],
      pattern: /(চালান\s*যাচাই|চালান\s*চেক|challan\s*verif)/i,
      requiredFields: [],
      optionalFields: [],
      documentsBn: ['চালান নম্বর ও তারিখ'],
      stepsBn: ['চালান নম্বর বসিয়ে যাচাই', 'অবস্থা পড়ে ব্যবহারকারীকে জানানো'],
      handoversBn: ['প্রয়োজনে ক্যাপচা'],
      outputBn: 'চালান যাচাই স্ট্যাটাস'
    },
    {
      id: 'brta-bsp',
      kind: 'site',
      category: 'transport-police',
      titleBn: 'BRTA সার্ভিস পোর্টাল (লাইসেন্স ও গাড়ি)',
      shortBn: 'BRTA / BSP',
      url: 'https://bsp.brta.gov.bd',
      origin: 'https://bsp.brta.gov.bd',
      domains: ['bsp.brta.gov.bd', 'brta.gov.bd'],
      pattern: /(বিআরটিএ|ড্রাইভিং\s*লাইসেন্স|গাড়ির\s*ট্যাক্স|brta|\bbsp\b|driving\s*licen[cs]e)/i,
      requiredFields: ['name', 'nid', 'dob', 'phone'],
      optionalFields: ['presentAddress', 'permanentAddress'],
      documentsBn: ['NID ও মেডিকেল/শিক্ষাগত সনদ', 'আগের লাইসেন্স/রেজিস্ট্রেশন কাগজ'],
      stepsBn: ['bsp.brta.gov.bd-এ লগইন হ্যান্ডওভার', 'সঠিক আবেদন ফর্ম পূরণ', 'ফি পেমেন্ট ও স্লিপ প্রিন্ট'],
      handoversBn: ['লগইন/OTP/ক্যাপচা', 'ফি পেমেন্ট'],
      outputBn: 'আবেদন স্লিপ / লার্নার PDF'
    },
    {
      id: 'police-clearance',
      kind: 'site',
      category: 'transport-police',
      titleBn: 'পুলিশ ক্লিয়ারেন্স সার্টিফিকেট (PCC)',
      shortBn: 'পুলিশ ক্লিয়ারেন্স',
      url: 'https://pcc.police.gov.bd',
      origin: 'https://pcc.police.gov.bd',
      domains: ['pcc.police.gov.bd'],
      pattern: /(পুলিশ\s*ক্লিয়ারেন্স|police\s*clearance|\bpcc\b)/i,
      requiredFields: ['name', 'father', 'mother', 'dob', 'nid', 'phone'],
      optionalFields: ['presentAddress', 'permanentAddress'],
      documentsBn: ['পাসপোর্ট কপি ও NID', 'স্থানীয় ঠিকানা ও চালান/ফি রসিদ'],
      stepsBn: ['pcc.police.gov.bd-এ লগইন হ্যান্ডওভার', 'আবেদন ফর্ম ও ঠিকানা পূরণ', 'চালান/ফি পেমেন্ট ও প্রিন্ট'],
      handoversBn: ['লগইন/OTP', 'ডকুমেন্ট আপলোড নিশ্চিতকরণ', 'ফি পেমেন্ট'],
      outputBn: 'PCC আবেদন রসিদ ও ট্র্যাকিং নং'
    },
    {
      id: 'online-gd',
      kind: 'site',
      category: 'transport-police',
      titleBn: 'অনলাইন জিডি (Online GD)',
      shortBn: 'অনলাইন জিডি',
      url: 'https://gd.police.gov.bd',
      origin: 'https://gd.police.gov.bd',
      domains: ['gd.police.gov.bd'],
      pattern: /(অনলাইন\s*জিডি|হারানো\s*জিডি|online\s*gd|\bgd\.police\b)/i,
      requiredFields: ['name', 'nid', 'dob', 'phone'],
      optionalFields: ['district', 'upazila', 'presentAddress'],
      documentsBn: ['NID ও সচল মোবাইল নম্বর', 'হারানো বস্তুর/ঘটনার বিবরণ'],
      stepsBn: ['লগইন ও OTP যাচাই হ্যান্ডওভার', 'থানা/বিবরণ পূরণ', 'চূড়ান্ত রিভিউ ও জিডি নম্বর সেভ'],
      handoversBn: ['লগইন/OTP', 'চূড়ান্ত জিডি সাবমিট'],
      outputBn: 'GD নম্বর ও প্রিন্ট কপি'
    },
    {
      id: 'eticket-railway',
      kind: 'site',
      category: 'transport-police',
      titleBn: 'বাংলাদেশ রেলওয়ে ই-টিকিট',
      shortBn: 'ট্রেনের টিকিট',
      url: 'https://eticket.railway.gov.bd',
      origin: 'https://eticket.railway.gov.bd',
      domains: ['eticket.railway.gov.bd'],
      pattern: /(ট্রেনের?\s*টিকিট|রেল\s*টিকিট|ই[\s-]?টিকিট|railway\s*ticket|eticket\.railway)/i,
      requiredFields: ['phone'],
      optionalFields: ['nid'],
      documentsBn: ['যাত্রার স্টেশন, তারিখ ও সিট পছন্দ', 'নিবন্ধিত অ্যাকাউন্ট'],
      stepsBn: ['স্টেশন ও তারিখ দিয়ে ট্রেন খোঁজা', 'ফাঁকা সিট দেখিয়ে অনুমোদন নেওয়া', 'পেমেন্ট হ্যান্ডওভার ও টিকিট PDF ডাউনলোড'],
      handoversBn: ['লগইন পাসওয়ার্ড/OTP', 'টিকিট পেমেন্ট'],
      outputBn: 'ই-টিকিট PDF ও প্রিন্ট'
    },
    {
      id: 'bmet-oep',
      kind: 'site',
      category: 'transport-police',
      titleBn: 'প্রবাসী/BMET নিবন্ধন (OEP)',
      shortBn: 'BMET / প্রবাসী',
      url: 'https://employee.oep.gov.bd',
      origin: 'https://employee.oep.gov.bd',
      domains: ['employee.oep.gov.bd', 'training.oep.gov.bd', 'bmet.gov.bd'],
      pattern: /(\bbmet\b|প্রবাসী\s*নিবন্ধন|ম্যানপাওয়ার|বিএমইটি|oep\.gov\.bd)/i,
      requiredFields: ['name', 'nid', 'dob', 'phone'],
      optionalFields: ['district', 'upazila'],
      documentsBn: ['পাসপোর্ট, NID ও মোবাইল নম্বর'],
      stepsBn: ['রেজিস্ট্রেশন পোর্টালে প্রবেশ', 'লগইন/OTP হ্যান্ডওভার', 'তথ্য পূরণ ও স্লিপ সংরক্ষণ'],
      handoversBn: ['লগইন/OTP', 'ফি পেমেন্ট'],
      outputBn: 'নিবন্ধন কার্ড / ট্র্যাকিং কপি'
    },
    {
      id: 'scs-security',
      kind: 'site',
      category: 'transport-police',
      titleBn: 'নিরাপত্তা ছাড়পত্র (SCS - স্বরাষ্ট্র মন্ত্রণালয়)',
      shortBn: 'SCS ছাড়পত্র',
      url: 'https://scs.ssd.gov.bd',
      origin: 'https://scs.ssd.gov.bd',
      domains: ['scs.ssd.gov.bd'],
      pattern: /(নিরাপত্তা\s*ছাড়পত্র|security\s*clearance|scs\.ssd)/i,
      requiredFields: ['name', 'nid', 'phone'],
      optionalFields: ['email'],
      documentsBn: ['পাসপোর্ট ও সংশ্লিষ্ট ছাড়পত্রের কাগজপত্র'],
      stepsBn: ['scs.ssd.gov.bd-এ প্রবেশ ও লগইন হ্যান্ডওভার', 'আবেদন ফর্ম পূরণ ও অবস্থা যাচাই'],
      handoversBn: ['লগইন/OTP', 'ডকুমেন্ট আপলোড ও সাবমিট'],
      outputBn: 'ট্র্যাকিং নম্বর ও আবেদন কপি'
    },
    {
      id: 'mygov',
      kind: 'site',
      category: 'land-citizen',
      titleBn: 'মাইগভ এক-দরজায় নাগরিক সেবা (MyGov)',
      shortBn: 'MyGov',
      url: 'https://www.mygov.bd',
      origin: 'https://www.mygov.bd',
      domains: ['mygov.bd'],
      pattern: /(মাইগভ|ট্রেড\s*লাইসেন্স|mygov|citizen\s*service)/i,
      requiredFields: ['name', 'nid', 'phone'],
      optionalFields: ['district', 'upazila', 'union'],
      documentsBn: ['NID ও মোবাইল নম্বর', 'সেবা অনুযায়ী সহায়ক কাগজ'],
      stepsBn: ['MyGov-এ সঠিক সেবা সার্চ', 'লগইন/OTP হ্যান্ডওভার', 'ফর্ম পূরণ ও ট্র্যাকিং নম্বর সংরক্ষণ'],
      handoversBn: ['লগইন/OTP', 'ফি পেমেন্ট'],
      outputBn: 'আবেদন রসিদ ও ট্র্যাকিং কপি'
    },
    {
      id: 'bangladesh-gov',
      kind: 'site',
      category: 'land-citizen',
      titleBn: 'বাংলাদেশ জাতীয় তথ্য বাতায়ন',
      shortBn: 'তথ্য বাতায়ন',
      url: 'https://bangladesh.gov.bd',
      origin: 'https://bangladesh.gov.bd',
      domains: ['bangladesh.gov.bd', 'forms.gov.bd'],
      pattern: /(তথ্য\s*বাতায়ন|সরকারি\s*ফর্ম|bangladesh\.gov\.bd|forms\.gov\.bd)/i,
      requiredFields: [],
      optionalFields: [],
      documentsBn: [],
      stepsBn: ['প্রয়োজনীয় মন্ত্রণালয়/অফিস বা ফর্ম সার্চ', 'অফিশিয়াল লিংক ও তথ্য যাচাই'],
      handoversBn: [],
      outputBn: 'অফিশিয়াল ফর্ম PDF / লিংক'
    },
    {
      id: 'dpdc',
      kind: 'site',
      category: 'utility-post',
      titleBn: 'DPDC বিদ্যুৎ বিল ও সেবা',
      shortBn: 'DPDC বিল',
      url: 'https://dpdc.org.bd',
      origin: 'https://dpdc.org.bd',
      domains: ['dpdc.org.bd'],
      pattern: /(\bdpdc\b|ডিপিডিসি|dpdc\s*bill)/i,
      requiredFields: [],
      optionalFields: ['phone'],
      documentsBn: ['কাস্টমার/অ্যাকাউন্ট নম্বর ও মিটার নম্বর'],
      stepsBn: ['DPDC বিলের পাতায় যাওয়া', 'বকেয়া ও বিলের পরিমাণ পড়া', 'পেমেন্ট হ্যান্ডওভার ও রসিদ সংরক্ষণ'],
      handoversBn: ['লগইন/OTP', 'বিল পেমেন্ট PIN'],
      outputBn: 'বিলের পরিমাণ ও রসিদ'
    },
    {
      id: 'desco-prepaid',
      kind: 'site',
      category: 'utility-post',
      titleBn: 'DESCO প্রিপেইড মিটার পোর্টাল',
      shortBn: 'DESCO প্রিপেইড',
      url: 'https://prepaid.desco.org.bd',
      origin: 'https://prepaid.desco.org.bd',
      domains: ['prepaid.desco.org.bd', 'desco.org.bd'],
      pattern: /(\bdesco\b|ডেসকো|prepaid\.desco)/i,
      requiredFields: [],
      optionalFields: ['phone'],
      documentsBn: ['DESCO অ্যাকাউন্ট / মিটার নম্বর'],
      stepsBn: ['মিটার নম্বর দিয়ে ব্যালেন্স ও টোকেন হিস্ট্রি দেখা', 'দরকারে রিচার্জ হ্যান্ডওভার'],
      handoversBn: ['রিচার্জ পেমেন্ট PIN'],
      outputBn: 'ব্যালেন্স / টোকেন তথ্য'
    },
    {
      id: 'reb-palli',
      kind: 'site',
      category: 'utility-post',
      titleBn: 'পল্লী বিদ্যুৎ / BREB তথ্য ও সেবা',
      shortBn: 'পল্লী বিদ্যুৎ',
      url: 'https://reb.gov.bd',
      origin: 'https://reb.gov.bd',
      domains: ['reb.gov.bd'],
      pattern: /(পল্লী\s*বিদ্যুৎ|\bbreb\b|palli\s*bidyut|reb\.gov\.bd)/i,
      requiredFields: [],
      optionalFields: ['phone'],
      documentsBn: ['SMS অ্যাকাউন্ট নম্বর ও বিদ্যুৎ বিলের কপি'],
      stepsBn: ['সংশ্লিষ্ট সমিতি/বিল সেবা খোঁজা', 'পেমেন্ট ধাপে MFS/ব্যাংক হ্যান্ডওভার'],
      handoversBn: ['বিল পেমেন্ট PIN'],
      outputBn: 'সেবা তথ্য ও রসিদ নোট'
    },
    {
      id: 'dwasa',
      kind: 'site',
      category: 'utility-post',
      titleBn: 'ঢাকা ওয়াসা (DWASA) পানি বিল',
      shortBn: 'ওয়াসা বিল',
      url: 'https://www.dwasa.org.bd',
      origin: 'https://www.dwasa.org.bd',
      domains: ['dwasa.org.bd'],
      pattern: /(ওয়াসা|পানি\s*বিল|dwasa|wasa\s*bill)/i,
      requiredFields: [],
      optionalFields: ['phone'],
      documentsBn: ['অ্যাকাউন্ট নম্বর ও বিলের কপি'],
      stepsBn: ['ওয়াসা পোর্টালে বিল সেবা খোলা', 'বিল যাচাই ও পেমেন্ট হ্যান্ডওভার'],
      handoversBn: ['লগইন ও পেমেন্ট PIN'],
      outputBn: 'বিলের পরিমাণ ও রসিদ'
    },
    {
      id: 'titas-gas',
      kind: 'site',
      category: 'utility-post',
      titleBn: 'তিতাস গ্যাস বিল ও গ্রাহক সেবা',
      shortBn: 'তিতাস গ্যাস',
      url: 'https://titasgas.gov.bd',
      origin: 'https://titasgas.gov.bd',
      domains: ['titasgas.gov.bd'],
      pattern: /(তিতাস\s*গ্যাস|গ্যাস\s*বিল|titas\s*gas|titasgas)/i,
      requiredFields: [],
      optionalFields: ['phone'],
      documentsBn: ['গ্রাহক কোড ও মোবাইল নম্বর'],
      stepsBn: ['তিতাস গ্রাহক পোর্টালে প্রবেশ', 'বিল/অবস্থা দেখা ও পেমেন্ট হ্যান্ডওভার'],
      handoversBn: ['লগইন/OTP ও পেমেন্ট PIN'],
      outputBn: 'বিলের পরিমাণ ও রসিদ'
    },
    {
      id: 'bdpost-track',
      kind: 'site',
      category: 'utility-post',
      titleBn: 'বাংলাদেশ ডাক বিভাগ ও পার্সেল ট্র্যাকিং',
      shortBn: 'পোস্ট অফিস / ট্র্যাক',
      url: 'https://bpodms.gov.bd',
      origin: 'https://bpodms.gov.bd',
      domains: ['bpodms.gov.bd', 'bdpost.gov.bd'],
      pattern: /(ডাক\s*বিভাগ|পার্সেল\s*ট্র্যাক|পোস্ট\s*অফিস|bdpost|bpodms|parcel\s*track)/i,
      requiredFields: [],
      optionalFields: [],
      documentsBn: ['ট্র্যাকিং / আইটেম নম্বর'],
      stepsBn: ['পার্সেল ট্র্যাকিং পাতায় আইটেম নম্বর দেওয়া', 'সর্বশেষ অবস্থান ও তারিখ পড়ে জানানো'],
      handoversBn: [],
      outputBn: 'পার্সেলের সর্বশেষ স্ট্যাটাস'
    }
  ];

  function cleanHost(urlOrOrigin) {
    try {
      return new URL(String(urlOrOrigin || '')).hostname.toLowerCase().replace(/^www\./, '');
    } catch (e) {
      return '';
    }
  }

  function validateSkillSchema(skill) {
    if (!skill || typeof skill !== 'object') return false;
    if (typeof skill.id !== 'string' || !/^[a-z0-9._-]{2,48}$/i.test(skill.id)) return false;
    if (typeof skill.titleBn !== 'string' || !skill.titleBn.trim()) return false;
    if (skill.kind === 'site') {
      if (typeof skill.url !== 'string' || !/^https:\/\//i.test(skill.url)) return false;
    }
    return true;
  }

  function getAllSiteSkills(extraPlaybooks) {
    var seen = {};
    var out = [];
    var push = function (s) {
      if (!validateSkillSchema(s) || seen[s.id]) return;
      seen[s.id] = 1;
      out.push(Object.assign({
        kind: 'site',
        category: s.category || 'land-citizen',
        domains: Array.isArray(s.domains) && s.domains.length ? s.domains : [cleanHost(s.url)].filter(Boolean)
      }, s));
    };
    (extraPlaybooks || []).forEach(push);
    BD_EXTRA_SITE_SKILLS.forEach(push);
    return out;
  }

  function matchSkillForContext(ctx, extraPlaybooks) {
    ctx = ctx || {};
    var goal = String(ctx.goal || '').trim();
    var host = cleanHost(ctx.url || '');
    var siteSkills = getAllSiteSkills(extraPlaybooks);
    var matchedSite = null;
    if (host) {
      for (var i = 0; i < siteSkills.length; i++) {
        var doms = siteSkills[i].domains || [];
        if (doms.some(function (d) {
          var cd = String(d || '').toLowerCase().replace(/^www\./, '');
          return host === cd || (cd && host.slice(-(cd.length + 1)) === '.' + cd);
        })) {
          matchedSite = siteSkills[i];
          break;
        }
      }
    }
    if (!matchedSite && goal) {
      for (var j = 0; j < siteSkills.length; j++) {
        if (siteSkills[j].pattern && siteSkills[j].pattern.test(goal)) {
          matchedSite = siteSkills[j];
          break;
        }
      }
    }
    var patterns = [];
    if (goal) {
      for (var p = 0; p < UNIVERSAL_PATTERN_SKILLS.length && patterns.length < 2; p++) {
        if (UNIVERSAL_PATTERN_SKILLS[p].pattern.test(goal)) {
          patterns.push(UNIVERSAL_PATTERN_SKILLS[p]);
        }
      }
    }
    return { site: matchedSite, patterns: patterns };
  }

  function formatMatchedSkillsHint(matched) {
    if (!matched) return '';
    var parts = [];
    if (matched.site) {
      var st = matched.site;
      parts.push('সক্রিয় স্কিল [' + st.titleBn + ']: ' +
        ((st.stepsBn && st.stepsBn.length) ? st.stepsBn.slice(0, 3).join(' → ') : '') +
        ((st.handoversBn && st.handoversBn.length) ? ' (নিজে করবেন: ' + st.handoversBn.join(', ') + ')' : ''));
    }
    (matched.patterns || []).slice(0, 2).forEach(function (pt) {
      parts.push('প্যাটার্ন [' + pt.titleBn + ']: ' + pt.hintBn);
    });
    return parts.join('\n').slice(0, 480);
  }

  function searchSkills(query, category, extraPlaybooks) {
    var q = String(query || '').trim().toLowerCase();
    var cat = String(category || 'all').trim();
    var all = getAllSiteSkills(extraPlaybooks).concat(UNIVERSAL_PATTERN_SKILLS);
    return all.filter(function (s) {
      if (cat && cat !== 'all' && s.category !== cat) return false;
      if (!q) return true;
      var hay = [s.id, s.titleBn, s.shortBn || '', s.url || '', s.hintBn || '', (s.domains || []).join(' ')].join(' ').toLowerCase();
      return hay.indexOf(q) !== -1 || (s.pattern && s.pattern.test(q));
    });
  }

  var api = {
    CATEGORIES: CATEGORIES,
    UNIVERSAL_PATTERN_SKILLS: UNIVERSAL_PATTERN_SKILLS,
    BD_EXTRA_SITE_SKILLS: BD_EXTRA_SITE_SKILLS,
    validateSkillSchema: validateSkillSchema,
    getAllSiteSkills: getAllSiteSkills,
    matchSkillForContext: matchSkillForContext,
    formatMatchedSkillsHint: formatMatchedSkillsHint,
    searchSkills: searchSkills
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof globalThis !== 'undefined') globalThis.BrowserAgentSkillsCatalog = api;
})();
