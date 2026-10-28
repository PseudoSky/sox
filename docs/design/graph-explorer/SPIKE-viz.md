# SPIKE-viz — Visualization library decision (G-0, OD-5)

Backlog item `325680a6` (G-0). Plan: graph-explorer (`plan/graph-ui`). Spike code: `apps/graph-explorer-web/spike/`
(manifest committed as `package.spike.json`, NOT `package.json`: `pnpm-workspace.yaml` globs `apps/**`, so a committed
`package.json` would make the spike a workspace member and force a lockfile change owned by G-1/G-6; no root `package.json`
or `pnpm-lock.yaml` change). Run it all: `cd apps/graph-explorer-web/spike && cp package.spike.json package.json && pnpm install --ignore-workspace --lockfile=false && node scripts/run-all.mjs`
(exit 0 = every check passed; every check cites its AC id and exits non-zero on failure).

## Decision (AC-G3)

**`sigma@4`** with exactly these pins (each confirmed by `npm view <pkg>@<ver> version license` on 2026-10-22; all MIT):

| Package | Pin | Role |
|---|---|---|
| `sigma` | `4.0.3` | WebGL2 renderer |
| `graphology` | `0.26.0` | graph model |
| `graphology-layout-forceatlas2` | `0.10.1` | incoming-node layout (sync in spike; `/worker` in G-8) |
| `@react-sigma/core` | `6.0.0` (peer `sigma ^4.0.0`, React 18/19) | React container/hooks |
| `react` / `react-dom` | `19.3.1` | UI |
| `vite` / `@vitejs/plugin-react` | `8.3.5` / `6.1.2` | build (spike) |
| `typescript` | `7.0.2` | strict typecheck of the spike |
| `playwright-core` | `1.64.1` | CDP driver used by the checks (spike only) |

Lower tiers were not needed: Sigma v4 met AC-G1, AC-G2 and AC-G4 on the first complete run, so `sigma@3` and
Cytoscape.js+fcose were **not** run on the fixture (the ticket only calls for them if v4 fails an AC). They remain the
documented fallbacks below; their exact pins are recorded so a trigger does not need a new research pass:
`sigma@3.0.3` + `@react-sigma/core@5.0.6` (peer `sigma ^3.0.2`, `graphology ^0.26.0`), and `cytoscape@3.34.4` +
`cytoscape-fcose@2.2.0` (all MIT, `npm view` confirmed). G-8's `RendererAdapter` (UI-SPEC-components section 3) keeps the swap local.

### Fallback trigger (AC-G3)

Switch away from `sigma@4.0.3` (first to `sigma@3.0.3` + `@react-sigma/core@5.0.6`, then to Cytoscape.js + fcose) if
**any** of these holds, re-measured with `node scripts/run-all.mjs` (G-6 keeps the spike until G-8 reproduces it in the real app):

1. G-8 cannot reproduce AC-G1 in the real app: median pan/zoom frame rate < 30 fps on the 5k-node/12k-edge window
   (same method as below) after one tuning pass (LOD label/edge thresholds, `itemSizesReference`, edge opacity).
2. A sigma v4 patch release breaks a styles-API property this design depends on (`shape`/`color`/`size` categorical
   bindings, `opacity`, `stage.background`, `setNodeState`) and the next patch does not restore it within one release cycle.
3. `@react-sigma/core@6` re-creates the Sigma instance on ordinary re-renders in a way that cannot be fixed with
   module-level (referentially stable) `options` (the spike keeps `primitives`/`styles` as module constants; this
   re-creation behaviour was NOT tested here).
4. Hulls (UI-SPEC AC-UI45) or dashed edges (`layerDashed`, `RendererCapabilities.edgeDash`) cannot be drawn acceptably;
   neither was in scope of the spike (see "Not covered").

## AC table

