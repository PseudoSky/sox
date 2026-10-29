/**
 * Build verification for `dist/` (9ff9ba0e AC-G37 + the UI-SPEC section 7 bundle budget). Run by the `build` target
 * after `vite build`, and imported by the AC-G37 spec to assert on the real artifact.
 *
 * AC-G37: `dist/index.html` exists and no file under `dist` references an `http(s)://` URL to a non-loopback host.
 *
 * Policy, by file type:
 *  - `.html` / `.css` / `.json` / `.svg` / `.webmanifest`: zero tolerance. These are fetched by the browser, so any
 *    non-loopback `http(s)` URL is a violation (a CDN link, a web font, a tracker).
 *  - `.js`: URL-shaped string literals are not fetches. The only ones the bundle may carry are the entries of
 *    `NON_FETCHED_URL_ALLOWLIST` below, matched EXACTLY; every entry states why it is never requested. Adding an
 *    entry is a reviewed decision, not a way to make the scan pass.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DIST = resolve(HERE, '../dist');

/** UI-SPEC section 7: gzip size of the initial-route JavaScript (React + default renderer). */
export const INITIAL_JS_GZIP_BUDGET_BYTES = 350 * 1000;

export interface AllowedUrl {
  url: string;
  reason: string;
}

export const NON_FETCHED_URL_ALLOWLIST: readonly AllowedUrl[] = [
  { url: 'http://www.w3.org/2000/svg', reason: 'SVG XML namespace identifier passed to createElementNS; never requested' },
  { url: 'http://www.w3.org/1999/xhtml', reason: 'XHTML XML namespace identifier; never requested' },
  { url: 'http://www.w3.org/1998/Math/MathML', reason: 'MathML XML namespace identifier; never requested' },
  { url: 'http://www.w3.org/1999/xlink', reason: 'xlink XML namespace identifier for SVG attributes; never requested' },
  { url: 'http://www.w3.org/XML/1998/namespace', reason: 'xml: attribute namespace identifier; never requested' },
  { url: 'https://react.dev/errors/', reason: 'prefix of the documentation link inside React production error messages; never requested' },
];

const STRICT_EXTENSIONS = new Set(['.html', '.htm', '.css', '.json', '.svg', '.webmanifest', '.xml', '.txt']);
const SCANNED_EXTENSIONS = new Set([...STRICT_EXTENSIONS, '.js', '.mjs', '.map']);

const URL_PATTERN = /https?:\/\/[^\s"'`<>)\\]+/g;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export interface Violation {
  file: string;
  url: string;
}

export interface ScanResult {
  /** Number of files that were scanned (guards against a vacuous pass on an empty dist). */
  filesScanned: number;
  hasIndexHtml: boolean;
  violations: Violation[];
  /** Allowlisted JS literals that were seen, for the record. */
  allowedSeen: string[];
  jsGzipBytes: number;
}

function extensionOf(file: string): string {
  const i = file.lastIndexOf('.');
  return i < 0 ? '' : file.slice(i).toLowerCase();
}

export function isLoopbackUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch (error) {
    // An unparseable URL-shaped string cannot be shown to be loopback, so it is reported as a violation.
    console.warn(`scan-dist: could not parse ${JSON.stringify(url)}; treating it as non-loopback`, error);
    return false;
  }
  return LOOPBACK_HOSTS.has(host);
}

function isAllowlisted(url: string): boolean {
  return NON_FETCHED_URL_ALLOWLIST.some((a) => url === a.url);
}

/** Pure classification of one file's text. */
export function findViolations(file: string, text: string): { violations: Violation[]; allowedSeen: string[] } {
  const strict = STRICT_EXTENSIONS.has(extensionOf(file));
  const violations: Violation[] = [];
  const allowedSeen: string[] = [];
  for (const url of text.match(URL_PATTERN) ?? []) {
    if (isLoopbackUrl(url)) continue;
    if (!strict && isAllowlisted(url)) {
      allowedSeen.push(url);
      continue;
    }
    violations.push({ file, url });
  }
  return { violations, allowedSeen };
}

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full)));
    else out.push(full);
  }
  return out;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function scanDist(dist: string = DEFAULT_DIST): Promise<ScanResult> {
  if (!(await isDirectory(dist))) {
    return { filesScanned: 0, hasIndexHtml: false, violations: [], allowedSeen: [], jsGzipBytes: 0 };
  }
  const files = await listFiles(dist);
  const result: ScanResult = {
    filesScanned: 0,
    hasIndexHtml: files.some((f) => relative(dist, f) === 'index.html'),
    violations: [],
    allowedSeen: [],
    jsGzipBytes: 0,
  };
  for (const file of files) {
    const ext = extensionOf(file);
    if (!SCANNED_EXTENSIONS.has(ext)) continue;
    const buf = await readFile(file);
    result.filesScanned++;
    if (ext === '.js' || ext === '.mjs') result.jsGzipBytes += gzipSync(buf).length;
    const { violations, allowedSeen } = findViolations(relative(dist, file), buf.toString('utf8'));
    result.violations.push(...violations);
    result.allowedSeen.push(...allowedSeen);
  }
  result.allowedSeen = [...new Set(result.allowedSeen)].sort();
  return result;
}

export async function main(argv: readonly string[]): Promise<number> {
  const dist = argv[0] !== undefined ? resolve(argv[0]) : DEFAULT_DIST;
  const r = await scanDist(dist);
  const problems: string[] = [];
  if (!r.hasIndexHtml) problems.push(`missing ${join(dist, 'index.html')}`);
  if (r.filesScanned === 0) problems.push('no files were scanned');
  for (const v of r.violations) problems.push(`non-loopback URL in ${v.file}: ${v.url}`);
  if (r.jsGzipBytes > INITIAL_JS_GZIP_BUDGET_BYTES) {
    problems.push(`initial JS is ${r.jsGzipBytes} bytes gzip, over the ${INITIAL_JS_GZIP_BUDGET_BYTES} byte budget`);
  }
  process.stdout.write(
    `scan-dist: ${r.filesScanned} files scanned, ${r.violations.length} violations, ` +
      `allowlisted literals seen: ${r.allowedSeen.length}, initial JS ${r.jsGzipBytes} bytes gzip ` +
      `(budget ${INITIAL_JS_GZIP_BUDGET_BYTES})\n`,
  );
  for (const p of problems) process.stderr.write(`scan-dist FAILED: ${p}\n`);
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`scan-dist error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
