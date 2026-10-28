// AC-G4: total gzip JS of the production spike bundle (incl. React 19, react-dom, sigma 4, graphology, FA2) < 350 kB.
// kB = 1000 bytes (the stricter reading). gzip level 9 via node:zlib; the number is over every .js file in dist/.
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ROOT, assertAc, record } from './lib.mjs';

const failures = [];
const dir = resolve(ROOT, 'dist/assets');
const files = readdirSync(dir).filter((f) => f.endsWith('.js'));
const rows = files.map((f) => { const buf = readFileSync(resolve(dir, f)); return { file: f, raw: buf.length, gzip: gzipSync(buf, { level: 9 }).length, text: buf.toString() }; });
const total = rows.reduce((a, r) => a + r.gzip, 0);
const all = rows.map((r) => r.text).join('\n');
assertAc('AC-G4', rows.length >= 1, `${rows.length} JS file(s): ${rows.map((r) => `${r.file} raw ${r.raw} B gzip ${r.gzip} B`).join('; ')}`, failures);
assertAc('AC-G4', /react\.dev\/errors|react\.production|Scheduler|__CLIENT_INTERNALS_DO_NOT_USE/.test(all), 'bundle contains React/react-dom (marker found)', failures);
assertAc('AC-G4', /forceatlas2|ForceAtlas2|scalingRatio/.test(all) && /SigmaContainer|useSigma|sigma/i.test(all), 'bundle contains sigma + @react-sigma + graphology-layout-forceatlas2', failures);
assertAc('AC-G4', total < 350_000, `total gzip JS ${total} B = ${(total / 1000).toFixed(1)} kB < 350 kB (headroom ${(350 - total / 1000).toFixed(1)} kB)`, failures);
record('ac-g4', { files: rows.map(({ text: _t, ...r }) => r), totalGzipBytes: total, totalGzipKB: +(total / 1000).toFixed(2) });
if (failures.length) { console.error(`${failures.length} AC-G4 check(s) failed`); process.exit(1); }