| AC | Verdict | Evidence (raw output below) |
|---|---|---|
| AC-G1 | PASS | Sustained pan+zoom, 5k nodes / 12k edges, trace-derived **median 60.0 fps** (median frame 16.66 ms, p95 17.59 ms, p99 18.00 ms; 721 compositor frames). Sigma's real drag and wheel captors driven once per frame: 60 fps each. Real CDP mouse input: 59.6 fps. Same at 4x CPU throttle (60 fps, p95 18.27 ms). |
| AC-G2 | PASS | 8 kinds read back from sigma as 8 distinct shape/colour/size tuples (4 shapes, 8 colours); 5 rels = 5 distinct edge colours; real mouse click on meta-node `c5` -> +40 members, -1 meta-node, **0 of 4999** existing nodes moved (max displacement 0, checked on graph x/y and sigma display x/y); negative control moves 24 nodes. |
| AC-G3 | PASS | This section: decision `sigma@4`, pins above, fallback trigger above. |
| AC-G4 | PASS | Total gzip JS **181,631 B = 181.6 kB** (< 350 kB, headroom 168.4 kB), React 19 + react-dom + sigma 4 + @react-sigma/core + graphology + forceatlas2 + fixture generator, one 676,679 B raw chunk. `vite build` reports 183.58 kB (its own gzip level). |

## Method and honesty notes

- **Browser tool.** The chrome-devtools MCP and `browser-testing` skill tool surface were not available in this
  session. The performance trace is a Chromium trace recorded over the Chrome DevTools Protocol (`Tracing.start`,
  categories `devtools.timeline`, `disabled-by-default-devtools.timeline.frame`, `viz`, `cc`, `gpu`, `toplevel`) by
  `playwright-core` driving the installed Google Chrome 155.0.8059.85 (headless). That is the same tracing backend
  DevTools uses, but it is **not** the chrome-devtools MCP; treat it as the labelled alternative. The 190 MB trace
  (`out/ac-g1.trace.json`) is git-ignored; its derived numbers are in `out/ac-g1.json`.
- **GPU.** WebGL2 renderer reported by the page: `ANGLE (Apple, ANGLE Metal Renderer: Apple M1 Max, Unspecified Version)`
  (real GPU, not SwiftShader). Viewport 1400x900, devicePixelRatio 1.
- **Frame rate definition.** Median fps = 1000 / median interval between `DrawFrame` events inside the marked windows
  (windows are aligned to the trace with `console.timeStamp` markers). Cross-check: in-page `requestAnimationFrame`
  median 59.9 fps in every sustained window.
- **Phases.** `input-pan`/`input-zoom`: real CDP mouse-drag and wheel events. `synthetic-drag-pan`/`synthetic-wheel-zoom`:
  `PointerEvent`/`WheelEvent` dispatched in-page once per animation frame into sigma's own captors (sigma v4 listens for
  `pointer*`, not `mouse*`; the script asserts the camera state really changed). `sustained-*`: camera moved every frame.
  All five gave 59.6 to 60 fps median. An earlier run on a box at load average ~140 showed `input-pan` at 28.7 fps / p95
  149 ms; the quiet-box rerun gives 59.6 fps (load 22.9), and a blank page with the same browser costs 16.5 to 41 ms per CDP
  `mouse.move` depending on load, so that dip was harness cadence under host contention, not rendering. The script asserts
  `input-pan` cadence is bounded by the blank-page round-trip. The headline number uses the sustained windows
  (6 s pan, 6 s zoom, ratio 0.25 to 1). Per-render CPU cost (beforeRender to afterRender) was median 0.30 ms, p95 1.00 ms
  over 2,257 repaints.
- **Ceiling.** The display runs at 60 Hz, so 60 fps is a vsync cap, not a measured maximum. The 4x CPU-throttle phase
  (`Emulation.setCPUThrottlingRate` 4) also held 60 fps, which shows slack remains on the CPU side. GPU-side slack
  on weaker hardware is **not** measured.
- **Host load.** The machine is shared. Final run: load average 22.9 / 14.9 / 10.6 on 10 cores; the earlier runs (load
  ~110 to 140) also passed AC-G1 with 59.8 to 60.0 fps on the sustained windows.
