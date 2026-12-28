/**
 * MCP Server: Agent Memory Server v1.1.0
 * 23 memory_* tools over a single-file SQLite graph store.
 * Transport: stdio JSON-RPC (tools/list + tools/call).
 *
 * v1.0.0 adds (P4 enrichment surface — CONTRACTS.md C2):
 *   - memory_write: +topic/project_path/name/derived_from_uid inputs; returns enrichment
 *   - memory_recall: +filters (project_path, topic, tags, importance_min, time range);
 *                    query is now optional; results carry enrichment fields
 *   - memory_get_community: accepts community_uid directly; returns label/member_count/mean_intra_sim
 *   - NEW: memory_topics, memory_list_projects, memory_list_entities, memory_entity_episodes,
 *          memory_related, memory_supersession_chain, memory_near_duplicates,
 *          memory_curate, memory_stats
 *
 * v1.1.0 adds:
 *   - NEW: memory_update — in-place editor for an existing node (uid-keyed, immutable t_created,
 *          deep-merge metadata, re-embed on content/summary change, t_updated audit column)
 *
 * [mcp-path-guard] C6 enforcement: a policy guard runs BEFORE the resource sink
 * (getDb → openDb) in handleToolCall. The guard reads [def:policy-env] injected
 * by the supervisor ([process-boundary]) and denies any caller-supplied db_path
 * outside the declared allowlist. This is the HARD fs denial for the spawned
 * memory-server child ([ref:guard-before-sink], [def:enforcement-opt-in]).
 *
 * [def:enforcement-opt-in]: enforcement applies only when the enforce flag is
 * present. A server started without the enforce flag (standalone/dev) preserves
 * today's behaviour exactly ([inv:no-regress]).
 *
 * NOTE on vendoring: compilePolicyFromEnv is vendored here (not imported from
 * @adhd/sox-host-runtime) because the spawned memory-server is a standalone CommonJS
 * process — @adhd/sox-host-runtime is a private workspace package not available in
 * node_modules at the child's runtime. The implementation matches [shape:policy-env]
 * and the policy-core round-trip contract ([policy-core.4]) exactly; the
 * permission-guard.spec.ts [mcp-path-guard.5] tests verify parity.
 */

import type { ToolDefinition, ToolResult } from '@adhd/sox-mcp-runtime';
import { defineTool, serve } from '@adhd/sox-mcp-runtime';
import {
  buildFiltersClause,
  communityUidForRowid,
  embedBacklogStats,
  expandTilde,
  getDb,
  closeCachedAdapter,
  isBackupStorePath,
  getEmbedHealth,
  getEmbedPipelineMetrics,
  getClusterPipelineMetrics,
  recordClusterPassAdmission,
  recordClusterPassKilled,
  type EnrichIsolationHooks,
  type ClusterDegradation,
  getOntologySnapshot,
  getStoreEngineIdentity,
  hasPendingFullEnrich,
  healMissingVectors,
  log,
  memoryClaimGet,
  memoryClaimList,
  memoryClaimUpsert,
  // D-C knowledge layer: outcome-gated records, open facets, decision-backing.
  memoryClaimAssert,
  memoryOutcomeAppend,
  memoryBack,
  memoryFacetAdmit,
  memoryFacetPromote,
  memoryFacetList,
  memoryCurate,
  memoryGetEntityEpisodes,
  memoryGetNearDuplicates,
  memoryGetRelated,
  memoryGetSessionState,
  memoryGetStats,
  memoryGetSupersessionChain,
  memoryInvalidate,
  memoryLinkNode,
  memoryListEntities,
  memoryListProjects,
  memoryListTopics,
  memoryRecall,
  memorySaveSessionState,
  memorySearchEntities,
  memoryUpdate,
  memoryUpdatePhaseA,
  memoryWrite,
  memoryWriteBatch,
  memoryWriteBatchPhaseA,
  memoryWritePhaseA,
  readEnrichStallEscalation,
  readStoreGrowthGauge,
  resolveStoreOrDbPath,
  runEnrichIsolatedGated,
  runCompactionPass,
  DEFAULT_COMPACTION_INTERVAL_MS,
  schedulePendingEmbeds,
  setLeaseInstanceId,
  settleReclusterJobs,
  claimGlobalReclusterJobs,
  releaseGlobalReclusterJobs,
  hasPendingReclusterRequest,
  readLatestReclusterJob,
  readOpenReclusterJob,
  runPendingSubsetReclusterJob,
  supersedesUidForRowid,
  vectorDialectFor,
  syncEmbedEnabled,
  warmupEmbed,
  isSuperseded,
  WriteQueue,
  // BUG-MEMORYSERVER-EMBED-HEAL-NOOPERATOR-001: the lifetime operational control
  // plane (honest verdict + tiered alarm + poison ledger + reinit + drain).
  recordEnrichPass,
  readEnrichHealthLedger,
  computePipelineHealthVerdict,
  checkAndEscalateEnrichAlarm,
  readEnrichAlarm,
  recordAutoHealAction,
  countPoisonedRows,
  unpoisonAll,
  drainBacklog,
  reinitEmbedProvider,
  resolveEnrichHealthConfig,
  // S11 / BL-165: canonical chunking re-exported from @adhd/sox-ingest via memory-core.
  // Replaces the local splitIntoChunks function (deleted below).
  splitIntoChunksSentence,
  // BL-373 family (ping honesty): the pure health verdict — a store that could
  // not open must never read as a healthy ping. Lives in memory-core so the
  // semantics are unit-tested without touching this bundle (deploy guard).
  computePingHealthVerdict,
  // (BL-582) The single derivation of last_checkpoint_at — see its doc comment.
  observedLastCheckpointAt,
  // Backlog 29f3a4d5 blocker 1: single shared E5 `[<topic>]` prefix resolver
  // (see its doc comment in enrich.ts) — used below so chunked writes cannot
  // drift from computeWriteEnrichment's own topic resolution.
  resolveTopicFromPrefix,
  setDeepVerifySchedule,
  setDbOpHooks,
} from '@adhd/sox-memory-core';
import type { HealResult, PendingEmbed, PhaseAOutcome, WriteError, WriteResult, EnrichAlarmRecord, ReclusterSettleOutcome } from '@adhd/sox-memory-core';
import type { StoreAdapter, VectorDialect } from '@adhd/sox-store-adapter';
// BL-334: the adapter verifies and repairs its own generated artifacts at open
// (BL-352). Until this wiring, NOTHING read the retained result — so a store
// with a dead FTS index presented as healthy, which is exactly how BL-347 ran
// for a day unnoticed. Verification is ALWAYS on (≥ fast, BL-373 family /
// ADR-0013) — there is no "disabled" state to drift.
import {
  readIntegrityResult,
  summarizeIntegrityForStatus,
  integrityHeadline,
  // BL-fc5ab895: the durable deep-verify obligation + latest outcome. A deep
  // pass that is owed and timed out / failed degrades `memory_ping.status`.
  readDeepVerifyObligation,
  readDeepVerifyState,
  isDeepVerifyOwnerAlive,
  // (862129b5 TUR-F) the off-thread Turso driver's SYNCHRONOUS, zero-worker-touch
  // status snapshot — read before any store query so `memory_ping` can report a
  // driver stall without touching the store.
  getTursoDriverStatus,
  type TursoDriverStatus,
} from '@adhd/sox-store-adapter';
// BL-401 gap 3: BL-351's stated acceptance requires every emitted metric be
// reachable from the status surface WITHOUT reading a log file — the exact
// BL-353 failure mode ("the data is written when somebody looks... nobody
// looked for two days") the substrate's own design doc calls out as
// insufficient on its own. `telemetrySelfCheck()` is a pure, zero-I/O,
// in-memory read (§5.7) — safe to call on every memory_stats request.
// BL-404: initTelemetry is the composition-root call (see the require.main===module
// block below) that wires this process's role:'live-service' + logSink:'file' state;
// telemetrySelfCheck reads it back for memory_stats.
import {
  initTelemetry,
  telemetrySelfCheck,
  resolveProcessRole,
  type InitTelemetryOptions,
} from '@adhd/sox-telemetry';
import * as crypto from 'node:crypto';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';
// BUG-MEMORYSERVER-WEDGES-SILENTLY-NO-SELF-RECOVERY-001: per-operation-class
// deadlines on store calls (so a blocked call fails fast, typed and traced,
// instead of hanging the process forever) + a liveness watchdog (so a
// process that stops completing requests exits for the supervisor to
// restart it, rather than lingering wedged at 0% CPU). See both modules'
// doc comments for the full incident context and threshold justification.
import {
  withOperationDeadline,
  StoreOperationTimeoutError,
  type OperationClass,
} from './operation-guard.js';
import { mainThreadMonitor } from './mainthread-monitor.js';
// durable-metrics S4 (4436adec): the `store_metrics` durable snapshot section —
// promotes the ping-only metric families (write/apply latency, slow_tasks,
// recall_degradations, the Phase-B embed families and the store-growth gauge)
// into every persisted `metrics.snapshot` line, from the SAME sources
// `memory_ping` already reads. See the module's own header.
import { getSampledStorePath, recordStoreMetricsSample, registerStoreMetricsSection } from './metrics-snapshot-section.js';
import { endLivenessAfter, serverLivenessWatchdog, watchdogIntervalMs } from './liveness-watchdog.js';
// (862129b5 TUR-F) The off-thread Turso driver's stall owner — started at boot
// below, alongside the liveness watchdog.
import { startDriverStallWatchdog } from './driver-stall-watchdog.js';
import { computeShutdownSafetyNetMs } from './shutdown-margin.js';
import { fireAndTrace } from './fire-and-trace.js';
// ─── ADR-0003: content-addressed self-identity ───────────────────────────────
//
// The server's identity is `id` + the sha256 content address of its RUNNING
// entrypoint artifact — never a hand-typed version. `memory_ping` reports it so a
// human (or CI) asking "what code is actually running?" gets a drift-proof answer.
//
// The running entrypoint is THIS executing file (__filename in the compiled CJS
// bundle = the artifact registry/install pin against). We hash its bytes once and
// memoize. `host_compat` is read from the sibling extension.json (copied next to
// the bundle at install time) when present; otherwise a build-time fallback.
// The semver companion `sox_version` (top-level on memory_ping) is read from the
// bundle's own package.json — the byte address and the release-train version are
// deliberately kept as two fields (the store's `_sox_engine` marker is neither).

const EXTENSION_ID = 'memory-server';
const HOST_COMPAT_FALLBACK = '>=1.0.0 <2.0.0';

// ── Instance identity (SA-7 / CONTRACTS §H) ──────────────────────────────────
const INSTANCE_STARTED_AT = new Date().toISOString();
const INSTANCE_ID = crypto.randomUUID();
setLeaseInstanceId(INSTANCE_ID);
/** 90ba140a AC-B3: the identity a recluster job lease is held under — host + pid
 *  + instance, so a lease is attributable and never collides across processes. */
const RECLUSTER_OWNER = `${os.hostname()}:${process.pid}:${INSTANCE_ID}`;

// ── Recall degradation counters (BL-391 follow-through) ──────────────────────
//
// recall.ts has, since BL-391, both logged every non-fatal channel failure
// (`recall.embed_failed` / `recall.fts_failed`, telemetry.js) AND returned a
// machine-readable `degradations: string[]` on RecallResponse. That field was
// then DROPPED on the floor by this file's `memory_recall` handler, which
// serialized only `{ results, provider_call_count }` — so an MCP caller (an
// agent) received a normal-looking result set with no way to know the vec
// channel never participated. The read-path embed guard
// (`SOX_RECALL_EMBED_TIMEOUT_MS`, default 3000ms, recall.ts:81) fires for real:
// 31 `embed() timed out after 3000ms` events in
// ~/.adhd/sox-ecosystem/memory/logs/memory-core-2026-09-22.jsonl alone.
//
// Two fixes: the handler now passes `degradations` through (additive — see
// CLAUDE.md §`memory_recall`), and these counters give an operator the
// cumulative RATE via `memory_ping` without grepping 16MB of jsonl.
//
// Deliberately module-local to THIS file rather than exported from recall.ts:
// `memory_ping` and `memory_recall` are both handled here, so the counter and
// its reader are the same module instance by construction. A counter living in
// memory-core would be correct only while the bundle inlines exactly one copy
// of that module — precisely the duplicate-module singleton trap BL-404 hit in
// sox-telemetry, where the writer and reader bound to different instances and
// the reader reported zero forever.
interface RecallDegradationCounters {
  /** memory_recall calls that took the query path (embedding + channels). */
  recalls_total: number;
  /** …of which returned at least one degradation. */
  recalls_degraded: number;
  /** Degraded-call counts keyed by channel prefix ('vec', 'fts', …). */
  by_channel: Record<string, number>;
  /** ISO timestamp of the most recent degraded recall, or null. */
  last_degraded_at: string | null;
  /** The degradation strings from that most recent degraded recall. */
  last_degradations: string[];
}

const recallDegradations: RecallDegradationCounters = {
  recalls_total: 0,
  recalls_degraded: 0,
  by_channel: {},
  last_degraded_at: null,
  last_degradations: [],
};

/**
 * Record one query-path `memory_recall` outcome. Always called (even for a
 * clean recall) so `recalls_degraded / recalls_total` is a true rate rather
 * than a bare incident count — an operator cannot tell "3 degraded" apart
 * from "3 degraded out of 3" and "3 out of 30000" without the denominator.
 *
 * Channel attribution parses the `"<channel>: <message>"` shape recall.ts
 * pushes (`vec: …`, `fts: …`, and federated `scope=<s>: vec: …`); anything
 * that does not match is bucketed under `other` rather than dropped, so a
 * new degradation shape can never go uncounted.
 */
/**
 * Attribute one degradation string to a channel. Most messages follow the
 * `"<channel>: <message>"` shape recall.ts pushes (`vec: …`, `fts: …`,
 * federated `scope=<s>: vec: …`) and are read straight off that prefix.
 *
 * One message is a deliberate exception: recall.ts's vec-circuit-breaker
 * "probe already in flight" branch pushes a message that does NOT start with
 * "vec:" on purpose — a "vec:"-prefixed degradation is otherwise proof an
 * embed call WAS attempted on that recall (see
 * recall-provider-call-count-invariant.spec.ts), and no embed call happens on
 * that branch. It still belongs to the vec channel for monitoring purposes,
 * so it is attributed by content-sniffing instead of the colon prefix.
 */
function classifyDegradationChannel(raw: string): string {
  // Strip a federated `scope=<name>: ` prefix before reading the channel.
  const withoutScope = raw.replace(/^scope=[^:]*:\s*/, '');
  const m = /^([a-z0-9_]+):/i.exec(withoutScope);
  if (m?.[1]) return m[1].toLowerCase();
  if (/embed breaker open/i.test(withoutScope)) return 'vec';
  return 'other';
}

function recordRecallDegradations(degradations: readonly string[] | undefined): void {
  recallDegradations.recalls_total++;
  if (!degradations || degradations.length === 0) return;
  recallDegradations.recalls_degraded++;
  recallDegradations.last_degraded_at = new Date().toISOString();
  recallDegradations.last_degradations = [...degradations];
  for (const d of degradations) {
    const channel = classifyDegradationChannel(d);
    recallDegradations.by_channel[channel] = (recallDegradations.by_channel[channel] ?? 0) + 1;
  }
}

// ── Requested-full-pass degradation alarm (0c9c76b4 AC7/AC8) ─────────────────
//
// A requested full recluster over `nodeCap` (or one that outran its budget) is
// refused/aborted by memory-core and reported as `cluster_degraded`. The job
// settles `skipped`, but the job row is only visible to the caller who polls
// it; an operator reading `memory_ping` saw nothing, so a store that had not
// reorganised in weeks looked healthy. This per-store alarm is raised by a
// degraded REQUESTED full pass and cleared only by a later requested full pass
// that ran un-degraded. Passes that never reached the cluster step for another
// reason (mixed-model guard) neither raise nor clear it: they carry no
// information about whether the corpus fits the cap. A requested full pass
// whose isolated child FAILED (timeout, crash) raises a `child_failed` alarm:
// the corpus never got reorganised and the operator must be told, and the
// bounded retry below owns whether it is re-forked.
//
// Module-local for the same reason as recallDegradations above.
export type FullPassDegradedAlarm = {
  reason: 'nodeCap' | 'budget' | 'child_failed';
  /** Episodes the cluster step saw; null when it never ran (`child_failed`). */
  episodeCount: number | null;
  /** Present when reason === 'nodeCap'. */
  nodeCap: number | null;
  /** Present when reason === 'budget'. */
  budgetMs: number | null;
  /** `child_failed` only: true when the child was killed at its wall-clock timeout. */
  timedOut: boolean | null;
  /** `child_failed` only: consecutive failed attempts of the current request. */
  attempts: number | null;
  /** `child_failed` only: the child's error (`timeout`, `exit:1`, `signal:SIGKILL`, ...). */
  error: string | null;
  /** `child_failed` only: ISO time of the next retry; null once retries are exhausted. */
  nextRetryAt: string | null;
  /** ISO time the alarm was first raised (kept across repeated degraded passes). */
  since: string;
};

const fullPassDegradedByDb = new Map<string, FullPassDegradedAlarm>();

function fullPassAlarmKey(dbPath: string): string {
  return path.resolve(expandTilde(dbPath));
}

/** The skip reason a degraded pass settles recluster jobs with. */
export function describeClusterDegradation(d: ClusterDegradation): string {
  return d.reason === 'nodeCap'
    ? `nodeCap: ${d.episodeCount} episodes exceed cap ${d.nodeCap}; full pass not run`
    : `budget: full pass over ${d.episodeCount} episodes exceeded ${d.budgetMs}ms (elapsed ${Math.round(d.elapsedMs)}ms); aborted, partition unchanged`;
}

/**
 * Fold one finished tick into the alarm. `requestedFull` is whether a full
 * pass was REQUESTED (an incremental tick says nothing about full-pass health).
 */
export function recordFullPassOutcome(
  dbPath: string,
  requestedFull: boolean,
  outcome:
    | { ok: true; degraded?: ClusterDegradation; skipped?: boolean }
    | {
        ok: false;
        /** Set for a requested full pass whose child failed. */
        childFailure?: { error: string; timedOut: boolean; attempts: number; nextRetryAt: string | null };
      },
  nowIso: string = new Date().toISOString(),
): void {
  if (!requestedFull) return;
  const key = fullPassAlarmKey(dbPath);
  const since = fullPassDegradedByDb.get(key)?.since ?? nowIso;
  if (!outcome.ok) {
    const f = outcome.childFailure;
    if (!f) return;
    fullPassDegradedByDb.set(key, {
      reason: 'child_failed',
      episodeCount: null,
      nodeCap: null,
      budgetMs: null,
      timedOut: f.timedOut,
      attempts: f.attempts,
      error: f.error,
      nextRetryAt: f.nextRetryAt,
      since,
    });
    return;
  }
  const d = outcome.degraded;
  if (d) {
    fullPassDegradedByDb.set(key, {
      reason: d.reason,
      episodeCount: d.episodeCount,
      nodeCap: d.reason === 'nodeCap' ? d.nodeCap : null,
      budgetMs: d.reason === 'budget' ? d.budgetMs : null,
      timedOut: null,
      attempts: null,
      error: null,
      nextRetryAt: null,
      since,
    });
    return;
  }
  if (!outcome.skipped) fullPassDegradedByDb.delete(key);
}

// ── Bounded retry of a failed requested full pass (0c9c76b4 AC12/AC13) ───────
//
// Mechanism: a requested full pass is an open `organizer_queue` row
// (`payload.full = 1`) that stays open until a pass COMPLETES it, which only
// happens when the isolated child returns ok. A child killed at its 600 s
// wall-clock timeout therefore left the row open and the next 5-minute tick
// re-forked the same full pass, burning up to 600 s of CPU every tick.
//
// Per-store parent-side state (module-local, like the alarm) records the failed
// attempts and the earliest next attempt. While inside the backoff window the
// tick runs as an INCREMENTAL pass whose snapshot window stops just below the
// full-pass row, so the row (and its job) stay open and untouched, and older
// rows still drain. After FULL_PASS_MAX_ATTEMPTS failures the request is given
// up: its jobs settle `failed`, its trigger row is completed (so it can never
// re-fork), and the `child_failed` alarm stays raised. A NEW explicit recluster
// request (a full row with a higher seq than the failed one) resets the budget.
// Restart loses the state: the first tick after a restart is simply attempt N+1
// with no wait, bounded by the same attempt count from then on.
export const FULL_PASS_RETRY_BASE_MS = 15 * 60_000;
export const FULL_PASS_RETRY_CAP_MS = 60 * 60_000;
export const FULL_PASS_MAX_ATTEMPTS = 4;

/** Delay after the `attempts`-th consecutive failure: 15 min, 30 min, 60 min (cap). */
export function fullPassRetryDelayMs(attempts: number): number {
  return Math.min(FULL_PASS_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), FULL_PASS_RETRY_CAP_MS);
}

type FullPassRetryState = { attempts: number; nextAttemptAtMs: number; fullSeq: number };
const fullPassRetryByDb = new Map<string, FullPassRetryState>();

/**
 * Decide whether a pending requested full pass may fork now. `deferred` means
 * the caller must run incremental with `maxSeq` (just below the full row).
 */
async function fullPassRetryGate(
  adapter: StoreAdapter,
  dbPath: string,
  maxSeq: number,
  nowMs: number,
): Promise<{ deferred: false; fullSeq: number } | { deferred: true; fullSeq: number; windowMaxSeq: number }> {
  const row = await adapter.executeGet<{ lo: number | null; hi: number | null }>(
    `SELECT MIN(seq) AS lo, MAX(seq) AS hi FROM organizer_queue
     WHERE done_at IS NULL AND op = 'enrich'
       AND json_extract(payload, '$.full') = 1 AND seq <= ?`,
    [maxSeq],
  );
  const lo = row?.lo ?? 0;
  const hi = row?.hi ?? 0;
  const key = fullPassAlarmKey(dbPath);
  const st = fullPassRetryByDb.get(key);
  if (st && hi > st.fullSeq) {
    fullPassRetryByDb.delete(key); // a new explicit request: fresh budget
    return { deferred: false, fullSeq: hi };
  }
  if (st && nowMs < st.nextAttemptAtMs) {
    // A new explicit request JOINS the open job row (one job per store) and
    // resets its attempts/backoff on the row (enqueueReclusterJob): that reset is
    // the "fresh budget" signal now that no higher-seq row is minted.
    const open = await readOpenReclusterJob(adapter);
    if (open && open.scope === 'global' && open.attempts === 0 && open.next_retry_at === null) {
      fullPassRetryByDb.delete(key);
      return { deferred: false, fullSeq: hi };
    }
    return { deferred: true, fullSeq: hi, windowMaxSeq: Math.max(0, lo - 1) };
  }
  return { deferred: false, fullSeq: hi };
}

/** `memory_ping.cluster.full_pass_degraded` — null when no alarm is raised. */
export function snapshotFullPassDegraded(dbPath: string): FullPassDegradedAlarm | null {
  const a = fullPassDegradedByDb.get(fullPassAlarmKey(dbPath));
  return a ? { ...a } : null;
}

/** Test-only reset. */
export function _resetFullPassDegradedForTest(): void {
  fullPassDegradedByDb.clear();
  fullPassRetryByDb.clear();
}

/** Snapshot for `memory_ping`. Returns a copy — callers must never mutate. */
function snapshotRecallDegradations(): RecallDegradationCounters {
  return {
    ...recallDegradations,
    by_channel: { ...recallDegradations.by_channel },
    last_degradations: [...recallDegradations.last_degradations],
  };
}

/** Test-only reset so suites do not inherit another test's counts. */
export function _resetRecallDegradationCountersForTest(): void {
  recallDegradations.recalls_total = 0;
  recallDegradations.recalls_degraded = 0;
  recallDegradations.by_channel = {};
  recallDegradations.last_degraded_at = null;
  recallDegradations.last_degradations = [];
}

/**
 * (862129b5 TUR-F) The driver-status reader `memory_ping` uses. The indirection
 * exists SOLELY so the driver-stall spec can inject a synthetic `stalled`
 * snapshot without a real driver worker (the red→green for "zero store queries
 * while stalled"). Production always reads the real, synchronous,
 * zero-worker-touch `getTursoDriverStatus()` (turso-driver-host.ts's contract).
 */
let driverStatusProvider: (stallAfterMs?: number) => TursoDriverStatus = getTursoDriverStatus;

/** @internal Test-only seam; pass `null` to restore the real reader. */
export function _setDriverStatusProviderForTest(
  provider: ((stallAfterMs?: number) => TursoDriverStatus) | null,
): void {
  driverStatusProvider = provider ?? getTursoDriverStatus;
}

interface ContentAddress {
  id: string;
  artifact: string; // "sha256:<full hex>"
  short: string;    // first 12 hex chars of the digest
  host_compat: string;
}

let _contentAddress: ContentAddress | undefined;

/**
 * The running artifact path: prefer the entry script the process was launched
 * with (process.argv[1], e.g. <storePath>/index.js), falling back to this
 * module's own file. Both resolve to the pinned entrypoint in practice.
 * Shared by the content-address and bundle-semver readers so both answer for
 * the SAME running file.
 */
function resolveRunningEntry(): string {
  let entry = typeof __filename === 'string' ? __filename : '';
  const argvEntry = process.argv[1];
  if (typeof argvEntry === 'string' && argvEntry.length > 0 && fs.existsSync(argvEntry)) {
    entry = argvEntry;
  }
  return entry;
}

/** Compute (and memoize) the content address of the running entrypoint artifact. */
export function getContentAddress(): ContentAddress {
  if (_contentAddress !== undefined) return _contentAddress;

  const entry = resolveRunningEntry();

  let digest = '';
  try {
    const bytes = fs.readFileSync(entry);
    digest = crypto.createHash('sha256').update(bytes).digest('hex');
  } catch {
    // Unreadable artifact (should not happen): degrade to an empty-content hash so
    // the shape stays valid rather than throwing inside a ping.
    digest = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
  }

  _contentAddress = {
    id: EXTENSION_ID,
    artifact: `sha256:${digest}`,
    short: digest.slice(0, 12),
    host_compat: readHostCompat(entry),
  };
  return _contentAddress;
}

/** Read compatibility.host from the extension.json sibling of the running artifact. */
function readHostCompat(entry: string): string {
  try {
    const manifestPath = path.join(path.dirname(entry), 'extension.json');
    if (fs.existsSync(manifestPath)) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
        compatibility?: { host?: string };
      };
      const host = manifest.compatibility?.host;
      if (typeof host === 'string' && host.length > 0) return host;
    }
  } catch {
    /* fall through to the build-time fallback */
  }
  return HOST_COMPAT_FALLBACK;
}

// ─── Bundle semver — the RUNNING BUNDLE's version, distinct from the store's ──
//
// `store_engine.sox_version` (the `_sox_engine` marker row) records the version
// of the FIRST process that opened the store — and on a freshly restarted
// process it reads `null` until the first real operation stamps the marker
// (BL-580 / DEBT-003 lazy-connect). It is STORE provenance, not a statement
// about the running bundle. `memory_ping`'s top-level `sox_version` answers
// "which bundle release is running?" from the running bundle's OWN package.json
// (the manifest sibling of the entrypoint artifact) — never the store marker.
// Three distinct questions, three distinct sources:
//   - `artifact`     — exact byte identity of the running code (sha256)
//   - `sox_version`  — the running bundle's declared semver (this manifest)
//   - `store_engine` — which engine first opened this store, and when
const BUNDLE_VERSION_FALLBACK = '0.0.0';

/**
 * Resolve the bundle semver by walking up from an entry's directory to the
 * first `package.json` that carries a `version`.
 *
 * Layouts this must cover:
 *   - live file:// install:  <member>/dist/index.js → dist/package.json
 *     ({"type":"commonjs"}, no version — skipped) → <member>/package.json
 *   - published npm install: <pkg>/dist/index.js → <pkg>/package.json
 *   - vitest (source tree):  <member>/src/index.ts → <member>/package.json
 *
 * The extension's own manifest is always within one level of the entry in every
 * layout, so the first version-bearing manifest is authoritative; the walk is
 * bounded so a monorepo-root manifest can never leak in.
 */
export function resolveBundleSemver(entryDir: string): string {
  let dir = entryDir;
  for (let depth = 0; depth < 4 && dir !== path.dirname(dir); depth++, dir = path.dirname(dir)) {
    try {
      const pkgPath = path.join(dir, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
      if (typeof pkg.version === 'string' && pkg.version.length > 0) return pkg.version;
    } catch {
      /* unreadable manifest — keep walking */
    }
  }
  return BUNDLE_VERSION_FALLBACK;
}

let _bundleSemver: string | undefined;

/**
 * The running bundle's semver, memoized for the lifetime of the process.
 *
 * Walks from THIS module's own location (`__filename`), NOT from
 * `resolveRunningEntry()`: the content-address reader prefers `process.argv[1]`
 * (the launched script), which is the identical file in the deployed bundle but
 * is the RUNNER's file under vitest — the manifest walk must start at the
 * bundle's own file so it finds the bundle's package.json in every context:
 *   - deployed CJS bundle: `__filename` = <member>/dist/index.js
 *   - vitest (source):     `__filename` = <member>/src/index.ts
 * Both walk up to <member>/package.json.
 */
export function getBundleSemver(): string {
  if (_bundleSemver === undefined) {
    const dir =
      typeof __filename === 'string' && __filename.length > 0
        ? path.dirname(__filename)
        : path.dirname(resolveRunningEntry());
    _bundleSemver = resolveBundleSemver(dir);
  }
  return _bundleSemver;
}

// ─── Vendored compilePolicyFromEnv — matches [shape:policy-env] ───────────────
//
// This is a minimal, dependency-free re-implementation of the policy-core
// contract ([shape:policy]) sufficient for the spawned child. It is parity-tested
// against the host-runtime version in permission-guard.spec.ts [mcp-path-guard.5].

/**
 * Build a regex from a glob pattern.
 * - `~/` prefix expanded via expandTilde
 * - `**` matches across path separators
 * - `*` matches within a segment (no `/`)
 */
function globToRegex(pattern: string): RegExp {
  const expanded = expandTilde(pattern);
  let regexStr = '';
  let i = 0;
  while (i < expanded.length) {
    if (expanded[i] === '*' && expanded[i + 1] === '*') {
      regexStr += '.*';
      i += 2;
      if (expanded[i] === '/') i++;
    } else if (expanded[i] === '*') {
      regexStr += '[^/]*';
      i++;
    } else {
      const ch = expanded[i] as string;
      regexStr += /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
      i++;
    }
  }
  return new RegExp(`^${regexStr}$`);
}

/** Test whether absPath matches the glob pattern. */
function matchGlob(pattern: string, absPath: string): boolean {
  return globToRegex(pattern).test(absPath);
}

/** Normalize a path subject: expand ~/ and resolve to absolute. */
function normalizePath(p: string): string {
  return path.resolve(expandTilde(p));
}

/** Check whether absPath is permitted by patterns (deny-by-default when patterns present). */
function isPathAllowed(patterns: string[] | undefined, subject: string): boolean {
  if (patterns === undefined) return true;       // domain absent → unconstrained
  const norm = normalizePath(subject);
  return patterns.some((p) => matchGlob(p, norm));
}

/** Minimal Policy — [shape:policy] */
interface Policy {
  enforced: boolean;
  allowsFsRead(absPath: string): boolean;
  allowsFsWrite(absPath: string): boolean;
}

/**
 * Rebuild a Policy from [shape:policy-env] environment variables.
 * Inverse of Policy.toEnv() in libs/host-runtime/src/policy.ts.
 * Round-trip contract ([policy-core.4]): identical allow/deny decisions for all subjects.
 *
 * - enforce flag absent → enforced=false, every allows*() returns true ([def:enforcement-opt-in])
 * - enforce flag present → each domain reconstructed from its policy-env JSON array;
 *   empty array means deny-by-default for that domain ([ref:deny-by-default])
 *
 * Reads directly from process.env so the guard always sees the current enforcement
 * state ([process-boundary] injects the policy-env before exec; stable in production).
 * Tests set the policy-env keys on process.env in beforeEach (same pattern as the
 * other guard tests) and delete them in afterEach.
 */
export function compilePolicyFromEnv(): Policy {
  if (!process.env.SOX_PERM_ENFORCE) {
    return {
      enforced: false,
      allowsFsRead: () => true,
      allowsFsWrite: () => true,
    };
  }

  function parseRaw(raw: string | undefined): string[] | undefined {
    if (raw === undefined) return undefined;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed as string[];
    } catch { /* malformed — treat as unconstrained */ }
    return undefined;
  }

  const fsRead = parseRaw(process.env.SOX_PERM_FS_READ);
  const fsWrite = parseRaw(process.env.SOX_PERM_FS_WRITE);

  return {
    enforced: true,
    allowsFsRead: (absPath: string) => isPathAllowed(fsRead, absPath),
    allowsFsWrite: (absPath: string) => isPathAllowed(fsWrite, absPath),
  };
}

