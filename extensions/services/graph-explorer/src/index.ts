/**
 * Service entrypoint (`dist/index.js`, the manifest's `entrypoint`). The host resolves an installed extension's directory by
 * stripping the known entry suffix `/dist/index.js` (`resolveExtensionDir` in host-runtime), so the launcher is started from
 * here rather than from `dist/launcher/main.js`. This file reads no environment: `launcher/main.ts` owns the `SOX_CONFIG_*` reads.
 *
 * Importing this module starts nothing; only running it as the program does.
 */
import { log } from '@adhd/sox-telemetry';
import { main } from './launcher/main';

if (require.main === module) {
  main().catch((error: unknown) => {
    log.error('graph-explorer.launcher.fatal', { error: String(error) });
    process.exit(1);
  });
}
