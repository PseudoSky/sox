#!/usr/bin/env node
/**
 * measure-full-pass-envelope.mjs — K7 (backlog 13dfb827): measure the cost
 * envelope of the memory-core FULL cluster pass on a COPY of the live store,
 * to decide whether K6 (9c0475a5, signal-gated automatic full pass) may be
 * enabled.
 *
 * Measures (each against the REAL `clusterStore`, never a reimplementation):
 *   pass       wall + CPU + peak RSS of one full pass in an isolated child;
 *              host load recorded before / sampled during / after; a concurrent
 *              writer PROCESS probes small INSERTs on the same copy and the
 *              `adapter.transaction` that wraps `materializeClusters` is timed
 *              (the write-lock hold). N is shaped by `shape` (6k/12k/16k).
 *   seed       incremental-join cost for M newly-unassigned episodes.
 *   signals    K6 signal firing rates (S1/S2/S4) replayed off the copy.
 *
 * SAFETY: refuses any path under a `.memory` directory (live store, BL-330)
 * for every read and write. Operates only on copies made by `copy`, which
 * takes the .db together with its -wal. Runs ONE measuring process at a time.
 *
 * Usage:
 *   node tools/measure-full-pass-envelope.mjs --self-check
 *   node tools/measure-full-pass-envelope.mjs copy   --src A.db --dst B.db
 *   node tools/measure-full-pass-envelope.mjs shape  --db B.db --n 6000|12000|16000 [--seed 7]
 *   node tools/measure-full-pass-envelope.mjs pass   --db B.db [--load 100] [--max-burners 100] [--label x]
 *   node tools/measure-full-pass-envelope.mjs seed   --db B.db --m 500 [--seed 7]
 *   node tools/measure-full-pass-envelope.mjs signals --db B.db
 *   node tools/measure-full-pass-envelope.mjs verdict --rows rows.json
 * Common flags: --core-dist <libs/memory-core/dist> --adapter-dist <store-adapter/dist>
 */
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);

// ───────────────────────────── pure helpers (self-checked) ─────────────────

/** AC-MEAS.3 safety: the live store must never be opened, read or written. */
export function refuseLive(p) {
  const abs = path.resolve(String(p));
  let real = abs;
  try { real = fs.realpathSync(abs); } catch { /* not yet existing: abs is enough */ }
  for (const q of [abs, real]) {
    if (q.split(path.sep).includes('.memory')) {
      throw new Error(`REFUSING: ${p} is under a .memory directory (live store). Work on a copy (BL-330).`);
    }
  }
  return abs;
}

/** mulberry32 PRNG: deterministic from an integer seed. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
}

/** Deterministic k-subset (partial Fisher-Yates) of `items`, seeded. */
export function seededSample(items, k, seed) {
  const a = items.slice();
  const rnd = mulberry32(seed);
  const n = Math.min(k, a.length);
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(rnd() * (a.length - i));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, n);
}

