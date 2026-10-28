# DECISION-OD3 — GitNexus transport for `GitNexusGraphSource`

Backlog item `9b35237c` (G-3). Closes OD-3 (ARCHITECTURE.md: "`gitnexus cypher` markdown parse vs `gitnexus serve` JSON
endpoint"). Satisfies AC-G71 (decision record with the measured latency of one `cypher` call). Code:
`libs/graph-source/src/adapters/gitnexus/`. Measured on 2026-10-28 with gitnexus 1.6.5 (global install under
`/opt/node/lib/node_modules/gitnexus`), Node v24.11.1, Darwin 24, against this repository's own index (`-r sox`: 71,031 nodes,
103,517 distinct edges, 12 node tables, 13 relation types, 18 registry entries named `sox`).

## Decision

**v1 uses the CLI: `spawn('gitnexus', ['cypher','-r',<repo>,<query>], {shell:false})`.** `gitnexus serve` over HTTP is about
two orders of magnitude faster per call and is the recorded follow-up (below), not the v1 transport.

Why the CLI wins for v1, even though it is the slower transport:

1. **It is the only transport the contract can own end to end.** AC-G22/G23/G26 require that the adapter itself spawns, bounds,
   kills and cleans up its child. `gitnexus serve` is a long-lived process with its own lifecycle (port selection, readiness,
   restarts, who owns it, the `[::1]`-only bind noted below). Those are service-lifecycle concerns that
   `docs/spec/service-lifecycle.md` governs (`[inv:singleton]`, `[inv:list-never-lies]`); taking them on inside an adapter is a
   separate item, not a side effect of G-3.
2. **No resident process, no port.** An idle source costs nothing (`GraphSource.info()` must not open the store when idle,
   conformance case 7). A resident `serve` would hold the Kuzu connection and its memory whether or not anyone is looking.
3. **Latency is a bounded, known cost, not a correctness risk.** The adapter batches (see "Windowing"), so a window costs 2-9
   spawns and about 1.4-3.1 s on the real index (table below). The UI already shows a loading state for a window.
4. **The seam is isolated.** All CLI knowledge lives in `runner.ts` (process), `parse.ts` (output) and `queries.ts` (dialect);
   swapping the transport replaces `runner.ts` + `parse.ts` and leaves `backend.ts`, `source.ts` and every test above them
   unchanged. The recorded fixtures (`recorded/`) pin the output format so that swap is mechanical.

### Measured latency (AC-G71)

Eight timed calls per query, wall-clock from `spawn()` to `close` (CLI) or from `fetch()` to parsed JSON (serve), host load
average about 10 at the start of the run (the dev box is shared). All queries are read-only.

| Query (against `-r sox`) | CLI min / p50 / max (ms) | `serve` POST `/api/query` min / p50 / max (ms) |
|---|---|---|
| `MATCH (n:Community) RETURN count(n)` | 562 / 600 / 892 | 2 / 2 / 518 (first call opens the connection) |
| id lookup (`n.id = "comm_93"`) | 621 / 988 / 1474 | 3 / 4 / 12 |
| all edges of one node (8 rows) | 688 / 1000 / 1095 | 13 / 15 / 48 |
| community members (`LIMIT 200`, 118 rows) | 592 / 620 / 1092 | 4 / 4 / 16 |
| label counts (13 rows) | 560 / 569 / 890 | 3 / 3 / 4 |

**One `gitnexus cypher` call costs about 0.56-0.62 s at the floor and about 1.0 s p50 under load. That is process start plus
opening the Kuzu database, not the query**: the same queries answer in 2-15 ms through `serve`. The cost is per call, so the
adapter minimises call count, not rows.

Whole-operation cost through the adapter (live run, `live-final` output recorded in the report; spawn counts from the adapter's
own counter):

