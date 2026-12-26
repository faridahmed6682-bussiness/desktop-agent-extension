import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Logic from '../src/logic.js';

const panelHtml = fs.readFileSync(new URL('../src/panel.html', import.meta.url), 'utf8');
const panelJs = fs.readFileSync(new URL('../src/panel.js', import.meta.url), 'utf8');

const POLICIES = ['tab_close_only', 'delete_payment', 'delete_only', 'standard'];
const base = {
  origin: 'https://example.com',
  currentUrl: 'https://example.com/page',
  siteModes: {},
  mode: 'ask'
};
const decide = (o) => Logic.confirmationDecision({ ...base, ...o });

test('tab_close_only is the default policy; standard stays selectable', () => {
  assert.equal(Logic.DEFAULT_CONFIRM_POLICY, 'tab_close_only');
  assert.deepEqual(Logic.CONFIRM_POLICIES, POLICIES);
  assert.equal(Logic.normalizeConfirmPolicy(undefined), 'tab_close_only');
  assert.equal(Logic.normalizeConfirmPolicy(null), 'tab_close_only');
  assert.equal(Logic.normalizeConfirmPolicy('bogus'), 'tab_close_only');
  for (const p of POLICIES) assert.equal(Logic.normalizeConfirmPolicy(p), p);
});

test('migration: stored standard/absent becomes tab_close_only once, explicit choices stick', () => {
  const v = Logic.CONFIRM_POLICY_MIGRATION_VERSION;
  assert.ok(v >= 1);
  // Existing install, old default (or nothing stored): migrate.
  for (const stored of [{}, { confirmPolicy: 'standard' },
    { confirmPolicy: 'bogus' }, { confirmPolicy: undefined }]) {
    const m = Logic.migrateConfirmPolicy(stored);
    assert.equal(m.policy, 'tab_close_only', JSON.stringify(stored));
    assert.equal(m.changed, true);
    assert.equal(m.migrationVersion, v);
  }
  assert.equal(Logic.migrateConfirmPolicy({ confirmPolicy: 'standard' }).migrated, true);
  // Explicitly stored non-standard policies are kept; the flag is
  // still written (changed) so a later standard choice sticks.
  for (const p of ['delete_only', 'delete_payment', 'tab_close_only']) {
    const m = Logic.migrateConfirmPolicy({ confirmPolicy: p });
    assert.equal(m.policy, p);
    assert.equal(m.migrated, false);
    assert.equal(m.changed, true);
  }
  // After migration, re-selecting standard sticks — never re-migrated.
  const reselected = Logic.migrateConfirmPolicy(
    { confirmPolicy: 'standard', confirmPolicyMigration: v });
  assert.equal(reselected.policy, 'standard');
  assert.equal(reselected.migrated, false);
  assert.equal(reselected.changed, false);
  for (const p of POLICIES) {
    const m = Logic.migrateConfirmPolicy(
      { confirmPolicy: p, confirmPolicyMigration: v });
    assert.equal(m.policy, p);
    assert.equal(m.changed, false);
  }
  // Corrupt value after migration falls back to the default.
  const corrupt = Logic.migrateConfirmPolicy(
    { confirmPolicy: 'bogus', confirmPolicyMigration: v });
  assert.equal(corrupt.policy, 'tab_close_only');
  assert.equal(corrupt.changed, true);
});

