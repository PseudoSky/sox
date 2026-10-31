// Tier-P canvas harness (NOT part of `nx test`). Usage, from apps/graph-explorer-web:
//   node src/canvas/perf/run.mjs            # all checks
//   GX_CHROME=/path/to/chrome node src/canvas/perf/run.mjs
//
// Builds the real GraphCanvas + sigma adapter into a scratch directory (never `dist/`), serves it from 127.0.0.1, drives
// Chrome (real GPU, ANGLE/Metal) over CDP with playwright-core and records:
//   1. 7aa7ca41 AC-G41: trace-derived frame rate (Tracing.start, DrawFrame events inside windows aligned to the trace with
//      console.timeStamp markers; the SPIKE-viz AC-G1 method) for FOUR scenarios, each stating exactly what it draws:
//        window5k-shipped      the real GraphCanvas, 5,000 nodes / 12,000 edges, shipped settings. LOD is forced to 0 above
//                              1,500 nodes and LOD 0 hides every edge not incident to the selection, so NO edges are drawn.
//        lod1500-hide-on-move  the real GraphCanvas on 1,500 nodes / 3,600 edges with the real camera -> lodFor -> `lod` loop,
//                              edges visible when still, dropped while the camera moves (shipped `hideEdgesOnMove: true`).
//        lod1500-edges-always  the same page with `hideEdgesOnMove: false`: edges are drawn in every frame at LOD 1-3.
//        adapter5k-edges-always sigma alone, all 12,000 edges visible in every frame (bypasses GraphCanvas and its render model).
//      Every sustained phase must hold median >= 30 fps AND p95 frame <= 33.3 ms.
//   2. 7aa7ca41 AC-G44: hover / leave costs the renderer no graph write and no full refresh (counts of apply, sigma refresh and
//      render calls against an idle baseline, real mouse input), plus selection cost and the focus-level label follow-up.
//   3. 7aa7ca41 AC-UI3: runRendererAdapterContract against the REAL sigma adapter in a real WebGL2 context.
//   4. Runtime facts the unit tests cannot see: stage background follows setTheme, and the built bundle carries no external URL.
// Derived numbers go to out/*.json (committed); full traces are git-ignored, a trimmed one is kept.
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { cpus, loadavg, tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';
import { chromium } from 'playwright-core';

const HERE = dirname(fileURLToPath(import.meta.url));
// GX_OUT redirects the json records (a red/diagnostic run must not overwrite the committed evidence); GX_PICKING=<n> loads the
// lod1500 page with sigma's `pickingDownSizingRatio: n` (unset = the shipped value, 1).
const OUT = process.env.GX_OUT ? resolve(process.env.GX_OUT) : resolve(HERE, 'out');
const PICKING = process.env.GX_PICKING ? Number(process.env.GX_PICKING) : null;
mkdirSync(OUT, { recursive: true });
const CHROME = process.env.GX_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const MIN_FPS = 30;
const MAX_P95_MS = 1000 / MIN_FPS;
const SUSTAIN_MS = 5000;
const failures = [];
const check = (ac, cond, msg) => {
  const line = `${cond ? 'PASS' : 'FAIL'} ${ac}: ${msg}`;
  console.log(line);
  if (!cond) failures.push(line);
};
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const r2 = (n) => (n === null || n === undefined ? null : +n.toFixed(2));
const record = (name, data) => writeFileSync(resolve(OUT, `${name}.json`), JSON.stringify(data, null, 2) + '\n');

if (!existsSync(CHROME)) {
  console.error(`Chrome not found at ${CHROME}; set GX_CHROME. AC-G41 then has only the computational proxy (GraphCanvas.spec.tsx).`);
  process.exit(2);
}

// ---- build into a scratch dir ------------------------------------------------------------------------------------
const scratch = mkdtempSync(join(tmpdir(), 'gx-canvas-perf-'));
process.env.GX_PERF_OUT = scratch;
await build({ configFile: resolve(HERE, 'vite.config.mjs'), logLevel: 'warn' });
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const server = createServer((req, res) => {
  const path = (req.url ?? '/').split('?')[0];
  const file = join(scratch, path === '/' ? 'index.html' : path);
  if (!file.startsWith(scratch) || !existsSync(file)) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

// ---- bundle hygiene (AC-G37 dist scan must stay clean once the canvas ships) --------------------------------------
const assetNames = existsSync(join(scratch, 'assets')) ? readdirSync(join(scratch, 'assets')) : [];
const jsText = assetNames.filter((n) => n.endsWith('.js')).map((n) => readFileSync(join(scratch, 'assets', n), 'utf8')).join('\n');
// Same URL shape and allowlist as scripts/scan-dist.ts (read from that file, not copied), applied to the harness bundle.
const URL_PATTERN = /(?:(?:https?|wss?):\/\/|(?<![\w:/.\\-])\/\/(?=[A-Za-z0-9-]+\.[A-Za-z0-9-]))[^\s"'`<>)\\\u0000-\u001f\u007f-\uffff]+/g;
const scanSrc = readFileSync(resolve(HERE, '../../../scripts/scan-dist.ts'), 'utf8');
const allowed = new Set([...scanSrc.matchAll(/\{ url: '([^']+)'/g)].map((m) => m[1]));
const externalUrls = [...new Set(jsText.replace(/https?:\\\//g, (m) => m.replace(/\\/g, '')).match(URL_PATTERN) ?? [])];
const unallowlisted = externalUrls.filter((u) => !allowed.has(u));

async function openPage(browser, query = '') {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const logs = [];
  page.on('console', (m) => logs.push(`${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => logs.push(`pageerror: ${e.message}`));
  await page.goto(base + query + (PICKING !== null && query.startsWith('?scenario=lod1500') ? `&picking=${PICKING}` : ''));
  await page.waitForFunction(() => window.__ready === true, null, { timeout: 90000 });
  return { page, logs };
}
const glInfo = (page) => page.evaluate(() => {
  const gl = document.createElement('canvas').getContext('webgl2');
  if (!gl) return { webgl2: false };
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return { webgl2: true, renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) };
});

const load = { loadavg: loadavg().map((x) => +x.toFixed(1)), cpus: cpus().length };
console.log(`host load: ${JSON.stringify(load)} (shared dev box; fps below is measured UNDER this load)`);
// Power state is part of the evidence: below ~20% battery Chrome's Energy Saver caps every page, whatever it draws, at 30 fps.
// Measured 2026-10-29 on this box at 6% battery: an EMPTY page's requestAnimationFrame ran at 27.8-30 fps by default and at
// 56.6 fps with --disable-frame-rate-limit (vsync stays on; the flag only removes that cap).
let power = 'unknown (not macOS or pmset unavailable)';
try {
  power = execFileSync('pmset', ['-g', 'batt'], { encoding: 'utf8' }).split('\n').slice(0, 2).join(' | ').replace(/\s+/g, ' ').trim();
} catch (error) {
  console.warn(`power state unavailable: ${error instanceof Error ? error.message : String(error)}`);
}
console.log(`power: ${power}`);
const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-frame-rate-limit'] });

// ---- one AC-G41 scenario -------------------------------------------------------------------------------------------
const SCENARIOS = [
  {
    id: 'window5k-shipped',
    query: '?scenario=window5k',
    description: 'Real GraphCanvas on the 5,000-node / 12,000-edge window with shipped settings.',
    measures: 'Frame rate of sigma drawing 5,000 nodes and hulls with NO edges: lodFor forces LOD 0 above 1,500 visible nodes and the LOD-0 render model hides every edge that is not incident to the selection. This is what the shipped app draws for a window this size; it says nothing about edge cost.',
    input: true,
  },
  {
    id: 'lod1500-hide-on-move',
    query: '?scenario=lod1500',
    description: 'Real GraphCanvas on a 1,500-node / 3,600-edge window, real camera -> lodFor -> lod loop, shipped hideEdgesOnMove:true.',
    measures: 'Frame rate at LOD 1, 2 and 3 with edges visible when the camera is still and dropped by sigma while it moves (the shipped behaviour), including the React re-renders, label passes and arrow/edge deltas that a LOD change causes mid-zoom. Also the hover and selection costs.',
    lod: true,
    interactions: true,
  },
  {
    id: 'lod1500-edges-always',
    query: '?scenario=lod1500&edgesOnMove=1',
    description: 'The same page with hideEdgesOnMove:false.',
    measures: 'Frame rate at LOD 1, 2 and 3 with every edge drawn in every frame of a pan / zoom (3,600 edges plus nodes, hulls and the LOD-driven label / arrow work).',
    lod: true,
  },
  {
    id: 'adapter5k-edges-always',
    query: '?scenario=adapter5k&edgesOnMove=1',
    description: 'sigma adapter alone, 5,000 nodes and all 12,000 edges visible, hideEdgesOnMove:false. BYPASSES GraphCanvas and its render model.',
    measures: 'Frame rate of sigma itself with 12,000 edges drawn in every frame. It answers "could the 5k window hold the criterion if edges were shown", which the shipped render model never asks of it.',
  },
];

// DrawFrame and console.timeStamp live in these two categories; the layer-tree snapshots that the .frame category also carries
// weigh ~200 KB per frame (hundreds of MB for a 5,000-node run) and are excluded so the trace stays parseable.
const FRAME_CATEGORIES = ['devtools.timeline', 'disabled-by-default-devtools.timeline.frame', '-disabled-by-default-devtools.timeline.frame.layer*'];
const trimmedTraces = {};
const scenarioResults = [];
let interactionResults = null;
let hostGl = null;

async function runScenario(sc) {
  console.log(`--- scenario ${sc.id}: ${sc.description}`);
  const { page, logs } = await openPage(browser, sc.query);
  const gl = await glInfo(page);
  hostGl ??= gl;
  const counts = await page.evaluate(() => window.__gx.counts());
  const hideEdgesOnMove = await page.evaluate(() => window.__gx.hideEdgesOnMove);
  const cam = () => page.evaluate(() => window.__gx.adapter.getCamera());
  const setCam = (c) => page.evaluate((c) => window.__gx.adapter.setCamera(c, { animate: false }), c);
  const snap = () => page.evaluate(() => window.__gx.snapshot());
  const lodNow = () => page.evaluate(() => window.__gx.lod);
  await page.waitForTimeout(1500);
  const drawn = await page.evaluate(() => window.__gx.adapter.nodePositions().size);
  check('AC-G41', drawn === counts.nodes, `${sc.id}: the sigma adapter holds ${drawn} of ${counts.nodes} nodes (${JSON.stringify(gl)})`);
  const visibleEdgesAtRest = await page.evaluate(() => window.__gx.visibleEdges());
  const lodAtStart = await lodNow();
  console.log(`    ${counts.nodes} nodes / ${counts.edges} edges, LOD L${lodAtStart} at ratio 1, edges visible at rest: ${visibleEdgesAtRest}, hideEdgesOnMove: ${hideEdgesOnMove}`);
  if (sc.id === 'window5k-shipped') check('AC-G41', visibleEdgesAtRest === 0, `${sc.id}: confirmed - the shipped 5k window draws ${visibleEdgesAtRest} edges (LOD 0 hides them), so its fps is a no-edge number`);
  else check('AC-G41', visibleEdgesAtRest >= counts.edges * 0.99, `${sc.id}: ${visibleEdgesAtRest} of ${counts.edges} edges are visible at rest`);

  await page.evaluate(() => {
    window.__raf = [];
    const tick = (t) => { window.__raf.push(t); window.__rafId = requestAnimationFrame(tick); };
    window.__rafId = requestAnimationFrame(tick);
  });
  await browser.startTracing(page, { categories: FRAME_CATEGORIES, screenshots: false });
  const phases = [];
  const mark = (label) => page.evaluate((l) => { console.timeStamp(l); return performance.now(); }, label);
  const phase = async (name, fn) => {
    const before = await snap();
    const t0 = await mark(`g41:${name}:start`);
    const extra = await fn();
    const t1 = await mark(`g41:${name}:end`);
    const after = await snap();
    const delta = Object.fromEntries(Object.keys(after).map((k) => [k, +(after[k] - before[k]).toFixed(1)]));
    phases.push({ name, t0, t1, extra: { ...extra, lodAtEnd: await lodNow(), counters: delta } });
  };
  const sustained = (name, ms, { baseRatio = 1, zoom = false } = {}) => phase(name, async () => {
    await setCam({ x: 0.5, y: 0.5, ratio: baseRatio, angle: 0 });
    await page.waitForTimeout(700); // let the throttled camera mirror and the lod prop settle before timing
    return page.evaluate(({ ms, zoom }) => new Promise((res) => {
      const a = window.__gx.adapter; const b = a.getCamera(); const t0 = performance.now();
      const step = (t) => {
        const k = (t - t0) / ms;
        if (k >= 1) { a.setCamera(b, { animate: false }); res({ base: b }); return; }
        a.setCamera({ x: b.x + Math.sin(k * 12) * 0.15, y: b.y + Math.cos(k * 12) * 0.15, ratio: zoom ? b.ratio * (0.25 + 0.75 * (0.5 + 0.5 * Math.sin(k * 10))) : b.ratio, angle: 0 }, { animate: false });
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }), { ms, zoom });
  });

  const cx = 700; const cy = 450;
  if (sc.input) {
    await phase('input-pan', async () => {
      const before = await cam();
      await page.mouse.move(cx, cy); await page.mouse.down();
      for (let i = 0; i < 150; i++) { await page.mouse.move(cx + Math.sin(i / 25) * 250, cy + Math.cos(i / 25) * 150); await page.waitForTimeout(8); }
      await page.mouse.up();
      return { before, after: await cam() };
    });
    await phase('input-zoom', async () => {
      const before = await cam();
      await page.mouse.move(cx, cy);
      for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, -120); await page.waitForTimeout(30); }
      for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, 120); await page.waitForTimeout(30); }
      await page.waitForTimeout(400);
      return { before, after: await cam() };
    });
  }
  if (sc.lod) {
    await sustained('sustained-pan-lod1', SUSTAIN_MS, { baseRatio: 1 });
    await sustained('sustained-pan-lod2', SUSTAIN_MS, { baseRatio: 0.5 });
    await sustained('sustained-pan-lod3', SUSTAIN_MS, { baseRatio: 0.2 });
    await sustained('sustained-zoom-lod1-to-3', SUSTAIN_MS, { baseRatio: 1, zoom: true });
  } else {
    await sustained('sustained-pan', SUSTAIN_MS);
    await sustained('sustained-zoom', SUSTAIN_MS, { zoom: true });
  }
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await sustained('sustained-zoom-cpu4x', SUSTAIN_MS, { baseRatio: 1, zoom: true });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });

  const traceBuf = await browser.stopTracing();
  writeFileSync(resolve(OUT, `ac-g41.${sc.id}.trace.json`), traceBuf);
  const events = JSON.parse(traceBuf.toString()).traceEvents;
  const raf = await page.evaluate(() => { cancelAnimationFrame(window.__rafId); return window.__raf; });
  const stamp = (label) => events.find((e) => e.name === 'TimeStamp' && e.args?.data?.message === label)?.ts;
  const draw = events.filter((e) => e.name === 'DrawFrame' && e.ph !== 'M').map((e) => e.ts).sort((a, b) => a - b);
  const perPhase = phases.map((p) => {
    const a = stamp(`g41:${p.name}:start`); const b = stamp(`g41:${p.name}:end`);
    const f = a && b ? draw.filter((t) => t >= a && t <= b) : [];
    const d = []; for (let i = 1; i < f.length; i++) d.push((f[i] - f[i - 1]) / 1000);
    const r = raf.filter((t) => t >= p.t0 && t <= p.t1); const rd = []; for (let i = 1; i < r.length; i++) rd.push(r[i] - r[i - 1]);
    return { phase: p.name, ms: +(p.t1 - p.t0).toFixed(0), aligned: !!(a && b), frames: f.length, frameIntervals: d, medianFrameMs: d.length ? r2(median(d)) : null, p95FrameMs: d.length ? r2(pct(d, 0.95)) : null, p99FrameMs: d.length ? r2(pct(d, 0.99)) : null, medianFps: d.length ? +(1000 / median(d)).toFixed(1) : null, rafMedianFps: rd.length ? +(1000 / median(rd)).toFixed(1) : null, extra: p.extra };
  });
  trimmedTraces[sc.id] = { drawFrameTs: draw, marks: Object.fromEntries(phases.flatMap((p) => [`g41:${p.name}:start`, `g41:${p.name}:end`].map((l) => [l, stamp(l) ?? null]))) };

  const sus = perPhase.filter((p) => p.phase.startsWith('sustained') && !p.phase.includes('cpu4x'));
  const susAll = sus.flatMap((p) => p.frameIntervals);
  const moved = (p) => p.extra && p.extra.before && (p.extra.before.x !== p.extra.after.x || p.extra.before.y !== p.extra.after.y || p.extra.before.ratio !== p.extra.after.ratio);
  check('AC-G41', perPhase.every((p) => p.aligned), `${sc.id}: every phase aligned to the trace via console.timeStamp markers`);
  for (const p of sus) {
    const enough = p.frames >= 0.85 * MIN_FPS * (p.ms / 1000);
    check('AC-G41', enough && (p.medianFps ?? 0) >= MIN_FPS && (p.rafMedianFps ?? 0) >= MIN_FPS && (p.p95FrameMs ?? Infinity) <= MAX_P95_MS,
      `${sc.id} ${p.phase}: trace median ${p.medianFps} fps (median frame ${p.medianFrameMs} ms), p95 frame ${p.p95FrameMs} ms (<= ${MAX_P95_MS.toFixed(1)}), p99 ${p.p99FrameMs} ms, in-page rAF ${p.rafMedianFps} fps, ${p.frames} frames in ${p.ms} ms, LOD L${p.extra.lodAtEnd}, ${p.extra.counters.apply} apply / ${p.extra.counters.updateNodes} node updates / ${p.extra.counters.lodChanges} LOD changes during the window`);
  }
  for (const p of perPhase.filter((x) => x.phase.startsWith('input'))) {
    check('AC-G41', moved(p), `${sc.id} ${p.phase}: sigma's own ${p.phase.includes('pan') ? 'drag' : 'wheel'} captors moved the camera through real CDP input (${JSON.stringify(p.extra.before)} -> ${JSON.stringify(p.extra.after)}); ${p.medianFps} fps, p95 ${p.p95FrameMs} ms (cadence is CDP round-trip bound, informational)`);
  }
  const thr = perPhase.find((p) => p.phase === 'sustained-zoom-cpu4x');
  check('AC-G41', (thr.medianFps ?? 0) >= MIN_FPS && (thr.p95FrameMs ?? Infinity) <= MAX_P95_MS, `${sc.id} headroom probe at 4x CPU throttle: trace median ${thr.medianFps} fps, p95 frame ${thr.p95FrameMs} ms (>= ${MIN_FPS} fps, p95 <= ${MAX_P95_MS.toFixed(1)} ms)`);
  check('AC-G41', !logs.some((l) => l.startsWith('error:') || l.startsWith('pageerror:')), `${sc.id}: no console errors during the run (${logs.length} console lines${logs.length ? `: ${JSON.stringify(logs)}` : ''})`);

  const result = {
    id: sc.id, description: sc.description, measures: sc.measures, query: sc.query, fixture: counts, hideEdgesOnMove,
    lodAtRatio1: lodAtStart, edgesVisibleAtRest: visibleEdgesAtRest,
    edgesDrawnWhileMoving: hideEdgesOnMove ? 0 : visibleEdgesAtRest,
    medianFpsSustained: susAll.length ? +(1000 / median(susAll)).toFixed(1) : null, medianFrameMs: susAll.length ? r2(median(susAll)) : null, p95FrameMs: susAll.length ? r2(pct(susAll, 0.95)) : null,
    phases: perPhase.map(({ frameIntervals, ...rest }) => rest),
  };
  scenarioResults.push(result);

  if (sc.interactions) interactionResults = await runInteractions(page, sc, snap, setCam);
  void interactionResults;
  if (sc.id === 'window5k-shipped') await runtimeFacts(page, setCam);
  await page.close();
}

// ---- AC-G44 / AC-UI6: hover, selection and focus-level labels with real input on the lod1500 page -----------------
// 736d9428 red -> green (lod1500 page, LOD 1, dpr 1, 60 arbitrary node centres, sigma.getHitAtPosition):
//   pickingDownSizingRatio 2 (sigma default): getHitAtPosition 19/60 (0.317), real hover 20/60 (0.333), real click 19/60 (0.317) -> FAIL (>= 0.9 required)
//   pickingDownSizingRatio 1 (shipped):       getHitAtPosition 57/60 (0.95), real hover 58/60 (0.967), real click 58/60 (0.967) -> PASS
// Reproduce the red run: GX_ONLY=lod1500-hide-on-move GX_PICKING=2 GX_OUT=<scratch dir> node src/canvas/perf/run.mjs
const SAMPLE = 60;
const HIT_RATE_MIN = 0.9;
const CLICK_SETTLE_MS = 360;
async function runInteractions(page, sc, snap, setCam) {
  console.log(`--- interactions on ${sc.id}`);
  const out = {};
  await setCam({ x: 0.5, y: 0.5, ratio: 1, angle: 0 });
  await page.waitForTimeout(700);
  const stage = await page.evaluate(() => { const r = document.querySelector('.gx-canvas__stage').getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; });
  const targets = await page.evaluate(() => {
    const a = window.__gx.adapter; const r = document.querySelector('.gx-canvas__stage').getBoundingClientRect();
    const kept = [];
    for (const [id, p] of a.nodePositions()) {
      const c = a.graphToClient(p);
      if (c.x < r.left + 60 || c.x > r.right - 60 || c.y < r.top + 60 || c.y > r.bottom - 60) continue;
      if (kept.some((k) => Math.hypot(k.x - c.x, k.y - c.y) < 40)) continue;
      kept.push({ id, x: c.x, y: c.y });
      if (kept.length >= 150) break;
    }
    return kept;
  });
  check('AC-G44', targets.length >= 60, `interactions: ${targets.length} well-separated candidate nodes found in the viewport (need >= 60)`);
  const park = { x: stage.left + 4, y: stage.top + 4 };
  const diff = (a, b) => Object.fromEntries(Object.keys(b).map((k) => [k, +(b[k] - a[k]).toFixed(2)]));

  // idle baseline: the mouse sits on empty stage, nothing is asked of the canvas
  await page.mouse.move(park.x, park.y);
  await page.waitForTimeout(500);
  const idle0 = await snap(); await page.waitForTimeout(1500); const idle1 = await snap();
  out.idleBaseline1500ms = diff(idle0, idle1);

  // hover: enter and leave EVERY arbitrary target with real mouse moves. No candidate is pre-screened and none is retried:
  // 736d9428 was a picking framebuffer at 1/2 resolution that answered null for ~2 of 3 aimed centres, and the earlier loop
  // (try candidates until 30 landed) hid it. The first GOAL targets in viewport order are the sample; the hit rate is over all of them.
  const sample = targets.slice(0, SAMPLE);
  const hitOf = (t) => page.evaluate(([x, y]) => window.__gx.hitAt({ x, y }), [t.x - stage.left, t.y - stage.top]);
  // sigma's own picking read at every aimed centre (what getHitAtPosition resolves, before any event plumbing)
  let pickHits = 0; let pickNull = 0; let pickOther = 0;
  for (const t of sample) {
    const hit = await hitOf(t);
    if (hit === null) pickNull++;
    else if (hit.kind === 'node' && hit.key === t.id) pickHits++;
    else pickOther++;
  }
  out.picking = { ratioParam: PICKING ?? 'shipped (1)', lod: await page.evaluate(() => window.__gx.lod), dpr: await page.evaluate(() => window.devicePixelRatio), aimed: sample.length, resolvedToThatNode: pickHits, resolvedNull: pickNull, resolvedAnotherNode: pickOther, hitRate: +(pickHits / sample.length).toFixed(3) };
  check('AC-G44', sample.length >= 60, `picking: ${sample.length} arbitrary node centres aimed at (need >= 60), none pre-screened`);
  check('AC-G44', out.picking.lod === 1 && out.picking.dpr === 1, `picking: measured at LOD ${out.picking.lod}, devicePixelRatio ${out.picking.dpr} (need LOD 1, dpr 1)`);
  check('AC-G44', out.picking.hitRate >= HIT_RATE_MIN, `picking: sigma.getHitAtPosition returned the aimed node at ${pickHits} of ${sample.length} centres (hit rate ${out.picking.hitRate}; ${pickNull} null, ${pickOther} another node; need >= ${HIT_RATE_MIN}; pickingDownSizingRatio ${PICKING ?? 1})`);

  let tooltips = 0;
  const landed = [];
  const h0 = await snap();
  for (const t of sample) {
    const before = (await snap()).hover;
    await page.mouse.move(t.x - 7, t.y - 7);
    await page.mouse.move(t.x, t.y, { steps: 4 });
    await page.waitForTimeout(170);
    if ((await snap()).hover > before) {
      landed.push(t);
      if (await page.locator('[data-testid=node-tooltip]').count() > 0) tooltips++;
    }
    await page.mouse.move(park.x, park.y);
    await page.waitForTimeout(60);
  }
  await page.waitForTimeout(300);
  const h1 = await snap();
  out.hover = { aimed: sample.length, landed: landed.length, hitRate: +(landed.length / sample.length).toFixed(3), tooltipsShown: tooltips, counters: diff(h0, h1) };
  const hd = out.hover.counters;
  check('AC-G44', out.hover.hitRate >= HIT_RATE_MIN, `hover: ${landed.length} of ${sample.length} aimed node centres registered a sigma hover through real mouse input (hit rate ${out.hover.hitRate}, need >= ${HIT_RATE_MIN}), ${hd.hover} hover events reached the canvas, ${tooltips} tooltips appeared`);
  check('AC-G44', hd.apply === 0, `hover/leave over ${landed.length} nodes caused ${hd.apply} graph applies on the real sigma adapter (baseline idle: ${out.idleBaseline1500ms.apply}); the whole graph is not redrawn`);
  check('AC-G44', hd.refresh === 0 && hd.addNodes === 0 && hd.updateNodes === 0, `hover/leave caused ${hd.refresh} full sigma refresh() calls and ${hd.addNodes + hd.updateNodes} node writes (idle baseline: ${out.idleBaseline1500ms.refresh} / ${out.idleBaseline1500ms.updateNodes})`);
  check('AC-G44', hd.render <= out.idleBaseline1500ms.render + 6 * hd.hover, `hover/leave caused ${hd.render} sigma renders over ${hd.hover} hover events (idle baseline ${out.idleBaseline1500ms.render} per 1.5 s; bound: baseline + 6 per hover event)`);
  check('AC-G44', tooltips >= Math.floor(landed.length * 0.9), `hover: ${tooltips} of ${landed.length} registered hovers showed the tooltip (the pipeline sigma -> HoverController -> NodeTooltip works in a real browser)`);

  // selection: click the same arbitrary nodes; each selection is one delta, never a full refresh. sigma holds `clickNode` for
  // its double-click timeout (see CLICK_SETTLE_MS), so each click waits that long after mouse up before it is judged.
  const s0 = await snap();
  let clicked = 0;
  for (const t of sample) {
    const before = (await snap()).select;
    await page.mouse.move(t.x - 7, t.y - 7);
    await page.mouse.move(t.x, t.y, { steps: 4 });
    await page.waitForTimeout(120); // sigma resolves the node under the pointer from the last move
    await page.mouse.down(); await page.mouse.up();
    await page.waitForTimeout(CLICK_SETTLE_MS);
    if ((await snap()).select > before) clicked++;
  }
  await page.mouse.click(park.x, park.y); await page.waitForTimeout(300);
  const s1 = await snap();
  const latencies = await page.evaluate(() => window.__gx.selectLatencies());
  out.selection = { aimed: sample.length, selected: clicked, hitRate: +(clicked / sample.length).toFixed(3), counters: diff(s0, s1), selectToRenderMs: latencies.length ? { n: latencies.length, median: r2(median(latencies)), p95: r2(pct(latencies, 0.95)), max: r2(Math.max(...latencies)) } : null };
  const sd = out.selection.counters;
  check('AC-G44', out.selection.hitRate >= HIT_RATE_MIN, `selection: ${clicked} of ${sample.length} real clicks on aimed node centres selected a node (hit rate ${out.selection.hitRate}, need >= ${HIT_RATE_MIN}; ${CLICK_SETTLE_MS} ms after mouse up)`);
  check('AC-G44', sd.refresh === 0, `selection caused ${sd.refresh} full sigma refresh() calls`);
  check('AC-G44', sd.apply >= sd.select && sd.apply <= 2 * sample.length + 2, `selection: ${sd.apply} applies for ${sd.select} selections + 1 deselect (${sd.updateNodes} node updates in total, ${r2(sd.applyMs)} ms inside adapter.apply)`);
  if (out.selection.selectToRenderMs) console.log(`    select -> next sigma render: ${JSON.stringify(out.selection.selectToRenderMs)} ms`);

  // focus-level labels follow the camera (M1) in a real renderer
  const labelProbe = async (x, y) => {
    await setCam({ x, y, ratio: 0.15, angle: 0 });
    await page.waitForTimeout(600);
    return page.evaluate(() => {
      const a = window.__gx.adapter; const r = document.querySelector('.gx-canvas__stage').getBoundingClientRect();
      const ids = window.__gx.labelled(); const pos = a.nodePositions();
      const outside = ids.filter((id) => { const c = a.graphToClient(pos.get(id)); return c.x < r.left || c.x > r.right || c.y < r.top || c.y > r.bottom; });
      return { lod: window.__gx.lod, labelled: ids.length, outside: outside.length, ids };
    });
  };
  const A = await labelProbe(0.3, 0.3);
  const B = await labelProbe(0.7, 0.7);
  const fresh = B.ids.filter((id) => !A.ids.includes(id)).length;
  out.focusLabels = { atA: { lod: A.lod, labelled: A.labelled, outsideViewport: A.outside }, atB: { lod: B.lod, labelled: B.labelled, outsideViewport: B.outside, notLabelledAtA: fresh } };
  check('AC-UI6', A.lod === 3 && B.lod === 3, `focus labels: both probes ran at LOD ${A.lod} / ${B.lod} (derived from the real camera mirror)`);
  check('AC-G43', A.labelled > 0 && A.labelled <= 150 && B.labelled > 0 && B.labelled <= 150, `focus labels: ${A.labelled} then ${B.labelled} labelled nodes (<= 150)`);
  check('AC-G43', A.outside === 0 && B.outside === 0 && fresh > 0, `focus labels follow the camera in real sigma: ${B.outside} labelled nodes outside the viewport after the pan, ${fresh} nodes newly labelled that were not at the first position`);
  // Known limitation, measured not asserted: at LOD 0 non-meta nodes are drawn at size max(2, size/2), so a 2 px node is mostly
  // unpickable even at full-resolution picking. Design decision (size floor vs CPU nearest-node fallback) is routed separately.
  await setCam({ x: 0.5, y: 0.5, ratio: 2.5, angle: 0 });
  await page.waitForTimeout(900);
  const lod0 = await page.evaluate(() => {
    const a = window.__gx.adapter; const r = document.querySelector('.gx-canvas__stage').getBoundingClientRect();
    const kept = [];
    for (const [id, p] of a.nodePositions()) {
      const c = a.graphToClient(p);
      if (c.x < r.left + 20 || c.x > r.right - 20 || c.y < r.top + 20 || c.y > r.bottom - 20) continue;
      if (kept.some((k) => Math.hypot(k.x - c.x, k.y - c.y) < 12)) continue;
      kept.push({ id, x: c.x - r.left, y: c.y - r.top });
      if (kept.length >= 150) break;
    }
    let hit = 0;
    for (const k of kept) { const h = window.__gx.hitAt({ x: k.x, y: k.y }); if (h !== null && h.kind === 'node' && h.key === k.id) hit++; }
    return { lod: window.__gx.lod, aimed: kept.length, resolvedToThatNode: hit };
  });
  out.knownLimitationLod0 = { ...lod0, hitRate: lod0.aimed ? +(lod0.resolvedToThatNode / lod0.aimed).toFixed(3) : null, dpr: 1, pickingDownSizingRatio: PICKING ?? 1, note: 'size-2 floor at LOD 0 (render-model.ts); not asserted, tracked as a design decision' };
  check('AC-G44', lod0.lod === 0 && lod0.aimed >= 60, `LOD-0 limitation probe ran at LOD ${lod0.lod} with ${lod0.aimed} aimed nodes: ${lod0.resolvedToThatNode} resolved (hit rate ${out.knownLimitationLod0.hitRate}); recorded, not asserted`);
  await setCam({ x: 0.5, y: 0.5, ratio: 1, angle: 0 });
  await page.waitForTimeout(500);
  record('ac-g44', {
    ac: '7aa7ca41 AC-G44 / AC-UI6 / AC-G43', method: 'Real mouse input over CDP on the real GraphCanvas + sigma adapter in Chrome; counters are the adapter\'s apply() calls and sigma\'s own refresh / scheduleRender / afterRender, tallied in entry.tsx',
    host: { ...load, power }, scenario: sc.id, fixture: { nodes: 1500, edges: 3600 }, ...out,
  });
  return out;
}

// ---- runtime facts on the shipped 5k page ----------------------------------------------------------------------------
async function runtimeFacts(page, setCam) {
  const runtime = {};
  const pixel = async (x, y) => {
    const png = (await page.screenshot({ clip: { x, y, width: 1, height: 1 } })).toString('base64');
    return page.evaluate(async (b64) => {
      const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
      const c = new OffscreenCanvas(1, 1); const g = c.getContext('2d'); g.drawImage(bmp, 0, 0);
      return Array.from(g.getImageData(0, 0, 1, 1).data.slice(0, 3));
    }, png);
  };
  await setCam({ x: 0.5, y: 0.5, ratio: 1, angle: 0 });
  await page.waitForTimeout(400);
  runtime.lightCorner = await pixel(2, 2);
  await page.evaluate(() => { const a = window.__gx.adapter; a.setTheme({ ...{ bg: '#0f1419', text: '#e6e9ee', edge: '#6b7787', focus: '#8ab4f8' }, palette: ['#5aa9f0'] }); });
  await page.waitForTimeout(400);
  runtime.darkCorner = await pixel(2, 2);
  check('AC-UI3', JSON.stringify(runtime.lightCorner) !== JSON.stringify(runtime.darkCorner) && runtime.darkCorner[0] < 40, `setTheme repaints the stage background without a camera move (light ${JSON.stringify(runtime.lightCorner)} -> dark ${JSON.stringify(runtime.darkCorner)})`);
  record('runtime-checks', { ...runtime, urlStringsInBundle: externalUrls, notInScanDistAllowlist: unallowlisted, bundleBytes: jsText.length, jsGzipBytes: assetNames.filter((n) => n.endsWith('.js')).reduce((sum, n) => sum + gzipSync(readFileSync(join(scratch, 'assets', n))).length, 0) });
}

try {
  for (const sc of SCENARIOS) if (!process.env.GX_ONLY || process.env.GX_ONLY.split(',').includes(sc.id)) await runScenario(sc);
  const glHost = hostGl;
  const shipped = scenarioResults.find((s) => s.id === 'window5k-shipped');
  const edgesSigma = scenarioResults.find((s) => s.id === 'adapter5k-edges-always');
  record('ac-g41', {
    ac: '7aa7ca41 AC-G41',
    method: 'Chrome DevTools trace over CDP; median / p95 / p99 of DrawFrame intervals inside windows aligned to the trace with console.timeStamp markers (SPIKE-viz method), cross-checked with an in-page requestAnimationFrame log',
    criterion: { minMedianFps: MIN_FPS, maxP95FrameMs: +MAX_P95_MS.toFixed(1), appliesTo: 'every sustained pan / zoom phase of every scenario below' },
    host: { ...load, power, chrome: CHROME, chromeArgs: ['--enable-gpu', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-frame-rate-limit'], gl: glHost },
    readThisFirst: [
      'window5k-shipped draws NO edges: lodFor forces LOD 0 above 1,500 nodes and the LOD-0 render model hides every edge not incident to the selection. Its fps is the no-edge number.',
      'lod1500-* are the largest windows where LOD 1-3 and visible edges are reachable; they run the real camera -> lodFor -> lod loop, so LOD changes mid-zoom re-render GraphCanvas and redo labels / arrows inside the measured frames.',
      'adapter5k-edges-always bypasses GraphCanvas: it feeds sigma 12,000 visible edges directly and is the only scenario that times the full edge load.',
      'fps is measured on a shared dev box (see host.loadavg and host.power). --disable-frame-rate-limit removes Chrome Energy Saver\'s 30 fps cap, which engages on low battery and caps every page; vsync stays on, so a healthy scene reads about 60.',
    ],
    summary: {
      shippedWindow5kNoEdges: { medianFps: shipped.medianFpsSustained, p95FrameMs: shipped.p95FrameMs, edgesDrawn: shipped.edgesDrawnWhileMoving },
      sigma5kWith12000EdgesAlwaysDrawn: { medianFps: edgesSigma.medianFpsSustained, p95FrameMs: edgesSigma.p95FrameMs, edgesDrawn: edgesSigma.edgesDrawnWhileMoving },
    },
    scenarios: scenarioResults,
  });
  writeFileSync(resolve(OUT, 'ac-g41.trace.trimmed.json'), JSON.stringify(trimmedTraces) + '\n');

  // ---- AC-UI3: the adapter contract on the real sigma adapter ----
  const c = await openPage(browser, '?contract=1');
  await c.page.waitForFunction(() => window.__contract?.done === true, null, { timeout: 60000 });
  const results = await c.page.evaluate(() => window.__contract.results);
  for (const r of results) check('AC-UI3', r.ok, `real sigma adapter contract: ${r.name}${r.ok ? '' : ` -- ${r.error}`}`);
  check('AC-UI3', results.length >= 9, `${results.length} contract tests ran against the real sigma adapter`);
  record('contract-sigma', { ac: '7aa7ca41 AC-UI3', host: { ...load, gl: glHost }, results });
  await c.page.close();

  // Informational, not a failure of this script: strings sigma ships inside GLSL comments are not fetches, but the
  // dist scan matches them exactly, so G-11 must add them to NON_FETCHED_URL_ALLOWLIST when it mounts the canvas.
  console.log(`NOTE AC-G37: the canvas bundle carries ${externalUrls.length} URL-shaped string(s); ${unallowlisted.length} not yet in scripts/scan-dist.ts NON_FETCHED_URL_ALLOWLIST: ${JSON.stringify(unallowlisted)}`);
  check('AC-G37', unallowlisted.every((u) => u.startsWith('https://iquilezles.org/articles/distfunctions2d')), 'the only URL strings the canvas adds beyond the existing allowlist are sigma GLSL comment links (https://iquilezles.org/articles/distfunctions2d), never a fetch target');
} finally {
  await browser.close();
  server.close();
  rmSync(scratch, { recursive: true, force: true });
}
if (failures.length) { console.error(`${failures.length} check(s) failed`); for (const f of failures) console.error(`  ${f}`); process.exit(1); }
console.log('all tier-P canvas checks passed');
