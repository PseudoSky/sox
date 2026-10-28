/**
 * graph-store records -> wire types. Pure functions; no I/O.
 *
 * Ids on the wire are `node.uid` (stable across rowid rebuilds, AC-G70) percent-encoded by `wire-names.ts` (AC-G88).
 */
import type { EdgeRecord, NodeRecord } from './store-types';
import type { PropValue, WireEdge, WireNode } from '../../contract/wire';
import { encodeWireName, wireEdgeId } from './wire-names';

export const LABEL_MAX = 120;
export const CONTENT_MAX_BYTES = 64 * 1024;
const PROP_VALUE_MAX = 200;
const NODE_PROP_KEYS_MAX = 8;
const EDGE_PROP_KEYS_MAX = 8;
const PROP_DEPTH_MAX = 4;

/** Truncate by code points (never splits a surrogate pair), appending an ellipsis when cut. */
export function truncateText(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : `${points.slice(0, max - 1).join('')}…`;
}

/** name, else summary, else the first non-empty line of the content, else the uid; whitespace collapsed, <= 120 chars. */
export function nodeLabel(rec: Pick<NodeRecord, 'name' | 'summary' | 'content' | 'uid'>): string {
  const firstLine = rec.content.split('\n').find((line) => line.trim().length > 0) ?? '';
  const raw = rec.name ?? rec.summary ?? (firstLine.length > 0 ? firstLine : rec.uid);
  return truncateText(raw.replace(/\s+/g, ' ').trim() || rec.uid, LABEL_MAX);
}

/** JSON-compatible value -> `PropValue`; functions, symbols, bigint, non-finite numbers and over-deep structures are dropped. */
export function toPropValue(value: unknown, depth = 0): PropValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (depth >= PROP_DEPTH_MAX) return undefined;
  if (Array.isArray(value)) {
    return value.map((v) => toPropValue(v, depth + 1) ?? null);
  }
  if (typeof value === 'object') {
    const out: { [k: string]: PropValue } = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const mapped = toPropValue(v, depth + 1);
      if (mapped !== undefined) out[k] = mapped;
    }
    return out;
  }
  return undefined;
}

function clip(value: PropValue): PropValue {
  return typeof value === 'string' ? truncateText(value, PROP_VALUE_MAX) : value;
}

/** End of validity: an expired TTL (`tExpires` in the past) or an explicit invalidation; absent => currently valid. */
export function validToOf(rec: Pick<NodeRecord, 'tInvalid' | 'tExpires' | 'isStale'>): string | undefined {
  return rec.tInvalid ?? (rec.isStale ? rec.tExpires : undefined);
}

/** The full property bag (NodeDetail.props): the typed columns, then the free-form metadata that does not collide. */
export function nodeProps(rec: NodeRecord): Record<string, PropValue> {
  const out: Record<string, PropValue> = { kind: rec.kind, namespace: rec.namespace };
  if (rec.name !== undefined) out['name'] = rec.name;
  if (rec.summary !== undefined) out['summary'] = rec.summary;
  if (rec.topic !== undefined) out['topic'] = rec.topic;
  if (rec.tags.length > 0) out['tags'] = rec.tags;
  if (rec.importance !== undefined) out['importance'] = rec.importance;
  if (rec.confidence !== undefined) out['confidence'] = rec.confidence as string;
  if (rec.isSuperseded) out['isSuperseded'] = true;
  for (const [k, v] of Object.entries(rec.metadata ?? {})) {
    if (k in out) continue;
    const mapped = toPropValue(v);
    if (mapped !== undefined) out[k] = mapped;
  }
  return out;
}

/** The small display subset carried by every window node (<= 8 keys, values clipped to 200 chars). */
function displayProps(rec: NodeRecord): Record<string, PropValue> | undefined {
  const out: Record<string, PropValue> = {};
  const add = (k: string, v: PropValue | undefined): void => {
    if (v !== undefined && Object.keys(out).length < NODE_PROP_KEYS_MAX) out[k] = clip(v);
  };
  if (rec.topic !== undefined) add('topic', rec.topic);
  if (rec.namespace !== 'global') add('namespace', rec.namespace);
  if (rec.confidence !== undefined) add('confidence', rec.confidence);
  if (rec.tags.length > 0) add('tags', rec.tags.slice(0, NODE_PROP_KEYS_MAX));
  if (rec.isSuperseded) add('isSuperseded', true);
  for (const [k, v] of Object.entries(rec.metadata ?? {})) {
    if (k in out || (typeof v === 'object' && v !== null)) continue; // scalars only in the compact subset
    add(k, toPropValue(v));
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

export interface NodeExtras {
  degree?: number | undefined;
  communityId?: string | undefined;
}

export function toWireNode(rec: NodeRecord, extras: NodeExtras = {}): WireNode {
  const node: WireNode = { id: encodeWireName(rec.uid), kind: encodeWireName(rec.kind), label: nodeLabel(rec) };
  if (typeof rec.importance === 'number' && Number.isFinite(rec.importance)) node.importance = Math.min(1, Math.max(0, rec.importance));
  const validTo = validToOf(rec);
  if (validTo !== undefined) node.validTo = validTo;
  if (extras.degree !== undefined) node.degree = extras.degree;
  if (extras.communityId !== undefined) node.communityId = extras.communityId;
  const props = displayProps(rec);
  if (props !== undefined) node.props = props;
  return node;
}

/** UTF-8 safe cut at `CONTENT_MAX_BYTES` (64 KiB); never leaves a half code point. */
export function nodeContent(rec: Pick<NodeRecord, 'content'>): { content?: string; contentTruncated?: boolean } {
  if (rec.content.length === 0) return {};
  const bytes = Buffer.from(rec.content, 'utf8');
  if (bytes.length <= CONTENT_MAX_BYTES) return { content: rec.content };
  const cut = bytes.subarray(0, CONTENT_MAX_BYTES).toString('utf8').replace(/�$/, '');
  return { content: cut, contentTruncated: true };
}

/** `srcUid`/`dstUid` are the stored uids of the edge's endpoints; the edge id, source and target are wire-encoded. */
export function toWireEdge(rec: EdgeRecord, srcUid: string, dstUid: string): WireEdge {
  const rel = encodeWireName(rec.rel);
  const edge: WireEdge = { id: wireEdgeId(srcUid, rec.rel, dstUid), source: encodeWireName(srcUid), target: encodeWireName(dstUid), rel };
  if (typeof rec.weight === 'number' && Number.isFinite(rec.weight)) edge.weight = rec.weight;
  if (rec.tCreated.length > 0) edge.createdAt = rec.tCreated;
  const props: Record<string, PropValue> = {};
  for (const [k, v] of Object.entries(rec.metadata ?? {})) {
    if (Object.keys(props).length >= EDGE_PROP_KEYS_MAX) break;
    const mapped = toPropValue(v);
    if (mapped !== undefined) props[k] = clip(mapped);
  }
  if (Object.keys(props).length > 0) edge.props = props;
  return edge;
}
