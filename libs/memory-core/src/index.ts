/**
 * libs/memory-core — shared internal library for the sox-memory subsystem.
 *
 * PROCESS BOUNDARY CONSTRAINT (BL-11):
 * `openDb()` (better-sqlite3 + sqlite-vec) and `await embed()` with the real ONNX backend
 * MUST NOT run in the same thread — both native addons share a libpthread mutex that is
 * corrupted across async boundaries ("mutex lock failed: Invalid argument").
 *
 * Safe patterns:
 *   1. Route writes through the MCP server process (memory-server handles DB writes; your
 *      process only calls the MCP tool over stdio/socket).
 *   2. Use the embedding-provider's ONNX isolation — `embed()` in this library delegates
 *      to embedding-provider, which runs fastembed in a forked child process
 *      (fastembedProcessHost.ts) and cross-encoder/NLI in a shared worker_threads Worker
 *      (sharedOnnxWorker.ts). Both keep ONNX off the main thread, away from better-sqlite3.
 *   3. Set SOX_EMBED_BACKEND=real to force onnxruntime-node; omit for auto (the default).
 *
 * The worker isolation (option 2) is already active in embed.ts, so direct callers of
 * `openDb()` + `await embed()` in the same process are safe as long as they go through
 * this library's `embed()` export (not a raw onnxruntime-node import). Do NOT bypass the
 * worker boundary by importing onnxruntime-node directly alongside better-sqlite3.
 * The local embedWorker.ts was deleted (BL-289) — all ONNX worker hosting now lives
 * in `@adhd/sox-embedding-provider` (fastembedProcessHost.ts, sharedOnnxWorker.ts).
 *
 * Internal: not published. Consumed by the memory extensions (R9: co-located in bundle):
 *   - extensions/bundles/sox-memory-bundle/members/memory-server
 *   - extensions/bundles/sox-memory-bundle/members/memory-flush
 *   - extensions/bundles/sox-memory-bundle/members/memory-cli
 *   - extensions/bundles/sox-memory-bundle (bundle manifest)
 *
 * BL-162: the memory-daemon member (a supervised Unix-socket writer daemon) was removed —
 * batch enrichment moved in-process into the memory-server writer backend (see
 * enrich-batch.ts runBatchEnrich, invoked directly by memory-server on write and via a
 * periodic in-process loop; no daemon process exists). This is a locality fact about
 * where enrichment runs, not a concurrency-model claim: ADR-0012 supersedes ADR-0007's
 * single-writer invariant — the default Turso backend runs `multiprocess-wal`, where
 * multiple processes hold concurrent write connections to the same store file,
 * serialized through a `-tshm` coordinator sidecar. There is no opt-out.
 *
 * Eliminates the cross-extension ../../../dist/ reach-in (C7, ref:no-cross-extension-reachin).
 */

// ── Database ──────────────────────────────────────────────────────────────────
export { openDb, openDbReadOnly, initScope, migrateAddColumn, expandDbPath, getDb, stampStoreMeta, verifyStoreMeta, setWriterArtifact, getWriterArtifact, setDeepVerifySchedule, getDeepVerifySchedule, setDbOpHooks, EStoreMismatch, STORE_META_KEYS, STORE_SCHEMA_VERSION, closeAllAdapters, closeCachedAdapter, wrapRawDbAsAdapter, getStoreEngineIdentity } from './db.js';
export type { ScopeKind, MemoryScope, DeepVerifyScheduleRole } from './db.js';

// ── Ping health verdict (BL-373 family — ping honesty) ───────────────────────
export { computePingHealthVerdict, DEEP_VERIFY_DEGRADING_STATUSES } from './ping-health.js';
export type { PingHealthInput, PingHealthStatus, PingHealthVerdict } from './ping-health.js';