/** Standard-normal draw from a uniform PRNG (Box-Muller). */
export function gaussian(rnd) {
  const u = Math.max(rnd(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
}

/** Nearest-rank percentile over an ascending-sorted array. */
export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

export function summarize(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  if (s.length === 0) return { n: 0 };
  const r = (v) => +v.toFixed(2);
  return {
    n: s.length, min: r(s[0]), p50: r(percentile(s, 50)), p90: r(percentile(s, 90)),
    p99: r(percentile(s, 99)), max: r(s[s.length - 1]), mean: r(s.reduce((a, b) => a + b, 0) / s.length),
  };
}

/** Parse macOS `/usr/bin/time -l` stderr: peak RSS (bytes), user/sys/real seconds. */
export function parseTimeL(text) {
  const rss = /(\d+)\s+maximum resident set size/.exec(text);
  const t = /([\d.]+)\s+real\s+([\d.]+)\s+user\s+([\d.]+)\s+sys/.exec(text);
  return {
    max_rss_mb: rss ? +(Number(rss[1]) / 1048576).toFixed(1) : null,
    real_s: t ? Number(t[1]) : null, user_s: t ? Number(t[2]) : null, sys_s: t ? Number(t[3]) : null,
  };
}

/**
 * K6 enable verdict (AC-MEAS.2). Ticket criterion: full-pass wall at the live
 * N under measured load < 60% of the 600 s child timeout, OR the timeout/path
 * is changed; write p99 during materialisation under an agreed bound.
 */
export const CHILD_TIMEOUT_S = 600;
export const WALL_FRACTION = 0.6;
export function verdict({ liveWallsS, writeP99Ms, writeBoundMs, timeoutChanged = false }) {
  const limit = CHILD_TIMEOUT_S * WALL_FRACTION;
  const worst = Math.max(...liveWallsS);
  const wallOk = timeoutChanged || worst < limit;
  const writeOk = writeP99Ms != null && writeP99Ms < writeBoundMs;
  return { limit_s: limit, worst_wall_s: worst, wallOk, writeOk, enable: wallOk && writeOk };
}

// ───────────────────────────── plumbing ────────────────────────────────────

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}
function repoCommonRoot() {
  const out = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: path.dirname(SELF), encoding: 'utf8' }).trim();
  return path.dirname(out);
}
function distPaths() {
  const root = repoCommonRoot();
  return {
    core: arg('core-dist', process.env.K7_CORE_DIST ?? path.join(root, 'libs/memory-core/dist')),
    adapter: arg('adapter-dist', process.env.K7_ADAPTER_DIST ?? path.join(root, 'libs/data/store/store-adapter/dist')),
  };
}
async function loadLibs() {
  const d = distPaths();
  const core = await import(pathToFileURL(path.join(d.core, 'index.js')).href);
  const adapterMod = await import(pathToFileURL(path.join(d.adapter, 'index.js')).href);
  return { core, createStoreAdapter: adapterMod.createStoreAdapter };
}
const evt = (o) => process.stdout.write(`K7EVT ${JSON.stringify({ epoch_ms: Date.now(), ...o })}\n`);
const load1 = () => +os.loadavg()[0].toFixed(2);
const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 16);

/** Copy a store INCLUDING its -wal (AC-MEAS.3); never the live store. */
function copyStore(src, dst) {
  refuseLive(src); refuseLive(dst);
  if (fs.existsSync(dst)) throw new Error(`dst exists: ${dst}`);
  fs.copyFileSync(src, dst);
  const walSrc = `${src}-wal`;
  const walBytes = fs.existsSync(walSrc) ? fs.statSync(walSrc).size : null;
  if (walBytes !== null) fs.copyFileSync(walSrc, `${dst}-wal`);
  return { src, dst, db_bytes: fs.statSync(dst).size, wal_copied: walBytes !== null, wal_bytes: walBytes };
}

function startBurners(k, ms) {
  const ps = [];
  for (let i = 0; i < k; i++) {
    ps.push(spawn(process.execPath, ['-e', `setTimeout(()=>process.exit(0),${ms});for(;;){}`, 'k7-burner-tag'], { stdio: 'ignore' }));
  }
  return ps;
}
function liveBurners() {
  const r = spawnSync('pgrep', ['-f', 'k7-burner-tag'], { encoding: 'utf8' });
  return r.stdout.split('\n').filter(Boolean).length;
}

// ───────────────────────────── child roles ─────────────────────────────────

async function openWritable(dbPath) {
  const { core, createStoreAdapter } = await loadLibs();
  const adapter = await createStoreAdapter({ dbPath: refuseLive(dbPath) });
  return { core, adapter };
}

