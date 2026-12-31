/**
 * tools/lib/scan-tracked.mjs replaced the `rg` calls in the backlog citation
 * tools: CI runners have no ripgrep.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error — plain ESM tool, no declarations
import { scanTracked } from '../tools/lib/scan-tracked.mjs';

let root: string;
function write(rel: string, content: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'scan-tracked-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('scanTracked', () => {
  it('reports every match with its file and line', () => {
    write('a/b.ts', 'none\nBL-1 and BUG-22\n');

    expect(scanTracked(root, ['a/b.ts'], /\b(?:BL|BUG)-\d+\b/g)).toEqual([
      { file: 'a/b.ts', line: 2, match: 'BL-1' },
      { file: 'a/b.ts', line: 2, match: 'BUG-22' },
    ]);
  });

  it('skips dot paths, symlinks, binary files and files deleted from the tree', () => {
    write('.hidden/x.ts', 'BL-1\n');
    write('bin.dat', 'BL-1\0');
    write('real.ts', 'BL-2\n');
    symlinkSync(join(root, 'real.ts'), join(root, 'link.ts'));

    const files = ['.hidden/x.ts', 'bin.dat', 'link.ts', 'gone.ts', 'real.ts'];

    expect(scanTracked(root, files, /BL-\d/g)).toEqual([{ file: 'real.ts', line: 1, match: 'BL-2' }]);
  });
});
