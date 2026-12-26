'use strict';
/* Browser Agent background: thin. Agent loop lives in the panel page.
 * Chrome: MV3 service worker + sidePanel. Firefox: MV3 event page,
 * sidebar on desktop, panel-as-tab on Firefox Android (no sidebar).
 *
 * Tab pinning: Firefox Android tabs have no lastAccessed and the panel
 * is itself a tab, so "most recent web tab" guessing picks the wrong
 * page. Instead we capture the source tab on the action click and
 * track tab activation order; the panel pins exactly one tab per run.
 *
 * Single-run lease: duplicate panels (sidePanel + panel-as-tab, or
 * two panel tabs) must not run the agent concurrently. The
 * background owns one global lease {owner, tabId, acquiredAt,
 * expiresAt}; the holding panel heartbeats to extend it, and expiry
 * frees it if that panel closes/crashes. Pure decision logic is
 * exported for Node tests; the IIFE no-ops without extension APIs. */
var BrowserAgentRunLease = (function () {
  var LEASE_TTL_MS = 45 * 1000;

  function isActive(lease, now) {
    return !!(lease && lease.owner && lease.expiresAt > now);
  }
  function pruneLease(lease, now) {
    return isActive(lease, now) ? lease : null;
  }
  /* req: {action: acquire|heartbeat|release|status, owner, tabId}.
   * Returns {granted, active, mine, released, lease} where lease is
   * the lease to store after this decision (null when free). */
  function leaseDecision(current, req, now, ttlMs) {
    req = req || {};
    now = now == null ? Date.now() : now;
    var ttl = ttlMs || LEASE_TTL_MS;
    var active = isActive(current, now);
    var mine = active && !!req.owner && current.owner === req.owner;
    if (req.action === 'status') {
      return { granted: mine, active: active, mine: mine,
        released: false, lease: active ? current : null };
    }
    if (req.action === 'release') {
      if (current && req.owner && current.owner === req.owner) {
        return { granted: false, active: false, mine: false,
          released: true, lease: null };
      }
      return { granted: false, active: active, mine: mine,
        released: false, lease: active ? current : null };
    }
    if (req.action === 'acquire' || req.action === 'heartbeat') {
      if (!req.owner) {
        return { granted: false, active: active, mine: false,
          released: false, lease: active ? current : null };
      }
      if (active && !mine) {
        return { granted: false, active: true, mine: false,
          released: false, lease: current };
      }
      if (req.action === 'heartbeat' && !mine) {
        /* A heartbeat alone never grants: one landing after a
         * release (or after expiry while the panel slept) must
         * not resurrect the lease. The panel stops fail-closed
         * and re-acquires explicitly for a new run. */
        return { granted: false, active: active, mine: false,
          released: false, lease: active ? current : null };
      }
      /* Free/expired acquire, or our own heartbeat: grant/extend. */
      var lease = {
        owner: req.owner,
        tabId: req.tabId != null ? req.tabId
          : (mine ? current.tabId : null),
        acquiredAt: mine ? current.acquiredAt : now,
        expiresAt: now + ttl
      };
      return { granted: true, active: true, mine: true,
        released: false, lease: lease };
    }
    return { granted: false, active: active, mine: mine,
      released: false, lease: active ? current : null };
  }

  return {
    LEASE_TTL_MS: LEASE_TTL_MS,
    isActive: isActive,
    pruneLease: pruneLease,
    leaseDecision: leaseDecision
  };
})();
if (typeof module !== 'undefined' && module.exports) {
  module.exports = BrowserAgentRunLease;
}
if (typeof globalThis !== 'undefined') {
  globalThis.BrowserAgentRunLease = BrowserAgentRunLease;
}

