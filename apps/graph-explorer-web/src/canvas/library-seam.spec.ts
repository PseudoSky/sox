/**
 * Tier: static source scan (reads the repo's own files, no rendering).
 * Failure mode guarded: a renderer-library import leaking outside the adapter folder, which would make the library un-swappable.
 * Fidelity gap: a text scan, not a module-graph analysis: a dynamic import built from a string would not be seen.
 */
/**
 * 7aa7ca41 AC-UI1: the renderer library is swappable because nothing outside the adapter names it.
 *
 * Seeded fault (red evidence): add `import Sigma from 'sigma';` to src/canvas/GraphCanvas.tsx and this spec fails.
 */
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readProductionSources, stripComments, type SourceFile } from '../test/source-guards';

const APP_ROOT = resolve(__dirname, '../..');

// Exact package names (or subpaths of them), never a bare prefix: `sigma`, `sigma/rendering`, `three`, `three/examples/...`
// match; `sigmatic` and `three-utils` do not. The graphology family (`graphology`, `graphology-layout-forceatlas2`, ...) and the
// scoped renderer packages are listed explicitly.
export const RENDERER_LIB = /^(?:sigma|@sigma\/[^/]+|@react-sigma\/[^/]+|cytoscape|graphology(?:-[a-z0-9-]+)?|d3-force|three|pixi(?:\.js)?|@pixi\/[^/]+)(?:\/|$)/;
export const LAYOUT_LIB = /^graphology(?:-[a-z0-9-]+)?(?:\/|$)/;

function moduleSpecifiers(text: string): string[] {
  const code = stripComments(text);
  const out: string[] = [];
  const patterns = [/\bfrom\s+['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g, /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g, /^\s*import\s+['"]([^'"]+)['"]/gm];
  for (const re of patterns) for (const m of code.matchAll(re)) out.push(m[1] as string);
  return out;
}

function libraryViolations(files: readonly SourceFile[]): string[] {
  const bad: string[] = [];
  for (const f of files) {
    if (!f.path.startsWith('src/')) continue;
    const inAdapter = f.path.startsWith('src/canvas/adapter/');
    const inLayout = f.path.startsWith('src/canvas/layout/');
    for (const spec of moduleSpecifiers(f.text)) {
      if (!RENDERER_LIB.test(spec)) continue;
      const allowed = inAdapter || (inLayout && LAYOUT_LIB.test(spec));
      if (!allowed) bad.push(`${f.path} imports ${spec}`);
    }
  }
  return bad;
}

describe('7aa7ca41 AC-UI1 renderer library seam', () => {
  it('graph-ui-5 blind-review CAN-AC5 the matcher accepts exactly the renderer packages and their subpaths and rejects look-alikes', () => {
    for (const ok of ['sigma', 'sigma/rendering', 'three', 'three/examples/jsm/controls/OrbitControls', 'graphology', 'graphology-layout-forceatlas2', '@react-sigma/core', '@sigma/node-border', 'cytoscape', 'd3-force', 'pixi.js', '@pixi/core']) {
      expect(RENDERER_LIB.test(ok), ok).toBe(true);
    }
    for (const no of ['sigmatic', 'sigma-utils', 'three-utils', 'threejs', 'threeish/core', 'cytoscape-popper', 'd3-force-3d', 'pixie', 'graphologyx', '@react-sigmas/core', '@types/three', 'react', './sigma', '../three']) {
      expect(RENDERER_LIB.test(no), no).toBe(false);
    }
    expect(LAYOUT_LIB.test('graphology-layout')).toBe(true);
    expect(LAYOUT_LIB.test('graphologyx')).toBe(false);
  });

  it('graph-ui-5 blind-review CAN-AC5 a look-alike import outside the adapter is not reported, a real renderer import is', () => {
    const files: SourceFile[] = [
      { path: 'src/panels/a.ts', text: "import x from 'sigmatic';\nimport y from 'three-utils';\n" },
      { path: 'src/panels/b.ts', text: "import t from 'three/examples/jsm/x';\n" },
    ];
    expect(libraryViolations(files)).toEqual(['src/panels/b.ts imports three/examples/jsm/x']);
  });

  it('7aa7ca41 AC-UI1 negative control: a library import outside the adapter is reported, inside it is not', () => {
    const files: SourceFile[] = [
      { path: 'src/canvas/GraphCanvas.tsx', text: "import Sigma from 'sigma';\n" },
      { path: 'src/panels/Legend.tsx', text: "import Graph from 'graphology';\n" },
      { path: 'src/canvas/palette.ts', text: "const g = await import('cytoscape');\n" },
      { path: 'src/canvas/other.ts', text: "const g = require('@react-sigma/core');\n" },
      { path: 'src/canvas/adapter/sigma.ts', text: "import Sigma from 'sigma';\nimport Graph from 'graphology';\n" },
      { path: 'src/canvas/layout/compute.ts', text: "import Graph from 'graphology';\nimport fa2 from 'graphology-layout-forceatlas2';\n" },
      { path: 'src/canvas/layout/bad.ts', text: "import Sigma from 'sigma';\n" },
      { path: 'src/canvas/commented.ts', text: "// import Sigma from 'sigma';\n/* import G from 'graphology'; */\n" },
    ];
    expect(libraryViolations(files).sort()).toEqual([
      'src/canvas/GraphCanvas.tsx imports sigma',
      'src/canvas/layout/bad.ts imports sigma',
      'src/canvas/other.ts imports @react-sigma/core',
      'src/canvas/palette.ts imports cytoscape',
      'src/panels/Legend.tsx imports graphology',
    ]);
  });

  it('7aa7ca41 AC-UI1 only src/canvas/adapter imports sigma or other renderer libraries; layout alone may import graphology', () => {
    const files = readProductionSources(APP_ROOT);
    expect(files.some((f) => f.path === 'src/canvas/adapter/sigma.ts')).toBe(true);
    expect(libraryViolations(files)).toEqual([]);
  });

  it('7aa7ca41 AC-UI1 the sigma adapter is the single importer of sigma', () => {
    const importers = readProductionSources(APP_ROOT)
      .filter((f) => moduleSpecifiers(f.text).some((s) => s === 'sigma' || s.startsWith('sigma/')))
      .map((f) => f.path);
    expect(importers).toEqual(['src/canvas/adapter/sigma.ts']);
  });
});
