'use strict';
/**
 * Preloaded (NODE_OPTIONS --require) by tools/release-publish.mjs; acts only inside `npm publish`. When npm asks for the
 * publish to be approved on the web, answers the link with a stored passkey through the published `stealth-search auth`.
 *
 * It listens on npm's own output events instead of reading its stdout: under `--json` (which changesets passes) npm
 * buffers the link until it exits, and it never exits while the link is unanswered.
 */
const { spawn } = require('node:child_process');
const { appendFileSync, existsSync, writeFileSync, writeSync } = require('node:fs');
const { basename, join } = require('node:path');

const TITLE = 'Authenticate your account at';
// npm's security-key page needs this button pressed before it asks for the key.
const DEFAULT_CLICK =
  '#main > div:nth-of-type(2) > section:nth-of-type(1) > div:nth-of-type(1) > button:nth-of-type(1)';
// npm's "do not challenge again for a while" box: ticked before the key answers, so one approval covers the release.
const DEFAULT_CHECK = '#cooldownOptin_didOptForCooldown';
const DEFAULT_CHECK_LABEL = 'Do not challenge';
const BUSY_EXIT = 81;
const NEXT = 'Then publish what is left with `node tools/release-publish.mjs` (PUBLISHING.md, "Passkey approval").';

const isNpmPublish =
  /^npm(-cli\.js)?$/.test(basename(process.argv[1] || '')) && process.argv.slice(2).includes('publish');

if (isNpmPublish && process.env.SOX_APPROVAL_CLI) install(process.env);

function install(env) {
  const ms = (name, fallback) => Number(env[name]) || fallback;
  const timeout = ms('SOX_NPM_APPROVE_TIMEOUT_MS', 120_000);
  const grace = ms('SOX_NPM_APPROVE_GRACE_MS', 60_000);
  const settle = ms('SOX_NPM_APPROVE_SETTLE_MS', 180_000);
  const deadline = ms('SOX_NPM_PUBLISH_DEADLINE_MS', 900_000);
  // Set by the first failed approval: the other publishes of this release stop instead of repeating it.
  const marker = join(env.SOX_APPROVAL_RUN_DIR, 'approval-failed');
  let child = null;
  // Set once the key answered; recorded only if npm then finishes the publish.
  let signed = null;
  let asked = false;
  let link = '';

  // npm offers web approval only to a terminal; under changesets and pnpm these are pipes.
  process.stdin.isTTY = true;
  process.stdout.isTTY = true;
  process.env.npm_config_browser = 'false';
  process.env.npm_config_progress = 'false';

  const redact = (text) => String(text).split(link || '\0').join('<approval link>').replace(/https?:\/\/\S+/g, '<url>');

  function fail(summary, detail, { stopOthers = true } = {}) {
    if (stopOthers) writeFileSync(marker, summary);
    if (child) child.kill('SIGKILL');
    const error = { code: 'EPASSKEY', summary: `publish approval: ${summary}`, detail };
    writeSync(2, `\n${error.summary}\n${detail}\n${JSON.stringify({ error })}\n`);
    // npm's own exit handlers only report that it was interrupted.
    process.removeAllListeners('exit');
    process.exit(1);
  }

  setTimeout(
    () => fail(`npm did not finish within the ${deadline} ms publish deadline.`, `Next step: check the network and npm status. ${NEXT}`),
    deadline,
  ).unref();
  process.on('exit', (code) => {
    if (child) child.kill('SIGKILL');
    // changesets swallows npm's output, so the launcher reports approvals from this file.
    if (code === 0 && signed) appendFileSync(join(env.SOX_APPROVAL_RUN_DIR, 'approvals'), `${signed}\n`);
  });

  process.on('input', (level) => {
    if (level !== 'read') return;
    fail(
      'npm asked for typed input and gave no approval link.',
      `Next step: run \`npm login\`, and check the npm account uses a security key for publishing. ${NEXT}`,
    );
  });

  process.on('output', (level, message) => {
    let url = null;
    if (level === 'buffer' && message && message.title === TITLE) url = message.url;
    if (level === 'standard' && typeof message === 'string' && message.startsWith(`${TITLE}:\n`))
      url = message.slice(TITLE.length + 2).trim();
    if (!url || asked) return;
    asked = true;
    link = url;
    if (existsSync(marker))
      fail('skipped: another publish in this release could not be approved.', `Next step: fix that failure first. ${NEXT}`, {
        stopOthers: false,
      });
    writeSync(2, 'publish approval: npm asked for approval; answering with the stored passkey\n');
    setInterval(() => {
      if (existsSync(marker))
        fail('stopped: another publish in this release could not be approved.', `Next step: fix that failure first. ${NEXT}`, {
          stopOthers: false,
        });
    }, 250).unref();
    answer(url);
  });

  function answer(url) {
    const childEnv = { ...env, NODE_OPTIONS: env.SOX_APPROVAL_NODE_OPTIONS || '' };
    child = spawn(
      process.execPath,
      [
        env.SOX_APPROVAL_CLI, 'auth', url,
        '--click', env.SOX_NPM_APPROVE_CLICK || DEFAULT_CLICK,
        '--check', env.SOX_NPM_APPROVE_CHECK || DEFAULT_CHECK,
        '--check-label', env.SOX_NPM_APPROVE_CHECK_LABEL || DEFAULT_CHECK_LABEL,
        '--timeout-ms', String(timeout),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    // The CLI waits up to its own timeout + 30 s for its turn at the browser, then up to the timeout for the page.
    const hung = setTimeout(
      () =>
        fail(
          'the approval did not finish in time.',
          `Next step: look at the release's Chrome window, then check npm's sign-in by hand. ${NEXT}`,
        ),
      2 * timeout + grace,
    );
    child.on('error', (e) => fail('the approval CLI could not start.', `${redact(e.message)}\nNext step: run \`node tools/release-publish.mjs --check\`.`));
    child.on('close', (code) => {
      clearTimeout(hung);
      child = null;
      if (code === BUSY_EXIT) return void setTimeout(() => answer(url), 1000);
      let result;
      try {
        result = JSON.parse(out);
      } catch {
        return fail(
          'the approval CLI returned no result.',
          `${redact(err.trim().slice(-600)) || `exit ${code}`}\nNext step: fix the error above. ${NEXT}`,
        );
      }
      if (result.outcome === 'signed') {
        // The CLI's own word for what it did with the box; a missing box does not fail the approval.
        signed = `cooldown checkbox: ${redact(String(result.checkbox || 'not reported'))}`;
        // `signed` means the browser answered the page, not that npm took the answer.
        setTimeout(
          () =>
            fail(
              'the passkey signed, but npm did not accept the approval.',
              `Next step: check that npm still lists this security key. ${NEXT}`,
            ),
          settle,
        ).unref();
        return;
      }
      const page = result.page || {};
      // Titles, hints and button labels come from the page: untrusted text, printed for a person to read.
      const controls = (page.controls || []).map((c) => `\n  ${c.text}: ${c.selector}`).join('');
      fail(
        `${result.outcome}: the page needs a person.`,
        redact(
          `page: ${page.title || '(no title)'}\n${result.hint || ''}${controls ? `\nbuttons:${controls}` : ''}\n` +
            'Next step: sign the browser profile back in to npm, or set SOX_NPM_APPROVE_CLICK to the security-key ' +
            `button above. ${NEXT}`,
        ),
      );
    });
  }
}