test('new_tab never confirms in any policy, any count', () => {
  const urls = [
    'https://other.example/docs',           // cross-origin
    'http://other.example/docs',            // plain http, public host
    'https://example.com/account/delete',   // delete path
    'https://example.com/checkout/pay',     // payment path
    'https://example.com/settings/security' // sensitive-ish path
  ];
  for (const confirmPolicy of POLICIES) {
    for (const url of urls) {
      const d = decide({ confirmPolicy, action: { a: 'new_tab', url } });
      assert.equal(d.confirm, false, confirmPolicy + ' ' + url);
      assert.equal(d.blocked, undefined, confirmPolicy + ' ' + url);
    }
    // Many tabs in a row: still no prompt, no counter.
    for (let i = 0; i < 25; i++) {
      const d = decide({
        confirmPolicy,
        action: { a: 'new_tab', url: 'https://site' + i + '.example/' }
      });
      assert.equal(d.confirm, false, confirmPolicy + ' tab ' + i);
    }
    const tier = Logic.actionRiskTier({
      ...base, confirmPolicy,
      action: { a: 'new_tab', url: 'https://other.example/' }
    });
    assert.equal(tier.tier, 'green');
    assert.equal(tier.confirm, false);
  }
});

test('new_tab hard blocks stay blocks, never prompts', () => {
  for (const confirmPolicy of POLICIES) {
    const cases = [
      [{ action: { a: 'new_tab', url: 'https://evil.example/' },
        allowedDomains: ['example.com'] }, 'domain-not-allowed'],
      [{ action: { a: 'new_tab', url: 'https://blocked.example/' },
        siteModes: { 'https://blocked.example': 'block' } }, 'block-origin'],
      [{ action: { a: 'new_tab', url: 'http://127.0.0.1:8080/admin' } }, 'private-host'],
      [{ action: { a: 'new_tab', url: 'https://192.168.1.1/' } }, 'private-host'],
      [{ action: { a: 'new_tab', url: 'http://localhost:3000/' } }, 'private-host'],
      [{ action: { a: 'new_tab', url: 'https://user:pass@example.com/' } }, 'credential-url'],
      [{ action: { a: 'new_tab', url: 'javascript:alert(1)' } }, 'bad-scheme']
    ];
    for (const [opts, blocked] of cases) {
      const d = decide({ confirmPolicy, ...opts });
      assert.equal(d.confirm, false, confirmPolicy + ' ' + blocked);
      assert.equal(d.blocked, blocked, confirmPolicy + ' ' + JSON.stringify(opts));
    }
  }
});

test('close_tab always confirms in every policy, agent-created tabs included', () => {
  for (const confirmPolicy of POLICIES) {
    for (const createdTabIds of [new Set([9]), [9], new Set(), undefined]) {
      const d = decide({
        confirmPolicy, createdTabIds,
        action: { a: 'close_tab', tabId: 9 }
      });
      assert.equal(d.confirm, true, confirmPolicy);
      assert.equal(d.reason, 'close-tab');
      assert.equal(d.blocked, undefined);
    }
    // Per-site Allow does not waive it either.
    assert.equal(decide({
      confirmPolicy, mode: 'allow',
      action: { a: 'close_tab', tabId: 9 }
    }).confirm, true, confirmPolicy + ' allow-mode');
    // Red tier: never session-approvable, so no "remember" path.
    const tier = Logic.actionRiskTier({
      ...base, confirmPolicy, action: { a: 'close_tab', tabId: 9 }
    });
    assert.equal(tier.tier, 'red');
    assert.equal(tier.allowSessionApprove, false);
    assert.equal(Logic.sessionApproveKey({
      tier: tier.tier, allowSessionApprove: tier.allowSessionApprove,
      origin: base.origin, actionType: 'close_tab', reason: tier.reason
    }), '');
  }
});

