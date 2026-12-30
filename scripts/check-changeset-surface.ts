#!/usr/bin/env node
/**
 * scripts/check-changeset-surface.ts — changeset-surface gate (BL-460)
 *
 * Fails (exit 1) when a publishable `@adhd/sox-*` package's built `dist/*.d.ts`
 * differs, byte-for-byte, from the `.d.ts` in the last version actually published
 * to the registry, and no `.changeset/*.md` in this tree names that package —
 * unless the change is already versioned: `changeset version` consumes the
 * changeset into a version bump plus a CHANGELOG.md entry, so a diff is also
 * accepted when the local version is NOT on the registry AND the package's
 * CHANGELOG.md has a `## <version>` entry for it. Both halves are required, and
 * a registry lookup that fails never reaches this rule. That entry explains only
 * what existed when it was written, so shipped code must also be unchanged since
 * the commit that added it (for a bundle, its workspace dependencies' too).
 *
 * Root cause this closes (SPEC-PKT-79 §1, BL-460): nothing in the toolchain reads
 * the shape a package is about to publish and asks "does a changeset explain this
 * delta from what's already live?" `WriteQueueMetrics` gained a required `mode`
 * discriminator (BL-445) and shipped to npm with zero `.changeset/*.md` recording
 * it — this gate is the missing check.
 *
 * Diff mechanism (Decision C, deliberately conservative): byte-level diff of each
 * `dist/*.d.ts` file against the same relative path extracted from the last
 * published tarball. Not an AST/API-surface diff — a byte diff may false-positive
 * on comment-only churn (acceptable: worst case is an unwanted "add a changeset"
 * prompt), but never false-negatives a real type change (which a normalization
 * bug in an AST differ could).
 *
 * Bundle surface (C1(b), 2026-09-28): a package whose `dist/` carries no `.d.ts`
 * (a self-contained bundle that inlines its workspace deps — memory-server's
 * `dist/` is `index.js` + `schema.json`) previously fell into the "no *.d.ts —
 * nothing to diff" `continue`, so a bundle-only surface change (a new `memory_*`
 * tool) shipped with the gate reporting green. Such a package now falls back to
 * its declared tool surface, `dist/schema.json` (the MCP `tools/list` snapshot),
 * and is diffed/bumped like any other. Only a `dist/` with NEITHER a `.d.ts` NOR
 * a `schema.json` keeps the nothing-to-diff pass.
 *
 * Package selection (Decision F): the SAME predicate and directory walk as
 * `scripts/check-publishable.ts` (`pkg.private !== true && pkg.name.startsWith
 * ('@adhd/sox-')`, roots `libs/apps/extensions/packages`) — reproduced here
 * verbatim rather than imported, because `check-publishable.ts` is out of this
 * packet's file list (SPEC-PKT-79 §2 "Explicitly OUT OF BOUNDS") and must not be
 * refactored into a shared module as a side effect of this change. Keep both
 * walkers byte-identical if either changes.
 *
 * "Last published version" lookup (Decision D): registry packument fetch (same
 * fetch-based, fail-closed pattern as check-publishable.ts's registry probe) for
 * `dist-tags.latest` and that version's `dist.tarball` URL, then a plain
 * `fetch()` download of the tarball, extracted with the system `tar` binary
 * (available on every macOS/Linux dev machine and GitHub's ubuntu-latest
 * runners — avoids adding a new npm dependency just to parse the tar format).
 * Downloaded tarballs are cached indefinitely under
 * `node_modules/.cache/check-changeset-surface/<name>@<version>.tar` — a
 * published version's bytes are immutable, unlike check-publishable's 24h
 * existence-cache (existence can flip; content of an already-published version
 * never does).
 *
 * Network / missing-artifact behaviour — deliberately fail-closed (Decision D/E):
 *   --offline              never degrades to green; exits 1 unconditionally, same
 *                           policy as check-publishable.ts's --offline (a check
 *                           that goes green when it cannot verify reproduces the
 *                           exact defect class BL-460 exists to close).
 *   --registry <url>       registry base to probe (default $npm_config_registry or
 *                           https://registry.npmjs.org). Points the regression
 *                           test at a local fixture registry.
 *   --ci                   missing local dist/ for a publishable package is a
 *                           HARD FAIL (release.yml always builds before this step
 *                           runs — a missing dist/ there is a pipeline ordering
 *                           defect, not a normal state).
 *   (default, no --ci)     missing local dist/ is a WARN + SKIP — a developer
 *                           running this gate without having built everything
 *                           first should not be told to go run a (destructive,
 *                           BL-235) build themselves.
 *   registry/tarball fetch error → UNVERIFIABLE, always an ERROR (exit 1), never
 *                           a silent pass.
 *
 * Run:  npx tsx scripts/check-changeset-surface.ts [root] [--ci] [--registry url]
 * Fix:  add a `.changeset/*.md` describing the surface change, or (if the diff is
 *       comment-only / non-semantic) add a trivial changeset anyway — see the
 *       module docstring on Decision C for why this gate fails toward requiring
 *       more changesets, never fewer.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

const argv = process.argv.slice(2);
const flagValue = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && argv[i + 1] !== undefined) return argv[i + 1];
  const inline = argv.find((a) => a.startsWith(`--${name}=`));
  return inline?.slice(name.length + 3);
};
const hasFlag = (name: string): boolean =>
  argv.includes(`--${name}`) || argv.some((a) => a.startsWith(`--${name}=`));

const positionals = argv.filter((a, i) => {
  if (a.startsWith('--')) return false;
  const prev = argv[i - 1];
  return !(prev === '--registry' || prev === '--probe-timeout-ms');
});

const root = positionals[0] ?? process.cwd();
const registryBase = (
  flagValue('registry') ??
  process.env['npm_config_registry'] ??
  'https://registry.npmjs.org'
).replace(/\/+$/, '');
const offline = hasFlag('offline') || process.env['CHECK_CHANGESET_SURFACE_OFFLINE'] === '1';
const ciMode = hasFlag('ci');
const probeTimeoutMs = Number(flagValue('probe-timeout-ms') ?? 15_000);

interface Pkg {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  name?: string;
  version?: string;
  private?: boolean;
  files?: string[];
}

// ── package walk (mirrors scripts/check-publishable.ts:78-97 verbatim) ────────
function findPackageJsons(): string[] {
  const out: string[] = [];
  const roots = ['libs', 'apps', 'extensions', 'packages'];
  const walk = (dir: string, depth: number): void => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name === 'bundle') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.name === 'package.json') {
        out.push(full);
      }
    }
  };
  for (const r of roots) {
    const abs = path.join(root, r);
    if (fs.existsSync(abs)) walk(abs, 0);
  }
  return out;
}

function isPublishable(pkg: Pkg): boolean {
  return pkg.private !== true && typeof pkg.name === 'string' && pkg.name.startsWith('@adhd/sox-');
}

// ── pending changeset packages (mirrors check-publishable.ts:114-146) ─────────
function pendingChangesetPackages(): Set<string> {
  const out = new Set<string>();
  const dir = path.join(root, '.changeset');
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md');
  } catch {
    return out;
  }
  for (const f of files) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      continue;
    }
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!m?.[1]) continue;
    for (const line of m[1].split(/\r?\n/)) {
      const dep = /^\s*["']?(@?[^"':]+)["']?\s*:\s*\w+/.exec(line);
      if (dep?.[1]) out.add(dep[1].trim());
    }
  }
  return out;
}

// ── consumed changeset ──────────────────────────────────────────────────────
/** True when CHANGELOG.md holds the `## <version>` heading `changeset version` writes. */
function hasChangelogEntry(pkgRoot: string, version: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(path.join(pkgRoot, 'CHANGELOG.md'), 'utf8');
  } catch {
    return false;
  }
  return text.split(/\r?\n/).some((line) => line.trimEnd() === `## ${version}`);
}

