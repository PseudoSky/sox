/**
 * View-level corrections for 1fdcd72f (bucket G-9c). Seeded faults (red before green, recorded 2026-10-29):
 *   L9a PropertyValue recursed and listed without bound                       -> "caps depth" / "caps wide arrays and objects" failed
 *   L9b inspector hard-coded '64 KiB'                                         -> "derives the truncation notice from the shared byte cap" failed
 *   L9c related-list key `nodeId|label` collided                              -> "keys related links by index" failed
 *   L12 community toggle label flipped Expand/Collapse next to aria-expanded  -> "keeps a static accessible name" failed
 *   L13 .gx-spinner animation had no reduced-motion guard in panels.css       -> "stops the spinner" failed
 *   m9  Escape handled only with a node selected                               -> "Escape closes an edge-only selection" failed
 *   M5  FilterPanel had no state for "no source selected"                      -> "renders an idle state" failed
 */
import type { NodeDetail, PropValue } from '@adhd/sox-graph-source/wire';
import { fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SCHEMA, edge, meta, node } from '../test/builders';
import { CommunityOverview } from './CommunityOverview';
import { FilterPanel } from './FilterPanel';
import { CONTENT_MAX_BYTES } from './format';
import { NodeInspector, type NodeInspectorProps } from './NodeInspector';
import { PROPERTY_MAX_DEPTH, PROPERTY_MAX_ITEMS, PropertyList } from './PropertyTree';
import { createStyleBook } from './style-book';

const styleBook = createStyleBook(SCHEMA);

describe('PropertyList is bounded', () => {
  it('1fdcd72f AC-UI25 caps nesting depth with a visible truncation marker', () => {
    let deep: PropValue = 'leaf';
    for (let i = 0; i < PROPERTY_MAX_DEPTH + 6; i++) deep = { [`k${i}`]: deep };
    const { container } = render(<PropertyList props={{ root: deep }} />);
    expect(container.querySelectorAll('dl').length).toBeLessThanOrEqual(PROPERTY_MAX_DEPTH + 1);
    expect(screen.getByText(/… truncated/)).toBeInTheDocument();
    expect(screen.queryByText('leaf')).toBeNull();
  });

  it('1fdcd72f AC-UI25 caps wide arrays and objects and says how many entries were left out', () => {
    const wide: PropValue = Array.from({ length: PROPERTY_MAX_ITEMS + 40 }, (_, i) => i);
    const keys: Record<string, PropValue> = {};
    for (let i = 0; i < PROPERTY_MAX_ITEMS + 25; i++) keys[`key${i}`] = i;
    const { container } = render(<PropertyList props={{ wideArray: wide, bag: keys }} />);
    expect(container.querySelectorAll('ol > li')).toHaveLength(PROPERTY_MAX_ITEMS);
    expect(screen.getByText('… truncated (40 more)')).toBeInTheDocument();
    expect(container.querySelectorAll('[data-prop^="key"]')).toHaveLength(PROPERTY_MAX_ITEMS);
    expect(screen.getByText('… truncated (25 more)')).toBeInTheDocument();
  });

  it('1fdcd72f AC-UI25 renders a small bag completely, with no marker', () => {
    render(<PropertyList props={{ a: 1, b: { c: ['x', 'y'] } }} />);
    expect(screen.queryByText(/truncated/)).toBeNull();
    expect(screen.getByText('y')).toBeInTheDocument();
  });
});

function inspector(over: Partial<NodeInspectorProps> = {}, detail?: NodeDetail): NodeInspectorProps {
  return {
    sourceId: 's',
    nodeId: 'n1',
    preview: node('n1'),
    query: detail === undefined ? { status: 'loading' } : { status: 'success', data: detail },
    styleBook,
    onNavigate: vi.fn(),
    onExpand: vi.fn(),
    onCollapse: vi.fn(),
    onClose: vi.fn(),
    onRetry: vi.fn(),
    ...over,
  };
}

const DETAIL: NodeDetail = {
  node: node('n1'),
  content: 'body',
  contentTruncated: true,
  props: {},
  degree: { in: 0, out: 0, byRel: {} },
  related: [
    { nodeId: 'n2', label: 'Same' },
    { nodeId: 'n2', label: 'Same' },
  ],
} as NodeDetail;

describe('NodeInspector details', () => {
  it('1fdcd72f AC-UI25 derives the truncation notice from the shared byte cap', () => {
    expect(CONTENT_MAX_BYTES).toBe(64 * 1024);
    render(<NodeInspector {...inspector({}, DETAIL)} />);
    expect(screen.getByText('Content truncated at 64 KiB')).toBeInTheDocument();
  });

  it('1fdcd72f AC-UI25 keys related links by index so duplicates neither collide nor warn', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      render(<NodeInspector {...inspector({}, DETAIL)} />);
      expect(screen.getAllByRole('button', { name: 'Same' })).toHaveLength(2);
      const keyWarnings = error.mock.calls.filter((c) => String(c[0]).includes('same key'));
      expect(keyWarnings).toEqual([]);
    } finally {
      error.mockRestore();
    }
  });

  it('1fdcd72f AC-UI23 Escape closes an edge-only selection', () => {
    const onClose = vi.fn();
    render(<NodeInspector {...inspector({ nodeId: null, preview: null, selectedEdge: edge('a', 'b'), onClose })} />);
    fireEvent.keyDown(screen.getByTestId('node-inspector'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('1fdcd72f AC-UI23 Escape does nothing in the empty state', () => {
    const onClose = vi.fn();
    render(<NodeInspector {...inspector({ nodeId: null, preview: null, onClose })} />);
    fireEvent.keyDown(screen.getByTestId('node-inspector'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('CommunityOverview toggle', () => {
  it('1fdcd72f AC-UI26 keeps a static accessible name while aria-expanded carries the state', () => {
    const communities = [meta('c1', 10, { label: 'Auth' })];
    const base = { supported: true, communities, hasMore: false, loadingMore: false, onToggle: vi.fn(), onFocus: vi.fn(), onLoadMore: vi.fn() } as const;
    const { rerender } = render(<CommunityOverview {...base} expandedIds={new Set()} />);
    const closed = screen.getByRole('button', { name: 'Members of Auth' });
    expect(closed).toHaveAttribute('aria-expanded', 'false');
    rerender(<CommunityOverview {...base} expandedIds={new Set(['c1'])} />);
    const open = screen.getByRole('button', { name: 'Members of Auth' });
    expect(open).toHaveAttribute('aria-expanded', 'true');
  });
});

describe('FilterPanel idle state', () => {
  it('1fdcd72f AC-UI19 renders an idle state that is not a busy indicator', () => {
    render(
      <FilterPanel
        schema={{ status: 'idle' }}
        visibleKindCounts={{}}
        visibleRelCounts={{}}
        hiddenKinds={new Set()}
        hiddenRels={new Set()}
        onToggleKind={vi.fn()}
        onToggleRel={vi.fn()}
        onSoloKind={vi.fn()}
        onReset={vi.fn()}
        applyToServer={false}
      />,
    );
    expect(screen.getByText('No source selected')).toBeInTheDocument();
    expect(screen.getByTestId('filter-panel')).not.toHaveAttribute('aria-busy');
  });
});

describe('panels.css motion', () => {
  const css = readFileSync(resolve(__dirname, 'panels.css'), 'utf8');

  it('1fdcd72f AC-UI18 stops the spinner under prefers-reduced-motion', () => {
    const block = /@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/.exec(css);
    expect(block).not.toBeNull();
    expect(block?.[1]).toMatch(/\.gx-spinner\s*\{[^}]*animation:\s*none/);
  });
});
