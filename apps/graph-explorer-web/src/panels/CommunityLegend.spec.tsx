/**
 * CommunityOverview and Legend (1fdcd72f; AC-UI26, AC-UI27, AC-G46 axe). Seeded faults (red before green, recorded
 * 2026-10-29):
 *   F25 rankCommunities sorts ascending                        -> "lists meta-nodes by memberCount descending" failed
 *   F26 connected Load more calls loadOverview() with no cursor -> "Load more requests getOverview with the last next cursor" failed
 *   F27 Legend ignores the StyleBook and uses colorKey % 12 / circle -> "legend entries use the StyleBook's slot and shape" failed
 */
import type { KindInfo, RelInfo } from '@adhd/sox-graph-source/wire';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SCHEMA, SOURCE, edge, meta, node, source, win } from '../test/builders';
import { seriousViolations } from './a11y.testing';
import { CommunityOverview, rankCommunities, type CommunityOverviewProps } from './CommunityOverview';
import { CommunityOverviewConnected, LegendConnected } from './connected';
import { Legend } from './Legend';
import { renderPanel, settle } from './render.testing';
import { createStyleBook } from './style-book';

function overview(over: Partial<CommunityOverviewProps> = {}) {
  const p: CommunityOverviewProps = {
    supported: true,
    communities: [meta('c2', 880, { label: 'Search' }), meta('c1', 1204, { label: 'Auth' }), meta('c3', 880, { label: 'Billing' })],
    expandedIds: new Set(['c2']),
    hasMore: false,
    loadingMore: false,
    onToggle: vi.fn(),
    onFocus: vi.fn(),
    onLoadMore: vi.fn(),
    ...over,
  };
  return { p, ...render(<CommunityOverview {...p} />) };
}

describe('CommunityOverview view', () => {
  it('1fdcd72f AC-UI26 lists meta-nodes by memberCount descending, ties by id', () => {
    overview();
    const rows = screen.getAllByRole('listitem').map((li) => li.getAttribute('data-testid'));
    expect(rows).toEqual(['community-c1', 'community-c2', 'community-c3']);
    expect(screen.getByTestId('community-c1')).toHaveTextContent('1,204');
    expect(rankCommunities([meta('b', 1), meta('a', 1), meta('z', 9)]).map((n) => n.id)).toEqual(['z', 'a', 'b']);
  });

  it('1fdcd72f AC-UI26 the chevron toggles expansion and reflects it in aria-expanded', () => {
    const { p } = overview();
    expect(screen.getByRole('button', { name: 'Members of Search' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Members of Auth' })).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Members of Auth' }));
    expect(p.onToggle).toHaveBeenCalledWith('c1');
  });

  it('1fdcd72f AC-UI26 clicking the row focuses the meta-node', () => {
    const { p } = overview();
    fireEvent.click(within(screen.getByTestId('community-c3')).getByText('Billing'));
    expect(p.onFocus).toHaveBeenCalledWith('c3');
  });

  it('1fdcd72f AC-UI26 "Load more (N of total)" appears with more pages, is busy while loading, and calls onLoadMore', () => {
    const { p, rerender } = overview({ hasMore: true, total: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'Load more (3 of 20)' }));
    expect(p.onLoadMore).toHaveBeenCalledTimes(1);
    rerender(<CommunityOverview {...p} hasMore total={20} loadingMore />);
    expect(screen.getByRole('button', { name: 'Loading' })).toBeDisabled();
    expect(screen.getByTestId('community-overview')).toHaveAttribute('aria-busy', 'true');
  });

  it('1fdcd72f AC-UI26 is hidden for a source without communities, and says so when there are none', () => {
    const { container, rerender, p } = overview({ supported: false });
    expect(container).toBeEmptyDOMElement();
    rerender(<CommunityOverview {...p} supported communities={[]} />);
    expect(screen.getByText('No communities')).toBeInTheDocument();
  });

  it('1fdcd72f AC-UI26 loading and error states', () => {
    const { rerender, p } = overview({ communities: [], loading: true });
    expect(screen.getByRole('status')).toHaveTextContent('Loading communities');
    rerender(<CommunityOverview {...p} communities={[]} error={{ code: 'E_SOURCE_BUSY', message: 'busy', retryable: true }} />);
    expect(screen.getByTestId('error-details')).toHaveTextContent('E_SOURCE_BUSY');
  });

  it('1fdcd72f AC-G46 AC-UI18 axe reports 0 serious or critical violations in every state', async () => {
    const states: Array<Partial<CommunityOverviewProps>> = [
      {},
      { hasMore: true, total: 20 },
      { hasMore: true, loadingMore: true },
      { communities: [], loading: true },
      { communities: [] },
      { communities: [], error: { code: 'E_INTERNAL', message: 'x', retryable: true } },
    ];
    for (const s of states) {
      const v = render(<main><CommunityOverview supported communities={[meta('c1', 5, { label: 'Auth' })]} expandedIds={new Set()} hasMore={false} loadingMore={false} onToggle={vi.fn()} onFocus={vi.fn()} onLoadMore={vi.fn()} {...s} /></main>);
      expect(await seriousViolations(v.container)).toEqual([]);
      v.unmount();
    }
  });
});