// ─── Policy accessor ──────────────────────────────────────────────────────────
//
// The policy is read from process.env on each guard invocation rather than cached
// once at module load time. This serves two purposes:
//
//   1. In production (spawned server): process.env is stable — the supervisor
//      injects [def:policy-env] before exec and never mutates it afterward
//      ([process-boundary]). The result is functionally identical to a cached policy.
//
//   2. In tests: process.env is set per-test in beforeEach/afterEach, so reading
//      it fresh each call ensures the guard sees the correct enforcement state
//      for each test case without module reload.
//
// [def:enforcement-opt-in]: if the enforce flag is absent (standalone/dev mode),
// compilePolicyFromEnv returns enforced=false, every allows*() returns true —
// legacy behaviour is preserved exactly ([inv:no-regress]).

function getPolicy(): Policy {
  return compilePolicyFromEnv();
}

// ─── Active DB paths (tracked for fallback enrichment pass) ────────────────────

const openedPaths = new Set<string>();

/**
 * (98fe54a3) Backup-dir stores touched during the CURRENT tool call. They are
 * never enlisted into `openedPaths` (the set every background loop —
 * enrich, drain, compaction — iterates), and they are closed and evicted when
 * the call that touched them finishes. Before this, one
 * `memory_ping db_path=<backup>` enlisted the backfill-503cdc2b backup forever:
 * prod reopened, idle-flushed and BUG-026-reconciled it every tick, and the
 * heal pass would have WRITTEN embeddings into a point-in-time snapshot.
 */
const transientBackupPaths = new Set<string>();

/** (98fe54a3) Register a store for background maintenance — refusing any
 *  store inside the backup directory. Returns whether it was enlisted. */
export function enlistForBackgroundMaintenance(dbPath: string): boolean {
  if (isBackupStorePath(dbPath)) {
    if (!transientBackupPaths.has(dbPath)) {
      log.info('store.background_enlist_refused', { db_path: dbPath, reason: 'backup_store' });
    }
    transientBackupPaths.add(dbPath);
    return false;
  }
  openedPaths.add(dbPath);
  return true;
}

/** (98fe54a3) Test seam: is `dbPath` enlisted for background maintenance? */
export function _isEnlistedForBackgroundMaintenanceForTest(dbPath: string): boolean {
  return openedPaths.has(dbPath);
}

/** (98fe54a3) Close + evict every backup store the finished call touched. */
async function releaseTransientBackupStores(): Promise<void> {
  for (const dbPath of [...transientBackupPaths]) {
    transientBackupPaths.delete(dbPath);
    try {
      const closedAdapter = await closeCachedAdapter(dbPath);
      const closedQueue = await WriteQueue.closeForPath(dbPath);
      log.info('store.transient_backup_released', {
        db_path: dbPath,
        adapter_closed: closedAdapter,
        queue_closed: closedQueue,
      });
    } catch (err) {
      log.warn('store.transient_backup_release_failed', {
        db_path: dbPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

export const TOOLS: Array<Omit<ToolDefinition, 'handler'>> = [
  {
    name: 'memory_ping',
    description:
      'Use this to verify the server is reachable. `ok` means this MCP call itself succeeded; the ' +
      'HEALTH verdict is `status` (`ok` | `degraded` | `unhealthy`), which is never `ok` when the ' +
      'store write path is down (`store_ok: false` — e.g. the store failed to open, the Aug-11 ' +
      'stale-WAL-sidecar shape). Read `status`, `store_ok`, `store_error`, and `embed.state` ' +
      'together; `ok: true` alone is NOT a health guarantee (BL-373 family). Returns instance, ' +
      'store, and embed health info.',
    inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to report health for (e.g., "default", "user"). Defaults to the bundle-configured store.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Overrides store if both provided.' },
      },
    },
  },
  {
    name: 'memory_write',
    description:
      'Write a memory episode. Runs deterministic enrichment synchronously (provenance, tags, topic, extractive summary). Returns {episode_uid}. The embedding + near-dup detection run asynchronously moments after the write (enrichment.near_dup is null in the response; the episode is keyword/temporal-recallable immediately and vector-recallable once the async embed lands — set SOX_SYNC_EMBED=1 server-side to restore fully synchronous behaviour). Batch enrichments (clustering, auto-links, importance link-score) run in-process on a periodic interval within this server (no separate daemon process). (BL-62) project_path is REQUIRED — no cwd/env inference. A long-lived server process\'s cwd reflects wherever it happened to be spawned (e.g. a throwaway git worktree with zero prior episodes), not the calling agent\'s real project; a wrong guess here permanently mis-attributes the episode. Pass the calling agent\'s actual workspace root explicitly every time.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'The content to memorize. Required.' },
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        summary: { type: 'string', description: '(E2) Human-readable summary. Persisted to node.summary; no extractive fallback runs if supplied.' },
        name: { type: 'string', description: '(E2) Title/name for this episode (node.name).' },
        topic: { type: 'string', description: '(E5) Explicit topic override. Stored to node.topic; takes priority over [<topic>] prefix and cluster label.' },
        tags: { type: 'array', items: { type: 'string' }, description: '(E4) Concept/entity tags. Persisted as node.tags JSON array AND as entity nodes + MENTIONS edges.' },
        metadata: { type: 'object', additionalProperties: true, description: '(E3) Arbitrary caller metadata persisted as node.meta JSON. Queryable via json_extract.' },
        project_path: { type: 'string', description: '(E1, REQUIRED) Caller project root path. No cwd/env inference — the write is rejected with E_MISSING_PROJECT_PATH if omitted.' },
        derived_from_uid: { type: 'string', description: '(E9) UID of a parent episode; emits a DERIVED_FROM edge from this episode to parent.' },
        session_id: { type: 'string' },
        t_occurred: { type: 'string', description: 'ISO timestamp when this occurred.' },
        agent_id: { type: 'string' },
        source: {
          type: 'string',
          enum: ['message', 'tool_output', 'observation', 'document', 'reflection', 'import'],
        },
        importance: { type: 'number', minimum: 1, maximum: 10, description: 'User-asserted importance (1–10). If supplied, batch enricher will not overwrite it.' },
        chunk_size: {
          type: 'number',
          description: 'Approximate tokens per chunk (default: 500). Content exceeding this threshold is split at sentence boundaries; each chunk is stored as a separate episode with a DERIVED_FROM edge to the parent.',
          default: 500,
        },
        client_request_id: {
          type: 'string',
          maxLength: 128,
          description: '(WP-4) Client-supplied request idempotency key. Replay of a known id returns the original result with "replayed": true. No new episode is created.',
        },
      },
      required: ['content', 'project_path'],
    },
  },
  {
    name: 'memory_write_batch',
    description:
      'Write multiple memory episodes as a single batch. Each item follows the same shape as memory_write. Per-item E_DEDUP is returned as ok:false (not a batch failure). The entire batch routes through one queue entry. (BL-62) project_path is REQUIRED on every item — no cwd/env inference; the whole batch is rejected with E_MISSING_PROJECT_PATH if any item omits it.',
    inputSchema: {
      type: 'object',
      properties: {
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', description: 'The content to memorize. Required.' },
              summary: { type: 'string', description: '(E2) Human-readable summary.' },
              name: { type: 'string', description: '(E2) Title/name for this episode.' },
              topic: { type: 'string', description: '(E5) Explicit topic override.' },
              tags: { type: 'array', items: { type: 'string' }, description: '(E4) Concept/entity tags.' },
              metadata: { type: 'object', additionalProperties: true, description: '(E3) Arbitrary caller metadata.' },
              project_path: { type: 'string', description: '(E1, REQUIRED) Caller project root path. No cwd/env inference.' },
              derived_from_uid: { type: 'string', description: '(E9) UID of a parent episode.' },
              session_id: { type: 'string' },
              t_occurred: { type: 'string', description: 'ISO timestamp when this occurred.' },
              agent_id: { type: 'string' },
              source: { type: 'string', enum: ['message', 'tool_output', 'observation', 'document', 'reflection', 'import'] },
              importance: { type: 'number', minimum: 1, maximum: 10, description: 'User-asserted importance (1–10).' },
              client_request_id: { type: 'string', maxLength: 128, description: '(WP-4) Client-supplied request idempotency key. Replay returns the original result.' },
            },
            required: ['content', 'project_path'],
          },
          description: 'Array of memory_write payloads.',
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'memory_recall',
    description:
      'Recall memories using hybrid vec+BM25+temporal search, filtered by provenance, topic, or tags. query may be omitted for importance-ranked listing. <50ms, zero LLM.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Semantic query text. If absent or empty, returns importance-ranked results (no vec/FTS, sorted by importance DESC).' },
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        scope: { type: 'string', description: 'Store scope name: project/user/org/local.' },
        agent_id: { type: 'string' },
        as_of: { type: 'string', description: 'ISO timestamp for point-in-time recall.' },
        token_budget: { type: 'number', default: 4000 },
        depth: { type: 'number', default: 1 },
        limit: { type: 'number', default: 10 },
        filters: {
          type: 'object',
          description: 'Optional filter object.',
          properties: {
            project_path: {
              oneOf: [
                { type: 'string', description: 'Exact match on node.project_path.' },
                { type: 'object', properties: { prefix: { type: 'string' } }, required: ['prefix'], description: 'Prefix match.' },
              ],
            },
            topic: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Exact topic string or array of topics (OR semantics).' },
            tags: { type: 'array', items: { type: 'string' }, description: 'Any-match: episodes that have at least one of these tags.' },
            tags_match_all: { type: 'boolean', default: false },
            importance_min: { type: 'number', description: 'Only return episodes with importance >= this value.' },
            t_created_after: { type: 'string', description: 'ISO timestamp; only episodes created after this.' },
            t_created_before: { type: 'string', description: 'ISO timestamp; only episodes created before this.' },
            kinds: {
              type: 'array',
              items: { type: 'string' },
              description: 'Node kinds to include in results (default: ["episode"]). Entity/community/session/generic nodes carry no readable content and are excluded by default; pass e.g. ["episode","entity"] to opt in.',
            },
          },
        },
      },
      required: [],
    },
  },
  {
    name: 'memory_search_entities',
    description: 'Search for entities by name/type. Returns matching entity nodes.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        entity_type: { type: 'string' },
        limit: { type: 'number', default: 10 },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_get_session_state',
    description: 'Get session working memory state.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'memory_save_session_state',
    description: 'Save session working memory state.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        state: { type: 'object' },
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
      },
      required: ['session_id', 'state'],
    },
  },
  {
    name: 'memory_get_community',
    description: 'Get a community node (embedding-derived cluster) and its members.',
    inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        entity_uid: { type: 'string', description: 'Resolve community for this episode/entity UID (via MEMBER_OF edge).' },
        community_uid: { type: 'string', description: 'Fetch a community directly by its UID.' },
        level: { type: 'number', default: 0 },
      },
      required: [],
    },
  },
  {
    name: 'memory_invalidate',
    description: 'Bi-temporally invalidate a live episode or claim node (sets t_invalid, never deletes). ' +
      'claim_uid accepts either kind: memory_write always returns an episode_uid (kind=\'episode\'), which is ' +
      'valid here directly — there is no separate "claim extraction" step that must run first. ' +
      'Invalidating an already-invalid uid is IDEMPOTENT SUCCESS: {ok:true, already_invalid:true, t_invalid} ' +
      '— this commonly happens when the async near-dup pipeline auto-invalidates a near-duplicate episode ' +
      'moments after write, before you get to it. A uid from a different kind of node (e.g. a community_uid or ' +
      'entity uid from another tool) returns {code:\'E_WRONG_KIND\', kind}.',
    inputSchema: {
      type: 'object',
      properties: {
        claim_uid: { type: 'string' },
        reason: { type: 'string' },
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        t_transition: { type: 'string' },
        replacement_uid: { type: 'string' },
      },
      required: ['claim_uid', 'reason'],
    },
  },
  {
    name: 'memory_update',
    description:
      'In-place editor for an existing live node. Distinct from supersession (which mints a new node). The uid is the required selector and is immutable — it can never change. Updates content, summary, name, topic, project_path, tags, importance, metadata (deep-merge by default), t_occurred, and t_valid. t_created is never modified (audit anchor). When content or summary changes, the embedding is refreshed automatically. FTS is auto-synced by the node UPDATE trigger. Returns {uid, updated_fields, reembedded}. (BL-221) project_path is editable here specifically so an episode mis-attributed by memory_write\'s old cwd-inference fallback (removed 2026-07-18 — memory_write now requires project_path explicitly and rejects an omitted one outright, so this can only affect episodes written before that fix) can be corrected without a rewrite: re-writing identical content with a different project_path is rejected as a duplicate (content_hash dedup ignores project_path by design), so this is the only in-place remediation path.',
    inputSchema: {
      type: 'object',
      properties: {
        uid: { type: 'string', description: 'UID of the live node to update. Required. Error E_NOT_FOUND if absent or invalidated.' },
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        content: { type: 'string', description: 'Replace node.content. Triggers re-embed and FTS update.' },
        summary: { type: 'string', description: 'Replace node.summary. Triggers re-embed and FTS update.' },
        name: { type: 'string', description: 'Replace node.name.' },
        topic: { type: 'string', description: 'Replace node.topic.' },
        project_path: { type: 'string', description: '(BL-221) Replace node.project_path — corrects mis-attributed provenance from before 2026-07-18 (e.g. a prior write whose enrichment.project_path_source was "inferred", back when memory_write still had a cwd-inference fallback) in place, without content_hash dedup rejecting the correction.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Replace node.tags (replaces existing tags wholesale — not additive).' },
        importance: { type: 'number', minimum: 1, maximum: 10, description: 'Replace node.importance.' },
        metadata: { type: 'object', additionalProperties: true, description: 'Metadata to merge into (or replace) existing node.meta. See metadata_merge.' },
        metadata_merge: {
          type: 'string',
          enum: ['deep', 'replace'],
          default: 'deep',
          description: "'deep' (default): recursive merge for nested objects; arrays are replaced not concatenated. 'replace': overwrites node.meta wholesale.",
        },
        t_occurred: { type: 'string', description: 'ISO timestamp — replace node.t_occurred.' },
        t_valid: { type: 'string', description: 'ISO timestamp — replace node.t_valid.' },
      },
      required: ['uid'],
    },
  },
  {
    name: 'memory_link',
    description:
      'Create a directed edge between two existing nodes. Use for chunk→parent (DERIVED_FROM), claim replacement (SUPERSEDES), or explicit relationships (RELATES_TO, SUPPORTS, MENTIONS, SAME_AS).',
    inputSchema: {
      type: 'object',
      properties: {
        src_uid: { type: 'string', description: 'UID of the source node' },
        dst_uid: { type: 'string', description: 'UID of the destination node' },
        rel: {
          type: 'string',
          enum: ['MENTIONS', 'SUPPORTS', 'RELATES_TO', 'DERIVED_FROM', 'SUPERSEDES', 'SAME_AS', 'ASSIGNED_TO'],
          description: 'Relationship type',
        },
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        weight: { type: 'number', description: 'Optional edge weight (0–1)' },
        meta: { type: 'object', description: 'Optional JSON metadata' },
      },
      required: ['src_uid', 'dst_uid', 'rel'],
    },
  },
  // ── P4 NEW TOOLS ──────────────────────────────────────────────────────────────
  {
    name: 'memory_topics',
    description:
      'List topics in the memory store with episode counts and cluster backing status. Use before memory_recall to discover valid topic filters.',
      inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        project_path: { type: 'string', description: 'Filter to topics that have at least one episode from this project_path.' },
        search: { type: 'string', description: 'Partial topic name substring filter.' },
        sort_by: { type: 'string', enum: ['episode_count', 'avg_importance', 'last_written'], default: 'episode_count' },
        limit: { type: 'number', default: 20, maximum: 200 },
        offset: { type: 'number', default: 0 },
      },
      required: [],
    },
  },
  {
    name: 'memory_list_projects',
    description: 'List distinct project_path values present in the store, with episode counts.',
    inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        limit: { type: 'number', default: 20, maximum: 200 },
        offset: { type: 'number', default: 0 },
      },
      required: [],
    },
  },
  {
    name: 'memory_list_entities',
    description:
      'List entity nodes ranked by mention count. Use for entity vocabulary discovery. For lookup by name/type, use memory_search_entities.',
      inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        project_path: { type: 'string', description: 'Only count episodes from this project_path.' },
        topic: { type: 'string', description: 'Only count episodes in this topic.' },
        search: { type: 'string', description: 'Substring filter on entity name.' },
        limit: { type: 'number', default: 20, maximum: 200 },
        offset: { type: 'number', default: 0 },
      },
      required: [],
    },
  },
  {
    name: 'memory_entity_episodes',
    description:
      'Return episodes that mention a given entity (via MENTIONS edge), ranked by importance ' +
      'DESC then insertion order. Only LIVE episodes are returned and counted: `total` is the ' +
      'number of live episodes mentioning the entity (so it matches `episodes.length` on an ' +
      'unpaginated call), and `invalidated_count` reports how many additional MENTIONS edges ' +
      'point at episodes that have since been invalidated. A non-zero `invalidated_count` is ' +
      'normal — it is the near-dup/supersession trail for this entity, not a gap in the page.',
      inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        entity_uid: { type: 'string', description: 'UID of the entity node.' },
        entity_name: { type: 'string', description: 'Name of the entity (resolved to UID if entity_uid not supplied).' },
        limit: { type: 'number', default: 20, maximum: 200 },
        offset: { type: 'number', default: 0 },
      },
      required: [],
    },
  },
  {
    name: 'memory_related',
    description:
      'Return neighbor episodes of a given episode at depth=1 via graph edges (RELATES_TO, DERIVED_FROM, SUPPORTS, SAME_AS). Only LIVE neighbours are returned, and validity is applied BEFORE `limit`, so a short page means the neighbourhood is exhausted, not that invalidated rows ate slots. Outbound entries precede inbound ones; within a direction, order is edge-creation order — no importance ranking is applied. A reciprocal A->B/B->A pair yields two entries, one per direction. Response also carries `invalidated_count`: live edges (both directions, after the `rel` filter) whose neighbour node has been invalidated. It is NOT bounded by `limit` and is NOT a paging denominator (there is no `total` and no `offset`) — it is a neighbourhood-level diagnostic, and a non-zero value is normal, not a gap in `edges`.',
      inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        uid: { type: 'string', description: 'UID of the source episode.' },
        rel: { type: 'array', items: { type: 'string' }, description: 'Filter by relation type(s). Default: all live relation types.' },
        limit: { type: 'number', default: 20, maximum: 100 },
      },
      required: ['uid'],
    },
  },
  {
    name: 'memory_supersession_chain',
    description:
      'Return the supersession chain for an episode: what it supersedes and what supersedes it.',
      inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        uid: { type: 'string', description: 'Any episode UID in the chain.' },
      },
      required: ['uid'],
    },
  },
  {
    name: 'memory_near_duplicates',
    description:
      'List near-duplicate episode pairs connected by SAME_AS edges. Use for manual deduplication review.',
      inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        project_path: { type: 'string' },
        topic: { type: 'string' },
        threshold: { type: 'number', description: 'Minimum cosine similarity stored in the SAME_AS edge meta.' },
        limit: { type: 'number', default: 20, maximum: 200 },
        offset: { type: 'number', default: 0 },
      },
      required: [],
    },
  },
  {
    name: 'memory_curate',
    description:
      'Curation operations: retag, set topic, override importance, merge near-duplicates, drop episodes, trigger a (optionally filtered) re-cluster pass, restore near-dup-invalidated episodes, or backfill a recorded reason onto legacy invalidated episodes.',
      inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        op: {
          type: 'string',
          enum: ['retag', 'set_topic', 'set_importance', 'merge_duplicates', 'recluster', 'recluster_status', 'drop_lens', 'drop-episodes', 'list_lenses', 'reheal_stale', 'drain', 'reset_pipeline', 'resume', 'unpoison', 'ack_alarm', 'restore_neardup', 'backfill_invalidation_reason'],
          description: 'The curation operation to perform. drop_lens removes a persisted subset lens by provenance_hash. drop-episodes hard-deletes episode node rows and cascading data. list_lenses returns all live subset lenses. reheal_stale re-embeds live episodes whose vector was stamped by a model that is no longer the active one (BL-88/BL-215) — a bounded, operator-invoked pass; it is never run automatically, and it always works when invoked (SOX_HEAL_STALE_VECTORS was an anti-feature and is gone, ADR-0013). drain fully drains the embed backlog (no tick time budget; dry_run previews the remaining count). reset_pipeline clears the enrich/embed health ledger, the alarm, and the poison table. resume re-arms escalation after an ack_alarm. unpoison re-admits a poisoned row (by uid) or all rows to the heal scan. ack_alarm acknowledges the current alarm, pausing re-escalation. restore_neardup clears t_invalid on episodes an automatic near-duplicate pass invalidated, component-wise over live INFERRED SAME_AS edges, driven by a lexical triage report (report_path). UNLIKE EVERY OTHER OP ITS dry_run DEFAULTS TO TRUE — a caller must pass dry_run:false to mutate. Restore scope is a POLICY CHOICE (floor plus the whole ambiguous band; TRUE-DUPLICATE components stay collapsed), not a measured recoverable count, and invalidated episodes carrying no SAME_AS edge are out of scope and reported as a count. Never uses embedding cosine or any age/recency signal; never deletes a SAME_AS edge. reverse:true undoes a run (re-invalidate + community GC in one transaction). report_path is confined to ~/.memory/** unless SOX_RESTORE_REPORT_ROOTS grants more. backfill_invalidation_reason (503cdc2b) records an explicit unknown-legacy reason in node.meta (invalidatedReason / invalidatedVia="backfill_503cdc2b" / invalidatedAt = the row\'s existing t_invalid / invalidatedReasonBackfilledAt) on invalidated episodes that predate 9171d5cb — scope: no SAME_AS or SUPERSEDES edge in either direction and no meta key starting "invalidated". It never writes t_invalid. ITS dry_run ALSO DEFAULTS TO TRUE (dry run returns the count + sample uids); an apply runs the integrity gate and takes a verified backup first, aborting on either failure; reverse:true strips exactly those keys where invalidatedVia == "backfill_503cdc2b".',
        },
        uid: { type: 'string', description: 'Target episode UID (required for retag, set_topic, set_importance).' },
        uids: { type: 'array', items: { type: 'string' }, description: '(drop-episodes) Array of episode UIDs to hard-delete. Only live nodes (t_invalid IS NULL) are removed; non-existent or already-invalidated UIDs are silently skipped.' },
        tags: { type: 'array', items: { type: 'string' }, description: '(retag) Tags to add. Additive; duplicates are ignored.' },
        topic: { type: 'string', description: '(set_topic) New topic string.' },
        importance: { type: 'number', minimum: 1, maximum: 10, description: '(set_importance) User-asserted importance.' },
        uid_keep: { type: 'string', description: '(merge_duplicates) UID of the episode to keep.' },
        uid_drop: { type: 'string', description: '(merge_duplicates) UID of the episode to invalidate.' },
        filters: { type: 'object', description: '(recluster) Restrict clustering to the matching subset of episodes. Same filter vocabulary as memory_recall: project_path, topic, tags, tags_match_all, importance_min, t_created_after/before. NEITHER form runs inside the tool call (90ba140a): both return an observable job handle {op:"recluster", scope, enqueued:true, seq, job_id, status:"pending", state:"queued", joined} within milliseconds, and the pass runs in an isolated child process on a later enrichment tick (seconds, via the request watcher), so memory_stats read immediately after WILL still show the old partition. With filters the job computes the subset communities; dry_run=true computes without writing, dry_run=false persists them as a provenance-scoped community slice that leaves the global partition untouched; the result is read from recluster_status (`result`). Absent: a global full re-cluster. SINGLE-FLIGHT PER STORE: when any recluster job is already open on the store (from this or ANY other process) no second pass starts and the response is that job\'s handle with joined:true. Poll with {op:"recluster_status", job_id} (or latest:true) until state is terminal. This deferral is deliberate (BL-186): a synchronous pass holds the serial WriteQueue slot for its entire duration and out-waits the MCP client timeout (-32001). With dry_run:true and NO filters nothing is enqueued and {enqueued:false, dry_run:true} returns.' },
        threshold: { type: 'number', description: '(recluster, filtered) Optional cosine similarity threshold override for the subset pass.' },
        job_id: { type: 'string', description: '(recluster_status) The job handle returned by `recluster`. Poll until `state` is terminal: `completed` (carries `partition`, or for a filtered job `result`), `degraded` (the pass ran but produced no partition — nodeCap refusal, budget abort, or skipped cluster step; carries `skip_reason` and `reason`), or `failed` (carries `error`, `reason` child_failed|owner_lost). `queued` = not claimed yet; `running` = one process holds it. Stored `status` is also returned (pending|running|completed|failed|skipped). Timestamps: created_at, started_at, finished_at. "enqueued" is never the final answer, and a degraded pass is never reported completed.' },
        latest: { type: 'boolean', description: '(recluster_status) With no job_id, return the store\'s most recent recluster job. memory_ping also carries it as cluster.recluster_job.' },
        provenance_hash: { type: 'string', description: '(drop_lens) The 16-hex provenance hash of the subset lens to drop (obtain from a prior recluster response).' },
        limit: { type: 'number', description: '(reheal_stale) Max rows to re-embed this call. Default 50, capped at 2000 — small enough that a single MCP call does not risk the client-side tool-call timeout. Run again while the response\'s remaining > 0.' },
        report_path: { type: 'string', description: '(restore_neardup) Absolute path to the lexical triage report JSON. Required to APPLY — its sha256 is recorded in meta.restoredFrom on every restored row; optional for dry_run.' },
        component_ids: { type: 'array', items: { type: 'number' }, description: '(restore_neardup) Restrict the run to these triage component ids. Absent: every component in the report.' },
        batch_size: { type: 'number', description: '(restore_neardup) Components per apply batch (default 50). Each batch is verified against its own uid set before the next one starts.' },
        bl_id: { type: 'string', description: '(restore_neardup) Remediation BL id, recorded in meta.restoredFrom.' },
        allow_rerestore: { type: 'boolean', description: '(restore_neardup) Override the halt on a node that carries meta.restoredFrom and is invalidated again. Required to re-apply after a deliberate reversal.' },
        reverse: { type: 'boolean', description: '(restore_neardup, backfill_invalidation_reason) For backfill_invalidation_reason: strip exactly the backfilled keys where invalidatedVia == "backfill_503cdc2b" (dry_run defaults to TRUE; gated by integrity + backup like an apply). For restore_neardup: undo a previous restore: re-invalidate every row carrying meta.restoredFrom to its recorded prior_t_invalid AND run gcOrphanedCommunityState in the same transaction. Needs report_sha256 / report_path, or all_runs:true. dry_run defaults to TRUE here too.' },
        report_sha256: { type: 'string', description: '(restore_neardup, reverse) The triage report sha256 identifying WHICH run to undo.' },
        all_runs: { type: 'boolean', description: '(restore_neardup, reverse) Undo every restore_neardup run this store has ever seen, not one report\'s.' },
        restore_superseded: { type: 'boolean', description: '(restore_neardup) Also restore nodes that carry a live SUPERSEDES edge. Those are recorded human intent and are withheld by default; the override is recorded per row as meta.restoredFrom.intent_superseded_override.' },
        allow_integrity_failure: { type: 'boolean', description: '(restore_neardup) Proceed despite PRAGMA integrity_check not returning ok. The decision and the exact detail string are recorded in meta.restoredFrom.integrity_at_restore.' },
        dry_run: { type: 'boolean', description: 'If true, return proposed changes without committing them. NO SCHEMA DEFAULT ON PURPOSE: a client that materialises JSON-Schema defaults would send dry_run:false and MUTATE, and restore_neardup is destructive by omission — its default is TRUE and is decided in curate.ts, not here. Every other op treats an absent value as false, exactly as before.' },
      },
      required: ['op'],
    },
  },
  {
    name: 'memory_claim_upsert',
    description:
      'SR-7: claim a node for a caller — or update it if already held by that caller — ATOMICALLY. Two callers racing for one node yield exactly one claim; a distinct caller is refused with a typed E_CLAIM_HELD conflict; the same caller re-claiming is idempotent. The claim is a first-class record at node.meta.claim, readable via memory_claim_get / memory_claim_list and durable across a store reopen. Correctness is the store primitive (a conditional UPDATE in an IMMEDIATE transaction), never an advisory lock (ADR-0012).',
    inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        uid: { type: 'string', description: 'Target node UID (required). E_NOT_FOUND if no live node has it.' },
        caller: { type: 'string', description: 'The caller claiming the node (required). A distinct caller already holding it is refused with E_CLAIM_HELD.' },
        patch: { type: 'object', description: 'Optional. {metadata: {...}} deep-merged into the node meta alongside the claim (arrays replaced, same contract as memory_update.metadata). The `claim` key is owned by this op and is ignored if supplied in a patch.' },
      },
      required: ['uid', 'caller'],
    },
  },
  {
    name: 'memory_claim_get',
    description:
      'SR-7: read the live claim (holder) on a node. `claim: null` means the node is live but unheld; E_NOT_FOUND means no live node has that uid. Durable — reads the same record memory_claim_upsert wrote, across processes and store reopens.',
    inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        uid: { type: 'string', description: 'Node UID to read the claim for (required).' },
      },
      required: ['uid'],
    },
  },
  {
    name: 'memory_claim_list',
    description:
      'SR-7: list live claims, optionally narrowed to one caller. The queryable half of the claim surface — a claim is a record a caller can enumerate, not a write with no read. Pure read.',
    inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        caller: { type: 'string', description: 'Optional. Narrow the list to claims held by this caller.' },
      },
      required: [],
    },
  },
  {
    name: 'memory_claim_assert',
    description:
      'D-C: assert an IMMUTABLE knowledge claim — a native `claim` node carrying the assertion text, a facet term id (see memory_facet_admit), and an expectation{expected_outcome, confidence} recorded at assertion time. Frozen at first write (K-I1): the only permitted mutation is appending an outcome (memory_outcome_append). Returns {ok, uid}.',
    inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        text: { type: 'string', description: 'The assertion text (required) — stored as the claim node content.' },
        facet: { type: 'string', description: 'The facet term id this claim is filed under (required), e.g. "technique:bisection".' },
        project_path: { type: 'string', description: 'The caller\'s project root (required).' },
        expectation: { type: 'object', description: 'The ADR-half (required): { expected_outcome: string, confidence: "low"|"medium"|"high" } recorded at assertion time so low-confidence claims are the first revisits.' },
        asserted_by: { type: 'string', description: 'The asserting caller (required) — also receives the SR-7 lease on the new claim.' },
      },
      required: ['text', 'facet', 'project_path', 'expectation', 'asserted_by'],
    },
  },
  {
    name: 'memory_outcome_append',
    description:
      'D-C: append an OUTCOME to a claim — a NEW episode node carrying meta.outcome, linked DERIVED_FROM the claim; never a mutation of the claim (K-I2). `independence` records the reproduction level (self vs independent) and is what splits self-reproduced from independently-reproduced from replicated. Verdict is derived on read (memory_back) from the outcome set + REFUTES edges, never stored.',
    inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        claim_uid: { type: 'string', description: 'The claim this outcome speaks to (required) — must be a live claim node.' },
        observed_result: { type: 'string', description: 'What was observed (required).' },
        observed_by: { type: 'string', description: 'Who observed it (required).' },
        method: { type: 'string', description: 'How it was observed (required).' },
        observed_at: { type: 'string', description: 'ISO timestamp; defaults to now.' },
        independence: { type: 'string', enum: ['self', 'independent'], description: 'Required. "self" = the claimant\'s own observation; "independent" = a distinct observer. Two independent agreeing outcomes ⇒ replicated.' },
        client_request_id: { type: 'string', description: 'Optional idempotency key — replay returns the original outcome.' },
      },
      required: ['claim_uid', 'observed_result', 'observed_by', 'method', 'independence'],
    },
  },
  {
    name: 'memory_back',
    description:
      'D-C: read a knowledge record as DECISION-BACKING — the immutable claim, its append-only outcomes, the live REFUTES edges, and the DERIVED tiered verdict (unverified|self-reproduced|independently-reproduced|replicated|stale|refuted|unknown) with a basis and the citation list. Pure read. Returns E_NOT_FOUND when no live claim node has the uid.',
    inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        uid: { type: 'string', description: 'The claim node uid (required).' },
      },
      required: ['uid'],
    },
  },
  {
    name: 'memory_facet_admit',
    description:
      'D-C: admit an OPEN facet term. A new term is minted unpromoted (no schema/code change to add a term). Admitting an existing id with a DIFFERENT definition is refused with E_TERM_REDEFINED — terms are never redefined in place (mint a NEW id for a new meaning). Idempotent for the same definition.',
    inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        facet: { type: 'string', description: 'The facet (orthogonal dimension), e.g. "technique" (required).' },
        term: { type: 'string', description: 'The term within the facet, e.g. "bisection" (required).' },
        definition: { type: 'string', description: 'The term definition (required) — its hash is frozen once minted.' },
        origin: { type: 'string', description: 'The source/owner tag (required for later promotion).' },
      },
      required: ['facet', 'term', 'definition'],
    },
  },
  {
    name: 'memory_facet_promote',
    description:
      'D-C: attempt to PROMOTE an unpromoted facet term via its governed demand gate (demand ≥ config.facetPromotion.minDistinctClaims distinct live claims AND a non-empty origin tag). Idempotent. A term below the gate is returned still `unpromoted` with its current demand — the caller can read demand vs threshold; demand accrues over time.',
    inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        term_id: { type: 'string', description: 'The facet term id, e.g. "technique:bisection" (required).' },
      },
      required: ['term_id'],
    },
  },
  {
    name: 'memory_facet_list',
    description:
      'D-C: list the readable facet catalog, optionally narrowed to one facet. A newly-admitted term appears here immediately — no code change. Pure read.',
    inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        facet: { type: 'string', description: 'Optional. Narrow the catalog to one facet.' },
      },
      required: [],
    },
  },
  {
    name: 'memory_stats',
    description:
      'Return enrichment coverage and cluster quality statistics. Use for health checks and CI gates. Returns a `tools` capability list (tool-name presence) — to identify the running code, call memory_ping (content-addressed sha256).',
    inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Optional. Named store to use (e.g., "default", "user"). Overrides db_path. See memory init --help to register stores.' },
        db_path: { type: 'string', description: 'Optional. Path to the SQLite memory store. Defaults to the bundle-configured store (host-injected SOX_CONFIG_DB_PATH, seeded by soxe install). With neither, the call fails with E_STORE_NOT_CONFIGURED — the server never infers a path. Must be within the ~/.memory/** fs allowlist; out-of-allowlist paths are denied by the permission guard with no side effects.' },
        project_path: { type: 'string', description: 'Scope stats to episodes from this project.' },
      },
      required: [],
    },
  },
];

