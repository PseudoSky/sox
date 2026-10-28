# SPIKE-apigen: `apigen-cli serve` over the graph-explorer client ts (G-1b, OD-0)

Pinned: `@adhd/apigen-cli` 0.2.14, `@adhd/apigen-core-client` 0.3.6, `@adhd/apigen-codegen-openapi` 0.2.7 (exact pins in
`extensions/services/graph-explorer/package.json`). OD-0 is decided (owner, 2026-10-22: `apigen-cli serve <client ts>` plus
the standard OpenAPI client on the UI; no auth, no websockets). This spike confirms mechanics and records what the
contract text must follow. Every number below was measured in this checkout (Darwin 24, Node v24.11.1) on 2026-10-28.

Executable evidence lives in `extensions/services/graph-explorer/test/served.e2e.spec.ts` (real serve process) and
`test/generate.spec.ts`; the process-shape evidence for (c) is the committed `test/process-shape.e2e.spec.ts`; the original harness scripts are kept at the end for the record.

## (a) Invocation and loopback-only binding

```
node <pkg>/@adhd/apigen-cli/index.js serve --source <client.ts> --port <p>        # exit 0 on SIGTERM
```

`serve --help` lists exactly `--source <path>` (repeatable), `--port <port>`, `--mount <ns=plugin>` (repeatable). The bin
is a minified bundle with no programmatic API, so it can only be invoked as a process.

Measured against the served fixture on port 56067 (`lsof -a -p <front> -iTCP -sTCP:LISTEN`):

| probe | result |
|---|---|
| `lsof` listener | `TCP 127.0.0.1:56067 (LISTEN)` (IPv4 loopback only) |
| `curl http://127.0.0.1:56067/_meta/health` | exit 0, 200, `{"status":"ok","hosts":{"served-client":"ready"}}` |
| `curl http://192.168.40.22:56067/_meta/health` (en0 address) | exit 7, `Failed to connect ... Couldn't connect to server` |
| `curl http://[::1]:56067/_meta/health` | exit 7, refused |

Other facts, each asserted in `served.e2e.spec.ts`:

- The `run` child binds `127.0.0.1` via `--opt host=127.0.0.1` on an ephemeral port; the front proxies to it.
- `Host` is not checked: a request with `Host: evil.example` is answered 200. A DNS-rebinding guard is therefore the
  launcher's job (G-5), not serve's.
- Non-GET is `404` (not 405) on every route, and no `access-control-*` header is ever sent (UI is same-origin).
- `/openapi.json` and `/_meta/routes` are 404. Serve exposes no OpenAPI endpoint; the committed
  `src/generated/openapi.json` is the only OpenAPI artifact.

## (b) No host/prefix/OpenAPI flags; route and operationId per operation

The flags above are the whole surface: no host, route prefix, or OpenAPI option. Route shape is
`/<namespace>/<file-stem>/<kebab-op>`, operationId `<namespace>/<file-stem>/<op>`. Served from `src/client.ts` the
namespace and stem are both `client`:

| export | route (GET) | operationId | parameters (`*` required) |
|---|---|---|---|
| `listSources` | `/client/client/list-sources` | `client/client/list-sources` | probeIds |
| `getSchema` | `/client/client/get-schema` | `client/client/get-schema` | sourceId* |
| `getOverview` | `/client/client/get-overview` | `client/client/get-overview` | sourceId*, kinds, limit, cursor |
| `getNode` | `/client/client/get-node` | `client/client/get-node` | sourceId*, nodeId* |
| `getNeighbourhood` | `/client/client/get-neighbourhood` | `client/client/get-neighbourhood` | sourceId*, nodeId*, depth, direction, rels, kinds, maxNodes, maxPerNode, cursor |
| `getCommunityMembers` | `/client/client/get-community-members` | `client/client/get-community-members` | sourceId*, nodeId*, limit, cursor |
| `getEdgesBetween` | `/client/client/get-edges-between` | `client/client/get-edges-between` | sourceId*, fromIds*, toIds*, rels |
| `listNodes` | `/client/client/list-nodes` | `client/client/list-nodes` | sourceId*, kind, limit, cursor |
| `searchNodes` | `/client/client/search-nodes` | `client/client/search-nodes` | sourceId*, q*, kinds, limit, cursor |