- **Fixture.** `src/fixture.ts`, seeded `mulberry32(20261014)`: 5,000 nodes = 4,800 ordinary (7 kinds: function, class,
  file, module, memory, entity, issue) + 200 meta-nodes (kind `community`), 12,000 edges over 5 rels
  (CALLS, IMPORTS, DEFINES, REFERENCES, LINKS; 600 `LINKS` meta-to-meta, the rest ordinary with 70% intra-community).
  Positions are pre-seeded (phyllotaxis of community centres) so the frame-rate test measures rendering, not layout.
  At full view the graph is a hairball by construction; real LOD is a G-8 concern. The regenerated (git-ignored, `tools/commit-mine.mjs` cannot commit binaries) `out/g2-zoomed-members.png` shows
  the styling legibly (diamond, triangle, circle, square with colour, labels, coloured rel edges).
- **Meta-node expand-swap** (`src/expand.ts`). Server-aggregated meta-nodes are ordinary nodes (ARCHITECTURE D8). On click:
  `dropNode(meta)`, add 40 members on a golden-angle spiral around the meta-node position, then ForceAtlas2 (120
  iterations, `graphology-layout-forceatlas2` sync) on the SUBGRAPH of {40 members + their existing neighbours} with the
  neighbours flagged `fixed: true`; only the 40 members' positions are written back. Zero displacement is by construction,
  and measured, not assumed: before/after positions of all 4,999 surviving nodes compared on both graph attributes and
  `sigma.getNodeDisplayData` coordinates (note: display x/y are sigma's normalised frame coordinates, valid to compare
  here because the new nodes land inside the existing bounding box; `graphToViewport` needs graph coordinates).
  The negative control (same swap with neighbours left free and written back) moved 24 nodes, proving the metric can
  fail. Layout plus swap took 131 to 156 ms synchronously on the main thread for 40 members (G-8 moves this into the FA2 worker).

## Sigma v4 findings that shape G-6/G-8 (migration guide read in full)

Source: <https://www.sigmajs.org/how-to/technical/migration-v3-v4/> (redirected from `v4.sigmajs.org`), cross-checked against the
installed `sigma@4.0.3` type declarations (`dist/declarations/src/types/styles.d.ts`, `types.d.ts`, `primitives/types.d.ts`).

- **Typed styling is declarative.** `nodeProgramClasses`/`defaultNodeType` are gone; shapes are `primitives.nodes.shapes`
  (`sdfCircle`, `sdfSquare`, `sdfTriangle`, `sdfDiamond`, `sdfRectangle` from `sigma/rendering`) and layers
  (`layerFill`). Per-attribute styling uses `styles.nodes[].shape|color|size = { attribute: 'kind', dict: {...} }`
  (the `CategoricalAttributeBinding`), edges `styles.edges[].color = { attribute: 'rel', dict }`. This is exactly the
  kind-to-visual table the UI-SPEC `styleBook` needs; the dict can be generated from `getSchema` kinds/rels.
- **Stage background** is a style (`styles.stage.background`), not CSS; a dark page background did not show through (the canvas rendered white until `styles.stage.background` was set).
- **Display coordinates are normalised.** `getNodeDisplayData(id).x|y` are not graph coordinates. Use graph attributes
  for position logic and `graphToViewport` with graph coordinates for hit testing. `RendererAdapter.nodePositions()` must read graph attributes.
- **State** moved to `setNodeState`/`setEdgeState`/`setGraphState` + `whenState` style rules (selected/neighbour/dimmed
  map onto this); `nodeReducer`/`edgeReducer` remain as an escape hatch. Not exercised in the spike beyond defaults.
- **Camera** API changed (`setState`, `animate` returns a Promise, `zoomIn/zoomOut/reset`); `itemSizesReference` now defaults to `"positions"`.
- **Typing gotcha.** `options.styles` must not be declared `as const` (readonly arrays are rejected by `StylesDeclaration`);
  declare plain mutable objects (TypeScript 7.0.2 strict + `exactOptionalPropertyTypes` typechecks the spike clean).
- The guide does not cover the React wrapper or per-attribute shape binding; those were established from the type
  declarations and the working spike.

## Not covered (explicitly out of the G-0 ACs)

Hull drawing (AC-UI45), dashed edges, hover/selection/dim state styling, label LOD, WebGL context-loss handling, behaviour on
GPUs other than Apple M1 Max, the `@react-sigma/core@6` re-render/instance-lifecycle behaviour, and the FA2 Web Worker
supervisor (the spike runs FA2 synchronously). Transitive dependencies are not pinned (the spike has no lockfile by design;
G-6 relocks in its own commit).