/**
 * ADR-0003 Decision 5: the set of registered tool NAMES — the capability surface.
 * Clients test for the capability they need (e.g. `tools.includes('memory_update')`)
 * instead of inferring it from a `tool_version` semver. Reported by `memory_stats`.
 */
const TOOL_NAMES: string[] = TOOLS.map((t) => t.name);


/**
 * [mcp-path-guard] Policy guard: resolve db_path to absolute, then check the
 * compiled policy BEFORE calling getDb/openDb (the resource sink).
 *
 * Resolution: expandTilde + path.resolve ensures that relative paths such as
 * ../../etc/x that escape the allowlist are correctly denied ([ref:guard-before-sink]).
 *
 * When policy.enforced === false (enforce flag absent, standalone/dev),
 * this function returns null and the caller proceeds normally ([def:enforcement-opt-in],
 * [inv:no-regress]).
 *
 * Returns: a permission-denied tool result on denial, or null if the path is allowed.
 */
function checkDbPathPolicy(dbPath: string): (ToolResult & { isError: true }) | null {
  const p = getPolicy();
  if (!p.enforced) return null;

  // Resolve to absolute: expand ~/ then resolve relative components.
  // This ensures that relative paths like ../../etc/x that escape the allowlist
  // are correctly denied ([ref:guard-before-sink]).
  const resolvedPath = path.resolve(expandTilde(dbPath));

  // Check both read and write — the db_path grants full file access
  if (!p.allowsFsWrite(resolvedPath) || !p.allowsFsRead(resolvedPath)) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `permission denied: db_path ${resolvedPath} outside declared fs allowlist`,
        },
      ],
    };
  }

  return null;
}

// ── Helpers for enrichment field reads ───────────────────────────────────────
// S11 / BL-165: splitIntoChunks deleted — consolidated into ingest's
// splitIntoChunksSentence (re-exported from @adhd/sox-memory-core above).
// Parity verified by libs/memory-core/src/ingest-parity.spec.ts.

/** Parse a JSON tags column value — returns [] if null or invalid. */
function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as string[];
  } catch { /* malformed */ }
  return [];
}

/**
 * BL-241: rough token estimate (1 token ≈ 4 chars) — mirrors recall.ts's own
 * `estimateTokens` (not exported; duplicated here so the no-query listing branch
 * of memory_recall can honour `token_budget` with the SAME cumulative-estimate
 * semantics as the query path instead of a plain row-count LIMIT).
 */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// rowidsToUids, communityUidForRowid, supersedesUidForRowid, isSuperseded,
// buildFiltersClause are imported from @adhd/sox-memory-core above.

/**
 * BL 0c3522c2: typed error code returned by every store-backed tool when no store
 * path was supplied — no `store`/`db_path` argument and no host-injected
 * `SOX_CONFIG_DB_PATH`. The server never infers a store path.
 */
export const E_STORE_NOT_CONFIGURED = 'E_STORE_NOT_CONFIGURED' as const;

/**
 * BL-55 / BL 0c3522c2: resolve the effective `db_path` for a tool call. `db_path`
 * is OPTIONAL per call; callers should normally omit it. Precedence:
 *   1. explicit caller arg (per-call override),
 *   2. the bundle config property the host injects as `SOX_CONFIG_DB_PATH`
 *      (cascade-resolved from `config.memory-server.db_path`, which `soxe install`
 *      seeds per scope; see buildExtConfigEnv),
 *   3. otherwise `null` — the store is NOT configured.
 * There is deliberately no third-tier default. The removed fallback guessed
 * `~/.memory/memory.db` (or `memory-dev.db` under a `SOX_SCOPE=project` that no
 * host ever set), so a bare process — a plain test run, a mis-spawned backend, a
 * stray SIGTERM — silently opened the user's real store. Callers turn `null` into
 * `E_STORE_NOT_CONFIGURED` (tools) or skip the side effect (shutdown backup).
 * Empty / whitespace-only values count as absent. A non-null result is still
 * validated against the `~/.memory/**` fs allowlist by the permission guard before
 * any db is opened.
 */
export function resolveDbPath(argDbPath: unknown): string | null {
  const fromArg = typeof argDbPath === 'string' ? argDbPath.trim() : '';
  if (fromArg) return fromArg;
  const fromConfig = (process.env['SOX_CONFIG_DB_PATH'] ?? '').trim();
  if (fromConfig) return fromConfig;
  return null;
}

/**
 * BL 0c3522c2: the single refusal every store-backed tool returns when
 * `resolveDbPath` yields `null`. Mirrors the BL-412 ping guard's wording.
 */
export function storeNotConfiguredError(toolName: string): ToolResult & { isError: true } {
  return {
    isError: true,
    content: [{
      type: 'text',
      text: JSON.stringify({
        code: E_STORE_NOT_CONFIGURED,
        tool: toolName,
        message:
          'no memory store is configured: no "store"/"db_path" argument was supplied and ' +
          'SOX_CONFIG_DB_PATH is not set. memory-server never infers a store path. ' +
          'Pass "store" or "db_path" explicitly, run under a host that injects ' +
          'SOX_CONFIG_DB_PATH, or set it with `soxe config set memory-server db_path <path>`.',
      }),
    }],
  };
}

/**
 * durable-metrics S4 (backlog 51995ade, HIGH): the ONE store resolution the
 * `store_metrics` snapshot section's writer and reader must agree on. It wraps
 * the exact primitives the tool path already uses — `resolveStoreOrDbPath`
 * (`store` name → registry, `db_path` → `path.resolve(expandDbPath(...))`) and
 * the host-config fallback (`SOX_CONFIG_DB_PATH` → `expandTilde`) — so a store
 * is resolved ONCE and every consumer keys on the identical string.
 *
 * Before this existed, `memory_ping` recorded its async-probe sample under the
 * arg/config-resolved path while the snapshot section re-derived a store path
 * straight from `SOX_CONFIG_DB_PATH` (raw, un-expanded, ignored any arg) — two
 * different resolutions, so an explicit `db_path` with the env unset, or a
 * `~`-bearing config, silently read `null` for `embed_backlog`/`growth`.
 *
 * Returns the resolved path, or `null` when neither an explicit store/db_path
 * nor a host config names one (and for an unknown `store` name).
 */
export function resolveStoreDbPath(storeArg: unknown, dbPathArg: unknown): string | null {
  const storeResult = resolveStoreOrDbPath(storeArg, dbPathArg);
  if (storeResult !== null) {
    // An unknown `store` name resolves to a typed error — not a path.
    if ('code' in storeResult) return null;
    return storeResult.path;
  }
  // Neither store nor db_path: only the host-injected SOX_CONFIG_DB_PATH may
  // supply the path (BL 0c3522c2 — no inferred default). Mirror the tool path's
  // expansion exactly (`expandTilde`, no extra `path.resolve`).
  const rawDbPath = resolveDbPath(undefined);
  if (rawDbPath === null) return null;
  return expandTilde(rawDbPath);
}

/**
 * BUG-MEMORYSERVER-WEDGES-SILENTLY-NO-SELF-RECOVERY-001: the single choke
 * point every request path funnels through (direct-stdio's `registeredTools`
 * below, AND backend mode's `handleBackendRequest` in backend.ts) — the
 * correct place to report liveness (every call, success or failure, proves
 * the server is alive) and to turn a deadline timeout into a normal typed
 * error response instead of an uncaught rejection. The real dispatch logic
 * is unchanged below in `handleToolCallImpl`; this wrapper adds exactly
 * those two things around it.
 */
export async function handleToolCall(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const endLiveness = serverLivenessWatchdog.beginRequest(name);
  const startedAt = Date.now();
  // (mainthread-op-attribution) Name the in-flight tool for the off-thread
  // mainthread-monitor watcher, so a live mainthread.stalled event can report
  // current_op instead of guessing "e.g. a Turso driver step".
  mainThreadMonitor.setOp(name);
  try {
    const result = await handleToolCallImpl(name, args);
    const durationMs = Date.now() - startedAt;
    log.info('tool.call', { tool: name, duration_ms: durationMs, outcome: 'ok' });
    return result;
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    if (err instanceof StoreOperationTimeoutError) {
      log.warn('tool.call_failed', {
        tool: name,
        duration_ms: durationMs,
        error: err.message,
        code: err.code,
      });
      return {
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            code: err.code,
            message: err.message,
            op_class: err.opClass,
            op_name: err.opName,
            timeout_ms: err.timeoutMs,
            // (862129b5 TUR-F) machine-readable retry guidance: a write-class
            // timeout may still commit (outcome 'unknown', retryable false).
            outcome: err.outcome,
            retryable: err.retryable,
          }),
        }],
      };
    }
    log.warn('tool.call_failed', {
      tool: name,
      duration_ms: durationMs,
      error: err instanceof Error ? err.message : String(err),
      code: (err as any)?.code,
    });
    throw err;
  } finally {
    // (3428f943 AC5) endLiveness runs exactly once even if cleanup throws; a
    // cleanup that hangs stays pending on purpose (a server stuck here is wedged).
    await endLivenessAfter(endLiveness, async () => {
      mainThreadMonitor.clearOp();
      // (98fe54a3) A backup store touched by this call is closed, never kept.
      if (transientBackupPaths.size > 0) await releaseTransientBackupStores();
    });
  }
}

async function handleToolCallImpl(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  // memory_ping: no mandatory db_path — handled before the db_path guard.
  // ADR-0003 Decision 5: report the running server's CONTENT ADDRESS — the
  // drift-proof answer to "what code is this?" — instead of a hand-typed version.
  // SA-7 / CONTRACTS §H: enhanced with instance, store, and embed blocks.
  if (name === 'memory_ping') {
    const addr = getContentAddress();
    const embedHealth = getEmbedHealth();

    // (862129b5 TUR-F) Read the driver host's status SYNCHRONOUSLY, before any
    // store query. `getTursoDriverStatus()` never touches the worker (pure
    // snapshot), so this is safe on the liveness path and cannot itself block.
    // A `stalled` driver means at least one op has not completed within the
    // stall window — the store probe below is then SKIPPED ENTIRELY (zero store
    // queries): enqueueing more work behind an already-stalled driver is exactly
    // how a fast liveness check turns into a wedge.
    const driverStatus = driverStatusProvider();
    const driverBlock = {
      state: driverStatus.state,
      in_flight: driverStatus.inFlight,
      oldest_op_label: driverStatus.oldestOpLabel,
      oldest_op_age_ms: driverStatus.oldestOpAgeMs,
      open_connections: driverStatus.openConnections,
      worker_thread_id: driverStatus.workerThreadId,
      exits: driverStatus.exits,
    };
    const driverStalled = driverStatus.state === 'stalled';

    // ── Instance block (SA-7) ────────────────────────────────────────────────
    const instanceBlock = {
      pid: process.pid,
      started_at: INSTANCE_STARTED_AT,
      transport: process.env.SOX_PROXY_BACKEND === '1' ? 'backend' : 'stdio',
      instance_id: INSTANCE_ID,
    };

    // ── Embed block (SA-7) ───────────────────────────────────────────────────
    const embedBlock = {
      model: embedHealth.model,
      backend: embedHealth.backend,
      state: embedHealth.state,
      last_error: embedHealth.last_error,
      execution_provider: embedHealth.execution_provider ?? 'cpu',
    };

    // ── Store block (SA-7) ───────────────────────────────────────────────────
    // Attempt to resolve and probe the target store. Errors are non-fatal —
    // the store block is simply omitted from the response.
    //
    // BL-412: a liveness question must never open a connection to a GUESSED
    // store, and must never register a guessed path into `openedPaths` (the
    // set the periodic background enrich loop iterates — registering it there
    // enlists the store into this process's enrichment scheduler, not just
    // reads it). "Guessed" means the caller supplied neither `store` nor
    // `db_path` AND the host never injected SOX_CONFIG_DB_PATH — that
    // combination only arises when the process was spawned bare (a test
    // harness, a stray `node index.js`), never from a properly configured
    // install (the host always injects SOX_CONFIG_DB_PATH). BL 0c3522c2
    // removed `resolveDbPath`'s third-tier default entirely — it now returns
    // `null` in this case rather than silently guessing `~/.memory/memory.db`
    // — but a liveness check must still refuse to resolve *anything* here
    // purely to answer "are you reachable?"; report `configured: false`
    // instead of opening (or attempting to open) any store.
    let storeBlock: Record<string, unknown> | null = null;
    // BL-373 family (ping honesty): capture WHY the store is not open, and
    // whether it ever opened. `store: null` was the incident's false-positive
    // input — the ping must then read `unhealthy`, never `ok`.
    let storeOpenError: string | null = null;
    let storeOpened = false;
    // 0c9c76b4 AC8: raised by a degraded requested full recluster pass.
    let fullPassDegraded: FullPassDegradedAlarm | null = null;
    // 90ba140a AC-B2: the store's latest recluster job (any process's), so job
    // state is observable without holding the handle. null = none recorded.
    let reclusterJobBlock: Record<string, unknown> | null = null;
    // BUG-MEMORYSERVER-EMBED-HEAL-NOOPERATOR-001: the honest pipeline verdict
    // state, hoisted out of the try so the top-level `status` can fold it in.
    // null when the store never opened (the verdict is then 'unhealthy' anyway).
    let pipelineVerdictState: 'idle' | 'ok' | 'regressing' | 'stalled' | null = null;
    // BL-fc5ab895: filled from the store's deep-verify record when it opens.
    let deepVerifyInput: { owed: boolean; status: string | null; detail: string | null; ownerAlive: boolean | null } | null = null;
    try {
      let resolvedPath = '';
      let storeName = '';

      if (driverStalled) {
        // (862129b5 TUR-F) Zero store queries — and zero store-REGISTRY touches —
        // while the driver is stalled. Checked BEFORE `resolveStoreOrDbPath` so
        // even its `statSync` fingerprint probe never runs against the target
        // path. `storeOpenError` names the reason so the verdict below reads
        // `degraded`, never a false `ok`.
        storeOpenError =
          'turso driver is stalled (an in-flight driver op has not completed) — ' +
          'store probe skipped, zero store queries issued (see driver)';
      } else {
        const storeArg = args['store'];
        const dbPathArg = args['db_path'];
        const storeResult = resolveStoreOrDbPath(storeArg, dbPathArg);
        const hasHostConfig = (process.env['SOX_CONFIG_DB_PATH'] ?? '').trim() !== '';
        // durable-metrics S4 (51995ade): resolve the store ONCE via the shared
        // resolver, so the path this ping records its sample under is exactly the
        // path the `store_metrics` snapshot section later reads
        // (getSampledStorePath) — an explicit db_path (env unset) or a
        // `~`-bearing config can no longer split writer and reader onto two keys.
        const resolved = resolveStoreDbPath(storeArg, dbPathArg);

        if (resolved === null && !hasHostConfig) {
          // No explicit store/db_path AND no host-injected config — this is a
          // guess, not a resolution. Do not open anything.
          storeBlock = {
            configured: false,
            reason:
              'no "store"/"db_path" argument was supplied and SOX_CONFIG_DB_PATH is not set — ' +
              'refusing to guess a store path merely to answer a liveness check (BL-412). ' +
              'Pass "store" or "db_path" explicitly, or run under a host that injects SOX_CONFIG_DB_PATH.',
          };
          storeOpenError =
            'store not configured: no "store"/"db_path" argument and no SOX_CONFIG_DB_PATH ' +
            '(bare process, BL-412) — this process can serve no writes';
        } else if (storeResult === null) {
          // hasHostConfig is true: the host explicitly configured a store via
          // SOX_CONFIG_DB_PATH — this is real production config, not a guess.
          // hasHostConfig guarantees a non-null resolution (same env var, trimmed).
          resolvedPath = resolved ?? '';
          storeName = 'default';
        } else if (!('code' in storeResult)) {
          resolvedPath = resolved ?? storeResult.path;
          storeName = storeResult.name;
        }
      }

      if (resolvedPath) fullPassDegraded = snapshotFullPassDegraded(resolvedPath);

      if (resolvedPath && fs.existsSync(resolvedPath)) {
        // sha256 file fingerprint
        let sha256Fingerprint = '';
        try {
          const fileBytes = fs.readFileSync(resolvedPath);
          sha256Fingerprint = crypto.createHash('sha256').update(fileBytes).digest('hex');
        } catch { /* fingerprint omitted */ }

        // WAL file size
        const walPath = resolvedPath + '-wal';
        let walBytes = 0;
        try { walBytes = fs.statSync(walPath).size; } catch { /* no WAL yet */ }

        // Open DB for live metadata queries.
        // NOTE: track this path so the periodic enrich pass (which iterates
        // openedPaths) finds it. memory_ping returns early (before the main
        // handleToolCall flow at line 1011 that normally calls openedPaths.add)
        // so we must register it here — otherwise the enrich timer fires but
        // runPeriodicEnrichPass returns immediately (openedPaths.size === 0)
        // and the 5k+ embed backlog is never healed or enriched.
        // BUG-MEMORYSERVER-WEDGES-SILENTLY-NO-SELF-RECOVERY-001: this exact
        // call ("openDb() alone... hung past 120s") was the isolated,
        // reproduced hang. It is inside the surrounding try/catch (below),
        // so a timeout here now lands as `storeOpenError` and reads
        // `unhealthy` — never hangs `memory_ping` itself again.
        const adapter = await withOperationDeadline(() => getDb(resolvedPath), {
          opClass: 'connect',
          opName: 'memory_ping.getDb',
          dbPath: resolvedPath,
        });
        enlistForBackgroundMaintenance(resolvedPath);

        // BUG A fix: these were unconditional raw better-sqlite3 `.prepare()`
        // calls via `adapter.unwrap()`. On Turso, `unwrap()` returns the
        // `@tursodatabase/database` handle — not a better-sqlite3 Database —
        // whose query methods are async, so the synchronous `.prepare().get()`
        // API throws/misbehaves. Route every read through the async
        // StoreAdapter surface (`executeGet`), which is correct for both
        // sqlite and turso.

        // Queue depth (pending enrichments)
        const qRow = await adapter.executeGet<{ q: number }>(
          'SELECT COUNT(*) AS q FROM organizer_queue WHERE done_at IS NULL',
        );
        const queueDepth = qRow?.q ?? 0;

        // Enrichment watermark (latest enrich_ver)
        const eRow = await adapter.executeGet<{ ev: string | null }>(
          'SELECT MAX(enrich_ver) AS ev FROM node WHERE enrich_ver IS NOT NULL',
        );
        const enrichmentWatermark = eRow?.ev ?? null;

        // Queue-drain SLO (BL-172 follow-on): expose stall-detection timestamps +
        // a structured verdict so a dead outbox consumer is machine-visible.
        // NOTE: enrichment_watermark above is MAX(enrich_ver) over nodes — the
        // SYNCHRONOUS write-path enrichment stamps it; it does NOT prove the
        // async consumer is alive. These fields do.
        const oldRow = await adapter.executeGet<{ o: string | null }>(
          'SELECT MIN(enqueued) AS o FROM organizer_queue WHERE done_at IS NULL',
        );
        const doneRow = await adapter.executeGet<{ d: string | null }>(
          'SELECT MAX(done_at) AS d FROM organizer_queue',
        );
        const queueOldestPendingAt = oldRow?.o ?? null;
        const queueLastDoneAt = doneRow?.d ?? null;

        // Phase-B embed backlog (two-phase write, 2026-07-04): live episodes
        // whose vec_node row has not landed yet. Cheap SQL; folded into the
        // enrichment verdict so a dead Phase-B pipeline reads `stalled`.
        const embedBacklog = await embedBacklogStats(adapter);

        // BL-496: clustering pipeline snapshot. Read-only SELECTs against the
        // adapter already open on this path — opens nothing, so BL-412's
        // "never pass db_path to memory_ping" hazard (openDb registering a
        // path for background enrichment + verify-and-repair WRITES) does not
        // apply. Failure here must not take out the whole store block, which
        // already reports queue/embed health: degrade to null instead.
        try {
          const rj = await readLatestReclusterJob(adapter);
          if (rj) {
            reclusterJobBlock = {
              job_id: rj.job_id, scope: rj.scope, state: rj.state, status: rj.status,
              reason: rj.reason, skip_reason: rj.skip_reason, error: rj.error,
              created_at: rj.created_at, started_at: rj.started_at, finished_at: rj.finished_at,
              owner: rj.owner, attempts: rj.attempts, next_retry_at: rj.next_retry_at,
            };
          }
        } catch (err) {
          log.warn('ping.recluster_job_read_failed', {
            db_path: resolvedPath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        let clusterPipeline: Awaited<ReturnType<typeof getClusterPipelineMetrics>> | null = null;
        try {
          clusterPipeline = await getClusterPipelineMetrics(adapter, resolvedPath);
        } catch {
          clusterPipeline = null;
        }

        const enrichmentHealth = computeEnrichmentHealth(
          queueDepth,
          queueOldestPendingAt,
          queueLastDoneAt,
          Date.now(),
          embedBacklog,
        );

        // BUG-MEMORYSERVER-EMBED-HEAL-NOOPERATOR-001: the HONEST pipeline verdict
        // (computePipelineHealthVerdict) — keyed off last_successful_pass_at,
        // NOT queue freshness. This is the signal the pre-fix ping lacked: fresh
        // queue rows read healthy while nothing had SUCCEEDED in >24h. A non-zero
        // poison count also downgrades the verdict (parked rows are not healing).
        const healthLedger = await readEnrichHealthLedger(adapter);
        const poisonedRows = await countPoisonedRows(adapter);
        const pipelineVerdict = computePipelineHealthVerdict({
          nowMs: Date.now(),
          backlog: embedBacklog.count,
          ledger: healthLedger,
          poisonedRows,
        });
        pipelineVerdictState = pipelineVerdict.state;
        const enrichAlarm = await readEnrichAlarm(adapter);

        // (BL-582) Route through memory-core's SINGLE derivation. This used to
        // read `WriteQueue.lastCheckpointAtForPath()` alone, which since
        // DEBT-004/005 only ever records the shutdown flush — so a long-lived
        // server reported `last_checkpoint_at: null` for its entire life while
        // the adapter was quietly keeping the WAL bounded. `memory_ping` is the
        // surface an operator actually reads during an incident, so a fix that
        // stopped at `memoryGetStats()` would not have reached anyone.
        const lastCheckpointAt = observedLastCheckpointAt(resolvedPath);

        // BL-334/BL-352: the adapter's own verify+repair verdict for this store.
        //
        // Read, never re-probed — re-running the probes inside a status call
        // would make `memory_ping` cost 91ms (fast) or 392ms (deep) and would
        // report a DIFFERENT store state than the one the server is actually
        // running on. The open-time result is the operative fact.
        //
        // `healthy` here is earned, not assumed: no pass, an aborted pass, a
        // probe that could not be validated, or verification switched off all
        // render as `unknown` — never as ok. See integrity-status.ts.
        //
        // The verdict is read from the STORE (`_adapter_meta.last_integrity`),
        // not from store-adapter's in-process registry. That registry is
        // unreadable from here for two independent, measured reasons: `getDb`
        // hands back a Proxy (so a WeakMap keyed on the adapter misses), and
        // memory-core reaches store-adapter through `require()` while this file
        // may reach it through the ESM loader — two module instances, two
        // separate Maps. Either one silently yields "never ran" forever, which
        // is precisely the false-healthy this field exists to prevent.
        const persisted = await readIntegrityResult(adapter);
        const integrityView = summarizeIntegrityForStatus(
          persisted?.result ?? null,
          persisted?.runAtMs ?? null,
        );

        // BL-fc5ab895: the out-of-process deep pass's durable record. Read
        // from the store (same reason as `integrity` above). An unreadable
        // obligation row is reported as owed — "cannot tell" is never "fine".
        let deepOwed: { reason: string; since: string } | null;
        try {
          deepOwed = await readDeepVerifyObligation(adapter);
        } catch (err) {
          deepOwed = { reason: `obligation unreadable: ${err instanceof Error ? err.message : String(err)}`, since: '' };
        }
        const deepState = await readDeepVerifyState(adapter);
        deepVerifyInput = {
          owed: deepOwed !== null,
          status: deepState?.status ?? null,
          detail: deepState?.detail ?? null,
          // (BL-9f6681ee) A `running` record whose opener died never finishes.
          ownerAlive: deepState?.status === 'running' ? isDeepVerifyOwnerAlive(deepState) : null,
        };

        // BL-413: the durable corrective-action record a stalled tick writes
        // (see enrich-stall.ts / runEnrichPassOnDb). Read-only here — this
        // call never writes; only a tick's own checkAndEscalateEnrichStall
        // call does. null when the queue has never stalled, or the last
        // stall already recovered.
        const enrichStallEscalation = await readEnrichStallEscalation(adapter);

        // BL-c5249cdd: store-growth gauge — file bytes / page_count /
        // freelist_count, bytes per live node, and the persisted count of
        // in-service FTS OPTIMIZE passes since the last offline rebuild (the
        // Turso 0.7.x segment-leak driver), alarmed on typed numeric
        // thresholds (ADR-0013 D3). Additive (HF-3): its alarm does NOT fold
        // into `status` — a leaking store still serves every read and write,
        // so it is an operator action item (`remedy`), not a health failure.
        // A failure here degrades to `growth: null` + `growth_error`, never
        // takes out the store block.
        let storeGrowth: Awaited<ReturnType<typeof readStoreGrowthGauge>> | null = null;
        let storeGrowthError: string | null = null;
        try {
          storeGrowth = await readStoreGrowthGauge(adapter, resolvedPath);
        } catch (err) {
          storeGrowthError = err instanceof Error ? err.message : String(err);
        }

        // durable-metrics S4 (4436adec): record the two async-sourced families
        // the `store_metrics` snapshot section cannot recompute synchronously
        // (its provider runs on the sync snapshot path). This is the SAME
        // `embedBacklogStats` / `readStoreGrowthGauge` result this ping already
        // computed — the section projects it, it never re-probes the store.
        recordStoreMetricsSample(resolvedPath, {
          embed_backlog: embedBacklog.count,
          embed_backlog_oldest_at: embedBacklog.oldest_created_at,
          growth: storeGrowth,
          growth_error: storeGrowthError,
        });

        // The store opened AND the probe queries above succeeded — the write
        // path is reachable right now (any poisoned-connection failure would
        // have thrown out of executeGet through the reconnect path, landing in
        // the catch below and leaving this false).
        storeOpened = true;

        storeBlock = {
          name: storeName,
          path: resolvedPath,
          adapter_type: adapter.config.type,
          // BUG-MEMORYCORE-MULTIPROCESS-WAL-NOT-OPTED-IN-001: the resolved
          // store-concurrency mode + its verification verdict, read from the
          // adapter's OWN capability surface (the ONE source of truth) — a
          // turso open that could not prove its `-tshm` coordinator reads
          // `wal_mode_verified: null`, never a silent `true`. HF-3 additive:
          // these fields only ADD to the store block, never rename/remove.
          wal_mode: adapter.capabilities.walMode,
          wal_mode_verified: adapter.capabilities.walModeVerified,
          fingerprint: `sha256:${sha256Fingerprint}`,
          wal_bytes: walBytes,
          // BL-334: store integrity. `integrity.healthy === false` means the
          // store is damaged OR unverified — both are actionable, and neither
          // may be read as "fine". `integrity_headline` is the one-line form so
          // the verdict is legible without expanding the block.
          integrity: integrityView,
          integrity_headline: integrityHeadline(integrityView),
          // BL-fc5ab895: additive (HF-3). `owed` is the durable obligation;
          // `last` is the latest attempt (running/ok/timed_out/failed/…).
          deep_verify: { owed: deepOwed, last: deepState },
          last_checkpoint_at: lastCheckpointAt,
          enrichment_watermark: enrichmentWatermark,
          queue_depth: queueDepth,
          // Additive (HF-3 rule): never rename/remove the fields above.
          queue_oldest_pending_at: queueOldestPendingAt,
          queue_last_done_at: queueLastDoneAt,
          enrichment: {
            // The legacy queue-freshness verdict fields (HF-3 additive — never
            // removed), spread first so the new sub-blocks below cannot collide.
            ...enrichmentHealth,
            // BUG-MEMORYSERVER-EMBED-HEAL-NOOPERATOR-001: the HONEST verdict
            // (last_successful_pass_at / success-rate / net-drain) + the poison
            // count. `state` here is the NEW verdict; the spread `state` above
            // is the legacy queue-freshness verdict — they answer different
            // questions and must be read together.
            health: {
              state: pipelineVerdict.state,
              reasons: pipelineVerdict.reasons,
              poisoned_rows: poisonedRows,
            },
            // The durable health ledger the tick records into (survives restarts).
            progress: healthLedger,
            // The tiered alarm record (null when never raised or recovered).
            alarm: enrichAlarm,
          },
          // BL-413: the recorded corrective action for a stalled queue — null
          // means never escalated or already recovered. Distinct from
          // `enrichment.state` (a live computed verdict): this is the
          // PERSISTED record a tick actually wrote, carrying
          // `consecutive_stalled_ticks` and the isolated pass's last error.
          enrich_stall_escalation: enrichStallEscalation,
          // Phase-B embed backlog (additive, 2026-07-04 two-phase write):
          // live episodes without a vec_node row + the oldest one's t_created.
          embed_backlog: embedBacklog.count,
          embed_backlog_oldest_at: embedBacklog.oldest_created_at,
          // Write-path observability (2026-07-04 saturation incident):
          // rolling write-latency percentiles, depth/watermark, deadline
          // budget, and rejection counters from the in-process WriteQueue.
          // null until the first write creates the queue for this store.
          write_queue: WriteQueue.metricsForPath(resolvedPath),
          // Phase-B pipeline observability (two-phase write follow-on):
          // time_to_vector (Phase-A commit → vec applied, the eventual-
          // consistency window), worker-side embed duration, apply/heal
          // counters, plus the backlog mirrored from the fields above (kept
          // top-level too — HF-3 additive rule). `metrics` is null until the
          // first Phase-B activity for this store in this process.
          embed_pipeline: {
            backlog: embedBacklog.count,
            backlog_oldest_at: embedBacklog.oldest_created_at,
            metrics: getEmbedPipelineMetrics(resolvedPath),
            // BL-319: rolling per-second throughput (completions in last 60s).
            // Reflects the effective embed rate accounting for child-process
            // serial queue wait — the true system throughput, not the ~335ms
            // inference-only time. Below ~0.5/sec suggests a stuck pipeline.
            embed_throughput_per_sec: getEmbedPipelineMetrics(resolvedPath)?.embed_throughput_per_sec ?? null,
            // BL-319: true when the MOST RECENT heal pass exceeded its time
            // budget and stopped early. When persistently true, the heal
            // cannot keep up with the backlog at the current tick interval.
            heal_time_budget_exceeded: getEmbedPipelineMetrics(resolvedPath)?.heal_time_budget_exceeded ?? null,
          },
          // BL-496: clustering observability, the peer of `embed_pipeline`
          // above. Answers "how long does an episode take to get a cluster"
          // (`metrics.time_to_community_ms`) AND the question that turned out
          // to matter more — "will it get one at all?"
          //
          // Read these three together; any one alone misleads:
          //   metrics.time_to_community_ms      — survivorship: winners only
          //   backlog.awaiting_or_rejected      — how many have no community
          //   last_pass_admission.rejected_*    — how many were REFUSED, not queued
          //
          // A healthy p50 next to a large `rejected_below_threshold` means
          // clustering is fast for the episodes it accepts and closed to the
          // rest — which is the live state as measured on 2026-08-08.
          cluster_pipeline: clusterPipeline,
          // BL-508: STORE provenance, not a version statement about this
          // bundle. The `_sox_engine` marker row (engine, sox_version,
          // driver_version, first_opened_at, last_opened_at) is stamped ONCE by
          // the first opener and read lazily — on a freshly restarted process
          // it is null until the first real operation stamps it (BL-580 /
          // DEBT-003 lazy-connect), and even once stamped its `sox_version` is
          // the FIRST opener's, not the current bundle's. The running bundle's
          // version is the top-level `sox_version` field, derived from the
          // bundle's own package.json. This block stays pure DATA (HF-3
          // additive rule; an unreadable/absent marker reads as `null`, which
          // is a legacy store, not a warning). Read through the already-open
          // adapter — one cheap SELECT, no re-open.
          store_engine: await getStoreEngineIdentity(adapter),
          // BUG-MEMORYSERVER-WEDGES-SILENTLY-NO-SELF-RECOVERY-001: the
          // store-adapter connection-health verdict (Turso only —
          // 'n/a' on the default better-sqlite3 backend, which has no such
          // state machine). Previously unread anywhere in memory-server
          // despite being a public getter on the adapter; a wedge that left
          // the store 'poisoned' or stuck 'reconnecting' would have been
          // invisible to `memory_ping` even though the field existed.
          connection_health: adapterConnectionHealth(adapter),
          growth: storeGrowth,
          growth_error: storeGrowthError,
        };
      } else if (resolvedPath) {
        // Resolved to a path whose file does not exist yet — an unborn store,
        // not a dead one. Say so explicitly instead of leaving `store: null`
        // to be misread as an open failure.
        storeOpenError = `store file does not exist yet at ${resolvedPath} — the first open creates it`;
      }
    } catch (err) {
      // Store block omitted on any error (file not found, permission, stale
      // WAL sidecar, poisoned connection…) — and the failure is recorded so
      // the verdict below reads `unhealthy`, never `ok` (BL-373 family).
      storeOpenError = err instanceof Error ? err.message : String(err);
    }

    // BL-373 family (ping honesty): the health verdict is computed from the
    // observed facts, not from embed health alone. `ok` keeps its RPC-success
    // meaning for all 23 tools; `status`/`store_ok`/`store_error` are what an
    // operator reads. A store that failed to open ⇒ `unhealthy` (the Aug-11
    // incident shape: ping said ok while every write failed).
    let verdict = computePingHealthVerdict({
      storeOpened,
      storeError: storeOpenError,
      embedState: embedHealth.state,
      embedError: embedHealth.last_error ?? null,
      // BUG-MEMORYSERVER-EMBED-HEAL-NOOPERATOR-001: a stalled/regressing
      // pipeline downgrades `status` to 'degraded' even with store + embed
      // healthy — the exact 2026-08-26 false-positive this guards against.
      enrichmentState: pipelineVerdictState,
      // BL-fc5ab895: an owed deep pass that timed out / failed ⇒ degraded.
      deepVerify: deepVerifyInput,
    });

    if (driverStalled) {
      // (862129b5 TUR-F) A stalled driver OVERRIDES the pure store/embed verdict.
      // The store was deliberately NOT probed (zero store queries), so the
      // verdict above saw `storeOpened:false` and returned `unhealthy`. A
      // stalled driver is a live, recoverable condition — the op may still
      // complete, or the driver-stall watchdog exits the process for the
      // supervisor to restart — so it is `degraded`, not `unhealthy`.
      verdict = {
        ...verdict,
        status: 'degraded',
        status_reason:
          `turso driver is stalled: in-flight op '${driverStatus.oldestOpLabel ?? 'unknown'}' ` +
          `pending ${driverStatus.oldestOpAgeMs ?? '?'}ms — store probe skipped, zero store queries ` +
          `issued (see driver)`,
        store_ok: false,
        store_error:
          storeOpenError ?? 'turso driver stalled — store not probed while the driver is stalled (see driver)',
      };
    }

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: true,
          // BUG-EMBED-WARMUP-CACHEHIT-ASSUMES-FAST-LOAD-001: additive verdict
          // field. `ok` keeps meaning "this MCP call itself succeeded" (this
          // extension's entire ok/isError RPC-success contract, unchanged for
          // every other tool) — `status` is the health verdict an operator/
          // dashboard reads, now covering BOTH the store write path and the
          // embed subsystem (BL-373 family: a dead store is never 'ok').
          status: verdict.status,
          status_reason: verdict.status_reason,
          // BL-391 follow-through: cumulative degraded-recall counters for
          // THIS process (reset on restart — `instance.started_at` is the
          // denominator's epoch). Lets an operator see the rate at which
          // recall silently loses a channel — most often the vec channel
          // dropping out when the read-path query-embed guard
          // (SOX_RECALL_EMBED_TIMEOUT_MS, default 3000ms) fires under embed-pool
          // saturation — without grepping the jsonl logs. Pure DATA, additive
          // (HF-3): it never moves `status`, because a degraded recall is a
          // correctly-handled partial result, not an unhealthy server.
          recall_degradations: snapshotRecallDegradations(),
          store_ok: verdict.store_ok,
          store_error: verdict.store_error,
          id: addr.id,
          artifact: addr.artifact,
          short: addr.short,
          host_compat: addr.host_compat,
          // The RUNNING bundle's semver, from the bundle's own package.json —
          // never the store's `_sox_engine` marker (`store_engine.sox_version`
          // records the FIRST opener, and reads null before the first open:
          // BL-580 lazy-connect). `artifact` is the byte identity; this is the
          // release-train identity; they answer different questions.
          sox_version: getBundleSemver(),
          // SA-7 blocks
          instance: instanceBlock,
          store: storeBlock,
          // 0c9c76b4 AC8: additive. `full_pass_degraded` is non-null while the
          // most recent REQUESTED full recluster was refused (nodeCap) or
          // aborted (budget); it clears when a later requested full pass runs
          // un-degraded. Pure data — it never moves `status`.
          cluster: { full_pass_degraded: fullPassDegraded, recluster_job: reclusterJobBlock },
          embed: embedBlock,
          // (862129b5 TUR-F) the off-thread Turso driver's lifecycle snapshot,
          // read synchronously before any store query. `state:'stalled'` is the
          // signal that the store was NOT probed (see `status`).
          driver: driverBlock,
          // ── Legacy flat keys (preserved for one minor version) ─────────────
          // BL-250: embed_on_hash_fallback removed — the hash backend no longer
          // exists (EmbedBackend = 'auto' | 'real' only), so this key always
          // reported the hardcoded constant `false` and never reflected reality.
          embed_model: embedHealth.model,
          embed_backend_configured: embedHealth.backend,
          embed_state: embedHealth.state,
          last_embed_error: embedHealth.last_error,
        }),
      }],
    };
  }

  // SA-6 / BL-130: resolve via store-registry when `store` param provided.
  // resolveStoreOrDbPath handles: store → registry, db_path → raw-path fallback,
  // null → use defaults. The result supersedes the simple resolveDbPath chain.
  const storeArg = args['store'];
  const dbPathArg = args['db_path'];
  const storeResult = resolveStoreOrDbPath(storeArg, dbPathArg);

  let dbPath: string;
  if (storeResult === null) {
    // Neither store nor db_path — only the host-injected SOX_CONFIG_DB_PATH may
    // supply the path. BL 0c3522c2: no inferred default; refuse before opening.
    const rawDbPath = resolveDbPath(undefined);
    if (rawDbPath === null) return storeNotConfiguredError(name);
    dbPath = expandTilde(rawDbPath);
  } else if ('code' in storeResult) {
    // Unknown store — return structured error
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(storeResult) }],
    };
  } else {
    dbPath = storeResult.path;
  }

  // BL-55: a registry entry that resolved to an empty path falls back to the
  // arg → SOX_CONFIG_DB_PATH chain; BL 0c3522c2: and refuses when that is empty too.
  if (!dbPath) {
    const rawDbPath = resolveDbPath(dbPathArg);
    if (rawDbPath === null) return storeNotConfiguredError(name);
    dbPath = expandTilde(rawDbPath);
  }

  // [ref:guard-before-sink]: policy guard runs BEFORE getDb/openDb.
  // openDb does mkdirSync then opens — so the guard must precede the sink so
  // that no directory or file is created at an undeclared path on denial.
  // ([mcp-path-guard.1], [mcp-path-guard.3])
  const denied = checkDbPathPolicy(dbPath);
  if (denied) return denied;

  // BUG-MEMORYSERVER-WEDGES-SILENTLY-NO-SELF-RECOVERY-001: the exact call
  // shape the incident isolated as the hang ("openDb() alone... hung past
  // 120s"). A timeout here now rejects with a typed StoreOperationTimeoutError
  // that the `handleToolCall` wrapper above turns into a normal error
  // response instead of an indefinite hang.
  const adapter = await withOperationDeadline(() => getDb(dbPath), {
    opClass: 'connect',
    opName: `${name}.getDb`,
    dbPath,
  });
  // BUG A fix: this used to unconditionally unwrap() to a raw better-sqlite3
  // handle for every tool call — broken on Turso, whose unwrap() returns an
  // async `@tursodatabase/database` handle instead. Every call site below now
  // goes through the async StoreAdapter surface (adapter.executeGet/
  // executeAll/executeRun), which is correct for both backends. See BL-324/
  // team-lead's "BUG A" report for the full live-reproduction trace
  // (memory_recall listing threw "rows is not iterable" on Turso).
  enlistForBackgroundMaintenance(dbPath);

  // BUG-MEMORYSERVER-WEDGES-SILENTLY-NO-SELF-RECOVERY-001: every tool body
  // below (SQL reads/writes against `adapter`, plus any embed dispatch on
  // the write-class tools) runs under a per-tool-class deadline. `write`
  // class tools can legitimately embed synchronously under SOX_SYNC_EMBED=1
  // and must clear the measured production embed max (109089ms, see
  // operation-guard.ts) with real margin — see `toolOperationClass` below
  // for the full classification and DEADLINE_ENV for the overrides.
  return withOperationDeadline(() => dispatchTool(name, args, dbPath, adapter), {
    opClass: toolOperationClass(name),
    opName: name,
    dbPath,
    // BUG-MEMORYSERVER-WEDGES-SILENTLY-NO-SELF-RECOVERY-001 finding: read
    // (never trigger) the adapter's own connection-health verdict on every
    // timeout/slow log line. store-adapter's 'healthy'|'poisoned'|
    // 'reconnecting' machine (turso-adapter.ts) transitions ONLY on a
    // thrown/rejected `isFatalConnectionError` — never on a call that just
    // never returns, which is exactly this incident's shape — so it did
    // NOT fail to fire here; there is no timeout-based trigger for it to
    // fire on. This makes that gap visible in the log instead of requiring
    // a repeat incident to rediscover it.
    extraFields: () => ({ connection_health: adapterConnectionHealth(adapter) }),
  });
}

