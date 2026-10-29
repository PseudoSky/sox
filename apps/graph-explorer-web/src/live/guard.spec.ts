import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readProductionSources, scanSources, stripComments } from '../test/source-guards';

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const TIMER_OR_SOCKET = /\b(WebSocket|EventSource|setInterval|setTimeout|requestAnimationFrame)\b/;

/** Names of the timer / socket primitives found in code (comments stripped), per file. */
function scanLive(files: ReadonlyArray<{ path: string; text: string }>): string[] {
  return files
    .filter((f) => f.path.startsWith('src/live/'))
    .flatMap((f) => {
      const hit = TIMER_OR_SOCKET.exec(stripComments(f.text));
      return hit === null ? [] : [`${f.path}: ${hit[1]}`];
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
    expect(scanLive(f('const s = new WebSocket(u);'))).toEqual(['src/live/x.ts: WebSocket']);
    expect(scanLive(f('setInterval(tick, 1000);'))).toEqual(['src/live/x.ts: setInterval']);
    expect(scanLive(f('setTimeout(tick, 1000);'))).toEqual(['src/live/x.ts: setTimeout']);
    expect(scanLive(f('// no setInterval here\n/* WebSocket */ const a = 1;'))).toEqual([]);
    expect(scanLive([{ path: 'src/other/x.ts', text: 'setInterval(a, 1)' }])).toEqual([]);
  });
});
