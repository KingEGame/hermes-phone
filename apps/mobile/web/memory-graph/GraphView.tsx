import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  DEFAULT_COLORS,
  GraphCanvas,
  useGraphData,
  type DocumentNodeData,
  type GraphApiDocument,
  type GraphNode,
  type MemoryNodeData,
  type ViewportState,
} from '@supermemory/memory-graph';
import { plural, projectOf, type GraphDocument, type GraphMemory } from './protocol';
import { FACT_PITCH, cellRadius, layoutGraph, memoryOffsets, tightestGap, type Cluster, type Point } from './layout';
import {
  MAX_ENTITIES,
  bridgeCurve,
  collectBridges,
  curvePoint,
  describeBridge,
  pickBridge,
  pickPair,
  type Bridge,
  type Curve,
} from './bridges';
import {
  BUTTON_ZOOM,
  DOUBLE_TAP_ZOOM,
  bridgeArcAlpha,
  bridgeBrightness,
  bridgeDetailAlpha,
  bridgeWidth,
  clusterLabelAlpha,
  docLabelAlpha,
  ellipsize,
  factLabelAlpha,
  factsVisible,
  planCaptions,
  projectTitle,
  TapTracker,
  type CaptionBox,
  type CaptionCandidate,
} from './view';

/**
 * The graph page's view. The package's `MemoryGraph` component is not used as a whole: its layout cannot hold
 * a 14 000-node memory together (see layout.ts), and its legend / popover / zoom buttons are not exported. What
 * IS exported - the canvas (renderer, hit-testing, pan, pinch), `useGraphData`, `ViewportState` and the palette -
 * is used as is; this file adds the layout, captions, double tap, the −/+/Fit buttons, a legend and a note card
 * in the same dark console look.
 */

const COLORS = DEFAULT_COLORS;
const NO_DOCS: GraphApiDocument[] = [];
const MAX_ZOOM = 5;

export interface ViewApi {
  fit(animate?: boolean): void;
  zoomBy(factor: number): void;
  zoomAt(factor: number, x: number, y: number): void;
  zoom(): number;
  /** Notes, facts, edges and islands currently on the canvas, and the links between projects. */
  counts(): { documents: number; memories: number; edges: number; clusters: number; bridges: number };
  /** Are fact hexagons / dots on the canvas at this zoom (they are left out while there is no room for them)? */
  factsShown(): boolean;
  /** Islands with their on-screen centre / radius right now (debug: lets a harness aim a gesture at one). */
  screenClusters(): Array<{ key: string; docs: number; facts: number; x: number; y: number; r: number }>;
  /** Bridges with the on-screen middle of their arc (debug: lets a harness tap one). */
  screenBridges(): Array<{ key: string; links: number; shared: number; x: number; y: number }>;
  /** The bridge whose card is open, if any. */
  openBridge(): string | null;
  /** Fact-to-fact lines of the strongest bridges in screen px (debug: lets a harness aim at the close-in form). */
  screenLines(limit?: number): Array<{ key: string; x1: number; y1: number; x2: number; y2: number }>;
  /**
   * Measured on what is really on the canvas right now (the node objects handed to the package, not the layout
   * function's output): tightest gap between two notes' cells (needs >= 24), between any two nodes (cards and facts)
   * and the nearest two fact dots / hexagons in screen px at the current zoom.
   */
  audit(): { cellGap: number; nodeGap: number; nodes: number; cells: number; cellPair: string; nodePair: string };
}

export interface ViewPerf {
  /** graph.data → layout applied to every node (the layout is static, so this IS the settling time). */
  layoutMs: number;
  /** graph.data → the first frame with the fitted whole-memory view on the canvas. */
  firstFrameMs: number;
  documents: number;
  memories: number;
}

interface Props {
  documents: GraphDocument[];
  loading: boolean;
  highlight: string[];
  onOpenDocument(id: string): void;
  onReady?(api: ViewApi): void;
  onPerf?(perf: ViewPerf): void;
}

interface Arc {
  key: string;
  links: number;
  shared: number;
  curve: Curve;
}

interface Scene {
  docNodes: GraphNode[];
  memNodes: GraphNode[];
  docById: Map<string, GraphNode>;
  clusters: Cluster[];
  /** The links between projects: one arc per pair (strongest first), and the fact-to-fact lines behind them. */
  bridges: Bridge[];
  arcs: Arc[];
  maxLinks: number;
  memPos: Map<string, Point>;
  bridgeSel: string | null;
  size: { w: number; h: number };
  selected: string | null;
  /** Screen rectangles of the buttons / card laid over the canvas: no caption is drawn under them. */
  reserved: Array<{ x: number; y: number; w: number; h: number }>;
  version: number;
}

const pill: CSSProperties = {
  background: 'rgb(26,31,41)',
  border: `1px solid ${COLORS.controlBorder}`,
  color: COLORS.textSecondary,
  borderRadius: 10,
  font: '600 13px system-ui, sans-serif',
};

const button: CSSProperties = { ...pill, width: 44, height: 44, fontSize: 20, lineHeight: '20px', padding: 0 };