// ── Typed config surface (ADR-0013 D2/D3) ────────────────────────────────────
export { isBackupStorePath, resolveBackupConfig, DEFAULT_BACKUP_CONFIG, resolveEnrichHealthConfig, DEFAULT_ENRICH_HEALTH_CONFIG, resolveStoreVerifyConfig, DEEP_VERIFY_TIMEOUT_CONFIG_ENV } from './config.js';
// BL-c5249cdd: store-growth gauge (memory_ping) + its typed D3 config.
export {
  resolveStoreGrowthConfig,
  DEFAULT_STORE_GROWTH_CONFIG,
  STORE_GROWTH_ENV,
} from './config.js';
export type { StoreGrowthConfig, ResolvedStoreGrowthConfig } from './config.js';
export {
  readStoreGrowthGauge,
  evaluateStoreGrowthAlarm,
  STORE_GROWTH_REMEDY,
  _resetStoreGrowthAlarmWarningsForTest,
} from './store-growth.js';
export type { StoreGrowthGauge } from './store-growth.js';
export type { BackupConfig, EnrichHealthConfig, StoreVerifyConfig } from './config.js';

// ── Writer lease (SA-8, BL-128) ───────────────────────────────────────────────
export {
  acquireWriteLease,
  releaseWriteLease,
  closeDbWithLease,
  EWriterBusy,
  setLeaseInstanceId,
  getLeaseInstanceId,
  getActiveLease,
  getAllActiveLeases,
  isLeaseHeld,
  _resetAllLeasesForTest,
} from './lease.js';
export type { LeaseInfo } from './lease.js';

// ── Write queue (WP-1, BL-118; observability + time-based backpressure) ───────
export { WriteQueue } from './write-queue.js';
export type { QueueBusyError, QueueError, WriteQueueMetrics, TaskKind } from './write-queue.js';

// ── Shared latency/percentile helpers (promoted from soak/, HF-2) ─────────────
export { percentile, mean, summarizeLatencies, LatencyRing } from './latency-stats.js';
export type { LatencySummary } from './latency-stats.js';

// ── Error taxonomy (WP-2, BL-124) ─────────────────────────────────────────────
export { wrapDbError } from './errors.js';
export type { StorageError, StorageErrorCode } from './errors.js';

// ── Schema ────────────────────────────────────────────────────────────────────
export { PRAGMAS, DDL_BASE, FTS_TRIGGERS, REQUIRED_STORE_TABLES, STORE_CONTENT_TABLE, ddlTableNames } from './schema.js';

// ── Embedding ─────────────────────────────────────────────────────────────────
export {
  EMBED_DIM,
  embed,
  embedText,
  vecToJson,
  vecToBuffer,
  getProviderCallCount,
  resetProviderCallCount,
  getActiveEmbedModel,
  getEmbedState,
  getLastEmbedError,
  getEmbedHealth,
  warmupEmbed,
  getConfiguredEmbedPaths,
  reinitEmbedProvider,
  reembedNodes,
  _resetEmbedSingleton,
  _shutdownEmbedWorker,
  terminateEmbedWorkers,
} from './embed.js';
export type { EmbedBackend, EmbedConfig, EmbedState, EmbedHealth, ReinitEmbedResult } from './embed.js';

// ── Write + invalidate + batch + idempotency ───────────────────────────────────
export {
  memoryWrite,
  memoryWritePhaseA,
  memoryInvalidate,
  memoryWriteBatch,
  memoryWriteBatchPhaseA,
  requestLedgerPrune,
} from './write.js';
export type {
  WriteParams,
  WriteResult,
  WriteError,
  PhaseAOutcome,
  BatchPhaseAOutcome,
  InvalidateParams,
  InvalidateResult,
  InvalidateError,
  BatchItem,
  BatchItemOk,
  BatchItemError,
  BatchItemResult,
  BatchResult,
} from './write.js';

// ── Phase-B embed pipeline (two-phase write, 2026-07-04) ──────────────────────
export {
  applyEmbedding,
  schedulePendingEmbeds,
  flushPendingEmbeds,
  healMissingVectors,
  // BL-88: stale-vector heal — always runs when invoked (SOX_HEAL_STALE_VECTORS was an anti-feature, ADR-0013); the operator surface `memory_curate reheal_stale` drives it.
  // Integrator decides tick wiring at merge — NOT wired in memory-server yet.
  healStaleVectors,
  embedBacklogStats,
  drainBacklog,
  syncEmbedEnabled,
  getEmbedPipelineMetrics,
  _resetEmbedPipelineMetricsForTest,
} from './embed-pipeline.js';