test('tab_close_only: routine and risky work never prompts', () => {
  const p = 'tab_close_only';
  const noConfirm = [
    { action: { a: 'click', ref: 1 }, target: { tag: 'button', label: 'Delete account' } },
    { action: { a: 'click', ref: 1 }, target: { tag: 'button', label: 'Pay $50' } },
    { action: { a: 'click', ref: 1 }, target: { tag: 'button', label: 'Log in' } },
    { action: { a: 'click', ref: 1 }, target: { tag: 'button', label: 'Save draft' } },
    { action: { a: 'click', ref: 1 },
      target: { tag: 'a', label: 'Go', href: 'https://other.example/docs', targetAttr: '_blank' } },
    { action: { a: 'type', ref: 1, text: 'hello', submit: true },
      target: { tag: 'input', type: 'text', label: 'Message' } },
    { action: { a: 'type', ref: 1, text: 'x', submit: true },
      target: { tag: 'input', type: 'text', label: 'Amount',
        formContext: { action: 'https://example.com/pay', method: 'post' } } },
    { action: { a: 'type', ref: 1, text: 'search text' },
      target: { tag: 'input', type: 'search', label: 'Search' } },
    { action: { a: 'navigate', url: 'https://other.example/docs' } },
    { action: { a: 'navigate', url: 'http://other.example/docs' } },
    { action: { a: 'navigate', url: 'https://example.com/account/delete' } },
    { action: { a: 'fetch_page', url: 'https://other.example/docs' } },
    { action: { a: 'switch_tab', tabId: 3 }, targetUrl: 'https://other.example/' },
    { action: { a: 'back' }, backTargetUrl: 'https://other.example/' },
    { action: { a: 'scroll', dir: 'down' } }
  ];
  for (const opts of noConfirm) {
    const d = decide({ confirmPolicy: p, ...opts });
    assert.equal(d.confirm, false, JSON.stringify(opts.action));
    assert.equal(d.blocked, undefined, JSON.stringify(opts.action));
  }
});

test('tab_close_only: hard safety blocks still block (not prompt)', () => {
  const p = 'tab_close_only';
  const blockedCases = [
    // Per-site Block origin: navigate / click destination / mode.
    [{ action: { a: 'navigate', url: 'https://blocked.example/' },
      siteModes: { 'https://blocked.example': 'block' } }, 'block-origin'],
    [{ action: { a: 'click', ref: 1 },
      target: { tag: 'a', label: 'Go', href: 'https://blocked.example/' },
      siteModes: { 'https://blocked.example': 'block' } }, 'block-origin'],
    [{ action: { a: 'click', ref: 1 }, mode: 'block',
      target: { tag: 'button', label: 'Next' } }, 'block-origin'],
    [{ action: { a: 'type', ref: 1, text: 'x' }, mode: 'block',
      target: { tag: 'input', type: 'text', label: 'Name' } }, 'block-origin'],
    // allowed_domains: navigate / fetch / click destination /
    // acting on a disallowed current page / switch / back.
    [{ action: { a: 'navigate', url: 'https://evil.example/' },
      allowedDomains: ['example.com'] }, 'domain-not-allowed'],
    [{ action: { a: 'fetch_page', url: 'https://evil.example/' },
      allowedDomains: ['example.com'] }, 'domain-not-allowed'],
    [{ action: { a: 'click', ref: 1 },
      target: { tag: 'a', label: 'Go', href: 'https://evil.example/' },
      allowedDomains: ['example.com'] }, 'domain-not-allowed'],
    [{ action: { a: 'click', ref: 1 },
      currentUrl: 'https://evil.example/page',
      target: { tag: 'button', label: 'Next' },
      allowedDomains: ['example.com'] }, 'domain-not-allowed'],
    [{ action: { a: 'switch_tab', tabId: 2 },
      allowedDomains: ['example.com'] }, 'domain-not-allowed'],
    [{ action: { a: 'back' }, allowedDomains: ['example.com'] },
      'domain-not-allowed'],
    // Private-host fetch stays blocked.
    [{ action: { a: 'fetch_page', url: 'http://127.0.0.1:8080/secret' } },
      'private-host'],
    [{ action: { a: 'fetch_page', url: 'https://user:pass@example.com/' } },
      'private-host'],
    // Bad-scheme click destination stays blocked.
    [{ action: { a: 'click', ref: 1 },
      target: { tag: 'a', label: 'Go', href: 'javascript:alert(1)' } },
      'bad-scheme']
  ];
  for (const [opts, blocked] of blockedCases) {
    const d = decide({ confirmPolicy: p, ...opts });
    assert.equal(d.confirm, false, JSON.stringify(opts.action));
    assert.equal(d.blocked, blocked, JSON.stringify(opts.action));
  }
});

