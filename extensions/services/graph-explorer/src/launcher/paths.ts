/**
 * Where the launcher finds what it spawns and serves, relative to its own location. The same code runs from `src/launcher`
 * (tests, tsx) and from `dist/launcher` (the compiled build); `client.ts` is TypeScript SOURCE the apigen extractor reads,
 * so it is always looked up as a `.ts` file beside the runtime `tsconfig.json` (SPIKE-apigen.md (d)).
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ChildPaths } from './child';
import { extensionRootOf } from './child';

export interface ResolvedPaths extends ChildPaths {
  readonly webRoot?: string | undefined;
}

export class LauncherPathError extends Error {
  override readonly name = 'LauncherPathError';
}

function firstExisting(candidates: readonly string[]): string | undefined {
  return candidates.find((c) => existsSync(c));
}

/** The pinned apigen CLI entry beside its `package.json` (`resolveCli` returns that manifest's path). */
export function cliBinOf(resolveCli: () => string): string {
  return join(dirname(resolveCli()), 'index.js');
}

/** `from` is the directory of the running launcher module. */
export function resolvePaths(from: string, resolveCli: () => string): ResolvedPaths {
  const clientTs = firstExisting([join(from, '..', 'client.ts'), join(from, '..', '..', 'src', 'client.ts'), join(from, 'client.ts')]);
  if (clientTs === undefined) throw new LauncherPathError(`client.ts not found beside the launcher (looked from ${from})`);
  const root = extensionRootOf(clientTs);
  const cwd = existsSync(join(root, 'tsconfig.json')) ? root : dirname(clientTs);
  const webRoot = firstExisting([join(root, 'web'), join(from, 'web')]);
  return { cliBin: cliBinOf(resolveCli), clientTs, cwd, webRoot };
}
