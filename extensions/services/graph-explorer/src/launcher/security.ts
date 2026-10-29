/**
 * Browser-hardening headers and log hygiene shared by every response path of the launcher (static files, proxied
 * answers, the launcher's own errors and health). The app is same-origin and loads nothing from a third party (AC-G37), so
 * the policy is closed by default and opens only what the bundled Vite SPA needs: `blob:`/`data:` images (canvas exports,
 * inlined icons), `blob:` workers (the layout worker) and inline styles (React `style` attributes). There is no inline
 * script: `index.html` carries one `<script type="module" src>` and the build emits hashed files under `/assets/`.
 */

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "worker-src 'self' blob:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** Set last on every response, so nothing relayed from the child can weaken or replace them. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': CONTENT_SECURITY_POLICY,
  'x-frame-options': 'DENY',
};

/** Longest slice of an attacker-controlled string (a request path) that is written to a log line. */
export const LOG_PATH_LIMIT = 256;

export function clipForLog(value: string, limit: number = LOG_PATH_LIMIT): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}
