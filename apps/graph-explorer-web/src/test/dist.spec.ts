import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DIST,
  INITIAL_JS_GZIP_BUDGET_BYTES,
  NON_FETCHED_URL_ALLOWLIST,
  findViolations,
  isLoopbackUrl,
  scanDist,
} from '../../scripts/scan-dist';

describe('the real build output', () => {
  it('9ff9ba0e AC-G37 nx build emits dist/index.html and a scan of dist finds zero non-loopback http(s) URLs', async () => {
    const r = await scanDist(DEFAULT_DIST);
    expect(r.hasIndexHtml).toBe(true);
    expect(r.filesScanned).toBeGreaterThanOrEqual(3); // index.html + a js + a css bundle: not a vacuous pass
    expect(r.violations).toEqual([]);
  });

  it('9ff9ba0e AC-G37 index.html references only root-relative assets and the bundles carry no remote URLs', () => {
    const html = readFileSync(resolve(DEFAULT_DIST, 'index.html'), 'utf8');
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).toMatch(/<script type="module"[^>]+src="\/assets\/[^"]+\.js"/);
    expect(html).toMatch(/<link rel="stylesheet"[^>]+href="\/assets\/[^"]+\.css"/);
  });

  it('9ff9ba0e AC-G37 the initial route stays under the gzip JS budget', async () => {
    const r = await scanDist(DEFAULT_DIST);
    expect(r.jsGzipBytes).toBeGreaterThan(10_000);
    expect(r.jsGzipBytes).toBeLessThan(INITIAL_JS_GZIP_BUDGET_BYTES);
  });
});

describe('scanner negative controls', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gx-dist-spec-'));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><script type="module" src="/assets/a.js"></script>');
    writeFileSync(join(dir, 'assets', 'a.js'), 'console.log("hi")');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('9ff9ba0e AC-G37 a CDN script in index.html is a violation', async () => {
    writeFileSync(join(dir, 'index.html'), '<script src="https://cdn.example.com/lib.js"></script>');
    const r = await scanDist(dir);
    expect(r.violations).toEqual([{ file: 'index.html', url: 'https://cdn.example.com/lib.js' }]);
  });

  it('9ff9ba0e AC-G37 a remote web font in CSS is a violation', async () => {
    writeFileSync(join(dir, 'assets', 'a.css'), '@import url(https://fonts.googleapis.com/css2?family=Inter);');
    const r = await scanDist(dir);
    expect(r.violations.map((v) => v.file)).toEqual([join('assets', 'a.css')]);
  });

  it('9ff9ba0e AC-G37 a remote URL in JavaScript is a violation unless it is an exact allowlisted constant', async () => {
    writeFileSync(join(dir, 'assets', 'a.js'), 'fetch("http://example.com/x"); const ns="http://www.w3.org/2000/svg"; const d="https://react.dev/errors/";');
    const r = await scanDist(dir);
    expect(r.violations).toEqual([{ file: join('assets', 'a.js'), url: 'http://example.com/x' }]);
    expect(r.allowedSeen).toEqual(['http://www.w3.org/2000/svg', 'https://react.dev/errors/']);
  });

  it('9ff9ba0e AC-G37 an allowlisted constant is NOT accepted in a file the browser fetches (html/css)', () => {
    expect(findViolations('index.html', '<a href="http://www.w3.org/2000/svg">').violations).toHaveLength(1);
    expect(findViolations('assets/a.css', 'x{background:url(http://www.w3.org/2000/svg)}').violations).toHaveLength(1);
    expect(findViolations('assets/a.js', '"http://www.w3.org/2000/svg"').violations).toHaveLength(0);
  });

  it('9ff9ba0e AC-G37 allowlist matching is exact: a different path under an allowlisted host is a violation', () => {
    expect(findViolations('assets/a.js', '"http://www.w3.org/2000/other"').violations).toHaveLength(1);
    expect(findViolations('assets/a.js', '"https://react.dev/errors/418"').violations).toHaveLength(1);
  });

  it('9ff9ba0e AC-G37 loopback URLs are allowed and lookalike hosts are not', () => {
    for (const u of ['http://127.0.0.1:3199/api', 'http://localhost:5173/', 'http://[::1]:80/x']) expect(isLoopbackUrl(u)).toBe(true);
    for (const u of ['http://127.0.0.1.evil.com/', 'https://localhost.evil.com/', 'http://10.0.0.1/']) expect(isLoopbackUrl(u)).toBe(false);
  });

  it('9ff9ba0e AC-G37 an unparseable URL-shaped string is reported as a violation and traced (m5)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(isLoopbackUrl('http://[unclosed')).toBe(false);
      expect(warn).toHaveBeenCalled();
      expect(String(warn.mock.calls[0]?.[0])).toContain('scan-dist');
    } finally {
      warn.mockRestore();
    }
  });

  it('9ff9ba0e AC-G37 a missing dist or a dist without index.html is reported, not passed', async () => {
    expect((await scanDist(join(dir, 'nope'))).filesScanned).toBe(0);
    rmSync(join(dir, 'index.html'));
    expect((await scanDist(dir)).hasIndexHtml).toBe(false);
  });

  it('9ff9ba0e AC-G37 every allowlist entry is an exact URL with a stated reason', () => {
    expect(NON_FETCHED_URL_ALLOWLIST.length).toBeGreaterThan(0);
    for (const a of NON_FETCHED_URL_ALLOWLIST) {
      expect(a.url).toMatch(/^https?:\/\/[^\s*]+$/);
      expect(a.reason.length).toBeGreaterThan(20);
      expect(a.reason).toContain('never requested');
    }
  });
});
