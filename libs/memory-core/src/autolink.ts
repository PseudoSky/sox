/**
 * autolink.ts — RELATES_TO edge creation based on shared entity mentions (E9).
 *
 * Uses GraphBackend for simple node/edge CRUD; keeps raw SQL for complex
 * relational queries (entity frequency, shared-entity pair computation)
 * that the backend layer does not expose.
 */

import type { StoreAdapter } from '@adhd/sox-store-adapter';

export interface AutoLinkResult {
  edges_inserted: number;
  stoplist_additions: string[];
}

interface EpisodeEntityRow {
  episode_rowid: number;
  episode_uid: string;
  entity_rowid: number;
  entity_uid: string;
}

export async function buildAutoLinks(
  adapter: StoreAdapter,
  entityStoplistThreshold = 0.30,
  autoLinkChunkSize = 500,
): Promise<AutoLinkResult> {
  const now = new Date().toISOString();
  let edgesInserted = 0;

  // ── Entity-based auto-linking (existing algorithm) ──────────────────────────

  const totalRow = await adapter.executeGet<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM node WHERE kind = 'episode' AND t_invalid IS NULL`,
  );
  const totalEpisodes = totalRow?.cnt ?? 0;

  const stoplistUids = new Set<string>();
  const stoplistAdditions: string[] = [];

  if (totalEpisodes >= 2) {
    const entityFreqResult = await adapter.executeAll<{ entity_uid: string; entity_rowid: number; ep_count: number }>(
      `SELECT n_ent.uid AS entity_uid, n_ent.rowid AS entity_rowid, COUNT(DISTINCT n_ep.rowid) AS ep_count
       FROM node n_ent
       JOIN edge e ON e.dst = n_ent.rowid AND e.rel = 'MENTIONS' AND e.t_expired IS NULL
       JOIN node n_ep ON n_ep.rowid = e.src AND n_ep.kind = 'episode' AND n_ep.t_invalid IS NULL
       WHERE n_ent.kind = 'entity' AND n_ent.t_invalid IS NULL
       GROUP BY n_ent.uid`,
    );
    const entityFreqRows = entityFreqResult.rows;

    for (const row of entityFreqRows) {
      if (row.ep_count / totalEpisodes > entityStoplistThreshold) {
        stoplistUids.add(row.entity_uid);
        stoplistAdditions.push(row.entity_uid);
      }
    }

    // BL-399/BL-383: this block used to persist the stoplist to a
    // `memory_scope.meta` column that has never existed in any schema
    // (libs/memory-core/src/schema.ts's `memory_scope` DDL has exactly six
    // columns — scope, scope_id, embed_model, embed_dim, schema_ver,
    // created_at — no `meta`, and nothing ever added one via migration).
    // The write failed on 100% of calls and was swallowed by a bare
    // `catch {}`, producing a `store.error: no such column: meta` on every
    // enrich pass — 14% of ALL memory-core log events on a representative
    // production day (154-162 occurrences/day). `entity_stoplist` has zero
    // readers anywhere in the repo (grep confirmed) — the stoplist is
    // recomputed from scratch every pass regardless (see above), so the
    // persistence was never load-bearing. Deleting it is the actual fix:
    // there is no missing schema to migrate, because nothing legitimately
    // needs this column. See BACKLOG.md BL-399 / BL-383 fix sketch #1.

    const allMentionsResult = await adapter.executeAll<EpisodeEntityRow>(
      `SELECT n_ep.rowid AS episode_rowid, n_ep.uid AS episode_uid,
              n_ent.rowid AS entity_rowid, n_ent.uid AS entity_uid
       FROM edge e
       JOIN node n_ep ON n_ep.rowid = e.src AND n_ep.kind = 'episode' AND n_ep.t_invalid IS NULL
       JOIN node n_ent ON n_ent.rowid = e.dst AND n_ent.kind = 'entity' AND n_ent.t_invalid IS NULL
       WHERE e.rel = 'MENTIONS' AND e.t_expired IS NULL
       ORDER BY n_ep.rowid, n_ent.rowid`,
    );
    const allMentions = allMentionsResult.rows;

    const episodeEntities = new Map<number, { uid: string; entityRowids: number[]; entityUids: string[] }>();
    for (const row of allMentions) {
      if (stoplistUids.has(row.entity_uid)) continue;
      if (!episodeEntities.has(row.episode_rowid)) {
        episodeEntities.set(row.episode_rowid, {
          uid: row.episode_uid,
          entityRowids: [],
          entityUids: [],
        });
      }
      const ep = episodeEntities.get(row.episode_rowid)!;
      ep.entityRowids.push(row.entity_rowid);
      ep.entityUids.push(row.entity_uid);
    }

    const sortedEps = Array.from(episodeEntities.entries()).sort(([a], [b]) => a - b);
    const edgeCountPerEpisode = new Map<number, number>();

    // 63bf8aec: the original walk visited every (i, j) pair of entity-bearing
    // episodes and issued one INSERT … WHERE NOT EXISTS per qualifying pair on
    // EVERY pass, even when every edge already existed (profiled: ~105 s of a
    // ~110 s pass on a 12.4k-episode store). Two changes remove that cost while
    // producing the identical edge set:
    //   1. An inverted entity → episode-position index yields, for each i, only
    //      the j > i that share at least one entity, with the shared count
    //      accumulated by posting-list walk instead of a per-pair set probe.
    //      Postings carry one entry per occurrence in the episode's entity list,
    //      so the count equals the original `ep_j.entityRowids.filter(in set_i)`
    //      exactly, duplicates included.
    //   2. The live RELATES_TO set is read once; a pair already in it is skipped
    //      without a statement. The original INSERT returned rowsAffected = 0
    //      for those pairs and left the per-episode cap untouched, so skipping
    //      them is observationally identical.
    // Candidates are visited in ascending j, the original (i, j) order, so the
    // cap interaction is unchanged.
    const existingLinks = new Set<string>();
    const existingResult = await adapter.executeAll<{ src: number; dst: number }>(
      `SELECT src, dst FROM edge WHERE rel = 'RELATES_TO' AND t_expired IS NULL`,
    );
    for (const row of existingResult.rows) existingLinks.add(`${row.src}:${row.dst}`);

    const postings = new Map<number, number[]>();
    for (let pos = 0; pos < sortedEps.length; pos++) {
      for (const entityRowid of sortedEps[pos]![1].entityRowids) {
        const list = postings.get(entityRowid);
        if (list) list.push(pos);
        else postings.set(entityRowid, [pos]);
      }
    }

    // DEBT-MEMORY-ENRICH-001: chunk the OUTER episode loop so the write lock is
    // released between chunks instead of held for the whole pairwise pass
    // (measured 30,558 INSERTs in one transaction, ~8s per tick). The (i, j)
    // iteration ORDER is unchanged, so results are byte-identical to the
    // single-transaction form — determinism is preserved by construction.
    // autoLinkChunkSize <= 0 → single transaction (original behaviour).
    const chunkSize = autoLinkChunkSize > 0 ? autoLinkChunkSize : sortedEps.length;
    for (let start = 0; start < sortedEps.length; start += chunkSize) {
      const end = Math.min(start + chunkSize, sortedEps.length);
      await adapter.transaction(async (tx) => {
        for (let i = start; i < end; i++) {
          const [rowid_i, ep_i] = sortedEps[i]!;

          const sharedWith = new Map<number, number>();
          for (const entityRowid of new Set(ep_i.entityRowids)) {
            const list = postings.get(entityRowid)!;
            // Postings are ascending: binary-search the first position > i so a
            // hub entity's already-visited prefix is never walked.
            let lo = 0;
            let hi = list.length;
            while (lo < hi) {
              const mid = (lo + hi) >>> 1;
              if (list[mid]! <= i) lo = mid + 1;
              else hi = mid;
            }
            for (let k = lo; k < list.length; k++) {
              const j = list[k]!;
              sharedWith.set(j, (sharedWith.get(j) ?? 0) + 1);
            }
          }
          if (sharedWith.size === 0) continue;

          const candidates = Array.from(sharedWith.keys()).sort((x, y) => x - y);
          for (const j of candidates) {
            const sharedCount = sharedWith.get(j)!;
            if (sharedCount < 2) continue;
            const [rowid_j, ep_j] = sortedEps[j]!;

            const capI = edgeCountPerEpisode.get(rowid_i) ?? 0;
            const capJ = edgeCountPerEpisode.get(rowid_j) ?? 0;
            if (capI >= 10 && capJ >= 10) continue;

            const linkKey = `${rowid_i}:${rowid_j}`;
            if (existingLinks.has(linkKey)) continue;

            const weight = sharedCount / Math.max(ep_i.entityRowids.length, ep_j.entityRowids.length, 1);

            const result = await tx.executeRun(
              `INSERT INTO edge (src, dst, rel, origin, weight, t_created)
               SELECT ?, ?, 'RELATES_TO', 'inferred', ?, ?
               WHERE NOT EXISTS (
                 SELECT 1 FROM edge WHERE src = ? AND dst = ? AND rel = 'RELATES_TO' AND t_expired IS NULL
               )`,
              [rowid_i, rowid_j, weight, now, rowid_i, rowid_j],
            );
            if (result.rowsAffected > 0) {
              edgesInserted++;
              existingLinks.add(linkKey);
              edgeCountPerEpisode.set(rowid_i, (edgeCountPerEpisode.get(rowid_i) ?? 0) + 1);
              edgeCountPerEpisode.set(rowid_j, (edgeCountPerEpisode.get(rowid_j) ?? 0) + 1);
            }
          }
        }
      });
    }
  }

  return { edges_inserted: edgesInserted, stoplist_additions: stoplistAdditions };
}