// ── what changed after versioning ───────────────────────────────────────────
/** Files whose edits put nothing new in a tarball's code. */
const NOT_SHIPPED_CODE = [
  /\.md$/,
  /(^|\/)(package|project)\.json$/,
  /\.(spec|test)\.[cm]?[jt]sx?$/,
  /(^|\/)(__tests__|test-utils|test|tests|fixtures)\//,
  /(^|\/)(vitest|eslint)[^/]*\.config\.[cm]?[jt]s$/,
  /(^|\/)\.eslintrc[^/]*$/,
];

type Since = { ok: true; commit: string | null } | { ok: false; reason: string };

function git(cwd: string, args: string[]): string | null {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return res.status === 0 ? res.stdout : null;
}

/**
 * The commit that first added `## <version>` to the package's CHANGELOG.md, or
 * `null` while that entry is still uncommitted (nothing can have landed after it).
 */
function versioningCommit(pkgRoot: string, version: string): Since {
  const shallow = git(pkgRoot, ['rev-parse', '--is-shallow-repository']);
  if (shallow === null) return { ok: false, reason: 'not a git checkout' };
  // In a shallow clone the boundary commit appears to add every line.
  if (shallow.trim() !== 'false') return { ok: false, reason: 'shallow clone; fetch the full history' };
  const escaped = version.replace(/[.+]/g, '\\$&');
  const log = git(pkgRoot, ['log', '--format=%H', `-G^## ${escaped}[[:space:]]*$`, '--', 'CHANGELOG.md']);
  if (log === null) return { ok: false, reason: 'git log failed' };
  return { ok: true, commit: log.trim().split('\n').filter(Boolean).pop() ?? null };
}

