/**
 * assets/memory-graph.html is the Supermemory graph page the WebView loads from the APK. It has to be:
 *   - present and ONE self-contained file (inline JS/CSS, nothing fetched when the page opens),
 *   - fenced by a CSP that forbids network access,
 *   - attributed (MIT: @supermemory/memory-graph),
 *   - bridged (the postMessage protocol the RN screen speaks),
 *   - painted with the package's own DEFAULT_COLORS,
 *   - fresh: byte-identical to what `npm run build:graph` produces from the sources in this directory.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const HERE = dirname(fileURLToPath(import.meta.url));
const ASSET = join(HERE, '..', '..', 'assets', 'memory-graph.html');

/** Strings that merely NAME an XML namespace / error page — bundled React/SVG constants, never loaded. */
const INERT_URL = [
  /^http:\/\/www\.w3\.org\/(1999\/xlink|2000\/svg|XML\/1998\/namespace|1998\/Math\/MathML|1999\/xhtml)$/,
  /^https:\/\/react\.dev\/errors\/?$/,
];

describe('memory-graph.html bundle', () => {
  it('exists and is a real bundle, not a stub', () => {
    assert.ok(existsSync(ASSET), 'run `npm run build:graph` and commit apps/mobile/assets/memory-graph.html');
    assert.ok(statSync(ASSET).size > 150_000, 'bundle suspiciously small');
  });

  const html = existsSync(ASSET) ? readFileSync(ASSET, 'utf8') : '';

  it('loads nothing from the network: no external script/link/img/iframe/@import/url()', () => {
    assert.doesNotMatch(html, /<script[^>]*\bsrc\s*=/i, 'external <script src>');
    assert.doesNotMatch(html, /<link\b/i, '<link> (stylesheets, preloads)');
    assert.doesNotMatch(html, /<(?:img|iframe|frame|embed|object|audio|video|source)\b[^>]*\b(?:src|data)\s*=\s*["']?(?:https?:)?\/\//i);
    assert.doesNotMatch(html, /@import/i);
    assert.doesNotMatch(html, /url\(\s*["']?(?:https?:)?\/\//i);
    assert.doesNotMatch(html, /\bsrc\s*=\s*["']\s*(?:https?:)?\/\//i);
    assert.doesNotMatch(html, /\bhref\s*=\s*["']\s*(?:https?:)?\/\//i);
  });

  it('every http(s):// string in it is an inert namespace/error-page constant', () => {
    const urls = html.match(/https?:\/\/[^\s"'`<>)\\,;]+/g) ?? [];
    const offenders = urls.filter((u) => !INERT_URL.some((re) => re.test(u)));
    assert.deepEqual(offenders, [], `unexpected URLs in the bundle: ${offenders.join(', ')}`);
  });

  it('declares a CSP that blocks network access (no connect-src, default-src none)', () => {
    const m = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/);
    assert.ok(m, 'CSP meta missing');
    const csp = m![1]!;
    assert.match(csp, /default-src 'none'/);
    assert.doesNotMatch(csp, /connect-src/);
    assert.doesNotMatch(csp, /https?:|\*/, 'CSP must not whitelist remote origins');
    assert.doesNotMatch(csp, /unsafe-eval/);
  });

  it('keeps the MIT attribution of @supermemory/memory-graph', () => {
    assert.match(html, /@supermemory\/memory-graph \d+\.\d+\.\d+ \(MIT\)/);
    assert.match(html, /MIT License/);
    assert.match(html, /Copyright \(c\) 2025 supermemory/);
    assert.match(html, /Permission is hereby granted, free of charge/);
    const lic = readFileSync(join(HERE, 'LICENSE.supermemory-memory-graph'), 'utf8');
    assert.match(lic, /Copyright \(c\) 2025 supermemory/);
  });

  it('speaks the postMessage bridge protocol', () => {
    for (const marker of ['ReactNativeWebView', 'graph.data', 'graph.filter', 'graph.highlight', 'node.tap', '"ready"', '"error"']) {
      assert.ok(html.includes(marker), `bridge marker missing: ${marker}`);
    }
    assert.ok(html.includes('addEventListener("message"') || html.includes("addEventListener('message'"), 'no message listener');
  });

  it('is painted with the package DEFAULT_COLORS (dark #0f1419 page, same palette)', async () => {
    const { DEFAULT_COLORS } = await import('@supermemory/memory-graph');
    const lower = html.toLowerCase();
    assert.equal(DEFAULT_COLORS.bg, '#0f1419');
    for (const [key, value] of Object.entries(DEFAULT_COLORS)) {
      if (typeof value !== 'string' || !value.startsWith('#')) continue;
      assert.ok(lower.includes(value.toLowerCase()), `DEFAULT_COLORS.${key} (${value}) not in the bundle`);
    }
    assert.match(html, /background:#0f1419/);
  });

  it('is the console look with the page\'s own gestures: console variant, zoom buttons, double tap, no page zoom', () => {
    assert.ok(html.includes('variant:"console"'), 'GraphCanvas is not painted as the console variant');
    assert.doesNotMatch(html, /variant:"consumer"/, 'consumer variant colours by connected component: hubs glue everything into one colour');
    for (const id of ['zoom-in', 'zoom-out', 'zoom-fit']) {
      assert.ok(html.includes(`data-testid":"${id}"`), `button missing: ${id}`);
    }
    assert.match(html, /<meta name="viewport"[^>]*maximum-scale=1[^>]*user-scalable=no/);
    assert.match(html, /touch-action:none/);
    assert.ok(html.includes('"touchend"') && html.includes('"touchstart"'), 'double-tap listeners missing');
  });

  it('is fresh: rebuilding from web/memory-graph reproduces the committed file byte for byte', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memgraph-build-'));
    try {
      const out = join(dir, 'memory-graph.html');
      execFileSync(process.execPath, [join(HERE, 'build.mjs')], { env: { ...process.env, GRAPH_OUT: out }, stdio: 'pipe' });
      assert.ok(readFileSync(out, 'utf8') === html, 'assets/memory-graph.html is stale — run `npm run build:graph`');
      // The app loads the page from a generated string module (see build.mjs) — it must be the same bytes.
      const ts = readFileSync(join(HERE, '..', '..', 'src', 'memory', 'graphHtml.ts'), 'utf8');
      assert.ok(ts === readFileSync(`${out}.ts`, 'utf8'), 'src/memory/graphHtml.ts is stale — run `npm run build:graph`');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
