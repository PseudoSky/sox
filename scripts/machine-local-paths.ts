/**
 * A published package.json ships in its tarball, so a path that only means
 * something on one machine leaks it (a home directory, a user name) and resolves
 * nowhere else.
 */

/** An absolute value, or a home / drive / file: path inside a longer string. */
const MACHINE_LOCAL = /^\/|(?:^|[\s"'=:])(?:\/Users\/|\/home\/|~\/|[A-Za-z]:\\)|file:\/\/\//;

/** The dotted keys of every string in `manifest` that holds a machine-local path. */
export function machineLocalPaths(manifest: unknown, key: string[] = []): { field: string; value: string }[] {
  if (typeof manifest === 'string') {
    return MACHINE_LOCAL.test(manifest) ? [{ field: key.join('.'), value: manifest }] : [];
  }
  if (manifest === null || typeof manifest !== 'object') return [];
  return Object.entries(manifest).flatMap(([k, v]) => machineLocalPaths(v, [...key, k]));
}
