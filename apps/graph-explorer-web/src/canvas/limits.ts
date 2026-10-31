/**
 * Canvas limits (UI-SPEC section 7). `src/state/limits.ts` is the single source for the store-side numbers (caps, page
 * sizes); the numbers below are canvas-only, live next to the code that spends them, and are imported by the specs.
 */

/** Label budgets per LOD level (AC-UI6). At no zoom level are more than `LABEL_BUDGET_MAX` labels drawn. */
export const LABEL_BUDGET_L0 = 12;
export const LABEL_BUDGET_L1 = 40;
export const LABEL_BUDGET_L2 = 80;
export const LABEL_BUDGET_L3 = 150;
export const LABEL_BUDGET_MAX = LABEL_BUDGET_L3;

/** LOD boundaries on Z = 1 / camera.ratio (UI-SPEC-states section 3). */
export const LOD_Z_CLUSTER = 0.5;
export const LOD_Z_DETAIL = 1.5;
export const LOD_Z_FOCUS = 4;
/** Above this many visible nodes the view is the overview level whatever the zoom. */
export const LOD_OVERVIEW_NODE_COUNT = 1500;

/** Arrowheads are drawn at LOD >= 2 and only while fewer than this many edges are shown. */
export const ARROW_MAX_EDGES = 500;

/** Hover tooltip delay and camera mirror throttle (UI-SPEC section 7, AC-UI7). */
export const HOVER_TOOLTIP_DELAY_MS = 120;
export const CAMERA_MIRROR_THROTTLE_MS = 100;
export const CAMERA_ANIMATION_MS = 250;

/** Hulls: a community with at least this many visible members is outlined; padding is in CSS px. */
export const HULL_MIN_MEMBERS = 3;
export const HULL_PADDING_PX = 14;
export const HULL_FILL_ALPHA = 0.08;
export const HULL_STROKE_ALPHA = 0.6;
export const HULL_STROKE_PX = 1.5;
export const PALETTE_SLOTS = 12;

/** Expired (past `validTo`) and dimmed alpha (UI-SPEC section 5). */
export const EXPIRED_ALPHA = 0.45;
export const DIMMED_ALPHA = 0.15;
export const EDGE_ALPHA = 0.55;

/** Incremental layout budget for one expansion (UI-SPEC section 7: <= 1,500 ms wall, in a worker). */
export const PLACE_BUDGET_MS = 1500;
/** Full relayout (first paint / "Re-layout"). */
export const LAYOUT_ALL_BUDGET_MS = 4000;
/** Keyboard pan step as a fraction of the visible span, and zoom factor per key press. */
export const KEY_PAN_STEP = 0.1;
export const KEY_ZOOM_FACTOR = 1.5;

/**
 * Pointer hit radius floor, css px (7aa7ca41 AC-UI54): a node is hit within `max(drawn radius, MIN_HIT_RADIUS_PX)` of its
 * centre, so the size-2 dots drawn at LOD 0 stay clickable. Resolved on the CPU by `pickNode` (adapter/hit-test.ts), never by
 * sigma's WebGL picking buffer.
 */
export const MIN_HIT_RADIUS_PX = 6;
/** Cell edge of the uniform grid `pickNode` indexes screen positions with, css px. */
export const HIT_GRID_CELL_PX = 16;