| Operation | Spawns | Wall clock |
|---|---|---|
| `info()`, `watermark()` | 0 (registry file) | 0-2 ms |
| `schema()` | 2 | 1.39 s |
| `overview` (community mode, page of 5) | 2 | 1.46 s (page 2: 2.03 s) |
| `node(class)` | 3 | 2.37 s |
| `neighbourhood` depth 1, `maxNodes` 50 | 8 | 2.86 s |
| `neighbourhood` depth 2, `maxNodes` 60 | 9 | 3.13 s |
| `communityMembers` (3 members + external edges) | 7 | 2.42 s |
| `edgesBetween`, `listNodes`, `search` | 1 | 0.60-0.61 s |

### The `serve` follow-up (not done in G-3)

`POST http://localhost:<port>/api/query` with `{"cypher": "...", "repo": "sox"}` returns `{"result": [ {...row} ]}` as real JSON
rows (no markdown table, no truncation). Findings for whoever picks it up:

- It binds the IPv6 loopback only: `fetch('http://127.0.0.1:...')` is refused, `http://localhost:...` works.
- It reuses one open connection, so every call is 2-50 ms (table above).
- A mapper over JSON rows replaces `parse.ts` only. `queries.ts` is already shaped as one map-literal column (`RETURN {...} AS r`)
  which is the same row shape on both transports.
