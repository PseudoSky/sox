/**
 * Application shell (components spec section 1, G-6 part): providers, URL bridge, WebGL2 gate and the landmark
 * layout. The panels (G-9), the canvas (G-8) and the refresh logic (G-10) are mounted through `slots`, so the shell
 * compiles and runs with none of them present and the integration step (G-11) wires the real ones in.
 * No authentication, no WebSocket: the only traffic is the nine GET operations under `/api`.
 */
import { QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useMemo, type ReactElement, type ReactNode } from 'react';
import { createApiClient, type ApiClientOptions } from '../api/client';
import { createGraphApi, type GraphApi } from '../api/graph-api';
import { GraphApiProvider, createQueryClient, useGraphApi, useSources } from '../api/hooks';
import { GraphStoreProvider, useCreateGraphStore, useGraphStore, useGraphStoreApi } from '../state/context';
import type { LayoutEngine } from '../state/layout-engine';
import type { ViewMode } from '../state/types';
import { DefaultBanners } from './DefaultBanners';
import { ThemeProvider, type ThemeProviderProps } from './theme';
import { UrlStateBridge, type UrlStateBridgeProps } from './UrlStateBridge';
import { WebGl2Gate } from './webgl';

export interface StageContext {
  view: ViewMode;
  webgl2Available: boolean | null;
}

/** Mount points for the sibling work items. Every slot is optional. */
export interface AppSlots {
  header?: ReactNode;
  banners?: ReactNode;
  rail?: ReactNode;
  stage?: (ctx: StageContext) => ReactNode;
  inspector?: ReactNode;
  statusBar?: ReactNode;
  /** Non-visual children (the announcer, refresh/refocus wiring). */
  overlays?: ReactNode;
}

export interface GraphExplorerAppProps {
  /** Same-origin `/api` mount by default; tests pass an absolute loopback URL. */
  apiBase?: string;
  /** Transport seam (tests, msw). Defaults to the platform `fetch`. */
  fetch?: ApiClientOptions['fetch'];
  /** Ready-made API (tests); takes precedence over `apiBase`/`fetch`. */
  api?: GraphApi;
  layoutEngine?: LayoutEngine;
  /** WebGL2 probe seam; defaults to creating a canvas. */
  probeWebGl2?: () => boolean;
  initialSearch?: UrlStateBridgeProps['initialSearch'];
  win?: UrlStateBridgeProps['win'];
  theme?: Pick<ThemeProviderProps, 'storage' | 'matchMedia'>;
  slots?: AppSlots;
}

interface ShellProps {
  slots: AppSlots;
  initialSearch: string | undefined;
  win: UrlStateBridgeProps['win'];
  probeWebGl2: (() => boolean) | undefined;
}

function Shell(props: ShellProps): ReactElement {
  const api = useGraphApi();
  const sources = useSources();
  const view = useGraphStore((s) => s.view);
  const webgl2Available = useGraphStore((s) => s.webgl2Available);
  const store = useGraphStoreApi();
  const { slots } = props;
  const { isError, isSuccess, error, errorUpdatedAt, refetch } = sources;
  // A failed source list is store data like every other banner (AC-UI40); Retry refetches it, and the bridge boots
  // from the first successful list.
  useEffect(() => {
    if (isError) {
      store.getState().reportFailure('sources', error, async () => {
        await refetch();
      });
    } else if (isSuccess) {
      store.getState().reportRecovered('sources');
    }
  }, [store, isError, isSuccess, error, errorUpdatedAt, refetch]);
  return (
    <div className="gx-app">
      <a className="gx-skip-link" href="#gx-stage">
        Skip to the graph
      </a>
      <UrlStateBridge
        api={api}
        sources={sources.data}
        {...(props.initialSearch !== undefined && { initialSearch: props.initialSearch })}
        {...(props.win !== undefined && { win: props.win })}
      />
      <header className="gx-header">
        <h1 className="gx-visually-hidden">Graph explorer</h1>
        {slots.header}
      </header>
      <div className="gx-banners">{slots.banners ?? <DefaultBanners />}</div>
      <section className="gx-rail" aria-label="Filters">
        {slots.rail}
      </section>
      <main className="gx-stage" id="gx-stage" tabIndex={-1}>
        <WebGl2Gate {...(props.probeWebGl2 !== undefined && { probe: props.probeWebGl2 })} />
        {slots.stage?.({ view, webgl2Available })}
      </main>
      <aside className="gx-inspector" aria-label="Inspector">
        {slots.inspector}
      </aside>
      <footer className="gx-status">
        {slots.statusBar}
      </footer>
      {slots.overlays}
    </div>
  );
}

export function GraphExplorerApp(props: GraphExplorerAppProps): ReactElement {
  const api = useMemo(
    () =>
      props.api ??
      createGraphApi(
        createApiClient({
          ...(props.apiBase !== undefined && { baseUrl: props.apiBase }),
          ...(props.fetch !== undefined && { fetch: props.fetch }),
        }),
      ),
    // The transport is fixed for the lifetime of an app instance.
    [props.api, props.apiBase, props.fetch],
  );
  const queryClient = useMemo(() => createQueryClient(), []);
  const store = useCreateGraphStore({ api, ...(props.layoutEngine !== undefined && { layoutEngine: props.layoutEngine }) });
  return (
    <QueryClientProvider client={queryClient}>
      <GraphApiProvider api={api}>
        <GraphStoreProvider store={store}>
          <ThemeProvider {...props.theme}>
            <Shell
              slots={props.slots ?? {}}
              initialSearch={props.initialSearch}
              win={props.win}
              probeWebGl2={props.probeWebGl2}
            />
          </ThemeProvider>
        </GraphStoreProvider>
      </GraphApiProvider>
    </QueryClientProvider>
  );
}
