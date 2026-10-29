/**
 * The GitNexus registry (`~/.gitnexus/registry.json`): one JSON array with an entry per indexed repository
 * (`name`, `path`, `indexedAt`, `lastCommit`, `stats`). It is the cheapest truthful source for three things the
 * contract forbids us to spawn for: the watermark (case 8), the community capability and the idle `info()` (case 7).
 * `indexedAt` + `lastCommit` are the same two fields `<repo>/.gitnexus/meta.json` carries. The registry may hold the same
 * name for several checkouts (this repository's own registry holds `sox` 18 times, one per worktree); the CLI resolves
 * `-r <name>` to the FIRST registered entry with that name (case-insensitively) and `-r <absolute path>` to the entry with
 * that path, and this lookup mirrors both rules so the watermark describes the index that is actually queried.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createGraphSourceError } from '../../contract/errors';
import type { GraphSourceError } from '../../contract/errors';

export interface RegistryEntry {
  name: string;
  path: string;
  indexedAt: string;
  lastCommit: string;
  /** `undefined` when the registry entry carries no `stats.communities` (the count is unknown, not zero). */
  communities: number | undefined;
}

export type RegistryLookup = { ok: true; entry: RegistryEntry } | { ok: false; error: GraphSourceError };

export type ReadText = (path: string) => Promise<string>;

export const defaultRegistryPath = (): string => join(homedir(), '.gitnexus', 'registry.json');

export const readUtf8: ReadText = (path) => readFile(path, 'utf8');

function entryFrom(value: unknown): RegistryEntry | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as { name?: unknown; path?: unknown; indexedAt?: unknown; lastCommit?: unknown; stats?: { communities?: unknown } };
  if (typeof v.name !== 'string') return undefined;
  const communities = typeof v.stats?.communities === 'number' ? v.stats.communities : undefined;
  return { name: v.name, path: typeof v.path === 'string' ? v.path : '', indexedAt: typeof v.indexedAt === 'string' ? v.indexedAt : '', lastCommit: typeof v.lastCommit === 'string' ? v.lastCommit : '', communities };
}

export async function lookupRegistry(read: ReadText, path: string, repo: string): Promise<RegistryLookup> {
  let text: string;
  try {
    text = await read(path);
  } catch (cause) {
    return {
      ok: false,
      error: createGraphSourceError('E_SOURCE_UNAVAILABLE', `cannot read the GitNexus registry at ${path}`, { cause, hint: 'Run `gitnexus analyze` once so the registry exists.' }),
    };
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (cause) {
    return { ok: false, error: createGraphSourceError('E_SOURCE_UNAVAILABLE', `the GitNexus registry at ${path} is not valid JSON`, { cause }) };
  }
  const wanted = repo.toLowerCase();
  const byPath = repo.startsWith('/');
  const found = (Array.isArray(doc) ? doc : []).map(entryFrom).find((e): e is RegistryEntry => e !== undefined && (byPath ? e.path === repo : e.name.toLowerCase() === wanted));
  if (found === undefined) {
    return { ok: false, error: createGraphSourceError('E_SOURCE_UNAVAILABLE', `repository '${repo}' is not in the GitNexus registry`, { hint: 'Check `gitnexus list`; run `gitnexus analyze` in the repository.' }) };
  }
  return { ok: true, entry: found };
}

/** Opaque change marker: moves exactly when the index is rebuilt or the indexed commit changes. */
export function watermarkOf(entry: RegistryEntry): string {
  return `${entry.indexedAt}@${entry.lastCommit}`;
}
