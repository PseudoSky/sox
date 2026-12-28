/**
 * memory_recall — deterministic hot path, <50ms.
 * federatedRecall — cross-scope RRF union (design.md §2.7).
 *
 * Algorithm per-store (design.md §2.3):
 *   1. query-embed — ONE real local ONNX/fastembed inference call via `embed()`
 *      (embed.ts:203/:206 → provider.embedSingle(); called at :401 below). This
 *      is NOT a hash projection: the hash backend was removed entirely —
 *      `EmbedBackend = 'auto' | 'real'` (embed.ts:43) and
 *      `createEmbeddingProvider()` throws rather than silently downgrading
 *      (libs/data/CLAUDE.md §2). "Zero LLM/provider calls" below means zero
 *      REMOTE/network LLM calls (no external API dependency) — the local
 *      embedding provider IS invoked once per recall, unavoidably, to embed
 *      the query text.
 *      CAVEAT (historical): BL-254 fixed the dead instrumentation gap on
 *      2026-07-23 — `providerCallCount` is now incremented inside embed(),
 *      so the delta at :930 reflects actual local embed calls. The count
 *      is >0 on every query-path recall (one local ONNX inference per query).
 *      The "zero NETWORK calls" invariant (R1) is guaranteed by the provider
 *      architecture — no remote API is called — not by the counter.
 *   2. parallel: vec0 KNN + FTS5 BM25 + temporal filter
 *   3. graph expand depth-1 over live edges (project store only in federation)
 *   4. RRF (k=60) fusion
 *   5. recency × importance rerank (decay 0.995/h)
 *   6. assemble within token_budget
 *
 * Federation (design.md §2.7) — `federatedRecall` ONLY:
 *   score = scope_weight(scope) · Σ 1/(k+rank), k=60
 *   weights: project=1.0, user=0.6, org=0.4, local=1.0
 *   agent_id match ×1.25 boost; cross-store content-hash dedup; SUPERSEDES suppression.
 *
 * [BL-230] `agent_id` means two DIFFERENT things depending on the entry point — do not
 * carry the federation semantics above into the single-store path:
 *   - `federatedRecall` (below): agent_id match is a ×1.25 scoring BOOST.
 *     A non-matching node still ranks, just lower.
 *   - `memoryRecall` (this function, single-store): agent_id is a HARD FILTER —
 *     `agentFilter` is built at :410 and applied to all three candidate
 *     channels: the vec0 KNN query (:419), the FTS5 BM25 query (:450), and the
 *     temporal-recency query (:465). A non-matching node cannot appear at all.
 *     An empty/absent agent_id disables the filter entirely (it does NOT
 *     filter to the empty string).
 * Tuning ranking off the federation comment alone will mislead you about which rows are even
 * eligible in the single-store case.
 *
 * NOTE: the `:line` citations above are point-in-time (verified against this
 * file as of this edit) — they will drift as the file grows. If a citation
 * looks off by more than a few lines, trust the described behavior/symbol
 * name over the number and re-grep.
 */

import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { embed, vecToJson, getProviderCallCount, getLastEmbedSuccessAtMs, getEmbedReadiness } from './embed.js';
import type { EmbedReadiness } from '@adhd/sox-embedding-provider';
import { log as tlog } from './telemetry.js';
import { openDbReadOnly } from './db.js';
import { buildFilterClause, rrfScore } from '@adhd/sox-hybrid-search';
import type { StoreAdapter } from '@adhd/sox-store-adapter';
import { resolveKnowledgeConfig } from './config.js';
import { assessCoverage, type CoverageEnvelope } from './coverage.js';
import { buildMetadataPredicate, type MetadataPredicate } from './memory-filters.js';

// ── Query-embed timeout (read-path guard) ─────────────────────────────────────
//
// `memory_recall` advertises "<50ms, zero LLM" — it is a READ path and must
// never hang, even when the shared embed provider is backed up (e.g. an
// enrich-tick storm saturating the single fastembed child-process IPC queue;
// live-observed embed_duration_ms p50 ≈ 25 minutes during such an incident).
//
// `embed()` (embed.ts) has NO cancellation hook — the underlying worker-thread
// provider cannot be aborted, so a call that never settles will hang the
// `await embed(query)` below FOREVER. The pre-existing try/catch at the call
// site only handles a REJECTED promise; a promise that never settles never
// reaches either branch. embed-pipeline.ts's `embedWithTimeout()` races
// exactly this scenario for the heal path (SOX_EMBED_HEAL_TIMEOUT_MS,
// default 120s) but that file is owned by another agent during this
// incident and its 120s budget is far too generous for an interactive read
// — a caller of memory_recall should never wait minutes for a query embed.
// This is a minimal, recall-local duplicate of that same race pattern with a
// read-appropriate default, so a stalled provider degrades the vec channel
// gracefully to BM25/temporal-only (the exact fallback BL-273 already wired
// via `embedVecFailed` below) instead of hanging the whole recall forever.
const DEFAULT_RECALL_EMBED_TIMEOUT_MS = 3000;

/**
 * (819a416b) COLD-start-aware budget. Under the embedding funnel the shared
 * embed host exits after `EMBED_HOST_IDLE_EXIT_MS` idle, and the next request
 * pays a host respawn + model load (~4.5 s measured by the funnel work, model
 * `init_ms` 902 ms in the 2026-09-25 host log) on top of inference. With a flat
 * 3 s budget the FIRST recall after any idle period always timed out, opened
 * the vec breaker (30 s+ cooldown) and served BM25-only.
 *
 * Telemetry basis (~/.adhd/sox-ecosystem/embed-host/logs, `request.finish`
 * `response_ms`): 2026-09-24 n=684 warm p50 411 / p95 5392; 2026-09-25 n=1908
 * p50 631 / p95 4503; first request after a pool grow / init / >60 s idle:
 * p95 1181 (09-24) and 3361 (09-25), max 12158. Those are HOST-side times —
 * a cold path additionally pays the client-side host spawn. 12 s covers the
 * observed cold max plus the spawn, while a warm recall keeps the 3 s read
 * budget.
 *
 * "Cold" (gets the cold budget) = ANY of:
 *   - no successful embed in this process yet, or none within the host's
 *     idle-exit window (the host has most likely retired);
 *   - the provider's own readiness says the host is not warm — no live
 *     connection to a host that has served this process since connecting
 *     (retired, died, reset, never spawned), so the next embed dials/spawns
 *     and loads the model. The last-success stamp alone cannot see a host
 *     that retired or died early;
 *   - embeds are already in flight on this process's client (write/heal/
 *     warmup): the query queues behind them on the host. Measured 2026-09-26
 *     03:06:18Z: the first recall after a restart had a WARM host, but queued
 *     behind a write and a heal embed (host `queue_depth:1`, `response_ms`
 *     2245 vs `work_ms` 1153) plus a 1180 ms client main-thread block, and
 *     lost the 3 s race by 212 ms. That is the incident this budget closes.
 * The explicit `SOX_RECALL_EMBED_TIMEOUT_MS` tuning override, when set,
 * governs ALL cases (an operator/test pinning the guard means exactly that
 * value) and is never treated as cold.
 */
export const RECALL_EMBED_TIMEOUT_WARM_MS = DEFAULT_RECALL_EMBED_TIMEOUT_MS;
export const RECALL_EMBED_TIMEOUT_COLD_MS = 12_000;
/** The funnel host's idle-exit window (60 s): past it, assume a cold host. */
export const EMBED_HOST_IDLE_EXIT_MS = 60_000;

/** Why a recall embed got the budget it got (telemetry + breaker policy). */
export type RecallEmbedBudgetReason =
  | 'override'
  | 'no_success_yet'
  | 'idle_exit'
  | 'host_not_warm'
  | 'contended'
  | 'warm';

export interface RecallEmbedBudget {
  timeoutMs: number;
  /** True when the cold budget applies (cold start OR contended). */
  cold: boolean;
  reason: RecallEmbedBudgetReason;
}

/** Pure: the recall embed budget for a last-success stamp and the provider's
 *  readiness (`null` = the provider cannot tell; the stamp alone decides). */
export function recallEmbedBudgetFor(
  nowMs: number,
  lastEmbedSuccessAtMs: number,
  envRaw?: string,
  readiness?: EmbedReadiness | null,
): RecallEmbedBudget {
  const n = envRaw ? parseInt(envRaw, 10) : NaN;
  if (Number.isFinite(n) && n > 0) return { timeoutMs: n, cold: false, reason: 'override' };
  const cold = (reason: RecallEmbedBudgetReason): RecallEmbedBudget => ({
    timeoutMs: RECALL_EMBED_TIMEOUT_COLD_MS,
    cold: true,
    reason,
  });
  if (lastEmbedSuccessAtMs === 0) return cold('no_success_yet');
  if (nowMs - lastEmbedSuccessAtMs >= EMBED_HOST_IDLE_EXIT_MS) return cold('idle_exit');
  if (readiness && !readiness.warm) return cold('host_not_warm');
  if (readiness && readiness.pending > 0) return cold('contended');
  return { timeoutMs: RECALL_EMBED_TIMEOUT_WARM_MS, cold: false, reason: 'warm' };
}

/** Pure: the recall embed budget in ms (see `recallEmbedBudgetFor`). */
export function recallEmbedTimeoutMsFor(
  nowMs: number,
  lastEmbedSuccessAtMs: number,
  envRaw?: string,
  readiness?: EmbedReadiness | null,
): number {
  return recallEmbedBudgetFor(nowMs, lastEmbedSuccessAtMs, envRaw, readiness).timeoutMs;
}

function resolveRecallEmbedBudget(): RecallEmbedBudget {
  return recallEmbedBudgetFor(
    Date.now(),
    getLastEmbedSuccessAtMs(),
    process.env['SOX_RECALL_EMBED_TIMEOUT_MS'],
    getEmbedReadiness(),
  );
}

function resolveRecallEmbedTimeoutMs(): number {
  return resolveRecallEmbedBudget().timeoutMs;
}

class RecallEmbedTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`embed() timed out after ${timeoutMs}ms (recall read-path guard)`);
    this.name = 'RecallEmbedTimeoutError';
  }
}

// ── Per-process embed circuit breaker ──────────────────────────────────────
//
// A single embed() timeout means the provider is currently backed up — the
// NEXT recall calling embed() again immediately just pays the same 3s guard
// for the same reason. After a timeout the circuit OPENS: every recall that
// arrives while it is open skips the query embed entirely and goes straight
// to FTS/temporal (the existing BL-273 `embedVecFailed` degradation path) —
// a user recall NEVER pays the embed-timeout cost while the breaker is open,
// not even the first one after the timeout (there is no more "the next
// caller becomes the probe and blocks on the real query embed" mode).
//
// Recovery is driven by a single-flight BACKGROUND probe
// (`embed('breaker-probe', 'recall')`, bounded by the same recall embed
// timeout guard) fired from inside a recall that finds the circuit open and
// probe-eligible (`recallVecProbeInFlight === false` and the backoff has
// elapsed). The probe is NOT awaited by the recall that launches it — it
// runs after that recall has already gone FTS-only. Only the probe's own
// settlement (success or timeout) may clear `recallVecProbeInFlight`
// (`closeRecallVecCircuit`'s `isProbeSettlement` param) — nothing else may,
// since nothing else calls embed() while the circuit is open. Probe success
// closes the circuit and resets the backoff to the base cooldown; probe
// timeout reopens the circuit with the backoff DOUBLED, capped at
// SOX_RECALL_VEC_COOLDOWN_MAX_MS, so a provider outage backs off instead of
// re-probing every recall.
const DEFAULT_RECALL_VEC_COOLDOWN_MS = 30000;
const DEFAULT_RECALL_VEC_COOLDOWN_MAX_MS = 300000;

function resolveRecallVecCooldownMs(): number {
  const raw = process.env['SOX_RECALL_VEC_COOLDOWN_MS'];
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RECALL_VEC_COOLDOWN_MS;
}

function resolveRecallVecCooldownMaxMs(): number {
  const raw = process.env['SOX_RECALL_VEC_COOLDOWN_MAX_MS'];
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_RECALL_VEC_COOLDOWN_MAX_MS;
}