/**
 * Classifies each tool by its worst-case legitimate latency so
 * `withOperationDeadline` can give it a deadline sized to that class rather
 * than one blanket number. `write` tools can embed synchronously
 * (SOX_SYNC_EMBED=1) and must tolerate the measured production embed max;
 * `mutate` tools touch the store (graph edges, session state) without
 * embedding; `read` tools are pure SELECTs, nominally <50ms even under
 * contention. Unknown/new tool names default to `mutate` — the safer
 * middle ground — rather than `read`'s tighter deadline, so a future tool
 * added here without an explicit classification fails safe toward "more
 * generous," not toward "more likely to be killed as a false positive."
 */
/**
 * Read a `TursoAdapter`'s `connectionHealth` getter without importing that
 * subtype — better-sqlite3-backed `StoreAdapter`s (the default local
 * backend, `STORE_ADAPTER` unset) have no such concept and no such
 * property; duck-type it instead of widening this file's dependency on
 * `@adhd/sox-store-adapter`'s exported surface beyond what it already uses.
 * Never throws.
 */
function adapterConnectionHealth(adapter: StoreAdapter): 'healthy' | 'poisoned' | 'reconnecting' | 'n/a' {
  const withHealth = adapter as Partial<{ connectionHealth: 'healthy' | 'poisoned' | 'reconnecting' }>;
  return withHealth.connectionHealth ?? 'n/a';
}

function toolOperationClass(name: string): OperationClass {
  switch (name) {
    case 'memory_write':
    case 'memory_write_batch':
    case 'memory_update':
    case 'memory_claim_upsert':
    case 'memory_claim_assert':
    case 'memory_outcome_append':
    case 'memory_facet_admit':
    case 'memory_facet_promote':
      return 'write';
    case 'memory_recall':
    case 'memory_claim_get':
    case 'memory_claim_list':
    case 'memory_back':
    case 'memory_facet_list':
    case 'memory_search_entities':
    case 'memory_get_session_state':
    case 'memory_get_community':
    case 'memory_topics':
    case 'memory_list_projects':
    case 'memory_list_entities':
    case 'memory_entity_episodes':
    case 'memory_related':
    case 'memory_supersession_chain':
    case 'memory_near_duplicates':
    case 'memory_stats':
      return 'read';
    case 'memory_invalidate':
    case 'memory_link':
    case 'memory_save_session_state':
    case 'memory_curate':
    default:
      return 'mutate';
  }
}