export function GraphView({ documents, loading, highlight, onOpenDocument, onReady, onPerf }: Props) {
  const boxRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const bridgeRef = useRef<HTMLCanvasElement>(null);
  const labelRef = useRef<HTMLCanvasElement>(null);
  const viewportRef = useRef<ViewportState | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [selected, setSelected] = useState<string | null>(null);
  const [bridgeSel, setBridgeSel] = useState<string | null>(null);
  const [zoomPct, setZoomPct] = useState(0);
  const [legend, setLegend] = useState(false);
  // Facts are left off the canvas while there is no room for them (see view.ts factsVisible): below that zoom the
  // package would draw each as a dot of at least 2 px + halo and they would run into each other and the next note.
  const [factsOn, setFactsOn] = useState(false);
  /** Where the last tap landed (stage px), for the tap on empty space that may be a tap on a bridge. */
  const tapAt = useRef<{ x: number; y: number; t: number } | null>(null);

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setSize({ w: Math.round(r.width), h: Math.round(r.height) });
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);

  const dataAt = useMemo(() => performance.now(), [documents]);
  const ready = size.w > 0 && size.h > 0;
  const { nodes, edges } = useGraphData(
    ready ? (documents as unknown as GraphApiDocument[]) : NO_DOCS,
    null,
    size.w,
    size.h,
    COLORS,
    'theme',
  );

  // Portrait screens get a taller picture (the islands are packed on a stretched spiral); bucketed so a few
  // pixels of resize never re-run the layout.
  const aspect = size.w > 0 ? Math.min(2, Math.max(1, Math.round((size.h / size.w) * 4) / 4)) : 1;
  const layout = useMemo(() => {
    if (!ready) return layoutGraph([]);
    const docOf = new Map<string, string>();
    for (const d of documents) for (const m of d.memories) docOf.set(m.id, d.id);
    return layoutGraph(
      documents.map((d) => {
        const links: string[] = [];
        for (const m of d.memories) {
          for (const target of Object.keys(m.memoryRelations ?? {})) {
            const other = docOf.get(target);
            if (other && other !== d.id) links.push(other);
          }
        }
        return {
          id: d.id,
          group: projectOf(d) ?? 'unsorted',
          time: Date.parse(d.createdAt) || 0,
          memories: d.memories.length,
          links,
        };
      }),
      aspect,
    );
  }, [documents, aspect, ready]);

  // Move every node to its place in the static layout. The package hands out mutable node objects (its own
  // force simulation writes x/y into them), so writing the positions here is the supported way to place them.
  const placed = useMemo(() => {
    if (nodes.length === 0) return { nodes: nodes, ms: 0 };
    const byId = new Map<string, GraphNode>();
    for (const n of nodes) byId.set(n.id, n);
    for (const d of documents) {
      const at = layout.docs.get(d.id);
      const dn = byId.get(d.id);
      if (!at || !dn) continue;
      dn.x = at.x;
      dn.y = at.y;
      const offsets = memoryOffsets(d.memories.length);
      d.memories.forEach((m, i) => {
        const mn = byId.get(m.id);
        if (!mn) return;
        mn.x = at.x + offsets[i]!.x;
        mn.y = at.y + offsets[i]!.y;
      });
    }
    return { nodes: nodes.slice(), ms: performance.now() - dataAt };
  }, [nodes, documents, layout, dataAt]);
  const laidOut = placed.nodes;

  const docNodes = useMemo(() => laidOut.filter((n) => n.type === 'document'), [laidOut]);
  const memNodes = useMemo(() => laidOut.filter((n) => n.type === 'memory'), [laidOut]);
  const lookup = useMemo(() => {
    const docs = new Map<string, GraphDocument>();
    const mems = new Map<string, { mem: GraphMemory; doc: GraphDocument }>();
    for (const d of documents) {
      docs.set(d.id, d);
      for (const m of d.memories) mems.set(m.id, { mem: m, doc: d });
    }
    return { docs, mems };
  }, [documents]);

  // Links between projects. The package draws them as 0.8 px lines at 16 % opacity (and samples them down to ~260
  // when zoomed out), i.e. not at all; so the page draws them itself - see bridges.ts - and leaves them out of
  // what it hands to the package.
  const bridgeSet = useMemo(() => collectBridges(documents), [documents]);
  const arcs = useMemo<Arc[]>(() => {
    const byKey = new Map(layout.clusters.map((c) => [c.key, c] as const));
    const out: Arc[] = [];
    for (const b of bridgeSet.bridges) {
      const a = byKey.get(b.a);
      const z = byKey.get(b.b);
      if (a && z) out.push({ key: b.key, links: b.links, shared: b.shared, curve: bridgeCurve(a, z) });
    }
    return out;
  }, [bridgeSet, layout]);
  const memPos = useMemo(() => new Map<string, Point>(memNodes.map((n) => [n.id, { x: n.x, y: n.y }] as const)), [memNodes]);

  // What the canvas gets: without facts (nor the lines between them) when they have no room yet.
  const shownNodes = factsOn ? laidOut : docNodes;
  const shownEdges = useMemo(
    () => (factsOn ? edges.filter((e) => !bridgeSet.edgeIds.has(e.id)) : []),
    [edges, factsOn, bridgeSet],
  );

  // Everything the label loop reads, kept in a ref so the loop never closes over stale props.
  const docById = useMemo(() => new Map(docNodes.map((n) => [n.id, n] as const)), [docNodes]);
  const scene = useRef<Scene>({
    docNodes: [],
    memNodes: [],
    docById: new Map(),
    clusters: [],
    bridges: [],
    arcs: [],
    maxLinks: 0,
    memPos: new Map(),
    bridgeSel: null,
    size,
    selected: null,
    reserved: [],
    version: 0,
  });
  scene.current = {
    docNodes,
    memNodes,
    docById,
    clusters: layout.clusters,
    bridges: bridgeSet.bridges,
    arcs,
    maxLinks: bridgeSet.maxLinks,
    memPos,
    bridgeSel,
    size,
    selected,
    reserved: scene.current.reserved,
    version: scene.current.version,
  };
  useEffect(() => {
    const box = boxRef.current;
    if (box) {
      const origin = box.getBoundingClientRect();
      scene.current.reserved = Array.from(box.querySelectorAll<HTMLElement>('[data-reserve]')).map((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left - origin.left - 4, y: r.top - origin.top - 4, w: r.width + 8, h: r.height + 8 };
      });
    }
    scene.current.version++;
  }, [laidOut, size, selected, bridgeSel, legend]);

  const fit = useCallback(
    (animate = true) => {
      const vp = viewportRef.current;
      if (!vp || laidOut.length === 0 || size.w === 0) return;
      vp.setMinZoomForNodes(laidOut, size.w, size.h);
      vp.fitToNodes(laidOut, size.w, size.h, { animate });
    },
    [laidOut, size.w, size.h],
  );

  // A new layout (data or project filter) shows the whole of it; a resize keeps what the finger chose.
  const userMoved = useRef(false);
  const lastLayout = useRef<unknown>(null);
  useEffect(() => {
    if (laidOut.length === 0) return;
    const fresh = lastLayout.current !== layout;
    if (fresh) userMoved.current = false;
    lastLayout.current = layout;
    if (fresh || !userMoved.current) fit(false);
    setSelected((cur) => (cur && !lookup.docs.has(cur) && !lookup.mems.has(cur) ? null : cur));
  }, [laidOut, layout, fit, lookup]);

  const reported = useRef<unknown>(null);
  useEffect(() => {
    if (laidOut.length === 0 || reported.current === laidOut) return;
    reported.current = laidOut;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        onPerf?.({
          layoutMs: Math.round(placed.ms),
          firstFrameMs: Math.round(performance.now() - dataAt),
          documents: docNodes.length,
          memories: memNodes.length,
        });
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [laidOut, placed.ms, dataAt, docNodes.length, memNodes.length, onPerf]);

  const zoomAt = useCallback((factor: number, x: number, y: number) => {
    const vp = viewportRef.current;
    if (!vp) return;
    userMoved.current = true;
    vp.zoomTo(Math.min(MAX_ZOOM, vp.zoom * factor), x, y);
  }, []);

  useEffect(() => {
    onReady?.({
      fit: (animate = true) => fit(animate),
      zoomBy: (f) => zoomAt(f, size.w / 2, size.h / 2),
      zoomAt,
      zoom: () => viewportRef.current?.zoom ?? 0,
      counts: () => ({
        documents: docNodes.length,
        memories: memNodes.length,
        edges: edges.length,
        clusters: layout.clusters.length,
        bridges: bridgeSet.bridges.length,
      }),
      factsShown: () => factsOn,
      screenClusters: () => {
        const vp = viewportRef.current;
        if (!vp) return [];
        return layout.clusters.map((c) => ({ key: c.key, docs: c.docs, facts: c.facts, x: c.x * vp.zoom + vp.panX, y: c.y * vp.zoom + vp.panY, r: c.r * vp.zoom }));
      },
      screenBridges: () => {
        const vp = viewportRef.current;
        if (!vp) return [];
        return arcs.map((a) => {
          const p = curvePoint(a.curve, 0.5);
          const mid = vp.worldToScreen(p.x, p.y);
          return { key: a.key, links: a.links, shared: a.shared, x: mid.x, y: mid.y };
        });
      },
      openBridge: () => bridgeSel,
      screenLines: (limit = 20) => {
        const vp = viewportRef.current;
        if (!vp) return [];
        const out: Array<{ key: string; x1: number; y1: number; x2: number; y2: number }> = [];
        for (const b of bridgeSet.bridges) {
          for (const [from, to] of b.pairs) {
            const p = memPos.get(from);
            const q = memPos.get(to);
            if (!p || !q) continue;
            const a = vp.worldToScreen(p.x, p.y);
            const e = vp.worldToScreen(q.x, q.y);
            out.push({ key: b.key, x1: a.x, y1: a.y, x2: e.x, y2: e.y });
            if (out.length >= limit) return out;
          }
        }
        return out;
      },
      audit: () => {
        const cells = docNodes.map((n) => ({ id: n.id, x: n.x, y: n.y, r: cellRadius((n.data as DocumentNodeData).memories.length) }));
        const all = laidOut.map((n) => ({ id: n.id, x: n.x, y: n.y, r: n.size / 2 }));
        const c = tightestGap(cells, 700);
        const a = tightestGap(all, 64);
        return { cellGap: c.gap, nodeGap: a.gap, nodes: all.length, cells: cells.length, cellPair: `${c.a} / ${c.b}`, nodePair: `${a.a} / ${a.b}` };
      },
    });
  }, [onReady, fit, zoomAt, size.w, size.h, docNodes, laidOut, memNodes.length, edges.length, layout.clusters, bridgeSet, arcs, memPos, factsOn, bridgeSel]);

  // Which bridge is under a tap at stage point (x, y)? The arcs while they are the visible form, the fact-to-fact
  // lines while those are; the other form is tried second, so a faint leftover of it is still tappable.
  const bridgeAt = useCallback((x: number, y: number): string | null => {
    const vp = viewportRef.current;
    if (!vp) return null;
    const w = vp.screenToWorld(x, y);
    const tol = 18 / vp.zoom;
    const s = scene.current;
    const byArc = () => (bridgeArcAlpha(vp.zoom) > 0.15 ? pickBridge(s.arcs, w.x, w.y, tol) : null);
    const byLine = () => (bridgeDetailAlpha(vp.zoom) > 0.15 ? pickPair(s.bridges, s.memPos, w.x, w.y, 12 / vp.zoom) : null);
    return bridgeArcAlpha(vp.zoom) >= bridgeDetailAlpha(vp.zoom) ? (byArc() ?? byLine()) : (byLine() ?? byArc());
  }, []);

  // Double tap = zoom in on that spot. The package's touch handler swallows the touches (preventDefault), so
  // `dblclick` never fires on a phone; the stage listens in the capture phase and eats the second tap's
  // touchend so the package does not also treat it as a tap on a node.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const tracker = new TapTracker();
    const local = (t: Touch) => {
      const r = el.getBoundingClientRect();
      return { x: t.clientX - r.left, y: t.clientY - r.top };
    };
    const onStart = (e: TouchEvent) => {
      userMoved.current = true;
      const t = e.touches[0];
      if (t) tracker.start(e.timeStamp, t.clientX, t.clientY, e.touches.length);
    };
    const onMove = (e: TouchEvent) => {
      const t = e.touches[0];
      if (t) tracker.move(t.clientX, t.clientY);
    };
    const onEnd = (e: TouchEvent) => {
      const t = e.changedTouches[0];
      if (!t) return;
      const result = tracker.end(e.timeStamp, t.clientX, t.clientY, e.touches.length);
      if (result === 'double') {
        e.stopPropagation();
        const p = local(t);
        zoomAt(DOUBLE_TAP_ZOOM, p.x, p.y);
      } else if (result === 'tap') {
        // Remember where it landed: the package answers a tap on empty space with onNodeClick(null) right after
        // this (target phase), and a tap on a bridge is exactly that.
        const p = local(t);
        tapAt.current = { x: p.x, y: p.y, t: performance.now() };
      }
    };
    // A mouse (desktop, the headless harness) clicks; touches never synthesise one here (see the note above).
    const onClick = (e: MouseEvent) => {
      const r = el.getBoundingClientRect();
      tapAt.current = { x: e.clientX - r.left, y: e.clientY - r.top, t: performance.now() };
    };
    el.addEventListener('touchstart', onStart, { capture: true, passive: true });
    el.addEventListener('touchmove', onMove, { capture: true, passive: true });
    el.addEventListener('touchend', onEnd, { capture: true });
    el.addEventListener('click', onClick, { capture: true });
    el.addEventListener('touchcancel', () => tracker.reset(), { capture: true, passive: true });
    return () => {
      el.removeEventListener('touchstart', onStart, { capture: true });
      el.removeEventListener('touchmove', onMove, { capture: true });
      el.removeEventListener('touchend', onEnd, { capture: true });
      el.removeEventListener('click', onClick, { capture: true });
    };
  }, [zoomAt, ready]);

  // Under the package's canvas (links between projects) and over it (captions): two plain canvases redrawn
  // whenever the view (zoom / pan) or the scene changes.
  useEffect(() => {
    let raf = 0;
    let sig = '';
    const prepare = (cv: HTMLCanvasElement, w: number, h: number, dpr: number): CanvasRenderingContext2D | null => {
      if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
        cv.width = Math.round(w * dpr);
        cv.height = Math.round(h * dpr);
        cv.style.width = `${w}px`;
        cv.style.height = `${h}px`;
      }
      const ctx = cv.getContext('2d');
      if (!ctx) return null;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      return ctx;
    };
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const vp = viewportRef.current;
      const cv = labelRef.current;
      const under = bridgeRef.current;
      const s = scene.current;
      if (!vp || !cv || !under || s.size.w === 0) return;
      const next = `${vp.zoom}|${vp.panX}|${vp.panY}|${s.version}`;
      if (next === sig) return;
      sig = next;
      const dpr = window.devicePixelRatio || 1;
      const bctx = prepare(under, s.size.w, s.size.h, dpr);
      if (bctx) drawBridges(bctx, vp, s);
      const ctx = prepare(cv, s.size.w, s.size.h, dpr);
      if (ctx) drawLabels(ctx, vp, s);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  const onNodeClick = useCallback(
    (id: string | null) => {
      if (id !== null) {
        setBridgeSel(null);
        setSelected((cur) => (cur === id ? null : id));
        return;
      }
      // Empty space: a bridge if the finger was on one, otherwise just «let go of the selection».
      const tap = tapAt.current;
      tapAt.current = null;
      const hit = tap && performance.now() - tap.t < 400 ? bridgeAt(tap.x, tap.y) : null;
      setSelected(null);
      setBridgeSel((cur) => (hit && cur !== hit ? hit : null));
    },
    [bridgeAt],
  );
  const noop = useCallback(() => undefined, []);
  const noopHover = useCallback((_id: string | null) => undefined, []);
  const noopDrag = useCallback((_id: string) => undefined, []);
  const onViewport = useCallback((zoom: number) => {
    setZoomPct(Math.round(zoom * 100));
    const on = factsVisible(zoom, FACT_PITCH);
    setFactsOn((cur) => (cur === on ? cur : on));
  }, []);
  const highlightIds = useMemo(() => highlight, [highlight]);

  // A bridge that is gone (filter, new data) closes its card.
  useEffect(() => {
    setBridgeSel((cur) => (cur && !bridgeSet.bridges.some((b) => b.key === cur) ? null : cur));
  }, [bridgeSet]);

  const card = selected ? describe(selected, lookup) : null;
  const bridgeCard = useMemo(() => {
    const b = bridgeSel ? bridgeSet.bridges.find((x) => x.key === bridgeSel) : undefined;
    return b ? describeBridge(b, MAX_ENTITIES) : null;
  }, [bridgeSel, bridgeSet]);
  const wrapper: CSSProperties = {
    position: 'relative',
    height: '100%',
    overflow: 'hidden',
    backgroundColor: COLORS.bg,
    backgroundImage: `radial-gradient(circle, ${COLORS.textMuted} 0.5px, transparent 0.5px)`,
    backgroundSize: '16px 16px',
  };

  return (
    <div ref={boxRef} style={wrapper}>
      <div ref={stageRef} style={{ position: 'absolute', inset: 0, touchAction: 'none', userSelect: 'none' }}>
        <canvas ref={bridgeRef} data-testid="bridges" style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }} />
        {ready ? (
          <GraphCanvas
            colors={COLORS}
            edges={shownEdges}
            height={size.h}
            width={size.w}
            highlightDocumentIds={highlightIds}
            nodes={shownNodes}
            onNodeClick={onNodeClick}
            onNodeDragEnd={noop}
            onNodeDragStart={noopDrag}
            onNodeHover={noopHover}
            onViewportChange={onViewport}
            selectedNodeId={selected}
            viewportRef={viewportRef}
            variant="console"
          />
        ) : null}
        <canvas ref={labelRef} style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }} />
      </div>

      {loading || (documents.length === 0 && ready) ? (
        <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: COLORS.textMuted, font: '14px system-ui, sans-serif' }}>
          {loading ? 'Загрузка…' : 'В памяти пока пусто'}
        </div>
      ) : null}

      <div data-reserve style={{ position: 'absolute', left: 10, top: 10, display: 'flex', gap: 8, alignItems: 'center' }}>
        <button type="button" style={button} aria-label="Отдалить" data-testid="zoom-out" onClick={() => zoomAt(1 / BUTTON_ZOOM, size.w / 2, size.h / 2)}>
          −
        </button>
        <button type="button" style={button} aria-label="Приблизить" data-testid="zoom-in" onClick={() => zoomAt(BUTTON_ZOOM, size.w / 2, size.h / 2)}>
          +
        </button>
        <button
          type="button"
          style={{ ...button, width: 'auto', padding: '0 14px', fontSize: 13 }}
          aria-label="Показать всю память"
          data-testid="zoom-fit"
          onClick={() => {
            userMoved.current = false;
            fit(true);
          }}
        >
          Fit
        </button>
        <span style={{ ...pill, padding: '12px 10px', fontWeight: 500, color: COLORS.textMuted }} data-testid="zoom-pct">
          {zoomPct}%
        </span>
      </div>

      <div data-reserve style={{ position: 'absolute', right: 10, top: 10, display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 8 }}>
        <button type="button" style={{ ...pill, height: 44, padding: '0 12px' }} onClick={() => setLegend((v) => !v)} aria-expanded={legend}>
          Легенда {legend ? '▴' : '▾'}
        </button>
        {legend ? <Legend /> : null}
      </div>

      {card ? (
        <div data-reserve style={{ position: 'absolute', left: 10, right: 10, bottom: 10, ...pill, padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }} data-testid="note-card">
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ color: COLORS.textPrimary, fontSize: 14, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{card.title}</div>
              <div style={{ color: COLORS.textMuted, fontSize: 12, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{card.meta}</div>
            </div>
            <button type="button" aria-label="Закрыть" style={{ ...pill, width: 36, height: 36, padding: 0, flex: 'none' }} onClick={() => setSelected(null)}>
              ✕
            </button>
          </div>
          {card.text ? (
            <div style={{ color: COLORS.textSecondary, fontSize: 12, fontWeight: 400, lineHeight: '16px', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden', wordBreak: 'break-word' }}>{card.text}</div>
          ) : null}
          <button type="button" style={{ ...pill, height: 40, flex: 'none', color: COLORS.accent }} onClick={() => onOpenDocument(card.docId)}>
            Открыть заметку
          </button>
        </div>
      ) : null}

      {bridgeCard ? (
        <div data-reserve style={{ position: 'absolute', left: 10, right: 10, bottom: 10, ...pill, padding: 12, display: 'flex', flexDirection: 'column', gap: 8, maxHeight: '46%' }} data-testid="bridge-card">
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ color: COLORS.textPrimary, fontSize: 14, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{bridgeCard.title}</div>
              <div style={{ color: COLORS.textMuted, fontSize: 12, fontWeight: 500 }}>{bridgeCard.meta}</div>
            </div>
            <button type="button" aria-label="Закрыть" style={{ ...pill, width: 36, height: 36, padding: 0, flex: 'none' }} onClick={() => setBridgeSel(null)}>
              ✕
            </button>
          </div>
          <div style={{ color: COLORS.textMuted, fontSize: 11, fontWeight: 500 }}>Что связывает эти проекты:</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, overflowY: 'auto', minHeight: 0 }} data-testid="bridge-entities">
            {bridgeCard.lines.map((line) => (
              <span key={line} style={{ background: COLORS.memFill, border: `1px solid ${COLORS.memStrokeDefault}`, color: COLORS.textSecondary, borderRadius: 8, padding: '3px 8px', fontSize: 12, fontWeight: 500, wordBreak: 'break-word' }}>
                {line}
              </span>
            ))}
            {bridgeCard.more > 0 ? <span style={{ color: COLORS.textMuted, fontSize: 12, padding: '3px 2px' }}>и ещё {bridgeCard.more}</span> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function describe(
  id: string,
  lookup: { docs: Map<string, GraphDocument>; mems: Map<string, { mem: GraphMemory; doc: GraphDocument }> },
): { title: string; meta: string; text: string; docId: string } | null {
  const doc = lookup.docs.get(id);
  if (doc) {
    const n = doc.memories.length;
    const project = projectOf(doc);
    return {
      title: doc.title || 'Заметка',
      meta: [project ? projectTitle(project) : null, doc.createdAt?.slice(0, 10), `${n} ${plural(n, 'факт', 'факта', 'фактов')}`]
        .filter(Boolean)
        .join(' · '),
      text: typeof doc.summary === 'string' ? doc.summary : '',
      docId: doc.id,
    };
  }
  const hit = lookup.mems.get(id);
  if (!hit) return null;
  const rels = (hit.mem.sourceMetadata as { rels?: string[] } | undefined)?.rels ?? [];
  const content = typeof hit.mem.content === 'string' ? hit.mem.content : '';
  return {
    title: hit.mem.memory,
    meta: `Факт · ${hit.doc.title || 'заметка'}`,
    text: [content, ...rels.slice(0, 3)].filter(Boolean).join(' · '),
    docId: hit.doc.id,
  };
}

function Legend() {
  const row: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, fontWeight: 400, color: COLORS.textSecondary };
  const swatch = (css: CSSProperties) => <span style={{ display: 'inline-block', flex: 'none', width: 18, height: 14, ...css }} />;
  return (
    <div style={{ ...pill, padding: 10, display: 'flex', flexDirection: 'column', gap: 6, maxWidth: 230 }} data-testid="legend">
      <div style={row}>{swatch({ background: COLORS.docFill, border: `1px solid ${COLORS.docStroke}`, borderRadius: 4 })}Заметка</div>
      <div style={row}>
        {swatch({ background: COLORS.memFill, border: `1.5px solid ${COLORS.memStrokeDefault}`, clipPath: 'polygon(25% 5%,75% 5%,100% 50%,75% 95%,25% 95%,0 50%)' })}
        Факт из заметки
      </div>
      <div style={row}>{swatch({ borderTop: `2px solid ${COLORS.edgeDocument}`, height: 0, marginTop: 1 })}Заметка → факт</div>
      <div style={row}>{swatch({ borderTop: `1px solid ${COLORS.edgeExtends}`, height: 0, marginTop: 1 })}Тот же факт в другой заметке</div>
      <div style={row}>{swatch({ borderTop: `4px solid ${COLORS.edgeExtends}`, height: 0, marginTop: 1, opacity: 0.8 })}Мост между проектами: толще — больше общего; тап — что связывает</div>
      <div style={row}>{swatch({ borderTop: `2px solid ${COLORS.edgeUpdates}`, height: 0, marginTop: 1 })}Заменяет (новое → старое)</div>
      <div style={row}>{swatch({ border: `1px dashed ${COLORS.textMuted}`, clipPath: 'polygon(25% 5%,75% 5%,100% 50%,75% 95%,25% 95%,0 50%)' })}Перечёркнуто — устарело</div>
      <div style={row}>{swatch({ border: `2px solid ${COLORS.memBorderForgotten}`, clipPath: 'polygon(25% 5%,75% 5%,100% 50%,75% 95%,25% 95%,0 50%)' })}Красная рамка — забыто</div>
      <div style={row}>{swatch({ border: `2px solid ${COLORS.memBorderRecent}`, clipPath: 'polygon(25% 5%,75% 5%,100% 50%,75% 95%,25% 95%,0 50%)' })}Зелёная рамка — новое</div>
    </div>
  );
}

const HALO = 'rgba(15,20,25,0.92)';
const SANS = 'system-ui, sans-serif';

/**
 * The links between projects, drawn UNDER the package's canvas (which is transparent between its nodes), so a
 * line never covers a card or a hexagon. Two forms that hand over by zoom (view.ts `bridgeArcAlpha` +
 * `bridgeDetailAlpha` always add up to one, so no zoom is without a link): an arc island to island, thickness and
 * brightness by the number of links, and the individual fact-to-fact lines (dashed, like the package's `extends`).
 * The open bridge is picked out in the accent colour and the rest steps back.
 */
function drawBridges(ctx: CanvasRenderingContext2D, vp: ViewportState, s: Scene): void {
  if (s.arcs.length === 0) return;
  const { w, h } = s.size;
  const z = vp.zoom;
  const arcA = bridgeArcAlpha(z);
  const detA = bridgeDetailAlpha(z);
  const focus = s.bridgeSel;
  const margin = 40;

  if (arcA > 0.01) {
    ctx.lineCap = 'round';
    ctx.setLineDash([]);
    // Weakest first, so the strong ones lie on top where they cross.
    for (let i = s.arcs.length - 1; i >= 0; i--) {
      const arc = s.arcs[i]!;
      const p0 = vp.worldToScreen(arc.curve.p0.x, arc.curve.p0.y);
      const c = vp.worldToScreen(arc.curve.c.x, arc.curve.c.y);
      const p1 = vp.worldToScreen(arc.curve.p1.x, arc.curve.p1.y);
      if (
        Math.max(p0.x, c.x, p1.x) < -margin ||
        Math.min(p0.x, c.x, p1.x) > w + margin ||
        Math.max(p0.y, c.y, p1.y) < -margin ||
        Math.min(p0.y, c.y, p1.y) > h + margin
      ) {
        continue;
      }
      const picked = arc.key === focus;
      const base = bridgeBrightness(arc.links, s.maxLinks);
      const alpha = arcA * (picked ? Math.max(base, 0.9) : focus ? base * 0.4 : base);
      const width = bridgeWidth(arc.links, s.maxLinks) + (picked ? 1.5 : 0);
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.quadraticCurveTo(c.x, c.y, p1.x, p1.y);
      if (picked) {
        ctx.globalAlpha = alpha * 0.3;
        ctx.strokeStyle = COLORS.accent;
        ctx.lineWidth = width + 6;
        ctx.stroke();
      }
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = picked ? COLORS.accent : COLORS.edgeExtends;
      ctx.lineWidth = width;
      ctx.stroke();
    }
  }

  if (detA > 0.01) {
    ctx.lineCap = 'butt';
    ctx.setLineDash([5, 4]);
    for (const pass of [0, 1]) {
      // pass 0: every bridge but the open one; pass 1: the open one, on top.
      ctx.beginPath();
      for (const b of s.bridges) {
        if ((b.key === focus) !== (pass === 1)) continue;
        for (const [from, to] of b.pairs) {
          const p = s.memPos.get(from);
          const q = s.memPos.get(to);
          if (!p || !q) continue;
          const a = vp.worldToScreen(p.x, p.y);
          const e = vp.worldToScreen(q.x, q.y);
          // Close in, a line is drawn when one of its ends is on the screen: one that only passes through (both
          // ends far away) is the noise that made every view look crossed out.
          const aIn = a.x >= -margin && a.x <= w + margin && a.y >= -margin && a.y <= h + margin;
          const eIn = e.x >= -margin && e.x <= w + margin && e.y >= -margin && e.y <= h + margin;
          if (!aIn && !eIn) continue;
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(e.x, e.y);
        }
      }
      ctx.globalAlpha = detA * (pass === 1 ? 0.95 : focus ? 0.3 : 0.6);
      ctx.strokeStyle = pass === 1 ? COLORS.accent : COLORS.edgeExtends;
      ctx.lineWidth = pass === 1 ? 1.8 : 1;
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }
  ctx.globalAlpha = 1;
}

function drawLabels(ctx: CanvasRenderingContext2D, vp: ViewportState, s: Scene): void {
  const { w, h } = s.size;
  const z = vp.zoom;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.lineJoin = 'round';

  const width = (str: string, font: string): number => {
    ctx.font = font;
    return Math.ceil(ctx.measureText(str).width);
  };
  /** Paint `str` with its top-left at (x, y): a dark halo under light text so it reads over lines and hexagons. */
  const paint = (str: string, x: number, y: number, font: string, color: string, alpha: number): void => {
    ctx.font = font;
    ctx.globalAlpha = alpha;
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = HALO;
    ctx.strokeText(str, x, y);
    ctx.fillStyle = color;
    ctx.fillText(str, x, y);
  };
  /** A caption must lie wholly on the screen: one cut by the edge is skipped, not drawn half. */
  const onScreen = (b: CaptionBox): boolean => b.x >= 3 && b.x + b.w <= w - 3 && b.y >= 2 && b.y + b.h <= h - 2;

  const selectedNode = s.selected
    ? (s.docNodes.find((n) => n.id === s.selected) ?? s.memNodes.find((n) => n.id === s.selected))
    : undefined;
  // With a node picked everything else steps back, captions included.
  const back = selectedNode || s.bridgeSel ? 0.45 : 1;

  // 0. a faint ring round every note and its facts: the group a fact belongs to is visible, not guessed
  if (z >= 0.14) {
    const ringAlpha = Math.min(1, (z - 0.14) / 0.14) * 0.3 * back;
    const ownerId = selectedNode
      ? selectedNode.type === 'document'
        ? selectedNode.id
        : (selectedNode.data as MemoryNodeData).documentId
      : null;
    ctx.globalAlpha = ringAlpha;
    ctx.lineWidth = 1;
    ctx.strokeStyle = '#7da4d6';
    ctx.beginPath();
    for (const n of s.docNodes) {
      if (n.id === ownerId) continue;
      const r = cellRadius((n.data as DocumentNodeData).memories.length) * z;
      const p = vp.worldToScreen(n.x, n.y);
      if (p.x + r < 0 || p.x - r > w || p.y + r < 0 || p.y - r > h) continue;
      ctx.moveTo(p.x + r, p.y);
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    }
    ctx.stroke();
    const owner = ownerId ? s.docById.get(ownerId) : undefined;
    if (owner) {
      const r = cellRadius((owner.data as DocumentNodeData).memories.length) * z;
      const p = vp.worldToScreen(owner.x, owner.y);
      ctx.globalAlpha = 0.9;
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#3B73B8';
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.globalAlpha = 1;
  }

  // Every caption is a candidate with places it may take; `planCaptions` hands the places out most important
  // first (picked node, islands, bridges, note titles, fact names) and drops whoever finds none free. Nothing is
  // drawn over another caption, a button or the open card.
  type Paint = (spot: CaptionBox) => void;
  const items: Array<CaptionCandidate<Paint>> = [];

  // 1. the picked node always carries its caption (tier 0)
  if (selectedNode) {
    const sp = vp.worldToScreen(selectedNode.x, selectedNode.y);
    const isDoc = selectedNode.type === 'document';
    const name = isDoc ? (selectedNode.data as DocumentNodeData).title : (selectedNode.data as MemoryNodeData).memory;
    const r = (selectedNode.size * z) / 2;
    if (name) {
      const font = `700 12px ${SANS}`;
      const text = ellipsize(name, 40);
      const tw = width(text, font);
      const spot = { x: sp.x - tw / 2 - 2, y: sp.y + r + 4, w: tw + 4, h: 15 };
      items.push({ id: 'picked', tier: 0, priority: 0, spots: [spot], payload: (p) => paint(text, p.x + 2, p.y + 1, font, '#ffffff', 1) });
    }
  }

  // 2. the whole picture: one caption per island, largest first. A caption that does not fit over its island
  //    tries just below it, then just above, before it is dropped. (tier 1)
  const ca = clusterLabelAlpha(z);
  if (ca > 0) {
    for (const c of s.clusters) {
      const sx = c.x * z + vp.panX;
      const sy = c.y * z + vp.panY;
      const rad = c.r * z;
      if (sx + rad < 0 || sx - rad > w || sy + rad < 0 || sy - rad > h) continue;
      const big = Math.min(17, Math.max(11, rad / 5));
      const bigFont = `700 ${big}px ${SANS}`;
      const subFont = `500 11px ${SANS}`;
      const title = ellipsize(projectTitle(c.key), 22);
      const sub = `${c.docs} ${plural(c.docs, 'заметка', 'заметки', 'заметок')} · ${c.facts} ${plural(c.facts, 'факт', 'факта', 'фактов')}`;
      const w1 = width(title, bigFont);
      const w2 = width(sub, subFont);
      const bw = Math.max(w1, w2) + 6;
      const bh = big + 15;
      // An island bigger than the screen keeps its caption in view instead of at its (off-screen) centre.
      const ax = Math.min(Math.max(sx, bw / 2 + 4), w - bw / 2 - 4);
      const ay = Math.min(Math.max(sy, bh / 2 + 4), h - bh / 2 - 4);
      const spots: CaptionBox[] = [];
      if (Math.hypot(ax - sx, ay - sy) <= rad) spots.push({ x: ax - bw / 2, y: ay - bh / 2, w: bw, h: bh });
      spots.push({ x: sx - bw / 2, y: sy + rad + 3, w: bw, h: bh }, { x: sx - bw / 2, y: sy - rad - bh - 3, w: bw, h: bh });
      items.push({
        id: `island:${c.key}`,
        tier: 1,
        priority: c.docs,
        spots: spots.filter((b) => b.y >= 2 && b.y + b.h <= h - 2 && b.x >= 2 && b.x + b.w <= w - 2),
        payload: (p) => {
          const cx = p.x + bw / 2;
          paint(title, cx - w1 / 2, p.y, bigFont, '#f1f5f9', ca);
          paint(sub, cx - w2 / 2, p.y + big + 3, subFont, '#94a3b8', ca);
        },
      });
    }
  }

  // 3. «N общих» on the strongest bridges, and on the open one whatever its strength (tier 2, 0 for the open one)
  const arcA = bridgeArcAlpha(z);
  if (arcA > 0.3) {
    const font = `600 11px ${SANS}`;
    s.arcs.forEach((arc, i) => {
      const picked = arc.key === s.bridgeSel;
      if (i >= 14 && !picked) return;
      const mid = curvePoint(arc.curve, 0.5);
      const sp = vp.worldToScreen(mid.x, mid.y);
      const text = `${arc.shared} общих`;
      const tw = width(text, font);
      const spot = { x: sp.x - tw / 2 - 2, y: sp.y - 6, w: tw + 4, h: 14 };
      if (!onScreen(spot)) return;
      items.push({
        id: `bridge:${arc.key}`,
        tier: picked ? 0 : 2,
        priority: arc.links,
        spots: [spot],
        payload: (p) => paint(text, p.x + 2, p.y + 1, font, picked ? '#ffffff' : '#cbd5e1', arcA),
      });
    });
  }

  // 4. note titles once cards are big enough to read (just under the card); the fuller notes win a contested spot
  const da = docLabelAlpha(z);
  if (da > 0) {
    const font = `600 11px ${SANS}`;
    for (const n of s.docNodes) {
      const p = vp.worldToScreen(n.x, n.y);
      if (p.x < -80 || p.x > w + 80 || p.y < -40 || p.y > h + 40) continue;
      const title = (n.data as DocumentNodeData).title;
      if (!title || n.id === s.selected) continue;
      const text = ellipsize(title, 26);
      const tw = width(text, font);
      const spot = { x: p.x - tw / 2 - 2, y: p.y + 25 * z + 3 - 1, w: tw + 4, h: 14 };
      if (!onScreen(spot)) continue;
      items.push({
        id: `note:${n.id}`,
        tier: 3,
        priority: (n.data as DocumentNodeData).memories.length,
        spots: [spot],
        payload: (q) => paint(text, q.x + 2, q.y + 1, font, '#e2e8f0', da * back),
      });
    }
  }

  // 5. fact names once hexagons are big enough: pushed OUT of the ring (away from their note), so neighbours on
  //    a ring do not fight for the same spot; the picked note's own facts first, then those nearest the middle
  const fa = factLabelAlpha(z);
  if (fa > 0) {
    const font = `500 10px ${SANS}`;
    const ownerId = selectedNode
      ? selectedNode.type === 'document'
        ? selectedNode.id
        : (selectedNode.data as MemoryNodeData).documentId
      : null;
    for (const n of s.memNodes) {
      const p = vp.worldToScreen(n.x, n.y);
      if (p.x < -60 || p.x > w + 60 || p.y < -30 || p.y > h + 30) continue;
      const data = n.data as MemoryNodeData;
      if (!data.memory || n.id === s.selected) continue;
      const owner = s.docById.get(data.documentId);
      let ux = 0;
      let uy = 1;
      if (owner) {
        const dx = n.x - owner.x;
        const dy = n.y - owner.y;
        const len = Math.hypot(dx, dy) || 1;
        ux = dx / len;
        uy = dy / len;
      }
      const text = ellipsize(data.memory, 20);
      const tw = width(text, font);
      const reach = 18 * z + 3;
      const ex = p.x + ux * reach;
      const ey = p.y + uy * reach;
      let x: number;
      let y: number;
      if (Math.abs(ux) > 0.4) {
        x = ux > 0 ? ex : ex - tw;
        y = ey - 6;
      } else {
        x = ex - tw / 2;
        y = uy > 0 ? ey : ey - 11;
      }
      const spot = { x: x - 2, y: y - 1, w: tw + 4, h: 13 };
      if (!onScreen(spot)) continue;
      items.push({
        id: `fact:${n.id}`,
        tier: 4,
        priority: (data.documentId === ownerId ? 1e6 : 0) - Math.hypot(p.x - w / 2, p.y - h / 2),
        spots: [spot],
        payload: (q) => paint(text, q.x + 2, q.y + 1, font, '#b7cde6', fa * back),
      });
    }
  }

  for (const { item, spot } of planCaptions(items, s.reserved)) item.payload(spot);
  ctx.globalAlpha = 1;
}
