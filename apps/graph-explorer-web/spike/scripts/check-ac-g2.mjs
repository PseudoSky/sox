// AC-G2: >= 6 node kinds distinguished by colour/shape/size, >= 4 edge rels by colour,
// and a meta-node CLICK swapping one meta-node for 40 members with displacement 0 for every existing node.
// Reads values back from the renderer (sigma display data), not from the spike's own tables.
import { assertAc, glInfo, openPage, record, startServer } from './lib.mjs';

const failures = [];
const server = await startServer(4174);
const { browser, page, logs } = await openPage(server.url);
try {
  const gl = await glInfo(page);
  const counts = await page.evaluate(() => window.__spike.counts());
  assertAc('AC-G2', counts.nodes === 5000 && counts.edges === 12000 && counts.kinds === 8 && counts.rels === 5 && counts.meta === 200,
    `fixture ${JSON.stringify(counts)}`, failures);

  const kinds = await page.evaluate(() => {
    const g = window.__spike.graph; const seen = new Map();
    g.forEachNode((id, a) => { if (!seen.has(a.kind)) seen.set(a.kind, window.__spike.displayOf(id)); });
    return Object.fromEntries(seen);
  });
  const tuples = new Set(Object.values(kinds).map((d) => `${d.shape}|${d.color}|${d.size}`));
  const colours = new Set(Object.values(kinds).map((d) => d.color));
  const shapes = new Set(Object.values(kinds).map((d) => d.shape));
  assertAc('AC-G2', Object.keys(kinds).length >= 6 && tuples.size >= 6, `${tuples.size} distinct (shape|colour|size) tuples over ${Object.keys(kinds).length} kinds (${colours.size} colours, ${shapes.size} shapes) read back from sigma`, failures);
  assertAc('AC-G2', colours.size >= 6, `>= 6 kinds distinguishable by colour alone (${colours.size})`, failures);

  const rels = await page.evaluate(() => {
    const g = window.__spike.graph; const seen = new Map();
    g.forEachEdge((id, a) => { if (!seen.has(a.rel)) seen.set(a.rel, window.__spike.edgeDisplayOf(id).color); });
    return Object.fromEntries(seen);
  });
  assertAc('AC-G2', new Set(Object.values(rels)).size >= 4, `${new Set(Object.values(rels)).size} distinct edge colours over ${Object.keys(rels).length} rels: ${JSON.stringify(rels)}`, failures);

  await page.screenshot({ path: 'out/g2-before-expand.png' });

  // --- expand via a real mouse click on meta-node c5 ---
  const target = 'c5';
  const { ids, pos, gpos } = await page.evaluate((t) => {
    const ids = window.__spike.graph.nodes().filter((n) => n !== t);
    return { ids, pos: window.__spike.positionsOf(ids), gpos: ids.map((n) => [window.__spike.graph.getNodeAttribute(n, 'x'), window.__spike.graph.getNodeAttribute(n, 'y')]) };
  }, target);
  const click = await page.evaluate((t) => {
    const s = window.__spike; const a = s.graph.getNodeAttributes(t);
    const v = s.sigma.graphToViewport({ x: a.x, y: a.y });
    const r = s.sigma.getContainer().getBoundingClientRect();
    return { x: r.left + v.x, y: r.top + v.y };
  }, target);
  await page.mouse.move(click.x, click.y);
  await page.mouse.click(click.x, click.y);
  await page.waitForFunction(() => window.__lastExpand !== undefined, null, { timeout: 5000 });
  const res = await page.evaluate(() => window.__lastExpand);
  const after = await page.evaluate((ids) => window.__spike.positionsOf(ids), ids);
  const gafter = await page.evaluate((ids) => ids.map((n) => [window.__spike.graph.getNodeAttribute(n, 'x'), window.__spike.graph.getNodeAttribute(n, 'y')]), ids);
  let moved = 0; let maxD = 0;
  const cmp = (a, b) => a.forEach((p, i) => { const q = b[i]; const d = Math.hypot(q[0] - p[0], q[1] - p[1]); if (d > 0) moved++; if (d > maxD) maxD = d; });
  cmp(pos, after); cmp(gpos, gafter); // renderer-resolved (normalised) coordinates AND graph coordinates
  const post = await page.evaluate((t) => ({ hasMeta: window.__spike.graph.hasNode(t), order: window.__spike.graph.order, memberEdges: window.__spike.graph.filterEdges((_e, _a, s, d) => s.startsWith(t + ':') || d.startsWith(t + ':')).length }), target);
  assertAc('AC-G2', res.metaId === target, `real mouse click at (${click.x.toFixed(0)},${click.y.toFixed(0)}) hit meta-node ${res.metaId}`, failures);
  assertAc('AC-G2', res.added === 40 && res.removed === 1 && !post.hasMeta && post.order === 5000 - 1 + 40, `swap: +${res.added} members, -${res.removed} meta, graph order ${post.order}`, failures);
  assertAc('AC-G2', moved === 0 && maxD === 0 && ids.length === 4999 && gpos.length === 4999, `displacement 0: ${moved}/${ids.length} existing nodes moved, max displacement ${maxD} (checked on graph x/y and on sigma display x/y, before vs after; 2 x 4999 comparisons)`, failures);
  assertAc('AC-G2', post.memberEdges > 0, `${post.memberEdges} edges connect the new members to existing nodes`, failures);
  assertAc('AC-G2', res.layoutMs < 1000, `incoming layout + swap took ${res.layoutMs.toFixed(1)} ms`, failures);

  // negative control: the displacement metric must be able to fail
  const ctl = await page.evaluate(() => window.__spike.expand('c9', { naiveFreeNeighbours: true }));
  assertAc('AC-G2', ctl.existingMoved > 0, `negative control (neighbours left free) moved ${ctl.existingMoved} existing nodes, so the metric detects displacement`, failures);

  await page.screenshot({ path: 'out/g2-after-expand.png' });
  // zoomed view of the freshly expanded area: shows kinds (shape+colour) and rels (edge colour) legibly
  await page.evaluate(() => {
    const s = window.__spike;
    const d = s.sigma.getNodeDisplayData(s.graph.nodes().find((n) => n.startsWith('c5:')));
    s.sigma.getCamera().setState({ x: d.x, y: d.y, ratio: 0.03, angle: 0 });
  });
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'out/g2-zoomed-members.png', clip: { x: 350, y: 200, width: 700, height: 500 } });
  record('ac-g2', { gl, counts, kinds, rels, click, res, moved, maxD, post, control: ctl, consoleLogs: logs });
} finally {
  await browser.close(); server.stop();
}
if (failures.length) { console.error(`${failures.length} AC-G2 check(s) failed`); process.exit(1); }
