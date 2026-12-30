/**
 * The tools' one way into the backlog store: `adhd-backlog backlog <verb> --input <json>`.
 * The CLI prints one `{"ok":…}` line (and exits 1 when `ok` is false).
 */
import { execFileSync } from 'node:child_process';

const BIN = 'adhd-backlog';
const PAGE = 200;

export class BacklogError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

function envelope(output) {
  const line = String(output ?? '').split('\n').find((l) => l.startsWith('{"ok"'));
  return line ? JSON.parse(line) : null;
}

/** Runs one verb and returns its `data`. Anything else throws a BacklogError. */
export function backlog(verb, input) {
  let reply;
  try {
    reply = envelope(
      execFileSync(BIN, ['backlog', verb, '--input', JSON.stringify(input)], {
        encoding: 'utf8',
        maxBuffer: 1 << 28,
        timeout: 120_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
  } catch (error) {
    reply = envelope(error.stdout);
    if (!reply) throw new BacklogError(`${BIN} backlog ${verb}: ${error.code ?? `exit ${error.status}`}`, 'unreachable');
  }
  if (!reply) throw new BacklogError(`${BIN} backlog ${verb}: no result line`, 'unreachable');
  if (!reply.ok) throw new BacklogError(`${BIN} backlog ${verb}: ${reply.error?.message}`, reply.error?.code);
  return reply.data;
}

/**
 * Every live item of a project. Zero items throws: an empty answer means the
 * wrong store (ADHD_BACKLOG_DATABASE_PATH / ADHD_BACKLOG_SCOPE) or the wrong
 * project name, and a check run against it would be meaningless.
 */
export function projectItems(project, fields) {
  const items = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = backlog('query', { filter: { project }, fields, limit: PAGE, offset }).items;
    items.push(...page);
    if (page.length < PAGE) break;
  }
  if (items.length === 0) {
    throw new BacklogError(`no backlog items for project "${project}": check the project name and ADHD_BACKLOG_* variables`, 'empty');
  }
  return items;
}
