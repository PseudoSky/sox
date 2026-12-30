#!/usr/bin/env node
/**
 * Writes tools/backlog-legacy-ids.json: every BL-/BUG-/DEBT- id that was ever an
 * entry in a BACKLOG.md of this repository. The backlog store identifies items by
 * uid and does not keep these ids, so git history is their only register. The set
 * is closed (the files were retired on 2026-08-07); rerun only to repair it.
 * Needs a full clone.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const git = (args, input) => execFileSync('git', args, { encoding: 'utf8', input, maxBuffer: 1 << 30 });
if (git(['rev-parse', '--is-shallow-repository']).trim() !== 'false') {
  console.error('snapshot-legacy-backlog-ids: needs a full clone (this one is shallow)');
  process.exit(1);
}

const blobs = new Set();
for (const line of git(['log', '--all', '--raw', '--no-abbrev', '--format=', '--', 'BACKLOG.md', '**/BACKLOG.md']).split('\n')) {
  const after = line.startsWith(':') ? line.split(/\s+/)[3] : '';
  if (after && !/^0+$/.test(after)) blobs.add(after);
}

// An id counts when it opens a heading, a checklist entry or a table row; a mention in prose does not.
const ENTRY = /^(?:#{2,6}|[-*] \[[ x~]\]|\|)\s*[~*`[ ]*((?:BL|BUG|DEBT)-\d{1,4})\b/gm;
const ids = new Set([...git(['cat-file', '--batch'], `${[...blobs].join('\n')}\n`).matchAll(ENTRY)].map((m) => m[1]));
const sorted = [...ids].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
writeFileSync(fileURLToPath(new URL('./backlog-legacy-ids.json', import.meta.url)), `${JSON.stringify(sorted, null, 0)}\n`);
console.log(`snapshot-legacy-backlog-ids: ${sorted.length} ids from ${blobs.size} versions of BACKLOG.md`);
