/**
 * Per-worker telemetry composition root for this extension's specs (BL-404). Mirrors the repo-wide
 * `scripts/telemetry-test-setup.ts` (same service/role/logDir convention); it is local only because that script's bare
 * `@adhd/sox-telemetry` import resolves from the repo root, where this extension's workspace link does not exist.
 * Without it the traced catches in `served.e2e.spec.ts` would hit the unlabelled-fallback tripwire and be dropped.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { initTelemetry } from '@adhd/sox-telemetry';

const logDir = process.env['SOX_TEST_ECOSYSTEM_HOME']
  ? join(process.env['SOX_TEST_ECOSYSTEM_HOME'], 'telemetry')
  : join(homedir(), '.adhd', 'sox-ecosystem', 'sox-tests', 'logs');

initTelemetry({ service: 'sox-tests', role: 'test', logSink: 'file', logDir });