- Needs an owner for the process (the lifecycle spec's singleton guard, idle release, port discovery) and a decision on which
  index it serves when the registry holds the same name for several checkouts. That is why it is a separate item.

## Output-format findings (what `parse.ts` is built on)

Recorded verbatim in `recorded/` (stdout, stderr, exit status in `exit-codes.txt`):

- Success is pretty-printed JSON on stdout, exit 0: `{"markdown": "| r |\n| --- |\n| <cell> |...", "row_count": N}`.
  Zero rows is the bare line `[]` (`zero-rows.stdout`), not an envelope.
- **A cell is not escaped.** A value containing `|` appears raw (`rows-with-pipes.stdout`: a Markdown heading id that itself
  contains `EdgeRel | (string & {})`), so a multi-column table cannot be split on `|` without losing data
  (`multi-column-plain.stdout`). **The adapter therefore returns exactly one column per query: a map literal `RETURN {...} AS r`.
  A map literal is serialised as JSON, which escapes everything, and the parser reads each data line as `| <json> |`.**
  Headers and `row_count` are checked, and anything else is `E_INTERNAL`, never a silently empty result.
- `null` fields are kept as JSON `null` (`rows-null-field.stdout`); unicode (arrows, emoji, CJK) is verbatim UTF-8
  (`rows-unicode.stdout`).
- Query errors exit **0** with `{"error": "Binder exception: ..."}` / `{"error": "Parser exception: ..."}`
  (`binder-error.stdout`, `parser-error.stdout`): the exit status cannot be the success test. They map to `E_INTERNAL` (the
  adapter built a query the dialect rejects) except lock / not-ready text, which maps to `E_SOURCE_BUSY` / `E_SOURCE_UNAVAILABLE`.
- An unknown repository exits **1** with a Node stack on stderr (`unknown-repo.stderr`) and nothing on stdout.

### The 64 KiB pipe truncation (upstream bug; mitigated)

`gitnexus` 1.6.5 prints with a single `fs.writeSync(1, text)`. When stdout is a **pipe** that call writes at most the pipe
buffer (65,536 bytes) and the rest is silently dropped: a 145,949-byte `communities` result arrived as exactly 65,536 bytes and
the parser reported "stdout is not JSON". When stdout is a **regular file** the whole text is written.
`runner.ts` therefore gives the child a file descriptor on a temporary file as stdout (`stdio: ['ignore', fd, 'pipe']`), reads
it once after exit, enforces `maxOutputBytes`, and always removes the directory. This also means a multibyte character can never
be split across reads. Upstream should be told; until fixed this behaviour is load-bearing and has a test
(`parse.spec.ts` truncated-document case + `adapter.spec.ts` temp-directory cases).

## Dialect findings (what `queries.ts` is built on; every builder was run against `-r sox` without a Binder or Parser error)

- Tables are the node labels (`Function`, `Class`, `File`, `Section`, `Community`, ...); every edge is one rel table
  `CodeRelation` with a `type` property. Relation names are therefore data, not labels, and are validated as identifiers
  before they appear in an `IN [...]` list.
- No `REPLACE`; `label(n)` works; map literals in `RETURN` work and are the single-column row shape.
- `DISTINCT (s, type, d)` is needed everywhere: the index holds parallel duplicate rows. The conformance edge set E is the
  distinct `(src, type, dst)` triples, excluding `MEMBER_OF`, endpoints in `Community`, and self-loops. Degree and counts use the
  same filter so `node().degree`, `schema().edgeCount` and `edgesBetween` agree.
- A node id is stored in `n.id`; lookups are `n.id IN [...]`, chunked (400 ids per query) because each CLI call is expensive.

## Data findings

- Ids and kinds contain commas and pipes in real data (Markdown heading ids). **AC-G89:** every id, kind, relation name and
  community id leaves the adapter percent-encoded (`,` -> `%2C`, also `|`, `&`, quotes, `;`, backslash, control characters and
  `%` itself), reversibly and deterministically, so the comma-joined list parameters of the generated API client cannot be
  split by data. Inbound ids must be in canonical encoded form; anything else is `E_BAD_REQUEST` before a query is built.
- The registry (`~/.gitnexus/registry.json`) lists `sox` 18 times (one per worktree). The CLI resolves `-r sox` to the first
  case-insensitive name match and `-r <absolute path>` to the entry with that path; the adapter's watermark lookup mirrors both
  rules so the watermark describes the index actually queried.
- Watermark = `<indexedAt>@<lastCommit>` from the registry entry: O(1), no spawn, changes iff the index was rebuilt.

## Security (AC-G22 / AC-G23)

- Spawn is `spawn(command, ['cypher','-r',repo,query], {shell:false, stdio:['ignore', fd, 'pipe']})`: there is no shell to inject
  into. The repo name is validated (letters, digits, `._@/-`, or an absolute path; never a leading `-`) when the source is built.
- Queries are templates over validated identifiers: node ids become one double-quoted, escaped literal; kinds and rels must match
  `^[A-Za-z_][A-Za-z0-9_]{0,63}$`; search needles are restricted to a small character class. A `'; MATCH ...` payload is
  `E_BAD_REQUEST` before any query exists, and nothing is spawned.
- `allowlist.ts` is the last gate before `spawn`: string literals are blanked, then it rejects `;`, backticks, comments, a
  non-reading leading clause, and the keywords `CREATE MERGE DELETE SET DROP COPY CALL LOAD ALTER` plus the other
  write/schema/session clauses of the dialect. No write query was run against any index during this work.

## Windowing (how a 9-spawn budget serves a neighbourhood)

`neighbourhood` runs in rounds: round 0 loads the seed and its incident edges in parallel; each further level degree-ranks the
candidates in one batched query, runs the shared `buildNeighbourhoodWindow`, and fetches the next frontier's edges in one batched
query; a final round fills the picked nodes' properties and re-windows once. Measured on the real index: 8 spawns at depth 1 and 9 at depth 2 (id-chunking adds more only past 400 ids
per query). At most three children run concurrently, and every child is killed on abort or after `queryTimeoutMs`.

## Known limits (explicit, not silent)

- Stubs carry no `next` cursor and a neighbourhood `cursor` is `E_BAD_REQUEST`: hidden neighbours are counted exactly
  (`hiddenCount`, `byRel`) but not pageable; the client expands a stub by re-centring on its anchor.
- Incident-edge reads are capped at 20,000 rows per id chunk; hitting the cap sets `truncated` and makes the affected stub counts
  lower bounds. (The largest node seen in the live run, `apps/sox/src/main.ts`, has 1,106 hidden neighbours.)
- A node in several communities reports the lowest community id as `communityId` (contract: "one per node; if several, the
  lowest id"); `communityMembers` lists members of that community by `MEMBER_OF`, so a multi-community node can appear in more
  than one community's members.
- `info().health` is derived from the registry plus the outcome of the last query; it does not spawn.
- Every window costs whole seconds on the real index (table above) until the `serve` follow-up lands.