The table is the committed `src/generated/openapi.json` (9 paths, all `get`); `generate.spec.ts` asserts each export maps
to exactly one path (AC-G77) and `served.e2e.spec.ts` asserts the paths served by the real front equal the generated
paths once the namespace/stem segment is substituted (the e2e serves `test/fixtures/served-client.ts`, so the
segment is `served-client`). operationIds and paths are client-ts-derived, so the web app's `OPS` map must follow
this table verbatim.

Contract consequences, to be reconciled by the owners of the downstream text:

1. Responses are the bare JSON value, **not** `{result: ...}`. API-CONTRACT.md B0 and ITEMS.md AC-G55c state this
   (AC-G55c: "answers with a JSON array").
2. Array parameters cannot be sent as repeated keys (see (f)): the web `querySerializer` joins with commas
   (`{ array: { style: 'form', explode: false } }`); ITEMS.md AC-G82 selects that branch. A value that itself contains a
   comma is unrepresentable, so adapters never emit relation or kind names containing one (AC notes on G-2 and G-3).
3. Retry classification uses `details.retryable`, never the HTTP status: `E_SOURCE_UNAVAILABLE`, `E_SOURCE_BUSY`,
   `E_SOURCE_TIMEOUT` and `E_INTERNAL` all arrive as `500` (table in (f)).

## (c) How the service starts it: shape A, child process of the launcher

Chosen: **A, the launcher spawns the pinned CLI as a plain child** (`spawn(process.execPath, [cliBin, 'serve',
'--source', clientTs, '--port', p], {shell:false, detached:false})`), and relays SIGTERM/SIGINT with a SIGKILL
fallback. In-process library `run()` (C) is not available: the CLI is a bundle with no programmatic entry.

Process shape (`ps -o pid,ppid,pgid` from the harness): exactly three processes per service instance, one front and one
`run` child under the launcher:

```
67071 ppid 67069 pgid 67071  launcher.cjs
67073 ppid 67071 pgid 67071    apigen serve --source <client> --port 43901
67159 ppid 67073 pgid 67071      apigen run --type api-fastify --source <client> --namespace served-client --opt port=53175 --opt host=127.0.0.1 --use health
```

Termination evidence (first measured with the harness embedded below, now asserted by the committed `extensions/services/graph-explorer/test/process-shape.e2e.spec.ts` against the fixture launcher `test/fixtures/orphan-launcher.fixture.cjs`, each test cited `000454e5 AC-G65(c)`):

| scenario | result |
|---|---|
| SIGTERM to launcher | 0 processes remain after 62 ms |
| `kill -9` launcher, no reaping | **2 orphans** remain: serve (ppid 1) and its run child, both still in the launcher's process group |
| ... then `process.kill(-pgid, SIGTERM)` on the dead launcher's group | 0 remain |
| `kill -9` launcher, then `reapBySource(<client.ts>)` | `killed: [serve (orphaned, ppid 1) term, run child already-dead]`, 0 remain after 1737 ms |

Conclusions for G-5 (launcher) and `docs/spec/service-lifecycle.md`:

- A child that is not `detached` dies with SIGTERM to the launcher but **is orphaned by `kill -9`**. This is the case
  `[inv:unload-then-reap]` exists for; shape A is acceptable only together with the two mitigations below.