async function dispatchTool(
  name: string,
  args: Record<string, unknown>,
  dbPath: string,
  adapter: StoreAdapter,
): Promise<ToolResult> {
  switch (name) {
    case 'memory_write': {
      const wq = await WriteQueue.forPath(dbPath);
      const content = args['content'] as string | undefined;
      // BL-7e575717: inputSchema declares `content` required, but the
      // MCP layer never enforces required-ness server-side (schema validation
      // is advisory for the client, not a runtime guard here) — an omitted or
      // non-string `content` reached splitIntoChunksSentence() as `undefined`
      // and crashed on `text.length` (core.ts:160) before ever reaching
      // write.ts's own `!content || !content.trim()` guard (write.ts:254),
      // because chunking runs earlier than Phase A. Reject with a typed error
      // at the tool boundary instead of letting it throw deep in ingest.
      if (typeof content !== 'string' || content.trim().length === 0) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({
              code: 'E_MISSING_CONTENT',
              message:
                'content is required and must be a non-empty string — omitted, non-string, ' +
                'or whitespace-only content cannot be chunked or written.',
            }),
          }],
        };
      }
      const chunkSize = (args['chunk_size'] as number | undefined) ?? 500;
      // S11 / BL-165: routed through ingest's canonical sentence-boundary chunker.
      const chunks = splitIntoChunksSentence(content, chunkSize);
      // Full write params (shared by both embed modes). client_request_id was
      // previously dropped by this handler (WP-4 idempotency dead through MCP)
      // — now forwarded.
      // BL-62: project_path is REQUIRED — no cwd/env inference. Checked here (fast,
      // clear MCP error, before any chunking/queue work) AND in memoryWritePhaseA
      // (defense in depth for the other call sites — memory-cli, direct memoryWrite()
      // callers — that don't go through this MCP handler).
      const writeProjectPath = args['project_path'] as string | undefined;
      if (!writeProjectPath || writeProjectPath.length === 0) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({
              code: 'E_MISSING_PROJECT_PATH',
              message:
                'project_path is required — the calling agent\'s actual workspace root, ' +
                'passed explicitly. No cwd/env inference: a long-lived server process\'s ' +
                'cwd reflects wherever it happened to be spawned, not the caller\'s real ' +
                'project, and a wrong guess here permanently mis-attributes the episode.',
            }),
          }],
        };
      }
      const parentParams = {
        content,
        summary: args['summary'] as string | undefined,
        name: args['name'] as string | undefined,
        topic: args['topic'] as string | undefined,
        project_path: writeProjectPath,
        derived_from_uid: args['derived_from_uid'] as string | undefined,
        metadata: args['metadata'] as Record<string, unknown> | undefined,
        session_id: args['session_id'] as string | undefined,
        t_occurred: args['t_occurred'] as string | undefined,
        agent_id: args['agent_id'] as string | undefined,
        source: args['source'] as 'message' | undefined,
        importance: args['importance'] as number | undefined,
        tags: args['tags'] as string[] | undefined,
        client_request_id: args['client_request_id'] as string | undefined,
      };
      // Backlog 29f3a4d5 blocker 1 (re-review 2026-09-22, finding 1): topic
      // resolution is caller-param OR a leading `[<topic>]` content prefix
      // (computeWriteEnrichment's E5 step, enrich.ts) — resolved ONCE here,
      // against the PARENT's full content, via the shared `resolveTopicFromPrefix`
      // export, and passed as the already-RESOLVED value into every chunk below.
      // Passing the raw `args['topic']` straight into chunkParams (the original
      // version of this fix) still left topic:null on every chunk whenever
      // the topic came from a `[prefix]` instead of an explicit arg — the
      // parent would resolve it, chunk 0 might independently re-derive it
      // from its own leading text by coincidence, but chunks 1..N would not
      // — exactly the unreachable-by-filtered-recall state this fix exists
      // to close.
      const callerTopic = args['topic'] as string | undefined;
      const resolvedTopicForChunks: string | undefined =
        callerTopic ?? (resolveTopicFromPrefix(content) ?? undefined);
      const chunkParams = (chunk: string, parentUid?: string) => ({
        content: chunk,
        // BL-62 fix: chunks previously omitted project_path entirely, relying on
        // whatever inference the write path fell back to — now inherits the
        // parent's explicit, already-validated value.
        project_path: writeProjectPath,
        agent_id: args['agent_id'] as string | undefined,
        source: (args['source'] as 'message' | undefined) ?? ('document' as const),
        metadata: args['metadata'] as Record<string, unknown> | undefined,
        // Backlog 29f3a4d5: chunks previously landed with topic:null, tags:[]
        // (computeWriteEnrichment has no way to derive either without the
        // caller's explicit value — only a leading `[prefix]` on chunk 0's own
        // text could ever rescue topic, and there is no tag inference at all).
        // Any topic- or tag-scoped memory_recall filter is a scalar/json_each
        // predicate (recall.ts) that cannot match NULL/[], so unfiltered chunks
        // were structurally unreachable by filtered recall. Inherit the same
        // fields parentParams already carries above.
        //
        // topic uses the RESOLVED value computed once above
        // (resolvedTopicForChunks), not the raw `args['topic']` — see the
        // blocker-1 comment at that declaration for why the raw arg is wrong
        // here (it silently drops a `[prefix]`-derived topic on every chunk).
        topic: resolvedTopicForChunks,
        tags: args['tags'] as string[] | undefined,
        // importance: inheriting a caller-asserted value sets
        // userSuppliedImportance=true for every chunk (write.ts:318-320),
        // which stamps enrich_ver.note='user_override' (enrich.ts:214-233)
        // and opts each chunk OUT of the batch importance recompute pass
        // (enrich-batch.ts:351-357, CONTRACTS.md C2.1 skip) permanently —
        // same as the parent. This is intentional: the caller explicitly
        // asserted an importance for this content, and chunks ARE that
        // content, so they should carry the same asserted score rather than
        // silently reverting to a content-derived one the caller overrode.
        // When importance is omitted, this is undefined and each chunk falls
        // through to its own independently-computed score exactly as before.
        //
        // Accepted consequence (re-review 2026-09-22, item 4): the freeze is
        // PERMANENT, not merely "same as the parent" — and chunks are
        // precisely the rows whose link_degree just grew (they now each get
        // a fresh DERIVED_FROM edge, see linkChunksToParent below). Before
        // this fix, an un-tagged/un-scored chunk was recomputable by the
        // batch importance pass on its own link_degree/access_count as that
        // degree changed over time; after this fix, a chunk written with an
        // explicit parent importance is frozen at that value forever, never
        // revisited even as its own link_degree grows independently of the
        // parent's. Accepted as the correct tradeoff (the caller's asserted
        // score should stick, same as it does for the parent) but recorded
        // here since it's a real, permanent behavior change, not a no-op.
        importance: args['importance'] as number | undefined,
        // t_occurred: inherit so chunks share the parent's occurrence time
        // instead of each defaulting to its own write-time `now` (write.ts:335,
        // `const tOccurred = t_occurred ?? now`) — chunks are written in a loop
        // strictly after the parent, so without this every chunk's t_occurred
        // trails the parent's (and each other's) by however long the loop
        // takes, corrupting chronological ordering for content whose parent
        // specified an explicit, meaningful t_occurred (e.g. historical
        // import). (Re-review 2026-09-22, blocker 2: `as_of` bi-temporal
        // recall does NOT key on t_occurred at all — every `as_of` site
        // (recall.ts:530-531, :744-746, :821-822, :839-840) predicates on
        // t_valid/t_invalid only, and t_valid is set unconditionally to
        // write-time `now` for every row including chunks, write.ts:334,
        // untouched by this fix — so there is no `as_of`-window benefit to
        // this inheritance; the chronological-ordering benefit above is the
        // whole of the rationale.)
        t_occurred: args['t_occurred'] as string | undefined,
        // Deliberately NOT inherited:
        // - summary: the per-chunk extractive summary computed in
        //   computeWriteEnrichment/enrich.ts is more useful per-chunk than
        //   pasting the parent's whole-document summary onto every chunk.
        // - content: chunk-specific, set explicitly above.
        // - name (re-review 2026-09-22, item 3: this was inherited with zero
        //   rationale in an earlier draft of this fix — dropped). `name` is
        //   projected directly in recall output (recall.ts:737, :848, :966,
        //   :1008), so inheriting it would put the parent's title on all N
        //   chunk rows verbatim; a name-matching query would then return the
        //   parent plus every one of its chunks as separate, visually
        //   identical-by-title hits, which is a worse retrieval experience
        //   than chunks simply having no name (the status quo before this
        //   fix, and the status quo for every OTHER un-derived field a
        //   caller doesn't explicitly set on a chunk).
        // - args['derived_from_uid'] (the CALLER's own optional linking arg,
        //   distinct from the internal `parentUid` param below): not
        //   inherited — a caller-supplied derived_from_uid points at some
        //   OTHER parent episode outside this auto-chunk operation, and
        //   propagating it to every chunk would wire each chunk to that
        //   unrelated node instead of (or in addition to) its own real
        //   parent. The auto-chunk parent↔chunk relationship itself is
        //   handled separately: linkChunksToParent's explicit DERIVED_FROM
        //   edge insert below, PLUS the `derived_from_uid: parentUid` field
        //   at the end of this object (Q1-C, see below) on the sync path.
        // - client_request_id: an idempotency key: reusing the parent's across
        //   every chunk write would fire replay-on-first-chunk-only semantics
        //   (write.ts:260-284's `request_ledger` lookup) and silently drop
        //   every subsequent chunk's identity.
        // - session_id: deliberately NOT inherited. This field is dual-purpose
        //   — the real conversational session id (memory_get_session_state,
        //   session.ts) AND a legacy "parentDocId" fallback join key that
        //   recall.ts:962-969's parent-context expansion reads ONLY when no
        //   live DERIVED_FROM edge exists (tested explicitly against a
        //   parent's UID in recall.spec.ts:151-171). linkChunksToParent
        //   (below) unconditionally writes a live DERIVED_FROM edge for every
        //   chunk, so that fallback branch never fires for auto-chunk writes
        //   regardless; inheriting the caller's real session_id here would buy
        //   nothing for the fallback and would conflate the two meanings on
        //   the chunk row for no benefit. (Re-review 2026-09-22, item 5: the
        //   other consumer of this field, memory_get_session_state/
        //   session.ts, is a straight `session_id` equality lookup with no
        //   DERIVED_FROM-aware fallback of its own — so leaving it unset also
        //   means chunks simply will NOT appear when an agent later looks up
        //   its own session's working memory by session_id, same as they
        //   don't today. That is accepted, not merely undiscussed: chunks are
        //   storage artifacts of one write, not independent turns in a
        //   session, and session-state lookup is not expected to need them.)
        //
        // Accepted consequence (re-review 2026-09-22, item 4): inherited tags
        // multiply MENTIONS edges by (chunk_count + 1) per tag — each chunk
        // is a distinct node and gets its own MENTIONS edge to the same tag
        // entity (write.ts:405-433's per-insert dedup guard is scoped to
        // `src=<this node's rowid>`, so it prevents same-node duplicates
        // only, never cross-chunk duplication). This inflates
        // memory_list_entities' `mention_count` (list-entities.ts:111,
        // `mentionCount = epRows.length`, a raw edge-row count) and
        // memory_entity_episodes' result lists proportionally to
        // chunk_count for every tagged auto-chunked write. Accepted here as
        // the necessary cost of making tags reachable at all on chunk rows
        // (the alternative — chunks with tags:[] — was the original bug);
        // flagged for whoever owns entity-ranking semantics to decide
        // whether `mention_count` should instead count distinct
        // parent-or-standalone documents.
        // Q1-C sync-path fix (2026-09-22 re-review finding 1): only meaningful
        // on the SYNC branch below, where each chunk's E8 near-dup pass runs
        // INLINE during this same call (write.ts's E9 DERIVED_FROM write at
        // :448-461 happens before E8 at :475, within the SAME memoryWrite
        // invocation) — so the exemption in detectNearDup (neardup.ts) sees the
        // parent↔chunk edge before it ever scores the pair. Passing this on the
        // ASYNC branch too is harmless (E8 there is deferred to Phase B, well
        // after linkChunksToParent already ran) but left unset there to keep
        // that branch's call sites byte-identical to before this fix.
        derived_from_uid: parentUid,
      });
      /** DERIVED_FROM auto-chunk edges — identical in both embed modes. */
      const linkChunksToParent = async (
        adapter: StoreAdapter,
        parentUid: string,
        chunkUids: string[],
      ): Promise<void> => {
        const now = new Date().toISOString();
        const parentRow = await adapter.executeGet<{ rowid: number }>(
          'SELECT rowid FROM node WHERE uid = ?', [parentUid],
        );
        for (const chunkUid of chunkUids) {
          const chunkRow = await adapter.executeGet<{ rowid: number }>(
            'SELECT rowid FROM node WHERE uid = ?', [chunkUid],
          );
          if (chunkRow && parentRow) {
            await adapter.executeRun(
              `INSERT INTO edge (src, dst, rel, origin, t_created, meta)
               SELECT ?, ?, 'DERIVED_FROM', 'user_asserted', ?, '{"auto_chunk":true}'
               WHERE NOT EXISTS (
                 SELECT 1 FROM edge WHERE src=? AND dst=? AND rel='DERIVED_FROM' AND t_expired IS NULL
               )`,
              [chunkRow.rowid, parentRow.rowid, now, chunkRow.rowid, parentRow.rowid],
            );
          }
        }
      };

      // ── SOX_SYNC_EMBED=1 kill-switch: pre-split behaviour — embedding runs
      // INSIDE the queue slot and near_dup resolves in the response. Rollback
      // path for the async default; no revert needed.
      if (syncEmbedEnabled()) {
        return wq.enqueue('memory_write', async (writeDb) => {
          if (chunks.length > 1) {
            // Long content: write parent episode, then all chunks
            const parentResult = await memoryWrite(writeDb, parentParams);
            const parentUid =
              'episode_uid' in parentResult
                ? parentResult.episode_uid
                : parentResult.code === 'E_DEDUP'
                  ? parentResult.existing_uid
                  : null;
            if (!parentUid) {
              return { isError: true, content: [{ type: 'text', text: JSON.stringify(parentResult) }] };
            }

            // Chunks: written directly on `writeDb`, which we already hold exclusively
            // inside this queue task. Re-enqueuing on the SAME serial queue from within
            // a running task would deadlock (BL-154). Direct writes preserve ordering
            // (this loop is serial) and single-writer safety.
            // Q1-C sync-path fix (2026-09-22 re-review finding 1): pass parentUid
            // so E9's DERIVED_FROM edge (write.ts:448-461) lands BEFORE this same
            // call's inline E8 near-dup pass (write.ts:475) scores the pair —
            // otherwise a parent and its own chunk (near-identical by
            // construction) reads as a genuine near-dup and gets a SAME_AS edge,
            // exactly the pair Q1-C's exemption exists to keep out of the
            // memory_near_duplicates review queue. linkChunksToParent below still
            // runs afterward for defense-in-depth (its INSERT is a guarded no-op
            // once E9 already created the edge).
            const chunkUids: string[] = [];
            for (const chunk of chunks) {
              const r: WriteResult | WriteError = await memoryWrite(writeDb, chunkParams(chunk, parentUid));
              const chunkUid =
                'episode_uid' in r ? r.episode_uid : r.code === 'E_DEDUP' ? r.existing_uid : null;
              if (chunkUid) chunkUids.push(chunkUid);
            }
            // BL-324: this MUST be awaited. Un-awaited, the edge inserts escape
            // the queue slot, race the next writer on the same file, and lose
            // all but the first edge to SQLITE_BUSY — surfacing as an unhandled
            // rejection rather than a failed write. The sibling call site below
            // (async-embed path) already awaits it.
            await linkChunksToParent(writeDb, parentUid, chunkUids);
            return {
              content: [{
                type: 'text',
                text: JSON.stringify({ episode_uid: parentUid, chunk_uids: chunkUids, chunk_count: chunks.length }),
              }],
            };
          }

          // Content below threshold: single write through queue
          const result = await memoryWrite(writeDb, parentParams);
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
          };
        });
      }

      // ── Two-phase path (DEFAULT, 2026-07-04): the queue-slot task is FULLY
      // SYNCHRONOUS (no embed, no ONNX, no awaits). Phase B (embedding + vec
      // insert + deferred near-dup) is scheduled AFTER the Phase-A task has
      // returned its slot — never from inside it (BL-154). The response's
      // enrichment.near_dup is null (deferred); the episode is BM25/temporal-
      // recallable immediately and vec-recallable once Phase B lands.
      // Explicit type argument (rather than bare inference) so each branch's inline
      // `response` object literal is CONTEXTUALLY typed against ToolResult — without
      // it, TS widens `type: 'text'` to `type: string` and `isError: true` to
      // `isError: boolean` across the union of return statements (no target type to
      // check literals against), which fails ToolResultContent's `type: 'text'`
      // literal requirement under exactOptionalPropertyTypes.
      const outcome = await wq.enqueue<{ response: ToolResult; pendings: PendingEmbed[] }>('memory_write', async (writeDb) => {
        const pendings: PendingEmbed[] = [];

        if (chunks.length > 1) {
          const parentA = await memoryWritePhaseA(writeDb, parentParams);
          const parentUid =
            'code' in parentA
              ? parentA.code === 'E_DEDUP'
                ? parentA.existing_uid
                : null
              : parentA.result.episode_uid;
          if (!parentUid) {
            return {
              response: { isError: true, content: [{ type: 'text', text: JSON.stringify(parentA) }] },
              pendings,
            };
          }
          if (!('code' in parentA) && parentA.pending) pendings.push(parentA.pending);

          const chunkUids: string[] = [];
          for (const chunk of chunks) {
            const a: PhaseAOutcome | WriteError = await memoryWritePhaseA(writeDb, chunkParams(chunk));
            const chunkUid =
              'code' in a
                ? a.code === 'E_DEDUP'
                  ? a.existing_uid
                  : null
                : a.result.episode_uid;
            if (chunkUid) chunkUids.push(chunkUid);
            if (!('code' in a) && a.pending) pendings.push(a.pending);
          }
          await linkChunksToParent(writeDb, parentUid, chunkUids);
          return {
            response: {
              content: [{
                type: 'text',
                text: JSON.stringify({ episode_uid: parentUid, chunk_uids: chunkUids, chunk_count: chunks.length }),
              }],
            },
            pendings,
          };
        }

        const a = await memoryWritePhaseA(writeDb, parentParams);
        if ('code' in a) {
          return {
            response: { content: [{ type: 'text', text: JSON.stringify(a) }] },
            pendings,
          };
        }
        if (a.pending) pendings.push(a.pending);
        return {
          response: { content: [{ type: 'text', text: JSON.stringify(a.result) }] },
          pendings,
        };
      });
      // Phase B: scheduled from OUTSIDE the queue task (BL-154 audit point).
      // Fire-and-forget: failures log to stderr and the periodic heal repairs.
      schedulePhaseBAndWake(wq, outcome.pendings, { useBinaryFormat: adapter.capabilities.nativeVectors, vectorDialect: await vectorDialectFor(adapter) });
      return outcome.response;
    }

    case 'memory_write_batch': {
      const wq = await WriteQueue.forPath(dbPath);
      const items = args['items'] as Array<Record<string, unknown>> | undefined;
      if (!Array.isArray(items) || items.length === 0) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'E_INVALID_INPUT', message: 'items must be a non-empty array' }) }] };
      }
      // BL-62: project_path is REQUIRED per item — no cwd/env inference. Reject the
      // WHOLE batch (matching the single-queue-entry atomicity of the write below)
      // rather than silently writing some items with a bad guess.
      const missingProjectPath = items
        .map((item, i) => ({ i, ok: typeof item['project_path'] === 'string' && (item['project_path'] as string).length > 0 }))
        .filter((r) => !r.ok)
        .map((r) => r.i);
      if (missingProjectPath.length > 0) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({
              code: 'E_MISSING_PROJECT_PATH',
              message:
                `project_path is required on every batch item — missing on item(s) at index ` +
                `${missingProjectPath.join(', ')}. No cwd/env inference: pass each item's ` +
                `calling agent's actual workspace root explicitly.`,
            }),
          }],
        };
      }
      const batchItems = items.map((item) => ({
        content: item['content'] as string,
        summary: item['summary'] as string | undefined,
        name: item['name'] as string | undefined,
        topic: item['topic'] as string | undefined,
        project_path: item['project_path'] as string,
        derived_from_uid: item['derived_from_uid'] as string | undefined,
        metadata: item['metadata'] as Record<string, unknown> | undefined,
        session_id: item['session_id'] as string | undefined,
        t_occurred: item['t_occurred'] as string | undefined,
        agent_id: item['agent_id'] as string | undefined,
        source: item['source'] as 'message' | undefined,
        importance: item['importance'] as number | undefined,
        tags: item['tags'] as string[] | undefined,
        client_request_id: item['client_request_id'] as string | undefined,
      }));

      // SOX_SYNC_EMBED=1 kill-switch: pre-split behaviour (per-item embed
      // inside the single batch queue slot).
      if (syncEmbedEnabled()) {
        return wq.enqueue('memory_write_batch', async (writeDb) => {
          const batchResult = await memoryWriteBatch(writeDb, batchItems);
          return {
            content: [{ type: 'text', text: JSON.stringify(batchResult) }],
          };
        });
      }

      // Two-phase path (DEFAULT): all Phase As run serially inside ONE
      // synchronous queue task (single-queue-entry contract, CONTRACTS §C);
      // Phase-B embeds for the whole batch are pipelined off-slot afterwards
      // (BL-154: scheduled only after the Phase-A task returned its slot).
      const outcome = await wq.enqueue('memory_write_batch', (writeDb) =>
        memoryWriteBatchPhaseA(writeDb, batchItems),
      );
      schedulePhaseBAndWake(wq, outcome.pendings, { useBinaryFormat: adapter.capabilities.nativeVectors, vectorDialect: await vectorDialectFor(adapter) });
      return {
        content: [{ type: 'text', text: JSON.stringify({ results: outcome.results }) }],
      };
    }

    case 'memory_recall': {
      const query = args['query'] as string | undefined;
      const filters = args['filters'] as Record<string, unknown> | undefined;
      const limit = (args['limit'] as number | undefined) ?? 10;

      // If no query (or empty), fall back to importance-ranked listing (UC7, OQ-6).
      if (!query || !query.trim()) {
        const { sql: filterSql, params: filterParams } = buildFiltersClause(filters);
        // BL-229: the top-level `agent_id` param is a HARD scope filter on the query
        // path (recall.ts: `AND n.agent_id = ?` on every vec/FTS/temporal channel) —
        // it MUST behave identically here, option (a) (apply it to the WHERE), not
        // option (b) (reject it), because the listing path can trivially express it:
        // `agent_id` is a plain column on the SAME `node` table this query already
        // filters. Before this fix the param was accepted into the schema, silently
        // read nowhere on this branch, and every agent's episodes were returned to a
        // caller who asked to be scoped to their own — a confidentiality leak, not a
        // cosmetic gap. Parameterized (never interpolated) to preempt injection, and
        // falsy-checked (`agentId ?`) to match recall.ts's own `agent_id ? ... : ''`
        // semantics exactly (an empty string is "no filter", not "filter to '').
        const agentId = args['agent_id'] as string | undefined;
        const agentSql = agentId ? ' AND n.agent_id = ?' : '';
        const agentParams = agentId ? [agentId] : [];

        // BL-240: `as_of` was accepted into the schema and hardcoded to `n.t_invalid
        // IS NULL` (today's live state only) on this branch, while the query path
        // (recall.ts) swaps in a bi-temporal validity window. "List my memories as
        // of last week" silently returned today's state. Mirror recall.ts's own
        // predicate exactly (`n.t_valid IS NULL OR n.t_valid <= as_of` — a null
        // t_valid means "always been valid" — `AND` `n.t_invalid IS NULL OR
        // n.t_invalid > as_of`), parameterized rather than interpolated.
        const asOf = args['as_of'] as string | undefined;
        const validitySql = asOf
          ? '(n.t_valid IS NULL OR n.t_valid <= ?) AND (n.t_invalid IS NULL OR n.t_invalid > ?)'
          : 'n.t_invalid IS NULL';
        const validityParams = asOf ? [asOf, asOf] : [];

        // BUG A fix: was a synchronous rawDb.prepare().all() call — on Turso,
        // unwrap() returns an async handle whose query methods return
        // Promises, so `rows` bound to an unawaited Promise and the `for`
        // loop below threw "rows is not iterable". Route through the async
        // StoreAdapter surface (correct for both sqlite and turso).
        const { rows } = await adapter.executeAll<{
          rowid: number; uid: string; content: string | null; importance: number;
          t_valid: string | null; agent_id: string | null; content_hash: string | null;
          summary: string | null; topic: string | null; tags: string | null;
          project_path: string | null; t_invalid: string | null; t_created: string;
        }>(
          `SELECT n.rowid, n.uid, n.content, n.importance, n.t_valid, n.agent_id,
                  n.content_hash, n.summary, n.topic, n.tags, n.project_path,
                  n.t_invalid, n.t_created
           FROM node n
           WHERE n.kind = 'episode' AND ${validitySql}${agentSql}${filterSql}
           ORDER BY n.importance DESC, n.t_created DESC
           LIMIT ?`,
          [...validityParams, ...agentParams, ...filterParams, limit],
        );

        // BL-241: `token_budget` was accepted into the schema and silently ignored on
        // this branch (a plain SQL `LIMIT` by row count), while the query path
        // (recall.ts:602-619) trims by cumulative estimated tokens. Mirror that here:
        // rows are already capped at `limit` by the SQL above; further trim by
        // cumulative token estimate, always keeping at least one row so a single
        // oversized episode is never dropped entirely (matches recall.ts's
        // `tokenCount + tokens > token_budget && results.length > 0` guard).
        // Default 4000 matches this tool's documented schema default (see the
        // memory_recall inputSchema above) — NOT recall.ts's internal
        // DEFAULT_TOKEN_BUDGET (32000), a pre-existing, separately-flagged
        // documentation/implementation drift on the query path (see report).
        const tokenBudget = (args['token_budget'] as number | undefined) ?? 4000;
        const budgetedRows: typeof rows = [];
        let tokenCount = 0;
        for (const r of rows) {
          const text = [r.content, r.summary].filter(Boolean).join(' ');
          const tokens = estimateTokens(text);
          if (tokenCount + tokens > tokenBudget && budgetedRows.length > 0) break;
          tokenCount += tokens;
          budgetedRows.push(r);
        }

        const results = await Promise.all(budgetedRows.map(async (r) => ({
          uid: r.uid,
          content: r.content,
          score: r.importance / 10.0,
          t_valid: r.t_valid,
          scope: (args['scope'] as string | undefined) ?? 'project',
          provenance: ['importance'],
          importance: r.importance,
          content_hash: r.content_hash ?? null,
          agent_id: r.agent_id ?? null,
          // v1 enrichment fields:
          summary: r.summary ?? null,
          topic: r.topic ?? null,
          tags: parseTags(r.tags),
          project_path: r.project_path ?? null,
          is_superseded: await isSuperseded(adapter, r.rowid),
          supersedes_uid: await supersedesUidForRowid(adapter, r.rowid),
          community_uid: await communityUidForRowid(adapter, r.rowid),
        })));

        return {
          content: [{ type: 'text', text: JSON.stringify({ results, provider_call_count: 0 }) }],
        };
      }

      // Build recall filters map compatible with RecallParams.filters
      const recallFilters: Record<string, unknown> = {};
      if (filters) {
        // project_path
        const pp = filters['project_path'];
        if (pp !== undefined) recallFilters['project_path'] = pp;
        // topic
        const tf = filters['topic'];
        if (tf !== undefined) recallFilters['topic'] = tf;
        // tags
        const tg = filters['tags'];
        if (tg !== undefined) recallFilters['tags'] = tg;
        // tags_match_all
        const tma = filters['tags_match_all'];
        if (tma !== undefined) recallFilters['tags_match_all'] = tma;
        // importance_min
        const im = filters['importance_min'];
        if (im !== undefined) recallFilters['importance_min'] = im;
        // time range
        const ta = filters['t_created_after'];
        if (ta !== undefined) recallFilters['t_created_after'] = ta;
        const tb = filters['t_created_before'];
        if (tb !== undefined) recallFilters['t_created_before'] = tb;
        // kinds (BUG-MEMORY-003): opt-in override of the default ['episode']
        // candidate-kind restriction applied in recall.ts. Easiest place to
        // silently drop an accepted-looking schema field — this branch is
        // what makes it actually reach memoryRecall().
        const ki = filters['kinds'];
        if (ki !== undefined) recallFilters['kinds'] = ki;
      }

      const recallResult = await memoryRecall(adapter, (args['scope'] as string) ?? 'project', {
        query,
        agent_id: args['agent_id'] as string | undefined,
        as_of: args['as_of'] as string | undefined,
        token_budget: args['token_budget'] as number | undefined,
        depth: args['depth'] as number | undefined,
        limit,
        filters: Object.keys(recallFilters).length > 0 ? recallFilters : undefined,
      });

      // Augment each result with v1 enrichment fields
      const enrichedResults = await Promise.all(recallResult.results.map(async (r) => {
        // Fetch enrichment columns for this uid. BUG A fix: was a synchronous
        // rawDb.prepare().get() call — async StoreAdapter surface instead.
        const nodeRow = await adapter.executeGet<{
          rowid: number; summary: string | null; topic: string | null;
          tags: string | null; project_path: string | null; t_invalid: string | null;
        }>(
          `SELECT rowid, summary, topic, tags, project_path, t_invalid FROM node WHERE uid = ? LIMIT 1`,
          [r.uid],
        );

        return {
          ...r,
          summary: nodeRow?.summary ?? null,
          topic: nodeRow?.topic ?? null,
          tags: parseTags(nodeRow?.tags),
          project_path: nodeRow?.project_path ?? null,
          is_superseded: nodeRow ? await isSuperseded(adapter, nodeRow.rowid) : false,
          supersedes_uid: nodeRow ? await supersedesUidForRowid(adapter, nodeRow.rowid) : null,
          community_uid: nodeRow ? await communityUidForRowid(adapter, nodeRow.rowid) : null,
        };
      }));

      // Apply filter-level post-processing for fields not handled by the core recall.
      // The core recall path does not yet understand the enrichment filters natively,
      // so we apply them as a post-filter on the result set.
      let filteredResults = enrichedResults;
      if (filters) {
        const { sql: filterSql, params: filterParams } = buildFiltersClause(filters);
        if (filterSql) {
          // Collect the uids that pass the SQL filter. BUG A fix: was a
          // synchronous rawDb.prepare().all() call.
          const { rows: uidsRaw } = await adapter.executeAll<{ uid: string }>(
            `SELECT n.uid FROM node n WHERE n.uid IN (${enrichedResults.map(() => '?').join(',')})${filterSql}`,
            [...enrichedResults.map((r) => r.uid), ...filterParams],
          );
          const passingUids = new Set(uidsRaw.map((r) => r.uid));
          filteredResults = enrichedResults.filter((r) => passingUids.has(r.uid));
        }
      }

      // BL-391 follow-through: `degradations` is a real field on
      // RecallResponse that this handler previously dropped, leaving an MCP
      // caller unable to distinguish "the vec channel found nothing" from
      // "the vec channel never ran because the query embed timed out at
      // 3000ms". Emitted ONLY when non-empty, exactly matching recall.ts's own
      // `if (degradations.length > 0)` rule (recall.ts:1143) and the
      // RecallResponse doc comment's "absent when nothing degraded" contract —
      // so a clean recall's response shape is byte-identical to before and no
      // existing caller can break. Additive: CLAUDE.md's documented
      // `memory_recall` output gains an optional key, loses nothing.
      const degradations = recallResult.degradations ?? [];
      recordRecallDegradations(degradations);
      return {
        content: [{ type: 'text', text: JSON.stringify({
          results: filteredResults,
          provider_call_count: recallResult.provider_call_count,
          ...(degradations.length > 0 ? { degradations } : {}),
        }) }],
      };
    }

    case 'memory_search_entities': {
      // SearchEntitiesParams.entity_type is `?: string` (no `| undefined` in the
      // member type) — under exactOptionalPropertyTypes the KEY must be omitted
      // entirely when absent, not present with an explicit `undefined` value.
      const entityType = args['entity_type'] as string | undefined;
      const result = await memorySearchEntities(adapter, {
        query: args['query'] as string,
        ...(entityType !== undefined ? { entity_type: entityType } : {}),
        limit: (args['limit'] as number) ?? 10,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    }

    case 'memory_get_session_state': {
      const result = await memoryGetSessionState(adapter, args);
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    }

    case 'memory_save_session_state': {
      const result = await memorySaveSessionState(adapter, args);
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    }

    case 'memory_get_community': {
      const entityUid = args['entity_uid'] as string | undefined;
      const communityUidArg = args['community_uid'] as string | undefined;
      const level = (args['level'] as number) ?? 0;

      if (!entityUid && !communityUidArg) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ code: 'E_MISSING_INPUT', message: 'Supply entity_uid or community_uid' }) }],
        };
      }
      if (entityUid && communityUidArg) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ code: 'E_AMBIGUOUS', message: 'Supply entity_uid OR community_uid, not both' }) }],
        };
      }

      // Resolve community rowid
      let commUid: string;
      if (communityUidArg) {
        commUid = communityUidArg;
      } else {
        // BUG A fix: was a synchronous rawDb.prepare().get() call.
        const viaMemberOf = await adapter.executeGet<{ uid: string }>(
          `SELECT n2.uid FROM node n1
           JOIN edge e ON e.src = n1.rowid AND e.rel = 'MEMBER_OF' AND e.t_invalid IS NULL
           JOIN node n2 ON n2.rowid = e.dst AND n2.kind = 'community' AND n2.level = ? AND n2.t_invalid IS NULL
             AND (json_extract(n2.meta, '$.cluster_scope.kind') IS NULL
                  OR json_extract(n2.meta, '$.cluster_scope.kind') = 'global')
           WHERE n1.uid = ? AND n1.t_invalid IS NULL
           LIMIT 1`,
          [level, entityUid!],
        );
        if (!viaMemberOf) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'E_NOT_FOUND', entity_uid: entityUid }) }] };
        }
        commUid = viaMemberOf.uid;
      }

      // BUG A fix: was a synchronous rawDb.prepare().get() call.
      const commRow = await adapter.executeGet<{ rowid: number; uid: string; name: string | null; meta: string | null; t_created: string }>(
        `SELECT rowid, uid, name, meta, t_created FROM node
         WHERE uid = ? AND kind = 'community' AND t_invalid IS NULL`,
        [commUid],
      );
      if (!commRow) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ code: 'E_NOT_FOUND', ...(communityUidArg ? { community_uid: communityUidArg } : { entity_uid: entityUid }) }) }],
        };
      }

      let memberCount = 0;
      let meanIntraSim = 0;
      if (commRow.meta) {
        try {
          const m = JSON.parse(commRow.meta) as { mean_intra_sim?: number; member_count?: number };
          if (typeof m.mean_intra_sim === 'number') meanIntraSim = m.mean_intra_sim;
          if (typeof m.member_count === 'number') memberCount = m.member_count;
        } catch { /* malformed */ }
      }

      // BUG A fix: was a synchronous rawDb.prepare().all() call.
      const { rows: members } = await adapter.executeAll<{ uid: string; name: string | null; summary: string | null; topic: string | null; importance: number; t_created: string; project_path: string | null; tags: string | null }>(
        `SELECT n.uid, n.name, n.summary, n.topic, n.importance, n.t_created, n.project_path, n.tags
         FROM edge e
         JOIN node n ON n.rowid = e.src
         WHERE e.dst = ? AND e.rel = 'MEMBER_OF'
           AND e.t_invalid IS NULL AND n.t_invalid IS NULL
         ORDER BY n.importance DESC`,
        [commRow.rowid],
      );
      if (memberCount === 0) memberCount = members.length;

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            community: {
              uid: commRow.uid,
              label: commRow.name ?? commRow.uid,
              member_count: memberCount,
              mean_intra_sim: meanIntraSim,
              centroid_episode_uid: '',
              t_created: commRow.t_created,
            },
            members: members.map((m) => ({
              uid: m.uid,
              summary: m.summary ?? null,
              topic: m.topic ?? null,
              importance: m.importance,
              t_created: m.t_created,
              project_path: m.project_path ?? null,
              tags: (() => { try { return m.tags ? JSON.parse(m.tags) as string[] : []; } catch { return []; } })(),
            })),
          }),
        }],
      };
    }

    case 'memory_invalidate': {
      // InvalidateParams' t_transition/replacement_uid are `?: string` (no `| undefined`
      // in the member type) — under exactOptionalPropertyTypes the keys must be omitted
      // entirely when absent, not present with an explicit `undefined` value.
      const tTransition = args['t_transition'] as string | undefined;
      const replacementUid = args['replacement_uid'] as string | undefined;
      const wq = await WriteQueue.forPath(dbPath);
      return wq.enqueue('memory_invalidate', async (writeDb) => {
        const result = await memoryInvalidate(writeDb, {
          claim_uid: args['claim_uid'] as string,
          reason: args['reason'] as string,
          ...(tTransition !== undefined ? { t_transition: tTransition } : {}),
          ...(replacementUid !== undefined ? { replacement_uid: replacementUid } : {}),
        });
        if ('code' in result) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }] };
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
        };
      });
    }

    case 'memory_update': {
      const uid = args['uid'] as string | undefined;
      if (!uid) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'E_MISSING', message: 'uid is required' }) }] };
      }
      const wq = await WriteQueue.forPath(dbPath);
      const updateParams = {
        uid,
        content: args['content'] as string | undefined,
        summary: args['summary'] as string | undefined,
        name: args['name'] as string | undefined,
        topic: args['topic'] as string | undefined,
        project_path: args['project_path'] as string | undefined,
        tags: args['tags'] as string[] | undefined,
        importance: args['importance'] as number | undefined,
        metadata: args['metadata'] as Record<string, unknown> | undefined,
        metadata_merge: args['metadata_merge'] as 'deep' | 'replace' | undefined,
        t_occurred: args['t_occurred'] as string | undefined,
        t_valid: args['t_valid'] as string | undefined,
      };

      // SOX_SYNC_EMBED=1 kill-switch: pre-BL-189 behaviour — re-embed runs
      // inside the queue slot via the sync composition.
      if (syncEmbedEnabled()) {
        return wq.enqueue('memory_update', async (writeDb) => {
          const updateResult = await memoryUpdate(writeDb, updateParams);
          if ('code' in updateResult) {
            return {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify(updateResult) }],
            };
          }
          return {
            content: [{ type: 'text', text: JSON.stringify(updateResult) }],
          };
        });
      }

      // ── Two-phase path (DEFAULT — BL-189, mirrors memory_write): the slot
      // task is fully synchronous (columns + FTS + stale-vec delete); the
      // re-embed is scheduled off-slot AFTER the task returns (BL-154) via
      // schedulePendingEmbeds — which also records the embed-pipeline metrics
      // memory_update previously skipped (BL-191). A crashed Phase B leaves
      // the node vectorless → healMissingVectors repairs on the next tick.
      // Explicit type argument — see the identical `memory_write` widening note above.
      const updOutcome = await wq.enqueue<{ response: ToolResult; pending: PendingEmbed | null }>('memory_update', async (writeDb) => {
        const a = await memoryUpdatePhaseA(writeDb, updateParams);
        if ('code' in a) {
          return {
            response: { isError: true, content: [{ type: 'text', text: JSON.stringify(a) }] },
            pending: null as PendingEmbed | null,
          };
        }
        return {
          response: { content: [{ type: 'text', text: JSON.stringify(a.result) }] },
          pending: a.pending,
        };
      });
      schedulePhaseBAndWake(wq, updOutcome.pending ? [updOutcome.pending] : [], { useBinaryFormat: adapter.capabilities.nativeVectors, vectorDialect: await vectorDialectFor(adapter) });
      return updOutcome.response;
    }

    case 'memory_link': {
      // BL-249: memoryLinkNode is `async function` (Promise<LinkResult>) — the enqueue
      // callback MUST await it. Awaiting here does NOT nest a wq.enqueue call inside a
      // running queue task (the re-entrancy hazard write-queue.ts's header warns about);
      // it is a plain await of a non-queue async DB call, which _processNext's `await
      // result` already supports for any queue task (write-queue.ts:684-687).
      const wq = await WriteQueue.forPath(dbPath);
      return wq.enqueue('memory_link', async (writeDb) => {
        const result = await memoryLinkNode(writeDb, args);
        if (result.isError) {
          return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
        }
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
        };
      });
    }

    // ── P4 NEW TOOL HANDLERS ──────────────────────────────────────────────────

    case 'memory_topics': {
      const result = await memoryListTopics(adapter, args);
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    }

    case 'memory_list_projects': {
      const result = await memoryListProjects(adapter, args);
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    }

    case 'memory_list_entities': {
      const result = await memoryListEntities(adapter, args);
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    }

    case 'memory_entity_episodes': {
      const result = await memoryGetEntityEpisodes(adapter, args);
      if (result.code) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    }

    case 'memory_related': {
      const result = await memoryGetRelated(adapter, args);
      if (result.code) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    }

    case 'memory_supersession_chain': {
      const result = await memoryGetSupersessionChain(adapter, args);
      if (result.code) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    }

    case 'memory_near_duplicates': {
      const result = await memoryGetNearDuplicates(adapter, args);
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    }

    case 'memory_curate': {
      const wq = await WriteQueue.forPath(dbPath);
      // BL-215: reheal_stale is dispatched OUTSIDE the generic wq.enqueue('memory_curate', ...)
      // wrapper every other op uses below. Two independent reasons, both load-bearing:
      //   1. Re-entrancy (BL-154): healStaleVectors calls wq.enqueue() per row internally — the
      //      exact same shape healMissingVectors uses from the periodic tick, which the codebase
      //      only ever calls from OUTSIDE a queue task. write-queue.ts has no reentrancy guard;
      //      nesting a wq.enqueue call inside a task already running on that same queue hangs the
      //      queue forever, not just this call.
      //   2. Slot-holding: an embed pass over up to REHEAL_MAX_LIMIT rows can run from milliseconds
      //      to minutes. Wrapping it in the outer enqueue would hold the WriteQueue's single serial
      //      slot for that whole duration, fast-failing every other write behind it with E_BUSY —
      //      the exact anti-pattern the two-phase write design (embed-pipeline.ts header, BL-154)
      //      exists to prevent. curateRehealStale/healStaleVectors already do their actual mutation
      //      through short per-row wq 'apply' tasks, so this call only ever blocks the caller, never
      //      the shared slot.
      // BUG-MEMORYSERVER-EMBED-HEAL-NOOPERATOR-001: the 5 lifetime control-plane ops
      // (drain/reset_pipeline/resume/unpoison/ack_alarm) route OUTSIDE the wrapper for the
      // SAME re-entrancy reason — `drain`→drainBacklog→healMissingVectors enqueues per-row
      // apply tasks internally (nesting hangs the queue); the other four touch only
      // sox_store_meta/enrich_poison single statements and stay out for symmetry.
      // `restore_neardup` is deliberately NOT in this set. It never calls
      // wq.enqueue internally (it writes through the passed adapter's own
      // transaction, one per batch), so there is no re-entrancy hazard, and
      // routing it through the wrapper is what guarantees it cannot interleave
      // with the enrich tick while it is clearing t_invalid. The cost is that a
      // large apply holds the single serial slot for its duration — bound it
      // with `component_ids` / `batch_size` and run it in slices.
      // SR-9: `recluster_status` is a pure read (it must NOT hold the serial
      // write slot while a caller polls), so it joins the out-of-wrapper set.
      const outsideOps = new Set(['reheal_stale', 'drain', 'reset_pipeline', 'resume', 'unpoison', 'ack_alarm', 'recluster_status']);
      if (typeof args['op'] === 'string' && outsideOps.has(args['op'])) {
        const result = await memoryCurate(adapter, args, wq);
        if ('code' in result) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      return wq.enqueue('memory_curate', async (writeDb) => {
        // 503cdc2b: `dbPath` is threaded through so backfill_invalidation_reason
        // can take its mandatory verified backup of THIS store before applying.
        // backupStore opens its own read-only adapter and never enqueues, so
        // running it inside this task carries no BL-154 re-entrancy hazard.
        const result = await memoryCurate(writeDb, args, undefined, { dbPath });
        if ('code' in result) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }] };
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
        };
      });
    }

    // ── SR-7: claim surface ────────────────────────────────────────────────────
    case 'memory_claim_upsert': {
      // A claim is a WRITE (it mutates node.meta) — route it through the queue
      // like every other write. memoryClaimUpsert never enqueues internally
      // (BL-154 re-entrancy safe): it writes through the passed adapter's own
      // IMMEDIATE transaction, whose conditional UPDATE is the cross-process CAS.
      const uid = args['uid'];
      const caller = args['caller'];
      if (typeof uid !== 'string' || uid.length === 0 || typeof caller !== 'string' || caller.length === 0) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'E_INVALID', message: 'uid and caller are required' }) }],
        };
      }
      const rawPatch = args['patch'];
      const patch =
        rawPatch !== null && typeof rawPatch === 'object' && !Array.isArray(rawPatch)
          ? (rawPatch as { metadata?: Record<string, unknown> })
          : undefined;
      const wq = await WriteQueue.forPath(dbPath);
      const result = await wq.enqueue('memory_claim_upsert', async (writeDb) =>
        memoryClaimUpsert(writeDb, { uid, caller, ...(patch !== undefined ? { patch } : {}) }),
      );
      if (!result.ok) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'memory_claim_get': {
      const uid = args['uid'];
      if (typeof uid !== 'string' || uid.length === 0) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'E_INVALID', message: 'uid is required' }) }],
        };
      }
      const result = await memoryClaimGet(adapter, uid);
      if (!result.ok) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'memory_claim_list': {
      const caller = typeof args['caller'] === 'string' && args['caller'].length > 0 ? args['caller'] : undefined;
      const result = await memoryClaimList(adapter, caller !== undefined ? { caller } : {});
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    // ── D-C: knowledge layer (claim/outcome/back + open facets) ─────────────────
    case 'memory_claim_assert': {
      const text = args['text'];
      const facet = args['facet'];
      const projectPath = args['project_path'];
      const assertedBy = args['asserted_by'];
      const expRaw = args['expectation'];
      const exp =
        expRaw !== null && typeof expRaw === 'object' && !Array.isArray(expRaw)
          ? (expRaw as { expected_outcome?: unknown; confidence?: unknown })
          : null;
      if (
        typeof text !== 'string' || typeof facet !== 'string' ||
        typeof projectPath !== 'string' || typeof assertedBy !== 'string' ||
        exp === null || typeof exp.expected_outcome !== 'string' ||
        (exp.confidence !== 'low' && exp.confidence !== 'medium' && exp.confidence !== 'high')
      ) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'E_INVALID', message: 'text, facet, project_path, asserted_by and a valid expectation are required' }) }] };
      }
      const wq = await WriteQueue.forPath(dbPath);
      const result = await wq.enqueue('memory_claim_assert', async (writeDb) =>
        memoryClaimAssert(writeDb, {
          text, facet, project_path: projectPath, asserted_by: assertedBy,
          expectation: {
            expected_outcome: exp.expected_outcome as string,
            confidence: exp.confidence as 'low' | 'medium' | 'high',
          },
        }),
      );
      if (!result.ok) return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }] };
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'memory_outcome_append': {
      const claimUid = args['claim_uid'];
      const independence = args['independence'];
      if (
        typeof claimUid !== 'string' || claimUid.length === 0 ||
        typeof args['observed_result'] !== 'string' ||
        typeof args['observed_by'] !== 'string' || typeof args['method'] !== 'string' ||
        (independence !== 'self' && independence !== 'independent')
      ) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'E_INVALID', message: 'claim_uid, observed_result, observed_by, method and independence (self|independent) are required' }) }] };
      }
      const wq = await WriteQueue.forPath(dbPath);
      const result = await wq.enqueue('memory_outcome_append', async (writeDb) =>
        memoryOutcomeAppend(writeDb, {
          claim_uid: claimUid,
          observed_result: args['observed_result'] as string,
          observed_by: args['observed_by'] as string,
          method: args['method'] as string,
          independence,
          ...(typeof args['observed_at'] === 'string' ? { observed_at: args['observed_at'] as string } : {}),
          ...(typeof args['client_request_id'] === 'string' ? { client_request_id: args['client_request_id'] as string } : {}),
        }),
      );
      if (!result.ok) return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }] };
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'memory_back': {
      const uid = args['uid'];
      if (typeof uid !== 'string' || uid.length === 0) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'E_INVALID', message: 'uid is required' }) }] };
      }
      const result = await memoryBack(adapter, uid);
      if (!result.ok) return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }] };
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'memory_facet_admit': {
      const facet = args['facet'];
      const term = args['term'];
      const definition = args['definition'];
      if (typeof facet !== 'string' || typeof term !== 'string' || typeof definition !== 'string') {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'E_INVALID', message: 'facet, term and definition are required' }) }] };
      }
      const origin = typeof args['origin'] === 'string' ? (args['origin'] as string) : '';
      const wq = await WriteQueue.forPath(dbPath);
      try {
        const result = await wq.enqueue('memory_facet_admit', async (writeDb) =>
          memoryFacetAdmit(writeDb, { facet, term, definition, origin }),
        );
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err) {
        const e = err as { code?: string; message?: string };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, code: e.code ?? 'E_FACET', message: e.message ?? String(err) }) }] };
      }
    }

    case 'memory_facet_promote': {
      const termId = args['term_id'];
      if (typeof termId !== 'string' || termId.length === 0) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'E_INVALID', message: 'term_id is required' }) }] };
      }
      const wq = await WriteQueue.forPath(dbPath);
      try {
        const result = await wq.enqueue('memory_facet_promote', async (writeDb) =>
          memoryFacetPromote(writeDb, { term_id: termId }),
        );
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err) {
        const e = err as { code?: string; message?: string };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, code: e.code ?? 'E_FACET', message: e.message ?? String(err) }) }] };
      }
    }

    case 'memory_facet_list': {
      const facet = typeof args['facet'] === 'string' && args['facet'].length > 0 ? (args['facet'] as string) : undefined;
      const result = await memoryFacetList(adapter, facet !== undefined ? { facet } : {});
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'memory_stats': {
      const result = await memoryGetStats(adapter, args, TOOL_NAMES);
      // BL-334: `memory_stats` is the health/coverage read and is what a CI gate
      // calls. Coverage percentages computed over a store whose indexes are
      // damaged are not merely incomplete, they are misleading — so the
      // integrity verdict travels WITH them rather than only on memory_ping.
      // Additive (HF-3): never rename or remove existing stats fields.
      // Read from `_adapter_meta`, not the in-process registry — see the
      // memory_ping call site for why that registry cannot be read from here.
      const persistedStats = await readIntegrityResult(adapter);
      const integrityView = summarizeIntegrityForStatus(
        persistedStats?.result ?? null,
        persistedStats?.runAtMs ?? null,
      );
      const withIntegrity = {
        ...result,
        integrity: integrityView,
        integrity_headline: integrityHeadline(integrityView),
      };
      // BL-401 gap 3: expose the substrate's self-check the same way
      // `integrity` above is exposed — additive, never overwrites an existing
      // field, and best-effort (a telemetry read must never break the stats
      // call a CI gate depends on). Pure in-memory read, zero I/O.
      let telemetrySelfCheckResult: ReturnType<typeof telemetrySelfCheck> | null;
      try {
        telemetrySelfCheckResult = telemetrySelfCheck();
      } catch {
        telemetrySelfCheckResult = null;
      }
      const withTelemetry = {
        ...withIntegrity,
        telemetry_self_check: telemetrySelfCheckResult,
      };
      // BL-441: expose the registered ontology vocabulary — the same additive,
      // best-effort pattern as integrity/telemetry_self_check above.
      const withOntology = {
        ...withTelemetry,
        ontology: getOntologySnapshot(),
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(withOntology) }],
      };
    }

    default:
      return {
        isError: true,
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
      };
  }
}