/** Wall-clock timestamp the circuit was last opened (0 when closed). */
let recallVecCircuitOpenedAt = 0;
/** Current backoff between probe attempts; 0 when closed, doubles on each probe timeout. */
let recallVecCurrentCooldownMs = 0;
/** Wall-clock timestamp the next probe is allowed to fire. */
let recallVecNextProbeAt = 0;
/** True while the single allowed background probe embed is in flight. */
let recallVecProbeInFlight = false;
/**
 * (819a416b) Consecutive cold-start EPISODES that have timed out (budget
 * reason no_success_yet | idle_exit | host_not_warm). ONE such episode is a
 * slow host spawn + model load, not a backed-up provider — it degrades that
 * recall but does not open the breaker. A second consecutive one does (a host
 * that cannot come up inside 12 s twice running is an outage; without this
 * bound every recall would keep paying the cold budget). A CONTENDED timeout
 * (warm host, queue ahead) still opens the breaker at once: a backlog is
 * exactly what the breaker exists for, and a sustained one would otherwise
 * make every recall pay 12 s.
 *
 * Counts EPISODES, not recalls (fix for the concurrent-recall bug): two
 * recalls racing the same post-restart host spawn both time out on the same
 * cold start, and must count as ONE episode, not two — see
 * `recallVecColdEpisodeStartAt`/`recallVecColdTimeoutCountedEpisodeKey` below.
 * Reset by any successful foreground embed, OR by `resetStaleColdTimeouts`
 * (any background embed success newer than the last counted timeout, or
 * `EMBED_HOST_IDLE_EXIT_MS` of silence since it — fix for the never-expires
 * bug).
 */
let recallVecColdTimeouts = 0;
/**
 * (819a416b) Wall-clock start of the current cold-start episode (0 = none).
 * A cold-start attempt reuses this key when it falls within
 * `RECALL_EMBED_TIMEOUT_COLD_MS` of the episode's start — grouping every
 * recall racing the SAME underlying host spawn under one key — and starts a
 * fresh episode (a new key) once that window has fully elapsed, even with no
 * intervening embed success (a host that fails to come up twice running is
 * two distinct outages, not one).
 */
let recallVecColdEpisodeStartAt = 0;
/**
 * (819a416b) Episode key already counted toward `recallVecColdTimeouts`. A
 * second concurrent cold timeout carrying this same key is a duplicate
 * report from the episode already counted and must not increment again.
 */
let recallVecColdTimeoutCountedEpisodeKey = 0;
/**
 * (819a416b) Wall-clock time of the last counted cold timeout — the basis
 * for `resetStaleColdTimeouts`: a background embed success newer than this,
 * or `EMBED_HOST_IDLE_EXIT_MS` of silence since, means the outage this
 * counter was tracking is over.
 */
let recallVecLastColdTimeoutAt = 0;
/** (819a416b) Consecutive cold-budget episode timeouts that open the breaker. */
export const RECALL_VEC_COLD_TIMEOUTS_TO_OPEN = 2;

/**
 * (819a416b) Clear a stale cold-timeout count. Any embed success — including
 * a BACKGROUND write/heal/warmup embed that never went through this recall
 * path — newer than the last counted cold timeout means the host has come
 * back; `EMBED_HOST_IDLE_EXIT_MS` of silence since the last counted timeout
 * with nothing new means whatever caused it has itself gone quiet long
 * enough that it must not count against the NEXT, independent cold start.
 */
function resetStaleColdTimeouts(nowMs: number): void {
  if (recallVecColdTimeouts === 0) return;
  const staleBySuccess = getLastEmbedSuccessAtMs() >= recallVecLastColdTimeoutAt;
  const staleByIdle = nowMs - recallVecLastColdTimeoutAt >= EMBED_HOST_IDLE_EXIT_MS;
  if (staleBySuccess || staleByIdle) {
    recallVecColdTimeouts = 0;
    recallVecColdEpisodeStartAt = 0;
    recallVecColdTimeoutCountedEpisodeKey = 0;
  }
}

/** Reopen (or first-open) the circuit. Only ever called from: (a) a
 *  foreground embed timeout while closed (first open — probe eligible
 *  immediately), or (b) a probe's own timeout (reopen with doubled backoff). */
function openRecallVecCircuit(): void {
  const now = Date.now();
  if (recallVecCircuitOpenedAt === 0) {
    recallVecCircuitOpenedAt = now;
    recallVecCurrentCooldownMs = resolveRecallVecCooldownMs();
    recallVecNextProbeAt = now;
  } else {
    recallVecCurrentCooldownMs = Math.min(
      recallVecCurrentCooldownMs * 2,
      resolveRecallVecCooldownMaxMs(),
    );
    recallVecNextProbeAt = now + recallVecCurrentCooldownMs;
  }
  recallVecProbeInFlight = false;
}

/** Close the circuit (probe succeeded) and reset the backoff to base.
 *  `isProbeSettlement` must be true — see the file-top docblock: only the
 *  probe's own settlement may clear `recallVecProbeInFlight`, never a
 *  stray/foreground caller, because nothing else calls embed() while open. */
function closeRecallVecCircuit(isProbeSettlement: true): void {
  recallVecCircuitOpenedAt = 0;
  recallVecCurrentCooldownMs = 0;
  recallVecNextProbeAt = 0;
  if (isProbeSettlement) recallVecProbeInFlight = false;
}

/**
 * (BL-a7979853, test-only) Unconditionally resets the module-level embed
 * circuit breaker to closed. Unlike `closeRecallVecCircuit`, this does NOT
 * require `isProbeSettlement` — a test opening the breaker via a real
 * timeout/hanging provider has no probe to settle, and without this reset
 * that state otherwise leaks into every subsequent test in the same file
 * (vitest does not reset module scope between tests, only between files).
 * Never call this from production code paths.
 */
export function __resetRecallVecCircuitForTest(): void {
  recallVecCircuitOpenedAt = 0;
  recallVecCurrentCooldownMs = 0;
  recallVecNextProbeAt = 0;
  recallVecProbeInFlight = false;
  recallVecColdTimeouts = 0;
  recallVecColdEpisodeStartAt = 0;
  recallVecColdTimeoutCountedEpisodeKey = 0;
  recallVecLastColdTimeoutAt = 0;
}

/** (819a416b, test-only) Read-only view of the breaker for assertions. */
export function __recallVecCircuitStateForTest(): { open: boolean; coldTimeouts: number } {
  return { open: recallVecCircuitOpenedAt !== 0, coldTimeouts: recallVecColdTimeouts };
}

/**
 * Fire-and-forget single-flight recovery probe. Caller MUST have already
 * claimed `recallVecProbeInFlight` (set true) before invoking this — this
 * function's only job is to settle the circuit from that probe's outcome.
 */
function runRecallVecProbe(): void {
  embedWithRecallTimeout('breaker-probe', resolveRecallEmbedTimeoutMs()).then(
    () => {
      closeRecallVecCircuit(true);
    },
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      tlog.warn('recall.embed_probe_failed', { error: msg });
      openRecallVecCircuit();
    },
  );
}

/**
 * Race `embed(query)` against a wall-clock timeout. Rejects with a
 * TimeoutError-shaped Error if the embed call has not settled within
 * `timeoutMs` — WITHOUT aborting the underlying call (there is no
 * cancellation hook), so a slow embed may still complete after this promise
 * has already rejected; that stray result is simply discarded by the caller
 * here. The timer is `unref()`d so it can never keep the process alive.
 */