## Raw output (`node scripts/run-all.mjs`, exit 0; per-phase JSON and the Vite chunk-size warning elided, full log in `spike/out/run-all.log`)

```

=== typecheck ===

=== build ===
vite v8.3.5 building client environment for production...
transforming...
✓ 45 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html                   0.52 kB │ gzip:   0.35 kB
dist/assets/index-gwv2EvJr.css    2.33 kB │ gzip:   0.52 kB
dist/assets/index-DSTzACk_.js   676.67 kB │ gzip: 183.58 kB


=== AC-G4 ===
PASS AC-G4: 1 JS file(s): index-DSTzACk_.js raw 676679 B gzip 181631 B
PASS AC-G4: bundle contains React/react-dom (marker found)
PASS AC-G4: bundle contains sigma + @react-sigma + graphology-layout-forceatlas2
PASS AC-G4: total gzip JS 181631 B = 181.6 kB < 350 kB (headroom 168.4 kB)

=== AC-G2 ===
PASS AC-G2: fixture {"nodes":5000,"edges":12000,"kinds":8,"rels":5,"meta":200}
PASS AC-G2: 8 distinct (shape|colour|size) tuples over 8 kinds (8 colours, 4 shapes) read back from sigma
PASS AC-G2: >= 6 kinds distinguishable by colour alone (8)
PASS AC-G2: 5 distinct edge colours over 5 rels: {"LINKS":"#ff7b72","IMPORTS":"#8b949e","CALLS":"#4e9af1","DEFINES":"#3fb950","REFERENCES":"#e3b341"}
PASS AC-G2: real mouse click at (757,490) hit meta-node c5
PASS AC-G2: swap: +40 members, -1 meta, graph order 5039
PASS AC-G2: displacement 0: 0/4999 existing nodes moved, max displacement 0 (checked on graph x/y and on sigma display x/y, before vs after; 2 x 4999 comparisons)
PASS AC-G2: 116 edges connect the new members to existing nodes
PASS AC-G2: incoming layout + swap took 130.7 ms
PASS AC-G2: negative control (neighbours left free) moved 24 existing nodes, so the metric detects displacement

=== AC-G1 ===
host load: {"loadavg":[22.9,14.9,10.6],"cpus":10} (shared dev box; fps below is measured UNDER this load)
PASS AC-G1: window under test: {"nodes":5000,"edges":12000,"kinds":8,"rels":5,"meta":200}
per-phase table: see apps/graph-explorer-web/spike/out/ac-g1.json (phases)
PASS AC-G1: every phase aligned to the trace via console.timeStamp markers
PASS AC-G1: 721 compositor frames in the sustained pan+zoom windows (12 s)
PASS AC-G1: trace-derived median fps 60.0 sustained pan+zoom (median frame 16.66 ms, p95 17.59 ms, p99 18.00 ms, worst 24.9 ms) >= 30
PASS AC-G1: sustained-pan: trace 60 fps, in-page rAF 59.9 fps, p95 frame 17.61 ms
PASS AC-G1: sustained-zoom: trace 60 fps, in-page rAF 59.9 fps, p95 frame 17.57 ms
PASS AC-G1: input-pan frame cadence 16.79 ms is explained by the CDP input round-trip on a BLANK page (16.5 ms/move + 8 ms wait): it measures input rate, not render capacity
PASS AC-G1: synthetic-drag-pan: sigma's own drag captor moved the camera (before {"x":0.5857005589969959,"y":0.6678924822223631,"angle":0,"ratio":19.45979926100649} -> after {"x":-5.041625968125792,"y":1.1733518524279458,"angle":0,"ratio":19.45979926100649}, target sigma-mouse)
PASS AC-G1: synthetic-drag-pan: real input handlers at one event per frame, trace 60 fps, in-page rAF 59.9 fps, p95 frame 17.61 ms (360 frames)
PASS AC-G1: synthetic-wheel-zoom: sigma's own wheel captor moved the camera (before {"x":-5.041625968125792,"y":1.1733518524279458,"angle":0,"ratio":19.45979926100649} -> after {"x":-5.058831282945767,"y":1.11255734725792,"angle":0,"ratio":6.005035719174343}, target sigma-mouse)
PASS AC-G1: synthetic-wheel-zoom: real input handlers at one event per frame, trace 60 fps, in-page rAF 59.9 fps, p95 frame 17.74 ms (361 frames)
PASS AC-G1: headroom probe at 4x CPU throttle: trace 60 fps, p95 frame 18.27 ms (>= 30)
PASS AC-G1: sigma repainted 2257 times across all phases (input and animation really drove the camera)
PASS AC-G1: per-render CPU cost median 0.30 ms, p95 1.00 ms (beforeRender to afterRender, 2257 renders incl. real mouse/wheel input phases)

all spike checks passed
exit=0
```

