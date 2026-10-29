# @adhd/sox-graph-source

Private lib (`area:platform`) holding the **read-only graph explorer contract**: the wire types the browser and
server share, the `GraphSource` adapter interface, the closed error taxonomy, and `runGraphSourceConformance`, the
behavioural suite every adapter must pass. Normative spec: `docs/design/graph-explorer/API-CONTRACT.md` sections A and B.

| Subpath | Contents |
|---|---|
| `@adhd/sox-graph-source` | wire types and constants, `GraphSource`, `GraphSourceError`, `ERROR_CODES`, `toApiErrorBody`, factory types |
| `@adhd/sox-graph-source/wire` | type-only wire contract (runtime exports are the seven numeric/string constants, no imports): safe in the browser bundle |
| `@adhd/sox-graph-source/store` | `createStoreGraphSource` over the sox graph-store databases (read-only adapter, soft-readonly open by default, `flavor: 'graph-store'`; opens lazily and releases idle handles) |
| `@adhd/sox-graph-source/gitnexus` | `createGitNexusGraphSource` over `gitnexus cypher` (read-only code-graph adapter: validated repo name, allowlisted Cypher, spawn with `shell:false`, `flavor: 'gitnexus'`) |
| `@adhd/sox-graph-source/conformance` | `runGraphSourceConformance`, `CONFORMANCE_CASES`, the in-memory reference source (imports `vitest`, an optional peer dependency: only consumers of this subpath need it) |

## Read-only by construction

`GraphSource` has no write/put/delete/update/create/invalidate/set member and no method that takes a client-supplied
query string other than `search.text`. Adapters build every query from validated identifiers and bound parameters.
`src/contract/read-only.spec.ts` enforces both at compile time (`nx typecheck`) and by scanning the contract source.

## Errors

Every failure is a `GraphSourceError` whose `code` is a member of `ErrorCode`. `createGraphSourceError(code, msg)` is
the one constructor path (retryable defaults from the contract table); `toApiErrorBody(err, sourceId)` renders the
apigen error body `{ code, message, details: { domainCode, retryable, sourceId?, hint? } }`. A caught foreign error
becomes `E_INTERNAL`. A cancelled call rejects with `E_SOURCE_TIMEOUT` (the contract has no abort code).

## Testing an adapter

```ts
import { runGraphSourceConformance } from '@adhd/sox-graph-source/conformance';

runGraphSourceConformance(async () => ({
  source,                       // your GraphSource over a fixture
  fixture: { nodeCount, edgeCount, knownNodeId, knownHubId, hubDegree, searchTerm, searchHitId, hasCommunities },
  probes: { mutate, queryCount, assertNoWrites },   // optional hooks, see below
  dispose,
}), 'MyAdapter conformance');
```

The suite registers one test per behavioural-contract case 1-14, builds a fresh harness per case, and derives ground
truth from your own `listNodes` + `edgesBetween` (the model is spelled out on `ConformanceFixtureExpectations`).

Optional `probes` never silently skip an assertion:

- `mutate` writes to the fixture behind the source's back. Without it, case 8 requires `watermark()` to be `null`.
- `queryCount` lets cases 6 and 7 prove no query runs after an abort and `info()` never opens an idle source.
- `assertNoWrites` is where the adapter's spy backend reports a write (case 9's backend half; the suite itself checks the
  source exposes no write-shaped member and that reads change neither counts nor the watermark).

`createInMemoryGraphSource()` (200 nodes, 3 kinds, 6 communities, 3 rels, one hub) is the reference implementation the
suite is verified against; `mutants.spec.ts` runs every case against a deliberately broken wrapper of it and asserts the
case fails on its own assertion.
