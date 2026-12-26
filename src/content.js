'use strict';
/* Browser Agent content script: DOM snapshot + action execution.
 * No model calls and no keys ever reach this script. */
(function () {
  var api = globalThis.browser ?? globalThis.chrome;
  var Logic = globalThis.BrowserAgentLogic;
  if (!api || !Logic || globalThis.__browserAgentContent) return;
  globalThis.__browserAgentContent = true;

  var SELECTOR = [
    'a[href]', 'button', 'input', 'select', 'textarea', 'summary', 'label[for]',
    '[role="button"]', '[role="link"]', '[role="textbox"]', '[role="searchbox"]',
    '[role="checkbox"]', '[role="radio"]', '[role="switch"]', '[role="tab"]',
    '[role="menuitem"]', '[role="option"]', '[role="combobox"]',
    '[contenteditable="true"]', '[contenteditable=""]',
    '[contenteditable="plaintext-only"]', '[contenteditable]', '[tabindex]'
  ].join(',');

  var state = { snapshotId: 0, refs: new Map(), stoppedRunId: null,
    activeRunId: null, openRoots: [],
    /* Stable refs: same DOM node keeps its [ref=eN] across
     * snapshots on the same URL, so a delta snapshot can name
     * only changed elements. Reset on navigation. */
    refByNode: new WeakMap(), nextRef: 1, refUrl: '',
    mutationObserver: null, mutationSummary: null };

  /* Shop customer-page taint (hashed origin+path -> timestamp, no
   * customer values): set when a snapshot sees shop-filled fields,
   * so after a reload (DOM marker gone, values restored prefilled)
   * the page is still blocked from model summary/screenshot.
   * The stored map loads asynchronously: a snapshot taken before
   * it lands must WAIT for it (bounded), and if the load fails or
   * times out the snapshot fails closed (treated as a customer
   * page) instead of leaking excerpt/values/screenshot on a
   * tainted page whose fields happened to clear. Entries written
   * before the load lands are merged with the stored map, never
   * overwritten by it, and the storage write is deferred until
   * after the merge so other pages' taints are not clobbered. */
  var shopTaint = {};
  var shopTaintReady = null; /* Promise<boolean loaded> */
  function loadShopTaint() {
    if (shopTaintReady) return shopTaintReady;
    if (!api.storage || !api.storage.local) {
      /* No storage at all: taint cannot persist, field detection
       * still applies — not an unknown-taint race. */
      shopTaintReady = Promise.resolve(true);
      return shopTaintReady;
    }
    shopTaintReady = new Promise(function (resolve) {
      var settled = false;
      var done = function (stored, ok) {
        if (settled) return;
        settled = true;
        if (ok) {
          var merged = Logic.pruneShopTaint(stored, Date.now());
          Object.keys(shopTaint).forEach(function (k) {
            if (!merged[k] || shopTaint[k] > merged[k]) {
              merged[k] = shopTaint[k];
            }
          });
          shopTaint = Logic.pruneShopTaint(merged, Date.now());
        } else {
          /* Retry on the next snapshot instead of caching failure. */
          shopTaintReady = null;
        }
        resolve(ok);
      };
      try {
        var taintP = api.storage.local.get(['baShopTaint']);
        if (taintP && taintP.then) {
          taintP.then(function (v) { done(v && v.baShopTaint, true); })
            .catch(function () { done(null, false); });
        } else {
          /* Callback-style storage (no promise returned). */
          api.storage.local.get(['baShopTaint'], function (v) {
            var err = api.runtime && api.runtime.lastError;
            done(v && v.baShopTaint, !err);
          });
        }
      } catch (e) { done(null, false); }
    });
    return shopTaintReady;
  }
  loadShopTaint();
  /* Resolves true only when the stored taint is known; false on
   * load failure/timeout so the caller can fail closed. */
  function awaitShopTaint(timeoutMs) {
    return Promise.race([
      loadShopTaint(),
      new Promise(function (resolve) {
        setTimeout(function () { resolve(false); }, timeoutMs);
      })
    ]);
  }
  function persistShopTaint() {
    if (!api.storage || !api.storage.local) return;
    /* Write only the post-merge map; if the load is still in
     * flight, queue the write behind it (latest map wins). */
    loadShopTaint().then(function (ok) {
      if (!ok) return;
      try {
        var setP = api.storage.local.set({ baShopTaint: shopTaint });
        if (setP && setP.catch) setP.catch(function () {});
      } catch (e) {}
    });
  }
  function rememberShopTaint() {
    var key = Logic.shopTaintKey(location.href);
    if (!key) return;
    shopTaint = Logic.pruneShopTaint(shopTaint, Date.now());
    if (shopTaint[key] && Date.now() - shopTaint[key] < 60000) return;
    shopTaint[key] = Date.now();
    persistShopTaint();
  }

  /* Password-ness memory: once an element is seen as
   * type=password (or password autocomplete), it stays
   * password-like even after a show-password toggle flips it
   * to type=text and strips its signals. WeakSet: no leak. */
  var passwordLikeEls = new WeakSet();
  function rememberPasswordLike(el) {
    try {
      var ac = el.getAttribute ? (el.getAttribute('autocomplete') || '') : '';
      if ((el.type || '').toLowerCase() === 'password' ||
          /(current-password|new-password|one-time-code)/.test(ac)) {
        passwordLikeEls.add(el);
      }
      return passwordLikeEls.has(el);
    } catch (e) { return false; }
  }

  /* Stop flag consulted inside execute: a stop message for the active
   * run (or a passed deadline) means click/type must NOT happen, even
   * if the glide/press animation already finished. */
  function stopRequested(runId, deadline) {
    if (deadline && Date.now() >= deadline) return true;
    if (runId != null && state.stoppedRunId === runId) return true;
    if (runId == null && state.stoppedRunId != null &&
        state.stoppedRunId === state.activeRunId) return true;
    return false;
  }

  /* ---------- visible cursor overlay ----------
   * Closed shadow root on a pointer-events:none host appended to
   * <html> (never <body>): page CSS cannot restyle it, snapshots and
   * body innerText never see it, elementFromPoint passes through it,
   * and shadow-internal mutations do not trip the settle observer.
   * Animation is transform-only rAF, one loop at a time (Galaxy A07). */
  var cursor = {
    host: null, root: null, el: null, label: null, ring: null, ripple: null,
    pos: null, state: 'hidden', animToken: 0, hideTimer: null,
    watchdog: null, guard: null
  };
  var CURSOR_WATCHDOG_MS = 8000;

  /* Floating mini panel (bubble + live step + stop/mic/expand).
   * Same closed-shadow, pointer-events:none host pattern as the
   * cursor; only its own controls take pointer events. */
  var som = { host: null, root: null };

  function hideSomMarks() {
    if (som.host) {
      try { som.host.remove(); } catch (e) {}
    }
    som.host = null;
    som.root = null;
  }

  function showSomMarks(maxMarks) {
    hideSomMarks();
    var limit = Math.max(1, Math.min(60, Number(maxMarks) || 40));
    var refs = state && state.refs;
    var entries = [];
    if (refs && typeof refs.forEach === 'function') {
      refs.forEach(function (entry, refId) {
        if (entries.length < limit && entry && entry.el) {
          entries.push([refId, entry.el]);
        }
      });
    }
    if (!entries.length || !document.documentElement) return 0;
    var host = document.createElement('div');
    host.id = 'browser-agent-som-host';
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
    /* Closed shadow root keeps badges isolated from page styles & scripts. */
    var shadowCfg = { mode: 'closed' };
    var root = host.attachShadow(shadowCfg);
    var style = document.createElement('style');
    style.textContent =
      '.som-box{position:fixed;border:1.5px solid #f59e0b;border-radius:4px;pointer-events:none;box-sizing:border-box;}' +
      '.som-tag{position:absolute;top:-11px;left:-1px;background:#111827;color:#fbbf24;font:700 10px/1 system-ui,sans-serif;padding:2px 4px;border-radius:3px;border:1px solid #f59e0b;white-space:nowrap;}';
    root.appendChild(style);
    var placed = 0;
    var vw = window.innerWidth || 0;
    var vh = window.innerHeight || 0;
    for (var i = 0; i < entries.length; i++) {
      var refId = entries[i][0];
      var el = entries[i][1];
      if (!el || !el.isConnected || typeof el.getBoundingClientRect !== 'function') continue;
      var r = viewportRect(el);
      if (r.width < 6 || r.height < 6) continue;
      if (r.bottom < 0 || r.right < 0 || (vw && r.left > vw) || (vh && r.top > vh)) continue;
      var box = document.createElement('div');
      box.className = 'som-box';
      box.style.left = Math.max(0, r.left) + 'px';
      box.style.top = Math.max(0, r.top) + 'px';
      box.style.width = Math.min(r.width, Math.max(0, vw - r.left)) + 'px';
      box.style.height = Math.min(r.height, Math.max(0, vh - r.top)) + 'px';
      var tag = document.createElement('span');
      tag.className = 'som-tag';
      tag.textContent = String(refId);
      box.appendChild(tag);
      root.appendChild(box);
      placed++;
    }
    if (!placed) return 0;
    document.documentElement.appendChild(host);
    som.host = host;
    som.root = root;
    return placed;
  }

  var mini = {
    host: null, root: null, box: null, bubble: null, panel: null,
    step: null, micBtn: null, actionRow: null, actionMode: 'none',
    actionMeta: null, guard: null, visible: false,
    userHidden: false, pos: null, drag: null, suppressClick: false,
    recognition: null, listening: false
  };

  function reducedMotion() {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
    catch (e) { return false; }
  }

  function isOverlayNode(el) {
    /* Identity only: page-settable id/data attributes are spoofable
     * and are never trusted to hide a real control. */
    if (!el) return false;
    if (cursor.host && (el === cursor.host || cursor.host.contains(el))) return true;
    if (mini.host && (el === mini.host || mini.host.contains(el))) return true;
    if (som.host && (el === som.host || som.host.contains(el))) return true;
    return false;
  }

  /* Top layer / fullscreen: a modal <dialog>, an open popover
   * and the fullscreen element render in the browser top layer,
   * ABOVE any z-index — a cursor/mini host left on <html> is
   * covered there and its Stop button unreachable exactly when
   * a payment/login modal or a fullscreen video is up. Best
   * effort: move BOTH hosts inside the topmost such element
   * (modal dialog / popover / fullscreen container), and back
   * to <html> when it closes/exits. Reattach is driven by
   * fullscreenchange + toggle/close (capture) + the guards'
   * open-attribute watch + every ensure* call. Limits: a
   * fullscreen <video>/<canvas> (replaced element) cannot
   * contain rendered DOM, and a dialog inside a closed shadow
   * root is invisible to querySelectorAll — in those cases the
   * hosts stay on <html> and the panel Stop remains the route. */
  /* Opening order of top-layer elements, last = topmost. DOM
   * order is NOT stack order: a dialog earlier in the DOM but
   * opened later (showModal) renders above a later-DOM dialog
   * opened first, and hosts left in the lower dialog are
   * covered/inert. toggle/close/fullscreenchange record the
   * real order; discovery appends already-open elements in
   * DOM order as the best-effort fallback. */
  var topLayerStack = [];
  function isTopLayerCandidate(c) {
    if (!c || isOverlayNode(c) || !c.isConnected) return false;
    var fs = document.fullscreenElement ||
      document.webkitFullscreenElement || null;
    if (c === fs) {
      return !/^(VIDEO|CANVAS|IMG|IFRAME|EMBED|OBJECT)$/.test(c.tagName || '');
    }
    try {
      if (c.tagName === 'DIALOG') {
        if (!c.open) return false;
        /* Non-modal dialog (show()) is not top layer; the
         * z-index-max host already covers it. :modal is the
         * test; where unsupported, an open dialog counts
         * (best effort). */
        try { return c.matches(':modal'); } catch (e) { return true; }
      }
      if (c.hasAttribute && c.hasAttribute('popover')) {
        return c.matches(':popover-open');
      }
    } catch (e) { /* :popover-open unsupported: skip */ }
    return false;
  }
  function noteTopLayer(el) {
    if (!el || isOverlayNode(el)) return;
    var i = topLayerStack.indexOf(el);
    if (i !== -1) topLayerStack.splice(i, 1);
    topLayerStack.push(el);
  }
  function forgetTopLayer(el) {
    var i = topLayerStack.indexOf(el);
    if (i !== -1) topLayerStack.splice(i, 1);
  }
  function syncTopLayer(el) {
    if (isTopLayerCandidate(el)) noteTopLayer(el);
    else forgetTopLayer(el);
  }
  function overlayParent() {
    var cands = [];
    try {
      var found = document.querySelectorAll('dialog[open], [popover]');
      for (var i = 0; i < found.length; i++) {
        if (isTopLayerCandidate(found[i])) cands.push(found[i]);
      }
    } catch (e) { cands = []; }
    var fs = document.fullscreenElement ||
      document.webkitFullscreenElement || null;
    if (fs && isTopLayerCandidate(fs) && cands.indexOf(fs) === -1) {
      cands.push(fs);
    }
    /* Prune closed/removed, append newly discovered (already
     * open when first seen) after the known stack. */
    topLayerStack = topLayerStack.filter(function (c) {
      return cands.indexOf(c) !== -1;
    });
    cands.forEach(function (c) {
      if (topLayerStack.indexOf(c) === -1) topLayerStack.push(c);
    });
    return topLayerStack.length
      ? topLayerStack[topLayerStack.length - 1]
      : document.documentElement;
  }
  /* Transformed dialog coords: a modal dialog commonly carries
   * transform: translate(-50%,-50%) scale(.9) etc. The host
   * (position:fixed, inset:0) then takes the DIALOG box as its
   * containing block, not the viewport, and every shadow-fixed
   * child inherits that offset+scale — a cursor translated by
   * viewport pixels lands shifted/scaled away from its target.
   * Convert viewport points to host-local points through the
   * host's rendered rect vs layout size (axis-aligned
   * translate+scale, the dialog case), and counter-scale the
   * drawn elements so they keep their readable size. */
  function overlayLocalPoint(host, x, y) {
    if (!host || !host.getBoundingClientRect) {
      return { x: x, y: y, scaleX: 1, scaleY: 1 };
    }
    var r = host.getBoundingClientRect();
    var w = host.offsetWidth || r.width;
    var h = host.offsetHeight || r.height;
    var sx = w ? r.width / w : 1;
    var sy = h ? r.height / h : 1;
    if (!sx || !isFinite(sx)) sx = 1;
    if (!sy || !isFinite(sy)) sy = 1;
    return { x: (x - r.left) / sx, y: (y - r.top) / sy,
      scaleX: sx, scaleY: sy };
  }
  function reattachOverlays() {
    var parent = overlayParent();
    if (!parent) return;
    [cursor.host, mini.host].forEach(function (host) {
      if (!host) return;
      if (host.parentNode !== parent) {
        try { parent.appendChild(host); }
        catch (e) {
          /* Top-layer parent refused (tearing down): <html> is
           * still better than disconnected. */
          try {
            if (host === cursor.host) {
              document.documentElement.appendChild(cursor.host);
            } else if (host === mini.host) {
              document.documentElement.appendChild(mini.host);
            } else {
              document.documentElement.appendChild(host);
            }
          } catch (e2) { /* page tearing down */ }
        }
      }
      assertOverlayStyle(host);
    });
    /* The new parent may be a transformed dialog: re-place in
     * its local coords so cursor/mini do not jump or shrink. */
    if (cursor.host && cursor.el && cursor.pos) placeCursor(cursor.pos);
    if (mini.host && mini.box && mini.visible) {
      if (mini.pos) placeMini(mini.pos.x, mini.pos.y);
      else placeMini(window.innerWidth - (mini.box.offsetWidth || 52) - 12,
        window.innerHeight - (mini.box.offsetHeight || 52) - 12);
    }
  }
  /* Shared guard callback: reattach only on records that can
   * change the top layer or remove a host (open attribute,
   * dialog/popover insertion, host disconnect), restyle only
   * when the host itself was touched — a busy SPA must not
   * make the guard scan the DOM on every mutation batch. */
  function overlayGuardCallback(host) {
    return function (records) {
      var need = false, style = false;
      (records || []).forEach(function (r) {
        if (r.target === host) { style = true; return; }
        if (r.attributeName === 'open') { need = true; return; }
        if (r.type === 'childList') {
          if (!host.isConnected) need = true;
          Array.prototype.forEach.call(r.addedNodes || [], function (n) {
            if (n.nodeType === 1 && (n.tagName === 'DIALOG' ||
                (n.hasAttribute && n.hasAttribute('popover')) ||
                (n.querySelector && n.querySelector('dialog, [popover]')))) {
              need = true;
            }
          });
        }
      });
      if (need) reattachOverlays();
      else if (style) assertOverlayStyle(host);
    };
  }
  document.addEventListener('fullscreenchange', function () {
    if (document.fullscreenElement) noteTopLayer(document.fullscreenElement);
    reattachOverlays();
  });
  document.addEventListener('webkitfullscreenchange', function () {
    if (document.webkitFullscreenElement) {
      noteTopLayer(document.webkitFullscreenElement);
    }
    reattachOverlays();
  });
  /* toggle (dialog/popover open+close) and close do not bubble;
   * capture on document still sees them. The event target's
   * place in the stack is its opening order. */
  document.addEventListener('toggle', function (ev) {
    syncTopLayer(ev.target);
    reattachOverlays();
  }, true);
  document.addEventListener('close', function (ev) {
    forgetTopLayer(ev.target);
    reattachOverlays();
  }, true);

  /* The host lives in the page DOM, so the page can remove it or
   * restyle it (display:none, opacity:0, pointer-events:auto).
   * Critical properties are asserted with !important on every
   * ensure, a MutationObserver re-attaches/restores it, and a
   * watchdog hides a cursor stuck visible after a failed action. */
  var OVERLAY_STYLE = {
    position: 'fixed', inset: '0', top: '0', left: '0',
    right: '0', bottom: '0', width: '100%', height: '100%',
    'min-width': '100%', 'min-height': '100%',
    'max-width': 'none', 'max-height': 'none',
    overflow: 'visible', 'overflow-x': 'visible',
    'overflow-y': 'visible', 'pointer-events': 'none',
    'z-index': '2147483647', margin: '0', padding: '0', border: '0',
    background: 'transparent', display: 'block',
    visibility: 'visible', opacity: '1', transform: 'none',
    scale: 'none', translate: 'none', rotate: 'none',
    clip: 'auto', 'clip-path': 'none', filter: 'none',
    'content-visibility': 'visible', contain: 'none'
  };
  function assertOverlayStyle(host) {
    if (!host || !host.style || typeof host.style.setProperty !== 'function') return;
    var hasGetVal = typeof host.style.getPropertyValue === 'function';
    var hasGetPrio = typeof host.style.getPropertyPriority === 'function';
    Object.keys(OVERLAY_STYLE).forEach(function (prop) {
      var curVal = hasGetVal ? host.style.getPropertyValue(prop) : '';
      var curPrio = hasGetPrio ? host.style.getPropertyPriority(prop) : '';
      if (curVal !== OVERLAY_STYLE[prop] || curPrio !== 'important') {
        host.style.setProperty(prop, OVERLAY_STYLE[prop], 'important');
      }
    });
  }
  function guardOverlay() {
    if (!cursor.host || cursor.guard) return;
    try {
      cursor.guard = new MutationObserver(
        overlayGuardCallback(cursor.host));
      cursor.guard.observe(document.documentElement,
        { childList: true, subtree: true, attributes: true,
          attributeFilter: ['open'] });
      cursor.guard.observe(cursor.host,
        { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    } catch (e) { cursor.guard = null; }
  }
  function armCursorWatchdog() {
    clearTimeout(cursor.watchdog);
    cursor.watchdog = setTimeout(function () {
      if (cursor.state !== 'hidden') hideCursorNow();
    }, CURSOR_WATCHDOG_MS);
  }

  function ensureOverlay() {
    if (cursor.host) {
      reattachOverlays(); /* modal/fullscreen may have opened */
      guardOverlay();
      return cursor;
    }
    var host = document.createElement('div');
    host.id = 'browser-agent-cursor-host';
    host.dataset.browserAgentCursor = '1';
    host.setAttribute('aria-hidden', 'true');
    assertOverlayStyle(host);
    var root = host.attachShadow({ mode: 'closed' });
    root.innerHTML =
      '<style>' +
      '*{pointer-events:none;box-sizing:border-box}' +
      '.wrap{position:fixed;inset:0;opacity:0;transition:opacity .25s ease}' +
      '.wrap.on{opacity:1}' +
      '.ring{position:fixed;left:0;top:0;border:2px solid #1a73e8;border-radius:10px;' +
      'box-shadow:0 0 0 3px rgba(26,115,232,.25);opacity:0;transition:opacity .2s ease}' +
      '.ring.on{opacity:1}' +
      '.cur{position:fixed;left:0;top:0;will-change:transform;' +
      'filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))}' +
      '.cur svg{display:block;transition:transform .12s ease}' +
      '.cur.pressing svg{transform:scale(.78)}' +
      '.tag{position:absolute;left:16px;top:14px;white-space:nowrap;' +
      'background:#1a73e8;color:#fff;font:600 12px/1.4 system-ui,sans-serif;' +
      'padding:2px 8px;border-radius:999px}' +
      '.cur[data-state="clicking"] .tag{background:#d93025}' +
      '.cur[data-state="typing"] .tag{background:#188038}' +
      '.cur[data-state="waiting"] .tag{background:#5f6368}' +
      '.ripple{position:fixed;left:0;top:0;width:44px;height:44px;margin:-22px 0 0 -22px;' +
      'border:3px solid rgba(217,48,37,.8);border-radius:50%;opacity:0}' +
      '.ripple.go{animation:ba-ripple .45s ease-out}' +
      '.badge{position:fixed;left:0;top:0;white-space:nowrap;background:#f9ab00;color:#202124;' +
      'font:700 10px/1.5 system-ui,sans-serif;padding:0 4px;border-radius:3px;' +
      'box-shadow:0 1px 2px rgba(0,0,0,.4)}' +
      '@keyframes ba-ripple{from{transform:scale(.25);opacity:.85}to{transform:scale(1);opacity:0}}' +
      '@media (prefers-reduced-motion: reduce){.wrap,.ring,.cur svg{transition:none}' +
      '.ripple.go{animation-duration:.01s}}' +
      '</style>' +
      '<div class="wrap"><div class="badges"></div><div class="ring"></div><div class="ripple"></div>' +
      '<div class="cur" data-state="hidden">' +
      '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">' +
      '<path d="M4 2 L20 12 L12.5 13.5 L9 21 Z" fill="#1a73e8" stroke="#fff" stroke-width="1.6"/></svg>' +
      '<span class="tag"></span></div></div>';
    overlayParent().appendChild(host);
    cursor.host = host;
    guardOverlay();
    cursor.root = root;
    cursor.el = root.querySelector('.cur');
    cursor.label = root.querySelector('.tag');
    cursor.ring = root.querySelector('.ring');
    cursor.ripple = root.querySelector('.ripple');
    if (!cursor.pos) {
      cursor.pos = { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2) };
    }
    placeCursor(cursor.pos);
    return cursor;
  }

  function placeCursor(p) {
    cursor.pos = { x: p.x, y: p.y };
    if (cursor.el) {
      var local = overlayLocalPoint(cursor.host, p.x, p.y);
      cursor.el.style.transformOrigin = '0 0';
      cursor.el.style.transform = 'translate3d(' + local.x + 'px,' +
        local.y + 'px,0) scale(' + (1 / local.scaleX) + ',' +
        (1 / local.scaleY) + ')';
    }
  }

  function setCursorState(event) {
    ensureOverlay();
    cursor.state = Logic.nextCursorState(cursor.state, event);
    cursor.el.dataset.state = cursor.state;
    cursor.label.textContent = Logic.cursorLabel(cursor.state);
    var wrap = cursor.root.querySelector('.wrap');
    if (wrap && wrap.classList) {
      var on = cursor.state !== 'hidden';
      if (typeof wrap.classList.toggle === 'function') wrap.classList.toggle('on', on);
      else if (on && typeof wrap.classList.add === 'function') wrap.classList.add('on');
      else if (!on && typeof wrap.classList.remove === 'function') wrap.classList.remove('on');
    }
    if (cursor.state === 'hidden') {
      cursor.ring.classList.remove('on');
      clearTimeout(cursor.watchdog);
    } else {
      armCursorWatchdog();
    }
    return cursor.state;
  }

  function scheduleCursorHide() {
    clearTimeout(cursor.hideTimer);
    cursor.hideTimer = setTimeout(function () { setCursorState('idle'); },
      Logic.CURSOR_IDLE_HIDE_MS);
  }

  function hideCursorNow() {
    hideBadges();
    clearTimeout(cursor.hideTimer);
    clearTimeout(cursor.watchdog);
    cursor.animToken += 1; /* cancel any in-flight glide */
    if (cursor.host) setCursorState('stop');
  }

  /* ---------- floating mini panel overlay ----------
   * Collapsible bubble bottom-right; expanded it shows the live
   * step text plus Stop / mic / expand. The host is the same
   * fullscreen pointer-events:none layer as the cursor (z-index
   * max), and inside the closed shadow root the wrapper is also
   * pointer-events:none — only the panel/bubble controls take
   * events, so page clicks are never blocked outside the small
   * panel itself. Identity-excluded from snapshot/safety/occlusion
   * via isOverlayNode, stripped from pageState, and guarded like
   * the cursor so page DOM changes cannot remove/restyle it.
   * Dragging moves only shadow-internal styles, so it never trips
   * the settle observer. Panel drives it with mini-show/mini-step/
   * mini-hide; its buttons report mini-stop/mini-mic/mini-expand
   * (plus a CustomEvent fallback) and voice results go out as
   * voice-command. */
  function sendMini(type, text, extra) {
    var msg = { type: type };
    if (text != null) msg.text = text;
    if (extra) {
      Object.keys(extra).forEach(function (k) { msg[k] = extra[k]; });
    }
    try {
      var p = api.runtime.sendMessage(msg);
      if (p && typeof p.catch === 'function') p.catch(function () {});
    } catch (e) { /* panel closed: nothing to notify */ }
    /* Fallback for a listener in the page context. Never carries
     * a voice transcript: spoken commands stay inside the
     * extension, page scripts must not hear them. */
    if (type !== 'voice-command') {
      try {
        window.dispatchEvent(new CustomEvent('browser-agent-mini',
          { detail: msg }));
      } catch (e) {}
    }
  }

  function guardMini() {
    if (!mini.host || mini.guard) return;
    try {
      mini.guard = new MutationObserver(
        overlayGuardCallback(mini.host));
      mini.guard.observe(document.documentElement,
        { childList: true, subtree: true, attributes: true,
          attributeFilter: ['open'] });
      mini.guard.observe(mini.host,
        { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    } catch (e) { mini.guard = null; }
  }

  function setMiniStepText(text) {
    if (mini.step && text != null) {
      mini.step.textContent = String(text).slice(0, 300);
    }
  }

  function placeMini(left, top) {
    if (!mini.box) return;
    /* left/top are viewport coords; the box is counter-scaled
     * below, so its viewport size is its layout size even
     * inside a transformed dialog. */
    var w = mini.box.offsetWidth || 52;
    var h = mini.box.offsetHeight || 52;
    var x = Math.min(Math.max(left, 4),
      Math.max(4, window.innerWidth - w - 4));
    var y = Math.min(Math.max(top, 4),
      Math.max(4, window.innerHeight - h - 4));
    mini.pos = { x: x, y: y };
    var local = overlayLocalPoint(mini.host, x, y);
    mini.box.style.left = local.x + 'px';
    mini.box.style.top = local.y + 'px';
    mini.box.style.right = 'auto';
    mini.box.style.bottom = 'auto';
    mini.box.style.transformOrigin = '0 0';
    mini.box.style.transform = 'scale(' + (1 / local.scaleX) + ',' +
      (1 / local.scaleY) + ')';
  }

  function clampMini() {
    if (mini.pos && mini.visible) placeMini(mini.pos.x, mini.pos.y);
  }

  /* Tell the panel the overlay state the user left it in, so a
   * navigation resend restores collapse/expand/hidden as-is. */
  function reportMiniState() {
    if (!mini.box) return;
    sendMini('mini-state', null, {
      collapsed: mini.box.classList.contains('collapsed'),
      visible: !!mini.visible,
      userHidden: !!mini.userHidden
    });
  }

  function toggleClass(el, cls, on) {
    if (!el || !el.classList) return;
    if (typeof el.classList.toggle === 'function') el.classList.toggle(cls, !!on);
    else if (on && typeof el.classList.add === 'function') el.classList.add(cls);
    else if (!on && typeof el.classList.remove === 'function') el.classList.remove(cls);
  }
  function setMiniCollapsed(collapsed) {
    if (!mini.box) return;
    toggleClass(mini.box, 'collapsed', !!collapsed);
    clampMini();
    reportMiniState();
  }

  function setMiniAction(mode, meta) {
    mini.actionMode = mode || 'none';
    mini.actionMeta = meta || null;
    if (!mini.actionRow || !mini.bubble) return;
    mini.actionRow.textContent = '';
    var m = mini.actionMode;
    var hasAlert = (m === 'pause' || m === 'confirm' || m === 'stopped');
    toggleClass(mini.bubble, 'alert', hasAlert);
    if (!hasAlert) {
      mini.actionRow.hidden = true;
      if (mini.panel) mini.panel.classList.remove('has-action');
      return;
    }
    mini.actionRow.hidden = false;
    if (mini.panel) mini.panel.classList.add('has-action');
    var makeBtn = function (label, cls, ariaLabel, onClick) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = cls;
      b.textContent = label;
      b.setAttribute('aria-label', ariaLabel);
      b.addEventListener('click', onClick);
      mini.actionRow.appendChild(b);
      return b;
    };
    if (m === 'pause') {
      makeBtn('✓ আমি শেষ করেছি', 'resume-btn', 'ধাপটা শেষ — যাচাই করে আবার শুরু করুন', function () {
        setMiniAction('none', null);
        setMiniStepText('আবার শুরু হচ্ছে…');
        sendMini('mini-resume');
      });
    } else if (m === 'stopped') {
      makeBtn('▶ চালিয়ে যান', 'resume-btn', 'যেখান থেকে থেমেছিল সেখান থেকে আবার চালান', function () {
        setMiniAction('none', null);
        setMiniStepText('আবার চালু হচ্ছে…');
        sendMini('mini-resume-last');
      });
    } else if (m === 'confirm') {
      var cardId = meta && meta.cardId != null ? meta.cardId : null;
      makeBtn('✓ হ্যাঁ', 'confirm-yes', 'এই কাজটি করার অনুমতি দিন', function () {
        setMiniAction('none', null);
        setMiniStepText('অনুমতি দেওয়া হলো — কাজ চলছে…');
        sendMini('mini-confirm', null, { decision: true, cardId: cardId });
      });
      if (meta && meta.allowSessionApprove && meta.tier === 'yellow') {
        makeBtn('মনে রাখো', 'confirm-session', 'এই কাজের জন্য অনুমতি মনে রাখুন', function () {
          setMiniAction('none', null);
          setMiniStepText('এই কাজের জন্য মনে রাখা হলো — কাজ চলছে…');
          sendMini('mini-confirm', null, { decision: 'session', cardId: cardId });
        });
      }
      makeBtn('✕ না', 'confirm-no', 'এই কাজটি করবেন না', function () {
        setMiniAction('none', null);
        setMiniStepText('বাতিল করা হলো…');
        sendMini('mini-confirm', null, { decision: false, cardId: cardId });
      });
    }
    clampMini();
  }

  /* collapsed: true = bubble, false = expanded panel, omitted =
   * keep whatever state the overlay is already in. */
  function showMini(text, collapsed, mode, actionMeta) {
    ensureMini();
    mini.visible = true;
    mini.userHidden = false;
    mini.box.classList.remove('off');
    if (typeof collapsed === 'boolean') setMiniCollapsed(collapsed);
    if (text != null) setMiniStepText(text);
    if (typeof mode === 'string') setMiniAction(mode, actionMeta);
    clampMini();
    reportMiniState();
  }

  function hideMini(byUser) {
    stopMiniVoice();
    mini.visible = false;
    if (byUser) mini.userHidden = true;
    if (mini.box) mini.box.classList.add('off');
    reportMiniState();
  }

  /* Drag by the bubble or the panel header (pointer events, so
   * touch works on a 360px phone). A real drag suppresses the
   * click that follows it, so dragging the bubble never also
   * expands it. */
  function makeMiniDraggable(handle) {
    handle.addEventListener('pointerdown', function (ev) {
      if (ev.button != null && ev.button > 0) return;
      if (ev.target !== handle && ev.target.closest &&
          ev.target.closest('button')) return;
      var rect = mini.box.getBoundingClientRect();
      mini.drag = {
        id: ev.pointerId, startX: ev.clientX, startY: ev.clientY,
        left: rect.left, top: rect.top, moved: false
      };
      try { handle.setPointerCapture(ev.pointerId); } catch (e) {}
    });
    handle.addEventListener('pointermove', function (ev) {
      var d = mini.drag;
      if (!d || ev.pointerId !== d.id) return;
      var dx = ev.clientX - d.startX;
      var dy = ev.clientY - d.startY;
      if (!d.moved && Math.abs(dx) + Math.abs(dy) <= 6) return;
      d.moved = true;
      placeMini(d.left + dx, d.top + dy);
    });
    var end = function (ev) {
      if (mini.drag && ev.pointerId === mini.drag.id) {
        mini.suppressClick = mini.drag.moved;
        mini.drag = null;
      }
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  function stopMiniVoice() {
    if (mini.recognition) {
      try { mini.recognition.stop(); } catch (e) {}
    }
  }

  function resetMiniMic() {
    mini.listening = false;
    mini.recognition = null;
    if (mini.micBtn) {
      mini.micBtn.classList.remove('listening');
      mini.micBtn.textContent = '🎤 বলুন';
    }
  }

  /* Voice in the page context when the browser offers it
   * (bn-BD). "থামো" stops the run; anything else is sent to the
   * panel as a voice-command. Unsupported browsers say so in
   * Bengali in the step line instead of failing silently. */
  /* Fail closed: the mini mic must not start page-context
   * recognition before the voice data-collection consent is
   * positively verified (background checks permissions.getAll;
   * a stale stored flag alone is not proof — consent can be
   * revoked). No answer / not granted -> panel-mic fallback,
   * which runs its own consent gate and asks first. */
  function miniVoiceConsentOk() {
    return new Promise(function (resolve) {
      var settled = false;
      var done = function (v) { if (!settled) { settled = true; resolve(!!v); } };
      setTimeout(function () { done(false); }, 3000);
      try {
        var p = api.runtime.sendMessage({ type: 'voice-consent-check' });
        if (p && typeof p.then === 'function') {
          p.then(function (res) { done(res && res.ok === true); },
                 function () { done(false); });
        } else done(false);
      } catch (e) { done(false); }
    });
  }

  async function startMiniVoice() {
    if (mini.listening) { stopMiniVoice(); return; }
    if (!(await miniVoiceConsentOk())) {
      setMiniCollapsed(false);
      setMiniStepText('মাইকের অনুমতি প্যানেলে দিন — প্যানেলের মাইকে শুনছি…');
      sendMini('mini-mic', null, { fallback: true });
      return;
    }
    startMiniVoiceConsented();
  }
  function startMiniVoiceConsented() {
    sendMini('mini-mic');
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      /* No page-context mic: route to the panel's recognition /
       * Live instead of failing on the page. */
      setMiniCollapsed(false);
      setMiniStepText('প্যানেলের মাইকে শুনছি… বাংলায় বলুন');
      sendMini('mini-mic', null, { fallback: true });
      return;
    }
    var rec;
    try { rec = new SR(); } catch (e) {
      setMiniCollapsed(false);
      setMiniStepText('প্যানেলের মাইকে শুনছি… বাংলায় বলুন');
      sendMini('mini-mic', null, { fallback: true });
      return;
    }
    rec.lang = 'bn-BD';
    rec.interimResults = false;
    rec.continuous = false;
    rec.maxAlternatives = 1;
    mini.recognition = rec;
    mini.listening = true;
    if (mini.micBtn) {
      mini.micBtn.classList.add('listening');
      mini.micBtn.textContent = '🎤 শুনছি…';
    }
    setMiniStepText('শুনছি… বলুন');
    rec.onresult = function (ev) {
      var text = '';
      try { text = ev.results[0][0].transcript || ''; } catch (e) {}
      text = String(text).trim();
      if (!text) return;
      /* Mid-run voice is an interrupt: থামো safe-stops (fast path),
       * থামুন pauses, সংশোধন replans, নতুন কাজ asks — everything
       * else goes to the panel as a voice-command for classifying. */
      if ((/থামো|থামুন/.test(text) ||
           /(বন্ধ করে দাও|বন্ধ করো|বন্ধ করুন|\bstop\b|বন্ধ করে দিন|থামাও|থামিয়ে দাও|থামিয়ে দিন|স্টপ|বাতিল করো|\babort\b|\bhalt\b)/i.test(text)) &&
          Logic.classifyInterrupt(text, { status: 'running' }).intent === 'stop') {
        setMiniStepText('থামানো হচ্ছে…');
        sendMini('mini-stop');
      } else {
        setMiniStepText('শুনলাম: ' + text.slice(0, 120));
        sendMini('voice-command', text);
      }
    };
    rec.onerror = function (ev) {
      var err = ev && ev.error;
      /* Permission/service failures fall back to the panel mic;
       * a plain no-speech just asks again here. */
      if (err === 'not-allowed' || err === 'service-not-allowed') {
        setMiniStepText('প্যানেলের মাইকে শুনছি… বাংলায় বলুন');
        sendMini('mini-mic', null, { fallback: true });
      } else setMiniStepText('ভয়েস শোনা যায়নি, আবার চেষ্টা করুন');
      /* Mic must never stick in "listening" if onend never fires. */
      resetMiniMic();
    };
    rec.onend = resetMiniMic;
    try { rec.start(); } catch (e) {
      resetMiniMic();
      setMiniStepText('প্যানেলের মাইকে শুনছি… বাংলায় বলুন');
      sendMini('mini-mic', null, { fallback: true });
    }
  }

  function ensureMini() {
    if (mini.host) {
      reattachOverlays(); /* modal/fullscreen may have opened */
      guardMini();
      return mini;
    }
    var host = document.createElement('div');
    host.id = 'browser-agent-mini-host';
    host.dataset.browserAgentMini = '1';
    assertOverlayStyle(host);
    var root = host.attachShadow({ mode: 'closed' });
    root.innerHTML =
      '<style>' +
      '*{box-sizing:border-box;font-family:system-ui,"Noto Sans Bengali",sans-serif}' +
      '.mini{position:fixed;right:12px;bottom:12px;pointer-events:none;' +
      'z-index:2147483647}' +
      '.mini.off{display:none}' +
      '.panel{pointer-events:auto;width:min(260px,calc(100vw - 24px));' +
      'background:#fff;color:#1a1a1a;border:1px solid #ccc;border-radius:24px;' +
      'box-shadow:0 4px 18px rgba(0,0,0,.28);padding:10px}' +
      '.mini.collapsed .panel{display:none}' +
      '.bubble{display:none;pointer-events:auto;width:52px;height:52px;' +
      'border-radius:50%;border:1px solid #6847e8;background:#6847e8;' +
      'color:#fff;font-size:22px;cursor:grab;touch-action:none;' +
      'box-shadow:0 4px 14px rgba(0,0,0,.3);position:relative}' +
      '.bubble.alert{background:#188038;border-color:#fff;box-shadow:0 0 0 4px rgba(24,128,56,.35),0 4px 14px rgba(0,0,0,.3)}' +
      '.mini.collapsed .bubble{display:block}' +
      '.head{display:flex;align-items:center;gap:4px;cursor:grab;' +
      'touch-action:none}' +
      '.title{flex:1;font-size:13px;font-weight:700}' +
      '.icon{pointer-events:auto;width:36px;height:36px;border:0;' +
      'background:transparent;color:inherit;font-size:17px;cursor:pointer;' +
      'border-radius:8px}' +
      '.step{margin:4px 0 8px;font-size:13px;line-height:1.45;' +
      'overflow-wrap:anywhere;max-height:74px;overflow:auto}' +
      '.action-row{display:flex;gap:6px;margin-bottom:6px}' +
      '.action-row[hidden]{display:none}' +
      '.action-row button{pointer-events:auto;flex:1;min-height:40px;' +
      'border-radius:9px;border:0;font-size:13px;font-weight:700;padding:6px 4px;cursor:pointer}' +
      '.action-row .resume-btn,.action-row .confirm-yes{background:#188038;color:#fff}' +
      '.action-row .confirm-session{background:#1e6eff;color:#fff;font-size:12px}' +
      '.action-row .confirm-no{background:#b3261e;color:#fff}' +
      '.panel.has-action{border-color:#188038;border-width:2px}' +
      '.row{display:flex;gap:6px}' +
      '.row button{pointer-events:auto;flex:1;min-height:44px;' +
      'border-radius:999px;border:1px solid #888;background:transparent;' +
      'color:inherit;font-size:13px;padding:6px 2px;cursor:pointer}' +
      '.row .stop{background:#b3261e;border-color:#b3261e;color:#fff;' +
      'font-weight:700}' +
      '.row .mic.listening{background:#1e6eff;border-color:#1e6eff;color:#fff}' +
      '@media (prefers-color-scheme:dark){.panel{background:#17181c;' +
      'color:#ececec;border-color:#444}}' +
      '@media (max-width:400px){.mini{right:8px;bottom:8px}' +
      '.panel{width:min(232px,calc(100vw - 16px));padding:8px}' +
      '.step{font-size:12.5px}.bubble{width:48px;height:48px}}' +
      '</style>' +
      '<div class="mini collapsed off">' +
      '<button class="bubble" type="button" ' +
      'aria-label="ব্রাউজার এজেন্ট মিনি প্যানেল খুলুন">🤖</button>' +
      '<div class="panel" role="group" aria-label="ব্রাউজার এজেন্ট মিনি প্যানেল">' +
      '<div class="head"><span class="title">ব্রাউজার এজেন্ট</span>' +
      '<button class="icon collapse" type="button" aria-label="ছোট করুন">–</button>' +
      '<button class="icon hide" type="button" aria-label="লুকান">×</button></div>' +
      '<p class="step" role="status" aria-live="polite">প্রস্তুত</p>' +
      '<div class="action-row" hidden></div>' +
      '<div class="row">' +
      '<button class="stop" type="button" aria-label="কাজ বন্ধ করুন">বন্ধ</button>' +
      '<button class="pause" type="button" aria-label="কাজে বিরতি দিন বা আবার শুরু করুন">⏸ বিরতি</button>' +
      '<button class="mic" type="button" aria-label="ভয়েসে বলুন">🎤 বলুন</button>' +
      '<button class="expand" type="button" aria-label="বড় প্যানেল খুলুন">⛶ বড় করুন</button>' +
      '</div></div></div>';
    overlayParent().appendChild(host);
    mini.host = host;
    mini.root = root;
    mini.box = root.querySelector('.mini');
    mini.bubble = root.querySelector('.bubble');
    mini.panel = root.querySelector('.panel');
    mini.step = root.querySelector('.step');
    mini.actionRow = root.querySelector('.action-row');
    mini.micBtn = root.querySelector('.mic');
    guardMini();
    makeMiniDraggable(mini.bubble);
    makeMiniDraggable(root.querySelector('.head'));
    mini.bubble.addEventListener('click', function () {
      if (mini.suppressClick) { mini.suppressClick = false; return; }
      setMiniCollapsed(false);
    });
    root.querySelector('.collapse').addEventListener('click', function () {
      setMiniCollapsed(true);
    });
    root.querySelector('.hide').addEventListener('click', function () {
      hideMini(true);
    });
    root.querySelector('.stop').addEventListener('click', function () {
      stopMiniVoice();
      setMiniStepText('থামানো হচ্ছে…');
      sendMini('mini-stop');
    });
    root.querySelector('.pause').addEventListener('click', function () {
      setMiniStepText('বিরতি/আবার শুরু — প্যানেলে জানানো হলো…');
      sendMini('mini-pause');
    });
    mini.micBtn.addEventListener('click', startMiniVoice);
    root.querySelector('.expand').addEventListener('click', function () {
      sendMini('mini-expand');
    });
    window.addEventListener('resize', clampMini, { passive: true });
    return mini;
  }

  var badgeTimer = null;
  var BADGE_WATCHDOG_MS = 30000;
  var badgeElements = null;
  var badgeScrollHandler = null;
  var badgeResizeHandler = null;
  /* Visual numbered badges are purely for human debugging; the agent
   * reads DOM refs from state.refs directly, so keep them hidden by
   * default to avoid covering page buttons and text. */
  var showBadgesEnabled = false;
  /* Badge watchdog: badges never outlive BADGE_WATCHDOG_MS, even
   * if the cursor state is hidden (cursor watchdog not armed)
   * or a scroll/resize handler never fires. */
  function armBadgeWatchdog() {
    clearTimeout(badgeTimer);
    badgeTimer = setTimeout(hideBadges, BADGE_WATCHDOG_MS);
  }
  function hideBadges() {
    badgeElements = null;
    clearTimeout(badgeTimer);
    badgeTimer = null;
    if (badgeScrollHandler) {
      window.removeEventListener('scroll', badgeScrollHandler);
      badgeScrollHandler = null;
    }
    if (badgeResizeHandler) {
      window.removeEventListener('resize', badgeResizeHandler);
      badgeResizeHandler = null;
    }
    if (cursor.root) {
      var layer = cursor.root.querySelector('.badges');
      if (layer) layer.textContent = '';
    }
  }
  /* Numbered badges on the snapshot elements (same numbers the model
   * sees), inside the closed shadow overlay: pointer-events none, so
   * they never block a click, never enter the snapshot/excerpt, and
   * page CSS cannot restyle them. Hidden on scroll, on execute, on
   * stop, and after 30s. */
  function showBadges(elements) {
    ensureOverlay();
    hideBadges();
    if (!showBadgesEnabled) return;
    badgeElements = elements;
    var layer = cursor.root.querySelector('.badges');
    /* Fresh rects at draw time, not stale snapshot rects. */
    var fresh = elements.map(function (info) {
      var entry = state.refs.get(info.ref);
      if (!entry || !entry.el.isConnected) return info;
      var r = viewportRect(entry.el);
      return { ref: info.ref, rect: { left: r.left, top: r.top, width: r.width, height: r.height } };
    });
    var positions = Logic.badgePositions(fresh,
      { width: window.innerWidth, height: window.innerHeight });
    positions.forEach(function (b) {
      var d = document.createElement('div');
      d.className = 'badge';
      d.textContent = String(b.ref);
      var bl = overlayLocalPoint(cursor.host, b.x, b.y);
      d.style.transformOrigin = '0 0';
      d.style.transform = 'translate3d(' + bl.x + 'px,' + bl.y +
        'px,0) scale(' + (1 / bl.scaleX) + ',' + (1 / bl.scaleY) + ')';
      layer.appendChild(d);
    });
    if (positions.length) {
      cursor.root.querySelector('.wrap').classList.add('on');
      armBadgeWatchdog();
      badgeScrollHandler = function () { hideBadges(); };
      badgeResizeHandler = function () {
        var els = badgeElements;
        hideBadges();
        if (els) showBadges(els);
      };
      window.addEventListener('scroll', badgeScrollHandler, { passive: true, once: true });
      window.addEventListener('resize', badgeResizeHandler, { passive: true, once: true });
    }
  }

  function showRing(el) {
    ensureOverlay();
    var r = viewportRect(el);
    var pad = 5;
    var local = overlayLocalPoint(cursor.host, r.left - pad, r.top - pad);
    cursor.ring.style.width =
      Math.max(0, (r.width + pad * 2) / local.scaleX) + 'px';
    cursor.ring.style.height =
      Math.max(0, (r.height + pad * 2) / local.scaleY) + 'px';
    cursor.ring.style.transform =
      'translate3d(' + local.x + 'px,' + local.y + 'px,0)';
    cursor.ring.classList.add('on');
  }

  /* Eased glide from the persisted position to (x, y). Resolves true on
   * arrival, false if superseded by a newer glide / hide. */
  function glideTo(x, y) {
    ensureOverlay();
    clearTimeout(cursor.hideTimer);
    setCursorState('move');
    var from = { x: cursor.pos.x, y: cursor.pos.y };
    var to = { x: x, y: y };
    var duration = Logic.cursorDuration(Logic.pointDistance(from, to), reducedMotion());
    var token = ++cursor.animToken;
    if (duration === 0) { placeCursor(to); return Promise.resolve(true); }
    /* The promise ALWAYS resolves: arrival, supersede, or the timer
     * (background tab where rAF never fires) — never hangs. */
    return new Promise(function (resolve) {
      var settled = false;
      var done = function (arrived) {
        if (settled) return;
        settled = true;
        resolve(arrived);
      };
      setTimeout(function () {
        if (token === cursor.animToken) { placeCursor(to); done(true); }
        else done(false);
      }, duration + 300);
      var start = null;
      var frame = function (now) {
        if (token !== cursor.animToken) { done(false); return; }
        if (start === null) start = now;
        var t = Math.min(1, (now - start) / duration);
        placeCursor(Logic.interpolatePoint(from, to, t));
        if (t < 1) requestFrame(frame);
        else done(true);
      };
      requestFrame(frame);
    });
  }

  function pressEffect(x, y) {
    ensureOverlay();
    var local = overlayLocalPoint(cursor.host, x, y);
    cursor.ripple.style.left = local.x + 'px';
    cursor.ripple.style.top = local.y + 'px';
    cursor.ripple.style.width = (44 / local.scaleX) + 'px';
    cursor.ripple.style.height = (44 / local.scaleY) + 'px';
    cursor.ripple.style.margin =
      (-22 / local.scaleY) + 'px 0 0 ' + (-22 / local.scaleX) + 'px';
    cursor.ripple.classList.remove('go');
    void cursor.ripple.offsetWidth; /* restart the CSS animation */
    cursor.ripple.classList.add('go');
    cursor.el.classList.add('pressing');
    return new Promise(function (resolve) {
      setTimeout(function () {
        if (cursor.el) cursor.el.classList.remove('pressing');
        resolve();
      }, reducedMotion() ? 30 : 140);
    });
  }

  function parentOrHost(node) {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    var pn = node.parentNode;
    if (pn && pn.nodeType === 11 && pn.host) return pn.host;
    var doc = node.ownerDocument;
    if (doc && doc !== document && (node === doc.documentElement || pn === doc)) {
      try {
        var view = doc.defaultView;
        if (view && view.frameElement) return view.frameElement;
      } catch (e) {}
    }
    return null;
  }

  function parentOrHostSameDoc(node) {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    var pn = node.parentNode;
    if (pn && pn.nodeType === 11 && pn.host) return pn.host;
    return null;
  }

  function deepContains(ancestor, node) {
    var cur = node;
    for (var hops = 0; cur && hops < 64; hops++) {
      if (cur === ancestor) return true;
      cur = parentOrHost(cur);
    }
    return false;
  }

  function rootNodeFor(el) {
    try {
      if (el && typeof el.getRootNode === 'function') {
        var r = el.getRootNode();
        if (r) return r;
      }
    } catch (e) {}
    return (el && el.ownerDocument) || document;
  }

  function findById(el, id) {
    if (!id) return null;
    var root = rootNodeFor(el);
    try {
      if (root && typeof root.getElementById === 'function') {
        var direct = root.getElementById(id);
        if (direct) return direct;
      } else if (root && typeof root.querySelector === 'function' && typeof CSS !== 'undefined' && CSS.escape) {
        var q = root.querySelector('#' + CSS.escape(id));
        if (q) return q;
      }
    } catch (e) {}
    var doc = (el && el.ownerDocument) || document;
    try { return doc.getElementById(id); } catch (e) { return null; }
  }

  function findLabelFor(el) {
    if (!el || !el.id) return null;
    var esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(el.id) : String(el.id).replace(/"/g, '\\"');
    var sel = 'label[for="' + esc + '"]';
    var root = rootNodeFor(el);
    try {
      if (root && typeof root.querySelector === 'function') {
        var hit = root.querySelector(sel);
        if (hit) return hit;
      }
    } catch (e) {}
    var doc = (el && el.ownerDocument) || document;
    try { return doc.querySelector(sel); } catch (e) { return null; }
  }

  function deepClosest(el, selector) {
    var cur = el;
    for (var hops = 0; cur && hops < 32; hops++) {
      try {
        if (cur.closest) {
          var found = cur.closest(selector);
          if (found) return found;
        } else if (cur.matches && cur.matches(selector)) {
          return cur;
        }
      } catch (e) {}
      cur = parentOrHostSameDoc(cur);
    }
    return null;
  }

  function deepActiveElement(doc) {
    try {
      var active = (doc || document).activeElement;
      for (var d = 0; active && d < 8; d++) {
        if (active.shadowRoot && active.shadowRoot.activeElement) {
          active = active.shadowRoot.activeElement;
        } else {
          break;
        }
      }
      return active;
    } catch (e) { return null; }
  }

  function shadowHostLabelOf(el) {
    var root = rootNodeFor(el);
    if (!root || !root.host) return '';
    var host = root.host;
    return (host.getAttribute && (
      host.getAttribute('aria-label') ||
      host.getAttribute('label') ||
      host.getAttribute('placeholder') ||
      host.getAttribute('title')
    )) || '';
  }

  function viewportRect(el) {
    var r = el.getBoundingClientRect();
    var left = r.left, top = r.top, right = r.right, bottom = r.bottom;
    try {
      var doc = el.ownerDocument;
      var win = doc && doc.defaultView;
      for (var hops = 0; win && win !== window && win.frameElement && hops < 6; hops++) {
        var fr = win.frameElement.getBoundingClientRect();
        left += fr.left; right += fr.left;
        top += fr.top; bottom += fr.top;
        doc = win.frameElement.ownerDocument;
        win = doc && doc.defaultView;
      }
    } catch (e) {}
    return { left: left, top: top, right: right, bottom: bottom, width: r.width, height: r.height };
  }

  function elementCenter(el) {
    var r = viewportRect(el);
    return {
      x: Math.min(Math.max(r.left + r.width / 2, 0), window.innerWidth - 1),
      y: Math.min(Math.max(r.top + r.height / 2, 0), window.innerHeight - 1)
    };
  }

  function requestFrame(cb) {
    var fn = (typeof requestAnimationFrame === 'function' && requestAnimationFrame) ||
      (window && typeof window.requestAnimationFrame === 'function' &&
        function (f) { return window.requestAnimationFrame(f); });
    if (fn) return fn(cb);
    return setTimeout(function () { cb(Date.now()); }, 16);
  }

  /* Wait until scrolling (window or nested scroller) stops moving the
   * element, bounded so a busy page cannot stall the agent. */
  function waitScrollSettle(el) {
    var deadline = Date.now() + (reducedMotion() ? 120 : 800);
    return new Promise(function (resolve) {
      setTimeout(resolve, (reducedMotion() ? 120 : 800) + 200); /* rAF may not fire in a background tab */
      var lastTop = null, stable = 0;
      var check = function () {
        var top = el && el.isConnected ? viewportRect(el).top : window.scrollY;
        if (lastTop !== null && Math.abs(top - lastTop) < 0.5) stable++;
        else stable = 0;
        lastTop = top;
        if (stable >= 2 || Date.now() > deadline) resolve();
        else requestFrame(check);
      };
      requestFrame(check);
    });
  }

  async function ensureVisible(el) {
    var r = viewportRect(el);
    var inView = r.bottom > 0 && r.top < window.innerHeight &&
      r.right > 0 && r.left < window.innerWidth &&
      r.top >= 0 && r.bottom <= window.innerHeight;
    if (inView) return;
    el.scrollIntoView({
      block: 'center', inline: 'center',
      behavior: Logic.scrollBehavior(reducedMotion())
    });
    await waitScrollSettle(el);
  }

  function clipHides(style) {
    var clip = String(style.clipPath || '');
    var inset = clip.match(/^inset\(([^)]+)\)$/);
    if (inset) {
      var vals = inset[1].trim().split(/\s+/).map(function (v) {
        var m = v.match(/^(-?[\d.]+)%$/);
        return m ? parseFloat(m[1]) : 0;
      });
      var top = vals[0] || 0;
      var right = vals.length > 1 ? vals[1] : top;
      var bottom = vals.length > 2 ? vals[2] : top;
      var left = vals.length > 3 ? vals[3] : right;
      if (top + bottom >= 100 || left + right >= 100) return true;
    }
    if (/^(circle|ellipse)\(\s*0(%|px)?[\s,)]/.test(clip)) return true;
    var legacy = String(style.clip || '');
    var rect = legacy.match(/^rect\(([^)]+)\)$/);
    if (rect) {
      var rawParts = rect[1].split(/[\s,]+/).filter(Boolean);
      if (rawParts.length === 4 &&
          rawParts.every(function (v) { return /^-?[\d.]+(px|%)?$/.test(v); })) {
        var parts = rawParts.map(function (v) { return parseFloat(v) || 0; });
        /* rect(top, right, bottom, left): zero height or zero
         * width clips the element away entirely. */
        if (parts[2] <= parts[0] || parts[1] <= parts[3]) return true;
      }
    }
    return false;
  }
  function transformCollapses(style) {
    var transform = String(style.transform || '');
    var m = transform.match(/^matrix\(([^)]+)\)$/);
    if (m) {
      var parts = m[1].split(',').map(Number);
      /* Determinant 0 = collapsed on an axis (scaleX(0)/scaleY(0));
       * a 90-degree rotation has determinant 1 and stays visible. */
      if (Math.abs(parts[0] * parts[3] - parts[1] * parts[2]) < 1e-9) return true;
    }
    var m3 = transform.match(/^matrix3d\(([^)]+)\)$/);
    if (m3) {
      var p3 = m3[1].split(',').map(Number);
      var colX = Math.abs(p3[0]) + Math.abs(p3[1]) + Math.abs(p3[2]);
      var colY = Math.abs(p3[4]) + Math.abs(p3[5]) + Math.abs(p3[6]);
      if (colX < 1e-9 || colY < 1e-9) return true;
    }
    if (/scale[XY]?\(\s*0\s*\)/.test(transform)) return true;
    return false;
  }
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.type === 'hidden') return false;
    /* Every ancestor across Shadow DOM hosts and same-origin iframes:
     * a display:none / clipped / scaleX(0) wrapper still hides the control. */
    var node = el;
    while (node && node !== document.documentElement) {
      if (node.inert) return false;
      if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return false;
      var view = (node.ownerDocument && node.ownerDocument.defaultView) || window;
      var style = view.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' ||
          style.visibility === 'collapse' || Number(style.opacity) === 0) return false;
      if (style.contentVisibility === 'hidden') return false;
      if (node === el && style.pointerEvents === 'none') return false;
      if (node.tagName && node.tagName.toLowerCase() === 'iframe') {
        var fr = node.getBoundingClientRect();
        if (fr.width === 0 && fr.height === 0) return false;
      }
      if (clipHides(style)) return false;
      if (transformCollapses(style)) return false;
      node = parentOrHost(node);
    }
    var r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    return true;
  }

  /* aria-describedby + fieldset legend context for classification. */
  function contextTextOf(el) {
    var parts = [];
    var describedby = el.getAttribute && el.getAttribute('aria-describedby');
    if (describedby) {
      describedby.split(/\s+/).forEach(function (id) {
        var n = findById(el, id);
        if (n) parts.push(n.innerText || n.textContent || '');
      });
    }
    var fieldset = deepClosest(el, 'fieldset');
    if (fieldset) {
      var legend = fieldset.querySelector('legend');
      if (legend) parts.push(legend.innerText || '');
      var flabel = fieldset.getAttribute && fieldset.getAttribute('aria-label');
      if (flabel) parts.push(flabel);
    }
    return Logic.cleanText(parts.join(' '), 1000);
  }

  /* Row/ancestor context (hash only) so identical buttons in
   * different rows get different fingerprints. */
  function ancestorContextHash(el) {
    var row = deepClosest(el, 'tr, li, [role="row"], [role="listitem"], article');
    if (!row) return '';
    return Logic.hashString(Logic.cleanText(row.innerText || row.textContent || '', 500));
  }

  function labelOf(el) {
    var aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria) return aria;
    var labelledby = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledby) {
      var parts = labelledby.split(/\s+/).map(function (id) {
        var n = findById(el, id);
        return n ? n.innerText : '';
      }).filter(Boolean);
      if (parts.length) return parts.join(' ');
    }
    if (el.labels && el.labels.length) return el.labels[0].innerText;
    if (el.id) {
      var lab = findLabelFor(el);
      if (lab) return lab.innerText;
    }
    if (el.placeholder) return el.placeholder;
    if (el.title) return el.title;
    if (el.alt) return el.alt;
    var tag = el.tagName.toLowerCase();
    if (tag === 'input' && /^(button|submit|reset)$/i.test(el.type || '') && el.value) return el.value;
    var text = (el.innerText || el.textContent || '').trim();
    if (text) return text;
    var hostLabel = shadowHostLabelOf(el);
    if (hostLabel) return hostLabel;
    return el.name || el.id || '';
  }

  /* Text alternative of a subtree (accName name-from-content):
   * visible text plus img alt, aria-hidden subtrees skipped
   * (unless this node is the aria-labelledby/describedby
   * target itself, where hidden text still names the control).
   * Field VALUES are never read here — a select's chosen
   * option or a text field's content is user/customer data,
   * not a name; only button-type input values (labels) count.
   * Bounded walk so a huge container cannot stall a snapshot. */
  function textAlternativeOf(node, referenced) {
    var parts = [];
    var budget = { nodes: 200 };
    var walk = function (n, isRoot) {
      if (!n || budget.nodes-- <= 0) return;
      if (n.nodeType === 3) {
        if (n.textContent && n.textContent.trim()) {
          parts.push(n.textContent);
        }
        return;
      }
      if (n.nodeType !== 1) return;
      if (!isRoot && n.getAttribute &&
          n.getAttribute('aria-hidden') === 'true') return;
      var tag = n.tagName.toLowerCase();
      if (tag === 'img') {
        if (n.alt) parts.push(n.alt);
        return;
      }
      if (tag === 'input') {
        var t = (n.type || '').toLowerCase();
        if (/^(button|submit|reset)$/.test(t) && n.value) {
          parts.push(n.value);
        } else if (t === 'image' && n.alt) parts.push(n.alt);
        return;
      }
      if (tag === 'select' || tag === 'textarea' ||
          tag === 'script' || tag === 'style') return;
      if (!isRoot && n.getAttribute && n.getAttribute('aria-label')) {
        parts.push(n.getAttribute('aria-label'));
        return;
      }
      var kids = n.childNodes || [];
      for (var i = 0; i < kids.length; i++) walk(kids[i], false);
    };
    walk(node, true);
    return Logic.cleanText(parts.join(' '), 300);
  }
  function referencedTextOf(el, attr) {
    var ids = el.getAttribute && el.getAttribute(attr);
    if (!ids) return [];
    return ids.split(/\s+/).filter(Boolean).slice(0, 8)
      .map(function (id) {
        var n = findById(el, id);
        if (!n) return '';
        return (n.getAttribute && n.getAttribute('aria-label')) ||
          textAlternativeOf(n, true);
      }).filter(Boolean);
  }
  function nativeLabelOf(el) {
    try {
      if (el.labels && el.labels.length) {
        return textAlternativeOf(el.labels[0], false);
      }
      if (el.id) {
        var lab = findLabelFor(el);
        if (lab) return textAlternativeOf(lab, false);
      }
      var tag = el.tagName.toLowerCase();
      if (tag === 'fieldset') {
        var legend = el.querySelector('legend');
        if (legend) return textAlternativeOf(legend, false);
      }
      if (tag === 'figure') {
        var cap = el.querySelector('figcaption');
        if (cap) return textAlternativeOf(cap, false);
      }
      if (tag === 'table') {
        var tcap = el.querySelector('caption');
        if (tcap) return textAlternativeOf(tcap, false);
      }
    } catch (e) {}
    return '';
  }
  /* Gather the DOM parts; Logic.computeAccessibleName applies
   * the accName precedence (clean-room, unit-tested). */
  function accessibleNameOf(el) {
    var tag = el.tagName.toLowerCase();
    var type = (el.type || '').toLowerCase();
    var parts = {
      tag: tag, type: type, role: roleOf(el),
      labelledby: referencedTextOf(el, 'aria-labelledby'),
      ariaLabel: el.getAttribute
        ? (el.getAttribute('aria-label') || '') : '',
      nativeLabel: nativeLabelOf(el),
      contentText: textAlternativeOf(el, false),
      alt: el.alt || '',
      altPresent: !!(el.hasAttribute && el.hasAttribute('alt')),
      value: tag === 'input' &&
          /^(button|submit|reset)$/.test(type) ? (el.value || '') : '',
      placeholder: el.placeholder || '',
      title: el.title || ''
    };
    var name = Logic.computeAccessibleName(parts);
    var desc = Logic.computeAccessibleDescription({
      describedby: referencedTextOf(el, 'aria-describedby'),
      ariaDescription: el.getAttribute
        ? (el.getAttribute('aria-description') || '') : '',
      title: el.title || ''
    }, name.source);
    return { name: name.name, source: name.source,
      description: desc.description };
  }
  function testIdOf(el) {
    if (!el.getAttribute) return '';
    return el.getAttribute('data-testid') ||
      el.getAttribute('data-test') ||
      el.getAttribute('data-cy') || '';
  }
  /* Selenium-style CSS path alternative locator: stable #id
   * stops the climb, otherwise tag + :nth-of-type segments,
   * max 6 levels. Class names are deliberately excluded
   * (volatile utility classes make brittle locators). */
  function cssPathOf(el) {
    try {
      var segments = [];
      var node = el;
      for (var depth = 0; node && node.nodeType === 1 && depth < 6;
          depth++) {
        var tag = node.tagName.toLowerCase();
        if (node.id && /^[\w.:-]+$/.test(node.id) &&
            Logic.digitCount(node.id) < 6) {
          segments.unshift(tag + '#' + node.id);
          break;
        }
        var seg = tag;
        var parent = node.parentElement;
        if (parent) {
          var sameTag = 0, index = 0;
          for (var i = 0; i < parent.children.length; i++) {
            if (parent.children[i].tagName === node.tagName) {
              sameTag++;
              if (parent.children[i] === node) index = sameTag;
            }
          }
          if (sameTag > 1) seg += ':nth-of-type(' + index + ')';
        }
        segments.unshift(seg);
        if (tag === 'body' || tag === 'html') break;
        node = parent;
      }
      return segments.join(' > ');
    } catch (e) { return ''; }
  }

  /* A control's OWN text/value/aria, never its <label>'s text:
   * labelOf() returns the labelling element first, so an innocent
   * "Go" label for a "Pay now" button (or a button whose value is
   * "Delete") would hide the real action. Text-field values are
   * never read here — only button/submit/reset/image values,
   * which are labels, not user data. */
  function ownTextOf(el) {
    var tag = el.tagName.toLowerCase();
    var type = (el.type || '').toLowerCase();
    if (tag === 'input' && /^(button|submit|reset|image)$/.test(type)) {
      return el.value || el.alt || '';
    }
    if (tag === 'select') {
      var sel = el.selectedOptions && el.selectedOptions[0];
      return sel ? (sel.text || '') : '';
    }
    if (tag === 'input' || tag === 'textarea') return '';
    return (el.innerText || el.textContent || '').trim();
  }
  function ownLabelPartsOf(el) {
    var parts = [];
    var own = ownTextOf(el);
    if (own) parts.push(own);
    var aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria && aria !== own) parts.push(aria);
    var labelledby = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledby) {
      labelledby.split(/\s+/).forEach(function (id) {
        var n = findById(el, id);
        if (n && (n.innerText || n.textContent)) parts.push(n.innerText || n.textContent);
      });
    }
    /* Placeholder/title/alt ALWAYS append beside own text/aria,
     * never only as a fallback: a "Go" button titled "Pay now", an
     * image alt "Delete" or a placeholder "Verification code"
     * must reach classification however innocent the visible
     * label is. Same for a labelled control (ownLabelOf below). */
    [el.placeholder, el.title, el.alt].forEach(function (extra) {
      if (extra && parts.indexOf(extra) === -1) parts.push(extra);
    });
    return parts;
  }
  function ownLabelOf(el) {
    return ownLabelPartsOf(el).join(' ');
  }

  function roleOf(el) {
    var explicit = el.getAttribute && el.getAttribute('role');
    /* Page-set role is untrusted text: allowlist it so it can
     * never inject fake lines into the model snapshot. */
    if (explicit) return Logic.sanitizeRole(explicit, el.tagName);
    var tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'label') return 'label';
    if (tag === 'input') {
      var t = (el.type || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'search') return 'searchbox';
      if (/^(button|submit|reset|image)$/.test(t)) return 'button';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return tag;
  }

  /* Button/span/label inside <a href>: clicking it also navigates
   * to the ancestor link, so the gate needs that href/target. */
  function ancestorLinkOf(el) {
    var a = (el.closest && el.closest('a[href]')) || deepClosest(el, 'a[href]');
    if (!a || a === el) return { href: '', target: '' };
    return {
      href: a.getAttribute('href') || '',
      target: a.getAttribute('target') || ''
    };
  }
  /* Submitter name=value (name=action value=delete): capture the
   * value only for action-like names, short and word-shaped. */
  function submitValueOf(el) {
    if (!/^(action|_method|method|op|operation|cmd|command|do|task)$/i
        .test(el.name || '')) return '';
    var v = el.getAttribute && el.getAttribute('value');
    if (!v || !/^[A-Za-z][A-Za-z0-9 _-]{0,40}$/.test(v)) return '';
    return v;
  }

  function formContextOf(el) {
    var form = el.form || (el.closest && el.closest('form')) || deepClosest(el, 'form');
    if (!form) return null;
    var label = '';
    var aria = form.getAttribute && form.getAttribute('aria-label');
    if (aria) label = aria;
    else {
      var legend = form.querySelector && form.querySelector('legend');
      if (legend) label = legend.innerText || '';
    }
    var defaultSubmit = form.querySelector
      ? form.querySelector('input[type="submit"], input[type="image"],' +
          'button[type="submit"], button:not([type])')
      : null;
    /* A password/OTP field anywhere in the form makes every field
     * value in it sensitive (show-password type=text included).
     * Hidden action fields decide what a GET form really does;
     * only a destructive vocab token is captured, never raw
     * hidden values (CSRF tokens stay in the page). */
    var hasPasswordField = false;
    var hiddenAction = '';
    try {
      hasPasswordField = !!form.querySelector(
        'input[type="password"], input[autocomplete="current-password"],' +
        'input[autocomplete="new-password"], input[autocomplete="one-time-code"],' +
        'input[name*="password" i], input[id*="password" i],' +
        'input[name*="passwd" i], input[name*="otp" i], input[name*="cvv" i]');
      /* Flipped sole field: remembered password-ness, or a
       * show/hide-password toggle in the form, still counts. */
      if (!hasPasswordField) {
        var formInputs = form.querySelectorAll('input');
        for (var pi = 0; pi < formInputs.length && pi < 200; pi++) {
          if (rememberPasswordLike(formInputs[pi])) {
            hasPasswordField = true;
            break;
          }
        }
      }
      if (!hasPasswordField) {
        var toggles = form.querySelectorAll(
          'button, [role="button"], input[type="button"]');
        for (var toi = 0; toi < toggles.length && toi < 30; toi++) {
          var tEl = toggles[toi];
          var tText = [tEl.getAttribute && tEl.getAttribute('aria-label'),
            tEl.title, tEl.innerText, tEl.value, tEl.id,
            typeof tEl.className === 'string' ? tEl.className : '']
            .join(' ');
          if (/(show|hide|reveal)[-_ ]?password|password[-_ ]?(toggle|visibility)|পাসওয়ার্ড (দেখান|দেখুন|লুকান|লুকুন)/i
              .test(tText)) {
            hasPasswordField = true;
            break;
          }
        }
      }
      var hidden = form.querySelectorAll('input[type="hidden"]');
      for (var hi = 0; hi < hidden.length && hi < 50 && !hiddenAction; hi++) {
        var hname = hidden[hi].name || '';
        var hval = hidden[hi].value || '';
        if (!/^(action|_method|method|op|operation|cmd|command|do|task)$/i
            .test(hname)) continue;
        var tokens = hval.replace(/([a-z])([A-Z])/g, '$1 $2')
          .toLowerCase().split(/[^a-z]+/).filter(Boolean);
        /* Compounds first (placeBid, startLive, clearAll,
         * changePassword, endMembership…): capturing only one
         * half ('live', 'all', 'password') would lose the
         * action. Only the vocab token is captured, never the
         * raw hidden value. */
        var compounds = ['placebid', 'makebid', 'submitbid', 'bidnow',
          'golive', 'startlive', 'startstreaming', 'clearall',
          'changepassword', 'endmembership', 'endsubscription',
          'stopsubscription', 'stopmembership', 'exitgroup',
          'movetotrash', 'emptytrash'];
        var joined = tokens.join('');
        for (var ci2 = 0; ci2 < compounds.length; ci2++) {
          if (joined.indexOf(compounds[ci2]) !== -1) {
            hiddenAction = compounds[ci2];
            break;
          }
        }
        var vocab = ['delete', 'remove', 'erase', 'destroy', 'pay',
          'payment', 'checkout', 'buy', 'purchase', 'cancel', 'transfer',
          'withdraw', 'subscribe', 'unsubscribe', 'deactivate', 'disable',
          'revoke', 'terminate', 'refund', 'charge', 'donate', 'send',
          'post', 'publish', 'confirm', 'approve', 'reject', 'block',
          'unfollow', 'logout', 'signout', 'update', 'put', 'patch',
          'trash', 'upgrade', 'renew', 'downgrade', 'unfriend', 'exit',
          'end', 'stop', 'bid', 'archive', 'report', 'ban', 'kick',
          'donation'];
        for (var ti = 0; !hiddenAction && ti < tokens.length; ti++) {
          if (vocab.indexOf(tokens[ti]) !== -1) { hiddenAction = tokens[ti]; break; }
        }
      }
    } catch (e) {}
    return {
      hasPasswordField: hasPasswordField,
      hiddenAction: hiddenAction,
      id: form.id || '',
      name: form.getAttribute ? (form.getAttribute('name') || '') : '',
      label: Logic.cleanText(label, 120),
      action: form.getAttribute ? (form.getAttribute('action') || '') : '',
      /* Implicit (Enter) submission uses the default button's
       * formaction, so capture it (and its presence/disabled
       * state) for the destination gate: type+submit is gated on
       * exactly the destination requestSubmit(defaultSubmitter)
       * will use. */
      defaultSubmitAction: defaultSubmit && defaultSubmit.getAttribute
        ? (defaultSubmit.getAttribute('formaction') || '') : '',
      defaultSubmitHasFormAction: !!(defaultSubmit && defaultSubmit.hasAttribute &&
        defaultSubmit.hasAttribute('formaction')),
      defaultSubmitFormMethodAttr: defaultSubmit && defaultSubmit.getAttribute
        ? (defaultSubmit.getAttribute('formmethod') || '') : '',
      defaultSubmitDisabled: !!(defaultSubmit && defaultSubmit.disabled),
      target: form.getAttribute ? (form.getAttribute('target') || '') : '',
      method: (form.getAttribute ? (form.getAttribute('method') || '') : '').toLowerCase()
    };
  }


  /* Nearest labelled container (form/dialog/section/nav) — the
   * indexed-DOM context that disambiguates duplicate labels. */
  function contextLabelOf(el) {
    try {
      var node = el.parentElement;
      for (var depth = 0; node && depth < 8; depth++) {
        var tag = (node.tagName || '').toLowerCase();
        if (/^(form|dialog|section|nav|fieldset)$/.test(tag) ||
            node.getAttribute && node.getAttribute('role') === 'dialog') {
          var lab = node.getAttribute && (node.getAttribute('aria-label') || '');
          if (!lab && tag === 'fieldset') {
            var leg = node.querySelector && node.querySelector('legend');
            lab = leg ? leg.textContent : '';
          }
          if (!lab) {
            var hd = node.querySelector &&
              node.querySelector('h1,h2,h3,legend');
            lab = hd ? hd.textContent : '';
          }
          lab = Logic.cleanText(lab || '', 60);
          if (lab) return lab;
          if (tag === 'form' || tag === 'dialog') return '';
        }
        node = node.parentElement;
      }
    } catch (e) {}
    return '';
  }

  function describe(el, ref, opts) {
    var light = !!(opts && opts.light);
    var tag = el.tagName.toLowerCase();
    var rect = viewportRect(el);
    var fold = rect.bottom < 0 ? 'above' : (rect.top > window.innerHeight ? 'below' : 'in');
    /* label is display-truncated; labelFull/ariaLabel/placeholder/name/id
     * stay untruncated for secret + consequential classification. */
    var fullLabel = labelOf(el);
    var ownText = ownTextOf(el);
    /* Append every own part (text/value/aria/labelledby plus
     * placeholder/title/alt) the labelling text does not already
     * carry, so labelFull classifies on all of them. */
    ownLabelPartsOf(el).forEach(function (part) {
      if (part && fullLabel.indexOf(part) === -1) {
        fullLabel = (fullLabel ? fullLabel + ' ' : '') + part;
      }
    });
    /* Accessible name/description join classification too: an
     * aria-description saying "Pay now" behind an innocent
     * visible label must reach the consequential/secret gates. */
    var acc = accessibleNameOf(el);
    [acc.name, acc.description].forEach(function (part) {
      if (part && fullLabel.indexOf(part) === -1) {
        fullLabel = (fullLabel ? fullLabel + ' ' : '') + part;
      }
    });
    var formContext = formContextOf(el);
    var ancestorLink = ancestorLinkOf(el);
    var info = {
      ref: ref,
      tag: tag,
      type: (el.type || '').toLowerCase(),
      role: roleOf(el),
      label: Logic.cleanText(fullLabel, Logic.MAX_LABEL),
      labelFull: Logic.cleanText(fullLabel, 10000), /* classification: untruncated, cap high */
      /* Raw attribute text for classification; label/labelFull
       * are whitespace-collapsed and Logic.formatSnapshot escapes
       * quoted fields, so aria/title text cannot forge lines. */
      ariaLabel: el.getAttribute ? (el.getAttribute('aria-label') || '') : '',
      accName: Logic.cleanText(acc.name, 300),
      accNameSource: acc.source,
      accDescription: Logic.cleanText(acc.description, 300),
      testId: Logic.cleanText(testIdOf(el), 120),
      cssPath: light ? '' : cssPathOf(el),
      required: !!(el.required ||
        (el.getAttribute && el.getAttribute('aria-required') === 'true')),
      readOnly: !!(el.readOnly ||
        (el.getAttribute && el.getAttribute('aria-readonly') === 'true')),
      level: (function () {
        var m = /^h([1-6])$/.exec(tag);
        if (m) return +m[1];
        var al = el.getAttribute && el.getAttribute('aria-level');
        var n = parseInt(al, 10);
        return n >= 1 && n <= 6 ? n : undefined;
      })(),
      placeholder: el.placeholder || '',
      title: el.title || '',
      alt: el.alt || '',
      id: el.id || '',
      name: el.name || '',
      /* className is a classification signal (robot-check,
       * verify-code, delete-btn); never shown to the model. */
      className: typeof el.className === 'string' ? Logic.cleanText(el.className, 500) : '',
      maxLength: typeof el.maxLength === 'number' && el.maxLength > 0 ? el.maxLength : undefined,
      autocomplete: el.getAttribute ? (el.getAttribute('autocomplete') || '') : '',
      inputMode: el.getAttribute ? (el.getAttribute('inputmode') || '') : '',
      href: tag === 'a' ? (el.getAttribute('href') || '') : '',
      ancestorHref: ancestorLink.href,
      ancestorTargetAttr: ancestorLink.target,
      passwordLike: rememberPasswordLike(el),
      submitValue: submitValueOf(el),
      targetAttr: el.getAttribute ? (el.getAttribute('target') || '') : '',
      contextText: contextTextOf(el),
      contextLabel: contextLabelOf(el),
      contextHash: light ? '' : ancestorContextHash(el),
      formContext: formContext,
      formAction: formContext ? formContext.action : '',
      formActionAttr: el.getAttribute ? (el.getAttribute('formaction') || '') : '',
      hasFormActionAttr: !!(el.hasAttribute && el.hasAttribute('formaction')),
      formTargetAttr: el.getAttribute ? (el.getAttribute('formtarget') || '') : '',
      formMethodAttr: el.getAttribute ? (el.getAttribute('formmethod') || '') : '',
      disabled: !!(el.disabled || el.getAttribute && el.getAttribute('aria-disabled') === 'true'),
      checked: !!(el.checked || (el.getAttribute && el.getAttribute('aria-checked') === 'true')),
      selected: !!(el.selected || (el.getAttribute && el.getAttribute('aria-selected') === 'true')),
      expanded: el.getAttribute && el.hasAttribute('aria-expanded')
        ? el.getAttribute('aria-expanded') === 'true' : undefined,
      pressed: !!(el.getAttribute && el.getAttribute('aria-pressed') === 'true'),
      invalid: !!(el.getAttribute && el.getAttribute('aria-invalid') === 'true'),
      inSameOriginFrame: el.ownerDocument !== document,
      focused: deepActiveElement(el.ownerDocument) === el,
      fold: fold,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
    };
    /* label[for] (or a wrapping label) activates its labelled
     * control: capture that control's type/formaction/form action
     * so a label for a non-default submit is gated on the submit's
     * actual destination, and a label for a secret field is gated
     * as secret. No values are captured. */
    if (tag === 'label') {
      var control = el.control ||
        (el.htmlFor ? findById(el, el.htmlFor) : null) ||
        (el.querySelector ? el.querySelector('input, button, select, textarea') : null);
      if (control && control !== el) {
        var controlOwnLabel = ownLabelOf(control);
        var controlAncestor = ancestorLinkOf(control);
        info.labelledControl = {
          ancestorHref: controlAncestor.href,
          ancestorTargetAttr: controlAncestor.target,
          passwordLike: rememberPasswordLike(control),
          submitValue: submitValueOf(control),
          tag: control.tagName.toLowerCase(),
          type: (control.type || '').toLowerCase(),
          role: roleOf(control),
          id: control.id || '',
          name: control.name || '',
          className: typeof control.className === 'string' ? control.className : '',
          /* Own text/value/aria, untruncated like labelFull: the
           * outer label's innocent text must not mask a Pay/Delete/
           * Verify control, however long its real label is. */
          label: Logic.cleanText(controlOwnLabel, Logic.MAX_LABEL),
          labelFull: Logic.cleanText(controlOwnLabel, 10000),
          contextText: contextTextOf(control),
          formContext: formContextOf(control),
          maxLength: typeof control.maxLength === 'number' && control.maxLength > 0
            ? control.maxLength : undefined,
          inputMode: control.getAttribute ? (control.getAttribute('inputmode') || '') : '',
          ariaLabel: control.getAttribute ? (control.getAttribute('aria-label') || '') : '',
          placeholder: control.placeholder || '',
          title: control.title || '',
          alt: control.alt || '',
          autocomplete: control.getAttribute ? (control.getAttribute('autocomplete') || '') : '',
          formActionAttr: control.getAttribute ? (control.getAttribute('formaction') || '') : '',
          hasFormActionAttr: !!(control.hasAttribute && control.hasAttribute('formaction')),
          formAction: control.form && control.form.getAttribute
            ? (control.form.getAttribute('action') || '') : '',
          /* The labelled control's formtarget (else its form's
           * target) decides which window a label click opens. */
          formTargetAttr: control.getAttribute ? (control.getAttribute('formtarget') || '') : '',
          formMethodAttr: control.getAttribute ? (control.getAttribute('formmethod') || '') : '',
          targetAttr: control.getAttribute ? (control.getAttribute('target') || '') : '',
          formTarget: control.form && control.form.getAttribute
            ? (control.form.getAttribute('target') || '') : ''
        };
      }
    }
    info.secret = Logic.isSecretElement(info);
    info.sensitiveValue = Logic.isSensitiveValueElement(info);
    info.shopFilled = !!(el.getAttribute && el.getAttribute('data-ba-shop-filled'));
    if (info.shopFilled) { info.selected = false; info.checked = false; }
    /* Boolean-only value presence (never the value): the safety
     * scan nulls raw values, and customer detection still needs
     * to know a personal field beyond the ref cap is filled.
     * Choice fields count only when checked; a select counts
     * only on a non-placeholder chosen option. */
    info.valid = (info.secret || info.sensitiveValue) ? undefined
      : (el.validity ? !!el.validity.valid : undefined);
    info.hasValue = (function () {
      /* Secret/sensitive values are never read, not even for a
       * filled boolean. */
      if (info.secret || info.sensitiveValue) return false;
      try {
        var t = (el.type || '').toLowerCase();
        if (t === 'checkbox' || t === 'radio' ||
            info.role === 'checkbox' || info.role === 'radio' ||
            info.role === 'switch') return info.checked === true;
        if (tag === 'select') {
          var sel = el.selectedOptions && el.selectedOptions[0];
          var txt = sel ? String(sel.text || sel.value || '').trim() : '';
          return txt !== '' &&
            !/^\s*(select|choose|please select|বেছে নিন|--)/i.test(txt);
        }
        if (tag === 'input' || tag === 'textarea') {
          return String(el.value || '').trim() !== '';
        }
        if (el.isContentEditable) {
          return String(el.innerText || '').trim() !== '';
        }
      } catch (e) {}
      return false;
    })();
    if (!light && tag === 'select' && el.options) {
      info.options = Array.prototype.slice.call(el.options, 0, 20).map(function (o) {
        /* valueHash (never the value) so an option-value change
         * with identical text still changes the fingerprint.
         * Shop-filled select: the chosen option IS customer data
         * (district/gender/religion...), so selected is stripped. */
        return { label: Logic.cleanText(o.text || o.value || '', 60),
          selected: !!o.selected && !info.shopFilled,
          valueHash: Logic.hashString(o.value || '') };
      });
      /* optionsHash covers ALL options (incremental hash, values
       * only as hashes), not just the 20 shown: an option past
       * the cap changing must still change the fingerprint. */
      var optionsHash = '';
      for (var oi = 0; oi < el.options.length; oi++) {
        var opt = el.options[oi];
        optionsHash = Logic.hashString(optionsHash + '|' +
          Logic.cleanText(opt.text || opt.value || '', 200) + '|' +
          Logic.hashString(opt.value || '') + (opt.selected ? '*' : ''));
      }
      info.optionsHash = optionsHash;
      info.optionsCount = el.options.length;
    }
    if (info.secret || info.sensitiveValue || info.type === 'file' || info.shopFilled) info.value = null; /* shop-filled customer values never reach model */
    else if (tag === 'input' || tag === 'textarea' || tag === 'select') info.value = el.value || '';
    else if (el.isContentEditable) info.value = Logic.cleanText(el.innerText || '', 40);
    info.fingerprint = Logic.fingerprint(info);
    return info;
  }

  var CAPTCHA_SELECTOR = '.g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey],' +
      'div[class*="recaptcha"], div[class*="turnstile"], div[class*="hcaptcha"],' +
      '[id*="notrobot" i], [name*="notrobot" i],' +
      '[id*="robot-check" i], [name*="robot-check" i],' +
      '[id*="robotcheck" i], [name*="robotcheck" i],' +
      '[id*="not-robot" i], [name*="not-robot" i], [class*="not-robot" i],' +
      '[id*="not_robot" i], [name*="not_robot" i], [class*="not_robot" i],' +
      '[id*="verifyhuman" i], [name*="verifyhuman" i], [class*="verifyhuman" i],' +
      '[id*="humanverify" i], [name*="humanverify" i], [class*="humanverify" i],' +
      '[id*="verify-human" i], [name*="verify-human" i], [class*="verify-human" i],' +
      '[id*="human-verify" i], [name*="human-verify" i], [class*="human-verify" i],' +
      '[id*="humancheck" i], [name*="humancheck" i], [class*="humancheck" i],' +
      '[id*="human-check" i], [name*="human-check" i], [class*="human-check" i],' +
      '[id*="human_check" i], [name*="human_check" i], [class*="human_check" i],' +
      '[id*="checkhuman" i], [name*="checkhuman" i], [class*="checkhuman" i],' +
      '[id*="check-human" i], [name*="check-human" i], [class*="check-human" i],' +
      '[id*="check_human" i], [name*="check_human" i], [class*="check_human" i],' +
      '[id*="botcheck" i], [name*="botcheck" i], [class*="botcheck" i],' +
      '[id*="bot-check" i], [name*="bot-check" i], [class*="bot-check" i],' +
      '[id*="bot_check" i], [name*="bot_check" i], [class*="bot_check" i],' +
      '[id*="notabot" i], [name*="notabot" i], [class*="notabot" i],' +
      '[id*="not-a-bot" i], [name*="not-a-bot" i], [class*="not-a-bot" i],' +
      '[id*="not_a_bot" i], [name*="not_a_bot" i], [class*="not_a_bot" i],' +
      '[id*="ishuman" i], [name*="ishuman" i], [class*="ishuman" i],' +
      '[id*="is-human" i], [name*="is-human" i], [class*="is-human" i],' +
      '[id*="is_human" i], [name*="is_human" i], [class*="is_human" i]';

  /* Safety inside open shadow roots and same-origin iframes:
   * querySelectorAll on the document never sees those fields, so
   * a password/OTP/payment field there was invisible to the pause
   * gate. Bounded walk (roots/elements/time); truncation pauses
   * instead of guessing. Closed shadow roots cannot be inspected
   * from a content script at all. Descriptors carry no values. */
  function nestedVisible(el) {
    try {
      var view = el.ownerDocument && el.ownerDocument.defaultView;
      if (!view) return true;
      var style = view.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' ||
          Number(style.opacity) === 0) return false;
      var r = el.getBoundingClientRect();
      return !(r.width === 0 && r.height === 0);
    } catch (e) { return true; }
  }
  function nestedFieldInfo(el) {
    var tag = el.tagName.toLowerCase();
    var label = '';
    try {
      label = (el.getAttribute && el.getAttribute('aria-label')) ||
        (el.labels && el.labels[0] && el.labels[0].innerText) ||
        el.placeholder || el.title || el.alt || el.name || el.id || '';
    } catch (e) {}
    var fieldset = el.closest && el.closest('fieldset');
    var legend = fieldset && fieldset.querySelector
      ? fieldset.querySelector('legend') : null;
    var ancestor = ancestorLinkOf(el);
    var info = {
      ref: 0, tag: tag, type: (el.type || '').toLowerCase(),
      role: roleOf(el),
      label: Logic.cleanText(label, Logic.MAX_LABEL),
      labelFull: Logic.cleanText(label, 10000),
      ariaLabel: Logic.cleanText(el.getAttribute ? (el.getAttribute('aria-label') || '') : '', 10000),
      placeholder: Logic.cleanText(el.placeholder || '', 1000),
      title: Logic.cleanText(el.title || '', 1000),
      alt: Logic.cleanText(el.alt || '', 1000),
      id: Logic.cleanText(el.id || '', 200),
      name: Logic.cleanText(el.name || '', 200),
      className: typeof el.className === 'string' ? Logic.cleanText(el.className, 500) : '',
      maxLength: typeof el.maxLength === 'number' && el.maxLength > 0 ? el.maxLength : undefined,
      autocomplete: el.getAttribute ? (el.getAttribute('autocomplete') || '') : '',
      inputMode: el.getAttribute ? (el.getAttribute('inputmode') || '') : '',
      href: tag === 'a' ? (el.getAttribute('href') || '') : '',
      ancestorHref: ancestor.href, ancestorTargetAttr: ancestor.target,
      passwordLike: rememberPasswordLike(el),
      contextText: Logic.cleanText(legend ? (legend.innerText || '') : '', 1000),
      formContext: formContextOf(el),
      /* Checked state + boolean-only value presence so a checked
       * gender/religion radio or a filled phone field inside a
       * shadow root / same-origin iframe still trips customer
       * detection; the raw value itself never leaves. */
      checked: !!(el.checked ||
        (el.getAttribute && el.getAttribute('aria-checked') === 'true')),
      hasValue: false,
      value: null
    };
    info.secret = Logic.isSecretElement(info);
    info.sensitiveValue = Logic.isSensitiveValueElement(info);
    /* Boolean-only presence, computed AFTER secret
     * classification so a secret/sensitive value is never read. */
    info.hasValue = (function () {
      if (info.secret || info.sensitiveValue) return false;
      try {
        var t = (el.type || '').toLowerCase();
        if (t === 'checkbox' || t === 'radio') return !!el.checked;
        if (tag === 'select') {
          var sel = el.selectedOptions && el.selectedOptions[0];
          var txt = sel ? String(sel.text || sel.value || '').trim() : '';
          return txt !== '' &&
            !/^\s*(select|choose|please select|বেছে নিন|--)/i.test(txt);
        }
        if (tag === 'input' || tag === 'textarea') {
          return String(el.value || '').trim() !== '';
        }
        if (el.isContentEditable) {
          return String(el.innerText || '').trim() !== '';
        }
      } catch (e) {}
      return false;
    })();
    info.shopFilled = !!(el.getAttribute && el.getAttribute('data-ba-shop-filled'));
    info.fingerprint = Logic.fingerprint(info);
    return info;
  }
  function collectNestedSafety() {
    var out = { elements: [], captcha: [], iframes: [], truncated: false };
    var start = Date.now();
    var queue = [];
    var scanned = 0;
    var enqueueRoot = function (root, depth) {
      if (root && depth <= 4 && queue.length < 50) {
        queue.push({ root: root, depth: depth });
      } else if (root) out.truncated = true;
    };
    /* Discover shadow hosts + iframes in a root (bounded). */
    var discover = function (root, depth) {
      var all;
      try { all = root.querySelectorAll('*'); } catch (e) { return; }
      for (var i = 0; i < all.length; i++) {
        /* Time cap only for ordinary nodes: a big page (>3000
         * plain nodes, no shadow/iframe) must not truncate and
         * pause. Only shadow hosts / iframes count toward the
         * scanned cap. */
        if (i % 50 === 49 && Date.now() - start > 250) {
          out.truncated = true;
          return;
        }
        var node = all[i];
        if (node === cursor.host || node === mini.host) continue;
        var isFrame = !!(node.tagName &&
          node.tagName.toLowerCase() === 'iframe');
        if (node.shadowRoot || isFrame) {
          scanned++;
          if (scanned >= 3000) {
            out.truncated = true;
            return;
          }
        }
        if (node.shadowRoot) enqueueRoot(node.shadowRoot, depth + 1);
        if (isFrame) {
          var cross = false;
          var doc = null;
          try { doc = node.contentDocument; if (!doc) cross = true; }
          catch (e) { cross = true; }
          if (depth > 0 || root !== document) {
            var r = node.getBoundingClientRect();
            out.iframes.push({
              src: node.getAttribute('src') || '', title: node.title || '',
              crossOrigin: cross,
              visible: r.width > 0 && r.height > 0 && nestedVisible(node)
            });
          }
          if (!cross && doc) enqueueRoot(doc, depth + 1);
        }
      }
    };
    discover(document, 0);
    while (queue.length) {
      if (Date.now() - start > 400) { out.truncated = true; break; }
      var item = queue.shift();
      var root = item.root;
      try {
        var fields = root.querySelectorAll(
          'input, textarea, select, [role="textbox"], [role="searchbox"],' +
          '[role="checkbox"], [role="radio"], [role="switch"],' +
          '[contenteditable="true"], [contenteditable=""],' +
          '[contenteditable="plaintext-only"]');
        for (var f = 0; f < fields.length && f < 500; f++) {
          if (fields[f].type === 'hidden') continue;
          if (!nestedVisible(fields[f])) continue;
          out.elements.push(nestedFieldInfo(fields[f]));
        }
        if (fields.length > 500) out.truncated = true;
        var caps = root.querySelectorAll(CAPTCHA_SELECTOR);
        for (var c = 0; c < caps.length && c < 10; c++) {
          out.captcha.push({
            tag: caps[c].tagName.toLowerCase(),
            className: String(caps[c].className || ''),
            id: caps[c].id || '', name: caps[c].name || '',
            title: caps[c].title || '', alt: caps[c].alt || '',
            placeholder: caps[c].placeholder || '',
            ariaLabel: caps[c].getAttribute
              ? (caps[c].getAttribute('aria-label') || '') : '',
            dataSitekey: !!(caps[c].getAttribute &&
              caps[c].getAttribute('data-sitekey')),
            visible: nestedVisible(caps[c])
          });
        }
      } catch (e) {}
      discover(root, item.depth);
    }
    return out;
  }

  function findDialogs() {
    var selector = 'dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"]';
    var out = [];
    var seen = new Set();
    try {
      var top = document.querySelectorAll(selector);
      for (var i = 0; i < top.length; i++) {
        if (!seen.has(top[i])) { seen.add(top[i]); out.push(top[i]); }
      }
    } catch (e) {}
    /* Also catch modal dialogs hosted inside open shadow roots (bounded). */
    try {
      var hosts = document.querySelectorAll('*');
      var checked = 0;
      for (var h = 0; h < hosts.length && checked < 40 && h < 4000; h++) {
        var sr = hosts[h].shadowRoot;
        if (!sr || isOverlayNode(hosts[h])) continue;
        checked++;
        var nestedDialogs = sr.querySelectorAll(selector);
        for (var d = 0; d < nestedDialogs.length; d++) {
          if (!seen.has(nestedDialogs[d])) { seen.add(nestedDialogs[d]); out.push(nestedDialogs[d]); }
        }
      }
    } catch (e) {}
    return out;
  }

  function collectDeepInteractive(startRoot, opts) {
    var selector = (opts && opts.selector) || SELECTOR;
    var maxMatched = (opts && opts.maxMatched) || 3000;
    var maxVisited = (opts && opts.maxVisited) || 15000;
    var maxMs = (opts && opts.maxMs) || 400;
    var maxDepth = (opts && opts.maxDepth) || 6;
    var start = Date.now();
    var out = [];
    var seen = new Set();
    var openRoots = [];
    var visitedRoots = new Set();
    var truncated = false;
    var visited = 0;

    var walk = function (root, depth) {
      if (!root || truncated || depth > maxDepth || visitedRoots.has(root)) return;
      visitedRoots.add(root);
      if (root !== document && root !== document.body && root !== startRoot) {
        openRoots.push(root);
      }
      try {
        if (root.matches && !isOverlayNode(root) && root.matches(selector) && !seen.has(root)) {
          seen.add(root);
          out.push(root);
        }
      } catch (e) {}
      var all;
      try { all = root.querySelectorAll('*'); } catch (e) { return; }
      for (var i = 0; i < all.length; i++) {
        visited++;
        if (out.length >= maxMatched || visited >= maxVisited ||
            (i % 50 === 49 && Date.now() - start > maxMs)) {
          truncated = true;
          return;
        }
        var node = all[i];
        if (isOverlayNode(node)) continue;
        try {
          if (node.matches && node.matches(selector) && !seen.has(node)) {
            seen.add(node);
            out.push(node);
          }
        } catch (e) {}
        if (node.shadowRoot) {
          walk(node.shadowRoot, depth + 1);
          if (truncated) return;
        }
        if (node.tagName && node.tagName.toLowerCase() === 'iframe') {
          var fdoc = null;
          try { fdoc = node.contentDocument; } catch (e) { fdoc = null; }
          if (fdoc && fdoc.body && isVisible(node)) {
            walk(fdoc.body, depth + 1);
            if (truncated) return;
          }
        }
      }
    };
    walk(startRoot, 0);
    return { nodes: out, openRoots: openRoots, truncated: truncated, visited: visited };
  }

  function isHiddenInjectionNode(el) {
    if (!el || el.nodeType !== 1 || isOverlayNode(el)) return true;
    try {
      var view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var st = view.getComputedStyle(el);
      if (!st) return false;
      if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return true;
      var op = parseFloat(st.opacity);
      if (isFinite(op) && op <= 0.01) return true;
      var fs = parseFloat(st.fontSize);
      if (isFinite(fs) && fs < 2) return true;
      var ti = parseFloat(st.textIndent);
      if (isFinite(ti) && Math.abs(ti) >= 500) return true;
      if (st.color && st.backgroundColor &&
          st.color === st.backgroundColor &&
          st.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
          st.backgroundColor !== 'transparent') return true;
      if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return true;
    } catch (e) {}
    return false;
  }

  function extractCleanExcerpt(rootEl, maxLen) {
    if (!rootEl) return { text: '', pruned: 0 };
    var parts = [];
    var total = 0;
    var pruned = 0;
    try {
      var doc = rootEl.ownerDocument || document;
      var walker = doc.createTreeWalker(
        rootEl,
        typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4,
        null
      );
      var tn;
      var steps = 0;
      while ((tn = walker.nextNode()) && total < maxLen && steps < 4000) {
        steps++;
        var p = tn.parentElement;
        if (!p || isOverlayNode(p)) continue;
        var pt = (p.tagName || '').toUpperCase();
        if (pt === 'STYLE' || pt === 'SCRIPT' || pt === 'TEMPLATE' || pt === 'NOSCRIPT') continue;
        var s = (tn.nodeValue || '').replace(/\s+/g, ' ').trim();
        if (s.length < 2) continue;
        if (isHiddenInjectionNode(p)) {
          pruned++;
          continue;
        }
        parts.push(s);
        total += s.length + 1;
      }
    } catch (e) {
      return { text: Logic.cleanText((rootEl.innerText || '').slice(0, 20000), maxLen), pruned: pruned };
    }
    return { text: Logic.cleanText(parts.join(' '), maxLen), pruned: pruned };
  }

  function shadowTextSnippet(openRoots, maxLen) {
    if (!openRoots || !openRoots.length) return '';
    var parts = [];
    var total = 0;
    for (var ri = 0; ri < openRoots.length && total < maxLen; ri++) {
      var sr = openRoots[ri];
      try {
        var doc = (sr.host && sr.host.ownerDocument) || sr.ownerDocument || document;
        var rootEl = sr.host ? sr : (sr.body || sr);
        if (sr.host && (!sr.host.isConnected || isOverlayNode(sr.host))) continue;
        var walker = doc.createTreeWalker(
          rootEl,
          typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4,
          null
        );
        var tn;
        while ((tn = walker.nextNode()) && total < maxLen) {
          var p = tn.parentElement;
          if (!p) continue;
          var pt = (p.tagName || '').toUpperCase();
          if (pt === 'STYLE' || pt === 'SCRIPT' || pt === 'TEMPLATE' || pt === 'NOSCRIPT') continue;
          var s = (tn.nodeValue || '').replace(/\s+/g, ' ').trim();
          if (s.length < 2) continue;
          if (isHiddenInjectionNode(p)) continue;
          parts.push(s);
          total += s.length + 1;
        }
      } catch (e) {}
    }
    return Logic.cleanText(parts.join(' '), maxLen);
  }

  /* rrweb-style mutation summary between snapshots: COUNTS
   * and allowlisted attribute names only — never text, never
   * attribute values, never node names — so the delta the
   * model sees cannot carry a customer value. Our own overlay
   * hosts are identity-excluded. The buffer is bounded; a
   * mutation storm sets truncated instead of growing. */
  var MUTATION_ATTR_ALLOWLIST = ['class', 'disabled', 'checked',
    'selected', 'hidden', 'aria-expanded', 'aria-checked',
    'aria-selected', 'aria-pressed', 'aria-disabled',
    'aria-hidden', 'open', 'value'];
  function emptyMutationSummary() {
    return { addedNodes: 0, removedNodes: 0, attributeChanges: 0,
      attributes: {}, textChanges: 0, truncated: false };
  }
  function ensureMutationObserver() {
    if (state.mutationObserver ||
        typeof MutationObserver !== 'function' ||
        !document.documentElement) return;
    if (!state.mutationSummary) {
      state.mutationSummary = emptyMutationSummary();
    }
    try {
      state.mutationObserver = new MutationObserver(function (records) {
        var sum = state.mutationSummary;
        if (!sum) return;
        for (var i = 0; i < records.length; i++) {
          var rec = records[i];
          if (rec.target && rec.target.nodeType === 1 &&
              isOverlayNode(rec.target)) continue;
          if (sum.addedNodes + sum.removedNodes +
              sum.attributeChanges + sum.textChanges > 10000) {
            sum.truncated = true;
            continue;
          }
          if (rec.type === 'childList') {
            sum.addedNodes += rec.addedNodes
              ? rec.addedNodes.length : 0;
            sum.removedNodes += rec.removedNodes
              ? rec.removedNodes.length : 0;
          } else if (rec.type === 'attributes') {
            if (MUTATION_ATTR_ALLOWLIST.indexOf(rec.attributeName) !== -1) {
              sum.attributeChanges++;
              sum.attributes[rec.attributeName] =
                (sum.attributes[rec.attributeName] || 0) + 1;
            }
          } else if (rec.type === 'characterData') {
            sum.textChanges++;
          }
        }
      });
      state.mutationObserver.observe(document.documentElement, {
        childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: MUTATION_ATTR_ALLOWLIST
      });
    } catch (e) { state.mutationObserver = null; }
  }
  /* Drain the summary accumulated since the previous snapshot
   * and start a fresh window. First snapshot: no window yet. */
  function drainMutationSummary() {
    var hadObserver = !!state.mutationObserver;
    ensureMutationObserver();
    var sum = hadObserver ? state.mutationSummary : null;
    state.mutationSummary = emptyMutationSummary();
    return sum;
  }


  /* ---------- handover auto-resume probe + watcher ----------
   * Boolean/count signals only. Password/OTP/PIN values are
   * never read; the CAPTCHA token contributes a filled/not
   * boolean and its value is never stored or sent. Page text
   * is scanned locally for success/txn/failure booleans — the
   * text and any transaction number never leave this script,
   * so customer masking is preserved. */
  function collectHandoverProbe() {
    var probe = {
      captchaTokenFilled: false, requiredTotal: 0, requiredValid: 0,
      uploadProgress: null, uploadPreview: false,
      uploadFileChosen: false, successText: false,
      txnPresent: false, failureText: false,
      profilePresent: false, logoutPresent: false
    };
    try {
      var tokenEls = document.querySelectorAll(
        'textarea[name="g-recaptcha-response"],' +
        'input[name="g-recaptcha-response"],' +
        'textarea[name="h-captcha-response"],' +
        'input[name="h-captcha-response"],' +
        'input[name="cf-turnstile-response"],' +
        'textarea[name="cf-turnstile-response"]');
      for (var ti = 0; ti < tokenEls.length; ti++) {
        /* Filled boolean only: length check, value discarded. */
        if (tokenEls[ti].value && tokenEls[ti].value.length > 0) {
          probe.captchaTokenFilled = true;
          break;
        }
      }
    } catch (e) {}
    try {
      var fields = document.querySelectorAll(
        'input[required], textarea[required], select[required],' +
        '[aria-required="true"]');
      for (var fi = 0; fi < fields.length && fi < 500; fi++) {
        var fel = fields[fi];
        if (isOverlayNode(fel) || !isVisible(fel)) continue;
        var ftype = String(fel.type || '').toLowerCase();
        if (ftype === 'file' || ftype === 'hidden') continue;
        /* Secret fields never count and are never inspected. */
        var finfo = { tag: fel.tagName.toLowerCase(), type: ftype,
          name: fel.name || '', id: fel.id || '',
          autocomplete: fel.getAttribute ? (fel.getAttribute('autocomplete') || '') : '',
          placeholder: fel.placeholder || '',
          ariaLabel: fel.getAttribute ? (fel.getAttribute('aria-label') || '') : '',
          label: '' };
        if (Logic.isSecretElement(finfo)) continue;
        probe.requiredTotal += 1;
        var valid = false;
        try {
          valid = fel.validity ? !!fel.validity.valid
            : String(fel.value || '').trim() !== '';
        } catch (ve) { valid = false; }
        if (valid) probe.requiredValid += 1;
      }
    } catch (e) {}
    try {
      var bars = document.querySelectorAll(
        'progress, [role="progressbar"]');
      for (var bi = 0; bi < bars.length && bi < 50; bi++) {
        var bar = bars[bi];
        if (isOverlayNode(bar) || !isVisible(bar)) continue;
        var pct = null;
        var now = bar.getAttribute ? bar.getAttribute('aria-valuenow') : null;
        var max = bar.getAttribute ? bar.getAttribute('aria-valuemax') : null;
        if (now != null && Number(max) > 0) {
          pct = Number(now) / Number(max) * 100;
        } else if (typeof bar.value === 'number' &&
            typeof bar.max === 'number' && bar.max > 0) {
          pct = bar.value / bar.max * 100;
        }
        if (pct != null && isFinite(pct)) {
          pct = Math.max(0, Math.min(100, Math.round(pct)));
          if (probe.uploadProgress == null || pct > probe.uploadProgress) {
            probe.uploadProgress = pct;
          }
        }
      }
      /* Text "100%" only in an upload/progress context. */
      if (probe.uploadProgress == null || probe.uploadProgress < 100) {
        var ctxEls = document.querySelectorAll(
          '[class*="upload" i], [class*="progress" i], [id*="upload" i]');
        for (var ci = 0; ci < ctxEls.length && ci < 100; ci++) {
          if (isOverlayNode(ctxEls[ci]) || !isVisible(ctxEls[ci])) continue;
          var m = /(\d{1,3})\s*%/.exec(
            String(ctxEls[ci].innerText || '').slice(0, 300));
          if (m) {
            var p2 = Math.min(100, Number(m[1]));
            if (probe.uploadProgress == null || p2 > probe.uploadProgress) {
              probe.uploadProgress = p2;
            }
          }
        }
      }
      var previews = document.querySelectorAll(
        'img[class*="preview" i], img[class*="thumb" i],' +
        'video[class*="preview" i], canvas[class*="preview" i],' +
        '[class*="upload-preview" i], [class*="file-preview" i],' +
        'img[src^="blob:"]');
      for (var pi = 0; pi < previews.length && pi < 50; pi++) {
        if (!isOverlayNode(previews[pi]) && isVisible(previews[pi])) {
          probe.uploadPreview = true;
          break;
        }
      }
      var fileInputs = document.querySelectorAll('input[type="file"]');
      for (var ui = 0; ui < fileInputs.length; ui++) {
        /* Chosen boolean only: file names never read/sent. */
        if (fileInputs[ui].files && fileInputs[ui].files.length > 0) {
          probe.uploadFileChosen = true;
          break;
        }
      }
    } catch (e) {}
    try {
      /* Full-text scan only where payment success could appear
       * (or while watching): ordinary snapshots stay cheap.
       * Booleans only either way. */
      var payish = /(checkout|payment|pay|order|billing|success|complete|thank|receipt|confirm)/i
        .test(location.pathname + ' ' + (document.title || ''));
      var text = (payish || handoverWatch) && document.body
        ? String(document.body.innerText || '').slice(0, 60000) : '';
      var snapLike = { url: location.href, title: document.title || '',
        excerpt: text, elements: [], handover: {} };
      var textProbe = Logic.handoverProbe(snapLike);
      probe.successText = textProbe.successText;
      probe.txnPresent = textProbe.txnPresent;
      probe.failureText = textProbe.failureText;
    } catch (e) {}
    return probe;
  }

  var handoverWatch = null;
  /* Runtime-only: handover evaluations never go to the page
   * via the CustomEvent fallback sendMini uses. */
  function sendHandover(type, evaluation, watchId) {
    try {
      var p = api.runtime.sendMessage({ type: type, watchId: watchId,
        text: evaluation ? evaluation.reasonBn : '',
        evaluation: evaluation });
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  }
  function stopHandoverWatch() {
    if (!handoverWatch) return;
    var w = handoverWatch;
    handoverWatch = null;
    try { if (w.observer) w.observer.disconnect(); } catch (e) {}
    if (w.interval) clearInterval(w.interval);
    if (w.debounce) clearTimeout(w.debounce);
    try {
      window.removeEventListener('popstate', w.onUrl);
      window.removeEventListener('hashchange', w.onUrl);
    } catch (e) {}
  }
  function startHandoverWatch(msg) {
    stopHandoverWatch();
    var watch = {
      id: msg.watchId, baseline: msg.baseline || null,
      startedAt: Date.now(), lastEvalAt: 0, lastKey: '',
      stability: null, observer: null, interval: null,
      debounce: null, sentReady: false, timedOut: false,
      onUrl: null
    };
    handoverWatch = watch;
    var evaluate = function () {
      if (handoverWatch !== watch || watch.sentReady) return;
      var now = Date.now();
      if (now - watch.lastEvalAt < 800) return;
      watch.lastEvalAt = now;
      var evaluation;
      try {
        var snap = takeSnapshot(false);
        evaluation = Logic.evaluateHandover(watch.baseline, snap, {
          elapsedMs: now - watch.startedAt
        });
      } catch (e) { return; }
      if (evaluation.timedOut && !watch.timedOut) {
        watch.timedOut = true;
        sendHandover('handover-timeout', evaluation, watch.id);
        watch.lastSentAt = now;
      }
      watch.stability = Logic.handoverStability(
        watch.stability, evaluation, now);
      if (evaluation.decision === 'auto' && watch.stability.stable) {
        watch.sentReady = true;
        sendHandover('handover-ready', evaluation, watch.id);
        stopHandoverWatch();
        return;
      }
      /* Status on change, plus a heartbeat so the panel's
       * polling fallback can tell a live watcher from a dead
       * one (navigation) without snapshotting every second. */
      if (evaluation.decisionKey !== watch.lastKey ||
          now - (watch.lastSentAt || 0) > 2000) {
        watch.lastKey = evaluation.decisionKey;
        watch.lastSentAt = now;
        sendHandover('handover-status', evaluation, watch.id);
      }
    };
    var schedule = function () {
      if (watch.debounce) clearTimeout(watch.debounce);
      watch.debounce = setTimeout(evaluate, 250);
    };
    watch.onUrl = schedule;
    try {
      if (typeof MutationObserver === 'function' &&
          document.documentElement) {
        watch.observer = new MutationObserver(function (records) {
          for (var i = 0; i < records.length; i++) {
            if (records[i].target && records[i].target.nodeType === 1 &&
                isOverlayNode(records[i].target)) continue;
            schedule();
            return;
          }
        });
        watch.observer.observe(document.documentElement, {
          childList: true, subtree: true, characterData: true,
          attributes: true,
          attributeFilter: ['class', 'disabled', 'hidden',
            'aria-disabled', 'aria-valuenow', 'style']
        });
      }
    } catch (e) { watch.observer = null; }
    try {
      window.addEventListener('popstate', watch.onUrl);
      window.addEventListener('hashchange', watch.onUrl);
    } catch (e) {}
    /* Polling fallback (0.5-1.5s band): catches URL changes and
     * token fills that produce no observable mutation. */
    watch.interval = setInterval(evaluate, Logic.HANDOVER_POLL_MS);
    schedule();
    return { ok: true };
  }

  function takeSnapshot(taintUnknown) {
    state.snapshotId += 1;
    var snapshotId = state.snapshotId;
    state.refs = new Map();

    /* Topmost dialog wins: top-layer stack order first (a
     * dialog opened later is above even if earlier in the DOM),
     * then later DOM order for non-top-layer role dialogs. The
     * first dialog in DOM order may be covered/inert under a
     * second modal — snapshotting it would offer dead refs. */
    var dialog = null;
    var dialogScore = -1;
    var dialogs = findDialogs();
    for (var d = 0; d < dialogs.length; d++) {
      if (!isVisible(dialogs[d])) continue;
      var stackIdx = topLayerStack.indexOf(dialogs[d]);
      var score = stackIdx === -1 ? d : 1000 + stackIdx;
      if (score > dialogScore) { dialogScore = score; dialog = dialogs[d]; }
    }
    var root = dialog || document.body;
    var collected = root
      ? collectDeepInteractive(root, { selector: SELECTOR, maxMatched: 3000, maxVisited: 15000, maxMs: 400 })
      : { nodes: [], openRoots: [], truncated: false, visited: 0 };
    var nodes = collected.nodes;
    state.openRoots = collected.openRoots || [];

    var seen = new Set();
    var candidates = [];
    var snapshotTruncated = !!collected.truncated;
    var scanStart0 = Date.now();
    for (var i = 0; i < nodes.length; i++) {
      /* Bounded scan: a huge DOM cannot stall the agent; the
       * omitted count tells the model the list is partial. */
      if (i >= 3000 || (i % 25 === 24 && Date.now() - scanStart0 > 400)) {
        snapshotTruncated = true;
        break;
      }
      var el = nodes[i];
      if (isOverlayNode(el)) continue;
      if (seen.has(el)) continue;
      seen.add(el);
      if (el.hasAttribute && el.hasAttribute('contenteditable') &&
          !el.isContentEditable &&
          !/^(a|button|input|select|textarea|summary)$/i.test(el.tagName) &&
          !(el.getAttribute && el.getAttribute('role'))) continue;
      var ti = el.getAttribute && el.getAttribute('tabindex');
      if (ti !== null && ti !== undefined && parseInt(ti, 10) < 0 &&
          !/^(a|button|input|select|textarea|summary)$/i.test(el.tagName) &&
          !(el.getAttribute && el.getAttribute('role'))) continue;
      if (!isVisible(el)) continue;
      candidates.push(el);
    }
    /* Portal/modal/listbox priority + viewport-first before the 100-ref cap. */
    var portalSel = '[role="listbox"], [role="menu"], [role="dialog"], dialog[open], [popover]:popover-open';
    var folded = candidates.map(function (el) {
      var r = viewportRect(el);
      var inPortal = false;
      try { inPortal = !!(el.closest && el.closest(portalSel)); } catch (e) {}
      return {
        el: el,
        inPortal: inPortal,
        fold: r.bottom < 0 ? 'above' : (r.top > window.innerHeight ? 'below' : 'in')
      };
    });
    var ordered = Logic.viewportFirst(folded);
    ordered.sort(function (a, b) {
      return (a.inPortal === b.inPortal) ? 0 : (a.inPortal ? -1 : 1);
    });
    var elements = [];
    var omitted = snapshotTruncated ? Math.max(0, nodes.length - candidates.length) : 0;
    if (state.refUrl !== location.href) {
      state.refByNode = new WeakMap();
      state.nextRef = 1;
      state.refUrl = location.href;
    }
    ordered.forEach(function (item) {
      if (elements.length >= Logic.MAX_REFS) { omitted++; return; }
      var ref = state.refByNode.get(item.el);
      if (!ref) {
        ref = state.nextRef++;
        state.refByNode.set(item.el, ref);
      }
      var info = describe(item.el, ref);
      elements.push(info);
      state.refs.set(ref, { el: item.el, info: info });
    });

    var allIframes = document.querySelectorAll('iframe');
    var iframesTruncated = allIframes.length > 10;
    var iframes = Array.prototype.slice.call(allIframes).slice(0, 10).map(function (f) {
      var cross = false;
      try { void f.contentDocument; if (!f.contentDocument) cross = true; }
      catch (e) { cross = true; }
      var fr = f.getBoundingClientRect();
      return { src: f.getAttribute('src') || '', title: f.title || '',
        crossOrigin: cross,
        visible: fr.width > 0 && fr.height > 0 && isVisible(f) };
    });

    var excerptRoot = dialog || document.querySelector('main') || document.body;
    var excerptResult = extractCleanExcerpt(excerptRoot, Logic.MAX_EXCERPT);
    var excerpt = excerptResult.text;
    var hiddenTextPruned = excerptResult.pruned;
    if (excerpt.length < 120 && state.openRoots.length) {
      var shadowExcerpt = shadowTextSnippet(state.openRoots, Math.max(200, Logic.MAX_EXCERPT - excerpt.length));
      if (shadowExcerpt) {
        excerpt = Logic.cleanText((excerpt ? excerpt + ' ' : '') + shadowExcerpt, Logic.MAX_EXCERPT);
      }
    }

    /* Safety scan: every input-like field in the WHOLE document,
     * ignoring the 100-ref cap and dialog scoping, so a password/OTP/
     * card field at position 150 or outside an open dialog still
     * pauses the run. Descriptors carry no values. */
    var safetyElements = [];
    var safetyTruncated = false;
    var fields = document.querySelectorAll(
      'input, textarea, select, [role="textbox"], [role="searchbox"], [role="checkbox"],' +
      '[role="radio"], [role="switch"],' +
      '[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]');
    var scanStart = Date.now();
    for (var f = 0; f < fields.length; f++) {
      /* Bounded scan: huge pages cannot stall the agent; truncation
       * itself pauses the run (classifySafety) instead of guessing. */
      if (f >= 1000 || (f % 25 === 24 && Date.now() - scanStart > 250)) {
        safetyTruncated = true;
        break;
      }
      var fel = fields[f];
      if (isOverlayNode(fel) || fel.type === 'hidden') continue;
      if (!isVisible(fel)) continue;
      var finfo = describe(fel, 0, { light: true });
      finfo.value = null;
      safetyElements.push(finfo);
    }
    /* Div-based CAPTCHA widgets. */
    var allCaptcha = document.querySelectorAll(CAPTCHA_SELECTOR);
    var captchaTruncated = allCaptcha.length > 10;
    var captchaElements = Array.prototype.slice.call(allCaptcha)
    .slice(0, 10).filter(function (n) { return !isOverlayNode(n); }).map(function (n) {
      return {
        tag: n.tagName.toLowerCase(), className: String(n.className || ''),
        id: n.id || '', name: n.name || '', title: n.title || '',
        alt: n.alt || '', placeholder: n.placeholder || '',
        ariaLabel: n.getAttribute ? (n.getAttribute('aria-label') || '') : '',
        /* Boolean only — the sitekey value itself is never sent. */
        dataSitekey: !!(n.getAttribute && n.getAttribute('data-sitekey')),
        visible: (function () {
          var cr = n.getBoundingClientRect();
          return cr.width > 0 && cr.height > 0 && isVisible(n);
        })()
      };
    });

    /* Open shadow roots + same-origin iframes: secret/payment/
     * captcha fields there join the safety scan; nested
     * cross-origin frames join the iframe list as unknown. */
    var nested = collectNestedSafety();
    safetyElements = safetyElements.concat(nested.elements);
    captchaElements = captchaElements.concat(nested.captcha);
    if (nested.iframes.length) {
      iframes = iframes.concat(nested.iframes.slice(0, 10));
      if (nested.iframes.length > 10) iframesTruncated = true;
    }

    var collectA11yOutline = function () {
      var out = [];
      try {
        var outlineSel = 'h1, h2, h3, [role="heading"], [role="alert"], [role="status"], main, nav';
        var searchRoots = [document].concat(state.openRoots || []);
        for (var srIdx = 0; srIdx < searchRoots.length && out.length < 10; srIdx++) {
          var sroot = searchRoots[srIdx];
          if (!sroot || typeof sroot.querySelectorAll !== 'function') continue;
          var nodes = sroot.querySelectorAll(outlineSel);
          for (var oi = 0; oi < nodes.length && out.length < 10; oi++) {
            var nd = nodes[oi];
            if (!nd || isOverlayNode(nd) || !isVisible(nd)) continue;
            var otag = nd.tagName ? nd.tagName.toLowerCase() : '';
            var orole = (nd.getAttribute && nd.getAttribute('role')) || otag;
            var otext = '';
            if (otag === 'h1' || otag === 'h2' || otag === 'h3' || orole === 'heading' || orole === 'alert' || orole === 'status') {
              otext = Logic.cleanText((nd.getAttribute && nd.getAttribute('aria-label')) || nd.innerText || '', 60);
              if (!otext) continue;
            }
            var lvlM = /^h([1-6])$/.exec(otag);
            out.push({ tag: otag, role: orole, text: otext,
              level: lvlM ? +lvlM[1] : undefined });
          }
        }
      } catch (oe) {}
      return out;
    };

    /* taintUnknown: the stored taint map could not be loaded in
     * time — fail closed for this snapshot rather than risk
     * excerpt/values from a shop-filled page. */
    var customerDataPage = !!taintUnknown ||
      Logic.isShopTainted(shopTaint, location.href, Date.now()) ||
      Logic.detectCustomerDataPage(elements.concat(safetyElements));
    if (elements.concat(safetyElements).some(function (e) { return e.shopFilled; })) {
      customerDataPage = true;
      rememberShopTaint();
    }
    showBadges(elements);
    var ps = pageState();
    return {
      customerDataPage: customerDataPage,
      snapshotId: snapshotId,
      url: location.href,
      title: document.title || '',
      dialog: !!dialog,
      outline: customerDataPage ? [] : collectA11yOutline(),
      elements: elements,
      safetyElements: safetyElements,
      safetyTruncated: safetyTruncated,
      captchaElements: captchaElements,
      captchaTruncated: captchaTruncated,
      nestedScanTruncated: nested.truncated,
      iframesTruncated: iframesTruncated,
      domHash: ps.domHash,
      textHash: ps.textHash,
      snapshotTruncated: snapshotTruncated,
      iframes: iframes,
      /* Page summary withheld at the source on customer pages:
       * excerpt text would repeat the filled name/address/NID. */
      excerpt: customerDataPage ? '' : excerpt,
      hiddenTextPruned: hiddenTextPruned,
      busy: isPageBusy(),
      handover: collectHandoverProbe(),
      mutations: drainMutationSummary(),
      omitted: omitted
    };
  }

  function isPageBusy() {
    try {
      var busySel = '[aria-busy="true"], [role="progressbar"], .spinner, .loader, .loading-spinner, .skeleton, [data-loading="true"]';
      var nodes = document.querySelectorAll(busySel);
      for (var i = 0; i < nodes.length && i < 40; i++) {
        var n = nodes[i];
        if (!n || isOverlayNode(n)) continue;
        if (isVisible(n)) return true;
      }
    } catch (e) {}
    return false;
  }

  function settle() {
    return new Promise(function (resolve) {
      var done = false;
      var quiet = null;
      var started = Date.now();
      var hardMax = 2600;
      var finish = function () {
        if (done) return; done = true;
        try { observer.disconnect(); } catch (e) {}
        resolve();
      };
      var scheduleQuiet = function (ms) {
        clearTimeout(quiet);
        quiet = setTimeout(function () {
          if (isPageBusy() && (Date.now() - started) < hardMax - 200) {
            scheduleQuiet(220);
            return;
          }
          finish();
        }, ms);
      };
      var observer = new MutationObserver(function () {
        scheduleQuiet(250);
      });
      try {
        observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      } catch (e) { resolve(); return; }
      scheduleQuiet(180); /* adaptive: quiet page settles fast */
      setTimeout(finish, hardMax);
    });
  }

  function sampledHash(str) {
    var t = String(str || '');
    var mid = Math.floor(t.length / 2);
    return Logic.hashString(t.length + '|' + t.slice(0, 2000) + '|' +
      t.slice(mid, mid + 2000) + '|' + t.slice(-2000));
  }
  function findScrollableContainer() {
    var best = null;
    var bestScore = 0;
    var roots = [];
    try {
      var dialogs = findDialogs();
      if (dialogs && dialogs.length) {
        for (var di = dialogs.length - 1; di >= 0; di--) {
          if (isVisible(dialogs[di])) roots.push(dialogs[di]);
        }
      }
    } catch (e) {}
    if (document.body) roots.push(document.body);
    if (state.openRoots && state.openRoots.length) {
      for (var ri = 0; ri < state.openRoots.length && ri < 20; ri++) {
        roots.push(state.openRoots[ri]);
      }
    }
    var seen = new Set();
    for (var rIdx = 0; rIdx < roots.length; rIdx++) {
      var root = roots[rIdx];
      if (!root || typeof root.querySelectorAll !== 'function') continue;
      var nodes;
      try { nodes = root.querySelectorAll('*'); } catch (e) { continue; }
      for (var i = 0; i < nodes.length && i < 1200; i++) {
        var el = nodes[i];
        if (!el || seen.has(el) || isOverlayNode(el)) continue;
        seen.add(el);
        var sh = Number(el.scrollHeight) || 0;
        var ch = Number(el.clientHeight) || 0;
        if (sh <= ch + 20 || ch < 80) continue;
        var view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        var st = null;
        try { st = view.getComputedStyle(el); } catch (e) { continue; }
        var oy = st ? String(st.overflowY || st.overflow || '') : '';
        if (!/(auto|scroll|overlay)/i.test(oy)) continue;
        var rect = null;
        try { rect = el.getBoundingClientRect(); } catch (e) { continue; }
        if (!rect || rect.width < 120 || rect.height < 80) continue;
        var score = rect.width * rect.height + (sh - ch) * 0.1;
        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      }
      if (best && rIdx === 0 && roots[0] !== document.body) break;
    }
    return best;
  }

  function pageState() {
    var text = document.body ? (document.body.innerText || '') : '';
    var html = document.documentElement ? document.documentElement.innerHTML : '';
    if (cursor.host) html = html.replace(cursor.host.outerHTML, '');
    if (mini.host) html = html.replace(mini.host.outerHTML, '');
    if (state.openRoots && state.openRoots.length) {
      var extraHtml = [];
      for (var i = 0; i < state.openRoots.length && i < 25; i++) {
        var sr = state.openRoots[i];
        try {
          if (sr && sr.host && sr.host.isConnected && !isOverlayNode(sr.host)) {
            extraHtml.push(String(sr.innerHTML || '').slice(0, 1500));
          } else if (sr && sr.ownerDocument && sr.ownerDocument.defaultView &&
              sr.ownerDocument.defaultView.frameElement &&
              sr.ownerDocument.defaultView.frameElement.isConnected) {
            extraHtml.push(String(sr.innerHTML || '').slice(0, 1500));
          }
        } catch (e) {}
      }
      if (extraHtml.length) html += '\n<!--openRoots-->\n' + extraHtml.join('|');
    }
    var scroller = findScrollableContainer();
    var totalScrollY = (Number(window.scrollY) || 0) + (scroller ? (Number(scroller.scrollTop) || 0) : 0);
    return {
      url: location.href,
      scrollY: totalScrollY,
      textHash: sampledHash(text),
      domHash: sampledHash(html)
    };
  }

  function elementAtViewportPoint(x, y) {
    var top = document.elementFromPoint(x, y);
    var lx = x, ly = y;
    for (var depth = 0; top && depth < 12; depth++) {
      if (isOverlayNode(top)) return top;
      if (top.shadowRoot && typeof top.shadowRoot.elementFromPoint === 'function') {
        var innerS = top.shadowRoot.elementFromPoint(lx, ly);
        if (innerS && innerS !== top) {
          top = innerS;
          continue;
        }
      }
      if (top.tagName && top.tagName.toLowerCase() === 'iframe') {
        var fdoc = null;
        try { fdoc = top.contentDocument; } catch (e) { fdoc = null; }
        if (fdoc && typeof fdoc.elementFromPoint === 'function') {
          var fr = top.getBoundingClientRect();
          lx = lx - fr.left;
          ly = ly - fr.top;
          var innerF = fdoc.elementFromPoint(lx, ly);
          if (innerF && innerF !== top) {
            top = innerF;
            continue;
          }
        }
      }
      break;
    }
    return top;
  }

  function hitsTargetNode(top, el) {
    if (!top || isOverlayNode(top) || top === el || deepContains(el, top) || deepContains(top, el)) return true;
    return false;
  }

  function isMajorModalBlocker(top) {
    if (!top) return false;
    var tag = (top.tagName || '').toUpperCase();
    if (tag === 'DIALOG' || tag === 'IFRAME') return true;
    try {
      var dlg = deepClosest(top, 'dialog[open], [role="dialog"], [aria-modal="true"]');
      if (dlg) return true;
    } catch (e) {}
    return false;
  }

  function isDecorativeParticleBlocker(top) {
    if (!top || isMajorModalBlocker(top)) return false;
    try {
      if (top.getAttribute && top.getAttribute('aria-hidden') === 'true') return true;
      if (deepClosest(top, '[aria-hidden="true"]')) return true;
    } catch (e) {}
    try {
      var br = viewportRect(top);
      if (br && br.width <= 90 && br.height <= 90) return true;
    } catch (e) {}
    return false;
  }

  function occluded(el) {
    var r = viewportRect(el);
    var x = Math.min(Math.max(r.left + r.width / 2, 0), window.innerWidth - 1);
    var y = Math.min(Math.max(r.top + r.height / 2, 0), window.innerHeight - 1);
    if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) return false;
    var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    if (cx < 0 || cy < 0 || cx >= window.innerWidth || cy >= window.innerHeight) return false;
    var top = elementAtViewportPoint(x, y);
    if (!top || isOverlayNode(top) || top === el || deepContains(el, top) || deepContains(top, el)) return false;
    if (!isMajorModalBlocker(top) && r.width >= 16 && r.height >= 16) {
      var vl = Math.max(0, r.left), vr = Math.min(window.innerWidth - 1, r.right);
      var vt = Math.max(0, r.top), vb = Math.min(window.innerHeight - 1, r.bottom);
      var vw = vr - vl, vh = vb - vt;
      if (vw >= 8 && vh >= 8) {
        var pts = [
          [vl + vw * 0.2, vt + vh * 0.2],
          [vl + vw * 0.8, vt + vh * 0.2],
          [vl + vw * 0.2, vt + vh * 0.8],
          [vl + vw * 0.8, vt + vh * 0.8]
        ];
        var hits = 0;
        for (var pi = 0; pi < pts.length; pi++) {
          if (hitsTargetNode(elementAtViewportPoint(pts[pi][0], pts[pi][1]), el)) hits++;
        }
        if ((isDecorativeParticleBlocker(top) && hits >= 2) || hits >= 3) return false;
      }
    }
    return true;
  }

  function revalidate(action, snapshotId, opts) {
    var entry = state.refs.get(action.ref);
    if (!entry) return { decision: 'stale', reason: 'unknown-ref' };
    var el = entry.el;
    var rect = el.isConnected ? viewportRect(el) : null;
    var liveInfo = el.isConnected ? describe(el, action.ref) : null;
    var liveFp = liveInfo ? liveInfo.fingerprint : '';
    if (liveInfo && liveFp !== entry.info.fingerprint &&
        typeof Logic.canIgnoreAnimatedPlaceholderDrift === 'function' &&
        Logic.canIgnoreAnimatedPlaceholderDrift(entry.info, liveInfo)) {
      liveFp = entry.info.fingerprint;
    }
    var current = {
      snapshotId: state.snapshotId,
      connected: !!el.isConnected,
      fingerprint: liveFp,
      visible: isVisible(el),
      /* Only judged when the caller has already scrolled the
       * target into view (post-scroll viewport check). */
      inViewport: opts && opts.requireViewport
        ? !!(rect && rect.bottom > 0 && rect.top < window.innerHeight &&
             rect.right > 0 && rect.left < window.innerWidth)
        : undefined,
      disabled: !!(el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true')),
      /* Occlusion is judged at the element's current position; the
       * caller revalidates again after scrolling/gliding, so a banner
       * covering the target post-scroll is caught before the click. */
      occluded: el.isConnected && isVisible(el) ? occluded(el) : false,
      /* Playwright-style actionability facts. */
      receivesEvents: !(el.isConnected && isVisible(el) && occluded(el)),
      needsEditable: action.a === 'type',
      editable: !el.readOnly && !el.disabled &&
        !(el.getAttribute && el.getAttribute('aria-readonly') === 'true') &&
        (el.isContentEditable || /^(textarea|select)$/i.test(el.tagName || '') ||
         (/^input$/i.test(el.tagName || '') &&
          !/^(checkbox|radio|file|button|submit|reset|image|hidden)$/i
            .test(el.type || '')))
    };
    var decision = Logic.decideRevalidation(
      { ref: action.ref, fingerprint: entry.info.fingerprint, snapshotId: snapshotId },
      current
    );
    if (decision.decision === 'ok') return { decision: 'ok', el: el };
    return decision; /* stale: never remap to a lookalike */
  }

  function nativeClick(el) {
    var doc = el.ownerDocument || document;
    var view = doc.defaultView || window;
    var tag = el.tagName.toLowerCase();
    var native = /^(a|button|input|select|summary|label)$/.test(tag);
    if (native && typeof el.click === 'function') { el.click(); return; }
    var r = el.getBoundingClientRect();
    var cx = r.left + r.width / 2;
    var cy = r.top + r.height / 2;
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(function (name) {
      var isPtr = name.indexOf('pointer') === 0;
      var Ev = isPtr && typeof view.PointerEvent !== 'undefined'
        ? view.PointerEvent : (view.MouseEvent || MouseEvent);
      var opts = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: view,
        button: 0,
        buttons: (name === 'pointerdown' || name === 'mousedown') ? 1 : 0,
        clientX: cx,
        clientY: cy
      };
      if (isPtr) {
        opts.pointerId = 1;
        opts.pointerType = 'mouse';
        opts.isPrimary = true;
      }
      el.dispatchEvent(new Ev(name, opts));
    });
  }

  /* Typing into a readonly field or a checkbox/radio/file/
   * button input is never a success: the native value setter
   * happily writes el.value on all of them (readonly included)
   * and an immediate verify then "passes" while checked/state
   * never changed and no real user could have typed there.
   * Only text-like inputs, textarea, select and genuinely
   * contenteditable elements are typable. */
  function isTypable(el) {
    if (!el || el.disabled) return false;
    if (el.readOnly) return false;
    if (el.getAttribute && el.getAttribute('aria-readonly') === 'true') {
      return false;
    }
    if (el.isContentEditable) return true;
    var tag = (el.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag !== 'input') return false;
    var type = (el.type || 'text').toLowerCase();
    return /^(text|search|email|url|tel|password|number|date|time|month|week|datetime-local)$/
      .test(type);
  }

  /* Async verify: frameworks/masks apply or revert the value on
   * a later tick (controlled-component re-render, debounced
   * formatter, async validation clearing the field). An
   * immediate verify both false-fails a value that lands a
   * tick later and false-passes one reverted a tick later, so
   * wait and recheck BEFORE any submit: pass only if the value
   * is still there after the wait; fail (no submit) if it
   * never lands or is taken away. A stop during the wait also
   * blocks the submit. */
  async function typeInto(el, text, submit, stoppedFn) {
    if (!isTypable(el)) return false;
    var stopped = typeof stoppedFn === 'function'
      ? stoppedFn : function () { return false; };
    var readBack = function () {
      if (el.isContentEditable) {
        return Logic.verifyTypedValue(text,
          el.innerText || el.textContent || '');
      }
      if ((el.tagName || '').toLowerCase() === 'select') {
        var sel = el.selectedOptions && el.selectedOptions[0];
        return !!sel && (sel.text.trim().toLowerCase() ===
            text.trim().toLowerCase() || sel.value === text);
      }
      return Logic.verifyTypedValue(text, el.value);
    };
    el.focus();
    if (!isTypable(el)) return false; /* focus handler swapped state */
    var doc = el.ownerDocument || document;
    var view = doc.defaultView || window;
    var InputEv = view.InputEvent || InputEvent;
    var Ev = view.Event || Event;
    var KeyEv = view.KeyboardEvent || KeyboardEvent;
    if (el.isContentEditable) {
      var ok = false;
      try {
        var sel = typeof view.getSelection === 'function' ? view.getSelection() : null;
        if (sel && typeof doc.createRange === 'function') {
          var range = doc.createRange();
          range.selectNodeContents(el);
          if (typeof sel.removeAllRanges === 'function') sel.removeAllRanges();
          if (typeof sel.addRange === 'function') sel.addRange(range);
        }
      } catch (e) {}
      try {
        if (typeof doc.execCommand === 'function') {
          doc.execCommand('selectAll', false, null);
          ok = !!doc.execCommand('insertText', false, text);
        }
      } catch (e) { ok = false; }
      if (!ok) {
        var beforeOk = true;
        try {
          beforeOk = el.dispatchEvent(new InputEv('beforeinput', {
            bubbles: true, cancelable: true, composed: true,
            inputType: 'insertText', data: text
          }));
        } catch (e) { beforeOk = true; }
        if (beforeOk !== false) {
          el.textContent = text;
        }
        el.dispatchEvent(new InputEv('input', {
          bubbles: true, composed: true, inputType: 'insertText', data: text
        }));
        el.dispatchEvent(new Ev('change', { bubbles: true, composed: true }));
      }
    } else if (el.tagName.toLowerCase() === 'select') {
      var matched = false;
      for (var i = 0; i < el.options.length; i++) {
        if (el.options[i].text.trim().toLowerCase() === text.trim().toLowerCase() ||
            el.options[i].value === text) {
          el.selectedIndex = i; matched = true; break;
        }
      }
      if (!matched) return false;
      el.dispatchEvent(new Ev('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Ev('change', { bubbles: true, composed: true }));
    } else {
      var proto = el.tagName.toLowerCase() === 'textarea'
        ? (view.HTMLTextAreaElement || HTMLTextAreaElement).prototype
        : (view.HTMLInputElement || HTMLInputElement).prototype;
      var setter = Object.getOwnPropertyDescriptor(proto, 'value');
      if (setter && setter.set) setter.set.call(el, text); else el.value = text;
      el.dispatchEvent(new InputEv('input', {
        bubbles: true, composed: true, inputType: 'insertText', data: text
      }));
      el.dispatchEvent(new Ev('change', { bubbles: true, composed: true }));
    }
    /* Wait/recheck: two checkpoints (~90ms, ~240ms) so a value
     * applied asynchronously gets its chance and a value
     * reverted asynchronously is caught. Still wrong at the
     * last checkpoint = failure, never a success, no submit. */
    var landed = readBack();
    var waits = [90, 150];
    for (var w = 0; w < waits.length; w++) {
      await new Promise(function (r) { setTimeout(r, waits[w]); });
      if (stopped()) return false;
      /* Disconnect = value gone. Becoming readonly/disabled
       * AFTER entry can mean the page accepted and locked the
       * field, so that alone is not a failure here. */
      if (!el.isConnected) return false;
      landed = readBack();
    }
    if (!landed) return false;
    if (stopped()) return false;
    if (submit) {
      /* Enter XOR requestSubmit, never both (double submit): a real
       * form is submitted via requestSubmit(defaultSubmitter) —
       * the exact destination the panel gated (default submitter's
       * formaction || form action). A disabled/absent default
       * submitter means plain requestSubmit() to the form action,
       * which is what submitDestination gated. Never fall back
       * from one to the other after a throw: that would submit
       * to an ungated destination. A form-less JS chat box gets
       * the Enter key events its handler listens for. */
      var form = el.form || (el.closest && el.closest('form')) || deepClosest(el, 'form');
      if (form && typeof form.requestSubmit === 'function') {
        var defaultSubmitter = form.querySelector
          ? form.querySelector('input[type="submit"], input[type="image"],' +
              'button[type="submit"], button:not([type])')
          : null;
        try {
          if (defaultSubmitter && !defaultSubmitter.disabled) {
            form.requestSubmit(defaultSubmitter);
          } else {
            form.requestSubmit();
          }
        } catch (e) { return false; }
      } else {
        ['keydown', 'keypress', 'keyup'].forEach(function (name) {
          el.dispatchEvent(new KeyEv(name, {
            bubbles: true, cancelable: true, composed: true, key: 'Enter', code: 'Enter', keyCode: 13, which: 13
          }));
        });
      }
    }
    return true;
  }

  async function execute(action, snapshotId, opts) {
    opts = opts || {};
    var runId = opts.runId != null ? opts.runId : null;
    var deadline = opts.deadline || 0;
    state.activeRunId = runId;
    var stopped = function () { return stopRequested(runId, deadline); };
    hideBadges();
    var before = pageState();
    try {
      if (stopped()) return { ok: false, stopped: true, change: 'error' };
      if (action.a === 'scroll') {
        if (action.ref) {
          var rv = revalidate(action, snapshotId);
          if (rv.decision === 'stale') return { ok: false, stale: true, reason: rv.reason };
          var nestedScroller = null;
          var cur = rv.el;
          while (cur && cur !== document.body && cur !== document.documentElement) {
            try {
              var viewS = (cur.ownerDocument && cur.ownerDocument.defaultView) || window;
              var stS = viewS.getComputedStyle(cur);
              if (stS && /(auto|scroll|overlay)/i.test(String(stS.overflowY || stS.overflow || '')) &&
                  (Number(cur.scrollHeight) || 0) > (Number(cur.clientHeight) || 0) + 12) {
                nestedScroller = cur;
                break;
              }
            } catch (e) {}
            cur = parentOrHost(cur);
          }
          if (nestedScroller && action.dir) {
            var ndelta = (action.dir === 'up' ? -1 : 1) * Math.round((nestedScroller.clientHeight || 300) * 0.8);
            var nbeh = Logic.scrollBehavior(reducedMotion());
            try {
              if (typeof nestedScroller.scrollBy === 'function') {
                nestedScroller.scrollBy({ top: ndelta, behavior: nbeh });
              } else {
                nestedScroller.scrollTop = (Number(nestedScroller.scrollTop) || 0) + ndelta;
              }
            } catch (e) {
              nestedScroller.scrollTop = (Number(nestedScroller.scrollTop) || 0) + ndelta;
            }
            await waitScrollSettle(null);
            await settle();
            scheduleCursorHide();
            return { ok: true, change: Logic.classifyChange(before, pageState()) };
          }
          await ensureVisible(rv.el);
          if (stopped()) return { ok: false, stopped: true, change: 'error' };
          var sc = elementCenter(rv.el);
          showRing(rv.el);
          await glideTo(sc.x, sc.y);
          /* Revalidate the scroll target after the glide, incl.
           * post-scroll viewport check: still off-screen is stale. */
          var rv2 = revalidate(action, snapshotId, { requireViewport: true });
          if (rv2.decision === 'stale') return { ok: false, stale: true, reason: rv2.reason };
          setCursorState('wait');
        } else {
          ensureOverlay();
          setCursorState('wait');
          var beforeWinY = Number(window.scrollY) || 0;
          var scrollDelta = (action.dir === 'up' ? -1 : 1) * Math.round((window.innerHeight || 800) * 0.8);
          var behavior = Logic.scrollBehavior(reducedMotion());
          try {
            window.scrollBy({ top: scrollDelta, behavior: behavior });
          } catch (e) {}
          await waitScrollSettle(null);
          if (Math.abs((Number(window.scrollY) || 0) - beforeWinY) <= 2) {
            var scroller = findScrollableContainer();
            if (scroller) {
              try {
                if (typeof scroller.scrollBy === 'function') {
                  scroller.scrollBy({ top: scrollDelta, behavior: behavior });
                } else {
                  scroller.scrollTop = (Number(scroller.scrollTop) || 0) + scrollDelta;
                }
              } catch (e) {
                scroller.scrollTop = (Number(scroller.scrollTop) || 0) + scrollDelta;
              }
              await waitScrollSettle(null);
            }
          }
        }
        await settle();
        scheduleCursorHide();
        return { ok: true, change: Logic.classifyChange(before, pageState()) };
      }
      if (action.a === 'wait') {
        ensureOverlay();
        setCursorState('wait');
        var waitMs = Math.min(action.ms || 1000,
          deadline ? Math.max(0, deadline - Date.now()) : (action.ms || 1000));
        var waitEnd = Date.now() + waitMs;
        while (Date.now() < waitEnd && !stopped()) {
          await new Promise(function (r) {
            setTimeout(r, Math.min(50, Math.max(0, waitEnd - Date.now())));
          });
        }
        if (stopped()) return { ok: false, stopped: true, change: 'error' };
        scheduleCursorHide();
        return { ok: true, change: Logic.classifyChange(before, pageState()) };
      }
      if (action.a === 'press_key') {
        var keySpec = Logic.ALLOWED_KEYS && Logic.ALLOWED_KEYS[String(action.key || '').trim().toLowerCase()];
        if (!keySpec && action.key === ' ') keySpec = Logic.ALLOWED_KEYS.space;
        if (!keySpec) return { ok: false, error: 'bad-key', change: 'error' };
        var kEl = null;
        if (action.ref != null) {
          var kCheck = revalidate(action, snapshotId);
          if (kCheck.decision === 'stale') return { ok: false, stale: true, reason: kCheck.reason };
          kEl = kCheck.el;
          if (Logic.isSecretElement(describe(kEl, action.ref))) {
            return { ok: false, blocked: 'secret-field', change: 'error' };
          }
          await ensureVisible(kEl);
          try { kEl.focus(); } catch (e) {}
        } else {
          kEl = document.activeElement || document.body;
          if (kEl && kEl !== document.body && kEl !== document.documentElement &&
              Logic.isSecretElement(describe(kEl, 0))) {
            return { ok: false, blocked: 'secret-field', change: 'error' };
          }
        }
        var kTarget = kEl || document.body;
        var kEvt = {
          key: keySpec.key, code: keySpec.code,
          keyCode: keySpec.keyCode, which: keySpec.keyCode,
          bubbles: true, cancelable: true
        };
        try {
          kTarget.dispatchEvent(new KeyboardEvent('keydown', kEvt));
          if (keySpec.key === 'Enter' || keySpec.key === ' ') {
            kTarget.dispatchEvent(new KeyboardEvent('keypress', kEvt));
          }
          kTarget.dispatchEvent(new KeyboardEvent('keyup', kEvt));
        } catch (e) {}
        if (keySpec.key === 'Escape' && kTarget && typeof kTarget.blur === 'function') {
          try { kTarget.blur(); } catch (e) {}
        }
        await settle();
        scheduleCursorHide();
        return { ok: true, key: keySpec.key, change: Logic.classifyChange(before, pageState()) };
      }
      if (action.a === 'click_at') {
        var vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
        var vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
        var vx = action.normalized ? Math.round((action.x / 1000) * vw) : Math.round(action.x);
        var vy = action.normalized ? Math.round((action.y / 1000) * vh) : Math.round(action.y);
        vx = Math.max(0, Math.min(vw - 1, vx));
        vy = Math.max(0, Math.min(vh - 1, vy));
        var hitAt = null;
        try {
          hitAt = document.elementFromPoint(vx, vy);
          if (hitAt && hitAt.shadowRoot && typeof hitAt.shadowRoot.elementFromPoint === 'function') {
            var innerHit = hitAt.shadowRoot.elementFromPoint(vx, vy);
            if (innerHit) hitAt = innerHit;
          }
          if (hitAt && (hitAt.tagName || '').toLowerCase() === 'iframe') {
            try {
              var fDoc = hitAt.contentDocument;
              var fRect = hitAt.getBoundingClientRect();
              if (fDoc && typeof fDoc.elementFromPoint === 'function') {
                var fHit = fDoc.elementFromPoint(vx - fRect.left, vy - fRect.top);
                if (fHit) hitAt = fHit;
              }
            } catch (e) {
              return { ok: false, reason: 'cross-origin-iframe', coords: { x: vx, y: vy }, change: 'no_change' };
            }
          }
        } catch (e) {}
        if (hitAt && !isOverlayNode(hitAt)) {
          var hitDesc = describe(hitAt, 0);
          if (Logic.isSecretElement(hitDesc)) {
            return { ok: false, blocked: 'secret-field', change: 'error' };
          }
          if (Logic.isPaymentElement && Logic.isPaymentElement(hitDesc)) {
            return { ok: false, blocked: 'payment-element', change: 'error' };
          }
          placeCursor({ x: vx, y: vy });
          setCursorState('arrive-click');
          await pressEffect(vx, vy);
          nativeClick(hitAt);
          await settle();
          scheduleCursorHide();
          return { ok: true, coords: { x: vx, y: vy }, change: Logic.classifyChange(before, pageState()) };
        }
        return { ok: false, reason: 'no-element-at-point', coords: { x: vx, y: vy }, change: 'no_change' };
      }
      if (action.a === 'type_at') {
        var tvW = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
        var tvH = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
        var tvX = action.normalized ? Math.round((action.x / 1000) * tvW) : Math.round(action.x);
        var tvY = action.normalized ? Math.round((action.y / 1000) * tvH) : Math.round(action.y);
        tvX = Math.max(0, Math.min(tvW - 1, tvX));
        tvY = Math.max(0, Math.min(tvH - 1, tvY));
        var tHit = null;
        try { tHit = document.elementFromPoint(tvX, tvY); } catch (e) {}
        if (!tHit || isOverlayNode(tHit)) {
          return { ok: false, reason: 'no-element-at-point', coords: { x: tvX, y: tvY }, change: 'no_change' };
        }
        var tDesc = describe(tHit, 0);
        if (Logic.isSecretElement(tDesc)) {
          return { ok: false, blocked: 'secret-field', change: 'error' };
        }
        if (Logic.isPaymentElement && Logic.isPaymentElement(tDesc)) {
          return { ok: false, blocked: 'payment-element', change: 'error' };
        }
        placeCursor({ x: tvX, y: tvY });
        setCursorState('arrive-type');
        await pressEffect(tvX, tvY);
        try { tHit.focus(); } catch (e) {}
        var tVal = String(action.text || '');
        if ('value' in tHit && typeof tHit.value === 'string') {
          var tProto = (tHit.tagName || '').toLowerCase() === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          var tSetter = Object.getOwnPropertyDescriptor(tProto, 'value');
          if (tSetter && tSetter.set) tSetter.set.call(tHit, tVal); else tHit.value = tVal;
          tHit.dispatchEvent(new Event('input', { bubbles: true }));
          tHit.dispatchEvent(new Event('change', { bubbles: true }));
        } else if (tHit.isContentEditable) {
          tHit.textContent = tVal;
          tHit.dispatchEvent(new Event('input', { bubbles: true }));
        } else {
          return { ok: false, reason: 'value-not-set', coords: { x: tvX, y: tvY }, change: 'no_change' };
        }
        if (action.submit) {
          tHit.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
          tHit.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
        }
        await settle();
        scheduleCursorHide();
        return { ok: true, coords: { x: tvX, y: tvY }, change: Logic.classifyChange(before, pageState()) };
      }
      if (action.a === 'double_click' || action.a === 'right_click') {
        var mCheck = revalidate(action, snapshotId);
        if (mCheck.decision === 'stale') return { ok: false, stale: true, reason: mCheck.reason };
        var mEl = mCheck.el;
        var mDesc = describe(mEl, action.ref);
        if (Logic.isSecretElement(mDesc)) return { ok: false, blocked: 'secret-field', change: 'error' };
        if (Logic.isPaymentElement && Logic.isPaymentElement(mDesc)) return { ok: false, blocked: 'payment-element', change: 'error' };
        await ensureVisible(mEl);
        if (stopped()) { hideCursorNow(); return { ok: false, stopped: true, change: 'error' }; }
        var mPt = elementCenter(mEl);
        showRing(mEl);
        await glideTo(mPt.x, mPt.y);
        placeCursor(mPt);
        var mOpts = { bubbles: true, cancelable: true, view: (mEl.ownerDocument && mEl.ownerDocument.defaultView) || window, clientX: mPt.x, clientY: mPt.y, button: action.a === 'right_click' ? 2 : 0 };
        try {
          if (action.a === 'double_click') {
            mEl.dispatchEvent(new MouseEvent('mousedown', Object.assign({}, mOpts, { detail: 1 })));
            mEl.dispatchEvent(new MouseEvent('mouseup', Object.assign({}, mOpts, { detail: 1 })));
            mEl.dispatchEvent(new MouseEvent('click', Object.assign({}, mOpts, { detail: 1 })));
            mEl.dispatchEvent(new MouseEvent('mousedown', Object.assign({}, mOpts, { detail: 2 })));
            mEl.dispatchEvent(new MouseEvent('mouseup', Object.assign({}, mOpts, { detail: 2 })));
            mEl.dispatchEvent(new MouseEvent('click', Object.assign({}, mOpts, { detail: 2 })));
            mEl.dispatchEvent(new MouseEvent('dblclick', Object.assign({}, mOpts, { detail: 2 })));
          } else {
            mEl.dispatchEvent(new MouseEvent('mousedown', mOpts));
            mEl.dispatchEvent(new MouseEvent('mouseup', mOpts));
            mEl.dispatchEvent(new MouseEvent('contextmenu', mOpts));
          }
        } catch (e) {}
        await settle();
        scheduleCursorHide();
        return { ok: true, coords: mPt, change: Logic.classifyChange(before, pageState()) };
      }
      if (action.a === 'drag_drop') {
        var srcCheck = revalidate(action, snapshotId);
        if (srcCheck.decision === 'stale') return { ok: false, stale: true, reason: srcCheck.reason };
        var dstEntry = state.refs.get(action.toRef);
        if (!dstEntry || !dstEntry.el || !dstEntry.el.isConnected) {
          return { ok: false, stale: true, reason: 'target-disconnected' };
        }
        var srcEl = srcCheck.el;
        var dstEl = dstEntry.el;
        if (Logic.isSecretElement(describe(srcEl, action.ref)) || Logic.isSecretElement(describe(dstEl, action.toRef))) {
          return { ok: false, blocked: 'secret-field', change: 'error' };
        }
        await ensureVisible(srcEl);
        var sPt = elementCenter(srcEl);
        var dPt = elementCenter(dstEl);
        showRing(srcEl);
        await glideTo(sPt.x, sPt.y);
        placeCursor(sPt);
        var dt = null;
        try { dt = typeof DataTransfer === 'function' ? new DataTransfer() : null; } catch (e) {}
        var dView = window;
        try {
          srcEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: sPt.x, clientY: sPt.y, view: dView }));
          if (typeof DragEvent === 'function') {
            srcEl.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, clientX: sPt.x, clientY: sPt.y, dataTransfer: dt }));
          }
          await glideTo(dPt.x, dPt.y);
          if (typeof DragEvent === 'function') {
            dstEl.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, clientX: dPt.x, clientY: dPt.y, dataTransfer: dt }));
            dstEl.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: dPt.x, clientY: dPt.y, dataTransfer: dt }));
            dstEl.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientX: dPt.x, clientY: dPt.y, dataTransfer: dt }));
          }
          dstEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: dPt.x, clientY: dPt.y, view: dView }));
          if (typeof DragEvent === 'function') {
            srcEl.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, clientX: dPt.x, clientY: dPt.y, dataTransfer: dt }));
          }
        } catch (e) {}
        await settle();
        scheduleCursorHide();
        return { ok: true, coords: dPt, change: Logic.classifyChange(before, pageState()) };
      }
      if (action.a === 'clear_field') {
        var cCheck = revalidate(action, snapshotId);
        if (cCheck.decision === 'stale') return { ok: false, stale: true, reason: cCheck.reason };
        var cEl = cCheck.el;
        if (Logic.isSecretElement(describe(cEl, action.ref))) {
          return { ok: false, blocked: 'secret-field', change: 'error' };
        }
        await ensureVisible(cEl);
        if ('value' in cEl && typeof cEl.value === 'string') {
          var cProto = (cEl.tagName || '').toLowerCase() === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          var cSetter = Object.getOwnPropertyDescriptor(cProto, 'value');
          if (cSetter && cSetter.set) cSetter.set.call(cEl, ''); else cEl.value = '';
          cEl.dispatchEvent(new Event('input', { bubbles: true }));
          cEl.dispatchEvent(new Event('change', { bubbles: true }));
        } else if (cEl.isContentEditable) {
          cEl.textContent = '';
          cEl.dispatchEvent(new Event('input', { bubbles: true }));
        } else {
          return { ok: false, reason: 'not-editable', change: 'no_change' };
        }
        await settle();
        return { ok: true, change: Logic.classifyChange(before, pageState()) };
      }
      if (action.a === 'extract_structured') {
        var exMax = Math.max(1, Math.min(100, Number(action.maxRows) || 30));
        var exSel = String(action.selector || '').trim();
        var exNodes = [];
        try {
          if (exSel) {
            exNodes = Array.prototype.slice.call(document.querySelectorAll(exSel));
          } else {
            exNodes = Array.prototype.slice.call(document.querySelectorAll('table tbody tr, table tr'));
            if (!exNodes.length) {
              exNodes = Array.prototype.slice.call(document.querySelectorAll('main article, article, [role="listitem"]'));
            }
          }
        } catch (e) {
          return { ok: false, reason: 'bad-selector', change: 'no_change' };
        }
        var rowsOut = [];
        for (var ri = 0; ri < exNodes.length && rowsOut.length < exMax; ri++) {
          var rn = exNodes[ri];
          if (isOverlayNode(rn) || !isVisible(rn)) continue;
          if ((rn.tagName || '').toLowerCase() === 'tr') {
            var cells = Array.prototype.map.call(rn.querySelectorAll('th, td'), function (td) {
              return Logic.redactCustomerText(Logic.cleanText(td.innerText || td.textContent || '', 120));
            }).filter(Boolean);
            if (cells.length) rowsOut.push(cells);
          } else {
            var rowTxt = Logic.redactCustomerText(Logic.cleanText(rn.innerText || rn.textContent || '', 220));
            if (rowTxt) rowsOut.push([rowTxt]);
          }
        }
        return { ok: true, rows: rowsOut, rowCount: rowsOut.length, change: rowsOut.length ? 'changed' : 'no_change' };
      }
      if (action.a === 'annotate') {
        var aCheck = revalidate(action, snapshotId);
        if (aCheck.decision === 'stale') return { ok: false, stale: true, reason: aCheck.reason };
        var aEl = aCheck.el;
        await ensureVisible(aEl);
        showTutorAnnotation(aEl, action.label || 'এখানে লক্ষ্য করুন', action.color || '#f59e0b');
        return { ok: true, annotated: true, change: 'changed' };
      }
      if (action.a === 'hover') {
        var hCheck = revalidate(action, snapshotId);
        if (hCheck.decision === 'stale') return { ok: false, stale: true, reason: hCheck.reason };
        var hEl = hCheck.el;
        await ensureVisible(hEl);
        if (stopped()) { hideCursorNow(); return { ok: false, stopped: true, change: 'error' }; }
        var hPoint = elementCenter(hEl);
        showRing(hEl);
        await glideTo(hPoint.x, hPoint.y);
        placeCursor(hPoint);
        var hOpts = { bubbles: true, cancelable: true, view: (hEl.ownerDocument && hEl.ownerDocument.defaultView) || window, clientX: hPoint.x, clientY: hPoint.y };
        try {
          if (typeof PointerEvent === 'function') {
            hEl.dispatchEvent(new PointerEvent('pointerover', hOpts));
            hEl.dispatchEvent(new PointerEvent('pointerenter', Object.assign({}, hOpts, { bubbles: false })));
          }
          hEl.dispatchEvent(new MouseEvent('mouseover', hOpts));
          hEl.dispatchEvent(new MouseEvent('mouseenter', Object.assign({}, hOpts, { bubbles: false })));
          hEl.dispatchEvent(new MouseEvent('mousemove', hOpts));
        } catch (e) {}
        await settle();
        scheduleCursorHide();
        return { ok: true, change: Logic.classifyChange(before, pageState()) };
      }
      if (action.a === 'select_option') {
        var sCheck = revalidate(action, snapshotId);
        if (sCheck.decision === 'stale') return { ok: false, stale: true, reason: sCheck.reason };
        var sEl = sCheck.el;
        if (Logic.isSecretElement(describe(sEl, action.ref))) {
          return { ok: false, blocked: 'secret-field', change: 'error' };
        }
        await ensureVisible(sEl);
        if (stopped()) { hideCursorNow(); return { ok: false, stopped: true, change: 'error' }; }
        var wantVal = String(action.value || '').trim().toLowerCase();
        var wantLbl = String(action.label || action.value || '').trim().toLowerCase();
        var sTag = (sEl.tagName || '').toLowerCase();
        if (sTag === 'select') {
          var matchedOpt = null;
          for (var oi = 0; oi < (sEl.options || []).length; oi++) {
            var opt = sEl.options[oi];
            var ov = String(opt.value || '').trim().toLowerCase();
            var ot = String(opt.textContent || opt.label || '').trim().toLowerCase();
            if ((wantVal && ov === wantVal) || (wantLbl && ot === wantLbl)) {
              matchedOpt = opt;
              break;
            }
          }
          if (!matchedOpt) {
            for (var oj = 0; oj < (sEl.options || []).length; oj++) {
              var opt2 = sEl.options[oj];
              var ot2 = String(opt2.textContent || opt2.label || '').trim().toLowerCase();
              if (wantLbl && ot2.indexOf(wantLbl) !== -1) { matchedOpt = opt2; break; }
            }
          }
          if (!matchedOpt) return { ok: false, reason: 'option-not-found', change: 'no_change' };
          sEl.value = matchedOpt.value;
          sEl.dispatchEvent(new Event('input', { bubbles: true }));
          sEl.dispatchEvent(new Event('change', { bubbles: true }));
          await settle();
          scheduleCursorHide();
          return { ok: true, change: Logic.classifyChange(before, pageState()) };
        }
        /* ARIA combobox / listbox fallback */
        nativeClick(sEl);
        await new Promise(function (r) { setTimeout(r, 180); });
        var options = document.querySelectorAll('[role="option"], [role="menuitem"], [role="menuitemradio"]');
        var hitOpt = null;
        for (var okIdx = 0; okIdx < options.length; okIdx++) {
          var oel = options[okIdx];
          if (isOverlayNode(oel) || !isVisible(oel)) continue;
          var txt = Logic.cleanText(oel.innerText || oel.textContent || '', 120).toLowerCase();
          var dv = String((oel.getAttribute && oel.getAttribute('data-value')) || '').trim().toLowerCase();
          if ((wantVal && dv === wantVal) || (wantLbl && (txt === wantLbl || txt.indexOf(wantLbl) !== -1))) {
            hitOpt = oel;
            break;
          }
        }
        if (!hitOpt) return { ok: false, reason: 'option-not-found', change: 'no_change' };
        nativeClick(hitOpt);
        await settle();
        scheduleCursorHide();
        return { ok: true, change: Logic.classifyChange(before, pageState()) };
      }
      if (action.a === 'click' || action.a === 'type') {
        var entry = state.refs.get(action.ref);
        /* Clicking a secret field is gated too, not only typing. */
        if (entry && Logic.isSecretElement(entry.info)) {
          return { ok: false, blocked: 'secret-field', change: 'error' };
        }
        var check = revalidate(action, snapshotId);
        if (check.decision === 'stale') return { ok: false, stale: true, reason: check.reason };
        var el = check.el;
        if (Logic.isSecretElement(describe(el, action.ref))) {
          return { ok: false, blocked: 'secret-field', change: 'error' };
        }
        await ensureVisible(el);
        if (stopped()) { hideCursorNow(); return { ok: false, stopped: true, change: 'error' }; }
        if (!el.isConnected) return { ok: false, stale: true, reason: 'disconnected' };
        showRing(el);
        var center = elementCenter(el);
        await glideTo(center.x, center.y);
        if (stopped()) { hideCursorNow(); return { ok: false, stopped: true, change: 'error' }; }
        /* Post-scroll viewport check before any click/type. */
        var again = revalidate(action, snapshotId, { requireViewport: true });
        if (again.decision === 'stale') {
          hideCursorNow();
          return { ok: false, stale: true, reason: again.reason };
        }
        el = again.el;
        if (Logic.isSecretElement(describe(el, action.ref))) {
          hideCursorNow();
          return { ok: false, blocked: 'secret-field', change: 'error' };
        }
        /* Stability: rect must not move across two frames
         * (animated targets are waited out once, then revalidated). */
        var stableOk = false;
        for (var stabTry = 0; stabTry < 5 && !stableOk; stabTry++) {
          var rectA = viewportRect(el);
          await new Promise(function (r) {
            var doneS = false;
            var fin = function () { if (!doneS) { doneS = true; r(); } };
            setTimeout(fin, 100);
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(function () {
                requestAnimationFrame(fin);
              });
            }
          });
          if (stopped()) { hideCursorNow(); return { ok: false, stopped: true, change: 'error' }; }
          stableOk = Logic.rectStable(rectA, viewportRect(el), 2);
          if (!stableOk) {
            await new Promise(function (r) { setTimeout(r, 120); });
          }
        }
        if (!stableOk) {
          hideCursorNow();
          return { ok: false, stale: true, reason: 'not-stable' };
        }
        var stableCheck = revalidate(action, snapshotId, { requireViewport: true });
        if (stableCheck.decision === 'stale') {
          hideCursorNow();
          return { ok: false, stale: true, reason: stableCheck.reason };
        }
        el = stableCheck.el;
        showRing(el);
        var point = elementCenter(el);
        placeCursor(point);
        if (action.a === 'click') {
          setCursorState('arrive-click');
          await pressEffect(point.x, point.y);
          /* Final gates after the press effect: stop/deadline and a
           * fresh revalidation. If either fails, do NOT click. */
          if (stopped()) { hideCursorNow(); return { ok: false, stopped: true, change: 'error' }; }
          var finalCheck = revalidate(action, snapshotId, { requireViewport: true });
          if (finalCheck.decision === 'stale') {
            hideCursorNow();
            return { ok: false, stale: true, reason: finalCheck.reason };
          }
          el = finalCheck.el;
          if (Logic.isSecretElement(describe(el, action.ref))) {
            hideCursorNow();
            return { ok: false, blocked: 'secret-field', change: 'error' };
          }
          nativeClick(el);
          await settle();
          scheduleCursorHide();
          return {
            ok: true,
            coords: { x: Math.round(point.x), y: Math.round(point.y) },
            change: Logic.classifyChange(before, pageState())
          };
        }
        setCursorState('arrive-type');
        /* Focus, then revalidate: focus handlers can swap the field. */
        try { el.focus(); } catch (e) {}
        if (stopped()) { hideCursorNow(); return { ok: false, stopped: true, change: 'error' }; }
        var focusCheck = revalidate(action, snapshotId, { requireViewport: true });
        if (focusCheck.decision === 'stale') {
          hideCursorNow();
          return { ok: false, stale: true, reason: focusCheck.reason };
        }
        el = focusCheck.el;
        if (Logic.isSecretElement(describe(el, action.ref))) {
          hideCursorNow();
          return { ok: false, blocked: 'secret-field', change: 'error' };
        }
        var typed = typeInto(el, action.text || '', !!action.submit, stopped);
        typed = await typed;
        if (!typed && stopped()) {
          hideCursorNow();
          return { ok: false, stopped: true, change: 'error' };
        }
        await new Promise(function (r) { setTimeout(r, reducedMotion() ? 60 : 300); });
        await settle();
        scheduleCursorHide();
        var after = pageState();
        after.valueSet = typed;
        return typed
          ? { ok: true, coords: { x: Math.round(point.x), y: Math.round(point.y) }, change: Logic.classifyChange(before, after) }
          : { ok: false, reason: 'value-not-set', coords: { x: Math.round(point.x), y: Math.round(point.y) }, change: 'error' };
      }
      return { ok: false, error: 'unsupported-in-content:' + action.a };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err), change: 'error' };
    }
  }

  function trustedSender(sender) {
    /* Only our own extension pages (panel/background) may drive the
     * page. A web page or another extension cannot. */
    if (!sender || sender.id !== api.runtime.id) return false;
    var url = String(sender.url || '');
    return url.indexOf(api.runtime.getURL('')) === 0;
  }

  api.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || typeof msg !== 'object') return;
    if (!trustedSender(sender)) return;
    if (msg.type === 'ping') { sendResponse({ ok: true }); return; }
    if (msg.type === 'mini-show') {
      /* Restore the panel-remembered collapse/expand state
       * (default expanded for a first show). */
      showMini(typeof msg.text === 'string' ? msg.text : null,
        typeof msg.collapsed === 'boolean' ? msg.collapsed : false,
        typeof msg.mode === 'string' ? msg.mode : undefined,
        msg.actionMeta || null);
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'mini-action') {
      ensureMini();
      if (typeof msg.text === 'string') setMiniStepText(msg.text);
      if (!mini.userHidden) {
        showMini(null, typeof msg.collapsed === 'boolean' ? msg.collapsed : false,
          typeof msg.mode === 'string' ? msg.mode : 'none', msg.actionMeta || null);
      } else {
        setMiniAction(typeof msg.mode === 'string' ? msg.mode : 'none', msg.actionMeta || null);
      }
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'mini-step') {
      ensureMini();
      if (typeof msg.text === 'string') setMiniStepText(msg.text);
      if (typeof msg.mode === 'string') setMiniAction(msg.mode, msg.actionMeta || null);
      /* Live steps keep the bubble/panel up, but never resurrect
       * one the user hid with × (mini-show clears that). The mic
       * stays available: collapsed bubble is one tap from it. */
      if (!mini.visible && !mini.userHidden) showMini(null,
        typeof msg.collapsed === 'boolean' ? msg.collapsed : true);
      if (msg.collapse && mini.visible) setMiniCollapsed(true);
      else if (msg.collapsed === true && mini.visible) {
        setMiniCollapsed(true);
      }
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'mini-hide') {
      setMiniAction('none', null);
      hideMini(false);
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'cursor-hide' || msg.type === 'stop') {
      if (msg.type === 'stop') {
        state.stoppedRunId = msg.runId != null ? msg.runId : state.activeRunId;
      }
      hideCursorNow();
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'show-som') {
      try {
        var count = showSomMarks(Number(msg.maxMarks) || 40);
        sendResponse({ ok: true, count: count });
      } catch (somErr) {
        sendResponse({ ok: false, count: 0 });
      }
      return;
    }
    if (msg.type === 'hide-som') {
      hideSomMarks();
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'extract-list') {
      try {
        var maxRows = Math.max(1, Math.min(200, Number(msg.maxRows) || 100));
        var candidates = [
          { sel: 'table tbody tr', kind: 'table' },
          { sel: 'article', kind: 'article' },
          { sel: '[role="listitem"]', kind: 'listitem' },
          { sel: 'main li, ul li, ol li', kind: 'list' }
        ];
        var chosenSel = '';
        var nodeList = [];
        if (typeof msg.selector === 'string' && msg.selector.trim()) {
          try {
            var customNodes = document.querySelectorAll(msg.selector.trim());
            if (customNodes.length) {
              chosenSel = msg.selector.trim();
              nodeList = Array.prototype.slice.call(customNodes, 0, maxRows);
            }
          } catch (selErr) { /* fall back to auto detection */ }
        }
        if (!nodeList.length) {
          for (var ci = 0; ci < candidates.length; ci++) {
            var found = document.querySelectorAll(candidates[ci].sel);
            if (found.length >= 2) {
              chosenSel = candidates[ci].sel;
              nodeList = Array.prototype.slice.call(found, 0, maxRows);
              break;
            }
          }
        }
        var rows = [];
        for (var ri = 0; ri < nodeList.length; ri++) {
          var node = nodeList[ri];
          if (isOverlayNode(node)) continue;
          if (node.querySelector && node.querySelector('input[type="password"]')) continue;
          var txt = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
          if (!txt || txt.length < 2) continue;
          var headEl = node.querySelector ? node.querySelector('h1,h2,h3,h4,strong,a') : null;
          var title = headEl ? (headEl.innerText || headEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
          var linkEl = node.tagName === 'A' ? node : (node.querySelector ? node.querySelector('a[href]') : null);
          var link = linkEl && linkEl.href ? String(linkEl.href) : '';
          rows.push({
            title: title.slice(0, 180),
            text: txt.slice(0, 400),
            link: /^https?:\/\//i.test(link) ? link : ''
          });
        }
        sendResponse({
          ok: true,
          selectorUsed: chosenSel,
          count: rows.length,
          rows: Logic.sanitizeExtractedRows(rows)
        });
      } catch (extErr) {
        sendResponse({ ok: false, error: 'extract-failed', rows: [] });
      }
      return;
    }
    if (msg.type === 'handover-watch-start') {
      sendResponse(startHandoverWatch(msg));
      return;
    }
    if (msg.type === 'handover-watch-stop') {
      stopHandoverWatch();
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'set-show-badges') {
      showBadgesEnabled = !!msg.enabled;
      if (!showBadgesEnabled) hideBadges();
      sendResponse({ ok: true, enabled: showBadgesEnabled });
      return;
    }
    if (msg.type === 'snapshot') {
      if (typeof msg.showBadges === 'boolean') {
        showBadgesEnabled = msg.showBadges;
        if (!showBadgesEnabled) hideBadges();
      }
      /* Wait (bounded) for the stored shop taint before deciding
       * customerDataPage; unknown taint fails closed. */
      awaitShopTaint(2000).then(function (taintKnown) {
        try {
          sendResponse({ ok: true, snapshot: takeSnapshot(!taintKnown) });
        } catch (err) {
          sendResponse({ ok: false, error: String(err && err.message || err) });
        }
      });
      return true; /* async sendResponse */
    }
    if (msg.type === 'wait-settle') {
      var settleMax = Math.max(150, Math.min(5000, Number(msg.timeoutMs) || 1200));
      var settleStart = Date.now();
      var doneSettle = function (settled) {
        var iframeCount = 0;
        var accessibleCount = 0;
        try {
          var frames = document.querySelectorAll('iframe');
          iframeCount = frames.length;
          for (var fi = 0; fi < frames.length; fi++) {
            try {
              if (frames[fi].contentDocument && frames[fi].contentDocument.body) {
                accessibleCount++;
              }
            } catch (crossErr) { /* cross-origin frame skipped safely */ }
          }
        } catch (e) {}
        sendResponse({
          ok: true,
          settled: !!settled,
          waitedMs: Date.now() - settleStart,
          iframeCount: iframeCount,
          accessibleIframeCount: accessibleCount
        });
      };
      if (typeof MutationObserver !== 'function' || !document.documentElement) {
        setTimeout(function () { doneSettle(true); }, Math.min(250, settleMax));
        return true;
      }
      var finished = false;
      var quietTimer = null;
      var hardTimer = null;
      var obs = null;
      var finish = function (settled) {
        if (finished) return;
        finished = true;
        if (quietTimer) clearTimeout(quietTimer);
        if (hardTimer) clearTimeout(hardTimer);
        if (obs) { try { obs.disconnect(); } catch (e) {} }
        doneSettle(settled);
      };
      var resetQuiet = function () {
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(function () { finish(true); }, 220);
      };
      try {
        obs = new MutationObserver(resetQuiet);
        obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
        resetQuiet();
        hardTimer = setTimeout(function () { finish(false); }, settleMax);
      } catch (e) {
        finish(true);
      }
      return true;
    }
    if (msg.type === 'execute') {
      var validated = Logic.validateAction(msg.action);
      var snapshotId = parseInt(msg.snapshotId, 10);
      if (!validated.ok || !isFinite(snapshotId) || snapshotId < 0 ||
          (validated.action.ref != null && validated.action.ref > Logic.MAX_REFS)) {
        sendResponse({ ok: false, error: 'bad-action', change: 'error' });
        return;
      }
      execute(validated.action, snapshotId, {
        runId: msg.runId != null ? msg.runId : null,
        deadline: typeof msg.deadline === 'number' ? msg.deadline : 0
      }).then(sendResponse);
      return true;
    }
    if (msg.type === 'webmcp-discover') {
      try {
        var mc = typeof navigator !== 'undefined' ? navigator.modelContext : null;
        if (!mc) { sendResponse({ ok: true, supported: false, tools: [] }); return; }
        var getter = typeof mc.getTools === 'function' ? mc.getTools()
          : (typeof mc.listTools === 'function' ? mc.listTools() : null);
        Promise.resolve(getter || []).then(function (raw) {
          var list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.tools) ? raw.tools : []);
          sendResponse({
            ok: true,
            supported: true,
            origin: location.origin,
            tools: Logic.sanitizeWebMcpTools(list, location.origin)
          });
        }).catch(function () {
          sendResponse({ ok: true, supported: true, origin: location.origin, tools: [] });
        });
        return true;
      } catch (e) {
        sendResponse({ ok: false, supported: false, tools: [] });
        return;
      }
    }
    if (msg.type === 'webmcp-call') {
      var toolName = typeof msg.tool === 'string' ? msg.tool.trim() : '';
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(toolName)) {
        sendResponse({ ok: false, error: 'bad-tool' });
        return;
      }
      if (msg.expectedOrigin && location.origin !== msg.expectedOrigin) {
        sendResponse({ ok: false, error: 'origin-mismatch' });
        return;
      }
      try {
        var mcCall = typeof navigator !== 'undefined' ? navigator.modelContext : null;
        if (!mcCall || (typeof mcCall.executeTool !== 'function' && typeof mcCall.callTool !== 'function')) {
          sendResponse({ ok: false, error: 'webmcp-unavailable' });
          return;
        }
        var args = (msg.args && typeof msg.args === 'object' && !Array.isArray(msg.args)) ? msg.args : {};
        var invoker = typeof mcCall.executeTool === 'function'
          ? mcCall.executeTool(toolName, args)
          : mcCall.callTool(toolName, args);
        Promise.resolve(invoker).then(function (out) {
          var safeText = '';
          try {
            safeText = Logic.cleanText(Logic.redactSensitiveText(
              Logic.redactCustomerText(typeof out === 'string' ? out : JSON.stringify(out || {}))), 800);
          } catch (e) {}
          sendResponse({ ok: true, result: safeText });
        }).catch(function () {
          sendResponse({ ok: false, error: 'webmcp-call-failed' });
        });
        return true;
      } catch (e) {
        sendResponse({ ok: false, error: 'webmcp-call-failed' });
        return;
      }
    }
    if (msg.type === 'select-cascade') {
      var ref = Number(msg.ref);
      var entry = isFinite(ref) && ref >= 1 ? state.refs.get(ref) : null;
      var srcEl = entry && entry.el && entry.el.isConnected ? entry.el : null;
      if (!srcEl || (srcEl.tagName || '').toLowerCase() !== 'select') {
        sendResponse({ ok: false, error: 'select-not-found' });
        return;
      }
      var nextSel = null;
      if (typeof msg.nextRef === 'number' && state.refs.get(msg.nextRef)) {
        nextSel = state.refs.get(msg.nextRef).el;
      } else if (typeof msg.nextSelector === 'string' && msg.nextSelector.length < 160) {
        try { nextSel = document.querySelector(msg.nextSelector); } catch (e) { nextSel = null; }
      }
      var countRealOptions = function (sel) {
        if (!sel || !sel.options) return 0;
        var c = 0;
        for (var i = 0; i < sel.options.length; i++) {
          var v = String(sel.options[i].value || '').trim();
          var t = String(sel.options[i].textContent || '').trim();
          if (v && v !== '-1' && !/(select|choose|বেছে নিন|নির্বাচন করুন)/i.test(t)) c++;
        }
        return c;
      };
      var beforeOpts = nextSel ? countRealOptions(nextSel) : 0;
      var beforeSig = nextSel ? Array.prototype.map.call(nextSel.options || [], function (o) { return o.value; }).slice(0, 20).join('|') : '';
      var wantV = String(msg.value || '').trim().toLowerCase();
      var wantL = String(msg.label || msg.value || '').trim().toLowerCase();
      var hit = null;
      for (var oi = 0; oi < (srcEl.options || []).length; oi++) {
        var opt = srcEl.options[oi];
        var ov = String(opt.value || '').trim().toLowerCase();
        var ot = String(opt.textContent || opt.label || '').trim().toLowerCase();
        if ((wantV && ov === wantV) || (wantL && (ot === wantL || ot.indexOf(wantL) !== -1))) {
          hit = opt;
          break;
        }
      }
      if (!hit) { sendResponse({ ok: false, error: 'option-not-found' }); return; }
      srcEl.value = hit.value;
      srcEl.dispatchEvent(new Event('input', { bubbles: true }));
      srcEl.dispatchEvent(new Event('change', { bubbles: true }));
      var maxWait = Math.max(400, Math.min(6000, Number(msg.timeoutMs) || 3500));
      var started = Date.now();
      var finished = false;
      var finish = function (loaded) {
        if (finished) return;
        finished = true;
        if (obs) { try { obs.disconnect(); } catch (e) {} }
        clearTimeout(hardTimer);
        sendResponse({
          ok: true,
          loaded: !!loaded,
          waitedMs: Date.now() - started,
          nextOptionCount: nextSel ? countRealOptions(nextSel) : null
        });
      };
      if (!nextSel) {
        setTimeout(function () { finish(true); }, 350);
        return true;
      }
      var checkNext = function () {
        var curCount = countRealOptions(nextSel);
        var curSig = Array.prototype.map.call(nextSel.options || [], function (o) { return o.value; }).slice(0, 20).join('|');
        if (curCount > 0 && (curCount !== beforeOpts || curSig !== beforeSig)) {
          finish(true);
        }
      };
      var obs = null;
      try {
        obs = new MutationObserver(checkNext);
        obs.observe(nextSel, { childList: true, subtree: true, attributes: true });
      } catch (e) {}
      var hardTimer = setTimeout(function () { finish(countRealOptions(nextSel) > 0); }, maxWait);
      return true;
    }
    if (msg.type === 'list-cross-origin-frames') {
      var xFrames = [];
      try {
        var iframes = document.querySelectorAll('iframe');
        for (var fi = 0; fi < iframes.length && xFrames.length < 15; fi++) {
          var fr = iframes[fi];
          var isCross = false;
          try { if (!fr.contentDocument) isCross = true; } catch (e) { isCross = true; }
          if (!isCross) continue;
          var r = fr.getBoundingClientRect ? fr.getBoundingClientRect() : null;
          if (!r || r.width < 20 || r.height < 20) continue;
          var fOrigin = '';
          try { fOrigin = new URL(fr.getAttribute('src') || '', location.href).origin; } catch (e) {}
          if (!fOrigin || fOrigin === 'null') continue;
          xFrames.push({
            origin: fOrigin,
            title: Logic.cleanText(fr.getAttribute('title') || fr.getAttribute('name') || '', 60),
            x: Math.round(r.left), y: Math.round(r.top),
            w: Math.round(r.width), h: Math.round(r.height)
          });
        }
      } catch (e) {}
      sendResponse({ ok: true, frames: xFrames });
      return;
    }
    if (msg.type === 'tutor-annotate') {
      var tEntry = state.refs.get(Number(msg.ref));
      if (!tEntry || !tEntry.el || !tEntry.el.isConnected) {
        sendResponse({ ok: false, reason: 'stale-ref' });
        return;
      }
      try { tEntry.el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) {}
      showTutorAnnotation(tEntry.el, msg.label || 'এখানে ক্লিক করুন', msg.color || '#f59e0b');
      sendResponse({ ok: true });
      return;
    }
  });

  /* ---------- Skydive-style Tutor Annotation Overlay ---------- */
  var tutorTimer = null;
  var tutorHost = null;
  function showTutorAnnotation(el, labelText, color) {
    try {
      if (tutorTimer) { clearTimeout(tutorTimer); tutorTimer = null; }
      if (tutorHost && tutorHost.parentNode) tutorHost.parentNode.removeChild(tutorHost);
      tutorHost = null;
      if (!el || !el.getBoundingClientRect) return;
      var rect = el.getBoundingClientRect();
      if (!rect || rect.width < 2 || rect.height < 2) return;
      var safeColor = /^#[0-9a-fA-F]{3,8}$/.test(String(color || '')) ? color : '#f59e0b';
      var host = document.createElement('div');
      host.setAttribute('data-ba-overlay', 'tutor');
      host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483645;';
      var tutorShadowOpts = { mode: 'closed' };
      var root = host.attachShadow ? host.attachShadow(tutorShadowOpts) : host;
      var ring = document.createElement('div');
      ring.style.cssText = 'position:fixed;left:' + Math.round(rect.left - 4) + 'px;top:' + Math.round(rect.top - 4) +
        'px;width:' + Math.round(rect.width + 8) + 'px;height:' + Math.round(rect.height + 8) +
        'px;border:3px solid ' + safeColor + ';border-radius:10px;box-shadow:0 0 0 4px rgba(245,158,11,0.22);pointer-events:none;';
      var tip = document.createElement('div');
      tip.textContent = Logic.cleanText(String(labelText || ''), 120);
      var tipTop = Math.max(8, Math.round(rect.top - 36));
      tip.style.cssText = 'position:fixed;left:' + Math.max(8, Math.round(rect.left)) + 'px;top:' + tipTop +
        'px;background:#111827;color:#fff;font:600 12px/1.3 system-ui,sans-serif;padding:5px 10px;border-radius:8px;border:1px solid ' + safeColor + ';pointer-events:none;max-width:260px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
      root.appendChild(ring);
      if (tip.textContent) root.appendChild(tip);
      (document.documentElement || document.body).appendChild(host);
      tutorHost = host;
      tutorTimer = setTimeout(function () {
        if (tutorHost && tutorHost.parentNode) tutorHost.parentNode.removeChild(tutorHost);
        tutorHost = null;
        tutorTimer = null;
      }, 4500);
    } catch (e) {}
  }

  /* ---------- Skydive-style Instant Human Takeover ---------- */
  var lastTakeoverAt = 0;
  function notifyHumanTakeover(ev, kind) {
    if (!ev || ev.isTrusted !== true) return;
    if (!state.activeRunId) return;
    if (ev.target && isOverlayNode(ev.target)) return;
    var now = Date.now();
    if (now - lastTakeoverAt < 1200) return;
    lastTakeoverAt = now;
    try {
      if (api && api.runtime && typeof api.runtime.sendMessage === 'function') {
        var p = api.runtime.sendMessage({
          type: 'user-takeover',
          kind: kind,
          runId: state.activeRunId,
          ts: now
        });
        if (p && typeof p.catch === 'function') p.catch(function () {});
      }
    } catch (e) {}
  }
  try {
    document.addEventListener('pointerdown', function (ev) {
      if (ev && ev.isTrusted) notifyHumanTakeover(ev, 'pointer');
    }, true);
    document.addEventListener('keydown', function (ev) {
      if (ev && ev.isTrusted && (ev.key === 'Escape' || ev.key === 'Tab' || (ev.key && ev.key.length === 1))) {
        notifyHumanTakeover(ev, 'keyboard');
      }
    }, true);
  } catch (e) {}
})();