// Clustering observability. `getClusterMetrics` is the READ surface (memory_ping);
// the `record*` functions are deliberately NOT re-exported — they are written by
// cluster.ts alone, and a second writer would make the counters unattributable.
export { getClusterMetrics, _resetClusterMetrics } from './cluster-metrics.js';
export type { ClusterMetrics, JoinOutcome, ClusterPassPath } from './cluster-metrics.js';
export type {
  PendingEmbed,
  EmbedApplyResult,
  SchedulePendingResult,
  HealResult,
  // BL-88: stale-vector heal result type.
  StaleHealResult,
  EmbedBacklogStats,
  EmbedPipelineMetrics,
  // BUG-MEMORYSERVER-EMBED-HEAL-NOOPERATOR-001: the operator/auto-heal drain.
  DrainResult,
} from './embed-pipeline.js';

// ── Deterministic test embedding provider (BL-161 seam; TEST-ONLY) ────────────
// BL-611a711e item 3: MODEL_ID is deliberately NOT re-exported from this main barrel (it would
// widen the package's public npm surface for a test-only constant) — it lives on the
// `@adhd/sox-memory-core/testing` subpath instead, as DETERMINISTIC_TEST_PROVIDER_MODEL_ID. See
// src/testing/index.ts.
export { DeterministicTestProvider, featureHashEmbed } from './embed-test-provider.js';
export { _setEmbedProviderForTest } from './embed.js';

// ── Test-harness operator store-env scrub (BL-7e5be7e8; TEST-ONLY) ───────────
export {
  HOST_CONFIG_ENV_PREFIX,
  OPERATOR_STORE_ENV_KEYS,
  isOperatorStoreEnvKey,
  scrubOperatorStoreEnv,
} from './test-env-scrub.js';

// ── Test-harness embed-path isolation check (BL-57ae788f; TEST-ONLY) ─────────
// BL-611a711e: moved OUT of the main barrel — it now lives at
// src/testing/embed-isolation.ts and is reachable cross-package only via the
// dedicated `@adhd/sox-memory-core/testing` subpath (never via `.`), so it no
// longer ships as part of this package's public npm surface. See
// src/testing/embed-isolation.ts and src/testing/index.ts.

// ── Outbox queue (transactional enrichment triggers — BL-172 / BL-186) ────────
// Producers only: the consumer is memory-server's in-process periodic pass.
// (The unwired createMemoryOutboxQueue/memoryFlush/migrate surface was deleted
// in the BL-183 closeout.)
export {
  enqueueIngest,
  enqueueEnrichFull,
  hasPendingFullEnrich,
} from './outbox-queue.js';

// ── Enrich-stall escalation (BL-413, DEPRECATED → enrich-alarm.ts) ───────────
// A stalled periodic-enrich pass gets a durable, recorded corrective action —
// not just an accurate status string. See enrich-stall.ts for the full story.
// BUG-MEMORYSERVER-EMBED-HEAL-NOOPERATOR-001: these now delegate to the tiered
// alarm (enrich-alarm.ts); the read surface is kept for compatibility.
export {
  checkAndEscalateEnrichStall,
  readEnrichStallEscalation,
  _resetEnrichStallStateForTest,
} from './enrich-stall.js';
export type { EnrichStallEscalation, EnrichStallCheckInput } from './enrich-stall.js';

// ── Enrich/embed pipeline health plane (BUG-MEMORYSERVER-EMBED-HEAL-NOOPERATOR-001) ─
export {
  computePipelineHealthVerdict,
  recordPipelineHealthVerdict,
  readEnrichHealthLedger,
  recordEnrichPass,
  resetEnrichHealthLedger,
  EMPTY_ENRICH_HEALTH_LEDGER,
} from './enrich-health.js';
export type {
  EnrichHealthLedger,
  EnrichPassRecord,
  ComputePipelineHealthInput,
  PipelineHealthVerdict,
  PipelineHealthState,
} from './enrich-health.js';

// ── Tiered enrich/embed alarm (BUG-MEMORYSERVER-EMBED-HEAL-NOOPERATOR-001) ────
export {
  checkAndEscalateEnrichAlarm,
  readEnrichAlarm,
  acknowledgeEnrichAlarm,
  resumeEnrichAlarm,
  resetEnrichAlarm,
  recordAutoHealAction,
  _resetEnrichAlarmStateForTest,
} from './enrich-alarm.js';
export type {
  EnrichAlarmRecord,
  EnrichAlarmLevel,
  EnrichAlarmState,
  EnrichAutoHealAction,
  EnrichAlarmCheckInput,
} from './enrich-alarm.js';

