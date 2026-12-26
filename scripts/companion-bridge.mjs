// Optional localhost-only companion bridge for Desktop Browser Agent.
// Enables Muse-style scheduled heartbeat job queues and redacted Sentinel
// audit logs without adding any npm dependencies or touching external hosts.
// Usage: node scripts/companion-bridge.mjs
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Logic = require('../src/logic.js');

const HOST = '127.0.0.1';
const PORT = Number(process.env.COMPANION_PORT) || 3947;
const MAX_BODY_BYTES = 16384;
const MAX_JOBS = 100;

export function createCompanionStore() {
  return {
    jobs: new Map(),
    audit: Logic.createSentinelLog(),
  };
}

export function enqueueCompanionJob(store, input) {
  const built = Logic.buildCompanionJobPayload(input);
  if (!built.ok) return built;
  if (store.jobs.size >= MAX_JOBS) {
    return { ok: false, error: 'queue-full' };
  }
  const id = crypto.randomBytes(6).toString('hex');
  const now = Date.now();
  const job = {
    id,
    ...built.payload,
    status: 'queued',
    runs: 0,
    nextRunAt: built.payload.mode === 'heartbeat' && built.payload.intervalMinutes > 0
      ? now + built.payload.intervalMinutes * 60000
      : now,
    lastRunAt: null,
  };
  store.jobs.set(id, job);
  store.audit = Logic.appendSentinelEvent(store.audit, {
    action: 'companion_enqueue',
    decision: 'allow',
    reason: job.mode,
    url: job.url,
    reversible: true,
    ts: now,
  });
  return { ok: true, job };
}

export function tickHeartbeats(store, now = Date.now()) {
  const due = [];
  for (const job of store.jobs.values()) {
    if (job.status === 'cancelled') continue;
    if (job.mode === 'heartbeat' && job.nextRunAt <= now) {
      job.runs += 1;
      job.lastRunAt = now;
      job.nextRunAt = now + job.intervalMinutes * 60000;
      due.push({ id: job.id, goal: job.goal, url: job.url, mode: job.mode, runs: job.runs });
      store.audit = Logic.appendSentinelEvent(store.audit, {
        action: 'heartbeat_tick',
        decision: 'allow',
        reason: 'scheduled',
        url: job.url,
        reversible: true,
        ts: now,
      });
    }
  }
  return due;
}

function isAllowedOrigin(origin) {
  if (!origin) return true;
  return /^(chrome-extension|moz-extension):\/\//i.test(origin) ||
    /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin);
}

function sendJson(res, status, data, origin) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'GET,POST,DELETE,OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('body-too-large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('bad-json'));
      }
    });
    req.on('error', reject);
  });
}

export function createCompanionServer(store = createCompanionStore()) {
  return http.createServer(async (req, res) => {
    const origin = String(req.headers.origin || '');
    if (!isAllowedOrigin(origin)) {
      sendJson(res, 403, { ok: false, error: 'origin-denied' });
      return;
    }
    if (req.method === 'OPTIONS') {
      sendJson(res, 204, {}, origin);
      return;
    }
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, { ok: true, mode: 'localhost-companion', jobs: store.jobs.size }, origin);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/jobs') {
      sendJson(res, 200, { ok: true, jobs: Array.from(store.jobs.values()) }, origin);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/audit') {
      sendJson(res, 200, { ok: true, events: store.audit }, origin);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/jobs') {
      try {
        const body = await readJsonBody(req);
        const result = enqueueCompanionJob(store, body);
        sendJson(res, result.ok ? 201 : 400, result, origin);
      } catch (err) {
        sendJson(res, err.message === 'body-too-large' ? 413 : 400, { ok: false, error: err.message }, origin);
      }
      return;
    }
    const delMatch = /^\/jobs\/([a-f0-9]{12})$/.exec(url.pathname);
    if (req.method === 'DELETE' && delMatch) {
      const deleted = store.jobs.delete(delMatch[1]);
      store.audit = Logic.appendSentinelEvent(store.audit, {
        action: 'companion_delete',
        decision: 'allow',
        reason: deleted ? 'removed' : 'not-found',
        reversible: false,
      });
      sendJson(res, deleted ? 200 : 404, { ok: deleted }, origin);
      return;
    }
    sendJson(res, 404, { ok: false, error: 'not-found' }, origin);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const store = createCompanionStore();
  const server = createCompanionServer(store);
  const timer = setInterval(() => {
    const due = tickHeartbeats(store);
    if (due.length) {
      console.log(`[companion] ${due.length} heartbeat job(s) due`);
    }
  }, 30000);
  timer.unref();
  server.listen(PORT, HOST, () => {
    console.log(`Companion bridge listening on http://${HOST}:${PORT}`);
  });
}