/** child-pass: ONE real full pass; times every adapter.transaction (the lock hold). */
async function childPass() {
  const dbPath = arg('db');
  const { core, adapter } = await openWritable(dbPath);
  const txs = [];
  let inTx = 0; let firstWriteSeen = false;
  const origTx = adapter.transaction.bind(adapter);
  const origRun = adapter.executeRun.bind(adapter);
  // The wrapper below only OBSERVES: it times every transaction (the write-lock hold) and tells the
  // orchestrator when the first write inside one lands, so the concurrent writer probe starts only
  // after the transaction holds the write lock (a commit by another process between BEGIN and the
  // first write makes the pass fail with "Database snapshot is stale", see the note).
  adapter.executeRun = async (...a) => {
    if (inTx && !firstWriteSeen) { firstWriteSeen = true; evt({ ev: 'tx_first_write' }); }
    return origRun(...a);
  };
  adapter.transaction = async (fn, ...rest) => {
    const start = Date.now(); const p0 = performance.now(); inTx++; evt({ ev: 'tx_begin' });
    try { return await origTx(fn, ...rest); }
    finally { inTx--; txs.push({ start_ms: start, end_ms: Date.now(), dur_ms: +(performance.now() - p0).toFixed(1) }); }
  };
  const cnt = await adapter.executeGet(`SELECT COUNT(*) AS cnt FROM node n WHERE ${core.CLUSTER_ELIGIBLE_SQL}`);
  evt({ ev: 'pass_start', eligible_n: cnt.cnt, node_cap: core.DEFAULT_CLUSTER_NODE_CAP });
  const cpu0 = process.cpuUsage(); const p0 = performance.now();
  const res = await core.clusterStore(adapter, { nodeCap: core.DEFAULT_CLUSTER_NODE_CAP, storeKey: dbPath });
  const wall_ms = performance.now() - p0; const cpu = process.cpuUsage(cpu0);
  const sizes = res.clusters.map((c) => c.member_rowids.length).sort((a, b) => b - a);
  const total = sizes.reduce((a, b) => a + b, 0);
  evt({
    ev: 'pass_end', wall_ms: +wall_ms.toFixed(0), cpu_user_s: +(cpu.user / 1e6).toFixed(2), cpu_sys_s: +(cpu.system / 1e6).toFixed(2),
    full_pass: res.full_pass, degraded: res.degraded ?? null, guard_retries: res.guard_retries ?? null,
    effective_threshold: res.effective_threshold ?? null,
    calibration: res.calibration ? JSON.parse(JSON.stringify(res.calibration, (k, v) => (Array.isArray(v) && v.length > 12 ? `[${v.length} items]` : v))) : null,
    clusters: res.clusters.length, clustered_members: total, largest: sizes[0] ?? 0,
    largest_over_total: total ? +((sizes[0] ?? 0) / total).toFixed(4) : null, unclustered: res.unclustered_count,
    transactions: txs.sort((a, b) => b.dur_ms - a.dur_ms).slice(0, 5),
  });
  process.exit(0);
}