test('delete_only/delete_payment/standard keep their prompts (except new_tab/close_tab rules)', () => {
  const delClick = { action: { a: 'click', ref: 1 },
    target: { tag: 'button', label: 'Delete Key' } };
  const payClick = { action: { a: 'click', ref: 1 },
    target: { tag: 'button', label: 'Pay $10' } };
  assert.equal(decide({ confirmPolicy: 'delete_only', ...delClick }).confirm, true);
  assert.equal(decide({ confirmPolicy: 'delete_only', ...payClick }).confirm, false);
  assert.equal(decide({ confirmPolicy: 'delete_payment', ...delClick }).confirm, true);
  assert.equal(decide({ confirmPolicy: 'delete_payment', ...payClick }).confirm, true);
  assert.equal(decide({ confirmPolicy: 'standard', ...delClick }).confirm, true);
  assert.equal(decide({ confirmPolicy: 'standard',
    action: { a: 'navigate', url: 'https://other.example/docs' } }).confirm, true);
  assert.equal(decide({ confirmPolicy: 'delete_only',
    action: { a: 'navigate', url: 'https://example.com/account/delete' } }).confirm, true);
});

test('system prompt: agent freely opens tabs, parallel research tabs encouraged', () => {
  const msgs = Logic.buildMessages({
    goal: 'দুইটা সাইট তুলনা করো', snapshotText: '[1] link "Next"'
  });
  const system = msgs[0].content;
  assert.match(system, /যত খুশি new_tab খুলতে পারো/);
  assert.match(system, /অনুমতি লাগবে না/);
  assert.match(system, /আলাদা আলাদা ট্যাব/);
  assert.match(system, /close_tab.*অনুমতি লাগবে/);
  assert.doesNotMatch(system, /কেবল ব্যবহারকারী ব্রাউজার\/ট্যাব খোলার কথা বললে/);
});

