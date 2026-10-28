// Runs every AC check in order (build first). Exits non-zero if any check fails.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { ROOT } from './lib.mjs';

const steps = [
  ['typecheck', ['pnpm', 'exec', 'tsc', '--noEmit']],
  ['build', ['pnpm', 'exec', 'vite', 'build']],
  ['AC-G4', [process.execPath, 'scripts/check-ac-g4.mjs']],
  ['AC-G2', [process.execPath, 'scripts/check-ac-g2.mjs']],
  ['AC-G1', [process.execPath, 'scripts/check-ac-g1.mjs']],
];
let failed = 0;
for (const [name, args] of steps) {
  console.log(`\n=== ${name} ===`);
  const [cmd, ...rest] = args.map((a) => (a.startsWith('scripts') ? resolve(ROOT, a) : a));
  const r = spawnSync(cmd, rest, { cwd: ROOT, stdio: 'inherit', shell: false });
  if (r.status !== 0) { failed++; console.error(`${name} FAILED (exit ${r.status})`); }
}
console.log(failed ? `\n${failed} step(s) failed` : '\nall spike checks passed');
process.exit(failed ? 1 : 0);