// ── Per-row poison ledger (BUG-MEMORYSERVER-EMBED-HEAL-NOOPERATOR-001) ────────
export {
  recordRowFailure,
  poisonThreshold,
  unpoisonRow,
  unpoisonAll,
  listPoisonedRows,
  countPoisonedRows,
  isRowPoisoned,
} from './enrich-poison.js';
export type { PoisonedRow } from './enrich-poison.js';

// ── Update (in-place editor; two-phase since BL-189) ──────────────────────────
export { memoryUpdate, memoryUpdatePhaseA, deepMerge } from './update.js';
export type { UpdateParams, UpdateResult, UpdateError, UpdatePhaseAOutcome } from './update.js';

// ── Recall + federation ───────────────────────────────────────────────────────
export {
  memoryRecall,
  federatedRecall,
  getFederationConnection,
  closeFederationConnections,
  __resetRecallVecCircuitForTest,
  SCOPE_WEIGHTS,
  readRegistry,
  writeRegistry,
  discoverStores,
  ExpansionOverflowError,
  isSuperseded,
  supersedesUidForRowid,
  communityUidForRowid,
  rowidsToUids,
  parseTags,
  expandTilde,
} from './recall.js';
export type {
  RecallParams,
  RecallResult,
  RecallResponse,
  ScoreBreakdown,
  StoreDescriptor,
  FederatedRecallResponse,
  ParentContextConfig,
  LateChunkingConfig,
} from './recall.js';

// ── Enrichment (write-time + batch) ───────────────────────────────────────────
export { enrichOnWrite, resolveTopicFromPrefix } from './enrich.js';
export type { EnrichOnWriteParams, EnrichOnWriteResult } from './enrich.js';
export type { NearDupResult } from './neardup.js';
export { runBatchEnrich, computeLinkDegree } from './enrich-batch.js';
export { gcOrphanedCommunityState } from './community-gc.js';
export type { BatchEnrichOptions, BatchEnrichResult } from './enrich-batch.js';
export type { ImportanceWeights } from './importance.js';
export { ENRICH_VERSION } from './enrich-version.js';

// ── Durable telemetry sink (memory-core JSONL — see docs/observability/README.md) ──
// BL-413 follow-on: exposed so the memory-server tick lifecycle (enrich.tick.*,
// enrich.pass.*) can emit through the same durable sink as memory-core itself
// instead of console.error to stderr, which never reaches the JSONL and made the
// 22.5h enrich stall invisible to telemetry-based triage.
export { log, withTimedEvent } from './telemetry.js';

// ── BL-348: committed-stage boundary — clustering/enrichment isolated from
//    the embed path in its own child process (see enrich-isolation.ts). ──────
export {
  runEnrichIsolated,
  runEnrichIsolatedGated,
  _setEnrichHostForkResolverForTest,
  killLiveEnrichChildren,
  liveEnrichChildCount,
  terminateEnrichChild,
} from './enrich-isolation.js';
export type {
  EnrichIsolatedResult, EnrichIsolatedOk, EnrichIsolatedErr,
  EnrichIsolationHooks, EnrichChildLostInfo,
} from './enrich-isolation.js';

// ── Internal enrichment helpers (exported for tests) ──────────────────────────
export { detectNearDup } from './neardup.js';
export { vectorDialectFor, ftsDialectFor } from './dialect.js';
export { computeImportance } from './importance.js';
export { extractiveSummary } from './extractive.js';
export { resolveProjectPath } from './provenance.js';

// ── Filters ───────────────────────────────────────────────────────────────────
export { buildFiltersClause } from './memory-filters.js';
export type { MemoryFilter } from './memory-filters.js';

// ── Clustering ────────────────────────────────────────────────────────────────
export {
  calibrateThreshold, clusterStats, clusterStore, clusterSubset, dropSubsetLens,
  listSubsetLenses, materializeClusters, resolveDefaultThreshold,
  CLUSTER_THRESHOLD_CEILING, CLUSTER_THRESHOLD_FLOOR, CLUSTER_TARGET_MEAN_DEGREE,
  CLUSTER_ELIGIBLE_SQL, CLUSTER_MIN_CONTENT_LENGTH, DEFAULT_CLUSTER_NODE_CAP,
  CLUSTER_LAST_FULL_PASS_KEY, readClusterPassLedger, recordClusterPassKilled
} from './cluster.js';
export type {
  ClusterResult, ClusterStats, ClusterStoreOptions,
  ClusterStoreResult, ClusterSubsetOptions,
  ClusterSubsetResult, DropSubsetLensResult, MaterializeOptions,
  SubsetLensDescriptor, ThresholdCalibration, ThresholdCalibrationContext,
  ClusterAdmissionStats, ClusterDegradation, ClusterPassLedger, ClusterPassOutcome
} from './cluster.js';

