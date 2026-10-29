/**
 * Seeded fault (red, then green): n8 with the original five-name pattern the negative controls for the newer primitives
 * and for multiple hits per file fail.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readProductionSources, scanSources, stripComments } from '../test/source-guards';

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
/** Every timer, scheduler, socket and cross-context message primitive: none may appear in code under `src/live`. */
const PRIMITIVES = [
  'WebSocket',
  'EventSource',
  'setInterval',
  'setTimeout',
  'setImmediate',
  'requestAnimationFrame',
  'requestIdleCallback',
  'queueMicrotask',
  'BroadcastChannel',
  'MessageChannel',
  'SharedWorker',
] as const;
const TIMER_OR_SOCKET = new RegExp(`\\b(${PRIMITIVES.join('|')})\\b`, 'g');
/** Bracket access on a global (`globalThis['set' + 'Timeout']`) hides the name from the pattern above, so it is banned. */
const GLOBAL_BRACKET = /\b(globalThis|window|self|global)\s*\[/g;

/** Every timer / socket primitive and global bracket access found in code (comments stripped), one entry per hit. */
function scanLive(files: ReadonlyArray<{ path: string; text: string }>): string[] {
  return files
    .filter((f) => f.path.startsWith('src/live/'))
    .flatMap((f) => {
      const code = stripComments(f.text);
      const hits = [...code.matchAll(TIMER_OR_SOCKET)].map((m) => ({ at: m.index ?? 0, name: m[1] ?? '' }));
      const brackets = [...code.matchAll(GLOBAL_BRACKET)].map((m) => ({ at: m.index ?? 0, name: `${m[1] ?? ''}[...]` }));
      return [...hits, ...brackets].sort((x, y) => x.at - y.at).map((h) => `${f.path}: ${h.name}`);
    });
}

describe('src/live has no push channel and no timer', () => {
  it('080bc7ba AC-G85c / AC-UI53 no WebSocket and no setInterval / setTimeout in src/live/**', () => {
    const files = readProductionSources(APP_ROOT).filter((f) => f.path.startsWith('src/live/'));
    expect(files.map((f) => f.path)).toEqual(expect.arrayContaining(['src/live/refresh.ts', 'src/live/focus.ts']));
    expect(scanLive(files)).toEqual([]);
    expect(scanSources(files).filter((v) => v.rule === 'forbidden-channel')).toEqual([]);
  });

  it('080bc7ba AC-G85c negative control: the scan trips on each forbidden primitive and ignores comments', () => {
    const f = (text: string) => [{ path: 'src/live/x.ts', text }];
    for (const name of PRIMITIVES) {
      expect(scanLive(f(`${name}(tick, 1000);`))).toEqual([`src/live/x.ts: ${name}`]);
    }
    expect(scanLive(f('const s = new WebSocket(u);'))).toEqual(['src/live/x.ts: WebSocket']);
    expect(scanLive(f('globalThis["set" + "Timeout"](tick, 1)'))).toEqual(['src/live/x.ts: globalThis[...]']);
    expect(scanLive(f("window['queueMicrotask'](tick)"))).toEqual(['src/live/x.ts: window[...]', 'src/live/x.ts: queueMicrotask']);
    expect(scanLive(f('// no setInterval here\n/* WebSocket */ const a = 1;'))).toEqual([]);
    expect(scanLive([{ path: 'src/other/x.ts', text: 'setInterval(a, 1)' }])).toEqual([]);
  });

  it('080bc7ba AC-G85c reports every hit of a file, not only the first', () => {
    const text = 'setTimeout(a, 1);\nqueueMicrotask(b);\nnew BroadcastChannel("x");\nsetTimeout(c, 2);';
    expect(scanLive([{ path: 'src/live/x.ts', text }])).toEqual([
      'src/live/x.ts: setTimeout',
      'src/live/x.ts: queueMicrotask',
      'src/live/x.ts: BroadcastChannel',
      'src/live/x.ts: setTimeout',
    ]);
  });
});