/** child-probe: concurrent writer on the SAME copy (separate process). */
async function childProbe() {
  const dbPath = arg('db'); const everyMs = Number(arg('every-ms', '25'));
  const { adapter } = await openWritable(dbPath);
  const table = arg('table', 'k7_probe');
  // Existence is checked with a READ: even `CREATE TABLE IF NOT EXISTS` needs the write lock and
  // would block (then throw) while a full pass's materialisation transaction holds it.
  const have = await adapter.executeGet('SELECT name FROM sqlite_master WHERE name = ?', [table]);
  if (!have) await adapter.executeRun(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, ts TEXT)`);
  const samples = []; let errors = 0; let inflightSince = null; let stop = false;
  const flush = () => {
    evt({ ev: 'probe_done', errors, inflight_ms: inflightSince ? Date.now() - inflightSince : 0, samples });
    process.exit(0);
  };
  process.on('SIGTERM', () => { stop = true; flush(); });
  evt({ ev: 'probe_ready' });
  while (!stop) {
    const t = Date.now(); const p0 = performance.now(); inflightSince = t;
    try {
      await adapter.executeRun(`INSERT INTO ${table} (ts) VALUES (?)`, [new Date().toISOString()]);
      samples.push([t, +(performance.now() - p0).toFixed(2)]);
    } catch (e) { errors++; samples.push([t, +(performance.now() - p0).toFixed(2), String(e?.message ?? e).slice(0, 80)]); }
    inflightSince = null;
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** child-txprobe: a long transaction doing slow inserts, to learn which concurrent writes invalidate it. */
async function childTxProbe() {
  const { adapter } = await openWritable(arg('db')); const secs = Number(arg('secs', '30')); const stepMs = 200;
  await adapter.executeRun('CREATE TABLE IF NOT EXISTS k7_tx (id INTEGER PRIMARY KEY, ts TEXT)');
  evt({ ev: 'tx_start' }); let i = 0;
  try {
    await adapter.transaction(async () => {
      for (; i * stepMs < secs * 1000; i++) { await adapter.executeRun('INSERT INTO k7_tx (ts) VALUES (?)', [String(i)]); await new Promise((r) => setTimeout(r, stepMs)); }
    });
    evt({ ev: 'tx_end', ok: true, statements: i });
  } catch (e) { evt({ ev: 'tx_end', ok: false, failed_at_statement: i, error: String(e?.message ?? e).slice(0, 200) }); }
  process.exit(0);
}

/** txprobe: does a concurrent committed write from another process kill a long tx? (K6 hazard) */
async function cmdTxProbe() {
  const db = refuseLive(arg('db')); const table = arg('table', 'k7_probe'); const every = arg('every-ms', '25'); const secs = arg('secs', '30');
  const tx = runChild('child-txprobe', ['--db', db, '--secs', secs]); const to = collect(tx);
  let pr = null; let po = null;
  if (every !== 'none') { pr = runChild('child-probe', ['--db', db, '--table', table, '--every-ms', every]); po = collect(pr); }
  await to.done; if (pr) { pr.kill('SIGTERM'); await po.done; }
  const pd = po ? evOf(po, 'probe_done') : null;
  console.log(JSON.stringify({ ev: 'txprobe', concurrent_writer_table: pr ? table : null, writer_every_ms: every, secs: Number(secs), tx: evOf(to, 'tx_end') ?? { error: 'none', stderr: to.stderr.slice(-300) },
    writer_writes: pd ? pd.samples.length : 0, writer_errors: pd ? pd.errors : 0, writer_latency_ms: pd ? summarize(pd.samples.map((s) => s[1])) : null }));
  process.exit(0);
}

/** child-shape: scale the copy to N eligible episodes (synthetic when N > live). */
async function childShape() {
  const n = Number(arg('n')); const seed = Number(arg('seed', '7'));
  const { core, adapter } = await openWritable(arg('db'));
  await adapter.executeRun('CREATE TABLE IF NOT EXISTS k7_probe (id INTEGER PRIMARY KEY, ts TEXT)');
  const elig = (await adapter.executeAll(`SELECT n.rowid AS rowid FROM node n WHERE ${core.CLUSTER_ELIGIBLE_SQL} ORDER BY n.rowid`)).rows.map((r) => r.rowid);
  const live = elig.length; const now = new Date().toISOString();
  let mode;
  if (n < live) {
    // Subsample: invalidate a seeded (live - n) subset of episodes in the COPY.
    const drop = seededSample(elig, live - n, seed);
    for (let i = 0; i < drop.length; i += 400) {
      const chunk = drop.slice(i, i + 400);
      await adapter.executeRun(`UPDATE node SET t_invalid = ? WHERE rowid IN (${chunk.map(() => '?').join(',')})`, [now, ...chunk]);
    }
    mode = `subsample: invalidated ${drop.length} seeded episodes (mulberry32 seed ${seed})`;
  } else if (n > live) {
    // Replicate: clone a seeded set of existing episodes; embedding = parent + N(0, sigma) noise, renormalised.
    const SIGMA_NORM = 0.3; // noise vector norm; cosine(child, parent) ~ 0.96
    const k = n - live; const rnd = mulberry32(seed ^ 0x9e3779b9);
    const parents = []; for (let i = 0; i < k; i++) parents.push(elig[Math.floor(rnd() * live)]);
    for (let i = 0; i < k; i++) {
      const pr = parents[i];
      const row = await adapter.executeGet(
        `SELECT n.content AS content, n.name AS name, n.topic AS topic, n.namespace AS namespace, v.embedding AS embedding
         FROM node n JOIN vec_node v ON v.node_id = n.rowid WHERE n.rowid = ?`, [pr]);
      if (!row) continue;
      const src = new Float32Array(row.embedding.buffer.slice(row.embedding.byteOffset, row.embedding.byteOffset + row.embedding.byteLength));
      const sg = SIGMA_NORM / Math.sqrt(src.length); const out = new Float32Array(src.length); let norm = 0;
      for (let d = 0; d < src.length; d++) { out[d] = src[d] + sg * gaussian(rnd); norm += out[d] * out[d]; }
      norm = Math.sqrt(norm); for (let d = 0; d < out.length; d++) out[d] /= norm;
      const ins = await adapter.executeGet(
        `INSERT INTO node (uid, kind, content, name, topic, namespace, t_created, t_valid)
         VALUES (?, 'episode', ?, ?, ?, ?, ?, ?) RETURNING rowid`,
        [`k7syn-${seed}-${i}`, row.content, row.name, row.topic, row.namespace, now, now]);
      await adapter.executeRun('INSERT INTO vec_node (node_id, embedding) VALUES (?, vector32(?))', [ins.rowid, `[${Array.from(out).join(',')}]`]);
    }
    mode = `replicate: ${k} synthetic episodes, parent=seeded random live episode (seed ${seed}), embedding noise norm ${SIGMA_NORM}`;
  } else mode = 'unchanged';
  const after = await adapter.executeGet(`SELECT COUNT(*) AS cnt FROM node n WHERE ${core.CLUSTER_ELIGIBLE_SQL}`);
  evt({ ev: 'shape_done', requested_n: n, live_before: live, eligible_after: after.cnt, mode });
  process.exit(0);
}

/** child-seed: incremental join cost for M freshly-unassigned episodes. */
async function childSeed() {
  const m = Number(arg('m')); const seed = Number(arg('seed', '7'));
  const { core, adapter } = await openWritable(arg('db'));
  const assigned = (await adapter.executeAll(
    `SELECT e.rowid AS erow FROM edge e JOIN node n ON n.rowid = e.src
     WHERE e.rel='MEMBER_OF' AND e.t_invalid IS NULL AND ${core.CLUSTER_ELIGIBLE_SQL}`)).rows.map((r) => r.erow);
  const pick = seededSample(assigned, m, seed); const now = new Date().toISOString();
  for (let i = 0; i < pick.length; i += 400) {
    const chunk = pick.slice(i, i + 400);
    await adapter.executeRun(`UPDATE edge SET t_invalid = ? WHERE rowid IN (${chunk.map(() => '?').join(',')})`, [now, ...chunk]);
  }
  const cpu0 = process.cpuUsage(); const p0 = performance.now();
  const res = await core.clusterStore(adapter, { incrementalOnly: true, storeKey: arg('db') });
  const wall = performance.now() - p0; const cpu = process.cpuUsage(cpu0);
  evt({ ev: 'seed_done', m, unassigned_by_harness: pick.length, wall_ms: +wall.toFixed(0), cpu_s: +((cpu.user + cpu.system) / 1e6).toFixed(2),
    incremental_joined: res.incremental_joined ?? null, admission: res.admission ?? null });
  process.exit(0);
}

/** signals: replay K6 signals S1/S2/S4 off the copy (read-only). */
async function childSignals() {
  const { core, createStoreAdapter } = await loadLibs();
  const adapter = await createStoreAdapter({ dbPath: refuseLive(arg('db')), readonly: true });
  const eps = (await adapter.executeAll(`SELECT n.t_created AS t FROM node n WHERE ${core.CLUSTER_ELIGIBLE_SQL} ORDER BY n.t_created`)).rows.map((r) => Date.parse(r.t)).filter(Number.isFinite);
  const comm = (await adapter.executeAll(
    `SELECT json_extract(meta,'$.member_count') AS mc, t_created FROM node WHERE kind='community' AND t_invalid IS NULL
     AND (json_extract(meta,'$.cluster_scope.kind') IS NULL OR json_extract(meta,'$.cluster_scope.kind')='global')`)).rows;
  const total = comm.reduce((a, r) => a + (r.mc ?? 0), 0); const largest = Math.max(0, ...comm.map((r) => r.mc ?? 0));
  const lastPass = comm.map((r) => Date.parse(r.t_created)).filter(Number.isFinite).sort((a, b) => a - b).pop() ?? null;
  const HOUR = 3600e3; const t0 = eps[0]; const t1 = eps[eps.length - 1];
  const out = { episodes: eps.length, first: new Date(t0).toISOString(), last: new Date(t1).toISOString(), span_days: +((t1 - t0) / 86400e3).toFixed(1),
    s4_now: { largest, total_clustered: total, ratio: total ? +(largest / total).toFixed(4) : null, fires: total ? largest / total > 0.5 : false },
    live_global_partition_stamped: lastPass ? new Date(lastPass).toISOString() : null };
  // S2 replay: a full pass runs whenever N_now/N_ledger >= 1.25 and >= cooldown since the last, hourly evaluation.
  for (const cooldownH of [6, 24]) {
    let ledgerN = null; let lastFire = -Infinity; const fires = []; let j = 0;
    for (let t = t0; t <= t1; t += HOUR) {
      while (j < eps.length && eps[j] <= t) j++;
      if (ledgerN === null) { fires.push({ t, signal: 'S1', n: j }); ledgerN = j; lastFire = t; continue; }
      if (j / ledgerN >= 1.25 && (t - lastFire) / HOUR >= cooldownH) { fires.push({ t, signal: 'S2', n: j }); ledgerN = j; lastFire = t; }
    }
    const s2 = fires.filter((f) => f.signal === 'S2');
    out[`s2_replay_cooldown_${cooldownH}h`] = { s1_fires: 1, s2_fires: s2.length, s2_per_week: +(s2.length / (out.span_days / 7)).toFixed(2),
      first_s2: s2[0] ? new Date(s2[0].t).toISOString() : null, last_s2: s2.length ? new Date(s2[s2.length - 1].t).toISOString() : null,
      s2_at_n: s2.map((f) => f.n) };
  }
  out.s3 = 'UNMEASURABLE: needs per-pass admission history (rejected_near_miss share, seeding-exhausted) persisted by the K2 cluster-pass-ledger, which does not exist yet';
  evt({ ev: 'signals_done', ...out });
  process.exit(0);
}

// ───────────────────────────── orchestrators ───────────────────────────────

function runChild(role, extra, { timed = false } = {}) {
  const args = [SELF, role, ...extra, '--core-dist', distPaths().core, '--adapter-dist', distPaths().adapter];
  const cmd = timed ? '/usr/bin/time' : process.execPath;
  const full = timed ? ['-l', process.execPath, ...args] : args;
  return spawn(cmd, full, { stdio: ['ignore', 'pipe', 'pipe'] });
}
function collect(child) {
  const o = { events: [], stderr: '', on: null }; let buf = '';
  child.stdout.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (line.startsWith('K7EVT ')) { try { const e = JSON.parse(line.slice(6)); o.events.push(e); if (o.on) o.on(e); } catch { /* partial line */ } }
    }
  });
  child.stderr.on('data', (d) => { o.stderr += d; });
  o.done = new Promise((res) => child.on('close', (code, sig) => res({ code, sig })));
  return o;
}
const evOf = (o, name) => o.events.find((e) => e.ev === name);

async function cmdPass() {
  const db = refuseLive(arg('db')); const label = arg('label', 'pass');
  const target = Number(arg('load', '0')); const maxBurners = Number(arg('max-burners', '100'));
  const hardMs = Number(arg('hard-timeout-ms', '3000000'));
  const before = { uptime: execFileSync('uptime', { encoding: 'utf8' }).trim(), load1: load1() };
  const burnersWanted = target > 0 ? Math.max(0, Math.min(maxBurners, Math.round(target - before.load1))) : 0;
  const burners = startBurners(burnersWanted, hardMs + 120000);
  const loadSamples = []; const sampler = setInterval(() => loadSamples.push(load1()), 15000);
  // Phase A: baseline writer latency on the idle copy (probe process exits before the pass starts).
  const bprobe = runChild('child-probe', ['--db', db]); const bo = collect(bprobe);
  for (let i = 0; i < 200 && !evOf(bo, 'probe_ready'); i++) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 6000)); bprobe.kill('SIGTERM'); await bo.done;
  // Phase B: the pass; the in-transaction writer probe is spawned when the pass's first in-tx write lands.
  const child = runChild('child-pass', ['--db', db], { timed: true }); const co = collect(child);
  let probe = null; let po = null;
  co.on = (e) => { if (e.ev === 'tx_first_write' && !probe) { probe = runChild('child-probe', ['--db', db]); po = collect(probe); } };
  const killer = setTimeout(() => child.kill('SIGKILL'), hardMs);
  const exit = await co.done; clearTimeout(killer);
  if (probe) { await new Promise((r) => setTimeout(r, 2000)); probe.kill('SIGTERM'); await po.done; }
  clearInterval(sampler); burners.forEach((b) => b.kill('SIGKILL'));
  await new Promise((r) => setTimeout(r, 1500));
  const after = { uptime: execFileSync('uptime', { encoding: 'utf8' }).trim(), load1: load1() };
  const ps = evOf(co, 'pass_start'); const pe = evOf(co, 'pass_end'); const pd = po ? evOf(po, 'probe_done') : null; const bd = evOf(bo, 'probe_done');
  const tl = parseTimeL(co.stderr);
  // Probe analysis: baseline = before pass_start; in-pass = [start,end]; in-tx = the dominant transaction window.
  const tx = pe?.transactions?.[0] ?? null; const samples = pd?.samples ?? [];
    const baseline = (bd?.samples ?? []).map((x) => x[1]);
  const inPass = samples.map((x) => x[1]);
  const inTx = tx ? samples.filter((s) => s[0] + s[1] >= tx.start_ms && s[0] <= tx.end_ms) : [];
  const errs = samples.filter((s) => s[2]);
  const row = {
    label, db, requested_load_target: target || null, burners_started: burnersWanted, exit,
    load_before: before, load_after: after,
    load_during: loadSamples.length ? { n: loadSamples.length, min: Math.min(...loadSamples), mean: +(loadSamples.reduce((a, b) => a + b, 0) / loadSamples.length).toFixed(1), max: Math.max(...loadSamples) } : null,
    eligible_n: ps?.eligible_n ?? null,
    wall_s: pe ? +(pe.wall_ms / 1000).toFixed(1) : null, cpu_s: pe ? +(pe.cpu_user_s + pe.cpu_sys_s).toFixed(1) : null,
    time_l: tl, peak_rss_mb: tl.max_rss_mb,
    exceeds_600s_child_timeout: pe ? pe.wall_ms > CHILD_TIMEOUT_S * 1000 : null,
    result: pe ? { full_pass: pe.full_pass, degraded: pe.degraded, guard_retries: pe.guard_retries, effective_threshold: pe.effective_threshold, clusters: pe.clusters, largest: pe.largest, largest_over_total: pe.largest_over_total, unclustered: pe.unclustered, calibration: pe.calibration } : null,
    materialize_tx: tx, write_lock_hold_s: tx ? +(tx.dur_ms / 1000).toFixed(2) : null,
    child_exit_epoch_ms: Date.now(), probe_total_samples: samples.length,
    probe_slowest: samples.slice().sort((a, b) => b[1] - a[1]).slice(0, 3),
    probe: { writer_process_separate: true, baseline_errors: bd?.errors ?? null, errors: pd?.errors ?? null, errors_sample: errs.slice(0, 3), inflight_at_stop_ms: pd?.inflight_ms ?? null,
      baseline_ms: summarize(baseline), during_tx_probe_all_ms: summarize(inPass), during_materialize_tx_ms: summarize(inTx.map((s) => s[1])) },
    burners_left_after: liveBurners(),
    child_stderr_tail: co.stderr.split("\n").slice(-40),
  };
  console.log(JSON.stringify(row));
  process.exit(row.burners_left_after === 0 ? 0 : 3);
}

async function cmdShape() { await simple('child-shape', ['--db', arg('db'), '--n', arg('n'), '--seed', arg('seed', '7')], 'shape_done'); }
async function cmdSeed() { await simple('child-seed', ['--db', arg('db'), '--m', arg('m'), '--seed', arg('seed', '7')], 'seed_done', true); }
async function cmdSignals() { await simple('child-signals', ['--db', arg('db')], 'signals_done'); }
async function simple(role, extra, name, timed = false) {
  refuseLive(arg('db'));
  const before = load1(); const c = runChild(role, extra, { timed }); const o = collect(c); const exit = await o.done;
  const out = { ...(evOf(o, name) ?? { error: 'no result event', stderr: o.stderr.slice(-600) }), exit, load_before: before, load_after: load1() };
  if (timed) out.time_l = parseTimeL(o.stderr);
  console.log(JSON.stringify(out));
  process.exit(exit.code === 0 ? 0 : 1);
}

// ───────────────────────────── self-check ──────────────────────────────────

function selfCheck() {
  let failed = 0;
  const ok = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`); if (!cond) failed++; };
  const throws = (f) => { try { f(); return false; } catch { return true; } };
  // 13dfb827 AC-MEAS.3: the live store (and its -wal/-shm) can never be opened; a copy carries its -wal.
  ok('13dfb827 AC-MEAS.3 refuses ~/.memory/memory.db', throws(() => refuseLive(path.join(os.homedir(), '.memory/memory.db'))));
  ok('13dfb827 AC-MEAS.3 refuses ~/.memory/memory.db-wal', throws(() => refuseLive(path.join(os.homedir(), '.memory/memory.db-wal'))));
  ok('13dfb827 AC-MEAS.3 accepts a scratch path', !throws(() => refuseLive('/tmp/k7/copy.db')));
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'k7-selfcheck-'));
  fs.writeFileSync(path.join(d, 'a.db'), 'db'); fs.writeFileSync(path.join(d, 'a.db-wal'), 'wal');
  const c = copyStore(path.join(d, 'a.db'), path.join(d, 'b.db'));
  ok('13dfb827 AC-MEAS.3 copyStore carries the -wal', c.wal_copied && fs.readFileSync(path.join(d, 'b.db-wal'), 'utf8') === 'wal');
  fs.rmSync(d, { recursive: true, force: true });
  // 13dfb827 AC-MEAS.1: the N=6k/16k shaping is reproducible, and the table statistics are right.
  const items = Array.from({ length: 1000 }, (_, i) => i);
  const s1 = seededSample(items, 100, 7); const s2 = seededSample(items, 100, 7); const s3 = seededSample(items, 100, 8);
  ok('13dfb827 AC-MEAS.1 seeded sample is deterministic', JSON.stringify(s1) === JSON.stringify(s2));
  ok('13dfb827 AC-MEAS.1 different seed differs', JSON.stringify(s1) !== JSON.stringify(s3));
  ok('13dfb827 AC-MEAS.1 sample is distinct and the right size', new Set(s1).size === 100);
  const seq = Array.from({ length: 100 }, (_, i) => i + 1);
  ok('13dfb827 AC-MEAS.1 percentile nearest-rank p99/p50', percentile(seq, 99) === 99 && percentile(seq, 50) === 50 && percentile([], 50) === null);
  const t = parseTimeL('      212.55 real       150.01 user        3.20 sys\n 912345678  maximum resident set size\n');
  ok('13dfb827 AC-MEAS.1 time -l parser', t.real_s === 212.55 && t.user_s === 150.01 && t.max_rss_mb === 870.1);
  // 13dfb827 AC-MEAS.2: the verdict boundary is the ticket's 60% of 600 s.
  ok('13dfb827 AC-MEAS.2 359s passes, 360s fails the 60% bound', verdict({ liveWallsS: [359], writeP99Ms: 1, writeBoundMs: 5 }).wallOk && !verdict({ liveWallsS: [360], writeP99Ms: 1, writeBoundMs: 5 }).wallOk);
  ok('13dfb827 AC-MEAS.2 timeout change satisfies the OR clause', verdict({ liveWallsS: [1012], writeP99Ms: 1, writeBoundMs: 5, timeoutChanged: true }).wallOk);
  ok('13dfb827 AC-MEAS.2 write bound is enforced', !verdict({ liveWallsS: [100], writeP99Ms: 9, writeBoundMs: 5 }).enable);
  console.log(failed ? `SELF-CHECK FAILED (${failed})` : 'SELF-CHECK OK');
  process.exit(failed ? 1 : 0);
}

// ───────────────────────────── dispatch ────────────────────────────────────

const cmd = process.argv[2];
if (process.argv.includes('--self-check')) selfCheck();
else if (cmd === 'copy') { console.log(JSON.stringify(copyStore(arg('src'), arg('dst')))); }
else if (cmd === 'shape') await cmdShape();
else if (cmd === 'pass') await cmdPass();
else if (cmd === 'seed') await cmdSeed();
else if (cmd === 'signals') await cmdSignals();
else if (cmd === 'verdict') { const rows = JSON.parse(fs.readFileSync(arg('rows'), 'utf8')); console.log(JSON.stringify(verdict({ ...rows, writeBoundMs: rows.writeBoundMs }), null, 2)); }
else if (cmd === 'child-pass') await childPass();
else if (cmd === 'child-probe') await childProbe();
else if (cmd === 'txprobe') await cmdTxProbe();
else if (cmd === 'child-txprobe') await childTxProbe();
else if (cmd === 'child-shape') await childShape();
else if (cmd === 'child-seed') await childSeed();
else if (cmd === 'child-signals') await childSignals();
else { console.error('usage: see header of tools/measure-full-pass-envelope.mjs'); process.exit(2); }
void sha256;
