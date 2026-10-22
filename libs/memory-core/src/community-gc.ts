/**
 * community-gc.ts — BUG-CLUSTER-ORPHANED-COMMUNITIES-NEVER-GC-001.
 *
 * When an EPISODE is invalidated (memory_invalidate, near-dup supersession,
 * merge_duplicates), its live MEMBER_OF edge and — transitively — any community
 * left with zero live members must be invalidated in the SAME transaction.
 * Otherwise ordinary churn silently decays total_clustered toward 0 while
 * cluster_count stays fixed (the orphaned-community leak; the live
 * 139-communities/0-members signature). A full clustering pass used to be the
 * only repair (materializeClusters self-heals); this makes invalidation
 * self-cleaning at O(1) per episode.
 *
 * Scoping: only GLOBAL communities (cluster_scope.kind IS NULL or 'global')
 * are candidates. Subset-lens communities and zero-member lens markers
 * (BL-153, cluster_scope.marker) belong to their filter's slice and must not
 * be swept by an unrelated invalidation — the scoped `rowid IN (...)` of THIS
 * episode's communities guarantees that.
 *
 * Count reconcile (17f1a6b3): `meta.member_count` is read verbatim by
 * `memory_get_community`, so invalidating a member must also refresh the stored
 * count of EVERY live community the episode belonged to (global and subset
 * lens alike) to its live MEMBER_OF edge count — recomputed, not decremented,
 * the way the incremental join does, so earlier drift converges too. Rule for
 * the edges of the range: a community left with 1 live member keeps count 1
 * (it stays live; only a community with ZERO live members is invalidated, and
 * only a global one); a community left with 0 live members gets count 0 (and,
 * if global, is invalidated). The count is never stale and never negative.
 */
import type { AdapterTransaction } from '@adhd/sox-store-adapter';

export interface CommunityGcResult {
  member_of_edges_invalidated: number;
  communities_invalidated: number;
  /** Live communities whose stored `meta.member_count` was recomputed. */
  communities_refreshed: number;
}

export async function gcOrphanedCommunityState(
  tx: AdapterTransaction,
  episodeRowid: number,
  tTransition: string,
): Promise<CommunityGcResult> {
  // 1. Invalidate the episode's live MEMBER_OF edges.
  const edgeResult = await tx.executeRun(
    `UPDATE edge SET t_invalid = ?
     WHERE src = ? AND rel = 'MEMBER_OF' AND t_invalid IS NULL`,
    [tTransition, episodeRowid],
  );

  // 1b. Reconcile the stored member_count of every live community this episode
  //     belonged to, from the live edges AFTER step 1 (same transaction). Runs
  //     before step 2 so a community about to be invalidated for emptiness
  //     reads 0 rather than keeping its last non-zero count.
  const refreshResult = await tx.executeRun(
    `UPDATE node SET meta = json_set(COALESCE(meta, '{}'), '$.member_count',
            (SELECT COUNT(*) FROM edge e
              WHERE e.dst = node.rowid AND e.rel = 'MEMBER_OF' AND e.t_invalid IS NULL))
      WHERE kind = 'community' AND t_invalid IS NULL
        AND rowid IN (SELECT dst FROM edge WHERE src = ? AND rel = 'MEMBER_OF')`,
    [episodeRowid],
  );

  // 2. Invalidate any GLOBAL community this episode was a member of that now
  //    has zero live members. The NOT EXISTS check re-reads membership AFTER
  //    step 1's invalidation (same transaction → serializable), so a community
  //    that still has other live members survives untouched.
  const communityResult = await tx.executeRun(
    `UPDATE node SET t_invalid = ?
     WHERE kind = 'community' AND t_invalid IS NULL
       AND (json_extract(meta, '$.cluster_scope.kind') IS NULL
            OR json_extract(meta, '$.cluster_scope.kind') = 'global')
       AND rowid IN (SELECT dst FROM edge WHERE src = ? AND rel = 'MEMBER_OF')
       AND NOT EXISTS (
         SELECT 1 FROM edge e
         WHERE e.rel = 'MEMBER_OF' AND e.t_invalid IS NULL AND e.dst = node.rowid
       )`,
    [tTransition, episodeRowid],
  );

  return {
    member_of_edges_invalidated: edgeResult.rowsAffected,
    communities_invalidated: communityResult.rowsAffected,
    communities_refreshed: refreshResult.rowsAffected,
  };
}
