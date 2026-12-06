'use strict';
// DevCollab load test: USERS concurrent virtual users against a running server.
//
// Each virtual user (VU):
//   1. logs in (scrypt password check + DB session),
//   2. opens its project and keeps a chat WebSocket open for the whole test,
//   3. loops with 1–3 s think time: list projects, open project, read files,
//      read flags, read notifications; editors/admins/owners also save files
//      (~8% of iterations) and send chat messages (~5%).
//
// Each VU sends its own X-Forwarded-For address (start the server with
// TRUST_PROXY=1), so per-client rate limits behave as with real users.
//
//   BASE=http://127.0.0.1:3000 METRICS_TOKEN=secret USERS=1000 PROJECTS=50 \
//   RAMP_SECONDS=60 STEADY_SECONDS=180 DATABASE_URL=... node loadtest/run.js
//
// Writes a JSON report to REPORT (default loadtest/results/latest.json).

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { WebSocket } = require('ws');
const { Client } = require('pg');

const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const USERS = Number(process.env.USERS || 1000);
const PROJECTS = Number(process.env.PROJECTS || 50);
const RAMP = Number(process.env.RAMP_SECONDS || 60) * 1000;
const STEADY = Number(process.env.STEADY_SECONDS || 180) * 1000;
const METRICS_TOKEN = process.env.METRICS_TOKEN || '';
const REPORT = process.env.REPORT || path.join(__dirname, 'results', 'latest.json');
const PASSWORD = 'LoadTest123!';

const base = new URL(BASE);
const agent = new http.Agent({ keepAlive: true, maxSockets: 512 });

// ---------------------------------------------------------------- metrics

const stats = new Map(); // name -> { latencies: [], ok, errors, statuses }
let phase = 'ramp';

function record(name, ms, status, ok) {
  if (!stats.has(name)) stats.set(name, { latencies: [], steady: [], ok: 0, errors: 0, statuses: {} });
  const s = stats.get(name);
  s.latencies.push(ms);
  if (phase === 'steady') s.steady.push(ms);
  s.statuses[status] = (s.statuses[status] || 0) + 1;
  if (ok) s.ok++; else s.errors++;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const round = v => (v === null ? null : Math.round(v * 10) / 10);
  return {
    count: sorted.length,
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)),
    max: round(sorted[sorted.length - 1] ?? null),
  };
}

const ws = {
  opened: 0, failedToOpen: 0, unexpectedCloses: 0, open: 0, peakOpen: 0,
  sent: 0, delivered: 0, expectedDeliveries: 0, echoLatencies: [], errors: 0,
};

// ------------------------------------------------------------------- http

function request(name, method, url, { body, cookie, ip, expect = [200], extraHeaders = {} } = {}) {
  return new Promise(resolve => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { 'X-Forwarded-For': ip, Accept: 'application/json', ...extraHeaders };
    if (cookie) headers.Cookie = cookie;
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = data.length;
    }
    const started = performance.now();
    const req = http.request({
      agent, method, hostname: base.hostname, port: base.port, path: url, headers, timeout: 30000,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const ms = performance.now() - started;
        const ok = expect.includes(res.statusCode);
        record(name, ms, res.statusCode, ok);
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString()); } catch {}
        resolve({ status: res.statusCode, json, headers: res.headers, ok });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', error => {
      record(name, performance.now() - started, 'network:' + (error.code || error.message), false);
      resolve({ status: 0, json: null, headers: {}, ok: false });
    });
    if (data) req.write(data);
    req.end();
  });
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const THINK_MIN = Number(process.env.THINK_MIN_MS ?? 1000);
const THINK_MAX = Number(process.env.THINK_MAX_MS ?? 3000);
const think = () => sleep(THINK_MIN + Math.random() * (THINK_MAX - THINK_MIN));

// ------------------------------------------------------------- virtual user

const rooms = new Map(); // projectId -> Set<vu> with open chat sockets
let stopping = false;