const registeredTools = TOOLS.map((tool) =>
  defineTool({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    handler: (_args, _ctx) => handleToolCall(tool.name, _args),
  }),
);

// ── BL-162: in-process periodic batch-enrichment loop ─────────────────────────
//
// ADR-0007 single-writer architecture: memory-server IS the writer process, and
// batch enrichment (clustering, auto-links, importance, topic backfill) runs
// entirely in-process — there is no separate daemon process and nothing to probe
// or nudge. This periodic loop is the sole batch-enrichment driver (write-time
// enrichment, e.g. tags/topic/near-dup, already runs synchronously in memoryWrite
// via enrichOnWrite; this loop handles the O(n) incremental clustering pass that
// would otherwise only run on the next write).
//
// The loop uses incremental clustering (no full O(n²) pass) to keep each pass
// fast. A full re-cluster is available on demand via memory_curate recluster.
//
// The loop is debounced: if a pass is already running (blocking the event loop
// via synchronous better-sqlite3), the timer fires after it completes naturally.
//
// This loop iterates over ALL open DB connections in dbCache so enrichment runs
// for every db_path that has been actively used this session.

const PERIODIC_ENRICH_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes between passes

// ── BL-382: drain constants, re-derived from the CURRENT embed cost ───────────
//
// The 5-minute interval and the 500-row heal window were both sized when an
// embed cost ~6.9s (BL-331 defect 1: every sox launchd unit ran at ProcessType
// Background / pri 4). At that price a 500-row window is ~57 minutes of work and
// batching hard on a slow cadence was the only sane design. After the fix the
// live p50 is 580ms (n=701, backend pid 69947, contended) and the design is
// inverted — measured over that backend's 1209s life:
//
//   embed wall time  482s (39.9% of span)      throughput over span   0.58/s
//   idle gaps >5s    467s (38.6% of span)      throughput in-embed    1.45/s
//
// i.e. 2.5x of the BL-331 recovery was being given back to scheduling idle. The
// 445s gap decomposed with no residual: 145s of runBatchEnrich + the 300s timer.
//
// So the drain gets its own loop (below) rather than riding the enrich tick, and
// these numbers follow from the measured cost rather than the old one:

/** Re-arm delay after a pass that left work behind. Deliberately NOT zero: it
 *  keeps the loop a chain of macrotasks instead of a spin, and leaves air for
 *  foreground reads (BL-345 — measured at 425ms p50 under a 99.9%-CPU heal, the
 *  number this must not regress). */
const DEFAULT_DRAIN_IDLE_MS = 250;
/** Re-arm delay after a pass that found nothing. Costs one indexed COUNT per
 *  period. This is the floor BL-382 requires be kept: it catches work enqueued
 *  by paths that do not wake, and it is the post-restart recovery path. */
const DEFAULT_DRAIN_FLOOR_MS = 30_000;
/** Debounce window for wakeDrain(). N rapid writes inside one window arm exactly
 *  one pass — the coalescing requirement. */
const DEFAULT_DRAIN_WAKE_DEBOUNCE_MS = 250;
/** Rows per drain pass. Was 500, which at 580ms/embed is ~290s of work — so the
 *  240s SOX_EMBED_HEAL_TIME_BUDGET_MS ALWAYS fired and the truncated remainder
 *  of the scan was wasted (observed: "TIME BUDGET EXCEEDED (417 healed, 83
 *  remaining of 500)" on two consecutive ticks). 64 rows is ~37s, comfortably
 *  inside the budget, so a pass completes its window instead of being cut. */
const DEFAULT_DRAIN_BATCH = 64;