(function () {
  var api = globalThis.browser ?? globalThis.chrome;
  if (!api) return;
  if (typeof importScripts === 'function') {
    try { importScripts('logic.js'); } catch (e) { /* logic not needed here */ }
    try { importScripts('github-client.js'); } catch (e) { /* github helper optional */ }
  }

  var captured = null;      /* {id, url, title, windowId, at} from action click */
  var activatedIds = [];    /* most-recent-first web tab ids */
  var runLease = null;      /* single-run lease, see BrowserAgentRunLease */
  var leaseRestored = false;
  var leaseRestoreFailed = false;

  function isWeb(tab) { return !!tab && /^https?:\/\//.test(tab.url || ''); }

  function rememberActivated(tab) {
    if (!isWeb(tab)) return;
    activatedIds = [tab.id].concat(activatedIds.filter(function (id) { return id !== tab.id; })).slice(0, 20);
    persist();
  }

  function persist() {
    /* storage.session survives event-page restarts; fall back to local
     * (the panel re-validates the tab still exists before pinning). */
    var store = (api.storage && (api.storage.session || api.storage.local)) || null;
    if (!store) return;
    try {
      var p = store.set({ baCapturedTab: captured, baActivatedIds: activatedIds });
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  }

  /* Returns a promise that settles when the lease write lands
   * (or fails): callers await it BEFORE answering, so a granted
   * lease is durable before the panel acts on it — a background
   * restart right after the reply cannot lose it. */
  var leasePersistChain = Promise.resolve();
  function persistLease() {
    var store = (api.storage && (api.storage.session || api.storage.local)) || null;
    if (!store) return Promise.resolve(true);
    /* Capture the lease at decision time and serialize writes:
     * an acquire write landing after a later release write
     * would resurrect the lease in storage. Resolves false on
     * failure so a grant that is not durable is not answered
     * as granted. */
    var runLeaseSnapshot = runLease;
    var write = leasePersistChain.then(function () {
      return (function (runLease) {
        return Promise.resolve(store.set({ baRunLease: runLease }));
      })(runLeaseSnapshot)
        .then(function () { return true; },
          function () { return false; });
    });
    leasePersistChain = write.then(function () {},
      function () {});
    return write;
  }

  function restore() {
    var store = (api.storage && (api.storage.session || api.storage.local)) || null;
    if (!store) return Promise.resolve();
    return Promise.resolve(store.get(['baCapturedTab', 'baActivatedIds', 'baRunLease']))
      .then(function (data) {
        leaseRestoreFailed = false;
        if (data && data.baCapturedTab && !captured) {
          /* Expired captures are dropped, never revived. */
          var at = data.baCapturedTab.at;
          if (at == null || Date.now() - at <= 15 * 60 * 1000) captured = data.baCapturedTab;
        }
        if (data && Array.isArray(data.baActivatedIds) && !activatedIds.length) {
          activatedIds = data.baActivatedIds;
        }
        if (!leaseRestored) {
          /* First restore only, so a later restore cannot resurrect
           * a lease that was released in the meantime. Expired
           * leases are dropped, never revived. */
          leaseRestored = true;
          runLease = BrowserAgentRunLease.pruneLease(
            data && data.baRunLease, Date.now());
        }
      }).catch(function () {
        /* Lease state unknown: lease decisions fail closed
         * (and retry the restore) instead of assuming free. */
        if (!leaseRestored) leaseRestoreFailed = true;
      });
  }

  function openPanel(tab) {
    if (isWeb(tab)) {
      captured = { id: tab.id, url: tab.url, title: tab.title || '', windowId: tab.windowId, at: Date.now() };
      rememberActivated(tab);
    }
    persist();
    var windowId = tab && tab.windowId;
    if (api.sidePanel && typeof api.sidePanel.open === 'function' && windowId != null) {
      return Promise.resolve(api.sidePanel.open({ windowId: windowId })).catch(openAsTab);
    }
    if (api.sidebarAction && typeof api.sidebarAction.open === 'function') {
      return Promise.resolve(api.sidebarAction.open()).catch(openAsTab);
    }
    return openAsTab();
  }

  /* Panel-as-tab (Firefox Android + Lemur/Quetta Android, where
   * there is no sidePanel/sidebar and a popup would close on the
   * secret step): focus an existing panel tab and its window.
   * Duplicate panel tabs are NEVER closed here: one of them may
   * be mid-run (agent loop / pause card lives in the panel page),
   * and closing it would kill the run. The user can close extras
   * by hand. */
  function openAsTab() {
    var url = api.runtime.getURL('panel.html');
    return api.tabs.query({ url: url }).then(function (tabs) {
      tabs = tabs || [];
      if (!tabs.length) return api.tabs.create({ url: url });
      var first = tabs[0];
      return Promise.resolve(api.tabs.update(first.id, { active: true }))
      .then(function (tab) {
        var wid = (tab && tab.windowId != null) ? tab.windowId : first.windowId;
        if (wid != null && api.windows && api.windows.update) {
          return Promise.resolve(api.windows.update(wid, { focused: true }))
            .catch(function () { return tab; });
        }
        return tab;
      });
    }).catch(function () {
      return api.tabs.create({ url: url });
    });
  }

  if (api.action && api.action.onClicked) {
    api.action.onClicked.addListener(function (tab) { openPanel(tab); });
  }
  if (api.tabs && api.tabs.onActivated) {
    api.tabs.onActivated.addListener(function (info) {
      if (!info || info.tabId == null) return;
      Promise.resolve(api.tabs.get(info.tabId)).then(rememberActivated).catch(function () {});
    });
  }
  /* Deliberately NO onUpdated rewrite of captured.url/title: the
   * capture records where the user opened the panel from. If the tab
   * is later reused for a different origin, the panel's reuse guard
   * must see the mismatch and ask, not silently follow the tab. */
  if (api.tabs && api.tabs.onRemoved) {
    api.tabs.onRemoved.addListener(function (tabId) {
      activatedIds = activatedIds.filter(function (id) { return id !== tabId; });
      if (captured && captured.id === tabId) captured = null;
      persist();
    });
  }
  /* Lease decisions wait for the initial restore, then run one at a
   * time in message order: each check-and-set is synchronous, so two
   * panels acquiring at once cannot both be granted. */

  /* GitHub Device Flow is owned by the background, NOT the panel tab.
   * On Lemur/Firefox Android the panel is a tab: switching to the
   * GitHub authorize tab throttles/discards its timers, so panel-only
   * polling could sit on "waiting" forever after Authorize. The
   * background polls on the server interval, stores the token itself,
   * and the panel only reads status. State (incl. device_code) lives
   * in storage.session where available; alarms wake a killed worker. */
  var ghDevice = null;
  var ghDeviceTimer = null;
  var ghDevicePolling = false;
  var ghDeviceRestored = false;
  var ghDeviceGeneration = 0;
  function ghDeviceStore() {
    return (api.storage && (api.storage.session || api.storage.local)) || null;
  }
  function ghDevicePublic() {
    if (!ghDevice) return { ok: true, status: 'idle' };
    return {
      ok: ghDevice.status !== 'error',
      status: ghDevice.status,
      userCode: ghDevice.userCode || '',
      verificationUri: ghDevice.verificationUri || 'https://github.com/login/device',
      verificationUriComplete: ghDevice.verificationUriComplete || ghDevice.verificationUri || 'https://github.com/login/device',
      expiresAt: ghDevice.expiresAt || 0,
      expiresIn: Math.max(0, Math.ceil(((ghDevice.expiresAt || 0) - Date.now()) / 1000)),
      interval: Math.round((ghDevice.intervalMs || 5000) / 1000),
      nextPollInMs: Math.max(0, (ghDevice.nextPollAt || 0) - Date.now()),
      error: ghDevice.error || '',
      masked: ghDevice.masked || ''
    };
  }
  var ghDevicePersistChain = Promise.resolve();
  function ghDevicePersist() {
    var store = ghDeviceStore();
    if (!store) return Promise.resolve(false);
    var snapshot = ghDevice ? JSON.parse(JSON.stringify(ghDevice)) : null;
    var write = ghDevicePersistChain.then(function () {
      return Promise.resolve(store.set({ baGithubDevice: snapshot }))
        .then(function () { return true; }, function () { return false; });
    });
    ghDevicePersistChain = write.then(function () {}, function () {});
    return write;
  }
  function ghDeviceSchedule() {
    if (ghDeviceTimer) { clearTimeout(ghDeviceTimer); ghDeviceTimer = null; }
    if (!ghDevice || ghDevice.status !== 'pending') {
      if (api.alarms && api.alarms.clear) {
        try { Promise.resolve(api.alarms.clear('ba-github-device')).catch(function () {}); } catch (e) {}
      }
      return;
    }
    var delay = Math.max(0, (ghDevice.nextPollAt || 0) - Date.now());
    ghDeviceTimer = setTimeout(function () { ghDevicePoll(); }, delay);
    if (api.alarms && api.alarms.create) {
      try {
        Promise.resolve(api.alarms.create('ba-github-device', {
          delayInMinutes: Math.max(0.5, delay / 60000)
        })).catch(function () {});
      } catch (e) {}
    }
  }
  function ghDeviceFinish(status, error, masked) {
    ghDevice = {
      status: status, error: error || '', masked: masked || '',
      userCode: ghDevice ? ghDevice.userCode : '',
      verificationUri: ghDevice ? ghDevice.verificationUri : 'https://github.com/login/device',
      verificationUriComplete: ghDevice ? (ghDevice.verificationUriComplete || '') : '',
      expiresAt: ghDevice ? ghDevice.expiresAt : 0,
      intervalMs: ghDevice ? ghDevice.intervalMs : 5000,
      nextPollAt: 0, updatedAt: Date.now()
    };
    ghDeviceSchedule();
    return ghDevicePersist().then(function () { return ghDevicePublic(); });
  }
  function ghDevicePoll() {
    if (ghDevicePolling) return Promise.resolve(ghDevicePublic());
    ghDevicePolling = true;
    var generation = ghDeviceGeneration;
    return ghDeviceRestore().then(function () {
      if (!ghDevice || ghDevice.status !== 'pending' || !ghDevice.deviceCode) {
        return ghDevicePublic();
      }
      if (Date.now() > ghDevice.expiresAt) return ghDeviceFinish('expired', 'expired_token');
      if (Date.now() < (ghDevice.nextPollAt || 0)) {
        ghDeviceSchedule();
        return ghDevicePublic();
      }
      var GH = globalThis.BrowserAgentGitHub;
      if (!GH) return ghDeviceFinish('error', 'missing-helper');
      var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var fetchTimer = controller ? setTimeout(function () { controller.abort(); }, 20000) : null;
      return fetch(GH.GITHUB_ORIGIN + '/login/oauth/access_token', {
        method: 'POST',
        headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'client_id=' + encodeURIComponent(GH.DEFAULT_CLIENT_ID) +
          '&device_code=' + encodeURIComponent(ghDevice.deviceCode) +
          '&grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:device_code'),
        credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        signal: controller ? controller.signal : undefined
      }).then(function (r) {
        return r.json().catch(function () { return null; }).then(function (data) {
          if (r.status >= 500 && !(data && data.access_token)) return { error: 'network' };
          return data;
        });
      }).then(function (data) {
        if (fetchTimer) clearTimeout(fetchTimer);
        if (generation !== ghDeviceGeneration || !ghDevice || ghDevice.status !== 'pending') return ghDevicePublic();
        var parsed = GH.parseAccessTokenResponse(data);
        if (parsed.status === 'pending') {
          ghDevice.networkFailures = 0;
          ghDevice.nextPollAt = Date.now() + ghDevice.intervalMs;
          ghDevice.updatedAt = Date.now();
          return ghDevicePersist().then(function () {
            ghDeviceSchedule(); return ghDevicePublic();
          });
        }
        if (parsed.status === 'slow_down') {
          /* GitHub requires +5s on slow_down; ignoring it keeps the
           * flow in slow_down and Authorize is never observed. */
          ghDevice.intervalMs = Math.max(ghDevice.intervalMs + 5000,
            (Number(parsed.interval) || 10) * 1000);
          ghDevice.nextPollAt = Date.now() + ghDevice.intervalMs;
          ghDevice.updatedAt = Date.now();
          return ghDevicePersist().then(function () {
            ghDeviceSchedule(); return ghDevicePublic();
          });
        }
        if (parsed.status === 'ok' && parsed.token) {
          var masked = parsed.masked || GH.maskToken(parsed.token);
          var local = api.storage && api.storage.local;
          var save = local
            ? Promise.resolve(local.set({ baGithubToken: parsed.token }))
            : Promise.reject(new Error('no-storage'));
          return save.then(function () {
            if (generation !== ghDeviceGeneration) {
              if (local) {
                return Promise.resolve(local.set({ baGithubToken: '' }))
                  .catch(function () {}).then(function () { return ghDevicePublic(); });
              }
              return ghDevicePublic();
            }
            return ghDeviceFinish('ok', '', masked);
          }, function () {
            if (generation !== ghDeviceGeneration) return ghDevicePublic();
            return ghDeviceFinish('error', 'storage');
          });
        }
        if (parsed.status === 'error' && (parsed.error !== 'incorrect_client' && parsed.error !== 'device_flow_disabled' && parsed.error !== 'incorrect_device_code')) {
          ghDevice.networkFailures = (ghDevice.networkFailures || 0) + 1;
          ghDevice.nextPollAt = Math.min(ghDevice.expiresAt, Date.now() + Math.max(ghDevice.intervalMs,
            Math.min(30000, ghDevice.intervalMs * ghDevice.networkFailures)));
          return ghDevicePersist().then(function () { ghDeviceSchedule(); return ghDevicePublic(); });
        }
        if (parsed.status === 'expired') return ghDeviceFinish('expired', parsed.error);
        if (parsed.status === 'denied') return ghDeviceFinish('denied', parsed.error);
        return ghDeviceFinish('error', parsed.error || 'unknown');
      }).catch(function () {
        if (fetchTimer) clearTimeout(fetchTimer);
        if (generation !== ghDeviceGeneration || !ghDevice || ghDevice.status !== 'pending') return ghDevicePublic();
        ghDevice.networkFailures = (ghDevice.networkFailures || 0) + 1;
        ghDevice.nextPollAt = Math.min(ghDevice.expiresAt, Date.now() + Math.max(ghDevice.intervalMs,
          Math.min(30000, ghDevice.intervalMs * ghDevice.networkFailures)));
        ghDevice.updatedAt = Date.now();
        return ghDevicePersist().then(function () {
          ghDeviceSchedule(); return ghDevicePublic();
        });
      });
    }).then(function (out) {
      ghDevicePolling = false;
      return out;
    }, function () {
      ghDevicePolling = false;
      return ghDevicePublic();
    });
  }
  function ghDeviceRestore() {
    if (ghDeviceRestored) return Promise.resolve();
    var restoreGeneration = ghDeviceGeneration;
    var store = ghDeviceStore();
    if (!store) { ghDeviceRestored = true; return Promise.resolve(); }
    return ghDevicePersistChain.then(function () {
      return store.get(['baGithubDevice']);
    }).then(function (data) {
      ghDeviceRestored = true;
      var saved = data && data.baGithubDevice;
      if (saved && typeof saved === 'object' && !ghDevice && restoreGeneration === ghDeviceGeneration) {
        ghDevice = saved;
        if (ghDevice.status === 'pending') {
          if (Date.now() > (ghDevice.expiresAt || 0)) {
            ghDevice.status = 'expired'; ghDevice.deviceCode = ''; ghDevicePersist();
          } else {
            ghDeviceSchedule();
          }
        }
      }
    }).catch(function () {
      if (restoreGeneration === ghDeviceGeneration) ghDeviceRestored = false;
    });
  }
  if (api.alarms && api.alarms.onAlarm) {
    api.alarms.onAlarm.addListener(function (alarm) {
      if (alarm && alarm.name === 'ba-github-device') ghDevicePoll();
    });
  }
  ghDeviceRestore().then(function () {
    if (ghDevice && ghDevice.status === 'pending') ghDevicePoll();
  });

  var initialRestore = restore();
  var LEASE_ACTIONS = {
    'run-lease-acquire': 'acquire',
    'run-lease-heartbeat': 'heartbeat',
    'run-lease-release': 'release',
    'run-lease-status': 'status'
  };
  if (api.runtime && api.runtime.onMessage) {
    api.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
      if (!msg || typeof msg.type !== 'string') return;
      if (!sender || sender.id !== api.runtime.id) return;
      if (msg.type === 'voice-consent-check') {
        /* Mini-mic consent gate, fail closed. Firefox declares
         * voice categories optional: both must be positively
         * present in data_collection. Non-Firefox has no such
         * field (mic permission is the gate). Anything
         * unreadable answers ok:false; the panel fallback then
         * requests consent / explains in Bengali. */
        var isFirefox = typeof api.runtime.getBrowserInfo === 'function' ||
          /Firefox\//.test(String(
            (typeof navigator !== 'undefined' && navigator.userAgent) || ''));
        if (!api.permissions ||
            typeof api.permissions.getAll !== 'function') {
          sendResponse({ ok: !isFirefox });
          return;
        }
        Promise.resolve(api.permissions.getAll()).then(function (perms) {
          var dc = perms && Array.isArray(perms.data_collection)
            ? perms.data_collection : null;
          if (!dc) { sendResponse({ ok: !isFirefox }); return; }
          /* personallyIdentifyingInfo is required (shop/scan/photo);
           * optional voice consent = personalCommunications only. */
          sendResponse({ ok:
            dc.indexOf('personalCommunications') !== -1 });
        }).catch(function () { sendResponse({ ok: false }); });
        return true;
      }
      if (msg.type === 'get-source-tab') {
        restore().then(function () {
          sendResponse({ ok: true, captured: captured, activatedIds: activatedIds.slice() });
        });
        return true;
      }
      if (msg.type === 'cdp-status' || msg.type === 'cdp-attach' || msg.type === 'cdp-detach' ||
          msg.type === 'cdp-mouse-click' || msg.type === 'cdp-insert-text' ||
          msg.type === 'cdp-dispatch-key' || msg.type === 'cdp-handle-dialog' ||
          msg.type === 'cdp-get-diagnostics' || msg.type === 'cdp-get-ax-tree' ||
          msg.type === 'cdp-list-frames' || msg.type === 'cdp-set-file-path' ||
          msg.type === 'cdp-screencast-start' || msg.type === 'cdp-screencast-stop') {
        if (!sender.url || !/^((chrome|moz|chrome-extension|moz-extension):|extension:)/.test(sender.url)) {
          sendResponse({ ok: false, error: 'panel-only' });
          return;
        }
        var cdpAvailable = !!(api.debugger && typeof api.debugger.attach === 'function' &&
          typeof api.debugger.sendCommand === 'function' && typeof api.debugger.detach === 'function');
        if (!cdpAvailable || !api.permissions || typeof api.permissions.contains !== 'function') {
          sendResponse({ ok: false, supported: false, granted: false, error: 'cdp-unsupported' });
          return;
        }
        if (!globalThis.__baCdpInit) {
          globalThis.__baCdpInit = true;
          globalThis.__baCdpDiag = {};
          var getCdpDiag = function (tid) {
            if (!globalThis.__baCdpDiag[tid]) {
              globalThis.__baCdpDiag[tid] = { dialogs: [], consoleErrors: [], networkErrors: [] };
            }
            return globalThis.__baCdpDiag[tid];
          };
          var stripUrlQuery = function (rawUrl) {
            try {
              var u = new URL(String(rawUrl || ''));
              return u.origin + u.pathname;
            } catch (e) { return ''; }
          };
          if (api.debugger.onEvent && typeof api.debugger.onEvent.addListener === 'function') {
            api.debugger.onEvent.addListener(function (source, method, params) {
              var tid = source && typeof source.tabId === 'number' ? source.tabId : null;
              if (tid == null) return;
              var d = getCdpDiag(tid);
              params = params || {};
              if (method === 'Page.javascriptDialogOpening') {
                d.dialogs.push({
                  type: String(params.type || 'alert').slice(0, 20),
                  message: String(params.message || '').slice(0, 220),
                  url: stripUrlQuery(params.url),
                  ts: Date.now()
                });
                if (d.dialogs.length > 3) d.dialogs.shift();
              } else if (method === 'Runtime.exceptionThrown') {
                var ex = params.exceptionDetails || {};
                var txt = (ex.exception && ex.exception.description) || ex.text || 'JS exception';
                d.consoleErrors.push({ text: String(txt).slice(0, 200), ts: Date.now() });
                if (d.consoleErrors.length > 8) d.consoleErrors.shift();
              } else if (method === 'Log.entryAdded' && params.entry && params.entry.level === 'error') {
                d.consoleErrors.push({
                  text: String(params.entry.text || 'Log error').slice(0, 200),
                  ts: Date.now()
                });
                if (d.consoleErrors.length > 8) d.consoleErrors.shift();
              } else if (method === 'Network.responseReceived' && params.response && params.response.status >= 400) {
                d.networkErrors.push({
                  url: stripUrlQuery(params.response.url),
                  status: Number(params.response.status) || 0,
                  type: String(params.type || '').slice(0, 24),
                  ts: Date.now()
                });
                if (d.networkErrors.length > 8) d.networkErrors.shift();
              } else if (method === 'Network.loadingFailed' && params.errorText && params.canceled !== true) {
                d.networkErrors.push({
                  url: '',
                  status: 0,
                  errorText: String(params.errorText || 'failed').slice(0, 80),
                  type: String(params.type || '').slice(0, 24),
                  ts: Date.now()
                });
                if (d.networkErrors.length > 8) d.networkErrors.shift();
              } else if (method === 'Page.screencastFrame' && params.data && params.sessionId != null) {
                try {
                  Promise.resolve(api.debugger.sendCommand({ tabId: tid }, 'Page.screencastFrameAck', { sessionId: params.sessionId })).catch(function () {});
                } catch (e) {}
                var scNow = Date.now();
                globalThis.__baScreencastTs = globalThis.__baScreencastTs || {};
                if (scNow - (globalThis.__baScreencastTs[tid] || 0) >= 350) {
                  globalThis.__baScreencastTs[tid] = scNow;
                  try {
                    if (api.runtime && typeof api.runtime.sendMessage === 'function') {
                      var sp = api.runtime.sendMessage({
                        type: 'cdp-screencast-frame',
                        tabId: tid,
                        dataUrl: 'data:image/jpeg;base64,' + params.data,
                        ts: scNow
                      });
                      if (sp && typeof sp.catch === 'function') sp.catch(function () {});
                    }
                  } catch (e) {}
                }
              }
            });
          }
          if (api.debugger.onDetach && typeof api.debugger.onDetach.addListener === 'function') {
            api.debugger.onDetach.addListener(function (source) {
              var tid = source && typeof source.tabId === 'number' ? source.tabId : null;
              if (tid != null && globalThis.__baCdpDiag) delete globalThis.__baCdpDiag[tid];
            });
          }
        }
        var ensureCdpTab = function (tabId) {
          if (typeof tabId !== 'number' || !api.tabs || typeof api.tabs.get !== 'function') {
            return Promise.reject(new Error('bad-tab'));
          }
          return Promise.resolve(api.tabs.get(tabId)).then(function (t) {
            if (!t || typeof t.url !== 'string' || !/^https?:\/\//i.test(t.url)) {
              throw new Error('restricted-tab');
            }
            return t;
          });
        };
        if (msg.type === 'cdp-detach') {
          var dId = typeof msg.tabId === 'number' ? msg.tabId : null;
          if (dId == null) { sendResponse({ ok: true, detached: false }); return; }
          if (globalThis.__baCdpDiag) delete globalThis.__baCdpDiag[dId];
          Promise.resolve(api.debugger.detach({ tabId: dId }))
            .then(function () { sendResponse({ ok: true, detached: true }); })
            .catch(function () { sendResponse({ ok: true, detached: false }); });
          return true;
        }
        Promise.resolve(api.permissions.contains({ permissions: ['debugger'] })).then(function (granted) {
          if (msg.type === 'cdp-status') {
            sendResponse({ ok: true, supported: true, granted: !!granted });
            return;
          }
          if (!granted) {
            sendResponse({ ok: false, supported: true, granted: false, error: 'permission-required' });
            return;
          }
          var tId = typeof msg.tabId === 'number' ? msg.tabId : null;
          return ensureCdpTab(tId).then(function () {
            var target = { tabId: tId };
            var diagStore = (globalThis.__baCdpDiag && globalThis.__baCdpDiag[tId]) || null;
            if (msg.type === 'cdp-attach') {
              return Promise.resolve(api.debugger.attach(target, '1.3'))
                .catch(function (err) {
                  var m = String(err && err.message || err);
                  if (!/already attached/i.test(m)) throw err;
                })
                .then(function () {
                  if (!globalThis.__baCdpDiag) globalThis.__baCdpDiag = {};
                  if (!globalThis.__baCdpDiag[tId]) {
                    globalThis.__baCdpDiag[tId] = { dialogs: [], consoleErrors: [], networkErrors: [] };
                  }
                  return Promise.all([
                    Promise.resolve(api.debugger.sendCommand(target, 'Page.enable')).catch(function () {}),
                    Promise.resolve(api.debugger.sendCommand(target, 'Runtime.enable')).catch(function () {}),
                    Promise.resolve(api.debugger.sendCommand(target, 'Network.enable')).catch(function () {}),
                    Promise.resolve(api.debugger.sendCommand(target, 'Log.enable')).catch(function () {})
                  ]);
                })
                .then(function () { sendResponse({ ok: true, attached: true }); })
                .catch(function () { sendResponse({ ok: false, error: 'attach-failed' }); });
            }
            if (msg.type === 'cdp-mouse-click') {
              var x = Number(msg.x), y = Number(msg.y);
              if (!isFinite(x) || !isFinite(y) || x < 0 || y < 0 || x > 20000 || y > 20000) {
                sendResponse({ ok: false, error: 'bad-coords' });
                return;
              }
              return Promise.resolve(api.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
                type: 'mouseMoved', x: Math.round(x), y: Math.round(y), button: 'none'
              })).then(function () {
                return api.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
                  type: 'mousePressed', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1
                });
              }).then(function () {
                return api.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
                  type: 'mouseReleased', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1
                });
              }).then(function () {
                sendResponse({ ok: true });
              }).catch(function () {
                sendResponse({ ok: false, error: 'cdp-click-failed' });
              });
            }
            if (msg.type === 'cdp-insert-text') {
              var text = typeof msg.text === 'string' ? msg.text.slice(0, 2000) : '';
              if (!text) { sendResponse({ ok: false, error: 'empty-text' }); return; }
              return Promise.resolve(api.debugger.sendCommand(target, 'Input.insertText', { text: text }))
                .then(function () { sendResponse({ ok: true }); })
                .catch(function () { sendResponse({ ok: false, error: 'cdp-text-failed' }); });
            }
            if (msg.type === 'cdp-dispatch-key') {
              var CDP_KEYS = {
                enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
                tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
                escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
                arrowdown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
                arrowup: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
                arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
                arrowright: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
                backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
                delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
                ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
                space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
                home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
                end: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
                pagedown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
                pageup: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 }
              };
              var kSpec = CDP_KEYS[String(msg.key || '').trim().toLowerCase()];
              if (!kSpec) { sendResponse({ ok: false, error: 'bad-key' }); return; }
              return Promise.resolve(api.debugger.sendCommand(target, 'Input.dispatchKeyEvent', Object.assign({ type: 'keyDown' }, kSpec)))
                .then(function () {
                  return api.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
                    type: 'keyUp', key: kSpec.key, code: kSpec.code, windowsVirtualKeyCode: kSpec.windowsVirtualKeyCode
                  });
                })
                .then(function () { sendResponse({ ok: true, key: kSpec.key }); })
                .catch(function () { sendResponse({ ok: false, error: 'cdp-key-failed' }); });
            }
            if (msg.type === 'cdp-handle-dialog') {
              var wantAccept = msg.accept === true;
              if (wantAccept && msg.dialogType !== 'alert' && msg.confirmed !== true) {
                sendResponse({ ok: false, error: 'dialog-confirm-required' });
                return;
              }
              return Promise.resolve(api.debugger.sendCommand(target, 'Page.handleJavaScriptDialog', {
                accept: wantAccept,
                promptText: typeof msg.promptText === 'string' ? msg.promptText.slice(0, 200) : ''
              })).then(function () {
                if (diagStore) diagStore.dialogs = [];
                sendResponse({ ok: true });
              }).catch(function () {
                sendResponse({ ok: false, error: 'cdp-dialog-failed' });
              });
            }
            if (msg.type === 'cdp-get-diagnostics') {
              var outDiag = diagStore ? {
                dialogs: diagStore.dialogs.slice(),
                consoleErrors: diagStore.consoleErrors.slice(),
                networkErrors: diagStore.networkErrors.slice()
              } : { dialogs: [], consoleErrors: [], networkErrors: [] };
              if (diagStore && msg.clear !== false) {
                diagStore.consoleErrors = [];
                diagStore.networkErrors = [];
                /* Keep dialogs until handled explicitly so confirm() isn't lost */
              }
              sendResponse({ ok: true, diagnostics: outDiag });
              return;
            }
            if (msg.type === 'cdp-get-ax-tree') {
              return Promise.resolve(api.debugger.sendCommand(target, 'Accessibility.getFullAXTree', { depth: 6 }))
                .then(function (res) {
                  var nodes = (res && Array.isArray(res.nodes)) ? res.nodes : [];
                  var INTERACTIVE = { button: 1, link: 1, textbox: 1, searchbox: 1, combobox: 1, listbox: 1, option: 1, checkbox: 1, radio: 1, tab: 1, menuitem: 1, switch: 1, heading: 1, alert: 1 };
                  var lines = [];
                  for (var ni = 0; ni < nodes.length && lines.length < 45; ni++) {
                    var n = nodes[ni];
                    if (!n || n.ignored) continue;
                    var role = (n.role && n.role.value ? String(n.role.value) : '').toLowerCase();
                    if (!INTERACTIVE[role]) continue;
                    var name = n.name && n.name.value ? String(n.name.value).replace(/\s+/g, ' ').trim().slice(0, 70) : '';
                    if (!name) continue;
                    if (/(password|passcode|otp|pin|cvv|card number)/i.test(name)) continue;
                    lines.push('- ' + role + ' "' + name + '"');
                  }
                  sendResponse({ ok: true, axText: lines.join('\n') });
                })
                .catch(function () { sendResponse({ ok: false, error: 'cdp-ax-failed' }); });
            }
            if (msg.type === 'cdp-list-frames') {
              return Promise.resolve(api.debugger.sendCommand(target, 'Page.getFrameTree'))
                .then(function (res) {
                  var frames = [];
                  var walkTree = function (ft, depth) {
                    if (!ft || !ft.frame || frames.length >= 15 || depth > 4) return;
                    if (depth > 0 && ft.frame.url) {
                      try {
                        var fu = new URL(ft.frame.url);
                        frames.push({ origin: fu.origin, name: String(ft.frame.name || '').slice(0, 40) });
                      } catch (e) {}
                    }
                    (ft.childFrames || []).forEach(function (ch) { walkTree(ch, depth + 1); });
                  };
                  walkTree(res && res.frameTree, 0);
                  sendResponse({ ok: true, frames: frames });
                })
                .catch(function () { sendResponse({ ok: false, error: 'cdp-frames-failed' }); });
            }
            if (msg.type === 'cdp-set-file-path') {
              if (msg.confirmed !== true || typeof msg.selector !== 'string' || !msg.selector.trim() ||
                  !Array.isArray(msg.files) || !msg.files.length || msg.files.length > 5) {
                sendResponse({ ok: false, error: 'file-confirm-required' });
                return;
              }
              var safeFiles = msg.files.filter(function (f) {
                return typeof f === 'string' && f.trim().length > 0 && f.indexOf('\0') === -1;
              });
              if (!safeFiles.length) { sendResponse({ ok: false, error: 'bad-files' }); return; }
              return Promise.resolve(api.debugger.sendCommand(target, 'DOM.getDocument', { depth: 1 }))
                .then(function (doc) {
                  return api.debugger.sendCommand(target, 'DOM.querySelector', {
                    nodeId: doc.root.nodeId,
                    selector: msg.selector.slice(0, 200)
                  });
                })
                .then(function (q) {
                  if (!q || !q.nodeId) throw new Error('file-input-not-found');
                  return api.debugger.sendCommand(target, 'DOM.setFileInputFiles', {
                    nodeId: q.nodeId,
                    files: safeFiles
                  });
                })
                .then(function () { sendResponse({ ok: true, count: safeFiles.length }); })
                .catch(function () { sendResponse({ ok: false, error: 'cdp-file-failed' }); });
            }
            if (msg.type === 'cdp-screencast-start') {
              return Promise.resolve(api.debugger.sendCommand(target, 'Page.startScreencast', {
                format: 'jpeg',
                quality: 45,
                maxWidth: 960,
                maxHeight: 540,
                everyNthFrame: 3
              }))
                .then(function () { sendResponse({ ok: true, streaming: true }); })
                .catch(function () { sendResponse({ ok: false, error: 'screencast-start-failed' }); });
            }
            if (msg.type === 'cdp-screencast-stop') {
              return Promise.resolve(api.debugger.sendCommand(target, 'Page.stopScreencast'))
                .then(function () { sendResponse({ ok: true, streaming: false }); })
                .catch(function () { sendResponse({ ok: false, error: 'screencast-stop-failed' }); });
            }
          }).catch(function () {
            sendResponse({ ok: false, error: 'restricted-tab' });
          });
        }).catch(function () {
          sendResponse({ ok: false, error: 'permission-check-failed' });
        });
        return true;
      }
      if (msg.type === 'capture-visible-tab') {
        /* Reject content-script callers; only the extension panel may request a capture. */
        if (!sender.url || !/^((chrome|moz|chrome-extension|moz-extension):|extension:)/.test(sender.url)) {
          sendResponse({ ok: false, error: 'panel-only' });
          return;
        }
        if (!api.tabs || typeof api.tabs.captureVisibleTab !== 'function') {
          sendResponse({ ok: false, error: 'unsupported' });
          return;
        }
        /* captureVisibleTab shoots the ACTIVE tab of a window, not
         * a named tab: without a tabId check, a tab switch between
         * the panel's check and the capture would screenshot the
         * wrong page (possibly the customer page) for the model.
         * Require the expected tabId and verify that tab is the
         * active one in its window immediately BEFORE and AFTER
         * the capture; any mismatch discards the image. (A switch
         * landing mid-capture and back inside the same instant
         * cannot be fully excluded — the panel re-checks tabId /
         * URL / active too — but the plain wrong-tab race is.) */
        var winId = typeof msg.windowId === 'number' ? msg.windowId : null;
        var wantTabId = typeof msg.tabId === 'number' ? msg.tabId : null;
        if (wantTabId == null || typeof api.tabs.query !== 'function' ||
            typeof api.tabs.get !== 'function') {
          sendResponse({ ok: false, error: 'wrong-tab' });
          return;
        }
        var activeIsWanted = function (windowId) {
          return Promise.resolve(api.tabs.query(
            { active: true, windowId: windowId })).then(function (tabs) {
            return !!(tabs && tabs.length === 1 &&
              tabs[0].id === wantTabId && tabs[0].active === true);
          });
        };
        Promise.resolve(api.tabs.get(wantTabId)).then(function (tab) {
          if (!tab || tab.active !== true ||
              (winId != null && tab.windowId !== winId)) {
            sendResponse({ ok: false, error: 'wrong-tab' });
            return null;
          }
          var capWinId = winId != null ? winId : tab.windowId;
          return activeIsWanted(capWinId).then(function (before) {
            if (!before) {
              sendResponse({ ok: false, error: 'wrong-tab' });
              return null;
            }
            return Promise.resolve(api.tabs.captureVisibleTab(
              capWinId, { format: 'jpeg', quality: 60 })
            ).then(function (dataUrl) {
              return activeIsWanted(capWinId).then(function (after) {
                if (!after) {
                  sendResponse({ ok: false, error: 'wrong-tab' });
                  return;
                }
                var ok = typeof dataUrl === 'string' &&
                  /^data:image\/(jpeg|png);base64,/.test(dataUrl);
                sendResponse(ok ? { ok: true, dataUrl: dataUrl }
                  : { ok: false, error: 'bad-capture' });
              });
            });
          });
        }).catch(function () {
          sendResponse({ ok: false, error: 'capture-failed' });
        });
        return true;
      }
      if (msg.type === 'github-device-start' || msg.type === 'github-device-poll' || msg.type === 'github-device-status' || msg.type === 'github-device-cancel' || msg.type === 'github-api') {
        /* Reject content-script callers: GitHub auth & API run only for the panel. */
        if (!sender.url || !/^((chrome|moz|chrome-extension|moz-extension):|extension:)/.test(sender.url)) {
          sendResponse({ ok: false, error: 'panel-only' });
          return;
        }
        var GH = globalThis.BrowserAgentGitHub;
        if (!GH) { sendResponse({ ok: false, error: 'missing-helper' }); return; }
        if (msg.type === 'github-device-start') {
          var startGeneration = ++ghDeviceGeneration;
          var cid = GH.DEFAULT_CLIENT_ID;
          if (!GH.isValidClientId(cid)) { sendResponse({ ok: false, error: 'bad-client-id' }); return; }
          var startController = typeof AbortController !== 'undefined' ? new AbortController() : null;
          var startTimer = startController ? setTimeout(function () { startController.abort(); }, 20000) : null;
          fetch(GH.GITHUB_ORIGIN + '/login/device/code', {
            method: 'POST',
            headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
            body: 'client_id=' + encodeURIComponent(cid) + '&scope=' + encodeURIComponent('public_repo'),
            credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
            signal: startController ? startController.signal : undefined
          }).then(function (r) {
            return r.json().catch(function () { return null; });
          }).then(function (data) {
            if (startTimer) clearTimeout(startTimer);
            if (startGeneration !== ghDeviceGeneration) {
              sendResponse({ ok: false, error: 'cancelled' }); return;
            }
            var parsed = GH.parseDeviceCodeResponse(data);
            if (!parsed.ok) { sendResponse(parsed); return; }
            ghDeviceRestored = true;
            ghDevice = {
              status: 'pending',
              deviceCode: parsed.deviceCode,
              userCode: parsed.userCode,
              verificationUri: parsed.verificationUri,
              verificationUriComplete: parsed.verificationUriComplete || parsed.verificationUri,
              expiresAt: Date.now() + parsed.expiresIn * 1000,
              intervalMs: Math.max(5000, parsed.interval * 1000),
              nextPollAt: Date.now() + Math.max(5000, parsed.interval * 1000),
              networkFailures: 0, error: '', masked: '', updatedAt: Date.now()
            };
            return ghDevicePersist().then(function (persisted) {
              if (startGeneration !== ghDeviceGeneration) {
                sendResponse({ ok: false, error: 'cancelled' }); return;
              }
              if (!persisted) {
                ghDevice = null;
                ghDeviceSchedule();
                return ghDevicePersist().then(function () {
                  sendResponse({ ok: false, error: 'storage' });
                });
              }
              ghDeviceSchedule();
              var out = ghDevicePublic();
              out.ok = true;
              sendResponse(out);
            });
          }).catch(function () { if (startTimer) clearTimeout(startTimer); sendResponse({ ok: false, error: 'network' }); });
          return true;
        }
        if (msg.type === 'github-device-poll' || msg.type === 'github-device-status') {
          ghDevicePoll().then(function (out) { sendResponse(out); });
          return true;
        }
        if (msg.type === 'github-device-cancel') {
          ghDeviceRestored = true;
          ghDeviceGeneration += 1;
          ghDevice = null;
          ghDeviceSchedule();
          ghDevicePersist().then(function () {
            sendResponse({ ok: true, status: 'idle' });
          });
          return true;
        }
        if (msg.type === 'github-api') {
          var method = String(msg.method || 'GET').toUpperCase();
          var path = String(msg.path || '');
          if (!GH.isAllowedApiPath(method, path)) {
            sendResponse({ ok: false, status: 400, error: 'blocked-path' });
            return;
          }
          var ghStore = (api.storage && api.storage.local) || null;
          var getTok = ghStore
            ? Promise.resolve(ghStore.get(['baGithubToken'])).then(function (d) { return (d && d.baGithubToken) || ''; })
            : Promise.resolve('');
          getTok.then(function (tok) {
            if (!tok) { sendResponse({ ok: false, status: 401, error: 'not-connected' }); return; }
            var isLogs = /\/actions\/jobs\/\d+\/logs$/.test(path);
            var headers = {
              'Accept': 'application/vnd.github+json',
              'Authorization': 'Bearer ' + tok,
              'X-GitHub-Api-Version': '2022-11-28'
            };
            var fetchOpts = {
              method: method,
              headers: headers,
              credentials: 'omit',
              redirect: isLogs ? 'manual' : 'error',
              referrerPolicy: 'no-referrer'
            };
            if (method === 'POST' || method === 'PUT') {
              headers['Content-Type'] = 'application/json';
              fetchOpts.body = JSON.stringify(msg.body || {});
            }
            return fetch(GH.API_ORIGIN + path, fetchOpts).then(function (r) {
              if (isLogs && (r.status === 301 || r.status === 302 || r.status === 303 || r.status === 307)) {
                var loc = r.headers && r.headers.get ? (r.headers.get('location') || '') : '';
                var safeLogHost = false;
                try {
                  var lu = new URL(loc);
                  safeLogHost = lu.protocol === 'https:' &&
                    /(^|\.)(actions\.githubusercontent\.com|blob\.core\.windows\.net)$/i.test(lu.hostname);
                } catch (e) { safeLogHost = false; }
                if (!safeLogHost) { sendResponse({ ok: false, status: r.status, error: 'blocked-log-redirect' }); return; }
                /* Never forward GitHub Authorization header to blob storage redirect. */
                return fetch(loc, { method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' })
                  .then(function (lr) {
                    return lr.text().then(function (txt) {
                      sendResponse({ ok: lr.ok, status: lr.status, text: GH.extractFailedLogSummary(txt, 50) });
                    });
                  });
              }
              if (isLogs) {
                return r.text().then(function (txt) {
                  sendResponse({ ok: r.ok, status: r.status, text: GH.extractFailedLogSummary(txt, 50) });
                });
              }
              return r.json().catch(function () { return null; }).then(function (data) {
                sendResponse({
                  ok: r.ok,
                  status: r.status,
                  data: data,
                  error: r.ok ? '' : ('http-' + r.status)
                });
              });
            });
          }).catch(function () { sendResponse({ ok: false, status: 0, error: 'network' }); });
          return true;
        }
      }
      var action = LEASE_ACTIONS[msg.type];
      if (!action) return;
      initialRestore.then(function () {
        if (leaseRestoreFailed) { restore(); sendResponse({ ok: false, granted: false, active: false, lease: null }); return; }
        var decision = BrowserAgentRunLease.leaseDecision(runLease, {
          action: action,
          owner: typeof msg.owner === 'string' ? msg.owner : '',
          tabId: msg.tabId == null ? null : msg.tabId
        }, Date.now());
        runLease = decision.lease;
        var respond = function (persistOk) {
          if (persistOk === false && decision.granted) {
            /* Grant is not durable: a background restart could
             * lose it and admit a second panel. Fail closed. */
            if (runLease === decision.lease) runLease = null;
            sendResponse({ ok: false, granted: false,
              active: false, mine: false, released: false,
              lease: null });
            return;
          }
          sendResponse({
            ok: true, granted: decision.granted, active: decision.active,
            mine: decision.mine, released: decision.released,
            lease: decision.lease
          });
        };
        /* Persist first, answer after (status writes nothing). */
        if (action !== 'status') persistLease().then(respond, respond);
        else respond();
      }).catch(function () {
        sendResponse({ ok: false, granted: false, active: false, lease: null });
      });
      return true;
    });
  }
})();
