import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { createCompanionStore, enqueueCompanionJob, tickHeartbeats } from '../scripts/companion-bridge.mjs';

const require = createRequire(import.meta.url);
const Logic = require('../src/logic.js');

test('P0: panel.js has no duplicate top-level saveCheckpoint hoisting collision', () => {
  const code = fs.readFileSync('src/panel.js', 'utf8');
  const matches = code.match(/^  function saveCheckpoint\(/gm) || [];
  assert.equal(matches.length, 1, 'Expected exactly one top-level saveCheckpoint in panel.js');
  assert.match(code, /function saveEditorCheckpoint\(/);
});

test('P0: panel.html has balanced <section> open/close tags', () => {
  const html = fs.readFileSync('src/panel.html', 'utf8');
  let depth = 0;
  for (const m of html.matchAll(/<(\/?)section\b/g)) {
    depth += m[1] ? -1 : 1;
    assert.ok(depth >= 0, 'Unexpected closing </section> tag in panel.html');
  }
  assert.equal(depth, 0, 'Unclosed <section> tag in panel.html');
});

test('P0: panel.js wires upload_file to cdp-set-file-path with explicit confirmation', () => {
  const panel = fs.readFileSync('src/panel.js', 'utf8');
  assert.match(panel, /action\.a === 'upload_file'/);
  assert.match(panel, /type:\s*'cdp-set-file-path'/);
  assert.match(panel, /confirmed:\s*true/);
});

test('P1: new actions validate strictly in Logic.validateAction and ACTION_JSON_SCHEMA', () => {
  assert.equal(Logic.validateAction({ a: 'double_click', ref: '@e3' }).ok, true);
  assert.equal(Logic.validateAction({ a: 'right_click', ref: 4 }).ok, true);
  assert.equal(Logic.validateAction({ a: 'drag_drop', ref: 1, toRef: 2 }).ok, true);
  assert.equal(Logic.validateAction({ a: 'drag_drop', ref: 1, toRef: 1 }).ok, false);
  assert.equal(Logic.validateAction({ a: 'clear_field', ref: 5 }).ok, true);
  assert.equal(Logic.validateAction({ a: 'type_at', x: 500, y: 200, text: 'hello', normalized: true }).ok, true);
  assert.equal(Logic.validateAction({ a: 'upload_file', ref: 2, files: ['/tmp/doc.pdf'] }).ok, true);
  assert.equal(Logic.validateAction({ a: 'upload_file', ref: 2, files: [] }).ok, false);
  assert.equal(Logic.validateAction({ a: 'extract_structured', selector: 'table tr', maxRows: 25 }).ok, true);
  assert.equal(Logic.validateAction({ a: 'annotate', ref: 7, label: 'এখানে চাপুন', color: '#f59e0b' }).ok, true);
  assert.equal(Logic.validateAction({ a: 'annotate', ref: 7, color: 'javascript:alert(1)' }).ok, false);

  for (const name of ['double_click', 'right_click', 'drag_drop', 'type_at', 'clear_field', 'upload_file', 'extract_structured', 'annotate']) {
    assert.ok(Logic.ACTION_JSON_SCHEMA.properties.a.enum.includes(name), `Missing schema enum: ${name}`);
  }
});

test('P1: parseActionBatch accepts safe consecutive form steps and stops before submit/click', () => {
  const safe = Logic.parseActionBatch(JSON.stringify({
    actions: [
      { a: 'type', ref: 1, text: 'Rahim', submit: false },
      { a: 'select_option', ref: 2, label: 'Dhaka' },
      { a: 'type', ref: 3, text: '01700000000', submit: false },
    ],
  }));
  assert.equal(safe.ok, true);
  assert.equal(safe.batched, true);
  assert.equal(safe.actions.length, 3);

  const mixed = Logic.parseActionBatch(JSON.stringify({
    actions: [
      { a: 'type', ref: 1, text: 'Rahim', submit: false },
      { a: 'click', ref: 4 },
      { a: 'type', ref: 5, text: 'After click' },
    ],
  }));
  assert.equal(mixed.ok, true);
  assert.equal(mixed.actions.length, 1);
  assert.equal(mixed.action.a, 'type');
});

test('P1: scratchpad memory, adaptive grounding, and real subtask progress work safely', () => {
  const pad = Logic.createScratchpad();
  Logic.updateScratchpad(pad, {
    url: 'https://example.com/form?token=secret123',
    fact: 'ধাপ ১ সম্পন্ন, ৩টি ফলাফল পাওয়া গেছে',
    extractedRows: 3,
    strategy: 'cdp_axtree',
  });
  const text = Logic.formatScratchpad(pad);
  assert.match(text, /example\.com\/form/);
  assert.doesNotMatch(text, /secret123/);
  assert.match(text, /৩|3/);
  assert.match(text, /cdp_axtree/);

  assert.equal(Logic.selectGroundingStrategy({ elementCount: 0, visionEnabled: true, customerDataPage: true }), 'dom_redacted');
  assert.equal(Logic.selectGroundingStrategy({ elementCount: 0, visionEnabled: true }), 'vision_som');
  assert.equal(Logic.selectGroundingStrategy({ elementCount: 2, cdpEnabled: true }), 'cdp_axtree');
  assert.equal(Logic.selectGroundingStrategy({ elementCount: 10, noChangeCount: 1 }), 'axtree');
  assert.equal(Logic.selectGroundingStrategy({ elementCount: 10 }), 'dom');

  assert.equal(Logic.evaluateSubtaskProgress({ a: 'extract_structured' }, 'changed', { ok: true }).completed, true);
  assert.equal(Logic.evaluateSubtaskProgress({ a: 'click' }, 'no_change', { ok: true }).completed, false);
  assert.equal(Logic.evaluateSubtaskProgress({ a: 'type', submit: true }, 'changed', { ok: false }).completed, false);
});

test('P2: Gemini Live supports optional tool declarations, video frames, and toolCall parsing', () => {
  const defaultSetup = Logic.liveSetupMessage('gemini-4-live').setup;
  assert.equal(defaultSetup.tools, undefined);

  const toolSetup = Logic.liveSetupMessage('gemini-4-live', { tools: true }).setup;
  assert.ok(Array.isArray(toolSetup.tools));
  assert.ok(toolSetup.tools[0].functionDeclarations.some((d) => d.name === 'execute_browser_goal'));

  const vid = Logic.liveVideoMessage('data:image/jpeg;base64,QUJD');
  assert.deepEqual(vid, { realtimeInput: { video: { data: 'QUJD', mimeType: 'image/jpeg' } } });

  const parsed = Logic.parseLiveServerMessage({
    toolCall: { functionCalls: [{ id: 'c1', name: 'pause_agent', args: {} }] },
  });
  assert.equal(parsed.type, 'toolCall');
  assert.equal(parsed.calls[0].name, 'pause_agent');

  const tr = Logic.liveToolResponseMessage('c1', 'pause_agent', { ok: true });
  assert.equal(tr.toolResponse.functionResponses[0].name, 'pause_agent');
});

test('P2: background.js supports screencast start/stop and content.js has tutor overlay + takeover', () => {
  const bg = fs.readFileSync('src/background.js', 'utf8');
  assert.match(bg, /cdp-screencast-start/);
  assert.match(bg, /Page\.startScreencast/);
  assert.match(bg, /Page\.screencastFrameAck/);

  const content = fs.readFileSync('src/content.js', 'utf8');
  assert.match(content, /tutor-annotate/);
  assert.match(content, /user-takeover/);
  assert.match(content, /ev\.isTrusted/);
});

test('P3: Sentinel policy gate enforces boundaries and logs redacted audit events', () => {
  const blkDomain = Logic.evaluateSentinelPolicy({
    action: { a: 'navigate', url: 'https://evil.example/' },
    allowedDomains: 'gov.bd',
  });
  assert.equal(blkDomain.decision, 'block');

  const blkCustomer = Logic.evaluateSentinelPolicy({
    action: { a: 'upload_file', ref: 1, files: ['/tmp/a.pdf'] },
    customerDataPage: true,
  });
  assert.equal(blkCustomer.decision, 'block');

  const confirmUpload = Logic.evaluateSentinelPolicy({
    action: { a: 'upload_file', ref: 1, files: ['/tmp/a.pdf'] },
    customerDataPage: false,
  });
  assert.equal(confirmUpload.decision, 'confirm');

  const log = Logic.appendSentinelEvent(Logic.createSentinelLog(), {
    action: 'navigate',
    decision: 'block',
    reason: 'domain-blocked',
    url: 'https://evil.example/path?key=TOPSECRET',
    reversible: true,
  });
  assert.equal(log.length, 1);
  assert.doesNotMatch(log[0].url, /TOPSECRET/);
});

test('P3: Companion bridge enforces localhost-only URLs and runs heartbeat scheduler', () => {
  assert.equal(Logic.normalizeCompanionUrl('https://remote.example.com').ok, false);
  assert.equal(Logic.normalizeCompanionUrl('http://127.0.0.1:3947').ok, true);

  const store = createCompanionStore();
  const enq = enqueueCompanionJob(store, {
    goal: 'দৈনিক স্ট্যাটাস চেক করো',
    url: 'https://example.com/?token=secret',
    mode: 'heartbeat',
    intervalMinutes: 10,
  });
  assert.equal(enq.ok, true);
  assert.doesNotMatch(enq.job.url, /secret/);
  assert.equal(tickHeartbeats(store, enq.job.nextRunAt - 1).length, 0);
  const due = tickHeartbeats(store, enq.job.nextRunAt + 1);
  assert.equal(due.length, 1);
  assert.equal(due[0].runs, 1);
});
