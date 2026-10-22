/**
 * cluster-community-label.885f7af1.spec.ts — backlog 885f7af1 (F3), plan k-chain.
 *
 * Failure mode: a community's label was the topic of its centroid-nearest member
 * alone, so one member's topic named the whole community. A community of Drizzle
 * ORM adapter notes carried "tool-catalog" because that is what the member nearest
 * the centroid happened to be tagged. Fix: the label comes from the topic shared by
 * a clear share of the members, else from the terms the members share, and a
 * member's topic names the community only if it is that dominant topic.
 *
 * Rule (stated here and in cluster.ts):
 *  1. Each member casts one vote for its topic (weighted by member count). A topic
 *     held by at least COMMUNITY_LABEL_DOMINANT_TOPIC_SHARE (0.6) of ALL members
 *     names the community; ties break lexically.
 *  2. Otherwise the label is the (at most) two terms that occur in the most members'
 *     name/content (then most often overall, then lexically), each in at least
 *     max(2, 40%) of members.
 *  3. Otherwise the centroid-nearest member's name or leading words, never its topic.
 * The label is a pure function of the member set, so a revived uid keeps its label
 * and an incremental join (which never writes a name) cannot relabel a community.
 *
 * Tier: S. Pure function plus real sqlite files via openDb (deterministic
 * feature-hash embeddings from vitest.setup.ts). Nothing mocked. Gap: the live
 * store's 15-member community is reproduced by its topic distribution (8
 * tool-catalog, 5 sox-turso-migration, 2 other) with invented Drizzle content, not
 * read from ~/.memory.
 *
 * Cited items: 885f7af1 AC1 (label follows the dominant topic/terms, not a minority
 * topic), 885f7af1 AC2 (a seeded dominant topic appears in the label).
 *
 * Red run (recorded 2026-10-22, worktree k-f34, deriveCommunityLabel stubbed to the
 * pre-fix centroid-nearest rule):
 *   Command: npx nx test memory-core -- libs/memory-core/src/cluster-community-label.885f7af1.spec.ts
 *   Exit 1; 8 failed / 1 passed. Through a real pass the pre-fix code named the
 *   community after the stray member: `expected [ 'stray-topic' ] to include
 *   'widget-factory'`. Unit tests: `expected 'stray-topic' to be 'widget-factory'`,
 *   `expected 'tool-catalog' not to be 'tool-catalog'` (the live shape, 8 of 15),
 *   `expected 'topic-a' to be 'Named Centroid'`, `expected 'beta-topic' to be
 *   'alpha-topic'` (order). The revive/incremental stability test passes by design
 *   (it pins behaviour the fix must keep).
 * Seeded fault against the fix (cluster.ts restored byte-identical, cmp): dominance
 *   share 0.6 changed to 0.5 -> exit 1, 2 failed (the 3-of-5 boundary test and the
 *   live 8-of-15 shape).
 * Surviving mutants: dropping the lexical sort of the final two terms is equivalent
 *   (the terms are already ranked, the sort only fixes their display order).
 *
 * Light risk map:
 *  - dominant topic wins over the centroid member's topic .. 885f7af1 AC2 tests 1, 2
 *  - minority most-frequent topic is not taken as-is ........ 885f7af1 AC1 tests 3, 4
 *  - label stable under member order, revive, incremental ... 885f7af1 stability tests 6, 7, 8
 *  - threshold boundary and tie-break ....................... tests 2, 5
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { StoreAdapter } from '@adhd/sox-store-adapter';
import { openDb } from './db.js';
import { memoryWrite } from './write.js';
import {
  clusterStore,
  deriveCommunityLabel,
  COMMUNITY_LABEL_DOMINANT_TOPIC_SHARE,
  type CommunityLabelMember,
} from './cluster.js';
import { runBatchEnrich } from './enrich-batch.js';

const m = (topic: string | null, content: string, name: string | null = null): CommunityLabelMember => ({
  topic,
  name,
  content,
});

describe('885f7af1 AC2: a clear dominant topic names the community', () => {
  it('885f7af1 AC2: 4 of 5 members share topic X; the centroid-nearest member is tagged Y; the label is X', () => {
    const members = [
      m('widget-factory', 'pipeline notes one'),
      m('widget-factory', 'pipeline notes two'),
      m('widget-factory', 'pipeline notes three'),
      m('widget-factory', 'pipeline notes four'),
      m('stray-topic', 'pipeline notes five'),
    ];
    const centroidNearest = members[4]!;
    expect(deriveCommunityLabel(members, centroidNearest)).toBe('widget-factory');
  });

  it('885f7af1 AC2: exactly the dominance share (3 of 5 = 0.6) is dominant', () => {
    expect(COMMUNITY_LABEL_DOMINANT_TOPIC_SHARE).toBe(0.6);
    const members = [
      m('alpha-topic', 'one'),
      m('alpha-topic', 'two'),
      m('alpha-topic', 'three'),
      m('beta-topic', 'four'),
      m('gamma-topic', 'five'),
    ];
    expect(deriveCommunityLabel(members, members[3])).toBe('alpha-topic');
  });
});

describe('885f7af1 AC1: a topic held by a minority is not taken as the label', () => {
  const drizzle = (topic: string | null, n: number): CommunityLabelMember =>
    m(topic, `Drizzle ORM adapter note ${n}: the drizzle turso adapter maps schema columns for sqlite.`);

  it('885f7af1 AC1: most-frequent topic held by 3 of 8 members (a minority) is not the label; the shared terms are', () => {
    const members = [
      drizzle('tool-catalog', 1),
      drizzle('tool-catalog', 2),
      drizzle('tool-catalog', 3),
      drizzle('sox-turso-migration', 4),
      drizzle('sox-turso-migration', 5),
      drizzle('store-adapter-architecture', 6),
      drizzle('correction-drizzle-turso-database', 7),
      drizzle(null, 8),
    ];
    const label = deriveCommunityLabel(members, members[0]);
    expect(label).not.toBe('tool-catalog');
    expect(label).toContain('drizzle');
  });

  it('885f7af1 AC1: the live community shape (8 of 15 tool-catalog, 0.53 of members) is below the dominance share, so it is labelled from content', () => {
    const members = [
      ...Array.from({ length: 8 }, (_, i) => drizzle('tool-catalog', i)),
      ...Array.from({ length: 5 }, (_, i) => drizzle('sox-turso-migration', 10 + i)),
      drizzle('store-adapter-architecture', 20),
      drizzle('correction-drizzle-turso-database', 21),
    ];
    expect(members).toHaveLength(15);
    // 8/15 < 0.6, and the centroid-nearest member is a tool-catalog one: pre-fix this was 'tool-catalog'.
    const label = deriveCommunityLabel(members, members[0]);
    expect(label).not.toBe('tool-catalog');
    expect(label).toContain('drizzle');
  });

  it('885f7af1 AC1: with no dominant topic and no shared terms the centroid member contributes its name, never its topic', () => {
    const members = [
      m('topic-a', 'aaa bbb ccc', 'Named Centroid'),
      m('topic-b', 'ddd eee fff'),
      m('topic-c', 'ggg hhh iii'),
    ];
    expect(deriveCommunityLabel(members, members[0])).toBe('Named Centroid');
    const unnamed = [m('topic-a', 'aaa bbb ccc'), m('topic-b', 'ddd eee fff'), m('topic-c', 'ggg hhh iii')];
    expect(deriveCommunityLabel(unnamed, unnamed[0])).toBe('aaa bbb ccc');
  });

  it('885f7af1 AC1: ties between equally frequent terms break lexically, so the label is deterministic', () => {
    const members = [
      m(null, 'zebra apple stripes'),
      m(null, 'zebra apple stripes'),
      m(null, 'zebra apple stripes'),
    ];
    expect(deriveCommunityLabel(members, members[0])).toBe('apple stripes');
  });
});

describe('885f7af1 stability: the label is a pure function of the member set', () => {
  it('885f7af1 AC1: member order does not change the label', () => {
    const base = [
      m('alpha-topic', 'one'),
      m('alpha-topic', 'two'),
      m('alpha-topic', 'three'),
      m('beta-topic', 'four'),
    ];
    const forward = deriveCommunityLabel(base, base[3]);
    const reversed = deriveCommunityLabel([...base].reverse(), base[3]);
    expect(forward).toBe('alpha-topic');
    expect(reversed).toBe(forward);
  });
});

let priorAdapterEnv: string | undefined;
const dirs: string[] = [];
beforeEach(() => {
  priorAdapterEnv = process.env['STORE_ADAPTER'];
  process.env['STORE_ADAPTER'] = 'sqlite';
});
afterEach(() => {
  if (priorAdapterEnv === undefined) delete process.env['STORE_ADAPTER'];
  else process.env['STORE_ADAPTER'] = priorAdapterEnv;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const GROUP = [
  'Alpha widget factory pipeline module orchestration handoff review notes one.',
  'Alpha widget factory pipeline module orchestration handoff review notes two.',
  'Alpha widget factory pipeline module orchestration handoff review notes three.',
  'Alpha widget factory pipeline module orchestration handoff review notes four.',
  'Alpha widget factory pipeline module orchestration handoff review notes five.',
];
const NEW_MEMBER = 'Alpha widget factory pipeline module orchestration handoff review notes six.';
const DISTRACTORS = [
  'Zephyr quokka bagpipe lighthouse tundra marmalade unrelated topic entirely apples.',
  'Xylophone crimson velvet asteroid marmot glacier ukulele unrelated content bananas.',
  'Trombone violet asteroid canyon marimba penguin unrelated subject matter cherries.',
  'Yonder crimson bramble otter waffle iguana completely different subject dates.',
  'Quartz nimbus harbor violin saffron meadow ledger distinct material walnuts.',
  'Ember cobalt trellis monsoon anchor pebble canvas separate matter hazelnuts.',
];

async function writeWithTopic(adapter: StoreAdapter, content: string, topic: string): Promise<void> {
  const r = await memoryWrite(adapter, { content, topic, project_path: '/test/label' });
  if ('code' in r) throw new Error(`memoryWrite failed: ${JSON.stringify(r)}`);
}

async function communityNames(adapter: StoreAdapter): Promise<string[]> {
  const rows = (
    await adapter.executeAll<{ name: string }>(
      `SELECT name FROM node WHERE kind = 'community' AND t_invalid IS NULL ORDER BY name`,
    )
  ).rows;
  return rows.map((r) => r.name);
}

describe('885f7af1: through a real pass', () => {
  it('885f7af1 AC2: the persisted community name is the dominant member topic', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-label-'));
    dirs.push(dir);
    const adapter = await openDb(path.join(dir, 't.db'));
    for (let i = 0; i < GROUP.length; i++) {
      await writeWithTopic(adapter, GROUP[i]!, i === 0 ? 'stray-topic' : 'widget-factory');
    }
    for (const d of DISTRACTORS) await writeWithTopic(adapter, d, 'noise');
    const full = await runBatchEnrich(adapter, { incrementalCluster: false });
    expect(full.communities_upserted).toBeGreaterThanOrEqual(1);
    expect(await communityNames(adapter)).toContain('widget-factory');
    expect(await communityNames(adapter)).not.toContain('stray-topic');
    await adapter.close();
  });

  it('885f7af1 stability: a revived community keeps its label, and an incremental join never renames it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-label-'));
    dirs.push(dir);
    const adapter = await openDb(path.join(dir, 't.db'));
    for (const g of GROUP) await writeWithTopic(adapter, g, 'widget-factory');
    for (const d of DISTRACTORS) await writeWithTopic(adapter, d, 'noise');
    await runBatchEnrich(adapter, { incrementalCluster: false });
    const first = await communityNames(adapter);
    expect(first).toContain('widget-factory');

    // Same member set, second full pass: the uid is revived and the label is unchanged.
    await runBatchEnrich(adapter, { incrementalCluster: false });
    expect(await communityNames(adapter)).toEqual(first);

    // A joining member with a different topic: the join writes no name.
    await writeWithTopic(adapter, NEW_MEMBER, 'late-arrival-topic');
    const inc = await clusterStore(adapter, { incrementalOnly: true });
    expect(inc.incremental_joined).toBe(1);
    expect(await communityNames(adapter)).toEqual(first);
    await adapter.close();
  });
});