Per-phase trace results (`out/ac-g1.json`), phase / ms / DrawFrames / median frame ms / p95 ms / median fps / in-page rAF fps:

```
input-pan             3086  150  16.79  33.66  59.6  59.9
input-zoom            5452  301  16.70  32.40  59.9  59.9
synthetic-drag-pan    6022  360  16.67  17.61  60.0  59.9
synthetic-wheel-zoom  6015  361  16.68  17.74  60.0  59.9
sustained-pan         6027  362  16.66  17.61  60.0  59.9
sustained-zoom        6015  361  16.66  17.57  60.0  59.9
sustained-zoom-cpu4x  6021  361  16.66  18.27  60.0  59.9
```

The full machine-readable results are committed beside the spike: `apps/graph-explorer-web/spike/out/{ac-g1,ac-g2,ac-g4}.json`,
and `run-all.log`; the screenshots `out/g2-after-expand.png` and `out/g2-zoomed-members.png` are regenerated by the checks and git-ignored.

## Lifecycle

The spike is deleted after G-6 adopts the result (ITEMS.md G-0 write scope). G-6 should copy `src/theme.ts` (kind/rel
tables), the `primitives`/`styles` option shape and `src/expand.ts`'s fixed-neighbour subgraph layout
into the canvas adapter and layout engine.

## Re-verification (2026-10-28)

Re-run of the spike from a fresh isolated install (`cp package.spike.json package.json && pnpm install --ignore-workspace --lockfile=false && node scripts/run-all.mjs`) in a clean checkout at `37ef5d9a`. Chrome 156.0.8078.73 (Google Chrome, via playwright-core 1.64.1), vite 8.3.5, typescript 7.0.2. Thresholds unchanged. Machine: 10 CPUs, load average at the start of each run 34.5 / 74.9 (1-min), 60-70 throughout; the host never went quiet, so both runs are load-affected.

| AC | Run 1 (`run-all.mjs` exit 0) | Run 2 (`run-all.mjs` exit 0) |
|----|------------------------------|------------------------------|
| AC-G1 sustained pan+zoom (trace) | PASS: 60.0 fps median, p95 18.45 ms (721 frames); 4x CPU throttle 60.2 fps, p95 18.94 ms | PASS: 59.9 fps median, p95 18.22 ms; 4x CPU throttle 60.1 fps, p95 18.89 ms |
| AC-G1 real-CDP-input `input-pan` | 30.5 fps, median 32.76 ms, p95 49.88 ms (load-affected: the CDP input round-trip on a loaded host) | 59.6 fps, median 16.78 ms, p95 32.19 ms |
| AC-G1 real-CDP-input `input-zoom` | 314 frames, median 16.71 ms, p95 21.13 ms | 59.7 fps, median 16.75 ms, p95 18.64 ms |
| AC-G2 | PASS: 8 kinds distinct, 0/4999 existing nodes moved, swap 128.4 ms | PASS (all checks, exit 0) |
| AC-G3 | PASS (decision section unchanged, no measurement) | n/a |
| AC-G4 | PASS: 181591 B gzip JS (< 350 kB), raw 676509 B | PASS: 181591 B gzip JS |

The `input-pan` figure in run 1 is the only phase below 60 fps; it is an input-injection cadence figure, which the harness already classifies as input rate rather than render capacity, and it recovered in run 2 under comparable load. Both runs match the original numbers (bundle 181631 B then, 181591 B now; sustained 60 fps).
