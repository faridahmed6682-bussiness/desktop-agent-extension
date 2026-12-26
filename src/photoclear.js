/* AI photo clear: local enhance first; external AI sites in parallel
 * tabs only with per-run customer consent. Login/CAPTCHA/payment:
 * human does it, never bypassed. Customer photo is never sent
 * anywhere without the consent checkbox + site list shown. */
(function () {
  'use strict';
  var SITES = [
    { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/app', kind: 'chat', note: 'Google login; ছবি training-এ যেতে পারে — মুখ বদলাতে পারে' },
    { id: 'grok', name: 'Grok', url: 'https://grok.com/', kind: 'chat', note: 'login লাগে, free image নাও থাকতে পারে' },
    { id: 'openpixels', name: 'OpenPixels (browser-এই)', url: 'https://openpixels.app/image-upscaler', kind: 'tool', note: 'ছবি browser-এ থাকে বলে জানায়' },
    { id: 'pixelcut', name: 'Pixelcut', url: 'https://www.pixelcut.ai/ai-image-enhancer', kind: 'tool', note: 'free সীমা থাকতে পারে' },
    { id: 'bigjpg', name: 'Bigjpg', url: 'https://bigjpg.com/', kind: 'tool', note: 'মাসে ~২০টা free' },
    { id: 'waifu2x', name: 'waifu2x', url: 'https://waifu2x.net/', kind: 'tool', note: 'CAPTCHA নিজে করতে হবে' }
  ];
  var PROMPT = 'Enhance and clear this photo: sharpen, remove noise and stains, fix light and contrast, keep the person, face, text and document exactly the same. Do not change any number, name or letter. Return the cleaned image only.';
  function siteById(id) { return SITES.filter(function (s) { return s.id === id; })[0] || null; }
  function planRun(ids, consent, hasFile) {
    var chosen = (ids || []).map(siteById).filter(Boolean);
    if (!hasFile) return { ok: false, error: 'আগে ছবি বেছে নিন।', sites: [] };
    if (!chosen.length) return { ok: false, error: 'কমপক্ষে একটা site বেছে নিন।', sites: [] };
    if (!consent) return { ok: false, error: 'কাস্টমারের ছবি বাইরের site-এ যাবে — অনুমতি নিয়ে টিক দিন। NID/passport ছবিতে আগে local পরিষ্কার ব্যবহার করুন।', sites: [] };
    return { ok: true, sites: chosen, prompt: PROMPT };
  }
  /* Local enhance settings: contrast/brightness/saturation + sharpen pass. */
  function localPlan(w, h) {
    if (!(w > 0 && h > 0)) return null;
    var scale = Math.min(1, 2400 / Math.max(w, h));
    return { outW: Math.max(1, Math.round(w * scale)), outH: Math.max(1, Math.round(h * scale)),
      filter: 'contrast(1.12) brightness(1.04) saturate(1.05)' };
  }
  /* Upload/prompt target scoring: never drop the customer photo into
   * an avatar/banner/logo input, nor the prompt into a search box.
   * Avatar/profile/banner/logo inputs are hard-rejected even when
   * labelled "Upload photo"; a best score below 0 (incl. an
   * avatar-only page) means "no safe target" — human uploads. */
  function scoreUploadTarget(d) {
    d = d || {};
    if (d.disabled) return -100;
    var accept = String(d.accept || '').toLowerCase();
    var text = [d.label, d.name, d.id, d.className, d.title].join(' ').toLowerCase();
    var score = 0;
    if (!accept) score += 5;
    else if (/image|\.jpe?g|\.png|\.webp/.test(accept)) score += 30;
    else return -100;
    /* Avatar/profile/banner/logo inputs are hard-rejected, never
     * merely down-scored: "Upload avatar photo" (+upload/+photo)
     * used to outscore the penalty and receive the customer photo.
     * Avatar-only page => no target, human uploads. */
    if (/avatar|profile|banner|cover|logo|background|favicon/.test(text)) return -100;
    if (/upload|attach|photo|image|picture|ছবি/.test(text)) score += 40;
    if (d.multiple) score -= 5;
    if (d.visible) score += 10;
    return score;
  }
  function scorePromptBox(d) {
    d = d || {};
    if (d.disabled || d.readOnly) return -100;
    var text = [d.placeholder, d.label, d.name, d.id, d.className].join(' ').toLowerCase();
    var score = 0;
    if (/\b(message|ask|prompt|chat|describe|write)\b|type here/.test(text)) score += 40;
    if (/search|find|filter|query/.test(text)) score -= 60;
    if (d.contentEditable) score += 10;
    if (d.role === 'textbox') score += 10;
    if (d.visible) score += 10;
    return score;
  }
  function pickTarget(list, scorer) {
    var best = -1, bestScore = -1;
    (list || []).forEach(function (d, i) {
      var s = scorer(d);
      if (s > bestScore) { bestScore = s; best = i; }
    });
    return bestScore < 0 ? -1 : best;
  }
  function pickUploadTarget(list) { return pickTarget(list, scoreUploadTarget); }
  function pickPromptBox(list) { return pickTarget(list, scorePromptBox); }
  /* Retry waits instead of one fixed sleep: slow sites get more
   * chances, finished/captcha/wrong-host stops immediately. */
  var RETRY_DELAYS_MS = [1500, 2500, 4000, 6000, 9000];
  function shouldRetry(result, attempt) {
    if (!result) return attempt < RETRY_DELAYS_MS.length;
    if (result.captcha || result.wrongHost) return false;
    if (result.file && result.prompt) return false;
    return attempt < RETRY_DELAYS_MS.length;
  }
  function fileSignature(file) {
    if (!file) return '';
    return [file.name || '', file.size || 0, file.lastModified || 0].join('|');
  }
  /* Identity of the exact bytes being sent (cyrb53 over the data URL).
   * The in-page idempotency marker used to be the constant file name
   * "photo.jpg", so a second customer's photo injected into a document
   * that already held the first customer's (same tab / SPA route)
   * was skipped as "already uploaded" and the first photo went again.
   * Keying the marker to content identity makes a different photo
   * re-upload, while retries of the same photo still skip. */
  function contentIdentity(dataUrl) {
    var s = String(dataUrl || '');
    var h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (var i = 0; i < s.length; i++) {
      var ch = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 'pc' + (h2 >>> 0).toString(16) + (h1 >>> 0).toString(16) + '-' + s.length;
  }
  /* allowed_domains (mirror of logic.js domainAllowed): empty list =
   * unrestricted; "example.com" exact host only; "*.example.com"
   * subdomains, not apex; an invalid-only list fails closed. */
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
  function filterAllowedSites(sites, allowedDomains) {
    var allowed = [], blocked = [];
    (sites || []).forEach(function (s) {
      (domainAllowed(s.url, allowedDomains) ? allowed : blocked).push(s);
    });
    return { allowed: allowed, blocked: blocked };
  }
  var api = { SITES: SITES, PROMPT: PROMPT, siteById: siteById, planRun: planRun, localPlan: localPlan,
    scoreUploadTarget: scoreUploadTarget, scorePromptBox: scorePromptBox,
    pickUploadTarget: pickUploadTarget, pickPromptBox: pickPromptBox,
    RETRY_DELAYS_MS: RETRY_DELAYS_MS, shouldRetry: shouldRetry, fileSignature: fileSignature,
    contentIdentity: contentIdentity, domainAllowed: domainAllowed,
    normalizeAllowedDomains: normalizeAllowedDomains, filterAllowedSites: filterAllowedSites };
  if (typeof globalThis !== 'undefined') globalThis.BrowserAgentPhotoClear = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document === 'undefined') return;
  var $ = function (id) { return document.getElementById(id); };
  if (!$('pc-section')) return;
  var ext = (typeof browser !== 'undefined' && browser.tabs) ? browser
    : (typeof chrome !== 'undefined' ? chrome : null);
  function note(m) { var e = $('pc-status'); if (e) e.textContent = m; }
  var lastLocal = null, lastLocalSig = '';
  function download(blob, name) {
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  }
  /* Render site checkboxes */
  var list = $('pc-sites');
  SITES.forEach(function (s, i) {
    var lab = document.createElement('label'); lab.className = 'toggle-row';
    var cb = document.createElement('input'); cb.type = 'checkbox'; cb.value = s.id; cb.className = 'pc-site';
    /* no external site pre-checked */
    var sp = document.createElement('span'); sp.textContent = s.name + ' — ' + s.note;
    lab.appendChild(cb); lab.appendChild(sp); list.appendChild(lab);
  });
  function chosenIds() {
    return Array.prototype.map.call(document.querySelectorAll('.pc-site:checked'), function (c) { return c.value; });
  }
  /* Local clear: canvas filter + unsharp-mask convolution. */
  $('pc-local').addEventListener('click', function () {
    if (pcLocked || globalThis.__baShopProfilesLocked) {
      note('🔒 Lock করা — আগে PIN দিয়ে unlock করুন।'); return;
    }
    var f = $('pc-file').files[0];
    if (!f) { note('আগে ছবি বেছে নিন।'); return; }
    note('Local-এ পরিষ্কার হচ্ছে… ছবি কোথাও যাচ্ছে না।');
    createImageBitmap(f).then(function (bmp) {
      var plan = localPlan(bmp.width, bmp.height);
      var c = document.createElement('canvas'); c.width = plan.outW; c.height = plan.outH;
      var ctx = c.getContext('2d');
      try { ctx.filter = plan.filter; } catch (e) {}
      ctx.drawImage(bmp, 0, 0, plan.outW, plan.outH);
      try { ctx.filter = 'none'; } catch (e) {}
      if (bmp.close) bmp.close();
      /* sharpen */
      try {
        var img = ctx.getImageData(0, 0, c.width, c.height), src = img.data;
        var out = new Uint8ClampedArray(src), w = c.width, h = c.height;
        for (var y = 1; y < h - 1; y++) for (var x = 1; x < w - 1; x++) {
          var i = (y * w + x) * 4;
          for (var ch = 0; ch < 3; ch++) {
            var v = src[i + ch] * 5 - src[i - 4 + ch] - src[i + 4 + ch] - src[i - w * 4 + ch] - src[i + w * 4 + ch];
            out[i + ch] = Math.max(0, Math.min(255, src[i + ch] + (v - src[i + ch]) * 0.35));
          }
        }
        img.data.set(out); ctx.putImageData(img, 0, 0);
      } catch (e) {}
      c.toBlob(function (blob) {
        if (fileSignature($('pc-file').files[0]) !== fileSignature(f)) return; /* stale */
        lastLocal = blob; lastLocalSig = fileSignature(f);
        var before = $('pc-before'), after = $('pc-after');
        before.src = URL.createObjectURL(f); before.hidden = pcLocked;
        if (pcLocked) before.dataset.baLockHidden = '1';
        if (blob) {
          after.src = URL.createObjectURL(blob); after.hidden = pcLocked;
          if (pcLocked) after.dataset.baLockHidden = '1';
        }
        note((pcLocked || globalThis.__baShopProfilesLocked)
          ? '🔒 Lock হয়ে গেছে — ছবি লুকানো আছে, unlock করলে দেখা/নামানো যাবে।'
          : '✓ Local পরিষ্কার শেষ — আগের/পরের দেখুন, পছন্দ হলে নামান। আরও ভালো চাইলে AI site-গুলোতে পাঠান।');
      }, 'image/jpeg', 0.92);
    }).catch(function () { note('এই ছবি পড়া যায়নি (HEIC হলে JPG করে আনুন)।'); });
  });
  $('pc-download').addEventListener('click', function () {
    if (pcLocked) { note('🔒 Lock করা — আগে PIN দিয়ে unlock করুন।'); return; }
    if (lastLocal && lastLocalSig && lastLocalSig === fileSignature($('pc-file').files[0])) {
      download(lastLocal, 'photo-clear.jpg');
    } else {
      lastLocal = null; lastLocalSig = '';
      note('ছবি বদলে গেছে বা এখনো পরিষ্কার হয়নি — আগে "Local পরিষ্কার" চাপুন।');
    }
  });
  /* Inject file into a page file-input + prompt into chat box.
   * Runs in page; returns what it managed. Never touches
   * password/OTP/CAPTCHA/payment. */
  function injectInPage(dataUrl, fileName, prompt, expectedHost, identity) {
    if (expectedHost && location.host !== expectedHost && !location.host.endsWith('.' + expectedHost)) return { file: false, prompt: false, captcha: false, wrongHost: true };
    var done = { file: false, prompt: false, captcha: false, previousPhoto: false };
    /* Identity marker: the exact photo content, never the file name.
     * A different identity already in this document means another
     * customer's photo was here — re-upload this one and flag it so
     * the operator removes/verifies the old attachment before Send. */
    var marker = identity || fileName;
    var existing = document.documentElement.dataset.baPcUploaded || '';
    if (existing && existing !== marker) done.previousPhoto = true;
    done.captcha = !!document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], .g-recaptcha, .h-captcha');
    if (done.captcha) return done; /* human first, no upload */
    /* Same scoring as scoreUploadTarget/scorePromptBox above. */
    function visible(el) {
      var r = el.getBoundingClientRect();
      if (!r.width && !r.height) return false;
      var cs = getComputedStyle(el);
      return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) !== 0;
    }
    function labelOf(el) {
      var parts = [el.getAttribute('aria-label') || ''];
      if (el.id) {
        var l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (l) parts.push(l.textContent);
      }
      var wrap = el.closest && el.closest('label');
      if (wrap) parts.push(wrap.textContent);
      return parts.join(' ');
    }
    function uploadScore(el) {
      if (el.disabled) return -100;
      var accept = (el.getAttribute('accept') || '').toLowerCase();
      var text = [labelOf(el), el.name, el.id, el.className, el.title].join(' ').toLowerCase();
      var score = 0;
      if (!accept) score += 5;
      else if (/image|\.jpe?g|\.png|\.webp/.test(accept)) score += 30;
      else return -100;
      if (/avatar|profile|banner|cover|logo|background|favicon/.test(text)) return -100;
      if (/upload|attach|photo|image|picture|ছবি/.test(text)) score += 40;
      if (el.multiple) score -= 5;
      if (visible(el)) score += 10;
      return score;
    }
    function promptScore(el) {
      if (el.disabled || el.readOnly) return -100;
      var text = [el.placeholder, labelOf(el), el.name, el.id, el.className].join(' ').toLowerCase();
      var score = 0;
      if (/\b(message|ask|prompt|chat|describe|write)\b|type here/.test(text)) score += 40;
      if (/search|find|filter|query/.test(text)) score -= 60;
      if (el.isContentEditable) score += 10;
      if (el.getAttribute('role') === 'textbox') score += 10;
      if (visible(el)) score += 10;
      return score;
    }
    function pick(els, scorer) {
      var best = null, bestScore = -1;
      els.forEach(function (el) {
        var s = scorer(el);
        if (s > bestScore) { bestScore = s; best = el; }
      });
      return bestScore < 0 ? null : best;
    }
    try {
      var inputs = Array.prototype.slice.call(document.querySelectorAll('input[type="file"]'));
      var target = pick(inputs, uploadScore);
      /* A file ALREADY sitting in the input before we touch it is
       * not our upload: it may be the previous customer's photo
       * (manual attach, or an earlier run whose marker was lost).
       * It must never count as success — the old fallback
       * (files.length > 0 after a failed placement) reported
       * exactly that leftover as this customer's photo. */
      var preExisting = target && target.files && target.files[0];
      if (preExisting && preExisting.name !== fileName) {
        done.previousPhoto = true;
      }
      /* Idempotent across retries of the SAME photo (same identity):
       * a site that clears its file input after upload must not
       * receive it twice. A different identity (second customer in
       * the same tab/document) always re-uploads. But if the input
       * now holds a DIFFERENT file, the marker is stale — re-upload. */
      if (existing === marker && !preExisting) {
        done.file = true;
      } else if (existing === marker && preExisting &&
          preExisting.name === fileName) {
        done.file = true;
      } else if (dataUrl && target) {
        var bin = atob(dataUrl.split(',')[1] || ''), arr = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        var file = new File([arr], fileName, { type: 'image/jpeg' });
        var dt = new DataTransfer(); dt.items.add(file);
        target.files = dt.files;
        /* Verify identity in the input before dispatching: the file
         * now sitting there must be this customer's (name carries
         * the identity, size must match the bytes we built). Mark
         * before dispatch so a handler that clears the input
         * synchronously cannot cause a duplicate on retry. Only
         * this exact match counts — no length fallback. */
        var placed = target.files && target.files[0];
        if (placed && placed.name === fileName && placed.size === arr.length) {
          document.documentElement.dataset.baPcUploaded = marker;
          done.file = true;
        }
        if (done.file) {
          target.dispatchEvent(new Event('change', { bubbles: true }));
          target.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
    } catch (e) {}
    try {
      var boxes = Array.prototype.slice.call(
        document.querySelectorAll('div[contenteditable="true"], [role="textbox"], textarea'));
      var box = pick(boxes, promptScore);
      if (box) {
        var current = box.tagName === 'TEXTAREA' ? box.value : (box.innerText || box.textContent || '');
        if (current.indexOf(prompt.slice(0, 40)) !== -1) {
          done.prompt = true; /* retry: do not insert twice */
        } else {
          box.focus();
          if (box.tagName === 'TEXTAREA') { box.value = prompt; }
          else { document.execCommand('insertText', false, prompt); }
          box.dispatchEvent(new Event('input', { bubbles: true }));
          done.prompt = true;
        }
      }
    } catch (e) {}
    return done;
  }
  function fileToDataUrl(f) {
    return new Promise(function (res, rej) {
      var r = new FileReader(); r.onload = function () { res(r.result); }; r.onerror = rej; r.readAsDataURL(f);
    });
  }
  var pcRunning = false;
  /* PIN lock (shop.js) hides customer photos here too: previews are
   * hidden while locked and restored on unlock only if they were
   * showing; a local run finishing while locked stays hidden. */
  var pcLocked = !!globalThis.__baShopProfilesLocked;
  function applyPcLock() {
    ['pc-before', 'pc-after'].forEach(function (id) {
      var img = $(id); if (!img) return;
      if (pcLocked) {
        if (!img.hidden && img.getAttribute('src')) img.dataset.baLockHidden = '1';
        img.hidden = true;
      } else if (img.dataset.baLockHidden) {
        delete img.dataset.baLockHidden;
        if (img.getAttribute('src')) img.hidden = false;
      }
    });
    ['pc-run', 'pc-download', 'pc-local', 'pc-file', 'pc-consent',
     'pc-slider'].forEach(function (id) {
      var el = $(id); if (el) el.disabled = pcLocked;
    });
    document.querySelectorAll('.pc-site').forEach(function (el) {
      el.disabled = pcLocked;
    });
  }
  applyPcLock(); /* initial state: locked panel starts locked here too */
  document.addEventListener('ba-shop-lock-change', function (e) {
    pcLocked = !!(e && e.detail && e.detail.locked);
    applyPcLock();
  });
  /* Fail closed: a storage error / corrupt value rejects instead
   * of resolving [] — [] means "unrestricted", so a hiccup used
   * to silently drop the operator's allowed_domains list and
   * send the customer photo anywhere. */
  function allowedDomains() {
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
  $('pc-file').addEventListener('change', function () {
    $('pc-consent').checked = false;
    lastLocal = null; lastLocalSig = ''; /* stale download guard */
    ['pc-before', 'pc-after'].forEach(function (id) {
      var img = $(id);
      if (img) {
        img.hidden = true; img.removeAttribute('src');
        if (img.dataset) delete img.dataset.baLockHidden;
      }
    });
  });
  list.addEventListener('change', function () { $('pc-consent').checked = false; });
  $('pc-run').addEventListener('click', function () {
    if (pcLocked || globalThis.__baShopProfilesLocked) {
      note('🔒 কাস্টমার তথ্য lock করা — আগে PIN দিয়ে unlock করুন, ছবি পাঠানো হয়নি।'); return;
    }
    if (pcRunning) { note('আগের পাঠানো চলছে — শেষ হোক।'); return; }
    var f = $('pc-file').files[0];
    var runSig = fileSignature(f);
    var plan = planRun(chosenIds(), $('pc-consent').checked, !!f);
    if (!plan.ok) { note(plan.error); return; }
    if (f.size > 8 * 1024 * 1024) { note('ছবি ৮MB-এর বেশি — আগে ছোট করে নিন।'); return; }
    if (!ext || !ext.tabs) { note('এই ব্রাউজারে tab খোলা যাচ্ছে না।'); return; }
    /* allowed_domains applies here too: a site outside the operator's
     * list never opens and never receives the customer photo. */
    allowedDomains().then(function (allowed) {
      if (pcLocked || globalThis.__baShopProfilesLocked) {
        note('🔒 Lock হয়ে গেছে — ছবি পাঠানো হয়নি, unlock করে আবার চাপুন।');
        return;
      }
      var split = filterAllowedSites(plan.sites, allowed);
      if (split.blocked.length) {
        note('⛔ allowed_domains-এর বাইরে বলে পাঠানো হয়নি: ' +
          split.blocked.map(function (s) { return s.name; }).join(', ') +
          (split.allowed.length ? ' — বাকিগুলোতে পাঠানো হচ্ছে।'
            : ' — allowed_domains-এ site যোগ করুন বা তালিকা খালি করুন।'));
      }
      if (!split.allowed.length) return;
      plan.sites = split.allowed;
      if (!window.confirm('কাস্টমারের ছবি এই site-গুলোতে যাবে:\n' + plan.sites.map(function (s) { return '• ' + s.name; }).join('\n') + '\n\nপ্রতিটা আলাদা tab-এ একসঙ্গে চলবে। Login/CAPTCHA এলে নিজে করবেন।\nঠিক থাকলে OK চাপুন।')) {
        note('বাতিল করা হয়েছে।'); return;
      }
      if (pcLocked || globalThis.__baShopProfilesLocked) {
        note('🔒 Lock হয়ে গেছে — ছবি পাঠানো হয়নি, unlock করে আবার চাপুন।');
        return;
      }
      pcRunning = true; $('pc-consent').checked = false;
      note(plan.sites.length + 'টি tab খুলছে… (EXIF/GPS মুছে পাঠানো হচ্ছে)');
      createImageBitmap(f).then(function (bmp) {
        var plan2 = localPlan(bmp.width, bmp.height);
        var c = document.createElement('canvas'); c.width = plan2.outW; c.height = plan2.outH;
        c.getContext('2d').drawImage(bmp, 0, 0, plan2.outW, plan2.outH);
        if (bmp.close) bmp.close();
        return c.toDataURL('image/jpeg', 0.92);
      }).then(function (dataUrl) {
        if (pcLocked || globalThis.__baShopProfilesLocked) {
          pcRunning = false;
          note('🔒 Lock হয়ে গেছে — কোনো tab খোলা হয়নি, ছবি পাঠানো হয়নি। unlock করে আবার চাপুন।');
          return;
        }
        /* Identity of the exact bytes sent; the file name carries a
         * short form so the operator can verify the attachment in
         * the tab is this customer's, not the previous one's. */
        var identity = contentIdentity(dataUrl);
        var sentName = 'photo-' + identity.slice(2, 10) + '.jpg';
        var results = [];
        var chain = Promise.all(plan.sites.map(function (s) {
            if (pcLocked || globalThis.__baShopProfilesLocked) {
              results.push(s.name + ': lock থাকায় tab খোলা হয়নি');
              return Promise.resolve();
            }
            return Promise.resolve(ext.tabs.create({ url: s.url, active: false })).then(function (tab) {
              results.push(s.name + ': tab খুলেছে');
              if (!ext.scripting) { results.push(s.name + ': নিজে upload করে Send চাপুন'); return; }
              /* Retry with growing waits until upload+prompt land;
               * injectInPage is identity-idempotent, captcha/wrong-host stops. */
              var attempt = 0;
              function tryInject() {
                var wait = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
                return new Promise(function (res) { setTimeout(res, wait); }).then(function () {
                  if (pcLocked || globalThis.__baShopProfilesLocked) {
                    /* Locked mid-run: never inject into the tab now. */
                    return [{ result: { file: false, prompt: false,
                      captcha: false, previousPhoto: false, locked: true } }];
                  }
                  return Promise.resolve(ext.scripting.executeScript({
                    target: { tabId: tab.id }, func: injectInPage,
                    args: [dataUrl, sentName, plan.prompt, new URL(s.url).host, identity]
                  }));
                }).then(function (r) {
                  var d = r && r[0] && r[0].result;
                  attempt++;
                  if (d && d.locked) {
                    results.push(s.name + ': lock হয়ে যাওয়ায় ছবি বসানো হয়নি');
                    return;
                  }
                  if (shouldRetry(d, attempt)) return tryInject();
                  if (d) results.push(s.name + ': ' + (d.file ? 'ছবি বসেছে (' + sentName + ')' : 'ছবি নিজে upload করুন') +
                    (d.prompt ? ', prompt বসেছে — Send চাপুন' : '') + (d.captcha ? ' ⚠ CAPTCHA নিজে করুন' : '') +
                    (d.previousPhoto ? ' ⚠ এই tab-এ আগের কাস্টমারের ছবি ছিল — নতুন ছবি আবার বসানো হয়েছে, Send-এর আগে পুরনো attachment সরিয়ে এই ছবিটাই আছে কিনা মিলিয়ে নিন' : ''));
                  else results.push(s.name + ': নিজে upload করে Send চাপুন');
                }).catch(function () {
                  attempt++;
                  if (shouldRetry(null, attempt)) return tryInject();
                  results.push(s.name + ': নিজে upload করে Send চাপুন');
                });
              }
              return tryInject();
            }).catch(function () { results.push(s.name + ': tab খোলেনি'); });
        }));
        return chain.then(function () { pcRunning = false;
          if (pcLocked || globalThis.__baShopProfilesLocked) {
            note('🔒 Lock হয়ে গেছে — ' + results.join(' · ') +
              '। unlock করে আবার অনুমতি নিয়ে পাঠান।');
            $('pc-consent').checked = false;
            return;
          }
          var stale = fileSignature($('pc-file').files[0]) !== runSig;
          note((stale ? '⚠ পাঠানোর মাঝে ছবি বদলে গেছে — খোলা tab-গুলোতে আগের কাস্টমারের ছবি (' + sentName + ') গেছে, নতুন ছবির জন্য আবার অনুমতি নিয়ে পাঠান। ' : '✓ ') +
            results.join(' · ') + ' — যেটা আগে শেষ হবে সেটার ছবি download করে নিন, আগের ছবির সঙ্গে মিলিয়ে দেখুন (নাম/নম্বর বদলে গেলে নেবেন না)।');
          $('pc-consent').checked = false;
        });
      }).catch(function () { pcRunning = false; note('ছবি পড়া যায়নি।'); });
    }).catch(function () {
      pcRunning = false;
      note('⛔ allowed_domains তালিকা পড়া যায়নি — নিরাপত্তার জন্য ছবি পাঠানো হয়নি। আবার চেষ্টা করুন।');
    });
  });
})();
