/**
 * NodeInspector and NeighborhoodExpander (1fdcd72f; AC-G46, AC-UI17, AC-UI25, AC-UI50, AC-G46 axe). Seeded faults (red
 * before green, recorded 2026-10-29):
 *   F16 PropertyValue renders objects as "[object Object]"   -> "renders every key, nested objects and arrays included" failed
 *   F17 inspector omits `edge.props`                          -> "a selected edge shows rel, weight, createdAt and props" failed
 *   F18 community line always prints the raw id               -> "community line is a link when the meta-node is loaded" failed
 *   F19 expander's default choice sends every relation name   -> "the default click sends only depth 1 and direction both" failed
 *   F20 connected navigate() skips expandNeighbourhood        -> "related links select that node and load its neighbourhood" failed
 */
import type { NodeDetail, WireEdge, WireNode } from '@adhd/sox-graph-source/wire';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { UiRequestError, type UiError } from '../api/errors';
import { SCHEMA, SOURCE, edge, meta, node, win } from '../test/builders';
import { seriousViolations } from './a11y.testing';
import { NodeInspectorConnected } from './connected';
import { NeighborhoodExpander, buildExpandOptions, halveMaxNodes } from './NeighborhoodExpander';
import { NodeInspector, type NodeInspectorProps } from './NodeInspector';
import { renderPanel, settle } from './render.testing';
import { createStyleBook } from './style-book';

const styleBook = createStyleBook(SCHEMA);
const NOW = Date.parse('2026-10-14T12:00:00Z');

const DETAIL: NodeDetail = {
  node: node('n1', { label: 'validateUser', kind: 'entity', degree: 13, communityId: 'c1' }),
  content: 'The body of the node.\nSecond line.',
  contentTruncated: true,
  props: {
    name: 'validateUser',
    count: 0,
    ok: false,
    nothing: null,
    tags: ['alpha', 'beta', { deep: true }],
    owner: { team: 'auth', level: 3, flags: [] },
  },
  temporal: { validFrom: '2026-01-01T00:00:00Z', validTo: '2026-02-01T00:00:00Z', createdAt: '2025-12-31T00:00:00Z' },
  degree: { in: 4, out: 9, byRel: { RELATES_TO: { in: 3, out: 6 }, MEMBER_OF: { in: 1, out: 3 } } },
  related: [
    { label: 'Supersedes validateUserV1', nodeId: 'n0' },
    { label: 'Community: Auth', nodeId: 'c1' },
  ],
};

function props(over: Partial<NodeInspectorProps> = {}): NodeInspectorProps {
  return {
    sourceId: 's',
    nodeId: 'n1',
    preview: DETAIL.node,
    query: { status: 'success', data: DETAIL },
    styleBook,
    onNavigate: vi.fn(),
    onExpand: vi.fn(),
    onCollapse: vi.fn(),
    onClose: vi.fn(),
    onRetry: vi.fn(),
    now: () => NOW,
    ...over,
  };
}