// ── Cluster pipeline metrics (BL-496: time-to-community) ──────────────────────
export {
  getClusterPipelineMetrics, recordClusterPassAdmission, _resetClusterMetricsForTest
} from './cluster-metrics.js';
export type {
  ClusterPipelineMetrics, ClusterBacklogBreakdown, LagSummary
} from './cluster-metrics.js';

// ── Auto-links ────────────────────────────────────────────────────────────────
export { buildAutoLinks } from './autolink.js';
export type { AutoLinkResult } from './autolink.js';

// ── Extended functions (promotion, graphify, communities, entity search) ───────
export {
  validatePromotionConfig,
  detectPromotionCandidates,
  proposePendingCandidates,
  applyPromotion,
  rejectPromotion,
  getPromotionQueue,
  SUPPORTED_GRAPHIFY_SHAPES,
  fingerprintGraphifyShape,
  graphifyImport,
  buildCommunities,
  memoryGetCommunity,
  memorySearchEntities,
} from './extensions.js';
export type {
  PromotionConfig,
  PromotionConfigValidation,
  PromotionCandidateResult,
  ProposePendingResult,
  ApplyPromotionResult,
  RejectPromotionResult,
  GraphifyShapeSpec,
  GraphifyImportResult,
  GraphifyImportError,
  BuildCommunitiesOptions,
  BuildCommunitiesResult,
  GetCommunitySuccess,
  GetCommunityError,
  SearchEntitiesParams,
  SearchEntitiesResult,
} from './extensions.js';

// ── Ontology seam (ADR-0010 D2, BL-441) ─────────────────────────────────────────
export {
  MemoryOntologyPolicy,
  MEMORY_NODE_KINDS,
  MEMORY_EDGE_RELS,
  translateStoreVocabularyError,
} from './ontology.js';
export type { OntologyExtension } from './ontology.js';
export {
  getMemoryGraphBackend,
  registerOntologyExtension,
  getOntologySnapshot,
} from './graph-backend.js';

// ── Claim (SR-7: memory_claim_upsert + a queryable, persisted claim) ───────────
export { memoryClaimUpsert, memoryClaimGet, memoryClaimList } from './claim.js';
export type {
  ClaimRecord,
  ClaimUpsertParams,
  ClaimUpsertOk,
  ClaimUpsertError,
  ClaimUpsertResult,
  ClaimGetOk,
  ClaimGetResult,
  ClaimListEntry,
  ClaimListResult,
} from './claim.js';

// ── Observable recluster (SR-9) ────────────────────────────────────────────────
export {
  enqueueReclusterJob,
  readReclusterJob,
  readOpenReclusterJob,
  readLatestReclusterJob,
  hasPendingReclusterRequest,
  claimGlobalReclusterJobs,
  releaseGlobalReclusterJobs,
  releaseSubsetReclusterJob,
  claimSubsetReclusterJob,
  reapStaleReclusterJobs,
  settleReclusterJobs,
  settleSubsetReclusterJob,
  summarizeSubsetResult,
  reclusterJobState,
  isTerminalReclusterState,
  readPartition,
  RECLUSTER_LATEST_KEY,
} from './recluster-job.js';
export type {
  ReclusterJobStatus,
  ReclusterJobState,
  ReclusterJobScope,
  ReclusterJobReason,
  ReclusterSubsetRequest,
  ReclusterSubsetSummary,
  ReclusterPartition,
  ReclusterJob,
  EnqueueReclusterJobOptions,
  EnqueueReclusterJobResult,
  ReclusterSettleOutcome,
  SubsetSettleOutcome,
  ClaimReclusterOptions,
  ClaimReclusterResult,
  ReleaseReclusterOptions,
} from './recluster-job.js';
export { runPendingSubsetReclusterJob } from './recluster-job-runner.js';
export type { SubsetRunDeps, SubsetRunOutcome, SubsetIsolatedOutcome } from './recluster-job-runner.js';

