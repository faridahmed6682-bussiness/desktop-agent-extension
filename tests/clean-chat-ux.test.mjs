import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Logic = require('../src/logic.js');

test('Clean chat home: panel.html sets chat-clean-home and keeps required DOM structure', () => {
  const html = fs.readFileSync('src/panel.html', 'utf8');
  assert.match(html, /<body[^>]*\bchat-clean-home\b/);
  assert.match(html, /class="welcome-state"/);
  let depth = 0;
  for (const m of html.matchAll(/<(\/?)section\b/g)) {
    depth += m[1] ? -1 : 1;
    assert.ok(depth >= 0, 'Unexpected closing </section> in panel.html');
  }
  assert.equal(depth, 0, 'Unclosed <section> in panel.html');
});

test('Clean chat home: panel.css hides clutter on landing and preserves welcome-state rule', () => {
  const css = fs.readFileSync('src/panel.css', 'utf8');
  assert.match(css, /body\.chat-clean-home:not\(\.agent-active\) #browser-live\s*\{\s*display:\s*none\s*\}/);
  assert.match(css, /body\.chat-clean-home #task-history-section/);
  assert.match(css, /body\.chat-clean-home \.tool-dock/);
  assert.match(css, /body\.chat-clean-home \.quick-prompts/);
  assert.match(css, /#log:not\(:empty\) ~ \.welcome-state\s*\{\s*display:\s*none;\s*\}/);
  assert.match(css, /\.ask-inline-card/);
  assert.match(css, /\.tab-cleanup-bar/);
});

test('Direct browser mode & UX wiring in panel.js', () => {
  const panel = fs.readFileSync('src/panel.js', 'utf8');
  assert.match(panel, /directBrowserMode:\s*true/);
  assert.match(panel, /state\.directBrowserMode\s*\?\s*''\s*:\s*detectChatToolIntent\(goal\)/);
  assert.match(panel, /function showInlineAskCard\(/);
  assert.match(panel, /আমি নিজে পূরণ করব/);
  assert.match(panel, /উত্তর দিয়ে এগিয়ে নাও/);
  assert.match(panel, /function startTakeoverAutoWatch\(/);
  assert.match(panel, /startTakeoverAutoWatch\(state\.pinnedTabId\)/);
  assert.match(panel, /function offerTempTabCleanup\(/);
  assert.match(panel, /doneRejectedCount < 3/);
  assert.match(panel, /Logic\.isSubmitElement\s*&&\s*Logic\.isSubmitElement\(target\)/);
  assert.match(panel, /clearInterval\(state\.takeoverTimer\)/);
  assert.match(panel, /pendingIntent === 'pause'/);
  assert.match(panel, /state\.cardResolve = stopDismiss/);
  assert.match(panel, /handleInterrupt\('আবার শুরু', 'takeover-auto'\);\s*refreshPauseBtn\(\);/);
});

test('Logic.validateAction accepts optional evidence and missingFields cleanly', () => {
  const doneOk = Logic.validateAction({
    a: 'done',
    note: 'আবেদন জমা হয়েছে',
    evidence: 'Application submitted successfully',
  });
  assert.equal(doneOk.ok, true);
  assert.equal(doneOk.action.evidence, 'Application submitted successfully');

  const askOk = Logic.validateAction({
    a: 'ask',
    note: 'দুটি তথ্য লাগবে',
    missingFields: ['মোবাইল নম্বর', 'জন্ম তারিখ', '  '],
  });
  assert.equal(askOk.ok, true);
  assert.deepEqual(askOk.action.missingFields, ['মোবাইল নম্বর', 'জন্ম তারিখ']);

  assert.ok(Logic.ACTION_JSON_SCHEMA.properties.evidence);
  assert.ok(Logic.ACTION_JSON_SCHEMA.properties.missingFields);
});

test('Logic.validateDoneClaim enforces strict evidence-first completion gate', () => {
  // 1. No actions taken on an action-required goal
  const noAct = Logic.validateDoneClaim(
    { a: 'done', note: 'কাজ শেষ' },
    { url: 'https://example.com/form', text: 'Fill your name', elements: [] },
    'ফর্মটা পূরণ করে সাবমিট করো',
    { actionCount: 0 }
  );
  assert.equal(noAct.ok, false);

  // 2. Multi-step form still showing active Next button without success alert
  const multiStep = Logic.validateDoneClaim(
    { a: 'done', note: 'সাবমিট করেছি' },
    {
      url: 'https://example.com/step1',
      text: 'Step 1 of 3',
      elements: [{ ref: 1, tag: 'button', label: 'পরবর্তী ধাপ', disabled: false }],
    },
    'আবেদন সাবমিট করো',
    { actionCount: 3, startUrl: 'https://example.com/step1', requireSubmitProof: true }
  );
  assert.equal(multiStep.ok, false);

  // 3. Evidence string that does not exist in snapshot
  const fakeEvidence = Logic.validateDoneClaim(
    { a: 'done', note: 'হয়ে গেছে', evidence: 'Order #998877 confirmed' },
    { url: 'https://example.com/form', text: 'Please fill email field', elements: [] },
    'ফর্ম সাবমিট করো',
    { actionCount: 2 }
  );
  assert.equal(fakeEvidence.ok, false);

  // 4. Verified submit proof with success alert & matching evidence passes
  const realDone = Logic.validateDoneClaim(
    { a: 'done', note: 'আবেদন জমা হয়েছে', evidence: 'Ref #1234' },
    {
      url: 'https://example.com/success',
      text: 'ধন্যবাদ, আপনার আবেদন সফলভাবে জমা হয়েছে। Ref #1234',
      alerts: [{ role: 'status', text: 'আবেদন সফলভাবে জমা হয়েছে' }],
      elements: [],
    },
    'আবেদন সাবমিট করো',
    { actionCount: 4, startUrl: 'https://example.com/form', requireSubmitProof: true }
  );
  assert.equal(realDone.ok, true);

  // 5. requireSubmitProof blocks submit goal with unchanged URL and no confirmation text
  const unproved = Logic.validateDoneClaim(
    { a: 'done', note: 'কাজ শেষ' },
    { url: 'https://example.com/form', text: 'Name Phone Submit', elements: [] },
    'ফর্ম সাবমিট করো',
    { actionCount: 2, startUrl: 'https://example.com/form', requireSubmitProof: true }
  );
  assert.equal(unproved.ok, false);
});

test('Logic.isSubmitElement and Logic.isDuplicateSubmit prevent double submits', () => {
  assert.equal(Logic.isSubmitElement({ tag: 'button', type: 'submit', label: 'Go' }), true);
  assert.equal(Logic.isSubmitElement({ tag: 'button', label: 'আবেদন জমা দিন' }), true);
  assert.equal(Logic.isSubmitElement({ tag: 'button', label: 'Submit Order' }), true);
  assert.equal(Logic.isSubmitElement({ tag: 'a', href: '/orders', label: 'Order history' }), false);
  assert.equal(Logic.isSubmitElement({ tag: 'button', label: 'Cancel' }), false);

  const lock = { key: 'btn#sub|click', url: 'https://example.com/apply', ts: Date.now() };
  assert.equal(Logic.isDuplicateSubmit(lock, 'btn#sub|click', 'https://example.com/apply', false), true);
  assert.equal(Logic.isDuplicateSubmit(lock, 'btn#sub|click', 'https://example.com/apply', true), false);
  assert.equal(Logic.isDuplicateSubmit(lock, 'btn#sub|click', 'https://example.com/step2', false), false);
  assert.equal(Logic.isDuplicateSubmit({ ...lock, ts: Date.now() - 20000 }, 'btn#sub|click', 'https://example.com/apply', false), false);
});

test('Undo stack supports push, max cap of 20, and LIFO pop immutably', () => {
  let stack = Logic.createUndoStack();
  for (let i = 1; i <= 25; i++) {
    stack = Logic.pushUndoEntry(stack, { kind: 'navigate', url: `https://example.com/${i}` });
  }
  assert.equal(stack.length, 20);
  const popped = Logic.popUndoEntry(stack);
  assert.equal(popped.entry.url, 'https://example.com/25');
  assert.equal(popped.stack.length, 19);
  assert.equal(stack.length, 20, 'Original stack should not be mutated');
});