describe('CommunityOverview connected', () => {
  async function setup(pages: Array<{ nodes: ReturnType<typeof meta>[]; next?: string }>) {
    let call = 0;
    const getOverview = vi.fn(async () => {
      const page = pages[Math.min(call, pages.length - 1)] ?? { nodes: [] };
      call += 1;
      return win(page.nodes, [], page.next !== undefined ? { next: page.next, truncated: true } : {});
    });
    const onCenterNode = vi.fn();
    const h = renderPanel(<CommunityOverviewConnected onCenterNode={onCenterNode} />, { api: { getOverview } });
    await act(async () => {
      await h.store.getState().setSource('s', SOURCE);
    });
    return { h, getOverview, onCenterNode };
  }

  it('1fdcd72f AC-UI26 shows the loaded communities by memberCount and Load more requests getOverview with the last next cursor', async () => {
    const { h, getOverview } = await setup([
      { nodes: [meta('c1', 10, { label: 'Small' }), meta('c2', 99, { label: 'Big' })], next: 'cur-2' },
      { nodes: [meta('c3', 50, { label: 'Middle' })] },
    ]);
    expect(screen.getAllByRole('listitem').map((li) => li.getAttribute('data-testid'))).toEqual(['community-c2', 'community-c1']);
    fireEvent.click(screen.getByRole('button', { name: /Load more/ }));
    await settle();
    expect(getOverview).toHaveBeenCalledTimes(2);
    expect((getOverview.mock.calls[1] as unknown as unknown[])[1]).toMatchObject({ cursor: 'cur-2' });
    expect(screen.getAllByRole('listitem').map((li) => li.getAttribute('data-testid'))).toEqual(['community-c2', 'community-c3', 'community-c1']);
    expect(screen.queryByRole('button', { name: /Load more/ })).toBeNull();
    expect(h.store.getState().roots['overview']?.next).toBeUndefined();
  });

  it('1fdcd72f AC-UI26 the chevron expands a community through getCommunityMembers and collapses it again', async () => {
    const { h } = await setup([{ nodes: [meta('c1', 10, { label: 'Auth' })] }]);
    const toggle = (): HTMLElement => screen.getByRole('button', { name: 'Members of Auth' });
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle());
    await settle();
    expect(h.fake.mocks.getCommunityMembers).toHaveBeenCalledTimes(1);
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle());
    expect(h.store.getState().expansions['c1']).toBeUndefined();
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
  });

  it('1fdcd72f AC-UI26 clicking a row focuses it in the store and asks the canvas to centre it', async () => {
    const { h, onCenterNode } = await setup([{ nodes: [meta('c1', 10, { label: 'Auth' })] }]);
    fireEvent.click(screen.getByText('Auth'));
    expect(h.store.getState().keyboardFocusId).toBe('c1');
    expect(onCenterNode).toHaveBeenCalledWith('c1');
  });

  it('1fdcd72f AC-UI26 "of total" comes from the schema count of the community kind', async () => {
    const { h } = await setup([{ nodes: [meta('c1', 10)], next: 'x' }]);
    expect(h.store.getState().schema?.kinds.find((k) => k.kind === 'community')?.count).toBe(20);
    expect(screen.getByRole('button', { name: 'Load more (1 of 20)' })).toBeInTheDocument();
  });

  it('1fdcd72f AC-UI26 a source without communities hides the panel', async () => {
    const h = renderPanel(<CommunityOverviewConnected />);
    await act(async () => {
      await h.store.getState().setSource('s', source('s', { capabilities: { search: true, communities: false, temporal: false } }));
    });
    expect(screen.queryByTestId('community-overview')).toBeNull();
  });
});

