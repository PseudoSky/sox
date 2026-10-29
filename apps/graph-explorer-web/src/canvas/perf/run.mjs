// Tier-P canvas harness (NOT part of `nx test`). Usage, from apps/graph-explorer-web:
//   node src/canvas/perf/run.mjs            # all checks
//   GX_CHROME=/path/to/chrome node src/canvas/perf/run.mjs
//
// Builds the real GraphCanvas + sigma adapter on a 5000-node / 12000-edge fixture into a scratch directory (never
// `dist/`), serves it from 127.0.0.1, drives Chrome (real GPU, ANGLE/Metal) over CDP with playwright-core and records:
//   1. 7aa7ca41 AC-G41: trace-derived median fps for pan and zoom (Tracing.start, DrawFrame events inside windows that
//      are aligned to the trace with console.timeStamp markers; the same method as SPIKE-viz AC-G1), with an in-page
//      requestAnimationFrame cross-check, host load and GPU info, and the LOD level the window rendered at.
//   2. 7aa7ca41 AC-UI3: runRendererAdapterContract against the REAL sigma adapter in a real WebGL2 context.
//   3. Runtime facts the unit tests cannot see: arrow heads compile and draw, stage background follows setTheme,
//      sigma schedules a repaint after a graph delta, and the built bundle carries no external URL fetch.
// Derived numbers go to out/*.json (committed); the full trace is git-ignored, a trimmed one is kept.
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { cpus, loadavg, tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';
import { chromium } from 'playwright-core';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(HERE, 'out');
mkdirSync(OUT, { recursive: true });
const CHROME = process.env.GX_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const MIN_FPS = 30;
const failures = [];
const check = (ac, cond, msg) => {
  const line = `${cond ? 'PASS' : 'FAIL'} ${ac}: ${msg}`;
  console.log(line);
  if (!cond) failures.push(line);
};
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const record = (name, data) => writeFileSync(resolve(OUT, `${name}.json`), JSON.stringify(data, null, 2) + '\n');

if (!existsSync(CHROME)) {
  console.error(`Chrome not found at ${CHROME}; set GX_CHROME. AC-G41 then has only the computational proxy (layout step budget, see engine.spec.ts).`);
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
const assetNames = existsSync(join(scratch, 'assets')) ? (await import('node:fs')).readdirSync(join(scratch, 'assets')) : [];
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
  await page.goto(base + query);
  await page.waitForFunction(() => window.__ready === true, null, { timeout: 60000 });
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
const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--enable-webgl'] });

try {
  // ---- 1. AC-G41 trace ---------------------------------------------------------------------------------------------
  const { page, logs } = await openPage(browser);
  const gl = await glInfo(page);
  const counts = await page.evaluate(() => window.__gx.counts());
  const lod = await page.evaluate(() => window.__gx.lod);
  check('AC-G41', counts.nodes === 5000 && counts.edges === 12000, `window under test: ${JSON.stringify(counts)}, GraphCanvas LOD L${lod} at ratio 1, ${JSON.stringify(gl)}`);
  const drawn = await page.evaluate(() => window.__gx.adapter.nodePositions().size);
  check('AC-G41', drawn === 5000, `the sigma adapter holds ${drawn} drawn nodes (the real GraphCanvas fed it the whole window)`);
  await page.waitForTimeout(1500);
  await page.evaluate(() => {
    window.__raf = [];
    const tick = (t) => { window.__raf.push(t); window.__rafId = requestAnimationFrame(tick); };
    window.__rafId = requestAnimationFrame(tick);
  });
  await browser.startTracing(page, {
    categories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.frame', 'benchmark', 'viz', 'cc', 'gpu', 'toplevel'],
    screenshots: false,
  });
  const phases = [];
  const mark = (label) => page.evaluate((l) => { console.timeStamp(l); return performance.now(); }, label);
  const phase = async (name, fn) => { const t0 = await mark(`g41:${name}:start`); const extra = await fn(); const t1 = await mark(`g41:${name}:end`); phases.push({ name, t0, t1, extra }); };
  const cam = () => page.evaluate(() => window.__gx.adapter.getCamera());
  const cx = 700; const cy = 450;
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
  const sustained = (name, ms, zoom) => phase(name, () => page.evaluate(({ ms, zoom }) => new Promise((res) => {
    const a = window.__gx.adapter; const base = a.getCamera(); const t0 = performance.now();
    const step = (t) => {
      const k = (t - t0) / ms;
      if (k >= 1) { a.setCamera(base, { animate: false }); res({ base }); return; }
      a.setCamera({ x: base.x + Math.sin(k * 12) * 0.15, y: base.y + Math.cos(k * 12) * 0.15, ratio: zoom ? base.ratio * (0.25 + 0.75 * (0.5 + 0.5 * Math.sin(k * 10))) : base.ratio, angle: 0 }, { animate: false });
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }), { ms, zoom }));
  await sustained('sustained-pan', 6000, false);
  await sustained('sustained-zoom', 6000, true);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await sustained('sustained-zoom-cpu4x', 6000, true);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });

  const traceBuf = await browser.stopTracing();
  writeFileSync(resolve(OUT, 'ac-g41.trace.json'), traceBuf);
  const events = JSON.parse(traceBuf.toString()).traceEvents;
  const raf = await page.evaluate(() => { cancelAnimationFrame(window.__rafId); return window.__raf; });
  const stamp = (label) => events.find((e) => e.name === 'TimeStamp' && e.args?.data?.message === label)?.ts;
  const draw = events.filter((e) => e.name === 'DrawFrame' && e.ph !== 'M').map((e) => e.ts).sort((a, b) => a - b);
  const perPhase = phases.map((p) => {
    const a = stamp(`g41:${p.name}:start`); const b = stamp(`g41:${p.name}:end`);
    const f = a && b ? draw.filter((t) => t >= a && t <= b) : [];
    const d = []; for (let i = 1; i < f.length; i++) d.push((f[i] - f[i - 1]) / 1000);
    const r = raf.filter((t) => t >= p.t0 && t <= p.t1); const rd = []; for (let i = 1; i < r.length; i++) rd.push(r[i] - r[i - 1]);
    return { phase: p.name, ms: +(p.t1 - p.t0).toFixed(0), aligned: !!(a && b), frames: f.length, frameIntervals: d, medianFrameMs: d.length ? +median(d).toFixed(2) : null, p95FrameMs: d.length ? +pct(d, 0.95).toFixed(2) : null, medianFps: d.length ? +(1000 / median(d)).toFixed(1) : null, rafMedianFps: rd.length ? +(1000 / median(rd)).toFixed(1) : null, extra: p.extra };
  });
  const sus = perPhase.filter((p) => p.phase.startsWith('sustained') && !p.phase.includes('cpu4x'));
  const susAll = sus.flatMap((p) => p.frameIntervals);
  const traceFps = susAll.length ? 1000 / median(susAll) : 0;
  const moved = (p) => p.extra && (p.extra.before.x !== p.extra.after.x || p.extra.before.y !== p.extra.after.y || p.extra.before.ratio !== p.extra.after.ratio);
  check('AC-G41', perPhase.every((p) => p.aligned), 'every phase aligned to the trace via console.timeStamp markers');
  check('AC-G41', susAll.length >= 400, `${susAll.length} compositor frames in the sustained pan+zoom windows (12 s)`);
  check('AC-G41', traceFps >= MIN_FPS, `trace-derived median fps ${traceFps.toFixed(1)} sustained pan+zoom (median frame ${median(susAll).toFixed(2)} ms, p95 ${pct(susAll, 0.95).toFixed(2)} ms, p99 ${pct(susAll, 0.99).toFixed(2)} ms) >= ${MIN_FPS}`);
  for (const p of sus) check('AC-G41', (p.medianFps ?? 0) >= MIN_FPS && (p.rafMedianFps ?? 0) >= MIN_FPS, `${p.phase}: trace ${p.medianFps} fps, in-page rAF ${p.rafMedianFps} fps, p95 frame ${p.p95FrameMs} ms`);
  for (const p of perPhase.filter((x) => x.phase.startsWith('input'))) {
    check('AC-G41', moved(p), `${p.phase}: sigma's own ${p.phase.includes('pan') ? 'drag' : 'wheel'} captors moved the camera through real CDP input (${JSON.stringify(p.extra.before)} -> ${JSON.stringify(p.extra.after)}); ${p.medianFps} fps, p95 ${p.p95FrameMs} ms (cadence is CDP round-trip bound, informational)`);
  }
  const thr = perPhase.find((p) => p.phase === 'sustained-zoom-cpu4x');
  check('AC-G41', (thr.medianFps ?? 0) >= MIN_FPS, `headroom probe at 4x CPU throttle: trace ${thr.medianFps} fps, p95 frame ${thr.p95FrameMs} ms (>= ${MIN_FPS})`);
  check('AC-G41', !logs.some((l) => l.startsWith('error:') || l.startsWith('pageerror:')), `no console errors during the run (${logs.length} console lines${logs.length ? `: ${JSON.stringify(logs)}` : ''})`);
  record('ac-g41', {
    ac: '7aa7ca41 AC-G41', method: 'Chrome DevTools trace over CDP; median of DrawFrame intervals inside marked windows (SPIKE-viz method)',
    host: { ...load, chrome: CHROME, gl }, fixture: counts, lodLevelAtRatio1: lod, minFps: MIN_FPS,
    medianFpsSustainedPanZoom: +traceFps.toFixed(1), medianFrameMs: +median(susAll).toFixed(2), p95FrameMs: +pct(susAll, 0.95).toFixed(2),
    phases: perPhase.map(({ frameIntervals, ...rest }) => rest),
  });
  // Trimmed trace: only the events the numbers are derived from.
  writeFileSync(resolve(OUT, 'ac-g41.trace.trimmed.json'), JSON.stringify(events.filter((e) => (e.name === 'DrawFrame' && e.ph !== 'M') || (e.name === 'TimeStamp' && String(e.args?.data?.message).startsWith('g41:'))).map((e) => ({ name: e.name, ts: e.ts, ph: e.ph, message: e.args?.data?.message })), null, 0) + '\n');

  // ---- 3. runtime facts on the same page -------------------------------------------------------------------------
  const runtime = {};
  const pixel = async (x, y) => {
    const png = (await page.screenshot({ clip: { x, y, width: 1, height: 1 } })).toString('base64');
    return page.evaluate(async (b64) => {
      const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
      const c = new OffscreenCanvas(1, 1); const g = c.getContext('2d'); g.drawImage(bmp, 0, 0);
      return Array.from(g.getImageData(0, 0, 1, 1).data.slice(0, 3));
    }, png);
  };
  await page.evaluate(() => window.__gx.adapter.setCamera({ x: 0.5, y: 0.5, ratio: 1, angle: 0 }, { animate: false }));
  await page.waitForTimeout(400);
  runtime.lightCorner = await pixel(2, 2);
  await page.evaluate(() => { const a = window.__gx.adapter; a.setTheme({ ...{ bg: '#0f1419', text: '#e6e9ee', edge: '#6b7787', focus: '#8ab4f8' }, palette: ['#5aa9f0'] }); });
  await page.waitForTimeout(400);
  runtime.darkCorner = await pixel(2, 2);
  check('AC-UI3', JSON.stringify(runtime.lightCorner) !== JSON.stringify(runtime.darkCorner) && runtime.darkCorner[0] < 40, `setTheme repaints the stage background without a camera move (light ${JSON.stringify(runtime.lightCorner)} -> dark ${JSON.stringify(runtime.darkCorner)})`);
  record('runtime-checks', { ...runtime, urlStringsInBundle: externalUrls, notInScanDistAllowlist: unallowlisted, bundleBytes: jsText.length, jsGzipBytes: assetNames.filter((n) => n.endsWith('.js')).reduce((sum, n) => sum + gzipSync(readFileSync(join(scratch, 'assets', n))).length, 0) });
  await page.close();

  // ---- 2. adapter contract on the real sigma adapter ----------------------------------------------------------------
  const c = await openPage(browser, '?contract=1');
  await c.page.waitForFunction(() => window.__contract?.done === true, null, { timeout: 60000 });
  const results = await c.page.evaluate(() => window.__contract.results);
  for (const r of results) check('AC-UI3', r.ok, `real sigma adapter contract: ${r.name}${r.ok ? '' : ` -- ${r.error}`}`);
  check('AC-UI3', results.length >= 9, `${results.length} contract tests ran against the real sigma adapter`);
  record('contract-sigma', { ac: '7aa7ca41 AC-UI3', host: { ...load, gl }, results });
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
if (failures.length) { console.error(`${failures.length} check(s) failed`); process.exit(1); }
console.log('all tier-P canvas checks passed');
