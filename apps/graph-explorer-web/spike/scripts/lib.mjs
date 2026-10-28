// Shared harness: serves the production build with `vite preview` (127.0.0.1 only), launches Chrome via CDP.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const OUT = resolve(ROOT, 'out');
mkdirSync(OUT, { recursive: true });
export const CHROME = process.env.SPIKE_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export function record(name, data) {
  writeFileSync(resolve(OUT, `${name}.json`), JSON.stringify(data, null, 2) + '\n');
}

/** Fail loudly: every check cites its AC id and exits non-zero. */
export function assertAc(ac, cond, msg, failures) {
  const line = `${cond ? 'PASS' : 'FAIL'} ${ac}: ${msg}`;
  console.log(line);
  if (!cond) failures.push(line);
}

export async function startServer(port) {
  const child = spawn(resolve(ROOT, 'node_modules/.bin/vite'), ['preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: false, shell: false,
  });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('vite preview did not start')), 15000);
    child.stdout.on('data', (d) => { if (String(d).includes(String(port))) { clearTimeout(t); res(); } });
    child.on('exit', (c) => rej(new Error(`vite preview exited ${c}`)));
  });
  return { url: `http://127.0.0.1:${port}/`, stop: () => child.kill('SIGTERM') };
}

export async function openPage(url, { headless = true, args = [] } = {}) {
  const browser = await chromium.launch({
    executablePath: CHROME, headless,
    args: ['--enable-gpu', '--ignore-gpu-blocklist', '--enable-webgl', ...args],
  });
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const logs = [];
  page.on('console', (m) => logs.push(`${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => logs.push(`pageerror: ${e.message}`));
  await page.goto(url);
  await page.waitForFunction(() => window.__ready === true, null, { timeout: 30000 });
  return { browser, page, logs };
}

export async function glInfo(page) {
  return page.evaluate(() => {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2');
    if (!gl) return { webgl2: false };
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return { webgl2: true, renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER), vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : '' };
  });
}