describe('Legend', () => {
  const book = createStyleBook(SCHEMA);
  const kinds: readonly KindInfo[] = SCHEMA.kinds;
  const rels: readonly RelInfo[] = SCHEMA.rels;

  it('1fdcd72f AC-UI27 legend entries use the StyleBook slot and shape for every kind and relation', () => {
    render(<Legend kinds={kinds} rels={rels} styleBook={book} theme="light" presentKinds={new Set(['entity', 'claim', 'community'])} presentRels={new Set(['RELATES_TO', 'MEMBER_OF'])} />);
    for (const k of kinds) {
      const li = document.querySelector<HTMLElement>(`[data-kind="${k.kind}"]`) as HTMLElement;
      const icon = li.querySelector('svg') as SVGElement;
      expect(icon.getAttribute('data-slot')).toBe(String(book.node(k.kind).colorSlot));
      expect(icon.getAttribute('data-shape')).toBe(book.node(k.kind).shape);
      expect(li).toHaveTextContent(book.node(k.kind).shape);
    }
    for (const r of rels) {
      const li = document.querySelector<HTMLElement>(`[data-rel="${r.rel}"]`) as HTMLElement;
      expect(li.querySelector('[data-slot]')?.getAttribute('data-slot')).toBe(String(book.rel(r.rel).colorSlot));
    }
  });

  it('1fdcd72f AC-UI27 the connected legend renders from the SAME style book as createStyleBook(schema)', async () => {
    const h = renderPanel(<LegendConnected />);
    await act(async () => {
      await h.store.getState().setSource('s', SOURCE);
    });
    const expected = createStyleBook(h.store.getState().schema);
    for (const k of SCHEMA.kinds) {
      const icon = document.querySelector(`[data-kind="${k.kind}"] svg`) as SVGElement;
      expect(icon.getAttribute('data-slot')).toBe(String(expected.node(k.kind).colorSlot));
      expect(icon.getAttribute('data-shape')).toBe(expected.node(k.kind).shape);
    }
  });

  it('1fdcd72f AC-UI27 entries absent from the window are marked in text, not by dimming alone', () => {
    render(<Legend kinds={kinds} rels={rels} styleBook={book} theme="dark" presentKinds={new Set(['entity'])} presentRels={new Set()} />);
    expect(document.querySelector('[data-kind="entity"]')).toHaveAttribute('data-present', 'true');
    expect(document.querySelector('[data-kind="claim"]')).toHaveAttribute('data-present', 'false');
    expect(document.querySelector('[data-kind="claim"]')).toHaveTextContent('(not in view)');
    expect(document.querySelector('[data-kind="entity"]')).not.toHaveTextContent('(not in view)');
  });

  it('1fdcd72f AC-UI27 without a schema the legend falls back to a client-derived palette from the kinds present', async () => {
    const h = renderPanel(<LegendConnected />, { api: { getSchema: async () => { throw new Error('boom'); }, getOverview: async () => win([node('a', { kind: 'zed' }), node('b', { kind: 'alpha' })], [edge('a', 'b', { rel: 'LINKS' })]) } });
    await act(async () => {
      await h.store.getState().setSource('s', SOURCE);
    });
    expect(h.store.getState().schema).toBeNull();
    expect([...document.querySelectorAll('[data-kind]')].map((e) => e.getAttribute('data-kind'))).toEqual(['alpha', 'zed']);
    expect(document.querySelector('[data-rel="LINKS"]')).not.toBeNull();
  });

  it('1fdcd72f AC-UI27 dashed relations say so in text', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ rel: `R${i}`, count: 1, directed: true as const, style: { colorKey: i } }));
    render(<Legend kinds={[]} rels={many} styleBook={createStyleBook({ kinds: [], rels: many })} theme="light" presentKinds={new Set()} presentRels={new Set(many.map((r) => r.rel))} />);
    expect(document.querySelector('[data-rel="R7"]')).toHaveTextContent('dashed');
    expect(document.querySelector('[data-rel="R0"]')).not.toHaveTextContent('dashed');
  });

  it('1fdcd72f AC-UI27 renders nothing when there is nothing to describe, and a busy skeleton while loading', () => {
    const { container, rerender } = render(<Legend kinds={[]} rels={[]} styleBook={book} theme="light" presentKinds={new Set()} presentRels={new Set()} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<Legend kinds={[]} rels={[]} styleBook={book} theme="light" presentKinds={new Set()} presentRels={new Set()} loading />);
    expect(screen.getByTestId('legend')).toHaveAttribute('aria-busy', 'true');
  });

  it('1fdcd72f AC-G46 AC-UI18 axe reports 0 serious or critical violations: full, partially absent, loading', async () => {
    const variants = [
      <Legend key="1" kinds={kinds} rels={rels} styleBook={book} theme="light" presentKinds={new Set(['entity'])} presentRels={new Set()} />,
      <Legend key="2" kinds={kinds} rels={rels} styleBook={book} theme="dark" presentKinds={new Set(kinds.map((k) => k.kind))} presentRels={new Set(rels.map((r) => r.rel))} />,
      <Legend key="3" kinds={[]} rels={[]} styleBook={book} theme="light" presentKinds={new Set()} presentRels={new Set()} loading />,
    ];
    for (const ui of variants) {
      const v = render(<main>{ui}</main>);
      expect(await seriousViolations(v.container)).toEqual([]);
      v.unmount();
    }
  });
});