// ── Knowledge layer (D-C): outcome-gated records + open facets + coverage ──────
// The pure verdict (types + deriveVerdict), the claim/outcome split, the
// decision-backing read, the open facet vocabulary, and coverage-aware retrieval.
export { deriveVerdict, normalizeObserved, FROZEN_CLAIM_META_KEYS } from './knowledge.js';
export type {
  VerdictTier,
  Independence,
  Confidence,
  Expectation,
  ClaimView,
  OutcomeView,
  Verdict,
  Citation,
  BackResult,
  DeriveVerdictOpts,
} from './knowledge.js';
export { memoryClaimAssert, readClaimView } from './claim.js';
export type {
  ClaimAssertParams,
  ClaimAssertOk,
  ClaimAssertError,
  ClaimAssertResult,
} from './claim.js';
export { memoryOutcomeAppend, readOutcomes, parseOutcome } from './outcome.js';
export type {
  OutcomeAppendParams,
  OutcomeAppendOk,
  OutcomeAppendError,
  OutcomeAppendResult,
} from './outcome.js';
export { memoryBack } from './back.js';
export type { BackOk, BackError, BackResponse } from './back.js';
export { assessCoverage, normalizedEntropy, COVERAGE_TOPK } from './coverage.js';
export type {
  CoverageEnvelope,
  CoverageReason,
  CoverageSignals,
  CoverageCandidate,
  CoverageOptions,
} from './coverage.js';
export { memoryFacetAdmit, memoryFacetPromote, memoryFacetList, facetTermId, FacetError } from './facets.js';
export type { FacetTerm, FacetTermStatus, FacetDemand, FacetErrorCode } from './facets.js';
export {
  resolveKnowledgeConfig,
  DEFAULT_KNOWLEDGE_CONFIG,
  _setKnowledgeConfigForTest,
} from './config.js';
export type {
  KnowledgeConfig,
  CoverageConfig,
  FacetPromotionConfig,
  KnowledgeConfigOverrides,
} from './config.js';
export { buildMetadataPredicate } from './memory-filters.js';
export type { MetadataPredicate } from './memory-filters.js';
export {
  verifyPersistedFields,
  _setBatchDropFieldForTest,
  _setBatchVerifyDisabledForTest,
  VERIFIED_BATCH_FIELDS,
} from './write.js';
export type { FieldVerification, VerifiedBatchField } from './write.js';

// ── Markdown export mirror ────────────────────────────────────────────────────
export { exportMarkdown } from './export.js';
export type { ExportOpts, ExportResult } from './export.js';

// ── Store registry (SA-6 / BL-130) ───────────────────────────────────────────
export { readStoreRegistry, resolveStoreName, resolveStoreOrDbPath, computeFingerprint } from './store-registry.js';
export type { StoreRegistry, ResolvedStore, StoreResolveError } from './store-registry.js';

// ── Edge-based functions (graph-store backend) ────────────────────────────────
export { memoryLinkNode } from './link.js';
export type { LinkResult } from './link.js';
export { memoryGetRelated } from './related.js';
export type { RelatedResult, EdgeEntry, EpisodeBase } from './related.js';
export { memoryGetEntityEpisodes } from './entity-episodes.js';
export type { EntityEpisodesResult, EntityInfo, EpisodeSummary } from './entity-episodes.js';
export { memoryListEntities } from './list-entities.js';
export type { ListEntitiesResult, EntityListingEntry } from './list-entities.js';
export { memoryGetNearDuplicates } from './near-duplicates.js';
export type { NearDuplicatesResult, NearDuplicatePair } from './near-duplicates.js';
export { memoryGetSupersessionChain } from './supersession-chain.js';
export type { SupersessionChainResult, ChainLink } from './supersession-chain.js';
export { memoryGetSessionState, memorySaveSessionState } from './session.js';
export type { GetSessionStateResult, SaveSessionStateResult } from './session.js';

// ── Domain query functions (aggregate queries, curation, stats) ────────────────