async function embedWithRecallTimeout(query: string, timeoutMs: number): Promise<Float32Array> {
  return new Promise<Float32Array>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      // (819a416b) Settle on the NEXT check phase, not in this timers phase.
      // After a main-thread block (1180 ms measured in the 2026-09-26
      // incident) the embed's reply is already sitting in the socket buffer
      // when this timer fires — the timers phase runs before the poll phase,
      // so rejecting here lets a stalled event loop declare a timeout for an
      // answer that has already arrived. setImmediate runs after poll, so an
      // arrived reply settles first; a genuinely missing one still rejects.
      setImmediate(() => {
        if (settled) return;
        settled = true;
        reject(new RecallEmbedTimeoutError(timeoutMs));
      });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    embed(query, 'recall').then(
      (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

export interface RecallParams {
  query: string;
  scopes?: string[] | undefined;
  agent_id?: string | undefined;
  // BUG-MEMORY-003: `filters.kinds` (string[]) restricts which node.kind values
  // are admitted as recall candidates. Defaults to ['episode'] when omitted —
  // entity/community/session/generic nodes carry no readable content (they are
  // never populated in vec_node or the FTS index; see write.ts's entity-creation
  // path) and are excluded from results unless a caller explicitly opts in via
  // e.g. `filters: { kinds: ['episode', 'entity'] }`.
  filters?: Record<string, unknown> | undefined;
  as_of?: string | undefined;
  token_budget?: number | undefined;
  depth?: number | undefined;
  limit?: number | undefined;
  vec_weight?: number | undefined;
  fts_weight?: number | undefined;
  temporal_weight?: number | undefined;

  // ── Parent-context expansion (PR #5.1, opt-in) ────────────────────────────
  parentContext?: ParentContextConfig;

  // ── Late chunking (PR #5.2, opt-in) ────────────────────────────────────────
  lateChunking?: LateChunkingConfig;
}

/**
 * Per-channel score breakdown for a single recall result.
 *
 * All channel values are non-negative and sum to `total`, which equals the
 * `score` field on the parent RecallResult (within fp tolerance < 1e-10).
 *
 * Channels correspond to the three RRF signals used in the recall pipeline:
 *   vec      — vector (cosine KNN) channel contribution
 *   bm25     — FTS5 BM25 text channel contribution
 *   temporal — recency-importance rerank channel contribution
 *
 * Normalization: each RRF channel is independently normalised via min-max
 * across the candidate set (per-query), weighted, then scaled by the
 * per-result rerank factor (recency × importance).  The breakdown preserves
 * that proportionality: vec + bm25 + temporal === total === score.
 *
 * Cross-query comparability: because each channel is min-max normalised
 * within its own result set, the raw RRF magnitudes (which vary with result
 * count and rank distribution) cancel out.  Scores from two different queries
 * live on the same [0, 1] scale and can be compared meaningfully.
 */
export interface ScoreBreakdown {
  /** Contribution from the vector (cosine KNN) channel. */
  vec: number;
  /** Contribution from the FTS5 BM25 text channel. */
  bm25: number;
  /** Contribution from the temporal-recency-importance rerank. */
  temporal: number;
  /** Sum of all channels — equals score (within fp tolerance). */
  total: number;
}

export interface RecallResult {
  uid: string;
  content: string | null;
  score: number;
  /** Additive per-channel breakdown of score. Present on all results. */
  score_breakdown: ScoreBreakdown;
  t_valid: string | null;
  scope: string;
  provenance: string[];
  importance: number;
  content_hash: string | null;
  agent_id: string | null;

  // ── Expansion fields (empty if not configured) ────────────────────────────
  expandedText: string;
  expansionSources: Array<{
    chunk: { uid: string; content: string | null; name: string | null };
    depth: number;
  }>;
}

export interface RecallResponse {
  results: RecallResult[];
  provider_call_count: number;
  /**
   * (BL-a7979853) True iff the vec (cosine KNN) channel actually produced a
   * usable query embedding for this call — mirrors the gate at the vec0 KNN
   * call site (`queryVecJson` set AND the embed attempt didn't fail/time out
   * the circuit breaker). Distinct from `provider_call_count > 0`: the embed
   * provider is called (incrementing that counter) BEFORE the embed settles,
   * so a call that times out still increments provider_call_count while
   * never producing a query vector — `vec_used` is the correct signal for
   * "did this recall actually search by vector", not the call counter.
   */
  vec_used: boolean;
  filterStats?: {
    candidates_before_filter: number;
    candidates_after_filter: number;
  };
  metadata: {
    totalChunksRetrieved: number;
    totalChunksAfterExpansion: number;
    lateChunkingApplied: boolean;
    /**
     * BL-117: present ONLY when `params.lateChunking?.enabled` was requested
     * but `lateChunkingApplied` is false — a machine-readable reason a caller
     * can branch on to distinguish "ran" from "silently ignored". Absent
     * entirely when late chunking was not requested, or when (hypothetically)
     * it was genuinely applied.
     */
    lateChunkingSkipReason?: string;
    totalTokensAfterExpansion: number;
    expansionTruncated: boolean;
  };
  /**
   * (BL-391) Non-fatal per-channel failures observed while assembling this
   * response — e.g. the FTS/BM25 arm failing (was previously swallowed
   * silently at `catch { /* FTS query may fail on special chars *\/ }`,
   * which made a federated store's BM25 arm dying on Turso's read-only
   * `fts_match` limitation indistinguishable from "no FTS matches found").
   * Absent (or empty) when nothing degraded — never omitted to hide a real
   * failure.
   */
  degradations?: string[];
  /**
   * D-C / K-I6 — the coverage envelope, present on every response. When
   * `abstained` is true the retriever REFUSED to answer (`results` is empty) and
   * `reason` names why; a coverage gap was logged. The obligation is that an
   * out-of-scope query yields a visible gap rather than the nearest held row.
   */
  coverage?: CoverageEnvelope;
  /**
   * SR-3 — the MATCH count for the query's predicate (kind + filters), distinct
   * from the corpus count. `exactness:'eq'` is exact; `'gte'` means the true
   * count exceeded the configured cap and `value` is that cap (an honest lower
   * bound, never a pretended exact).
   */
  count?: { value: number; exactness: 'eq' | 'gte' };
}

// ── Parent-context expansion ──────────────────────────────────────────────────

export interface ParentContextConfig {
  maxDepth?: number;
  maxContextTokens?: number;
  joinStrategy: 'contiguous' | 'separator' | 'structured' | 'truncate-tail';
  separator?: string;
  includeOriginal?: boolean;
}

// ── Late chunking ─────────────────────────────────────────────────────────────

export interface LateChunkingConfig {
  enabled: boolean;
  boundaries: Array<{ startToken: number; endToken: number; metadata?: Record<string, unknown> }>;
  overlapTokens?: number;
}

/**
 * BL-117: genuine late chunking (Günther et al.) mean-pools PER-TOKEN
 * (pre-pool) embeddings over caller-supplied boundary token ranges, so each
 * chunk's vector is contextualised by the surrounding document instead of
 * being embedded in isolation. That requires a token-level embedding matrix
 * (or per-boundary embeddings) to pool from at recall time.
 *
 * Today `vec_node` (schema.ts) stores exactly ONE mean-pooled FLOAT[768]
 * vector per node — the final, already-pooled document embedding. There is
 * no token-level embedding matrix and no persisted chunk-boundary metadata
 * anywhere in the schema to pool from. Recall is also a zero-provider-call
 * hot path (R1) — it cannot legitimately call the embedding provider again
 * per candidate to manufacture the missing data on the fly.
 *
 * Conclusion: late chunking is NOT implementable from data already persisted
 * ingest-side. Previously this flag was accepted and silently reported as
 * `applied: true` while doing nothing (the defect). This helper is the single
 * source of truth for the honest, non-lying answer: never "applied", always a
 * machine-readable reason describing exactly what ingest-side storage would
 * be required to make it real (see BL-117 report for the full remediation
 * plan — out of scope for memory-core, requires libs/data/ingest/** changes).
 */
function evaluateLateChunking(config: LateChunkingConfig | undefined): {
  applied: boolean;
  skipReason?: string;
} {
  if (!config?.enabled) return { applied: false };
  return {
    applied: false,
    skipReason:
      'late_chunking_unsupported: no per-token/pre-pool embedding matrix or persisted ' +
      'chunk-boundary metadata exists ingest-side — vec_node stores exactly one mean-pooled ' +
      'FLOAT[768] vector per node (schema.ts), and memory_recall is a zero-provider-call hot ' +
      'path (R1) so it cannot compute one on the fly. Required ingest-side work: persist ' +
      'per-chunk (or per-token) embeddings plus boundary token offsets at write time.',
  };
}

// ── Error types ───────────────────────────────────────────────────────────────

export class ExpansionOverflowError extends Error {
  constructor(
    message: string,
    public readonly requestedTokens: number,
    public readonly maxTokens: number,
  ) {
    super(message);
    this.name = 'ExpansionOverflowError';
  }
}

const RECENCY_DECAY_PER_HOUR = 0.995;
const DEFAULT_TOKEN_BUDGET = 32000; // was 4000 — too small for doc-scale nodes
const DEFAULT_DEPTH = 1;
const DEFAULT_KNN_LIMIT = 20;
const DEFAULT_FTS_LIMIT = 20;

// Per-signal RRF weights. Temporal is down-weighted (0.4) because recency
// already enters via the recency × importance rerank; giving it equal 1:1:1
// weight double-counted freshness and buried older-but-relevant matches.
const VEC_WEIGHT = 1.0;
const FTS_WEIGHT = 0.8;
const TEMPORAL_WEIGHT = 0.4;

/**
 * Estimate token count (rough: 1 token ≈ 4 chars)
 */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Compute recency decay multiplier.
 * decay = 0.995^hours_since_created
 */
function recencyMultiplier(tCreated: string | null): number {
  if (!tCreated) return 1.0;
  const ageMs = Date.now() - new Date(tCreated).getTime();
  const ageHours = ageMs / (1000 * 60 * 60);
  return Math.pow(RECENCY_DECAY_PER_HOUR, ageHours);
}

/**
 * FEAT-022 — RRF per-rank contribution is the SHARED `rrfScore` primitive from
 * `@adhd/sox-hybrid-search` (the single canonical definition, ADR-0006/0016).
 * The 3-channel min-max normalization, recency×importance rerank, and additive
 * `ScoreBreakdown` remain memory-domain policy on top (they are not part of the
 * shared ranker).
 */
interface NodeRow {
  rowid: number;
  uid: string;
  content: string | null;
  name: string | null;
  summary: string | null;
  importance: number;
  t_created: string | null;
  t_valid: string | null;
  t_invalid: string | null;
  agent_id: string | null;
  content_hash: string | null;
  session_id: string | null;
}

/**
 * Main recall function — executes the full hot path.
 * Invariant R1: zero provider/LLM calls (enforced by not calling any provider).
 */
export async function memoryRecall(
  adapter: StoreAdapter,
  scope: string,
  params: RecallParams,
): Promise<RecallResponse> {
  const {
    query,
    agent_id,
    as_of,
    filters,
    token_budget = DEFAULT_TOKEN_BUDGET,
    depth = DEFAULT_DEPTH,
    limit = 10,
    vec_weight = VEC_WEIGHT,
    fts_weight = FTS_WEIGHT,
    temporal_weight = TEMPORAL_WEIGHT,
  } = params;

  // BL-TELEMETRY-EMBED-GAP: recall entry timestamp — anchors the elapsed_ms
  // fields on 'recall.embed_start' below so backend-side time spent before
  // the query embed (adapter setup, filter parsing, etc.) is attributable
  // instead of invisible between memory_recall's caller and embed.start.
  const recallT0 = performance.now();
  tlog.info('recall.start', { scope, has_query: !!query });

  // BL-TELEMETRY-EMBED-GAP: single-store counterpart of federatedRecall's
  // 'recall.stores_open' (recall.ts:1603) — the adapter here is already open
  // (passed in by the caller, no connection-open step to time), but emitting
  // the same event name/shape right after recall.start keeps any consumer
  // keyed on 'recall.stores_open' from seeing a gap on the non-federated path.
  tlog.info('recall.stores_open', {
    elapsed_ms: Math.round(performance.now() - recallT0),
    opened: 1,
    total: 1,
  });

  // BL-a7979853: hoisted above the try/finally below so the finally block
  // (which fires on every exit path — normal return, early return, or a
  // thrown ExpansionOverflowError) can read the values assigned deeper in
  // the function body. Reassigned in place further down; never re-declared.
  let response: RecallResponse | undefined;
  let degradations: string[] = [];
  let embedVecFailed = false;
  let queryVecJson: string | undefined;
  let beforeCount = 0;

  try {
  // DEBT-SOXGRAPH-001: only the vec channel needs a dialect object anymore —
  // the FTS channel is fully delegated to `adapter.ftsSearch` (store-adapter's
  // A2 API), which owns all per-backend FTS SQL itself.
  const { createVectorDialect } = await import('@adhd/sox-store-adapter');
  const vectorDialect = createVectorDialect(adapter.config.type);

  // BL-316: scale candidate limits with caller's limit when filters are active
  const knnLimit = filters ? Math.max(DEFAULT_KNN_LIMIT, (limit || 20) * 2) : DEFAULT_KNN_LIMIT;
  const ftsLimit = filters ? Math.max(DEFAULT_FTS_LIMIT, (limit || 20) * 2) : DEFAULT_FTS_LIMIT;

  beforeCount = getProviderCallCount();

  // BUG-MEMORY-003: computed unconditionally (not gated behind `if (filters)`
  // below) — the null-content-padding bug reproduces with zero filters
  // supplied, so kind-exclusion must be the default, always-on behavior.
  // Defaults to episode-only; entity/community/session/generic nodes are
  // structurally reachable via the temporal channel (recall.ts:623) and the
  // depth-1 graph-expansion neighbor fetch (recall.ts:834) but carry no
  // readable content — see the `filters` doc comment on RecallParams.
  const kinds = (filters && Array.isArray((filters as Record<string, unknown>)['kinds'])
    ? (filters as Record<string, unknown>)['kinds'] as string[]
    : ['episode']);
  const kindClause = kinds.length > 0 ? ` AND n.kind IN (${kinds.map(() => '?').join(',')})` : '';
  const kindParams: unknown[] = kinds;

  // D-C / ADR-0013 — the resolved knowledge-layer policy (coverage thresholds +
  // count cap). Resolved once per call; a test may override it in-process via
  // `_setKnowledgeConfigForTest` (never an env var).
  const knowledgeCfg = resolveKnowledgeConfig();

  // BL-100: resolve filters into SQL pre-filter clauses. Uses hybrid-search's
  // buildFilterClause for the standard fields (topic, tags, importance_min,
  // project_path, agent_id) and adds time-range + tags_match_all directly.
  let filterSql = '';
  let filterParams: unknown[] = [];
  if (filters && Object.keys(filters).length > 0) {
    // Separate fields that hybrid-search can handle natively from those it cannot.
    // project_path objects {prefix: string} and tags_match_all bool are handled here.
    const nativeFilters: Record<string, unknown> = {};
    const nodeClauses: string[] = [];
    const nodeParams: unknown[] = [];

    for (const [key, value] of Object.entries(filters)) {
      switch (key) {
        case 'project_path': {
          if (value !== undefined && value !== null && typeof value === 'object' && 'prefix' in (value as object)) {
            const prefix = (value as { prefix: string }).prefix;
            nodeClauses.push('(n.project_path = ? OR n.project_path LIKE ?)');
            nodeParams.push(prefix, `${prefix}/%`);
          } else if (typeof value === 'string') {
            nativeFilters[key] = value;
          }
          break;
        }
        case 'tags_match_all':
          // Handled separately below when tags are present
          break;
        case 'kinds':
          // BUG-MEMORY-003: handled unconditionally outside this block (kindClause/
          // kindParams below) — deliberately NOT routed through buildFilterClause's
          // NodeFilter (see recall.ts's `kinds` doc comment on RecallParams and
          // SPEC-BUG-MEMORY-003.md §2/§3 D3). Falling through to `default` here would
          // hand an unrecognized 'kinds' key to buildFilterClause, which stringifies
          // unknown keys into `${key} = ?` extraClauses SQL — a broken `kinds = ?`
          // predicate against a table with no such column.
          break;
        case 't_created_after':
          if (typeof value === 'string') {
            nodeClauses.push('n.t_created > ?');
            nodeParams.push(value);
          }
          break;
        case 't_created_before':
          if (typeof value === 'string') {
            nodeClauses.push('n.t_created < ?');
            nodeParams.push(value);
          }
          break;
        case 'metadata': {
          // SR-3: a `meta.*` predicate, applied store-side. `kinds` and
          // `metadata` are memory-core-native (not hybrid-search NodeFilter
          // fields), so they must NOT fall through to buildFilterClause.
          const pred = buildMetadataPredicate(value as MetadataPredicate, 'n');
          if (pred) {
            nodeClauses.push(pred.sql);
            nodeParams.push(...pred.params);
          }
          break;
        }
        default:
          nativeFilters[key] = value;
      }
    }

    // Use hybrid-search's builder for standard NodeFilter fields
    const { nodeFilter, extraClauses } = buildFilterClause(nativeFilters);

    // Build SQL from nodeFilter (fields that map to node table columns)
    if (nodeFilter.topic !== undefined) {
      if (Array.isArray(nodeFilter.topic)) {
        nodeClauses.push(`n.topic IN (${nodeFilter.topic.map(() => '?').join(',')})`);
        nodeParams.push(...nodeFilter.topic);
      } else {
        nodeClauses.push('n.topic = ?');
        nodeParams.push(nodeFilter.topic);
      }
    }

    if (nodeFilter.tags !== undefined && nodeFilter.tags.length > 0) {
      const tagsMatchAll = (filters as Record<string, unknown>)['tags_match_all'] === true;
      if (tagsMatchAll) {
        const tagClauses = nodeFilter.tags.map(
          () => `EXISTS (SELECT 1 FROM json_each(n.tags) WHERE value = ?)`,
        );
        nodeClauses.push(`(${tagClauses.join(' AND ')})`);
        nodeParams.push(...nodeFilter.tags);
      } else {
        const tagClauses = nodeFilter.tags.map(
          () => `EXISTS (SELECT 1 FROM json_each(n.tags) WHERE value = ?)`,
        );
        nodeClauses.push(`(${tagClauses.join(' OR ')})`);
        nodeParams.push(...nodeFilter.tags);
      }
    }

    if (nodeFilter.importanceMin !== undefined) {
      nodeClauses.push('n.importance >= ?');
      nodeParams.push(nodeFilter.importanceMin);
    }

    // Combine nodeFilter SQL + extraClauses (project_path as string, agent_id, etc.)
    const allSqlParts = [...nodeClauses];
    if (extraClauses.sql) {
      allSqlParts.push(extraClauses.sql.replace(/^AND\s+/, ''));
    }

    if (allSqlParts.length > 0) {
      filterSql = ' AND ' + allSqlParts.join(' AND ');
      filterParams = [...nodeParams, ...extraClauses.params];
    }
  }

  // 1. Query embedding — zero per-query NETWORK calls (R1): embed() always
  //    resolves the real local ONNX/fastembed provider (bge-base-en-v1.5).
  //    There is no hash backend to fall back to — it was removed; see the
  //    file-top docblock for the full trace + the dead-instrumentation caveat
  //    on getProviderCallCount().
  //
  //    BL-273: if embedding is dead (worker process gone), skip vec channel.
  //
  // BL-391: collects non-fatal per-channel failures so a caller can tell
  // "channel found nothing" apart from "channel died silently" — surfaced on
  // RecallResponse.degradations instead of being swallowed by a bare catch.
  if (recallVecCircuitOpenedAt !== 0) {
    // Circuit open: this recall NEVER pays the embed timeout — always go
    // FTS-only. Separately (not awaited, doesn't block this response), claim
    // and fire the single-flight background recovery probe if one isn't
    // already in flight and the backoff has elapsed.
    embedVecFailed = true;
    const now = Date.now();
    if (!recallVecProbeInFlight && now >= recallVecNextProbeAt) {
      recallVecProbeInFlight = true;
      const probeTimeoutMs = resolveRecallEmbedTimeoutMs();
      degradations.push(`vec: skipped — embed breaker open (probe in ${Math.round(probeTimeoutMs / 1000)}s)`);
      runRecallVecProbe();
    } else {
      // Does NOT start with "vec:" — no embed call is attempted on this
      // recall (BL follow-up: provider_call_count must never read 0 beside
      // a "vec: ..." degradation, see recall-provider-call-count-invariant.spec.ts),
      // and this message must not claim a timeout since none occurred here.
      degradations.push('embed breaker open — vec channel skipped (probe already in flight)');
    }
    // Emit the same 'recall.embed_start' marker the non-skipped branch emits
    // (with skipped:true) so any consumer keying off it for a per-request
    // vec-channel start marker sees one on every recall, not just the ones
    // that actually attempted embed.
    tlog.info('recall.embed_start', {
      scope,
      elapsed_ms: Math.round(performance.now() - recallT0),
      skipped: true,
    });
    tlog.warn('recall.embed_circuit_open', { scope });
  } else {
    const budget = resolveRecallEmbedBudget();
    tlog.info('recall.embed_start', {
      scope,
      elapsed_ms: Math.round(performance.now() - recallT0),
      budget_ms: budget.timeoutMs,
      budget_reason: budget.reason,
    });
    // (819a416b) A cold-start attempt (contended is deliberately excluded —
    // it opens the breaker immediately, unconditionally, below) earns/reuses
    // an episode key up front, BEFORE the await — so every recall racing the
    // SAME cold window (e.g. two recalls concurrent right after a restart)
    // computes the SAME key, letting the catch below dedup them to one
    // counted timeout.
    const isColdStartReason =
      budget.reason === 'no_success_yet' || budget.reason === 'idle_exit' || budget.reason === 'host_not_warm';
    let episodeKeyForThisCall = 0;
    if (isColdStartReason) {
      const nowForEpisode = Date.now();
      // (819a416b) Staleness is judged ONLY here, from successes that landed
      // strictly BEFORE this attempt started — never re-checked once this
      // attempt is already in flight. `embedWithRecallTimeout` cannot cancel
      // the underlying embed; a call whose OWN timed-out embed happens to
      // land late (after this attempt's `Date.now()` above but before its
      // catch below runs) stamps `getLastEmbedSuccessAtMs()` too and must
      // NOT be allowed to erase the very episode that stray completion just
      // contributed to.
      resetStaleColdTimeouts(nowForEpisode);
      // New episode when: none yet, OR the current one has already had a
      // timeout counted against it (a fresh cold-start attempt after that is
      // necessarily a NEW outage, whatever its wall-clock gap), OR the cold
      // window has elapsed with nothing counted. The counted-key check makes
      // this exact rather than a `>= RECALL_EMBED_TIMEOUT_COLD_MS` timing
      // race against `setTimeout`, which can fire a hair early against
      // `Date.now()`.
      if (
        recallVecColdEpisodeStartAt === 0 ||
        recallVecColdTimeoutCountedEpisodeKey === recallVecColdEpisodeStartAt ||
        nowForEpisode - recallVecColdEpisodeStartAt >= RECALL_EMBED_TIMEOUT_COLD_MS
      ) {
        recallVecColdEpisodeStartAt = nowForEpisode;
      }
      episodeKeyForThisCall = recallVecColdEpisodeStartAt;
    }
    try {
      const queryVec = await embedWithRecallTimeout(query, budget.timeoutMs);
      queryVecJson = vecToJson(queryVec);
      recallVecColdTimeouts = 0;
      recallVecColdEpisodeStartAt = 0;
      recallVecColdTimeoutCountedEpisodeKey = 0;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      tlog.warn('recall.embed_failed', { error: msg, channel: 'vec' });
      embedVecFailed = true;
      degradations.push(`vec: ${msg}`);
      // Only this foreground call's OWN timeout may first-open the circuit
      // (recallVecCircuitOpenedAt === 0 check inside openRecallVecCircuit).
      // If the circuit is already open by the time we land here, a
      // concurrent recall's probe raced ahead of us — do NOT call
      // openRecallVecCircuit() again: it unconditionally clears
      // recallVecProbeInFlight and doubles the backoff, which would steal
      // the probe's settlement bookkeeping out from under it (only the
      // probe's own settlement may do that — see file-top docblock).
      //
      // (819a416b) A COLD-START EPISODE timeout counts toward
      // RECALL_VEC_COLD_TIMEOUTS_TO_OPEN instead of opening immediately: one
      // cold start must not push the next recalls onto the breaker — and a
      // second concurrent recall timing out in the SAME episode (same key)
      // must not double-count it.
      if (err instanceof RecallEmbedTimeoutError && recallVecCircuitOpenedAt === 0) {
        // (819a416b) NOT re-checked here — see the staleness note above the
        // pre-await block: this attempt's own late-arriving stray embed must
        // not erase the episode its own timeout is about to contribute to.
        const now = Date.now();
        const coldStart = isColdStartReason;
        if (coldStart) {
          if (recallVecColdTimeoutCountedEpisodeKey !== episodeKeyForThisCall) {
            recallVecColdTimeouts++;
            recallVecColdTimeoutCountedEpisodeKey = episodeKeyForThisCall;
            recallVecLastColdTimeoutAt = now;
            tlog.warn('recall.embed_cold_timeout', {
              reason: budget.reason,
              consecutive: recallVecColdTimeouts,
              opens_at: RECALL_VEC_COLD_TIMEOUTS_TO_OPEN,
            });
          } else {
            tlog.warn('recall.embed_cold_timeout', {
              reason: budget.reason,
              consecutive: recallVecColdTimeouts,
              opens_at: RECALL_VEC_COLD_TIMEOUTS_TO_OPEN,
              deduped_same_episode: true,
            });
          }
        }
        if (!coldStart || recallVecColdTimeouts >= RECALL_VEC_COLD_TIMEOUTS_TO_OPEN) {
          recallVecColdTimeouts = 0;
          recallVecColdEpisodeStartAt = 0;
          recallVecColdTimeoutCountedEpisodeKey = 0;
          openRecallVecCircuit();
        }
      }
    }
  }

  // Validity predicate — bi-temporal window.
  //
  // SECURITY (H1): `as_of` is a public MCP tool parameter (memory_recall.as_of,
  // forwarded from the memory-server bundle). It is BOUND as `?`, never
  // interpolated into the SQL string: a crafted value (a single quote + an
  // `OR '1'='1'` / UNION payload) must be treated as a literal, never executed.
  // This mirrors the bundle server's own BL-240 fix one function away
  // (memory-server/src/index.ts — `validityParams = asOf ? [asOf, asOf] : []`).
  // The value appears twice, hence two params. Every query that consumes this
  // predicate below must prepend `validityParams` to its parameter list, in the
  // same order the predicate renders (`t_valid` comparison, then `t_invalid`).
  const validityParams: unknown[] = as_of ? [as_of, as_of] : [];
  const validityPred = as_of
    ? '(n.t_valid IS NULL OR n.t_valid <= ?) AND (n.t_invalid IS NULL OR n.t_invalid > ?)'
    : 'n.t_invalid IS NULL';


  const agentFilter =
    agent_id ? `AND n.agent_id = '${agent_id.replace(/'/g, "''")}'` : '';

  // SR-3 — the MATCH count for this query's predicate (kind + filters), distinct
  // from the corpus count. Capped: above `coverage.countCap` the count is
  // reported `gte` (an honest lower bound), never a pretended exact.
  const computeMatchCount = async (): Promise<{ value: number; exactness: 'eq' | 'gte' }> => {
    const cap = knowledgeCfg.coverage.countCap;
    const row = await adapter.executeGet<{ cnt: number }>(
      `SELECT COUNT(*) as cnt FROM node n WHERE ${validityPred} ${agentFilter} ${filterSql} ${kindClause}`,
      [...validityParams, ...filterParams, ...kindParams],
    );
    const n = row?.cnt ?? 0;
    return n > cap ? { value: cap, exactness: 'gte' } : { value: n, exactness: 'eq' };
  };

  // D-C — a coverage gap is a first-class, logged event (never a silent empty).
  const logCoverageGap = (env: CoverageEnvelope): void => {
    tlog.warn('recall.coverage_gap', {
      scope,
      reason: env.reason ?? 'none',
      threshold_source: env.threshold_source,
      max_similarity: env.signals.max_similarity,
      signal_flatness: env.signals.distribution_flatness,
      signal_entropy: env.signals.topk_entropy,
      signal_decay: env.signals.decay_rate,
    });
  };

  // 2a. Vec0 KNN search
  let vecRows: { node_id: number; distance: number }[] = [];
  if (queryVecJson && !embedVecFailed) {
    const queryVec = JSON.parse(queryVecJson) as number[];
    const { sql: dialectSql, args: dialectArgs } = vectorDialect.topKQuery(
      'vec_node', 'embedding', queryVec, knnLimit, 'cosine',
    );
    // DEBT-011: the dialect's topKQuery no longer joins the graph `node` table.
    // The `n.`-aliased predicates below are re-fused via a subquery in the
    // __PLACEHOLDER__ predicate seam (v.node_id IN (SELECT n.rowid FROM node n
    // WHERE …)) — the seam is a WHERE-predicate seam, not a relation seam.
    const filterClauses = [validityPred, agentFilter, filterSql, kindClause].filter(Boolean).join(' ');
    const vecSql = dialectSql.replace(
      '__PLACEHOLDER__',
      `v.node_id IN (SELECT n.rowid FROM node n WHERE ${filterClauses})`,
    );
    const vecParams: unknown[] = [...dialectArgs, ...validityParams, ...filterParams, ...kindParams];
    const vecResult = await adapter.executeAll<{ node_id: number; distance: number }>(vecSql, vecParams);
    vecRows = vecResult.rows;
    // BL-367: stable secondary sort on node_id to break EXACT distance ties
    // deterministically. Exactly-tied distances are common, not an edge
    // case — orthogonal candidates against a query vector routinely tie at
    // the same value — and neither backend's own KNN ordering documents (or
    // guarantees) what breaks a tie: vec0's internal search order and
    // Turso's vector-index iteration order were measured to disagree on an
    // identical corpus, which corrupted cross-backend rank parity (BL-367).
    // vec0 KNN queries reject a compound `ORDER BY distance, <col>` clause
    // (empirically: "Only a single 'ORDER BY distance' clause is allowed on
    // vec0 KNN queries"), so this can't be pushed into SQL for that side —
    // applying it here in JS, uniformly for both dialects, keeps the
    // tiebreak identical everywhere instead of two mechanisms that could
    // drift apart.
    vecRows = [...vecRows].sort((a, b) => a.distance - b.distance || a.node_id - b.node_id);
  }

  // Build rowid → vec rank map
  const vecRanks = new Map<number, number>();
  vecRows.forEach((r, i) => vecRanks.set(r.node_id, i + 1));

  // 2b. FTS BM25 search (text search) — DEBT-SOXGRAPH-001: fully delegated to
  // store-adapter's A2 API. `adapter.ftsSearch` owns ALL per-backend FTS SQL
  // (the SQLite FTS5 fts_node shadow-table match/rank join vs the Turso
  // Tantivy fts_match/fts_score functions on node), token normalization
  // (trim → lowercase → split → drop-empties), the BL-367 multi-term
  // `"t1" OR "t2"` match-query form, the `n` base-table alias on BOTH
  // backends (so the n.-prefixed predicates below need no stripping), and the
  // capability gate (`capabilities.fts === false` → `[]`). memory-core no
  // longer assembles any FTS SQL above store-adapter — the old
  // matchClause/scoreClause branch and the `n.`-alias-stripping hacks are
  // deleted. Rows come back already ordered best-first (score normalized to
  // higher = better on both engines), which is exactly the order the
  // hand-assembled arm produced (SQLite: ascending rank ≡ descending score;
  // Turso: engine ties fall through to the same scan order — verified
  // empirically for the DEBT-SOXGRAPH-001 parity corpus on both backends).
  const ftsRowids = new Map<number, number>();
  try {
    const ftsRows = await adapter.ftsSearch<{ rowid: number }>(
      'node',
      ['content', 'name', 'summary'],
      query,
      {
        limit: ftsLimit,
        // F1 (fix/debt-soxgraph-001): join the predicate fragments with
        // spaces, exactly like the vec channel does above (recall.ts:546).
        // The previous tight concatenation produced `n.t_invalid IS NULLAND
        // n.agent_id = ...` whenever agent_id was set — a syntax error on
        // BOTH backends, swallowed by the BL-391 catch into degradations,
        // which silently zeroed the whole FTS/BM25 channel for every
        // agent-scoped recall. A space-joined array makes it impossible for
        // any future fragment to reintroduce the bug by omitting its leading
        // or trailing space. (The as_of form `)AND` was lexically valid; the
        // bug was specific to the default `IS NULL` predicate + a non-empty
        // agentFilter.)
        where: [validityPred, agentFilter, filterSql, kindClause].filter(Boolean).join(' '),
        params: [...validityParams, ...filterParams, ...kindParams],
      },
    );
    ftsRows.forEach((r, i) => ftsRowids.set(r.rowid, i + 1));
  } catch (err) {
    // BL-391: the FTS/BM25 arm can fail for a benign reason (special-char
    // query syntax) OR because the underlying connection cannot run
    // fts_match at all (Turso read-only federation connections, before the
    // allowFtsInReadonly fix — "Resource is read-only"). Either way this
    // degrades results (BM25 signal silently missing) rather than failing
    // the whole recall, but the degradation itself must be observable —
    // record it instead of swallowing it outright.
    const msg = err instanceof Error ? err.message : String(err);
    tlog.warn('recall.fts_failed', { error: msg, channel: 'fts' });
    degradations.push(`fts: ${msg}`);
  }

  // 2c. Temporal filter: recently created nodes (recency signal)
  // NOTE: validityPred and agentFilter use the alias "n", so the table must be aliased as n here.
  const temporalSql = `SELECT n.rowid, n.t_created FROM node n
       WHERE ${validityPred} ${agentFilter} ${filterSql} ${kindClause}
       ORDER BY n.t_created DESC LIMIT ?`;
  const temporalParams: unknown[] = [...validityParams, ...filterParams, ...kindParams, knnLimit];
  const temporalResult = await adapter.executeAll<{ rowid: number; t_created: string }>(temporalSql, temporalParams);
  const temporalRows = temporalResult.rows;

  const temporalRanks = new Map<number, number>();
  temporalRows.forEach((r, i) => temporalRanks.set(r.rowid, i + 1));

  // Collect all candidate rowids
  const allRowids = new Set<number>([
    ...vecRanks.keys(),
    ...ftsRowids.keys(),
    ...temporalRanks.keys(),
  ]);

  if (allRowids.size === 0) {
    // BL-100: compute filterStats even when results are empty, so callers can
    // distinguish filtered-empty from empty-corpus.
    let filterStats: RecallResponse['filterStats'] | undefined;
    if (filterSql) {
      const beforeCount = (await adapter.executeGet<{ cnt: number }>(
        `SELECT COUNT(*) as cnt FROM node n WHERE n.kind = 'episode' AND ${validityPred}`,
        validityParams,
      ))?.cnt ?? 0;
      const afterCount = (await adapter.executeGet<{ cnt: number }>(
        `SELECT COUNT(*) as cnt FROM node n WHERE n.kind = 'episode' AND ${validityPred} ${filterSql}`,
        [...validityParams, ...filterParams],
      ))?.cnt ?? 0;
      filterStats = {
        candidates_before_filter: beforeCount,
        candidates_after_filter: afterCount,
      };
    }
    // BL-117: honestly report late chunking even on the empty-corpus path —
    // a caller who asked for it and got zero results should still learn it
    // was never applied, and why, rather than an empty response masking it.
    const { applied: lcApplied0, skipReason: lcSkip0 } = evaluateLateChunking(params.lateChunking);
    // INVARIANT (BL-391 follow-up): provider_call_count must equal the actual
    // attempted-embed-call delta on every return path, never a hardcoded
    // constant — this path used to hardcode 0 even when the query embed above
    // (:520) had already been attempted (and possibly timed out), producing a
    // response where `provider_call_count: 0` sat directly beside
    // `degradations: ["vec: embed() timed out …"]` — two fields contradicting
    // each other about whether a provider call happened. `provider_call_count`
    // counts CALLS ATTEMPTED (incremented in embed.ts before the provider
    // promise is awaited — see BL-254), not calls that returned a vector;
    // `degradations` is the field that tells the caller whether the attempt
    // succeeded. Computing the same `getProviderCallCount() - beforeCount`
    // delta used by the non-empty path keeps both branches honest and
    // consistent with each other.
    response = {
      results: [],
      provider_call_count: getProviderCallCount() - beforeCount,
      vec_used: !!queryVecJson && !embedVecFailed,
      metadata: {
        totalChunksRetrieved: 0,
        totalChunksAfterExpansion: 0,
        lateChunkingApplied: lcApplied0,
        ...(lcSkip0 ? { lateChunkingSkipReason: lcSkip0 } : {}),
        totalTokensAfterExpansion: 0,
        expansionTruncated: false,
      },
    };
    if (filterStats) response.filterStats = filterStats;
    // D-C / K-I6: an empty candidate set is the clearest no-coverage case — the
    // retriever ABSTAINS (results stay []) and logs the gap. It never invents a
    // nearest-held answer.
    const coverage0 = assessCoverage([], knowledgeCfg);
    response.coverage = coverage0;
    if (coverage0.abstained) logCoverageGap(coverage0);
    response.count = await computeMatchCount();
    // The empty-corpus path must report degradations for exactly the same
    // reason the BL-117 comment above gives for late chunking — and more
    // urgently. This is the MOST dangerous branch to stay silent on: a caller
    // asking "what do you know about X" while the query embed timed out gets
    // `results: []`, which reads as the authoritative "nothing in memory",
    // when the truth is "the vec channel never ran, and the surviving
    // keyword/temporal channels matched nothing". Before this line the
    // degradations collected above (`vec: embed() timed out …`) were built and
    // then dropped on this return, so the one case where a caller most needs
    // the warning was the one case that never carried it. Mirrors the
    // non-empty path's own rule at the bottom of this function — emitted only
    // when non-empty, so a clean empty recall keeps its exact prior shape.
    if (degradations.length > 0) response.degradations = degradations;
    return response;
  }

  // 3. RRF fusion scores — compute per-channel raw contributions first so we
  //    can min-max normalise them across the candidate set for the breakdown.
  interface RrfChannels {
    vecRaw: number;   // vec_weight * rrfScore(vecRank), 0 if absent
    ftsRaw: number;   // fts_weight * rrfScore(ftsRank), 0 if absent
    tempRaw: number;  // temporal_weight * rrfScore(tempRank), 0 if absent
    total: number;    // sum
  }
  const rrfChannels = new Map<number, RrfChannels>();
  const rrfScores = new Map<number, number>();
  for (const rowid of allRowids) {
    const vr = vecRanks.get(rowid);
    const fr = ftsRowids.get(rowid);
    const tr = temporalRanks.get(rowid);
    const vecRaw  = vr !== undefined ? vec_weight      * rrfScore(vr) : 0;
    const ftsRaw  = fr !== undefined ? fts_weight      * rrfScore(fr) : 0;
    const tempRaw = tr !== undefined ? temporal_weight * rrfScore(tr) : 0;
    const total   = vecRaw + ftsRaw + tempRaw;
    rrfChannels.set(rowid, { vecRaw, ftsRaw, tempRaw, total });
    rrfScores.set(rowid, total);
  }

  // Per-query min-max normalisation of each channel across all candidates.
  // This makes scores from two different queries land on the same [0, 1] scale.
  function minMaxNorm(vals: number[]): number[] {
    if (vals.length === 0) return [];
    let mn = Infinity, mx = -Infinity;
    for (const v of vals) { if (v < mn) mn = v; if (v > mx) mx = v; }
    const range = mx - mn;
    // f2237d6d: a degenerate (range === 0) channel is either
    // (a) every candidate genuinely tied on a REAL non-zero signal — collapse
    // to 1.0 so that channel still reports a proportional share, or
    // (b) the channel never contributed anything at all (mn === mx === 0,
    // e.g. the vec channel was skipped for the whole recall — breaker open,
    // embed timeout, or every raw value is legitimately 0 because no
    // candidate matched that channel) — collapse to 0 so a non-contributing
    // channel never fabricates a share of the score. Before this fix, case
    // (b) was indistinguishable from case (a) and every constant-zero
    // channel (including "vec never ran") was normalised to 1.0, so
    // score_breakdown reported a vec/fts/temporal contribution for a channel
    // that supplied zero raw signal to the ranking.
    if (range === 0) return vals.map((v) => (v === 0 ? 0 : 1.0));
    return vals.map((v) => (v - mn) / range);
  }

  const rowidOrder = [...allRowids]; // stable ordering for normalisation
  const vecNormArr   = minMaxNorm(rowidOrder.map((id) => rrfChannels.get(id)!.vecRaw));
  const ftsNormArr   = minMaxNorm(rowidOrder.map((id) => rrfChannels.get(id)!.ftsRaw));
  const tempNormArr  = minMaxNorm(rowidOrder.map((id) => rrfChannels.get(id)!.tempRaw));

  // Store per-candidate normalised channel values (used later in addResult).
  interface NormChannels { vecNorm: number; ftsNorm: number; tempNorm: number }
  const normChannels = new Map<number, NormChannels>();
  for (let i = 0; i < rowidOrder.length; i++) {
    normChannels.set(rowidOrder[i]!, {
      vecNorm:  vecNormArr[i]!,
      ftsNorm:  ftsNormArr[i]!,
      tempNorm: tempNormArr[i]!,
    });
  }

  // 4. Fetch node details for all candidates
  const rowidList = [...allRowids].join(',');
  const nodeResult = await adapter.executeAll<NodeRow>(
    `SELECT rowid, uid, content, name, summary, importance, t_created, t_valid, t_invalid, agent_id, content_hash, session_id
     FROM node WHERE rowid IN (${rowidList})`,
  );
  const nodes = nodeResult.rows;

  // Filter by validity
  const validNodes = nodes.filter((n) => {
    if (as_of) {
      const validStart = !n.t_valid || n.t_valid <= as_of;
      const validEnd = !n.t_invalid || n.t_invalid > as_of;
      return validStart && validEnd;
    }
    return n.t_invalid === null;
  });

  // 5. Rerank: rrf_score × recency × importance
  //
  // score_breakdown design:
  //   The final score is: baseRrf × rerank, where rerank = recency × (0.5 + 0.5×imp).
  //   We decompose the score into three additive channels whose sum equals the final
  //   score exactly:
  //     vec_contrib      = vecNorm  × rerank × (1/normTotal)  [proportional share]
  //     bm25_contrib     = ftsNorm  × rerank × (1/normTotal)
  //     temporal_contrib = tempNorm × rerank × (1/normTotal)
  //   where normTotal = vecNorm + ftsNorm + tempNorm (sum of normalised values).
  //   The normalised channel values are per-query min-max scaled so scores from
  //   different queries are comparable.
  //
  //   Degenerate case (BL-167): min-max normalisation can legitimately collapse
  //   every channel to 0 for a node whose raw per-channel value equals that
  //   channel's minimum across the whole candidate set on ALL THREE channels
  //   simultaneously (e.g. a node whose only contributing channel is also that
  //   channel's minimum). When that happens normTotal === 0 even though
  //   finalScore > 0 (baseRrf, and therefore finalScore, are driven by raw —
  //   not normalised — magnitudes). In that case we fall back to splitting the
  //   score proportionally by *raw* RRF channel contribution instead
  //   (rc.vecRaw/rc.ftsRaw/rc.tempRaw, whose sum rc.total is exactly baseRrf by
  //   construction — see step 3 above), so the identity below always holds
  //   rather than only holding "usually":
  //
  //   This guarantees: vec_contrib + bm25_contrib + temporal_contrib === score
  //   for every node, and each channel value is in [0, score].
  const ranked = validNodes.map((n) => {
    const baseRrf = rrfScores.get(n.rowid) ?? 0;
    const recency = recencyMultiplier(n.t_created);
    const imp = (n.importance ?? 1.0) / 10.0; // normalize 1..10 → 0.1..1.0
    const rerank = recency * (0.5 + 0.5 * imp);
    const finalScore = baseRrf * rerank;

    const nc = normChannels.get(n.rowid) ?? { vecNorm: 0, ftsNorm: 0, tempNorm: 0 };
    const normTotal = nc.vecNorm + nc.ftsNorm + nc.tempNorm;
    const rc = rrfChannels.get(n.rowid);
    let vecContrib = 0, bm25Contrib = 0, tempContrib = 0;
    if (normTotal > 0) {
      vecContrib  = finalScore * (nc.vecNorm  / normTotal);
      bm25Contrib = finalScore * (nc.ftsNorm  / normTotal);
      tempContrib = finalScore * (nc.tempNorm / normTotal);
    } else if (rc && rc.total > 0) {
      // BL-167 fallback: normalisation collapsed to 0 but the raw RRF total
      // (and therefore finalScore) is positive. Split by raw contribution so
      // vec + bm25 + temporal === total still holds exactly.
      vecContrib  = finalScore * (rc.vecRaw  / rc.total);
      bm25Contrib = finalScore * (rc.ftsRaw  / rc.total);
      tempContrib = finalScore * (rc.tempRaw / rc.total);
    }
    // else: rc.total === baseRrf === 0 here too, so finalScore is also 0 and
    // leaving all three channels at 0 still satisfies the invariant (0 === 0).

    const breakdown: ScoreBreakdown = {
      vec:      vecContrib,
      bm25:     bm25Contrib,
      temporal: tempContrib,
      total:    finalScore,
    };
    return { node: n, score: finalScore, breakdown };
  });

  ranked.sort((a, b) => b.score - a.score);

  // D-C / K-I6: the coverage boundary check, run BEFORE assembling results. When
  // the candidate set shows no coverage of the query, ABSTAIN — return no
  // results (never the nearest held row) and log the gap. The absolute signal is
  // the raw vector similarity (1 − cosine distance) when the vec channel ran.
  const coverageTopSimilarity = vecRows.length > 0 ? 1 - vecRows[0]!.distance : null;
  const coverage = assessCoverage(
    ranked.map((r) => ({ score: r.score })),
    knowledgeCfg,
    { topSimilarity: coverageTopSimilarity },
  );
  if (coverage.abstained) {
    logCoverageGap(coverage);
    const { applied: lcAppliedA, skipReason: lcSkipA } = evaluateLateChunking(params.lateChunking);
    const abstained: RecallResponse = {
      results: [],
      provider_call_count: getProviderCallCount() - beforeCount,
      vec_used: !!queryVecJson && !embedVecFailed,
      coverage,
      count: await computeMatchCount(),
      metadata: {
        totalChunksRetrieved: 0,
        totalChunksAfterExpansion: 0,
        lateChunkingApplied: lcAppliedA,
        ...(lcSkipA ? { lateChunkingSkipReason: lcSkipA } : {}),
        totalTokensAfterExpansion: 0,
        expansionTruncated: false,
      },
    };
    if (degradations.length > 0) abstained.degradations = degradations;
    return abstained;
  }

  // 6. Graph depth-1 expansion via live edges
  const topRowids = ranked.slice(0, limit).map((r) => r.node.rowid);
  const expandedRowids = new Set<number>(topRowids);

  if (depth > 0 && topRowids.length > 0) {
    const validPred = as_of
      ? '(t_valid IS NULL OR t_valid <= ?) AND (t_invalid IS NULL OR t_invalid > ?)'
      : 't_invalid IS NULL';
    const neighborResult = await adapter.executeAll<{ neighbor_id: number }>(
      `SELECT DISTINCT CASE WHEN src IN (${topRowids.join(',')}) THEN dst ELSE src END AS neighbor_id
       FROM edge
       WHERE (src IN (${topRowids.join(',')}) OR dst IN (${topRowids.join(',')}))
         AND t_expired IS NULL AND ${validPred}`,
      validityParams,
    );
    const neighborRows = neighborResult.rows;
    neighborRows.forEach((r) => expandedRowids.add(r.neighbor_id));
  }

  // Fetch expanded nodes not already in ranked
  const alreadyRanked = new Set(topRowids);
  const expandedNew = [...expandedRowids].filter((id) => !alreadyRanked.has(id));
  let expandedNodes: NodeRow[] = [];
  if (expandedNew.length > 0) {
    const nodeValidPred = as_of
      ? '(t_valid IS NULL OR t_valid <= ?) AND (t_invalid IS NULL OR t_invalid > ?)'
      : 't_invalid IS NULL';
    // BUG-MEMORY-003 §1b: no `n` alias on this query (unlike the temporal/vec/FTS
    // channels above), so the un-aliased kind predicate is inlined directly rather
    // than reusing kindClause's ` AND n.kind IN (...)` form.
    const expKindClause = kinds.length > 0 ? ` AND kind IN (${kinds.map(() => '?').join(',')})` : '';
    const expKindParams: unknown[] = kinds.length > 0 ? kindParams : [];
    const expResult = await adapter.executeAll<NodeRow>(
      `SELECT rowid, uid, content, name, summary, importance, t_created, t_valid, t_invalid, agent_id, content_hash, session_id
       FROM node WHERE rowid IN (${expandedNew.join(',')}) AND ${nodeValidPred} ${expKindClause}`,
      [...validityParams, ...expKindParams],
    );
    expandedNodes = expResult.rows;
  }

  // Assemble final results within token_budget
  const results: RecallResult[] = [];
  let tokenCount = 0;
  const sourceCounts = new Map<string, number>();
  const MAX_PER_SOURCE = Math.max(2, Math.ceil(limit / 5));

  const addResult = (node: NodeRow, score: number, provenance: string[], breakdown: ScoreBreakdown) => {
    const text = [node.content, node.name, node.summary]
      .filter(Boolean)
      .join(' ');
    const tokens = estimateTokens(text);
    if (tokenCount + tokens > token_budget && results.length > 0) return false;
    // Per-source diversity cap: prevent one verbose document from filling top-N
    const sourceKey = node.content_hash ?? node.uid;
    const sourceCount = sourceCounts.get(sourceKey) ?? 0;
    if (sourceCount >= MAX_PER_SOURCE) return false;
    sourceCounts.set(sourceKey, sourceCount + 1);
    tokenCount += tokens;
    results.push({
      uid: node.uid,
      content: node.content,
      score,
      score_breakdown: breakdown,
      t_valid: node.t_valid,
      scope,
      provenance,
      importance: node.importance,
      content_hash: node.content_hash ?? null,
      agent_id: node.agent_id ?? null,
      expandedText: '',
      expansionSources: [],
    });
    return true;
  };

  // Add primary results
  for (const { node, score, breakdown } of ranked) {
    const provenance: string[] = [];
    if (vecRanks.has(node.rowid)) provenance.push('vec');
    if (ftsRowids.has(node.rowid)) provenance.push('fts');
    if (temporalRanks.has(node.rowid)) provenance.push('temporal');
    if (!addResult(node, score, provenance, breakdown)) break;
    if (results.length >= limit) break;
  }

  // Add graph-expanded neighbors at reduced score
  for (const node of expandedNodes) {
    if (results.length >= limit) break;
    const baseRrf = rrfScores.get(node.rowid) ?? 0.001;
    const recency = recencyMultiplier(node.t_created);
    const imp = (node.importance ?? 1.0) / 10.0;
    const score = baseRrf * 0.5 * recency * (0.5 + 0.5 * imp);
    // Graph-expanded neighbors get a zero-breakdown (they originate from graph
    // traversal, not from a ranked channel signal).
    const graphBreakdown: ScoreBreakdown = { vec: 0, bm25: 0, temporal: 0, total: score };
    addResult(node, score, ['graph'], graphBreakdown);
  }

  // ── Parent-context expansion ───────────────────────────────────────────────
  // Opt-in: expands each result chunk to include parent/grandparent context.
  // Recursive expansion via DERIVED_FROM edges: chunk → parent → grandparent →
  // ... up to maxDepth. Uses Chunk.parentDocId (session_id) as the join key for
  // parent lookups when DERIVED_FROM edges are absent.
  let expansionTruncated = false;
  let totalTokensAfterExpansion = 0;

  if (params.parentContext && results.length > 0) {
    const pc = params.parentContext;
    const maxDepth = pc.maxDepth ?? 0;
    const maxContextTokens = pc.maxContextTokens ?? 4096;

    // Build lookup maps from validNodes (already fetched candidates) for fast access.
    const nodeByRowid = new Map<number, NodeRow>();
    const nodeByUid = new Map<string, NodeRow>();
    for (const node of validNodes) {
      nodeByRowid.set(node.rowid, node);
      nodeByUid.set(node.uid, node);
    }

    for (const result of results) {
      const sources: Array<{ chunk: { uid: string; content: string | null; name: string | null }; depth: number }> = [];

      // Find the result node's rowid and name for depth 0.
      const resultNode = nodeByUid.get(result.uid);
      const resultName = resultNode?.name ?? null;

      sources.push({
        chunk: { uid: result.uid, content: result.content, name: resultName },
        depth: 0,
      });

      let currentRowid = resultNode?.rowid ?? null;
      let expandedTokens = estimateTokens(result.content ?? '');

      for (let depth = 1; depth <= maxDepth && currentRowid !== null; depth++) {
        // Stop early for truncate-tail when at/beyond limit (further parents won't fit).
        if (pc.joinStrategy === 'truncate-tail' && expandedTokens >= maxContextTokens) {
          expansionTruncated = true;
          break;
        }

        // Find parent via DERIVED_FROM edge.
        const parentEdge = await adapter.executeGet<{ dst: number }>(
          `SELECT dst FROM edge WHERE src = ? AND rel = 'DERIVED_FROM' AND t_expired IS NULL LIMIT 1`,
          [currentRowid],
        );
        if (!parentEdge) {
          // Fallback: parentDocId lookup — session_id IS the parent's UID
          const currentNode = nodeByRowid.get(currentRowid);
          if (currentNode?.session_id) {
            const parentRow = await adapter.executeGet<NodeRow>(
              `SELECT rowid, uid, content, name, summary, importance, t_created, t_valid, t_invalid, agent_id, content_hash
               FROM node WHERE uid = ?`,
              [currentNode.session_id],
            );
            if (parentRow) {
              const parentText = [parentRow.content, parentRow.name, parentRow.summary]
                .filter(Boolean)
                .join(' ');

              if (parentText) {
                const parentTokens = estimateTokens(parentText);
                if (expandedTokens + parentTokens > maxContextTokens) {
                  if (pc.joinStrategy === 'truncate-tail') {
                    expansionTruncated = true;
                    break;
                  }
                  throw new ExpansionOverflowError(
                    `Parent-context expansion exceeds maxContextTokens (${maxContextTokens})`,
                    expandedTokens + parentTokens,
                    maxContextTokens,
                  );
                }
                sources.push({
                  chunk: { uid: parentRow.uid, content: parentRow.content, name: parentRow.name },
                  depth,
                });
                expandedTokens += parentTokens;
              }
              currentRowid = parentRow.rowid;
              continue;
            }
          }
          break;
        }

        const parentRowid = parentEdge.dst;

        // Try in-memory cache first, then fall back to DB query for ancestors
        // outside the initial candidate set.
        let parentRow = nodeByRowid.get(parentRowid);
        if (!parentRow) {
          parentRow = await adapter.executeGet<NodeRow>(
            `SELECT rowid, uid, content, name, summary, importance, t_created, t_valid, t_invalid, agent_id, content_hash, session_id
             FROM node WHERE rowid = ?`,
            [parentRowid],
          ) as NodeRow | undefined;
          if (parentRow) nodeByRowid.set(parentRowid, parentRow); // cache for reuse
        }
        if (!parentRow) break;

        const parentText = [parentRow.content, parentRow.name, parentRow.summary]
          .filter(Boolean)
          .join(' ');

        // Parent with no text: still traverse up (it might be a container node).
        if (!parentText) {
          currentRowid = parentRow.rowid;
          continue;
        }

        const parentTokens = estimateTokens(parentText);
        if (expandedTokens + parentTokens > maxContextTokens) {
          if (pc.joinStrategy === 'truncate-tail') {
            expansionTruncated = true;
            break;
          }
          throw new ExpansionOverflowError(
            `Parent-context expansion exceeds maxContextTokens (${maxContextTokens})`,
            expandedTokens + parentTokens,
            maxContextTokens,
          );
        }

        sources.push({
          chunk: { uid: parentRow.uid, content: parentRow.content, name: parentRow.name },
          depth,
        });
        expandedTokens += parentTokens;
        currentRowid = parentRow.rowid;
      }

      // Build expanded text based on join strategy.
      let expandedText: string;
      const includeOrig = pc.includeOriginal ?? true;
      const orderedSources = includeOrig ? sources : sources.filter((s) => s.depth > 0);

      switch (pc.joinStrategy) {
        case 'contiguous':
          expandedText = orderedSources.map((s) => s.chunk.content ?? '').join(' ');
          break;
        case 'separator':
          expandedText = orderedSources
            .map((s) => s.chunk.content ?? '')
            .filter(Boolean)
            .join(pc.separator ?? '\n\n---\n\n');
          break;
        case 'structured':
          expandedText = orderedSources
            .map((s) => {
              const prefix = s.depth === 0 ? '[CHUNK]' : `[PARENT depth=${s.depth}]`;
              return `${prefix}: ${s.chunk.content ?? ''}`;
            })
            .join('\n\n');
          break;
        case 'truncate-tail':
          expandedText = orderedSources.map((s) => s.chunk.content ?? '').join(' ');
          break;
        default:
          expandedText = orderedSources.map((s) => s.chunk.content ?? '').join(' ');
      }

      result.expandedText = expandedText;
      result.expansionSources = sources;
      totalTokensAfterExpansion += expandedTokens;
    }

    // Re-sort by score after expansion (score unchanged, just metadata).
    results.sort((a, b) => b.score - a.score);
  }

  // ── Late chunking (BL-117) ─────────────────────────────────────────────────
  // See evaluateLateChunking() for the full rationale: genuine late chunking
  // is not implementable from data persisted today, so the flag is honestly
  // reported as NOT applied — never silently flipped to true — with a
  // machine-readable reason a caller can branch on.
  const { applied: lateChunkingApplied, skipReason: lateChunkingSkipReason } =
    evaluateLateChunking(params.lateChunking);

  const afterCount = getProviderCallCount();
  // BL-254: this is the count of LOCAL embed calls, normally 1 on the query path
  // (one uncached ONNX inference to embed the query). It is NOT the zero-network
  // invariant — see the header, §1.
  const providerCallCount = afterCount - beforeCount;

  // BL-100: compute filter stats so callers can distinguish filtered-empty from
  // empty-corpus. This is an additive output field — does not change the tool contract.
  let filterStats: RecallResponse['filterStats'] | undefined;
    if (filterSql) {
      const beforeCount = (await adapter.executeGet<{ cnt: number }>(
        `SELECT COUNT(*) as cnt FROM node n WHERE n.kind = 'episode' AND ${validityPred}`,
        validityParams,
      ))?.cnt ?? 0;
      const afterCount = (await adapter.executeGet<{ cnt: number }>(
        `SELECT COUNT(*) as cnt FROM node n WHERE n.kind = 'episode' AND ${validityPred} ${filterSql}`,
        [...validityParams, ...filterParams],
      ))?.cnt ?? 0;
      filterStats = {
        candidates_before_filter: beforeCount,
        candidates_after_filter: afterCount,
      };
    }

  // Compute expansion-aware metadata.
  // When parent-context expansion is enabled, expansionSources includes the original
  // chunk (depth=0) plus all parents, and totalTokensAfterExpansion tracks the
  // cumulative token count from expansion. When expansion is disabled, use the raw
  // result counts for accurate metadata.
  const expansionEnabled = params.parentContext && results.length > 0;
  const totalChunksAfterExpansion = expansionEnabled
    ? results.reduce((sum, r) => sum + r.expansionSources.length, 0)
    : results.length;
  const finalTokensAfterExpansion = expansionEnabled
    ? totalTokensAfterExpansion
    : tokenCount;

  response = {
    results,
    provider_call_count: providerCallCount,
    // (BL-a7979853) vec_used mirrors the gate at the vec0 KNN call site above
    // (queryVecJson set AND the embed attempt didn't fail/time out) — the
    // single source of truth `recallFromOpenDb` forwards up to
    // `federatedRecall` so its aggregate vec_used/stores_vec_used are derived
    // from actual per-store vec usage, not `provider_call_count`.
    vec_used: !!queryVecJson && !embedVecFailed,
    metadata: {
      totalChunksRetrieved: results.length,
      totalChunksAfterExpansion,
      lateChunkingApplied,
      ...(lateChunkingSkipReason ? { lateChunkingSkipReason } : {}),
      totalTokensAfterExpansion: finalTokensAfterExpansion,
      expansionTruncated,
    },
  };
  if (filterStats) response.filterStats = filterStats;
  // D-C / K-I6 + SR-3: the coverage envelope (not abstained on this path) and the
  // match count travel with every non-abstained response.
  response.coverage = coverage;
  response.count = await computeMatchCount();
  if (degradations.length > 0) response.degradations = degradations;
  return response;
  } finally {
    // BL-a7979853: exactly one persisted outcome event per memoryRecall call,
    // on every exit path (early empty-corpus return, normal return, or a
    // thrown ExpansionOverflowError) — so vec-channel usage is countable from
    // the log across restarts. vec_used mirrors the gate at the vec0 KNN call
    // site above (queryVecJson set AND the embed attempt didn't fail).
    tlog.info('recall.finish', {
      scope,
      vec_used: !!queryVecJson && !embedVecFailed,
      degradations,
      result_count: response?.results?.length ?? 0,
      total_ms: Math.round(performance.now() - recallT0),
      provider_call_count: getProviderCallCount() - beforeCount,
    });
  }
}

// ── Federation (design.md §2.7) ───────────────────────────────────────────────

/**
 * Scope RRF weights (design.md §2.1).
 * project=1.0, user=0.6, org=0.4, local=1.0
 */
export const SCOPE_WEIGHTS: Record<string, number> = {
  project: 1.0,
  user: 0.6,
  org: 0.4,
  local: 1.0,
};

export interface StoreDescriptor {
  scope: string;
  dbPath: string;
}

export interface FederatedRecallResponse {
  results: RecallResult[];
  provider_call_count: number;
  /**
   * (BL-a7979853) True iff ANY per-store recall used its vec channel. A
   * single federated query spans N stores — one store's provider timing out
   * must not mask another store's genuinely-used vector channel, so this is
   * an OR across stores, not `provider_call_count > 0` (see RecallResponse's
   * `vec_used` doc comment for why the call counter is the wrong signal).
   */
  vec_used: boolean;
  /** (BL-a7979853) Count of per-store recalls (out of `stores.length`) whose
   *  own `vec_used` was true — lets a caller distinguish "1 of 5 stores used
   *  vec" from "all 5 did" without re-deriving it from degradations. */
  stores_vec_used: number;
  /**
   * (BL-391) Non-fatal degradations observed across the federated stores —
   * a store's FTS/BM25 arm failing, a store's connection being entirely
   * unreachable, or a per-store recall throwing outright. Each entry is
   * prefixed `scope=<scope>: `. ALWAYS present (empty array when nothing
   * degraded) — federated recall must never look "clean" when an arm
   * quietly died; that silent-degrade-at-whole-store-granularity behavior
   * is exactly what BL-391 exists to close.
   */
  degradations: string[];
}

/**
 * Registry path and helpers.
 */
function registryPath(): string {
  return path.join(process.env['HOME'] ?? '/tmp', '.memory', 'registry.json');
}

export function readRegistry(): Record<string, string> {
  const file = registryPath();
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>;
  } catch (err) {
    // ENOENT is the expected first-run state (no registry yet) — not an error.
    // Any other failure (corrupt JSON, permissions) is a real defect: trace it.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      tlog.warn('registry.read.error', {
        path: file,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return {};
  }
}

export function writeRegistry(scope: string, dbPath: string): void {
  const file = registryPath();
  let registry: Record<string, string> = {};
  try { registry = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>; } catch (err) {
    // ENOENT = first write (no registry yet); anything else is corruption worth tracing.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      tlog.warn('registry.read.error', {
        path: file,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  registry[scope] = dbPath;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(registry, null, 2));
}

/**
 * Discover all installed memory stores (design.md §2.1).
 * Walk cwd → home collecting .memory/*.db + registry.json entries.
 */
export function discoverStores(requestedScopes?: string[]): StoreDescriptor[] {
  const scopes = requestedScopes ?? ['project', 'user', 'org'];
  const found = new Map<string, StoreDescriptor>(); // dbPath → descriptor

  const cwd = process.cwd();
  const home = process.env['HOME'] ?? '/';
  const dirs: string[] = [];

  let cur = cwd;
  while (true) {
    dirs.push(cur);
    if (cur === home) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!dirs.includes(home)) dirs.push(home);

  for (const dir of dirs) {
    const memDir = path.join(dir, '.memory');
    if (!fs.existsSync(memDir)) continue;
    try {
      const files = fs.readdirSync(memDir).filter((f) => f.endsWith('.db'));
      for (const f of files) {
        const scopeName = f.replace('.db', '');
        if (!scopes.includes(scopeName)) continue;
        const dbPath = path.join(memDir, f);
        if (!found.has(dbPath) && fs.existsSync(dbPath)) {
          found.set(dbPath, { scope: scopeName, dbPath });
        }
      }
    } catch (err) {
      // Permission error on a .memory dir — a genuine environment problem worth
      // a durable trace; the store is skipped but must not vanish silently.
      tlog.warn('store.discovery.dir_read_failed', {
        dir: memDir,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const registry = readRegistry();
  for (const [scope, dbPath] of Object.entries(registry)) {
    if (!scopes.includes(scope)) continue;
    if (!dbPath || !fs.existsSync(dbPath)) continue;
    const resolved = path.resolve(dbPath);
    if (!found.has(resolved)) {
      found.set(resolved, { scope, dbPath: resolved });
    }
  }

  return [...found.values()];
}

// Connection cache: dbPath → read-only StoreAdapter connection.
// Keeps connections alive across multiple federatedRecall calls (warm page cache).
const _connCache = new Map<string, StoreAdapter>();

// (BL-391) Last connection-open failure reason per dbPath, so federatedRecall
// can surface WHY a store was excluded instead of it silently vanishing from
// results. Public signature of getFederationConnection() is unchanged
// (StoreAdapter | null) for backward compatibility with existing external
// callers — this is a side-channel federatedRecall reads, not part of the
// return value.
const _connErrors = new Map<string, string>();

export async function getFederationConnection(dbPath: string): Promise<StoreAdapter | null> {
  if (!_connCache.has(dbPath)) {
    try {
      const adapter = await openDbReadOnly(dbPath);
      _connCache.set(dbPath, adapter);
      _connErrors.delete(dbPath);
    } catch (err) {
      _connErrors.set(dbPath, err instanceof Error ? err.message : String(err));
      // Also durable: a store that fails to open in federation is exactly the
      // silent-degrade class BL-391 exists to surface — the side-channel below
      // reaches the caller, but only this trace survives a process crash.
      tlog.warn('federation.connection_open_failed', {
        db_path: dbPath,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }
  return _connCache.get(dbPath) ?? null;
}

export async function closeFederationConnections(): Promise<void> {
  for (const [dbPath, adapter] of _connCache) {
    try { await adapter.close(); } catch (err) {
      tlog.warn('federation.connection_close_failed', {
        db_path: dbPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  _connCache.clear();
}

/**
 * Run per-store hybrid pipeline using a pre-opened connection.
 * Zero LLM calls.
 *
 * (BL-391) Previously this swallowed EVERY failure — including a dead
 * FTS/BM25 arm inside memoryRecall AND an outright throw from memoryRecall
 * itself — down to a bare `[]`, indistinguishable from "this store
 * genuinely has no matches". That is the whole-store swallow: a federated
 * query that lost its BM25 arm (or failed entirely) looked exactly like a
 * clean, successful query with zero hits. Now both memoryRecall's own
 * per-channel degradations AND an outright throw from memoryRecall are
 * returned to the caller instead of being discarded.
 */
async function recallFromOpenDb(
  adapter: StoreAdapter,
  scope: string,
  params: RecallParams,
): Promise<{ results: RecallResult[]; degradations: string[]; vec_used: boolean }> {
  try {
    // (BL-a7979853) vec_used forwarded from memoryRecall's own response —
    // the single source of truth federatedRecall uses to derive its
    // vec_used/stores_vec_used, instead of provider_call_count.
    const res = await memoryRecall(adapter, scope, params);
    return { results: res.results, degradations: res.degradations ?? [], vec_used: res.vec_used };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Keep the BL-391 degradation surface (caller-visible), AND make the total
    // recall failure durably visible — a store that dies entirely mid-recall is
    // the highest-signal event this function can produce.
    tlog.error('federation.recall.store_failed', { scope, error: msg });
    return { results: [], degradations: [`recall failed entirely — ${msg}`], vec_used: false };
  }
}

/**
 * Collect SUPERSEDES targets from a pre-opened adapter.
 */
async function collectSupersededFromDb(adapter: StoreAdapter, suppressed: Set<string>): Promise<void> {
  try {
    const result = await adapter.executeAll<{ superseded_uid: string }>(
      `SELECT n_dst.uid AS superseded_uid
       FROM edge e
       JOIN node n_dst ON n_dst.rowid = e.dst
       WHERE e.rel = 'SUPERSEDES' AND e.t_expired IS NULL`,
    );
    for (const r of result.rows) {
      if (r.superseded_uid) suppressed.add(r.superseded_uid);
    }
  } catch (err) {
    // Supersession suppression failing silently means superseded content can
    // surface in results — trace it rather than dropping the signal.
    tlog.warn('federation.superseded_collect_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Federated recall across multiple scopes (design.md §2.7).
 *
 * Algorithm:
 *   1. WAL fan-out per-store hybrid pipeline (cached connections).
 *   2. scope-weight: score = SCOPE_WEIGHTS[scope] × raw_score
 *   3. agent_id match ×1.25 boost (applied post-recall, not as SQL filter)
 *   4. content-hash dedup: highest scope-weight wins
 *   5. SUPERSEDES suppression (cross-store)
 *   6. Sort by weighted score, assemble within token_budget
 *
 * Invariant R1: zero LLM/provider calls.
 */
export async function federatedRecall(
  stores: StoreDescriptor[],
  params: RecallParams,
): Promise<FederatedRecallResponse> {
  if (!stores || stores.length === 0) {
    tlog.info('recall.federated_finish', {
      scope: 'federated',
      vec_used: false,
      stores_vec_used: 0,
      degradations: [],
      result_count: 0,
      total_ms: 0,
      provider_call_count: 0,
    });
    return { results: [], provider_call_count: 0, vec_used: false, stores_vec_used: 0, degradations: [] };
  }

  const beforeCount = getProviderCallCount();
  // BL-a7979853: hoisted above the try/finally below so the finally block
  // (every exit path) can read them. Reassigned in place further down.
  let results: RecallResult[] = [];
  let federationDegradations: string[] = [];
  // (BL-a7979853) True iff ANY per-store recall actually used its vec
  // channel, and the count of stores that did — derived from each store's
  // OWN memoryRecall response (`recallFromOpenDb`'s vec_used), never from
  // `provider_call_count`. The provider's embed-call counter is incremented
  // in embed.ts BEFORE the embed settles (BL-254), so a store whose query
  // embed times out still bumps that counter — using `providerDelta > 0` as
  // the vec_used gate reported vec_used:true for a federated query where the
  // vec channel never actually produced a usable embedding anywhere.
  let anyStoreVecUsed = false;
  let storesVecUsedCount = 0;
  // BL-TELEMETRY-EMBED-GAP: federated-recall entry timestamp — same purpose
  // as memoryRecall's recallT0 (see its 'recall.start' comment): makes the
  // per-store connection-open cost attributable instead of vanishing into
  // the gap before the first store's embed.start. Hoisted above try/finally
  // (BL-a7979853) so the finally block below can read it.
  const federatedT0 = performance.now();

  try {
  // Distinct event name from the per-store 'recall.start' each memoryRecall
  // call below emits — sharing the name would make one federated query emit
  // N+1 'recall.start' records and over-count any dashboard keyed on it.
  tlog.info('recall.federated_start', { federated: true, store_count: stores.length });

  const { agent_id, token_budget = DEFAULT_TOKEN_BUDGET, limit = 10 } = params;

  // (BL-391) Accumulates every non-fatal degradation across all stores —
  // never dropped. See FederatedRecallResponse.degradations doc comment.
  federationDegradations = [];

  // Use cached connections (warm page cache, amortize open cost).
  interface OpenConn { scope: string; dbPath: string; adapter: StoreAdapter | null }
  const openConns: OpenConn[] = await Promise.all(
    stores.map(async ({ scope, dbPath }): Promise<OpenConn> => {
      const adapter = await getFederationConnection(dbPath);
      return { scope, dbPath, adapter };
    }),
  );
  for (const { scope, dbPath, adapter } of openConns) {
    if (adapter) continue;
    // BL-391: a store that failed to open must not silently vanish from
    // federated results as if it simply had no matches.
    const reason = _connErrors.get(dbPath) ?? 'connection unavailable';
    federationDegradations.push(`scope=${scope}: store unreachable (${dbPath}) — ${reason}`);
  }

  // BL-TELEMETRY-EMBED-GAP: marks store/federation open completion, elapsed
  // since federatedRecall entry — the per-store recall calls below (each
  // logging its own 'recall.embed_start') pick up the clock from here.
  tlog.info('recall.stores_open', {
    elapsed_ms: Math.round(performance.now() - federatedT0),
    opened: openConns.filter((c) => c.adapter !== null).length,
    total: openConns.length,
  });

  // 1. Collect SUPERSEDES targets.
  const suppressedUids = new Set<string>();
  for (const { adapter } of openConns) {
    if (adapter) await collectSupersededFromDb(adapter, suppressedUids);
  }

  // 2. Per-store recall.
  //    agent_id is NOT forwarded as SQL filter — boost applied post-recall.
  const storeParams: RecallParams = { ...params, agent_id: undefined };
  const allStoreResults: Array<{ scope: string; results: RecallResult[] }> = [];
  for (const { scope, adapter } of openConns) {
    if (!adapter) continue;
    const { results, degradations, vec_used } = await recallFromOpenDb(adapter, scope, storeParams);
    allStoreResults.push({ scope, results });
    if (vec_used) {
      anyStoreVecUsed = true;
      storesVecUsedCount += 1;
    }
    for (const d of degradations) federationDegradations.push(`scope=${scope}: ${d}`);
  }

  // 3. Merge with scope weighting + agent_id boost
  interface Candidate {
    result: RecallResult;
    weightedScore: number;
    contentHash: string | null;
    scope: string;
  }
  const candidateMap = new Map<string, Candidate>();

  for (const { scope, results } of allStoreResults) {
    const weight = SCOPE_WEIGHTS[scope] ?? 1.0;

    for (const r of results) {
      let weighted = weight * (r.score ?? 0);
      if (agent_id && r.agent_id === agent_id) {
        weighted *= 1.25;
      }

      const existing = candidateMap.get(r.uid);
      if (!existing || weighted > existing.weightedScore) {
        candidateMap.set(r.uid, {
          result: { ...r, scope },
          weightedScore: weighted,
          contentHash: r.content_hash ?? null,
          scope,
        });
      }
    }
  }

  // 4. Content-hash dedup: keep the highest scope-weight entry per hash
  const hashMap = new Map<string, string>(); // hash → winning uid
  for (const [uid, cand] of candidateMap) {
    const h = cand.contentHash;
    if (!h) continue;
    const winnerUid = hashMap.get(h);
    if (!winnerUid) {
      hashMap.set(h, uid);
    } else {
      const winnerWeight = SCOPE_WEIGHTS[candidateMap.get(winnerUid)?.scope ?? ''] ?? 0;
      const candWeight = SCOPE_WEIGHTS[cand.scope] ?? 0;
      if (candWeight > winnerWeight) {
        hashMap.set(h, uid);
      }
    }
  }
  const dupLosers = new Set<string>();
  for (const [h, winnerUid] of hashMap) {
    for (const [uid, cand] of candidateMap) {
      if (cand.contentHash === h && uid !== winnerUid) {
        dupLosers.add(uid);
      }
    }
  }
  for (const uid of dupLosers) candidateMap.delete(uid);

  // 5. SUPERSEDES suppression
  for (const uid of suppressedUids) candidateMap.delete(uid);

  // 6. Sort + assemble within token_budget
  const sorted = [...candidateMap.values()].sort((a, b) => b.weightedScore - a.weightedScore);

  results = [];
  let tokenCount = 0;
  for (const cand of sorted) {
    if (results.length >= limit) break;
    const r = cand.result;
    const text = [r.content, r.uid].filter(Boolean).join(' ');
    const tokens = Math.ceil((text || '').length / 4);
    if (tokenCount + tokens > token_budget && results.length > 0) break;
    tokenCount += tokens;
    results.push({ ...r, score: cand.weightedScore });
  }

  const afterCount = getProviderCallCount();
  return {
    results,
    provider_call_count: afterCount - beforeCount,
    vec_used: anyStoreVecUsed,
    stores_vec_used: storesVecUsedCount,
    degradations: federationDegradations,
  };
  } finally {
    // BL-a7979853: exactly one persisted outcome event per federatedRecall
    // call, distinct from the per-store 'recall.finish' each memoryRecall
    // call underneath emits (so a federated search is not double-counted
    // with its inner per-store calls). Fires on every exit path.
    //
    // vec_used/stores_vec_used are read off anyStoreVecUsed/storesVecUsedCount
    // (derived from each store's own memoryRecall response), NOT from
    // `getProviderCallCount() delta > 0` — the embed provider's call counter
    // increments before the embed settles (BL-254/embed.ts:391), so a store
    // whose query embed times out still bumps it while never producing a
    // usable vector. Using the delta as the gate reported vec_used:true for
    // a hung/timed-out provider.
    tlog.info('recall.federated_finish', {
      scope: 'federated',
      vec_used: anyStoreVecUsed,
      stores_vec_used: storesVecUsedCount,
      degradations: federationDegradations,
      result_count: results.length,
      total_ms: Math.round(performance.now() - federatedT0),
      provider_call_count: getProviderCallCount() - beforeCount,
    });
  }
}

// ── Helper functions (centralized from client/db.ts) ─────────────────────

/**
 * Check whether an episode is superseded (i.e. some other episode's SUPERSEDES
 * edge points to it via rowid).
 */
export async function isSuperseded(adapter: StoreAdapter, rowid: number): Promise<boolean> {
  const row = await adapter.executeGet<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM edge WHERE dst = ? AND rel = 'SUPERSEDES' AND t_expired IS NULL`,
    [rowid],
  );
  return (row?.cnt ?? 0) > 0;
}

/**
 * Return the UID of the episode that `rowid` supersedes (outbound SUPERSEDES
 * edge from src=rowid to dst). Returns null if no such edge exists.
 */
export async function supersedesUidForRowid(
  adapter: StoreAdapter,
  rowid: number,
): Promise<string | null> {
  const row = await adapter.executeGet<{ uid: string }>(
    `SELECT n.uid FROM edge e
     JOIN node n ON n.rowid = e.dst AND n.t_invalid IS NULL
     WHERE e.src = ? AND e.rel = 'SUPERSEDES' AND e.t_expired IS NULL
     LIMIT 1`,
    [rowid],
  );
  return row?.uid ?? null;
}

/**
 * Resolve the GLOBAL MEMBER_OF community uid for an episode rowid.
 *
 * Defaults to `cluster_scope.kind='global'` (treating legacy NULL scope as
 * global) so that persisted subset lenses never leak into recall's
 * `community_uid` field.
 */
export async function communityUidForRowid(
  adapter: StoreAdapter,
  rowid: number,
): Promise<string | null> {
  const row = await adapter.executeGet<{ uid: string }>(
    `SELECT n2.uid FROM edge e
     JOIN node n2 ON n2.rowid = e.dst AND n2.kind = 'community' AND n2.t_invalid IS NULL
       AND (json_extract(n2.meta, '$.cluster_scope.kind') IS NULL
            OR json_extract(n2.meta, '$.cluster_scope.kind') = 'global')
     WHERE e.src = ? AND e.rel = 'MEMBER_OF' AND e.t_invalid IS NULL
     ORDER BY e.rowid ASC
     LIMIT 1`,
    [rowid],
  );
  return row?.uid ?? null;
}

/**
 * Resolve episode rowids → uids, preserving the input order.
 */
export async function rowidsToUids(
  adapter: StoreAdapter,
  rowids: number[],
): Promise<string[]> {
  if (rowids.length === 0) return [];
  const ph = rowids.map(() => '?').join(',');
  const result = await adapter.executeAll<{ rowid: number; uid: string }>(
    `SELECT rowid, uid FROM node WHERE rowid IN (${ph})`,
    rowids,
  );
  const byRowid = new Map(result.rows.map((r) => [r.rowid, r.uid]));
  return rowids
    .map((r) => byRowid.get(r))
    .filter((u): u is string => typeof u === 'string');
}

/**
 * Parse a JSON tags column value. Returns [] if null, undefined, or malformed.
 */
export function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as string[];
  } catch (err) {
    // Malformed tags JSON in a stored row = data corruption; the row degrades
    // to untagged but the defect must be visible.
    tlog.warn('recall.parse_tags_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return [];
}

/**
 * Expand a leading ~/ to the user's home directory.
 * If `p` is exactly `~`, returns the home directory.
 * Otherwise returns `p` unchanged.
 */
export function expandTilde(p: string): string {
  if (p === '~' || p.startsWith('~/')) {
    return os.homedir() + p.slice(1);
  }
  return p;
}
