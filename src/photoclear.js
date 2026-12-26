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
  var api = { SITES: SITES, PROMPT: PROMPT, siteById: siteById, planRun: planRun, localPlan: localPlan };
  if (typeof globalThis !== 'undefined') globalThis.BrowserAgentPhotoClear = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document === 'undefined') return;
  var $ = function (id) { return document.getElementById(id); };
  if (!$('pc-section')) return;
  var ext = (typeof browser !== 'undefined' && browser.tabs) ? browser
    : (typeof chrome !== 'undefined' ? chrome : null);
  function note(m) { var e = $('pc-status'); if (e) e.textContent = m; }
  var lastLocal = null;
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
        lastLocal = blob;
        var before = $('pc-before'), after = $('pc-after');
        before.src = URL.createObjectURL(f); before.hidden = false;
        if (blob) { after.src = URL.createObjectURL(blob); after.hidden = false; }
        note('✓ Local পরিষ্কার শেষ — আগের/পরের দেখুন, পছন্দ হলে নামান। আরও ভালো চাইলে AI site-গুলোতে পাঠান।');
      }, 'image/jpeg', 0.92);
    }).catch(function () { note('এই ছবি পড়া যায়নি (HEIC হলে JPG করে আনুন)।'); });
  });
  $('pc-download').addEventListener('click', function () {
    if (lastLocal) download(lastLocal, 'photo-clear.jpg');
    else note('আগে "Local পরিষ্কার" চাপুন।');
  });
  /* Inject file into a page file-input + prompt into chat box.
   * Runs in page; returns what it managed. Never touches
   * password/OTP/CAPTCHA/payment. */
  function injectInPage(dataUrl, fileName, prompt, expectedHost) {
    if (expectedHost && location.host !== expectedHost && !location.host.endsWith('.' + expectedHost)) return { file: false, prompt: false, captcha: false, wrongHost: true };
    var done = { file: false, prompt: false, captcha: false };
    done.captcha = !!document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], .g-recaptcha, .h-captcha');
    if (done.captcha) return done; /* human first, no upload */
    try {
      var inputs = Array.prototype.filter.call(document.querySelectorAll('input[type="file"]'), function (i) { var a=(i.getAttribute('accept')||'').toLowerCase(); return !a || a.indexOf('image')!==-1 || a.indexOf('.jpg')!==-1 || a.indexOf('.png')!==-1; });
      if (inputs.length && dataUrl) {
        var bin = atob(dataUrl.split(',')[1] || ''), arr = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        var file = new File([arr], fileName, { type: 'image/jpeg' });
        var dt = new DataTransfer(); dt.items.add(file);
        inputs[0].files = dt.files;
        inputs[0].dispatchEvent(new Event('change', { bubbles: true }));
        inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
        done.file = inputs[0].files.length > 0;
      }
    } catch (e) {}
    try {
      var box = document.querySelector('div[contenteditable="true"], textarea');
      if (box) {
        box.focus();
        if (box.tagName === 'TEXTAREA') { box.value = prompt; }
        else { document.execCommand('insertText', false, prompt); }
        box.dispatchEvent(new Event('input', { bubbles: true }));
        done.prompt = true;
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
  $('pc-file').addEventListener('change', function () { $('pc-consent').checked = false; });
  list.addEventListener('change', function () { $('pc-consent').checked = false; });
  $('pc-run').addEventListener('click', function () {
    if (pcRunning) { note('আগের পাঠানো চলছে — শেষ হোক।'); return; }
    var f = $('pc-file').files[0];
    var plan = planRun(chosenIds(), $('pc-consent').checked, !!f);
    if (!plan.ok) { note(plan.error); return; }
    if (f.size > 8 * 1024 * 1024) { note('ছবি ৮MB-এর বেশি — আগে ছোট করে নিন।'); return; }
    if (!ext || !ext.tabs) { note('এই ব্রাউজারে tab খোলা যাচ্ছে না।'); return; }
    if (!window.confirm('কাস্টমারের ছবি এই site-গুলোতে যাবে:\n' + plan.sites.map(function (s) { return '• ' + s.name; }).join('\n') + '\n\nপ্রতিটা আলাদা tab-এ একসঙ্গে চলবে। Login/CAPTCHA এলে নিজে করবেন।\nঠিক থাকলে OK চাপুন।')) {
      note('বাতিল করা হয়েছে।'); return;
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
      var results = [];
      var chain = Promise.all(plan.sites.map(function (s) {
          return Promise.resolve(ext.tabs.create({ url: s.url, active: false })).then(function (tab) {
            results.push(s.name + ': tab খুলেছে');
            /* wait for load, then try upload+prompt */
            return new Promise(function (res) { setTimeout(res, 6000); }).then(function () {
              if (!ext.scripting) return;
              return Promise.resolve(ext.scripting.executeScript({
                target: { tabId: tab.id }, func: injectInPage, args: [dataUrl, 'photo.jpg', plan.prompt, new URL(s.url).host]
              })).then(function (r) {
                var d = r && r[0] && r[0].result;
                if (d) results.push(s.name + ': ' + (d.file ? 'ছবি বসেছে' : 'ছবি নিজে upload করুন') +
                  (d.prompt ? ', prompt বসেছে — Send চাপুন' : '') + (d.captcha ? ' ⚠ CAPTCHA নিজে করুন' : ''));
              }).catch(function () { results.push(s.name + ': নিজে upload করে Send চাপুন'); });
            });
          }).catch(function () { results.push(s.name + ': tab খোলেনি'); });
      }));
      return chain.then(function () { pcRunning = false;
        note('✓ ' + results.join(' · ') + ' — যেটা আগে শেষ হবে সেটার ছবি download করে নিন, আগের ছবির সঙ্গে মিলিয়ে দেখুন (নাম/নম্বর বদলে গেলে নেবেন না)।');
        $('pc-consent').checked = false;
      });
    }).catch(function () { pcRunning = false; note('ছবি পড়া যায়নি।'); });
  });
})();