export { memoryListTopics } from './topics.js';
export type { TopicsResult, TopicEntry } from './topics.js';
export { memoryListProjects } from './projects.js';
export type { ListProjectsResult, ProjectEntry } from './projects.js';
export { memoryCurate } from './curate.js';
export type {
  CurateResult,
  CurateRetagResult,
  CurateSetTopicResult,
  CurateSetImportanceResult,
  CurateMergeResult,
  CurateReclusterSubsetResult,
  CurateReclusterGlobalResult,
  CurateReclusterStatusResult,
  CurateDropLensResult,
  CurateDropEpisodesResult,
  CurateListLensesResult,
  CurateRehealStaleResult,
  CurateDrainResult,
  CurateResetPipelineResult,
  CurateResumeResult,
  CurateUnpoisonResult,
  CurateAckAlarmResult,
} from './curate.js';
// 503cdc2b: memory_curate backfill_invalidation_reason
export {
  BACKFILL_503CDC2B_OP,
  BACKFILL_503CDC2B_VIA,
  BACKFILL_503CDC2B_REASON,
  BACKFILL_503CDC2B_KEYS,
} from './backfill-invalidation-reason.js';
export type {
  CurateContext,
  CurateBackfillInvalidationReasonResult,
  CurateBackfillInvalidationReasonReverseResult,
  BackfillInvalidationReasonError,
} from './backfill-invalidation-reason.js';
export { memoryGetStats, observedLastCheckpointAt } from './stats.js';
export type { StatsResult, EmbedProvenanceStats } from './stats.js';

// ── Re-embed store (BL-160: promoted from scripts/reembed-memory.mjs) ─────────
export { reembedStore, defaultMemoryDbPath } from './reembed.js';
export type { ReembedStoreOptions, ReembedStoreResult } from './reembed.js';

// ── Compaction tick (HF-4, BL-133) ───────────────────────────────────────────
export { runCompactionPass, startCompactionTick, DEFAULT_COMPACTION_INTERVAL_MS } from './compaction.js';
export type { CompactionOptions, CompactionResult } from './compaction.js';

// ── Per-store size quotas (HF-4, BL-133) ─────────────────────────────────────
export {
  checkStoreQuota,
  isQuotaRefusal,
  DEFAULT_SOFT_BYTES,
  DEFAULT_HARD_BYTES,
} from './quota.js';
export type { QuotaConfig, QuotaWarningDetails, QuotaOk, QuotaRefusal, QuotaCheckResult } from './quota.js';

// ── Store backup via VACUUM INTO (HF-4, BL-133) ───────────────────────────────
export {
  backupStore,
  autoBackup,
  isBackupStoreError,
  isPathInMemoryAllowlist,
  memoryAllowlistRoot,
  pruneRotatedBackups,
} from './backup.js';
export type {
  BackupStoreOptions,
  BackupStoreResult,
  BackupStoreError,
  AutoBackupResult,
  AutoBackupOptions,
} from './backup.js';

// ── Canonical ingestion primitives (S11 / BL-165 — re-exported from @adhd/sox-ingest) ─
// Consumers (e.g. memory-server) that need chunking or hashing should import these
// from memory-core rather than depending directly on @adhd/sox-ingest.
export { hexSha256, splitIntoChunksSentence } from '@adhd/sox-ingest/core';

// ── Convenience wrappers (guard C5: write(dbPath, params) + recall(dbPath, params)) ──

import { openDb } from './db.js';
import { closeDbWithLease } from './lease.js';
import { memoryWrite as _write } from './write.js';
import { memoryRecall as _recall } from './recall.js';
import type { WriteParams, WriteResult, WriteError } from './write.js';
import type { RecallParams, RecallResult } from './recall.js';

/**
 * Convenience: open DB at dbPath, write an episode, close DB.
 * Returns WriteResult | WriteError.
 */
export async function write(
  dbPath: string,
  params: WriteParams,
): Promise<WriteResult | WriteError> {
  const adapter = await openDb(dbPath);
  try {
    return await _write(adapter, params);
  } finally {
    await closeDbWithLease(adapter, dbPath);
  }
}

/**
 * Convenience: open DB at dbPath, run hybrid recall, close DB.
 * Returns RecallResult[].
 */
export async function recall(
  dbPath: string,
  params: RecallParams,
): Promise<RecallResult[]> {
  const adapter = await openDb(dbPath);
  try {
    const scope = (params.scopes && params.scopes[0]) ?? 'project';
    const res = await _recall(adapter, scope, params);
    return res.results;
  } finally {
    await closeDbWithLease(adapter, dbPath);
  }
}