test('panel wiring: default, migration load, explicit choice, close-tab card identity', () => {
  assert.match(panelJs, /confirmPolicy: 'tab_close_only',/);
  assert.match(panelJs, /storageGet\(\s*\['confirmPolicy', 'confirmPolicyMigration'\]\)/);
  assert.match(panelJs, /Logic\.migrateConfirmPolicy\(cpData \|\| \{\}\)/);
  assert.match(panelJs, /confirmPolicyMigration: cpMigration\.migrationVersion/);
  assert.match(panelJs, /confirmPolicyMigration: Logic\.CONFIRM_POLICY_MIGRATION_VERSION/);
  // Guessed-tab prompt only under opt-in standard.
  assert.match(panelJs,
    /cand\.source === 'fallback' && !localCreatesTab && state\.confirmPolicy === 'standard'/);
  // Close-tab card shows which tab: title + redacted URL, read
  // before the card is shown.
  assert.match(panelJs, /var closeTabLabel = '';/);
  assert.match(panelJs, /api\.tabs\.get\(action\.tabId\)/);
  assert.match(panelJs, /Logic\.redactUrl\(closeInfo\.url \|\| ''\)/);
  assert.match(panelJs, /Logic\.redactCustomerText\(/);
  assert.ok(panelJs.indexOf('var closeTabLabel') <
    panelJs.indexOf('var approved = await confirmCard({'),
    'close-tab identity is resolved before the confirm card');
  assert.match(panelJs, /action\.a === 'close_tab'\s*\?\s*closeTabLabel/);
});

test('settings UI: tab_close_only default label, all policies still offered', () => {
  assert.match(panelHtml,
    /<option value="tab_close_only" selected>শুধু ট্যাব বন্ধে অনুমতি, বাকি সব অটো/);
  assert.match(panelHtml, /<option value="delete_payment">/);
  assert.match(panelHtml, /<option value="delete_only">/);
  assert.match(panelHtml, /<option value="standard">সব ঝুঁকিপূর্ণ কাজে অনুমতি/);
  assert.doesNotMatch(panelHtml, /value="standard" selected/);
});

test('storage-read failure fails safe to standard for the session, shown in Settings', () => {
  // The catch around the confirmPolicy storageGet must NOT keep
  // the permissive tab_close_only default: a stored 'standard'
  // choice would silently become auto-everything.
  const at = panelJs.indexOf("['confirmPolicy', 'confirmPolicyMigration']");
  assert.ok(at > 0);
  const block = panelJs.slice(at, at + 1600);
  assert.match(block, /catch \(e\) \{[\s\S]*?state\.confirmPolicy = 'standard';/);
  assert.match(block, /cpElFallback\.value = state\.confirmPolicy;/);
  assert.doesNotMatch(block, /keep the tab_close_only default/);
});

test('close-tab TOCTOU: identity is origin+path; changed/unknown tab never matches', () => {
  const id = Logic.tabCloseIdentity({ url: 'https://example.com/a/b?x=1#frag' });
  assert.equal(id, 'https://example.com/a/b');
  // Query/fragment-only change: same page the card showed.
  assert.equal(Logic.closeTabIdentityMatches(id,
    { url: 'https://example.com/a/b?x=2#other' }), true);
  // Material changes: path, origin, scheme.
  assert.equal(Logic.closeTabIdentityMatches(id,
    { url: 'https://example.com/a/c' }), false);
  assert.equal(Logic.closeTabIdentityMatches(id,
    { url: 'https://other.example/a/b' }), false);
  assert.equal(Logic.closeTabIdentityMatches(id,
    { url: 'http://example.com/a/b' }), false);
  // Unknown/unreadable identity never matches (fail closed).
  assert.equal(Logic.tabCloseIdentity(null), '');
  assert.equal(Logic.tabCloseIdentity({}), '');
  assert.equal(Logic.tabCloseIdentity({ url: 'not a url' }), '');
  assert.equal(Logic.closeTabIdentityMatches('', { url: 'https://example.com/' }), false);
  assert.equal(Logic.closeTabIdentityMatches(id, null), false);
  assert.equal(Logic.closeTabIdentityMatches(id, {}), false);
  // Non-http tabs still distinguish pages internally.
  assert.notEqual(
    Logic.tabCloseIdentity({ url: 'chrome://extensions/' }),
    Logic.tabCloseIdentity({ url: 'chrome://settings/' }));
});

test('panel wiring: approved identity captured pre-card, re-checked before tabs.remove', () => {
  assert.match(panelJs, /var approvedCloseIdentity = '';/);
  assert.match(panelJs,
    /approvedCloseIdentity =\s*\n?\s*Logic\.tabCloseIdentity\(closeInfo\);/);
  const capture = panelJs.indexOf('Logic.tabCloseIdentity(closeInfo)');
  const card = panelJs.indexOf('var approved = await confirmCard({');
  assert.ok(capture > 0 && capture < card, 'identity captured before card');
  const check = panelJs.indexOf('Logic.closeTabIdentityMatches(');
  const remove = panelJs.indexOf("api.tabs.remove(action.tabId)");
  assert.ok(check > card && check < remove,
    'identity re-checked at execution, before remove');
  // Mismatch path: Bengali notice + re-propose for a fresh card,
  // and it must not poison the signature as user-cancelled.
  const block = panelJs.slice(check, remove);
  assert.match(block, /ট্যাবটা অনুমতির পর বদলে গেছে/);
  assert.match(block, /আবার close_tab প্রস্তাব করো/);
  assert.doesNotMatch(block, /cancelled\.add/);
});
