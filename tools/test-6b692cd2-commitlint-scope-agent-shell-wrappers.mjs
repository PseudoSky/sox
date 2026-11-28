#!/usr/bin/env node
/**
 * tools/test-6b692cd2-commitlint-scope-agent-shell-wrappers.mjs
 *
 * Red->green pin for backlog 6b692cd2: commitlint's advisory scope-enum lacked `agent-shell-wrappers`
 * (libs/agent-shell-wrappers, used by commits 02236a90 and d2e2f0bf), so every commit scoped to that
 * package printed a scope warning. The pre-fix enum (the list without the scope) is the negative
 * control and must be rejected by the same predicate.
 *
 * Usage: node tools/test-6b692cd2-commitlint-scope-agent-shell-wrappers.mjs
 * Exit 0 iff the live config carries the scope AND the negative control is rejected.
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { default: config } = await import(path.join(ROOT, 'commitlint.config.js'));
const [, , scopes] = config.rules['scope-enum'];
const REQUIRED = 'agent-shell-wrappers';
const accepts = (list) => list.includes(REQUIRED);

const negativeControl = scopes.filter((s) => s !== REQUIRED);
let failed = false;
if (!accepts(scopes)) { console.error(`FAIL: scope-enum lacks '${REQUIRED}'`); failed = true; }
if (accepts(negativeControl)) { console.error('FAIL: negative control (pre-fix enum) was not rejected'); failed = true; }
if (scopes.slice().sort().join() !== scopes.join()) { console.error('FAIL: scope-enum is not alphabetical'); failed = true; }
if (!failed) console.log(`ok: scope-enum carries '${REQUIRED}', negative control rejected, list sorted`);
process.exit(failed ? 1 : 0);