function openChat(vu) {
  return new Promise(resolve => {
    const url = `ws://${base.host}/ws/chat?projectId=${encodeURIComponent(vu.projectId)}`;
    const socket = new WebSocket(url, {
      headers: { Cookie: vu.cookie, Origin: BASE, 'X-Forwarded-For': vu.ip },
      perMessageDeflate: false,
    });
    let settled = false;
    socket.on('open', () => {
      ws.opened++;
      ws.open++;
      ws.peakOpen = Math.max(ws.peakOpen, ws.open);
      vu.socket = socket;
      if (!rooms.has(vu.projectId)) rooms.set(vu.projectId, new Set());
      rooms.get(vu.projectId).add(vu);
      settled = true;
      resolve(true);
    });
    socket.on('message', raw => {
      let data;
      try { data = JSON.parse(raw.toString()); } catch { return; }
      if (data.type === 'message') {
        ws.delivered++;
        const sentAt = vu.pending.get(data.message.body);
        if (sentAt) {
          ws.echoLatencies.push(performance.now() - sentAt);
          vu.pending.delete(data.message.body);
        }
      } else if (data.type === 'error') {
        ws.errors++;
      }
    });
    socket.on('unexpected-response', (_, res) => {
      res.resume();
      ws.failedToOpen++;
      record('ws_connect', 0, res.statusCode, false);
      if (!settled) { settled = true; resolve(false); }
    });
    socket.on('error', () => {
      if (!settled) { settled = true; ws.failedToOpen++; resolve(false); }
    });
    socket.on('close', () => {
      if (vu.socket === socket) {
        ws.open--;
        rooms.get(vu.projectId)?.delete(vu);
        vu.socket = null;
        if (!stopping) ws.unexpectedCloses++;
      }
    });
  });
}

async function virtualUser(index) {
  const vu = {
    username: `lt-user-${index}`,
    ip: `10.${(index >> 16) & 255}.${(index >> 8) & 255}.${index & 255}`,
    pending: new Map(),
    projectId: `lt-project-${index % PROJECTS}`,
  };

  const login = await request('login', 'POST', '/api/auth/login', {
    body: { username: vu.username, password: PASSWORD }, ip: vu.ip,
  });
  if (login.status !== 200) return;
  vu.cookie = String(login.headers['set-cookie']).split(';')[0];

  const opened = await request('get_project', 'GET', `/api/projects/${vu.projectId}`, { cookie: vu.cookie, ip: vu.ip });
  const project = opened.json?.project;
  // Servers without roles (the pre-RBAC baseline) let every member edit.
  vu.canEdit = project?.permissions ? Boolean(project.permissions.canEdit) : Boolean(project);
  const files = await request('get_files', 'GET', `/api/projects/${vu.projectId}/files`, { cookie: vu.cookie, ip: vu.ip });
  vu.revision = files.json?.revision ?? 0;
  vu.files = files.json?.files || { app: '', css: '', html: '' };
  await openChat(vu);

  let iteration = 0;
  while (!stopping) {
    await think();
    if (stopping) break;
    iteration++;
    const roll = Math.random();
    const opts = { cookie: vu.cookie, ip: vu.ip };

    if (vu.canEdit && roll < 0.08) {
      // Save: a 409 conflict (someone saved first) is a correct, expected answer.
      const app = vu.files.app.replace(/\/\/ edit .*\n?$/, '') + `// edit ${vu.username} ${iteration}\n`;
      const saved = await request('save_files', 'PUT', `/api/projects/${vu.projectId}/files`, {
        ...opts, body: { revision: vu.revision, files: { ...vu.files, app: app.slice(-15000) } }, expect: [200, 409],
      });
      if (saved.json?.revision !== undefined) {
        vu.revision = saved.json.revision;
        if (saved.json.files) vu.files = saved.json.files;
      }
    } else if (vu.canEdit && roll < 0.13 && vu.socket?.readyState === WebSocket.OPEN) {
      const body = `lt ${vu.username} ${iteration} ${Date.now()}`;
      vu.pending.set(body, performance.now());
      ws.sent++;
      ws.expectedDeliveries += rooms.get(vu.projectId)?.size || 1;
      vu.socket.send(JSON.stringify({ type: 'chat', body }));
    } else if (roll < 0.35) {
      await request('list_projects', 'GET', '/api/projects?scope=shared&limit=50', opts);
    } else if (roll < 0.55) {
      await request('get_project', 'GET', `/api/projects/${vu.projectId}`, opts);
    } else if (roll < 0.80) {
      const files = await request('get_files', 'GET', `/api/projects/${vu.projectId}/files`, opts);
      if (files.json?.revision !== undefined) {
        vu.revision = files.json.revision;
        vu.files = files.json.files;
      }
    } else if (roll < 0.90) {
      await request('get_flags', 'GET', `/api/projects/${vu.projectId}/flags`, opts);
    } else if (roll < 0.96) {
      await request('notifications', 'GET', '/api/notifications', opts);
    } else {
      await request('members', 'GET', `/api/projects/${vu.projectId}/members`, opts);
    }
  }
  if (vu.socket) vu.socket.close(1000);
}