- The launcher must run as its own process-group leader. The **supervisor** spawns the launcher `detached` (the harness
  does the same); the launcher itself does not call `setsid`, and the apigen child stays `detached:false` (so it
  remains in the launcher's group and AC-G85 holds). The supervisor's `-pgid` kill and launchd's job-group kill then take
  the orphans with it. Measured: 0 left.
- The identity reaper's entrypoint token will **not** match the apigen processes (their argv carries the apigen CLI and
  the client ts, not the launcher entrypoint). The launcher must therefore pre-reap stale apigen processes on start
  using `reapBySource` keyed on the `--source <client.ts>` argv token (whitespace-bounded), which is what the third
  scenario measured. That also covers a stale pair left by a previous crash. The pre-reap runs **after** the service
  lock is taken (a launcher that has not won the singleton must never kill the winner's apigen pair).
- Singleton: one front per `--port`; the launcher must hold the service lock before spawning and before the pre-reap
  (`[inv:singleton]`) so two launchers never race the same port.
- Do **not** report RUNNING from the child spawn; verify `GET /_meta/health` returns `ready` through the front
  (`[inv:list-never-lies]`).
- Ready detection: poll `/_meta/health`; startup takes several seconds on a loaded host (tsx transpile), so use a 60 s ceiling (the e2e beforeAll uses 90 s).
- Raise Node's request-head limit. The default 16 KiB means 200 ids of 40 characters per side (comma-joined) is refused
  with `431` by the child (asserted). Pass `NODE_OPTIONS=--max-http-header-size=<n>` to the spawned CLI (propagated to the
  run child) through an **explicit env object handed to `spawn`** (`{ NODE_OPTIONS: ..., PATH: ... }` built from named
  values; the launcher never reads or spreads `process.env`, AC-G36's grep test), and pass `maxHeaderSize` to the
  launcher's own `http.createServer` options. With the default, the AC-G78 "200 ids per side" budget only holds for ids up
  to about 38 characters; the UI chunker (G-10) budgets by bytes, not only count.

## (d) What must be installed beside client.ts, and the packaging choice for G-11

Runtime requirements of `apigen serve --source client.ts` (read from the pinned CLI's `package.json` and observed):

- `@adhd/apigen-cli` 0.2.14 and its dependency set (fastify 4, `ts-morph` 23, `ts-json-schema-generator`, `tsx` ^4.22.4,
  `@adhd/apigen-*` plugins); `typescript` (ts-morph / schema generation read it at runtime).
- The TypeScript **source** of `client.ts` and of everything it imports, because the CLI extracts the IR from the source and
  then executes it through tsx. A bundled `.js` client is not consumable: the extractor needs the declarations.
- A `tsconfig.json` next to the sources whose `paths` do not redirect workspace imports to `.d.ts` (tsx honours `paths`
  and a `.d.ts` target yields an empty module at runtime; observed as `appliedMaxNodes: NaN`). The extension tsconfig sets
  `paths: {}` and resolves `@adhd/sox-graph-source` through node_modules and its `exports` map.
- The compiled `@adhd/sox-graph-source` (`/wire`, `/store`, `/gitnexus`) as a normal dependency.

The extension's `package.json` declares the sidecar runtime set as exact pins matching what the apigen packages resolve
in `pnpm-lock.yaml` today: `typescript` 5.9.3 (the version `ts-json-schema-generator` 2.9.0 resolves), `tsx` 4.22.4,
`ts-morph` 23.0.0, beside `@adhd/apigen-cli` 0.2.14.

Packaging chosen for G-11: **ship `client.ts`, `runtime.ts` and a runtime-only `tsconfig.json` as plain source files
beside the bundle, and carry the apigen CLI, `tsx`, `typescript` and `ts-morph` as an external/sidecar set**
(`extension-bundling.md` section 2-3: externals installed next to the artifact, not inlined; the bundler cannot inline the
CLI because it is itself a minified bundle spawned as a process). The launcher bundle (G-5) is the only esbuilt file.
Rejected: inlining the CLI (no programmatic API); a `.js` client with baked IR (serve cannot consume it). Open for G-11
to measure: installed size of the sidecar set, and that the installed (not repo-local) service starts both processes
(AC-G55c).

## (e) Reshaping applied for the extractor and OpenAPI emitter

- **Functions only.** Every export is `async` and takes primitive parameters, because apigen classifies a function as safe
  (GET) only when all parameters are primitive. Arrays and literal unions force POST; this contract is GET-only
  (AC-G67), so list parameters are comma-joined strings and enums are `string` validated at runtime (`depth` 1|2|3,
  `direction` in/out/both).
- **Literal defaults, not `T | undefined`.** Query coercion applies to parameters with literal defaults
  (`limit: number = 200`); `limit?: number` reached the handler as a string and was rejected with 400.
- **Wire types come from `@adhd/sox-graph-source/wire`** and the extractor follows `export *` re-exports; the nine
  operations resolve to `WireNode`, `EdgeId`, `NodeId`, `Cursor`, `IsoTime`, `PropValue`, `StyleHint`, `ErrorCode`.
- **Normalization (`scripts/generate-openapi.cjs`).** `toOpenApi` output is not directly usable: JSON-schema
  `#/definitions/*` refs are unresolved in the OpenAPI document, each schema carries `$schema`, and query parameters get a
  `null` branch. The generator hoists definitions into `components.schemas`, rewrites refs to `#/components/schemas/*`,
  strips `$schema` and collapses the null branch. Result: 67,674 bytes, 9 GET paths, 8 component schemas, every `$ref`
  resolves (asserted).
- **Read-only gate.** `assertReadOnly` fails generation if any path has a method other than `get`.
- **Compatibility with `openapi-typescript`** (exact-pinned devDependency 7.13.0 of the extension):
  `npx openapi-typescript src/generated/openapi.json -o <scratch>/oat.d.ts` exits 0 and writes 796 lines with a `paths`
  entry and an `operations` entry for each of the nine operations, plus `components` for the eight schemas (no warnings;
  the permission layer allowed the run on 2026-10-28). `generate.spec.ts` runs the same consumer through the library API
  on every test run (`openapiTS` + `astToString` over the committed document asserts all nine path and operation entries),
  with a negative control: a dangling `$ref` makes it reject with `Can't resolve $ref`.
- **Apigen verb override** (`apigen.config.json`, `--opt http.verb.*`) is accepted but ineffective in 0.2.14, so the
  GET-by-primitive-only design above is the only way to a GET-only API.

## (f) Array parameters (AC-G78) and error pass-through (AC-G69) over a real serve

**Arrays: repeated keys are not accepted; comma-joined is the contract.** `GET get-neighbourhood?...&rels=A&rels=B` returns
`400` naming `data.rels` (the parameter is validated as a single string). Comma-joined results, each equal to the
direct call (`served.e2e.spec.ts`):

| case | request | outcome |
|---|---|---|
| 1 value | `rels=A` | `["A"]` |
| 2 values | `rels=A,B` | `["A","B"]` |
| a value containing a comma | `rels=a,b` | split into `["a","b"]`: a comma inside a value is **not representable**. Adapters must not emit relation or kind names containing a comma. |
| 200 `fromIds`, 36 chars each, plus `toIds` and `rels` | `get-edges-between` | 200 edges, equal to the direct call |
| 201 ids on a side | | `400`, `details.domainCode: E_BAD_REQUEST` |
| 200 ids of 40 chars on each side | | `431` (default 16 KiB head limit; see (c)) |

Consequence for G-6: `querySerializer` must join arrays with commas (`{ array: { style: 'form', explode: false } }`),
not the repeat-key form AC-G82 prefers; AC-G82 should select its "AC-G78 fallback" branch.

**Errors.** A thrown error is carried through when it is structurally an `ApiError` (`name === 'ApiError'`, a canonical
`code`, a `toJSON()`). `GraphApiError` in `src/runtime.ts` does that, mapping each `ErrorCode` to a canonical code and
HTTP status through `toApiErrorBody`. `E_SOURCE_BUSY` over the real front:

```
status 500
{"code":"internal","message":"fake E_SOURCE_BUSY from schema",
 "details":{"domainCode":"E_SOURCE_BUSY","retryable":true,"sourceId":"err-E_SOURCE_BUSY"}}
```

All nine codes, table-driven (status, canonical code, retryable), each body equal to the direct call's `toJSON()`:

| ErrorCode | HTTP | code | retryable |
|---|---|---|---|
| E_BAD_REQUEST | 400 | invalid_argument | false |
| E_METHOD_NOT_ALLOWED | 400 | invalid_argument | false |
| E_UNSUPPORTED | 400 | invalid_argument | false |
| E_FORBIDDEN_HOST | 403 | permission_denied | false |
| E_NOT_FOUND | 404 | not_found | false |
| E_SOURCE_UNAVAILABLE | 500 | internal | true |
| E_SOURCE_BUSY | 500 | internal | true |
| E_SOURCE_TIMEOUT | 500 | internal | true |
| E_INTERNAL | 500 | internal | false |

Note: unavailable and busy sources are `500`, so the UI must classify retry by `details.retryable`, never by status.

## Test teeth

Seeded-fault red records for the four spec files of `extensions/services/graph-explorer/test/`. Method: apply the fault,
run `npx nx test graph-explorer` (no `--skip-nx-cache`), read the failing assertion, restore the file with `git restore`;
the run after the last restore is green. Every nx invocation below exited **1** (vitest reported the listed failures; nothing
else in the pipeline failed). Totals are from vitest's summary of the same run; the suite is 103 tests (all pass unfaulted:
`npx nx test graph-explorer` exit 0, 4 files, 103 tests).

| id | spec | fault (one edit) | failing assertion (quoted) | run result |
|---|---|---|---|---|
| G-client-1 | `client.spec.ts` | `src/client.ts`: `maxNodes: clamp.applied,` -> `maxNodes,` | "maxNodes above the hard cap is clamped and the clamp is reported; at the cap it is not": `AssertionError: expected [ 5000 ] to deeply equal [ 2000 ]` | 1 failed, 102 passed |
| G-client-2 | `client.spec.ts` | `src/runtime.ts`: `LIST_SEPARATOR = ','` -> `';'` | "getNeighbourhood rels: two values": `AssertionError: expected [ 'A,B' ] to deeply equal [ 'A', 'B' ]` (6 client.spec tests fail, with the 4 served tests below) | 10 failed, 93 passed |
| G-generate-1 | `generate.spec.ts` | `scripts/generate-openapi.cjs`: `if (verb !== 'get')` -> `if (false && verb !== 'get')` | "assertReadOnly rejects a document that carries a non-GET method": `AssertionError: expected [Function] to throw an error` | 1 failed, 102 passed |
| G-generate-2 | `generate.spec.ts` | `scripts/generate-openapi.cjs`: drift branch `if (at >= 0) {` -> `if (false) {` | "generate-check exits 0 on a clean copy and non-zero after a one-byte edit (real CLI exit statuses)": `AssertionError: expected +0 to be 1` | 1 failed, 102 passed |
| G-generate-3 | `generate.spec.ts` | `src/client.ts`: append `export async function ping(): Promise<string> { return 'pong'; }` | "client.ts exports exactly the nine operations, each an async function": `AssertionError: expected [ 'listSources', 'getSchema', …(8) ] to deeply equal [ 'listSources', 'getSchema', …(7) ]`; "the document contains exactly the nine contract operations and no other method": `expected [ …(10) ] to have a length of 9 but got 10`; "a fresh generation is byte-identical to the committed src/generated/openapi.json"; "generate-check exits 0 on a clean copy ...": `expected { status: 1, …(1) } to deeply equal { status: +0, stderr: '' }` | 5 failed (4 here + G-served-2), 98 passed |
| G-runtime-1 | `runtime.spec.ts` | `src/runtime.ts`: append `export const homeLeak = (): string \| undefined => process.env['HOME'];` | "every process.env access in src sits in the parameter list of readConfig and names only SOX_CONFIG_ keys (AST scan, formatting-agnostic)": `AssertionError: expected [ …(2) ] to deeply equal []` | 1 failed, 102 passed |
| G-served-1 | `served.e2e.spec.ts` | `src/runtime.ts`: `LIST_SEPARATOR = ','` -> `';'` (same run as G-client-2) | "getNeighbourhood rels (two values) arrives split exactly as the direct call splits it": `AssertionError: expected [ 'A,B' ] to deeply equal [ 'A', 'B' ]`; "201 ids on a side is a 400 E_BAD_REQUEST from the server layer": `AssertionError: expected 200 to be 400` | 10 failed, 93 passed |
| G-served-2 | `served.e2e.spec.ts` | `src/client.ts`: append the tenth export `ping` (same run as G-generate-3) | "the nine generated paths, re-rooted at the fixture namespace, are exactly the routes the front serves": `AssertionError: expected [ 'get-community-members', …(9) ] to deeply equal [ 'get-community-members', …(8) ]` (extra `"ping"`) | 5 failed, 98 passed |
| G-served-3 | `served.e2e.spec.ts` | `src/client.ts`: `getNeighbourhood(... maxNodes: number = 400, ...)` -> `maxNodes?: number,` (drops the literal default apigen needs to coerce a query number) | "numeric options are coerced from the query string (defaults make them plain numbers) and an out-of-range depth is rejected": `AssertionError: expected undefined to deeply equal { requestedMaxNodes: 5000, …(1) }`; the other served-route tests fail with `AssertionError: expected 400 to be 200` | 14 failed (client, generate and served files), rest passed |
| G-launch-1 | `process-shape.e2e.spec.ts` | `orphan-launcher.fixture.cjs`: `process.on('SIGTERM', stop);` -> `process.on('SIGTERM', () => {});` | "one front + one run child per instance; SIGTERM to the launcher leaves zero processes": `Error: timed out after 20000 ms waiting for zero processes after SIGTERM; processes: [{"pid":9740,"ppid":6487,"pgid":9740,...` | 1 failed, 106 passed |
| G-launch-2 | `process-shape.e2e.spec.ts` | `orphan-launcher.fixture.cjs`: apigen child `detached: false` -> `detached: true` (child leaves the launcher's group) | all four scenarios fail the shape check, e.g. "kill -9 of the launcher orphans exactly ...": `AssertionError: expected 4370 to be 4006 // Object.is equality` (serve pgid != launcher pgid) | 4 failed |
| G-launch-3 | `process-shape.e2e.spec.ts` | `libs/host-runtime/src/reaper.ts`: `reapBySource` -> `reapByIdentity(identityToken(source) + '.x', opts)` | "after kill -9, reapBySource(<client.ts>) clears the orphans and names them": `AssertionError: expected false to be true` | 1 failed, 106 passed |

The three G-launch rows ran under `npx nx test graph-explorer` (exit 1 each; clean run exit 0, 5 files, 107 tests). The group-kill and
kill -9 hazard scenarios are caught by G-launch-2's shape assertions; a deliberately weaker-than-asserted launcher (a child that
does not orphan on `kill -9`) is not seeded because it needs a different CLI, not a one-edit fault.

The only seeded fault that the e2e file did not catch at first was the tenth export (the file requested routes by name
only); G-served-2 is the assertion added for it. The test-only changes (AST scan of `process.env`, the ts-morph export
list, the `openapi-typescript` consumer test, the `skipIf` external-address probe) carry their own negative controls
inside the spec (`the scan itself has teeth`, `openapiTS rejects a document with a dangling $ref`, G-generate-3 for the
export list). The external-IPv4 probe cannot be fault-seeded without a host that has no external address; on such a host
vitest reports that test as **skipped**, never passed.

## Harness scripts

`launcher.cjs` (stand-in for the G-5 launcher):

```js
// Minimal stand-in for the G-5 launcher: child process of the launcher, exactly the shape AC-G85 asserts.
const { spawn } = require('node:child_process');
const [, , cliBin, source, port] = process.argv;
const child = spawn(process.execPath, [cliBin, 'serve', '--source', source, '--port', port], {
  shell: false,
  detached: false,
  stdio: ['ignore', 'ignore', 'ignore'],
  cwd: require('node:path').dirname(require('node:path').dirname(source)),
});
let stopping = false;
const stop = () => { if (stopping) return; stopping = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 4000).unref(); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
child.on('exit', () => process.exit(0));
```

`orphans.cjs` (scenarios in the table of (c); run as `node orphans.cjs <scratch-dir> [<repo-root>]` (or with `REPO_ROOT` set; default is the current directory) after `nx build host-runtime`):

```js
const { spawn, execFileSync } = require('node:child_process');
const http = require('node:http');
const SCR = process.argv[2];
const REPO = process.argv[3] || process.env.REPO_ROOT || process.cwd(); // the checkout that has `nx build host-runtime` output
const EXT = REPO + '/extensions/services/graph-explorer';
const CLI = EXT + '/node_modules/@adhd/apigen-cli/index.js';
const SOURCE = EXT + '/test/fixtures/served-client.ts';
const { reapBySource } = require(REPO + '/libs/host-runtime/dist/index.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function procs() {
  const out = execFileSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,pgid=,command=']).toString();
  return out.split('\n').filter((l) => l.includes(SOURCE)).map((l) => l.trim().replace(/\s+/g, ' ').replace(CLI, '<cli>').replace(process.execPath, 'node').replace(SOURCE, '<client>').replace(EXT + '/', '')).filter((l) => !l.includes('orphans.cjs'));
}
function health(port) { return new Promise((r) => http.get({ host: '127.0.0.1', port, path: '/_meta/health' }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => r(res.statusCode === 200 && b.includes('ready'))); }).on('error', () => r(false))); }
async function start(port) {
  const launcher = spawn(process.execPath, [SCR + '/spike/launcher.cjs', CLI, SOURCE, String(port)], { detached: true, stdio: 'ignore' });
  launcher.unref();
  for (let i = 0; i < 60; i++) { await sleep(500); if (await health(port)) break; }
  return launcher.pid;
}
async function scenario(name, port, act) {
  const lpid = await start(port);
  const before = procs();
  const t0 = Date.now();
  await act(lpid);
  let after = procs();
  for (let i = 0; i < 20 && after.length > 0 && name !== 'kill-9 launcher (no reap)'; i++) { await sleep(500); after = procs(); }
  if (name === 'kill-9 launcher (no reap)') { await sleep(2500); after = procs(); }
  console.log(`\n== ${name} (launcher pid ${lpid}, pgid ${lpid}) ==`);
  console.log('before:', before.length, 'process(es)'); before.forEach((l) => console.log('  ' + l));
  console.log(`after (${Date.now() - t0} ms):`, after.length, 'process(es)'); after.forEach((l) => console.log('  ' + l));
  return { lpid, after };
}
(async () => {
  await scenario('SIGTERM launcher', 43901, async (p) => process.kill(p, 'SIGTERM'));
  const k = await scenario('kill-9 launcher (no reap)', 43902, async (p) => process.kill(p, 'SIGKILL'));
  const pgid = k.lpid;
  try { process.kill(-pgid, 'SIGTERM'); } catch (e) { console.log('group kill error', e.message); }
  await sleep(3000);
  console.log('\n  -> then supervisor-style process.kill(-pgid, SIGTERM) on the dead launcher\'s group:', procs().length, 'process(es) left');
  await scenario('kill-9 launcher + reapBySource(client.ts) (identity reaper)', 43903, async (p) => {
    process.kill(p, 'SIGKILL'); await sleep(1500);
    const r = await reapBySource(SOURCE, { graceMs: 3000 });
    console.log('  reapBySource ->', JSON.stringify(r).slice(0, 400));
  });
})().catch((e) => { console.error(e); process.exit(1); });
```
