import { Component, useCallback, useEffect, useMemo, useReducer, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { DEFAULT_COLORS } from '@supermemory/memory-graph';
import { GraphView, type ViewApi, type ViewPerf } from './GraphView';
import { INITIAL_STATE, parseInbound, reduce, serialize, visibleDocuments, visibleHighlight, type Outbound } from './protocol';

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage(data: string): void };
    /**
     * Debug / test surface: `receive` feeds a message in, `out` records what went to the app, `view` is the
     * graph view's API (fit / zoomBy / zoom / counts) and `perf` the timings of the last data load.
     */
    __memgraph?: { receive(raw: unknown): void; out: Outbound[]; view?: ViewApi; perf?: ViewPerf };
  }
}

// The package's own palette in its "console" look (blue hexagons, note cards, red / green frames). The canvas
// is `variant="console"` (see GraphView.tsx): `consumer` colours by connected components of the relations,
// and hub entities glue the whole vault into one component = one colour.
const COLORS = DEFAULT_COLORS;

const outbox: Outbound[] = [];

function post(msg: Outbound): void {
  outbox.push(msg);
  if (outbox.length > 200) outbox.shift();
  window.ReactNativeWebView?.postMessage(serialize(msg));
}

class Boundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    post({ type: 'error', message: `${error.message}\n${info.componentStack ?? ''}`.slice(0, 2000) });
  }
  render() {
    if (this.state.error) {
      return <div style={{ color: COLORS.textSecondary, padding: 24 }}>Граф не открылся: {this.state.error.message}</div>;
    }
    return this.props.children;
  }
}

function App() {
  const [state, dispatch] = useReducer(reduce, INITIAL_STATE);

  useEffect(() => {
    let last: Event | null = null;
    const receive = (raw: unknown) => {
      const msg = parseInbound(raw);
      if (msg) dispatch(msg);
      else if (raw !== undefined) post({ type: 'error', message: 'unrecognised message from app' });
    };
    // Android delivers WebView.postMessage on `document`, iOS on `window`; listen on both (same event once).
    const onEvent = (e: Event) => {
      if (e === last) return;
      last = e;
      receive((e as MessageEvent).data);
    };
    window.addEventListener('message', onEvent);
    document.addEventListener('message', onEvent);
    window.__memgraph = { receive, out: outbox };
    post({ type: 'ready' });
    return () => {
      window.removeEventListener('message', onEvent);
      document.removeEventListener('message', onEvent);
    };
  }, []);

  const docs = useMemo(() => visibleDocuments(state), [state.data, state.projects]);
  const highlight = useMemo(() => visibleHighlight(state, docs), [state.highlight, docs]);
  const onOpenDocument = useCallback((id: string) => post({ type: 'node.tap', id }), []);
  const onReady = useCallback((view: ViewApi) => {
    if (window.__memgraph) window.__memgraph.view = view;
  }, []);
  const onPerf = useCallback((perf: ViewPerf) => {
    if (window.__memgraph) window.__memgraph.perf = perf;
  }, []);

  return (
    <GraphView
      documents={docs}
      loading={state.data === null}
      highlight={highlight}
      onOpenDocument={onOpenDocument}
      onReady={onReady}
      onPerf={onPerf}
    />
  );
}

window.addEventListener('error', (e) => post({ type: 'error', message: String(e.message || e.error) }));
window.addEventListener('unhandledrejection', (e) => post({ type: 'error', message: String(e.reason) }));

createRoot(document.getElementById('root')!).render(
  <Boundary>
    <App />
  </Boundary>,
);