/** Shipped code under `dir` that differs from `commit`, committed or not. */
function codeChangedSince(dir: string, commit: string): string[] | null {
  const tracked = git(dir, ['diff', '--name-only', '--relative', commit, '--', '.']);
  const untracked = git(dir, ['ls-files', '--others', '--exclude-standard', '--', '.']);
  if (tracked === null || untracked === null) return null;
  return [...new Set(`${tracked}\n${untracked}`.split('\n').filter(Boolean))]
    .filter((file) => !NOT_SHIPPED_CODE.some((pattern) => pattern.test(file)))
    .map((file) => path.relative(root, path.join(dir, file)));
}

/** Directories of the publishable packages a bundle inlines, transitively. */
function inlinedPackages(name: string, all: Map<string, string>): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (dir: string): void => {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as Pkg;
    for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
      const depDir = all.get(dep);
      if (depDir === undefined || dep === name || found.has(dep)) continue;
      found.set(dep, depDir);
      walk(depDir);
    }
  };
  walk(all.get(name) as string);
  return found;
}

// ── local dist walk ─────────────────────────────────────────────────────────
// Returns paths relative to the PACKAGE ROOT (e.g. "dist/index.d.ts"), not to
// `distDir` itself — this must match the tarball layout (`package/dist/...`)
// so extractSurfaceFromTarball() can look the same relative path up under `package/`.
function listDtsFilesRelativeToPkgRoot(distDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const relPath = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        walk(full, relPath);
      } else if (e.name.endsWith('.d.ts')) {
        out.push(relPath);
      }
    }
  };
  walk(distDir, 'dist');
  return out.sort();
}

// ── surface artefact selection (C1(b)) ───────────────────────────────────────
// A package's public surface is normally its built `dist/*.d.ts`. But a BUNDLE
// inlines its workspace deps and ships a self-contained executable — no `.d.ts`
// at all (memory-server's `dist/` is `index.js` + `schema.json`). Before this,
// such a package hit the "no *.d.ts — nothing to diff" `continue`, so adding a
// tool to a bundle (e.g. the SR-7/SR-9 `memory_*` surface) changed the published
// surface with the gate reporting green. Fall back to the bundle's declared tool
// surface, `dist/schema.json` (the MCP `tools/list` snapshot the host reads), so a
// bundle-only surface change cannot slip.
//
// `via` is carried out so the note/error text can name the artefact that actually
// differed, and so a dist/ with NEITHER a `.d.ts` NOR a `schema.json` keeps the
// original "nothing to diff" pass (there is genuinely no surface to compare).
const SURFACE_FALLBACK_FILE = 'dist/schema.json';