function envMs(key: string, fallback: number): number {
  const n = Number(process.env[key]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
const drainIdleMs = () => envMs('SOX_EMBED_DRAIN_IDLE_MS', DEFAULT_DRAIN_IDLE_MS);
const drainFloorMs = () => envMs('SOX_EMBED_DRAIN_FLOOR_MS', DEFAULT_DRAIN_FLOOR_MS);
const drainWakeDebounceMs = () => envMs('SOX_EMBED_DRAIN_WAKE_DEBOUNCE_MS', DEFAULT_DRAIN_WAKE_DEBOUNCE_MS);
const drainBatchLimit = () => envMs('SOX_EMBED_DRAIN_BATCH', DEFAULT_DRAIN_BATCH);
/** BL-348: hard wall-clock budget for the isolated cluster/enrich child
 *  process. A hung child is SIGTERM'd (then SIGKILL'd) at this bound and the
 *  tick moves on — never blocks the parent, never waits indefinitely. */
const DEFAULT_ENRICH_ISOLATION_TIMEOUT_MS = 120_000;
const enrichIsolationTimeoutMs = () => envMs('SOX_ENRICH_ISOLATION_TIMEOUT_MS', DEFAULT_ENRICH_ISOLATION_TIMEOUT_MS);

// BL-413 follow-on (recluster timeout, 2026-08-04): FULL passes get their own,
// larger budget. A full pass (pending memory_curate recluster trigger) is
// intrinsically heavy — O(n²) clustering over the whole corpus + full-corpus
// importance + autolink + materializeClusters (438 communities / 3,591 edges
// measured) — and at launchd service priority with WAL-write contention against
// the parent it exceeded the 120s incremental budget live (enrich.pass.failed
// error:timeout, tick_seq=8, 2026-08-04T00:49:48Z) even though the same pass
// measures 62.6s on a copy at terminal priority. Full passes are rare and
// operator-initiated, so a long budget converts no fast-fail into a slow one
// (the BL-413 warning applied to the INCREMENTAL tick, which keeps the 120s
// default). Env-overridable via SOX_ENRICH_FULL_TIMEOUT_MS.
const DEFAULT_ENRICH_FULL_TIMEOUT_MS = 600_000;
const enrichFullTimeoutMs = () => envMs('SOX_ENRICH_FULL_TIMEOUT_MS', DEFAULT_ENRICH_FULL_TIMEOUT_MS);

/**
 * 0c9c76b4 AC14: the cluster step's wall-clock budget, derived from the ACTUAL
 * child timeout (90%) so it can abandon cleanly before the SIGTERM instead of
 * trusting a constant that drifts from the env-tunable timeout. At the default
 * 600 s this is 540 s, memory-core's `DEFAULT_FULL_PASS_BUDGET_MS`.
 */
export const fullPassClusterBudgetMs = (): number => Math.floor(enrichFullTimeoutMs() * 0.9);

/** Lease on a claimed recluster job: the child's wall-clock timeout plus the
 *  SIGTERM→SIGKILL grace and a margin, so a live owner never loses its claim and
 *  a dead one is reaped promptly (90ba140a AC-B3). */
export const reclusterLeaseMs = (): number => enrichFullTimeoutMs() + 90_000;

// ── Queue-drain health SLO (BL-172 follow-on) ─────────────────────────────────
//
// "HEALTHY" must require workload progress, not just RPC liveness: memory_ping
// answered ok:true for 27h while the enrichment outbox was dead. The ping store
// block now carries a structured enrichment verdict so a stalled outbox is
// machine-visible without SQL forensics. Additive fields only (HF-3 rule).
//
// Stall threshold: 3× the in-process consumer tick (FALLBACK_ENRICH_INTERVAL_MS,
// 5 min) = 15 min by default — a pending trigger row older than that means the
// consumer has missed ≥3 ticks. Env-overridable via SOX_ENRICH_STALL_THRESHOLD_MS.

export interface EnrichmentHealth {
  state: 'idle' | 'ok' | 'stalled';
  oldest_pending_at: string | null;
  last_done_at: string | null;
  stall_threshold_ms: number;
  /** Additive (two-phase write, 2026-07-04): Phase-B embed backlog folded into
   *  the verdict. Absent when the caller did not supply backlog stats. */
  embed_backlog?: number;
  embed_backlog_oldest_at?: string | null;
}

/** Resolve the stall threshold (env override → default 3× consumer tick). */
export function enrichStallThresholdMs(): number {
  const raw = process.env.SOX_ENRICH_STALL_THRESHOLD_MS;
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 3 * PERIODIC_ENRICH_INTERVAL_MS;
}

/**
 * Compute the enrichment-consumption health verdict. Pure — exported for tests.
 *   idle    — queue empty AND no embed backlog (nothing pending).
 *   ok      — pending work, all of it younger than the stall threshold.
 *   stalled — pending work older than the threshold: a consumer is not draining.
 *
 * The optional `embedBacklog` (two-phase write, 2026-07-04) folds Phase-B
 * health into the same verdict: live episodes missing their vec_node row are
 * pending work for the Phase-B pipeline/heal, aged by the oldest episode's
 * t_created against the same stall threshold. A dead Phase-B pipeline
 * therefore reads `stalled`, never silent ([inv:list-never-lies]).
 */
export function computeEnrichmentHealth(
  queueDepth: number,
  oldestPendingAt: string | null,
  lastDoneAt: string | null,
  nowMs: number,
  embedBacklog?: { count: number; oldest_created_at: string | null },
): EnrichmentHealth {
  const stallThresholdMs = enrichStallThresholdMs();

  /** Verdict for one pending-work channel: ok when fresh, stalled when the
   *  oldest item exceeds the threshold or carries an unparseable timestamp. */
  const channelState = (oldestAt: string | null): 'ok' | 'stalled' => {
    const oldestMs = oldestAt === null ? NaN : Date.parse(oldestAt);
    // An unparseable/absent timestamp with pending rows is itself suspicious —
    // treat as stalled rather than silently ok ([inv:list-never-lies]).
    return !Number.isFinite(oldestMs) || nowMs - oldestMs > stallThresholdMs ? 'stalled' : 'ok';
  };

  let state: EnrichmentHealth['state'] = 'idle';
  if (queueDepth > 0) state = channelState(oldestPendingAt);
  if (embedBacklog !== undefined && embedBacklog.count > 0) {
    const embedState = channelState(embedBacklog.oldest_created_at);
    // Worst-of: stalled dominates; otherwise pending work means at least ok.
    if (embedState === 'stalled' || state === 'stalled') state = 'stalled';
    else state = 'ok';
  }

  return {
    state,
    oldest_pending_at: oldestPendingAt,
    last_done_at: lastDoneAt,
    stall_threshold_ms: stallThresholdMs,
    ...(embedBacklog !== undefined
      ? {
          embed_backlog: embedBacklog.count,
          embed_backlog_oldest_at: embedBacklog.oldest_created_at,
        }
      : {}),
  };
}

// BL-172: organizer_queue ops that are TRIGGERS for a batch-enrich pass. memoryd
// marks these done after a successful runBatchEnrich; the in-process fallback must
// do the same or (with the daemon intentionally absent per ADR-0007) the queue
// grows unbounded and memory_ping's queue_depth lies forever. 'decay'/'reindex'
// are real work items the fallback does NOT perform — they are left open.
const ENRICH_TRIGGER_OPS = ['ingest', 'enrich', 'extract', 'link', 'consolidate'] as const;

/**
 * BL-172: complete the open batch-enrich TRIGGER rows in organizer_queue after a
 * successful runBatchEnrich pass, mirroring memoryd's drain semantics
 * (claim → pass → done-on-success-only). Only rows with seq <= `maxSeq` (captured
 * BEFORE the pass) are completed, so a row enqueued after the pass snapshot is
 * never marked done by work that predates it. Returns the number of completed rows.
 * Exported for the BL-172 regression test. Async (StoreAdapter).
 */
export async function completeEnrichTriggerRows(adapter: StoreAdapter, maxSeq: number): Promise<number> {
  if (maxSeq <= 0) return 0;
  const placeholders = ENRICH_TRIGGER_OPS.map(() => '?').join(',');
  const now = new Date().toISOString();
  const res = await adapter.executeRun(
    `UPDATE organizer_queue
       SET claimed_at = COALESCE(claimed_at, ?),
           done_at = ?,
           attempts = attempts + 1
     WHERE done_at IS NULL AND seq <= ? AND op IN (${placeholders})`,
    [now, now, maxSeq, ...ENRICH_TRIGGER_OPS],
  );
  return res.rowsAffected;
}

/** BL-172: max open trigger-row seq — the pre-pass snapshot boundary. Async (StoreAdapter). */
export async function maxOpenEnrichTriggerSeq(adapter: StoreAdapter): Promise<number> {
  const placeholders = ENRICH_TRIGGER_OPS.map(() => '?').join(',');
  const row = await adapter.executeGet<{ m: number }>(
    `SELECT COALESCE(MAX(seq), 0) AS m FROM organizer_queue
     WHERE done_at IS NULL AND op IN (${placeholders})`,
    [...ENRICH_TRIGGER_OPS],
  );
  return row?.m ?? 0;
}

/**
 * 64250247: parent-side ledger hook for the isolated enrich child. A full pass
 * whose child is killed on timeout or crashes never runs its own `catch`, so
 * `cluster.last_full_pass` would keep the previous attempt's `ok`. This records
 * the loss as `failed` (the last good tau is preserved). Incremental passes do
 * not own the full-pass ledger and are ignored. A ledger-write failure is traced
 * and never thrown — the isolation boundary must keep returning its result.
 */
export function enrichChildLostHooks(adapter: StoreAdapter): EnrichIsolationHooks {
  return {
    onChildLost: async (info) => {
      if (!info.fullPass) return;
      try {
        await recordClusterPassKilled(adapter, {
          startedAtMs: info.startedAtMs,
          detail: `killed:${info.detail}`,
        });
      } catch (err) {
        log.error('enrich.child.lost_ledger_failed', {
          db_path: info.dbPath,
          cause: info.cause,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  };
}

/**
 * Run one enrichment tick against a single DB. Exported for tests.
 *
 * Order of operations:
 *   1. Phase-B heal (healMissingVectors) — re-embed live episodes whose vec row
 *      never landed (crash/kill between write Phase A and Phase B). Runs FIRST
 *      so freshly-healed vectors participate in this pass's clustering. The
 *      heal embeds off-slot and applies through the WriteQueue as short tasks;
 *      this function is only ever called from an interval callback / test —
 *      never from inside a queue task (BL-154).
 *   2. BL-348: clustering/importance/auto-link (`runBatchEnrich`) runs in an
 *      ISOLATED CHILD PROCESS (`runEnrichIsolated`), never in-process. A throw,
 *      hang, or crash inside it can never block this process's event loop and
 *      can never touch a written vector — there is no shared connection, no
 *      shared promise chain. `ok: false` is a normal, non-fatal outcome here:
 *      it is logged and the tick moves on, exactly like a heal failure always
 *      has. Do NOT re-inline `runBatchEnrich(adapter, ...)` on this path —
 *      that is the exact defect BL-348 exists to remove (see
 *      `enrich-process-host.ts` for why in-process execution is unsafe).
 *   3. BL-172 drain: snapshot the open trigger rows this pass will satisfy, run
 *      the pass, then complete them through the async StoreAdapter — ONLY on a
 *      successful isolated pass; a failed pass must not falsely report
 *      trigger rows as done.
 *   4. BL-186: if a full-pass `enrich` row (memory_curate recluster) is pending
 *      INSIDE the snapshot window, the pass runs with incrementalCluster:false
 *      — the honest fulfilment of `{enqueued: true}`. A full-pass row enqueued
 *      after the snapshot stays open and drives the next tick.
 *
 * @param adapter Open StoreAdapter (works on both SqliteAdapter sync and
 *                TursoAdapter async — the previous unwrap-then-call-sync-pattern
 *                was Turso-incompatible because Turso's prepare().get() returns
 *                a Promise, not a synchronous value).
 */
export async function runEnrichPassOnDb(
  adapter: StoreAdapter,
  dbPath: string,
  opts: { acquireHealSlot?: boolean; /** Test seam for the full-pass retry clock. */ nowMs?: () => number } = {},
): Promise<{
  queue_completed: number;
  full_pass: boolean;
  healed: number;
  heal_failed: number;
  heal_skipped: boolean;
  cluster_ok: boolean;
  cluster_error?: string;
}> {
  // Logging follow-on (2026-07-30, from the embed-backfill-stampede incident):
  // a frozen backlog with embeds_completed climbing was the exact signature
  // of the bug, and it took six agents to diagnose because backlog_before/
  // backlog_after were never logged side by side. Cheap (embedBacklogStats is
  // a single indexed COUNT(*) scan) — safe to call twice per pass.
  const backlogBefore = (await embedBacklogStats(adapter)).count;

  // BL-382: the heal here is now a BACKSTOP, not the drain. The dedicated drain
  // loop below normally keeps the backlog at zero, so this scan usually returns
  // nothing. It keeps the same bounded window as the drain — the old default of
  // 500 rows is ~290s of embedding at the measured 580ms p50, which is what made
  // a single enrich tick take 385s (240s of it heal, cut off by the time budget
  // with 83 rows of the window unprocessed).
  //
  // BL-348: this is now the ONLY thing the background slot guards on the
  // enrich-tick side (narrowed from the whole tick, which used to also hold
  // the slot across the entire in-process runBatchEnrich call). It still
  // needs the slot because it runs the SAME `NOT EXISTS vec_node` scan the
  // drain runs — two concurrent scans over that window is the BL-346
  // stampede, unrelated to clustering isolation and not fixed by moving
  // clustering off-process.
  //
  // `acquireHealSlot` defaults true (real production/guarded-tick behaviour).
  // enrich-reentrancy.spec.ts passes false deliberately: that suite proves
  // the REENTRANCY GUARD (`_enrichPassInFlight`) in isolation by calling the
  // raw, unguarded `runPeriodicEnrichPass()` concurrently with itself — a
  // DIFFERENT hazard than the cross-loop (drain vs enrich) exclusion this
  // slot exists for, already covered by drain-wake.spec.ts. Taking the slot
  // unconditionally here would make even the deliberately-unguarded raw path
  // slot-exclusive, which defeats that suite's ability to reproduce the race
  // it exists to prove.
  //
  // BL-474 (2026-08-07): this used to be a BLOCKING acquire — a write-driven
  // enrich tick would queue behind whatever hold the drain chain already had
  // on `_bgSlot`, bounded only by `embedHealTimeBudgetMs()` (240s default),
  // not by the drain's own 30s re-arm floor; measured live holds up to ~12.5s.
  // Since both sides run the exact same idempotent scan (`healMissingVectors`
  // — a row that already has a `vec_node` entry is a no-op `exists`/`gone`
  // outcome, never a conflict), the exclusion is a duplicate-work guard, not
  // a data-safety guard, so there is nothing to lose by yielding instead of
  // waiting: whichever side already holds the slot is actively doing the SAME
  // work this backstop exists to catch. `withBackgroundSlotOrSkip` tries once
  // and, if busy, returns `{ acquired: false }` immediately (single-digit ms)
  // instead of joining the FIFO queue — the drain's own pass (or the next
  // enrich tick) picks up any remainder.
  const wq = await WriteQueue.forPath(dbPath);
  const acquireHealSlot = opts.acquireHealSlot ?? true;
  const heal = acquireHealSlot
    ? await (async (): Promise<HealResult> => {
        const attempt = await withBackgroundSlotOrSkip('enrich-heal', () =>
          healMissingVectors(adapter, wq, { limit: drainBatchLimit() }),
        );
        if (attempt.acquired) return attempt.result;
        // BL-474: the drain chain holds the slot — it is actively doing the
        // SAME heal work this backstop exists to catch, so skipping here
        // loses nothing (the drain's own pass will finish it) and costs
        // nothing (this backstop is not this tick's only path to a healed
        // vector; the next tick, or the drain's own re-arm, retries).
        return {
          scanned: 0, healed: 0, exists: 0, gone: 0, failed: 0,
          poisoned_skipped: 0,
          time_budget_exceeded: false, skipped: true,
        };
      })()
    : await healMissingVectors(adapter, wq, { limit: drainBatchLimit() });

  let maxSeq = await maxOpenEnrichTriggerSeq(adapter);
  let fullPass = await hasPendingFullEnrich(adapter, maxSeq);
  // 0c9c76b4 AC12/AC13: a requested full pass that already failed is not
  // re-forked until its backoff window passes. Inside the window this tick runs
  // incremental over a snapshot that stops below the full row (see
  // fullPassRetryGate), leaving the row and its job open.
  const nowMs = (opts.nowMs ?? Date.now)();
  let fullSeq = 0;
  if (fullPass) {
    const gate = await fullPassRetryGate(adapter, dbPath, maxSeq, nowMs);
    fullSeq = gate.fullSeq;
    if (gate.deferred) {
      fullPass = false;
      maxSeq = gate.windowMaxSeq;
      log.info('enrich.full_pass.backoff_deferred', { db_path: dbPath, full_seq: gate.fullSeq });
    }
  }
  // 90ba140a AC-B3: STORE-level single-flight. Every server on this store runs
  // this tick, and `liveChildrenByDb` only sees children of THIS process, so the
  // right to fork the full pass is a compare-and-set on the job row (see
  // recluster-job.ts). A tick that loses the claim — another process holds the
  // job, or its retry backoff (recorded on the row) has not elapsed — runs
  // incremental over a window that stops below the full row, exactly like the
  // in-process backoff deferral above, so it can never settle that job.
  if (fullPass) {
    const claim = await claimGlobalReclusterJobs(adapter, {
      maxSeq,
      owner: RECLUSTER_OWNER,
      leaseMs: reclusterLeaseMs(),
      nowMs,
    });
    if (!claim.proceed) {
      fullPass = false;
      maxSeq = Math.max(0, claim.lowestOpenFullSeq - 1);
      log.info('enrich.full_pass.single_flight_deferred', {
        db_path: dbPath,
        blocked: claim.blocked,
        full_seq: fullSeq,
      });
    }
  }

  // BL-348: isolated child process — see runEnrichIsolated's own doc for why
  // this never throws/rejects, even when the child crashes or times out.
  // BL-413 follow-on: a pending full-enrich trigger (memory_curate recluster)
  // gets the full-pass budget; routine incremental ticks keep the 120s default.
  // BL-465121ca / e85abe84: an idle tick (no open trigger, store unchanged since
  // an idle pass) skips the fork entirely, so the child never opens the store.
  // The forced-pass cap in enrich-isolation.ts still runs a real pass regularly.
  const maxNodeRowid = (await adapter.executeGet<{ m: number }>('SELECT COALESCE(MAX(rowid), 0) AS m FROM node'))?.m ?? 0;
  const isolated = await runEnrichIsolatedGated(
    dbPath,
    fullPass
      ? { incrementalCluster: false, clusterBudgetMs: fullPassClusterBudgetMs() }
      : { incrementalCluster: true },
    { hasOpenTriggers: fullPass || maxSeq > 0, fingerprint: `${maxNodeRowid}|${backlogBefore}` },
    fullPass ? enrichFullTimeoutMs() : enrichIsolationTimeoutMs(),
    undefined,
    enrichChildLostHooks(adapter),
  );

  // BL-496: lift the child's admission stats into the PARENT's per-store
  // registry before the child's result goes out of scope. The child exits
  // after every pass, so this hand-off is the only thing that lets
  // memory_ping report why episodes are not clustering.
  if (isolated.ok && isolated.result.cluster_admission) {
    recordClusterPassAdmission(dbPath, isolated.result.cluster_admission);
  }

  // 0c9c76b4 AC12/AC13: fold a requested full pass's outcome into the bounded
  // retry state. A failed child schedules the next attempt (exponential from
  // 15 min, capped) and, after FULL_PASS_MAX_ATTEMPTS, gives the request up:
  // its trigger row is completed below so it can never re-fork on its own.
  let childFailure: { error: string; timedOut: boolean; attempts: number; nextRetryAt: string | null } | null = null;
  let giveUp = false;
  if (fullPass) {
    const retryKey = fullPassAlarmKey(dbPath);
    if (isolated.ok) {
      fullPassRetryByDb.delete(retryKey);
    } else {
      // 90ba140a AC-B3: attempts live on the job row too, so a failure that
      // bounces between servers still counts toward give-up.
      const rowAttempts = (await readOpenReclusterJob(adapter))?.attempts ?? 0;
      const attempts = Math.max(fullPassRetryByDb.get(retryKey)?.attempts ?? 0, rowAttempts) + 1;
      giveUp = attempts >= FULL_PASS_MAX_ATTEMPTS;
      const nextAttemptAtMs = nowMs + fullPassRetryDelayMs(attempts);
      if (giveUp) fullPassRetryByDb.delete(retryKey);
      else fullPassRetryByDb.set(retryKey, { attempts, nextAttemptAtMs, fullSeq });
      childFailure = {
        error: isolated.error ?? 'unknown',
        timedOut: isolated.error === 'timeout',
        attempts,
        nextRetryAt: giveUp ? null : new Date(nextAttemptAtMs).toISOString(),
      };
      log.warn('enrich.full_pass.child_failed', {
        db_path: dbPath,
        error: childFailure.error,
        timed_out: childFailure.timedOut,
        attempts,
        give_up: giveUp,
        next_retry_at: childFailure.nextRetryAt,
      });
    }
  }

  const queueCompleted = isolated.ok || giveUp ? await completeEnrichTriggerRows(adapter, maxSeq) : 0;

  // SR-9: settle any observable recluster jobs this pass covered. The snapshot
  // discipline mirrors completeEnrichTriggerRows — only jobs whose trigger row
  // was inside the pre-pass window (seq <= maxSeq) are settled. A successful
  // pass completes them with the store's resulting partition; a failed pass
  // marks them `failed` (terminal) with the error, so a caller is never left
  // polling a request whose pass errored. Idempotent and additive: a store with
  // no recluster jobs is a no-op. Bookkeeping only — never fails the tick.
  //
  // M1: `isolated.ok` is NOT sufficient for `completed`. The isolated child can
  // finish cleanly while its cluster STEP was skipped (`cluster_pass_skipped` —
  // the mixed-model / incremental-no-neighbour guard in enrich-batch.ts), which
  // leaves the partition byte-for-byte unchanged. Settling that `completed` told
  // a caller a reorganisation had happened when none had. Report `skipped` +
  // the child's reason, and let `recluster_status` distinguish it; only the
  // skipped case is downgraded — a genuinely failed pass still settles `failed`.
  try {
    // 0c9c76b4 AC7/AC8: a degraded requested full pass settles `skipped` with
    // the structured reason/episodeCount/cap (never `completed`) and drives the
    // memory_ping alarm.
    const degraded = isolated.ok ? isolated.result.cluster_degraded : undefined;
    recordFullPassOutcome(
      dbPath,
      fullPass,
      isolated.ok
        ? {
            ok: true,
            ...(degraded ? { degraded } : {}),
            skipped: isolated.result.cluster_pass_skipped === true,
          }
        : { ok: false, ...(childFailure ? { childFailure } : {}) },
      new Date(nowMs).toISOString(),
    );
    // A requested full pass whose child failed but still has retries left keeps
    // its jobs `pending`: the request is neither done nor lost. Exhaustion (and
    // every non-full failure) settles `failed` as before.
    const retryPending = childFailure !== null && !giveUp;
    const settleOutcome: ReclusterSettleOutcome = !isolated.ok
      ? {
          ok: false,
          error: giveUp
            ? `full pass child failed ${childFailure?.attempts} times (last: ${isolated.error ?? 'unknown'}); gave up. Request recluster again to retry`
            : (isolated.error ?? 'unknown'),
          kind: 'child_failed',
        }
      : degraded
        ? { ok: false, skipped: true, reason: describeClusterDegradation(degraded), kind: degraded.reason }
        : isolated.result.cluster_pass_skipped
          ? { ok: false, skipped: true, reason: isolated.result.cluster_skip_reason ?? 'cluster pass skipped', kind: 'cluster_skipped' }
          : { ok: true };
    if (!retryPending) {
      await settleReclusterJobs(adapter, maxSeq, settleOutcome);
    } else {
      // Hand the job back WITH its attempt count and next-attempt time on the
      // row, so the backoff binds every server on the store.
      await releaseGlobalReclusterJobs(adapter, maxSeq, {
        owner: RECLUSTER_OWNER,
        attempts: childFailure?.attempts ?? 1,
        nextRetryAt: childFailure?.nextRetryAt ?? null,
        error: isolated.ok ? 'unknown' : (isolated.error ?? 'unknown'),
        nowMs,
      });
    }
  } catch (err) {
    log.error('enrich.recluster_job.settle_failed', {
      db_path: dbPath,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const backlogAfter = (await embedBacklogStats(adapter)).count;

  if (isolated.ok) {
    const result = isolated.result;
    // BL-413 follow-on: durable sink, not console.error — the pre-fix stderr
    // lines never reached the JSONL, which made the 22.5h enrich stall
    // invisible to telemetry-based triage.
    log.info('enrich.pass.finish', {
      db_path: dbPath,
      communities_upserted: result.communities_upserted,
      cluster_incremental_joined: result.incremental_joined,
      // BL-328/PKT-30: the τ this partition was ACTUALLY produced at, and why.
      // The child has always returned these; this line used to drop them, so
      // the only durable evidence a pass left behind was a cluster count —
      // identical whether calibration ran and chose the floor or never ran at
      // all. That ambiguity cost three sessions on 2026-08-05, when a genuine
      // calibrated full pass (τ=0.87, reason 'floor', projected mean degree
      // 1.98977 of a 2.0 budget) was read as "calibration is inert in
      // production" because its log line said nothing either way.
      //
      // `?? null` rather than omission, deliberately: an ABSENT field is
      // indistinguishable from "not instrumented" (the BL-319/347/376/378
      // failure shape, and this defect's own). A `null` is a positive claim
      // that this pass did not calibrate — which is correct and expected on
      // the incremental path, where only a full pass recomputes τ.
      cluster_calibration: result.cluster_calibration ?? null,
      cluster_effective_threshold: result.cluster_effective_threshold ?? null,
      cluster_guard_retries: result.cluster_guard_retries ?? null,
      // BL-496: the admission decisions of this pass. Same `?? null` reasoning
      // as cluster_calibration above — absent is indistinguishable from
      // uninstrumented, and this field's whole purpose is to distinguish
      // "considered and rejected" from "not yet considered".
      cluster_admission: result.cluster_admission ?? null,
      importance_updated: result.importance_updated,
      relates_to_edges: result.relates_to_edges,
      queue_completed: queueCompleted,
      full_pass: fullPass,
      embed_healed: heal.healed,
      embed_heal_failed: heal.failed,
      idle_skip: isolated.idle_skip ?? false,
      backlog_before: backlogBefore,
      backlog_after: backlogAfter,
      backlog_delta: backlogAfter - backlogBefore,

      embed_heal_skipped: heal.skipped ?? false,
    });
  } else {
    // BL-348: the entire point — a failed cluster pass is logged and moved
    // past, never allowed to touch the embed backlog it shares this tick
    // with. embed_healed/backlog above already ran and landed successfully
    // BEFORE this isolated call, unaffected by its outcome.
    log.error('enrich.pass.failed', {
      db_path: dbPath,
      error: isolated.error,
      embed_healed: heal.healed,
      embed_heal_skipped: heal.skipped ?? false,
      backlog_before: backlogBefore,
      backlog_after: backlogAfter,
    });
  }

  // BUG-MEMORYSERVER-EMBED-HEAL-NOOPERATOR-001: record the pass into the HONEST
  // health ledger (last_successful_pass_at + window counters), then escalate via
  // the tiered alarm keyed off the NEW verdict — NOT the queue-freshness verdict
  // (computeEnrichmentHealth) that read healthy during the 2026-08-26 >24h
  // outage because fresh queue rows masked a pipeline whose last SUCCESS was
  // hours stale. At warn/crit, run the rate-limited auto-heal. Bookkeeping
  // failure here must NEVER fail the tick — it is pure bookkeeping on top of
  // work that already happened.
  try {
    const ledger = await recordEnrichPass(adapter, {
      ok: isolated.ok,
      embeds_completed: heal.healed,
      embeds_failed: heal.failed,
      heals_applied: heal.healed,
      heals_failed: heal.failed,
      poisoned_skipped: heal.poisoned_skipped,
      backlog_before: backlogBefore,
      backlog_after: backlogAfter,
    });

    const qRow = await adapter.executeGet<{ q: number }>(
      'SELECT COUNT(*) AS q FROM organizer_queue WHERE done_at IS NULL',
    );
    const queueDepth = qRow?.q ?? 0;
    const embedHealth = getEmbedHealth();
    // Poison count (rows currently quarantined) feeds BOTH the honest verdict
    // (poisoned > 0 ⇒ never ok) and the alarm (poison escalates to warn/crit).
    const poisonedRows = await countPoisonedRows(adapter);

    const verdict = computePipelineHealthVerdict({
      nowMs: Date.now(),
      backlog: backlogAfter,
      ledger,
      poisonedRows,
    });

    const alarm = await checkAndEscalateEnrichAlarm(adapter, dbPath, {
      verdictState: verdict.state,
      queueDepth,
      embedBacklog: backlogAfter,
      poisonedRows,
      lastIsolatedError: isolated.ok ? null : isolated.error,
      lastEmbedError: embedHealth.last_error ?? null,
      netDrained: ledger.net_drained,
    });

    if (alarm && (alarm.level === 'warn' || alarm.level === 'crit')) {
      await runAutoHeal(adapter, dbPath, wq, alarm, heal, embedHealth);
    }
  } catch (err) {
    console.error(`[memory-server] enrich health/alarm bookkeeping error (${dbPath}):`, err);
  }

  return {
    queue_completed: queueCompleted,
    full_pass: fullPass,
    healed: heal.healed,
    heal_failed: heal.failed,
    heal_skipped: heal.skipped ?? false,
    cluster_ok: isolated.ok,
    ...(isolated.ok ? {} : { cluster_error: isolated.error }),
  };
}

/**
 * BUG-MEMORYSERVER-EMBED-HEAL-NOOPERATOR-001: rate-limited auto-heal, run when
 * the alarm reaches warn/crit. Corrective actions, each recorded against the
 * alarm's `auto_heal_actions[]` and emitted as a durable `enrich.heal.action`
 * telemetry event:
 *   1. reinitEmbedProvider() — when the embed subsystem reads degraded/
 *      uninitialized OR the last error names "Model not initialized"
 *      (BUG-021's respawned-child-with-no-model wedge). Tears down and re-forks
 *      the shared fastembed host, then re-warms.
 *   2. drainBacklog() — when the heal pass hit its per-tick time budget, i.e.
 *      the backlog is not keeping up with the tick cadence. Drains without the
 *      tick budget (per-row embed timeout stays).
 * Rate-limited to config.autoHeal.maxActionsPerWindow per alarm window. Never
 * throws — an auto-heal failure is recorded, never allowed to fail the tick.
 */
async function runAutoHeal(
  adapter: StoreAdapter,
  dbPath: string,
  wq: WriteQueue,
  alarm: EnrichAlarmRecord,
  heal: HealResult,
  embedHealth: ReturnType<typeof getEmbedHealth>,
): Promise<void> {
  const config = resolveEnrichHealthConfig();
  const actionsTaken = (alarm.auto_heal_actions ?? []).length;
  if (actionsTaken >= config.autoHeal.maxActionsPerWindow) return;

  const now = new Date().toISOString();
  const embedDown =
    embedHealth.state !== 'real' ||
    /Model not initialized/i.test(embedHealth.last_error ?? '');

  if (embedDown) {
    try {
      const r = await reinitEmbedProvider();
      // Cause-cleared re-entry: a successful re-init means the embed subsystem
      // (the likely root cause of a "Model not initialized" burst) is healthy
      // again — clear the poison table so every parked row re-enters the heal
      // scan immediately rather than waiting out poisonReentryMs.
      if (r.error === null) {
        await unpoisonAll(adapter).catch(() => undefined);
      }
      await recordAutoHealAction(adapter, {
        at: now,
        action: 'reinit_embed',
        ok: r.error === null,
        ...(r.error !== null ? { detail: r.error } : {}),
      });
      log.warn('enrich.heal.action', {
        db_path: dbPath,
        action: 'reinit_embed',
        ok: r.error === null,
        state: r.state,
        error: r.error ?? null,
      });
    } catch (err) {
      log.warn('enrich.heal.action', {
        db_path: dbPath,
        action: 'reinit_embed',
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (heal.time_budget_exceeded) {
    try {
      const d = await drainBacklog(adapter, wq, { limit: drainBatchLimit() });
      await recordAutoHealAction(adapter, {
        at: now,
        action: 'drain',
        ok: d.fully_drained,
        detail: `remaining=${d.remaining} healed=${d.healed_total} failed=${d.failed_total}`,
      });
      log.warn('enrich.heal.action', {
        db_path: dbPath,
        action: 'drain',
        ok: d.fully_drained,
        remaining: d.remaining,
        healed: d.healed_total,
        failed: d.failed_total,
      });
    } catch (err) {
      log.warn('enrich.heal.action', {
        db_path: dbPath,
        action: 'drain',
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * 90ba140a AC-B1: claim and run at most one pending FILTERED recluster job on
 * this store, off-process via the isolated enrich child. The claim is a store
 * CAS (AC-B3), so with N servers on the store exactly one runs it. Never throws.
 */
export async function runReclusterSubsetJobOnDb(
  adapter: StoreAdapter,
  dbPath: string,
): Promise<Awaited<ReturnType<typeof runPendingSubsetReclusterJob>>> {
  try {
    return await runPendingSubsetReclusterJob(adapter, {
      runIsolated: (opts) =>
        runEnrichIsolatedGated(
          dbPath,
          { ...opts, storeKey: dbPath },
          { hasOpenTriggers: true, fingerprint: 'subset-recluster' },
          enrichFullTimeoutMs(),
        ),
      describeDegradation: describeClusterDegradation,
      owner: RECLUSTER_OWNER,
      leaseMs: reclusterLeaseMs(),
    });
  } catch (err) {
    log.error('enrich.recluster_subset.error', {
      db_path: dbPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ran: false };
  }
}

/** How often each server looks for a waiting recluster request (any process's). */
export const RECLUSTER_WATCH_INTERVAL_MS = 10_000;

/**
 * 90ba140a AC-B1/B3: a recluster request returns a handle immediately and waits
 * for a consumer. The tick is 5 minutes, which is too long to wait for a request
 * a person just made — and the request may come from another process (the
 * memory-cli verb, another server). Each server polls the store's open-row index
 * and, when a request is waiting and no tick is in flight, runs one guarded tick.
 * Which server actually runs the pass is decided by the store-side claim, not
 * here. Exported as the test seam; returns whether a tick was started.
 */
export async function pollReclusterRequestsOnce(): Promise<boolean> {
  if (_enrichPassInFlight) return false;
  for (const dbPath of openedPaths) {
    try {
      const adapter = await getDb(dbPath);
      if (await hasPendingReclusterRequest(adapter)) {
        // 90ba140a AC-C9: fire-and-forget, but never an unhandled rejection — a
        // tick that throws is traced and the next watcher poll retries.
        fireAndTrace(runPeriodicEnrichPassGuarded, (err: unknown) => {
          log.error('recluster.watch.tick_failed', {
            db_path: dbPath,
            error: err instanceof Error ? err.message : String(err),
          });
        });
        return true;
      }
    } catch (err) {
      log.warn('recluster.watch.error', {
        db_path: dbPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return false;
}

/**
 * Run one in-process enrichment pass over all open DBs. Exported (test seam
 * only — see enrich-reentrancy.spec.ts) so the pre-fix stampede behaviour can
 * be reproduced directly: calling this UNGUARDED function concurrently is
 * exactly the bug (overlapping ticks racing the same `NOT EXISTS vec_node`
 * scan). Production code path is `runPeriodicEnrichPassGuarded()` below,
 * which never allows two calls in flight at once.
 */
export async function runPeriodicEnrichPass(opts: { acquireHealSlot?: boolean } = {}): Promise<void> {
  if (openedPaths.size === 0) return;

  for (const dbPath of openedPaths) {
    try {
      // BUG-MEMORYSERVER-WEDGES-SILENTLY-NO-SELF-RECOVERY-001: only the
      // connect is deadline-bound here, deliberately NOT `runEnrichPassOnDb`
      // — that pass legitimately runs long (healMissingVectors rides the
      // same shared embed child measured up to 109s/call) and already has
      // its own stall detection (BL-413's checkAndEscalateEnrichStall). A
      // hard deadline on the pass itself would risk killing real work; the
      // connect step has no such excuse.
      const adapter = await withOperationDeadline(() => getDb(dbPath), {
        opClass: 'connect',
        opName: 'enrich.pass.getDb',
        dbPath,
      });
      // 90ba140a AC-B1: a pending FILTERED recluster job runs first, in the
      // isolated child, so a request is not queued behind the heal step below.
      await runReclusterSubsetJobOnDb(adapter, dbPath);
      await runEnrichPassOnDb(adapter, dbPath, opts);
    } catch (err) {
      // Durable sink — never stdout (JSON-RPC channel). The pre-fix
      // console.error version made a per-DB enrich failure invisible to
      // telemetry (BL-413 follow-on).
      log.error('enrich.pass.error', {
        db_path: dbPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

// ── Reentrancy guard (root-cause fix — embed backfill self-stampede) ──────────
//
// PROVEN INCIDENT: the bare `setInterval(() => void runPeriodicEnrichPass(),
// 5min)` below had ZERO reentrancy guard. A single pass (healMissingVectors'
// sequential 500-row scan through ONE shared fastembedProcessHost.js child
// process) routinely takes far longer than 5 minutes at real throughput. The
// next tick fired anyway, re-ran the SAME `ORDER BY n.rowid ASC LIMIT 500`
// scan (embed-pipeline.ts's NOT EXISTS predicate hadn't advanced because the
// first pass's applies hadn't landed yet), and queued a second full round of
// embeds for the SAME head-of-queue rows behind the first on that one child
// process — compounding every 5 minutes forever. Confirmed live: whichever
// tick finished first landed the row; every other overlapping tick finished
// ~25 min later, hit applyEmbedding's exists-check, and discarded its work as
// 'exists'. Net effect: embed_backlog frozen at 4241 for five weeks while one
// child process burned 650 CPU-minutes to land 169 vectors.
//
// THE FIX: a self-rescheduling setTimeout chain (never setInterval) gated by
// an in-flight flag. The next tick is scheduled ONLY after the current pass
// has fully settled (success or error) — ticks can never overlap, by
// construction (not just "usually don't"). If some other caller manages to
// invoke the guarded entrypoint while a pass is already running (defensive:
// nothing in this codebase does today), the extra invocation is skipped and
// counted rather than silently discarded, so an operator can see the guard
// working via getEnrichPassSkipCount().
//
// FORWARD PROGRESS: with overlap eliminated, each tick's healMissingVectors
// scan (embed-pipeline.ts:582-592, `NOT EXISTS (SELECT 1 FROM vec_node v
// WHERE v.node_id = n.rowid) ORDER BY n.rowid ASC LIMIT 500`) genuinely
// advances: every row the PREVIOUS pass applied now has a vec_node row and is
// excluded from the next SELECT, so the next tick's LIMIT 500 window is a
// disjoint, later slice of the backlog — never a re-fetch of the same head.
// This holds even when a pass is cut short by SOX_EMBED_HEAL_TIME_BUDGET_MS:
// the rows it DID apply before the budget triggered are still excluded next
// time; only the genuinely-unprocessed remainder is re-scanned.

let _enrichPassInFlight = false;
let _enrichTicksSkipped = 0;

/** Exposed for tests/observability — never reset except by module reload. */
export function getEnrichPassSkipCount(): number {
  return _enrichTicksSkipped;
}

/** True while a periodic enrich pass is currently executing. Test seam. */
export function isEnrichPassInFlight(): boolean {
  return _enrichPassInFlight;
}

/**
 * Monotonic tick counter — logged as `tick_seq` on every `enrich.tick.start`/
 * `.finish`/`.skipped` line. Logging follow-on (2026-07-30): two `.start`
 * lines with no `.finish` between them, at the SAME tick_seq boundary rule
 * (a `.start` must be followed by exactly one `.finish` or `.skipped` before
 * the next `.start`), makes reentrancy visible by log inspection alone —
 * this is the signal that would have exposed the stampede on day one, before
 * the reentrancy guard even existed.
 */
let _enrichTickSeq = 0;

/**
 * Reentrancy-guarded entrypoint: runs `runPeriodicEnrichPass()` unless a pass
 * is already in flight, in which case the call is a documented no-op (counted,
 * logged to stderr — never silent). Exported so tests can invoke it directly
 * without waiting on the real 5-minute timer, and so it can be called
 * concurrently in a test to prove overlap is impossible.
 */
export async function runPeriodicEnrichPassGuarded(): Promise<void> {
  const tickSeq = ++_enrichTickSeq;
  // The slot is acquired AFTER the skip check, deliberately: a second concurrent
  // enrich call must still be turned away as a skip rather than queue behind the
  // first (that is the BL-346 anti-stampede contract, and enrich-reentrancy.spec
  // asserts it). See withBackgroundSlot for why the two guards are different
  // mechanisms rather than one.
  if (_enrichPassInFlight) {
    _enrichTicksSkipped++;
    log.warn('enrich.tick.skipped', { tick_seq: tickSeq, skipped_total: _enrichTicksSkipped });
    return;
  }
  _enrichPassInFlight = true;
  const tickStartedAt = Date.now();
  log.info('enrich.tick.start', { tick_seq: tickSeq });
  try {
    // BL-348: NOT wrapped in withBackgroundSlot any more. The clustering work
    // inside runPeriodicEnrichPass -> runEnrichPassOnDb now runs off-process
    // (runEnrichIsolated) and must be able to run concurrently with the
    // drain — that concurrency is the whole point of the isolation boundary.
    // Only the heal step inside runEnrichPassOnDb (which touches the SAME
    // vec_node scan the drain uses) still takes the slot, narrowly, for the
    // BL-346 anti-stampede reason documented at withBackgroundSlot's
    // definition below.
    await runPeriodicEnrichPass();
    log.info('enrich.tick.finish', { tick_seq: tickSeq, duration_ms: Date.now() - tickStartedAt });
  } catch (err) {
    log.error('enrich.tick.error', {
      tick_seq: tickSeq,
      duration_ms: Date.now() - tickStartedAt,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  } finally {
    _enrichPassInFlight = false;
  }
}

// ── BL-382 / BL-348: the background slot — NARROWED, retained for one purpose ─
//
// RETAINED, NOT DELETED, but for a much narrower job than before. Before
// BL-348 this mutex wrapped the ENTIRE enrich tick, including the in-process
// `runBatchEnrich` clustering pass, which is exactly what made the drain and
// clustering mutually exclusive by construction — the defect BL-348 closes.
//
// Clustering (`runBatchEnrich`) no longer touches this slot at all: it runs
// in an isolated child process via `runEnrichIsolated` (enrich-isolation.ts),
// entirely outside the enrich tick's slot-held critical section. It can now
// run FULLY CONCURRENTLY with the drain — that concurrency is BL-348's point.
//
// What the slot still guards: the drain's `healMissingVectors` pass and the
// enrich tick's own BACKSTOP `healMissingVectors` call (see `runEnrichPassOnDb`,
// holder `'enrich-heal'`) both scan the SAME `NOT EXISTS vec_node ... LIMIT n`
// window on the SAME in-process connection. Two concurrent scans over that
// window is the BL-346 stampede — a real hazard, unrelated to clustering, and
// not fixed by moving clustering off-process. That narrow exclusion is all
// that remains behind this mutex.
//
// This is a MUTEX, not a guard: a caller waits for the slot rather than being
// turned away.
//
// The per-loop in-flight guards above/below are a DIFFERENT mechanism and both
// are needed. The guard answers "is another copy of ME already running?" (skip);
// the mutex answers "is the OTHER heal scan running?" (wait). Collapsing them
// into one would either let two enrich ticks queue up (re-creating the stampede
// with extra steps) or make the drain skip work it should merely defer.
let _bgSlot: Promise<void> = Promise.resolve();
let _bgSlotHolder: string | null = null;

/**
 * Run `fn` with exclusive use of the background slot.
 *
 * ⚠️ NEVER call this from inside another background-slot body, and never from
 * inside a WriteQueue task. Both are self-deadlocks — the inner call waits on a
 * slot only the outer call can release. Nesting is detected and thrown rather
 * than hung: a loud failure is worth far more than the silent forever-hang that
 * BL-154 produced (`memory_write` of >2000 chars enqueued from inside a task
 * already holding that same serial queue, and simply never returned).
 */
async function withBackgroundSlot<T>(holder: string, fn: () => Promise<T>): Promise<T> {
  const prev = _bgSlot;
  let release!: () => void;
  _bgSlot = new Promise<void>((r) => (release = r));
  await prev;
  if (_bgSlotHolder !== null) {
    release();
    throw new Error(
      `[memory-server] BL-382 background-slot re-entrancy: "${holder}" acquired while ` +
      `"${_bgSlotHolder}" still holds it. This is the BL-154 deadlock shape — never ` +
      `acquire the slot from inside another slot body or a WriteQueue task.`,
    );
  }
  _bgSlotHolder = holder;
  try {
    return await fn();
  } finally {
    _bgSlotHolder = null;
    release();
  }
}

/**
 * Try to acquire the background slot; if it is already held, return
 * immediately with `{ acquired: false }` instead of joining the FIFO queue.
 * (BL-474.) Unlike `withBackgroundSlot`, a busy slot is not an error and is
 * not waited on — the caller decides what "could not acquire" means for it.
 *
 * Correctness note: this only inspects `_bgSlotHolder`, which is non-null
 * only while `fn` is actually running inside `withBackgroundSlot`. There is
 * a single-microtask window between a competing `withBackgroundSlot` call
 * installing its promise as the new `_bgSlot` tail and that call setting
 * `_bgSlotHolder` (index.ts:2571-2583) during which this function would
 * still see `null` and proceed to acquire via the normal path below — in
 * that rare case it degrades to the old blocking behaviour for one hold,
 * never to an incorrect double-acquire. Both known callers accept this.
 */
async function withBackgroundSlotOrSkip<T>(
  holder: string,
  fn: () => Promise<T>,
): Promise<{ acquired: true; result: T } | { acquired: false }> {
  if (_bgSlotHolder !== null) {
    return { acquired: false };
  }
  const result = await withBackgroundSlot(holder, fn);
  return { acquired: true, result };
}

/** Test seam. */
export { withBackgroundSlotOrSkip as _withBackgroundSlotOrSkipForTest };

/** Test seam: which loop currently holds the background slot, or null. */
export function backgroundSlotHolder(): string | null {
  return _bgSlotHolder;
}

// ── BL-382: the embed drain ───────────────────────────────────────────────────
//
// Split out of the enrich tick. Before this, draining one 500-row window meant
// paying ~145s of runBatchEnrich in the same tick and then sleeping 300s —
// measured on pid 69947 as a 445s gap between the last embed of one pass and the
// first of the next, decomposing with no residual into those two terms.
//
// Now the drain reschedules on its OWN backlog: work remaining -> re-arm in
// 250ms; backlog empty -> re-arm at the 30s floor. The floor is kept (BL-382
// requirement 2) because it catches work enqueued by paths that never call
// wakeDrain, and because it is the recovery path after a restart.

let _drainInFlight = false;
/** Set when a wake arrives while a pass is running: the pass re-arms
 *  immediately on completion instead of dropping the signal. Without this a
 *  write landing mid-pass would wait for the floor. */
let _drainDirty = false;
let _drainSeq = 0;
let _drainWakeTimer: ReturnType<typeof setTimeout> | null = null;
let _drainNextTimer: ReturnType<typeof setTimeout> | null = null;
/** Consecutive passes that healed nothing while the backlog was non-empty.
 *  Drives exponential backoff — without it, a window of permanently-failing
 *  rows (e.g. the embed provider is down) would spin at the 250ms idle delay
 *  forever, re-attempting the same rows and burning the machine. */
let _drainNoProgress = 0;
/** Coalesced wakeDrain calls folded into an in-flight or pending pass (the
 *  drain is always-on — SOX_DISABLE_EMBED_HEAL was an anti-feature, ADR-0013). */
let _drainWakesCoalesced = 0;
/** Whether the last completed pass left work behind — drives the re-arm delay. */
let _drainBacklogRemaining = false;

/** Test/observability seam — how many wakes were folded into an existing pass
 *  or an already-armed timer instead of scheduling their own. */
export function getDrainWakesCoalesced(): number {
  return _drainWakesCoalesced;
}
/** True while a drain pass is executing. Test seam. */
export function isDrainPassInFlight(): boolean {
  return _drainInFlight;
}
/** Monotonic count of drain passes actually STARTED — the coalescing assertion
 *  reads this: N wakes must advance it by exactly 1, never by N. */
export function getDrainPassCount(): number {
  return _drainSeq;
}

/**
 * One drain pass over every open store: heal missing vectors ONLY. No
 * clustering, no importance, no queue-trigger completion — those belong to the
 * enrich tick and coupling them to the drain is what BL-382 measured as 145s of
 * dead time per drained window.
 *
 * Returns whether any store still has backlog, so the caller can decide the
 * re-arm delay. Never throws.
 */
async function runDrainPass(): Promise<{ backlogRemaining: boolean; healed: number }> {
  let backlogRemaining = false;
  let healed = 0;
  for (const dbPath of openedPaths) {
    try {
      // BUG-MEMORYSERVER-WEDGES-SILENTLY-NO-SELF-RECOVERY-001: connect only
      // — see the matching comment in `runPeriodicEnrichPass` for why the
      // heal itself (also embed-bound) is deliberately left unbounded here.
      const adapter = await withOperationDeadline(() => getDb(dbPath), {
        opClass: 'connect',
        opName: 'drain.pass.getDb',
        dbPath,
      });
      const wq = await WriteQueue.forPath(dbPath);
      const heal = await healMissingVectors(adapter, wq, { limit: drainBatchLimit() });
      healed += heal.healed;
      const after = await embedBacklogStats(adapter);
      if (after.count > 0) backlogRemaining = true;
      if (heal.scanned > 0) {
        console.error(
          `[memory-server] drain (${dbPath}):` +
          ` scanned=${heal.scanned} healed=${heal.healed} exists=${heal.exists}` +
          ` gone=${heal.gone} failed=${heal.failed} backlog_after=${after.count}` +
          (heal.time_budget_exceeded ? ' time_budget_exceeded=true' : ''),
        );
      }
    } catch (err) {
      // stderr only — never stdout ([inv:no-stdout-diagnostics]).
      console.error(`[memory-server] drain error (${dbPath}):`, err);
    }
  }
  return { backlogRemaining, healed };
}

/** (BL-472) The currently in-flight drain pass, or null. Lets shutdown await
 *  the SAME pass `isDrainPassInFlight()` reports as a boolean, without
 *  polling. Cleared in the pass's own .finally(), same lifetime as
 *  `_drainInFlight`. */
let _drainInFlightPromise: Promise<void> | null = null;

/** (BL-472) Resolve when the currently in-flight drain pass (if any) settles.
 *  Resolves immediately if none is running. Never throws — mirrors
 *  runDrainPassGuarded's own never-throws contract. Available to shutdown
 *  paths; see backend.ts coordinatedShutdown step 0. */
export function waitForDrainSettled(): Promise<void> {
  return _drainInFlightPromise ?? Promise.resolve();
}

/**
 * Reentrancy-guarded drain entrypoint. A concurrent call does NOT queue and is
 * NOT dropped — it sets the dirty flag so the in-flight pass re-arms immediately
 * on completion. Exported so tests can drive it without the timer.
 */
export function runDrainPassGuarded(): Promise<void> {
  if (_drainInFlight) {
    _drainDirty = true;
    _drainWakesCoalesced++;
    return Promise.resolve();
  }
  _drainInFlight = true;
  const seq = ++_drainSeq;
  const startedAt = Date.now();
  const p = (async () => {
    try {
      const r = await withBackgroundSlot('drain', () => runDrainPass());
      // Forward-progress accounting: backlog with zero healed means this window
      // is stuck, not merely large.
      if (r.backlogRemaining && r.healed === 0) _drainNoProgress++;
      else _drainNoProgress = 0;
      if (r.healed > 0) {
        console.error(
          `[memory-server] drain.finish seq=${seq} healed=${r.healed}` +
          ` duration_ms=${Date.now() - startedAt} backlog_remaining=${r.backlogRemaining}`,
        );
      }
      _drainBacklogRemaining = r.backlogRemaining;
    } catch (err) {
      console.error(
        `[memory-server] drain.error seq=${seq} duration_ms=${Date.now() - startedAt}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
      );
      _drainNoProgress++;
    } finally {
      _drainInFlight = false;
    }
  })();
  _drainInFlightPromise = p;
  void p.finally(() => {
    if (_drainInFlightPromise === p) _drainInFlightPromise = null;
  });
  return p;
}

/** Delay before the next drain pass: short while there is work, the floor when
 *  there is not, backing off exponentially when passes stop making progress. */
function nextDrainDelayMs(): number {
  const floor = drainFloorMs();
  if (!_drainBacklogRemaining && !_drainDirty) return floor;
  if (_drainNoProgress > 0) {
    return Math.min(floor, drainIdleMs() * 2 ** Math.min(_drainNoProgress, 10));
  }
  return drainIdleMs();
}

/**
 * Self-rescheduling drain chain. Same shape as the enrich chain — a setTimeout
 * armed only once the previous pass has fully settled, never a setInterval, so
 * two passes can never stack.
 */
function scheduleNextDrain(): void {
  // The drain chain ALWAYS arms: embed heal is always on (SOX_DISABLE_EMBED_HEAL
  // was an anti-feature, ADR-0013 — "Disable heal???"), so there is no brake to
  // gate the first arm on.
  if (_drainNextTimer !== null) clearTimeout(_drainNextTimer);
  const delay = nextDrainDelayMs();
  _drainDirty = false;
  _drainNextTimer = setTimeout(() => {
    _drainNextTimer = null;
    void runDrainPassGuarded().finally(scheduleNextDrain);
  }, delay);
  if (typeof _drainNextTimer.unref === 'function') _drainNextTimer.unref();
}

/**
 * Wake the drain — debounced and coalescing (BL-382 requirement 1).
 *
 * ⚠️ BL-154 SAFETY. The deadlock shape BL-154 records is hold-and-wait on one
 * serial queue: a task holding the WriteQueue slot calls `wq.enqueue` and waits
 * for a slot only it can release. `memory_write` with >2000 chars hung forever
 * that way. A naive "writes wake the queue" implementation walks straight into
 * it, so the safety here rests on THREE independent properties, not one:
 *
 *   (a) Call site. Every caller sits AFTER `await wq.enqueue(...)` has resolved
 *       — the same audit point that already licenses schedulePendingEmbeds.
 *   (b) THIS FUNCTION NEVER RUNS WORK. It only arms a timer. Even if some future
 *       caller invokes it from inside a queue task, the pass body runs on a
 *       later macrotask, by which time that task's await chain has resumed and
 *       released the slot. This is the load-bearing property: it makes safety
 *       independent of every call site's discipline, which (a) alone cannot
 *       promise. A call-site convention is exactly what let BL-344's allowlist
 *       diverge across six copies.
 *   (c) The guard never touches the queue. `_drainInFlight` short-circuits to a
 *       flag; it neither awaits nor holds a WriteQueue slot, so it cannot be a
 *       node in a wait cycle.
 *
 * Do NOT call this from inside applyEmbedding or any wq.enqueue callback. It
 * would still be safe by (b), but it would also self-trigger from the drain's
 * own applies — see the `backlogRemaining` rule that stops that loop.
 */
export function wakeDrain(reason: string): void {
  if (_drainInFlight) {
    // Fold into the running pass's tail rather than arming a redundant timer.
    _drainDirty = true;
    _drainWakesCoalesced++;
    return;
  }
  if (_drainWakeTimer !== null) {
    // Already armed inside the debounce window — N rapid writes, one pass.
    _drainWakesCoalesced++;
    return;
  }
  _drainWakeTimer = setTimeout(() => {
    _drainWakeTimer = null;
    if (_drainNextTimer !== null) {
      clearTimeout(_drainNextTimer);
      _drainNextTimer = null;
    }
    void runDrainPassGuarded().finally(scheduleNextDrain);
  }, drainWakeDebounceMs());
  if (typeof _drainWakeTimer.unref === 'function') _drainWakeTimer.unref();
  void reason;
}

/**
 * BL-382: run Phase B for a write's pendings and wake the drain.
 *
 * Called at the audit point that is already OUTSIDE the WriteQueue slot — the
 * Phase-A task has resolved by the time this is reachable, which is the same
 * property that has always licensed the bare schedulePendingEmbeds call here.
 *
 * Two wakes, for two different reasons:
 *   - unconditional, on the write itself — covers the crash-between-phases case,
 *     which leaves a vectorless row that ONLY the drain will ever find. Cheap: a
 *     pass over an empty backlog is one indexed COUNT.
 *   - on Phase-B failure — the only write-side path that actually creates drain
 *     work in a healthy process. schedulePendingEmbeds never throws; per-item
 *     failures come back in `failed` and are otherwise left for the heal.
 *
 * Both are debounced and coalescing, so N rapid writes arm ONE pass (BL-382
 * requirement 1), and neither can re-enter the write queue (see wakeDrain).
 */
function schedulePhaseBAndWake(
  wq: WriteQueue,
  pendings: PendingEmbed[],
  opts: { useBinaryFormat: boolean; vectorDialect: VectorDialect },
): void {
  if (pendings.length === 0) return;
  wakeDrain('write');
  void schedulePendingEmbeds(wq, pendings, opts)
    .then((r) => {
      if (r.failed > 0) wakeDrain('phase-b-failure');
    })
    .catch(() => {
      // schedulePendingEmbeds documents that it never throws; if that ever
      // changes, the vectors are missing and the drain is exactly the repair.
      wakeDrain('phase-b-throw');
    });
}

/**
 * (BL-339 / BL-346) Emergency brake for the periodic enrich tick.
 *
 * STOPGAP, NOT A FIX. On 2026-07-31 the live store was read-unavailable for
 * 15+ minutes with ZERO client load: the process stayed alive, burned CPU in
 * 2-53% bursts, and answered not one request. `SOX_DISABLE_EMBED_HEAL=1` was
 * confirmed active in that process, so the embed backfill was NOT the cause —
 * this tick was. Disabling one background job simply handed the starvation to
 * the next one.
 *
  * The real defect is that ANY in-process background work starves every
  * foreground read: there is no concurrency model, no yield point, and no
  * admission control (see BL-331/BL-334/BL-339/BL-345 and the Gap-2 resource-governance
  * design in docs/ideas/themes-2-4-architecture.md). The old per-job disable
  * env (`SOX_DISABLE_PERIODIC_ENRICH`, a BL-346 stopgap) was deleted — it was
  * an anti-feature (an env var whose only job was to disable a core function;
  * ADR-0013). The in-process periodic tick (ADR-0007 — no separate daemon) is
  * ALWAYS on. A maintenance-mode pause, if ever needed, is a typed operator
  * action, not an env var.
  */
function scheduleNextEnrichTick(): void {
  const timer = setTimeout(() => {
    void runPeriodicEnrichPassGuarded().finally(scheduleNextEnrichTick);
  }, PERIODIC_ENRICH_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

scheduleNextEnrichTick();
// 90ba140a: recluster request watcher (self-rescheduling, unref'd, never overlaps).
function scheduleReclusterWatch(): void {
  const timer = setTimeout(() => {
    void pollReclusterRequestsOnce().finally(scheduleReclusterWatch);
  }, RECLUSTER_WATCH_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}
scheduleReclusterWatch();
// BL-382: the drain's own chain. Independent of the enrich tick's interval —
// they share only the background slot. The first pass is armed at the floor, so
// a restart with a non-empty backlog starts draining within 30s rather than 5min.
scheduleNextDrain();

// BL-405: the 5-min compaction tick (PRAGMA optimize + ANALYZE + WAL
// checkpoint) was exported from memory-core but NEVER started here — the only
// checkpoint path was the WriteQueue idle checkpoint, which itself never fired
// on the Turso _noop path (write-queue.ts enqueue() early-returned before
// _scheduleIdleCheckpoint). Result: memory_ping.store.last_checkpoint_at stayed
// null forever in production and the WAL grew until restart. Self-rescheduling
// chain (mirrors the enrich tick); no-ops until a store is opened. Telemetry
// via the durable sink so the cadence is visible in the JSONL.
function scheduleNextCompactionTick(): void {
  const timer = setTimeout(() => {
    void (async () => {
      for (const dbPath of openedPaths) {
        try {
          // BUG-MEMORYSERVER-WEDGES-SILENTLY-NO-SELF-RECOVERY-001: connect
          // only — runCompactionPass (VACUUM/ANALYZE/checkpoint) is left
          // unbounded on the same reasoning as the enrich/drain passes above.
          const adapter = await withOperationDeadline(() => getDb(dbPath), {
            opClass: 'connect',
            opName: 'compaction.pass.getDb',
            dbPath,
          });
          await runCompactionPass(adapter, {
            log: (msg) => log.info('compaction.pass', { db_path: dbPath, detail: msg }),
          });
        } catch (err) {
          log.error('compaction.pass.error', {
            db_path: dbPath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    })().finally(scheduleNextCompactionTick);
  }, DEFAULT_COMPACTION_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}
scheduleNextCompactionTick();

// BUG-MEMORYSERVER-WEDGES-SILENTLY-NO-SELF-RECOVERY-001: start the liveness
// watchdog unconditionally at module load, mirroring the other background
// timers above — it is a no-op (`checkOnce` returns false) whenever
// `pending === 0`, so importing this module from a test (which never routes
// traffic through `handleToolCall`) never trips it. `unref()`d inside
// `LivenessWatchdog.start`, so it never keeps a process alive on its own.
serverLivenessWatchdog.start(watchdogIntervalMs());

// (862129b5 TUR-F) NOTE: the off-thread Turso driver's stall watchdog is NOT
// started here at module load. It is a SIGKILL-capable, process-wide watcher —
// the same class as `mainThreadMonitor`'s off-thread kill path — and those are
// started ONLY in the real entrypoint (`require.main === module`) so a test
// that imports this module can never have its own long-running Turso work
// killed by a watchdog it never asked for. See the start site below, next to
// `mainThreadMonitor.start()`.

// ── Entrypoint dispatch: backend mode vs direct-stdio (spec §9.5) ─────────────
//
// memory-server has two run modes:
//
//   1. BACKEND mode (SOX_PROXY_BACKEND=1) — the DEFAULT under the front-shim
//      service-proxy. This process is a persistent, sox-owned UDS backend holding
//      the real tool implementation; the thin stdio shim (`soxe serve`) proxies
//      tools/call to it. Upgrades = a rolling restart of THIS backend behind the
//      shim, with NO client reconnect (§9.5.2). The shim passes the socket +
//      schema paths via env (it derived them from the [def:singleton-key]).
//
//   2. DIRECT-STDIO mode (default when SOX_PROXY_BACKEND is unset) — the original
//      M3 path: this process IS the MCP server over the client's stdio pipe. This
//      is the opt-out escape hatch (serve_mode:"direct" / --no-proxy) AND the
//      standalone/dev path. Byte-for-byte unchanged behaviour.
//
// The dispatch reads process.argv[1] guard so importing this module (e.g. from
// backend.ts or tests) never auto-starts a server.

// BL-404: the exact options this process's composition root passes to
// initTelemetry() below. Exported (not an inline literal at the call site) so
// bl404-telemetry-composition-root.spec.ts can assert against the real
// production value directly — a drift here (e.g. someone flips `role` back to
// a literal 'test' for local debugging and forgets to revert) fails the test
// against the SAME object the entrypoint actually uses, not a copy-pasted
// duplicate that could silently drift out of sync.
//
// BL-501: `role` is resolved via `resolveProcessRole('live-service')`, not a
// hardcoded 'live-service' literal — the literal was correct for a real
// client-spawned MCP server but ALSO reported 'live-service' for the exact
// same compiled entrypoint when smoke-test.mjs execs it out-of-process to
// exercise it end-to-end (scripts/smoke-test.mjs sets SOX_TELEMETRY_HARNESS=1
// on every child it spawns for precisely this). Genuine production spawns are
// unaffected: absent that env signal, resolveProcessRole returns the
// structural default unchanged.
export const MEMORY_SERVER_TELEMETRY_INIT_OPTIONS: InitTelemetryOptions = {
  service: 'memory-server',
  role: resolveProcessRole('live-service'),
  logSink: 'file',
  // S3 (`5ac0a1a8…`): the release identity every persisted `metrics.snapshot`
  // carries. Both resolvers already exist for `memory_ping` — this reuses them
  // rather than inventing new ones:
  //   - `artifact_sha256` = the exact byte identity of the running artifact
  //     (`getContentAddress().artifact`, a `sha256:…` string).
  //   - `version`         = the running bundle's declared semver
  //     (`getBundleSemver()`).
  //   - `git_sha`         = null: this bundle carries no build-time git stamp
  //     (only `apps/sox` does). `null`, never `''` — the S3 contract.
  release: {
    version: getBundleSemver(),
    artifact_sha256: getContentAddress().artifact,
    git_sha: null,
  },
};

// ── Durable-metrics S4 (4436adec): the `store_metrics` snapshot section ──────
//
// Registered at the composition root (below), exactly as the `mainthread`
// section is registered by `mainThreadMonitor.start()`: entrypoint wiring, not
// module load — so importing this module in a test never registers a section it
// did not ask for. The section reads the SAME sources `memory_ping` reads; its
// two async-sourced families come from the sample the ping above records.
let _storeMetricsSectionUnregister: (() => void) | null = null;

/**
 * The store the `store_metrics` section reports on. Resolve-ONCE (backlog
 * 51995ade): prefer the store the last `memory_ping` actually sampled — the
 * exact path the ping recorded its async-probe sample under — and fall back to
 * the shared `resolveStoreDbPath` (host-configured store, re-expanded per
 * snapshot) only when this process has not pinged yet. An unset
 * `SOX_CONFIG_DB_PATH` reads as `null`, which the provider reports verbatim.
 */
export function resolveStoreMetricsSectionPath(): string | null {
  return getSampledStorePath() ?? resolveStoreDbPath(undefined, undefined);
}

/**
 * Register the durable `store_metrics` snapshot section. Idempotent — a second
 * call detaches the first registration rather than stacking providers.
 */
export function registerStoreMetricsSnapshotSection(): void {
  _storeMetricsSectionUnregister?.();
  _storeMetricsSectionUnregister = registerStoreMetricsSection({
    resolveStorePath: resolveStoreMetricsSectionPath,
    recallDegradations: () => snapshotRecallDegradations(),
  });
}

/** Detach the `store_metrics` section (shutdown wiring). Idempotent. */
export function unregisterStoreMetricsSnapshotSection(): void {
  _storeMetricsSectionUnregister?.();
  _storeMetricsSectionUnregister = null;
}

// ── Direct-stdio shutdown guard (BL-e7716825, ff7d9e24) ─────────────────────
//
// `handleDirectStdioShutdown` is the DIRECT-STDIO MODE ONLY shutdown handler
// (see the BL-405 comment on its call site below for why BACKEND mode never
// registers this). It must be IDEMPOTENT: a single logical shutdown request
// can reach this handler more than once. Two distinct causes, not one:
//   1. tsx's `relaySignalToChild` (node_modules/tsx/dist/cli.mjs) keys off
//      the CHILD'S IPC ACKNOWLEDGEMENT of the signal, not the child exiting:
//      if tsx hasn't seen that ack ~30ms after relaying the first signal, it
//      re-sends the SAME signal, then escalates to SIGKILL ~60ms after the
//      original relay.
//   2. Node fires every listener registered for a GIVEN signal (never just
//      one) — so two listeners on the same `process.on('SIGTERM', ...)`
//      would both run for one delivery. It does NOT mean a SIGTERM delivery
//      also invokes SIGINT's listeners: SIGTERM and SIGINT are independent
//      signal channels. `process.on('SIGTERM', ...)` and
//      `process.on('SIGINT', ...)` can both fire for what is, from the
//      operator's perspective, a single shutdown request only when BOTH
//      signals are actually delivered (e.g. a terminal Ctrl-C raising SIGINT
//      while `soxe service restart`'s stop path independently sends SIGTERM).
//
// `_directShutdownInFlight` makes the whole sequence idempotent by sharing a
// single in-flight promise across every entry point: the FIRST call starts
// the sequence and every LATER call (whatever signal or entry point
// triggered it) awaits/joins that same promise instead of re-running the
// body — mirrors the `_shuttingDown` guard `coordinatedShutdown` in
// backend.ts already uses for the BACKEND-mode shutdown sequence (see that
// function's own doc comment).
//
// (ff7d9e24) NO VACUUM IN THE SHUTDOWN PATH. This handler used to run
// `autoBackup()` (a `VACUUM INTO` pre-restart backup) here, bounded by a race
// against `SHUTDOWN_BACKUP_TIMEOUT_MS` — but `Promise.race` never cancels the
// loser, and `SqliteAdapterImpl.backupTo()`'s `VACUUM INTO` is a *synchronous*
// better-sqlite3 call that blocks the event loop for its entire duration, so
// neither that race nor the safety net below could even be scheduled until
// the VACUUM returned. When the reaper's SIGTERM grace expired first, the
// VACUUM INTO was cut off mid-write, landing a torn/empty backup file under
// the FINAL rotated-backup name (observed in production: three 4 KB `.db`
// files with 0 commit frames). The fix is not a tighter bound — it is to
// never run a VACUUM on this path at all: the backup step is now
// UNCONDITIONALLY SKIPPED on shutdown (logged, never silently dropped).
// Shutdown durability is provided by the store's own WAL journal, not by a
// compacting backup copy. Taking a `VACUUM INTO` backup is now exclusively
// the periodic/idle `autoBackup()` path (`backup.ts`), which is never racing
// a shutdown deadline and can safely stage the copy under a `.tmp` name,
// verify it is neither torn nor schema-empty, and only then atomically
// rename it into the final rotated-backup name (see `backup.ts`'s `autoBackup`
// doc comment). A repeated signal while a shutdown is already in flight logs
// `shutdown.signal_repeated` (naming both the repeat and the signal that
// started the in-flight sequence) and joins the same in-flight promise rather
// than re-running the body or forcing an immediate exit.
let _directShutdownInFlight: Promise<void> | null = null;
let _directShutdownFirstSignal: string | null = null;

/** Test-only: reset the guard between specs. */
export function __resetDirectShutdownStateForTest(): void {
  _directShutdownInFlight = null;
  _directShutdownFirstSignal = null;
}

export async function handleDirectStdioShutdown(
  signal: string,
  dbPathForBackup: string | null,
  exit: (code: number) => never,
): Promise<void> {
  if (_directShutdownInFlight !== null) {
    log.info('shutdown.signal_repeated', { signal, first_signal: _directShutdownFirstSignal });
    return _directShutdownInFlight;
  }
  _directShutdownFirstSignal = signal;
  _directShutdownInFlight = (async (): Promise<void> => {
    // `exit` is injected and, in tests, is a mock that RETURNS instead of
    // terminating the process — so without this latch, a safety-net
    // force-exit racing this handler's own normal completion (or vice versa)
    // would call `exit` twice. Guard so only the first call through this
    // handler's own body reaches the real `exit`.
    let exited = false;
    const exitOnce = (code: number): void => {
      if (exited) return;
      exited = true;
      exit(code);
    };

    // Hard ceiling on the whole handler, mirroring backend.ts's
    // `coordinatedShutdown` safety net: if a future step is added here that
    // can hang, this still forces the exit inside the reaper's grace.
    const safetyNetMs = computeShutdownSafetyNetMs();
    const safetyNet = setTimeout(() => {
      log.error('shutdown.safety_net_exceeded', { signal, safety_net_ms: safetyNetMs });
      process.stderr.write(
        `[memory-server] shutdown exceeded ${safetyNetMs}ms safety net — force-exiting\n`,
      );
      exitOnce(0);
    }, safetyNetMs);
    if (typeof safetyNet.unref === 'function') safetyNet.unref();

    // (ff7d9e24) NO VACUUM IN THE SHUTDOWN PATH — see this section's own doc
    // comment above. The backup step is unconditionally skipped, for both a
    // configured and an unconfigured store; only the log message differs.
    if (dbPathForBackup === null) {
      process.stderr.write(
        `[memory-server] received ${signal}; no store configured (SOX_CONFIG_DB_PATH unset) — skipping pre-restart backup\n`,
      );
    } else {
      log.info('shutdown.pre_restart_backup.skipped', {
        signal,
        db_path: dbPathForBackup,
        reason: 'ff7d9e24: no VACUUM in shutdown path',
      });
      process.stderr.write(
        `[memory-server] received ${signal}; skipping pre-restart backup for ${dbPathForBackup} ` +
          `(ff7d9e24: no VACUUM in shutdown path — see the periodic/idle autoBackup() path in backup.ts for backups)\n`,
      );
    }

    clearTimeout(safetyNet);
    // durable-metrics S4 (4436adec): detach the `store_metrics` snapshot section
    // on shutdown (the runtime returns an unregister handle — see
    // registerStoreMetricsSection). Cosmetic for a process that is exiting, but
    // it keeps the registration lifecycle symmetric with its wiring.
    unregisterStoreMetricsSnapshotSection();
    exitOnce(0);
  })();
  return _directShutdownInFlight;
}

/**
 * Wires the DIRECT-STDIO-mode SIGTERM/SIGINT/SIGHUP handlers onto `proc` (defaults
 * to the real `process`), routing both to `handleDirectStdioShutdown`.
 * Extracted from the module-load call site so the wiring itself — which
 * signal maps to which handler, and that BACKEND mode registers neither — is
 * directly testable without emitting a real SIGTERM/SIGINT at the actual test
 * process (BL-405's own doc comment records a leaked real listener opening
 * the live `~/.memory/memory.db` as a side effect). Returns `null` when
 * `env.SOX_PROXY_BACKEND === '1'`, since BACKEND mode installs its own
 * `coordinatedShutdown` listeners instead (see the BL-405 comment at this
 * function's call site).
 */
export function registerDirectStdioShutdownHandlers(
  env: NodeJS.ProcessEnv = process.env,
  dbPathForBackup: string | null = resolveDbPath(undefined),
  exitFn: (code: number) => never = process.exit,
  proc: { on: (event: string, listener: (...args: unknown[]) => void) => unknown } = process,
): { sigterm: () => void; sigint: () => void; sighup: () => void } | null {
  if (env.SOX_PROXY_BACKEND === '1') return null;
  const sigterm = (): void => {
    void handleDirectStdioShutdown('SIGTERM', dbPathForBackup, exitFn);
  };
  const sigint = (): void => {
    void handleDirectStdioShutdown('SIGINT', dbPathForBackup, exitFn);
  };
  const sighup = (): void => {
    void handleDirectStdioShutdown('SIGHUP', dbPathForBackup, exitFn);
  };
  proc.on('SIGTERM', sigterm);
  proc.on('SIGINT', sigint);
  proc.on('SIGHUP', sighup);
  return { sigterm, sigint, sighup };
}

if (require.main === module) {
  // Schema emission (build step). `node dist/index.js --emit-schema` prints the
  // canonical tools/list result to stdout so gen-schema.cjs can write
  // dist/schema.json from the SELF-CONTAINED bundle (BL-38: memory-server is now
  // esbuild-bundled, so there is no separate dist/backend.js to require). Derives
  // from buildToolsListResult() — never hand-maintained ([contract:schema-hash]).
  if (process.argv.includes('--emit-schema')) {
    const { buildToolsListResult } = require('./backend.js') as typeof import('./backend.js');
    // Exit from the write callback: stdout is a pipe under gen-schema.cjs and
    // `process.exit` right after `write` truncates the payload at the 64KB pipe
    // buffer (the schema outgrew it with the recluster job fields).
    process.stdout.write(JSON.stringify(buildToolsListResult(), null, 2) + '\n', () => process.exit(0));
  }

  // (BL-9f6681ee) memory-server is the long-lived store OWNER: it alone
  // schedules the owed background deep integrity pass (and waits out a peer
  // that holds the lock). Every one-shot opener keeps memory-core's 'never'
  // default. Must run before the first store open.
  setDeepVerifySchedule('owner');

  // BL-404: this is the telemetry composition root. Before this fix, NOTHING
  // outside a spec file ever called initTelemetry() — every emitter (memory-core,
  // store-adapter's withRetry() instrumentation) ran against the module-level
  // fallback state in @adhd/sox-telemetry's runtime.ts: logSink:'none' (the
  // DurableJsonlSink was never constructed — the BL-365 crash-durability
  // guarantee protected a sink production never instantiated) and role:'test'
  // (defeating BL-353's separation of the live-service population from test/
  // harness populations on the same disk). Called here — the earliest point in
  // BOTH run modes below (backend-proxy AND direct-stdio), before either can
  // dispatch a single tool call — so every emission for the rest of this
  // process's life carries role:'live-service' and lands durably on disk.
  // Never gated behind the --emit-schema branch above: that path is a one-shot
  // build-time schema dump that exits immediately and never serves a request.
  initTelemetry(MEMORY_SERVER_TELEMETRY_INIT_OPTIONS);

  // (5b58b189) Main-thread observability: event-loop lag per interval
  // (`mainthread.lag` + the `mainthread` metrics.snapshot section),
  // `mainthread.blocked{duration_ms}` after a block, and an OFF-THREAD
  // `mainthread.stalled` report while a synchronous Turso step still holds the
  // loop. Started right after telemetry so it covers every request.
  mainThreadMonitor.start();

  // durable-metrics S4 (4436adec): register the `store_metrics` snapshot section
  // (entrypoint wiring, mirroring `mainThreadMonitor.start()` above) so every
  // persisted `metrics.snapshot` line carries the ping-only metric families.
  registerStoreMetricsSnapshotSection();

  // (862129b5 TUR-F) Start the off-thread Turso driver's stall watchdog here —
  // the real entrypoint, in BOTH run modes (backend-proxy and direct-stdio)
  // since this block precedes the mode branch below — alongside the other
  // SIGKILL-capable watcher. TUR-C/D moved the native driver onto a worker
  // thread, so a stalled driver op no longer freezes the main thread and the
  // off-thread mainthread watcher above can never see it; this is its owner.
  // Deliberately NOT at module load (see the note at the liveness-watchdog start
  // site): a test that imports this module must not have its own Turso work
  // killed by a watchdog it never asked for.
  startDriverStallWatchdog();

  // (per-call DB-op tracing) Wire memory-core's per-open DB-op hooks to the
  // monitor's NESTING stack (`pushOp`/`popOp`) — never `setOp`/`clearOp`,
  // which are the tool-dispatch call sites' own baseline (see ~L1350/~L1387
  // below) and would be clobbered by a DB-op-level clear the instant the
  // first query inside a tool call finished. Arrow-wrapped: `setOp`/`clearOp`/
  // `pushOp`/`popOp` are declared with method syntax, so a bare method
  // reference passed here would run with the wrong `this`. Registered once,
  // before the first `getDb`/`openDb` call (mirrors `setDeepVerifySchedule`
  // above) — every store this process opens from here on carries these hooks.
  setDbOpHooks({
    onOpStart: (label: string) => mainThreadMonitor.pushOp(label),
    onOpEnd: () => mainThreadMonitor.popOp(),
  });

  // BL-89: proactively warm the real embedding backend at startup so a missing/broken
  // embedding runtime is reported LOUDLY at boot (stderr + memory_ping.last_embed_error).
  // Fire-and-forget: warmupEmbed() throws on failure (no degraded fallback — BL-250: the
  // hash backend was removed, EmbedBackend = 'auto' | 'real' only), which we log
  // prominently (the server keeps serving non-embed tools, but the failure is
  // unmissable). Never writes to stdout (the JSON-RPC channel).
  // setImmediate defers to the next event loop tick so the MCP transport starts serving
  // before the synchronous portion of ONNX model loading blocks the event loop.
  setImmediate(() => {
    void warmupEmbed().then(
    (h) => {
      if (h.state === 'real') {
        process.stderr.write(`[memory-server] embeddings: real model active (${h.model})\n`);
      }
    },
    (err) => {
      process.stderr.write(
        `[memory-server] DEGRADED: SOX_EMBED_BACKEND=real but embedding warmup failed: ${String(err)}\n`,
      );
    },
  );
  });

  // BL-94: probe the configured adapter's native binding at startup before accepting
  // connections. A missing binding would otherwise fail mid-session after an agent has
  // already written several episodes — the crash is destructive.
  // This probe exits 1 immediately with a clear message so the supervisor can restart.
  const probeDriver = process.env.STORE_ADAPTER === 'turso' ? '@tursodatabase/database' : 'better-sqlite3';
  try {
    require(probeDriver);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `FATAL: ${probeDriver} native binding missing for this Node.js ABI.\n` +
      (probeDriver === 'better-sqlite3'
        ? `Run: pnpm rebuild better-sqlite3 from the sox-ecosystem root, then restart.\n`
        : `Run: pnpm add ${probeDriver}, then restart.\n`) +
      `Error: ${msg}\n`,
    );
    process.exit(1);
  }

  // ── Direct-stdio shutdown handlers (BL-313, ff7d9e24) ───────────────────────
  //
  // Before the process exits on SIGTERM or SIGINT, this DOES NOT back up the
  // database (ff7d9e24: no VACUUM in the shutdown path — see
  // `handleDirectStdioShutdown`'s own doc comment for the full rationale and
  // the production incident that motivated it). It only logs why the backup
  // step was skipped and exits.
  //
  // BL-405: this handler is DIRECT-STDIO MODE ONLY. In BACKEND mode
  // (SOX_PROXY_BACKEND=1, the production path), `runBackend()` below installs
  // its own coordinated shutdown (`backend.ts`'s `coordinatedShutdown`), which
  // likewise no longer runs a shutdown-time backup. Registering BOTH used to
  // mean two independent `process.on('SIGTERM', ...)` listeners raced to call
  // `process.exit()` — Node fires every listener for a signal, it does not
  // pick one — and whichever finished first killed the process and aborted
  // the other's in-flight work. Verified empirically: the real WAL checkpoint
  // (`closeDbWithLease`'s `PRAGMA wal_checkpoint(TRUNCATE)`, run from
  // `coordinatedShutdown`'s `closeAllAdapters()` step) routinely never
  // completed — the WAL file was byte-identical after a "clean" shutdown log
  // line. See BACKLOG.md BL-405.
  // BL-e7716825: every entry point that can trigger a direct-stdio shutdown
  // goes through the SAME idempotent handler (see its doc comment above) — a
  // repeated SIGTERM/SIGINT is a no-op that joins the first invocation's
  // in-flight promise instead of re-running the body.
  // `registerDirectStdioShutdownHandlers` itself no-ops (returns null,
  // registers nothing) in BACKEND mode.
  registerDirectStdioShutdownHandlers();

  if (process.env.SOX_PROXY_BACKEND === '1') {
    const socketPath = process.env.SOX_PROXY_BACKEND_SOCKET;
    if (!socketPath) {
      process.stderr.write(
        '[memory-server] SOX_PROXY_BACKEND=1 but SOX_PROXY_BACKEND_SOCKET is unset — cannot bind backend\n',
      );
      process.exit(2);
    }
    // Lazy-require so the direct-stdio path never loads service-proxy.
    const { runBackend } = require('./backend.js') as typeof import('./backend.js');
    // BL-170: defensive .catch — a rejected startup (any cause runBackend itself
    // did not already exit on) must terminate the process, never idle as a
    // zombie relying on Node's default unhandled-rejection crash (which the
    // embed worker thread can outlive when stdio is a dead pipe).
    runBackend({
      socketPath,
      ...(process.env.SOX_PROXY_BACKEND_SCHEMA
        ? { schemaPath: process.env.SOX_PROXY_BACKEND_SCHEMA }
        : {}),
    }).catch((err: unknown) => {
      process.stderr.write(
        `[memory-server] FATAL: backend failed to start: ${String(err)} — exiting (BL-170)\n`,
      );
      process.exit(1);
    });
  } else {
    // ADR-0003 Decision 5: serverInfo.version is DERIVED from the running artifact's
    // content address (short hash) — never a hand-typed '1.1.0'. The MCP initialize
    // response now answers "what code is this?" with the same drift-proof signal as
    // memory_ping.
    void serve(registeredTools, {
      name: 'memory-server',
      version: getContentAddress().short,
    });
  }
}