// ----------------------------------------------------------- monitoring

const samples = [];
const generatorLoop = monitorEventLoopDelay({ resolution: 20 });
generatorLoop.enable();

async function sample(pg) {
  const entry = { t: Math.round(performance.now() / 1000), phase, wsOpen: ws.open };
  if (METRICS_TOKEN) {
    const m = await request('_metrics', 'GET', '/api/metrics', {
      ip: '127.0.0.1', expect: [200], extraHeaders: { 'x-metrics-token': METRICS_TOKEN },
    });
    // keep monitoring calls out of the latency statistics
    stats.delete('_metrics');
    if (m.status === 200 && m.json?.memoryMB) entry.server = m.json;
  }
  if (pg) {
    try {
      const { rows } = await pg.query(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE state = 'active')::int AS active
         FROM pg_stat_activity WHERE datname = current_database()`
      );
      entry.dbConnections = rows[0];
    } catch {}
  }
  // For servers without /api/metrics (e.g. the baseline): sample with ps.
  if (process.env.SERVER_PID) {
    try {
      const [cpu, rssKb] = require('node:child_process')
        .execFileSync('ps', ['-o', '%cpu=,rss=', '-p', process.env.SERVER_PID]).toString().trim().split(/\s+/);
      entry.ps = { cpuPercent: Number(cpu), rssMB: Math.round(Number(rssKb) / 1024) };
    } catch {}
  }
  entry.generatorLoopP99Ms = Math.round(generatorLoop.percentile(99) / 1e4) / 100;
  generatorLoop.reset();
  samples.push(entry);
  const s = entry.server;
  console.log(
    `[${entry.t}s ${phase}] ws=${ws.open}` +
    (s ? ` cpu=${s.cpuPercent}% rss=${s.memoryMB.rss}MB heap=${s.memoryMB.heapUsed}MB loopP99=${s.eventLoopDelayMs.p99}ms pool=${s.dbPool.total}/${s.dbPool.waiting}w` : '') +
    (entry.ps ? ` ps_cpu=${entry.ps.cpuPercent}% ps_rss=${entry.ps.rssMB}MB` : '') +
    (entry.dbConnections ? ` pg=${entry.dbConnections.total}` : '')
  );
}

// ------------------------------------------------------------------ main

(async () => {
  let pg = null;
  if (process.env.DATABASE_URL) {
    pg = new Client({ connectionString: process.env.DATABASE_URL, application_name: 'loadtest-monitor' });
    await pg.connect();
  }

  console.log(`Load test: ${USERS} users, ramp ${RAMP / 1000}s, steady ${STEADY / 1000}s against ${BASE}`);
  const startedAt = performance.now();
  await sample(pg);
  const monitor = setInterval(() => sample(pg).catch(() => {}), 5000);

  const vus = [];
  for (let i = 0; i < USERS; i++) {
    vus.push(virtualUser(i).catch(error => console.error('VU failed:', error.message)));
    await sleep(RAMP / USERS);
  }
  phase = 'steady';
  console.log(`All ${USERS} users started; steady phase for ${STEADY / 1000}s`);
  await sleep(STEADY);

  stopping = true;
  phase = 'stopping';
  await Promise.all(vus);
  await sleep(2000);
  agent.destroy();
  // Server state once all clients are gone (leak check).
  await sleep(10000);
  phase = 'after';
  clearInterval(monitor);
  await sample(pg);
  if (pg) await pg.end();

  const endpoints = {};
  let total = 0;
  let errors = 0;
  let ordinary = [];
  for (const [name, s] of stats) {
    endpoints[name] = {
      ...summarize(s.latencies),
      steady: summarize(s.steady),
      errors: s.errors,
      errorRate: s.latencies.length ? Math.round((s.errors / s.latencies.length) * 10000) / 100 : 0,
      statuses: s.statuses,
    };
    total += s.latencies.length;
    errors += s.errors;
    if (name !== 'login' && name !== 'ws_connect') ordinary = ordinary.concat(s.latencies);
  }

  const durationS = (performance.now() - startedAt) / 1000;
  const servers = samples.filter(x => x.server && x.phase === 'steady').map(x => x.server);
  const report = {
    config: { BASE, USERS, PROJECTS, rampSeconds: RAMP / 1000, steadySeconds: STEADY / 1000, thinkMs: [THINK_MIN, THINK_MAX] },
    durationSeconds: Math.round(durationS),
    totals: {
      requests: total,
      errors,
      errorRatePercent: total ? Math.round((errors / total) * 10000) / 100 : 0,
      throughputRps: Math.round(total / durationS),
      ordinaryApiLatencyMs: summarize(ordinary),
    },
    endpoints,
    websocket: {
      ...ws,
      echoLatencies: undefined,
      chatEchoLatencyMs: summarize(ws.echoLatencies),
      deliveryRatio: ws.expectedDeliveries ? Math.round((ws.delivered / ws.expectedDeliveries) * 10000) / 10000 : null,
    },
    server: servers.length ? {
      cpuPercentMax: Math.max(...servers.map(s => s.cpuPercent)),
      cpuPercentAvg: Math.round(servers.reduce((a, s) => a + s.cpuPercent, 0) / servers.length),
      rssMBMax: Math.max(...servers.map(s => s.memoryMB.rss)),
      heapMBMax: Math.max(...servers.map(s => s.memoryMB.heapUsed)),
      eventLoopP99MsMax: Math.max(...servers.map(s => s.eventLoopDelayMs.p99)),
      dbPoolWaitingMax: Math.max(...servers.map(s => s.dbPool.waiting)),
      dbPoolTotalMax: Math.max(...servers.map(s => s.dbPool.total)),
    } : null,
    psMax: samples.some(x => x.ps) ? {
      cpuPercent: Math.max(...samples.filter(x => x.ps && x.phase === 'steady').map(x => x.ps.cpuPercent)),
      rssMB: Math.max(...samples.filter(x => x.ps).map(x => x.ps.rssMB)),
    } : null,
    dbConnectionsMax: Math.max(0, ...samples.map(x => x.dbConnections?.total || 0)),
    afterTest: samples[samples.length - 1],
    samples,
  };

  fs.mkdirSync(path.dirname(REPORT), { recursive: true });
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
  const { samples: _omit, ...summary } = report;
  console.log(JSON.stringify(summary, null, 2));
  console.log('Report written to ' + REPORT);
})().catch(error => {
  console.error(error);
  process.exit(1);
}).then(() => process.exit());
