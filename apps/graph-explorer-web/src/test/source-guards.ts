/**
 * Static guards over the app sources (9ff9ba0e AC-G38, AC-UI37). Pure functions over `{ path, text }` so the specs can
 * prove each rule trips on a fixture (negative control) before trusting it on the real tree.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export interface SourceFile {
  /** Path relative to the app root, using `/`. */
  path: string;
  text: string;
}

export interface GuardViolation {
  rule: 'raw-network' | 'wire-import' | 'path-literal' | 'forbidden-channel';
  path: string;
  detail: string;
}

export const CLIENT_FILE = 'src/api/client.ts';
export const OPS_FILE = 'src/api/ops.ts';

/** Remove comments, keeping string / template / regex-free code intact enough for line-level guards. */
export function stripComments(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i] ?? '';
    const d = src[i + 1] ?? '';
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '/' && d === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
    } else if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += c;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\') {
          out += src[i] ?? '';
          i++;
        }
        out += src[i] ?? '';
        i++;
      }
      out += quote;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Replace the contents of string and template literals with spaces (quotes kept) so words inside them cannot match. */
export function blankStrings(code: string): string {
  let out = '';
  let i = 0;
  const n = code.length;
  while (i < n) {
    const c = code[i] ?? '';
    if (c === '"' || c === "'" || c === '`') {
      out += c;
      i++;
      while (i < n && code[i] !== c) {
        if (code[i] === '\\') {
          out += ' ';
          i++;
        }
        out += ' ';
        i++;
      }
      out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const RAW_NETWORK = /\bfetch\s*\(|\bXMLHttpRequest\b/;
/** The global `fetch` used as a value (`const f = fetch`, `run(fetch)`, `{ fetch }`): not a property (`.fetch`) and not a key (`fetch:`, `fetch?:`), but a ternary branch (`c ? fetch : g`) counts. */
const FETCH_IDENTIFIER = /(?<![.\w$])fetch\b(?!\s*\??:)|(?<=\?\s*)fetch\b(?=\s*:)/;
/** `globalThis.fetch`, `window?.fetch`, `self['fetch']`, ... */
const FETCH_ON_GLOBAL = /\b(?:globalThis|window|self|top|parent|frames|global)\s*(?:\??\.\s*fetch\b|\[\s*['"`]fetch['"`]\s*\])/;
const FORBIDDEN_CHANNEL = /\b(WebSocket|EventSource)\b|\bsendBeacon\b|\bAuthorization\b|\bBearer\b/;
const PATH_LITERAL = /(['"`])\/api(\/|\1)/;
const IMPORT_STATEMENT = /(?:^|[\n;])\s*(import|export)\s+(type\s+)?(?:[^;'"]*?\sfrom\s+)?['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const GRAPH_SOURCE = '@adhd/sox-graph-source';

export function scanSources(files: readonly SourceFile[]): GuardViolation[] {
  const out: GuardViolation[] = [];
  for (const f of files) {
    const code = stripComments(f.text);
    if (
      f.path !== CLIENT_FILE &&
      (RAW_NETWORK.test(code) || FETCH_IDENTIFIER.test(blankStrings(code)) || FETCH_ON_GLOBAL.test(code))
    ) {
      out.push({ rule: 'raw-network', path: f.path, detail: 'fetch / XMLHttpRequest (called, aliased or reached through a global) outside src/api/client.ts' });
    }
    if (FORBIDDEN_CHANNEL.test(code)) {
      out.push({ rule: 'forbidden-channel', path: f.path, detail: 'WebSocket / EventSource / sendBeacon / Authorization / Bearer is not allowed (no auth, no sockets)' });
    }
    if (f.path !== OPS_FILE && PATH_LITERAL.test(code)) {
      out.push({ rule: 'path-literal', path: f.path, detail: 'hand-written /api path literal outside src/api/ops.ts' });
    }
    for (const m of code.matchAll(IMPORT_STATEMENT)) {
      const [, , typeOnly, spec] = m;
      if (spec === undefined || !spec.startsWith(GRAPH_SOURCE)) continue;
      if (spec !== `${GRAPH_SOURCE}/wire`) out.push({ rule: 'wire-import', path: f.path, detail: `imports ${spec}; only ${GRAPH_SOURCE}/wire is allowed` });
      else if (typeOnly === undefined) out.push({ rule: 'wire-import', path: f.path, detail: `${spec} must be imported with "import type"` });
    }
    for (const m of code.matchAll(DYNAMIC_IMPORT)) {
      const spec = m[1];
      if (spec !== undefined && spec.startsWith(GRAPH_SOURCE)) {
        out.push({ rule: 'wire-import', path: f.path, detail: `dynamic import of ${spec}` });
      }
    }
  }
  return out;
}

function walk(dir: string, acc: string[]): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, acc);
    else acc.push(full);
  }
  return acc;
}

/** Production sources of the app: `.ts` / `.tsx` under `src`, minus specs, test helpers and the generated schema. */
export function readProductionSources(appRoot: string): SourceFile[] {
  const root = resolve(appRoot);
  return walk(join(root, 'src'), [])
    .map((abs) => relative(root, abs).split('\\').join('/'))
    .filter((p) => /\.(ts|tsx)$/.test(p))
    .filter((p) => !/\.spec\.(ts|tsx)$/.test(p))
    .filter((p) => !p.startsWith('src/test/'))
    .filter((p) => !p.startsWith('src/api/generated/'))
    .sort()
    .map((p) => ({ path: p, text: readFileSync(join(root, p), 'utf8') }));
}
