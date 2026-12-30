/**
 * Every match of a pattern in the given files, with its line number. Plain node,
 * because CI runners and fresh machines do not have ripgrep. Like a default `rg`
 * run it skips dot-files and dot-directories, symlinks and binary files.
 */
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** @param {RegExp} pattern a global regex. @returns {{file: string, line: number, match: string}[]} */
export function scanTracked(root, files, pattern) {
  const hits = [];
  for (const file of files) {
    if (file.split('/').some((part) => part.startsWith('.'))) continue;
    const full = path.join(root, file);
    let text;
    try {
      if (!lstatSync(full).isFile()) continue;
      text = readFileSync(full, 'utf8');
    } catch (error) {
      // Tracked but deleted in the working tree.
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (text.includes('\0')) continue;
    text.split('\n').forEach((content, index) => {
      for (const found of content.matchAll(pattern)) hits.push({ file, line: index + 1, match: found[0] });
    });
  }
  return hits;
}