function listSurfaceFilesRelativeToPkgRoot(pkgRoot: string): {
  files: string[];
  via: 'dts' | 'schema' | 'none';
} {
  const dts = listDtsFilesRelativeToPkgRoot(path.join(pkgRoot, 'dist'));
  if (dts.length > 0) return { files: dts, via: 'dts' };
  // C1(b): no typed surface — fall back to the bundle's tool list.
  if (fs.existsSync(path.join(pkgRoot, SURFACE_FALLBACK_FILE))) {
    return { files: [SURFACE_FALLBACK_FILE], via: 'schema' };
  }
  return { files: [], via: 'none' };
}

// ── registry packument fetch ────────────────────────────────────────────────
interface Packument {
  name?: string;
  'dist-tags'?: Record<string, string>;
  versions?: Record<string, { dist?: { tarball?: string } }>;
}

type PackumentResult =
  | { ok: true; packument: Packument }
  | { ok: false; notFound: true }
  | { ok: false; error: string };

async function fetchPackument(name: string): Promise<PackumentResult> {
  const url = `${registryBase}/${name.replace('/', '%2f')}`;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/vnd.npm.install-v1+json, application/json' },
      signal: AbortSignal.timeout(probeTimeoutMs),
    });
    if (res.status === 404) return { ok: false, notFound: true };
    if (!res.ok) return { ok: false, error: `registry returned HTTP ${res.status} for ${url}` };
    const body = (await res.json()) as Packument;
    return { ok: true, packument: body };
  } catch (e) {
    return { ok: false, error: `packument fetch of ${url} failed: ${(e as Error).message}` };
  }
}

const cacheDir = path.join(root, 'node_modules', '.cache', 'check-changeset-surface');

function sanitizeCacheKey(name: string, version: string): string {
  return `${name.replace(/\//g, '__')}@${version}.tar`;
}

