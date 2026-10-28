// AC-G1: median fps for pan/zoom on the 5k-node/12k-edge window >= 30.
// Tool: Chrome (real GPU, ANGLE/Metal) driven over CDP by playwright-core. A Chromium performance trace
// (Tracing.start, categories incl. disabled-by-default-devtools.timeline.frame) is recorded while REAL input events
// (mouse drag + wheel, Input.dispatch*) pan and zoom the canvas. Median fps is derived from the trace's
// compositor frames (DrawFrame events inside each marked window). An in-page rAF counter is a cross-check.
// Two kinds of window: (1) 'input-*' phases use real mouse/wheel events (cadence limited by CDP round trips, so frame
// spacing there measures input rate; we report per-render CPU cost instead), (2) 'sustained-*' phases move the camera
// on every animation frame so sigma repaints every vsync; that is the sustainable pan/zoom frame rate (AC-G1 number).
// NOTE: this is not the chrome-devtools MCP (not available in this session); same Chrome tracing backend.
import { writeFileSync } from 'node:fs';
import { loadavg, cpus } from 'node:os';
import { chromium } from 'playwright-core';
import { CHROME, assertAc, glInfo, openPage, record, startServer } from './lib.mjs';

const failures = [];
const MIN_FPS = 30;
const load = { loadavg: loadavg().map((x) => +x.toFixed(1)), cpus: cpus().length };
console.log(`host load: ${JSON.stringify(load)} (shared dev box; fps below is measured UNDER this load)`);
// Control: CDP mouse.move round-trip on a blank page, same browser build. Input-driven frame cadence cannot beat this.
async function blankMoveMs() {
  const b = await chromium.launch({ executablePath: CHROME, headless: true });
  const p = await (await b.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
  await p.setContent('<body style="margin:0"><div style="height:900px">blank</div></body>');
  const t0 = Date.now(); for (let i = 0; i < 60; i++) await p.mouse.move(600 + i, 400);
  const ms = (Date.now() - t0) / 60; await b.close(); return ms;
}
const blankMs = await blankMoveMs();
const server = await startServer(4176);
const { browser, page } = await openPage(server.url);
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

try {
  const gl = await glInfo(page);
  const counts = await page.evaluate(() => window.__spike.counts());
  assertAc('AC-G1', counts.nodes === 5000 && counts.edges === 12000, `window under test: ${JSON.stringify(counts)}`, failures);
  await page.waitForTimeout(1500); // settle first paint

  // rAF cross-check counter + interaction window markers
  await page.evaluate(() => {
    window.__raf = [];
    const tick = (t) => { window.__raf.push(t); window.__rafId = requestAnimationFrame(tick); };
    window.__rafId = requestAnimationFrame(tick);
    window.__renders = 0;
    window.__spike.sigma.on('afterRender', () => { window.__renders++; });
  });

  await browser.startTracing(page, {
    categories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.frame', 'benchmark', 'viz', 'cc', 'gpu', 'toplevel'],
    screenshots: false,
  });
  const cx = 700; const cy = 450;
  const mark = (label) => page.evaluate((l) => { console.timeStamp(l); return performance.now(); }, label);
  const phases = [];
  const phase = async (name, fn) => { const t0 = await mark(`g1:${name}:start`); await fn(); const t1 = await mark(`g1:${name}:end`); phases.push({ name, t0, t1 }); };
  await page.evaluate(() => {
    window.__cpu = [];
    let b = 0;
    window.__spike.sigma.on('beforeRender', () => { b = performance.now(); });
    window.__spike.sigma.on('afterRender', () => { window.__cpu.push(performance.now() - b); });
  });

  await phase('input-pan', async () => {
    await page.mouse.move(cx, cy); await page.mouse.down();
    for (let i = 0; i < 150; i++) { await page.mouse.move(cx + Math.sin(i / 25) * 250, cy + Math.cos(i / 25) * 150); await page.waitForTimeout(8); }
    await page.mouse.up();
  });
  await phase('input-zoom', async () => {
    await page.mouse.move(cx, cy);
    for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, -120); await page.waitForTimeout(30); }
    for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, 120); await page.waitForTimeout(30); }
    await page.waitForTimeout(400);
  });
  // Synthetic-input phases: sigma's REAL mouse/wheel captors (drag, wheel zoom) driven by DOM events dispatched in-page
  // once per animation frame, so there is no CDP round-trip limiting cadence. Asserts the camera actually changed.
  const camMoves = {};
  const synthetic = (name, kind, ms) => phase(name, async () => {
    camMoves[name] = await page.evaluate(({ kind, ms, cx, cy }) => new Promise((res) => {
      const sg = window.__spike.sigma; const cam = sg.getCamera(); const before = cam.getState();
      const target = document.elementFromPoint(cx, cy);
      const fire = (el, type, init) => el.dispatchEvent(kind === 'wheel' && type === 'wheel'
        ? new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: cx, clientY: cy, deltaY: init.deltaY, deltaMode: 0 })
        : new PointerEvent(type, { bubbles: true, cancelable: true, clientX: init.x ?? cx, clientY: init.y ?? cy, buttons: init.buttons ?? 0, button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true, view: window }));
      if (kind === 'drag') fire(target, 'pointerdown', { buttons: 1 });
      const t0 = performance.now(); let frames = 0;
      const step = (t) => {
        const k = (t - t0) / ms;
        if (k >= 1) {
          if (kind === 'drag') fire(document, 'pointerup', {});
          const after = cam.getState();
          res({ before, after, frames, changed: before.x !== after.x || before.y !== after.y || before.ratio !== after.ratio, target: target?.className || target?.tagName });
          return;
        }
        frames++;
        if (kind === 'drag') fire(target, 'pointermove', { x: cx + Math.sin(k * 14) * 250, y: cy + Math.cos(k * 14) * 150, buttons: 1 });
        else fire(target, 'wheel', { deltaY: Math.sin(k * 8) > 0 ? -60 : 60 });
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }), { kind, ms, cx, cy });
  });
  await synthetic('synthetic-drag-pan', 'drag', 6000);
  await synthetic('synthetic-wheel-zoom', 'wheel', 6000);
  const sustained = (name, ms, zoom) => phase(name, () => page.evaluate(({ ms, zoom }) => new Promise((res) => {
    const cam = window.__spike.sigma.getCamera(); const t0 = performance.now(); const base = cam.getState();
    const step = (t) => {
      const k = (t - t0) / ms;
      if (k >= 1) { cam.setState(base); res(); return; }
      cam.setState({ x: base.x + Math.sin(k * 12) * 0.15, y: base.y + Math.cos(k * 12) * 0.15,
        ratio: zoom ? base.ratio * (0.25 + 0.75 * (0.5 + 0.5 * Math.sin(k * 10))) : base.ratio, angle: 0 });
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }), { ms, zoom }));
  await sustained('sustained-pan', 6000, false);
  await sustained('sustained-zoom', 6000, true);
  // Headroom probe: 4x CPU throttle (CDP Emulation.setCPUThrottlingRate) so a vsync-capped 60 fps is not hiding slack.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await sustained('sustained-zoom-cpu4x', 6000, true);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });

  const traceBuf = await browser.stopTracing();
  writeFileSync('out/ac-g1.trace.json', traceBuf);
  const trace = JSON.parse(traceBuf.toString());
  const events = trace.traceEvents ?? trace;
  const raf = await page.evaluate(() => { cancelAnimationFrame(window.__rafId); return { raf: window.__raf, renders: window.__renders, cpu: window.__cpu }; });

  const stamp = (label) => events.find((e) => e.name === 'TimeStamp' && e.args?.data?.message === label)?.ts;
  const names = {};
  for (const e of events) names[e.name] = (names[e.name] ?? 0) + 1;
  const draw = events.filter((e) => e.name === 'DrawFrame' && e.ph !== 'M').map((e) => e.ts).sort((a, b) => a - b);
  const perPhase = phases.map((p) => {
    const a = stamp(`g1:${p.name}:start`); const b = stamp(`g1:${p.name}:end`);
    const f = a && b ? draw.filter((t) => t >= a && t <= b) : [];
    const d = []; for (let i = 1; i < f.length; i++) d.push((f[i] - f[i - 1]) / 1000);
    const r = raf.raf.filter((t) => t >= p.t0 && t <= p.t1); const rd = []; for (let i = 1; i < r.length; i++) rd.push(r[i] - r[i - 1]);
    return { phase: p.name, ms: +(p.t1 - p.t0).toFixed(0), aligned: !!(a && b), frames: f.length, medianFrameMs: d.length ? +median(d).toFixed(2) : null, p95FrameMs: d.length ? +pct(d, 0.95).toFixed(2) : null, medianFps: d.length ? +(1000 / median(d)).toFixed(1) : null, rafMedianFps: rd.length ? +(1000 / median(rd)).toFixed(1) : null };
  });
  const sus = perPhase.filter((p) => p.phase.startsWith('sustained') && !p.phase.includes('cpu4x'));
  const synth = perPhase.filter((p) => p.phase.startsWith('synthetic'));
  const thr = perPhase.find((p) => p.phase === 'sustained-zoom-cpu4x');
  const susAll = [];
  for (const p of sus) {
    const a = stamp(`g1:${p.phase}:start`); const b = stamp(`g1:${p.phase}:end`);
    const f = draw.filter((t) => t >= a && t <= b); for (let i = 1; i < f.length; i++) susAll.push((f[i] - f[i - 1]) / 1000);
  }
  const traceFps = susAll.length ? 1000 / median(susAll) : 0;
  const cpuMedian = median(raf.cpu); const cpuP95 = pct(raf.cpu, 0.95);

  console.log('trace event name histogram (top):', Object.entries(names).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k}=${v}`).join(' '));
  console.log('per-phase (trace DrawFrame):', JSON.stringify(perPhase, null, 1));
  assertAc('AC-G1', perPhase.every((p) => p.aligned), 'every phase aligned to the trace via console.timeStamp markers', failures);
  assertAc('AC-G1', susAll.length >= 400, `${susAll.length} compositor frames in the sustained pan+zoom windows (12 s)`, failures);
  assertAc('AC-G1', traceFps >= MIN_FPS, `trace-derived median fps ${traceFps.toFixed(1)} sustained pan+zoom (median frame ${median(susAll).toFixed(2)} ms, p95 ${pct(susAll, 0.95).toFixed(2)} ms, p99 ${pct(susAll, 0.99).toFixed(2)} ms, worst ${Math.max(...susAll).toFixed(1)} ms) >= ${MIN_FPS}`, failures);
  for (const p of sus) assertAc('AC-G1', (p.medianFps ?? 0) >= MIN_FPS && (p.rafMedianFps ?? 0) >= MIN_FPS, `${p.phase}: trace ${p.medianFps} fps, in-page rAF ${p.rafMedianFps} fps, p95 frame ${p.p95FrameMs} ms`, failures);
  const ip = perPhase.find((p) => p.phase === 'input-pan');
  assertAc('AC-G1', (ip.medianFrameMs ?? 1e9) <= 2 * (blankMs + 8) + 20, `input-pan frame cadence ${ip.medianFrameMs} ms is explained by the CDP input round-trip on a BLANK page (${blankMs.toFixed(1)} ms/move + 8 ms wait): it measures input rate, not render capacity`, failures);
  for (const p of synth) {
    assertAc('AC-G1', camMoves[p.phase]?.changed === true, `${p.phase}: sigma's own ${p.phase.includes('drag') ? 'drag' : 'wheel'} captor moved the camera (before ${JSON.stringify(camMoves[p.phase]?.before)} -> after ${JSON.stringify(camMoves[p.phase]?.after)}, target ${camMoves[p.phase]?.target})`, failures);
    assertAc('AC-G1', (p.medianFps ?? 0) >= MIN_FPS && (p.rafMedianFps ?? 0) >= MIN_FPS, `${p.phase}: real input handlers at one event per frame, trace ${p.medianFps} fps, in-page rAF ${p.rafMedianFps} fps, p95 frame ${p.p95FrameMs} ms (${p.frames} frames)`, failures);
  }
  assertAc('AC-G1', (thr.medianFps ?? 0) >= MIN_FPS, `headroom probe at 4x CPU throttle: trace ${thr.medianFps} fps, p95 frame ${thr.p95FrameMs} ms (>= ${MIN_FPS})`, failures);
  assertAc('AC-G1', raf.renders >= 600, `sigma repainted ${raf.renders} times across all phases (input and animation really drove the camera)`, failures);
  assertAc('AC-G1', cpuMedian < 16, `per-render CPU cost median ${cpuMedian.toFixed(2)} ms, p95 ${cpuP95.toFixed(2)} ms (beforeRender to afterRender, ${raf.cpu.length} renders incl. real mouse/wheel input phases)`, failures);
  record('ac-g1', { synthetic: camMoves, load, blankMoveMs: blankMs, gl, counts, phases: perPhase, traceFps, sustainedMedianFrameMs: median(susAll), sustainedP95FrameMs: pct(susAll, 0.95), sustainedP99FrameMs: pct(susAll, 0.99), cpuMedianMs: cpuMedian, cpuP95Ms: cpuP95, sigmaRenders: raf.renders, topEvents: Object.entries(names).sort((a, b) => b[1] - a[1]).slice(0, 15) });
} finally {
  await browser.close(); server.stop();
}
if (failures.length) { console.error(`${failures.length} AC-G1 check(s) failed`); process.exit(1); }
