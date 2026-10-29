# Panels (ticket 1fdcd72f, G-9)

Non-canvas UI of the graph explorer. Everything renders from store slices and TanStack Query hooks; panels never fetch
directly and never import `src/canvas/**` or `src/live/**`.

## Mounting

`createPanelSlots(options)` (in `connected.tsx`) returns `{ header, banners, rail, inspector, statusBar, overlays }` for
the shell's `AppSlots`. The `stage` slot is shared with the canvas: compose `<NodeTableStage />` for `view === 'table'`.
`main.tsx` does not pass slots yet (hand-off to G-11).

Options: `onRefresh` (G-10 `refreshRoots`), `onCenterNode` (canvas camera), `lod`, `renderer` (canvas facts for the status
bar), `onReturnFocus`.

## Files

- `status/`: StatusBar, BannerStack, LiveAnnouncer, RefreshControl, ErrorDetails, `error-copy.ts` (one entry per error code,
  enforced by `satisfies`).
- `SearchBox` (WAI-ARIA combobox, 250 ms debounce), `SourcePicker`, `FilterPanel`, `CommunityOverview`, `Legend`,
  `NodeInspector` (+ `PropertyTree`, `NeighborhoodExpander`), `NodeTableView` (grid, windowed), `ViewToggle`, `ThemeToggle`.
- `style-book.ts`: kind and relation to palette slot and shape. G-8's canvas must consume the same `createStyleBook`.
- `*.testing.ts(x)`: test-only helpers (axe, provider wrapper). Never imported by production modules (guarded by
  `sources.spec.ts`).

## Deviations from UI-SPEC

Radix, cmdk and react-virtual are not installed, so the combobox and the table windowing are hand-rolled. The source
picker is a native select showing health as icon plus text.

## Test ids

`source-picker`, `search-input`, `search-hit-<id>`, `node-inspector`, `filter-panel`, `kind-<k>`, `rel-<r>`,
`apply-to-server`, `community-overview`, `legend`, `node-table`, `table-footer`, `refresh-control`, `refresh-time`,
`status-bar`, `banner-stack`, `banner-<id>`, `live-announcer`, `error-details`, `theme-toggle`.

## Gaps in `src/state` (not edited, injected instead)

No camera-centre action, no lod/renderer slice, no neighbourhood collapse action, no in-flight expansion slice.
