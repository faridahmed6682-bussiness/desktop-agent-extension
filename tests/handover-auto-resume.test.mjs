import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const Logic = createRequire(import.meta.url)('../src/logic.js');
const content = readFileSync(new URL('../src/content.js', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../src/panel.js', import.meta.url), 'utf8');

const pw = { tag: 'input', type: 'password', label: 'Password' };
const otp = { tag: 'input', type: 'text', autocomplete: 'one-time-code', label: 'OTP' };
const card = { tag: 'input', type: 'text', autocomplete: 'cc-number', label: 'Card number' };

test('handover thresholds are the ordered bands', () => {
  assert.equal(Logic.HANDOVER_AUTO_CONFIDENCE, 0.85);
  assert.equal(Logic.HANDOVER_PAYMENT_CONFIDENCE, 0.95);
  assert.ok(Logic.HANDOVER_STABILITY_MS >= 600 && Logic.HANDOVER_STABILITY_MS <= 1200);
  assert.ok(Logic.HANDOVER_POLL_MS >= 500 && Logic.HANDOVER_POLL_MS <= 1500);
});

test('baseline carries signals only, never secret values', () => {
  const base = Logic.handoverBaseline({
    url: 'https://x.example/login?next=/home',
    elements: [{ ...pw, value: 'hunter2-secret' }, { ...otp, value: '483920' }]
  }, { goal: 'login' });
  const json = JSON.stringify(base);
  assert.ok(!json.includes('hunter2-secret'));
  assert.ok(!json.includes('483920'));
  assert.equal(base.probe.passwordPresent, true);
  assert.equal(base.probe.otpPresent, true);
});

test('CAPTCHA: token filled auto-continues, challenge alone stays', () => {
  const base = Logic.handoverBaseline({
    url: 'https://x.example/form',
    elements: [{ tag: 'button', type: 'submit', label: 'Submit', disabled: true }],
    captchaElements: [{ className: 'g-recaptcha', visible: true }]
  }, { goal: 'form' });
  assert.deepEqual(base.kinds, ['captcha']);
  const still = Logic.evaluateHandover(base, {
    url: 'https://x.example/form',
    elements: [{ tag: 'button', type: 'submit', label: 'Submit', disabled: true }],
    captchaElements: [{ className: 'g-recaptcha', visible: true }]
  });
  assert.equal(still.decision, 'stay');
  assert.match(still.reasonBn, /CAPTCHA/);
  const filled = Logic.evaluateHandover(base, {
    url: 'https://x.example/form',
    elements: [{ tag: 'button', type: 'submit', label: 'Submit', disabled: false }],
    captchaElements: [{ className: 'g-recaptcha', visible: true }],
    handover: { captchaTokenFilled: true }
  });
  assert.ok(filled.confidence >= 0.85);
  assert.equal(filled.decision, 'auto');
  assert.ok(filled.signals.includes('captcha-token-filled'));
  const gone = Logic.evaluateHandover(base, {
    url: 'https://x.example/form',
    elements: [{ tag: 'button', type: 'submit', label: 'Submit', disabled: false }],
    captchaElements: []
  });
  assert.equal(gone.decision, 'auto');
});

test('login: password gone + profile/logout or left-login auto; gone alone is Done-mid', () => {
  const base = Logic.handoverBaseline(
    { url: 'https://x.example/login', elements: [pw] }, { goal: 'login' });
  const auto = Logic.evaluateHandover(base, {
    url: 'https://x.example/home',
    elements: [{ tag: 'a', label: 'Log out' }]
  });
  assert.equal(auto.decision, 'auto');
  const mid = Logic.evaluateHandover(base, {
    url: 'https://x.example/login', elements: []
  });
  assert.equal(mid.decision, 'done');
  assert.equal(mid.continueAllowed, false);
  assert.equal(Logic.evaluateHandover(base, {
    url: 'https://x.example/login', elements: []
  }, { userDone: true }).continueAllowed, true);
  const stay = Logic.evaluateHandover(base, {
    url: 'https://x.example/login', elements: [pw]
  }, { userDone: true });
  assert.equal(stay.decision, 'stay');
  assert.equal(stay.continueAllowed, false);
});

test('login -> OTP is a new blocking step, never auto past it', () => {
  const base = Logic.handoverBaseline(
    { url: 'https://x.example/login', elements: [pw] }, { goal: 'login' });
  const ev = Logic.evaluateHandover(base, {
    url: 'https://x.example/verify', elements: [otp]
  }, { userDone: true });
  assert.equal(ev.blocking, 'otp');
  assert.equal(ev.continueAllowed, false);
  assert.match(ev.reasonBn, /নতুন/);
});

test('OTP: field gone + next step auto; value never consulted', () => {
  const base = Logic.handoverBaseline(
    { url: 'https://x.example/verify', elements: [otp] }, { goal: 'verify' });
  assert.deepEqual(base.kinds, ['otp']);
  const ev = Logic.evaluateHandover(base, {
    url: 'https://x.example/home',
    elements: [{ tag: 'a', label: 'My account' }]
  });
  assert.equal(ev.decision, 'auto');
  const still = Logic.evaluateHandover(base, {
    url: 'https://x.example/verify',
    elements: [{ ...otp, value: '483920', hasValue: true }]
  }, { userDone: true });
  assert.equal(still.continueAllowed, false);
});

test('payment: success + txn required for >=0.95 auto; uncertain warns, Done verifies', () => {
  const base = Logic.handoverBaseline(
    { url: 'https://x.example/checkout', elements: [card] }, { goal: 'pay' });
  assert.deepEqual(base.kinds, ['payment']);
  const ok = Logic.evaluateHandover(base, {
    url: 'https://x.example/done', elements: [],
    excerpt: 'Payment successful. Transaction ID: ABC12345'
  });
  assert.ok(ok.confidence >= 0.95);
  assert.equal(ok.decision, 'auto');
  const successOnly = Logic.evaluateHandover(base, {
    url: 'https://x.example/done', elements: [],
    excerpt: 'Payment successful'
  });
  assert.ok(successOnly.confidence < 0.95);
  assert.notEqual(successOnly.decision, 'auto');
  assert.equal(successOnly.paymentUncertain, true);
  assert.match(successOnly.reasonBn, /আবার পেমেন্ট করবেন না/);
  assert.equal(successOnly.continueAllowed, false);
  /* Done + success-only continues only to verify status. */
  assert.equal(Logic.evaluateHandover(base, {
    url: 'https://x.example/done', elements: [],
    excerpt: 'Payment successful'
  }, { userDone: true }).continueAllowed, true);
  const nothing = Logic.evaluateHandover(base, {
    url: 'https://x.example/checkout', elements: [card]
  }, { userDone: true });
  assert.equal(nothing.continueAllowed, false);
  const failed = Logic.evaluateHandover(base, {
    url: 'https://x.example/done', elements: [],
    excerpt: 'Payment failed. Transaction ID: ABC12345'
  }, { userDone: true });
  assert.equal(failed.continueAllowed, false);
});

test('payment: pre-existing success banner proves nothing', () => {
  const base = Logic.handoverBaseline({
    url: 'https://x.example/checkout', elements: [card],
    excerpt: 'Payment successful. Transaction ID: OLD12345'
  }, { goal: 'pay' });
  const ev = Logic.evaluateHandover(base, {
    url: 'https://x.example/checkout', elements: [card],
    excerpt: 'Payment successful. Transaction ID: OLD12345'
  });
  assert.notEqual(ev.decision, 'auto');
});

test('upload: 100%/preview auto, partial stays with Bengali reason', () => {
  const base = Logic.handoverBaseline({
    url: 'https://x.example/upload',
    elements: [{ tag: 'input', type: 'file', label: 'Photo', required: true }],
    handover: { uploadProgress: 10 }
  }, { goal: 'photo upload', kinds: ['upload'] });
  const partial = Logic.evaluateHandover(base, {
    url: 'https://x.example/upload',
    elements: [{ tag: 'input', type: 'file', label: 'Photo' }],
    handover: { uploadProgress: 55 }
  }, { userDone: true });
  assert.equal(partial.decision, 'stay');
  assert.equal(partial.continueAllowed, false);
  const done = Logic.evaluateHandover(base, {
    url: 'https://x.example/upload',
    elements: [{ tag: 'input', type: 'file', label: 'Photo' }],
    handover: { uploadProgress: 100, uploadPreview: true }
  });
  assert.equal(done.decision, 'auto');
});

test('manual form: required valid + Next enabled auto', () => {
  const fields = [
    { tag: 'input', type: 'text', label: 'Name', required: true, hasValue: false },
    { tag: 'button', type: 'button', label: 'Next', disabled: true }
  ];
  const base = Logic.handoverBaseline(
    { url: 'https://x.example/apply', elements: fields },
    { goal: 'form', kinds: ['manual-form'] });
  const ev = Logic.evaluateHandover(base, {
    url: 'https://x.example/apply',
    elements: [
      { tag: 'input', type: 'text', label: 'Name', required: true, hasValue: true },
      { tag: 'button', type: 'button', label: 'Next', disabled: false }
    ]
  });
  assert.equal(ev.decision, 'auto');
  const invalid = Logic.evaluateHandover(base, {
    url: 'https://x.example/apply', elements: fields
  }, { userDone: true });
  assert.equal(invalid.continueAllowed, false);
});

test('multi-kind handover needs every kind done (captcha + login)', () => {
  const base = Logic.handoverBaseline({
    url: 'https://x.example/login', elements: [pw],
    captchaElements: [{ className: 'g-recaptcha', visible: true }]
  }, { goal: 'login' });
  assert.ok(base.kinds.includes('captcha') && base.kinds.includes('login'));
  const captchaOnly = Logic.evaluateHandover(base, {
    url: 'https://x.example/login', elements: [pw],
    captchaElements: [{ className: 'g-recaptcha', visible: true }],
    handover: { captchaTokenFilled: true }
  });
  assert.notEqual(captchaOnly.decision, 'auto');
});

test('timeout never auto-advances; Done still verifies', () => {
  const base = Logic.handoverBaseline(
    { url: 'https://x.example/login', elements: [pw] }, { goal: 'login' });
  const snap = { url: 'https://x.example/home', elements: [{ tag: 'a', label: 'Log out' }] };
  const timed = Logic.evaluateHandover(base, snap,
    { elapsedMs: Logic.HANDOVER_TIMEOUT_MS + 1 });
  assert.equal(timed.timedOut, true);
  assert.notEqual(timed.decision, 'auto');
  assert.equal(timed.continueAllowed, false);
  assert.equal(Logic.evaluateHandover(base, snap,
    { elapsedMs: Logic.HANDOVER_TIMEOUT_MS + 1, userDone: true }).continueAllowed, true);
});

test('stability window and loop cap', () => {
  const ev = { decision: 'auto', decisionKey: 'login|auto|x|' };
  let st = Logic.handoverStability(null, ev, 1000);
  assert.equal(st.stable, false);
  st = Logic.handoverStability(st, ev, 1000 + Logic.HANDOVER_STABILITY_MS);
  assert.equal(st.stable, true);
  const flicker = Logic.handoverStability(st,
    { decision: 'auto', decisionKey: 'login|auto|y|' }, 5000);
  assert.equal(flicker.stable, false);
  assert.equal(Logic.handoverAutoResumeAllowed(0), true);
  assert.equal(Logic.handoverAutoResumeAllowed(Logic.HANDOVER_MAX_AUTO_RESUMES), false);
});

test('truncated scan never auto-continues', () => {
  const base = Logic.handoverBaseline(
    { url: 'https://x.example/login', elements: [pw] }, { goal: 'login' });
  const ev = Logic.evaluateHandover(base, {
    url: 'https://x.example/home', elements: [{ tag: 'a', label: 'Log out' }],
    safetyTruncated: true
  });
  assert.ok(ev.confidence < 0.85);
  assert.notEqual(ev.decision, 'auto');
});

test('customer page excerpt is never scanned for payment success', () => {
  const base = Logic.handoverBaseline(
    { url: 'https://x.example/checkout', elements: [card] }, { goal: 'pay' });
  const ev = Logic.evaluateHandover(base, {
    url: 'https://x.example/done', elements: [], customerDataPage: true,
    excerpt: 'Payment successful. Transaction ID: ABC12345'
  });
  assert.notEqual(ev.decision, 'auto');
  /* Boolean probe from the content script still counts. */
  const ev2 = Logic.evaluateHandover(base, {
    url: 'https://x.example/done', elements: [], customerDataPage: true,
    excerpt: '', handover: { successText: true, txnPresent: true }
  });
  assert.equal(ev2.decision, 'auto');
});

test('handoverTrigger: safety always, upload only with goal/progress', () => {
  assert.equal(Logic.handoverTrigger(
    { url: 'https://x.example/login', elements: [pw] }, 'x').handover, true);
  assert.equal(Logic.handoverTrigger({
    url: 'https://x.example/profile',
    elements: [{ tag: 'input', type: 'file', label: 'Avatar', required: true }]
  }, 'profile দেখো').handover, false);
  assert.equal(Logic.handoverTrigger({
    url: 'https://x.example/profile',
    elements: [{ tag: 'input', type: 'file', label: 'Avatar', required: true }]
  }, 'photo upload করো').handover, true);
});

test('spoken Done phrase classifies as resume', () => {
  assert.equal(Logic.classifyInterrupt('আমি শেষ করেছি', { status: 'paused' }).intent, 'resume');
});

test('content watcher: MutationObserver + URL + polling, boolean-only probe', () => {
  assert.match(content, /function collectHandoverProbe\(\)/);
  assert.match(content, /captchaTokenFilled/);
  assert.match(content, /g-recaptcha-response/);
  assert.match(content, /new MutationObserver/);
  assert.match(content, /addEventListener\('popstate'/);
  assert.match(content, /addEventListener\('hashchange'/);
  assert.match(content, /setInterval\(evaluate, Logic\.HANDOVER_POLL_MS\)/);
  assert.match(content, /handover-watch-start/);
  assert.match(content, /handover: collectHandoverProbe\(\)/);
  /* Secret values are never read for hasValue. */
  assert.match(content, /if \(info\.secret \|\| info\.sensitiveValue\) return false;/);
  /* Mini Done button label. */
  assert.match(content, /আমি শেষ করেছি/);
});

test('panel: baseline, verify-before-continue, polling fallback, payment guard', () => {
  assert.match(panel, /Logic\.handoverBaseline\(ctx\.snapshot/);
  assert.match(panel, /async function verifyHandover\(userDone, source\)/);
  assert.match(panel, /verifyHandover\(true, 'done-button'\)/);
  assert.match(panel, /verifyHandover\(false, 'auto'\)/);
  assert.match(panel, /verifyHandover\(false, 'poll'\)/);
  assert.match(panel, /Logic\.HANDOVER_POLL_MS/);
  assert.match(panel, /handoverAutoResumeAllowed/);
  assert.match(panel, /আমি শেষ করেছি/);
  assert.match(panel, /পেমেন্ট এজেন্ট নিজে সাবমিট করবে না/);
  assert.match(panel, /আবার পেমেন্ট\/সাবমিট করো না/);
  /* tab_close_only default preserved. */
  assert.match(panel, /confirmPolicy: 'tab_close_only'/);
});