async function downloadTarball(
  tarballUrl: string,
  cacheFile: string,
): Promise<{ ok: true; buf: Buffer } | { ok: false; error: string }> {
  // Immutable cache: a published version's bytes never change once published.
  if (fs.existsSync(cacheFile)) {
    try {
      return { ok: true, buf: fs.readFileSync(cacheFile) };
    } catch {
      /* fall through to re-download */
    }
  }
  try {
    const res = await fetch(tarballUrl, { signal: AbortSignal.timeout(probeTimeoutMs) });
    if (!res.ok) return { ok: false, error: `tarball fetch HTTP ${res.status} for ${tarballUrl}` };
    const buf = Buffer.from(await res.arrayBuffer());
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      const tmp = `${cacheFile}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, cacheFile);
    } catch {
      /* cache is an optimization; never fail the gate on a cache-write error */
    }
    return { ok: true, buf };
  } catch (e) {
    return { ok: false, error: `tarball download of ${tarballUrl} failed: ${(e as Error).message}` };
  }
}

/** Extracts `package/<rel>` for each wanted relative path from a downloaded npm tarball. */
function extractSurfaceFromTarball(
  tarBuf: Buffer,
  wantRelPaths: string[],
): { ok: true; files: Map<string, Buffer> } | { ok: false; error: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-changeset-surface-extract-'));
  try {
    const tarFile = path.join(tmpDir, 'pkg.tgz');
    fs.writeFileSync(tarFile, tarBuf);
    const res = spawnSync('tar', ['-xzf', tarFile, '-C', tmpDir], { encoding: 'utf8' });
    if (res.error) return { ok: false, error: `tar extraction failed to spawn: ${res.error.message}` };
    if (res.status !== 0) {
      return { ok: false, error: `tar extraction exited ${res.status}: ${res.stderr || res.stdout}` };
    }
    const files = new Map<string, Buffer>();
    for (const rel of wantRelPaths) {
      const full = path.join(tmpDir, 'package', rel);
      if (fs.existsSync(full)) files.set(rel, fs.readFileSync(full));
    }
    return { ok: true, files };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ── main ────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const allPkgPaths = findPackageJsons();

  const errors: string[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  let checked = 0;
  let skippedNoDist = 0;

  const publishablePkgs: {
    name: string;
    version: string | undefined;
    dir: string;
    distDir: string;
    shipsDist: boolean;
  }[] = [];
  for (const pkgPath of allPkgPaths) {
    let pkg: Pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Pkg;
    } catch {
      continue;
    }
    if (!isPublishable(pkg)) continue;
    const dir = path.dirname(pkgPath);
    // No `files` means npm ships everything, dist/ included.
    const shipsDist = pkg.files === undefined || pkg.files.some((f) => /^(\.\/)?dist(\/|$)/.test(f));
    publishablePkgs.push({ name: pkg.name as string, version: pkg.version, dir, distDir: path.join(dir, 'dist'), shipsDist });
  }

  const withDist = publishablePkgs.filter((p) => {
    if (!fs.existsSync(p.distDir)) {
      if (!p.shipsDist) {
        notes.push(`"${p.name}": ships no dist/ (declarative package) — nothing to diff.`);
      } else if (ciMode) {
        errors.push(
          `"${p.name}": no local dist/ present at ${path.relative(root, p.distDir)} — release.yml ` +
            'builds every package before this gate runs (see .github/workflows/release.yml "Build ' +
            'all packages" / "Test all packages" steps), so a missing dist/ here in --ci mode is a ' +
            'pipeline-ordering defect, not an expected state.',
        );
      } else {
        warnings.push(
          `"${p.name}": no local dist/ at ${path.relative(root, p.distDir)} — skipping (run a build ` +
            'first if you want this package checked; not required for this gate to pass locally).',
        );
        skippedNoDist++;
      }
      return false;
    }
    return true;
  });

  if (offline) {
    console.error(
      'check-changeset-surface: FAIL — OFFLINE MODE. The registry surface-diff probe did not run,\n' +
        `  so ${withDist.length} publishable package(s) with a local dist/ are UNVERIFIED against their\n` +
        '  last-published .d.ts shape. This exit is deliberate: passing here would reproduce the exact\n' +
        '  defect (a green check over a type change that shipped without a changeset) that this gate\n' +
        '  exists to prevent. Re-run with network access, or point --registry at a reachable mirror.',
    );
    process.exit(1);
  }

  const pending = pendingChangesetPackages();
  const packageDirs = new Map(publishablePkgs.map((p) => [p.name, p.dir]));

  for (const p of withDist) {
    checked++;
    const surface = listSurfaceFilesRelativeToPkgRoot(p.dir);
    const surfaceFiles = surface.files;
    if (surfaceFiles.length === 0) {
      notes.push(`"${p.name}": dist/ has no *.d.ts or schema.json — nothing to diff.`);
      continue;
    }
    const surfaceLabel = surface.via === 'schema' ? 'schema.json tool list' : 'dist/*.d.ts';

    const packumentResult = await fetchPackument(p.name);
    if (!packumentResult.ok) {
      if ('notFound' in packumentResult) {
        notes.push(`"${p.name}": not yet on ${registryBase} (first publish) — nothing to diff against.`);
        continue;
      }
      errors.push(`UNVERIFIABLE: "${p.name}" — ${packumentResult.error}. This gate fails closed rather than assuming no drift.`);
      continue;
    }

    const packument = packumentResult.packument;
    const latest = packument['dist-tags']?.['latest'];
    const tarballUrl = latest ? packument.versions?.[latest]?.dist?.tarball : undefined;
    if (!latest || !tarballUrl) {
      errors.push(`UNVERIFIABLE: "${p.name}" — packument from ${registryBase} has no dist-tags.latest / dist.tarball to compare against.`);
      continue;
    }

    const cacheFile = path.join(cacheDir, sanitizeCacheKey(p.name, latest));
    const tarball = await downloadTarball(tarballUrl, cacheFile);
    if (!tarball.ok) {
      errors.push(`UNVERIFIABLE: "${p.name}"@${latest} — ${tarball.error}. This gate fails closed rather than assuming no drift.`);
      continue;
    }

    const extracted = extractSurfaceFromTarball(tarball.buf, surfaceFiles);
    if (!extracted.ok) {
      errors.push(`UNVERIFIABLE: "${p.name}"@${latest} — ${extracted.error}. This gate fails closed rather than assuming no drift.`);
      continue;
    }

    const diffFiles: string[] = [];
    for (const rel of surfaceFiles) {
      const localBuf = fs.readFileSync(path.join(p.dir, rel));
      const publishedBuf = extracted.files.get(rel);
      if (publishedBuf === undefined || !localBuf.equals(publishedBuf)) diffFiles.push(rel);
    }

    if (diffFiles.length === 0) {
      notes.push(`"${p.name}": ${surfaceLabel} unchanged from published ${latest}.`);
      continue;
    }

    if (pending.has(p.name)) {
      notes.push(
        `"${p.name}": ${surfaceLabel} differs from published ${latest} (${diffFiles.join(', ')}) — ` +
          'covered by a pending changeset, publishes in this same run.',
      );
      continue;
    }

    if (
      p.version &&
      !Object.hasOwn(packument.versions ?? {}, p.version) &&
      hasChangelogEntry(p.dir, p.version)
    ) {
      // The entry explains only what existed when it was written.
      const since = versioningCommit(p.dir, p.version);
      if (!since.ok) {
        errors.push(
          `UNVERIFIABLE: "${p.name}" — ${p.version} is versioned but not published, and what landed after ` +
            `versioning cannot be determined: ${since.reason}.`,
        );
        continue;
      }
      if (since.commit !== null) {
        const dirs = [p.dir];
        // A bundle ships its workspace dependencies inside its own dist/.
        if (surface.via === 'schema') {
          for (const [dep, dir] of inlinedPackages(p.name, packageDirs)) if (!pending.has(dep)) dirs.push(dir);
        }
        const changed = dirs.map((dir) => codeChangedSince(dir, since.commit as string));
        if (changed.some((files) => files === null)) {
          errors.push(`UNVERIFIABLE: "${p.name}" — git could not list changes since ${since.commit}.`);
          continue;
        }
        const late = changed.flatMap((files) => files ?? []);
        if (late.length > 0) {
          errors.push(
            `"${p.name}": code changed after ${p.version} was versioned (${since.commit.slice(0, 8)}) and no ` +
              `changeset records it: ${late.join(', ')}. Add a .changeset/*.md and run \`changeset version\` again.`,
          );
          continue;
        }
      }
      notes.push(
        `"${p.name}": ${surfaceLabel} differs from published ${latest} (${diffFiles.join(', ')}) — ` +
          `${p.version} is not yet published and CHANGELOG.md records it.`,
      );
      continue;
    }

    errors.push(
      `"${p.name}": ${surfaceLabel} differs from the published ${latest} (${diffFiles.join(', ')}) and no ` +
        '.changeset/*.md in this tree names this package. A public-surface change is about to ship with ' +
        'no changeset recording it (BL-460) — add one with `pnpm changeset`.',
    );
  }

  for (const n of notes) console.log(`check-changeset-surface: NOTE ${n}`);
  for (const w of warnings) console.warn(`check-changeset-surface: WARN ${w}`);

  if (errors.length > 0) {
    console.error('check-changeset-surface: FAIL — publishable surface changed with no changeset:');
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }

  console.log(
    `check-changeset-surface: OK — ${checked} publishable package(s) with a local dist/ checked ` +
      `against ${registryBase} (${skippedNoDist} skipped, no local dist/).`,
  );
}

main().catch((e: unknown) => {
  console.error(`check-changeset-surface: FAIL — unexpected error: ${(e as Error).stack ?? String(e)}`);
  process.exit(1);
});
