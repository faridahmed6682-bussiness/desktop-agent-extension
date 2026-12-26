'use strict';
/* Browser Agent panel: the agent loop lives here (not in background,
 * not in the content script). Model calls are made from this page only.
 * Keys are stored in storage.local, sent only to the provider the user
 * chose for that lane (Authorization header), never to a developer
 * server, and never logged. */

/* Pure helpers for the panel fixes (save-before-load gate, pause
 * deadline extension, failover budget, bulk-key report, verified
 * route cache, settings snapshot, persisted run state). Kept free of
 * DOM/extension APIs so tests can require this file in Node; the
 * panel IIFE below no-ops when there is no document/Logic. */
var BrowserAgentPanelFix = (function () {
  var MAX_MODEL_ATTEMPTS = 8;       /* total model calls per ask */
  var MAX_KEYS_PER_LANE_PER_ASK = 3;
  var MAX_PAUSE_EXTENSION_MS = 15 * 60 * 1000;
  var POSITIVE_CHANGES = ['navigated', 'changed', 'value_set', 'scrolled', 'waited'];

  function settingsGate(loaded) {
    return loaded
      ? { ok: true, message: '' }
      : { ok: false, message: 'সেটিংস এখনো পড়া শেষ হয়নি — একটু অপেক্ষা করুন, ' +
          'তারপর সেভ/শুরু করুন। (আগে সেভ করলে সেভ করা চাবি মুছে যেতে পারত।)' };
  }

  /* Time the user spends on a secret step is not agent time: the run
   * deadline moves by the paused duration, capped in total so a run
   * cannot be extended forever. */
  function extendDeadline(deadline, pausedMs, totalExtendedMs, capMs) {
    var cap = capMs == null ? MAX_PAUSE_EXTENSION_MS : capMs;
    var total = Math.max(0, totalExtendedMs || 0);
    var paused = Math.max(0, pausedMs || 0);
    var allowed = Math.min(paused, Math.max(0, cap - total));
    return {
      deadline: (deadline || 0) + allowed,
      extendedMs: allowed,
      totalExtendedMs: total + allowed,
      capped: allowed < paused
    };
  }

  /* Failover budget: auth/rate errors may try the next KEY of the
   * same lane (bounded); every other failure is a lane/model problem,
   * so the whole lane is skipped instead of burning every key in the
   * pool. Bad JSON likewise skips the lane after one repair try.
   * 402/409/413 keep their stop (the request/account, not the next
   * key, is the problem) but MUST cool down: with no cooldown the
   * same dead key/lane was retried first on every ask/run. 402 is
   * per-key (that account is out of credit, 10 min); 409 (conflict,
   * 1 min) and 413 (payload too large for this lane/model, 5 min)
   * are per-lane. cooldownMs is a floor the caller extends the
   * persisted cooldown to (Logic's default for these is only 15 s,
   * which expires before the user can even re-press Start). */
  function failoverDecision(input) {
    input = input || {};
    var status = input.status || 0;
    var attempts = input.attempts || 0;
    var maxAttempts = input.maxAttempts || MAX_MODEL_ATTEMPTS;
    var laneKeyAttempts = input.laneKeyAttempts || 0;
    var maxKeys = input.maxKeysPerLane || MAX_KEYS_PER_LANE_PER_ASK;
    var auth = status === 401 || status === 403 || status === 429;
    var stopCooldown = status === 402 || status === 409 || status === 413;
    var cooldownMs = status === 402 ? 10 * 60 * 1000
      : status === 413 ? 5 * 60 * 1000
      : status === 409 ? 60 * 1000 : 0;
    /* Transient failures (network drop, timeout, 5xx gateway) say
     * nothing about the key or the lane's config: fail over to the
     * next lane for THIS ask, but persist no cooldown, or one
     * network blip burns a healthy key/lane for the next asks.
     * cooldown still names the scope that would cool down for a
     * non-transient failure; callers must honour `transient`. */
    var transient = status === 0 || status === 408 ||
      status === 425 || status >= 500;
    var cooldown = input.kind === 'bad-json' ? 'lane'
      : auth || status === 402 ? 'key' : 'lane';
    if (attempts >= maxAttempts) {
      return { action: 'stop', cooldown: cooldown,
        cooldownMs: cooldownMs, transient: transient,
        reason: 'attempt-limit' };
    }
    if (input.kind === 'bad-json') {
      /* Bad JSON is a model problem, never a key problem: skip
       * the lane, do not cool the key down. */
      return { action: 'next-lane', cooldown: cooldown,
        cooldownMs: 0, transient: false, reason: 'bad-json' };
    }
    if (auth) {
      return laneKeyAttempts >= maxKeys
        ? { action: 'next-lane', cooldown: cooldown,
            cooldownMs: 0, transient: false, reason: 'lane-key-limit' }
        : { action: 'next-key', cooldown: cooldown,
            cooldownMs: 0, transient: false, reason: 'auth' };
    }
    if (stopCooldown) {
      return { action: 'stop', cooldown: cooldown,
        cooldownMs: cooldownMs, transient: false,
        reason: 'http-' + status };
    }
    var failover = status === 0 || status === 400 || status === 404 ||
      status === 408 || status === 422 || status === 425 ||
      status >= 500;
    if (!failover) {
      return { action: 'stop', cooldown: 'none',
        cooldownMs: 0, transient: transient, reason: 'no-failover' };
    }
    return { action: 'next-lane', cooldown: cooldown,
      cooldownMs: 0, transient: transient, reason: 'lane-error' };
  }

  /* Count what a bulk paste will actually do, mirroring
   * Logic.parseBulkKeys (split, unquote, 8..512 chars, dedupe, cap)
   * plus the merge with already-saved keys, so truncation is warned
   * about in Bengali with counts — key values are never included. */
  function analyzeBulkKeys(text, existingKeys, limit) {
    var cap = limit || 50;
    var existing = {};
    var existingCount = 0;
    (existingKeys || []).forEach(function (k) {
      if (k && !existing[k]) { existing[k] = 1; existingCount++; }
    });
    var seen = {};
    var tokens = 0, invalid = 0, duplicates = 0, alreadySaved = 0, newKeys = 0;
    String(text == null ? '' : text).split(/[\s,;]+/).forEach(function (tok) {
      var k = tok.trim().replace(/^["']+|["']+$/g, '');
      if (!k) return;
      tokens++;
      if (k.length < 8 || k.length > 512) { invalid++; return; }
      if (seen[k]) { duplicates++; return; }
      seen[k] = 1;
      if (existing[k]) alreadySaved++; else newKeys++;
    });
    var mergedTotal = Math.min(cap, existingCount + newKeys);
    var accepted = Math.max(0, mergedTotal - existingCount);
    var dropped = newKeys - accepted;
    var parts = [];
    if (dropped > 0) {
      parts.push('সতর্কতা: প্রতি লেনে সর্বোচ্চ ' + cap + 'টি চাবি থাকে — ' +
        dropped + 'টি নতুন চাবি নেওয়া হয়নি (কেটে গেছে)।');
    }
    if (invalid > 0) {
      parts.push(invalid + 'টি লেখা চাবি হিসেবে নেওয়া হয়নি (খুব ছোট/বড়)।');
    }
    if (duplicates > 0) parts.push(duplicates + 'টি একই চাবি দুবার ছিল।');
    if (alreadySaved > 0) parts.push(alreadySaved + 'টি চাবি আগেই সেভ করা ছিল।');
    return {
      tokens: tokens, invalid: invalid, duplicates: duplicates,
      alreadySaved: alreadySaved, newKeys: newKeys,
      existingCount: existingCount, accepted: accepted,
      dropped: dropped, mergedTotal: mergedTotal, limit: cap,
      summary: tokens
        ? 'বসানো লেখায় ' + tokens + 'টি অংশ: ' + accepted +
          'টি নতুন চাবি যোগ হবে, মোট ' + mergedTotal + 'টি থাকবে।'
        : '',
      warning: parts.join(' ')
    };
  }

  /* Deep snapshot of the settings a run starts with. Mid-run edits
   * (including a baseUrl change) then apply to the NEXT run only and
   * can never redirect this run's keys to another origin. */
  function snapshotSettings(settings) {
    settings = settings || {};
    var copy = JSON.parse(JSON.stringify({
      lanes: settings.lanes || [],
      maxSteps: settings.maxSteps,
      siteModes: settings.siteModes || {}
    }));
    copy.lanes.forEach(function (lane) {
      if (Array.isArray(lane.keys)) Object.freeze(lane.keys);
      Object.freeze(lane);
    });
    Object.freeze(copy.lanes);
    Object.freeze(copy.siteModes);
    return Object.freeze(copy);
  }

  /* A route is cached only on a VERIFIED done: every cached step
   * produced a positive page change and the final page state differs
   * from the start (or a navigation happened). A bare model "done"
   * with no observed change never poisons the cache. */
  function shouldCacheRoute(input) {
    input = input || {};
    if (!input.routeCacheable || input.replay || input.local || input.sensitive) {
      return false;
    }
    var steps = input.steps || [];
    var changes = input.changes || [];
    if (!steps.length || changes.length !== steps.length) return false;
    var navigated = false;
    for (var i = 0; i < changes.length; i++) {
      if (POSITIVE_CHANGES.indexOf(changes[i]) === -1) return false;
      if (changes[i] === 'navigated') navigated = true;
    }
    if (navigated) return true;
    return !!(input.startSignature && input.finalSignature &&
      input.startSignature !== input.finalSignature);
  }

  function isVerifiedCacheEntry(entry) {
    return !!(entry && entry.verified === true &&
      Array.isArray(entry.steps) && entry.steps.length &&
      typeof entry.finalSignature === 'string' && entry.finalSignature);
  }

  function replayVerified(entry, finalSignature) {
    return isVerifiedCacheEntry(entry) &&
      !!finalSignature && entry.finalSignature === finalSignature;
  }

  /* Copy of a route cache with unverified entries dropped (entries
   * cached before verified-done existed may be poisoned). */
  function verifiedRouteCache(cache) {
    var out = {};
    Object.keys(cache || {}).forEach(function (k) {
      if (isVerifiedCacheEntry(cache[k])) out[k] = cache[k];
    });
    return out;
  }

  /* Did pruning actually change the stored cache? Load-time cleanup
   * writes ONLY when this is true, and only the re-read/merged
   * cache (see loadSettings), so a panel that merely opened cannot
   * clobber entries another panel wrote after this panel loaded. */
  function routeCacheChanged(before, after) {
    var a = before || {}, b = after || {};
    var aKeys = Object.keys(a), bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return true;
    return aKeys.some(function (k) {
      return !Object.prototype.hasOwnProperty.call(b, k) ||
        JSON.stringify(a[k]) !== JSON.stringify(b[k]);
    });
  }

  /* What may persist about a run: status/step/goal for restore after
   * the panel closes. Never lanes or keys; a sensitive goal is not
   * stored at all. */
  function runStateForStorage(input) {
    input = input || {};
    var statuses = ['running', 'paused', 'done', 'ask', 'stopped',
      'error', 'finished', 'interrupted'];
    return {
      owner: String(input.owner || ''),
      status: statuses.indexOf(input.status) !== -1 ? input.status : 'finished',
      goal: input.sensitiveGoal ? '' : String(input.goal || '').slice(0, 500),
      step: input.step || 0,
      maxSteps: input.maxSteps || 0,
      startedAt: input.startedAt || 0,
      deadline: input.deadline || 0,
      updatedAt: input.updatedAt || 0,
      pinnedTabId: input.pinnedTabId == null ? null : input.pinnedTabId,
      origin: String(input.origin || ''),
      history: (input.history || []).slice(-20).map(function (h) {
        return String(h && h.summary || h || '').slice(0, 200);
      })
    };
  }

  function classifyRestoredRun(saved, now, opts) {
    opts = opts || {};
    if (!saved || !saved.status) return { kind: 'none' };
    if (saved.status !== 'running' && saved.status !== 'paused') {
      return { kind: 'finished', saved: saved };
    }
    if (opts.leaseActive && saved.owner !== opts.owner) {
      return { kind: 'active-other', saved: saved };
    }
    /* Fail closed: lease status unknown (background error /
     * timeout / malformed reply) is NOT "no live lease". The
     * saved run may still be active in another panel, so it is
     * neither marked interrupted nor offered for restart. */
    if (opts.leaseUnknown) {
      return { kind: 'unknown-active', saved: saved };
    }
    /* No live lease (or it is ours from before a reload): the panel
     * that owned this run is gone, so it was interrupted. It is never
     * auto-resumed; the user restarts it explicitly. */
    return { kind: 'interrupted', saved: saved };
  }

  /* Fail-closed lease-status interpretation for settings writes:
   * null means the write may proceed (no lease, or it is ours);
   * anything else blocks. A missing/malformed/error response from
   * the background is NOT "no lease" — another panel may be
   * mid-run and this (possibly stale) panel must not wipe its
   * lanes/keys/site-modes, so unknown blocks like a busy lease. */
  function leaseBlocksWrite(res) {
    if (!res || res.ok === false || typeof res.active !== 'boolean') {
      return { unknown: true };
    }
    /* mine must be exactly true: a truthy non-boolean (malformed
     * or spoofed reply) is not proof the lease is ours. */
    if (res.active && res.mine !== true) return res.lease || { unknown: true };
    return null;
  }

  /* saveSettings route-cache merge: this panel's in-memory cache
   * may be stale (another panel verified a route after this one
   * loaded). Fresh stored entries survive; this panel's entries
   * win on conflict. Saving settings is not a cache deletion, so
   * nothing fresh is dropped here. */
  function mergeRouteCacheForSave(fresh, ours) {
    var out = {};
    Object.keys(fresh || {}).forEach(function (k) { out[k] = fresh[k]; });
    Object.keys(ours || {}).forEach(function (k) { out[k] = ours[k]; });
    return out;
  }

  /* Card lifetime: capped by the run deadline unless the pause
   * card extends it. cap <= 0 means the deadline already passed:
   * the card must never be shown (an empty visible card with no
   * buttons would strand the user). */
  function cardCapMs(timeoutMs, state, extendDeadline) {
    var cap = timeoutMs || 60000;
    if (!extendDeadline && state.running && state.deadline) {
      cap = Math.min(cap, Math.max(0, state.deadline - Date.now()));
    }
    return cap;
  }

  /* A final transcript after the user toggled the mic OFF fills
   * the box but never auto-starts a run. */
  function voiceShouldAutoStart(input) {
    input = input || {};
    if (input.toggledOff || input.suppressAutoStart) return false;
    return !!(input.autoStart || input.autoStartChecked);
  }

  /* Voice auto-start ("বললেই শুরু") defaults ON: only an explicit
   * stored false turns it off (absent/legacy values mean on). */
  function voiceAutoStartDefault(stored) {
    return stored !== false;
  }

  /* How to bring this panel in front of the user for a card /
   * mini-expand: panel-as-tab activates its own tab (+window
   * focus); a side panel / sidebar re-opens itself. Pure plan so
   * the choice is testable without extension APIs. */
  function panelFrontPlan(input) {
    input = input || {};
    if (input.panelTabId != null) {
      return { action: 'activate-tab', tabId: input.panelTabId,
        windowId: input.windowId != null ? input.windowId : null };
    }
    if (input.hasSidePanel) {
      return { action: 'side-panel',
        windowId: input.windowId != null ? input.windowId : null };
    }
    if (input.hasSidebar) return { action: 'sidebar' };
    return { action: 'none' };
  }

  /* Mini-overlay state the panel remembers across navigations:
   * visible / collapsed / last step text / user-hidden. A
   * mini-show without an explicit collapse expands; mini-step
   * without one keeps the remembered collapse state, so a resend
   * after navigation restores exactly what the user left. */
  function miniStateAfterSend(prev, type, text, collapse) {
    var next = {
      visible: !!(prev && prev.visible),
      collapsed: !!(prev && prev.collapsed),
      text: prev && prev.text ? String(prev.text) : '',
      userHidden: !!(prev && prev.userHidden)
    };
    if (text != null) next.text = String(text).slice(0, 300);
    if (type === 'mini-show') {
      next.visible = true;
      next.userHidden = false;
      next.collapsed = typeof collapse === 'boolean' ? collapse : false;
    } else if (type === 'mini-step') {
      if (typeof collapse === 'boolean') next.collapsed = collapse;
      if (!next.userHidden) next.visible = true;
    } else if (type === 'mini-hide') {
      next.visible = false;
    }
    return next;
  }

  /* Every destination a confirmation must show: the control's own
   * destination AND any ancestor link's (a submit inside <a> races
   * both). Deduped, own first, Bengali kind labels for the card. */
  function confirmationDestinations(own, ancestors) {
    var out = [];
    var seen = {};
    var push = function (dest, kind, labelBn) {
      var d = String(dest || '').trim();
      if (!d || seen[d]) return;
      seen[d] = 1;
      out.push({ destination: d, kind: kind, labelBn: labelBn });
    };
    push(own, 'own', 'বোতাম/ঘরের নিজের ঠিকানা');
    (ancestors || []).forEach(function (dest) {
      push(dest, 'ancestor', 'চারপাশের লিংকের ঠিকানা');
    });
    return out;
  }

  var LIVE_CONNECT_TIMEOUT_MS = 10000;
  var LIVE_MAX_TOTAL_ATTEMPTS = 12;
  /* A transcription-rejected setup retry counts toward the same
   * 12-attempt cap as rotations/reconnects and backs off
   * (500ms doubling to 8s) instead of reconnecting instantly
   * for free. */
  function transcriptionRetryDecision(input) {
    input = input || {};
    var retries = Math.max(0, parseInt(input.retries, 10) || 0);
    var total = Math.max(0, parseInt(input.totalAttempts, 10) || 0);
    if (total >= LIVE_MAX_TOTAL_ATTEMPTS) {
      return { retry: false, retries: retries,
        totalAttempts: total, delayMs: 0 };
    }
    return { retry: true, retries: retries + 1,
      totalAttempts: total + 1,
      delayMs: Math.min(8000, 500 * Math.pow(2, retries)) };
  }

  /* Live model-fallback reserve: Logic's plan is model-major and
   * capped at 12, so with >=12 keys every attempt lands on the
   * first model and the next model is unreachable in-session
   * (a model error then prunes the whole list to fallback).
   * Allocate the cap across models instead: the first model
   * keeps all but LIVE_MODEL_RESERVE slots, every later model
   * is guaranteed a slot, and any reserve left over goes to
   * the second model (2 models: 8+4; 4 models: 8+2+1+1).
   * Slots a model cannot use (few keys, cooled pairs) flow to
   * the later models, so small key pools keep the old
   * model-major order. Input: one pair list per model, already
   * cooldown-filtered/rotated by Logic.liveFailoverPlan. */
  var LIVE_MODEL_RESERVE = 4;
  function allocateLivePairs(pairsByModel, totalCap) {
    var cap = totalCap == null ? LIVE_MAX_TOTAL_ATTEMPTS
      : Math.max(0, parseInt(totalCap, 10) || 0);
    var lists = (Array.isArray(pairsByModel) ? pairsByModel : [])
      .map(function (l) { return Array.isArray(l) ? l : []; });
    var out = [];
    var remaining = cap;
    lists.forEach(function (list, i) {
      if (remaining <= 0 || !list.length) return;
      var later = lists.length - 1 - i;
      /* First model: hold back the reserve for later models.
       * Later models: hold back one slot per model after them. */
      var reserve = i === 0
        ? (later ? Math.min(LIVE_MODEL_RESERVE,
            Math.max(0, cap - 1)) : 0)
        : later;
      var take = Math.min(list.length,
        Math.max(0, remaining - reserve));
      for (var j = 0; j < take; j++) out.push(list[j]);
      remaining -= take;
    });
    return out;
  }

  /* A transient Live failure (kind 'other': network drop,
   * connect/idle timeout, abnormal close) says nothing about
   * the key or model: retry the SAME pair once, burning no
   * rotation/total budget and persisting no cooldown. A second
   * 'other' on that pair rotates and cools down as before, so
   * the extra socket is bounded at one per pair per session.
   * quota/auth/model failures are never transient-retried. */
  var LIVE_TRANSIENT_RETRY_DELAY_MS = 800;
  function liveTransientRetryDecision(input) {
    input = input || {};
    if (input.kind !== 'other' || input.alreadyRetried) {
      return { retry: false, delayMs: 0 };
    }
    return { retry: true, delayMs: LIVE_TRANSIENT_RETRY_DELAY_MS };
  }

  /* Post-setupComplete socket timeout: the connect timer stops
   * at setupComplete, so a socket that then dies silently
   * (no close, no message) would swallow mic audio forever.
   * The server may legitimately send nothing while the user is
   * silent, so silence alone never fails the session: it fails
   * only when the server has sent nothing for
   * LIVE_IDLE_TIMEOUT_MS AND the user has been speaking into
   * that silence for LIVE_SPEECH_SILENCE_MS (speech detected by
   * mic RMS). Otherwise re-check shortly. The failure is
   * 'other', so it gets the same-pair transient retry first. */
  var LIVE_IDLE_TIMEOUT_MS = 60000;
  var LIVE_IDLE_RECHECK_MS = 10000;
  var LIVE_SPEECH_SILENCE_MS = 15000;
  var LIVE_MIC_SPEECH_RMS = 0.02;
  function liveIdleDecision(input) {
    input = input || {};
    var now = input.now == null ? Date.now() : input.now;
    var lastServerAt = Number(input.lastServerAt) || 0;
    var firstSpeechAt = Number(input.firstSpeechAt) || 0;
    if (lastServerAt &&
        now - lastServerAt >= LIVE_IDLE_TIMEOUT_MS &&
        firstSpeechAt > lastServerAt &&
        now - firstSpeechAt >= LIVE_SPEECH_SILENCE_MS) {
      return { action: 'fail', recheckMs: 0 };
    }
    return { action: 'wait', recheckMs: LIVE_IDLE_RECHECK_MS };
  }
  function liveMicRms(samples) {
    if (!samples || !samples.length) return 0;
    var sum = 0;
    for (var i = 0; i < samples.length; i++) {
      var v = Number(samples[i]) || 0;
      sum += v * v;
    }
    return Math.sqrt(sum / samples.length);
  }

  /* Serial task queue: tasks run one at a time in enqueue
   * order, each starting only after the previous settles; a
   * rejected task rejects its own promise but never breaks
   * the chain. Used to serialize persistLiveState's
   * read-modify-write so two rapid persists cannot read the
   * same stale map and clobber each other's change. */
  function createSerialQueue() {
    var tail = Promise.resolve();
    return function enqueue(task) {
      var run = tail.then(function () { return task(); });
      tail = run.then(function () {}, function () {});
      return run;
    };
  }

  /* Correction/replan context: the previous task's last steps,
   * clearly labelled, ahead of this task's own history. Capped
   * so old context never crowds out the current task. */
  function previousHistoryContext(previousHistory, history) {
    var prev = (previousHistory || []).slice(-6).map(function (h) {
      return { summary: 'আগের কাজের ধাপ: ' +
        String(h && h.summary || h || '').slice(0, 160) };
    }).filter(function (h) { return h.summary.length > 18; });
    return prev.concat(history || []);
  }

  /* ---------- stale-panel / deleted-key merge (P0) ----------
   * Duplicate panels each hold lanes in memory. A stale panel's
   * Save must neither overwrite what another panel changed nor
   * resurrect a key/lane another panel deleted. Every lanes
   * write therefore re-reads storage and three-way merges
   * base (what this panel last synced) / ours (this panel's
   * edits) / fresh (stored now), with key tombstones: a deleted
   * key is remembered by lane id + key HASH (never the value),
   * so even a panel that never saw the deletion cannot bring
   * the key back. Only a key explicitly pasted in THIS save
   * overrides its tombstone (intentional re-add). */
  function hashForTombstone(str) {
    var h = 0x811c9dc5;
    var s = String(str == null ? '' : str);
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
  }
  function tombstoneId(laneId, key) {
    return String(laneId || '') + '|' + hashForTombstone(key);
  }
  var MAX_TOMBSTONES = 1000;
  function normalizeTombstones(list) {
    var byId = {};
    (Array.isArray(list) ? list : []).forEach(function (t) {
      if (!t || typeof t.id !== 'string' || !t.id) return;
      var at = Number(t.at) || 0;
      if (!byId[t.id] || byId[t.id].at < at) {
        byId[t.id] = { id: t.id,
          laneId: String(t.laneId || t.id.split('|')[0] || ''),
          at: at };
      }
    });
    return Object.keys(byId).map(function (id) { return byId[id]; })
      .sort(function (a, b) { return a.at - b.at; })
      .slice(-MAX_TOMBSTONES);
  }
  function laneKeyList(lane, cap) {
    var keys = lane && Array.isArray(lane.keys)
      ? lane.keys.filter(function (k) { return !!k; })
      : (lane && lane.key ? [lane.key] : []);
    var seen = {};
    return keys.filter(function (k) {
      if (seen[k]) return false;
      seen[k] = 1;
      return true;
    }).slice(0, cap || 50);
  }
  function originOfUrl(url) {
    try { return new URL(String(url || '')).origin; }
    catch (e) { return ''; }
  }
  function clonePlain(v) {
    return v == null ? v : JSON.parse(JSON.stringify(v));
  }
  function samePlain(a, b) {
    return JSON.stringify(a == null ? null : a) ===
      JSON.stringify(b == null ? null : b);
  }
  /* Three-way settings merge for a save/persist. Input:
   * {base, ours, fresh, explicitKeys:{laneId:[key]}, tombstones,
   *  now, maxKeysPerLane}. base/ours/fresh are settings objects
   * {lanes, maxSteps, siteModes, cooldowns, liveModel,
   *  liveModelCustom, voiceAutoStart, version}. Returns the
   * merged settings plus {tombstones, version, warnings,
   * droppedExplicitLaneIds}; warnings carry Bengali messages
   * and never key values. */
  function mergeSettingsForSave(input) {
    input = input || {};
    var base = input.base || {};
    var ours = input.ours || {};
    var fresh = input.fresh || {};
    var now = input.now == null ? Date.now() : input.now;
    var cap = input.maxKeysPerLane || 50;
    var explicit = input.explicitKeys || {};
    var warnings = [];
    var droppedExplicit = {};
    var tomb = {};
    normalizeTombstones(input.tombstones).forEach(function (t) {
      tomb[t.id] = t;
    });
    var addTombstone = function (laneId, key) {
      var id = tombstoneId(laneId, key);
      tomb[id] = { id: id, laneId: String(laneId || ''), at: now };
    };
    var byId = function (lanes) {
      var map = {};
      (Array.isArray(lanes) ? lanes : []).forEach(function (l) {
        if (l && l.id && !map[l.id]) map[l.id] = l;
      });
      return map;
    };
    var baseById = byId(base.lanes);
    var ourById = byId(ours.lanes);
    var freshById = byId(fresh.lanes);
    var warn = function (code, laneId, message) {
      warnings.push({ code: code, laneId: laneId || '',
        message: message });
    };
    /* Keys explicitly pasted in this save, per lane: the only
     * thing that may override a tombstone. */
    var explicitSet = function (laneId) {
      var set = {};
      (explicit[laneId] || []).forEach(function (k) { set[k] = 1; });
      return set;
    };
    var mergedLanes = [];
    var seenLane = {};
    var pushLane = function (lane) {
      if (!lane || !lane.id || seenLane[lane.id]) return;
      seenLane[lane.id] = 1;
      mergedLanes.push(lane);
    };
    /* Order: fresh order first (stored truth), then our new
     * lanes in our order. */
    var orderedIds = [];
    [fresh.lanes, ours.lanes, base.lanes].forEach(function (lanes) {
      (Array.isArray(lanes) ? lanes : []).forEach(function (l) {
        if (l && l.id && orderedIds.indexOf(l.id) === -1) {
          orderedIds.push(l.id);
        }
      });
    });
    orderedIds.forEach(function (laneId) {
      var b = baseById[laneId] || null;
      var o = ourById[laneId] || null;
      var f = freshById[laneId] || null;
      var pasted = explicitSet(laneId);
      var baseKeys = b ? laneKeyList(b, cap) : [];
      var ourKeys = o ? laneKeyList(o, cap) : [];
      var freshKeys = f ? laneKeyList(f, cap) : [];
      if (!o && f && b) {
        /* We deleted this lane. If another panel changed it
         * since our base (e.g. added keys), the stale deletion
         * must not wipe that: keep the fresh lane. Unchanged
         * fresh lane: our deletion stands, keys tombstoned. */
        if (!samePlain(
            { keys: freshKeys, baseUrl: f.baseUrl, model: f.model,
              name: f.name, enabled: f.enabled !== false },
            { keys: baseKeys, baseUrl: b.baseUrl, model: b.model,
              name: b.name, enabled: b.enabled !== false })) {
          pushLane(clonePlain(f));
          warn('fresh-lane-kept', laneId,
            'অন্য প্যানেলে বদলানো লেনটা মুছা হয়নি — সেটা রাখা হয়েছে।');
        } else {
          baseKeys.forEach(function (k) { addTombstone(laneId, k); });
        }
        return;
      }
      if (!o && f) { pushLane(clonePlain(f)); return; } /* fresh add */
      if (o && !f && b) {
        /* Another panel deleted this lane: it stays deleted.
         * Only keys explicitly pasted here just now survive, as
         * a lane shell with just those keys; the deleted keys
         * never come back. */
        baseKeys.forEach(function (k) { addTombstone(laneId, k); });
        var shellKeys = ourKeys.filter(function (k) {
          return !!pasted[k];
        });
        shellKeys.forEach(function (k) {
          delete tomb[tombstoneId(laneId, k)];
        });
        if (shellKeys.length) {
          var shell = clonePlain(o);
          shell.keys = shellKeys;
          shell.key = shellKeys[0];
          shell.keyOrigin = originOfUrl(shell.baseUrl);
          pushLane(shell);
          warn('deleted-lane-shell', laneId,
            'অন্য প্যানেলে মোছা লেনের পুরনো চাবি ফেরত আনা হয়নি — ' +
            'শুধু এখন বসানো নতুন চাবি রাখা হয়েছে।');
        } else {
          if (Object.keys(pasted).length) {
            droppedExplicit[laneId] = 1;
          }
          warn('deleted-lane-kept-deleted', laneId,
            'অন্য প্যানেলে মোছা লেনটা মোছাই থাকল — পুরনো চাবি ফেরত আসেনি।');
        }
        return;
      }
      if (o && !f) { /* our new lane */
        var newLane = clonePlain(o);
        newLane.keys = ourKeys.filter(function (k) {
          return pasted[k] || !tomb[tombstoneId(laneId, k)];
        });
        newLane.key = newLane.keys[0] || '';
        pushLane(newLane);
        return;
      }
      if (!o || !f) return;
      /* Lane on both sides: field-level three-way. A field we
       * did not change takes the fresh value; a field we
       * changed wins. */
      var lane = clonePlain(f);
      ['name', 'baseUrl', 'model', 'enabled'].forEach(function (field) {
        var bv = b ? b[field] : undefined;
        if (!samePlain(o[field], bv)) lane[field] = o[field];
      });
      var baseOrigin = b ? originOfUrl(b.baseUrl) : '';
      var resultOrigin = originOfUrl(lane.baseUrl);
      var removedByUs = baseKeys.filter(function (k) {
        return ourKeys.indexOf(k) === -1;
      });
      var removedByFresh = baseKeys.filter(function (k) {
        return freshKeys.indexOf(k) === -1;
      });
      removedByUs.concat(removedByFresh).forEach(function (k) {
        if (!pasted[k]) addTombstone(laneId, k);
      });
      var resultKeys;
      if (b && resultOrigin !== baseOrigin) {
        /* Origin changed: keys bound to the old origin must
         * never ride to the new provider. Only keys added by
         * the side that changed the origin (or explicitly
         * pasted here for the new origin) survive. */
        var ourOrigin = originOfUrl(o.baseUrl);
        var freshOrigin = originOfUrl(f.baseUrl);
        resultKeys = [];
        if (ourOrigin === resultOrigin) {
          ourKeys.forEach(function (k) {
            if (baseKeys.indexOf(k) === -1 || pasted[k]) {
              resultKeys.push(k);
            }
          });
        }
        if (freshOrigin === resultOrigin &&
            freshOrigin !== baseOrigin) {
          freshKeys.forEach(function (k) {
            if (baseKeys.indexOf(k) === -1 &&
                resultKeys.indexOf(k) === -1) resultKeys.push(k);
          });
        }
        var droppedPasted = Object.keys(pasted).filter(function (k) {
          return resultKeys.indexOf(k) === -1;
        });
        if (droppedPasted.length && ourOrigin !== resultOrigin) {
          droppedExplicit[laneId] = 1;
          warn('pasted-keys-origin-conflict', laneId,
            'অন্য প্যানেলে লেনের ঠিকানা বদলে গেছে — এখন বসানো চাবি ' +
            'নতুন ঠিকানায় পাঠানো যাবে না বলে সেভ করা হয়নি, ঘরেই রাখা হলো।');
        }
        lane.keyOrigin = resultKeys.length ? resultOrigin : '';
      } else {
        resultKeys = freshKeys.slice();
        ourKeys.forEach(function (k) {
          if ((baseKeys.indexOf(k) === -1 || pasted[k]) &&
              resultKeys.indexOf(k) === -1) resultKeys.push(k);
        });
        resultKeys = resultKeys.filter(function (k) {
          if (removedByUs.indexOf(k) !== -1 && !pasted[k]) return false;
          if (removedByFresh.indexOf(k) !== -1 && !pasted[k]) return false;
          return true;
        });
        lane.keyOrigin = resultKeys.length
          ? (f.keyOrigin && f.keyOrigin === resultOrigin
              ? f.keyOrigin
              : (o.keyOrigin && o.keyOrigin === resultOrigin
                  ? o.keyOrigin : resultOrigin))
          : '';
        /* A lane whose keys were never bound to this origin
         * stays unbound (legacy): merging must not silently
         * bind old keys to an origin they were not entered for.
         * Explicitly pasted keys are the exception. */
        var anyPasted = resultKeys.some(function (k) { return pasted[k]; });
        if (resultKeys.length && !anyPasted &&
            !(f.keyOrigin === resultOrigin) &&
            !(o.keyOrigin === resultOrigin)) {
          lane.keyOrigin = '';
        }
      }
      /* Tombstones: deleted keys stay deleted unless explicitly
       * pasted in this very save. */
      resultKeys = resultKeys.filter(function (k) {
        if (pasted[k]) {
          delete tomb[tombstoneId(laneId, k)];
          return true;
        }
        return !tomb[tombstoneId(laneId, k)];
      }).slice(0, cap);
      lane.keys = resultKeys;
      lane.key = resultKeys[0] || '';
      if (!resultKeys.length) lane.keyOrigin = '';
      if (removedByUs.length && resultKeys.some(function (k) {
            return freshKeys.indexOf(k) !== -1 &&
              baseKeys.indexOf(k) === -1;
          })) {
        warn('fresh-keys-kept-after-clear', laneId,
          'এই প্যানেলে দেখা চাবি মোছা হয়েছে, তবে অন্য প্যানেলে ' +
          'পরে যোগ করা চাবি রাখা হয়েছে — সেটা এই প্যানেলে দেখা যাচ্ছিল না।');
      }
      pushLane(lane);
    });
    /* Cooldowns: three-way, later expiry wins; a cooldown we
     * removed (key clear) stays removed unless fresh moved it. */
    var cooldowns = {};
    var cdKeys = {};
    [base.cooldowns, ours.cooldowns, fresh.cooldowns]
      .forEach(function (cd) {
        Object.keys(cd || {}).forEach(function (k) { cdKeys[k] = 1; });
      });
    Object.keys(cdKeys).forEach(function (k) {
      var bv = base.cooldowns && base.cooldowns[k];
      var ov = ours.cooldowns && ours.cooldowns[k];
      var fv = fresh.cooldowns && fresh.cooldowns[k];
      var v = Math.max(Number(ov) || 0, Number(fv) || 0);
      if (bv && !ov && fv === bv) v = 0; /* our removal stands */
      if (v > now) cooldowns[k] = v;
    });
    /* Site modes: per-origin three-way. */
    var siteModes = {};
    var modeKeys = {};
    [base.siteModes, ours.siteModes, fresh.siteModes]
      .forEach(function (m) {
        Object.keys(m || {}).forEach(function (k) { modeKeys[k] = 1; });
      });
    Object.keys(modeKeys).forEach(function (k) {
      var bv = base.siteModes && base.siteModes[k];
      var ov = ours.siteModes && ours.siteModes[k];
      var fv = fresh.siteModes && fresh.siteModes[k];
      var v = ov !== bv ? ov : fv;
      if (v != null) siteModes[k] = v;
    });
    var scalar = function (field) {
      return !samePlain(ours[field], base[field])
        ? ours[field]
        : (fresh[field] !== undefined ? fresh[field] : ours[field]);
    };
    var version = Math.max(Number(fresh.version) || 0,
      Number(base.version) || 0) + 1;
    return {
      lanes: mergedLanes,
      cooldowns: cooldowns,
      siteModes: siteModes,
      maxSteps: scalar('maxSteps'),
      liveModel: scalar('liveModel'),
      liveModelCustom: scalar('liveModelCustom'),
      voiceAutoStart: scalar('voiceAutoStart'),
      tombstones: normalizeTombstones(
        Object.keys(tomb).map(function (id) { return tomb[id]; })),
      version: version,
      warnings: warnings,
      droppedExplicitLaneIds: Object.keys(droppedExplicit)
    };
  }
  /* Remote (other-panel) settings arriving via storage.onChanged:
   * refresh everything the user is not currently editing; dirty
   * lanes/fields keep the user's in-progress values (the save
   * merge reconciles them later). */
  function mergeRemoteSettings(input) {
    input = input || {};
    var ours = input.ours || {};
    var fresh = input.fresh || {};
    var dirtyLanes = input.dirtyLaneIds || {};
    var dirtyFields = input.dirtyFields || {};
    var locallyDeleted = input.locallyDeletedLaneIds || {};
    var ourById = {};
    (ours.lanes || []).forEach(function (l) {
      if (l && l.id) ourById[l.id] = l;
    });
    var lanes = [];
    var seen = {};
    var remoteDeleted = [];
    (fresh.lanes || []).forEach(function (l) {
      if (!l || !l.id || seen[l.id]) return;
      /* Deleted here, persist still in flight: a remote refresh
       * must not re-add it before the deletion lands. */
      if (locallyDeleted[l.id] && !ourById[l.id]) return;
      seen[l.id] = 1;
      lanes.push(dirtyLanes[l.id] && ourById[l.id]
        ? clonePlain(ourById[l.id]) : clonePlain(l));
    });
    (ours.lanes || []).forEach(function (l) {
      if (!l || !l.id || seen[l.id]) return;
      /* Gone in fresh: another panel deleted it. Keep it only
       * while the user is editing it here (save merge then
       * keeps the deletion, tombstones guard the keys). */
      remoteDeleted.push(l.id);
      if (dirtyLanes[l.id]) {
        seen[l.id] = 1;
        lanes.push(clonePlain(l));
      }
    });
    var pick = function (field) {
      return dirtyFields[field] ? ours[field]
        : (fresh[field] !== undefined ? fresh[field] : ours[field]);
    };
    return {
      lanes: lanes,
      maxSteps: pick('maxSteps'),
      siteModes: dirtyFields.siteModes
        ? clonePlain(ours.siteModes || {})
        : clonePlain(fresh.siteModes || ours.siteModes || {}),
      liveModel: pick('liveModel'),
      liveModelCustom: pick('liveModelCustom'),
      voiceAutoStart: pick('voiceAutoStart'),
      remoteDeletedLaneIds: remoteDeleted,
      preservedDirtyLaneIds: Object.keys(dirtyLanes)
        .filter(function (id) { return dirtyLanes[id]; })
    };
  }
  /* Queued-task list: a second queued/awaiting task is appended,
   * never overwritten. Deduped, capped. */
  function enqueueTaskList(list, task, cap) {
    var out = (Array.isArray(list) ? list : []).slice();
    var text = String(task || '').trim();
    if (!text) return { list: out, added: false, duplicate: false };
    if (out.indexOf(text) !== -1) {
      return { list: out, added: false, duplicate: true };
    }
    if (out.length >= (cap || 10)) {
      return { list: out, added: false, duplicate: false, full: true };
    }
    out.push(text);
    return { list: out, added: true, duplicate: false };
  }
  /* Heartbeat reply interpretation: granted = ok; a well-formed
   * reply saying the lease is active-but-not-ours (or gone) =
   * lost; a malformed/error reply is transient until the lease
   * TTL window since the last good heartbeat runs out. */
  function leaseHeartbeatDecision(hb, lastOk, now, ttlMs) {
    now = now == null ? Date.now() : now;
    if (hb && hb.granted === true && hb.ok !== false) {
      return { action: 'ok' };
    }
    if (hb && hb.ok === true && typeof hb.active === 'boolean') {
      return { action: 'lost', reason: hb.active ? 'taken' : 'gone' };
    }
    if (hb && hb.ok === false) {
      /* Background answered but could not confirm/persist the
       * lease (restore or persist failure): fail closed now,
       * not after another panel may have taken over. */
      return { action: 'lost', reason: 'unconfirmed' };
    }
    if (now - (lastOk || 0) > (ttlMs || 40000)) {
      return { action: 'lost', reason: 'unconfirmed' };
    }
    return { action: 'retry' };
  }
  function isTransientStatus(status) {
    return status === 0 || status === 408 || status === 425 ||
      status >= 500;
  }
  /* Only auth/credit failures cool a KEY down. Transient and
   * model/config failures never burn the key. */
  function shouldCooldownKey(status) {
    return status === 401 || status === 402 || status === 403 ||
      status === 429;
  }
  /* A থামো while a gate card is open dismisses the card with its
   * safe value at once (confirm/pause/permission = false,
   * new-task choice = cancel) instead of leaving a clickable
   * card up behind a queued stop. */
  function gateStopDismissal(input) {
    input = input || {};
    if (!input.cardOpen) return null;
    return input.interruptCardOpen ? 'cancel' : false;
  }
  /* Interrupts that arrived during Start setup (permission /
   * lease / save waits) belong to this run: corrections, a
   * queued pause/stop and a paused status survive run()
   * adopting the interrupt state. A stale correction for a
   * different goal does not. */
  function preserveSetupInterrupt(interrupt, goal) {
    var it = interrupt || {};
    var corrections = Array.isArray(it.corrections)
      ? it.corrections.slice() : [];
    var goalText = String(goal || '');
    var belongs = !corrections.length ||
      String(it.goal || '').indexOf(goalText) === 0;
    return {
      corrections: belongs ? corrections : [],
      pendingQueue: Array.isArray(it.pendingQueue)
        ? it.pendingQueue.slice() : [],
      pendingIntent: it.pendingIntent || null,
      status: it.status === 'paused' ? 'paused' : 'running',
      goal: belongs && it.goal ? it.goal : goalText
    };
  }
  /* Bulk paste boxes clear only after the keys persist: on
   * failure every pending paste stays for a retry; on success
   * only the lanes whose keys actually landed clear. */
  function bulkPendingAfterPersist(pending, laneIds, ok) {
    var out = {};
    Object.keys(pending || {}).forEach(function (id) {
      out[id] = pending[id];
    });
    if (!ok) return out;
    (laneIds || []).forEach(function (id) { delete out[id]; });
    return out;
  }

  /* Base snapshot after a remote refresh. A dirty lane keeps the
   * user's stale copy in the UI, so its BASE must stay the old
   * synced lane too: if base jumped to fresh (with a key another
   * panel just added) while ours lacks that key, the next save
   * merge would read the concurrent key as "removed by us" and
   * tombstone/delete it. Same for a dirty siteModes map (a fresh
   * origin would look deleted by us). Clean lanes/fields take
   * fresh as base; version always advances to fresh. */
  function baseAfterRemoteMerge(input) {
    input = input || {};
    var base = input.base || {};
    var fresh = input.fresh || {};
    var dirtyLanes = input.dirtyLaneIds || {};
    var dirtyFields = input.dirtyFields || {};
    var baseById = {};
    (base.lanes || []).forEach(function (l) {
      if (l && l.id) baseById[l.id] = l;
    });
    var freshIds = {};
    var lanes = (fresh.lanes || []).map(function (l) {
      if (l && l.id) freshIds[l.id] = 1;
      return dirtyLanes[l.id] && baseById[l.id]
        ? clonePlain(baseById[l.id]) : clonePlain(l);
    });
    /* Remote-deleted lane the user is still editing: keep its
     * old base lane so the save merge sees base+ours, no fresh,
     * and keeps the deletion (shell only for a fresh paste). */
    (base.lanes || []).forEach(function (l) {
      if (l && l.id && dirtyLanes[l.id] && !freshIds[l.id]) {
        lanes.push(clonePlain(l));
      }
    });
    return {
      lanes: lanes,
      maxSteps: fresh.maxSteps,
      siteModes: dirtyFields.siteModes
        ? clonePlain(base.siteModes || {})
        : clonePlain(fresh.siteModes || {}),
      cooldowns: clonePlain(fresh.cooldowns || {}),
      liveModel: fresh.liveModel,
      liveModelCustom: fresh.liveModelCustom,
      voiceAutoStart: fresh.voiceAutoStart,
      version: Number(fresh.version) || 0
    };
  }
  /* Every valid pasted key, deduped, WITHOUT the 50 cap: the cap
   * is applied when merging into a lane, and whatever overflowed
   * must stay visible in the paste box, never vanish with it. */
  function parseBulkKeyList(text) {
    var seen = {};
    var out = [];
    String(text == null ? '' : text).split(/[\s,;]+/)
      .forEach(function (tok) {
        var k = tok.trim().replace(/^["']+|["']+$/g, '');
        if (!k || k.length < 8 || k.length > 512 || seen[k]) return;
        seen[k] = 1;
        out.push(k);
      });
    return out;
  }
  /* Settle paste boxes after a persist lands: keys now in the
   * merged lane clear; keys that did NOT land (50-cap overflow,
   * origin conflict, lane kept deleted) stay in the box as text
   * with a count, so clearing the box never loses a pasted key.
   * Retained keys are also the lane's new explicit set, so a key
   * that landed and is later deleted elsewhere cannot resurrect
   * through a stale explicit list. */
  function bulkRetainedAfterPersist(pending, lanes) {
    var byId = {};
    (lanes || []).forEach(function (l) {
      if (l && l.id) byId[l.id] = l;
    });
    var nextPending = {};
    var retainedKeys = {};
    var retainedCounts = {};
    var landedLaneIds = [];
    Object.keys(pending || {}).forEach(function (id) {
      var pasted = parseBulkKeyList(pending[id]);
      var inLane = {};
      laneKeyList(byId[id], 100000).forEach(function (k) {
        inLane[k] = 1;
      });
      var retained = pasted.filter(function (k) { return !inLane[k]; });
      if (retained.length) {
        nextPending[id] = retained.join('\n');
        retainedKeys[id] = retained;
        retainedCounts[id] = retained.length;
      } else {
        landedLaneIds.push(id);
      }
    });
    return {
      pending: nextPending,
      retainedKeys: retainedKeys,
      retainedCounts: retainedCounts,
      landedLaneIds: landedLaneIds
    };
  }
  /* A paste belongs to the provider origin it was pasted for.
   * Preset/origin change (or a key clear) drops that lane's
   * pending paste + explicit set: retaining it would resurrect
   * cleared keys on the next save and rebind one provider's
   * keys to another. Same-origin preset keeps the paste. */
  function pendingBulkAfterOriginChange(input) {
    input = input || {};
    var pending = {};
    Object.keys(input.pending || {}).forEach(function (id) {
      pending[id] = input.pending[id];
    });
    var explicit = {};
    Object.keys(input.explicitKeys || {}).forEach(function (id) {
      explicit[id] = (input.explicitKeys[id] || []).slice();
    });
    var drop = !!input.keysCleared ||
      (!!input.oldOrigin && !!input.newOrigin &&
        input.oldOrigin !== input.newOrigin);
    var droppedPaste = false;
    if (drop && input.laneId) {
      droppedPaste = !!pending[input.laneId];
      delete pending[input.laneId];
      delete explicit[input.laneId];
    }
    return { pending: pending, explicitKeys: explicit,
      droppedPaste: droppedPaste };
  }
  /* Which surface a card uses. The secret-step pause card must
   * NOT cover the work page: the user does that step on the
   * page itself, guided by the mini overlay, then answers in
   * the panel (mini-expand / voice "আবার শুরু"). Every other
   * card surfaces the panel so it is seen before it times out.
   * Answering a card returns to the work tab (permission card
   * excepted: no run/work tab is established yet). */
  function cardSurfacePlan(kind) {
    if (kind === 'pause') {
      return { bringPanel: false, activateWork: true,
        returnToWork: true,
        miniText: 'গোপন ধাপটা এই পেজেই নিজে করুন — শেষ হলে নিজে থেকেই শুরু হবে, না হলে "আমি শেষ করেছি" চাপুন' };
    }
    return { bringPanel: true, activateWork: false,
      returnToWork: kind !== 'permission', miniText: '' };
  }
  /* Start's save gate: a partial persist (first write landed,
   * re-merge/verify did not, or pasted keys were dropped by an
   * origin conflict) must abort the run with an honest Bengali
   * message — never run on uncertain settings, and never claim
   * a rollback that would clobber another panel's keys. Cap
   * overflow retained in the box is a warning, not an abort:
   * the saved keys are exactly what the run will use. */
  function startSaveDecision(outcome) {
    outcome = outcome || {};
    var dropped = outcome.droppedExplicitLaneIds || [];
    if (outcome.ok && !dropped.length) {
      return { proceed: true, partial: false,
        message: outcome.retainedBulk
          ? 'সতর্কতা: লেনের সীমার বাইরের ' + outcome.retainedBulk +
            'টি বসানো চাবি সেভ হয়নি — সেগুলো ঘরেই রাখা হয়েছে, ' +
            'হারায়নি। সেভ হওয়া চাবি দিয়েই কাজ চলবে।'
          : '' };
    }
    if (outcome.partial || dropped.length) {
      return { proceed: false, partial: true,
        message: 'সেটিংস আংশিক সেভ হয়েছে বলে কাজ শুরু করা হলো না — ' +
          'এক অংশ স্টোরেজে লেখা হয়েছে, বাকিটা মেলানো যায়নি। ' +
          'ফেরত নেওয়া (rollback) করা হয়নি, কারণ তাতে অন্য ' +
          'প্যানেলের চাবি মুছে যেতে পারত। লেনগুলো দেখে আবার ' +
          '"সেভ করুন" চাপুন, তারপর "শুরু করুন" চাপুন। ' +
          'বসানো চাবি ঘরেই আছে।' };
    }
    return { proceed: false, partial: false,
      message: 'সেটিংস সেভ ব্যর্থ হয়েছে বলে কাজ শুরু করা হলো না — ' +
        'বসানো চাবি ঘরেই আছে। সেভ ঠিক করে আবার "শুরু করুন" চাপুন।' };
  }
  /* Reopened-panel feedback for a run whose panel closed: the
   * mini overlay left on the page is dead (its buttons reach no
   * panel), so say so in Bengali in log + status and hide the
   * dead mini when no other panel owns a live run. */
  function restoredPanelFeedback(kind) {
    if (kind === 'interrupted') {
      return { hideMini: true,
        status: 'আগের কাজ বন্ধ — প্যানেল বন্ধ হওয়ায় কাজ থেমে গেছে',
        miniNote: 'পেজে থাকা মিনি বোতামটা এখন মৃত — ওটা চাপলে ' +
          'কিছু হবে না; সেটা সরানোর চেষ্টা করা হচ্ছে, না সরলে ' +
          'পেজটা রিলোড করুন। নতুন কাজ এই প্যানেল থেকেই শুরু করুন।' };
    }
    if (kind === 'active-other') {
      return { hideMini: false,
        status: 'আরেকটি প্যানেলে কাজ চলছে',
        miniNote: 'পেজের মিনি বোতামটা সেই চলমান প্যানেলের — ' +
          'এই প্যানেল থেকে সেটা বন্ধ করা হবে না।' };
    }
    if (kind === 'unknown-active') {
      return { hideMini: false,
        status: 'আগের কাজের অবস্থা যাচাই করা যায়নি',
        miniNote: 'অন্য প্যানেলে কাজ চলতে পারে বলে পেজের মিনি ' +
          'বোতামে হাত দেওয়া হলো না।' };
    }
    if (kind === 'finished') {
      return { hideMini: true,
        status: 'প্রস্তুত',
        miniNote: 'আগের কাজ শেষ — পেজে মিনি বোতাম থাকলে সেটা ' +
          'এখন মৃত, সরানোর চেষ্টা করা হচ্ছে।' };
    }
    return { hideMini: false, status: '', miniNote: '' };
  }
  /* Test-all lease gate, checked before the test, before each
   * key, and before persisting: a dropped lease means another
   * panel may run, so no more keys are burned and no result is
   * written from this panel. */
  function testAllLeaseDecision(input) {
    input = input || {};
    if (!input.leaseHeld) {
      return { proceed: false, leaseLost: true,
        message: 'কাজের লক হারানোয় চাবি পরীক্ষা থামানো হলো — ' +
          'ফল সেভ করা হলো না, বসানো চাবি ঘরেই আছে।' };
    }
    if (input.stopRequested) {
      return { proceed: false, leaseLost: false,
        message: 'চাবি পরীক্ষা থামানো হয়েছে।' };
    }
    return { proceed: true, leaseLost: false, message: '' };
  }

  function leaseBusyMessage(lease, now) {
    if (lease && lease.unknown) {
      return 'কাজের লক যাচাই করা যায়নি (ব্যাকগ্রাউন্ড সাড়া দিচ্ছে না) — ' +
        'আরেকটি প্যানেলে কাজ চলছে কিনা নিশ্চিত না হয়ে বদল করা হলো না। ' +
        'প্যানেল বন্ধ করে আবার খুলে চেষ্টা করুন।';
    }
    var secs = lease && lease.expiresAt
      ? Math.max(0, Math.ceil((lease.expiresAt - (now == null ? Date.now() : now)) / 1000))
      : 0;
    return 'আরেকটি প্যানেলে ইতিমধ্যে কাজ চলছে — একসাথে দুটি কাজ চলবে না। ' +
      'সেই কাজ শেষ হলে আবার চেষ্টা করুন' +
      (secs ? ' (সেই প্যানেল বন্ধ হয়ে থাকলে সর্বোচ্চ ' + secs + ' সেকেন্ডে ছাড়বে)' : '') + '।';
  }

  return {
    MAX_MODEL_ATTEMPTS: MAX_MODEL_ATTEMPTS,
    MAX_KEYS_PER_LANE_PER_ASK: MAX_KEYS_PER_LANE_PER_ASK,
    MAX_PAUSE_EXTENSION_MS: MAX_PAUSE_EXTENSION_MS,
    POSITIVE_CHANGES: POSITIVE_CHANGES,
    settingsGate: settingsGate,
    extendDeadline: extendDeadline,
    failoverDecision: failoverDecision,
    analyzeBulkKeys: analyzeBulkKeys,
    snapshotSettings: snapshotSettings,
    shouldCacheRoute: shouldCacheRoute,
    isVerifiedCacheEntry: isVerifiedCacheEntry,
    replayVerified: replayVerified,
    verifiedRouteCache: verifiedRouteCache,
    routeCacheChanged: routeCacheChanged,
    mergeRouteCacheForSave: mergeRouteCacheForSave,
    cardCapMs: cardCapMs,
    voiceShouldAutoStart: voiceShouldAutoStart,
    leaseBlocksWrite: leaseBlocksWrite,
    voiceAutoStartDefault: voiceAutoStartDefault,
    panelFrontPlan: panelFrontPlan,
    miniStateAfterSend: miniStateAfterSend,
    confirmationDestinations: confirmationDestinations,
    LIVE_CONNECT_TIMEOUT_MS: LIVE_CONNECT_TIMEOUT_MS,
    LIVE_MAX_TOTAL_ATTEMPTS: LIVE_MAX_TOTAL_ATTEMPTS,
    transcriptionRetryDecision: transcriptionRetryDecision,
    LIVE_MODEL_RESERVE: LIVE_MODEL_RESERVE,
    allocateLivePairs: allocateLivePairs,
    LIVE_TRANSIENT_RETRY_DELAY_MS: LIVE_TRANSIENT_RETRY_DELAY_MS,
    liveTransientRetryDecision: liveTransientRetryDecision,
    LIVE_IDLE_TIMEOUT_MS: LIVE_IDLE_TIMEOUT_MS,
    LIVE_IDLE_RECHECK_MS: LIVE_IDLE_RECHECK_MS,
    LIVE_SPEECH_SILENCE_MS: LIVE_SPEECH_SILENCE_MS,
    LIVE_MIC_SPEECH_RMS: LIVE_MIC_SPEECH_RMS,
    liveIdleDecision: liveIdleDecision,
    liveMicRms: liveMicRms,
    createSerialQueue: createSerialQueue,
    previousHistoryContext: previousHistoryContext,
    runStateForStorage: runStateForStorage,
    classifyRestoredRun: classifyRestoredRun,
    hashForTombstone: hashForTombstone,
    tombstoneId: tombstoneId,
    normalizeTombstones: normalizeTombstones,
    mergeSettingsForSave: mergeSettingsForSave,
    mergeRemoteSettings: mergeRemoteSettings,
    enqueueTaskList: enqueueTaskList,
    leaseHeartbeatDecision: leaseHeartbeatDecision,
    isTransientStatus: isTransientStatus,
    shouldCooldownKey: shouldCooldownKey,
    gateStopDismissal: gateStopDismissal,
    preserveSetupInterrupt: preserveSetupInterrupt,
    bulkPendingAfterPersist: bulkPendingAfterPersist,
    baseAfterRemoteMerge: baseAfterRemoteMerge,
    parseBulkKeyList: parseBulkKeyList,
    bulkRetainedAfterPersist: bulkRetainedAfterPersist,
    pendingBulkAfterOriginChange: pendingBulkAfterOriginChange,
    cardSurfacePlan: cardSurfacePlan,
    startSaveDecision: startSaveDecision,
    restoredPanelFeedback: restoredPanelFeedback,
    testAllLeaseDecision: testAllLeaseDecision,
    leaseBusyMessage: leaseBusyMessage
  };
})();
if (typeof module !== 'undefined' && module.exports) {
  module.exports = BrowserAgentPanelFix;
}
if (typeof globalThis !== 'undefined') {
  globalThis.BrowserAgentPanelFix = BrowserAgentPanelFix;
}

(function () {
  var api = globalThis.browser ?? globalThis.chrome;
  var Logic = globalThis.BrowserAgentLogic;
  var Fix = BrowserAgentPanelFix;
  /* Node tests require this file for the helpers above; the panel
   * itself only runs in a real panel page. */
  if (!api || !Logic || typeof document === 'undefined') return;
  var $ = function (id) { return document.getElementById(id); };

  var state = {
    running: false,
    stopRequested: false,
    abort: null,
    lanes: [],
    maxSteps: Logic.DEFAULT_MAX_STEPS,
    siteModes: {},
    currentOrigin: '',
    lastTabId: null,
    pinnedTabId: null,
    pinnedSource: null,
    cooldowns: {},
    cardResolve: null,
    testAllRunning: false,
    testAbort: null,
    testStopRequested: false,
    deadline: 0,
    runId: 0,
    routeCache: {},
    /* Fail closed until the stored list is actually read: an
     * invalid-only list blocks every domain, whereas [] would
     * mean unrestricted before load / after a storage error. */
    allowedDomains: ['__allowed_domains_unreadable__'],
    recipes: [],
    /* Save/start stay disabled until settings are loaded: saving
     * from the empty pre-load state would wipe saved keys. */
    settingsLoaded: false,
    panelOwner: 'panel-' + Date.now().toString(36) + '-' +
      Math.random().toString(36).slice(2, 10),
    leaseHeld: false,
    leaseTimer: null,
    runSettings: null,
    pauseExtendsDeadline: false,
    pauseExtensionTotal: 0,
    lastBulkReports: [],
    /* Mid-run interrupt state (Logic.interruptTransition shape):
     * voice/text during a run routes here, never to a second run.
     * queuedTask/awaitingNewTask survive the run that created them
     * so the queued task can auto-start after it finishes. */
    interrupt: {
      status: 'idle', phase: 'between-steps', goal: '', history: [],
      corrections: [], step: 0, maxSteps: 0, lastStepText: '',
      pendingIntent: null, awaitingNewTask: null, queuedTask: null,
      previousHistory: []
    },
    interruptCardOpen: false,
    drainingQueue: false,
    /* Mini overlay as the panel remembers it (visible/collapsed/
     * text/user-hidden), so navigation can restore it as-is. */
    miniVisible: false,
    miniCollapsed: false,
    miniText: '',
    miniUserHidden: false,
    miniInjecting: {},
    /* Stale-panel guard: base = settings as last synced with
     * storage, version/tombstones = stored merge metadata,
     * dirty = fields the user is editing here (remote refresh
     * must not wipe them), pendingBulk = pasted keys not yet
     * persisted (box clears only after a successful persist). */
    baseSettings: null,
    settingsVersion: 0,
    keyTombstones: [],
    dirtyLaneIds: {},
    dirtyFields: {},
    pendingBulk: {},
    pendingBulkOrigins: {},
    explicitKeys: {},
    remoteDeletedLaneIds: {},
    locallyDeletedLaneIds: {},
    settingsWriteInProgress: false,
    expectedOwnVersion: 0,
    expectedOwnLanesJson: '',
    expectedOwnSettingsJson: '',
    remoteDuringWrite: null,
    unresolvedRemote: null,
    lastPersistOutcome: null,
    testLeaseLost: false,
    pauseCardOpen: false,
    handover: null, handoverSeq: 0, handoverAutoCounts: {},
    lastHandoverEvaluation: null,
    miniDeadNotified: false,
    remoteRefreshQueued: false,
    remoteRenderPending: false,
    pendingRemoteDuringLoad: false,
    /* Queued/awaiting tasks beyond the single interrupt slots:
     * appended, never overwritten. */
    taskQueue: [],
    pendingNewTasks: [],
    leaseGeneration: 0,
    longRunMode: false,
    visionFallback: false,
    showBadges: false,
    fastResearch: true,
    compactA11y: true,
    useStrictSchema: true,
    useValidator: true,
    optInCdp: false,
    useWebMcp: false,
    confirmPolicy: 'tab_close_only',
    directBrowserMode: true,
    takeoverTimer: null,
    modeTab: 'browser', activeChatTool: '', serverPairingId: '', codingSessionId: '',
    codingMessages: [], theme: 'auto',
    wakeLock: null,
    activeCheckpoint: null,
    resumeCheckpointContext: null,
    miniActionMode: 'none',
    miniActionMeta: null,
    activeCardId: 0,
    activeCardKind: null,
    lastStoppedGoal: '',
    lastStoppedTabId: null,
    preferredResumeTabId: null,
    workflows: [],
    lastCompletedWorkflow: null,
    taskHistory: [],
    previewCaptureAt: 0,
    previewCaptureTabId: null,
    previewCaptureUrl: '',
    customerDataTabId: null,
    timelineTicks: []
  };

  /* ---------- long-running tasks: plan, checkpoint, wake lock, vision, AMO consent ---------- */
  /* personallyIdentifyingInfo is required (shop/scan/photo); the
   * optional voice consent left to request is communications. */
  var VOICE_DATA_CATEGORIES = ['personalCommunications'];

  function isFirefoxBrowser() {
    try {
      if (api && api.runtime &&
          typeof api.runtime.getBrowserInfo === 'function') return true;
      return /Firefox\//.test(String(
        (typeof navigator !== 'undefined' && navigator.userAgent) || ''));
    } catch (e) { return false; }
  }

  /* Fail closed: on Firefox (where the manifest declares voice
   * categories as optional), mic/Live start only when
   * data_collection positively contains both categories, after a
   * request if needed. Unreadable permissions, a missing
   * data_collection field, or a failed request all mean NO.
   * Non-Firefox browsers have no data_collection concept; there
   * the browser mic permission remains the gate. */
  async function ensureVoiceDataConsent() {
    var firefox = isFirefoxBrowser();
    if (!api || !api.permissions ||
        typeof api.permissions.getAll !== 'function') {
      return !firefox;
    }
    try {
      var perms = await api.permissions.getAll();
      var consentState = Logic.voiceDataConsentState(perms, firefox);
      if (consentState === 'granted' ||
          consentState === 'not-applicable') {
        storageSet({ baVoiceConsentGranted: true }).catch(function () {});
        return true;
      }
      if (consentState === 'denied') {
        log('ভয়েস অনুমতি যাচাই করা যায়নি — নিরাপত্তার জন্য মাইক চালু করা হলো না। লিখে কাজ চালিয়ে যেতে পারেন।', 'err');
        return false;
      }
      if (typeof api.permissions.request !== 'function') return false;
      var granted = await api.permissions.request({
        data_collection: Logic.VOICE_DATA_CATEGORIES.slice()
      });
      if (!granted) {
        log('ভয়েস ব্যবহারের জন্য মাইক/কণ্ঠস্বর ডেটা-অনুমতি দেওয়া হয়নি। লিখে কাজ চালিয়ে যেতে পারেন।', 'err');
        return false;
      }
      /* Re-read: a resolved request is not proof of the grant. */
      var after = await api.permissions.getAll();
      var ok = Logic.voiceDataConsentState(after, firefox) === 'granted';
      if (ok) storageSet({ baVoiceConsentGranted: true }).catch(function () {});
      return ok;
    } catch (e) {
      log('ভয়েস অনুমতি যাচাই করা যায়নি — নিরাপত্তার জন্য মাইক চালু করা হলো না। লিখে কাজ চালিয়ে যেতে পারেন।', 'err');
      return false;
    }
  }

  async function acquireWakeLock() {
    try {
      if (!navigator || !navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') {
        return;
      }
      if (state.wakeLock) return;
      state.wakeLock = await navigator.wakeLock.request('screen');
      if (state.wakeLock && typeof state.wakeLock.addEventListener === 'function') {
        state.wakeLock.addEventListener('release', function () { state.wakeLock = null; });
      }
    } catch (e) {
      state.wakeLock = null;
    }
  }

  function releaseWakeLock() {
    try {
      if (state.wakeLock && typeof state.wakeLock.release === 'function') {
        var p = state.wakeLock.release();
        if (p && p.catch) p.catch(function () {});
      }
    } catch (e) {}
    state.wakeLock = null;
  }

  function renderPlanBar(plan, step, maxSteps, elapsedMs) {
    var el = $('plan-bar');
    if (!el) return;
    if (!plan || !Array.isArray(plan.subtasks) || !plan.subtasks.length) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    el.textContent = '';
    var head = document.createElement('div');
    head.className = 'plan-head';
    var title = document.createElement('span');
    title.textContent = 'ধাপ ' + (step || 0) + '/' + (maxSteps || Logic.DEFAULT_MAX_STEPS);
    var time = document.createElement('span');
    var secs = Math.max(0, Math.round((elapsedMs || 0) / 1000));
    time.textContent = secs >= 60
      ? Math.floor(secs / 60) + 'মি ' + (secs % 60) + 'সে'
      : secs + 'সে';
    head.appendChild(title);
    head.appendChild(time);
    el.appendChild(head);
    var ul = document.createElement('ol');
    ul.className = 'plan-list';
    for (var i = 0; i < plan.subtasks.length; i++) {
      var st = plan.subtasks[i];
      var li = document.createElement('li');
      li.className = st.status === 'done' ? 'is-done' : (st.status === 'active' ? 'is-active' : '');
      li.textContent = st.title || '';
      ul.appendChild(li);
    }
    el.appendChild(ul);
  }

  function saveCheckpoint(input) {
    var cp = Logic.serializeCheckpoint(input, Date.now());
    if (!cp) return;
    state.activeCheckpoint = cp;
    try {
      var p = api.storage.local.set({ baCheckpoint: cp });
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  }

  function clearCheckpoint() {
    state.activeCheckpoint = null;
    var el = $('checkpoint-card');
    if (el) { el.hidden = true; el.textContent = ''; }
    try {
      if (api.storage.local.remove) {
        var p = api.storage.local.remove('baCheckpoint');
        if (p && p.catch) p.catch(function () {});
      } else {
        var p2 = api.storage.local.set({ baCheckpoint: null });
        if (p2 && p2.catch) p2.catch(function () {});
      }
    } catch (e) {}
  }

  function renderCheckpointCard(cp) {
    var el = $('checkpoint-card');
    if (!el) return;
    if (!cp || state.running) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.textContent = '';
    el.hidden = false;
    var heading = document.createElement('p');
    heading.textContent = 'আগের কাজের চেকপয়েন্ট পাওয়া গেছে';
    var detail = document.createElement('p');
    detail.textContent = Logic.formatCheckpointSummaryBn(cp);
    var row = document.createElement('div');
    row.className = 'row';
    var resumeBtn = document.createElement('button');
    resumeBtn.type = 'button';
    resumeBtn.className = 'btn-primary';
    resumeBtn.textContent = 'আগের ধাপ থেকে চালিয়ে যান';
    var discardBtn = document.createElement('button');
    discardBtn.type = 'button';
    discardBtn.textContent = 'বাদ দিন';
    resumeBtn.addEventListener('click', function () {
      if (state.running) return;
      state.resumeCheckpointContext = cp;
      if (cp.goal) $('goal').value = cp.goal;
      el.hidden = true;
      if (!$('start').disabled) $('start').click();
    });
    discardBtn.addEventListener('click', function () {
      clearCheckpoint();
      log('আগের কাজের চেকপয়েন্ট বাদ দেওয়া হয়েছে।', 'step');
    });
    row.appendChild(resumeBtn);
    row.appendChild(discardBtn);
    el.appendChild(heading);
    el.appendChild(detail);
    el.appendChild(row);
  }

  async function loadAndRenderCheckpoint(skipCard) {
    if (skipCard) return;
    try {
      var data = await storageGet(['baCheckpoint']);
      var cp = Logic.sanitizeCheckpoint(data && data.baCheckpoint, Date.now());
      if (!cp) return;
      state.activeCheckpoint = cp;
      renderCheckpointCard(cp);
    } catch (e) {}
  }

  async function requestVisionCapture(tab) {
    /* Only capture when the work tab is actually active, so we never screenshot the panel tab. */
    if (!tab || tab.active !== true) return '';
    /* Defence in depth: never screenshot a known customer page,
     * even if a caller forgets the shouldUseVisionFallback gate. */
    if (state.customerDataTabId != null && tab.id === state.customerDataTabId) return '';
    if (!Logic.domainAllowed(tab.url, state.allowedDomains)) return '';
    var somShown = false;
    try {
      var somRes = await withTimeout(sendToTab(tab.id, { type: 'show-som', maxMarks: 40 }), 1200, 'show-som').catch(function () { return null; });
      if (somRes && somRes.ok && somRes.count > 0) {
        somShown = true;
        await new Promise(function (r) { setTimeout(r, 60); });
      }
      var res = await withTimeout(api.runtime.sendMessage({
        type: 'capture-visible-tab',
        tabId: tab.id,
        windowId: typeof tab.windowId === 'number' ? tab.windowId : null
      }), 5000, 'capture-visible-tab');
      if (res && res.ok && Logic.sanitizeCaptureDataUrl(res.dataUrl)) {
        /* Re-check after capture: the tab may have navigated to a
         * customer/disallowed page while capture was in flight —
         * that image must never reach the model. */
        var afterTab = api.tabs && api.tabs.get
          ? await tabOp(api.tabs.get(tab.id), 'tabs.get')
              .catch(function () { return null; })
          : tab;
        if (!afterTab || afterTab.id !== tab.id ||
            afterTab.active !== true || afterTab.url !== tab.url ||
            (state.customerDataTabId != null &&
             afterTab.id === state.customerDataTabId) ||
            !Logic.domainAllowed(afterTab.url, state.allowedDomains)) {
          return '';
        }
        return Logic.sanitizeCaptureDataUrl(res.dataUrl);
      }
    } catch (e) {} finally {
      if (somShown) {
        try { sendToTab(tab.id, { type: 'hide-som' }).catch(function () {}); } catch (e2) {}
      }
    }
    return '';
  }

  function budgetExtendCard(ext) {
    return new Promise(function (resolve) {
      var card = $('card');
      card.textContent = '';
      card.hidden = false;
      var p = document.createElement('p');
      var parts = [];
      if (ext.addSteps > 0) parts.push('+' + ext.addSteps + ' ধাপ');
      if (ext.addMs > 0) parts.push('+' + Math.max(1, Math.round(ext.addMs / 60000)) + ' মিনিট');
      p.textContent = 'কাজ এখনো চলছে ও অগ্রগতি হচ্ছে। আরও ' + parts.join(' এবং ') + ' চালিয়ে যাব?';
      var row = document.createElement('div');
      row.className = 'row';
      var yes = document.createElement('button');
      yes.type = 'button';
      yes.textContent = 'হ্যাঁ, চালিয়ে যান';
      var no = document.createElement('button');
      no.type = 'button';
      no.textContent = 'এখানেই থামান';
      var done = function (ok) {
        card.hidden = true;
        card.textContent = '';
        state.cardResolve = null;
        resolve(ok);
      };
      yes.addEventListener('click', function () { done(true); });
      no.addEventListener('click', function () { done(false); });
      state.cardResolve = function () { done(false); };
      row.appendChild(yes);
      row.appendChild(no);
      card.appendChild(p);
      card.appendChild(row);
      yes.focus();
    });
  }

  /* ---------- storage ---------- */

  function storageGet(keys) {
    return Promise.resolve(api.storage.local.get(keys));
  }
  /* A failed save must surface, never vanish into a .catch(()=>{}):
   * the user is told in the log + save note, and callers get false
   * so they do not claim success. Covers promise rejection and
   * callback-style runtime.lastError alike. */
  function storageSet(obj) {
    return new Promise(function (resolve) {
      var settled = false;
      var done = function (ok, err) {
        if (settled) return;
        settled = true;
        if (!ok) {
          var msg = 'সেভ করা যায়নি — ব্রাউজারের স্টোরেজে লেখা ব্যর্থ হয়েছে।' +
            (err ? ' ' + Logic.friendlyErrorBn(err) : '') +
            ' আবার সেভ চাপুন; না হলে ব্রাউজার রিস্টার্ট করে দেখুন।';
          try { log(msg, 'err'); } catch (e) {}
          var note = $('save-note');
          if (note) note.textContent = msg;
        }
        resolve(ok);
      };
      try {
        if (globalThis.browser) {
          /* Firefox promise API: no callback argument. */
          Promise.resolve(api.storage.local.set(obj)).then(
            function () { done(true); }, function (e) { done(false, e); });
        } else {
          /* Chromium callback API: lastError reports failure. */
          var p = api.storage.local.set(obj, function () {
            var err = api.runtime && api.runtime.lastError;
            done(!err, err);
          });
          if (p && typeof p.then === 'function') {
            p.then(function () { done(true); }, function (e) { done(false, e); });
          }
        }
      } catch (e) { done(false, e); }
    });
  }

  function defaultLanes() {
    return Logic.PRESETS.map(function (p) {
      return { id: p.id, name: p.name, baseUrl: p.baseUrl, model: p.model, key: '', enabled: true, cooldownUntil: 0 };
    });
  }

  /* Settings object in the merge shape (Fix.mergeSettingsForSave).
   * Scalars read from the DOM when present so an unsaved edit is
   * "ours" and an untouched field can take the fresh value. */
  function currentSettingsSnapshot() {
    var liveSel = $('liveModel');
    var liveCustom = $('liveModelCustom');
    var autoEl = $('voiceAutoStart');
    var maxEl = $('max-steps');
    return {
      lanes: JSON.parse(JSON.stringify(state.lanes || [])),
      maxSteps: maxEl ? Logic.clampMaxSteps(maxEl.value)
        : state.maxSteps,
      siteModes: JSON.parse(JSON.stringify(state.siteModes || {})),
      cooldowns: JSON.parse(JSON.stringify(state.cooldowns || {})),
      liveModel: liveSel ? liveSel.value
        : Logic.LIVE_MODEL_PRESETS[0].id,
      liveModelCustom: liveCustom ? liveCustom.value : '',
      voiceAutoStart: autoEl ? !!autoEl.checked : true,
      version: state.settingsVersion
    };
  }
  function rememberBaseSettings(snapshot) {
    state.baseSettings = JSON.parse(JSON.stringify(snapshot));
    state.settingsVersion = Number(snapshot.version) || 0;
  }
  function storedSettingsSnapshot(data) {
    data = data || {};
    var lanes = Array.isArray(data.lanes) && data.lanes.length
      ? Logic.dedupeLaneIds(data.lanes.map(Logic.migrateLegacyLane))
      : [];
    return {
      lanes: lanes,
      maxSteps: Logic.clampMaxSteps(data.maxSteps),
      siteModes: data.siteModes &&
        typeof data.siteModes === 'object' ? data.siteModes : {},
      cooldowns: data.cooldowns &&
        typeof data.cooldowns === 'object' ? data.cooldowns : {},
      liveModel: typeof data.liveModel === 'string' &&
        (data.liveModel === 'custom' ||
          Logic.LIVE_MODEL_PRESETS.some(function (p) {
            return p.id === data.liveModel;
          }))
        ? data.liveModel : Logic.LIVE_MODEL_PRESETS[0].id,
      liveModelCustom: typeof data.liveModelCustom === 'string'
        ? data.liveModelCustom : '',
      voiceAutoStart: Fix.voiceAutoStartDefault(data.voiceAutoStart),
      version: Number(data.baSettingsVersion) || 0
    };
  }
  var SETTINGS_STORAGE_KEYS = ['lanes', 'maxSteps', 'siteModes',
    'cooldowns', 'liveModel', 'liveModelCustom', 'voiceAutoStart',
    'baSettingsVersion', 'baKeyTombstones'];
  /* Re-read + three-way merge before any lanes/settings write.
   * Returns the merged settings, or null when the re-read fails
   * (fail closed: a blind write from a stale panel is exactly
   * how deleted keys came back). */
  async function mergeWithFreshSettings() {
    var data;
    try {
      data = await storageGet(SETTINGS_STORAGE_KEYS);
    } catch (e) {
      return null;
    }
    if (!data || typeof data !== 'object') return null;
    var fresh = storedSettingsSnapshot(data);
    /* No stored lanes yet (first run): our defaults are the
     * base, so a first save is not treated as a deletion. */
    var base = state.baseSettings || fresh;
    if (!fresh.lanes.length && base.lanes && base.lanes.length &&
        !(Number(data.baSettingsVersion) > 0)) {
      fresh.lanes = JSON.parse(JSON.stringify(base.lanes));
    }
    var merged = Fix.mergeSettingsForSave({
      base: base,
      ours: currentSettingsSnapshot(),
      fresh: fresh,
      explicitKeys: state.explicitKeys,
      tombstones: Fix.normalizeTombstones(
        (Array.isArray(data.baKeyTombstones)
          ? data.baKeyTombstones : []).concat(state.keyTombstones)),
      now: Date.now(),
      maxKeysPerLane: Logic.MAX_KEYS_PER_LANE
    });
    merged.freshSnapshot = fresh;
    return merged;
  }
  /* Apply a merged result to panel state after its write lands
   * (or, on write failure, keep it visible with base=fresh so a
   * retry merge is clean and pasted keys stay in their boxes). */
  function applyMergedSettings(merged, persisted, quietWarnings) {
    state.lanes = merged.lanes;
    state.cooldowns = merged.cooldowns;
    state.siteModes = merged.siteModes;
    state.maxSteps = Logic.clampMaxSteps(merged.maxSteps);
    state.keyTombstones = merged.tombstones;
    var maxEl = $('max-steps');
    if (maxEl && !state.dirtyFields.maxSteps) {
      maxEl.value = state.maxSteps;
    }
    var liveSel = $('liveModel');
    if (liveSel && !state.dirtyFields.liveModel) {
      liveSel.value = merged.liveModel;
    }
    var liveCustom = $('liveModelCustom');
    if (liveCustom && !state.dirtyFields.liveModelCustom) {
      liveCustom.value = merged.liveModelCustom || '';
    }
    var autoEl = $('voiceAutoStart');
    if (autoEl && !state.dirtyFields.voiceAutoStart) {
      autoEl.checked = merged.voiceAutoStart !== false;
    }
    if (persisted) {
      rememberBaseSettings({
        lanes: merged.lanes, maxSteps: merged.maxSteps,
        siteModes: merged.siteModes, cooldowns: merged.cooldowns,
        liveModel: merged.liveModel,
        liveModelCustom: merged.liveModelCustom,
        voiceAutoStart: merged.voiceAutoStart,
        version: merged.version
      });
      state.dirtyLaneIds = {};
      state.dirtyFields = {};
      state.remoteDeletedLaneIds = {};
    } else if (merged.freshSnapshot) {
      rememberBaseSettings(merged.freshSnapshot);
    }
    if (!quietWarnings) {
      (merged.warnings || []).forEach(function (w) {
        log(w.message, 'step');
      });
    }
  }
  function clearPendingBulk(laneIds) {
    state.pendingBulk = Fix.bulkPendingAfterPersist(
      state.pendingBulk, laneIds, true);
    (laneIds || []).forEach(function (id) {
      delete state.explicitKeys[id];
      delete state.pendingBulkOrigins[id];
      try {
        var box = document.querySelector(
          '.lane[data-lane-id="' + id + '"] [data-key="bulkKeys"]');
        if (box) box.value = '';
      } catch (e) { /* exotic stored lane id: render clears it */ }
    });
  }
  /* Settle every paste box after a persist lands (save, preset,
   * clear, delete, test-all, Start — all of them persist merged
   * lanes, so all of them must settle): landed keys clear,
   * overflow/conflict keys stay in the box (see
   * Fix.bulkRetainedAfterPersist), explicit sets shrink to the
   * retained keys so landed keys cannot resurrect later. */
  function settlePendingBulk(merged, quiet) {
    var settle = Fix.bulkRetainedAfterPersist(
      state.pendingBulk, merged.lanes);
    state.pendingBulk = settle.pending;
    Object.keys(settle.retainedKeys).forEach(function (id) {
      state.explicitKeys[id] = settle.retainedKeys[id].slice();
      try {
        var box = document.querySelector(
          '.lane[data-lane-id="' + id + '"] [data-key="bulkKeys"]');
        if (box) box.value = settle.pending[id];
      } catch (e) { /* render restores the retained text */ }
      state.dirtyLaneIds[id] = true;
    });
    clearPendingBulk(settle.landedLaneIds);
    var retainedTotal = Object.keys(settle.retainedCounts)
      .reduce(function (sum, id) {
        return sum + settle.retainedCounts[id];
      }, 0);
    if (retainedTotal && !quiet) {
      log('সতর্কতা: ' + retainedTotal + 'টি বসানো চাবি সেভ হয়নি ' +
        '(লেনের ৫০টির সীমা বা ঠিকানার অমিল) — সেগুলো ঘরেই ' +
        'রাখা হয়েছে, হারায়নি।', 'err');
    }
    settle.retainedTotal = retainedTotal;
    return settle;
  }
  function settingsWriteObject(merged) {
    return {
      lanes: merged.lanes, maxSteps: merged.maxSteps,
      siteModes: merged.siteModes, cooldowns: merged.cooldowns,
      liveModel: merged.liveModel,
      liveModelCustom: merged.liveModelCustom,
      voiceAutoStart: merged.voiceAutoStart,
      baSettingsVersion: merged.version,
      baKeyTombstones: merged.tombstones
    };
  }
  /* Canonical fingerprint for own-echo / post-write verify:
   * lane identity fields + keys + scalars + version. Extra
   * stored fields (cooldownUntil etc.) and key order in the
   * stored object must not read as a remote write. */
  function settingsFingerprint(s, ignoreCooldowns) {
    s = s || {};
    return JSON.stringify({
      lanes: (s.lanes || []).map(function (l) {
        return [l.id, l.name, l.baseUrl, l.model,
          Logic.laneKeys(l), l.keyOrigin || '',
          l.enabled !== false];
      }),
      maxSteps: s.maxSteps, siteModes: s.siteModes || {},
      cooldowns: ignoreCooldowns ? {} : (s.cooldowns || {}),
      liveModel: s.liveModel,
      liveModelCustom: s.liveModelCustom || '',
      voiceAutoStart: s.voiceAutoStart !== false,
      version: Number(s.version != null ? s.version
        : s.baSettingsVersion) || 0
    });
  }
  /* Write one merged settings object, capturing remote writes
   * that land during the merge/write (storage has no CAS):
   * the capture is armed by persistSettings BEFORE the merge
   * re-read, own echoes are recognised by full fingerprint,
   * and after each write storage is re-read and verified —
   * a differing stored state (or a captured remote write our
   * write overwrote) is re-merged from the common ancestor
   * instead of being lost. Bounded attempts; exhaustion or a
   * failed re-merge write is a PARTIAL outcome (first write
   * landed), retained as unresolvedRemote for the next
   * persist, never silently claimed as success. */
  async function writeMergedSettings(merged, opts) {
    opts = opts || {};
    var ancestor = merged.freshSnapshot || {
      lanes: merged.lanes, maxSteps: merged.maxSteps,
      siteModes: merged.siteModes, cooldowns: merged.cooldowns,
      liveModel: merged.liveModel,
      liveModelCustom: merged.liveModelCustom,
      voiceAutoStart: merged.voiceAutoStart,
      version: merged.version
    };
    var current = merged;
    var wrote = false;
    for (var attempt = 0; attempt < 5; attempt++) {
      var settingsToSave = settingsWriteObject(current);
      if (opts.includeRouteCache) {
        try {
          var freshCacheData = await storageGet(['routeCache']);
          var freshCache = freshCacheData &&
            freshCacheData.routeCache &&
            typeof freshCacheData.routeCache === 'object'
            ? freshCacheData.routeCache : {};
          state.routeCache = Fix.verifiedRouteCache(Logic.pruneRouteCache(
            Fix.mergeRouteCacheForSave(freshCache, state.routeCache)));
          settingsToSave.routeCache = state.routeCache;
        } catch (e) { /* no re-read, no routeCache write */ }
      }
      if (opts.canWrite && !opts.canWrite()) {
        return { ok: false, partial: wrote, leaseLost: true,
          merged: current,
          droppedExplicitLaneIds: current.droppedExplicitLaneIds || [] };
      }
      state.expectedOwnVersion = current.version;
      state.expectedOwnLanesJson = JSON.stringify(current.lanes);
      state.expectedOwnSettings = settingsToSave;
      state.expectedOwnSettingsJson = settingsFingerprint(current);
      var saved = opts.write
        ? await opts.write(settingsToSave)
        : await storageSet(settingsToSave);
      if (!saved) {
        if (wrote && state.remoteDuringWrite) {
          state.unresolvedRemote = { ancestor: ancestor,
            ours: current, remoteData: state.remoteDuringWrite };
          state.remoteDuringWrite = null;
        }
        return { ok: false, partial: wrote, merged: current,
          reason: 'write-failed',
          droppedExplicitLaneIds: current.droppedExplicitLaneIds || [] };
      }
      wrote = true;
      /* Let a queued onChanged for a remote write that landed
       * just before ours deliver before we verify. */
      await new Promise(function (r) { setTimeout(r, 0); });
      var captured = state.remoteDuringWrite;
      state.remoteDuringWrite = null;
      var storedData = null;
      try {
        storedData = await storageGet(
          SETTINGS_STORAGE_KEYS.concat(['routeCache']));
      } catch (e) { storedData = null; }
      if (!storedData || typeof storedData !== 'object') {
        if (captured) {
          state.unresolvedRemote = { ancestor: ancestor,
            ours: current, remoteData: captured };
        }
        return { ok: false, partial: true, merged: current,
          reason: 'verify-failed',
          droppedExplicitLaneIds: current.droppedExplicitLaneIds || [] };
      }
      var stored = storedSettingsSnapshot(storedData);
      var storedDiffers =
        settingsFingerprint(stored) !==
          settingsFingerprint(current);
      if (!captured && !storedDiffers) {
        if (opts.canWrite && !opts.canWrite()) {
          return { ok: false, partial: true, leaseLost: true,
            merged: current, reason: 'lease-lost-after-write',
            droppedExplicitLaneIds:
              current.droppedExplicitLaneIds || [] };
        }
        return { ok: true, partial: false, merged: current,
          droppedExplicitLaneIds:
            current.droppedExplicitLaneIds || [] };
      }
      /* Remote state to re-merge: captured fields our write
       * overwrote, overlaid with any stored fields that differ
       * from ours (a remote write that landed after ours is
       * the stored truth for those fields). */
      var freshData = Object.assign({}, settingsToSave,
        captured || {});
      if (storedDiffers) {
        SETTINGS_STORAGE_KEYS.forEach(function (k) {
          if (JSON.stringify(storedData[k]) !==
              JSON.stringify(settingsToSave[k])) {
            freshData[k] = storedData[k];
          }
        });
      }
      if (opts.includeRouteCache && storedData.routeCache &&
          typeof storedData.routeCache === 'object') {
        state.routeCache = Fix.verifiedRouteCache(
          Logic.pruneRouteCache(Fix.mergeRouteCacheForSave(
            storedData.routeCache, state.routeCache)));
      }
      var fresh = storedSettingsSnapshot(freshData);
      var remerged = Fix.mergeSettingsForSave({
        base: ancestor,
        ours: {
          lanes: current.lanes, maxSteps: current.maxSteps,
          siteModes: current.siteModes,
          cooldowns: current.cooldowns,
          liveModel: current.liveModel,
          liveModelCustom: current.liveModelCustom,
          voiceAutoStart: current.voiceAutoStart,
          version: current.version
        },
        fresh: fresh,
        explicitKeys: state.explicitKeys,
        tombstones: Fix.normalizeTombstones(
          (current.tombstones || []).concat(
            Array.isArray(freshData.baKeyTombstones)
              ? freshData.baKeyTombstones : [])),
        now: Date.now(),
        maxKeysPerLane: Logic.MAX_KEYS_PER_LANE
      });
      remerged.freshSnapshot = fresh;
      current = remerged;
      if (attempt === 4) {
        state.unresolvedRemote = { ancestor: ancestor,
          ours: current, remoteData: freshData };
        return { ok: false, partial: true, merged: current,
          reason: 'remerge-exhausted',
          droppedExplicitLaneIds:
            current.droppedExplicitLaneIds || [] };
      }
    }
    return { ok: false, partial: wrote, merged: current,
      droppedExplicitLaneIds: current.droppedExplicitLaneIds || [] };
  }
  /* Complete a partial persist's re-merge before any new
   * settings operation: the captured remote write is merged
   * from its original ancestor against the current panel
   * state (edits made since are captured from the DOM first),
   * so neither side's keys are deleted or resurrected. */
  async function resolveUnresolvedRemote() {
    var pending = state.unresolvedRemote;
    if (!pending) return { ok: true, partial: false };
    readLanesFromDom();
    var fresh = storedSettingsSnapshot(Object.assign({},
      settingsWriteObject(pending.ours), pending.remoteData));
    var merged = Fix.mergeSettingsForSave({
      base: pending.ancestor,
      ours: currentSettingsSnapshot(),
      fresh: fresh,
      explicitKeys: state.explicitKeys,
      tombstones: Fix.normalizeTombstones(
        (pending.ours.tombstones || []).concat(
          Array.isArray(pending.remoteData.baKeyTombstones)
            ? pending.remoteData.baKeyTombstones : [],
          state.keyTombstones)),
      now: Date.now(),
      maxKeysPerLane: Logic.MAX_KEYS_PER_LANE
    });
    merged.freshSnapshot = fresh;
    state.unresolvedRemote = null;
    var result = await writeMergedSettings(merged, {});
    if (result.ok) {
      applyMergedSettings(result.merged, true);
      settlePendingBulk(result.merged);
      renderLanes();
      log('আগের আংশিক সেভের বাকি অংশ অন্য প্যানেলের সেটিংসের ' +
        'সাথে মিলিয়ে সেভ করা হয়েছে।', 'step');
    } else if (!state.unresolvedRemote) {
      state.unresolvedRemote = pending;
    }
    return result;
  }
  /* Serialized settings persist queue: EVERY settings writer
   * (save / preset / clear / delete / test-all / Start's save)
   * runs its mutate + re-read merge + write inside one queue
   * turn, so two clicks in this panel can never interleave
   * merges from the same stale base and overwrite each other.
   * The remote-write capture is armed before the operation's
   * re-read, not after it. */
  var persistQueue = Promise.resolve();
  function persistSettings(kind, operation) {
    var run = persistQueue.then(async function () {
      state.settingsWriteInProgress = true;
      state.expectedOwnSettings = null;
      state.expectedOwnSettingsJson = '';
      state.remoteDuringWrite = null;
      try {
        if (state.unresolvedRemote) {
          var resolved = await resolveUnresolvedRemote();
          if (!resolved.ok) {
            state.lastPersistOutcome = resolved;
            return resolved;
          }
        }
        var outcome = await operation();
        if (outcome && typeof outcome === 'object') {
          outcome.kind = kind;
          state.lastPersistOutcome = outcome;
        }
        return outcome;
      } finally {
        state.settingsWriteInProgress = false;
        state.expectedOwnSettings = null;
        state.expectedOwnSettingsJson = '';
      }
    });
    persistQueue = run.then(function () {}, function () {});
    return run;
  }
  /* Cooldown-only writes merge with fresh stored cooldowns
   * (later expiry wins) instead of overwriting another
   * panel's cooldowns from this panel's stale copy. */
  var cooldownWriteChain = Promise.resolve();
  function persistCooldownsMerged() {
    var ours = JSON.parse(JSON.stringify(state.cooldowns || {}));
    cooldownWriteChain = cooldownWriteChain.then(async function () {
      var merged = Object.assign({}, ours);
      try {
        var data = await storageGet(['cooldowns']);
        var fresh = data && data.cooldowns &&
          typeof data.cooldowns === 'object' ? data.cooldowns : {};
        Object.keys(fresh).forEach(function (k) {
          merged[k] = Math.max(merged[k] || 0,
            Number(fresh[k]) || 0);
        });
      } catch (e) { /* write ours; cooldowns are advisory */ }
      var nowMs = Date.now();
      Object.keys(merged).forEach(function (k) {
        if (merged[k] <= nowMs) delete merged[k];
      });
      state.cooldowns = Object.assign({}, merged, state.cooldowns);
      await storageSet({ cooldowns: merged });
    }).catch(function () {});
    return cooldownWriteChain;
  }
  /* Route-cache writes re-read + merge so a stale panel does
   * not drop entries another panel verified meanwhile; a
   * correction's deletion of one key still applies. */
  function persistRouteCacheMerged(deleteKey) {
    var ours = JSON.parse(JSON.stringify(state.routeCache || {}));
    return storageGet(['routeCache']).then(function (data) {
      var fresh = data && data.routeCache &&
        typeof data.routeCache === 'object' ? data.routeCache : {};
      var merged = Fix.verifiedRouteCache(Logic.pruneRouteCache(
        Fix.mergeRouteCacheForSave(fresh, ours)));
      if (deleteKey) delete merged[deleteKey];
      state.routeCache = merged;
      return storageSet({ routeCache: merged });
    }).catch(function () { return false; });
  }
  function warnMidRunSettingsChange(whatBn) {
    if (state.runActive) {
      log('কাজ চলছে — ' + whatBn + ' পরের কাজ থেকে কার্যকর হবে; ' +
        'চলমান কাজ শুরুর সেটিংস/চাবি দিয়েই চলবে। এখনই বন্ধ করতে ' +
        'চাইলে "থামুন" চাপুন।', 'err');
      return true;
    }
    return false;
  }
  /* Settings edits during Start setup (permission/lease/save
   * waits) race the save+snapshot the run is about to take. */
  function settingsEditBlockedDuringSetup() {
    if (state.running && !state.runActive) {
      log('কাজ শুরুর প্রস্তুতি চলছে — একটু পরে সেটিংস বদলান, ' +
        'নাহলে কোন চাবি দিয়ে কাজ শুরু হলো তা অনিশ্চিত হয়ে যাবে।', 'err');
      return true;
    }
    return false;
  }

  /* Another panel wrote settings: refresh lanes/settings here
   * so this panel stops being stale, without wiping fields the
   * user is editing (dirty guard) or pasted-but-unpersisted
   * keys. Own writes echo back through onChanged too and are
   * recognised by version + lanes content. */
  function handleRemoteSettingsChange(changes, area) {
    if (area && area !== 'local') return;
    var relevant = SETTINGS_STORAGE_KEYS.concat(['routeCache']);
    var hit = relevant.some(function (k) {
      return changes && Object.prototype.hasOwnProperty.call(changes, k);
    });
    if (!hit) return;
    if (!state.settingsLoaded) {
      state.pendingRemoteDuringLoad = true;
      return;
    }
    /* A remote write landing any time while a persist is armed
     * (before its re-read, during the merge, or during the
     * write): capture every settings field it touched —
     * including partial writes (siteModes / voiceAutoStart /
     * liveModel / cooldowns) that carry no version bump — so
     * the persist can re-merge instead of overwriting it
     * (storage has no compare-and-swap). Own echoes are
     * recognised by matching every changed field against the
     * exact object we wrote, not just version + lanes. */
    if (state.settingsWriteInProgress) {
      var captured = {};
      SETTINGS_STORAGE_KEYS.concat(['routeCache'])
        .forEach(function (k) {
          if (changes[k]) captured[k] = changes[k].newValue;
        });
      var expected = state.expectedOwnSettings;
      var ownEcho = !!expected && Object.keys(captured)
        .every(function (k) {
          return JSON.stringify(captured[k]) ===
            JSON.stringify(expected[k]);
        });
      if (!ownEcho && Object.keys(captured).length) {
        state.remoteDuringWrite = Object.assign({},
          state.remoteDuringWrite || {}, captured);
      }
    }
    if (state.remoteRefreshQueued) return;
    state.remoteRefreshQueued = true;
    /* The refresh itself joins the persist queue: a save
     * clicked while it merges state must not interleave with
     * it, and it must not interleave with a queued persist. */
    var refreshRun = persistQueue.then(async function () {
      state.remoteRefreshQueued = false;
      var data;
      try {
        data = await storageGet(
          SETTINGS_STORAGE_KEYS.concat(['routeCache']));
      } catch (e) { return; }
      if (!data || typeof data !== 'object') return;
      var fresh = storedSettingsSnapshot(data);
      var freshTombstones =
        Fix.normalizeTombstones(data.baKeyTombstones);
      if (data.routeCache && typeof data.routeCache === 'object') {
        state.routeCache = Fix.verifiedRouteCache(
          Logic.pruneRouteCache(data.routeCache));
      }
      var base = state.baseSettings || {};
      /* Own echo only when the WHOLE stored settings match our
       * synced base: same version + lanes but a different
       * scalar/siteMode is another panel's partial write and
       * must refresh, not be swallowed as our echo. */
      var ownEchoNow = settingsFingerprint(fresh, true) ===
        settingsFingerprint(Object.assign({}, base, {
          version: state.settingsVersion }), true);
      if (ownEchoNow) {
        state.keyTombstones = freshTombstones;
        return;
      }
      /* Capture in-progress edits before merging. */
      readLanesFromDom();
      var dirtyLanes = Object.assign({}, state.dirtyLaneIds);
      Object.keys(state.pendingBulk).forEach(function (id) {
        dirtyLanes[id] = true;
      });
      var dirtyFields = Object.assign({}, state.dirtyFields);
      var active = document.activeElement;
      var focusedInLanes = !!(active && active.closest &&
        active.closest('#lanes'));
      if (active && active.id === 'max-steps') {
        dirtyFields.maxSteps = true;
      }
      if (active && active.id === 'liveModelCustom') {
        dirtyFields.liveModelCustom = true;
      }
      var mergedRemote = Fix.mergeRemoteSettings({
        ours: currentSettingsSnapshot(),
        fresh: fresh,
        dirtyLaneIds: dirtyLanes,
        dirtyFields: dirtyFields,
        locallyDeletedLaneIds: state.locallyDeletedLaneIds
      });
      state.lanes = mergedRemote.lanes;
      state.siteModes = mergedRemote.siteModes;
      state.maxSteps = Logic.clampMaxSteps(mergedRemote.maxSteps);
      /* Cooldowns: later expiry wins, expired dropped. */
      var nowMs = Date.now();
      var mergedCooldowns = {};
      [state.cooldowns, fresh.cooldowns].forEach(function (cd) {
        Object.keys(cd || {}).forEach(function (k) {
          mergedCooldowns[k] = Math.max(
            mergedCooldowns[k] || 0, Number(cd[k]) || 0);
        });
      });
      Object.keys(mergedCooldowns).forEach(function (k) {
        if (mergedCooldowns[k] <= nowMs) delete mergedCooldowns[k];
      });
      state.cooldowns = mergedCooldowns;
      state.keyTombstones = freshTombstones;
      mergedRemote.remoteDeletedLaneIds.forEach(function (id) {
        state.remoteDeletedLaneIds[id] = true;
      });
      /* Dirty lanes/siteModes keep their OLD base (see
       * Fix.baseAfterRemoteMerge): jumping base to fresh while
       * ours is stale would make the next save delete keys /
       * modes another panel just added. */
      rememberBaseSettings(Fix.baseAfterRemoteMerge({
        base: base, fresh: fresh,
        dirtyLaneIds: dirtyLanes, dirtyFields: dirtyFields
      }));
      if (!dirtyFields.maxSteps) {
        var maxEl = $('max-steps');
        if (maxEl) maxEl.value = state.maxSteps;
      }
      if (!dirtyFields.liveModel) {
        var liveSel = $('liveModel');
        if (liveSel) liveSel.value = mergedRemote.liveModel;
      }
      if (!dirtyFields.liveModelCustom) {
        var liveCustom = $('liveModelCustom');
        if (liveCustom) {
          liveCustom.value = mergedRemote.liveModelCustom || '';
        }
      }
      if (!dirtyFields.voiceAutoStart) {
        var autoEl = $('voiceAutoStart');
        if (autoEl) {
          autoEl.checked = mergedRemote.voiceAutoStart !== false;
        }
      }
      var preserved = mergedRemote.preservedDirtyLaneIds.length;
      log('অন্য প্যানেলে সেটিংস বদলেছে — এই প্যানেলে হালনাগাদ করা হলো' +
        (preserved
          ? '; আপনার লেখা চলমান ঘরগুলো রাখা হয়েছে, সেভে মিলিয়ে নেওয়া হবে।'
          : '।'), 'step');
      if (focusedInLanes || state.testAllRunning) {
        /* Do not rebuild the lane DOM under the user's cursor
         * or detach the key-test status element mid-test;
         * state is already merged and the save merge reconciles. */
        state.remoteRenderPending = true;
      } else {
        renderLanes();
      }
      refreshSiteMode().catch(function () {});
    });
    persistQueue = refreshRun.then(function () {}, function () {});
  }
  if (api.storage && api.storage.onChanged &&
      api.storage.onChanged.addListener) {
    api.storage.onChanged.addListener(handleRemoteSettingsChange);
  }

  async function loadSettings() {
    var data = await storageGet(['lanes', 'maxSteps', 'siteModes', 'cooldowns', 'routeCache', 'liveModel', 'liveModelCustom', 'voiceAutoStart', 'baSettingsVersion', 'baKeyTombstones']);
    state.lanes = Array.isArray(data.lanes) && data.lanes.length ? data.lanes : defaultLanes();
    /* Legacy lanes: bind only a known preset at its preset origin;
     * never silently rebind an old key to a changed baseUrl. */
    state.lanes = Logic.dedupeLaneIds(state.lanes.map(Logic.migrateLegacyLane));
    var rawRouteCache =
      data.routeCache && typeof data.routeCache === 'object' ? data.routeCache : {};
    /* Prune expired/over-cap entries and drop anything not verified
     * (entries cached before verified-done existed may be poisoned
     * by an unverified model "done"). */
    state.routeCache = Fix.verifiedRouteCache(Logic.pruneRouteCache(rawRouteCache));
    if (Fix.routeCacheChanged(rawRouteCache, state.routeCache)) {
      /* Cleanup write, clobber-guarded: write ONLY if pruning
       * changed something, and write the cache re-read at write
       * time (merged through the same prune/verify filter), never
       * this panel's load-time snapshot — an entry another panel
       * verified after this panel loaded must survive. If the
       * re-read fails, skip the write entirely (cleanup is
       * deferred to the next load; the in-memory cache above is
       * already pruned). */
      try {
        var freshData = await storageGet(['routeCache']);
        var freshRaw = freshData && freshData.routeCache &&
          typeof freshData.routeCache === 'object' ? freshData.routeCache : {};
        var freshClean = Fix.verifiedRouteCache(Logic.pruneRouteCache(freshRaw));
        state.routeCache = freshClean;
        if (Fix.routeCacheChanged(freshRaw, freshClean)) {
          storageSet({ routeCache: freshClean }).catch(function () {});
        }
      } catch (e) { /* no re-read, no write: never clobber blind */ }
    }
    state.cooldowns = data.cooldowns && typeof data.cooldowns === 'object' ? data.cooldowns : {};
    state.maxSteps = Logic.clampMaxSteps(data.maxSteps);
    state.siteModes = data.siteModes && typeof data.siteModes === 'object' ? data.siteModes : {};
    $('max-steps').value = state.maxSteps;
    /* Gemini Live model choice (preset id or 'custom' + typed id),
     * stored in storage.local; unknown saved values fall back to
     * the first preset instead of breaking the select. */
    var liveSel = $('liveModel');
    if (liveSel) {
      var savedLive = typeof data.liveModel === 'string' ? data.liveModel : '';
      var liveKnown = savedLive === 'custom' ||
        Logic.LIVE_MODEL_PRESETS.some(function (p) { return p.id === savedLive; });
      liveSel.value = liveKnown ? savedLive : Logic.LIVE_MODEL_PRESETS[0].id;
    }
    /* "বললেই শুরু" defaults ON unless explicitly stored off. */
    var autoStartEl = $('voiceAutoStart');
    if (autoStartEl) {
      autoStartEl.checked = Fix.voiceAutoStartDefault(data.voiceAutoStart);
    }
    var liveCustom = $('liveModelCustom');
    if (liveCustom && typeof data.liveModelCustom === 'string') {
      liveCustom.value = data.liveModelCustom;
    }
    try {
      var extra = await storageGet(['longRunMode', 'visionFallback', 'showBadges', 'fastResearch']);
      state.longRunMode = !!(extra && extra.longRunMode);
      state.visionFallback = !!(extra && extra.visionFallback);
      state.showBadges = !!(extra && extra.showBadges);
      state.fastResearch = extra && typeof extra.fastResearch === 'boolean'
        ? extra.fastResearch : true;
      var longEl = $('longRunMode');
      if (longEl) longEl.checked = state.longRunMode;
      var visEl = $('visionFallback');
      if (visEl) visEl.checked = state.visionFallback;
      var badgesEl = $('showBadges');
      if (badgesEl) badgesEl.checked = state.showBadges;
      var fastEl = $('fastResearch');
      if (fastEl) fastEl.checked = state.fastResearch;
    } catch (e) {}
    try {
      var a11yData = await storageGet(['compactA11y', 'useStrictSchema', 'useValidator', 'optInCdp', 'useWebMcp']);
      state.compactA11y = a11yData && typeof a11yData.compactA11y === 'boolean'
        ? a11yData.compactA11y : true;
      var a11yEl = $('compactA11y');
      if (a11yEl) a11yEl.checked = state.compactA11y;
      state.useStrictSchema = a11yData && typeof a11yData.useStrictSchema === 'boolean'
        ? a11yData.useStrictSchema : true;
      var strictEl = $('useStrictSchema');
      if (strictEl) strictEl.checked = state.useStrictSchema;
      state.useValidator = a11yData && typeof a11yData.useValidator === 'boolean'
        ? a11yData.useValidator : true;
      var valEl = $('useValidator');
      if (valEl) valEl.checked = state.useValidator;
      state.optInCdp = !!(a11yData && a11yData.optInCdp);
      var cdpEl = $('optInCdp');
      if (cdpEl) cdpEl.checked = state.optInCdp;
      state.useWebMcp = !!(a11yData && a11yData.useWebMcp);
      var mcpEl = $('useWebMcp');
      if (mcpEl) mcpEl.checked = state.useWebMcp;
    } catch (e) {}
    try {
      /* One-time migration: a stored 'standard' from before the
       * tab_close_only default cannot be told apart from the old
       * default, so it becomes tab_close_only once and the flag
       * is written; re-selecting 'standard' in Settings after
       * that sticks (see Logic.migrateConfirmPolicy). */
      var cpData = await storageGet(
        ['confirmPolicy', 'confirmPolicyMigration']);
      var cpMigration = Logic.migrateConfirmPolicy(cpData || {});
      state.confirmPolicy = cpMigration.policy;
      if (cpMigration.changed) {
        storageSet({
          confirmPolicy: state.confirmPolicy,
          confirmPolicyMigration: cpMigration.migrationVersion
        }).catch(function () {});
      }
      var cpEl = $('confirmPolicy');
      if (cpEl) cpEl.value = state.confirmPolicy;
    } catch (e) {
      /* Storage unreadable: fail SAFE for this session. The
       * stored policy might be 'standard' (ask on everything),
       * so never fall back to the permissive tab_close_only
       * default — use 'standard' until settings can be read,
       * and show that in the Settings select. Not persisted:
       * the stored choice is untouched. */
      state.confirmPolicy = 'standard';
      var cpElFallback = $('confirmPolicy');
      if (cpElFallback) cpElFallback.value = state.confirmPolicy;
      try { log('⛔ অনুমতি নীতি পড়া যায়নি — নিরাপত্তার জন্য এই সেশনে "সব ঝুঁকিপূর্ণ কাজে অনুমতি" (standard) চলবে। সেটিংস আবার খুলে দেখুন।', 'err'); } catch (e2) {}
    }
    try {
      var gdData = await storageGet(['allowedDomains', 'baRecipes']);
      var storedAllowed = gdData && gdData.allowedDomains;
      if (Array.isArray(storedAllowed)) {
        state.allowedDomains = storedAllowed;
      } else if (typeof storedAllowed === 'string') {
        state.allowedDomains = storedAllowed.split(/[\s,]+/).filter(Boolean);
      } else if (storedAllowed === undefined) {
        state.allowedDomains = []; /* never set: unrestricted */
      } else {
        /* Corrupt value: fail closed, never silently unrestricted. */
        state.allowedDomains = ['__allowed_domains_unreadable__'];
      }
      state.recipes = Logic.pruneRecipes(gdData && gdData.baRecipes);
      var adEl = $('allowedDomains');
      if (adEl) adEl.value = (state.allowedDomains || []).join(', ');
    } catch (e) {
      /* Storage read failed: keep the fail-closed sentinel so a
       * hiccup cannot drop the operator's domain restriction. */
      state.allowedDomains = ['__allowed_domains_unreadable__'];
      var adEl2 = $('allowedDomains');
      if (adEl2) adEl2.value = state.allowedDomains.join(', ');
      try { log('⛔ allowed_domains তালিকা পড়া যায়নি — নিরাপত্তার জন্য সব domain আটকানো আছে। তালিকা আবার লিখে সেভ করুন।', 'err'); } catch (e2) {}
    }
    state.settingsVersion = Number(data.baSettingsVersion) || 0;
    state.keyTombstones =
      Fix.normalizeTombstones(data.baKeyTombstones);
    renderLanes();
    rememberBaseSettings(currentSettingsSnapshot());
    state.settingsLoaded = true;
    ['start', 'save', 'add-lane'].forEach(function (id) {
      var btn = $(id);
      if (btn) btn.disabled = false;
    });
    var note = $('save-note');
    if (note && /পড়া হচ্ছে/.test(note.textContent)) note.textContent = '';
    if (state.pendingRemoteDuringLoad) {
      state.pendingRemoteDuringLoad = false;
      handleRemoteSettingsChange({ lanes: {} }, 'local');
    }
    restoreRunState().catch(function () {});
  }

  /* Restore the persisted run state (see persistRunState in run()):
   * tell the user if another panel is mid-run, or that a previous
   * run was interrupted by the panel closing. Never auto-resume. */
  async function restoreRunState() {
    var data = await storageGet(['baRunState']);
    var saved = data && data.baRunState;
    if (!saved) return;
    var leaseActive = false;
    var leaseUnknown = false;
    try {
      var res = await withTimeout(api.runtime.sendMessage(
        { type: 'run-lease-status', owner: state.panelOwner }), 5000, 'run-lease-status');
      if (!res || res.ok === false ||
          typeof res.active !== 'boolean') {
        leaseUnknown = true;
      } else {
        leaseActive = !!(res.active && res.mine !== true);
      }
    } catch (e) {
      /* Fail closed: background unreachable/timeout is unknown,
       * never "no live lease" — marking another panel's live
       * run interrupted would clobber its state. */
      leaseUnknown = true;
    }
    var classified = Fix.classifyRestoredRun(saved, Date.now(),
      { owner: state.panelOwner, leaseActive: leaseActive,
        leaseUnknown: leaseUnknown });
    /* Panel-closed mini feedback: the overlay left on the work
     * page is dead once its panel closes. Say so in the status
     * line (not only the log) and hide the dead mini — unless
     * another panel may own a live run/mini. */
    var feedback = Fix.restoredPanelFeedback(
      leaseActive && classified.kind === 'finished'
        ? 'active-other' : classified.kind);
    if (feedback.status) setStatus(feedback.status);
    if (feedback.miniNote &&
        classified.kind !== 'finished') {
      log(feedback.miniNote, 'step');
    }
    if (feedback.hideMini && !leaseActive && !leaseUnknown &&
        saved.pinnedTabId != null && api.tabs &&
        api.tabs.sendMessage) {
      try {
        var hideP = api.tabs.sendMessage(saved.pinnedTabId,
          { type: 'mini-hide' });
        if (hideP && hideP.catch) {
          hideP.catch(function () {
            if (classified.kind === 'interrupted') {
              log('মৃত মিনি বোতামটা সরানো যায়নি — পেজটা ' +
                'রিলোড করলে সেটা চলে যাবে।', 'err');
            }
          });
        }
      } catch (e) { /* dead mini: reload note already logged */ }
    }
    if (classified.kind === 'active-other' ||
        classified.kind === 'unknown-active') {
      log((classified.kind === 'unknown-active'
          ? 'আগের কাজের অবস্থা যাচাই করা যায়নি (ব্যাকগ্রাউন্ড সাড়া ' +
            'দিচ্ছে না) — অন্য প্যানেলে কাজ চলতে পারে, তাই সেটাকে ' +
            'বন্ধ বলে ধরা হলো না। '
          : 'আরেকটি প্যানেলে কাজ চলছে') +
        (saved.goal ? ': "' + Logic.redactSensitiveText(saved.goal) + '"' : '') +
        ' (ধাপ ' + (saved.step || 0) + '/' + (saved.maxSteps || 0) + ')। ' +
        'সেটা শেষ না হলে এখান থেকে নতুন কাজ শুরু হবে না।', 'step');
    } else if (classified.kind === 'interrupted') {
      log('আগের কাজটা মাঝপথে বন্ধ হয়ে গেছে (প্যানেল বন্ধ হয়েছিল)' +
        (saved.goal ? ': "' + Logic.redactSensitiveText(saved.goal) + '"' : '') +
        ' (ধাপ ' + (saved.step || 0) + '/' + (saved.maxSteps || 0) + ')। ' +
        'নিজে আবার শুরু করুন — এজেন্ট নিজে থেকে আবার শুরু করবে না।', 'err');
      if (saved.goal && !$('goal').value.trim()) $('goal').value = saved.goal;
      /* Mark interrupted only if the stored state is still the
       * exact one we classified: a run another panel started in
       * the meantime must not be overwritten. */
      try {
        var freshData = await storageGet(['baRunState']);
        var freshSaved = freshData && freshData.baRunState;
        if (freshSaved && freshSaved.owner === saved.owner &&
            freshSaved.updatedAt === saved.updatedAt &&
            freshSaved.status === saved.status) {
          var marked = Fix.runStateForStorage(Object.assign({}, saved,
            { status: 'interrupted', updatedAt: Date.now(),
              sensitiveGoal: Logic.hasSensitiveText(saved.goal || '') }));
          storageSet({ baRunState: marked }).catch(function () {});
        }
      } catch (e) { /* no re-read, no mark: never clobber blind */ }
    }
    await loadAndRenderCheckpoint(leaseActive || leaseUnknown);
  }

  async function saveSettings() {
    var gate = Fix.settingsGate(state.settingsLoaded);
    if (!gate.ok) {
      log(gate.message, 'err');
      var gateNote = $('save-note');
      if (gateNote) gateNote.textContent = gate.message;
      return false;
    }
    if (state.testAllRunning) {
      log('চাবি পরীক্ষা চলছে — শেষ হলে সেভ করুন।', 'err');
      return false;
    }
    /* Serialized persist: lease check, DOM read, re-read merge
     * and write all run inside one queue turn (Start's save is
     * this same path), with the remote-write capture armed
     * before the re-read. */
    var outcome = await persistSettings('save', async function () {
      if (state.testAllRunning) {
        log('চাবি পরীক্ষা চলছে — শেষ হলে সেভ করুন।', 'err');
        return { ok: false, partial: false, reason: 'test-running',
          droppedExplicitLaneIds: [] };
      }
      var otherLease = await leaseHeldByOther();
      if (otherLease) {
        var busy = Fix.leaseBusyMessage(otherLease) +
          ' এই প্যানেল থেকে সেভ করা হলো না, যাতে চলমান কাজের চাবি/সেটিংস মুছে না যায়।';
        log(busy, 'err');
        var busyNote = $('save-note');
        if (busyNote) busyNote.textContent = busy;
        return { ok: false, partial: false, reason: 'lease-busy',
          droppedExplicitLaneIds: [] };
      }
      readLanesFromDom();
      state.maxSteps = Logic.clampMaxSteps($('max-steps').value);
      $('max-steps').value = state.maxSteps;
      /* P0 stale-panel guard: re-read storage and three-way merge
       * (base/ours/fresh + key tombstones + version) so this
       * panel cannot overwrite another panel's newer settings or
       * resurrect a deleted key/lane. A failed re-read aborts
       * the save; pasted keys stay in their boxes for a retry. */
      var merged = await mergeWithFreshSettings();
      if (!merged) {
        var rereadMsg = 'সেভ করা হলো না — সেভের আগে স্টোরেজ আবার ' +
          'পড়া যায়নি, আর পুরনো প্যানেলের সেটিংস দিয়ে মোছা চাবি ' +
          'ফেরত আনার ঝুঁকি নেওয়া হবে না। বসানো চাবি ঘরেই আছে, ' +
          'আবার সেভ চাপুন।';
        log(rereadMsg, 'err');
        var rereadNote = $('save-note');
        if (rereadNote) rereadNote.textContent = rereadMsg;
        renderLanes();
        return { ok: false, partial: false, reason: 'reread-failed',
          droppedExplicitLaneIds: [] };
      }
      var bad = merged.lanes.filter(function (l) {
        return l.baseUrl && !Logic.validateBaseUrl(l.baseUrl).ok;
      });
      /* Write + verify + re-merge any remote write captured
       * during the merge/write; routeCache is re-read and
       * merged inside, never clobbered from a stale copy. */
      var result = await writeMergedSettings(merged, {
        includeRouteCache: true,
        write: async function (settingsToSave) {
          state.lanes = settingsToSave.lanes;
          var toWrite = { lanes: state.lanes, cooldowns: settingsToSave.cooldowns, siteModes: settingsToSave.siteModes, maxSteps: settingsToSave.maxSteps, liveModel: settingsToSave.liveModel, liveModelCustom: settingsToSave.liveModelCustom, voiceAutoStart: settingsToSave.voiceAutoStart, baSettingsVersion: settingsToSave.baSettingsVersion, baKeyTombstones: settingsToSave.baKeyTombstones };
          if (settingsToSave.routeCache) toWrite.routeCache = settingsToSave.routeCache;
          return await storageSet(toWrite);
        }
      });
      merged = result.merged;
      var saved = result.ok;
      if (!saved) {
        /* Bulk boxes keep their pasted keys (render restores
         * them from pendingBulk); only a landed persist
         * settles them. A partial persist did land one write,
         * so its landed keys settle and overflow stays. */
        applyMergedSettings(merged, result.partial);
        if (result.partial) {
          result.retainedBulk =
            settlePendingBulk(merged, true).retainedTotal;
          var partialMsg = Fix.startSaveDecision(result).message;
          log(partialMsg, 'err');
          var partialNote = $('save-note');
          if (partialNote) partialNote.textContent = partialMsg;
        }
      }
      if (!saved) { renderLanes(); return result; }
      applyMergedSettings(merged, true);
      merged.droppedExplicitLaneIds.forEach(function (id) {
        state.dirtyLaneIds[id] = true;
      });
      /* Clear paste boxes only now that the keys persisted,
       * and only for lanes whose pasted keys actually landed;
       * 50-cap overflow / conflict keys stay in their box. */
      var settle = settlePendingBulk(merged, true);
      var landedLaneIds = settle.landedLaneIds;
      clearPendingBulk(landedLaneIds);
      result.retainedBulk = settle.retainedTotal;
      var bulkWarnings = state.lastBulkReports
        .filter(function (r) { return r.report.warning; })
        .map(function (r) { return '"' + r.laneName + '" লেন: ' + r.report.warning; });
      var bulkSummaries = state.lastBulkReports
        .filter(function (r) { return r.report.summary; })
        .map(function (r) { return '"' + r.laneName + '" লেন: ' + r.report.summary; });
      bulkWarnings.forEach(function (w) { log(w, 'err'); });
      if (merged.droppedExplicitLaneIds.length) {
        var droppedMsg = Fix.startSaveDecision(result).message;
        log(droppedMsg, 'err');
        $('save-note').textContent = droppedMsg;
        renderLanes();
        result.ok = false;
        result.partial = true;
        return result;
      }
      $('save-note').textContent = (bad.length
        ? 'সতর্কতা: "' + bad[0].name + '" লেনের Base URL ঠিক নয় — https:// লাগবে ' +
          '(শুধু নিজের কম্পিউটারের localhost-এ http চলবে)। এই লেন চলবে না।'
        : 'সেভ হয়েছে। চাবি এই ব্রাউজারে সেভ থাকে, শুধু আপনার বেছে নেওয়া প্রোভাইডারের কাছেই যায়।') +
        (bulkSummaries.length ? ' ' + bulkSummaries.join(' ') : '') +
        (bulkWarnings.length ? ' ' + bulkWarnings.join(' ') : '') +
        (settle.retainedTotal
          ? ' সতর্কতা: ' + settle.retainedTotal + 'টি বসানো চাবি ' +
            'সেভ হয়নি (সীমা/অমিল) — ঘরেই রাখা হয়েছে, হারায়নি।'
          : '') +
        (state.runActive
          ? ' কাজ চলছে — এই সেভ পরের কাজ থেকে কার্যকর হবে, চলমান কাজ শুরুর সেটিংসেই চলবে।'
          : '');
      renderLanes();
      return result;
    });
    var saved = !!(outcome && outcome.ok &&
      !(outcome.droppedExplicitLaneIds || []).length);
    if (!saved) { renderLanes(); return false; }
    return true;
  }

  /* ---------- lanes UI ---------- */

  function renderLanes() {
    var wrap = $('lanes');
    wrap.textContent = '';
    state.lanes.forEach(function (lane, idx) {
      var box = document.createElement('div');
      box.className = 'lane';
      box.dataset.idx = idx;
      box.dataset.laneId = lane.id || '';

      var laneKeyList = Logic.laneKeys(lane);
      var title = document.createElement('strong');
      title.textContent = 'লেন ' + (idx + 1) + ': ' + lane.name +
        (laneKeyList.length
          ? ' (' + laneKeyList.length + 'টি চাবি: ' + Logic.maskKeys(laneKeyList).join(', ') + ')'
          : ' (চাবি নেই)');
      box.appendChild(title);

      function field(labelText, key, type, value, placeholder) {
        var lab = document.createElement('label');
        lab.textContent = labelText;
        var input = document.createElement('input');
        input.type = type;
        input.dataset.key = key;
        input.value = value || '';
        input.placeholder = placeholder || '';
        input.autocomplete = 'off';
        lab.appendChild(input);
        box.appendChild(lab);
        return input;
      }
      field('নাম', 'name', 'text', lane.name);
      field('Base URL (OpenAI-compatible)', 'baseUrl', 'url', lane.baseUrl, 'https://…/v1');
      field('মডেল', 'model', 'text', lane.model);
      /* Bulk keys: paste box is never prefilled with saved keys; only
       * the count + masked last-4 list above is shown. One key per
       * line, or comma/space separated. Save merges + dedupes. */
      var bulkLab = document.createElement('label');
      bulkLab.textContent = 'API চাবি (একসাথে অনেকগুলো — প্রতি লাইনে একটি, বা কমা/স্পেস দিয়ে)';
      var bulk = document.createElement('textarea');
      bulk.dataset.key = 'bulkKeys';
      bulk.rows = 3;
      bulk.autocomplete = 'off';
      bulk.spellcheck = false;
      bulk.setAttribute('aria-label', lane.name + ' লেনের API চাবি বসানোর ঘর');
      bulk.placeholder = 'নিজের চাবিগুলো এখানে বসান — চ্যাটে পাঠাবেন না। সেভ চাপলে যোগ হবে।';
      /* Pasted-but-unpersisted keys survive a re-render; the box
       * clears only after a successful persist. Saved keys are
       * still never prefilled. */
      if (state.pendingBulk[lane.id]) {
        bulk.value = state.pendingBulk[lane.id];
      }
      bulkLab.appendChild(bulk);
      box.appendChild(bulkLab);
      var keyStatus = document.createElement('p');
      keyStatus.className = 'hint';
      keyStatus.dataset.key = 'keyStatus';
      keyStatus.setAttribute('aria-live', 'polite');
      box.appendChild(keyStatus);
      /* Live count as keys are pasted, so truncation over the lane
       * limit is warned about before Save, not silently dropped. */
      bulk.addEventListener('input', function () {
        var current = state.lanes.find(function (l) { return l.id === lane.id; });
        var urlInput = box.querySelector('[data-key="baseUrl"]');
        var curOrigin = Logic.originOf((urlInput ? urlInput.value : '') ||
          (current && current.baseUrl) || lane.baseUrl || '');
        if (bulk.value.trim()) {
          if (!state.pendingBulkOrigins[lane.id]) {
            /* Track an explicit unbound sentinel when pasted without a valid
             * baseUrl so typing a URL later cannot silently bind these keys. */
            state.pendingBulkOrigins[lane.id] = curOrigin || '__UNBOUND__';
          }
        } else {
          delete state.pendingBulkOrigins[lane.id];
        }
        var report = Fix.analyzeBulkKeys(bulk.value,
          Logic.laneKeys(current || lane), Logic.MAX_KEYS_PER_LANE);
        keyStatus.textContent = report.summary
          ? report.summary + (report.warning ? ' ' + report.warning : '')
          : '';
      });

      var row = document.createElement('div');
      row.className = 'row';
      var checkLab = document.createElement('label');
      checkLab.className = 'check';
      var check = document.createElement('input');
      check.type = 'checkbox';
      check.dataset.key = 'enabled';
      check.checked = lane.enabled !== false;
      checkLab.appendChild(check);
      checkLab.appendChild(document.createTextNode('চালু'));
      row.appendChild(checkLab);

      var preset = document.createElement('select');
      preset.setAttribute('aria-label', 'প্রিসেট');
      Logic.PRESETS.forEach(function (p) {
        var opt = document.createElement('option');
        opt.value = p.id; opt.textContent = p.name + ' প্রিসেট';
        preset.appendChild(opt);
      });
      var apply = document.createElement('button');
      apply.type = 'button';
      apply.textContent = 'প্রিসেট বসান';
      apply.addEventListener('click', function () {
        var presetId = preset.value;
        persistSettings('preset', async function () {
          if (state.testAllRunning) { log('চাবি পরীক্ষা চলছে — শেষ হলে প্রিসেট বদলান।', 'err'); return { ok: false, partial: false, droppedExplicitLaneIds: [] }; }
          if (settingsEditBlockedDuringSetup()) return { ok: false, partial: false, droppedExplicitLaneIds: [] };
          var otherLease = await leaseHeldByOther();
          if (otherLease) { log(Fix.leaseBusyMessage(otherLease), 'err'); return { ok: false, partial: false, droppedExplicitLaneIds: [] }; }
          var p = Logic.PRESETS.find(function (x) { return x.id === presetId; });
          if (!p) return { ok: false, partial: false, droppedExplicitLaneIds: [] };
          readLanesFromDom();
          var idx2 = state.lanes.findIndex(function (l) { return l.id === lane.id; });
          if (idx2 === -1) return { ok: false, partial: false, droppedExplicitLaneIds: [] };
          var current = state.lanes[idx2];
          /* Preset change to a different origin clears the keys, so one
           * provider's key is never sent to another provider — and the
           * cleared state is PERSISTED at once, so closing the panel
           * without Save cannot resurrect the old keys from storage.
           * The persist re-reads + merges (tombstones included), so
           * a stale panel cannot wipe another panel's newer keys. */
          var prevLanesPreset = JSON.parse(JSON.stringify(state.lanes));
          var prevCooldownsPreset = JSON.parse(JSON.stringify(state.cooldowns));
          var prevPendingPreset = Object.assign({}, state.pendingBulk);
          var prevPendingOriginsPreset = Object.assign({}, state.pendingBulkOrigins);
          var prevExplicitPreset = JSON.parse(JSON.stringify(state.explicitKeys));
          var next = Logic.applyPresetToLane(current, p);
          state.lanes[idx2] = next;
          var keysCleared = !!(current.keys && current.keys.length &&
            !next.keys.length);
          if (keysCleared) {
            Object.keys(state.cooldowns).forEach(function (k) {
              if (k.indexOf(lane.id + '|') === 0) delete state.cooldowns[k];
            });
            log('প্রিসেট বদলানোয় আগের চাবি মুছে দেওয়া হয়েছে — নতুন প্রোভাইডারের চাবি বসান।', 'step');
          }
          /* The paste box belongs to the old provider: retaining
           * it would resurrect cleared keys on the next save and
           * rebind them to the new provider. Drop it (origin-
           * bound pendingBulk); same-origin preset keeps it. */
          var bulkAfterPreset = Fix.pendingBulkAfterOriginChange({
            pending: state.pendingBulk,
            explicitKeys: state.explicitKeys, laneId: lane.id,
            oldOrigin: state.pendingBulkOrigins[lane.id] ||
              Logic.originOf(current.baseUrl),
            newOrigin: Logic.originOf(p.baseUrl),
            keysCleared: keysCleared
          });
          state.pendingBulk = bulkAfterPreset.pending;
          state.explicitKeys = bulkAfterPreset.explicitKeys;
          if (bulkAfterPreset.droppedPaste) {
            delete state.pendingBulkOrigins[lane.id];
            log('ঘরে বসানো চাবিগুলো আগের প্রোভাইডারের ছিল বলে ' +
              'সরিয়ে দেওয়া হয়েছে — নতুন প্রোভাইডারের চাবি আবার বসান।', 'err');
          }
          warnMidRunSettingsChange('প্রিসেট বদল');
          var mergedPreset = await mergeWithFreshSettings();
          if (!mergedPreset) {
            state.lanes = prevLanesPreset;
            state.cooldowns = prevCooldownsPreset;
            state.pendingBulk = prevPendingPreset;
            state.pendingBulkOrigins = prevPendingOriginsPreset;
            state.explicitKeys = prevExplicitPreset;
            log('প্রিসেট বদল সেভ করা হলো না — স্টোরেজ আবার পড়া যায়নি।', 'err');
            renderLanes();
            return { ok: false, partial: false, droppedExplicitLaneIds: [] };
          }
          var presetResult = await writeMergedSettings(mergedPreset, {
            write: async function (settingsToSave) {
              state.lanes = settingsToSave.lanes;
              var toWrite = { lanes: state.lanes, cooldowns: settingsToSave.cooldowns, siteModes: settingsToSave.siteModes, maxSteps: settingsToSave.maxSteps, liveModel: settingsToSave.liveModel, liveModelCustom: settingsToSave.liveModelCustom, voiceAutoStart: settingsToSave.voiceAutoStart, baSettingsVersion: settingsToSave.baSettingsVersion, baKeyTombstones: settingsToSave.baKeyTombstones };
              if (settingsToSave.routeCache) toWrite.routeCache = settingsToSave.routeCache;
              return await storageSet(toWrite);
            }
          });
          applyMergedSettings(presetResult.merged, presetResult.ok ||
            presetResult.partial);
          if (presetResult.ok || presetResult.partial) {
            presetResult.retainedBulk =
              settlePendingBulk(presetResult.merged).retainedTotal;
          }
          if (!presetResult.ok && !presetResult.partial) {
            state.lanes = prevLanesPreset;
            state.cooldowns = prevCooldownsPreset;
            state.pendingBulk = prevPendingPreset;
            state.pendingBulkOrigins = prevPendingOriginsPreset;
            state.explicitKeys = prevExplicitPreset;
            log('প্রিসেট বদল সেভ করা যায়নি — আগের অবস্থা ফিরিয়ে আনা হয়েছে, আবার চেষ্টা করুন।', 'err');
          } else if (!presetResult.ok) {
            log('প্রিসেট বদল আংশিক সেভ হয়েছে — লেন দেখে আবার সেভ করুন।', 'err');
          }
          renderLanes();
          return presetResult;
        }).catch(function () {
          log('প্রিসেট বদল সেভ করা যায়নি — আবার চেষ্টা করুন।', 'err');
        });
      });
      row.appendChild(preset);
      row.appendChild(apply);

      var testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.textContent = 'সব চাবি পরীক্ষা করুন';
      testBtn.setAttribute('aria-label', lane.name + ' লেনের সব চাবি পরীক্ষা করুন');
      testBtn.addEventListener('click', function () { testAllKeys(lane.id, keyStatus); });
      row.appendChild(testBtn);
      var clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.textContent = 'চাবি মুছুন';
      clearBtn.setAttribute('aria-label', lane.name + ' লেনের সব চাবি মুছুন');
      clearBtn.addEventListener('click', function () {
        persistSettings('clear', async function () {
          if (state.testAllRunning) { log('চাবি পরীক্ষা চলছে — শেষ হলে চাবি মুছুন।', 'err'); return { ok: false, partial: false, droppedExplicitLaneIds: [] }; }
          if (settingsEditBlockedDuringSetup()) return { ok: false, partial: false, droppedExplicitLaneIds: [] };
          var otherLease = await leaseHeldByOther();
          if (otherLease) { log(Fix.leaseBusyMessage(otherLease), 'err'); return { ok: false, partial: false, droppedExplicitLaneIds: [] }; }
          readLanesFromDom();
          var prevLanesClear = JSON.parse(JSON.stringify(state.lanes));
          var prevCooldownsClear = JSON.parse(JSON.stringify(state.cooldowns));
          var prevPendingClear = Object.assign({}, state.pendingBulk);
          var prevPendingOriginsClear = Object.assign({}, state.pendingBulkOrigins);
          var prevExplicitClear = JSON.parse(JSON.stringify(state.explicitKeys));
          var target = state.lanes.find(function (l) { return l.id === lane.id; });
          if (target) { target.keys = []; target.key = ''; target.keyOrigin = ''; }
          Object.keys(state.cooldowns).forEach(function (k) {
            if (k.indexOf(lane.id + '|') === 0) delete state.cooldowns[k];
          });
          /* Intentional clear also drops this lane's unpersisted
           * paste, so it cannot merge back in. */
          delete state.pendingBulk[lane.id];
          delete state.pendingBulkOrigins[lane.id];
          delete state.explicitKeys[lane.id];
          warnMidRunSettingsChange('চাবি মোছা');
          /* Persist the deletion itself, re-read + merged with
           * tombstones so no stale panel can resurrect the keys,
           * then re-render masked. Keys another panel added after
           * this panel loaded are not wiped by this stale clear. */
          var mergedClear = await mergeWithFreshSettings();
          if (!mergedClear) {
            state.lanes = prevLanesClear;
            state.cooldowns = prevCooldownsClear;
            state.pendingBulk = prevPendingClear;
            state.pendingBulkOrigins = prevPendingOriginsClear;
            state.explicitKeys = prevExplicitClear;
            log('চাবি মোছা সেভ করা হলো না — স্টোরেজ আবার পড়া যায়নি, আবার চেষ্টা করুন।', 'err');
            renderLanes();
            return { ok: false, partial: false, droppedExplicitLaneIds: [] };
          }
          var clearResult = await writeMergedSettings(mergedClear, {
            write: async function (settingsToSave) {
              state.lanes = settingsToSave.lanes;
              var toWrite = { lanes: state.lanes, cooldowns: settingsToSave.cooldowns, siteModes: settingsToSave.siteModes, maxSteps: settingsToSave.maxSteps, liveModel: settingsToSave.liveModel, liveModelCustom: settingsToSave.liveModelCustom, voiceAutoStart: settingsToSave.voiceAutoStart, baSettingsVersion: settingsToSave.baSettingsVersion, baKeyTombstones: settingsToSave.baKeyTombstones };
              if (settingsToSave.routeCache) toWrite.routeCache = settingsToSave.routeCache;
              return await storageSet(toWrite);
            }
          });
          applyMergedSettings(clearResult.merged, clearResult.ok ||
            clearResult.partial);
          if (clearResult.ok || clearResult.partial) {
            clearResult.retainedBulk =
              settlePendingBulk(clearResult.merged).retainedTotal;
          }
          if (clearResult.ok) {
            var keptLane = clearResult.merged.lanes.find(
              function (l) { return l.id === lane.id; });
            log(keptLane && Logic.laneKeys(keptLane).length
              ? lane.name + ' লেনের এই প্যানেলে দেখা চাবি মোছা হয়েছে — অন্য প্যানেলে পরে যোগ করা চাবি রাখা হয়েছে।'
              : lane.name + ' লেনের সব চাবি মুছে দেওয়া হয়েছে।', 'step');
          } else if (!clearResult.partial) {
            state.lanes = prevLanesClear;
            state.cooldowns = prevCooldownsClear;
            state.pendingBulk = prevPendingClear;
            state.pendingBulkOrigins = prevPendingOriginsClear;
            state.explicitKeys = prevExplicitClear;
            log('চাবি মোছা সেভ করা যায়নি — আগের চাবি ফিরিয়ে আনা হয়েছে, আবার চেষ্টা করুন।', 'err');
          } else {
            log('চাবি মোছা আংশিক সেভ হয়েছে — লেন দেখে আবার সেভ করুন।', 'err');
          }
          renderLanes();
          return clearResult;
        }).catch(function () {
          log('চাবি মোছা সেভ করা যায়নি — আবার চেষ্টা করুন।', 'err');
        });
      });
      row.appendChild(clearBtn);
      var del = document.createElement('button');
      del.type = 'button';
      del.textContent = 'মুছুন';
      del.addEventListener('click', function () {
        persistSettings('delete', async function () {
          if (state.testAllRunning) { log('চাবি পরীক্ষা চলছে — শেষ হলে লেন মুছুন।', 'err'); return { ok: false, partial: false, droppedExplicitLaneIds: [] }; }
          if (settingsEditBlockedDuringSetup()) return { ok: false, partial: false, droppedExplicitLaneIds: [] };
          var otherLease = await leaseHeldByOther();
          if (otherLease) { log(Fix.leaseBusyMessage(otherLease), 'err'); return { ok: false, partial: false, droppedExplicitLaneIds: [] }; }
          readLanesFromDom();
          var prevLanesDel = JSON.parse(JSON.stringify(state.lanes));
          var prevCooldownsDel = JSON.parse(JSON.stringify(state.cooldowns));
          var prevPendingDel = Object.assign({}, state.pendingBulk);
          var prevPendingOriginsDel = Object.assign({}, state.pendingBulkOrigins);
          var prevExplicitDel = JSON.parse(JSON.stringify(state.explicitKeys));
          var prevLocallyDeleted = Object.assign({}, state.locallyDeletedLaneIds);
          state.locallyDeletedLaneIds[lane.id] = true;
          state.lanes = state.lanes.filter(function (l) { return l.id !== lane.id; });
          Object.keys(state.cooldowns).forEach(function (k) {
            if (k.indexOf(lane.id + '|') === 0) delete state.cooldowns[k];
          });
          delete state.pendingBulk[lane.id];
          delete state.pendingBulkOrigins[lane.id];
          delete state.explicitKeys[lane.id];
          warnMidRunSettingsChange('লেন মোছা');
          /* Re-read + merge + tombstone the lane's keys: a stale
           * panel's Save afterwards cannot resurrect them, and a
           * lane another panel changed meanwhile is not wiped. */
          var mergedDel = await mergeWithFreshSettings();
          if (!mergedDel) {
            state.lanes = prevLanesDel;
            state.cooldowns = prevCooldownsDel;
            state.pendingBulk = prevPendingDel;
            state.pendingBulkOrigins = prevPendingOriginsDel;
            state.explicitKeys = prevExplicitDel;
            state.locallyDeletedLaneIds = prevLocallyDeleted;
            log('লেন মোছা সেভ করা হলো না — স্টোরেজ আবার পড়া যায়নি, আবার চেষ্টা করুন।', 'err');
            renderLanes();
            return { ok: false, partial: false, droppedExplicitLaneIds: [] };
          }
          var delResult = await writeMergedSettings(mergedDel, {
            write: async function (settingsToSave) {
              state.lanes = settingsToSave.lanes;
              var toWrite = { lanes: state.lanes, cooldowns: settingsToSave.cooldowns, siteModes: settingsToSave.siteModes, maxSteps: settingsToSave.maxSteps, liveModel: settingsToSave.liveModel, liveModelCustom: settingsToSave.liveModelCustom, voiceAutoStart: settingsToSave.voiceAutoStart, baSettingsVersion: settingsToSave.baSettingsVersion, baKeyTombstones: settingsToSave.baKeyTombstones };
              if (settingsToSave.routeCache) toWrite.routeCache = settingsToSave.routeCache;
              return await storageSet(toWrite);
            }
          });
          applyMergedSettings(delResult.merged, delResult.ok ||
            delResult.partial);
          if (delResult.ok || delResult.partial) {
            delResult.retainedBulk =
              settlePendingBulk(delResult.merged).retainedTotal;
          }
          if (delResult.ok) {
            delete state.locallyDeletedLaneIds[lane.id];
            if (delResult.merged.lanes.some(
                function (l) { return l.id === lane.id; })) {
              log('লেনটা অন্য প্যানেলে বদলানো হয়েছিল বলে মোছা হয়নি — সেটা রাখা হয়েছে।', 'err');
            }
          } else if (!delResult.partial) {
            state.lanes = prevLanesDel;
            state.cooldowns = prevCooldownsDel;
            state.pendingBulk = prevPendingDel;
            state.pendingBulkOrigins = prevPendingOriginsDel;
            state.explicitKeys = prevExplicitDel;
            state.locallyDeletedLaneIds = prevLocallyDeleted;
            log('লেন মোছা সেভ করা যায়নি — আগের লেন ফিরিয়ে আনা হয়েছে, আবার চেষ্টা করুন।', 'err');
          } else {
            log('লেন মোছা আংশিক সেভ হয়েছে — লেন দেখে আবার সেভ করুন।', 'err');
          }
          renderLanes();
          return delResult;
        }).catch(function () {
          log('লেন মোছা সেভ করা যায়নি — আবার চেষ্টা করুন।', 'err');
        });
      });
      row.appendChild(del);
      box.appendChild(row);
      wrap.appendChild(box);
    });
  }

  function readLanesFromDom() {
    /* Before settings load the DOM has no lanes; reading it would
     * replace saved lanes/keys with the empty pre-load state. */
    if (!state.settingsLoaded) return;
    var boxes = $('lanes').querySelectorAll('.lane');
    var lanes = [];
    state.lastBulkReports = [];
    boxes.forEach(function (box, idx) {
      /* Match the previous lane by ID, never by index: deleting or
       * reordering lanes must not move keys/cooldowns between lanes. */
      var prev = state.lanes.find(function (l) { return l.id && l.id === box.dataset.laneId; }) || {};
      var get = function (k) { return box.querySelector('[data-key="' + k + '"]').value.trim(); };
      var bulkEl = box.querySelector('[data-key="bulkKeys"]');
      if (bulkEl && bulkEl.value.trim()) {
        state.lastBulkReports.push({
          laneName: get('name') || prev.name || ('লেন ' + (idx + 1)),
          report: Fix.analyzeBulkKeys(bulkEl.value, Logic.laneKeys(prev),
            Logic.MAX_KEYS_PER_LANE)
        });
      }
      var pasted = Logic.parseBulkKeys(bulkEl ? bulkEl.value : '');
      var laneIdForBulk = prev.id || box.dataset.laneId;
      var domOrigin = Logic.originOf(get('baseUrl'));
      /* Origin-bound paste guard: if keys were pasted while this
       * lane pointed at another provider origin, drop them here
       * so editing baseUrl directly cannot rebind them across
       * providers or resurrect old keys. */
      if (laneIdForBulk && bulkEl && bulkEl.value.trim()) {
        var pastedOrigin = state.pendingBulkOrigins[laneIdForBulk] || '';
        if (pastedOrigin === '__UNBOUND__' || (!pastedOrigin && domOrigin)) {
          if (domOrigin) {
            pasted = [];
            clearPendingBulk([laneIdForBulk]);
            log('ঠিকানা ছাড়া বসানো চাবি স্বয়ংক্রিয়ভাবে নতুন ঠিকানায় যুক্ত করা হয়নি — ' +
              'আগে Base URL ঠিক রেখে চাবিগুলো আবার বসান।', 'err');
          } else {
            pasted = [];
            state.pendingBulk[laneIdForBulk] = bulkEl.value;
            state.pendingBulkOrigins[laneIdForBulk] = '__UNBOUND__';
            delete state.explicitKeys[laneIdForBulk];
          }
        } else if (pastedOrigin && domOrigin && pastedOrigin !== domOrigin) {
          pasted = [];
          clearPendingBulk([laneIdForBulk]);
          log('লেনের ঠিকানা বদলে যাওয়ায় আগের প্রোভাইডারের বসানো চাবি ' +
            'সরিয়ে দেওয়া হয়েছে — নতুন প্রোভাইডারের চাবি আবার বসান।', 'err');
        } else {
          state.pendingBulk[laneIdForBulk] = bulkEl.value;
          state.explicitKeys[laneIdForBulk] = pasted.slice();
          state.pendingBulkOrigins[laneIdForBulk] = pastedOrigin || domOrigin || '__UNBOUND__';
        }
      } else if (laneIdForBulk) {
        delete state.pendingBulk[laneIdForBulk];
        delete state.pendingBulkOrigins[laneIdForBulk];
        delete state.explicitKeys[laneIdForBulk];
      }
      var merged = Logic.laneKeys({ keys: Logic.laneKeys(prev).concat(pasted) });
      var bound = Logic.bindLaneKey(prev, {
        id: prev.id || box.dataset.laneId ||
          Logic.uniqueLaneId(state.lanes.concat(lanes)),
        name: get('name') || ('লেন ' + (idx + 1)),
        baseUrl: get('baseUrl'),
        model: get('model'),
        keys: merged,
        freshKeys: pasted,
        enabled: box.querySelector('[data-key="enabled"]').checked,
        cooldownUntil: prev.cooldownUntil || 0
      });
      /* A newly added/fixed key clears cooldown for that key. */
      pasted.forEach(function (k) {
        Logic.clearKeyCooldown(state.cooldowns, bound, k);
      });
      if (pasted.length) delete state.cooldowns[Logic.laneIdentity(bound)];
      lanes.push(bound);
    });
    /* Lanes another panel added (refreshed into state but not
     * yet rendered because the user is editing here) are not in
     * the DOM: keep them, or this read would look like a
     * deletion of the fresh lane at merge time. */
    var domIds = {};
    lanes.forEach(function (l) { domIds[l.id] = 1; });
    state.lanes.forEach(function (l) {
      if (l && l.id && !domIds[l.id]) lanes.push(l);
    });
    if (lanes.length) state.lanes = lanes;
  }

  /* ---------- single-run lease (background-owned) ----------
   * Duplicate panel tabs/sidebars must not run concurrently: the
   * background grants one global lease (owner + expiry, heartbeat
   * while held). A second panel gets a Bengali busy message and does
   * not start. If the lease cannot be confirmed, do not run. */
  function leaseMessage(type) {
    return withTimeout(api.runtime.sendMessage({
      type: type, owner: state.panelOwner, tabId: state.pinnedTabId
    }), 5000, type);
  }
  async function acquireRunLease() {
    if (state.leaseHeld) return true;
    var res = null;
    try {
      res = await leaseMessage('run-lease-acquire');
    } catch (e) {
      /* Timeout: the grant may still have landed in the
       * background. Release our owner best-effort so an orphan
       * lease does not block every panel for the TTL; release
       * only ever frees our own lease. */
      try { await leaseMessage('run-lease-release'); } catch (e2) {}
      log('কাজের লক নেওয়া যায়নি (ব্যাকগ্রাউন্ড সাড়া দিচ্ছে না) — ' +
        'দুটি প্যানেল একসাথে চলা আটকাতে কাজ শুরু করা হলো না। প্যানেল আবার খুলে চেষ্টা করুন।', 'err');
      return false;
    }
    if (!res || res.granted !== true || res.ok === false ||
        (res.lease && res.lease.owner !== state.panelOwner)) {
      /* Malformed/error reply is unknown, not a busy lease.
       * A granted reply naming another owner is not ours. */
      if (res && res.granted) {
        try { await leaseMessage('run-lease-release'); } catch (e) {}
      }
      log(Fix.leaseBusyMessage(
        res && res.ok !== false && res.lease &&
          res.lease.owner !== state.panelOwner
          ? res.lease : { unknown: true }), 'err');
      return false;
    }
    state.leaseHeld = true;
    state.leaseLastOk = Date.now();
    state.leaseGeneration += 1;
    var generation = state.leaseGeneration;
    if (state.leaseTimer) clearInterval(state.leaseTimer);
    var leaseLost = function (message) {
      if (!state.leaseHeld || generation !== state.leaseGeneration) return;
      state.leaseHeld = false;
      state.leaseGeneration += 1;
      if (state.leaseTimer) {
        clearInterval(state.leaseTimer);
        state.leaseTimer = null;
      }
      log(message, 'err');
      state.stopRequested = true;
      state.testStopRequested = true;
      if (state.testAllRunning) state.testLeaseLost = true;
      if (state.abort) state.abort.abort();
      if (state.testAbort) state.testAbort.abort();
      if (state.cardResolve) state.cardResolve(false);
    };
    var heartbeatInFlight = false;
    state.leaseTimer = setInterval(function () {
      if (heartbeatInFlight || !state.leaseHeld ||
          generation !== state.leaseGeneration) return;
      heartbeatInFlight = true;
      leaseMessage('run-lease-heartbeat').then(function (hb) {
        heartbeatInFlight = false;
        if (!state.leaseHeld ||
            generation !== state.leaseGeneration) return;
        var decision = Fix.leaseHeartbeatDecision(
          hb, state.leaseLastOk, Date.now(), 40000);
        if (decision.action === 'ok') {
          state.leaseLastOk = Date.now();
          return;
        }
        if (decision.action === 'retry') return;
        /* Lease taken over / gone / unconfirmed past the TTL
         * window: stop rather than run concurrently. A merely
         * malformed or error reply retries until then. */
        leaseLost(decision.reason === 'taken'
          ? 'কাজের লক অন্য প্যানেল নিয়ে নিয়েছে — এই কাজ থামানো হলো।'
          : 'কাজের লক নিশ্চিত করা যাচ্ছে না — দুটি প্যানেল একসাথে চলা আটকাতে এই কাজ থামানো হলো।');
      }).catch(function () {
        heartbeatInFlight = false;
        if (!state.leaseHeld ||
            generation !== state.leaseGeneration) return;
        /* Transient failures retry, but if no heartbeat has landed
         * within the lease TTL another panel may legitimately take
         * over — stop instead of risking a concurrent run. */
        if (Date.now() - (state.leaseLastOk || 0) > 40000) {
          leaseLost('কাজের লক নিশ্চিত করা যাচ্ছে না — দুটি প্যানেল একসাথে চলা আটকাতে এই কাজ থামানো হলো।');
        }
      });
    }, 10000);
    return true;
  }
  /* Truthy when a settings write must not proceed: another panel
   * holds the lease, OR the lease status could not be confirmed
   * (background error/timeout/malformed reply — fail closed, see
   * Fix.leaseBlocksWrite). Settings writes from this (possibly
   * stale) panel must not wipe a running panel's lanes/keys. */
  async function leaseHeldByOther() {
    try {
      var res = await leaseMessage('run-lease-status');
      return Fix.leaseBlocksWrite(res);
    } catch (e) {
      return { unknown: true };
    }
  }
  async function releaseRunLease() {
    if (state.leaseTimer) { clearInterval(state.leaseTimer); state.leaseTimer = null; }
    if (!state.leaseHeld) return;
    state.leaseHeld = false;
    /* Invalidate in-flight heartbeats from this lease; the
     * background also refuses to grant on heartbeat alone, so
     * a heartbeat landing after this release cannot resurrect
     * the lease. Release failure is bounded by the lease TTL. */
    state.leaseGeneration += 1;
    try { await leaseMessage('run-lease-release'); } catch (e) {}
  }

  /* Test every key of one provider, sequentially, with a timeout.
   * Lightweight GET /models; results show masked last-4 + ok/fail
   * only. Keys are never logged or shown. */
  async function testAllKeys(idx, statusEl) {
    var gate = Fix.settingsGate(state.settingsLoaded);
    if (!gate.ok) { log(gate.message, 'err'); return; }
    if (state.running) { log('কাজ চলছে — শেষ হলে চাবি পরীক্ষা করুন।', 'err'); return; }
    if (state.testAllRunning) { log('চাবি পরীক্ষা ইতিমধ্যে চলছে।', 'err'); return; }
    /* Claim + lease BEFORE readLanesFromDom (refusal = paste untouched). */
    state.testAllRunning = true;
    state.testStopRequested = false;
    state.testLeaseLost = false;
    if (!(await acquireRunLease())) { state.testAllRunning = false; return; }
    if (!state.leaseHeld) { state.testLeaseLost = true; state.testAllRunning = false; log(Fix.testAllLeaseDecision({ leaseHeld: false }).message, 'err'); return; }
    var lane = null;
    var keys = [];
    try {
      readLanesFromDom();
      /* By lane id, never stale render index. */
      lane = state.lanes.find(function (l) { return l.id === idx; }) ||
        state.lanes[idx];
      keys = lane ? Logic.laneKeys(lane) : [];
      var invalid = !lane ? ''
        : !keys.length ? 'কোনো চাবি বসানো নেই।'
        : !Logic.validateBaseUrl(lane.baseUrl).ok
          ? 'Base URL ঠিক নয় — https:// লাগবে।'
        /* Never test a key against an origin it was not bound to. */
        : (!lane.keyOrigin || lane.keyOrigin !== Logic.originOf(lane.baseUrl))
          ? 'চাবি এই ঠিকানার জন্য বসানো নয় — চাবি আবার বসিয়ে সেভ করুন, তারপর পরীক্ষা করুন।'
        : null;
      if (invalid !== null) {
        if (invalid && statusEl) statusEl.textContent = invalid;
        state.testAllRunning = false;
        await releaseRunLease();
        return;
      }
    } catch (e) {
      state.testAllRunning = false;
      await releaseRunLease();
      log('চাবি পরীক্ষা শুরু করা যায়নি — প্যানেল আবার খুলে চেষ্টা করুন।', 'err');
      return;
    }
    var base = String(lane.baseUrl || '').replace(/\/+$/, '');
    var lines = [];
    try {
      for (var i = 0; i < keys.length; i++) {
        /* Lease gate before every key (drop = burn no more). */
        var leaseGate = Fix.testAllLeaseDecision({
          leaseHeld: state.leaseHeld && !state.testLeaseLost,
          stopRequested: state.testStopRequested
        });
        if (!leaseGate.proceed) {
          lines.push(leaseGate.leaseLost
            ? 'কাজের লক হারানোয় থামানো হয়েছে' : 'থামানো হয়েছে');
          break;
        }
        var key = keys[i];
        var label = 'চাবি ' + (i + 1) + ' ' + Logic.maskKey(key);
        if (statusEl) statusEl.textContent = label + ' পরীক্ষা হচ্ছে… (থামাতে থামুন চাপুন)';
        var controller = new AbortController();
        state.testAbort = controller;
        var timer = setTimeout(function () { controller.abort(); }, 8000);
        try {
          var res = await fetch(base + '/models', {
            method: 'GET',
            headers: { 'Authorization': 'Bearer ' + key },
            redirect: 'error',
            referrerPolicy: 'no-referrer',
            signal: controller.signal
          });
          if (res.ok) {
            Logic.clearKeyCooldown(state.cooldowns, lane, key);
            lines.push(label + ': ঠিক আছে');
          } else {
            /* Only auth/credit/rate failures cool the key down. */
            if (Fix.shouldCooldownKey(res.status)) {
              Logic.applyKeyCooldown(state.cooldowns, lane, key, res.status, Date.now());
            }
            lines.push(label + ': ব্যর্থ (' + res.status + ')');
          }
        } catch (e) {
          lines.push(state.testLeaseLost
            ? label + ': কাজের লক হারানোয় থামানো হয়েছে'
            : state.testStopRequested ? label + ': থামানো হয়েছে'
            : label + ': ব্যর্থ (নেটওয়ার্ক/সময় শেষ)');
          if (state.testStopRequested || state.testLeaseLost) break;
        } finally {
          clearTimeout(timer);
          if (state.testAbort === controller) state.testAbort = null;
        }
        if (statusEl) statusEl.textContent = lines.join(' · ');
      }
    } finally {
      state.testAbort = null;
      /* Persist BEFORE releasing the lease, through the same
       * serialized persist queue, re-read + merged; a lost
       * lease writes nothing (canWrite), boxes settle only
       * after a landed persist. */
      try {
        if (state.leaseHeld && !state.testLeaseLost) {
          var testOutcome = await persistSettings('test-all',
            async function () {
              if (!state.leaseHeld || state.testLeaseLost) {
                return { ok: false, partial: false, leaseLost: true,
                  droppedExplicitLaneIds: [] };
              }
              readLanesFromDom();
              var mergedTest = await mergeWithFreshSettings();
              if (!mergedTest) {
                log('চাবি পরীক্ষার ফল সেভ করা হলো না — স্টোরেজ আবার পড়া যায়নি।', 'err');
                return { ok: false, partial: false,
                  droppedExplicitLaneIds: [] };
              }
              var testResult = await writeMergedSettings(mergedTest, {
                canWrite: function () {
                  return state.leaseHeld && !state.testLeaseLost;
                },
                write: async function (settingsToSave) {
                  return await storageSet(settingsToSave);
                }
              });
              applyMergedSettings(testResult.merged, testResult.ok ||
                testResult.partial);
              if (testResult.ok || testResult.partial) {
                testResult.retainedBulk =
                  settlePendingBulk(testResult.merged).retainedTotal;
              }
              if (!testResult.ok) {
                log(testResult.leaseLost
                  ? 'কাজের লক হারানোয় চাবি পরীক্ষার ফল সেভ করা হলো না।'
                  : testResult.partial
                    ? 'চাবি পরীক্ষার ফল আংশিক সেভ হয়েছে — লেন দেখে আবার সেভ করুন।'
                    : 'চাবি পরীক্ষার ফল সেভ করা যায়নি — বসানো চাবি ঘরেই আছে।', 'err');
              }
              return testResult;
            });
          if (testOutcome && testOutcome.leaseLost) {
            state.testLeaseLost = true;
          }
        } else {
          state.testLeaseLost = true;
          log('কাজের লক হারানোয় চাবি পরীক্ষার ফল সেভ করা হলো না।', 'err');
        }
      } catch (e) {
        log('চাবি পরীক্ষার ফল সেভ করা যায়নি — বসানো চাবি ঘরেই আছে।', 'err');
      } finally {
        await releaseRunLease();
        state.testAllRunning = false;
      }
    }
    if (statusEl) statusEl.textContent = lines.join(' · ');
    log(lane.name + ' লেনের চাবি পরীক্ষা ' +
      (state.testLeaseLost ? 'কাজের লক হারানোয় থামল: ' : 'শেষ: ') +
      lines.join(' · '), state.testLeaseLost ? 'err' : 'step');
  }

  /* ---------- log / cards ---------- */

  function log(text, cls) {
    var div = document.createElement('div');
    if (cls) div.className = cls;
    div.textContent = text;
    $('log').appendChild(div);
    div.scrollIntoView({ block: 'nearest' });
    return div;
  }
  function setStatus(text) { $('status').textContent = text; }

  /* ---------- live browsing UI: preview, pulse, timeline,
   * takeover/pause, task history (browser mode) ---------- */

  function refreshPauseBtn() {
    var btn = $('pause-btn');
    if (!btn) return;
    var paused = state.interrupt && state.interrupt.status === 'paused';
    btn.disabled = !state.running;
    btn.textContent = paused ? '▶ আবার শুরু' : '⏸ বিরতি';
  }
  /* Working pulse: on while a browser run is active, amber and
   * still while paused, grey when idle. */
  function setWorking(mode, text) {
    var pulse = $('working-pulse');
    var label = $('working-text');
    if (pulse) {
      pulse.className = 'working-pulse' +
        (mode === 'working' ? ' on' : (mode === 'paused' ? ' paused' : ''));
    }
    if (label) {
      label.textContent = text ||
        (mode === 'working' ? 'কাজ চলছে…'
          : (mode === 'paused' ? 'বিরতিতে আছে' : 'প্রস্তুত'));
    }
    refreshPauseBtn();
  }
  function clearPreviewImage() {
    var img = $('preview-img');
    if (img) { img.hidden = true; img.removeAttribute('src'); }
    state.previewCaptureTabId = null;
    state.previewCaptureUrl = '';
  }
  function updatePreview(tab, imgUrl) {
    var info = Logic.previewInfo(tab || {});
    var title = $('preview-title');
    var url = $('preview-url');
    var fav = $('preview-favicon');
    var img = $('preview-img');
    if (title) title.textContent = info.title || 'শিরোনাম নেই';
    if (url) url.textContent = info.url || '—';
    if (fav) {
      if (info.favicon) { fav.src = info.favicon; fav.hidden = false; }
      else { fav.removeAttribute('src'); fav.hidden = true; }
    }
    if (img && imgUrl) {
      var safe = Logic.sanitizeCaptureDataUrl(imgUrl);
      if (safe) {
        img.src = safe; img.hidden = false;
        state.previewCaptureTabId = tab && tab.id != null ? tab.id : null;
        state.previewCaptureUrl = (tab && tab.url) || '';
      } else {
        clearPreviewImage();
      }
    } else if (img && state.previewCaptureTabId != null &&
        (!tab || tab.id !== state.previewCaptureTabId ||
         (tab.url || '') !== state.previewCaptureUrl)) {
      /* Stale capture from another tab/URL: never keep showing it
       * (it may be the customer page the operator just opened). */
      clearPreviewImage();
    }
  }
  /* Live preview refresh: tab title/URL/favicon always; a capture
   * image only when the work tab is the active tab (never a
   * screenshot of the panel itself), throttled, never while a
   * secret-step pause card is open, and never of a shop customer
   * page — known from the last snapshot (customerDataTabId) or
   * shop-tainted by URL (reload / no snapshot yet). The gate is
   * re-checked when the capture returns: the tab may have
   * navigated to the customer page while capture was in flight.
   * A blocked gate also clears any earlier preview image. The
   * image is shown locally in this panel only — never stored or
   * sent anywhere. */
  async function refreshPreview(tab) {
    try {
      var t = tab || null;
      var tabId = state.pinnedTabId != null ? state.pinnedTabId
        : state.lastTabId;
      if (!t && tabId != null && api.tabs && api.tabs.get) {
        t = await tabOp(api.tabs.get(tabId), 'tabs.get')
          .catch(function () { return null; });
      }
      if (!t) return;
      updatePreview(t, '');
      var gateOpts = function (taintMap) {
        return {
          tabActive: t.active === true,
          pauseCardOpen: !!state.pauseCardOpen,
          customerDataTabId: state.customerDataTabId,
          tabId: t.id,
          taintMap: taintMap || null,
          allowedDomains: state.allowedDomains,
          url: t.url || '',
          now: Date.now()
        };
      };
      if (!Logic.previewScreenshotAllowed(gateOpts(null)).allowed) {
        clearPreviewImage();
        return;
      }
      var now = Date.now();
      if (now - state.previewCaptureAt < 4000) return;
      var taintData = await storageGet(['baShopTaint'])
        .catch(function () { return null; });
      var taintMap = taintData && taintData.baShopTaint;
      if (!Logic.previewScreenshotAllowed(gateOpts(taintMap)).allowed) {
        clearPreviewImage();
        return;
      }
      state.previewCaptureAt = now;
      var captureTabId = t.id, captureUrl = t.url || '';
      var res = await withTimeout(api.runtime.sendMessage({
        type: 'capture-visible-tab',
        tabId: captureTabId,
        windowId: typeof t.windowId === 'number' ? t.windowId : null
      }), 5000, 'capture-visible-tab').catch(function () { return null; });
      if (!res || !res.ok || !res.dataUrl) return;
      /* Re-check after capture: same tab, same URL, still allowed. */
      var nowTab = t;
      if (api.tabs && api.tabs.get && captureTabId != null) {
        nowTab = await tabOp(api.tabs.get(captureTabId), 'tabs.get')
          .catch(function () { return null; });
      }
      if (!nowTab || nowTab.id !== captureTabId ||
          (nowTab.url || '') !== captureUrl) {
        clearPreviewImage();
        return;
      }
      var recheck = gateOpts(taintMap);
      recheck.tabActive = nowTab.active === true;
      recheck.url = nowTab.url || '';
      if (!Logic.previewScreenshotAllowed(recheck).allowed) {
        clearPreviewImage();
        return;
      }
      updatePreview(nowTab, res.dataUrl);
    } catch (e) { /* preview is best-effort; the run continues */ }
  }
  /* Step timeline ticks (browser mode): previous tick completes
   * when the next step starts; all complete at run end. */
  function timelineTick(text) {
    var list = $('step-timeline');
    if (!list) return;
    state.timelineTicks.forEach(function (t) { t.done(); });
    var row = document.createElement('li');
    row.className = 'step-tick running';
    var tick = document.createElement('span');
    tick.className = 'tick';
    tick.textContent = '…';
    var label = document.createElement('span');
    label.textContent = Logic.redactSensitiveText(String(text || ''))
      .slice(0, 240);
    row.appendChild(tick); row.appendChild(label);
    list.appendChild(row);
    var entry = { done: function () {
      row.className = 'step-tick done'; tick.textContent = '✓';
    } };
    state.timelineTicks.push(entry);
  }
  function finishTimeline() {
    state.timelineTicks.forEach(function (t) { t.done(); });
    state.timelineTicks = [];
  }
  function clearTimeline() {
    var list = $('step-timeline');
    if (list) list.textContent = '';
    state.timelineTicks = [];
  }
  function renderTaskHistory() {
    var list = $('task-history');
    var empty = $('task-history-empty');
    if (!list) return;
    list.textContent = '';
    var items = Logic.sanitizeTaskHistory(state.taskHistory);
    if (empty) empty.hidden = items.length > 0;
    items.forEach(function (e) {
      var li = document.createElement('li');
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('aria-label',
        'আগের কাজ আবার ঘরে বসান: ' + e.goal);
      var goalSpan = document.createElement('span');
      goalSpan.textContent = e.goal;
      var meta = document.createElement('span');
      meta.className = 'hist-meta';
      var when = e.at ? new Date(e.at).toLocaleString('bn-BD') : '';
      meta.textContent = Logic.taskStatusBn(e.status) +
        (when ? ' · ' + when : '');
      btn.appendChild(goalSpan); btn.appendChild(meta);
      btn.addEventListener('click', function () {
        var goalEl = $('goal');
        if (goalEl) { goalEl.value = e.goal; goalEl.focus(); }
      });
      li.appendChild(btn);
      list.appendChild(li);
    });
  }
  function recordTaskHistory(goal, status, mode) {
    state.taskHistory = Logic.addTaskHistory(state.taskHistory, {
      goal: goal, status: status, mode: mode || 'browser',
      at: Date.now()
    });
    renderTaskHistory();
    storageSet({ baTaskHistory: state.taskHistory })
      .catch(function () {});
  }
  /* Pause/resume toggle shared by the panel button and the mini
   * overlay button: routes through the interrupt machine, so it
   * applies at a step boundary, never mid click/type. */
  function togglePause(source) {
    if (!state.running) {
      log('কোনো কাজ চলছে না — বিরতি দেওয়ার কিছু নেই।', 'step');
      return;
    }
    if (state.interrupt.status === 'paused') {
      if (state.takeoverTimer) { clearInterval(state.takeoverTimer); state.takeoverTimer = null; }
      handleInterrupt('আবার শুরু', source || 'panel');
    } else {
      handleInterrupt('থামুন', source || 'panel');
    }
    refreshPauseBtn();
  }
  function initBrowserLiveUi() {
    var pauseBtn = $('pause-btn');
    if (pauseBtn) pauseBtn.addEventListener('click', function () {
      togglePause('panel');
    });
    var openBtn = $('open-browser');
    if (openBtn) openBtn.addEventListener('click', async function () {
      /* Takeover: pause the agent first (step boundary), then
       * bring the work tab in front so the user drives it. */
      if (state.running && state.interrupt.status !== 'paused') {
        handleInterrupt('থামুন', 'panel');
        log('বিরতি দিয়ে কাজের ট্যাবটা সামনে আনছি — এখন আপনি নিজে চালান। আবার শুরু করতে "আবার শুরু" চাপুন।', 'step');
      }
      var tabId = state.pinnedTabId != null ? state.pinnedTabId
        : (state.lastTabId != null ? state.lastTabId
          : state.lastStoppedTabId);
      if (tabId == null) {
        var cand = await pinnedTabCandidate().catch(function () {
          return null;
        });
        if (cand && cand.tab) tabId = cand.tab.id;
      }
      if (tabId == null) {
        log('কাজের ট্যাব পাওয়া যায়নি — আগে একটা ওয়েব পেজ খুলুন।', 'err');
        return;
      }
      await activateWorkTab(tabId);
      if (state.running && state.interrupt &&
          (state.interrupt.status === 'paused' || state.interrupt.pendingIntent === 'pause')) {
        startTakeoverAutoWatch(tabId);
      }
      refreshPreview().catch(function () {});
    });
    var refreshPrevBtn = $('preview-refresh-btn');
    if (refreshPrevBtn) refreshPrevBtn.addEventListener('click', function () {
      refreshPreview().catch(function () {});
      log('ব্রাউজার প্রিভিউ রিফ্রেশ করা হয়েছে।', 'step');
    });
    var copyUrlBtn = $('preview-copy-url');
    if (copyUrlBtn) copyUrlBtn.addEventListener('click', async function () {
      var urlEl = $('preview-url');
      var u = urlEl ? String(urlEl.textContent || '').trim() : '';
      if (!u || u === '—') {
        log('কপি করার মতো কোনো পেজ URL নেই।', 'step');
        return;
      }
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(u);
          log('পেজের ঠিকানা কপি হয়েছে।', 'step');
        } else {
          log('এই ব্রাউজারে clipboard পাওয়া যায়নি।', 'err');
        }
      } catch (e) {
        log('URL কপি করা যায়নি।', 'err');
      }
    });
    var clearBtn = $('history-clear');
    if (clearBtn) clearBtn.addEventListener('click', function () {
      state.taskHistory = [];
      renderTaskHistory();
      storageSet({ baTaskHistory: [] }).catch(function () {});
      log('কাজের ইতিহাস মুছে ফেলা হয়েছে।', 'step');
    });
    storageGet(['baTaskHistory']).then(function (data) {
      state.taskHistory =
        Logic.sanitizeTaskHistory(data && data.baTaskHistory);
      renderTaskHistory();
    }).catch(function () { renderTaskHistory(); });
    setWorking('idle');
  }

  /* Bring this panel in front of the user: a choice/confirmation/
   * pause card in a background panel tab (the work tab is in
   * front during a run) would otherwise time out unseen, and
   * mini-expand must surface the big panel. Panel-as-tab:
   * activate our own tab + focus its window. Side panel/sidebar:
   * re-open it (Chrome may refuse without a user gesture — best
   * effort, the card still waits in the panel). */
  async function bringPanelToFront() {
    try {
      var own = null;
      if (api.tabs && api.tabs.getCurrent) {
        own = await Promise.resolve(api.tabs.getCurrent())
          .catch(function () { return null; });
      }
      var win = null;
      if (!own && api.windows && api.windows.getCurrent) {
        win = await Promise.resolve(api.windows.getCurrent())
          .catch(function () { return null; });
      }
      var plan = Fix.panelFrontPlan({
        panelTabId: own && own.id != null ? own.id : null,
        windowId: own && own.windowId != null ? own.windowId
          : (win && win.id != null ? win.id : null),
        hasSidePanel: !!(api.sidePanel &&
          typeof api.sidePanel.open === 'function'),
        hasSidebar: !!(api.sidebarAction &&
          typeof api.sidebarAction.open === 'function')
      });
      if (plan.action === 'activate-tab') {
        var tab = await Promise.resolve(
          api.tabs.update(plan.tabId, { active: true }))
          .catch(function () { return null; });
        var wid = tab && tab.windowId != null ? tab.windowId
          : plan.windowId;
        if (wid != null && api.windows && api.windows.update) {
          await Promise.resolve(
            api.windows.update(wid, { focused: true }))
            .catch(function () {});
        }
      } else if (plan.action === 'side-panel' &&
          plan.windowId != null) {
        await Promise.resolve(
          api.sidePanel.open({ windowId: plan.windowId }))
          .catch(function () {});
      } else if (plan.action === 'sidebar') {
        await Promise.resolve(api.sidebarAction.open())
          .catch(function () {});
      }
    } catch (e) { /* best effort: card remains in the panel */ }
  }

  /* Every card resolves on Stop and on timeout (default 60s; pause
   * card gets longer because the user is doing a step by hand).
   * Surface per Fix.cardSurfacePlan: decision cards surface the
   * panel; the secret-step pause card leaves the work page in
   * front (mini guidance) so it never covers the step the user
   * must do by hand. Answering returns to the work tab. */
  function showCard(build, timeoutMs) {
    var kind = state.cardKind || 'confirm';
    state.cardKind = null;
    var plan = Fix.cardSurfacePlan(kind);
    return new Promise(function (resolve) {
      var card = $('card');
      var settled = false;
      /* Pause-for-secret: the user's own step is not agent time, so
       * this card is NOT capped by the run deadline; instead the
       * deadline is extended by the paused duration on close. */
      var extendDeadline = !!state.pauseExtendsDeadline;
      var shownAt = Date.now();
      /* Card timeouts are capped by the run deadline. Deadline
       * already passed (cap <= 0): hide the card and resolve
       * false without building it — never leave an empty card
       * visible with no way to answer it. */
      var cap = Fix.cardCapMs(timeoutMs, state, extendDeadline);
      if (cap <= 0) {
        card.hidden = true;
        card.textContent = '';
        resolve(false);
        return;
      }
      state.activeCardId += 1;
      var thisCardId = state.activeCardId;
      state.activeCardKind = kind;
      card.textContent = '';
      card.hidden = false;
      var timer = setTimeout(function () { done(false); }, cap);
      var done = function (value, answeredByUser) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (extendDeadline && state.running && state.deadline) {
          var ext = Fix.extendDeadline(state.deadline, Date.now() - shownAt,
            state.pauseExtensionTotal);
          state.deadline = ext.deadline;
          state.pauseExtensionTotal = ext.totalExtendedMs;
          if (ext.capped) {
            log('বিরতির সর্বোচ্চ বাড়তি সময় শেষ — বাকি কাজ মূল সময়সীমাতেই শেষ করতে হবে।', 'step');
          }
        }
        if (state.cardResolve === done) state.cardResolve = null;
        if (state.activeCardId === thisCardId) {
          state.activeCardKind = null;
          if (kind === 'pause' || kind === 'confirm') {
            miniAction('none', null, null, state.miniCollapsed);
          }
        }
        /* Gate resolved: queued interrupts may apply at the next
         * step boundary (the loop checks before executing). */
        if (state.interrupt.phase === 'gate') {
          state.interrupt.phase = 'between-steps';
        }
        card.hidden = true;
        card.textContent = '';
        if (kind === 'pause') state.pauseCardOpen = false;
        resolve(value);
        /* Card answered: hand the screen back to the work tab
         * instead of stranding the user on the panel tab while
         * the run continues behind it. Timeout/stop dismissals
         * do not yank the user from wherever they are. */
        if (answeredByUser && plan.returnToWork) {
          activateWorkTab(state.pinnedTabId != null
            ? state.pinnedTabId : state.lastTabId);
          if (state.miniVisible && !state.miniUserHidden) {
            miniSend('mini-show', state.miniText, state.miniCollapsed);
          }
        }
      };
      state.cardResolve = done;
      /* An open confirmation/pause card is a gate: mid-run
       * voice/text queues instead of applying (never mid-gate).
       * The new-task choice card is not a gate. */
      if (state.running && !state.interruptCardOpen) {
        state.interrupt.phase = 'gate';
      }
      if (kind === 'pause') {
        state.pauseCardOpen = true;
        clearPreviewImage(); /* no preview screenshot beside a secret step */
      }
      build(card, done);
      card.scrollIntoView({ block: 'nearest' });
      if (plan.bringPanel) bringPanelToFront();
      else {
        activateWorkTab(state.pinnedTabId != null
          ? state.pinnedTabId : state.lastTabId);
        miniAction('pause', plan.miniText, null, false);
        log('গোপন ধাপের জন্য কাজের পেজটাই সামনে রাখা হলো — ' +
          'নিজে শেষ করলে এজেন্ট নিজে থেকেই বুঝে শুরু করবে; না বুঝলে মিনি প্যানেলে "আমি শেষ করেছি" চাপুন।', 'step');
      }
    });
  }

  function confirmCard(opts) {
    state.cardKind = 'confirm';
    return showCard(function (card, done) {
      var p = document.createElement('p');
      var riskTag = opts.tier === 'red' ? ' (উচ্চ ঝুঁকি — প্রতিবার অনুমতি লাগবে)'
        : (opts.tier === 'yellow' ? ' (মাঝারি ঝুঁকি)' : '');
      p.textContent = 'নিশ্চিত করুন — এই কাজটা করা হবে কি?' + riskTag;
      var detail = document.createElement('p');
      detail.textContent = 'সাইট: ' + opts.origin + ' · বোতাম/ঘর: "' + opts.label + '"' +
        (opts.destination ? ' · যাবে: ' + opts.destination : '') +
        (opts.text ? ' · লেখা: "' + opts.text + '"' : '');
      /* ALL destinations this one click can reach (own + ancestor
       * link): approving must never hide the second one. */
      var dests = Array.isArray(opts.destinations)
        ? opts.destinations : [];
      var destWarn = null;
      if (dests.length > 1) {
        destWarn = document.createElement('p');
        destWarn.textContent = 'সাবধান: এই এক ক্লিকে একাধিক ঠিকানায় ' +
          'যেতে পারে — সবগুলো দেখে তারপর সিদ্ধান্ত নিন: ' +
          dests.map(function (d, i) {
            return (i + 1) + ') ' + d.labelBn + ': ' + d.destination;
          }).join(' · ') +
          '। হ্যাঁ বললে দুটো ঠিকানার যেকোনোটাতেই কাজটা হতে পারে।';
      } else if (dests.length === 1 && dests[0].kind === 'ancestor') {
        destWarn = document.createElement('p');
        destWarn.textContent = 'খেয়াল করুন: বোতামটা একটা লিংকের ' +
          'ভেতরে আছে — ক্লিকে ' + dests[0].labelBn + ' (' +
          dests[0].destination + ') খুলবে।';
      }
      var row = document.createElement('div');
      row.className = 'row';
      var yes = document.createElement('button');
      yes.type = 'button'; yes.textContent = 'হ্যাঁ, একবার করুন';
      var no = document.createElement('button');
      no.type = 'button'; no.textContent = 'না, করবেন না';
      yes.addEventListener('click', function () { done(true, true); });
      no.addEventListener('click', function () { done(false, true); });
      row.appendChild(yes);
      if (opts.allowSessionApprove === true && opts.tier === 'yellow') {
        var sessionYes = document.createElement('button');
        sessionYes.type = 'button';
        sessionYes.textContent = 'এই কাজের জন্য মনে রাখো';
        sessionYes.addEventListener('click', function () { done('session', true); });
        row.appendChild(sessionYes);
      }
      row.appendChild(no);
      card.appendChild(p); card.appendChild(detail);
      if (destWarn) card.appendChild(destWarn);
      card.appendChild(row);
      miniAction('confirm', 'অনুমতি দিন: "' + Logic.cleanText(opts.label || '', 60) + '"', {
        cardId: state.activeCardId,
        tier: opts.tier || 'yellow',
        allowSessionApprove: opts.allowSessionApprove === true
      }, false);
    }, 60000);
  }

  /* ---------- handover auto-resume ----------
   * Baseline (boolean/count signals only) is taken before the
   * user takes over. The content script watches with a
   * MutationObserver + URL listeners + 1s polling; this panel
   * adds a 1s polling fallback (tab URL + silence check, then
   * a fresh snapshot) so a navigation that kills the content
   * watcher is still caught. Auto-continue needs confidence
   * >= 0.85 (payment >= 0.95) held stable, then a re-snapshot
   * + goal check here — a content message alone never resumes
   * the run. The "আমি শেষ করেছি" Done button is always shown
   * but also verifies before continuing. Timeout never
   * auto-advances. */
  function handoverCleanup(h) {
    if (!h) return;
    if (h.pollTimer) clearInterval(h.pollTimer);
    h.pollTimer = null;
    if (h.tabId != null && api.tabs && api.tabs.sendMessage) {
      try {
        var p = api.tabs.sendMessage(h.tabId,
          { type: 'handover-watch-stop' });
        if (p && p.catch) p.catch(function () {});
      } catch (e) {}
    }
    if (state.handover === h) state.handover = null;
  }
  function handoverStatus(h, evaluation) {
    if (!h || state.handover !== h || !evaluation) return;
    h.lastEvaluation = evaluation;
    if (h.statusEl) {
      h.statusEl.textContent = evaluation.reasonBn +
        ' (নিশ্চয়তা ' + Math.round(evaluation.confidence * 100) + '%)';
    }
    if (evaluation.decisionKey !== h.lastStatusKey) {
      h.lastStatusKey = evaluation.decisionKey;
      log(evaluation.reasonBn, 'step');
      miniAction('pause', evaluation.reasonBn +
        ' শেষ হলে "আমি শেষ করেছি" চাপুন।', null, false);
    }
  }
  function handoverStartContentWatch(h) {
    if (h.tabId == null) return;
    sendToTab(h.tabId, {
      type: 'handover-watch-start', watchId: h.id,
      baseline: h.baseline
    }).catch(function () {});
  }
  async function verifyHandover(userDone, source) {
    var h = state.handover;
    if (!h || h.verifying || !state.pauseCardOpen) return false;
    h.verifying = true;
    try {
      var snapRes = await sendToTab(h.tabId, { type: 'snapshot' })
        .catch(function () { return null; });
      if (state.handover !== h) return false;
      if (!snapRes || !snapRes.ok || !snapRes.snapshot) {
        log('যাচাই করা যাচ্ছে না — পেজটা পড়া যাচ্ছে না, তাই এগোচ্ছি না। ' +
          'পেজটা ঠিক হলে আবার "আমি শেষ করেছি" চাপুন।', 'err');
        miniAction('pause', 'যাচাই করা যাচ্ছে না — পেজটা পড়া যাচ্ছে না।',
          null, false);
        return false;
      }
      var snapshot = snapRes.snapshot;
      /* Goal + domain check on the fresh snapshot before any
       * continue: a redirect outside the allowlist or a goal
       * change mid-handover never auto-advances. */
      if (snapshot.url &&
          !Logic.domainAllowed(snapshot.url, state.allowedDomains)) {
        log('পেজটা অনুমোদিত তালিকার বাইরের ডোমেইনে গেছে — এগোচ্ছি না: ' +
          Logic.originOf(snapshot.url), 'err');
        return false;
      }
      if (Logic.hashString(String(h.goal || '')) !== h.baseline.goalHash) {
        log('কাজের লক্ষ্য বদলে গেছে — যাচাই ছাড়া এগোচ্ছি না।', 'err');
        return false;
      }
      if (Logic.snapshotHasCustomerData(snapshot)) {
        state.customerDataTabId = h.tabId;
        clearPreviewImage();
      }
      var evaluation = Logic.evaluateHandover(h.baseline, snapshot, {
        userDone: !!userDone, elapsedMs: Date.now() - h.startedAt
      });
      handoverStatus(h, evaluation);
      var autoKey = Logic.originOf(snapshot.url || '') + '|' +
        evaluation.kind;
      if (!userDone && evaluation.decision === 'auto' &&
          !Logic.handoverAutoResumeAllowed(
            state.handoverAutoCounts[autoKey])) {
        log('একই ধাপে বারবার নিজে থেকে শুরু হয়েছে — লুপ থামাতে এবার ' +
          '"আমি শেষ করেছি" চাপলেই যাচাই করে এগোব।', 'step');
        miniAction('pause', 'লুপ থামানো হয়েছে — শেষ হলে ' +
          '"আমি শেষ করেছি" চাপুন।', null, false);
        return false;
      }
      if (!evaluation.continueAllowed) {
        if (userDone) {
          log('যাচাইয়ে এখনো শেষ বোঝা যাচ্ছে না — ' + evaluation.reasonBn,
            'step');
        }
        if (evaluation.blocking && h.baselineResets < 5) {
          /* New secret step: fresh baseline, keep waiting. */
          h.baselineResets += 1;
          h.baseline = Logic.handoverBaseline(snapshot, {
            goal: h.goal,
            reasons: Logic.classifySafety(snapshot).reasons
          });
          h.startedAt = Date.now();
          h.stability = null;
          handoverStartContentWatch(h);
          log('নতুন গোপন ধাপের জন্য আবার অপেক্ষা করছি — নিজে শেষ করুন।',
            'step');
        }
        miniAction('pause', evaluation.reasonBn +
          ' শেষ হলে "আমি শেষ করেছি" চাপুন।', null, false);
        return false;
      }
      if (!userDone && evaluation.decision === 'auto') {
        state.handoverAutoCounts[autoKey] =
          (state.handoverAutoCounts[autoKey] || 0) + 1;
      }
      state.lastHandoverEvaluation = evaluation;
      log(evaluation.paymentUncertain
        ? 'পেমেন্ট নিশ্চিত নয় — আবার পেমেন্ট না করে অবস্থা যাচাই করে এগোচ্ছি।'
        : 'ধাপটা শেষ যাচাই হয়েছে (' +
          Math.round(evaluation.confidence * 100) +
          '%) — আবার শুরু করছি।', 'step');
      var resolve = state.cardResolve;
      handoverCleanup(h);
      if (resolve) {
        resolve({ resumed: true, evaluation: evaluation,
          auto: !userDone && evaluation.decision === 'auto',
          source: source || '' }, true);
      }
      return true;
    } finally {
      if (state.handover === h) h.verifying = false;
    }
  }
  function handoverPollTick(h) {
    if (state.handover !== h || !state.pauseCardOpen) return;
    var check = function (tab) {
      if (state.handover !== h) return;
      var url = tab && tab.url ? tab.url : '';
      var urlChanged = url && h.lastUrl && url !== h.lastUrl;
      if (url) h.lastUrl = url;
      var silent = Date.now() - h.lastContentSignalAt > 3000;
      if (!urlChanged && !silent) return;
      /* Navigation or a dead content watcher: fresh snapshot,
       * evaluate, stability-track, restart the watcher. */
      sendToTab(h.tabId, { type: 'snapshot' }).then(function (res) {
        if (state.handover !== h || !res || !res.ok || !res.snapshot) return;
        h.lastContentSignalAt = Date.now();
        var evaluation = Logic.evaluateHandover(h.baseline, res.snapshot, {
          elapsedMs: Date.now() - h.startedAt
        });
        handoverStatus(h, evaluation);
        h.stability = Logic.handoverStability(
          h.stability, evaluation, Date.now());
        if (evaluation.decision === 'auto' && h.stability.stable) {
          verifyHandover(false, 'poll');
        } else if (silent) {
          handoverStartContentWatch(h);
        }
      }).catch(function () {});
    };
    if (api.tabs && api.tabs.get) {
      tabOp(api.tabs.get(h.tabId), 'tabs.get')
        .then(check).catch(function () { check(null); });
    } else {
      check(null);
    }
  }

  function pauseCard(reasons, ctx) {
    ctx = ctx || {};
    state.cardKind = 'pause';
    state.pauseExtendsDeadline = true;
    /* Baseline BEFORE handover: boolean/count signals only. */
    var baseline = ctx.snapshot
      ? Logic.handoverBaseline(ctx.snapshot, {
          goal: ctx.goal || '', reasons: reasons, kinds: ctx.kinds })
      : null;
    var h = null;
    if (baseline && ctx.tabId != null) {
      state.handoverSeq += 1;
      h = {
        id: state.handoverSeq, tabId: ctx.tabId, goal: ctx.goal || '',
        baseline: baseline, startedAt: Date.now(),
        lastContentSignalAt: Date.now(),
        lastUrl: ctx.snapshot.url || '', lastStatusKey: '',
        lastEvaluation: null, stability: null, verifying: false,
        baselineResets: 0, pollTimer: null, statusEl: null
      };
      state.handover = h;
    }
    var shown = showCard(function (card, done) {
      var p = document.createElement('p');
      p.textContent = 'এই ধাপটা আপনি নিজে করুন — পেজে পাসওয়ার্ড / যাচাইকরণ কোড / কার্ড / CAPTCHA / আপলোড আছে। ' +
        'এজেন্ট গোপন ঘরে লিখবে না, পেমেন্ট নিজে সাবমিটও করবে না। কাজের পেজটাই সামনে থাকবে — ' +
        'ধাপটা শেষ হলে এজেন্ট নিজে থেকেই বুঝে আবার শুরু করবে; না বুঝলে "আমি শেষ করেছি" চাপুন, যাচাই করে তারপর এগোবে।';
      var status = document.createElement('p');
      status.textContent = 'শেষ হওয়ার লক্ষণ দেখছি…';
      if (h) h.statusEl = status;
      var row = document.createElement('div');
      row.className = 'row';
      var resume = document.createElement('button');
      resume.type = 'button'; resume.textContent = 'আমি শেষ করেছি';
      var stop = document.createElement('button');
      stop.type = 'button'; stop.textContent = 'থামুন';
      resume.addEventListener('click', function () {
        if (h) verifyHandover(true, 'done-button');
        else done(true, true);
      });
      stop.addEventListener('click', function () { done(false, true); });
      row.appendChild(resume); row.appendChild(stop);
      card.appendChild(p); card.appendChild(status); card.appendChild(row);
    }, 15 * 60 * 1000);
    if (h) {
      handoverStartContentWatch(h);
      /* Polling fallback in the 0.5-1.5s band. */
      h.pollTimer = setInterval(function () { handoverPollTick(h); },
        Logic.HANDOVER_POLL_MS);
    }
    return shown.then(function (value) {
      if (h) handoverCleanup(h);
      state.pauseExtendsDeadline = false;
      state.pauseCardOpen = false;
      return value;
    }, function (err) {
      if (h) handoverCleanup(h);
      state.pauseExtendsDeadline = false;
      throw err;
    });
  }

  /* ---------- mid-run interrupt + mini overlay drive ----------
   * Voice/text during a run never starts a duplicate run: it is
   * classified (Logic.classifyInterrupt) and applied through the
   * pure state machine (Logic.interruptTransition). Stop/pause/
   * correction queue while a click/type is executing or a
   * confirmation/payment gate is open, and apply at the next step
   * boundary inside run(). The mini overlay is shown for the whole
   * run (mic always available) with live step updates. */
  function miniSend(type, text, collapse) {
    /* Remember visible/collapsed/text first: after a navigation
     * wipes the content script, the resend restores this state. */
    var remembered = Fix.miniStateAfterSend({
      visible: state.miniVisible, collapsed: state.miniCollapsed,
      text: state.miniText, userHidden: state.miniUserHidden
    }, type, text, collapse);
    state.miniVisible = remembered.visible;
    state.miniCollapsed = remembered.collapsed;
    state.miniText = remembered.text;
    state.miniUserHidden = remembered.userHidden;
    if (state.lastTabId == null || !api.tabs || !api.tabs.sendMessage) return;
    var msg = { type: type, collapsed: state.miniCollapsed };
    if (text != null) msg.text = String(text).slice(0, 300);
    if (collapse) msg.collapse = true;
    if (state.miniActionMode && state.miniActionMode !== 'none') {
      msg.mode = state.miniActionMode;
      msg.actionMeta = state.miniActionMeta || null;
    }
    deliverMini(state.lastTabId, msg, false);
  }
  function miniAction(mode, text, meta, collapse) {
    state.miniActionMode = mode || 'none';
    state.miniActionMeta = meta || null;
    if (typeof collapse === 'boolean') state.miniCollapsed = collapse;
    if (text != null) state.miniText = String(text).slice(0, 300);
    if (mode === 'pause' || mode === 'confirm' || mode === 'stopped') {
      state.miniVisible = true;
      state.miniUserHidden = false;
    }
    if (state.lastTabId == null || !api.tabs || !api.tabs.sendMessage) return;
    var msg = {
      type: 'mini-action',
      mode: state.miniActionMode,
      actionMeta: state.miniActionMeta,
      collapsed: typeof collapse === 'boolean' ? collapse : state.miniCollapsed
    };
    if (text != null) msg.text = String(text).slice(0, 300);
    deliverMini(state.lastTabId, msg, false);
  }
  /* Deliver to the work tab; no receiver (fresh navigation / new
   * tab without the content script) injects logic+content once
   * and resends — never into a restricted (store/system) tab. */
  function notifyMiniDead() {
    if (state.miniDeadNotified) return;
    state.miniDeadNotified = true;
    log('পেজের মিনি বোতামটা পৌঁছানো যায়নি — সেটা এখন মৃত, ' +
      'চাপলে কিছু হবে না। কাজ এই প্যানেল থেকেই চলবে/থামবে; ' +
      'পেজটা সাধারণ ওয়েব পেজ হলে রিলোড করে আবার শুরু করুন।', 'err');
    if (state.running) {
      setStatus('মিনি বোতাম মৃত — প্যানেল থেকে নির্দেশ দিন');
    }
  }
  function deliverMini(tabId, msg, retried) {
    var sent;
    try {
      sent = Promise.resolve(api.tabs.sendMessage(tabId, msg));
    } catch (e) { sent = Promise.reject(e); }
    sent.then(function () {
      state.miniDeadNotified = false;
    }).catch(function (err) {
      if (msg.type === 'mini-hide') return;
      if (retried || !isNoReceiverError(err) ||
          !api.scripting || !api.scripting.executeScript) {
        notifyMiniDead();
        return;
      }
      var inject = state.miniInjecting[tabId];
      if (!inject) {
        inject = Promise.resolve(api.tabs.get(tabId))
          .then(function (tab) {
            if (!tab || !Logic.isWebTab(tab) ||
                Logic.isRestrictedTabUrl(tab.url)) return false;
            return Promise.resolve(api.scripting.executeScript(
              { target: { tabId: tabId },
                files: ['logic.js', 'content.js'] }))
              .then(function () { return true; });
          })
          .catch(function () { return false; })
          .then(function (ok) {
            delete state.miniInjecting[tabId];
            return ok;
          });
        state.miniInjecting[tabId] = inject;
      }
      inject.then(function (ok) {
        if (ok) deliverMini(tabId, msg, true);
        else notifyMiniDead();
      });
    });
  }
  function miniStep(text, collapse) { miniSend('mini-step', text, collapse); }
  /* Page finished loading (click navigation, back, redirect):
   * the old content script is gone, so resend mini-show with the
   * remembered collapse/expand state (user-hidden stays hidden). */
  if (api.tabs && api.tabs.onUpdated &&
      api.tabs.onUpdated.addListener) {
    api.tabs.onUpdated.addListener(function (tabId, changeInfo) {
      if (!changeInfo || changeInfo.status !== 'complete') return;
      if (tabId !== state.lastTabId && tabId !== state.pinnedTabId) return;
      if (!state.miniVisible || state.miniUserHidden) return;
      state.lastTabId = tabId;
      miniSend('mini-show', state.miniText, state.miniCollapsed);
    });
  }

  /* Panel closing kills the run loop living here: hide the
   * mini overlay best-effort so no dead buttons are left on
   * the page. If this cannot land, the reopened panel reports
   * the dead mini in Bengali (restoreRunState) and hides it. */
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('pagehide', function () {
      if (state.lastTabId == null || !api.tabs ||
          !api.tabs.sendMessage) return;
      try {
        var p = api.tabs.sendMessage(state.lastTabId,
          { type: 'mini-hide' });
        if (p && p.catch) p.catch(function () {});
      } catch (e) { /* reopen feedback covers a dead mini */ }
      hideCursor();
    });
  }

  /* One-tap Bengali choice for a new task mid-run (reuses the card
   * UI). Shown only at a step boundary (or after the run), never
   * over a confirmation gate. Deciding does not eat the run
   * deadline (pause extension, like the secret-step card). */
  function newTaskChoiceCard(taskText) {
    state.cardKind = 'choice';
    state.interruptCardOpen = true;
    state.pauseExtendsDeadline = true;
    var shown = showCard(function (card, done) {
      var p = document.createElement('p');
      p.textContent = 'নতুন কাজ পেয়েছি: "' +
        Logic.redactSensitiveText(taskText) + '" — আগের কাজটা এখনো ' +
        (state.interrupt.status === 'paused' ? 'বিরতিতে' : 'চলছে') +
        (state.interrupt.queuedTask
          ? ' (সারিতে আগের একটা কাজ আছে — সেটা রাখা হবে, মুছে যাবে না)' : '') +
        '। কী করব?';
      var row = document.createElement('div');
      row.className = 'row';
      Logic.INTERRUPT_CHOICES.forEach(function (choice) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = choice.label;
        btn.addEventListener('click', function () { done(choice.id, true); });
        row.appendChild(btn);
      });
      card.appendChild(p); card.appendChild(row);
    }, 5 * 60 * 1000);
    return shown.then(function (value) {
      state.interruptCardOpen = false;
      state.pauseExtendsDeadline = false;
      return value || 'cancel';
    }, function (err) {
      state.interruptCardOpen = false;
      state.pauseExtendsDeadline = false;
      throw err;
    });
  }

  /* Apply a resolved new-task choice. Returns true when the
   * current run must stop (replace) — only ever called at a step
   * boundary or after the run, so the stop is a safe one. */
  function applyNewTaskChoice(taskText, choice) {
    var existingQueued = state.interrupt.queuedTask;
    var res = Logic.interruptTransition(state.interrupt,
      { intent: 'new-task', text: taskText, choice: choice });
    state.interrupt = res.state;
    /* Queued-task overwrite guard: a task already in the queue
     * is never replaced silently. Queue choice keeps order
     * (existing first, new behind it in the list); replace
     * runs the new task next and keeps the existing one after. */
    if (existingQueued && existingQueued !== taskText &&
        (choice === 'queue' || choice === 'replace')) {
      if (choice === 'queue') {
        state.interrupt.queuedTask = existingQueued;
        state.taskQueue =
          Fix.enqueueTaskList(state.taskQueue, taskText).list;
      } else {
        state.taskQueue =
          Fix.enqueueTaskList(state.taskQueue, existingQueued).list;
      }
      log('সারিতে আগের কাজটাও রাখা হয়েছে — কোনোটাই মুছে যাবে না (' +
        'মোট সারিতে ' + (1 + state.taskQueue.length) + 'টি)।', 'step');
    }
    if (choice === 'queue') {
      log('নতুন কাজ সারিতে রাখলাম — আগেরটা শেষ হলেই নিজে শুরু হবে: "' +
        Logic.redactSensitiveText(taskText) + '"', 'step');
      miniStep('নতুন কাজ সারিতে আছে — আগেরটা শেষ হলেই শুরু হবে');
    } else if (choice === 'replace') {
      log('আগের কাজটা ধাপের সীমানায় থামিয়ে নতুনটা শুরু করছি: "' +
        Logic.redactSensitiveText(taskText) + '"', 'step');
      miniStep('আগেরটা থামিয়ে নতুন কাজ শুরু হচ্ছে…');
      state.stopRequested = true;
      if (state.abort) state.abort.abort();
      return true;
    } else {
      log('নতুন কাজটা বাতিল করলাম — আগেরটাই চলবে।', 'step');
      miniStep(state.interrupt.lastStepText || 'আগের কাজটাই চলছে');
    }
    return false;
  }

  /* The single interrupt entry point for panel text, panel mic,
   * Gemini Live transcript, mini-overlay mic and mini stop. */
  function handleInterrupt(rawText, source) {
    var text = Logic.cleanText(rawText || '', 300);
    if (!text || !state.running) return false;
    var classified = Logic.classifyInterrupt(text, state.interrupt);
    /* Secret-step pause card: the work page is in front, so
     * "আবার শুরু" by voice/text/mini-mic answers the card
     * directly instead of queueing behind the gate. */
    if (state.pauseCardOpen && state.cardResolve &&
        classified.intent === 'resume') {
      if (state.handover) {
        log('গোপন ধাপ শেষ বললেন — যাচাই করে আবার শুরু করছি।', 'step');
        verifyHandover(true, 'voice-done');
      } else {
        log('গোপন ধাপ শেষ — আবার শুরু করছি, কাজের পেজেই থাকুন।', 'step');
        state.cardResolve(true, true);
      }
      return true;
    }
    if (classified.intent === 'new-task' &&
        (state.interruptCardOpen || state.interrupt.awaitingNewTask)) {
      /* A choice is already pending: append, never overwrite
       * the awaiting task. Its card comes after this one. */
      var enq = Fix.enqueueTaskList(state.pendingNewTasks, text);
      state.pendingNewTasks = enq.list;
      log(enq.added
        ? 'আরেকটা নতুন কাজ পেয়েছি — আগের সিদ্ধান্তের পর এটার ' +
          'ব্যাপারে জিজ্ঞেস করব, কোনোটাই হারাবে না: "' +
          Logic.redactSensitiveText(text) + '"'
        : 'এই কাজটা ইতিমধ্যে সারিতে আছে।', 'me');
      miniStep('নতুন কাজ সারিতে রাখলাম');
      return true;
    }
    var res = Logic.interruptTransition(state.interrupt, classified);
    state.interrupt = res.state;
    var queuedNote = 'নির্দেশটা পেয়েছি — চলমান ক্লিক/লেখা বা ' +
      'নিশ্চিতকরণ শেষ হলেই ধাপের সীমানায় প্রয়োগ হবে, মাঝপথে নয়।';
    switch (classified.intent) {
      case 'stop':
        stopLiveVoice('থামার নির্দেশ পেয়েছি — Live বন্ধ');
        /* থামো dismisses an open gate card at once with its
         * safe value (confirm/pause/permission = না/থামুন,
         * new-task choice = বাতিল): a clickable card must not
         * stay up behind a queued stop. The queued stop still
         * applies at the step boundary before any execution. */
        var dismissal = Fix.gateStopDismissal({
          cardOpen: !!state.cardResolve,
          interruptCardOpen: state.interruptCardOpen
        });
        if (dismissal !== null && state.cardResolve) {
          state.cardResolve(dismissal);
          log('থামার নির্দেশে নিশ্চিতকরণের কার্ডটা নিরাপদভাবে বন্ধ করা হলো।', 'step');
        }
        if (res.action === 'queued') {
          log('থামার নির্দেশ কিউতে আছে। ' + queuedNote, 'step');
          miniStep('থামার নির্দেশ পেয়েছি — এই ধাপ শেষেই থামব');
        } else {
          /* Safe stop: no content 'stop' message and no card
           * resolve — nothing is executing or gated right now, the
           * loop sees stopRequested at its next check. */
          state.stopRequested = true;
          if (state.abort) state.abort.abort();
          /* Choice card already dismissed as 'cancel' above. */
          log('থামানো হচ্ছে — ধাপের সীমানায় থামব।' +
            (state.interrupt.queuedTask
              ? ' সারিতে থাকা কাজটা এরপর শুরু হবে।' : ''), 'step');
          miniStep('থামানো হচ্ছে…');
        }
        break;
      case 'pause':
        if (res.action === 'queued') {
          log('বিরতির নির্দেশ কিউতে আছে। ' + queuedNote, 'step');
          miniStep('বিরতির নির্দেশ পেয়েছি — এই ধাপ শেষেই বিরতি');
        } else if (res.action === 'pause') {
          log('বিরতি নিলাম — এই পেজেই "আবার শুরু" চাপলে বা বললে এগোব।', 'step');
          setStatus('বিরতিতে আছে — "আবার শুরু" চাপুন/বলুন/লিখুন');
          setWorking('paused');
          miniAction('pause', 'বিরতিতে আছে — নিচের "আবার শুরু" চাপুন বা বলুন', null, false);
        } else {
          log('কাজটা ইতিমধ্যে বিরতিতে আছে।', 'step');
        }
        break;
      case 'resume':
        if (res.action === 'resume') {
          log('আবার শুরু করছি।', 'step');
          setStatus('চলছে… থামাতে "থামো" বলুন/লিখুন');
          setWorking('working');
          miniAction('none', 'আবার শুরু হচ্ছে…', null, state.miniCollapsed);
        } else {
          log('কাজটা চলছেই — বিরতিতে নেই।', 'step');
        }
        break;
      case 'correction':
        log('সংশোধন পেয়েছি: "' +
          Logic.redactSensitiveText(classified.correction || text) +
          '" — পরের ধাপ নতুন করে ভেবে এই অনুযায়ী করব।', 'me');
        miniStep('সংশোধন পেয়েছি — পরের ধাপ বদলে করছি');
        break;
      case 'progress':
        log(res.progressText || 'কাজ চলছে।', 'step');
        miniStep(res.progressText || 'কাজ চলছে…');
        break;
      case 'new-task':
        log('নতুন কাজ পেয়েছি: "' + Logic.redactSensitiveText(text) +
          '" — এই ধাপ শেষ হলেই জিজ্ঞেস করছি আগেরটা থামাব, ' +
          'সারিতে রাখব, নাকি বাতিল করব।', 'me');
        miniStep('নতুন কাজ পেয়েছি — এই ধাপ শেষে জিজ্ঞেস করছি');
        break;
      default:
        break;
    }
    return true;
  }

  /* After a run ends (lease released): an unresolved new task gets
   * its choice card, then a queued task auto-starts through the
   * normal Start path — fresh lease, so still one run at a time. */
  async function drainQueuedTask() {
    if (state.drainingQueue || state.running) return;
    if (!state.interrupt.queuedTask && !state.interrupt.awaitingNewTask &&
        !state.taskQueue.length && !state.pendingNewTasks.length) return;
    state.drainingQueue = true;
    try {
      if (!state.interrupt.queuedTask && !state.interrupt.awaitingNewTask &&
          state.taskQueue.length) {
        state.interrupt.queuedTask = state.taskQueue.shift();
      }
      if (!state.interrupt.queuedTask && !state.interrupt.awaitingNewTask &&
          state.pendingNewTasks.length) {
        state.interrupt.awaitingNewTask = state.pendingNewTasks.shift();
      }
      if (!state.interrupt.queuedTask && state.interrupt.awaitingNewTask) {
        var task = state.interrupt.awaitingNewTask;
        var choice = await newTaskChoiceCard(task);
        state.interrupt.awaitingNewTask = null;
        if (choice === 'cancel') {
          log('নতুন কাজটা বাতিল করলাম।', 'step');
          /* Next queued/pending task still gets its turn. */
          state.drainingQueue = false;
          return drainQueuedTask();
        }
        state.interrupt.queuedTask = task;
      }
      var next = state.interrupt.queuedTask;
      if (!next || state.running) return;
      /* One auto-start attempt per queued task: if setup/lease
       * failed, do not loop retrying — the goal box holds the task
       * for a manual Start. run() clears the mark when a run
       * actually begins. */
      if (state.drainAttemptedFor === next) {
        log('সারির কাজটা নিজে শুরু হয়নি — ঘরে বসানো আছে, ' +
          'প্রস্তুত হলে "শুরু করুন" চাপুন।', 'err');
        return;
      }
      state.drainAttemptedFor = next;
      log('সারির কাজটা নিজে শুরু করছি: "' +
        Logic.redactSensitiveText(next) + '"', 'step');
      $('goal').value = next;
      var startBtn = $('start');
      if (startBtn && !startBtn.disabled) {
        state.drainStarting = true;
        try { startBtn.click(); } finally {
          state.drainStarting = false;
        }
      }
      else log('সারির কাজটা বসানো হয়েছে — প্রস্তুত হলে "শুরু করুন" চাপুন।', 'step');
    } finally {
      state.drainingQueue = false;
    }
  }

  /* ---------- tab / content ---------- */

  /* Which tab will the agent work on? The tab captured when the user
   * tapped the extension action, else the most recently activated web
   * tab (tracked by background; Firefox Android has no lastAccessed),
   * else the active tab. Our own panel-as-tab is excluded. */
  function withTimeout(promise, ms, label) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = setTimeout(function () {
        if (!settled) { settled = true; reject(new Error('timeout:' + (label || 'op'))); }
      }, ms);
      Promise.resolve(promise).then(function (v) {
        if (!settled) { settled = true; clearTimeout(timer); resolve(v); }
      }, function (e) {
        if (!settled) { settled = true; clearTimeout(timer); reject(e); }
      });
    });
  }
  function opTimeoutMs(cap) {
    var ms = cap || 10000;
    if (state.running && state.deadline) {
      ms = Math.min(ms, Math.max(1, state.deadline - Date.now()));
    }
    return ms;
  }
  function tabOp(promise, label) {
    return withTimeout(promise, opTimeoutMs(10000), label);
  }

  async function pinnedTabCandidate() {
    if (state.preferredResumeTabId != null) {
      var prefId = state.preferredResumeTabId;
      state.preferredResumeTabId = null;
      try {
        var prefTab = await tabOp(api.tabs.get(prefId), 'tabs.get');
        if (prefTab && Logic.isWebTab(prefTab) && !Logic.isRestrictedTabUrl(prefTab.url)) {
          return { tab: prefTab, source: 'captured' };
        }
      } catch (e) { /* fall back to normal pinning */ }
    }
    var info = { captured: null, activatedIds: [] };
    try {
      var res = await tabOp(api.runtime.sendMessage({ type: 'get-source-tab' }), 'get-source-tab');
      if (res && res.ok) info = res;
    } catch (e) { /* background asleep: fall through to active tab */ }
    var panelTabId = null;
    try {
      var own = api.tabs.getCurrent ? await tabOp(api.tabs.getCurrent(), 'getCurrent') : null;
      if (own) panelTabId = own.id;
    } catch (e) {}
    var tabs = await tabOp(api.tabs.query({}), 'tabs.query');
    return Logic.choosePinnedTab({
      captured: info.captured, activatedIds: info.activatedIds,
      tabs: tabs, panelTabId: panelTabId
    });
  }

  function showPinned(tab, source) {
    var el = $('pinned-tab');
    if (!el) return;
    el.textContent = tab
      ? 'কাজের ট্যাব: ' + Logic.originOf(tab.url) + ' — "' +
        Logic.cleanText(tab.title || '', 60) + '"' +
        (source === 'fallback' ? ' (নিশ্চিত করা হয়নি — শুরুতে জিজ্ঞেস করা হবে)' : '')
      : 'কাজের ট্যাব: কোনো ওয়েব পেজ খোলা নেই';
    if (tab) updatePreview(tab, '');
  }

  function isNoReceiverError(e) {
    return /Receiving end does not exist|Could not establish connection|No tab with id/i
      .test(String(e && e.message || e));
  }
  function isMessageChannelClosedError(e) {
    return /message (?:port|channel) closed before a response was received/i
      .test(String(e && e.message || e));
  }

  /* Injection retry is allowed ONLY for read-only snapshot/ping and
   * only when the error proves there was no receiver. An execute is
   * NEVER blindly retried: if its reply is lost the click/type may
   * already have happened, so the run stops instead of repeating it. */
  async function sendToTab(tabId, msg, opts) {
    var cap = msg.type === 'execute' ? 30000 : 15000;
    try {
      return await withTimeout(api.tabs.sendMessage(tabId, msg), opTimeoutMs(cap), msg.type);
    } catch (e) {
      if (msg.type === 'execute') {
        /* No receiver proves the click/type never happened (content
         * script absent): safe to re-snapshot as stale. When a click/
         * submit triggers an immediate page unload while settle() is
         * waiting, Chrome closes the message port: inspect the tab
         * read-only once and treat confirmed URL transition/loading
         * as navigated without ever retrying execute. Any other
         * execute failure (incl. timeout) stays unknown outcome. */
        if (isNoReceiverError(e)) return { ok: false, stale: true, reason: 'no-receiver' };
        if (isMessageChannelClosedError(e) && opts && opts.beforeUrl && api.tabs && api.tabs.get) {
          await sleepInterruptible(250, state.deadline || (Date.now() + 2000));
          var afterTab = await tabOp(api.tabs.get(tabId), 'tabs.get').catch(function () { return null; });
          if (afterTab && Logic.isWebTab(afterTab) &&
              (afterTab.url !== opts.beforeUrl || Logic.isTabStillTransitioning(afterTab) || afterTab.status === 'loading')) {
            var settledNav = await waitForTabReady(tabId, state.deadline || (Date.now() + 8000), 6000);
            var navTab = settledNav || afterTab;
            if (navTab && Logic.isRestrictedTabUrl(navTab.url)) {
              return { ok: false, restricted: true, error: RESTRICTED_TAB_BN };
            }
            return { ok: true, change: 'navigated', url: navTab.url };
          }
        }
        return { ok: false, unknownOutcome: true, change: 'error' };
      }
      if (!isNoReceiverError(e)) throw e;
      try {
        await withTimeout(api.scripting.executeScript(
          { target: { tabId: tabId }, files: ['logic.js', 'content.js'] }),
          opTimeoutMs(15000), 'executeScript');
      } catch (injectErr) {
        /* Injection can fail for several different reasons and
         * the label must say which: only a store/system page is
         * `restricted`; the same "Cannot access contents…" wording
         * on an ordinary site is a missing host permission, a
         * file page is its own case, and an error with no URL in
         * it is honestly unknown. Logic.injectionFailureKind
         * decides from the error (and the URL inside it);
         * friendlyErrorBn already words each kind in Bengali.
         * Callers never retry/model-call from here. */
        var injectKind = Logic.injectionFailureKind(injectErr);
        if (injectKind === 'restricted') {
          return { ok: false, restricted: true,
            injectionFailureKind: injectKind,
            error: Logic.friendlyErrorBn(injectErr) };
        }
        return { ok: false, restricted: false,
          injectionFailureKind: injectKind,
          error: Logic.friendlyErrorBn(injectErr) };
      }
      return withTimeout(api.tabs.sendMessage(tabId, msg), opTimeoutMs(cap), msg.type);
    }
  }

  var RESTRICTED_TAB_BN = 'এই পেজে এজেন্ট কাজ করতে পারে না — এটা ব্রাউজারের ' +
    'স্টোর/সিস্টেম পেজ, এখানে কোনো এক্সটেনশনই ঢুকতে পারে না। সাধারণ ' +
    'ওয়েবসাইটের ট্যাব খুলুন, অথবা "ফেসবুক চালাও"-এর মতো করে বলুন, ' +
    'নতুন ট্যাবে খুলে দেব।';

  /* Bring the work tab to the front so the user sees the work and
   * the panel does not cover it. Best effort: a closed tab is
   * reported by the loop itself. */
  async function activateWorkTab(tabId) {
    if (tabId == null || !api.tabs || !api.tabs.update) return;
    try {
      var tab = await tabOp(api.tabs.update(tabId, { active: true }), 'tabs.update');
      if (!tab && api.tabs.get) {
        tab = await tabOp(api.tabs.get(tabId), 'tabs.get').catch(function () { return null; });
      }
      var wid = tab && tab.windowId != null ? tab.windowId : null;
      if (wid != null && api.windows && api.windows.update) {
        await Promise.resolve(
          api.windows.update(wid, { focused: true }))
          .catch(function () {});
      }
    } catch (e) { /* loop reports a dead tab in Bengali */ }
  }

  /* After navigateWorkTab (in place or a brand-new tab) the new
   * page has no mini overlay yet: resend mini-show now (injecting
   * if needed) and again on load-complete via tabs.onUpdated,
   * preserving the remembered collapse/expand state. */
  function resendMiniAfterNavigate() {
    if (!state.miniVisible || state.miniUserHidden) return;
    miniSend('mini-show', state.miniText, state.miniCollapsed);
  }

  async function waitForTabReady(tabId, deadline, maxMs) {
    if (tabId == null || !api || !api.tabs || !api.tabs.get) return null;
    var cap = Math.min(maxMs || 10000, Math.max(0, deadline - Date.now()));
    var end = Date.now() + cap;
    var latest = null;
    while (!state.stopRequested) {
      latest = await tabOp(api.tabs.get(tabId), 'tabs.get').catch(function () { return null; });
      if (!latest) return null;
      var transitioning = Logic.isTabStillTransitioning(latest);
      var readyWeb = Logic.isWebTab(latest) && !Logic.isRestrictedTabUrl(latest.url);
      if (!transitioning && (latest.status === 'complete' || (readyWeb && Date.now() >= end))) {
        return latest;
      }
      if (!transitioning && !readyWeb && latest.status !== 'loading') {
        return latest;
      }
      if (Date.now() >= end) return latest;
      await sleepInterruptible(250, Math.min(end, deadline));
    }
    return latest;
  }

  /* Navigate the work tab. From a restricted (store/system) tab —
   * or with no pinned tab at all — the destination opens in a NEW
   * active tab and becomes the pinned work tab; the restricted
   * page is never scripted or replaced. A normal tab is updated
   * in place and brought to the front. */
  async function navigateWorkTab(tab, url) {
    /* Last-line guard for every caller: a disallowed destination
     * is never navigated to, even if a caller forgot the
     * confirmationDecision domain check. */
    if (!Logic.domainAllowed(url, state.allowedDomains)) {
      throw new Error('domain-not-allowed');
    }
    if (!tab || Logic.isRestrictedTabUrl(tab.url) || !Logic.isWebTab(tab)) {
      var created = await tabOp(api.tabs.create({ url: url, active: true }),
        'tabs.create');
      var newTab = created && created.id != null ? created
        : { id: null, url: url, title: '' };
      if (newTab.id != null) {
        state.pinnedTabId = newTab.id;
        state.lastTabId = newTab.id;
        showPinned(newTab, 'created');
      }
      resendMiniAfterNavigate();
      return { tab: newTab, created: true };
    }
    var updated = await tabOp(api.tabs.update(tab.id, { url: url, active: true }),
      'tabs.update');
    var destTab = updated && updated.id != null ? updated
      : { id: tab.id, url: url, title: tab.title || '' };
    state.pinnedTabId = destTab.id;
    state.lastTabId = destTab.id;
    showPinned(destTab, state.pinnedSource);
    resendMiniAfterNavigate();
    return { tab: destTab, created: false };
  }

  /* Best-effort: hide the visible cursor when a run ends or is stopped.
   * Direct sendMessage (no injection) — if the content script is gone,
   * there is no cursor to hide. */
  function hideCursor() {
    if (state.lastTabId == null) return;
    try {
      var p = api.tabs.sendMessage(state.lastTabId, { type: 'cursor-hide' });
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  }

  async function refreshSiteMode() {
    var tab = null;
    if (state.pinnedTabId != null) {
      tab = await tabOp(api.tabs.get(state.pinnedTabId), 'tabs.get').catch(function () { return null; });
    }
    if (!tab) {
      var cand = await pinnedTabCandidate().catch(function () { return { tab: null }; });
      tab = cand.tab;
      showPinned(tab, cand.source);
    }
    state.currentOrigin = tab ? Logic.originOf(tab.url) : '';
    $('site-origin').textContent = 'সাইট: ' + (state.currentOrigin || '—');
    var mode = Logic.siteModeFor(state.siteModes, state.currentOrigin);
    document.querySelectorAll('[data-mode]').forEach(function (btn) {
      btn.classList.toggle('mode-on', btn.dataset.mode === mode);
    });
  }

  /* Host access (<all_urls>) can be revoked / not yet granted,
   * especially on Firefox. Check before a run; request from the Start
   * click (user gesture) with Bengali guidance if refused. */
  /* Host access (<all_urls>) can be revoked / not yet granted,
   * especially on Firefox. The request must stay inside the Start
   * click's user gesture, so permissions.request is called directly
   * (no awaited contains() first — that can lose the gesture).
   * Requesting already-granted origins resolves without a prompt.
   * Any failure returns false: the agent does not run. */
  function ensureHostAccess() {
    if (!api.permissions) return Promise.resolve(false);
    var warnDenied = function () {
      log('সব সাইটে কাজ করার অনুমতি লাগবে। অনুমতির জানালা এলে "Allow/অনুমতি দিন" চাপুন — ' +
        'না দিলে এজেন্ট কোনো পেজ পড়তে পারবে না। পরে ব্রাউজারের Add-ons/Extensions সেটিংস থেকেও দেওয়া যাবে।', 'step');
    };
    /* permissions.request can reject even when access is already
     * granted (lost user gesture, some Firefox builds): the
     * contains() check is the truth then, so a granted user is
     * never told to grant again. */
    var containsFallback = function () {
      if (!api.permissions.contains) return Promise.resolve(false);
      return Promise.resolve(api.permissions.contains({ origins: ['<all_urls>'] }))
        .then(function (has) {
          if (!has) warnDenied();
          return !!has;
        })
        .catch(function () { return false; });
    };
    if (!api.permissions.request) return containsFallback();
    try {
      return Promise.resolve(api.permissions.request({ origins: ['<all_urls>'] }))
        .then(function (granted) {
          if (!granted) warnDenied();
          return !!granted;
        })
        .catch(function () { return containsFallback(); });
    } catch (e) {
      return containsFallback();
    }
  }

  /* Not granted yet: one clear tap. The button click is a fresh
   * user gesture, so permissions.request inside it can show the
   * browser's Allow window even when the Start-click request was
   * refused or lost its gesture (e.g. voice auto-start). */
  function permissionCard() {
    state.cardKind = 'permission';
    return showCard(function (card, done) {
      var p = document.createElement('p');
      p.textContent = 'সব সাইটে কাজের অনুমতি এখনো দেওয়া হয়নি। নিচের ' +
        '"অনুমতি দিন" বোতামে একবার চাপুন, তারপর ব্রাউজারের জানালায় ' +
        '"Allow/অনুমতি দিন" চাপুন — তাহলেই কাজ শুরু হবে।';
      var row = document.createElement('div');
      row.className = 'row';
      var yes = document.createElement('button');
      yes.type = 'button'; yes.textContent = 'অনুমতি দিন';
      var no = document.createElement('button');
      no.type = 'button'; no.textContent = 'এখন না';
      yes.addEventListener('click', async function () {
        yes.disabled = true;
        done(await ensureHostAccess(), true);
      });
      no.addEventListener('click', function () { done(false, true); });
      row.appendChild(yes); row.appendChild(no);
      card.appendChild(p); card.appendChild(row);
    }, 60000);
  }

  /* ---------- model call with failover ---------- */

  async function callLane(lane, messages, jsonMode, deadline, keyOverride, useSchema) {
    var req = Logic.buildModelRequest(lane, messages, {
      jsonMode: jsonMode,
      jsonSchema: !!useSchema
    });
    var controller = new AbortController();
    state.abort = controller;
    var timeout = Logic.modelTimeoutMs(deadline, Date.now(), 20000);
    if (timeout <= 0) return { ok: false, status: 0, deadline: true };
    var timer = setTimeout(function () { controller.abort(); }, timeout);
    var stopCheck = setInterval(function () {
      if (state.stopRequested || Date.now() >= deadline) controller.abort();
    }, 200);
    try {
      var res = await fetch(req.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + (keyOverride || lane.key)
        },
        body: JSON.stringify(req.body),
        /* A redirect must never carry the key to another origin. */
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: controller.signal
      });
      var data = await res.json().catch(function () { return null; });
      if (!res.ok) return { ok: false, status: res.status };
      var content = data && data.choices && data.choices[0] &&
        data.choices[0].message && data.choices[0].message.content;
      if (Array.isArray(content)) {
        content = content.map(function (part) {
          if (typeof part === 'string') return part;
          if (part && typeof part.text === 'string') return part.text;
          return '';
        }).join('');
      }
      if (typeof content !== 'string') return { ok: false, status: 502 };
      return { ok: true, content: content };
    } catch (e) {
      return { ok: false, status: 0, aborted: state.stopRequested,
        deadline: Date.now() >= deadline };
    } finally {
      clearTimeout(timer);
      clearInterval(stopCheck);
    }
  }

  /* Rotation with a hard budget: at most MAX_MODEL_ATTEMPTS model
   * calls per ask and MAX_KEYS_PER_LANE_PER_ASK keys per lane, so a
   * failing provider cannot burn the whole key pool step after step.
   * Auth/rate errors (401/403/429) cool down that KEY and may try the
   * next key; every other failure (400/404/422/5xx/network/bad JSON)
   * is a lane/model problem — the lane is cooled down and skipped
   * instead of trying each of its keys. 402/409/413 stop the ask
   * but persist a cooldown (decision.cooldownMs floor), so the
   * same dead key/lane is not retried first on every ask. Uses the
   * run's settings snapshot, never a mid-run DOM re-read. */
  async function askModel(messages, deadline) {
    var serverRes = await askServerLane(messages, deadline);
    if (serverRes) return serverRes;
    if (state.stopRequested) return { ok: false, error: 'stopped' };
    if (state.serverPairingId) {
      log('সার্ভার ফ্রি লেন সাড়া দেয়নি — নিজের চাবির লেনে যাচ্ছি।', 'step');
    }
    var lanes = state.runSettings ? state.runSettings.lanes : state.lanes;
    if (!state.runSettings) readLanesFromDom();
    var entries = Logic.laneKeyOrder(lanes, Date.now(), state.cooldowns);
    if (!entries.length) return { ok: false, error: 'no-lane' };
    var lastError = 'unknown';
    var skippedLanes = {};
    var laneKeyAttempts = {};
    var attempts = 0;
    var backoff = async function () {
      /* Small pause between failover attempts: no hammering. */
      await sleepInterruptible(250, deadline);
    };
    for (var i = 0; i < entries.length; i++) {
      if (state.stopRequested) return { ok: false, error: 'stopped' };
      if (Date.now() >= deadline) return { ok: false, error: 'deadline' };
      var lane = entries[i].lane;
      var key = entries[i].key;
      var laneId = Logic.laneIdentity(lane);
      if (skippedLanes[laneId]) continue;
      if ((laneKeyAttempts[laneId] || 0) >= Fix.MAX_KEYS_PER_LANE_PER_ASK) continue;
      if (attempts >= Fix.MAX_MODEL_ATTEMPTS) break;
      laneKeyAttempts[laneId] = (laneKeyAttempts[laneId] || 0) + 1;
      attempts++;
      var wantSchema = !!state.useStrictSchema;
      var res = await callLane(lane, messages, true, deadline, key, wantSchema);
      if (state.stopRequested) return { ok: false, error: 'stopped' };
      if (res.deadline || Date.now() >= deadline) return { ok: false, error: 'deadline' };
      if (!res.ok && wantSchema && (res.status === 400 || res.status === 422) && attempts < Fix.MAX_MODEL_ATTEMPTS) {
        attempts++;
        res = await callLane(lane, messages, true, deadline, key, false);
        if (state.stopRequested) return { ok: false, error: 'stopped' };
        if (res.deadline || Date.now() >= deadline) return { ok: false, error: 'deadline' };
      }
      if (!res.ok && res.status === 400 && attempts < Fix.MAX_MODEL_ATTEMPTS) {
        attempts++;
        res = await callLane(lane, messages, false, deadline, key, false);
        if (state.stopRequested) return { ok: false, error: 'stopped' };
        if (res.deadline || Date.now() >= deadline) return { ok: false, error: 'deadline' };
      }
      if (res.ok) {
        var parsed = Logic.parseActionBatch ? Logic.parseActionBatch(res.content) : Logic.parseAction(res.content);
        if (parsed.ok) return { ok: true, action: parsed.action, actions: parsed.actions || [parsed.action], laneName: lane.name };
        if (attempts >= Fix.MAX_MODEL_ATTEMPTS) {
          Logic.applyKeyCooldown(state.cooldowns, lane, key, 422, Date.now());
          persistCooldownsMerged();
          lastError = 'attempt-limit:bad-json:' + lane.name;
          break;
        }
        var trimmedRaw = Logic.redactSensitiveText(String(res.content || '').trim().slice(0, 500));
        var refsForRepair = Array.isArray(state.lastValidRefs) ? state.lastValidRefs : [];
        var repairHint = parsed.error === 'bad-ref'
          ? Logic.buildSchemaCorrectionPrompt('bad-ref', refsForRepair)
          : Logic.buildSchemaCorrectionPrompt(parsed.error, refsForRepair);
        var repair = trimmedRaw
          ? messages.concat([
              { role: 'assistant', content: trimmedRaw },
              { role: 'user', content: repairHint }
            ])
          : messages.concat([
              { role: 'user', content: repairHint }
            ]);
        attempts++;
        var res2 = await callLane(lane, repair, parsed.error !== 'no-json', deadline, key, false);
        if (state.stopRequested) return { ok: false, error: 'stopped' };
        if (res2.deadline || Date.now() >= deadline) return { ok: false, error: 'deadline' };
        if (res2.ok) {
          var parsed2 = Logic.parseActionBatch ? Logic.parseActionBatch(res2.content) : Logic.parseAction(res2.content);
          if (parsed2.ok) return { ok: true, action: parsed2.action, actions: parsed2.actions || [parsed2.action], laneName: lane.name };
          Logic.applyKeyCooldown(state.cooldowns, lane, key, 422, Date.now());
          lastError = 'bad-json:' + lane.name;
        } else {
          /* Repair failure: only auth/credit/rate cools the key;
           * a transient repair failure burns nothing. */
          if (Fix.shouldCooldownKey(res2.status)) {
            Logic.applyKeyCooldown(state.cooldowns, lane, key, res2.status || 422, Date.now());
          }
          lastError = 'http-' + res2.status + ':' + lane.name;
        }
        /* Bad JSON is a model problem, not a key problem: cool the
         * lane down and move to the next lane, do not burn its keys. */
        Logic.applyCooldown(state.cooldowns, lane, 422, Date.now());
        skippedLanes[laneId] = 1;
        persistCooldownsMerged();
        log('লেন ' + lane.name + ' ঠিক JSON দিচ্ছে না, পরের লেন চেষ্টা করছি।', 'step');
        if (attempts >= Fix.MAX_MODEL_ATTEMPTS) {
          lastError = 'attempt-limit:' + lastError;
          break;
        }
        await backoff();
        continue;
      }
      lastError = 'http-' + res.status + ':' + lane.name;
      var decision = Fix.failoverDecision({
        status: res.status, kind: 'http', attempts: attempts,
        laneKeyAttempts: laneKeyAttempts[laneId]
      });
      if (decision.transient) {
        log('লেন ' + lane.name + ' সাময়িক সমস্যা (' +
          (res.status || 'নেটওয়ার্ক') + ') — চাবি/লেনে কোনো ' +
          'কুলডাউন বসানো হলো না, পরের লেন চেষ্টা করছি।', 'step');
      } else if (decision.cooldown === 'key') {
        Logic.applyKeyCooldown(state.cooldowns, lane, key, res.status, Date.now());
        if (decision.cooldownMs) {
          /* Floor (402): Logic's 15 s default would expire before
           * the next ask, so the dead key would retry every time. */
          var keyId = Logic.keyIdentity(lane, key);
          state.cooldowns[keyId] = Math.max(state.cooldowns[keyId] || 0,
            Date.now() + decision.cooldownMs);
        }
        log('লেন ' + lane.name + ' চাবি ' + Logic.maskKey(key) +
          ' এখন কাজ করছে না (' + res.status + ')' +
          (decision.action === 'stop'
            ? ' — থামলাম, এই চাবি কিছুক্ষণ আর চেষ্টা করা হবে না।'
            : ', পরের চাবি চেষ্টা করছি।'), 'step');
      } else if (decision.cooldown === 'lane') {
        Logic.applyCooldown(state.cooldowns, lane, res.status, Date.now());
        if (decision.cooldownMs) {
          /* Floor (409/413): see the 402 note above. */
          state.cooldowns[laneId] = Math.max(state.cooldowns[laneId] || 0,
            Date.now() + decision.cooldownMs);
        }
        log('লেন ' + lane.name + ' এখন কাজ করছে না (' + (res.status || 'নেটওয়ার্ক') + ')' +
          (decision.action === 'stop'
            ? ' — থামলাম, এই লেন কিছুক্ষণ আর চেষ্টা করা হবে না।'
            : ', পরের লেন চেষ্টা করছি।'), 'step');
      }
      if (decision.cooldown !== 'none' && !decision.transient) {
        persistCooldownsMerged();
      }
      if (decision.action === 'stop') {
        return { ok: false, error: decision.reason === 'attempt-limit'
          ? 'attempt-limit:' + lastError : lastError };
      }
      if (decision.action === 'next-lane') skippedLanes[laneId] = 1;
      await backoff();
    }
    if (attempts >= Fix.MAX_MODEL_ATTEMPTS && lastError.indexOf('attempt-limit') !== 0) {
      log('চাবি/লেন চেষ্টার সীমা (' + Fix.MAX_MODEL_ATTEMPTS +
        ' বার) শেষ — পুরো চাবির পুল পোড়ানো আটকাতে থামলাম।', 'step');
      lastError = 'attempt-limit:' + lastError;
    }
    return { ok: false, error: lastError };
  }

  /* ---------- agent loop ---------- */

  /* SSRF scope, honestly: isPublicHttpUrl judges the LITERAL
   * hostname only. Extension JS has no DNS resolution/pinning API,
   * so a public name that resolves (or rebinds) to a LAN address
   * cannot be detected here — fetch would follow DNS. The real
   * gates are allowedDomains (operator-approved hosts only),
   * credentials:'omit', and manual redirects re-validated per hop;
   * literal private/LAN/localhost hosts are blocked outright. Do
   * not describe this as full DNS-rebinding protection. */
  async function fetchPublicPageSafe(rawUrl, deadline) {
    if (!Logic.domainAllowed(rawUrl, state.allowedDomains)) {
      return { ok: false, error: 'domain-not-allowed' };
    }
    if (!Logic.isPublicHttpUrl(rawUrl)) {
      return { ok: false, error: 'blocked-url' };
    }
    var timeout = Math.min(8000, Logic.modelTimeoutMs(deadline, Date.now(), 8000));
    if (timeout <= 0) return { ok: false, error: 'deadline' };
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, timeout);
    try {
      var currentUrl = rawUrl;
      var res = null;
      for (var hop = 0; hop <= 3; hop++) {
        /* allowed_domains is re-checked before EVERY hop is
         * fetched (initial URL and each redirect target alike),
         * never only on the landed response. */
        if (!Logic.isPublicHttpUrl(currentUrl) ||
            !Logic.domainAllowed(currentUrl, state.allowedDomains)) {
          return { ok: false, error: 'blocked-redirect' };
        }
        res = await fetch(currentUrl, {
          method: 'GET', credentials: 'omit', redirect: 'manual',
          referrerPolicy: 'no-referrer', signal: controller.signal
        });
        if (res.status >= 300 && res.status < 400) {
          var loc = res.headers && res.headers.get('location');
          if (!loc || hop === 3) return { ok: false, error: 'blocked-redirect' };
          var nextUrl;
          try { nextUrl = new URL(loc, currentUrl).href; }
          catch (e) { return { ok: false, error: 'blocked-redirect' }; }
          /* Every redirect hop is validated BEFORE it is fetched;
           * https never downgrades to http. */
          if (!Logic.isPublicHttpUrl(nextUrl) ||
              !Logic.domainAllowed(nextUrl, state.allowedDomains)) {
            return { ok: false, error: 'blocked-redirect' };
          }
          if (/^https:/i.test(currentUrl) && /^http:/i.test(nextUrl)) {
            return { ok: false, error: 'blocked-redirect' };
          }
          currentUrl = nextUrl;
          continue;
        }
        break;
      }
      if (!res || res.type === 'opaqueredirect' || res.status === 0) {
        return { ok: false, error: 'blocked-redirect' };
      }
      var finalUrl = currentUrl;
      if (!Logic.isPublicHttpUrl(finalUrl) ||
          !Logic.domainAllowed(finalUrl, state.allowedDomains)) {
        return { ok: false, error: 'blocked-redirect' };
      }
      if (!res.ok) return { ok: false, error: 'http-' + res.status };
      var ct = String((res.headers && res.headers.get('content-type')) || '').toLowerCase();
      if (ct && !/(text\/|application\/json|application\/xml|\+xml)/.test(ct)) {
        return { ok: false, error: 'unsupported-content-type' };
      }
      var raw = (await res.text()).slice(0, 180000);
      var parsedPayload = Logic.parseTablessSearchPayload(finalUrl, raw, ct);
      return {
        ok: true,
        url: parsedPayload.url || Logic.redactUrl(finalUrl),
        title: parsedPayload.title || '',
        text: parsedPayload.text || '',
        links: parsedPayload.links || []
      };
    } catch (e) {
      return { ok: false, error: 'fetch-failed' };
    } finally {
      clearTimeout(timer);
    }
  }

  async function runGeminiGroundedResearch(goal, lanes, deadline) {
    var keys = Logic.geminiKeysFromLanes(lanes || []);
    if (!keys.length) return { ok: false, reason: 'no-gemini-key' };
    var models = [];
    for (var li = 0; li < (lanes || []).length; li++) {
      var l = lanes[li];
      if (l && l.enabled !== false && Logic.providerKind(l) === 'gemini' && l.model) {
        var cleanedModel = String(l.model).replace(/^models\//, '');
        if (cleanedModel && models.indexOf(cleanedModel) === -1) models.push(cleanedModel);
      }
    }
    if (models.indexOf('gemini-2.5-flash') === -1) models.push('gemini-2.5-flash');
    var lastReason = 'grounding-failed';
    for (var ki = 0; ki < keys.length && ki < 4; ki++) {
      for (var mi = 0; mi < models.length; mi++) {
        if (state.stopRequested) return { ok: false, reason: 'stopped' };
        var timeout = Math.min(20000, Logic.modelTimeoutMs(deadline, Date.now(), 20000));
        if (timeout <= 0) return { ok: false, reason: 'deadline' };
        var req = Logic.buildGeminiSearchGroundingRequest({ key: keys[ki], model: models[mi] }, goal);
        if (!req) continue;
        var controller = new AbortController();
        var timer = setTimeout(function () { controller.abort(); }, timeout);
        try {
          var res = await fetch(req.url, {
            method: 'POST',
            headers: req.headers,
            body: req.body,
            credentials: 'omit',
            signal: controller.signal
          });
          if (!res.ok) {
            lastReason = 'http-' + res.status;
            if (res.status === 401 || res.status === 403 || res.status === 429) break;
            continue;
          }
          var data = await res.json();
          var parsed = Logic.parseGeminiGroundingResponse(data);
          if (parsed && parsed.ok) return parsed;
          lastReason = 'empty-grounding';
        } catch (e) {
          lastReason = 'grounding-failed';
        } finally {
          clearTimeout(timer);
        }
      }
    }
    return { ok: false, reason: lastReason };
  }

  async function runTablessFetchResearch(goal, researchNotes, history, deadline) {
    var searchUrls = Logic.buildTablessSearchUrls(goal);
    var candidateLinks = [];
    var seenLinks = {};
    var addLinks = function (links) {
      (links || []).forEach(function (lnk) {
        if (!lnk || !lnk.url || seenLinks[lnk.url] || candidateLinks.length >= 12) return;
        seenLinks[lnk.url] = true;
        candidateLinks.push(lnk);
      });
    };
    if (searchUrls.length) {
      var initial = await Promise.allSettled(
        searchUrls.map(function (u) { return fetchPublicPageSafe(u, deadline); })
      );
      if (state.stopRequested) return { ok: false, reason: 'stopped', notes: researchNotes };
      initial.forEach(function (item) {
        if (item.status !== 'fulfilled' || !item.value || !item.value.ok) return;
        var val = item.value;
        if (val.text) {
          researchNotes = Logic.appendResearchNote(researchNotes, {
            url: val.url,
            title: val.title,
            summary: val.text.slice(0, 320)
          });
        }
        addLinks(val.links);
      });
    }
    var notice = '';
    for (var step = 1; step <= 4; step++) {
      if (state.stopRequested || Date.now() >= deadline) {
        return { ok: false, reason: 'stopped', notes: researchNotes };
      }
      var candText = candidateLinks.map(function (l, idx) {
        return (idx + 1) + '. ' + l.label + ' — ' + l.url;
      }).join('\n');
      var msgs = Logic.buildTablessResearchMessages({
        goal: goal,
        researchNotesText: Logic.formatResearchNotes(researchNotes),
        candidateLinksText: candText,
        history: history,
        notice: notice,
        forceDone: step === 4
      });
      var resp = await askModel(msgs, deadline);
      if (state.stopRequested) return { ok: false, reason: 'stopped', notes: researchNotes };
      if (!resp || !resp.ok || !resp.action) break;
      var act = resp.action;
      if (act.a === 'done') {
        var refs = (researchNotes || []).filter(function (n) { return n && n.url; }).map(function (n, idx) {
          return (idx + 1) + '. ' + (n.title || n.url) + ' — ' + n.url;
        });
        return {
          ok: true,
          done: true,
          text: act.note + (refs.length ? '\n\nসোর্সসমূহ:\n' + refs.join('\n') : ''),
          notes: researchNotes
        };
      }
      if (act.a === 'ask') {
        return { ok: true, done: true, ask: true, text: act.note, notes: researchNotes };
      }
      var targetUrl = (act.a === 'fetch_page' || act.a === 'navigate' || act.a === 'new_tab') ? act.url : '';
      if (targetUrl && Logic.isPublicHttpUrl(targetUrl)) {
        log('ব্যাকগ্রাউন্ড রিড (ট্যাব ছাড়াই): ' + Logic.redactUrl(targetUrl), 'step');
        var fetched = await fetchPublicPageSafe(targetUrl, deadline);
        if (state.stopRequested) return { ok: false, reason: 'stopped', notes: researchNotes };
        if (fetched && fetched.ok) {
          researchNotes = Logic.appendResearchNote(researchNotes, {
            url: fetched.url,
            title: fetched.title,
            summary: fetched.text.slice(0, 320)
          });
          addLinks(fetched.links);
          history.push({ summary: 'ট্যাববিহীন রিড: ' + fetched.url });
          notice = 'পড়া হয়েছে (' + fetched.url + '): ' + fetched.text.slice(0, 380);
        } else {
          history.push({ summary: 'ট্যাববিহীন রিড ব্যর্থ: ' + Logic.redactUrl(targetUrl) });
          notice = 'ওই লিংক থেকে তথ্য নেওয়া যায়নি — অন্য লিংক বা সংগৃহীত নোট দিয়ে উত্তর দাও।';
        }
      } else {
        notice = 'শুধু fetch_page (পাবলিক https লিংক) অথবা done ব্যবহার করো — ট্যাব খোলা বা navigate নিষিদ্ধ।';
      }
    }
    if (researchNotes.length) {
      var fallbackSummary = Logic.formatResearchNotes(researchNotes);
      return {
        ok: true,
        done: true,
        text: 'ট্যাব না খুলেই প্রাপ্ত তথ্যের সারসংক্ষেপ:\n\n' + fallbackSummary,
        notes: researchNotes
      };
    }
    return { ok: false, reason: 'no-tabless-results', notes: researchNotes };
  }

  function describeAction(action, snapshot) {
    var el = snapshot && (snapshot.elements || []).find(function (e) { return e.ref === action.ref; });
    var label = el ? '"' + Logic.redactSensitiveText(
      Logic.redactCustomerText(el.label || '')) + '"'
      : (action.ref ? '[' + action.ref + ']' : '');
    /* Typed customer/secret values never enter the log/history
     * (history is resent to the model on later steps). */
    var typeText = el && (Logic.isSecretElement(el) ||
        Logic.customerFieldCategory(el) || el.shopFilled)
      ? '[গোপন]'
      : Logic.redactSensitiveText(
          Logic.redactCustomerText(action.text || ''));
    switch (action.a) {
      case 'click': return 'ক্লিক: ' + label;
      case 'double_click': return 'ডাবল ক্লিক: ' + label;
      case 'right_click': return 'রাইট ক্লিক: ' + label;
      case 'drag_drop': return 'ড্র্যাগ-ড্রপ: ' + label + ' → @e' + action.toRef;
      case 'click_at': return 'কোঅর্ডিনেট ক্লিক: (' + action.x + ', ' + action.y + (action.normalized ? ' norm' : 'px') + ')';
      case 'type': return 'লেখা ' + label + ': "' + typeText + '"' + (action.submit ? ' + Enter' : '');
      case 'type_at': return 'কোঅর্ডিনেট লেখা (' + action.x + ', ' + action.y + '): "' + typeText + '"';
      case 'clear_field': return 'ঘর খালি করা: ' + label;
      case 'upload_file': return 'ফাইল আপলোড: ' + label + ' (' + ((action.files || []).length) + 'টি)';
      case 'extract_structured': return 'তথ্য তোলা: ' + (action.selector || 'টেবিল/লিস্ট');
      case 'annotate': return 'টিউটর হাইলাইট: ' + label;
      case 'press_key': return 'কী চাপা: ' + action.key + (action.ref ? ' (' + label + ')' : '');
      case 'hover': return 'হোভার: ' + label;
      case 'select_option': return 'বাছাই ' + label + ': "' + Logic.cleanText(action.label || action.value || '', 48) + '"';
      case 'webmcp_call': return 'WebMCP টুল: ' + action.tool;
      case 'scroll': return 'স্ক্রল ' + (action.dir === 'up' ? 'উপরে' : 'নিচে') + (action.ref ? ' (' + label + ')' : '');
      case 'navigate': return 'যাওয়া: ' + Logic.redactUrl(action.url);
      case 'new_tab': return 'নতুন ট্যাব: ' + Logic.redactUrl(action.url);
      case 'switch_tab': return 'ট্যাব বদল: #' + action.tabId;
      case 'close_tab': return 'ট্যাব বন্ধ: #' + action.tabId;
      case 'fetch_page': return 'ব্যাকগ্রাউন্ড রিড: ' + Logic.redactUrl(action.url);
      case 'back': return 'পেছনে যাওয়া';
      case 'wait': return 'অপেক্ষা ' + action.ms + 'ms';
      case 'done': return 'শেষ';
      case 'ask': return 'প্রশ্ন';
      default: return action.a;
    }
  }

  function sleepInterruptible(ms, deadline) {
    return new Promise(function (resolve) {
      var end = Math.min(Date.now() + ms, deadline);
      var tick = function () {
        if (state.stopRequested || Date.now() >= end) resolve();
        else setTimeout(tick, Math.min(100, end - Date.now()));
      };
      tick();
    });
  }

  async function run(goal) {
    if (state.runActive) return;
    state.runActive = true;
    state.running = true;
    state.stopRequested = false;
    state.runId += 1;
    var runId = state.runId;
    /* Start stays enabled during the run: pressing it with new
     * text routes to the interrupt handler (never a duplicate
     * run). The label says so while running. */
    $('start').disabled = false;
    $('start').textContent = 'পাঠান';
    setStatus('চলছে… মাঝপথে বলতে/লিখতে মাইক বা এই ঘর ব্যবহার করুন, থামাতে "থামো"');
    clearTimeline();
    setWorking('working');
    try { if (document && document.body) document.body.classList.add('agent-active'); } catch (e) {}
    var originalGoal = goal;
    var history = [];
    var researchNotes = [];
    var pendingBatch = [];
    var scratchpad = Logic.createScratchpad ? Logic.createScratchpad() : { facts: [], visitedUrls: [], extractedCount: 0, failures: [], lastStrategy: 'dom' };
    var sentinelLog = Logic.createSentinelLog ? Logic.createSentinelLog() : [];
    var undoStack = Logic.createUndoStack ? Logic.createUndoStack() : [];
    var lastSubmitLock = null;
    var executedActionCount = 0;
    var screencastActiveTabId = null;
    state.sentinelLog = sentinelLog;
    var agentCreatedTabIds = new Set();
    var signatures = [];
    var cancelled = new Set();
    var triedNoChange = new Set();
    var staleCount = 0;
    var notice = '';
    var startedAt = Date.now();
    var deadline = startedAt + Logic.WALL_MS;
    state.deadline = deadline;
    /* Safety pauses the user has already resumed past, keyed by
     * origin+path+reasons: resuming proceeds with the rest of the
     * task instead of pausing again on the same page, while typing
     * into a secret field stays forbidden (checked per action). */
    var safetyAcknowledged = new Set();
    state.handoverAutoCounts = {}; /* loop cap is per run */
    state.lastHandoverEvaluation = null;
    var sessionAllowedYellow = new Set();
    var localAction = Logic.parseLocalCommand(goal);
    var localDone = false;
    var prevSignature = '';
    var stepTimings = [];
    var modelTimings = [];
    var routeSteps = [];
    var routeChanges = [];
    var routeCacheable = !Logic.hasSensitiveText(goal);
    /* Recipe learning is separate from the route cache: type/
     * select steps belong in a recipe (value as placeholder)
     * even though they must never enter the route cache. Any
     * unverified/confirm/customer/secret step poisons the whole
     * recipe — a partial recipe is never saved or replayed. */
    var recipeSteps = [];
    var recipeChanges = [];
    var recipeCacheable = !Logic.hasSensitiveText(goal) &&
      !Logic.textHasCustomerData(goal);
    var recipeReplay = null;
    var recipeReplayIndex = 0;
    var recipeInputValues = {};
    var replay = null;
    var replayEntry = null;
    var replayIndex = 0;
    var startOrigin = '';
    var startUrl = '';
    /* URLs this run has actually visited (pinned tab), newest
     * last: the predicted back target. Unknown back target +
     * allowlist = blocked before goBack. */
    var visitedUrls = [];
    var prevSnapshotForDiff = null;
    /* Last snapshot actually sent to the model + delta run
     * length: rrweb-style delta sends only changed elements
     * against it; a full aria snapshot resets the counter. */
    var prevSentSnapshot = null;
    var stepsSinceFullSnapshot = 0;
    var startSignature = '';
    var currentStep = 0;
    var runOutcome = 'finished';
    var taskPlan = Logic.createTaskPlan(goal);
    var recentOutcomes = [];
    var hasAnyProgress = false;
    var consecutiveNoChange = 0;
    var extensionsUsed = 0;
    var doneRejectedCount = 0;
    var lastActionValidation = null;
    var lastWebMcpTools = [];
    var lastSkillHintOrigin = '';
    var cdpAttachedTabId = null;
    var cdpCall = function (payload) {
      if (!state.optInCdp || !api.runtime || typeof api.runtime.sendMessage !== 'function') {
        return Promise.resolve(null);
      }
      return withTimeout(api.runtime.sendMessage(payload), 2500, payload.type || 'cdp').catch(function () { return null; });
    };
    var ensureCdpAttached = async function (tabId) {
      if (!state.optInCdp || tabId == null) return false;
      if (cdpAttachedTabId === tabId) return true;
      var att = await cdpCall({ type: 'cdp-attach', tabId: tabId });
      if (att && att.ok) { cdpAttachedTabId = tabId; return true; }
      return false;
    };
    if (state.resumeCheckpointContext && state.resumeCheckpointContext.goal === goal) {
      var rcp = state.resumeCheckpointContext;
      state.resumeCheckpointContext = null;
      if (Array.isArray(rcp.history) && rcp.history.length) {
        history.push.apply(history, rcp.history.slice(-6));
      }
      if (rcp.plan && Array.isArray(rcp.plan.subtasks) && rcp.plan.subtasks.length) {
        taskPlan = rcp.plan;
      }
      extensionsUsed = rcp.extensionsUsed || 0;
      notice = 'আগের চেকপয়েন্ট থেকে চালিয়ে নেওয়া হচ্ছে (আগের ধাপ: ' + (rcp.step || 0) +
        (rcp.url ? ', পেজ: ' + rcp.url : '') + ')। একই কাজ আবার না করে পরের ধাপ থেকে এগোও।';
      hasAnyProgress = (rcp.step || 0) > 0;
      log('আগের চেকপয়েন্ট (ধাপ ' + (rcp.step || 0) + ') থেকে ইতিহাসসহ চালিয়ে যাচ্ছি।', 'step');
    } else {
      state.resumeCheckpointContext = null;
    }
    renderPlanBar(taskPlan, 0, state.maxSteps, 0);
    var cpCard = $('checkpoint-card');
    if (cpCard) { cpCard.hidden = true; cpCard.textContent = ''; }
    acquireWakeLock();
    /* Snapshot the settings this run starts with: mid-run edits to
     * lanes/baseUrl/site modes apply to the next run only and can
     * never redirect this run's keys to another origin. */
    state.runSettings = Fix.snapshotSettings({
      lanes: state.lanes, maxSteps: state.maxSteps, siteModes: state.siteModes
    });
    var runSettings = state.runSettings;
    state.pauseExtensionTotal = 0;
    /* Adopt this run into the interrupt state (queued/awaiting new
     * task from a previous run survive; starting the queued task
     * itself clears the queue). History is shared by reference so
     * corrections land in this task's own history. Pause /
     * correction / queued stop that arrived during Start setup
     * (permission, lease, save waits) belong to this run and are
     * preserved, never wiped here; the first interrupt boundary
     * applies them before any page action. */
    if (state.interrupt.queuedTask === goal) state.interrupt.queuedTask = null;
    state.taskQueue = state.taskQueue.filter(function (t) {
      return t !== goal;
    });
    state.drainAttemptedFor = null;
    var setupInterrupt =
      Fix.preserveSetupInterrupt(state.interrupt, goal);
    state.interrupt.status = setupInterrupt.status;
    state.interrupt.phase = 'between-steps';
    state.interrupt.goal = setupInterrupt.goal;
    state.interrupt.history = history;
    state.interrupt.corrections = setupInterrupt.corrections;
    state.interrupt.step = 0;
    state.interrupt.maxSteps = runSettings.maxSteps;
    state.interrupt.lastStepText = 'শুরু হচ্ছে…';
    state.interrupt.pendingQueue = setupInterrupt.pendingQueue;
    state.interrupt.pendingIntent = setupInterrupt.pendingIntent;
    state.interrupt.pendingStop = setupInterrupt.pendingQueue.find(
      function (q) { return q.intent === 'stop'; }) || null;
    /* Persist run state (no keys, no sensitive goal) so a reopened
     * panel can report an active/interrupted run instead of the run
     * existing only in this page's memory. */
    var persistRunState = function (status) {
      var saved = Fix.runStateForStorage({
        owner: state.panelOwner, status: status, goal: goal,
        sensitiveGoal: Logic.hasSensitiveText(goal),
        step: currentStep, maxSteps: runSettings.maxSteps,
        startedAt: startedAt, deadline: state.deadline,
        updatedAt: Date.now(), pinnedTabId: state.pinnedTabId,
        origin: startOrigin || state.currentOrigin, history: history
      });
      /* Best-effort and silent: this runs every step, so a storage
       * failure must not spam the log (settings saves still surface
       * failures via storageSet). */
      try {
        var p = api.storage.local.set({ baRunState: saved });
        if (p && p.catch) p.catch(function () {});
      } catch (e) {}
    };
    var stopped = function () {
      if (state.stopRequested) { log('থামানো হয়েছে।', 'err'); return true; }
      if (Date.now() >= deadline) {
        log('সময়সীমা শেষ হয়ে গেছে, থামলাম। দীর্ঘ কাজের জন্য সেটিংসে "দীর্ঘ কাজের মোড" চালু করুন।', 'err');
        return true;
      }
      return false;
    };
    var maybeExtendBudget = async function (stepNow) {
      if (!state.longRunMode || state.stopRequested) return false;
      var ext = Logic.shouldOfferBudgetExtension({
        step: stepNow, maxSteps: runSettings.maxSteps,
        deadline: deadline, startedAt: startedAt,
        now: Date.now(), hasProgress: hasAnyProgress,
        stalled: Logic.isProgressStalled(recentOutcomes, 6),
        extensionsUsed: extensionsUsed
      });
      if (!ext.extend) return false;
      await bringPanelToFront();
      var keepGoing = await budgetExtendCard(ext);
      if (keepGoing && !state.stopRequested) {
        runSettings.maxSteps = ext.nextMaxSteps;
        deadline = ext.nextDeadline;
        state.deadline = deadline;
        extensionsUsed++;
        log('বাজেট বাড়ানো হয়েছে — নতুন সীমা ধাপ ' + runSettings.maxSteps + '।', 'step');
        await activateWorkTab(state.pinnedTabId);
        return true;
      }
      log('ব্যবহারকারীর সিদ্ধান্তে কাজ এখানেই থামানো হলো।', 'step');
      state.stopRequested = true;
      return false;
    };
    /* Step boundary: queued interrupts (stop/pause/correction),
     * the new-task choice card and the interrupt pause all apply
     * here — between steps, never mid click/type or mid-gate.
     * Returns {stop, acted}; acted means any planned action from
     * before the boundary must be discarded and replanned. */
    var appliedCorrections = 0;
    /* Set when a correction replans: the previous task's steps
     * then join the model history as labelled context. */
    var correctionContext = false;
    var syncCorrections = function () {
      var cs = state.interrupt.corrections;
      if (cs.length <= appliedCorrections) return false;
      for (var ci = appliedCorrections; ci < cs.length; ci++) {
        history.push({ summary: 'ব্যবহারকারীর সংশোধন: ' + cs[ci] });
        notice = 'ব্যবহারকারীর সংশোধন: ' + cs[ci] +
          ' — আগের পরিকল্পনা বাদ দিয়ে পরের ধাপ এই অনুযায়ী করো।';
      }
      appliedCorrections = cs.length;
      correctionContext = true;
      goal = state.interrupt.goal;
      /* Correction invalidates the cached/local plan for this task. */
      replay = null;
      localAction = null;
      recipeReplay = null;
      recipeCacheable = false;
      routeCacheable = false;
      if (startOrigin) {
        var cacheKey = Logic.routeCacheKey(startOrigin, originalGoal);
        if (state.routeCache[cacheKey]) {
          delete state.routeCache[cacheKey];
          persistRouteCacheMerged(cacheKey);
        }
      }
      state.interrupt.history = history;
      log('সংশোধন প্রয়োগ হলো — পরের ধাপ নতুন করে ভাবছি, ' +
        'আগের সংরক্ষিত পথ এই কাজের জন্য বাতিল।', 'step');
      miniStep('সংশোধন অনুযায়ী পরের ধাপ ভাবছি…');
      return true;
    };
    var interruptBoundary = async function () {
      var acted = false;
      while (true) {
        if (state.stopRequested) return { stop: true, acted: acted };
        var it = state.interrupt;
        if (it.pendingIntent) {
          var res = Logic.interruptTransition(it,
            { intent: 'step-boundary' });
          state.interrupt = res.state;
          acted = true;
          if (res.action === 'stop') {
            state.stopRequested = true;
            log('কিউতে থাকা থামার নির্দেশ প্রয়োগ হলো — ধাপের সীমানায় থামলাম।', 'err');
            miniStep('থামানো হয়েছে');
            return { stop: true, acted: true };
          }
          if (res.action === 'pause') {
            log('বিরতি নিলাম — "আবার শুরু" বা "চালাও" বললে/লিখলে এগোব।', 'step');
            setStatus('বিরতিতে আছে — "আবার শুরু" বলুন/লিখুন');
            setWorking('paused');
            miniStep('বিরতিতে আছে — "আবার শুরু" বলুন');
          }
          continue;
        }
        if (syncCorrections()) { acted = true; continue; }
        if (it.awaitingNewTask) {
          var task = it.awaitingNewTask;
          it.awaitingNewTask = null;
          var choice = await newTaskChoiceCard(task);
          acted = true;
          if (applyNewTaskChoice(task, choice)) {
            return { stop: true, acted: true };
          }
          continue;
        }
        if (state.pendingNewTasks.length) {
          state.interrupt.awaitingNewTask =
            state.pendingNewTasks.shift();
          continue;
        }
        if (it.status === 'paused') {
          acted = true;
          persistRunState('paused');
          miniAction('pause', 'বিরতিতে আছে — নিচের "আবার শুরু" চাপুন বা বলুন', null, false);
          var pauseStart = Date.now();
          while (state.interrupt.status === 'paused' &&
              !state.stopRequested && !state.interrupt.pendingIntent &&
              !state.interrupt.awaitingNewTask &&
              state.interrupt.corrections.length <= appliedCorrections) {
            /* Pause is capped like the deadline extension (15 min):
             * a forgotten pause stops the run instead of hanging. */
            if (state.pauseExtensionTotal +
                (Date.now() - pauseStart) > 15 * 60 * 1000) {
              log('বিরতি অনেক লম্বা হয়ে গেছে — কাজটা থামালাম। ' +
                'আবার শুরু করে বলুন।', 'err');
              miniStep('বিরতি অনেক লম্বা — কাজ থামল');
              state.stopRequested = true;
              break;
            }
            await new Promise(function (r) { setTimeout(r, 250); });
          }
          /* Paused time does not eat the run deadline (capped). */
          var ext = Fix.extendDeadline(state.deadline,
            Date.now() - pauseStart, state.pauseExtensionTotal);
          state.deadline = ext.deadline;
          deadline = state.deadline;
          state.pauseExtensionTotal = ext.totalExtendedMs;
          if (state.interrupt.status !== 'paused' &&
              !state.stopRequested) {
            persistRunState('running');
            setStatus('চলছে… মাঝপথে বলতে/লিখতে মাইক বা এই ঘর ব্যবহার করুন');
            setWorking('working');
          }
          continue;
        }
        break;
      }
      return { stop: state.stopRequested, acted: acted };
    };

    try {
      var tablessResearch = !localAction && state.fastResearch &&
        Logic.isResearchGoal(goal) && !Logic.wantsBrowserTabResearch(goal);
      if (tablessResearch) {
        persistRunState('running');
        var preTabless = await interruptBoundary();
        if (preTabless.stop) return;
        log('দ্রুত রিসার্চ মোড: কোনো ব্রাউজার ট্যাব না খুলেই সোর্স খুঁজছি…', 'step');
        var grounded = state.allowedDomains.length
          ? { ok: false, error: 'domain-not-allowed' }
          : await runGeminiGroundedResearch(goal, runSettings.lanes, deadline);
        if (stopped()) return;
        if (grounded && grounded.ok) {
          var srcLines = (grounded.sources || []).map(function (s, idx) {
            researchNotes = Logic.appendResearchNote(researchNotes, {
              url: s.url, title: s.title, summary: 'Search Grounding source'
            });
            return (idx + 1) + '. ' + s.title + ' — ' + s.url;
          });
          var fullAnswer = grounded.text +
            (srcLines.length ? '\n\nসোর্সসমূহ:\n' + srcLines.join('\n') : '');
          runOutcome = 'done';
          log(fullAnswer, 'done');
          miniStep('রিসার্চ শেষ — নতুন কাজ বলতে মাইক চাপুন', true);
          return;
        }
        log('ব্যাকগ্রাউন্ড fetch দিয়ে ট্যাব না খুলেই একাধিক সোর্স পড়ছি…', 'step');
        var tablessRes = await runTablessFetchResearch(goal, researchNotes, history, deadline);
        if (stopped()) return;
        if (tablessRes && tablessRes.notes) researchNotes = tablessRes.notes;
        if (tablessRes && tablessRes.done && tablessRes.text) {
          runOutcome = 'done';
          log(tablessRes.text, tablessRes.ask ? 'step' : 'done');
          miniStep('রিসার্চ শেষ — নতুন কাজ বলতে মাইক চাপুন', true);
          return;
        }
        log('ট্যাব না খুলে কোনো ফলাফল আনা যায়নি। ব্রাউজার ট্যাব খুলে রিসার্চ করাতে চাইলে "ট্যাব খুলে রিসার্চ করো" লিখুন অথবা সেটিংসে "দ্রুত রিসার্চ মোড" বন্ধ করুন।', 'err');
        return;
      }

      /* Pin exactly one tab for the whole run and show it before
       * starting; a guessed (fallback) tab needs explicit approval. */
      var cand = await pinnedTabCandidate();
      if (stopped()) return;
      var localNavBack = !!(localAction && !localDone &&
        (localAction.a === 'navigate' || localAction.a === 'back'));
      if (!cand.tab && !(localAction && localAction.a === 'navigate')) {
        /* No pinned tab: only a Tier0 navigate can still run (it
         * creates the tab); anything else needs a page first. */
        log('কোনো সাধারণ ওয়েব পেজ খোলা নেই। আগে একটা সাইট খুলুন, ' +
          'অথবা "ফেসবুক চালাও"-এর মতো করে বলুন — নতুন ট্যাবে খুলে দেব।', 'err');
        return;
      }
      /* allowed_domains enforced at the very start: a disallowed
       * work tab is never pinned, previewed, snapshotted or sent
       * to the model. The one exception is a local navigate away
       * to an allowed destination (destination gate below). */
      var localNavToAllowed = !!(localAction &&
        localAction.a === 'navigate' &&
        Logic.domainAllowed(localAction.url, state.allowedDomains));
      if (cand.tab && Logic.allowedDomainsConfigured(state.allowedDomains) &&
          !Logic.domainAllowed(cand.tab.url, state.allowedDomains) &&
          !localNavToAllowed) {
        log('কাজের ট্যাবের ডোমেইন অনুমোদিত তালিকায় নেই, থামলাম: ' +
          Logic.originOf(cand.tab.url), 'err');
        return;
      }
      if (cand.tab) {
        state.pinnedTabId = cand.tab.id;
        state.pinnedSource = cand.source;
        state.lastTabId = cand.tab.id;
        showPinned(cand.tab, cand.source);
        log('কাজের ট্যাব: ' + Logic.originOf(cand.tab.url) + ' — "' +
          Logic.redactCustomerText(
            Logic.cleanText(cand.tab.title || '', 80)) + '"', 'step');
        startOrigin = Logic.originOf(cand.tab.url);
        startUrl = cand.tab.url || '';
        if (startUrl) visitedUrls.push(startUrl);
      }
      persistRunState('running');
      /* Mini overlay up for the whole run: mic always available
       * on the page, live step text follows below. */
      state.miniActionMode = 'none';
      state.miniActionMeta = null;
      miniSend('mini-show',
        'কাজ চলছে — বলতে মাইক চাপুন, থামাতে "থামো", বিরতিতে "থামুন" বলুন');
      if (!localAction) {
        var cached = state.routeCache[Logic.routeCacheKey(startOrigin, goal)];
        if (cached && Fix.isVerifiedCacheEntry(cached)) {
          replay = cached.steps;
          replayEntry = cached;
          log('আগের যাচাই-হওয়া পথ পাওয়া গেছে — যাচাই করে আবার চালাচ্ছি, মিল না হলে মডেল নেবে।', 'step');
        } else if (cached) {
          log('আগের সংরক্ষিত পথ যাচাই-হওয়া নয় — সেটা চালানো হবে না, মডেল দিয়ে এগোচ্ছি।', 'step');
        }
        var knownRecipe = cand.tab &&
          Logic.findRecipe(state.recipes, cand.tab.url, goal, Date.now());
        if (knownRecipe && !replay) {
          var recipeInputs = Logic.recipeInputValues(goal, knownRecipe.steps);
          if (recipeInputs.ok) {
            recipeReplay = knownRecipe;
            recipeReplayIndex = 0;
            recipeInputValues = recipeInputs.values;
            log('এই শুরুর পেজের recipe পাওয়া গেছে (' +
              knownRecipe.steps.length +
              ' ধাপ) — locator যাচাই করে আবার চালাচ্ছি, ' +
              'কোনো ব্যক্তিগত মান সংরক্ষিত নেই।', 'step');
          } else {
            log('recipe আছে, কিন্তু লেখার মান লক্ষ্যে উদ্ধৃতি ("…") ' +
              'দিয়ে দেওয়া নেই — নিরাপত্তার জন্য মডেল দিয়ে এগোচ্ছি।',
              'step');
          }
        }
      }
      var localCreatesTab = !!(localAction &&
        localAction.a === 'navigate' &&
        (!cand.tab || Logic.isRestrictedTabUrl(cand.tab.url)));
      if (cand.tab && cand.source === 'fallback' && !localCreatesTab && state.confirmPolicy === 'standard') {
        /* Only the opt-in 'standard' policy asks about a guessed
         * (fallback) work tab; the tab_close_only default (and
         * delete_*) start without this prompt — the pinned tab is
         * still shown in the log/panel before work begins. A local
         * navigate that opens a NEW tab (from a restricted tab)
         * also skips it: the guessed tab is untouched. */
        var okTab = await confirmCard({
          tier: 'yellow', allowSessionApprove: false,
          origin: Logic.originOf(cand.tab.url),
          label: 'এই ট্যাবেই কাজ হবে: "' + Logic.cleanText(cand.tab.title || '', 80) + '"',
          text: ''
        });
        if (!okTab || stopped()) { log('থামানো হয়েছে।', 'err'); return; }
      }

      /* Pre-snapshot Tier0 navigate/back: a local "ফেসবুক চালাও" /
       * "পেছনে যাও" never reads the current page, so it runs BEFORE
       * any snapshot/injection — on a store/system tab the snapshot
       * was the live failure ("Cannot access contents…") and the
       * command never happened. Destination confirmation gates
       * (cross-origin / private / http / sensitive / Block) are
       * kept exactly as in the loop below. */
      /* Interrupts that arrived during setup/gates apply before
       * the local command executes; a correction cancels it and
       * the model loop below replans with the corrected goal. */
      var preLocal = await interruptBoundary();
      if (preLocal.stop) return;
      if (localNavBack && localAction) {
        var localStart = Date.now();
        var localMode = Logic.siteModeFor(runSettings.siteModes, startOrigin);
        if (cand.tab && localMode === 'block') {
          log('এই সাইটে (Block) এজেন্ট চলবে না: ' + startOrigin, 'err');
          return;
        }
        var localSummary = describeAction(localAction, null);
        log('ধাপ 1 (লোকাল): ' + localSummary, 'step');
        if (localAction.a === 'navigate') {
          var localDecision = Logic.confirmationDecision({
            action: localAction, mode: localMode,
            origin: startOrigin,
            currentUrl: cand.tab ? cand.tab.url : '',
            siteModes: runSettings.siteModes,
            confirmPolicy: state.confirmPolicy,
            allowedDomains: state.allowedDomains
          });
          if (localDecision.blocked) {
            log(Logic.friendlyErrorBn(localDecision.blocked) + ' ' +
              Logic.redactUrl(localAction.url), 'err');
            return;
          }
          if (localDecision.confirm) {
            var localTier = Logic.actionRiskTier({
              action: localAction, mode: localMode, origin: startOrigin,
              currentUrl: cand.tab ? cand.tab.url : '',
              siteModes: runSettings.siteModes, confirmPolicy: state.confirmPolicy,
              allowedDomains: state.allowedDomains
            });
            var localApproved = await confirmCard({
              tier: localTier.tier, allowSessionApprove: false,
              origin: Logic.originOf(localAction.url),
              label: 'অন্য পেজে যাওয়া: ' + Logic.redactUrl(localAction.url),
              destination: Logic.redactDestination(localAction.url,
                cand.tab ? cand.tab.url : ''),
              text: ''
            });
            if (stopped()) return;
            if (!localApproved) { log('থামানো হয়েছে।', 'err'); return; }
          }
          var postLocalGate = await interruptBoundary();
          if (postLocalGate.stop) return;
          if (!localAction) {
            /* Correction during the gate cancelled the local plan:
             * fall through to the model loop with the new goal. */
          } else try {
            state.interrupt.phase = 'executing';
            var navRes = await navigateWorkTab(cand.tab, localAction.url);
            startOrigin = Logic.originOf(localAction.url);
            var localNavLanded = state.pinnedTabId != null
              ? await waitForTabReady(state.pinnedTabId, deadline, 6000)
              : null;
            if (localNavLanded &&
                !Logic.domainAllowed(localNavLanded.url,
                  state.allowedDomains)) {
              log('redirect হয়ে অনুমোদিত তালিকার বাইরের ডোমেইনে ' +
                'পৌঁছেছে — এজেন্ট থামল: ' +
                Logic.originOf(localNavLanded.url), 'err');
              return;
            }
            if (navRes.created) {
              log('নতুন ট্যাবে খোলা হয়েছে: ' +
                Logic.redactUrl(localAction.url), 'step');
            }
          } catch (navErr) {
            log('পেজে যাওয়া যায়নি। ' + Logic.friendlyErrorBn(navErr), 'err');
            return;
          }
        } else if (localAction) { /* back: tabs.goBack, no injection */
          /* No run history yet, so the back target is unknown:
           * with an allowlist set that fails closed BEFORE goBack
           * loads a possibly disallowed page. */
          var localBackDecision = Logic.confirmationDecision({
            action: localAction, mode: localMode, origin: startOrigin,
            currentUrl: cand.tab ? cand.tab.url : '',
            siteModes: runSettings.siteModes,
            confirmPolicy: state.confirmPolicy,
            allowedDomains: state.allowedDomains, backTargetUrl: ''
          });
          if (localBackDecision.blocked) {
            log(Logic.friendlyErrorBn(localBackDecision.blocked) +
              ' পেছনের পেজ অনুমোদিত কিনা জানা নেই বলে পেছনে যাওয়া হয়নি।',
              'err');
            return;
          }
          var localBeforeUrl = cand.tab.url;
          state.interrupt.phase = 'executing';
          try {
            await tabOp(api.tabs.goBack(cand.tab.id), 'tabs.goBack');
          } catch (backErr) {
            log('পেছনে যাওয়া যায়নি (আগের পেজ নেই বা ব্রাউজার আটকেছে)। ' +
              Logic.friendlyErrorBn(backErr), 'err');
            return;
          }
          if (stopped()) return;
          await activateWorkTab(cand.tab.id);
          await sleepInterruptible(800, deadline);
          if (stopped()) return;
          var localLanded = await tabOp(api.tabs.get(cand.tab.id), 'tabs.get')
            .catch(function () { return null; });
          if (localLanded &&
              (Logic.siteModeFor(runSettings.siteModes,
                Logic.originOf(localLanded.url)) === 'block' ||
               !Logic.domainAllowed(localLanded.url, state.allowedDomains))) {
            log('পেছনে গিয়ে Block করা সাইটে পৌঁছেছে — এজেন্ট থামল।', 'err');
            return;
          }
          if (localLanded && localLanded.url === localBeforeUrl) {
            log('পেছনে যাওয়ার চেষ্টা হয়েছে, কিন্তু পেজ বদলায়নি।', 'err');
            return;
          }
        }
        state.interrupt.phase = 'between-steps';
        if (stopped()) return;
        if (localAction) {
          localDone = true;
          runOutcome = 'done';
          stepTimings.push(Date.now() - localStart);
          log('লোকাল কমান্ড শেষ (' + (Date.now() - localStart) + 'ms)।', 'done');
          miniStep('কাজ শেষ — নতুন কাজ বলতে মাইক চাপুন', true);
          return;
        }
        /* Local plan cancelled by a correction: model loop below
         * replans with the corrected goal. */
      }

      /* Non-navigate goal on a restricted tab: explain in Bengali.
       * No injection attempt, no model call. */
      if (cand.tab && Logic.isRestrictedTabUrl(cand.tab.url)) {
        log(RESTRICTED_TAB_BN, 'err');
        return;
      }
      /* Start pressed: bring the work tab to the front so the user
       * sees the work instead of the panel covering it. */
      await activateWorkTab(state.pinnedTabId);
      if (stopped()) return;

      for (var step = 1; step <= runSettings.maxSteps; step++) {
        if (state.longRunMode && Date.now() >= deadline - 10000 && !state.stopRequested) {
          await maybeExtendBudget(step - 1);
        }
        deadline = state.deadline; /* pause extension syncs here */
        currentStep = step;
        state.interrupt.phase = 'between-steps';
        state.interrupt.step = step;
        state.interrupt.maxSteps = runSettings.maxSteps;
        persistRunState('running');
        if (stopped()) return;
        /* Step boundary: queued stop/pause/correction, new-task
         * choice and interrupt pause apply here, between steps. */
        var boundary = await interruptBoundary();
        deadline = state.deadline;
        if (boundary.stop) return;
        state.interrupt.lastStepText = 'ধাপ ' + step + ' চলছে';
        miniStep('ধাপ ' + step + '/' + runSettings.maxSteps +
          ' চলছে — বলতে মাইক চাপুন');

        var stepStart = Date.now();
        var tab = await tabOp(api.tabs.get(state.pinnedTabId), 'tabs.get')
          .catch(function () { return null; });
        if (stopped()) return;
        if (tab && Logic.isTabStillTransitioning(tab)) {
          tab = await waitForTabReady(state.pinnedTabId, deadline, 10000) || tab;
          if (stopped()) return;
        }
        if (tab && Logic.isRestrictedTabUrl(tab.url)) {
          /* Landed on a store/system page mid-run: never inject,
           * never ask the model about it. */
          log(RESTRICTED_TAB_BN, 'err');
          return;
        }
        if (!tab || !Logic.isWebTab(tab)) {
          log('কাজের ট্যাবটা বন্ধ হয়ে গেছে বা ওয়েব পেজ নয়, থামলাম।', 'err');
          return;
        }
        if (tab.status === 'loading') {
          tab = await waitForTabReady(state.pinnedTabId, deadline, 6000) || tab;
          if (stopped()) return;
          if (Logic.isRestrictedTabUrl(tab.url)) {
            log(RESTRICTED_TAB_BN, 'err');
            return;
          }
          if (!Logic.isWebTab(tab)) {
            log('কাজের ট্যাবটা বন্ধ হয়ে গেছে বা ওয়েব পেজ নয়, থামলাম।', 'err');
            return;
          }
        }
        var origin = Logic.originOf(tab.url);
        state.currentOrigin = origin;
        var mode = Logic.siteModeFor(runSettings.siteModes, origin);
        if (mode === 'block') {
          log('এই সাইটে (Block) এজেন্ট চলবে না: ' + origin, 'err');
          return;
        }
        if (!Logic.domainAllowed(tab.url, state.allowedDomains)) {
          log('এই ডোমেইন অনুমোদিত তালিকায় নেই, থামলাম: ' + origin, 'err');
          return;
        }

        var snapRes = null;
        try {
          if (state.showBadges) {
            await sendToTab(tab.id, { type: 'set-show-badges', enabled: true }).catch(function () {});
          }
          snapRes = await sendToTab(tab.id, { type: 'snapshot' });
          if (!stopped() && snapRes && snapRes.ok && snapRes.snapshot &&
              !(snapRes.snapshot.elements || []).length && !snapRes.snapshot.dialog) {
            await withTimeout(sendToTab(tab.id, { type: 'wait-settle', timeoutMs: 1200 }), 1600, 'wait-settle')
              .catch(function () {});
            if (!stopped()) {
              var retrySnap = await sendToTab(tab.id, { type: 'snapshot' }).catch(function () { return null; });
              if (retrySnap && retrySnap.ok) snapRes = retrySnap;
            }
          }
        } catch (snapErr) {
          log(Logic.friendlyErrorBn(snapErr), 'err');
          return;
        }
        if (stopped()) return;
        if (!snapRes || !snapRes.ok) {
          log(snapRes && snapRes.restricted ? RESTRICTED_TAB_BN
            : (snapRes && snapRes.error) ||
              'পেজ পড়া যাচ্ছে না। পেজটা রিলোড করে আবার চেষ্টা করুন।', 'err');
          return;
        }
        var snapshot = snapRes.snapshot;
        /* Redirect during snapshot: the snapshot's own URL must
         * also be allowed before anything from it is used. */
        if (snapshot.url &&
            !Logic.domainAllowed(snapshot.url, state.allowedDomains)) {
          log('redirect হয়ে অনুমোদিত তালিকার বাইরের ডোমেইনে ' +
            'পৌঁছেছে — এজেন্ট থামল: ' + Logic.originOf(snapshot.url),
            'err');
          return;
        }
        if (visitedUrls[visitedUrls.length - 1] !== tab.url) {
          visitedUrls.push(tab.url);
          if (visitedUrls.length > 50) visitedUrls.shift();
        }
        /* Customer marking happens immediately on every snapshot
         * (model, replay and local branches alike), so preview/
         * vision gates see it before any capture is attempted.
         * Read-only confirmation text counts, not just inputs. */
        var customerDataPage = Logic.snapshotHasCustomerData(snapshot);
        state.customerDataTabId = customerDataPage ? tab.id : null;
        if (customerDataPage) {
          clearPreviewImage();
          recipeCacheable = false;
        }
        /* Snapshot diff (wired): an element-identical snapshot on
         * the same URL/title/excerpt is abbreviated for the model
         * even if the full signature drifted on hashes alone. */
        var snapDiff = prevSnapshotForDiff
          ? Logic.snapshotDiff(prevSnapshotForDiff, snapshot) : null;
        var diffUnchanged = !!(snapDiff && snapDiff.unchanged &&
          prevSnapshotForDiff.url === snapshot.url &&
          prevSnapshotForDiff.title === snapshot.title &&
          (prevSnapshotForDiff.excerpt || '') ===
            (snapshot.excerpt || ''));
        prevSnapshotForDiff = snapshot;
        if (!startSignature) startSignature = Logic.snapshotSignature(snapshot);

        var safety = Logic.classifySafety(snapshot);
        if (safety.pause) {
          var safetyKey = Logic.safetyAckKey(snapshot, origin);
          routeCacheable = false; /* a route through a secret step is never cached */
          recipeCacheable = false;
          if (!safetyAcknowledged.has(safetyKey)) {
            log('সংবেদনশীল ধাপ পাওয়া গেছে (' + safety.reasons.join(', ') + ') — থামলাম।', 'step');
            persistRunState('paused');
            var resumed = await pauseCard(safety.reasons, {
              tabId: tab.id, snapshot: snapshot, goal: goal });
            deadline = state.deadline; /* paused time extended it */
            persistRunState('running');
            if (!resumed || stopped()) { log('থামানো হয়েছে।', 'err'); return; }
            safetyAcknowledged.add(safetyKey);
            notice = 'পেজে গোপন ঘর (পাসওয়ার্ড/OTP/কার্ড) আছে, ব্যবহারকারী নিজে সেই ধাপ করেছেন। ' +
              'গোপন ঘরে কখনো লিখো না; বাকি কাজ এগিয়ে নাও, না পারলে ask দাও।';
            if (resumed.evaluation && resumed.evaluation.paymentUncertain) {
              notice += ' পেমেন্ট নিশ্চিত নয়: আবার পেমেন্ট/সাবমিট করো না, ' +
                'শুধু পেমেন্টের অবস্থা যাচাই করো বা ask দাও।';
            }
            step--; /* pausing does not consume a step */
            continue;
          }
          notice = notice || 'পেজে গোপন ঘর আছে — সেখানে লিখো না, বাকি কাজ করো।';
        }
        /* Interrupts queued during the safety gate / snapshot apply
         * before planning: correction/pause/choice replan fresh. */
        var prePlan = await interruptBoundary();
        deadline = state.deadline;
        if (prePlan.stop) return;
        if (prePlan.acted) { step--; continue; }

        var action = null;
        var laneName = '';
        var modelMs = 0;
        if (localAction && !localDone) {
          /* Tier 0: deterministic local command, no model call.
           * Snapshot + safety pause above already applied. */
          action = localAction;
          laneName = 'লোকাল';
        } else if (replay && replayIndex < replay.length) {
          var rstep = replay[replayIndex];
          if (rstep.a === 'click') {
            var rtarget = Logic.findRouteTarget(snapshot.elements, rstep.fingerprint);
            if (!rtarget) {
              log('সংরক্ষিত পথ মিলছে না — মডেল দিয়ে এগোচ্ছি।', 'step');
              replay = null;
            } else {
              action = { a: 'click', ref: rtarget.ref };
              laneName = 'সংরক্ষিত পথ';
            }
          } else {
            action = Object.assign({}, rstep);
            delete action.fingerprint;
            laneName = 'সংরক্ষিত পথ';
          }
        } else if (recipeReplay &&
            recipeReplayIndex < recipeReplay.steps.length) {
          /* Deterministic recipe replay: exactly-one locator match
           * per step, placeholder values only from the current
           * goal's quotes. Any mismatch abandons the recipe to
           * the model — never guess a ref. */
          if (customerDataPage) {
            log('কাস্টমারের তথ্যসহ পেজে recipe চালানো হবে না — ' +
              'মডেল দিয়ে এগোচ্ছি।', 'step');
            recipeReplay = null;
          } else {
            var recipeResolved = Logic.resolveRecipeStep(
              recipeReplay.steps[recipeReplayIndex],
              snapshot.elements, recipeInputValues, recipeReplayIndex);
            if (recipeResolved.ok) {
              action = recipeResolved.action;
              laneName = 'recipe';
              if (recipeResolved.healed) {
                /* Self-heal: an alternative locator matched
                 * when the primary did not. Promote it in the
                 * stored recipe so the next replay tries the
                 * working locator first. */
                var healedStep = Logic.promoteRecipeLocator(
                  recipeReplay.steps[recipeReplayIndex],
                  recipeResolved.locatorIndex);
                recipeReplay.steps[recipeReplayIndex] = healedStep;
                var healKey = recipeReplay.key;
                var healIdx = recipeReplayIndex;
                state.recipes = (state.recipes || []).map(function (r) {
                  if (r.key !== healKey) return r;
                  var steps = r.steps.slice();
                  steps[healIdx] = healedStep;
                  return Object.assign({}, r, { steps: steps });
                });
                state.recipes = Logic.pruneRecipes(
                  state.recipes, Date.now());
                storageSet({ baRecipes: state.recipes })
                  .catch(function () {});
                log('recipe self-heal: বিকল্প locator (' +
                  recipeResolved.via + ') দিয়ে মিলেছে — ' +
                  'পরের বারের জন্য সেটাই আগে রাখা হলো।', 'step');
              }
            } else {
              log('recipe-এর locator মিলছে না (' +
                recipeResolved.reason + ') — মডেল দিয়ে এগোচ্ছি।',
                'step');
              recipeReplay = null;
            }
          }
        }
        if (!action && pendingBatch.length) {
          if (customerDataPage || safety.pause) {
            pendingBatch = [];
          } else {
            action = pendingBatch.shift();
            laneName = 'batch';
            log('ব্যাচ ধাপ (' + pendingBatch.length + ' বাকি): ' + describeAction(action, snapshot), 'step');
          }
        }
        if (!action) {
          var signature = Logic.snapshotSignature(snapshot);
          var unchanged = signature === prevSignature || diffUnchanged;
          prevSignature = signature;
          var visDecision = Logic.shouldUseVisionFallback({
            visionEnabled: state.visionFallback,
            customerDataPage: customerDataPage,
            safetyPause: safety.pause,
            elementCount: (snapshot.elements || []).length,
            consecutiveStale: staleCount,
            consecutiveNoChange: consecutiveNoChange,
            actionFailed: false
          });
          var somNeeded = Logic.shouldUseSomFallback(snapshot, {
            visionFallbackEnabled: state.visionFallback,
            safetyPaused: safety.pause,
            customerDataPage: customerDataPage,
            stalledSteps: consecutiveNoChange
          });
          var capUrl = '';
          if (visDecision.use || somNeeded) {
            capUrl = await requestVisionCapture(tab);
            if (capUrl) {
              notice = (notice ? notice + ' ' : '') +
                'স্ক্রিনশট ফলব্যাক সক্রিয় (' + (visDecision.reason || 'som-ambiguous') + '); ছবির হলুদ নম্বরযুক্ত ব্যাজগুলো [ref] নম্বরের সাথে মেলে।';
            }
          }
          if (customerDataPage) {
            notice = (notice ? notice + ' ' : '') +
              'শনাক্ত হওয়া কাস্টমারের তথ্যসহ পেজ: ঘরের মান/radio-checkbox-select-এর বাছাই/পেজের লেখা/শিরোনাম/স্ক্রিনশট মডেলে পাঠানো হয়নি (শুধু নিয়ন্ত্রণের লেবেল গেছে, ব্যক্তিগত মান ঢাকা)।';
          }
          if (!(snapshot.elements || []).length) {
            notice = notice || 'পেজ থেকে কোনো উপাদান পাওয়া যায়নি (DOM খালি/canvas হতে পারে)। ' +
              (capUrl ? 'সংযুক্ত ছবি দেখে কাজ করো বা ask দাও।' : 'ভিশন নেই — ask দিয়ে ব্যবহারকারীকে জানাও।');
          }
          var openTabsText = '';
          try {
            var allTabsNow = await tabOp(api.tabs.query({}), 'tabs.query');
            var panelUrlNow = api.runtime && api.runtime.getURL ? api.runtime.getURL('panel.html') : '';
            openTabsText = Logic.formatOpenTabs(
              (allTabsNow || []).filter(function (t) {
                return !t || !t.url ||
                  Logic.domainAllowed(t.url, state.allowedDomains);
              }), tab.id, panelUrlNow);
          } catch (tabListErr) {}
          /* Speed layer: Playwright-style aria snapshot by
           * default (compactA11y setting), and when only a
           * small part of the page changed since the snapshot
           * the model last saw, an rrweb-style delta of just
           * the changed elements (stable refs). Customer
           * pages, URL/dialog changes and every
           * DELTA_MAX_STEPS steps force a full snapshot. */
          var useDelta = !!state.compactA11y &&
            Logic.shouldSendDelta(prevSentSnapshot, snapshot, {
              stepsSinceFull: stepsSinceFullSnapshot });
          var snapshotText = useDelta
            ? Logic.formatSnapshotDelta(prevSentSnapshot, snapshot)
            : Logic.formatSnapshot(snapshot, {
                unchanged: unchanged,
                aria: !!state.compactA11y,
                compact: false
              });
          prevSentSnapshot = snapshot;
          stepsSinceFullSnapshot = useDelta
            ? stepsSinceFullSnapshot + 1 : 0;
          var webmcpToolsText = '';
          if (state.useWebMcp && !customerDataPage && !safety.pause) {
            try {
              var disc = await withTimeout(sendToTab(tab.id, { type: 'webmcp-discover' }), 900, 'webmcp-discover');
              if (disc && disc.ok && Array.isArray(disc.tools) && disc.tools.length) {
                lastWebMcpTools = disc.tools;
                webmcpToolsText = Logic.formatWebMcpTools(disc.tools);
              } else {
                lastWebMcpTools = [];
              }
            } catch (e) { lastWebMcpTools = []; }
          }
          var curSkillOrigin = '';
          try { curSkillOrigin = tab && tab.url ? new URL(tab.url).origin : ''; } catch (e) {}
          if (Playbooks && typeof Playbooks.matchSkillHint === 'function' &&
              (step === 1 || (curSkillOrigin && curSkillOrigin !== lastSkillHintOrigin))) {
            var matchedSkillHint = Playbooks.matchSkillHint({ goal: goal, url: tab && tab.url });
            lastSkillHintOrigin = curSkillOrigin;
            if (matchedSkillHint) {
              notice = notice ? (matchedSkillHint + '\n' + notice) : matchedSkillHint;
            }
          }
          var diagnosticsText = '';
          var axTreeText = '';
          var crossOriginFramesNote = '';
          if (state.optInCdp && !customerDataPage && !safety.pause) {
            var cdpOkNow = await ensureCdpAttached(tab.id);
            if (cdpOkNow) {
              if (screencastActiveTabId !== tab.id) {
                screencastActiveTabId = tab.id;
                cdpCall({ type: 'cdp-screencast-start', tabId: tab.id }).catch(function () {});
              }
              var diagRes = await cdpCall({ type: 'cdp-get-diagnostics', tabId: tab.id, clear: true });
              if (diagRes && diagRes.ok && diagRes.diagnostics) {
                var ds = diagRes.diagnostics;
                diagnosticsText = Logic.formatDiagnosticsSummary(ds);
                if (Array.isArray(ds.dialogs) && ds.dialogs.length) {
                  var topDlg = ds.dialogs[ds.dialogs.length - 1];
                  log('ব্রাউজার ডায়ালগ (' + topDlg.type + '): ' + Logic.cleanText(topDlg.message || '', 120), 'step');
                  if (topDlg.type === 'alert') {
                    await cdpCall({ type: 'cdp-handle-dialog', tabId: tab.id, dialogType: 'alert', accept: true });
                  } else {
                    notice = (notice ? notice + ' ' : '') +
                      'পেজে ' + topDlg.type + ' ডায়ালগ খোলা আছে — ব্যবহারকারীর অনুমতি ছাড়া গ্রহণ করা হয়নি।';
                  }
                }
              }
              if ((snapshot.elements || []).length < 4 || somNeeded) {
                var axRes = await cdpCall({ type: 'cdp-get-ax-tree', tabId: tab.id });
                if (axRes && axRes.ok && axRes.axText) axTreeText = axRes.axText;
              }
              if (step === 1 || (curSkillOrigin && curSkillOrigin !== lastSkillHintOrigin)) {
                var frRes = await cdpCall({ type: 'cdp-list-frames', tabId: tab.id });
                if (frRes && frRes.ok && Array.isArray(frRes.frames) && frRes.frames.length) {
                  var xOrigins = frRes.frames.filter(function (f) { return f.origin && f.origin !== curSkillOrigin; })
                    .map(function (f) { return f.origin; }).slice(0, 4);
                  if (xOrigins.length) crossOriginFramesNote = 'ক্রস-অরিজিন iframe শনাক্ত: ' + xOrigins.join(', ');
                }
              }
            }
          } else if (!customerDataPage && !safety.pause && step === 1) {
            try {
              var domFrRes = await withTimeout(sendToTab(tab.id, { type: 'list-cross-origin-frames' }), 600, 'list-frames');
              if (domFrRes && domFrRes.ok && Array.isArray(domFrRes.frames) && domFrRes.frames.length) {
                var domOrigins = domFrRes.frames.map(function (f) { return f.origin; }).slice(0, 4);
                if (domOrigins.length) crossOriginFramesNote = 'ক্রস-অরিজিন iframe শনাক্ত: ' + domOrigins.join(', ');
              }
            } catch (e) {}
          }
          if (crossOriginFramesNote) {
            notice = notice ? (notice + '\n' + crossOriginFramesNote) : crossOriginFramesNote;
          }
          var groundStrat = Logic.selectGroundingStrategy ? Logic.selectGroundingStrategy({
            elementCount: (snapshot.elements || []).length,
            noChangeCount: consecutiveNoChange,
            staleCount: staleCount,
            cdpEnabled: !!state.optInCdp,
            visionEnabled: !!state.visionFallback,
            customerDataPage: !!customerDataPage,
            safetyPause: !!safety.pause
          }) : 'dom';
          if (Logic.updateScratchpad) {
            Logic.updateScratchpad(scratchpad, { url: tab && tab.url, strategy: groundStrat });
          }
          var messages = Logic.buildMessages({
            goal: goal,
            history: correctionContext
              ? Fix.previousHistoryContext(
                  state.interrupt.previousHistory, history)
              : history,
            notice: notice,
            openTabsText: openTabsText,
            scratchpadText: Logic.formatScratchpad ? Logic.formatScratchpad(scratchpad) : '',
            cdpEnabled: !!state.optInCdp,
            researchNotesText: Logic.formatResearchNotes(researchNotes),
            webmcpToolsText: webmcpToolsText,
            diagnosticsText: diagnosticsText,
            axTreeText: axTreeText,
            snapshotText: snapshotText,
            imageDataUrl: capUrl
          });
          notice = '';
          var modelStart = Date.now();
          state.interrupt.phase = 'model';
          state.lastValidRefs = (snapshot.elements || []).map(function (e) { return e.ref; });
          var reply = await askModel(messages, deadline);
          state.interrupt.phase = 'between-steps';
          modelMs = Date.now() - modelStart;
          modelTimings.push(modelMs);
          if (stopped()) return;
          if (!reply.ok) {
            log(reply.error === 'no-lane'
              ? 'কোনো লেনে চাবি বসানো নেই (বা Base URL https নয়)। সেটিংসে গিয়ে একটা লেনে চাবি বসান।'
              : 'মডেল থেকে উত্তর পাওয়া যায়নি (' + reply.error + ')। চাবি/লেন দেখে আবার চেষ্টা করুন।', 'err');
            return;
          }
          action = reply.action;
          laneName = reply.laneName;
          if (Array.isArray(reply.actions) && reply.actions.length > 1) {
            pendingBatch = reply.actions.slice(1);
            log('মাল্টি-অ্যাকশন ব্যাচ: ' + reply.actions.length + 'টি নিরাপদ ধাপ একসাথে চলছে।', 'step');
          }
        }
        /* Interrupt during snapshot/model: apply at this boundary
         * and discard the planned action — replan next iteration. */
        var preAction = await interruptBoundary();
        deadline = state.deadline;
        if (preAction.stop) return;
        if (preAction.acted) { step--; continue; }
        var summary = describeAction(action, snapshot);
        log('ধাপ ' + step + ' (' + laneName + '): ' + summary, 'step');
        timelineTick('ধাপ ' + step + ': ' + summary);
        refreshPreview(tab).catch(function () {});
        state.interrupt.lastStepText = summary;
        miniStep('ধাপ ' + step + '/' + runSettings.maxSteps + ': ' + summary);

        if (action.a === 'done') {
          if (state.useValidator && doneRejectedCount < 3) {
            var doneCheck = Logic.validateDoneClaim(action, snapshot, goal, {
              lastValidation: lastActionValidation,
              actionCount: executedActionCount,
              startUrl: startUrl,
              requireSubmitProof: /\b(submit|apply|register|order|send|book|checkout)\b|সাবমিট|আবেদন|জমা|অর্ডার|পাঠা/i.test(goal)
            });
            if (!doneCheck.ok) {
              doneRejectedCount++;
              notice = 'কাজ শেষ হয়নি বলে যাচাইয়ে ধরা পড়েছে (' + doneRejectedCount + '/3): ' + doneCheck.reasons.join(' ') + ' সমস্যাটা ঠিক করে আবার চেষ্টা করো অথবা প্রমাণসহ ask দাও।';
              history.push({ summary: 'done যাচাইয়ে আটকানো: ' + doneCheck.reasons[0] });
              log('এখনো কাজ পুরো শেষ হয়নি — যাচাই করছি: ' + doneCheck.reasons[0], 'step');
              continue;
            }
          }
          if (state.useValidator && doneRejectedCount >= 3) {
            var finalCheck = Logic.validateDoneClaim(action, snapshot, goal, {
              lastValidation: lastActionValidation,
              actionCount: executedActionCount,
              startUrl: startUrl,
              requireSubmitProof: /\b(submit|apply|register|order|send|book|checkout)\b|সাবমিট|আবেদন|জমা|অর্ডার|পাঠা/i.test(goal)
            });
            if (!finalCheck.ok) {
              runOutcome = 'ask';
              log('আমি নিশ্চিত হতে পারছি না কাজটা পুরো শেষ হয়েছে কিনা — পেজে এখনো বাকি দেখাচ্ছে: ' + finalCheck.reasons[0] + ' একটু দেখে নিয়ে বলুন কী করব।', 'step');
              return;
            }
          }
          runOutcome = 'done';
          /* Cache ONLY a verified done: every step changed the page
           * and the final state differs from the start. A bare model
           * "done" must not poison the route cache for later runs. */
          var finalSignature = Logic.snapshotSignature(snapshot);
          if (startOrigin && Fix.shouldCacheRoute({
            routeCacheable: routeCacheable, steps: routeSteps,
            changes: routeChanges, startSignature: startSignature,
            finalSignature: finalSignature, replay: !!replay,
            local: !!localAction, sensitive: Logic.hasSensitiveText(goal)
          })) {
            state.routeCache[Logic.routeCacheKey(startOrigin, goal)] = {
              steps: routeSteps, updatedAt: Date.now(),
              verified: true, finalSignature: finalSignature
            };
            state.routeCache = Logic.pruneRouteCache(state.routeCache);
            persistRouteCacheMerged();
          } else if (routeSteps.length && !replay) {
            log('শেষ অবস্থা যাচাই হয়নি বলে এই পথ সংরক্ষণ করা হলো না।', 'step');
          }
          /* Recipe save is decoupled from the route cache (type
           * steps poison the route cache but belong in a recipe
           * as placeholders) and keyed by the START url, so the
           * next run on that start page actually hits it. Same
           * verified-done bar: every step observably changed the
           * page and the final state differs from the start. */
          if (startUrl && !replay && !recipeReplay && !localAction &&
              !customerDataPage && Fix.shouldCacheRoute({
                routeCacheable: recipeCacheable, steps: recipeSteps,
                changes: recipeChanges, startSignature: startSignature,
                finalSignature: finalSignature, replay: false,
                local: false, sensitive: Logic.hasSensitiveText(goal)
              })) {
            var recipe = Logic.makeRecipe(startUrl, goal, recipeSteps,
              Date.now(), { finalSignature: finalSignature });
            if (recipe) {
              state.recipes = Logic.pruneRecipes(
                [recipe].concat((state.recipes || []).filter(
                  function (r) { return r.key !== recipe.key; })),
                Date.now());
              storageSet({ baRecipes: state.recipes }).catch(function () {});
              log('recipe সংরক্ষণ হলো (' + recipe.steps.length +
                ' ধাপ, শুরুর পেজ থেকে) — পরের বার locator যাচাই ' +
                'করে আবার চলবে।', 'step');
            }
          }
          if (!Logic.hasSensitiveText(goal)) {
            state.lastCompletedWorkflow = {
              goal: goal,
              origin: startOrigin || state.currentOrigin || '',
              steps: routeSteps.slice(0, Logic.WORKFLOW_MAX_STEPS)
            };
          }
          log(action.note || 'কাজ শেষ।', 'done');
          return;
        }
        if (action.a === 'ask') {
          /* Upload / manual-form handovers: the model asked
           * because the user must act on the page — wait with
           * the watcher instead of ending the run. */
          var askTrigger = Logic.handoverTrigger(snapshot, goal);
          var askProbe = askTrigger.probe;
          var askKinds = askTrigger.handover ? askTrigger.kinds
            : (askProbe.requiredTotal > 0 && askProbe.requiredInvalid > 0 &&
               askProbe.nextDisabled ? ['manual-form'] : []);
          var askNote = String(action.note || '');
          if (askKinds.length &&
              /(\bupload\b|আপলোড|\bfile\b|ফাইল|\bphoto\b|ছবি|\bform\b|ফর্ম|\bmanual\b|নিজে|ভরুন|পূরণ)/i.test(askNote + ' ' + goal)) {
            log(askNote || 'এই ধাপটা নিজে শেষ করুন — শেষ হলে নিজে থেকেই এগোব।', 'step');
            persistRunState('paused');
            var askResumed = await pauseCard(askKinds, {
              tabId: tab.id, snapshot: snapshot, goal: goal,
              kinds: askKinds });
            deadline = state.deadline;
            persistRunState('running');
            if (!askResumed || stopped()) { log('থামানো হয়েছে।', 'err'); return; }
            notice = 'ব্যবহারকারী আপলোড/ফর্মের ধাপটা নিজে শেষ করেছেন — ' +
              'বাকি কাজ এগিয়ে নাও, গোপন ঘরে লিখো না।';
            step--;
            continue;
          }
          /* Inline missing-info card: let user answer directly in chat OR
           * fill the form themselves with auto-watch resume — never drop context. */
          var askAnswer = await showInlineAskCard(
            askNote || 'এই ধাপটা এগোতে কিছু তথ্য লাগছে।',
            Array.isArray(action.missingFields) ? action.missingFields : [],
            tab
          );
          if (stopped() || !askAnswer || askAnswer.mode === 'cancel') {
            runOutcome = 'ask';
            log(askNote || 'আপনার উত্তরের অপেক্ষায় কাজ থামানো হলো।', 'done');
            return;
          }
          if (askAnswer.mode === 'manual') {
            if (api.tabs && api.tabs.update && tab && tab.id != null) {
              try { api.tabs.update(tab.id, { active: true }).catch(function () {}); } catch (e) {}
            }
            persistRunState('paused');
            var manualResumed = await pauseCard(askKinds.length ? askKinds : ['manual-form'], {
              tabId: tab.id, snapshot: snapshot, goal: goal,
              kinds: askKinds.length ? askKinds : ['manual-form']
            });
            deadline = state.deadline;
            persistRunState('running');
            if (!manualResumed || stopped()) { log('থামানো হয়েছে।', 'err'); return; }
            notice = 'ব্যবহারকারী নিজেই পেজে তথ্য পূরণ করেছেন — পেজটা যাচাই করে পরের ধাপ এগিয়ে নাও।';
            step--;
            continue;
          }
          if (askAnswer.mode === 'reply' && askAnswer.text) {
            log(askAnswer.text, 'me');
            var safeAns = Logic.redactSensitiveText(askAnswer.text);
            notice = 'ব্যবহারকারী চ্যাটে প্রয়োজনীয় তথ্য দিয়েছেন: "' + safeAns + '" — এখন কাজটা ঠিক এই ধাপ থেকে এগিয়ে নাও।';
            history.push({ summary: 'ইউজার উত্তর দিয়েছেন' });
            if (Logic.updateScratchpad) {
              Logic.updateScratchpad(scratchpad, { fact: 'ইউজার দিয়েছেন: ' + safeAns });
            }
            step--;
            continue;
          }
          runOutcome = 'ask';
          log(action.note || 'আরও তথ্য লাগবে।', 'done');
          return;
        }

        var target = (snapshot.elements || []).find(function (e) { return e.ref === action.ref; });

        /* Secret typing is forbidden per action, even after a resume:
         * block just this action and tell the model, no pause loop. */
        if ((action.a === 'type' || action.a === 'click') && target && Logic.isSecretElement(target)) {
          notice = 'ওই ঘরটা গোপন (পাসওয়ার্ড/OTP/কার্ড) — সেখানে লেখা যাবে না। অন্য পথ নাও বা ask দাও।';
          history.push({ summary: summary + ' → গোপন ঘরে লেখা আটকানো হয়েছে' });
          continue;
        }
        /* The agent never submits a payment: after a payment
         * handover (or on a payment safety page) a Pay/submit
         * click is blocked, whatever the confirm policy says.
         * The tab_close_only policy itself is unchanged. */
        if (target && (action.a === 'click' ||
            (action.a === 'type' && action.submit)) &&
            Logic.isPaymentElement(target) &&
            ((state.lastHandoverEvaluation &&
              state.lastHandoverEvaluation.kind === 'payment') ||
             safety.reasons.indexOf('payment') !== -1 ||
             safety.reasons.indexOf('payment-iframe') !== -1)) {
          notice = 'পেমেন্ট এজেন্ট নিজে সাবমিট করবে না — ব্যবহারকারী নিজে ' +
            'পেমেন্ট করবেন। আবার পেমেন্ট না করে অবস্থা যাচাই করো বা ask দাও।';
          history.push({ summary: summary + ' → পেমেন্ট সাবমিট আটকানো হয়েছে' });
          continue;
        }
        /* Duplicate-submit idempotency guard: block accidental double click on
         * Submit/Order/Apply buttons while the URL hasn't changed. */
        if (target && (action.a === 'click' || (action.a === 'type' && action.submit)) &&
            Logic.isSubmitElement && Logic.isSubmitElement(target) && Logic.isDuplicateSubmit) {
          var subKey = (target.cssPath || target.label || action.ref) + '|' + action.a;
          if (Logic.isDuplicateSubmit(lastSubmitLock, subKey, tab.url, false)) {
            notice = 'এই সাবমিট বাটনটা একটু আগেই চাপা হয়েছে এবং পেজ এখনো বদলায়নি — দুবার জমা না দিতে ক্লিক আটকানো হলো।';
            history.push({ summary: 'ডুপ্লিকেট সাবমিট আটকানো হয়েছে' });
            log('ডুপ্লিকেট সাবমিট আটকানো হয়েছে — পেজের সাড়া যাচাই করছি।', 'step');
            continue;
          }
          lastSubmitLock = { key: subKey, url: String(tab.url || ''), ts: Date.now() };
        }
        /* No secret store / placeholder resolution exists: a
         * {{secret:…}} type action is blocked, never typed. */
        if (action.a === 'click_at' && (customerDataPage || safety.pause)) {
          notice = 'নিরাপত্তা/কাস্টমার-তথ্যের পেজে কোঅর্ডিনেট ক্লিক বন্ধ — শুধু নির্দিষ্ট ref বা ask ব্যবহার করো।';
          history.push({ summary: summary + ' → প্রাইভেসি কারণে আটকানো হয়েছে' });
          continue;
        }
        if (action.a === 'press_key' && action.key === 'Enter' &&
            ((state.lastHandoverEvaluation &&
              state.lastHandoverEvaluation.kind === 'payment') ||
             safety.reasons.indexOf('payment') !== -1 ||
             safety.reasons.indexOf('payment-iframe') !== -1)) {
          notice = 'পেমেন্ট পেজে Enter চেপে সাবমিট করা যাবে না — ব্যবহারকারী নিজে সম্পন্ন করবেন।';
          history.push({ summary: summary + ' → পেমেন্ট পেজে Enter আটকানো হয়েছে' });
          continue;
        }
        if (action.a === 'type' && Logic.hasSecretPlaceholder(action.text)) {
          notice = 'গোপন মানের placeholder লেখা যাবে না — গোপন ধাপ ব্যবহারকারী নিজে করবেন। অন্য পথ নাও বা ask দাও।';
          history.push({ summary: summary + ' → গোপন placeholder আটকানো হয়েছে' });
          if (recipeReplay) recipeReplay = null;
          continue;
        }

        var sig = Logic.actionSignature(action);
        if (cancelled.has(sig)) {
          if (localAction) { log('থামানো হয়েছে।', 'err'); return; }
          notice = 'ব্যবহারকারী এই কাজটা বাতিল করেছেন, আবার প্রস্তাব করো না। অন্য পথ নাও বা ask দাও।';
          history.push({ summary: summary + ' → ব্যবহারকারী বাতিল করেছেন' });
          continue;
        }
        if (triedNoChange.has(sig)) {
          notice = 'এই কাজটা আগেই করা হয়েছে, পেজে কোনো বদল হয়নি। আবার করো না — অন্য পথ নাও বা ask দাও।';
          history.push({ summary: summary + ' → আগেই চেষ্টা হয়েছে, বদল হয়নি' });
          signatures.push(sig);
          if (Logic.detectLoop(signatures)) {
            log('একই কাজ বারবার হচ্ছে, থামলাম। অন্যভাবে বলে আবার চেষ্টা করুন।', 'err');
            return;
          }
          continue;
        }
        signatures.push(sig);
        if (Logic.detectLoop(signatures)) {
          log('একই কাজ বারবার হচ্ছে, থামলাম। অন্যভাবে বলে আবার চেষ্টা করুন।', 'err');
          return;
        }

        /* Switch/back destinations are resolved BEFORE the
         * decision so allowed_domains gates them early, not
         * after the tab has already switched/gone back. */
        var switchTargetUrl = '';
        var preSwitchTarget = null;
        if (action.a === 'switch_tab') {
          preSwitchTarget = await tabOp(api.tabs.get(action.tabId),
            'tabs.get').catch(function () { return null; });
          switchTargetUrl = preSwitchTarget ? preSwitchTarget.url || '' : '';
        }
        var backTargetUrl = '';
        if (action.a === 'back') {
          for (var vi = visitedUrls.length - 1; vi >= 0; vi--) {
            if (visitedUrls[vi] !== tab.url) {
              backTargetUrl = visitedUrls[vi];
              break;
            }
          }
        }
        /* Confirmation: consequential click/submit, payment/delete
         * even in Allow mode, and risky navigate (cross-origin,
         * private/LAN, credential URL, http). Block origin blocks. */
        var decision = Logic.confirmationDecision({
          action: action, target: target, mode: mode,
          origin: origin, currentUrl: tab.url, siteModes: runSettings.siteModes,
          createdTabIds: agentCreatedTabIds,
          confirmPolicy: state.confirmPolicy,
          allowedDomains: state.allowedDomains,
          targetUrl: switchTargetUrl, backTargetUrl: backTargetUrl
        });
        if ((replay || recipeReplay) &&
            (decision.confirm || decision.blocked)) {
          /* A cached step that now needs confirmation is not replayed
           * silently: abandon the cache, let the model decide. */
          log('সংরক্ষিত পথে এখন অনুমতি লাগবে — মডেল দিয়ে এগোচ্ছি।', 'step');
          replay = null;
          recipeReplay = null;
          step--;
          continue;
        }
        if (decision.blocked) {
          log(Logic.friendlyErrorBn(decision.blocked) + ' ' +
            (action.a === 'navigate' ? Logic.redactUrl(action.url) : summary), 'err');
          cancelled.add(sig);
          history.push({ summary: summary + ' → আটকানো হয়েছে (' + decision.blocked + ')' });
          if (localAction) return;
          notice = 'ওই ঠিকানা/কাজ অনুমোদিত নয়। অন্য পথ নাও বা ask দাও।';
          continue;
        }
        /* Approved close-tab identity (origin+path shown on the
         * card), re-checked at execution: the tab may navigate
         * while the card is up, and approval for the old page
         * must not close a different one. */
        var approvedCloseIdentity = '';
        if (decision.confirm) {
          var tierInfo = Logic.actionRiskTier({
            action: action, target: target, mode: mode,
            origin: origin, currentUrl: tab.url, siteModes: runSettings.siteModes,
            confirmPolicy: state.confirmPolicy,
            allowedDomains: state.allowedDomains,
            targetUrl: switchTargetUrl, backTargetUrl: backTargetUrl
          });
          var cardOrigin = (action.a === 'navigate' ||
              action.a === 'new_tab' || action.a === 'fetch_page')
            ? Logic.originOf(action.url) : origin;
          var sessKey = Logic.sessionApproveKey({
            tier: tierInfo.tier, allowSessionApprove: tierInfo.allowSessionApprove,
            origin: cardOrigin, actionType: action.a, reason: tierInfo.reason,
            destination: Logic.actualDestination(action, target) || action.url || ''
          });
          if (sessKey && sessionAllowedYellow.has(sessKey)) {
            log('আগের সেশন অনুমতি অনুযায়ী চলছে (মাঝারি ঝুঁকি): ' + summary, 'step');
          } else {
            /* Show the destination this action will actually use
             * (click: own formaction || form action / labelled
             * submit; type+Enter: default submitter's formaction
             * || form action). */
            var destRaw = Logic.actualDestination(action, target);
            /* Own destination + ancestor link destination(s), all
             * redacted, all shown on the card (never just the own). */
            var labelledTarget = target && target.labelledControl || {};
            var ancestorRaw = action.a === 'click' && target
              ? [target.ancestorHref, labelledTarget.ancestorHref]
                .filter(Boolean) : [];
            /* actualDestination falls back to the ancestor href when
             * there is no own destination: that one is the ancestor's,
             * not the control's own. */
            var ownRaw = destRaw &&
              ancestorRaw.indexOf(destRaw) === -1 ? destRaw : '';
            var cardDests = Fix.confirmationDestinations(
              ownRaw ? Logic.redactDestination(ownRaw, tab.url) : '',
              ancestorRaw.map(function (d) {
                return Logic.redactDestination(d, tab.url);
              }));
            /* close_tab always asks (every policy, agent-created
             * tabs too): the card must say WHICH tab — title +
             * redacted URL when the tab can be read, else its id.
             * Title/URL go through the same customer/sensitive
             * redaction as every other card/log surface. */
            var closeTabLabel = '';
            if (action.a === 'close_tab') {
              var closeInfo = await tabOp(api.tabs.get(action.tabId),
                'tabs.get').catch(function () { return null; });
              if (stopped()) return;
              approvedCloseIdentity =
                Logic.tabCloseIdentity(closeInfo);
              if (closeInfo && (closeInfo.title || closeInfo.url)) {
                cardOrigin = Logic.originOf(closeInfo.url || '') ||
                  cardOrigin;
                var closeTitle = Logic.redactSensitiveText(
                  Logic.redactCustomerText(
                    Logic.cleanText(closeInfo.title || '', 80)));
                closeTabLabel = 'ট্যাব বন্ধ: ' +
                  (closeTitle ? '"' + closeTitle + '" ' : '') +
                  Logic.redactUrl(closeInfo.url || '');
              } else {
                closeTabLabel = 'ট্যাব বন্ধ: #' + action.tabId;
              }
            }
            var approved = await confirmCard({
              origin: cardOrigin,
              label: action.a === 'close_tab'
                ? closeTabLabel
                : (action.a === 'navigate'
                  ? 'অন্য পেজে যাওয়া: ' + Logic.redactUrl(action.url)
                  : (target ? Logic.redactSensitiveText(
                      Logic.redactCustomerText(target.label || '')) : summary)),
              destination: destRaw ? Logic.redactDestination(destRaw, tab.url) : '',
              destinations: cardDests,
              text: action.a === 'type' && target &&
                  (Logic.isSecretElement(target) ||
                   Logic.customerFieldCategory(target) || target.shopFilled)
                ? '[গোপন]'
                : (action.a === 'type'
                  ? Logic.redactSensitiveText(
                      Logic.redactCustomerText(action.text || '')) : ''),
              tier: tierInfo.tier,
              allowSessionApprove: tierInfo.allowSessionApprove
            });
            if (stopped()) return;
            if (approved === 'session' && sessKey) {
              sessionAllowedYellow.add(sessKey);
              log('এই কাজের জন্য ' + cardOrigin + '-এ মাঝারি ঝুঁকির অনুমতি মনে রাখা হলো (পেমেন্ট/ডিলিট/পাসওয়ার্ড তবু জিজ্ঞেস করবে)।', 'step');
            } else if (!approved) {
              if (localAction) { log('থামানো হয়েছে।', 'err'); return; }
              cancelled.add(sig);
              history.push({ summary: summary + ' → ব্যবহারকারী অনুমতি দেননি' });
              notice = 'ব্যবহারকারী ওই কাজটা বাতিল করেছেন। আবার প্রস্তাব করো না।';
              continue;
            }
          }
        }
        /* Gate resolved: an interrupt queued during the gate applies
         * BEFORE this action executes — stop prevents it, a
         * correction/pause/choice discards it and replans. */
        var postGate = await interruptBoundary();
        deadline = state.deadline;
        if (postGate.stop) return;
        if (postGate.acted) { step--; continue; }

        /* Executing: interrupts queue until this step finishes —
         * never mid click/type/navigate. */
        state.interrupt.phase = 'executing';
        var result;
        var execStart = Date.now();
        /* Tab ids before a click/type, so a JS window.open to a
         * disallowed domain is caught right after the action
         * instead of being discovered (or read) later. */
        var preActionTabIds = null;
        if (Logic.allowedDomainsConfigured(state.allowedDomains) &&
            (action.a === 'click' || action.a === 'type')) {
          var preTabs = await tabOp(api.tabs.query({}), 'tabs.query')
            .catch(function () { return null; });
          if (preTabs) {
            preActionTabIds = new Set(preTabs.map(function (t) {
              return t && t.id;
            }));
          }
        }
        if ((action.a === 'navigate' || action.a === 'new_tab' || action.a === 'fetch_page') && action.url) {
          var exfilCheck = Logic.checkUrlExfiltration(action.url, origin, []);
          if (!exfilCheck.safe) {
            log('নিরাপত্তার কারণে সন্দেহজনক URL পাঠানো আটকানো হয়েছে (' + exfilCheck.reason + ')।', 'err');
            history.push({ summary: summary + ' → ডেটা-লিক ঝুঁকিতে URL আটকানো হয়েছে' });
            notice = 'এই URL-এ সংবেদনশীল ডেটা/প্যারামিটার অন্য ডোমেইনে যাচ্ছে বলে আটকানো হয়েছে। অন্য পথ নাও।';
            continue;
          }
        }
        if (action.a === 'navigate') {
          try {
            /* Restricted current tab -> new active tab + repin;
             * normal tab -> update in place, brought to front. */
            await navigateWorkTab(tab, action.url);
          } catch (e) {
            log('পেজে যাওয়া যায়নি। ' + Logic.friendlyErrorBn(e), 'err');
            return;
          }
          if (stopped()) return;
          await sleepInterruptible(800, deadline);
          if (stopped()) return;
          await waitForTabReady(state.pinnedTabId, deadline, 10000);
          if (stopped()) return;
          result = { ok: true, change: 'navigated' };
        } else if (action.a === 'back') {
          var beforeUrl = tab.url;
          var backError = null;
          try { await tabOp(api.tabs.goBack(tab.id), 'tabs.goBack'); }
          catch (e) { backError = e; }
          if (stopped()) return;
          if (backError) {
            /* Honest result: goBack failed, do not claim navigation. */
            log('পেছনে যাওয়া যায়নি (আগের পেজ নেই বা ব্রাউজার আটকেছে)।', 'err');
            history.push({ summary: summary + ' → পেছনে যাওয়া ব্যর্থ' });
            notice = 'পেছনে যাওয়া যায়নি। অন্য পথ নাও বা ask দাও।';
            if (localAction) return;
            continue;
          }
          await sleepInterruptible(800, deadline);
          if (stopped()) return;
          var landed = await tabOp(api.tabs.get(tab.id), 'tabs.get')
            .catch(function () { return null; });
          if (landed && (Logic.siteModeFor(runSettings.siteModes, Logic.originOf(landed.url)) === 'block' || !Logic.domainAllowed(landed.url, state.allowedDomains))) {
            log('পেছনে গিয়ে Block করা সাইটে পৌঁছেছে — এজেন্ট থামল।', 'err');
            return;
          }
          result = { ok: true,
            change: landed && landed.url !== beforeUrl ? 'navigated' : 'no_change' };
        } else if (action.a === 'new_tab') {
          if (!Logic.domainAllowed(action.url, state.allowedDomains)) {
            log('নতুন ট্যাবের ডোমেইন অনুমোদিত তালিকায় নেই — খোলা হয়নি।',
              'err');
            history.push({ summary: summary + ' → ডোমেইন আটকানো হয়েছে' });
            notice = 'ওই ডোমেইন অনুমোদিত নয়। অন্য পথ নাও বা ask দাও।';
            continue;
          }
          if (!Logic.isPublicHttpUrl(action.url)) {
            log('নিরাপত্তার কারণে এই ঠিকানায় নতুন ট্যাব খোলা হয়নি।', 'err');
            history.push({ summary: summary + ' → অনিরাপদ URL আটকানো হয়েছে' });
            notice = 'শুধু পাবলিক http/https ঠিকানায় নতুন ট্যাব খোলা যাবে।';
            continue;
          }
          try {
            var newActive = action.active !== false;
            var openedTab = await tabOp(api.tabs.create({ url: action.url, active: newActive }), 'tabs.create');
            if (openedTab && typeof openedTab.id === 'number') {
              agentCreatedTabIds.add(openedTab.id);
              if (newActive) {
                state.pinnedTabId = openedTab.id;
                state.lastTabId = openedTab.id;
                tab = openedTab;
                showPinned(openedTab, 'created');
              }
            }
            if (stopped()) return;
            await sleepInterruptible(800, deadline);
            if (stopped()) return;
            if (newActive && openedTab && typeof openedTab.id === 'number') {
              var settledTab = await waitForTabReady(openedTab.id, deadline, 12000);
              if (stopped()) return;
              if (settledTab) {
                tab = settledTab;
                showPinned(settledTab, 'created');
              }
              if (state.miniVisible && !state.miniUserHidden) {
                miniSend('mini-show', state.miniText, state.miniCollapsed);
              }
            }
            var openedLanded = openedTab && typeof openedTab.id === 'number'
              ? await tabOp(api.tabs.get(openedTab.id), 'tabs.get')
                  .catch(function () { return null; })
              : null;
            if (openedLanded &&
                !Logic.domainAllowed(openedLanded.url,
                  state.allowedDomains)) {
              log('নতুন ট্যাব redirect হয়ে অনুমোদিত তালিকার বাইরে ' +
                'গেছে — এজেন্ট থামল: ' +
                Logic.originOf(openedLanded.url), 'err');
              return;
            }
            result = { ok: true, change: 'navigated', url: action.url };
          } catch (ntErr) {
            log('নতুন ট্যাব খোলা যায়নি। ' + Logic.friendlyErrorBn(ntErr), 'err');
            history.push({ summary: summary + ' → নতুন ট্যাব ব্যর্থ' });
            notice = 'নতুন ট্যাব খোলা যায়নি। navigate বা fetch_page চেষ্টা করো।';
            continue;
          }
        } else if (action.a === 'switch_tab') {
          try {
            var switchTarget = await tabOp(api.tabs.get(action.tabId), 'tabs.get');
            var panelHref = api.runtime && api.runtime.getURL ? api.runtime.getURL('panel.html') : '';
            if (!switchTarget || !Logic.isWebTab(switchTarget) || Logic.isRestrictedTabUrl(switchTarget.url) ||
                (panelHref && switchTarget.url && switchTarget.url.indexOf(panelHref) === 0)) {
              history.push({ summary: summary + ' → সীমাবদ্ধ ট্যাব' });
              notice = 'ওই ট্যাবে কাজ করা যাবে না। অন্য tabId বা new_tab ব্যবহার করো।';
              continue;
            }
            if (Logic.siteModeFor(runSettings.siteModes, Logic.originOf(switchTarget.url)) === 'block' || !Logic.domainAllowed(switchTarget.url, state.allowedDomains)) {
              history.push({ summary: summary + ' → Block করা সাইট' });
              notice = 'ওই ট্যাবের সাইট Block করা আছে। অন্য ট্যাবে যাও।';
              continue;
            }
            await tabOp(api.tabs.update(action.tabId, { active: true }), 'tabs.update');
            state.pinnedTabId = action.tabId;
            tab = switchTarget;
            await sleepInterruptible(500, deadline);
            if (stopped()) return;
            result = { ok: true, change: 'navigated', url: switchTarget.url };
          } catch (swErr) {
            history.push({ summary: summary + ' → ট্যাব বদল ব্যর্থ' });
            notice = 'ওই ট্যাব পাওয়া যায়নি। খোলা ট্যাব তালিকা দেখে আবার চেষ্টা করো।';
            continue;
          }
        } else if (action.a === 'close_tab') {
          try {
            var panelSelfUrl = api.runtime && api.runtime.getURL ? api.runtime.getURL('panel.html') : '';
            var closeTarget = await tabOp(api.tabs.get(action.tabId), 'tabs.get').catch(function () { return null; });
            if (!closeTarget || (panelSelfUrl && closeTarget.url && closeTarget.url.indexOf(panelSelfUrl) === 0)) {
              history.push({ summary: summary + ' → প্যানেল/অজানা ট্যাব বন্ধ আটকানো' });
              notice = 'প্যানেল ট্যাব বা অজানা ট্যাব বন্ধ করা যাবে না।';
              continue;
            }
            /* TOCTOU re-check: close only the page the user
             * approved on the card. If the tab navigated (or its
             * identity could not be captured) since approval, do
             * not close — the model may re-propose close_tab and
             * the user gets a fresh card for the current page. */
            if (!Logic.closeTabIdentityMatches(
                approvedCloseIdentity, closeTarget)) {
              log('⛔ ট্যাবটা অনুমতির পর বদলে গেছে (অন্য পেজে গেছে) — বন্ধ করা হয়নি। বন্ধ করতে হলে আবার অনুমতি লাগবে।', 'err');
              history.push({ summary: summary + ' → অনুমতির পর ট্যাব বদলে যাওয়ায় বন্ধ আটকানো' });
              notice = 'ট্যাবটা অনুমতির পর অন্য পেজে চলে গেছে, তাই বন্ধ করা হয়নি। এখনকার পেজটাই বন্ধ করতে চাইলে আবার close_tab প্রস্তাব করো — ব্যবহারকারী নতুন করে অনুমতি দেবেন।';
              continue;
            }
            await tabOp(api.tabs.remove(action.tabId), 'tabs.remove');
            agentCreatedTabIds.delete(action.tabId);
            if (state.pinnedTabId === action.tabId) {
              var remainTabs = await tabOp(api.tabs.query({}), 'tabs.query').catch(function () { return []; });
              var fallbackWeb = (remainTabs || []).find(function (t) {
                return t && t.id !== action.tabId && Logic.isWebTab(t) &&
                  Logic.domainAllowed(t.url, state.allowedDomains) &&
                  Logic.siteModeFor(runSettings.siteModes, Logic.originOf(t.url)) !== 'block' &&
                  !Logic.isRestrictedTabUrl(t.url) &&
                  !(panelSelfUrl && t.url && t.url.indexOf(panelSelfUrl) === 0);
              });
              if (fallbackWeb) {
                state.pinnedTabId = fallbackWeb.id;
                tab = fallbackWeb;
                await tabOp(api.tabs.update(fallbackWeb.id, { active: true }), 'tabs.update').catch(function () {});
              } else {
                log('শেষ কাজের ট্যাব বন্ধ হয়েছে — কোনো ওয়েব ট্যাব খোলা নেই।', 'done');
                runOutcome = 'done';
                return;
              }
            }
            result = { ok: true, change: 'changed' };
          } catch (clErr) {
            history.push({ summary: summary + ' → ট্যাব বন্ধ ব্যর্থ' });
            notice = 'ট্যাব বন্ধ করা যায়নি।';
            continue;
          }
        } else if (action.a === 'fetch_page') {
          var fetched = await fetchPublicPageSafe(action.url, deadline);
          if (stopped()) return;
          if (!fetched.ok) {
            history.push({ summary: summary + ' → ব্যর্থ (' + fetched.error + ')' });
            notice = 'ব্যাকগ্রাউন্ড fetch ব্যর্থ (' + fetched.error + ')। দরকার হলে new_tab বা navigate ব্যবহার করো।';
            result = { ok: false, change: 'no_change' };
          } else {
            researchNotes = Logic.appendResearchNote(researchNotes, {
              url: fetched.url,
              title: fetched.title,
              summary: fetched.text.slice(0, 300)
            });
            var linkHint = (fetched.links || []).slice(0, 5).map(function (lnk) {
              return lnk.label + ' (' + lnk.url + ')';
            }).join(' | ');
            notice = 'fetch_page ফলাফল [' + fetched.url + ']' +
              (fetched.title ? ' — ' + fetched.title : '') + ':\n' +
              fetched.text.slice(0, 420) +
              (linkHint ? '\nলিংক: ' + linkHint : '');
            history.push({ summary: summary + ' → পড়া হয়েছে (' + fetched.text.length + ' অক্ষর)' });
            result = { ok: true, change: 'changed', url: fetched.url };
          }
        } else if (action.a === 'webmcp_call') {
          if (!state.useWebMcp) {
            notice = 'WebMCP সেটিংস বন্ধ আছে — সাধারণ ব্রাউজার অ্যাকশন ব্যবহার করো।';
            result = { ok: false, change: 'no_change' };
          } else {
            var mcpEntry = lastWebMcpTools.find(function (t) { return t.name === action.tool; });
            if (!mcpEntry || mcpEntry.origin !== origin) {
              notice = 'অনুমোদিত WebMCP টুল পাওয়া যায়নি বা সাইট বদলে গেছে।';
              result = { ok: false, change: 'no_change' };
            } else {
              var mcpOk = true;
              if (mcpEntry.needsConfirm) {
                mcpOk = await confirmCard({
                  title: 'WebMCP টুল চালানোর অনুমতি',
                  reason: 'এই টুলটি সাইটে পরিবর্তন আনতে পারে: ' + mcpEntry.name,
                  actionLabel: mcpEntry.name,
                  origin: origin,
                  detail: mcpEntry.description || '',
                  tier: 'yellow',
                  allowSessionApprove: false
                });
              }
              if (!mcpOk || stopped()) {
                result = { ok: false, change: 'no_change' };
                notice = 'ব্যবহারকারী WebMCP টুল চালানোর অনুমতি দেননি।';
              } else {
                var mcpRes = await withTimeout(sendToTab(tab.id, {
                  type: 'webmcp-call',
                  tool: action.tool,
                  args: action.args || {},
                  expectedOrigin: origin
                }), 5000, 'webmcp-call').catch(function () { return null; });
                if (mcpRes && mcpRes.ok) {
                  notice = 'WebMCP ফলাফল (' + action.tool + '): ' + (mcpRes.result || 'সম্পন্ন');
                  history.push({ summary: summary + ' → সম্পন্ন' });
                  result = { ok: true, change: 'changed' };
                } else {
                  notice = 'WebMCP টুল ব্যর্থ হয়েছে — সাধারণ UI অ্যাকশন ব্যবহার করো।';
                  result = { ok: false, change: 'no_change' };
                }
              }
            }
          }
        } else if (action.a === 'upload_file') {
          var sentUp = Logic.evaluateSentinelPolicy ? Logic.evaluateSentinelPolicy({
            action: action, pageUrl: tab.url, allowedDomains: state.allowedDomains, customerDataPage: !!customerDataPage
          }) : { decision: 'confirm', reason: 'local-file-upload', reversible: false, action: 'upload_file' };
          if (Logic.appendSentinelEvent) {
            sentinelLog = Logic.appendSentinelEvent(sentinelLog, Object.assign({ url: tab.url }, sentUp));
            state.sentinelLog = sentinelLog;
          }
          if (sentUp.decision === 'block') {
            notice = 'Sentinel নীতিতে ফাইল আপলোড আটকানো হয়েছে (' + sentUp.reason + ')।';
            result = { ok: false, blocked: sentUp.reason, change: 'no_change' };
          } else if (!state.optInCdp) {
            notice = 'ফাইল আপলোডের জন্য সেটিংসে ঐচ্ছিক CDP মোড চালু করুন অথবা নিজে ফাইল বেছে নিন।';
            result = { ok: false, change: 'no_change' };
          } else {
            var upOk = await confirmCard({
              title: 'ফাইল আপলোডের অনুমতি',
              reason: 'স্থানীয় ফাইল এই সাইটে আপলোড করা হবে:',
              actionLabel: 'আপলোড',
              origin: origin,
              detail: (action.files || []).join(', '),
              tier: 'red',
              allowSessionApprove: false
            });
            if (!upOk || stopped()) {
              result = { ok: false, change: 'no_change' };
              notice = 'ব্যবহারকারী ফাইল আপলোডের অনুমতি দেননি।';
            } else if (await ensureCdpAttached(tab.id)) {
              var upTargetEl = (snapshot.elements || []).find(function (e) { return e.ref === action.ref; });
              var upSel = action.selector || (upTargetEl && upTargetEl.cssPath) || 'input[type="file"]';
              var upRes = await cdpCall({
                type: 'cdp-set-file-path',
                tabId: tab.id,
                selector: upSel,
                files: action.files,
                confirmed: true
              });
              if (upRes && upRes.ok) {
                log('✓ CDP ফাইল আপলোড সম্পন্ন (' + (upRes.count || 1) + 'টি)', 'done');
                result = { ok: true, cdpUsed: true, change: 'changed' };
              } else {
                notice = 'ফাইল আপলোড ব্যর্থ হয়েছে (' + ((upRes && upRes.error) || 'error') + ')।';
                result = { ok: false, change: 'no_change' };
              }
            } else {
              result = { ok: false, change: 'no_change' };
            }
          }
        } else {
          if (Logic.evaluateSentinelPolicy && Logic.appendSentinelEvent) {
            var sEval = Logic.evaluateSentinelPolicy({
              action: action, pageUrl: tab.url, allowedDomains: state.allowedDomains, customerDataPage: !!customerDataPage
            });
            sentinelLog = Logic.appendSentinelEvent(sentinelLog, Object.assign({ url: tab.url }, sEval));
            state.sentinelLog = sentinelLog;
            if (sEval.decision === 'block') {
              notice = 'Sentinel নীতিতে এই কাজটি আটকানো হয়েছে (' + sEval.reason + ')।';
              result = { ok: false, blocked: sEval.reason, change: 'no_change' };
            }
          }
          if (!result && action.a === 'click_at' && state.optInCdp && !customerDataPage && !safety.pause) {
            var cdpAtOk = await ensureCdpAttached(tab.id);
            if (cdpAtOk) {
              var atVw = Number((snapshot && snapshot.viewport && snapshot.viewport.w) || 1280);
              var atVh = Number((snapshot && snapshot.viewport && snapshot.viewport.h) || 720);
              var atX = action.normalized ? Math.round((action.x / 1000) * atVw) : Math.round(action.x);
              var atY = action.normalized ? Math.round((action.y / 1000) * atVh) : Math.round(action.y);
              var cdpAtRes = await cdpCall({ type: 'cdp-mouse-click', tabId: tab.id, x: Math.max(0, atX), y: Math.max(0, atY) });
              if (cdpAtRes && cdpAtRes.ok) {
                log('CDP trusted click: (' + atX + ', ' + atY + ')', 'step');
                result = { ok: true, cdpUsed: true, change: 'changed', coords: { x: atX, y: atY } };
              }
            }
          }
          if (!result) {
            result = await sendToTab(tab.id, {
              type: 'execute', action: action, snapshotId: snapshot.snapshotId,
              runId: runId, deadline: deadline
            }, { beforeUrl: tab.url });
          }
          if (action.a === 'extract_structured' && result && result.ok && Array.isArray(result.rows)) {
            if (Logic.updateScratchpad) {
              Logic.updateScratchpad(scratchpad, {
                url: tab.url,
                extractedRows: result.rows.length,
                fact: 'তোলা হয়েছে ' + result.rows.length + ' সারি (' + (action.selector || 'auto') + ')'
              });
            }
            notice = 'তোলা তথ্য (' + result.rows.length + ' সারি): ' + JSON.stringify(result.rows.slice(0, 12)).slice(0, 600);
          }
          if (stopped()) return;
          if (result && result.stopped) { log('থামানো হয়েছে।', 'err'); return; }
          if (state.optInCdp && !customerDataPage && !safety.pause && result && !result.blocked && !result.stale) {
            if (action.a === 'press_key' && result.change === 'no_change') {
              if (await ensureCdpAttached(tab.id)) {
                var cdpKeyRes = await cdpCall({ type: 'cdp-dispatch-key', tabId: tab.id, key: action.key });
                if (cdpKeyRes && cdpKeyRes.ok) {
                  log('CDP trusted key: ' + action.key, 'step');
                  result = Object.assign({}, result, { ok: true, cdpUsed: true, change: 'changed' });
                }
              }
            } else if (action.a === 'click' && (!result.ok || result.change === 'no_change') && result.coords) {
              if (await ensureCdpAttached(tab.id)) {
                var cdpClkRes = await cdpCall({
                  type: 'cdp-mouse-click', tabId: tab.id,
                  x: result.coords.x, y: result.coords.y
                });
                if (cdpClkRes && cdpClkRes.ok) {
                  log('CDP ফলব্যাক ক্লিক প্রয়োগ করা হয়েছে।', 'step');
                  result = Object.assign({}, result, { ok: true, cdpUsed: true, change: 'changed' });
                }
              }
            } else if (action.a === 'type' && !result.ok && result.reason === 'value-not-set' &&
                result.coords && (!target || !Logic.isSecretElement(target))) {
              if (await ensureCdpAttached(tab.id)) {
                await cdpCall({ type: 'cdp-mouse-click', tabId: tab.id, x: result.coords.x, y: result.coords.y });
                var cdpTxtRes = await cdpCall({ type: 'cdp-insert-text', tabId: tab.id, text: action.text || '' });
                if (cdpTxtRes && cdpTxtRes.ok) {
                  if (action.submit) {
                    await cdpCall({ type: 'cdp-dispatch-key', tabId: tab.id, key: 'Enter' });
                  }
                  log('CDP ফলব্যাক টাইপ প্রয়োগ করা হয়েছে।', 'step');
                  result = Object.assign({}, result, { ok: true, cdpUsed: true, change: 'changed' });
                }
              }
            }
          }
        }
        var execMs = Date.now() - execStart;
        var stepMs = Date.now() - stepStart;
        stepTimings.push(stepMs);
        log('সময়: ধাপ ' + stepMs + 'ms' +
          (modelMs ? ' (মডেল ' + modelMs + 'ms' : ' (লোকাল') +
          ', কাজ ' + execMs + 'ms)', 'step');

        /* Landed-domain check for EVERY action (navigate/click/
         * type-submit/back/switch/new_tab redirects included):
         * if the work tab — or a tab the action just opened — is
         * now outside allowed_domains, stop before its content
         * is snapshotted or sent to the model. */
        if (Logic.allowedDomainsConfigured(state.allowedDomains)) {
          var landedTab = state.pinnedTabId != null
            ? await tabOp(api.tabs.get(state.pinnedTabId), 'tabs.get')
                .catch(function () { return null; })
            : null;
          if (landedTab && Logic.isWebTab(landedTab) &&
              !Logic.isRestrictedTabUrl(landedTab.url) &&
              !Logic.domainAllowed(landedTab.url, state.allowedDomains)) {
            log('কাজের পর অনুমোদিত তালিকার বাইরের ডোমেইনে ' +
              'পৌঁছেছে — এজেন্ট থামল: ' +
              Logic.originOf(landedTab.url), 'err');
            return;
          }
          if (action.a === 'back' && landedTab) {
            while (visitedUrls.length > 1 &&
                visitedUrls[visitedUrls.length - 1] !== landedTab.url) {
              visitedUrls.pop();
            }
          }
          if (preActionTabIds) {
            var postTabs = await tabOp(api.tabs.query({}), 'tabs.query')
              .catch(function () { return null; });
            var badNewTab = (postTabs || []).find(function (t) {
              return t && !preActionTabIds.has(t.id) &&
                Logic.isWebTab(t) &&
                !Logic.isRestrictedTabUrl(t.url) &&
                !Logic.domainAllowed(t.url, state.allowedDomains);
            });
            if (badNewTab) {
              log('কাজের ফলে অনুমোদিত তালিকার বাইরের ডোমেইনে ' +
                'নতুন ট্যাব খুলেছে — এজেন্ট থামল: ' +
                Logic.originOf(badNewTab.url), 'err');
              return;
            }
          }
        }

        if (result && result.restricted) {
          log(RESTRICTED_TAB_BN, 'err');
          return;
        }
        if (result && result.injectionFailureKind) {
          log(result.error || Logic.friendlyErrorBn(
            result.injectionFailureKind), 'err');
          return;
        }
        if (result && result.unknownOutcome) {
          log('কাজটা হয়েছে কিনা নিশ্চিত হওয়া যাচ্ছে না (পেজের উত্তর আসেনি) — ' +
            'একই কাজ আবার না করে থামলাম। পেজ দেখে আবার শুরু করুন।', 'err');
          return;
        }
        if (result && result.stale) {
          routeCacheable = false; /* unexpected page change: route unverified */
          recipeCacheable = false;
          recipeReplay = null;
          staleCount++;
          log('পেজ বদলে গেছে, আবার দেখছি (' + staleCount + ')…', 'step');
          history.push({ summary: summary + ' → পেজ বদলে গিয়েছিল, আবার দেখা হচ্ছে' });
          if (staleCount >= 3) {
            log('পেজ বারবার বদলে যাচ্ছে, থামলাম। পেজ স্থির হলে আবার শুরু করুন।', 'err');
            return;
          }
          await withTimeout(sendToTab(tab.id, { type: 'wait-settle', timeoutMs: 900 }), 1400, 'wait-settle')
            .catch(function () {});
          if (stopped()) return;
          step--;
          continue;
        }
        staleCount = 0;

        if (result && result.blocked === 'secret-field') {
          notice = 'ওই ঘরটা গোপন — সেখানে লেখা যাবে না। অন্য পথ নাও বা ask দাও।';
          history.push({ summary: summary + ' → গোপন ঘরে লেখা আটকানো হয়েছে' });
          continue;
        }

        var change = (result && result.change) || 'error';
        if (action.a === 'click' || action.a === 'click_at' || action.a === 'type' || action.a === 'press_key' || action.a === 'select' || action.a === 'select_option' || action.a === 'hover') {
          try {
            await withTimeout(sendToTab(tab.id, { type: 'wait-settle', timeoutMs: 850 }), 1400, 'wait-settle');
          } catch (settleErr) {}
        }
        if (state.useValidator && (action.a === 'click' || action.a === 'click_at' || action.a === 'type' || action.a === 'press_key' || action.a === 'select_option')) {
          try {
            var afterValSnap = await withTimeout(sendToTab(tab.id, { type: 'snapshot', showBadges: !!state.showBadges }), 1800, 'validator-snapshot');
            if (afterValSnap && afterValSnap.ok && afterValSnap.snapshot) {
              lastActionValidation = Logic.validateActionOutcome(action, snapshot, afterValSnap.snapshot);
              if (!lastActionValidation.ok) {
                notice = (notice ? notice + ' ' : '') +
                  'যাচাই সতর্কতা: ' + lastActionValidation.issues.join('; ');
              }
            }
          } catch (valErr) {}
        }
        var verifiedRes = Logic.isActionVerified({
          action: action, change: change,
          beforeUrl: tab.url, afterUrl: (result && result.url) || tab.url
        });
        if (verifiedRes.verified && change !== 'waited') {
          hasAnyProgress = true;
          consecutiveNoChange = 0;
        } else if (change === 'no_change') {
          consecutiveNoChange++;
        }
        recentOutcomes.push({
          change: change, verified: verifiedRes.verified,
          url: Logic.redactUrl((result && result.url) || tab.url || ''),
          sig: prevSignature, actionSig: sig
        });
        if (recentOutcomes.length > 10) recentOutcomes.shift();
        if (change === 'no_change') {
          triedNoChange.add(sig);
          var heal = Logic.nextSelfHealStrategy({ attempt: consecutiveNoChange - 1, action: action, reason: 'no_change' });
          notice = heal === 'scroll-into-view'
            ? 'আগের কাজে বদল হয়নি — স্ক্রল করে লক্ষ্যটা সামনে আনো বা অন্য পথ নাও।'
            : 'আগের কাজে পেজে কোনো বদল হয়নি। একই কাজ আবার করো না, অন্য পথ নাও।';
        }
        if (Logic.isProgressStalled(recentOutcomes, 6)) {
          log('কাজ একই চক্রে আটকে গেছে (কোনো নতুন অগ্রগতি নেই), থামলাম।', 'err');
          return;
        }
        if (pendingBatch.length && (change === 'error' || change === 'no_change' || change === 'navigated' || (result && result.stale))) {
          pendingBatch = [];
        }
        if (Logic.updateScratchpad) {
          Logic.updateScratchpad(scratchpad, {
            url: tab && tab.url,
            failure: (change === 'error' || change === 'no_change') ? summary : ''
          });
        }
        history.push({ summary: summary + ' → ' + change });
        var subProg = Logic.evaluateSubtaskProgress
          ? Logic.evaluateSubtaskProgress(action, change, lastActionValidation)
          : { completed: verifiedRes.verified && change === 'navigated' };
        taskPlan = Logic.advanceTaskPlan(taskPlan, {
          status: 'running',
          subtaskCompleted: !!subProg.completed
        });
        renderPlanBar(taskPlan, step, runSettings.maxSteps, Date.now() - startedAt);
        saveCheckpoint({
          goal: goal, tabId: state.pinnedTabId, url: tab.url,
          step: step, maxSteps: runSettings.maxSteps,
          elapsedMs: Date.now() - startedAt,
          extensionsUsed: extensionsUsed,
          status: 'running', plan: taskPlan, history: history
        });
        persistRunState('running');
        if (replay) {
          if ((change === 'no_change' && action.a !== 'wait') || change === 'error') {
            log('সংরক্ষিত পথে বদল হয়নি — মডেল দিয়ে এগোচ্ছি।', 'step');
            replay = null;
            routeCacheable = false;
          } else {
            replayIndex++;
            if (replayIndex >= replay.length) {
              /* Replay completion is verified against the final page
               * state recorded when the route was cached; a mismatch
               * is NOT claimed as done — the model takes over. */
              var verifyRes = await sendToTab(tab.id, { type: 'snapshot' })
                .catch(function () { return null; });
              if (stopped()) return;
              var replayFinal = verifyRes && verifyRes.ok
                ? Logic.snapshotSignature(verifyRes.snapshot) : '';
              if (Fix.replayVerified(replayEntry, replayFinal)) {
                runOutcome = 'done';
                log('সংরক্ষিত পথ শেষ — শেষ অবস্থা যাচাই হয়েছে, কাজ সম্পন্ন।', 'done');
                return;
              }
              log('সংরক্ষিত পথ শেষ হলেও শেষ অবস্থা মিলল না — মডেল দিয়ে যাচাই করছি।', 'step');
              replay = null;
              routeCacheable = false;
              notice = 'সংরক্ষিত পথ চালানো হয়েছে কিন্তু শেষ অবস্থা যাচাই হয়নি। ' +
                'পেজ দেখে কাজ শেষ হলে done দাও, না হলে বাকিটা করো।';
            }
          }
        } else if (recipeReplay) {
          if ((change === 'no_change' && action.a !== 'wait') ||
              change === 'error') {
            log('recipe-এর ধাপে বদল হয়নি — মডেল দিয়ে এগোচ্ছি।',
              'step');
            recipeReplay = null;
            recipeCacheable = false;
          } else {
            recipeReplayIndex++;
            if (recipeReplayIndex >= recipeReplay.steps.length) {
              /* Verified completion only: final page signature must
               * match the one recorded when the recipe was learned.
               * Otherwise the model verifies — done is not claimed. */
              var recipeVerifyRes = state.pinnedTabId != null
                ? await sendToTab(state.pinnedTabId, { type: 'snapshot' })
                    .catch(function () { return null; })
                : null;
              if (stopped()) return;
              var recipeFinal = recipeVerifyRes && recipeVerifyRes.ok
                ? Logic.snapshotSignature(recipeVerifyRes.snapshot) : '';
              if (recipeReplay.finalSignature && recipeFinal &&
                  recipeReplay.finalSignature === recipeFinal) {
                state.recipes = Logic.touchRecipe(
                  state.recipes, recipeReplay.key, Date.now());
                storageSet({ baRecipes: state.recipes })
                  .catch(function () {});
                runOutcome = 'done';
                log('recipe শেষ — শেষ অবস্থা যাচাই হয়েছে, ' +
                  'কাজ সম্পন্ন।', 'done');
                return;
              }
              log('recipe শেষ হলেও শেষ অবস্থা যাচাই হয়নি — ' +
                'মডেল দিয়ে যাচাই করছি।', 'step');
              recipeReplay = null;
              recipeCacheable = false;
              notice = 'recipe চালানো হয়েছে কিন্তু শেষ অবস্থা ' +
                'যাচাই হয়নি। পেজ দেখে কাজ শেষ হলে done দাও, ' +
                'না হলে বাকিটা করো।';
            }
          }
        } else if (!localAction) {
          var rstep2 = { a: action.a };
          if (target && !Logic.isSecretElement(target) &&
              !target.shopFilled) {
            rstep2.label = Logic.redactSnapshotText(
              target.label || target.placeholder || '', true);
            rstep2.role = target.role || '';
            rstep2.context = Logic.redactSnapshotText(
              target.contextLabel || '', true);
          }
          if (action.a === 'click' && target) {
            rstep2.fingerprint = target.fingerprint;
            rstep2.consequential = Logic.isConsequentialElement(target) || decision.confirm;
            rstep2.secret = Logic.isSecretElement(target);
          }
          if (action.a === 'navigate') rstep2.url = action.url;
          if (action.a === 'scroll') rstep2.dir = action.dir;
          if (action.a === 'wait') rstep2.ms = action.ms;
          /* Only steps that observably changed the page enter the
           * route (a wait counts as 'waited'); a no_change/error step
           * makes the whole route unverified and uncacheable. */
          var effectiveChange = action.a === 'wait' && change === 'no_change'
            ? 'waited' : change;
          if (Logic.isCacheableStep(rstep2) && !decision.confirm &&
              Fix.POSITIVE_CHANGES.indexOf(effectiveChange) !== -1) {
            routeSteps.push(rstep2);
            routeChanges.push(effectiveChange);
          } else routeCacheable = false;
          /* Recipe learning: locator + placeholder only. The typed
           * value itself is never copied into the recipe step;
           * sanitizeRecipeStep/makeRecipe reject personal labels,
           * submit/secret/customer steps and unsafe URLs, and any
           * such step poisons the whole recipe. */
          var recipeStep = null;
          if (action.a === 'click' || action.a === 'type') {
            var isSelectTarget = target &&
              (String(target.tag || '').toLowerCase() === 'select' ||
               target.role === 'combobox' || target.role === 'listbox');
            recipeStep = {
              a: action.a === 'type' && isSelectTarget
                ? 'select' : action.a,
              label: target
                ? (target.label || target.placeholder || '') : '',
              role: target ? target.role || '' : '',
              tag: target ? target.tag || '' : '',
              context: target ? target.contextLabel || '' : '',
              /* Selenium IDE-style alternative locators for
               * self-heal; buildAlternativeLocators returns []
               * for secret/customer targets and drops dynamic
               * or personal locator values. */
              locators: target
                ? Logic.buildAlternativeLocators(target) : [],
              submit: !!action.submit,
              consequential: !!(target &&
                (Logic.isConsequentialElement(target) ||
                 decision.confirm)),
              secret: !!(target && Logic.isSecretElement(target)),
              customer: !!(target &&
                (Logic.customerFieldCategory(target) ||
                 target.shopFilled)) || customerDataPage
            };
          } else if (action.a === 'navigate') {
            recipeStep = { a: 'navigate', url: action.url };
          } else if (action.a === 'scroll') {
            recipeStep = { a: 'scroll', dir: action.dir };
          } else if (action.a === 'wait') {
            recipeStep = { a: 'wait', ms: action.ms };
          } else if (action.a === 'back') {
            recipeStep = { a: 'back' };
          }
          if (recipeStep && !decision.confirm && !customerDataPage &&
              Fix.POSITIVE_CHANGES.indexOf(effectiveChange) !== -1 &&
              Logic.makeRecipe(startUrl || tab.url, goal,
                recipeSteps.concat([recipeStep]))) {
            recipeSteps.push(recipeStep);
            recipeChanges.push(effectiveChange);
          } else {
            recipeCacheable = false;
          }
        }
        if (action.a === 'navigate' && tab && tab.url && Logic.pushUndoEntry) {
          undoStack = Logic.pushUndoEntry(undoStack, { kind: 'navigate', url: tab.url });
        }
        if (change !== 'error' && action.a !== 'wait') executedActionCount++;
        if (localAction && !localDone) {
          localDone = true;
          runOutcome = 'done';
          log('লোকাল কমান্ড শেষ (' + stepMs + 'ms)।', 'done');
          return;
        }
        /* Adaptive long-run extension: offer more steps/time only when making genuine progress. */
        if (state.longRunMode && !state.stopRequested &&
            (step >= runSettings.maxSteps || Date.now() >= deadline - 10000)) {
          await maybeExtendBudget(step);
          if (state.stopRequested) return;
        }
      }
      log('সর্বোচ্চ ধাপ শেষ। কাজটা ছোট করে আবার বলুন, বা সেটিংসে ধাপ/দীর্ঘ কাজের মোড বাড়ান।', 'err');
    } catch (err) {
      runOutcome = 'error';
      log(Logic.friendlyErrorBn(err), 'err');
    } finally {
      if (state.takeoverTimer) { clearInterval(state.takeoverTimer); state.takeoverTimer = null; }
      releaseWakeLock();
      if (screencastActiveTabId != null && api.runtime && typeof api.runtime.sendMessage === 'function') {
        try { api.runtime.sendMessage({ type: 'cdp-screencast-stop', tabId: screencastActiveTabId }).catch(function () {}); } catch (e) {}
        screencastActiveTabId = null;
      }
      if (state.optInCdp && (cdpAttachedTabId != null || state.pinnedTabId != null) && api.runtime && typeof api.runtime.sendMessage === 'function') {
        var detId = cdpAttachedTabId != null ? cdpAttachedTabId : state.pinnedTabId;
        cdpAttachedTabId = null;
        try { api.runtime.sendMessage({ type: 'cdp-detach', tabId: detId }).catch(function () {}); } catch (e) {}
      }
      renderPlanBar(null);
      if (runOutcome === 'done' || state.stopRequested) {
        clearCheckpoint();
      }
      persistRunState(state.stopRequested && runOutcome === 'finished'
        ? 'stopped' : runOutcome);
      state.runSettings = null;
      if (runOutcome === 'done' && agentCreatedTabIds && agentCreatedTabIds.size > 0) {
        offerTempTabCleanup(Array.from(agentCreatedTabIds));
      }
      if (stepTimings.length) {
        var ts = Logic.timingSummary(stepTimings);
        var ms2 = Logic.timingSummary(modelTimings);
        log('সময়ের হিসাব: ধাপ p50 ' + ts.p50 + 'ms, p95 ' + ts.p95 + 'ms' +
          (modelTimings.length ? '; মডেল p50 ' + ms2.p50 + 'ms, p95 ' + ms2.p95 + 'ms' : '') +
          ' (' + ts.count + ' ধাপ)', 'step');
      }
      /* Interrupt state: this task's history is preserved, queued /
       * awaiting new task survives for drainQueuedTask() after the
       * lease is released. Mini bubble stays (collapsed) so the mic
       * remains available for the next command. */
      state.interrupt.previousHistory = history.slice();
      state.interrupt.history = [];
      state.interrupt.corrections = [];
      state.interrupt.pendingIntent = null;
      state.interrupt.pendingQueue = [];
      state.interrupt.pendingStop = null;
      state.interrupt.phase = 'between-steps';
      state.interrupt.status = 'idle';
      state.interrupt.step = currentStep;
      if (runOutcome === 'done') {
        state.lastStoppedGoal = '';
        state.lastStoppedTabId = null;
        state.miniActionMode = 'none';
        state.miniActionMeta = null;
        miniStep('কাজ শেষ — নতুন কাজ বলতে মাইক চাপুন', true);
      } else {
        state.lastStoppedGoal = originalGoal || '';
        state.lastStoppedTabId = state.pinnedTabId != null ? state.pinnedTabId : state.lastTabId;
        if (state.lastStoppedGoal) {
          miniAction('stopped', 'কাজ থেমেছে — এখান থেকেই "চালিয়ে যান" চাপুন বা বলুন', null, false);
        } else {
          miniStep('কাজ থেমেছে — নতুন কাজ বলতে মাইক চাপুন', true);
        }
      }
      hideCursor();
      state.runActive = false;
      state.running = false;
      finishTimeline();
      recordTaskHistory(originalGoal,
        state.stopRequested && runOutcome === 'finished'
          ? 'stopped' : runOutcome, 'browser');
      state.pinnedTabId = null;
      state.pinnedSource = null;
      $('start').disabled = false;
      $('start').textContent = 'শুরু করুন';
      setStatus('প্রস্তুত');
      setWorking('idle');
      refreshPreview().catch(function () {});
      refreshSiteMode().catch(function () {});
    }
  }

  /* ---------- Nexus server: pairing, free lane, coding/website ---------- */
  var Nexus = globalThis.BrowserAgentNexus || null;

  function stepTick(text, cls) {
    var row = document.createElement('div');
    row.className = 'step-tick ' + (cls || 'running');
    var tick = document.createElement('span');
    tick.className = 'tick';
    tick.textContent = cls === 'done' ? '✓' : '…';
    var label = document.createElement('span');
    label.textContent = Logic.redactSensitiveText(String(text || '')).slice(0, 240);
    row.appendChild(tick); row.appendChild(label);
    $('log').appendChild(row);
    row.scrollIntoView({ block: 'nearest' });
    return { done: function () {
      row.className = 'step-tick done'; tick.textContent = '✓';
    } };
  }
  function renderDiffCard(text) {
    if (!Nexus) return;
    var lines = Nexus.diffLines(text, 120);
    if (!lines.length) return;
    var card = document.createElement('div');
    card.className = 'diff-card';
    var head = document.createElement('strong');
    head.textContent = 'পরিবর্তন (diff)';
    var pre = document.createElement('pre');
    lines.forEach(function (l) {
      var span = document.createElement('span');
      span.className = l.kind === 'add' ? 'diff-add' : (l.kind === 'del' ? 'diff-del' : '');
      span.textContent = l.text + '\n';
      pre.appendChild(span);
    });
    card.appendChild(head); card.appendChild(pre);
    $('log').appendChild(card);
  }
  function questionCard(ev) {
    state.cardKind = 'confirm';
    return showCard(function (card, done) {
      var answers = {};
      var questions = Array.isArray(ev.questions) ? ev.questions : [];
      var title = document.createElement('p');
      title.textContent = 'একটু জানতে চাই — উত্তর দিলে কাজ এগোবে:';
      card.appendChild(title);
      questions.slice(0, 4).forEach(function (q, qi) {
        var qp = document.createElement('p');
        qp.textContent = String(q.question || q.text || ('প্রশ্ন ' + (qi + 1)));
        card.appendChild(qp);
        var key = String(q.id || q.question || ('q' + qi));
        (Array.isArray(q.options) ? q.options : []).slice(0, 6).forEach(function (opt) {
          var label = typeof opt === 'string' ? opt : String(opt.label || opt.value || '');
          if (!label) return;
          var btn = document.createElement('button');
          btn.type = 'button'; btn.textContent = label;
          btn.addEventListener('click', function () {
            answers[key] = [label];
            btn.classList.add('mode-on');
          });
          card.appendChild(btn);
        });
        var input = document.createElement('input');
        input.type = 'text'; input.placeholder = 'নিজে লিখুন (ঐচ্ছিক)';
        input.setAttribute('aria-label', qp.textContent);
        input.addEventListener('change', function () {
          if (input.value.trim()) answers[key] = [input.value.trim()];
        });
        card.appendChild(input);
      });
      var row = document.createElement('div'); row.className = 'row';
      var send = document.createElement('button');
      send.type = 'button'; send.textContent = 'উত্তর পাঠান';
      send.addEventListener('click', function () {
        done({ answers: answers, skipped: false }, true);
      });
      var skip = document.createElement('button');
      skip.type = 'button'; skip.textContent = 'বাদ দিন';
      skip.addEventListener('click', function () {
        done({ answers: {}, skipped: true }, true);
      });
      row.appendChild(send); row.appendChild(skip);
      card.appendChild(row);
    }, 5 * 60 * 1000);
  }

  /* Server free lane for one browser-agent step. Returns parsed
   * action or null (caller falls back to bulk-key lanes). */
  async function askServerLane(messages, deadline) {
    if (!Nexus || !state.serverPairingId) return null;
    var timeout = Logic.modelTimeoutMs(deadline, Date.now(), 30000);
    if (timeout <= 0) return null;
    var controller = new AbortController();
    state.abort = controller;
    var timer = setTimeout(function () { controller.abort(); }, timeout);
    var stopCheck = setInterval(function () {
      if (state.stopRequested || Date.now() >= deadline) controller.abort();
    }, 200);
    try {
      var res = await Nexus.streamChat(fetch, {
        pairingId: state.serverPairingId, messages: messages, mode: 'general',
        sessionId: state.codingSessionId || undefined,
        customSystemInstruction: 'তুমি ব্রাউজার এজেন্টের মডেল। উত্তরে ঠিক একটি JSON action দাও, আর কিছু নয়। কোনো টুল চালাবে না, ওয়েবসাইট বানাবে না।',
        signal: controller.signal, bypassCache: true
      });
      if (!res.ok || !res.text) return null;
      var parsed = Logic.parseAction(res.text);
      return parsed.ok ? { ok: true, action: parsed.action, laneName: 'সার্ভার ফ্রি লেন' } : null;
    } catch (e) { return null; }
    finally { clearTimeout(timer); clearInterval(stopCheck); }
  }

  async function runCoding(goal, modeTab) {
    if (!Nexus) { log('সার্ভার ক্লায়েন্ট পাওয়া যায়নি।', 'err'); return; }
    if (!state.serverPairingId) {
      log('কোডিং/ওয়েবসাইট মোডে আগে সেটিংসে ৬ অঙ্কের পেয়ারিং কোড দিয়ে সার্ভারে লগইন করুন।', 'err');
      var settings = $('settings'); if (settings) settings.open = true;
      return;
    }
    if (!state.codingSessionId) {
      state.codingSessionId = Nexus.newSessionId();
      storageSet({ baCodingSessionId: state.codingSessionId }).catch(function () {});
    }
    updateCodingSessionLabel();
    /* Coding goals go to the server: a raw customer name/number
     * in the goal (or in earlier session messages restored from
     * storage) is masked before anything is sent or persisted. */
    var safeGoal = Logic.redactPersonalGoalText(goal);
    var prompt = modeTab === 'website'
      ? 'একটি সম্পূর্ণ ওয়েবসাইট বানাও: ' + safeGoal
      : safeGoal;
    state.codingMessages = state.codingMessages.map(function (m) {
      return { role: m.role,
        content: Logic.redactPersonalGoalText(m.content || '') };
    });
    state.codingMessages.push({ role: 'user', content: prompt });
    state.codingMessages = state.codingMessages.slice(-24);
    log(goal, 'me');
    setStatus(modeTab === 'website' ? 'ওয়েবসাইট বানানো চলছে…' : 'কোডিং চলছে…');
    var controller = new AbortController();
    state.abort = controller;
    var liveText = log('', 'done');
    var currentTick = null;
    var res = await Nexus.streamChat(fetch, {
      pairingId: state.serverPairingId, messages: state.codingMessages,
      mode: 'coding', sessionId: state.codingSessionId,
      signal: controller.signal,
      onEvent: function (ev) {
        if (ev.type === 'text' && typeof ev.text === 'string') {
          liveText.textContent = Logic.redactSensitiveText(ev.text).slice(0, 12000);
        } else if (ev.type === 'action' && ev.action) {
          if (currentTick) currentTick.done();
          currentTick = stepTick(String(ev.action), 'running');
          miniStep(String(ev.action).slice(0, 120));
        } else if (ev.type === 'action_step' && ev.step) {
          var label = ev.step.label || ev.step.title || ev.step.details || ev.step.detail || 'ধাপ';
          if (ev.step.status === 'done' || ev.step.status === 'completed') {
            stepTick(String(label), 'done');
          } else {
            if (currentTick) currentTick.done();
            currentTick = stepTick(String(label), 'running');
          }
        } else if (ev.type === 'agent_status') {
          stepTick(String(ev.agent || 'এজেন্ট') + ': ' + String(ev.status || ''),
            ev.status === 'done' ? 'done' : 'running');
        } else if (ev.type === 'file_modified' && ev.filePath) {
          stepTick('ফাইল: ' + ev.filePath, 'done');
        } else if (ev.type === 'preview_ready' && ev.url) {
          log('প্রিভিউ তৈরি: ' + Logic.redactUrl(String(ev.url)), 'done');
        } else if (ev.type === 'ask_question' && ev.questionId) {
          questionCard(ev).then(function (ans) {
            if (!ans || ans === false) ans = { answers: {}, skipped: true };
            var safeAnswers = {};
          Object.keys(ans.answers || {}).forEach(function (k) {
            safeAnswers[k] = (ans.answers[k] || []).map(function (v) {
              return Logic.redactPersonalGoalText(String(v));
            });
          });
          return Nexus.answerQuestion(fetch, state.serverPairingId,
              ev.questionId, safeAnswers, ans.skipped);
          }).catch(function () {});
        } else if (ev.type === 'error' && ev.error) {
          log('সার্ভার: ' + Logic.redactSensitiveText(String(ev.error)).slice(0, 300), 'err');
        }
      }
    });
    if (currentTick) currentTick.done();
    if (state.stopRequested || res.error === 'aborted') {
      log('থামানো হয়েছে।', 'err');
      recordTaskHistory(goal, 'stopped', modeTab);
      return;
    }
    if (!res.ok) {
      recordTaskHistory(goal, 'error', modeTab);
      log(res.status === 401
        ? 'সার্ভার লগইন মেয়াদ শেষ/ভুল — সেটিংসে আবার পেয়ারিং কোড বসান।'
        : 'সার্ভার সাড়া দেয়নি (' + (res.error || 'ত্রুটি') + ') — একটু পরে আবার চেষ্টা করুন।', 'err');
      return;
    }
    if (res.text) {
      liveText.textContent = Logic.redactSensitiveText(res.text).slice(0, 12000);
      renderDiffCard(res.text);
      state.codingMessages.push({ role: 'assistant', content: res.text.slice(0, 8000) });
      storageSet({ baCodingMessages: state.codingMessages.slice(-12).map(function (m) {
        return { role: m.role,
          content: Logic.redactPersonalGoalText(m.content) };
      }) }).catch(function () {});
    }
    setStatus('প্রস্তুত');
    recordTaskHistory(goal, 'done', modeTab);
  }
  function updateCodingSessionLabel() {
    var el = $('coding-session');
    if (el) el.textContent = 'কোডিং সেশন: ' +
      (state.codingSessionId ? state.codingSessionId.slice(-6) : 'নতুন');
    var row = $('coding-row');
    if (row) row.hidden = !(state.activeChatTool === 'coding' || state.activeChatTool === 'website');
  }
  function updatePairStatus() {
    var el = $('pair-status');
    var masked = Nexus && state.serverPairingId ? Nexus.maskPairingId(state.serverPairingId) : '';
    if (el) el.textContent = state.serverPairingId
      ? '✓ সার্ভারে লগইন করা আছে (x-nexus-pairing: ' + masked + ') — ফ্রি লেন আগে চলবে।'
      : 'লগইন করা নেই — ফ্রি লেনের জন্য ৬ অঙ্কের পেয়ারিং কোড বসান।';
    var un = $('unpair-btn');
    if (un) un.hidden = !state.serverPairingId;
  }
  function applyTheme(theme) {
    state.theme = theme;
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.setAttribute('data-theme', theme);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    var btn = $('theme-toggle');
    if (btn) btn.textContent = theme === 'dark' ? '☀️ লাইট' : '🌙 ডার্ক';
  }
  var CHAT_TOOL_META = {
    form: { title: 'ফর্ম পূরণ ও কাস্টমার প্রোফাইল', sub: 'পাসওয়ার্ড/OTP/CAPTCHA/পেমেন্টের ধাপে থেমে যাবে — ওগুলো নিজে করবেন।', reply: 'নিচে ফর্ম পূরণ ও কাস্টমার প্রোফাইলের কার্ড খুলে দিয়েছি। তথ্য শুধু এই কম্পিউটারেই থাকে; পাসওয়ার্ড/OTP/পেমেন্ট নিজে করবেন।' },
    photo: { title: 'পাসপোর্ট ছবি / Resize / Compress', sub: 'আকার ও সর্বোচ্চ KB ঠিক করে ছবি তৈরি বা 4×6 শিট বানান।', reply: 'নিচে ছবি তৈরির কার্ড খুলে দিয়েছি। ছবি বেছে নিয়ে পাসপোর্ট/ভিসা/স্ট্যাম্প আকার ও সর্বোচ্চ KB সেট করুন।' },
    pdf: { title: 'PDF — মার্জ / ভাগ / প্রিন্ট', sub: 'একাধিক PDF জোড়া দিন, পৃষ্ঠা ভাগ করুন বা সরাসরি প্রিন্ট করুন।', reply: 'নিচে PDF ও প্রিন্টের কার্ড খুলে দিয়েছি। ফাইল বেছে মার্জ, ভাগ বা প্রিন্ট করুন।' },
    print: { title: 'প্রিন্ট ও PDF টুল', sub: 'ফাইল বেছে প্রিন্ট বাটনে চাপ দিন।', reply: 'নিচে প্রিন্ট কার্ড খুলে দিয়েছি। PDF বা ডকুমেন্ট বেছে "প্রিন্ট" বোতামে চাপ দিন।' },
    scan: { title: 'ফোনে স্ক্যান → Desktop (QR)', sub: 'QR স্ক্যান করে ছবি তুলুন; তথ্য যাচাইয়ের পর ফর্মে বসবে।', reply: 'নিচে QR স্ক্যান কার্ড খুলে দিয়েছি। "ফোনে স্ক্যান শুরু করুন" চেপে ছবি তুলুন।' },
    ocr: { title: 'ডকুমেন্ট স্ক্যান / লেখা বের করা (OCR)', sub: 'ছবি বা লেখা থেকে NID, মোবাইল, ইমেইল ও জন্ম তারিখ বের করুন।', reply: 'নিচে ডকুমেন্ট স্ক্যান (OCR) কার্ড খুলে দিয়েছি। ছবি দিন বা লেখা paste করুন।' },
    paper: { title: 'কাগজ সোজা করে স্ক্যান', sub: 'বাঁকা ছবি থেকে কাগজের ধার ধরে সোজা করুন (কম্পিউটারেই)।', reply: 'নিচে কাগজ সোজা করার কার্ড খুলে দিয়েছি। ছবি বেছে সোজা করুন।' },
    photoclear: { title: 'AI ছবি পরিষ্কার', sub: 'আগে local পরিষ্কার করুন; চাইলে অনুমতি নিয়ে AI site-এ পাঠান।', reply: 'নিচে ছবি পরিষ্কারের কার্ড খুলে দিয়েছি। আগে Local পরিষ্কার ব্যবহার করলে ছবি কোথাও যাবে না।' },
    upload: { title: 'আপলোড ফাইল যাচাই', sub: 'ফাইলের আকার (KB) ও ধরন ঠিক আছে কিনা পরীক্ষা করুন।', reply: 'নিচে আপলোড যাচাই কার্ড খুলে দিয়েছি। ফাইল বেছে নিয়ে সীমা ও ধরন যাচাই করুন।' },
    coding: { title: 'কোডিং ও GitHub ওয়ার্কস্পেস', sub: 'রেপো, ব্রাঞ্চ, ফাইল এডিটর, diff অনুমোদন ও চেকপয়েন্ট।', reply: 'নিচে কোডিং ও GitHub ওয়ার্কস্পেস খুলে দিয়েছি। রেপো বেছে ফাইল খুলুন বা diff দেখে কমিট করুন।' },
    website: { title: 'ওয়েবসাইট বিল্ডার (Hybrid)', sub: 'prompt বানান, builder ZIP import করুন ও repo-তে push করুন।', reply: 'নিচে ওয়েবসাইট বিল্ডার খুলে দিয়েছি। বাংলায় বর্ণনা লিখে prompt তৈরি করুন বা ZIP import করুন।' },
    services: { title: 'সরকারি সেবা প্লেবুক ও কাজের খাতা', sub: 'খাজনা, নামজারি, জন্ম নিবন্ধন, ই-পাসপোর্ট, Teletalk ও NID — ধাপ, প্রি-পেমেন্ট ও লোকাল রসিদ খাতা।', reply: 'নিচে সরকারি সেবা প্লেবুক ও কাজের খাতা খুলে দিয়েছি। ক্যাপচা, OTP, পাসওয়ার্ড ও পেমেন্ট PIN আপনি নিজে সম্পন্ন করবেন।' }
  };
  var SkillsCatalog = (typeof globalThis !== 'undefined' && globalThis.BrowserAgentSkillsCatalog) || null;
  var Playbooks = (typeof globalThis !== 'undefined' && globalThis.BrowserAgentPlaybooks) || null;
  function detectChatToolIntent(text) {
    var t = String(text || '').trim();
    if (!t) return '';
    if (Playbooks && typeof Playbooks.detectServicePlaybook === 'function') {
      var pbHit = Playbooks.detectServicePlaybook(t);
      if (pbHit) {
        state.pendingPlaybookId = pbHit.id;
        return 'services';
      }
    }
    if (/কাজের\s*খাতা|রসিদ\s*খাতা|দোকানের\s*খাতা|হিসাব\s*খাতা|ledger|সরকারি\s*সেবা/i.test(t)) return 'services';
    if (/ছবি\s*পরিষ্কার|ফটো\s*পরিষ্কার|photo\s*clear|enhance\s*photo|blur\s*fix|পরিষ্কার\s*ছবি/i.test(t)) return 'photoclear';
    if (/কাগজ\s*সোজা|পেপার\s*সোজা|straighten|perspective\s*scan|বাঁকা\s*ছবি|বাকা\s*ছবি/i.test(t)) return 'paper';
    if (/ফোনে\s*স্ক্যান|phone\s*scan|qr\s*স্ক্যান|qr\s*scan|কিউআর\s*স্ক্যান/i.test(t)) return 'scan';
    if (/ডকুমেন্ট\s*স্ক্যান|লেখা\s*বের|nid\s*বের|\bocr\b|scan\s*doc|স্ক্যান\s*কর|^স্ক্যান$|^scan$/i.test(t)) return 'ocr';
    if (/পাসপোর্ট\s*ছবি|ভিসা\s*ছবি|স্ট্যাম্প\s*ছবি|স্বাক্ষর\s*ছবি|ছবি\s*বানাও|ছবি\s*বানান|ছবি\s*রিসাইজ|ছবি\s*ছোট|photo\s*resize|passport\s*photo|4x6|4×6|resize\s*photo|^ছবি$|^photo$/i.test(t)) return 'photo';
    if (/^প্রিন্ট(\s*করো|\s*করুন|\s*দাও)?$|^print(\s*it|\s*now|\s*this)?$|প্রিন্ট\s*কর|pdf\s*প্রিন্ট/i.test(t)) return 'print';
    if (/pdf\s*(মার্জ|ভাগ|একত্র|জোড়া|merge|split|প্রিন্ট|print)|পিডিএফ\s*(মার্জ|ভাগ|প্রিন্ট)|^pdf$|^পিডিএফ$/i.test(t)) return 'pdf';
    if (/আপলোড\s*(যাচাই|চেক|ঠিক)|upload\s*check|ফাইল\s*(যাচাই|চেক|kb)/i.test(t)) return 'upload';
    if (/^ফর্ম(\s*পূরণ|\s*ফিলাপ|\s*ভরো|\s*ভর্তি)?(\s*করো|\s*করুন)?$|কাস্টমার\s*(প্রোফাইল|তথ্য|সেভ|লিস্ট|তালিকা)|আবেদন\s*ফর্ম|দোকানের\s*ফর্ম|shop\s*form|fill\s*form|customer\s*profile|ফর্ম\s*পূরণ\s*(করো|করুন)|খোলা\s*পেজের\s*ফর্ম/i.test(t)) return 'form';
    if (/^কোড(\s*ঠিক|\s*লেখো|\s*বানাও|\s*রিভিউ)?|^কোডিং$|github\s*(repo|pr|branch|ci|actions)|fix\s*ci|কোডিং\s*ওয়ার্কস্পেস/i.test(t)) return 'coding';
    if (/ওয়েবসাইট\s*(বানাও|বানান|তৈরি)|^ওয়েবসাইট$|বাইরের\s*বিল্ডার|hybrid\s*builder|website\s*builder|build\s*(a\s*)?website/i.test(t)) return 'website';
    return '';
  }
  function closeChatTool() {
    state.activeChatTool = '';
    var sheet = $('chat-tool-sheet');
    if (sheet) sheet.hidden = true;
    var cw = $('coding-workspace');
    if (cw) cw.hidden = true;
    var shop = $('shop-section');
    if (shop) shop.hidden = true;
    var svc = $('services-section');
    if (svc) svc.hidden = true;
    var printBtn = $('shop-print');
    if (printBtn) printBtn.classList.remove('is-focus-target');
    document.querySelectorAll('.dock-btn[data-chat-tool]').forEach(function (b) {
      b.classList.remove('is-active');
      b.setAttribute('aria-pressed', 'false');
    });
    updateCodingSessionLabel();
  }
  function openChatTool(tool, opts) {
    opts = opts || {};
    var meta = CHAT_TOOL_META[tool];
    if (!meta) { closeChatTool(); return; }
    state.activeChatTool = tool;
    var sheet = $('chat-tool-sheet');
    var title = $('chat-tool-title');
    var sub = $('chat-tool-sub');
    var cw = $('coding-workspace');
    var shop = $('shop-section');
    var svc = $('services-section');
    if (title) title.textContent = meta.title;
    if (sub) sub.textContent = meta.sub;
    var isCoding = tool === 'coding' || tool === 'website';
    var isServices = tool === 'services';
    if (isServices) {
      if (shop) shop.hidden = true;
      if (cw) cw.hidden = true;
      if (svc) svc.hidden = false;
      if (typeof renderServicePlaybook === 'function') {
        var nextPb = state.pendingPlaybookId || state.activePlaybookId || 'ldtax';
        state.pendingPlaybookId = '';
        renderServicePlaybook(nextPb);
      }
      if (typeof renderLedgerList === 'function') renderLedgerList();
    } else if (isCoding) {
      if (svc) svc.hidden = true;
      if (shop) shop.hidden = true;
      if (cw) {
        cw.hidden = false;
        ensureCodingWorkspaceMounted();
        var authCard = $('gh-auth-card');
        var hybridCard = $('hybrid-card');
        var wbCard = cw.querySelector('.cw-workbench');
        if (authCard) authCard.hidden = false;
        if (hybridCard) hybridCard.hidden = tool !== 'website';
        if (wbCard) wbCard.hidden = tool !== 'coding';
      }
    } else {
      if (svc) svc.hidden = true;
      if (cw) cw.hidden = true;
      if (shop) {
        shop.hidden = false;
        var cardKey = tool === 'print' ? 'pdf' : tool;
        shop.querySelectorAll('[data-shop-tool]').forEach(function (el) {
          el.hidden = el.getAttribute('data-shop-tool') !== cardKey;
        });
      }
    }
    var printBtn = $('shop-print');
    if (printBtn) printBtn.classList.toggle('is-focus-target', tool === 'print');
    if (sheet) {
      sheet.hidden = false;
      if (opts.scroll !== false) {
        try { sheet.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
        catch (e) { sheet.scrollIntoView(); }
      }
    }
    document.querySelectorAll('.dock-btn[data-chat-tool]').forEach(function (b) {
      var active = b.getAttribute('data-chat-tool') === tool;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    updateCodingSessionLabel();
    if (opts.announce) log(meta.reply, 'step');
    if (tool === 'print' && printBtn && opts.focus !== false) {
      try { printBtn.focus(); } catch (e) {}
    }
  }
  function setModeTab() {
    state.modeTab = 'browser';
    var live = $('browser-live');
    if (live) live.hidden = false;
    var goal = $('goal');
    if (goal) goal.placeholder = 'যেকোনো কাজ লিখুন… (ফর্ম পূরণ, পাসপোর্ট ছবি, PDF, স্ক্যান, প্রিন্ট বা ব্রাউজ)';
    updateCodingSessionLabel();
  }

  /* ---------- Direct GitHub + Editor + File Tree + Diff + Undo ---------- */
  var GH = globalThis.BrowserAgentGitHub || null;
  var Ed = globalThis.BrowserAgentEditor || null;
  var cwState = {
    mounted: false,
    editor: null,
    checkpoints: Ed ? Ed.createCheckpointStore(15) : null,
    tokenMasked: '',
    clientId: '',
    connected: false,
    repo: '',
    branch: 'main',
    files: [],
    activePath: '',
    activeSha: '',
    originalContent: '',
    pendingDiff: null,
    pollTimer: null,
    pollGeneration: 0,
    pollInFlight: false,
    pollDueAt: 0
  };
  function sendBg(msg) {
    /* Exactly ONE sendMessage call. The old code called it, and if the
     * return value was not a promise (callback-style Chromium/Lemur)
     * called it AGAIN — duplicating device-start/device-poll, which
     * drives GitHub into slow_down and can orphan the shown code. */
    return new Promise(function (resolve) {
      var settled = false;
      var timer = setTimeout(function () { done(null); }, 25000);
      function done(resp) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        var err = api.runtime && api.runtime.lastError;
        if (err && !resp) resolve({ ok: false, error: 'runtime' });
        else resolve(resp || { ok: false, error: 'empty' });
      }
      try {
        if (globalThis.browser) {
          Promise.resolve(api.runtime.sendMessage(msg)).then(done, function () { done(null); });
        } else {
          var r = api.runtime.sendMessage(msg, done);
          if (r && typeof r.then === 'function') r.then(done, function () { done(null); });
        }
      } catch (e) { done(null); }
    });
  }
  function updateGhStatus(text) {
    var el = $('gh-status');
    if (el) el.textContent = text;
    var loginBox = $('gh-login-box');
    var repoBox = $('gh-repo-box');
    var logoutBtn = $('gh-logout-btn');
    if (loginBox) loginBox.hidden = cwState.connected;
    if (repoBox) repoBox.hidden = !cwState.connected;
    if (logoutBtn) logoutBtn.hidden = !cwState.connected;
  }
  function updateUndoRedoButtons() {
    var u = $('editor-undo-btn');
    var r = $('editor-redo-btn');
    if (u) u.disabled = !(cwState.editor && cwState.editor.canUndo());
    if (r) r.disabled = !(cwState.editor && cwState.editor.canRedo());
  }
  function renderCheckpoints() {
    var listEl = $('checkpoint-list');
    var undoBtn = $('checkpoint-undo-btn');
    if (!listEl || !cwState.checkpoints) return;
    var items = cwState.checkpoints.list();
    if (undoBtn) undoBtn.disabled = !items.length;
    listEl.textContent = '';
    items.slice(0, 8).forEach(function (cp) {
      var li = document.createElement('li');
      var btn = document.createElement('button');
      btn.type = 'button';
      var dt = new Date(cp.at).toLocaleTimeString('bn-BD');
      btn.textContent = '↩ ' + cp.label + ' — ' + cp.filePath + ' (' + dt + ')';
      btn.addEventListener('click', function () {
        var restored = cwState.checkpoints.restore(cp.id);
        if (!restored) return;
        cwState.activePath = restored.filePath;
        var fl = $('editor-file-label'); if (fl) fl.textContent = restored.filePath;
        if (cwState.editor) {
          cwState.editor.setLanguage(Ed.detectLang(restored.filePath));
          cwState.editor.setValue(restored.content, true);
        }
        updateUndoRedoButtons();
        renderCheckpoints();
        log('চেকপয়েন্ট ফিরিয়ে আনা হয়েছে: ' + restored.filePath, 'done');
      });
      li.appendChild(btn);
      listEl.appendChild(li);
    });
  }
  function saveEditorCheckpoint(label) {
    if (!cwState.checkpoints || !cwState.editor) return;
    var path = cwState.activePath || 'scratch.txt';
    cwState.checkpoints.push({
      label: label || 'সংরক্ষিত অবস্থা',
      filePath: path,
      content: cwState.editor.getValue()
    });
    renderCheckpoints();
  }
  function renderFileTree(filterText) {
    var ul = $('file-tree');
    var empty = $('file-tree-empty');
    if (!ul || !Ed) return;
    var q = String(filterText || '').trim().toLowerCase();
    var filtered = q
      ? cwState.files.filter(function (f) { return f.path.toLowerCase().indexOf(q) !== -1; })
      : cwState.files;
    ul.textContent = '';
    if (!filtered.length) {
      if (empty) empty.hidden = false;
      return;
    }
    if (empty) empty.hidden = true;
    var tree = Ed.buildFileTree(filtered);
    function drawNodes(nodes, parentEl) {
      nodes.forEach(function (node) {
        var li = document.createElement('li');
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ft-item' + (node.type === 'dir' ? ' ft-dir' : '') +
          (node.path === cwState.activePath ? ' active' : '');
        btn.textContent = (node.type === 'dir' ? '▸ ' : '• ') + node.name;
        if (node.type === 'dir') {
          var sub = document.createElement('ul');
          sub.className = 'ft-children';
          sub.hidden = !q;
          btn.addEventListener('click', function () {
            sub.hidden = !sub.hidden;
            btn.textContent = (sub.hidden ? '▸ ' : '▾ ') + node.name;
          });
          li.appendChild(btn);
          drawNodes(node.children, sub);
          li.appendChild(sub);
        } else {
          btn.addEventListener('click', function () { openRepoFile(node.path); });
          li.appendChild(btn);
        }
        parentEl.appendChild(li);
      });
    }
    drawNodes(tree, ul);
  }
  function showDiffApproval(opts) {
    var card = $('diff-approval-card');
    var title = $('diff-approval-title');
    var stats = $('diff-approval-stats');
    var body = $('diff-approval-body');
    var msgIn = $('gh-commit-msg');
    if (!card || !body || !Ed) return;
    var diff = Ed.computeLineDiff(opts.before, opts.after, 200);
    if (!diff.lines.length) { cwState.pendingDiff=null; card.hidden=true; log('কোনো পরিবর্তন পাওয়া যায়নি।', 'step'); return; }
    if (diff.truncated) { cwState.pendingDiff=null; card.hidden=true; log('পরিবর্তন অনেক বড় — পুরো diff দেখা যাচ্ছে না, তাই অনুমোদন বন্ধ। ছোট করে আবার চেষ্টা করুন।', 'err'); return; }
    opts.repo = cwState.repo; opts.branch = cwState.branch;
    cwState.pendingDiff = opts;
    if (title) title.textContent = 'অনুমোদন: ' + (opts.path || 'ফাইল');
    if (stats) stats.textContent = '+' + diff.added + ' / -' + diff.deleted + (diff.truncated ? ' (সংক্ষিপ্ত)' : '');
    if (msgIn && !msgIn.value.trim()) msgIn.value = opts.defaultMsg || ('Update ' + (opts.path || 'file'));
    body.textContent = '';
    diff.lines.forEach(function (l) {
      var sp = document.createElement('span');
      sp.className = l.kind === 'add' ? 'diff-add' : (l.kind === 'del' ? 'diff-del' : '');
      sp.textContent = l.text + '\n';
      body.appendChild(sp);
    });
    card.hidden = false;
    card.scrollIntoView({ block: 'nearest' });
  }
  async function loadGithubRepos() {
    var res = await sendBg({ type: 'github-api', method: 'GET', path: '/user/repos?per_page=50&sort=updated' });
    if (!res.ok || !Array.isArray(res.data)) {
      if (res.status === 401) {
        cwState.connected = false;
        updateGhStatus('টোকেন মেয়াদ শেষ — আবার লগইন করুন');
      }
      return;
    }
    var sel = $('gh-repo');
    if (!sel) return;
    sel.textContent = '';
    var def = document.createElement('option');
    def.value = ''; def.textContent = 'রেপো বেছে নিন…';
    sel.appendChild(def);
    res.data.forEach(function (repo) {
      if (!repo || !repo.full_name) return;
      var opt = document.createElement('option');
      opt.value = repo.full_name;
      opt.textContent = repo.full_name + (repo.private ? ' (private)' : '');
      opt.dataset.defaultBranch = repo.default_branch || 'main';
      sel.appendChild(opt);
    });
    if (cwState.repo) sel.value = cwState.repo;
  }
  async function loadRepoBranchesAndTree(repo, branchHint) {
    if (!GH || !GH.isValidRepoFullName(repo)) return;
    cwState.repo = repo;
    var bRes = await sendBg({ type: 'github-api', method: 'GET', path: '/repos/' + repo + '/branches?per_page=50' });
    var bSel = $('gh-branch');
    var chosen = branchHint || 'main';
    if (bSel && bRes.ok && Array.isArray(bRes.data)) {
      bSel.textContent = '';
      bRes.data.forEach(function (b) {
        if (!b || !b.name) return;
        var opt = document.createElement('option');
        opt.value = b.name; opt.textContent = b.name;
        bSel.appendChild(opt);
      });
      if (!bRes.data.some(function (b) { return b.name === chosen; }) && bRes.data[0]) {
        chosen = bRes.data[0].name;
      }
      bSel.value = chosen;
    }
    cwState.branch = chosen;
    var tRes = await sendBg({
      type: 'github-api', method: 'GET',
      path: '/repos/' + repo + '/git/trees/' + encodeURIComponent(chosen) + '?recursive=1'
    });
    if (tRes.ok && tRes.data && Array.isArray(tRes.data.tree)) {
      cwState.files = GH.filterTreeFiles(tRes.data.tree, GH.MAX_TREE_FILES);
      renderFileTree(($('file-tree-filter') || {}).value || '');
    } else {
      cwState.files = [];
      renderFileTree('');
      log('ফাইল তালিকা আনা যায়নি।', 'err');
    }
  }
  async function openRepoFile(filePath) {
    if (!GH || !cwState.repo) return;
    var enc = GH.encodeRepoPath(filePath);
    if (!enc) return;
    var res = await sendBg({
      type: 'github-api', method: 'GET',
      path: '/repos/' + cwState.repo + '/contents/' + enc + '?ref=' + encodeURIComponent(cwState.branch)
    });
    if (!res.ok || !res.data || typeof res.data.content !== 'string') {
      log('ফাইল পড়া যায়নি: ' + filePath, 'err');
      return;
    }
    var decoded = GH.decodeBase64Utf8(res.data.content);
    cwState.activePath = filePath;
    cwState.activeSha = res.data.sha || '';
    cwState.originalContent = decoded;
    var fl = $('editor-file-label'); if (fl) fl.textContent = filePath;
    if (cwState.editor) {
      cwState.editor.setLanguage(Ed.detectLang(filePath));
      cwState.editor.setValue(decoded, false);
    }
    updateUndoRedoButtons();
    renderFileTree(($('file-tree-filter') || {}).value || '');
  }
  async function runActionsAutoFixLoop() {
    if (!GH || !cwState.repo) { log('আগে একটি GitHub রেপো বেছে নিন।', 'err'); return; }
    var ciEl = $('gh-ci-status');
    var setCi = function (msg) { if (ciEl) { ciEl.hidden = false; ciEl.textContent = msg; } };
    setCi('Actions রান দেখা হচ্ছে…');
    for (var attempt = 1; attempt <= GH.MAX_AUTO_FIX_ATTEMPTS; attempt++) {
      if (state.stopRequested) { setCi('থামানো হয়েছে।'); return; }
      var runs = await sendBg({
        type: 'github-api', method: 'GET',
        path: '/repos/' + cwState.repo + '/actions/runs?branch=' + encodeURIComponent(cwState.branch) + '&per_page=5'
      });
      if (!runs.ok || !runs.data || !Array.isArray(runs.data.workflow_runs) || !runs.data.workflow_runs.length) {
        setCi('এই ব্রাঞ্চে কোনো Actions রান পাওয়া যায়নি।');
        return;
      }
      var latest = runs.data.workflow_runs[0];
      if (latest.conclusion === 'success') {
        setCi('✓ CI পাস করেছে (green): ' + (latest.name || 'workflow'));
        log('✓ GitHub Actions পাস করেছে।', 'done');
        return;
      }
      if (latest.conclusion !== 'failure') {
        setCi('Actions চলছে/অবস্থা: ' + (latest.status || latest.conclusion || 'unknown'));
        return;
      }
      var jobs = await sendBg({
        type: 'github-api', method: 'GET',
        path: '/repos/' + cwState.repo + '/actions/runs/' + latest.id + '/jobs'
      });
      var failedJob = jobs.ok && jobs.data && Array.isArray(jobs.data.jobs)
        ? jobs.data.jobs.find(function (j) { return j.conclusion === 'failure'; })
        : null;
      if (!failedJob) {
        setCi('ব্যর্থ job পাওয়া যায়নি।');
        return;
      }
      var logRes = await sendBg({
        type: 'github-api', method: 'GET',
        path: '/repos/' + cwState.repo + '/actions/jobs/' + failedJob.id + '/logs'
      });
      var summary = logRes.ok && logRes.text ? logRes.text : 'ব্যর্থ লগ পড়া যায়নি।';
      setCi('CI ব্যর্থ (চেষ্টা ' + attempt + '/' + GH.MAX_AUTO_FIX_ATTEMPTS + '): ' + failedJob.name);
      log('Actions ব্যর্থ লগ (গোপন তথ্য বাদ দিয়ে):\n' + summary.slice(0, 1200), 'err');
      if (!state.serverPairingId) {
        log('স্বয়ংক্রিয় সমাধানের জন্য সেটিংসে পেয়ারিং কোড দিয়ে সার্ভারে লগইন করুন।', 'step');
        return;
      }
      await runCoding(
        'GitHub Actions CI ব্যর্থ হয়েছে (' + cwState.repo + '@' + cwState.branch + ', job: ' + failedJob.name + '). নিচের লগ পড়ে সমস্যার সমাধান এবং diff দাও:\n' + summary,
        'coding'
      );
      return; /* Always pause for user Diff Approval before committing fixes. */
    }
  }
  function stopDevicePolling() {
    cwState.pollGeneration += 1;
    cwState.pollInFlight = false;
    cwState.pollDueAt = 0;
    if (cwState.pollTimer) { clearTimeout(cwState.pollTimer); cwState.pollTimer = null; }
  }
  function deviceMessage(text, stateName) {
    var banner = $('gh-device-banner');
    var msgText = $('gh-device-msg-text');
    if (msgText) msgText.textContent = text;
    if (banner) {
      banner.classList.toggle('is-error', stateName === 'error');
      banner.classList.toggle('is-done', stateName === 'done');
    }
  }

  var HY = globalThis.BrowserAgentHybrid || null;
  var hybridFiles = [];
  function hybridStatus(t) { var el = $('hybrid-status'); if (el) el.textContent = t; }
  function mountHybrid() {
    if (!HY) return;
    var sel = $('hybrid-builder');
    if (sel && !sel.options.length) {
      HY.BUILDERS.forEach(function (b) {
        var o = document.createElement('option');
        o.value = b.id; o.textContent = b.name + ' — ' + b.free;
        sel.appendChild(o);
      });
    }
    function syncBuilder() {
      var b = HY.builderById(sel ? sel.value : 'aistudio');
      var note = $('hybrid-builder-note');
      if (note) note.textContent = b.exportMode + '। ' + b.note + '।';
      var open = $('hybrid-open'); if (open) open.href = b.url;
    }
    if (sel) sel.addEventListener('change', syncBuilder);
    syncBuilder();
    var promptBtn = $('hybrid-prompt-btn');
    if (promptBtn) promptBtn.addEventListener('click', async function () {
      var goal = ($('hybrid-goal') || {}).value || '';
      var clean = (typeof Logic !== 'undefined' && Logic.redactPersonalGoalText) ? Logic.redactPersonalGoalText(goal) : goal;
      var prompt = HY.buildBuilderPrompt(clean);
      if (!prompt) { hybridStatus('আগে বাংলায় ওয়েবসাইটের বর্ণনা লিখুন।'); return; }
      var out = $('hybrid-prompt'); if (out) out.value = prompt;
      try { await navigator.clipboard.writeText(prompt); hybridStatus('✓ Prompt কপি হয়েছে। Builder খুলে নিজে paste করে পাঠান।'); }
      catch (e) { hybridStatus('Prompt তৈরি। নিচের বাক্স থেকে কপি করে builder-এ নিজে পাঠান।'); }
    });
    var zipInput = $('hybrid-zip');
    if (zipInput) zipInput.addEventListener('change', async function () {
      hybridFiles = [];
      var pushBtn = $('hybrid-push-btn'); if (pushBtn) pushBtn.disabled = true;
      var file = zipInput.files && zipInput.files[0];
      if (!file) return;
      try {
        if (file.size > HY.MAX_ZIP_BYTES) throw new Error('ZIP ২০MB-এর বেশি।');
        var buf = new Uint8Array(await file.arrayBuffer());
        var entries = HY.parseZipCentralDirectory(buf);
        var check = HY.validateEntries(entries);
        if (!check.ok) throw new Error('ZIP-এ ঝুঁকিপূর্ণ ফাইল: ' + check.errors.slice(0, 3).join(', '));
        var skipped = [], actualTotal = 0;
        var paths = HY.stripCommonRoot(check.accepted.map(function (e) { return e.path; }));
        for (var i = 0; i < check.accepted.length; i++) {
          var e = check.accepted[i], path = paths[i];
          if (!HY.isTextPath(path)) { skipped.push(path); continue; }
          var range = HY.entryDataRange(buf, e);
          var raw = buf.subarray(range.start, range.end);
          var text;
          if (e.method === 0) text = new TextDecoder().decode(raw);
          else if (e.method === 8 && typeof DecompressionStream !== 'undefined') {
            var stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
            var reader = stream.getReader(), chunks = [], got = 0;
            for (;;) { var part = await reader.read(); if (part.done) break; got += part.value.length;
              if (got > 2 * 1024 * 1024) { try { await reader.cancel(); } catch (e2) {} throw new Error('ফাইল খুললে ২MB-এর বেশি: ' + path); }
              chunks.push(part.value); }
            var merged = new Uint8Array(got), off = 0;
            chunks.forEach(function (c) { merged.set(c, off); off += c.length; });
            text = new TextDecoder().decode(merged);
          } else { skipped.push(path); continue; }
          if (text.length > 2 * 1024 * 1024) throw new Error('ফাইল ২MB-এর বেশি: ' + path);
          actualTotal += text.length;
          if (actualTotal > 50 * 1024 * 1024) throw new Error('সব ফাইল মিলিয়ে ৫০MB-এর বেশি।');
          if (HY.scanForSecrets(text)) throw new Error('গোপন key-এর মতো লেখা পাওয়া গেছে: ' + path + ' — push বন্ধ।');
          hybridFiles.push({ path: path, content: text });
        }
        var list = $('hybrid-files');
        if (list) {
          list.textContent = '';
          hybridFiles.slice(0, 50).forEach(function (f) {
            var li = document.createElement('li'); li.textContent = f.path; list.appendChild(li);
          });
        }
        hybridStatus('✓ ' + hybridFiles.length + 'টি text ফাইল import হয়েছে' + (skipped.length ? ' — ⚠️ ' + skipped.length + 'টি ফাইল (ছবি/font/অন্য) বাদ গেছে: ' + skipped.slice(0,3).join(', ') : '') + '। Repo/branch বেছে push করুন।');
        if (pushBtn && hybridFiles.length) pushBtn.disabled = false;
      } catch (err) { hybridStatus('Import হয়নি: ' + (err && err.message ? err.message : err)); }
    });
    var pushBtn2 = $('hybrid-push-btn');
    if (pushBtn2) pushBtn2.addEventListener('click', async function () {
      var repo = ($('gh-repo') || {}).value || cwState.repo;
      var branch = ($('gh-branch') || {}).value || cwState.branch || 'main';
      if (!repo) { hybridStatus('আগে উপরে GitHub repo বেছে নিন।'); return; }
      if (!window.confirm(hybridFiles.length + 'টি ফাইল ' + repo + ' (' + branch + ')-এ push করবেন?')) return;
      pushBtn2.disabled = true;
      var done = 0;
      for (var i = 0; i < hybridFiles.length; i++) {
        var f = hybridFiles[i];
        var enc = f.path.split('/').map(encodeURIComponent).join('/');
        var cur = await sendBg({ type: 'github-api', method: 'GET', path: '/repos/' + repo + '/contents/' + enc + '?ref=' + encodeURIComponent(branch) });
        var payload = { message: 'Import website from external builder: ' + f.path, content: GH.encodeUtf8Base64(f.content), branch: branch };
        if (cur.ok && cur.data && cur.data.sha) payload.sha = cur.data.sha;
        var res = await sendBg({ type: 'github-api', method: 'PUT', path: '/repos/' + repo + '/contents/' + enc, body: payload });
        if (!res.ok) { hybridStatus('Push থেমেছে ' + f.path + '-এ (' + done + '/' + hybridFiles.length + ' হয়েছে)। কারণ: ' + (res.status || res.error || 'অজানা')); pushBtn2.disabled = false; return; }
        done++;
        hybridStatus('Push চলছে… ' + done + '/' + hybridFiles.length);
      }
      hybridStatus('✓ Push শেষ: ' + done + ' ফাইল ' + repo + ' (' + branch + ')। এখন Actions/deploy দেখুন; fix লাগলে কোডিং মোডে বলুন।');
      log('✓ Hybrid import push শেষ: ' + repo, 'done');
    });
  }

  function ensureCodingWorkspaceMounted() {
    if (cwState.mounted) return;
    cwState.mounted = true;
    mountHybrid();
    var host = $('cm-editor-host');
    if (host && Ed) {
      cwState.editor = Ed.mountCodeEditor(host, {
        lang: 'js',
        value: '// রেপো থেকে ফাইল খুলুন অথবা এখানে কোড লিখুন…\n',
        onChange: updateUndoRedoButtons
      });
      updateUndoRedoButtons();
    }
    var patToggle = $('gh-pat-toggle');
    if (patToggle) patToggle.addEventListener('click', function () {
      var box = $('gh-pat-box'); if (box) box.hidden = !box.hidden;
    });
    var patSave = $('gh-pat-save');
    if (patSave) patSave.addEventListener('click', async function () {
      var input = $('gh-pat-input');
      var tok = input ? input.value.trim() : '';
      if (!tok || tok.length < 12) { log('সঠিক GitHub token বসান।', 'err'); return; }
      await storageSet({ baGithubToken: tok }).catch(function () {});
      if (input) input.value = '';
      var me = await sendBg({ type: 'github-api', method: 'GET', path: '/user' });
      if (!me.ok || !me.data || !me.data.login) {
        await storageSet({ baGithubToken: '' }).catch(function () {});
        log('GitHub টোকেন যাচাই করা যায়নি।', 'err');
        return;
      }
      cwState.connected = true;
      cwState.tokenMasked = GH ? GH.maskToken(tok) : '••••';
      updateGhStatus('✓ ' + me.data.login + ' (' + cwState.tokenMasked + ')');
      log('✓ GitHub যুক্ত হয়েছে: ' + me.data.login, 'done');
      loadGithubRepos();
    });
    var devBtn = $('gh-device-btn');
    function renderDeviceStatus(st) {
      var banner = $('gh-device-banner');
      var codeEl = $('gh-user-code');
      var retryBtn = $('gh-device-retry');
      var checkBtn = $('gh-device-check');
      var cancelBtn = $('gh-device-cancel');
      if (!st || st.status === 'idle') {
        if (banner) banner.hidden = true;
        if (devBtn) { devBtn.disabled = false; devBtn.textContent = 'Device লগইন (public repo)'; }
        return false;
      }
      if (banner) banner.hidden = false;
      if (codeEl && st.userCode) codeEl.textContent = st.userCode;
      var verifyLink = $('gh-verify-link');
      var uri = st.verificationUriComplete || st.verificationUri || '';
      if (verifyLink && /^https:\/\/github\.com\//.test(uri)) verifyLink.href = uri;
      var sec = Math.max(0, Number(st.expiresIn) || 0);
      var remain = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
      if (st.status === 'pending') {
        if (retryBtn) retryBtn.hidden = true;
        if (checkBtn) { checkBtn.hidden = false; checkBtn.disabled = false; }
        if (cancelBtn) cancelBtn.hidden = false;
        if (devBtn) { devBtn.disabled = true; devBtn.textContent = 'অনুমোদনের অপেক্ষায়…'; }
        deviceMessage('GitHub পেজে কোড বসিয়ে Authorize করুন, তারপর এখানে ফিরুন — পেছনে নিজে যাচাই চলছে, লগইন নিজে ধরা পড়বে। মেয়াদ বাকি ' + remain + '।');
        return true;
      }
      stopDevicePolling();
      if (devBtn) { devBtn.disabled = false; devBtn.textContent = 'Device লগইন (public repo)'; }
      if (checkBtn) checkBtn.hidden = true;
      if (cancelBtn) cancelBtn.hidden = true;
      if (st.status === 'ok') {
        if (retryBtn) retryBtn.hidden = true;
        deviceMessage('অনুমোদন পাওয়া গেছে — GitHub যুক্ত হচ্ছে…', 'done');
        sendBg({ type: 'github-api', method: 'GET', path: '/user' }).then(function (me) {
          cwState.connected = true;
          cwState.tokenMasked = st.masked || '••••';
          if (banner) banner.hidden = true;
          updateGhStatus('✓ ' + ((me.data && me.data.login) || 'GitHub') + ' (' + cwState.tokenMasked + ')');
          log('✓ GitHub Device Flow লগইন সফল হয়েছে।', 'done');
          loadGithubRepos();
        });
      } else {
        if (retryBtn) retryBtn.hidden = false;
        if (st.status === 'expired') deviceMessage('কোডের মেয়াদ শেষ হয়ে গেছে — “নতুন কোড নিন” চেপে আবার অনুমোদন করুন।', 'error');
        else if (st.status === 'denied') deviceMessage('GitHub-এ অনুমোদন বাতিল হয়েছে — আবার করতে “নতুন কোড নিন” চাপুন।', 'error');
        else deviceMessage('GitHub লগইন সম্পূর্ণ হয়নি — ইন্টারনেট দেখে “নতুন কোড নিন” চেপে আবার চেষ্টা করুন।', 'error');
      }
      return false;
    }
    function watchDeviceStatus() {
      stopDevicePolling();
      var generation = cwState.pollGeneration;
      async function tick() {
        if (generation !== cwState.pollGeneration || cwState.pollInFlight) return;
        cwState.pollInFlight = true;
        var st = await sendBg({ type: 'github-device-status' }).catch(function () { return null; });
        if (generation === cwState.pollGeneration) cwState.pollInFlight = false;
        if (generation !== cwState.pollGeneration) return;
        if (!st || !st.status) {
          cwState.pollDueAt = Date.now() + 2000;
          cwState.pollTimer = setTimeout(tick, 2000);
          return;
        }
        if (renderDeviceStatus(st)) {
          cwState.pollDueAt = Date.now() + 1000;
          cwState.pollTimer = setTimeout(tick, 1000);
        }
      }
      cwState.pollNow = function () {
        if (generation !== cwState.pollGeneration || cwState.pollInFlight) return;
        if (cwState.pollTimer) { clearTimeout(cwState.pollTimer); cwState.pollTimer = null; }
        tick();
      };
      tick();
    }
    var deviceStartInFlight = false;
    async function startGithubDeviceLogin() {
      if (!GH || deviceStartInFlight) return;
      deviceStartInFlight = true;
      stopDevicePolling();
      var retryBtn0 = $('gh-device-retry'); if (retryBtn0) retryBtn0.disabled = true;
      if (devBtn) { devBtn.disabled = true; devBtn.textContent = 'কোড তৈরি হচ্ছে…'; }
      var st = await sendBg({ type: 'github-device-start' }).catch(function () { return null; });
      if (!st || st.status !== 'pending') {
        if (devBtn) { devBtn.disabled = false; devBtn.textContent = 'Device লগইন (public repo)'; }
        var banner = $('gh-device-banner'); if (banner) banner.hidden = false;
        var retryBtn = $('gh-device-retry'); if (retryBtn) retryBtn.hidden = false;
        var checkBtn = $('gh-device-check'); if (checkBtn) checkBtn.hidden = true;
        deviceMessage('GitHub থেকে কোড আনা যায়নি — ইন্টারনেট দেখে “নতুন কোড নিন” চাপুন।', 'error');
        log('GitHub Device Flow শুরু হয়নি।', 'err');
        deviceStartInFlight = false;
        if (retryBtn) retryBtn.disabled = false;
        return;
      }
      deviceStartInFlight = false;
      var retryBtn1 = $('gh-device-retry'); if (retryBtn1) retryBtn1.disabled = false;
      renderDeviceStatus(st);
      watchDeviceStatus();
    }
    if (devBtn) devBtn.addEventListener('click', startGithubDeviceLogin);
    var deviceRetryBtn = $('gh-device-retry');
    if (deviceRetryBtn) deviceRetryBtn.addEventListener('click', startGithubDeviceLogin);
    var deviceCheckBtn = $('gh-device-check');
    if (deviceCheckBtn) deviceCheckBtn.addEventListener('click', function () {
      if (cwState.pollNow) cwState.pollNow();
    });
    var deviceCancelBtn = $('gh-device-cancel');
    if (deviceCancelBtn) deviceCancelBtn.addEventListener('click', async function () {
      stopDevicePolling();
      await sendBg({ type: 'github-device-cancel' }).catch(function () {});
      var banner = $('gh-device-banner'); if (banner) banner.hidden = true;
      if (devBtn) { devBtn.disabled = false; devBtn.textContent = 'Device লগইন (public repo)'; }
      log('GitHub Device লগইন বাতিল করা হয়েছে।', 'step');
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && cwState.pollNow) cwState.pollNow();
    });
    window.addEventListener('focus', function () {
      if (cwState.pollNow) cwState.pollNow();
    });
    sendBg({ type: 'github-device-status' }).then(function (st) {
      if (st && st.status === 'pending') { renderDeviceStatus(st); watchDeviceStatus(); }
      else if (st && (st.status === 'expired' || st.status === 'denied' || st.status === 'error')) renderDeviceStatus(st);
    }).catch(function () {});
    var copyBtn = $('gh-copy-code');
    if (copyBtn) copyBtn.addEventListener('click', async function () {
      var codeEl = $('gh-user-code');
      try {
        if (!codeEl || !navigator.clipboard || !navigator.clipboard.writeText) throw new Error('no-clipboard');
        await navigator.clipboard.writeText(codeEl.textContent);
        log('Device কোড কপি হয়েছে।', 'step');
      } catch (e) {
        log('কপি হয়নি — কোডটা দেখে GitHub পেজে নিজে বসান।', 'err');
      }
    });
    var logoutBtn = $('gh-logout-btn');
    if (logoutBtn) logoutBtn.addEventListener('click', async function () {
      stopDevicePolling();
      cwState.connected = false;
      cwState.tokenMasked = '';
      cwState.repo = '';
      cwState.files = [];
      await storageSet({ baGithubToken: '' }).catch(function () {});
      renderFileTree('');
      updateGhStatus('সংযুক্ত নেই');
      log('GitHub থেকে লগআউট করা হয়েছে।', 'step');
    });
    var refreshBtn = $('gh-refresh-repos');
    if (refreshBtn) refreshBtn.addEventListener('click', loadGithubRepos);
    var repoSel = $('gh-repo');
    if (repoSel) repoSel.addEventListener('change', function () {
      var opt = repoSel.options[repoSel.selectedIndex];
      var hintBranch = opt && opt.dataset ? opt.dataset.defaultBranch : 'main';
      if (repoSel.value) loadRepoBranchesAndTree(repoSel.value, hintBranch);
    });
    var branchSel = $('gh-branch');
    if (branchSel) branchSel.addEventListener('change', function () {
      if (cwState.repo && branchSel.value) loadRepoBranchesAndTree(cwState.repo, branchSel.value);
    });
    var newBranchBtn = $('gh-create-branch');
    if (newBranchBtn) newBranchBtn.addEventListener('click', async function () {
      if (!GH || !cwState.repo) return;
      var nameIn = $('gh-new-branch');
      var bName = nameIn ? nameIn.value.trim() : '';
      if (!GH.isValidBranchName(bName)) { log('সঠিক ব্রাঞ্চের নাম দিন।', 'err'); return; }
      var refRes = await sendBg({
        type: 'github-api', method: 'GET',
        path: '/repos/' + cwState.repo + '/git/ref/heads/' + encodeURIComponent(cwState.branch)
      });
      var sha = refRes.ok && refRes.data && refRes.data.object && refRes.data.object.sha;
      if (!sha) { log('মূল ব্রাঞ্চের SHA পাওয়া যায়নি।', 'err'); return; }
      var mk = await sendBg({
        type: 'github-api', method: 'POST',
        path: '/repos/' + cwState.repo + '/git/refs',
        body: { ref: 'refs/heads/' + bName, sha: sha }
      });
      if (!mk.ok) { log('ব্রাঞ্চ তৈরি হয়নি (' + (mk.error || 'ত্রুটি') + ')।', 'err'); return; }
      if (nameIn) nameIn.value = '';
      log('✓ নতুন ব্রাঞ্চ তৈরি হয়েছে: ' + bName, 'done');
      loadRepoBranchesAndTree(cwState.repo, bName);
    });
    var prBtn = $('gh-pr-btn');
    if (prBtn) prBtn.addEventListener('click', async function () {
      if (!GH || !cwState.repo) return;
      var built = GH.buildPrPayload({
        head: cwState.branch,
        base: 'main',
        title: 'Browser Agent: ' + cwState.branch,
        body: 'Created from Browser Agent extension with explicit user confirmation.'
      });
      if (!built.ok) {
        log(built.error === 'same-branch'
          ? 'PR বানাতে আগে একটি আলাদা নতুন ব্রাঞ্চ তৈরি করুন।'
          : 'PR তৈরি করা যায়নি (' + built.error + ')।', 'err');
        return;
      }
      if (!window.confirm('PR বানাবেন?\nRepo: ' + cwState.repo + '\nHead: ' + cwState.branch + ' → Base: main')) return;
      var res = await sendBg({
        type: 'github-api', method: 'POST',
        path: '/repos/' + cwState.repo + '/pulls',
        body: built.payload
      });
      if (res.ok && res.data && res.data.html_url) {
        log('✓ PR তৈরি হয়েছে: ' + Logic.redactUrl(res.data.html_url), 'done');
      } else {
        log('PR তৈরি হয়নি (' + (res.error || 'ত্রুটি') + ')।', 'err');
      }
    });
    var ciBtn = $('gh-ci-fix-btn');
    if (ciBtn) ciBtn.addEventListener('click', runActionsAutoFixLoop);
    var filterIn = $('file-tree-filter');
    if (filterIn) filterIn.addEventListener('input', function () { renderFileTree(filterIn.value); });
    var undoBtn = $('editor-undo-btn');
    if (undoBtn) undoBtn.addEventListener('click', function () { if (cwState.editor) { cwState.editor.undo(); updateUndoRedoButtons(); } });
    var redoBtn = $('editor-redo-btn');
    if (redoBtn) redoBtn.addEventListener('click', function () { if (cwState.editor) { cwState.editor.redo(); updateUndoRedoButtons(); } });
    var cpBtn = $('editor-checkpoint-btn');
    if (cpBtn) cpBtn.addEventListener('click', function () {
      saveEditorCheckpoint('ম্যানুয়াল চেকপয়েন্ট');
      log('✓ চেকপয়েন্ট সেভ হয়েছে।', 'done');
    });
    var cpUndoBtn = $('checkpoint-undo-btn');
    if (cpUndoBtn) cpUndoBtn.addEventListener('click', function () {
      if (!cwState.checkpoints) return;
      var snap = cwState.checkpoints.undo();
      if (!snap) return;
      cwState.activePath = snap.filePath;
      var fl = $('editor-file-label'); if (fl) fl.textContent = snap.filePath;
      if (cwState.editor) {
        cwState.editor.setLanguage(Ed.detectLang(snap.filePath));
        cwState.editor.setValue(snap.content, true);
      }
      renderCheckpoints();
      updateUndoRedoButtons();
      log('↩ আগের চেকপয়েন্টে ফিরে আসা হয়েছে: ' + snap.filePath, 'done');
    });
    var diffBtn = $('editor-diff-btn');
    if (diffBtn) diffBtn.addEventListener('click', function () {
      if (!cwState.editor) return;
      showDiffApproval({
        path: cwState.activePath || 'scratch.js',
        before: cwState.originalContent,
        after: cwState.editor.getValue(),
        sha: cwState.activeSha,
        defaultMsg: 'Update ' + (cwState.activePath || 'file')
      });
    });
    var approveBtn = $('diff-approve-btn');
    if (approveBtn) approveBtn.addEventListener('click', async function () {
      var pending = cwState.pendingDiff;
      var card = $('diff-approval-card');
      if (!pending) return;
      saveEditorCheckpoint('কমিটের আগের অবস্থা');
      if (cwState.connected && cwState.repo && ((pending.repo || '') !== cwState.repo || (pending.branch || '') !== (cwState.branch || ''))) { log('Repo/branch বদলে গেছে — diff আবার দেখে অনুমোদন করুন।', 'err'); cwState.pendingDiff = null; if (card) card.hidden = true; return; }
      if (cwState.connected && cwState.repo && GH && pending.path) {
        var msgIn = $('gh-commit-msg');
        var built = GH.buildCommitPayload({
          path: pending.path,
          branch: pending.branch || cwState.branch,
          content: pending.after,
          sha: pending.sha,
          message: msgIn ? msgIn.value.trim() : ('Update ' + pending.path)
        });
        if (!built.ok) { log('কমিট করা যায়নি (' + built.error + ')।', 'err'); return; }
        var res = await sendBg({
          type: 'github-api', method: 'PUT',
          path: '/repos/' + (pending.repo || cwState.repo) + '/contents/' + GH.encodeRepoPath(built.path),
          body: built.payload
        });
        if (!res.ok) { log('GitHub কমিট ব্যর্থ (' + (res.error || 'ত্রুটি') + ')।', 'err'); return; }
        cwState.activeSha = (res.data && res.data.content && res.data.content.sha) || cwState.activeSha;
        cwState.originalContent = pending.after;
        log('✓ GitHub-এ কমিট হয়েছে: ' + built.path + ' (' + cwState.branch + ')', 'done');
      } else {
        cwState.originalContent = pending.after;
        log('✓ পরিবর্তন লোকালে প্রয়োগ হয়েছে (GitHub সংযুক্ত নেই)।', 'done');
      }
      cwState.pendingDiff = null;
      if (card) card.hidden = true;
    });
    var rejectBtn = $('diff-reject-btn');
    if (rejectBtn) rejectBtn.addEventListener('click', function () {
      cwState.pendingDiff = null;
      var card = $('diff-approval-card');
      if (card) card.hidden = true;
      log('পরিবর্তন বাতিল করা হয়েছে।', 'step');
    });
    storageGet(['baGithubClientId', 'baGithubToken']).then(async function (d) {
      d = d || {};
      var savedCid = GH ? GH.DEFAULT_CLIENT_ID : '';
      if (savedCid) {
        cwState.clientId = savedCid;
        var cidEl = $('gh-client-id'); if (cidEl) cidEl.value = savedCid;
      }
      if (d.baGithubToken) {
        var me = await sendBg({ type: 'github-api', method: 'GET', path: '/user' });
        if (me.ok && me.data && me.data.login) {
          cwState.connected = true;
          cwState.tokenMasked = GH ? GH.maskToken(d.baGithubToken) : '••••';
          updateGhStatus('✓ ' + me.data.login + ' (' + cwState.tokenMasked + ')');
          loadGithubRepos();
        }
      } else {
        /* Resume is handled by watchDeviceStatus on mount. */
      }
    }).catch(function () {});
  }

  function initNexusUi() {
    document.querySelectorAll('.dock-btn[data-chat-tool]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var tool = btn.getAttribute('data-chat-tool');
        if (state.activeChatTool === tool) closeChatTool();
        else openChatTool(tool, { announce: false, scroll: true });
      });
    });
    var closeToolBtn = $('chat-tool-close');
    if (closeToolBtn) closeToolBtn.addEventListener('click', closeChatTool);
    var themeBtn = $('theme-toggle');
    if (themeBtn) themeBtn.addEventListener('click', function () {
      var next = state.theme === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      storageSet({ baTheme: next }).catch(function () {});
    });
    var pairBtn = $('pair-btn');
    if (pairBtn) pairBtn.addEventListener('click', async function () {
      if (!Nexus) return;
      var input = $('pair-code');
      pairBtn.disabled = true;
      var res = await Nexus.pairWithServer(fetch, input ? input.value : '');
      pairBtn.disabled = false;
      if (!res.ok) {
        log(res.error === 'wrong-code'
          ? 'পেয়ারিং কোড মেলেনি — ঠিক কোডটা আবার বসান।'
          : (res.error === 'missing-pairing-id'
            ? 'সার্ভার pairingId ফেরত দেয়নি — সার্ভার আপডেট আছে কিনা দেখুন।'
            : 'লগইন হয়নি (' + res.error + ') — নেট/সার্ভার দেখে আবার চেষ্টা করুন।'), 'err');
        return;
      }
      state.serverPairingId = res.token || res.pairingId;
      if (input) input.value = '';
      await storageSet({ baServerPairingId: state.serverPairingId, baServerToken: '' }).catch(function () {});
      updatePairStatus();
      log('✓ সার্ভারে লগইন হয়েছে — এখন ফ্রি লেন আগে চলবে।', 'done');
    });
    var unpairBtn = $('unpair-btn');
    if (unpairBtn) unpairBtn.addEventListener('click', async function () {
      state.serverPairingId = '';
      await storageSet({ baServerPairingId: '', baServerToken: '' }).catch(function () {});
      updatePairStatus();
      log('সার্ভার থেকে লগআউট করা হয়েছে।', 'step');
    });
    var guideDone = $('guide-done');
    if (guideDone) guideDone.addEventListener('click', function () {
      var g = $('first-run-guide'); if (g) g.hidden = true;
      storageSet({ baGuideDone: true }).catch(function () {});
    });
    var newSession = $('coding-new-session');
    if (newSession) newSession.addEventListener('click', function () {
      if (!Nexus) return;
      state.codingSessionId = Nexus.newSessionId();
      state.codingMessages = [];
      storageSet({ baCodingSessionId: state.codingSessionId, baCodingMessages: [] })
        .catch(function () {});
      updateCodingSessionLabel();
      log('নতুন কোডিং সেশন শুরু হলো।', 'step');
    });
    storageGet(['baServerPairingId', 'baServerToken', 'baCodingSessionId', 'baCodingMessages',
      'baTheme', 'baModeTab', 'baGuideDone']).then(function (data) {
      data = data || {};
      if (typeof data.baServerPairingId === 'string' && data.baServerPairingId) {
        state.serverPairingId = data.baServerPairingId;
      } else if (data.baServerToken) {
        /* Legacy raw bearer tokens are not reused with x-nexus-pairing; clear prompt. */
        storageSet({ baServerToken: '' }).catch(function () {});
      }
      if (typeof data.baCodingSessionId === 'string') state.codingSessionId = data.baCodingSessionId;
      if (Array.isArray(data.baCodingMessages)) {
        state.codingMessages = data.baCodingMessages.filter(function (m) {
          return m && typeof m.content === 'string';
        }).slice(-12);
      }
      applyTheme(data.baTheme === 'dark' || data.baTheme === 'light' ? data.baTheme : 'auto');
      setModeTab();
      updatePairStatus();
      var guide = $('first-run-guide');
      if (guide) guide.hidden = !!data.baGuideDone;
    }).catch(function () {});
  }

  /* ---------- wiring ---------- */

  $('start').addEventListener('click', async function () {
    /* Task input during a run routes to the interrupt handler —
     * stop/pause/resume/correction/progress/new-task — never a
     * duplicate run. */
    if (state.running) {
      var interruptText = $('goal').value.trim();
      if (!interruptText) {
        log('কাজ চলছে — মাঝপথে কিছু বলতে/লিখতে চাইলে ঘরে লিখে ' +
          '"পাঠান" চাপুন (যেমন: থামুন, কতদূর, না বরং ওটা)।', 'step');
        return;
      }
      $('goal').value = '';
      handleInterrupt(interruptText, 'panel');
      return;
    }
    if ((state.drainingQueue || state.interruptCardOpen) &&
        !state.drainStarting) {
      /* A new-task choice card is open between runs: input here
       * must not start a parallel run or overwrite the choice. */
      var drainText = $('goal').value.trim();
      if (drainText) {
        $('goal').value = '';
        if (/^(থামো|থামুন|বন্ধ করো|বন্ধ করুন)[.!।]?$/.test(drainText)) {
          if (state.cardResolve) state.cardResolve('cancel');
          state.taskQueue = [];
          state.pendingNewTasks = [];
          log('থামানো হয়েছে — সারির কাজও বাতিল।', 'step');
        } else {
          state.pendingNewTasks = Fix.enqueueTaskList(
            state.pendingNewTasks, drainText).list;
          log('নতুন কাজটা সারিতে রাখলাম — আগের সিদ্ধান্তের পর ' +
            'এটার ব্যাপারে জিজ্ঞেস করব।', 'step');
        }
      } else {
        log('আগের কাজের সিদ্ধান্তের কার্ডটা আগে শেষ করুন।', 'step');
      }
      return;
    }
    var goal = $('goal').value.trim();
    if (!goal) { log('আগে লিখুন কী করতে হবে।', 'err'); return; }
    var chatTool = state.directBrowserMode ? '' : detectChatToolIntent(goal);
    if (chatTool && chatTool !== 'coding' && chatTool !== 'website') {
      log(goal, 'me');
      $('goal').value = '';
      autoResizeGoal();
      openChatTool(chatTool, { announce: true, scroll: true });
      return;
    }
    var startGate = Fix.settingsGate(state.settingsLoaded);
    if (!startGate.ok) { log(startGate.message, 'err'); return; }
    if (state.testAllRunning) { log('চাবি পরীক্ষা চলছে — শেষ হলে শুরু করুন।', 'err'); return; }
    /* A Stop pressed while idle (or at the end of the last run)
     * must not brick this run: reset before anything checks it.
     * A Stop pressed after this point still stops this start. */
    state.stopRequested = false;
    /* Double-start guard: running is set synchronously, before any
     * await, so a double tap cannot start two runs. */
    state.running = true;
    /* Clear the previous run's deadline: cards shown before run()
     * (permission card) cap their timeout by it and would resolve
     * instantly against a stale past deadline. run() sets a fresh
     * one. */
    state.deadline = 0;
    /* Interrupt state for the setup phase too, so voice/text
     * during permission/lease waits already routes correctly.
     * A manual start with a different goal keeps the queued
     * task behind it (never silently dropped). */
    if (state.interrupt.queuedTask &&
        state.interrupt.queuedTask !== goal) {
      if (state.taskQueue.indexOf(state.interrupt.queuedTask) === -1) {
        state.taskQueue.unshift(state.interrupt.queuedTask);
      }
      log('সারিতে থাকা আগের কাজটা রাখা হয়েছে — এই কাজের পর চলবে।', 'step');
      state.interrupt.queuedTask = null;
    }
    state.interrupt.status = 'running';
    state.interrupt.phase = 'between-steps';
    state.interrupt.goal = goal;
    state.interrupt.step = 0;
    state.interrupt.maxSteps = state.maxSteps;
    state.interrupt.lastStepText = 'শুরু হচ্ছে…';
    state.interrupt.corrections = [];
    state.interrupt.pendingIntent = null;
    state.interrupt.pendingQueue = [];
    state.interrupt.pendingStop = null;
    var runBegan = false;
    $('start').disabled = false;
    $('start').textContent = 'পাঠান';
    try {
      var local = Logic.parseLocalCommand(goal);
      if (local && local.a === 'stop') {
        state.interrupt.queuedTask = null;
        state.interrupt.awaitingNewTask = null;
        state.taskQueue = [];
        state.pendingNewTasks = [];
        log('থামানো হয়েছে।', 'done');
        return;
      }
      if (chatTool === 'coding' || chatTool === 'website') {
        openChatTool(chatTool, { announce: !state.serverPairingId, scroll: true });
        var bareTool = /^(কোড|কোডিং|ওয়েবসাইট|fix\s*ci|website\s*builder|hybrid\s*builder|কোডিং\s*ওয়ার্কস্পেস)[.!।]?$/i.test(goal);
        if (!state.serverPairingId || bareTool) {
          log(goal, 'me');
          $('goal').value = '';
          autoResizeGoal();
          return;
        }
        if (!(await acquireRunLease())) return;
        try {
          runBegan = true;
          await runCoding(goal, chatTool);
        } finally { await releaseRunLease(); }
        return;
      }
      /* Host-access request must come from this user gesture. */
      var hasAccess = await ensureHostAccess();
      if (state.stopRequested) { log('থামানো হয়েছে।', 'err'); return; }
      if (!hasAccess) {
        /* One-tap Allow: the card button is a fresh user gesture
         * for permissions.request. */
        hasAccess = await permissionCard();
        if (state.stopRequested || state.interrupt.pendingStop) {
          log('থামানো হয়েছে।', 'err');
          return;
        }
      }
      if (!hasAccess) {
        log('অনুমতি ছাড়া এজেন্ট চলবে না। "শুরু করুন" চেপে অনুমতির জানালায় ' +
          'একবার "Allow/অনুমতি দিন" চাপুন, অথবা ব্রাউজারের Add-ons/Extensions ' +
          'সেটিংসে গিয়ে Browser Agent-কে সব সাইটে অনুমতি দিন।', 'err');
        return;
      }
      /* Single-run lease across duplicate panels (after the
       * user-gesture host-access request above). */
      if (!(await acquireRunLease())) return;
      if (state.stopRequested || state.interrupt.pendingStop) {
        log('থামানো হয়েছে।', 'err');
        return;
      }
      try {
        log(goal, 'me');
        /* Awaited: the run snapshots exactly these saved settings.
         * A failed save aborts the start in Bengali instead of
         * running on unsaved/stale settings. */
        state.lastPersistOutcome = null;
        var savedOk = await saveSettings().catch(function () { return false; });
        var saveDecision = Fix.startSaveDecision(
          state.lastPersistOutcome || { ok: savedOk });
        if (!savedOk) {
          /* Partial success (one write landed, re-merge/dropped
           * keys did not) aborts too, with its own message:
           * no rollback is attempted, because overwriting could
           * delete another panel's keys. */
          log(saveDecision.partial ? saveDecision.message
            : 'সেটিংস সেভ ব্যর্থ হয়েছে বলে কাজ শুরু করা হলো না — ' +
              'বসানো চাবি ঘরেই আছে। সেভ ঠিক করে আবার "শুরু করুন" চাপুন।', 'err');
          setStatus(saveDecision.partial
            ? 'আংশিক সেভ — কাজ শুরু হয়নি, আবার সেভ করুন' : 'প্রস্তুত');
          return;
        }
        if (saveDecision.message) log(saveDecision.message, 'err');
        if (state.stopRequested) { log('থামানো হয়েছে।', 'err'); return; }
        runBegan = true;
        await run(goal);
      } finally {
        await releaseRunLease();
      }
    } finally {
      if (!state.runActive) {
        state.running = false;
        if (state.interrupt.status !== 'idle') {
          state.interrupt.status = 'idle';
          state.interrupt.phase = 'between-steps';
          state.interrupt.pendingIntent = null;
          state.interrupt.pendingQueue = [];
          state.interrupt.pendingStop = null;
          if (!runBegan) {
            /* Setup aborted: its pause/correction must not leak
             * into the next unrelated start. */
            state.interrupt.corrections = [];
          }
        }
        $('start').disabled = false;
        $('start').textContent = 'শুরু করুন';
        setStatus('প্রস্তুত');
      }
      /* Lease is released by now: a queued task auto-starts, an
       * unresolved new task gets its choice card first. Only
       * after a run actually began — a setup abort (permission,
       * lease, save failure) keeps the queue for a manual start
       * instead of looping into the same failure. */
      if (runBegan) {
        drainQueuedTask().catch(function () {});
      } else if (state.interrupt.queuedTask ||
          state.interrupt.awaitingNewTask || state.taskQueue.length ||
          state.pendingNewTasks.length) {
        log('সারির কাজটা রাখা আছে — প্রস্তুত হলে "শুরু করুন" চাপুন।', 'step');
      }
    }
  });
  /* Enter in the task box during a run sends the interrupt
   * (Shift+Enter keeps the newline). */
  $('goal').addEventListener('keydown', function (ev) {
    if (state.running && ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      $('start').click();
    }
  });
  function stopRun() {
    if (state.testAllRunning) {
      state.testStopRequested = true;
      if (state.testAbort) state.testAbort.abort();
      log('চাবি পরীক্ষা থামানো হচ্ছে…', 'step');
      return;
    }
    state.stopRequested = true;
    /* Tell the content script too: its execute stop flag prevents a
     * click/type that is still gliding/pressing. */
    if (state.lastTabId != null) {
      try {
        var sp = api.tabs.sendMessage(state.lastTabId,
          { type: 'stop', runId: state.runId });
        if (sp && sp.catch) sp.catch(function () {});
      } catch (e) {}
    }
    hideCursor();
    if (state.abort) state.abort.abort();
    if (Nexus && state.serverPairingId && state.codingSessionId) {
      Nexus.cancelTurn(fetch, state.serverPairingId, state.codingSessionId)
        .catch(function () {});
    }
    if (state.cardResolve) {
      state.cardResolve(state.interruptCardOpen ? 'cancel' : false);
    }
    stopLiveVoice('Live বন্ধ'); /* থামুন also ends a Live session */
    /* Panel Stop is the emergency stop: it also cancels any queued
     * / awaiting new task (voice "থামো" is the safe boundary stop
     * and keeps the queue). */
    if (state.interrupt.queuedTask || state.interrupt.awaitingNewTask ||
        state.taskQueue.length || state.pendingNewTasks.length) {
      state.interrupt.queuedTask = null;
      state.interrupt.awaitingNewTask = null;
      state.taskQueue = [];
      state.pendingNewTasks = [];
      log('সারিতে থাকা কাজটাও বাতিল করা হয়েছে।', 'step');
    }
    state.interrupt.pendingIntent = null;
    state.interrupt.pendingQueue = [];
    state.interrupt.pendingStop = null;
    log('থামার নির্দেশ দেওয়া হয়েছে।', 'step');
  }
  $('stop').addEventListener('click', stopRun);

  /* ---------- voice (panel side) ----------
   * Two guarded inputs, both optional UI owned by sibling tracks:
   *  - runtime message {type:'voice-command', text} from the
   *    content overlay;
   *  - a #micBtn button + #voiceAutoStart checkbox, if present.
   * Interim speech fills the task box; a final panel-mic
   * transcript starts the run only when #voiceAutoStart is
   * checked, otherwise it just fills the box. An overlay
   * voice-command is a deliberate on-page command, so it starts
   * at once. "থামো"/"বন্ধ করো" always stops the run. */
  function setVoiceStatus(text) {
    var el = $('voiceStatus');
    if (el) el.textContent = text;
  }
  function handleVoiceText(rawText, opts) {
    var text = Logic.cleanText(rawText || '', 300);
    if (!text) return;
    /* Voice during a run is an interrupt, whatever the source
     * (panel mic, Live, mini overlay): থামো safe-stops, থামুন
     * pauses, সংশোধন replans, নতুন কাজ asks replace/queue/cancel. */
    if (state.running) {
      setVoiceStatus('শুনলাম: ' + text);
      handleInterrupt(text, 'voice');
      return;
    }
    if (opts && (opts.toggledOff || opts.suppressAutoStart)) {
      /* Mic toggled OFF: the flushed final transcript only
       * fills the box — never auto-starts, never stops. */
      var toggledGoal = $('goal');
      if (toggledGoal) toggledGoal.value = text;
      setVoiceStatus('শুনলাম: ' + text);
      log('ভয়েসের কথা বসানো হয়েছে — ঠিক থাকলে "শুরু করুন" চাপুন।', 'step');
      return;
    }
    var local = Logic.parseLocalCommand(text);
    if ((local && local.a === 'stop') ||
        Logic.classifyInterrupt(text, { status: 'running' }).intent === 'stop' ||
        /^(থামো|থামুন|বন্ধ করো|বন্ধ করুন)[.!।]?$/.test(text)) {
      stopRun();
      return;
    }
    var goalEl = $('goal');
    if (goalEl) goalEl.value = text;
    setVoiceStatus('শুনলাম: ' + text);
    var autoEl = $('voiceAutoStart');
    if (Fix.voiceShouldAutoStart({
      autoStart: !!(opts && opts.autoStart),
      autoStartChecked: !!(autoEl && autoEl.checked),
      suppressAutoStart: !!(opts && opts.suppressAutoStart),
      toggledOff: !!(opts && opts.toggledOff)
    })) {
      var startBtn = $('start');
      if (startBtn && !startBtn.disabled) { startBtn.click(); return; }
      log('ভয়েসের কথা বসানো হয়েছে — প্রস্তুত হলে "শুরু করুন" চাপুন।', 'step');
      return;
    }
    log('ভয়েসের কথা বসানো হয়েছে — ঠিক থাকলে "শুরু করুন" চাপুন।', 'step');
  }
  function resumeStoppedTaskFromPage(fromTabId) {
    if (state.running) return;
    var goal = state.lastStoppedGoal ||
      (state.activeCheckpoint && state.activeCheckpoint.goal) || '';
    if (!goal) {
      log('আগে কোনো থেমে থাকা কাজ পাওয়া যায়নি।', 'step');
      return;
    }
    if (state.activeCheckpoint && state.activeCheckpoint.goal === goal) {
      state.resumeCheckpointContext = state.activeCheckpoint;
    }
    if (fromTabId != null) {
      state.preferredResumeTabId = fromTabId;
    } else if (state.lastStoppedTabId != null) {
      state.preferredResumeTabId = state.lastStoppedTabId;
    }
    $('goal').value = goal;
    var startBtn = $('start');
    if (startBtn && !startBtn.disabled) {
      log('এই পেজ থেকেই আগের কাজ চালিয়ে নিচ্ছি…', 'step');
      startBtn.click();
    } else {
      bringPanelToFront();
      log('শুরু বোতাম এখন প্রস্তুত নয় — সেটিংস দেখে শুরু করুন।', 'step');
    }
  }
  function showInlineAskCard(noteText, missingFields) {
    return new Promise(function (resolve) {
      var host = $('log');
      if (!host) { resolve({ mode: 'cancel' }); return; }
      var card = document.createElement('div');
      card.className = 'ask-inline-card';
      card.setAttribute('role', 'region');
      card.setAttribute('aria-label', 'তথ্য প্রয়োজন');
      var title = document.createElement('p');
      title.className = 'ask-inline-title';
      title.textContent = noteText || 'এই ধাপটা এগোতে কিছু তথ্য লাগছে।';
      card.appendChild(title);
      if (Array.isArray(missingFields) && missingFields.length) {
        var ul = document.createElement('ul');
        ul.className = 'ask-inline-list';
        missingFields.slice(0, 8).forEach(function (f) {
          var li = document.createElement('li');
          li.textContent = String(f);
          ul.appendChild(li);
        });
        card.appendChild(ul);
      }
      var input = document.createElement('input');
      input.type = 'text';
      input.className = 'ask-inline-input';
      input.placeholder = 'এখানে তথ্য লিখে দিন…';
      input.setAttribute('aria-label', 'প্রয়োজনীয় তথ্য');
      card.appendChild(input);
      var actions = document.createElement('div');
      actions.className = 'ask-inline-actions';
      var sendBtn = document.createElement('button');
      sendBtn.type = 'button';
      sendBtn.className = 'btn-primary btn-compact';
      sendBtn.textContent = 'উত্তর দিয়ে এগিয়ে নাও';
      var manualBtn = document.createElement('button');
      manualBtn.type = 'button';
      manualBtn.className = 'btn-secondary btn-compact';
      manualBtn.textContent = 'আমি নিজে পূরণ করব';
      var cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn-ghost btn-compact';
      cancelBtn.textContent = 'পরে করব';
      var done = false;
      var finish = function (res) {
        if (done) return;
        done = true;
        if (state.cardResolve === stopDismiss) state.cardResolve = null;
        sendBtn.disabled = true;
        manualBtn.disabled = true;
        cancelBtn.disabled = true;
        input.disabled = true;
        resolve(res);
      };
      var stopDismiss = function () { finish({ mode: 'cancel' }); };
      state.cardResolve = stopDismiss;
      sendBtn.addEventListener('click', function () {
        var val = input.value.trim();
        if (!val) { input.focus(); return; }
        finish({ mode: 'reply', text: val });
      });
      input.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' && input.value.trim()) {
          ev.preventDefault();
          finish({ mode: 'reply', text: input.value.trim() });
        }
      });
      manualBtn.addEventListener('click', function () { finish({ mode: 'manual' }); });
      cancelBtn.addEventListener('click', function () { finish({ mode: 'cancel' }); });
      actions.appendChild(sendBtn);
      actions.appendChild(manualBtn);
      actions.appendChild(cancelBtn);
      card.appendChild(actions);
      host.appendChild(card);
      host.scrollTop = host.scrollHeight;
      try { input.focus(); } catch (e) {}
    });
  }

  function startTakeoverAutoWatch(tabId) {
    if (state.takeoverTimer) { clearInterval(state.takeoverTimer); state.takeoverTimer = null; }
    if (tabId == null) return;
    var baseUrl = '';
    var baseSig = '';
    var hasBase = false;
    var lastChangeAt = 0;
    var sawChange = false;
    var inFlight = false;
    var startedAt = Date.now();
    sendToTab(tabId, { type: 'snapshot' }).then(function (r) {
      if (!hasBase && r && r.ok && r.snapshot) {
        baseUrl = String(r.snapshot.url || '');
        baseSig = Logic.snapshotSignature(r.snapshot);
        hasBase = true;
      }
    }).catch(function () {});
    state.takeoverTimer = setInterval(function () {
      var pauseActive = state.interrupt &&
        (state.interrupt.status === 'paused' || state.interrupt.pendingIntent === 'pause');
      if (!state.running || !pauseActive || Date.now() - startedAt > 180000) {
        clearInterval(state.takeoverTimer);
        state.takeoverTimer = null;
        return;
      }
      if (inFlight) return;
      inFlight = true;
      sendToTab(tabId, { type: 'snapshot' }).then(function (r) {
        inFlight = false;
        if (!r || !r.ok || !r.snapshot) return;
        var curUrl = String(r.snapshot.url || '');
        var curSig = Logic.snapshotSignature(r.snapshot);
        if (!hasBase) {
          baseUrl = curUrl;
          baseSig = curSig;
          hasBase = true;
          return;
        }
        if ((baseUrl && curUrl !== baseUrl) || (baseSig && curSig !== baseSig)) {
          if (!sawChange || curUrl !== baseUrl || curSig !== baseSig) {
            sawChange = true;
            baseUrl = curUrl;
            baseSig = curSig;
            lastChangeAt = Date.now();
          }
        }
        if (sawChange && Date.now() - lastChangeAt >= 1800) {
          if (state.running && state.interrupt && state.interrupt.status === 'paused') {
            clearInterval(state.takeoverTimer);
            state.takeoverTimer = null;
            log('দেখলাম আপনি ধাপটা শেষ করেছেন — এখন পরের ধাপ করছি…', 'step');
            handleInterrupt('আবার শুরু', 'takeover-auto');
            refreshPauseBtn();
          }
        }
      }).catch(function () { inFlight = false; });
    }, 1000);
  }

  function offerTempTabCleanup(tabIds) {
    var host = $('log');
    if (!host || !Array.isArray(tabIds) || !tabIds.length) return;
    var bar = document.createElement('div');
    bar.className = 'tab-cleanup-bar';
    var msg = document.createElement('span');
    msg.textContent = 'কাজের জন্য খোলা ' + tabIds.length + 'টি অস্থায়ী ট্যাব বন্ধ করবেন?';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-secondary btn-compact';
    btn.textContent = 'সব বন্ধ করুন';
    btn.addEventListener('click', function () {
      tabIds.forEach(function (id) {
        if (api.tabs && api.tabs.remove) {
          try { Promise.resolve(api.tabs.remove(id)).catch(function () {}); } catch (e) {}
        }
      });
      bar.textContent = '✓ অস্থায়ী ট্যাবগুলো বন্ধ করা হয়েছে।';
    });
    var keepBtn = document.createElement('button');
    keepBtn.type = 'button';
    keepBtn.className = 'btn-ghost btn-compact';
    keepBtn.textContent = 'রাখুন';
    keepBtn.addEventListener('click', function () {
      bar.remove();
    });
    bar.appendChild(msg);
    bar.appendChild(btn);
    bar.appendChild(keepBtn);
    host.appendChild(bar);
    host.scrollTop = host.scrollHeight;
  }

  if (api.runtime && api.runtime.onMessage &&
      api.runtime.onMessage.addListener) {
    api.runtime.onMessage.addListener(function (msg, sender) {
      if (sender && sender.id && api.runtime.id && sender.id !== api.runtime.id) {
        return undefined;
      }
      var senderTabId = sender && sender.tab && sender.tab.id != null ? sender.tab.id : null;
      if (msg && msg.type === 'voice-command' &&
          typeof msg.text === 'string') {
        handleVoiceText(msg.text, { autoStart: true });
      } else if (msg && msg.type === 'mini-stop') {
        /* Mini "বন্ধ" is the hard/safe boundary stop, like voice
         * থামো — never the থামুন pause. */
        if (state.running) handleInterrupt('থামো', 'mini');
        else log('কোনো কাজ চলছে না।', 'step');
      } else if (msg && msg.type === 'user-takeover') {
        if (state.running && state.interrupt && state.interrupt.status !== 'paused' &&
            (!msg.runId || !state.runId || msg.runId === state.runId)) {
          log('আপনি কাজটা হাতে নিয়েছেন — শেষ হলেই আমি পেজ চেক করে পরের ধাপ করছি।', 'step');
          togglePause('takeover');
          startTakeoverAutoWatch(state.pinnedTabId);
        }
      } else if (msg && msg.type === 'cdp-screencast-frame' && typeof msg.dataUrl === 'string') {
        if (msg.tabId === state.pinnedTabId && !state.pauseCardOpen && /^data:image\/jpeg;base64,/.test(msg.dataUrl)) {
          var liveImg = $('preview-img');
          if (liveImg) {
            liveImg.src = msg.dataUrl;
            liveImg.hidden = false;
          }
        }
      } else if (msg && msg.type === 'mini-pause') {
        togglePause('mini');
      } else if (msg && msg.type === 'mini-resume') {
        if (state.pauseCardOpen && state.cardResolve && state.handover) {
          log('গোপন ধাপ শেষ — যাচাই করে এই পেজ থেকেই আবার শুরু করছি।', 'step');
          verifyHandover(true, 'mini-done');
        } else if (state.pauseCardOpen && state.cardResolve) {
          log('গোপন ধাপ শেষ — এই পেজ থেকেই আবার শুরু করছি।', 'step');
          state.cardResolve(true, true);
        } else if (state.running && state.interrupt.status === 'paused') {
          handleInterrupt('আবার শুরু', 'mini');
        } else if (!state.running) {
          resumeStoppedTaskFromPage(senderTabId);
        }
      } else if (msg && msg.type === 'mini-resume-last') {
        resumeStoppedTaskFromPage(senderTabId);
      } else if (msg && msg.type === 'mini-confirm') {
        var validDecision = msg.decision === true || msg.decision === false || msg.decision === 'session';
        var tabOk = senderTabId == null || state.pinnedTabId == null || senderTabId === state.pinnedTabId;
        if (validDecision && tabOk && state.activeCardKind === 'confirm' &&
            state.cardResolve && msg.cardId === state.activeCardId) {
          state.cardResolve(msg.decision, true);
        }
      } else if (msg && msg.type === 'mini-mic') {
        if (msg.fallback) {
          if (live) {
            setVoiceStatus('Live শুনছি… বাংলায় বলুন');
          } else if (voiceRecognition && !voiceRecognition._baToggledOff) {
            /* Already listening: never toggle it off here. */
            setVoiceStatus('প্যানেলের মাইক শুনছে… বাংলায় বলুন');
          } else {
            setVoiceStatus('প্যানেলের মাইক শুনছে… বাংলায় বলুন');
            startVoiceRecognition();
          }
        } else {
          setVoiceStatus('মিনি মাইক শুনছে… বাংলায় বলুন');
        }
      } else if (msg && msg.type === 'mini-state') {
        /* User collapsed/expanded/hid the mini on the page:
         * remember it so navigation restores the same state. */
        if (typeof msg.collapsed === 'boolean') {
          state.miniCollapsed = msg.collapsed;
        }
        if (typeof msg.visible === 'boolean') {
          state.miniVisible = msg.visible;
        }
        if (typeof msg.userHidden === 'boolean') {
          state.miniUserHidden = msg.userHidden;
        }
      } else if (msg && (msg.type === 'handover-ready' ||
          msg.type === 'handover-status' ||
          msg.type === 'handover-timeout')) {
        var h = state.handover;
        var tabOkH = senderTabId == null || !h || senderTabId === h.tabId;
        if (h && tabOkH && msg.watchId === h.id && msg.evaluation) {
          h.lastContentSignalAt = Date.now();
          handoverStatus(h, msg.evaluation);
          if (msg.type === 'handover-ready') {
            /* Re-snapshot + goal check before continuing. */
            verifyHandover(false, 'auto');
          } else if (msg.type === 'handover-timeout') {
            log('অনেকক্ষণ হয়ে গেছে — নিজে থেকে এগোব না। শেষ হলে ' +
              '"আমি শেষ করেছি" চাপুন, যাচাই করে এগোব।', 'step');
          }
        }
      } else if (msg && msg.type === 'mini-expand') {
        /* Surface the big panel (activate its tab / open the
         * side panel), not just a log line in a hidden panel. */
        bringPanelToFront();
        log('বড় প্যানেল সামনে আনা হয়েছে — কাজ চলাকালে এখানে ' +
          'লিখে "পাঠান" চাপলেও মাঝপথে নির্দেশ যাবে।', 'step');
      }
      return undefined; /* never claim the response channel */
    });
  }
  var voiceRecognition = null;
  var voiceGeneration = 0;
  var liveStarting = false;
  var liveStartGeneration = 0;
  /* Live and Web Speech never listen at once (two mics, double
   * transcripts): starting one stops the other, including a
   * Live start still waiting on storage/mic permission. A
   * stopped Web Speech final transcript fills the box, never
   * auto-starts; a stale recognition's late final is ignored. */
  function stopVoiceRecognition() {
    if (!voiceRecognition) return;
    voiceRecognition._baToggledOff = true;
    try { voiceRecognition.stop(); } catch (e) {}
  }
  async function startVoiceRecognition() {
    var SpeechRecognitionCtor = globalThis.SpeechRecognition ||
      globalThis.webkitSpeechRecognition;
    if (!SpeechRecognitionCtor) {
      setVoiceStatus('এই ব্রাউজারে ভয়েস সাপোর্ট নেই');
      log('এই ব্রাউজারে ভয়েস শোনার সুবিধা নেই — লিখে দিন, অথবা ' +
        'কিবোর্ডের মাইক বোতাম দিয়ে বাংলায় বলুন।', 'err');
      return;
    }
    if (voiceRecognition && !voiceRecognition._baToggledOff) {
      stopVoiceRecognition();
      return;
    }
    var micConsent = await ensureVoiceDataConsent();
    if (!micConsent) {
      setVoiceStatus('ভয়েস অনুমতি দেওয়া হয়নি');
      return;
    }
    /* Panel mic wins over a Live start still in flight. */
    liveStartGeneration += 1;
    liveStarting = false;
    if (live) stopLiveVoice('Live বন্ধ — সাধারণ ভয়েস');
    var rec = null;
    try {
      rec = new SpeechRecognitionCtor();
    } catch (e) {
      log('এই ব্রাউজারে ভয়েস শোনার সুবিধা চালু করা যায়নি — লিখে দিন, ' +
        'অথবা কিবোর্ডের মাইক বোতাম দিয়ে বাংলায় বলুন।', 'err');
      return;
    }
    voiceRecognition = rec;
    voiceGeneration += 1;
    var generation = voiceGeneration;
    rec.lang = 'bn-BD';
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;
    var finalText = '';
    var micBtn = $('micBtn');
    if (micBtn) micBtn.setAttribute('aria-pressed', 'true');
    rec.onresult = function (ev) {
      if (generation !== voiceGeneration ||
          voiceRecognition !== rec) return;
      var interim = '';
      var results = (ev && ev.results) || [];
      for (var i = (ev && ev.resultIndex) || 0; i < results.length; i++) {
        var alt = results[i] && results[i][0];
        var piece = alt && alt.transcript ? alt.transcript : '';
        if (results[i] && results[i].isFinal) finalText += piece;
        else interim += piece;
      }
      var shown = Logic.cleanText(finalText + ' ' + interim, 300);
      var goalEl = $('goal');
      /* Interim fills the box only when idle; during a run it must
       * not overwrite text the user is typing for an interrupt. */
      if (goalEl && shown && !state.running) goalEl.value = shown;
      else if (shown) setVoiceStatus('শুনছি: ' + shown);
    };
    rec.onerror = function (ev) {
      if (generation !== voiceGeneration ||
          voiceRecognition !== rec) return;
      var code = ev && ev.error ? String(ev.error) : '';
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        log('মাইকের অনুমতি পাওয়া যায়নি — ব্রাউজারের অনুমতির জানালায় ' +
          '"Allow/অনুমতি দিন" চাপুন, অথবা লিখে দিন।', 'err');
      } else if (code === 'no-speech') {
        log('কিছু শোনা যায়নি — আবার মাইক চেপে বাংলায় বলুন।', 'err');
      } else if (code && code !== 'aborted') {
        log('ভয়েস শোনা যায়নি — আবার চেষ্টা করুন, অথবা লিখে দিন।', 'err');
      }
    };
    rec.onend = function () {
      if (generation !== voiceGeneration ||
          voiceRecognition !== rec) return;
      voiceRecognition = null;
      var btn = $('micBtn');
      if (btn) btn.setAttribute('aria-pressed', 'false');
      var text = Logic.cleanText(finalText, 300);
      if (text && !rec._baSuppressTranscript) {
        handleVoiceText(text, {
          suppressAutoStart: !!rec._baToggledOff,
          toggledOff: !!rec._baToggledOff
        }); /* final: auto-start or fill (never after toggle-off) */
      }
    };
    try {
      rec.start();
      setVoiceStatus('শুনছি… বাংলায় বলুন');
      log('শুনছি… বাংলায় বলুন।', 'step');
    } catch (e) {
      if (voiceRecognition === rec) voiceRecognition = null;
      if (micBtn) micBtn.setAttribute('aria-pressed', 'false');
      log('ভয়েস শোনা শুরু করা যায়নি — আবার চেষ্টা করুন, অথবা লিখে দিন।', 'err');
    }
  }
  var micBtnEl = $('micBtn');
  if (micBtnEl) micBtnEl.addEventListener('click', startVoiceRecognition);
  /* "বললেই শুরু" default ON from the first paint; loadSettings
   * then applies a stored off. Toggling persists at once. */
  var voiceAutoStartEl = $('voiceAutoStart');
  if (voiceAutoStartEl) {
    voiceAutoStartEl.checked = true;
    voiceAutoStartEl.addEventListener('change', function () {
      if (!state.settingsLoaded) return;
      state.dirtyFields.voiceAutoStart = true;
      var wanted = !!voiceAutoStartEl.checked;
      persistSettings('voice-auto-start', async function () {
        var ok = await storageSet({ voiceAutoStart: !!voiceAutoStartEl.checked });
        if (ok && !!voiceAutoStartEl.checked === wanted) {
          delete state.dirtyFields.voiceAutoStart;
          if (state.baseSettings) {
            state.baseSettings.voiceAutoStart = wanted;
          }
        }
        return { ok: !!ok, partial: false, droppedExplicitLaneIds: [] };
      });
    });
  }

  /* ---------- Gemini Live voice (BidiGenerateContent) ----------
   * A second voice lane beside Web Speech: mic audio streams over
   * a WebSocket to Gemini Live, the model answers in Bengali audio
   * (24 kHz PCM playback), and the input transcription fills the
   * task box through the same handleVoiceText path as the mic
   * button (auto-start honours #voiceAutoStart, থামো stops).
   * Keys come ONLY from the saved bulk Gemini lane keys re-read
   * from storage.local at start; a key goes into the wss URL query
   * for Google and nowhere else — never logged, never shown, and
   * error text from the server is classified, not echoed.
   * Rotation (Logic.nextLiveAttempt): quota/session error → next
   * key, keys exhausted → next model in the preset/custom order,
   * auth → that key is dead for good, model error → next model.
   * Cooldowns persist in storage.local `liveCooldowns` (hashed
   * key|model / key|* / m:model ids only — never a raw key) and
   * the rotating start in `liveKeyCursor` (a key hash), so cooled
   * pairs are skipped next session and keys past the 12-attempt
   * cap are reached instead of retrying the same first keys.
   * Within a session the 12 attempts are allocated with a
   * reserve for later models (Fix.allocateLivePairs: 8+4 for
   * two models), so >=12 keys cannot starve model fallback.
   * A transient ('other') failure retries the same pair once
   * with no budget burn and no cooldown; after setupComplete
   * an activity-aware idle timer (Fix.liveIdleDecision) fails
   * a silently dead socket the user is speaking into.
   * Everything exhausted → fall back to Web Speech bn-BD. The mic
   * stream is acquired once and survives reconnects, so rotation
   * never re-asks for microphone permission. */
  var live = null; /* session object while Live is on */
  function setLiveBtn(on) {
    var b = $('liveBtn');
    if (!b) return;
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.textContent = on ? '⏹ Live থামুন' : '🔴 Live বলুন';
  }
  function liveModelSelection() {
    var sel = $('liveModel');
    var custom = $('liveModelCustom');
    return {
      selected: sel ? sel.value : '',
      custom: custom ? custom.value : ''
    };
  }
  function saveLiveModelSelection() {
    /* Never write before load: the pre-load defaults would wipe
     * the saved choice. Partial write only — lanes untouched. */
    if (!state.settingsLoaded) return;
    var s = liveModelSelection();
    state.dirtyFields.liveModel = true;
    state.dirtyFields.liveModelCustom = true;
    persistSettings('live-model', async function () {
      var ok = await storageSet({ liveModel: s.selected, liveModelCustom: s.custom });
      var now = liveModelSelection();
      if (ok && now.selected === s.selected &&
          now.custom === s.custom) {
        delete state.dirtyFields.liveModel;
        delete state.dirtyFields.liveModelCustom;
        if (state.baseSettings) {
          state.baseSettings.liveModel = s.selected;
          state.baseSettings.liveModelCustom = s.custom;
        }
      }
      return { ok: !!ok, partial: false, droppedExplicitLaneIds: [] };
    });
  }
  var liveModelEl = $('liveModel');
  if (liveModelEl) {
    liveModelEl.addEventListener('change', saveLiveModelSelection);
  }
  var liveCustomEl2 = $('liveModelCustom');
  if (liveCustomEl2) {
    liveCustomEl2.addEventListener('input', function () {
      /* Typing a custom id means "use it": switch the select. */
      if (liveCustomEl2.value.trim() && liveModelEl) {
        liveModelEl.value = 'custom';
      }
      saveLiveModelSelection();
    });
  }

  /* Persist Live cooldown/cursor state. Re-reads storage.local
   * first and applies this session's change (one failure's
   * cooldown, or a success clearing) onto the fresh map, so
   * another panel's cooldowns are never clobbered by a stale
   * copy. Only hashed ids + the cursor hash are written — no raw
   * key ever reaches storage through here. Fire-and-forget: a
   * failed write is already surfaced by storageSet.
   * Serialized through a queue: two rapid persists (a failure
   * cooldown, then a success clear) must not both read the
   * same stale map and have the second write clobber the
   * first — each read-modify-write starts only after the
   * previous one settles, in call order. */
  var livePersistQueue = Fix.createSerialQueue();
  function persistLiveState(change) {
    change = change || {};
    var cursorHash = change.cursorHash || '';
    return livePersistQueue(function () {
      return storageGet(['liveCooldowns']).then(function (data) {
        var now = Date.now();
        var map = Logic.pruneLiveCooldowns(
          data && data.liveCooldowns, now);
        if (change.clear) {
          map = Logic.clearLiveCooldown(map, {
            key: change.key, model: change.model, now: now });
        } else if (change.kind) {
          map = Logic.applyLiveCooldown(map, {
            key: change.key, model: change.model,
            kind: change.kind, now: now });
        }
        var obj = { liveCooldowns: map };
        if (cursorHash) obj.liveKeyCursor = cursorHash;
        return storageSet(obj);
      });
    }).catch(function () { /* storageSet already told the user */ });
  }
  function liveAttemptPair(s) {
    return {
      key: s.keys[s.attempt.keyIndex],
      model: s.attempt.model || s.models[s.attempt.modelIndex]
    };
  }

  function stopLivePlayback(s) {
    (s.playSources || []).forEach(function (src) {
      try { src.onended = null; src.stop(); } catch (e) {}
    });
    s.playSources = [];
    s.playAt = 0;
  }
  function playLiveAudio(s, base64Pcm) {
    if (!s.ctx) return;
    var samples = Logic.pcm16Base64ToFloat(base64Pcm);
    if (!samples.length) return;
    try {
      /* Live audio parts are 24 kHz PCM16; the buffer rate tells
       * the browser to resample to the context rate. */
      var buf = s.ctx.createBuffer(1, samples.length, 24000);
      if (buf.copyToChannel) buf.copyToChannel(samples, 0);
      else buf.getChannelData(0).set(samples);
      var src = s.ctx.createBufferSource();
      src.buffer = buf;
      src.connect(s.ctx.destination);
      var at = Math.max(s.ctx.currentTime, s.playAt || 0);
      src.start(at);
      s.playAt = at + buf.duration;
      s.playSources.push(src);
      src.onended = function () {
        var i = s.playSources.indexOf(src);
        if (i !== -1) s.playSources.splice(i, 1);
      };
    } catch (e) { /* one bad chunk must not kill the session */ }
  }

  function clearLiveConnectTimer(s) {
    if (s && s.connectTimer) {
      clearTimeout(s.connectTimer);
      s.connectTimer = null;
    }
  }
  function clearLiveIdleTimer(s) {
    if (s && s.idleTimer) {
      clearTimeout(s.idleTimer);
      s.idleTimer = null;
    }
  }
  /* Activity-aware idle timeout for an established session
   * (Fix.liveIdleDecision): armed at setupComplete and reset
   * by every server message; fires only when the user has
   * been speaking into a long server silence, so a quietly
   * listening session is never churned. The failure is
   * 'other' — same-pair transient retry first, rotation only
   * if that also fails. */
  function armLiveIdleTimer(s, delayMs) {
    clearLiveIdleTimer(s);
    s.idleTimer = setTimeout(function () {
      s.idleTimer = null;
      if (live !== s || s.stopping || s.settled || !s.setupDone) {
        return;
      }
      var decision = Fix.liveIdleDecision({
        now: Date.now(), lastServerAt: s.lastServerAt,
        firstSpeechAt: s.firstSpeechAt });
      if (decision.action === 'fail') {
        log('Live সার্ভার অনেকক্ষণ সাড়া দিচ্ছে না — আবার সংযোগ ' +
          'করছি।', 'step');
        liveAttemptFailed('other');
        return;
      }
      armLiveIdleTimer(s, decision.recheckMs);
    }, delayMs == null ? Fix.LIVE_IDLE_TIMEOUT_MS : delayMs);
  }
  function noteLiveServerActivity(s) {
    s.lastServerAt = Date.now();
    s.firstSpeechAt = 0;
    if (s.setupDone) armLiveIdleTimer(s);
  }
  function stopLiveVoice(note) {
    liveStartGeneration += 1;
    liveStarting = false;
    var s = live;
    if (!s) return;
    live = null;
    /* Manual stop mid-attempt: still rotate the cursor past this
     * key for the next session. A failure already persisted it
     * (settled), so never write twice and race that write. */
    if (!s.settled && s.attempt && s.attempt.cursorHash) {
      persistLiveState({ cursorHash: s.attempt.cursorHash });
    }
    s.stopping = true;
    s.settled = true;
    clearLiveConnectTimer(s);
    clearLiveIdleTimer(s);
    if (s.reconnectTimer) {
      clearTimeout(s.reconnectTimer);
      s.reconnectTimer = null;
    }
    if (s.ws) {
      try {
        s.ws.onopen = null; s.ws.onmessage = null;
        s.ws.onerror = null; s.ws.onclose = null;
        s.ws.close();
      } catch (e) {}
      s.ws = null;
    }
    stopLivePlayback(s);
    try {
      if (s.processor) {
        s.processor.onaudioprocess = null;
        s.processor.disconnect();
      }
    } catch (e) {}
    try { if (s.source) s.source.disconnect(); } catch (e) {}
    try { if (s.sink) s.sink.disconnect(); } catch (e) {}
    if (s.stream) {
      s.stream.getTracks().forEach(function (t) {
        try { t.stop(); } catch (e) {}
      });
    }
    if (s.ctx && s.ctx.close) {
      var closing = s.ctx.close();
      if (closing && closing.catch) closing.catch(function () {});
    }
    setLiveBtn(false);
    setVoiceStatus(note || 'Live বন্ধ');
  }

  function finishLiveTranscript(text) {
    var clean = Logic.cleanText(text, 300);
    if (!clean) return;
    /* During a run the transcript is an interrupt; Live stays on
     * for pause/resume/correction so "আবার শুরু" can be spoken —
     * only a stop intent ends Live (inside handleInterrupt). */
    if (state.running) { handleVoiceText(clean); return; }
    var local = Logic.parseLocalCommand(clean);
    if ((local && local.a === 'stop') ||
        /^(থামো|থামুন|বন্ধ করো|বন্ধ করুন)[.!।]?$/.test(clean)) {
      handleVoiceText(clean); /* stops the run (and Live) */
      stopLiveVoice('থামার নির্দেশ পেয়েছি — Live বন্ধ');
      return;
    }
    /* Same path as the mic button: fill the task box, auto-start
     * only when #voiceAutoStart is checked. */
    handleVoiceText(clean);
  }

  function liveAttemptFailed(kind) {
    var s = live;
    if (!s || s.stopping || s.settled) return;
    s.settled = true; /* error message + close must rotate once */
    s.setupDone = false;
    clearLiveConnectTimer(s);
    clearLiveIdleTimer(s);
    stopLivePlayback(s);
    if (s.ws) {
      try {
        s.ws.onopen = null; s.ws.onmessage = null;
        s.ws.onerror = null; s.ws.onclose = null;
        s.ws.close();
      } catch (e) {}
      s.ws = null;
    }
    var prevModelIndex = s.attempt.modelIndex;
    var prevKeyIndex = s.attempt.keyIndex;
    var prevReconnects = s.attempt.goAwayReconnects || 0;
    var failedPair = liveAttemptPair(s);
    /* Transient failure ('other'): retry the SAME key/model
     * once — no rotation/total budget burn, no cooldown
     * persisted, cursor untouched. Only a second 'other' on
     * this pair falls through to rotation + cooldown below. */
    var transientId = s.attempt.keyIndex + '|' + failedPair.model;
    var transientDecision = Fix.liveTransientRetryDecision({
      kind: kind,
      alreadyRetried: !!(s.transientRetried &&
        s.transientRetried[transientId]) });
    if (transientDecision.retry) {
      if (!s.transientRetried) s.transientRetried = {};
      s.transientRetried[transientId] = true;
      var transientMsg = 'Live সংযোগে সাময়িক সমস্যা — একই ' +
        'key/model-এ আবার চেষ্টা করছি';
      setVoiceStatus(transientMsg);
      log(transientMsg + '।', 'step');
      s.reconnectTimer = setTimeout(function () {
        s.reconnectTimer = null;
        if (live === s && !s.stopping) connectLiveAttempt();
      }, transientDecision.delayMs);
      return;
    }
    var next = Logic.nextLiveAttempt(s.attempt, kind);
    /* Persist this failure's cooldown (quota 60s pair / auth 10m
     * key / model 10m / other 15s pair; goAway/normal-close cool
     * nothing) plus the cursor past the last attempted key, so
     * the next session skips cooled pairs and starts after them
     * (key 13 reachable after a 12-attempt session). */
    s.cooldowns = Logic.applyLiveCooldown(s.cooldowns, {
      key: failedPair.key, model: failedPair.model,
      kind: kind, now: Date.now() });
    persistLiveState({
      kind: kind, key: failedPair.key, model: failedPair.model,
      cursorHash: next.cursorHash || s.attempt.cursorHash });
    if (next.action !== 'retry') {
      log('Live voice চলল না (সব চাবি/মডেল চেষ্টা শেষ) — ' +
        'সাধারণ ভয়েসে (bn-BD) যাচ্ছি।', 'err');
      stopLiveVoice('Live চলল না — সাধারণ ভয়েস');
      startVoiceRecognition(); /* Web Speech bn-BD fallback */
      return;
    }
    s.attempt = next;
    var modelChanged = next.modelIndex !== prevModelIndex;
    /* A new key/model may support transcription again: re-enable
     * it (a rejection retry is counted + capped, see below).
     * Same key/model goAway reconnect keeps the current setting. */
    if (modelChanged || next.keyIndex !== prevKeyIndex) {
      s.transcription = true;
    }
    var msg;
    if ((kind === 'goAway' || kind === 'normal-close') &&
        !modelChanged && next.reason === kind &&
        next.goAwayReconnects > prevReconnects) {
      /* Same key/model reconnect: budget untouched (Logic). */
      msg = 'Live সেশন শেষ — একই key/model-এ আবার সংযোগ করছি';
    } else if (kind === 'quota') {
      msg = modelChanged
        ? 'quota শেষ — সব চাবি শেষ, পরের মডেল ধরছি (' + next.model + ')'
        : 'quota শেষ, পরের key ধরছি';
    } else if (kind === 'auth') {
      msg = modelChanged
        ? 'চাবি চলল না — পরের মডেল ধরছি (' + next.model + ')'
        : 'একটা চাবি চলল না, পরের key ধরছি';
    } else if (kind === 'model') {
      msg = 'এই মডেল চলল না, পরের মডেল ধরছি (' + next.model + ')';
    } else {
      msg = modelChanged
        ? 'Live সংযোগ ছিন্ন — পরের মডেল ধরছি (' + next.model + ')'
        : 'Live সংযোগ ছিন্ন, পরের key ধরছি';
    }
    setVoiceStatus(msg);
    log(msg + '।', 'step');
    /* Rotation/reconnect backoff (Logic.nextLiveAttempt delayMs):
     * never hammer the socket; a stop during the wait cancels. */
    var delay = Math.max(0, next.delayMs || 0);
    if (delay > 0) {
      s.reconnectTimer = setTimeout(function () {
        s.reconnectTimer = null;
        if (live === s && !s.stopping) connectLiveAttempt();
      }, delay);
    } else {
      connectLiveAttempt();
    }
  }

  function handleLiveMessage(s, data) {
    if (live !== s || s.stopping) return;
    if (typeof data !== 'string') {
      if (data && typeof data.text === 'function') {
        data.text().then(function (t) { handleLiveMessage(s, t); })
          .catch(function () {});
        return;
      }
      if (data && typeof ArrayBuffer !== 'undefined' &&
          data instanceof ArrayBuffer) {
        try { data = new TextDecoder().decode(data); }
        catch (e) { return; }
      } else return;
    }
    var msg;
    try { msg = JSON.parse(data); } catch (e) { return; }
    var parsed = Logic.parseLiveServerMessage(msg);
    /* Any server message proves the socket is alive: reset the
     * idle/activity timeout (setupComplete arms it below). */
    if (s.setupDone) noteLiveServerActivity(s);
    if (parsed.type === 'setupComplete') {
      s.setupDone = true;
      clearLiveConnectTimer(s);
      noteLiveServerActivity(s); /* arm the idle timeout */
      /* A working session resets the goAway reconnect budget
       * (the 12 total-attempt cap still bounds the session). */
      if (s.attempt) {
        s.attempt.goAwayReconnects = 0;
        s.attempt.reconnects = 0;
      }
      /* Success clears the pair/key/model cooldown entries and
       * keeps the cursor past this key for the next session. */
      var okPair = liveAttemptPair(s);
      s.cooldowns = Logic.clearLiveCooldown(s.cooldowns, {
        key: okPair.key, model: okPair.model, now: Date.now() });
      persistLiveState({
        clear: true, key: okPair.key, model: okPair.model,
        cursorHash: s.attempt.cursorHash });
      setVoiceStatus('Live শুনছি… বাংলায় বলুন');
      log('Live শুনছি… বাংলায় বলুন।', 'step');
      return;
    }
    if (parsed.type === 'goAway') {
      /* Server is ending a working session (duration limit):
       * reconnect the SAME key/model, budget untouched, capped
       * in Logic.nextLiveAttempt — not a key/model rotation. */
      liveAttemptFailed('goAway');
      return;
    }
    if (parsed.type === 'error') {
      /* Some models reject the transcription fields in setup.
       * Retry the SAME key/model once without them; the model can
       * still answer by voice, but the task box then stays manual
       * (said out loud, not hidden). */
      if (!s.setupDone && s.transcription &&
          /transcription|unknown field|invalid argument/i
            .test(parsed.message || '')) {
        /* Counted toward the 12-attempt cap with backoff — never
         * an instant free reconnect loop. */
        var retryDecision = Fix.transcriptionRetryDecision({
          retries: s.transcriptionRetries,
          totalAttempts: s.attempt && s.attempt.totalAttempts
        });
        if (!retryDecision.retry) {
          liveAttemptFailed('other');
          return;
        }
        s.transcription = false;
        s.transcriptionRetries = retryDecision.retries;
        if (s.attempt) {
          s.attempt.totalAttempts = retryDecision.totalAttempts;
        }
        s.settled = true;
        clearLiveConnectTimer(s);
        clearLiveIdleTimer(s);
        if (s.ws) {
          try {
            s.ws.onopen = null; s.ws.onmessage = null;
            s.ws.onerror = null; s.ws.onclose = null;
            s.ws.close();
          } catch (e) {}
          s.ws = null;
        }
        setVoiceStatus('transcription ছাড়া আবার চেষ্টা করছি…');
        log('এই মডেল transcription নিচ্ছে না — ছাড়াই আবার চেষ্টা ' +
          'করছি; তখন কথা নির্দেশের ঘরে নিজে থেকে বসবে না।', 'step');
        s.reconnectTimer = setTimeout(function () {
          s.reconnectTimer = null;
          if (live === s && !s.stopping) connectLiveAttempt();
        }, retryDecision.delayMs);
        return;
      }
      liveAttemptFailed(parsed.errorKind ||
        Logic.classifyLiveError(parsed.message, parsed.code));
      return;
    }
    if (parsed.type === 'toolCall' && Array.isArray(parsed.calls)) {
      parsed.calls.forEach(function (fc) {
        var resp = { ok: true };
        try {
          if (fc.name === 'execute_browser_goal' && fc.args && typeof fc.args.goal === 'string') {
            handleVoiceText(fc.args.goal, { autoStart: true });
            resp = { ok: true, status: 'started' };
          } else if (fc.name === 'pause_agent') {
            if (state.running && state.interrupt.status !== 'paused') togglePause('live-tool');
            resp = { ok: true, status: 'paused' };
          } else if (fc.name === 'resume_agent') {
            if (state.running && state.interrupt.status === 'paused') handleInterrupt('আবার শুরু', 'live-tool');
            resp = { ok: true, status: 'resumed' };
          } else if (fc.name === 'stop_agent') {
            if (state.running) handleInterrupt('থামো', 'live-tool');
            resp = { ok: true, status: 'stopped' };
          } else if (fc.name === 'highlight_element' && fc.args && fc.args.ref && state.pinnedTabId != null) {
            sendToTab(state.pinnedTabId, {
              type: 'tutor-annotate',
              ref: Number(fc.args.ref),
              label: fc.args.label || 'এখানে দেখুন'
            }).catch(function () {});
            resp = { ok: true, highlighted: true };
          }
        } catch (e) { resp = { ok: false, error: 'tool-failed' }; }
        try {
          if (s.ws && s.ws.readyState === 1 && Logic.liveToolResponseMessage) {
            s.ws.send(JSON.stringify(Logic.liveToolResponseMessage(fc.id, fc.name, resp)));
          }
        } catch (e) {}
      });
      return;
    }
    if (parsed.type !== 'serverContent') return;
    if (parsed.interrupted) stopLivePlayback(s);
    if (parsed.inputText) {
      s.inputBuf = Logic.mergeTranscript(s.inputBuf, parsed.inputText);
      var goalEl = $('goal');
      if (goalEl && !state.running) {
        goalEl.value = Logic.cleanText(s.inputBuf, 300);
      } else if (state.running) {
        setVoiceStatus('শুনছি: ' + Logic.cleanText(s.inputBuf, 300));
      }
    }
    if (parsed.inputFinished && s.inputBuf.trim()) {
      var finalText = s.inputBuf;
      s.inputBuf = '';
      finishLiveTranscript(finalText);
      if (live !== s) return; /* থামো ended the session */
    }
    if (parsed.outputText) {
      s.outputBuf = Logic.mergeTranscript(s.outputBuf, parsed.outputText);
      setVoiceStatus('Live: ' + Logic.cleanText(s.outputBuf, 160));
    }
    parsed.audio.forEach(function (chunk) { playLiveAudio(s, chunk); });
    if (parsed.turnComplete) {
      if (s.inputBuf.trim()) {
        var pending = s.inputBuf;
        s.inputBuf = '';
        finishLiveTranscript(pending);
        if (live !== s) return;
      }
      if (s.outputBuf.trim()) {
        log('Live বলল: ' + Logic.cleanText(s.outputBuf, 300), 'step');
        s.outputBuf = '';
      }
    }
  }

  function connectLiveAttempt() {
    var s = live;
    if (!s || s.stopping) return;
    var key = s.keys[s.attempt.keyIndex];
    if (!key) { liveAttemptFailed('other'); return; }
    var model = s.attempt.model || s.models[s.attempt.modelIndex];
    s.setupDone = false;
    s.settled = false;
    s.firstSpeechAt = 0;
    clearLiveIdleTimer(s); /* re-armed at setupComplete */
    s.inputBuf = '';
    s.outputBuf = '';
    setVoiceStatus('Live সংযোগ হচ্ছে… (' + model + ')');
    var ws;
    try {
      /* The key travels only in this wss URL to Google; the URL
       * itself is never logged or shown. */
      ws = new WebSocket(Logic.LIVE_WS_URL +
        '?key=' + encodeURIComponent(key));
    } catch (e) {
      liveAttemptFailed('other');
      return;
    }
    s.ws = ws;
    /* Connect/setup timeout: a socket that never opens or never
     * reaches setupComplete fails over after 10s instead of
     * hanging the voice lane forever. */
    clearLiveConnectTimer(s);
    s.connectTimer = setTimeout(function () {
      s.connectTimer = null;
      if (live === s && !s.stopping && !s.setupDone && !s.settled) {
        log('Live সংযোগে সময় শেষ (১০ সেকেন্ড) — পরের চাবি/মডেল ' +
          'ধরছি।', 'step');
        liveAttemptFailed('other');
      }
    }, Fix.LIVE_CONNECT_TIMEOUT_MS);
    ws.onopen = function () {
      if (live !== s || s.stopping) return;
      try {
        ws.send(JSON.stringify(Logic.liveSetupMessage(model,
          { transcription: s.transcription })));
      } catch (e) { liveAttemptFailed('other'); }
    };
    ws.onmessage = function (ev) { handleLiveMessage(s, ev && ev.data); };
    ws.onerror = function () { /* onclose follows and classifies */ };
    ws.onclose = function (ev) {
      if (live !== s || s.stopping || s.settled) return;
      var kind = Logic.classifyLiveError(ev && ev.reason, ev && ev.code);
      /* A normal close only reconnects same key/model when the
       * session was established; closing before setupComplete is
       * a plain failure and rotates. */
      if (kind === 'normal-close' && !s.setupDone) kind = 'other';
      liveAttemptFailed(kind);
    };
  }

  function startLiveCapture(s) {
    /* ScriptProcessor: deprecated but present in Chrome, Firefox
     * and Lemur WebViews alike, and needs no extra file/blob
     * worklet (extension CSP). Zero-gain sink pulls the graph
     * without echoing the mic to the speaker. */
    s.source = s.ctx.createMediaStreamSource(s.stream);
    s.processor = s.ctx.createScriptProcessor(4096, 1, 1);
    s.sink = s.ctx.createGain();
    s.sink.gain.value = 0;
    s.processor.onaudioprocess = function (ev) {
      if (live !== s || s.stopping || !s.setupDone ||
          !s.ws || s.ws.readyState !== 1) return;
      var samples = ev.inputBuffer.getChannelData(0);
      /* Speech-level mic activity for the idle timeout: first
       * speech since the last server message starts its clock. */
      if (!s.firstSpeechAt &&
          Fix.liveMicRms(samples) >= Fix.LIVE_MIC_SPEECH_RMS) {
        s.firstSpeechAt = Date.now();
      }
      var b64 = Logic.floatToPcm16Base64(samples, s.ctx.sampleRate, 16000);
      if (!b64) return;
      try {
        s.ws.send(JSON.stringify(Logic.liveAudioMessage(b64)));
      } catch (e) { /* close handler rotates */ }
    };
    s.source.connect(s.processor);
    s.processor.connect(s.sink);
    s.sink.connect(s.ctx.destination);
  }

  async function startLiveVoice() {
    if (live) { stopLiveVoice('Live বন্ধ'); return; } /* toggle off */
    if (liveStarting) {
      /* Second tap while storage/mic permission is pending
       * cancels the start instead of racing a second session. */
      liveStartGeneration += 1;
      liveStarting = false;
      setVoiceStatus('Live বন্ধ');
      return;
    }
    liveStarting = true;
    liveStartGeneration += 1;
    var startGeneration = liveStartGeneration;
    var startSuperseded = function () {
      return startGeneration !== liveStartGeneration;
    };
    var finishStart = function () {
      if (startGeneration === liveStartGeneration) {
        liveStarting = false;
      }
    };
    var gate = Fix.settingsGate(state.settingsLoaded);
    if (!gate.ok) {
      finishStart();
      log(gate.message, 'err');
      setVoiceStatus('সেটিংস পড়া শেষ হয়নি');
      return;
    }
    var sel = liveModelSelection();
    if (sel.selected === 'custom' && !Logic.cleanLiveModelId(sel.custom)) {
      log('নিজের Live মডেলের নাম ঠিক করে লিখুন (যেমন gemini-4-live), ' +
        'অথবা তালিকা থেকে একটা মডেল বেছে নিন।', 'err');
      setVoiceStatus('Live মডেলের নাম ঠিক নয়');
      finishStart();
      return;
    }
    var liveConsent = await ensureVoiceDataConsent();
    if (!liveConsent || startSuperseded()) {
      finishStart();
      if (!liveConsent) setVoiceStatus('ভয়েস অনুমতি দেওয়া হয়নি');
      return;
    }
    var models = Logic.liveModelList(sel.selected, sel.custom);
    var AudioCtor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!globalThis.WebSocket || !AudioCtor ||
        !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      log('এই ব্রাউজারে Live ভয়েসের সুবিধা (মাইক/AudioContext/' +
        'WebSocket) নেই — সাধারণ ভয়েসে (bn-BD) যাচ্ছি।', 'err');
      setVoiceStatus('Live সাপোর্ট নেই — সাধারণ ভয়েস');
      finishStart();
      startVoiceRecognition();
      return;
    }
    /* Keys: re-read storage.local so only SAVED bulk Gemini keys
     * are used, never anything typed-but-unsaved on screen. */
    var data = null;
    try { data = await storageGet(['lanes']); } catch (e) { data = null; }
    /* Persisted Live cooldowns + rotating cursor (hashed ids
     * only) ride along with the saved keys. */
    var liveData = null;
    try {
      liveData = await storageGet(['liveCooldowns', 'liveKeyCursor']);
    } catch (e) { liveData = null; }
    if (startSuperseded()) return; /* panel mic / toggle won */
    var savedLanes = data && Array.isArray(data.lanes)
      ? data.lanes.map(Logic.migrateLegacyLane) : [];
    var keys = Logic.geminiKeysFromLanes(savedLanes);
    if (!keys.length) {
      log('Gemini লেনে সেভ করা চাবি নেই — সেটিংসে Gemini চাবি বসিয়ে ' +
        'সেভ করুন। আপাতত সাধারণ ভয়েসে (bn-BD) যাচ্ছি।', 'err');
      setVoiceStatus('Gemini চাবি নেই — সাধারণ ভয়েস');
      finishStart();
      startVoiceRecognition();
      return;
    }
    /* Cooldown-filtered, cursor-rotated pair plan: cooled pairs
     * are skipped before the 12-attempt cap, and the start key
     * rotates from the persisted liveKeyCursor hash. The cap is
     * then re-allocated across models with a reserve
     * (Fix.allocateLivePairs over per-model plans, each already
     * cooldown-filtered/rotated by Logic), so >=12 keys cannot
     * spend every attempt on the first model and starve model
     * fallback in-session. */
    var liveNow = Date.now();
    var liveCooldowns = Logic.pruneLiveCooldowns(
      liveData && liveData.liveCooldowns, liveNow);
    var plan = Logic.liveFailoverPlan(keys, models, {
      cooldowns: liveCooldowns, now: liveNow,
      cursorHash: liveData && liveData.liveKeyCursor });
    var reservedPairs = Fix.allocateLivePairs(
      models.map(function (model, modelIndex) {
        return Logic.liveFailoverPlan(keys, [model], {
          cooldowns: liveCooldowns, now: liveNow,
          cursorHash: liveData && liveData.liveKeyCursor
        }).attempts.map(function (a) {
          return { keyIndex: a.keyIndex,
            modelIndex: modelIndex, model: model };
        });
      }),
      Logic.LIVE_MAX_TOTAL_ATTEMPTS || Fix.LIVE_MAX_TOTAL_ATTEMPTS);
    if (reservedPairs.length) {
      plan.attempts = reservedPairs;
      plan.state.pairs = reservedPairs.slice();
      plan.state.keyIndex = reservedPairs[0].keyIndex;
      plan.state.modelIndex = reservedPairs[0].modelIndex;
      plan.state.model = reservedPairs[0].model;
      plan.state.triedKeys = [reservedPairs[0].keyIndex];
      plan.state.cursorHash = Logic.liveCursorAfter(
        plan.state.keyHashes,
        plan.state.keyIndexes.indexOf(reservedPairs[0].keyIndex));
    }
    if (!plan.attempts.length) {
      log('সব Gemini চাবি/মডেল এখন cooldown-এ আছে (quota/চাবি/মডেলের ' +
        'সমস্যায় কিছুক্ষণ বন্ধ রাখা হয়েছে) — একটু পরে আবার Live ' +
        'চেষ্টা করুন। আপাতত সাধারণ ভয়েসে (bn-BD) যাচ্ছি।', 'err');
      setVoiceStatus('সব চাবি cooldown-এ — সাধারণ ভয়েস');
      persistLiveState({});
      finishStart();
      startVoiceRecognition();
      return;
    }
    if (voiceRecognition) {
      voiceRecognition._baSuppressTranscript = true;
    }
    /* Mutual stop: Web Speech must not listen alongside Live. */
    stopVoiceRecognition();
    var stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true,
          channelCount: 1 }
      });
    } catch (e) {
      finishStart();
      if (startSuperseded()) return;
      log('মাইকের অনুমতি পাওয়া যায়নি — ব্রাউজারের অনুমতির জানালায় ' +
        '"Allow/অনুমতি দিন" চাপুন, অথবা লিখে দিন।', 'err');
      setVoiceStatus('মাইকের অনুমতি নেই');
      return;
    }
    if (live || startSuperseded()) {
      /* Double-tap / panel mic while the prompt was up: this
       * stream loses, never a second listening session. */
      stream.getTracks().forEach(function (t) {
        try { t.stop(); } catch (e) {}
      });
      finishStart();
      return;
    }
    /* Panel mic may have started during the permission wait
     * without cancelling us (mini fallback): stop it now. */
    if (voiceRecognition) {
      voiceRecognition._baSuppressTranscript = true;
      stopVoiceRecognition();
    }
    var ctx;
    try { ctx = new AudioCtor({ sampleRate: 16000 }); }
    catch (e) {
      try { ctx = new AudioCtor(); }
      catch (e2) {
        stream.getTracks().forEach(function (t) {
          try { t.stop(); } catch (e3) {}
        });
        log('এই ব্রাউজারে AudioContext চালু করা যায়নি — ' +
          'সাধারণ ভয়েসে (bn-BD) যাচ্ছি।', 'err');
        setVoiceStatus('AudioContext নেই — সাধারণ ভয়েস');
        finishStart();
        startVoiceRecognition();
        return;
      }
    }
    if (ctx.resume) {
      var resumed = ctx.resume();
      if (resumed && resumed.catch) resumed.catch(function () {});
    }
    live = {
      keys: keys, models: models, attempt: plan.state,
      cooldowns: plan.cooldowns,
      ws: null, stream: stream, ctx: ctx,
      source: null, processor: null, sink: null,
      setupDone: false, settled: false, stopping: false,
      connectTimer: null, reconnectTimer: null, idleTimer: null,
      lastServerAt: 0, firstSpeechAt: 0, transientRetried: {},
      transcription: true, transcriptionRetries: 0,
      inputBuf: '', outputBuf: '', playAt: 0, playSources: []
    };
    finishStart();
    setLiveBtn(true);
    try {
      startLiveCapture(live);
    } catch (e) {
      log('মাইকের শব্দ ধরা যায়নি — সাধারণ ভয়েসে (bn-BD) যাচ্ছি।', 'err');
      stopLiveVoice('মাইক ধরা যায়নি — সাধারণ ভয়েস');
      startVoiceRecognition();
      return;
    }
    connectLiveAttempt();
  }
  var liveBtnEl = $('liveBtn');
  if (liveBtnEl) liveBtnEl.addEventListener('click', startLiveVoice);
  /* Dirty-field guard for remote refresh: any lane edit marks
   * that lane dirty until a successful persist, so another
   * panel's write never wipes in-progress typing/pastes. */
  var lanesWrap = $('lanes');
  if (lanesWrap) {
    var markLaneDirty = function (ev) {
      var box = ev.target && ev.target.closest
        ? ev.target.closest('.lane') : null;
      if (box && box.dataset.laneId) {
        state.dirtyLaneIds[box.dataset.laneId] = true;
      }
    };
    lanesWrap.addEventListener('input', markLaneDirty);
    lanesWrap.addEventListener('change', markLaneDirty);
    lanesWrap.addEventListener('focusout', function () {
      if (state.remoteRenderPending) {
        state.remoteRenderPending = false;
        readLanesFromDom();
        renderLanes();
      }
    });
  }
  var maxStepsEl = $('max-steps');
  if (maxStepsEl) {
    maxStepsEl.addEventListener('input', function () {
      state.dirtyFields.maxSteps = true;
    });
  }
  $('save').addEventListener('click', function () {
    if (settingsEditBlockedDuringSetup()) return;
    saveSettings();
  });
  $('add-lane').addEventListener('click', async function () {
    var addGate = Fix.settingsGate(state.settingsLoaded);
    if (!addGate.ok) { log(addGate.message, 'err'); return; }
    if (state.testAllRunning) {
      log('চাবি পরীক্ষা চলছে — শেষ হলে নতুন লেন যোগ করুন।', 'err');
      return;
    }
    if (settingsEditBlockedDuringSetup()) return;
    /* Lease check BEFORE readLanesFromDom(): that read clears the
     * pasted bulk-keys boxes, so a busy/unknown lease must leave
     * pasted keys untouched (and a stale panel must not queue a
     * lane edit against a running panel's settings). */
    var otherLease = await leaseHeldByOther();
    if (otherLease) { log(Fix.leaseBusyMessage(otherLease), 'err'); return; }
    readLanesFromDom();
    var newLane = { id: Logic.uniqueLaneId(state.lanes), name: 'Custom', baseUrl: '', model: '', key: '', enabled: true, cooldownUntil: 0 };
    state.lanes.push(newLane);
    /* Unsaved new lane is dirty: a remote refresh must not
     * drop it before Save merges it in. */
    state.dirtyLaneIds[newLane.id] = true;
    warnMidRunSettingsChange('নতুন লেন');
    renderLanes();
  });
  document.querySelectorAll('[data-mode]').forEach(function (btn) {
    btn.addEventListener('click', async function () {
      var modeGate = Fix.settingsGate(state.settingsLoaded);
      if (!modeGate.ok) { log(modeGate.message, 'err'); return; }
      await refreshSiteMode();
      if (!state.currentOrigin) return;
      var targetMode = btn.dataset.mode;
      await persistSettings('site-mode', async function () {
        var otherLease = await leaseHeldByOther();
        if (otherLease) {
          log(Fix.leaseBusyMessage(otherLease) + ' সাইটের অনুমতি বদলানো হলো না।', 'err');
          refreshSiteMode();
          return { ok: false, partial: false, reason: 'lease-busy', droppedExplicitLaneIds: [] };
        }
        try {
          var fd = await storageGet(['siteModes']);
          if (fd && fd.siteModes && typeof fd.siteModes === 'object') state.siteModes = fd.siteModes;
        } catch (e) {}
        if (!state.currentOrigin) return { ok: false, partial: false, droppedExplicitLaneIds: [] };
        state.siteModes[state.currentOrigin] = targetMode;
        state.dirtyFields.siteModes = true;
        var modeSaved = await storageSet({ siteModes: state.siteModes });
        if (modeSaved) {
          delete state.dirtyFields.siteModes;
          if (state.baseSettings) state.baseSettings.siteModes = JSON.parse(JSON.stringify(state.siteModes));
        }
        if (state.runActive) log('কাজ চলছে — সাইটের অনুমতি বদল পরের কাজ থেকে কার্যকর হবে।', 'step');
        refreshSiteMode();
        return { ok: !!modeSaved, partial: false, droppedExplicitLaneIds: [] };
      });
    });
  });

  /* Panel-as-tab route: on Lemur the action already opens a tab
   * (a popup would close when the user taps the page to do a secret
   * step, losing the pause/resume state). This button covers any
   * popup context: open/focus the panel in a full tab instead. */
  var openTabBtn = $('open-tab');
  if (openTabBtn) {
    openTabBtn.addEventListener('click', async function () {
      if (state.running || state.testAllRunning) {
        log('কাজ চলছে — শেষ হলে ট্যাবে খুলুন, নাহলে চলমান প্যানেল বন্ধ হয়ে যাবে।', 'err');
        return;
      }
      try {
        var url = api.runtime.getURL('panel.html');
        var own = api.tabs.getCurrent ? await api.tabs.getCurrent() : null;
        if (own && own.url === url) { log('প্যানেল ইতিমধ্যে ট্যাব হিসেবে খোলা আছে।', 'step'); return; }
        var tabs = await api.tabs.query({ url: url });
        if (tabs && tabs.length) await api.tabs.update(tabs[0].id, { active: true });
        else await api.tabs.create({ url: url });
      } catch (e) {
        log('ট্যাবে খোলা যায়নি। ' + Logic.friendlyErrorBn(e), 'err');
      }
    });
  }

  var settingsJumpBtn = $('settings-jump');
  if (settingsJumpBtn) {
    settingsJumpBtn.addEventListener('click', function () {
      var details = $('settings');
      if (!details) return;
      details.open = true;
      try { details.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
      catch (e) { details.scrollIntoView(); }
    });
  }

  var composerPlusBtn = $('composer-plus');
  var qaMenu = $('quick-actions-menu');
  function setQaMenuOpen(open) {
    if (!qaMenu || !composerPlusBtn) return;
    qaMenu.hidden = !open;
    composerPlusBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    composerPlusBtn.classList.toggle('is-open', !!open);
  }
  if (composerPlusBtn && qaMenu) {
    composerPlusBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      setQaMenuOpen(qaMenu.hidden);
    });
    qaMenu.querySelectorAll('.qa-item').forEach(function (item) {
      item.addEventListener('click', function () {
        var act = item.getAttribute('data-qa');
        setQaMenuOpen(false);
        var g = $('goal');
        if (act && act.indexOf('tool-') === 0) {
          openChatTool(act.slice(5), { announce: true, scroll: true });
        } else if (act === 'summarize' && g) {
          g.value = 'এই পেজের মূল তথ্য সংক্ষেপে বাংলায় বলো';
          autoResizeGoal();
          g.focus();
        } else if (act === 'research' && g) {
          g.value = 'এই বিষয়ে অন্তত ৪টি ভিন্ন সোর্স রিসার্চ করে তুলনাসহ বলো';
          autoResizeGoal();
          g.focus();
        } else if (act === 'save-wf') {
          var wfBtn = $('wf-save-last');
          if (wfBtn) wfBtn.click();
        } else if (act === 'open-tab') {
          var tabBtn = $('open-tab');
          if (tabBtn) tabBtn.click();
        } else if (act === 'settings') {
          var details = $('settings');
          if (!details) return;
          details.open = true;
          try { details.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
          catch (e) { details.scrollIntoView(); }
        }
      });
    });
    document.addEventListener('click', function (ev) {
      if (!qaMenu.hidden && !qaMenu.contains(ev.target) && ev.target !== composerPlusBtn) {
        setQaMenuOpen(false);
      }
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        if (!qaMenu.hidden) {
          setQaMenuOpen(false);
          composerPlusBtn.focus();
        } else if (state.activeChatTool) {
          closeChatTool();
        }
      }
    });
  } else if (composerPlusBtn) {
    composerPlusBtn.addEventListener('click', function () {
      var details = $('settings');
      if (!details) return;
      details.open = true;
      try { details.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
      catch (e) { details.scrollIntoView(); }
    });
  }

  function autoResizeGoal() {
    var g = $('goal');
    if (!g) return;
    g.style.height = 'auto';
    g.style.height = Math.max(50, Math.min(168, g.scrollHeight || 50)) + 'px';
  }
  var goalInputEl = $('goal');
  if (goalInputEl) {
    goalInputEl.addEventListener('input', autoResizeGoal);
  }
  document.querySelectorAll('.quick-prompt').forEach(function (chip) {
    chip.addEventListener('click', function () {
      var promptText = chip.getAttribute('data-prompt') || '';
      var tool = detectChatToolIntent(promptText);
      if (tool) {
        log(promptText, 'me');
        openChatTool(tool, { announce: true, scroll: true });
        return;
      }
      var g = $('goal');
      if (!g || !promptText) return;
      g.value = promptText;
      autoResizeGoal();
      g.focus();
    });
  });

  var longRunEl = $('longRunMode');
  if (longRunEl) {
    longRunEl.addEventListener('change', function () {
      state.longRunMode = !!longRunEl.checked;
      storageSet({ longRunMode: state.longRunMode }).catch(function () {});
    });
  }
  var visionEl = $('visionFallback');
  if (visionEl) {
    visionEl.addEventListener('change', function () {
      state.visionFallback = !!visionEl.checked;
      storageSet({ visionFallback: state.visionFallback }).catch(function () {});
    });
  }
  var showBadgesEl = $('showBadges');
  if (showBadgesEl) {
    showBadgesEl.addEventListener('change', function () {
      state.showBadges = !!showBadgesEl.checked;
      storageSet({ showBadges: state.showBadges }).catch(function () {});
      pinnedTabCandidate().then(function (cand) {
        var tab = cand && cand.tab;
        if (tab && tab.id && Logic.isWebTab(tab) && !Logic.isRestrictedTabUrl(tab.url)) {
          sendToTab(tab.id, { type: 'set-show-badges', enabled: state.showBadges }).catch(function () {});
        }
      }).catch(function () {});
    });
  }
  var fastResearchEl = $('fastResearch');
  if (fastResearchEl) {
    fastResearchEl.addEventListener('change', function () {
      state.fastResearch = !!fastResearchEl.checked;
      storageSet({ fastResearch: state.fastResearch }).catch(function () {});
    });
  }
  var compactA11yEl = $('compactA11y');
  if (compactA11yEl) {
    compactA11yEl.addEventListener('change', function () {
      state.compactA11y = !!compactA11yEl.checked;
      storageSet({ compactA11y: state.compactA11y }).catch(function () {});
    });
  }
  var useStrictSchemaEl = $('useStrictSchema');
  if (useStrictSchemaEl) {
    useStrictSchemaEl.addEventListener('change', function () {
      state.useStrictSchema = !!useStrictSchemaEl.checked;
      storageSet({ useStrictSchema: state.useStrictSchema }).catch(function () {});
    });
  }
  var useValidatorEl = $('useValidator');
  if (useValidatorEl) {
    useValidatorEl.addEventListener('change', function () {
      state.useValidator = !!useValidatorEl.checked;
      storageSet({ useValidator: state.useValidator }).catch(function () {});
    });
  }
  var optInCdpEl = $('optInCdp');
  if (optInCdpEl) {
    optInCdpEl.addEventListener('change', async function () {
      if (optInCdpEl.checked) {
        if (!api.permissions || typeof api.permissions.request !== 'function') {
          optInCdpEl.checked = false;
          state.optInCdp = false;
          log('এই ব্রাউজারে ঐচ্ছিক CDP ডিবাগার মোড সমর্থিত নয়।', 'step');
          return;
        }
        try {
          var granted = await api.permissions.request({ permissions: ['debugger'] });
          if (!granted) {
            optInCdpEl.checked = false;
            state.optInCdp = false;
            storageSet({ optInCdp: false }).catch(function () {});
            log('CDP ডিবাগার অনুমতি দেওয়া হয়নি — সাধারণ মোডেই চলবে।', 'step');
            return;
          }
          state.optInCdp = true;
          storageSet({ optInCdp: true }).catch(function () {});
          log('ঐচ্ছিক CDP মোড চালু হয়েছে (কাজ শেষে স্বয়ংক্রিয়ভাবে বিচ্ছিন্ন হবে)।', 'step');
        } catch (e) {
          optInCdpEl.checked = false;
          state.optInCdp = false;
        }
      } else {
        state.optInCdp = false;
        storageSet({ optInCdp: false }).catch(function () {});
        if (state.pinnedTabId != null && api.runtime && typeof api.runtime.sendMessage === 'function') {
          try { api.runtime.sendMessage({ type: 'cdp-detach', tabId: state.pinnedTabId }).catch(function () {}); } catch (e) {}
        }
      }
    });
  }
  var useWebMcpEl = $('useWebMcp');
  if (useWebMcpEl) {
    useWebMcpEl.addEventListener('change', function () {
      state.useWebMcp = !!useWebMcpEl.checked;
      storageSet({ useWebMcp: state.useWebMcp }).catch(function () {});
    });
  }
  var confirmPolicyEl = $('confirmPolicy');
  if (confirmPolicyEl) {
    confirmPolicyEl.addEventListener('change', function () {
      state.confirmPolicy = Logic.normalizeConfirmPolicy(confirmPolicyEl.value);
      /* An explicit choice (incl. re-selecting 'standard' after
       * the one-time migration) always sticks: write the
       * migration flag with it so no later load re-migrates. */
      storageSet({
        confirmPolicy: state.confirmPolicy,
        confirmPolicyMigration: Logic.CONFIRM_POLICY_MIGRATION_VERSION
      }).catch(function () {});
    });
  }
  var allowedDomainsEl = $('allowedDomains');
  if (allowedDomainsEl) {
    allowedDomainsEl.addEventListener('change', function () {
      state.allowedDomains = allowedDomainsEl.value
        .split(/[\s,]+/).filter(Boolean);
      if (state.allowedDomains.length &&
          !Logic.normalizeAllowedDomains(state.allowedDomains).length) {
        log('অনুমোদিত ডোমেইন ঠিকমতো লেখা হয়নি — নিরাপত্তার জন্য সব আটকানো থাকবে।', 'err');
      }
      storageSet({ allowedDomains: state.allowedDomains })
        .catch(function () {});
    });
  }
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && state.running) acquireWakeLock();
    });
  }

  /* ---------- Automa-inspired workflow library & CSV/JSON extractor ---------- */
  function triggerLocalDownload(filename, content, mimeType) {
    try {
      var blob = new Blob([content], { type: mimeType });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { try { URL.revokeObjectURL(url); } catch (e) {} }, 1500);
      return true;
    } catch (e) {
      log('ফাইল ডাউনলোড করা যায়নি।', 'err');
      return false;
    }
  }

  function persistWorkflows(list) {
    state.workflows = Logic.sanitizeWorkflowList(list);
    renderWorkflowList();
    storageSet({ baWorkflows: state.workflows }).catch(function () {});
  }

  function renderWorkflowList() {
    var box = $('workflow-list');
    if (!box) return;
    box.textContent = '';
    var list = Array.isArray(state.workflows) ? state.workflows : [];
    for (var i = 0; i < list.length; i++) {
      (function (wf) {
        var item = document.createElement('div');
        item.className = 'wf-item';
        var title = document.createElement('div');
        title.className = 'wf-item-title';
        title.textContent = wf.name;
        var meta = document.createElement('div');
        meta.className = 'wf-item-meta';
        meta.textContent = (wf.origin || 'যেকোনো সাইট') + ' · ' + (wf.steps ? wf.steps.length : 0) + ' ধাপ';
        var row = document.createElement('div');
        row.className = 'row';
        var runBtn = document.createElement('button');
        runBtn.type = 'button';
        runBtn.className = 'btn-primary';
        runBtn.textContent = '▶ চালান';
        runBtn.addEventListener('click', function () {
          if (state.running) { log('আগের কাজ চলছে — শেষ হলে চালান।', 'err'); return; }
          $('goal').value = wf.goal;
          if (!$('start').disabled) $('start').click();
        });
        var delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.textContent = 'মুছুন';
        delBtn.addEventListener('click', function () {
          persistWorkflows(state.workflows.filter(function (x) { return x.id !== wf.id; }));
          log('ওয়ার্কফ্লো মুছে ফেলা হয়েছে।', 'step');
        });
        row.appendChild(runBtn);
        row.appendChild(delBtn);
        item.appendChild(title);
        item.appendChild(meta);
        item.appendChild(row);
        box.appendChild(item);
      })(list[i]);
    }
  }

  async function loadWorkflows() {
    try {
      var data = await storageGet(['baWorkflows']);
      state.workflows = Logic.sanitizeWorkflowList(data && data.baWorkflows);
      renderWorkflowList();
    } catch (e) {}
  }

  async function runListExtraction(format) {
    try {
      var cand = await pinnedTabCandidate();
      var tab = cand && cand.tab;
      if (!tab || !Logic.isWebTab(tab) || Logic.isRestrictedTabUrl(tab.url)) {
        log('তালিকা তুলতে একটি সাধারণ ওয়েব পেজ (https://) খোলা রাখুন।', 'err');
        return;
      }
      var selEl = $('extract-selector');
      var selector = selEl ? selEl.value.trim() : '';
      var res = await withTimeout(sendToTab(tab.id, {
        type: 'extract-list',
        selector: selector,
        maxRows: 150
      }), 10000, 'extract-list');
      if (!res || !res.ok || !Array.isArray(res.rows) || !res.rows.length) {
        log('এই পেজে তোলার মতো কোনো তালিকা বা টেবিল পাওয়া যায়নি। চাইলে কাস্টম CSS সিলেক্টর দিন।', 'err');
        return;
      }
      var stamp = new Date().toISOString().slice(0, 10);
      if (format === 'csv') {
        var csv = Logic.rowsToCsv(res.rows);
        if (triggerLocalDownload('browser-agent-' + stamp + '.csv', csv, 'text/csv;charset=utf-8')) {
          log(res.rows.length + 'টি আইটেম CSV হিসেবে ডাউনলোড হয়েছে।', 'done');
        }
      } else {
        var json = JSON.stringify(res.rows, null, 2) + '\n';
        if (triggerLocalDownload('browser-agent-' + stamp + '.json', json, 'application/json;charset=utf-8')) {
          log(res.rows.length + 'টি আইটেম JSON হিসেবে ডাউনলোড হয়েছে।', 'done');
        }
      }
    } catch (e) {
      log('ডেটা তোলা যায়নি। ' + Logic.friendlyErrorBn(e), 'err');
    }
  }

  var wfSaveBtn = $('wf-save-last');
  if (wfSaveBtn) {
    wfSaveBtn.addEventListener('click', function () {
      var goalText = (state.lastCompletedWorkflow && state.lastCompletedWorkflow.goal) || ($('goal') && $('goal').value.trim()) || '';
      if (!goalText) {
        log('সেভ করার মতো কোনো কাজ পাওয়া যায়নি — আগে একটি কাজ লিখুন বা শেষ করুন।', 'err');
        return;
      }
      var wf = Logic.createSavedWorkflow({
        name: goalText.slice(0, 60),
        goal: goalText,
        origin: (state.lastCompletedWorkflow && state.lastCompletedWorkflow.origin) || state.currentOrigin || '',
        steps: (state.lastCompletedWorkflow && state.lastCompletedWorkflow.steps) || []
      });
      if (!wf) {
        log('গোপন/সংবেদনশীল তথ্যযুক্ত কাজ ওয়ার্কফ্লো হিসেবে সেভ করা হয় না।', 'err');
        return;
      }
      var next = [wf].concat(state.workflows.filter(function (x) { return x.goal !== wf.goal || x.origin !== wf.origin; }));
      persistWorkflows(next);
      log('ওয়ার্কফ্লো সেভ হয়েছে: "' + wf.name + '"।', 'done');
    });
  }
  var wfExportBtn = $('wf-export');
  if (wfExportBtn) {
    wfExportBtn.addEventListener('click', function () {
      if (!state.workflows.length) {
        log('এক্সপোর্ট করার মতো কোনো সেভ করা ওয়ার্কফ্লো নেই।', 'err');
        return;
      }
      var out = Logic.exportWorkflowsJson(state.workflows);
      if (triggerLocalDownload('browser-agent-workflows.json', out, 'application/json;charset=utf-8')) {
        log(state.workflows.length + 'টি ওয়ার্কফ্লো JSON ফাইলে এক্সপোর্ট হয়েছে।', 'done');
      }
    });
  }
  var wfImportInput = $('wf-import');
  if (wfImportInput) {
    wfImportInput.addEventListener('change', function () {
      var file = wfImportInput.files && wfImportInput.files[0];
      wfImportInput.value = '';
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        var res = Logic.importWorkflowsJson(String(reader.result || ''));
        if (!res.ok) {
          log(res.error || 'ইম্পোর্ট ব্যর্থ হয়েছে।', 'err');
          return;
        }
        persistWorkflows(res.workflows.concat(state.workflows));
        log(res.workflows.length + 'টি ওয়ার্কফ্লো ইম্পোর্ট হয়েছে' + (res.skipped ? ' (' + res.skipped + 'টি অনিরাপদ/ভুল বাদ দেওয়া হয়েছে)' : '') + '।', 'done');
      };
      reader.readAsText(file);
    });
  }
  var extractCsvBtn = $('extract-csv');
  if (extractCsvBtn) extractCsvBtn.addEventListener('click', function () { runListExtraction('csv'); });
  var extractJsonBtn = $('extract-json');
  if (extractJsonBtn) extractJsonBtn.addEventListener('click', function () { runListExtraction('json'); });

  var shopLedger = [];

  function setListItems(ul, items) {
    if (!ul) return;
    while (ul.firstChild) ul.removeChild(ul.firstChild);
    (items || []).forEach(function (txt) {
      var li = document.createElement('li');
      li.textContent = String(txt || '');
      ul.appendChild(li);
    });
  }

  function renderServicePlaybook(pbId) {
    if (!Playbooks) return;
    var pb = Playbooks.getPlaybookById(pbId) || Playbooks.SERVICE_PLAYBOOKS[0];
    if (!pb) return;
    state.activePlaybookId = pb.id;
    document.querySelectorAll('.pb-pill[data-pb-id]').forEach(function (b) {
      var active = b.getAttribute('data-pb-id') === pb.id;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    var card = $('pb-detail-card');
    if (card) card.hidden = false;
    var titleEl = $('pb-title');
    if (titleEl) titleEl.textContent = pb.titleBn;
    var urlEl = $('pb-url');
    if (urlEl) urlEl.textContent = 'পোর্টাল: ' + pb.url + ' — আউটপুট: ' + pb.outputBn;
    setListItems($('pb-docs'), pb.documentsBn);
    setListItems($('pb-handovers'), pb.handoversBn);
    var activeProfile = null;
    try {
      var shopApi = (typeof globalThis !== 'undefined' && globalThis.BrowserAgentShop) || null;
      if (shopApi && typeof shopApi.getActiveProfile === 'function') {
        activeProfile = shopApi.getActiveProfile();
      }
    } catch (e) {}
    var ready = Playbooks.checkPlaybookReadiness(pb, activeProfile || {});
    var badge = $('pb-ready-badge');
    if (badge) {
      badge.textContent = ready.ready ? 'তথ্য প্রস্তুত' : (ready.missingRequired.length + 'টি তথ্য বাকি');
      badge.classList.toggle('is-ready', ready.ready);
    }
    var missBox = $('pb-missing-box');
    if (missBox) {
      if (ready.missingRequired.length) {
        missBox.hidden = false;
        missBox.textContent = 'আগে লাগবে: ' + ready.missingRequired.map(function (x) { return x.bn; }).join(', ') +
          '। "কাস্টমার প্রোফাইল" খুলে সেভ করুন বা ডকুমেন্ট স্ক্যান করুন।';
      } else {
        missBox.hidden = true;
        missBox.textContent = '';
      }
    }
  }

  function currentLedgerDraft() {
    if (!Playbooks) return null;
    return Playbooks.buildPrePaymentSummary({
      serviceId: state.activePlaybookId || 'ldtax',
      customerLabel: ($('ldg-customer') && $('ldg-customer').value) || 'কাস্টমার',
      refNo: ($('ldg-ref') && $('ldg-ref').value) || '',
      fiscalYear: ($('ldg-year') && $('ldg-year').value) || '',
      govFee: ($('ldg-gov-fee') && $('ldg-gov-fee').value) || '0',
      serviceCharge: ($('ldg-charge') && $('ldg-charge').value) || '0'
    });
  }

  function updateLedgerPreview() {
    var el = $('ldg-preview');
    if (!el || !Playbooks) return;
    var s = currentLedgerDraft();
    if (!s) return;
    el.textContent = s.serviceBn + ' · মোট: ৳' + s.totalAmount +
      ' (সরকারি ফি ৳' + s.govFee + ' + সার্ভিস চার্জ ৳' + s.serviceCharge + ')';
  }

  function persistLedger() {
    storageSet({ baShopLedger: shopLedger }).catch(function () {});
  }

  function renderLedgerList() {
    var listEl = $('ldg-list');
    var totalsEl = $('ldg-totals');
    if (!listEl || !Playbooks) return;
    var t = Playbooks.ledgerTotals(shopLedger, Date.now());
    if (totalsEl) {
      totalsEl.textContent = 'আজ ' + t.todayCount + 'টি · মোট ' + t.count + 'টি · ৳' + t.grandTotal;
    }
    while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
    if (!shopLedger.length) {
      var empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = 'এখনো কোনো কাজের এন্ট্রি নেই।';
      listEl.appendChild(empty);
      return;
    }
    var statusBn = { pending: 'বাকি', paid: 'পরিশোধিত', printed: 'প্রিন্ট সম্পন্ন' };
    shopLedger.slice(0, 30).forEach(function (entry) {
      var row = document.createElement('div');
      row.className = 'ldg-row';
      var meta = document.createElement('div');
      meta.className = 'ldg-meta';
      var strong = document.createElement('strong');
      strong.textContent = entry.customerLabel + ' — ' + entry.serviceBn + ' (৳' + entry.totalAmount + ')';
      var sub = document.createElement('span');
      var parts = [statusBn[entry.status] || entry.status];
      if (entry.refNo) parts.push('নং: ' + entry.refNo);
      if (entry.fiscalYear) parts.push('বছর: ' + entry.fiscalYear);
      if (entry.trxId) parts.push('TrxID: ' + entry.trxId);
      if (entry.dakhilaName) parts.push('PDF: ' + entry.dakhilaName);
      sub.textContent = parts.join(' · ');
      meta.appendChild(strong);
      meta.appendChild(sub);
      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn-ghost btn-compact';
      del.textContent = 'মুছুন';
      del.addEventListener('click', function () {
        shopLedger = shopLedger.filter(function (x) { return x.id !== entry.id; });
        persistLedger();
        renderLedgerList();
      });
      row.appendChild(meta);
      row.appendChild(del);
      listEl.appendChild(row);
    });
  }

  function initServicesUi() {
    if (!Playbooks) return;
    document.querySelectorAll('.pb-pill[data-pb-id]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        renderServicePlaybook(btn.getAttribute('data-pb-id'));
        updateLedgerPreview();
      });
    });
    var openFormBtn = $('pb-open-form-btn');
    if (openFormBtn) {
      openFormBtn.addEventListener('click', function () {
        openChatTool('form', { announce: false, scroll: true });
      });
    }
    var startPbBtn = $('pb-start-btn');
    if (startPbBtn) {
      startPbBtn.addEventListener('click', function () {
        var pb = Playbooks.getPlaybookById(state.activePlaybookId || 'ldtax');
        if (!pb) return;
        var goalInput = $('goal');
        if (goalInput) {
          goalInput.value = pb.goalTemplate();
          autoResizeGoal();
        }
        if (api.tabs && typeof api.tabs.create === 'function') {
          try { api.tabs.create({ url: pb.url, active: true }).catch(function () {}); } catch (e) {}
        }
        log('সেবা চালু হচ্ছে: ' + pb.titleBn + ' (' + pb.url + ')। ক্যাপচা/OTP/পেমেন্ট PIN নিজে সম্পন্ন করুন; এরপর "শুরু করুন" চাপুন।', 'step');
      });
    }
    ['ldg-gov-fee', 'ldg-charge', 'ldg-customer', 'ldg-ref', 'ldg-year'].forEach(function (id) {
      var el = $(id);
      if (el) el.addEventListener('input', updateLedgerPreview);
    });
    var saveLdgBtn = $('ldg-save-btn');
    if (saveLdgBtn) {
      saveLdgBtn.addEventListener('click', function () {
        var draft = currentLedgerDraft();
        if (!draft) return;
        var statusVal = ($('ldg-status') && $('ldg-status').value) || 'pending';
        var trxVal = ($('ldg-trx') && $('ldg-trx').value) || '';
        if (statusVal === 'paid' && !trxVal.trim()) {
          log('পরিশোধিত দেখানোর আগে TrxID লিখলে হিসাব যাচাই থাকবে।', 'step');
        }
        shopLedger = Playbooks.addLedgerEntry(shopLedger, Object.assign({}, draft, {
          trxId: trxVal,
          dakhilaName: ($('ldg-receipt') && $('ldg-receipt').value) || '',
          status: statusVal
        }));
        persistLedger();
        renderLedgerList();
        log('কাজের খাতায় সেভ হয়েছে: ' + draft.customerLabel + ' — ' + draft.serviceBn + ' (৳' + draft.totalAmount + ')।', 'done');
      });
    }
    var printLdgBtn = $('ldg-print-btn');
    if (printLdgBtn) {
      printLdgBtn.addEventListener('click', function () {
        try { window.print(); } catch (e) { log('প্রিন্ট ডায়ালগ খোলা যায়নি।', 'err'); }
      });
    }
    var csvLdgBtn = $('ldg-csv-btn');
    if (csvLdgBtn) {
      csvLdgBtn.addEventListener('click', function () {
        if (!shopLedger.length) { log('এক্সপোর্ট করার মতো কোনো এন্ট্রি নেই।', 'step'); return; }
        var csv = Playbooks.ledgerToCsv(shopLedger);
        var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = 'shop-ledger-' + new Date().toISOString().slice(0, 10) + '.csv';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        log('কাজের খাতা CSV ডাউনলোড হয়েছে।', 'done');
      });
    }
    var activeSkillCat = 'all';
    function renderSkillCatalogMeta() {
      var metaEl = $('pb-catalog-meta');
      if (!metaEl) return;
      var siteCount = SkillsCatalog && typeof SkillsCatalog.getAllSiteSkills === 'function'
        ? SkillsCatalog.getAllSiteSkills(Playbooks.SERVICE_PLAYBOOKS).length
        : Playbooks.SERVICE_PLAYBOOKS.length;
      var patternCount = SkillsCatalog && Array.isArray(SkillsCatalog.UNIVERSAL_PATTERN_SKILLS)
        ? SkillsCatalog.UNIVERSAL_PATTERN_SKILLS.length
        : 0;
      var learnedCount = Array.isArray(state.recipes) ? state.recipes.length : 0;
      metaEl.textContent = (siteCount + patternCount) + 'টি যাচাইকৃত স্কিল · শেখা রেসিপি: ' + learnedCount + 'টি';
    }
    function renderSkillResults() {
      var box = $('pb-skill-results');
      if (!box || !SkillsCatalog || typeof SkillsCatalog.searchSkills !== 'function') return;
      var q = ($('pb-skill-search') && $('pb-skill-search').value) || '';
      var hits = SkillsCatalog.searchSkills(q, activeSkillCat, Playbooks.SERVICE_PLAYBOOKS);
      while (box.firstChild) box.removeChild(box.firstChild);
      if (!hits.length) {
        var empty = document.createElement('p');
        empty.className = 'hint';
        empty.textContent = 'কোনো মিল পাওয়া যায়নি। অন্য নাম লিখে খুঁজুন।';
        box.appendChild(empty);
        return;
      }
      hits.slice(0, 24).forEach(function (s) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pb-skill-item';
        var title = document.createElement('strong');
        title.textContent = s.titleBn || s.shortBn || s.id;
        var sub = document.createElement('span');
        sub.textContent = s.kind === 'site'
          ? (s.url || '').replace(/^https?:\/\//i, '')
          : ('প্যাটার্ন · ' + (s.hintBn || '').slice(0, 62));
        btn.appendChild(title);
        btn.appendChild(sub);
        btn.addEventListener('click', function () {
          if (s.kind === 'site') {
            renderServicePlaybook(s.id);
            updateLedgerPreview();
          } else {
            log('প্যাটার্ন টিপস [' + (s.titleBn || s.id) + ']: ' + (s.hintBn || ''), 'step');
          }
        });
        box.appendChild(btn);
      });
    }
    function renderSkillCategoryPills() {
      var wrap = $('pb-cat-pills');
      if (!wrap || !SkillsCatalog || !Array.isArray(SkillsCatalog.CATEGORIES)) return;
      while (wrap.firstChild) wrap.removeChild(wrap.firstChild);
      SkillsCatalog.CATEGORIES.forEach(function (c) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'pb-cat-pill' + (c.id === activeSkillCat ? ' is-active' : '');
        b.textContent = c.labelBn;
        b.setAttribute('aria-pressed', c.id === activeSkillCat ? 'true' : 'false');
        b.addEventListener('click', function () {
          activeSkillCat = c.id;
          wrap.querySelectorAll('.pb-cat-pill').forEach(function (el) {
            var isOn = el === b;
            el.classList.toggle('is-active', isOn);
            el.setAttribute('aria-pressed', isOn ? 'true' : 'false');
          });
          renderSkillResults();
        });
        wrap.appendChild(b);
      });
    }
    var skillSearch = $('pb-skill-search');
    if (skillSearch) skillSearch.addEventListener('input', renderSkillResults);
    renderSkillCategoryPills();
    renderSkillCatalogMeta();
    renderSkillResults();
    storageGet(['baShopLedger']).then(function (data) {
      shopLedger = Playbooks.sanitizeLedgerList((data && data.baShopLedger) || []);
      renderLedgerList();
      renderSkillCatalogMeta();
    }).catch(function () {});
    renderServicePlaybook('ldtax');
    updateLedgerPreview();
  }

  initNexusUi();
  initBrowserLiveUi();
  initServicesUi();
  loadSettings().then(function () {
    loadWorkflows();
    return refreshSiteMode();
  }).catch(function (err) {
    /* Buttons stay disabled: starting/saving from the empty pre-load
     * state could wipe saved keys. */
    var msg = 'সেটিংস পড়া যায়নি। ' + Logic.friendlyErrorBn(err) +
      ' প্যানেল বন্ধ করে আবার খুলুন। সেভ/শুরু বন্ধ রাখা হয়েছে যাতে সেভ করা চাবি মুছে না যায়।';
    log(msg, 'err');
    var note = $('save-note');
    if (note) note.textContent = msg;
  });
})();