function propRow(key: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-prop="${key}"]`);
  if (el === null) throw new Error(`no property row ${key}`);
  return el;
}

describe('NodeInspector content', () => {
  it('1fdcd72f AC-G46 AC-UI17 renders every key of NodeDetail.props, nested objects and arrays included', () => {
    render(<NodeInspector {...props()} />);
    for (const key of ['name', 'count', 'ok', 'nothing', 'tags', 'owner', 'team', 'level', 'flags', 'deep']) {
      expect(propRow(key)).toBeInTheDocument();
    }
    expect(propRow('name')).toHaveTextContent('validateUser');
    expect(propRow('count')).toHaveTextContent('0');
    expect(propRow('ok')).toHaveTextContent('false');
    expect(propRow('nothing')).toHaveTextContent('null');
    const tags = propRow('tags');
    expect(within(tags).getAllByRole('listitem')).toHaveLength(3);
    expect(tags).toHaveTextContent('alpha');
    expect(tags).toHaveTextContent('beta');
    expect(within(tags).getByText('deep')).toBeInTheDocument();
    const owner = propRow('owner');
    expect(within(owner).getByText('team')).toBeInTheDocument();
    expect(owner).toHaveTextContent('auth');
    expect(owner).toHaveTextContent('3');
    expect(owner).toHaveTextContent('[]');
    expect(document.body.textContent).not.toContain('[object Object]');
  });

  it('1fdcd72f AC-UI17 shows an empty property bag as text', () => {
    render(<NodeInspector {...props({ query: { status: 'success', data: { ...DETAIL, props: {} } } })} />);
    expect(screen.getByText('No properties')).toBeInTheDocument();
  });

  it('1fdcd72f AC-UI17 shows content with the truncation notice, and no notice when it is whole', () => {
    const { rerender } = render(<NodeInspector {...props()} />);
    expect(screen.getByText(/The body of the node\./)).toBeInTheDocument();
    expect(screen.getByText('Content truncated at 64 KiB')).toBeInTheDocument();
    rerender(<NodeInspector {...props({ query: { status: 'success', data: { ...DETAIL, contentTruncated: false } } })} />);
    expect(screen.queryByText('Content truncated at 64 KiB')).toBeNull();
  });

  it('1fdcd72f AC-UI17 shows degree in/out and the per-relation breakdown', () => {
    render(<NodeInspector {...props()} />);
    expect(screen.getByText('in 4 / out 9')).toBeInTheDocument();
    const byRel = screen.getByRole('list', { name: 'Degree by relation' });
    expect(within(byRel).getByText('RELATES_TO').closest('li')).toHaveTextContent('in 3 / out 6');
    expect(within(byRel).getByText('MEMBER_OF').closest('li')).toHaveTextContent('in 1 / out 3');
  });

  it('1fdcd72f AC-UI17 shows the temporal block as text', () => {
    render(<NodeInspector {...props()} />);
    const section = screen.getByRole('heading', { name: 'Temporal' }).closest('section') as HTMLElement;
    expect(section).toHaveTextContent('2026-01-01T00:00:00Z');
    expect(section).toHaveTextContent('2026-02-01T00:00:00Z');
    expect(section).toHaveTextContent('2025-12-31T00:00:00Z');
  });

  it('1fdcd72f AC-UI17 lists the related links, each a button that reports its node id', () => {
    const onNavigate = vi.fn();
    render(<NodeInspector {...props({ onNavigate })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Supersedes validateUserV1' }));
    expect(onNavigate).toHaveBeenCalledWith('n0');
  });

  it('1fdcd72f AC-UI17 shows the heading, kind (with its shape icon), and id', () => {
    render(<NodeInspector {...props()} />);
    expect(screen.getByRole('heading', { level: 2, name: 'validateUser' })).toBeInTheDocument();
    expect(screen.getByText('entity')).toBeInTheDocument();
    expect(screen.getByText('n1')).toBeInTheDocument();
    expect(document.querySelector('svg[data-shape="circle"]')).not.toBeNull();
  });
});

describe('NodeInspector community, validity and edge (AC-UI50)', () => {
  it('1fdcd72f AC-UI50 the community line is a link when the meta-node is loaded', () => {
    const onNavigate = vi.fn();
    render(<NodeInspector {...props({ community: { id: 'c1', label: 'Auth', expanded: false }, onNavigate })} />);
    const line = screen.getByTestId('inspector-community');
    fireEvent.click(within(line).getByRole('button', { name: 'Auth' }));
    expect(onNavigate).toHaveBeenCalledWith('c1');
  });

  it('1fdcd72f AC-UI50 the community line shows the raw id when the meta-node is not loaded', () => {
    render(<NodeInspector {...props()} />);
    const line = screen.getByTestId('inspector-community');
    expect(within(line).queryByRole('button')).toBeNull();
    expect(line).toHaveTextContent('c1');
  });

  it('1fdcd72f AC-UI50 the community line comes from the preview before the detail has arrived', () => {
    render(<NodeInspector {...props({ query: { status: 'loading' }, community: { id: 'c1', label: 'Auth', expanded: false } })} />);
    expect(screen.getByRole('button', { name: 'Auth' })).toBeInTheDocument();
  });

  it('1fdcd72f AC-UI50 there is no community line for a node without communityId', () => {
    const n = node('n9', { label: 'solo' });
    render(<NodeInspector {...props({ nodeId: 'n9', preview: n, query: { status: 'success', data: { ...DETAIL, node: n } } })} />);
    expect(screen.queryByTestId('inspector-community')).toBeNull();
  });

  it('1fdcd72f AC-UI50 validTo is text: "Valid until <date>" with "(expired)" only when it is in the past', () => {
    const past = { ...DETAIL, node: { ...DETAIL.node, validTo: '2026-02-01T00:00:00Z' } };
    const { rerender } = render(<NodeInspector {...props({ query: { status: 'success', data: past } })} />);
    expect(screen.getByTestId('inspector-valid-to')).toHaveTextContent('Valid until 2026-02-01T00:00:00Z (expired)');
    const future = { ...DETAIL, temporal: { validTo: '2027-01-01T00:00:00Z' } };
    rerender(<NodeInspector {...props({ query: { status: 'success', data: future } })} />);
    expect(screen.getByTestId('inspector-valid-to')).toHaveTextContent(/^Valid until 2027-01-01T00:00:00Z$/);
    const { temporal: _dropped, ...open } = DETAIL;
    rerender(<NodeInspector {...props({ query: { status: 'success', data: open } })} />);
    expect(screen.queryByTestId('inspector-valid-to')).toBeNull();
  });

  it('1fdcd72f AC-UI50 validTo is taken from the preview node while the detail loads', () => {
    render(<NodeInspector {...props({ preview: { ...DETAIL.node, validTo: '2026-02-01T00:00:00Z' }, query: { status: 'loading' } })} />);
    expect(screen.getByTestId('inspector-valid-to')).toHaveTextContent('Valid until 2026-02-01T00:00:00Z (expired)');
  });

  it('1fdcd72f AC-UI50 a selected edge shows rel, weight, createdAt and props', () => {
    const e: WireEdge = edge('n1', 'n2', {
      rel: 'MEMBER_OF',
      weight: 1204,
      createdAt: '2026-03-04T05:06:07Z',
      props: { reason: 'imported', nested: { depth: 2 }, list: ['x'] },
    });
    render(<NodeInspector {...props({ selectedEdge: e })} />);
    const section = screen.getByTestId('inspector-edge');
    expect(within(section).getByText('MEMBER_OF')).toBeInTheDocument();
    expect(section).toHaveTextContent('1,204');
    expect(section).toHaveTextContent('2026-03-04T05:06:07Z');
    expect(section).toHaveTextContent('imported');
    expect(section).toHaveTextContent('depth');
    expect(section).toHaveTextContent('x');
    expect(section).toHaveTextContent('n1');
    expect(section).toHaveTextContent('n2');
  });

  it('1fdcd72f AC-UI50 an edge with no weight, createdAt or props shows just its relation and ends', () => {
    render(<NodeInspector {...props({ selectedEdge: edge('n1', 'n2') })} />);
    const section = screen.getByTestId('inspector-edge');
    expect(section).not.toHaveTextContent('Weight');
    expect(section).not.toHaveTextContent('Created');
  });

  it('1fdcd72f AC-UI50 an edge can be inspected with no node selected', () => {
    render(<NodeInspector {...props({ nodeId: null, preview: null, query: { status: 'idle' }, selectedEdge: edge('a', 'b', { rel: 'RELATES_TO' }) })} />);
    expect(screen.getByTestId('inspector-edge')).toHaveTextContent('RELATES_TO');
  });
});

describe('NodeInspector states', () => {
  it('1fdcd72f AC-G46 empty selection shows a placeholder', () => {
    render(<NodeInspector {...props({ nodeId: null, preview: null, query: { status: 'idle' } })} />);
    expect(screen.getByText('Select a node')).toBeInTheDocument();
  });

  it('1fdcd72f AC-G46 loading paints the preview label and kind at once, in a busy region', () => {
    render(<NodeInspector {...props({ query: { status: 'loading' } })} />);
    expect(screen.getByTestId('node-inspector')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('heading', { name: 'validateUser' })).toBeInTheDocument();
    expect(screen.getByText('entity')).toBeInTheDocument();
  });

  it('1fdcd72f AC-G46 an error shows code, message and Retry', () => {
    const onRetry = vi.fn();
    const error: UiError = { code: 'E_SOURCE_BUSY', message: 'the store is busy', retryable: true };
    render(<NodeInspector {...props({ query: { status: 'error', error }, onRetry })} />);
    expect(screen.getByTestId('error-details')).toHaveTextContent('E_SOURCE_BUSY');
    expect(screen.getByTestId('error-details')).toHaveTextContent('the store is busy');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('1fdcd72f AC-G46 E_NOT_FOUND says "This node no longer exists"', () => {
    render(<NodeInspector {...props({ query: { status: 'error', error: { code: 'E_NOT_FOUND', message: 'gone', retryable: false } } })} />);
    expect(screen.getByText('This node no longer exists')).toBeInTheDocument();
  });

  it('1fdcd72f AC-G46 a node removed by a refresh stays visible with a notice', () => {
    render(<NodeInspector {...props({ removed: true })} />);
    expect(screen.getByText(/removed from the source/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'validateUser' })).toBeInTheDocument();
  });

  it('1fdcd72f AC-G46 Close and Esc both call onClose', () => {
    const onClose = vi.fn();
    render(<NodeInspector {...props({ onClose })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByTestId('node-inspector'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('1fdcd72f AC-G46 the heading is a programmatic focus target', () => {
    render(<NodeInspector {...props()} />);
    const h = screen.getByRole('heading', { level: 2, name: 'validateUser' });
    h.focus();
    expect(document.activeElement).toBe(h);
  });
});

describe('NeighborhoodExpander parameters', () => {
  const n: WireNode = node('n1');
  const degree = DETAIL.degree;
  const base = { node: n, degree, isMeta: false, isExpanded: false, pending: false, defaults: { depth: 1 as const, direction: 'both' as const }, hiddenRels: new Set<string>(), onExpand: vi.fn(), onCollapse: vi.fn() };

  it('1fdcd72f AC-UI25 buildExpandOptions sends depth and direction, and rels / maxNodes only when set', () => {
    expect(buildExpandOptions({ depth: 1, direction: 'both', rels: null })).toEqual({ depth: 1, direction: 'both' });
    expect(buildExpandOptions({ depth: 2, direction: 'out', rels: ['B', 'A'], maxNodes: 200 })).toEqual({ depth: 2, direction: 'out', rels: ['A', 'B'], maxNodes: 200 });
    expect(buildExpandOptions({ depth: 3, direction: 'in', rels: [] })).toEqual({ depth: 3, direction: 'in' });
  });

  it('1fdcd72f AC-UI25 timeouts halve maxNodes down to a floor of 50', () => {
    expect(halveMaxNodes(400)).toBe(200);
    expect(halveMaxNodes(75)).toBe(50);
    expect(halveMaxNodes(50)).toBe(50);
  });

  it('1fdcd72f AC-UI25 the default click sends only depth 1 and direction both (the store adds the filter panel sets)', () => {
    const onExpand = vi.fn();
    render(<NeighborhoodExpander {...base} onExpand={onExpand} />);
    fireEvent.click(screen.getByRole('button', { name: 'Expand neighbours' }));
    expect(onExpand).toHaveBeenCalledWith({ depth: 1, direction: 'both' });
  });

  it('1fdcd72f AC-UI25 changed depth, direction and relation selection are sent; rels is sent only after the user changed the selection', () => {
    const onExpand = vi.fn();
    render(<NeighborhoodExpander {...base} hiddenRels={new Set(['MEMBER_OF'])} onExpand={onExpand} />);
    expect(screen.getByRole('checkbox', { name: /MEMBER_OF/ })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /RELATES_TO/ })).toBeChecked();
    fireEvent.change(screen.getByLabelText('Depth'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Direction'), { target: { value: 'out' } });
    fireEvent.click(screen.getByRole('button', { name: 'Expand neighbours' }));
    expect(onExpand).toHaveBeenLastCalledWith({ depth: 2, direction: 'out' });
    fireEvent.click(screen.getByRole('checkbox', { name: /MEMBER_OF/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /RELATES_TO/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Expand neighbours' }));
    expect(onExpand).toHaveBeenLastCalledWith({ depth: 2, direction: 'out', rels: ['MEMBER_OF'] });
  });

  it('1fdcd72f AC-UI25 unticking every relation disables Expand with an explanation', () => {
    render(<NeighborhoodExpander {...base} />);
    fireEvent.click(screen.getByRole('checkbox', { name: /RELATES_TO/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /MEMBER_OF/ }));
    expect(screen.getByRole('button', { name: 'Expand neighbours' })).toBeDisabled();
    expect(screen.getByText('Tick at least one relation')).toBeInTheDocument();
  });

  it('1fdcd72f AC-UI25 E_SOURCE_TIMEOUT offers "Retry with fewer nodes", halving maxNodes each time', () => {
    const onExpand = vi.fn();
    const error: UiError = { code: 'E_SOURCE_TIMEOUT', message: 'slow', retryable: true };
    render(<NeighborhoodExpander {...base} error={error} onExpand={onExpand} />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry with fewer nodes' }));
    expect(onExpand).toHaveBeenLastCalledWith({ depth: 1, direction: 'both', maxNodes: 200 });
    fireEvent.click(screen.getByRole('button', { name: 'Retry with fewer nodes' }));
    expect(onExpand).toHaveBeenLastCalledWith({ depth: 1, direction: 'both', maxNodes: 100 });
  });

  it('1fdcd72f AC-UI25 pending and blocked states disable the button and say why', () => {
    const { rerender } = render(<NeighborhoodExpander {...base} pending />);
    expect(screen.getByRole('button', { name: 'Expanding' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Expanding' })).toHaveAttribute('aria-busy', 'true');
    rerender(<NeighborhoodExpander {...base} blocked="leaf" />);
    expect(screen.getByRole('button', { name: 'Expand neighbours' })).toBeDisabled();
    expect(screen.getByText('No more neighbours')).toBeInTheDocument();
    rerender(<NeighborhoodExpander {...base} blocked="cap" />);
    expect(screen.getByText(/collapse something first/)).toBeInTheDocument();
  });

  it('1fdcd72f AC-UI25 a community expands and collapses', () => {
    const onExpand = vi.fn();
    const onCollapse = vi.fn();
    const { rerender } = render(<NeighborhoodExpander {...base} node={meta('c1', 5)} isMeta onExpand={onExpand} onCollapse={onCollapse} />);
    fireEvent.click(screen.getByRole('button', { name: 'Expand community' }));
    expect(onExpand).toHaveBeenCalledWith({ depth: 1, direction: 'both' });
    rerender(<NeighborhoodExpander {...base} node={meta('c1', 5)} isMeta isExpanded onExpand={onExpand} onCollapse={onCollapse} />);
    fireEvent.click(screen.getByRole('button', { name: 'Collapse community' }));
    expect(onCollapse).toHaveBeenCalledTimes(1);
  });
});

describe('NodeInspector connected', () => {
  async function setup(detail: NodeDetail = DETAIL, extra: { getNode?: () => Promise<NodeDetail> } = {}) {
    const h = renderPanel(<NodeInspectorConnected />, {
      api: {
        getNode: extra.getNode ?? (async (_s, id) => (id === 'c1' ? { ...detail, node: meta('c1', 40, { label: 'Auth' }) } : detail)),
        getOverview: async () => win([node('n1', { communityId: 'c1' }), meta('c1', 40, { label: 'Auth' }), node('n0')]),
        getNeighbourhood: async (_s, id) => win([node(id)]),
        getCommunityMembers: async () => win([node('m1')]),
      },
    });
    await act(async () => {
      await h.store.getState().setSource('s', SOURCE);
    });
    return h;
  }

  it('1fdcd72f AC-G46 shows the placeholder until a node is selected, then the loaded detail', async () => {
    const h = await setup();
    expect(screen.getByText('Select a node')).toBeInTheDocument();
    act(() => h.store.getState().select('n1'));
    await screen.findByText('Supersedes validateUserV1');
    expect(h.fake.mocks.getNode).toHaveBeenCalledWith('s', 'n1', expect.anything());
    expect(propRow('team')).toBeInTheDocument();
  });

  it('1fdcd72f AC-UI25 related links select that node and load its neighbourhood', async () => {
    const h = await setup();
    act(() => h.store.getState().select('n1'));
    fireEvent.click(await screen.findByRole('button', { name: 'Supersedes validateUserV1' }));
    await settle();
    expect(h.store.getState().selectedId).toBe('n0');
    const call = h.fake.mocks.getNeighbourhood.mock.calls[0];
    expect(call?.[1]).toBe('n0');
    expect(call?.[2]).toMatchObject({ depth: 1, direction: 'both' });
  });

  it('1fdcd72f AC-UI25 a related link to a loaded meta-node loads its members instead', async () => {
    const h = await setup();
    act(() => h.store.getState().select('n1'));
    fireEvent.click(await screen.findByRole('button', { name: 'Community: Auth' }));
    await settle();
    expect(h.store.getState().selectedId).toBe('c1');
    expect(h.fake.mocks.getCommunityMembers).toHaveBeenCalled();
    expect(h.fake.mocks.getNeighbourhood).not.toHaveBeenCalled();
  });

  it('1fdcd72f AC-UI50 the community line is a link to the loaded community, and following it selects it', async () => {
    const h = await setup();
    act(() => h.store.getState().select('n1'));
    const line = await screen.findByTestId('inspector-community');
    fireEvent.click(within(line).getByRole('button', { name: 'Auth' }));
    await settle();
    expect(h.store.getState().selectedId).toBe('c1');
  });

  it('1fdcd72f AC-UI50 a selected edge from the store is shown', async () => {
    const h = await setup();
    act(() => {
      h.store.getState().mergeWindow(win([node('a'), node('b')], [edge('a', 'b', { rel: 'RELATES_TO', weight: 3, createdAt: '2026-01-02T00:00:00Z', props: { why: 'because' } })]), { key: 'k', kind: 'overview', params: {} }, 99);
      h.store.getState().select('a');
      h.store.getState().selectEdge('a|RELATES_TO|b');
    });
    const section = await screen.findByTestId('inspector-edge');
    expect(section).toHaveTextContent('because');
    expect(section).toHaveTextContent('2026-01-02T00:00:00Z');
  });

  it('1fdcd72f AC-G46 E_NOT_FOUND from getNode keeps the selection so "This node no longer exists" stays visible', async () => {
    const h = await setup(DETAIL, { getNode: async () => { throw new UiRequestError({ code: 'E_NOT_FOUND', message: 'gone', retryable: false }); } });
    act(() => h.store.getState().select('n1'));
    await screen.findByText('This node no longer exists');
    await settle();
    expect(h.store.getState().selectedId).toBe('n1');
    expect(screen.getByText('This node no longer exists')).toBeInTheDocument();
  });

  it('1fdcd72f AC-G46 an error is shown with Retry, which asks the server again', async () => {
    let calls = 0;
    const h = await setup(DETAIL, {
      getNode: async () => {
        calls += 1;
        if (calls === 1) throw new UiRequestError({ code: 'E_SOURCE_BUSY', message: 'busy', retryable: true });
        return DETAIL;
      },
    });
    act(() => h.store.getState().select('n1'));
    await screen.findByTestId('error-details');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('Supersedes validateUserV1');
    expect(h.fake.mocks.getNode).toHaveBeenCalledTimes(2);
  });

  it('1fdcd72f AC-UI25 the expander expands the selected node with the chosen options and shows pending while it runs', async () => {
    const h = await setup();
    act(() => h.store.getState().select('n1'));
    await screen.findByText('Supersedes validateUserV1');
    fireEvent.change(screen.getByLabelText('Depth'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Expand neighbours' }));
    await settle();
    const call = h.fake.mocks.getNeighbourhood.mock.calls[0];
    expect(call?.[2]).toMatchObject({ depth: 2, direction: 'both' });
    expect(screen.getByRole('button', { name: 'Expand again' })).toBeEnabled();
  });

  it('1fdcd72f AC-UI25 a selected community offers Expand community, and Collapse once expanded', async () => {
    const h = await setup();
    act(() => h.store.getState().select('c1'));
    fireEvent.click(await screen.findByRole('button', { name: 'Expand community' }));
    await settle();
    expect(h.fake.mocks.getCommunityMembers).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse community' }));
    expect(h.store.getState().expansions['c1']).toBeUndefined();
  });

  it('1fdcd72f AC-G46 Close clears the selection and returns focus to what had it before the node was opened', async () => {
    const h = await setup();
    const opener = document.createElement('button');
    opener.textContent = 'opener';
    document.body.append(opener);
    opener.focus();
    act(() => h.store.getState().select('n1'));
    await screen.findByText('Supersedes validateUserV1');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(h.store.getState().selectedId).toBeNull();
    expect(h.store.getState().inspectorOpen).toBe(false);
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('1fdcd72f AC-G46 a node removed by a refresh stays selected as a ghost with a notice', async () => {
    const h = await setup();
    act(() => {
      h.store.getState().select('n0');
      h.store.getState().reconcileRoot('overview', win([node('n1')]), 50);
    });
    expect(h.store.getState().ghostNode?.id).toBe('n0');
    await screen.findByText(/removed from the source/);
  });
});

describe('NodeInspector accessibility', () => {
  it('1fdcd72f AC-G46 AC-UI18 axe reports 0 serious or critical violations in every state', async () => {
    const e = edge('n1', 'n2', { weight: 2, createdAt: '2026-01-01T00:00:00Z', props: { a: 1 } });
    const states: NodeInspectorProps[] = [
      props(),
      props({ community: { id: 'c1', label: 'Auth', expanded: false }, selectedEdge: e }),
      props({ nodeId: null, preview: null, query: { status: 'idle' } }),
      props({ query: { status: 'loading' } }),
      props({ query: { status: 'error', error: { code: 'E_INTERNAL', message: 'x', retryable: true } } }),
      props({ query: { status: 'error', error: { code: 'E_NOT_FOUND', message: 'x', retryable: false } } }),
      props({ removed: true, expandBlocked: 'leaf' }),
      props({ expandPending: true, expandError: { code: 'E_SOURCE_TIMEOUT', message: 'slow', retryable: true } }),
      props({ nodeId: 'c1', preview: meta('c1', 40), query: { status: 'success', data: { ...DETAIL, node: meta('c1', 40) } }, isExpanded: true }),
    ];
    for (const p of states) {
      const v = render(<main><NodeInspector {...p} /></main>);
      expect(await seriousViolations(v.container)).toEqual([]);
      v.unmount();
    }
  });
});
