/** Store model types (UI-SPEC-states section 1). Wire types come from `@adhd/sox-graph-source/wire` (type-only). */
import type {
  Cursor,
  EdgeId,
  FrontierStub,
  GraphSchema,
  NodeId,
  SourceId,
  SourceInfo,
  WireEdge,
  WireNode,
} from '@adhd/sox-graph-source/wire';
import type { UiError } from '../api/errors';
import type { LayoutEngine, XY } from './layout-engine';

export type RootKey = string;
export type RootKind = 'overview' | 'neighbourhood' | 'members';

/** What was asked, so it can be refetched and reconciled. */
export interface RootSpec {
  key: RootKey;
  kind: RootKind;
  params: Record<string, unknown>;
}

export interface RootRecord extends RootSpec {
  next?: Cursor;
  seq: number;
  lastUsed: number;
  /** From the window that last wrote this root. */
  truncated: boolean;
  clamped?: { requestedMaxNodes: number; appliedMaxNodes: number };
  watermark: string | null;
}

/** `owners` is kept sorted so merges are order independent. `lastTouched` is a seq, never wall-clock. */
export type StoredNode = WireNode & { seq: number; owners: RootKey[]; lastTouched: number };
export type StoredEdge = WireEdge & { seq: number; owners: RootKey[] };
export type StoredStub = FrontierStub & { seq: number; root: RootKey };
export type StoredExternalEdge = WireEdge & { seq: number };

export interface Expansion {
  memberIds: NodeId[];
  next?: Cursor;
  /** The community meta-node this expansion replaced (hidden while expanded). */
  hidMeta: NodeId;
  seq: number;
  /** Seq of the last use; the least recently touched expansion is evicted first. */
  touched: number;
}

/** The window-merged part of the store: everything `mergeWindow` and friends transform. */
export interface GraphData {
  nodes: Record<NodeId, StoredNode>;
  edges: Record<EdgeId, StoredEdge>;
  /** `getCommunityMembers.externalEdges`, kept per expanded community; attached only while the target is visible. */
  externalEdges: Record<NodeId, StoredExternalEdge[]>;
  /** Any getEdgesBetween response had truncated = true. */
  edgesBetweenTruncated: boolean;
  /** Keyed `anchor|direction`. */
  stubs: Record<string, StoredStub>;
  /** Seq of the latest window that decided each anchor's stubs (makes stub replacement order independent). */
  stubSeq: Record<NodeId, number>;
  roots: Record<RootKey, RootRecord>;
  expansions: Record<NodeId, Expansion>;
}

export type BannerKind = 'offline' | 'source-unavailable' | 'truncated' | 'clamped' | 'evicted' | 'info';

export interface Banner {
  id: string;
  kind: BannerKind;
  severity: 'error' | 'warning' | 'info';
  /** Already composed, e.g. "Requested 5,000, limited to 2,000". */
  text: string;
  actions?: Array<{ id: string; label: string }>;
  dismissible: boolean;
}

export interface Announcement {
  id: string;
  text: string;
  politeness: 'polite' | 'assertive';
  at: number;
}

export interface CameraState {
  x: number;
  y: number;
  ratio: number;
  angle: number;
}

export interface WindowMeta {
  truncated: boolean;
  clamped?: { requestedMaxNodes: number; appliedMaxNodes: number };
  watermark: string | null;
}

export interface ExpandOptions {
  depth: 1 | 2 | 3;
  direction: 'in' | 'out' | 'both';
  rels?: readonly string[];
  kinds?: readonly string[];
  maxNodes?: number;
}

export type ViewMode = 'graph' | 'table';

export interface GraphStoreState extends GraphData {
  // ---- source ----
  activeSourceId: SourceId | null;
  activeSource: SourceInfo | null;
  schema: GraphSchema | null;
  /** Incremented by `setSource`; results tagged with an older epoch are discarded (AC-UI43). */
  epoch: number;
  /** Monotonic request sequence, assigned at ISSUE time. */
  seqCounter: number;
  windowMeta: WindowMeta;
  // ---- selection ----
  selectedId: NodeId | null;
  selectedEdgeId: EdgeId | null;
  hoveredId: NodeId | null;
  keyboardFocusId: NodeId | null;
  /** A selected node that a reconcile removed from the source stays selected as a ghost until navigation. */
  ghostNode: StoredNode | null;
  pinned: Record<NodeId, XY>;
  // ---- filters ----
  hiddenKinds: string[];
  hiddenRels: string[];
  /** When true, hidden kinds/rels narrow later neighbourhood requests server-side too. */
  applyFiltersToServer: boolean;
  searchQuery: string;
  // ---- view ----
  view: ViewMode;
  inspectorOpen: boolean;
  railOpen: boolean;
  camera: CameraState;
  /** null until the capability probe ran; false switches the view to the table (AC-UI41). */
  webgl2Available: boolean | null;
  // ---- status slices (G-6 defines, G-10 writes, G-9 renders) ----
  lastFetchedAt: number | null;
  refreshing: boolean;
  lastProbedAt: number | null;
  banners: Banner[];
  /** Ids of event banners the user dismissed, with the text that was dismissed (a changed text re-appears). */
  dismissedBanners: Record<string, string>;
  announcements: Announcement[];
  layoutEngine: LayoutEngine;
  errors: Record<string, UiError>;
}
