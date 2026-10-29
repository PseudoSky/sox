/** Test helper: render a panel inside the real providers (query client, API, store, theme) with a fake `GraphApi`. */
import { QueryClient } from '@tanstack/react-query';
import { act, render, type RenderResult } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { ThemeProvider } from '../app/theme';
import { GraphApiProvider, QueryClientProvider } from '../api/hooks';
import type { GraphApi } from '../api/graph-api';
import { GraphStoreProvider } from '../state/context';
import { createGraphStore, type GraphStore, type GraphStoreDeps } from '../state/store';
import { fakeApi, type FakeApi } from '../test/builders';

export interface Harness extends RenderResult {
  store: GraphStore;
  fake: FakeApi;
  queryClient: QueryClient;
}

export interface HarnessOptions {
  api?: Partial<GraphApi>;
  store?: Partial<Omit<GraphStoreDeps, 'api'>>;
}

export function renderPanel(ui: ReactNode, options: HarnessOptions = {}): Harness {
  const fake = fakeApi(options.api);
  const store = createGraphStore({ api: fake.api, ...options.store });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  const wrap = (children: ReactNode): ReactElement => (
    <QueryClientProvider client={queryClient}>
      <GraphApiProvider api={fake.api}>
        <GraphStoreProvider store={store}>
          <ThemeProvider storage={null}>{children}</ThemeProvider>
        </GraphStoreProvider>
      </GraphApiProvider>
    </QueryClientProvider>
  );
  const view = render(wrap(ui));
  return { ...view, store, fake, queryClient, rerender: (next: ReactNode) => view.rerender(wrap(next)) };
}

/** Let promises and zustand-triggered renders settle (real timers). */
export async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}
