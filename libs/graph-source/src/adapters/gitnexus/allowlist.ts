/**
 * Read-only allowlist (AC-G23): the last gate before `spawn`. Every query the adapter emits passes through
 * `assertReadOnlyCypher` in the runner, so even a bug in a query builder cannot reach a write clause.
 *
 * The check is lexical and fails closed:
 *  - string literals are blanked first, so an id such as `...:createUser` or a search needle `drop` is data, not a keyword;
 *  - a quote that never closes, a backtick, `;`, `//` or `/*` outside a literal is rejected (they hide or chain clauses);
 *  - the first token must be a reading clause (MATCH, OPTIONAL, WITH, RETURN, UNWIND);
 *  - any write, schema, procedure, import/export, transaction or session keyword anywhere outside a literal is rejected.
 */
import { createGraphSourceError } from '../../contract/errors';

const LEADING = /^(MATCH|OPTIONAL|WITH|RETURN|UNWIND)\b/i;

/** The nine named in the work item plus every other clause that writes, changes schema, or leaves read-only mode. */
const FORBIDDEN =
  /\b(CREATE|MERGE|DELETE|DETACH|SET|REMOVE|DROP|COPY|CALL|LOAD|ALTER|INSTALL|UNINSTALL|ATTACH|USE|EXPORT|IMPORT|BEGIN|COMMIT|ROLLBACK|CHECKPOINT|FORCE|UPDATE|COMMENT|EXPLAIN|PROFILE)\b/i;

function reject(reason: string): never {
  throw createGraphSourceError('E_BAD_REQUEST', `query rejected by the read-only allowlist: ${reason}`);
}

/** Replace every complete string literal with an empty one; `undefined` when a quote is left open. */
function blankLiterals(query: string): string | undefined {
  let out = '';
  let quote: string | undefined;
  for (let i = 0; i < query.length; i += 1) {
    const ch = query.charAt(i);
    if (quote === undefined) {
      if (ch === '"' || ch === "'") {
        quote = ch;
        out += ch;
      } else out += ch;
    } else if (ch === '\\') {
      i += 1; // skip the escaped character
    } else if (ch === quote) {
      quote = undefined;
      out += ch;
    }
  }
  return quote === undefined ? out : undefined;
}

export function assertReadOnlyCypher(query: string): void {
  const blanked = blankLiterals(query);
  if (blanked === undefined) return reject('unterminated string literal');
  const text = blanked.trim();
  if (text.length === 0) return reject('empty query');
  if (/[;`]/.test(text)) return reject('statement separators and backticks are not allowed');
  if (/\/\/|\/\*/.test(text)) return reject('comments are not allowed');
  if (!LEADING.test(text)) return reject('a query must start with MATCH, OPTIONAL, WITH, RETURN or UNWIND');
  const hit = FORBIDDEN.exec(text);
  if (hit !== null) return reject(`contains ${(hit[1] ?? '').toUpperCase()}`);
}
