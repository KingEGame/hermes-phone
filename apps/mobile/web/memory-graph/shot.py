#!/usr/bin/env python3
"""Headless-Chromium check of assets/memory-graph.html with HERMETIC fixture data (no vault, no network).

  python3 web/memory-graph/shot.py small  OUT.png     # 12 notes, 3 projects (overview zoom: nodes are dots)
  python3 web/memory-graph/shot.py showcase OUT.png   # 4 notes: doc->memory, updates, extends, struck-out, X, new
  python3 web/memory-graph/shot.py perf   [CPU_RATE]  # live-vault-sized graph (2070 docs / 11900 memories / ~28k edges)
  python3 web/memory-graph/shot.py touch  OUT.png     # pinch + pan through real touch events (CDP)
  python3 web/memory-graph/shot.py detail OUT.png     # pinch-zoom onto the forgotten (X) node and the update pair
  python3 web/memory-graph/shot.py tap    OUT.png     # tap a node, open it through the note card -> node.tap

Needs `pip install playwright` + a Chromium (`playwright install chromium`). Dev tool, not part of `npm test`.
"""
import json
import random
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

HTML = Path(__file__).resolve().parents[2] / "assets" / "memory-graph.html"
NOW = datetime.now(timezone.utc)


def iso(days_ago: float) -> str:
    return (NOW - timedelta(days=days_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")


def memory(mid, name, doc_created, project, **extra):
    # Optional fields are omitted at package defaults, like the bridge does (memgraph.py).
    m = {"id": mid, "memory": name, "spaceId": project, "isLatest": True, "isForgotten": False, "createdAt": doc_created}
    m.update(extra)
    return m


def document(did, title, project, days_ago, memories, agent="hermes"):
    return {
        "id": did, "title": title, "summary": f"{title}: essence", "url": None, "documentType": agent,
        "createdAt": iso(days_ago), "updatedAt": iso(days_ago), "spaceContainerTag": project,
        "metadata": {"project": project, "scope": "project", "pinned": False, "archived": False, "agent": agent},
        "memories": memories,
    }


def showcase_fixture():
    """Four notes, two projects: every visual the package has for the bridge's data, in one screen."""
    a, b = "alpha", "beta"
    d1 = document("note:a1", "Phone bridge TLS", a, 20, [
        memory("ent:tls@note:a1", "TLS cert", iso(20), a),
        memory("ent:expo@note:a1", "Expo 56", iso(20), a),  # superseded below -> struck out
        memory("ent:tailscale@note:a1", "Tailscale", iso(20), a),
    ], "claude")
    d2 = document("note:a2", "Expo upgrade", a, 6, [
        memory("ent:expo@note:a2", "Expo 57", iso(6), a, version=2, parentMemoryId="ent:expo@note:a1",
               rootMemoryId="ent:expo@note:a1", memoryRelations={"ent:expo@note:a1": "updates"}),
        memory("ent:tls@note:a2", "TLS cert", iso(6), a, memoryRelations={"ent:tls@note:a1": "extends"}),
    ], "hermes")
    d3 = document("note:b1", "Kanban board", b, 40, [
        memory("ent:kanban@note:b1", "Kanban", iso(40), b),
        memory("ent:tailscale@note:b1", "Tailscale", iso(40), b, memoryRelations={"ent:tailscale@note:a1": "extends"}),
        memory("ent:oldboard@note:b1", "Cursor Hub", iso(40), b, isForgotten=True, forgetReason="archived"),  # X
    ], "cursor")
    d4 = document("note:b2", "Fresh note", b, 0.05, [
        memory("ent:kanban@note:b2", "Kanban", iso(0.05), b, memoryRelations={"ent:kanban@note:b1": "extends"}),  # new -> green
    ], "codex")
    d1["memories"][1]["isLatest"] = False
    d3["metadata"]["archived"] = True
    return [d1, d2, d3, d4]


def small_fixture():
    docs = []
    projects = {"alpha": "claude", "beta": "hermes", "gamma": "cursor"}
    ents = ["Tailscale", "Expo", "state.db", "WebView", "Kanban", "TLS cert"]
    for pi, (project, agent) in enumerate(projects.items()):
        for di in range(4):
            did = f"note:{project}-{di}"
            created = iso(30 - pi * 5 - di * 3)
            mems = []
            for ei, ent in enumerate(ents[(di + pi) % 3:(di + pi) % 3 + 3]):
                mems.append(memory(f"ent:{ent.lower()}@{did}", ent, created, project, content=f"tool · {ent}"))
            docs.append(document(did, f"{project} session {di}", project, 30 - pi * 5 - di * 3, mems, agent))
    by_id = {m["id"]: m for d in docs for m in d["memories"]}
    # extends: the same entity in several notes (this is what joins the projects into one graph)
    seen = {}
    for d in docs:
        for m in d["memories"]:
            prev = seen.get(m["memory"])
            if prev:
                m.setdefault("memoryRelations", {})[prev] = "extends"
            seen[m["memory"]] = m["id"]
    # updates: newer replaces older (older is struck out)
    old = by_id["ent:expo@note:alpha-0"]
    old["isLatest"] = False
    new = by_id["ent:expo@note:alpha-1"] if "ent:expo@note:alpha-1" in by_id else docs[1]["memories"][0]
    new.setdefault("memoryRelations", {})[old["id"]] = "updates"
    new.update({"version": 2, "parentMemoryId": old["id"], "rootMemoryId": old["id"]})
    # forgotten (archived note) -> red border + X
    docs[10]["memories"][0].update({"isForgotten": True, "forgetReason": "archived"})
    docs[10]["metadata"]["archived"] = True
    # a fresh note -> green border (createdAt within 24 h)
    docs[3]["createdAt"] = docs[3]["updatedAt"] = iso(0.1)
    for m in docs[3]["memories"]:
        m["createdAt"] = iso(0.1)
    return docs


def large_fixture(n_docs=2070, n_mems=11900, n_shared=2200, seed=7):
    rnd = random.Random(seed)
    projects = [f"proj{i}" for i in range(12)]
    shared = [f"entity-{i}" for i in range(n_shared)]
    docs = []
    per = n_mems / n_docs
    last = {}
    left = n_mems
    for i in range(n_docs):
        project = projects[i % len(projects)]
        did = f"note:{i:05d}"
        k = max(1, min(left, int(rnd.gauss(per, 2)))) if i < n_docs - 1 else left
        left -= k
        days = rnd.uniform(0, 400)
        mems = []
        for j in range(k):
            name = rnd.choice(shared) if rnd.random() < 0.55 else f"local-{i}-{j}"
            mid = f"ent:{name}@{did}"
            m = memory(mid, name, iso(days), project)
            prev = last.get(name)
            if prev:
                m["memoryRelations"] = {prev: "extends"}
            # a second extends inside the note (part_of/uses between its own memories)
            if j and rnd.random() < 0.9:
                m.setdefault("memoryRelations", {})[mems[rnd.randrange(j)]["id"]] = "extends"
            last[name] = mid
            mems.append(m)
        if i % 33 == 0 and mems:
            mems[0]["isForgotten"] = True
        docs.append(document(did, f"Note {i}", project, days, mems, rnd.choice(["hermes", "claude", "cursor", "codex", "user"])))
    return docs


def edge_count(docs):
    c = {"derives": 0, "updates": 0, "extends": 0}
    for d in docs:
        for m in d["memories"]:
            c["derives"] += 1
            for r in (m.get("memoryRelations") or {}).values():
                c[r] += 1
    return c


MOBILE = dict(viewport={"width": 412, "height": 915}, device_scale_factor=2, has_touch=True, is_mobile=True)

# Records long tasks and the first time the canvas has been painted with content.
INIT = """
window.__longTasks = [];
// What the canvas actually drew: distinct stroke / fill colours (+ dashed?), counted per stroke() / fill().
window.__draw = {stroke: {}, fill: {}};
(() => {
  const P = CanvasRenderingContext2D.prototype, st = P.stroke, fi = P.fill;
  const key = (c, dash, ctx) => String(c).toLowerCase() + (dash ? ' dashed' : '') + (ctx && ctx.lineCap === 'round' ? ' round-cap' : '') + (ctx ? ' w' + ctx.lineWidth.toFixed(1) : '');
  P.stroke = function (...a) { const k = key(this.strokeStyle, this.getLineDash().length, this); window.__draw.stroke[k] = (window.__draw.stroke[k] || 0) + 1; return st.apply(this, a); };
  P.fill = function (...a) { const k = key(this.fillStyle, 0); window.__draw.fill[k] = (window.__draw.fill[k] || 0) + 1; return fi.apply(this, a); };
})();
try { new PerformanceObserver(l => { for (const e of l.getEntries()) window.__longTasks.push([e.startTime, e.duration]); })
        .observe({entryTypes: ['longtask']}); } catch (e) {}
"""


def open_page(p, cpu=1, **ctx):
    browser = p.chromium.launch(args=["--disable-gpu"])
    context = browser.new_context(**{**MOBILE, **ctx})
    page = context.new_page()
    page.add_init_script(INIT)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    requests = []
    page.on("request", lambda r: requests.append(r.url))
    if cpu != 1:
        cdp = context.new_cdp_session(page)
        cdp.send("Emulation.setCPUThrottlingRate", {"rate": cpu})
    page.goto(HTML.as_uri())
    page.wait_for_function("window.__memgraph && window.__memgraph.out.some(m => m.type === 'ready')")
    return browser, page, errors, requests


def send(page, msg):
    page.evaluate("m => window.__memgraph.receive(m)", msg)


def cmd_small(out, fixture=None):
    from playwright.sync_api import sync_playwright
    docs = (fixture or small_fixture)()
    with sync_playwright() as p:
        browser, page, errors, requests = open_page(p)
        send(page, {"type": "graph.data", "data": {"documents": docs}})
        page.wait_for_timeout(4000)
        page.screenshot(path=out)
        print("edges", edge_count(docs), "errors", errors, "requests", [r for r in requests if not r.startswith("file:")])
        draw = page.evaluate("window.__draw")
        print("strokes drawn:", json.dumps(draw["stroke"], sort_keys=True))
        print("fills drawn:", json.dumps(draw["fill"], sort_keys=True))
        legend = page.get_by_text("Легенда")
        if legend.count():
            legend.first.click()
            page.wait_for_timeout(500)
            page.screenshot(path=out.replace(".png", "-legend.png"))
            print("legend text:", " | ".join(t.strip() for t in page.locator("body").inner_text().splitlines() if t.strip())[:700])
        browser.close()


def settle_ms(page, timeout_s=60):
    """Wall-clock until the main thread has been idle for 500 ms after the data message."""
    t0 = time.time()
    page.wait_for_timeout(300)
    while time.time() - t0 < timeout_s:
        busy = page.evaluate("""() => new Promise(r => { const s = performance.now(); setTimeout(() => r(performance.now() - s), 100); })""")
        if busy < 160:
            return (time.time() - t0) * 1000
    return float("inf")


def cmd_perf(cpu):
    from playwright.sync_api import sync_playwright
    docs = large_fixture()
    nm = sum(len(d["memories"]) for d in docs)
    payload = json.dumps({"type": "graph.data", "data": {"documents": docs}})
    print(f"fixture: {len(docs)} docs, {nm} memories, edges {edge_count(docs)}, json {len(payload) / 1e6:.1f} MB, cpu x{cpu}")
    with sync_playwright() as p:
        browser, page, errors, requests = open_page(p, cpu)
        page.evaluate("() => { window.__longTasks.length = 0; }")
        parse_ms = page.evaluate("s => { const t = performance.now(); JSON.parse(s); return performance.now() - t; }", payload)
        print(f"JSON.parse of the {len(payload) / 1e6:.1f} MB message in the page: {parse_ms:.0f} ms")
        page.evaluate("() => { window.__longTasks.length = 0; }")
        page.evaluate("m => { window.__tmsg = performance.now(); window.__memgraph.receive(m); }", {"type": "graph.data", "data": {"documents": docs}})
        busy = settle_ms(page)
        lt = [(s - page.evaluate("window.__tmsg"), d) for s, d in page.evaluate("window.__longTasks") if s >= page.evaluate("window.__tmsg") - 5]
        print(f"main thread idle again {busy:.0f} ms after the data message; blocking tasks since the message: {len(lt)}, "
              f"longest {max((d for _, d in lt), default=0):.0f} ms, total {sum(d for _, d in lt):.0f} ms")
        for s, d in lt:
            print(f"  +{s:.0f} ms: {d:.0f} ms")
        page.screenshot(path=str(Path(sys.argv[3]) if len(sys.argv) > 3 else "/dev/null"))
        # frame cost while panning at the overview zoom
        fps = page.evaluate("""() => new Promise(r => { let n = 0, t = performance.now(); const f = () => { n++; if (performance.now() - t > 2000) r(n / 2); else requestAnimationFrame(f); }; requestAnimationFrame(f); })""")
        print(f"idle rAF rate: {fps:.0f}/s; errors: {errors[:3]}; external requests: {[r for r in requests if not r.startswith('file:')]}")
        browser.close()


def cmd_touch(out):
    from playwright.sync_api import sync_playwright
    docs = small_fixture()
    with sync_playwright() as p:
        browser, page, errors, requests = open_page(p)
        send(page, {"type": "graph.data", "data": {"documents": docs}})
        page.wait_for_timeout(3000)
        cdp = page.context.new_cdp_session(page)

        def touch(kind, pts):
            cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": [{"x": x, "y": y, "id": i} for i, (x, y) in enumerate(pts)]})

        def zoom_text():
            return page.evaluate("() => [...document.querySelectorAll('button,div,span')].map(e => e.children.length === 0 ? e.textContent : '').filter(t => /^\\d+%$/.test(t.trim())).slice(0, 2)")

        before = zoom_text()
        cx, cy = 206, 400
        touch("touchStart", [(cx - 40, cy), (cx + 40, cy)])
        for step in range(1, 11):
            d = 40 + step * 12
            touch("touchMove", [(cx - d, cy), (cx + d, cy)])
            page.wait_for_timeout(16)
        touch("touchEnd", [])
        page.wait_for_timeout(500)
        after_pinch = zoom_text()
        shot_a = page.screenshot()
        touch("touchStart", [(206, 500)])
        for step in range(1, 11):
            touch("touchMove", [(206 - step * 12, 500 - step * 20)])
            page.wait_for_timeout(16)
        touch("touchEnd", [])
        page.wait_for_timeout(500)
        page.screenshot(path=out)
        shot_b = Path(out).read_bytes()
        print("zoom before/after pinch:", before, after_pinch, "| pan changed the picture:", shot_a != shot_b, "| errors", errors)
        browser.close()


def find_color(png: bytes, rgb, tol=24, scale=2):
    """Centroid (CSS px) of screenshot pixels near `rgb`, ignoring the bottom control bar."""
    import io
    from PIL import Image
    im = Image.open(io.BytesIO(png)).convert("RGB")
    w, h = im.size
    xs = ys = n = 0
    px = im.load()
    for y in range(0, int(h * 0.8), 2):
        for x in range(0, w, 2):
            p_ = px[x, y]
            if all(abs(p_[i] - rgb[i]) <= tol for i in range(3)):
                xs, ys, n = xs + x, ys + y, n + 1
    return (xs / n / scale, ys / n / scale) if n > 8 else None


def cmd_detail(out):
    """Zoom the showcase graph in with a real two-finger pinch, once on the forgotten node and once on the update pair."""
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        browser, page, errors, requests = open_page(p)
        send(page, {"type": "graph.data", "data": {"documents": showcase_fixture()}})
        page.wait_for_timeout(3000)
        cdp = page.context.new_cdp_session(page)

        def pinch(cx, cy, d0=30, d1=150, steps=14):
            def t(kind, d):
                pts = [] if kind == "touchEnd" else [{"x": cx - d, "y": cy, "id": 0}, {"x": cx + d, "y": cy, "id": 1}]
                cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": pts})
            t("touchStart", d0)
            for i in range(1, steps + 1):
                t("touchMove", d0 + (d1 - d0) * i / steps)
                page.wait_for_timeout(16)
            t("touchEnd", 0)
            page.wait_for_timeout(600)

        overview = page.screenshot()
        for name, rgb in (("forgotten", (0xEF, 0x44, 0x44)), ("updates", (0x9B, 0x8A, 0xE6))):
            pos = find_color(overview, rgb)
            print(name, "centre at", pos)
            if not pos:
                continue
            page.reload()
            page.wait_for_function("window.__memgraph && window.__memgraph.out.some(m => m.type === 'ready')")
            send(page, {"type": "graph.data", "data": {"documents": showcase_fixture()}})
            page.wait_for_timeout(3000)
            page.evaluate("window.__draw.stroke = {}")
            pinch(*pos)
            page.screenshot(path=out.replace(".png", f"-{name}.png"))
            print(name, "after pinch - strokes of the last frames:", json.dumps({k: v for k, v in page.evaluate("window.__draw.stroke").items() if "w0." not in k}, sort_keys=True))
        print("errors", errors)
        browser.close()


def cmd_tap(out):
    from playwright.sync_api import sync_playwright
    docs = small_fixture()
    with sync_playwright() as p:
        browser, page, errors, requests = open_page(p)
        send(page, {"type": "graph.data", "data": {"documents": docs}})
        page.wait_for_timeout(3000)
        cdp = page.context.new_cdp_session(page)
        # scan the canvas with taps until the note card (its "Открыть заметку" button) appears
        found = None
        for y in range(120, 800, 28):
            for x in range(40, 380, 28):
                cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]})
                cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
                page.wait_for_timeout(30)
                if page.get_by_text("Открыть заметку", exact=True).count():
                    found = (x, y)
                    break
            if found:
                break
        print("note card after tap at", found)
        page.screenshot(path=out)
        if found:
            page.get_by_text("Открыть заметку", exact=True).first.click()
            page.wait_for_timeout(200)
        print("out:", page.evaluate("window.__memgraph.out"), "errors", errors)
        browser.close()


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "small"
    if cmd == "perf":
        cmd_perf(int(sys.argv[2]) if len(sys.argv) > 2 else 4)
    else:
        {"small": cmd_small, "showcase": lambda o: cmd_small(o, showcase_fixture), "touch": cmd_touch, "detail": cmd_detail, "tap": cmd_tap}[cmd](sys.argv[2] if len(sys.argv) > 2 else f"/tmp/memgraph-{cmd}.png")
