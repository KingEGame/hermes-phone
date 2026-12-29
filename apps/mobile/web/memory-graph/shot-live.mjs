// Headless-Chrome check of assets/memory-graph.html against a REAL graph dump (dev tool, not part of `npm test`).
//
//   python web/memory-graph/dump-live-graph.py /tmp/graph.json              # gateway venv python; reads the vault only
//   node web/memory-graph/shot-live.mjs /tmp/graph.json /tmp/shots          # needs puppeteer-core + google-chrome
//
// Writes overview.png, overview-bridge-card.png, z10.png, z30.png, z100.png and prints what the page reports about
// itself: counts, the audit of the node positions that are really on the canvas (cells >= 24 units apart, no two
// nodes overlapping), whether bridges are painted, and that a tap on the strongest bridge opens its card.
// The dump is real data - keep it out of the repo.
import puppeteer from 'puppeteer-core';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const [dataFile, outDir = '.'] = process.argv.slice(2);
if (!dataFile) {
  console.error('usage: node shot-live.mjs <graph.json> [out-dir]');
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });
const html = resolve(here, '..', '..', 'assets', 'memory-graph.html');
const data = JSON.parse(readFileSync(dataFile, 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME ?? '/usr/bin/google-chrome',
  headless: true,
  args: ['--no-sandbox', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage();
await page.setViewport({ width: 412, height: 860, deviceScaleFactor: 2.6, isMobile: true, hasTouch: true });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});
await page.goto(`file://${html}`);
await page.waitForFunction(() => !!window.__memgraph, { timeout: 15000 });
await page.evaluate((d) => window.__memgraph.receive({ type: 'graph.data', data: d }), data);
await sleep(7000);

/** Call a method of the page's debug API (window.__memgraph.view). */
const view = (method, ...args) => page.evaluate((m, a) => window.__memgraph.view[m](...a), method, args);
const bridgePixels = () =>
  page.evaluate(() => {
    const cv = document.querySelector('[data-testid="bridges"]');
    const px = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let i = 3; i < px.length; i += 4) if (px[i] > 20) n++;
    return n;
  });

console.log('counts', JSON.stringify(await view('counts')), 'zoom', (await view('zoom')).toFixed(4), 'facts drawn', await view('factsShown'));
console.log('perf', JSON.stringify(await page.evaluate(() => window.__memgraph.perf)));
console.log('audit', JSON.stringify(await view('audit')));
await page.screenshot({ path: join(outDir, 'overview.png') });

const bridges = (await view('screenBridges')).sort((a, b) => b.links - a.links);
console.log('bridges', bridges.length, 'strongest', JSON.stringify(bridges.slice(0, 3)), 'painted px', await bridgePixels());
const top = bridges.find((b) => b.x > 30 && b.x < 380 && b.y > 120 && b.y < 700) ?? bridges[0];
if (top) {
  await page.mouse.click(top.x, top.y);
  await sleep(600);
  console.log('tap on', top.key, '-> open', await view('openBridge'));
  console.log('card', JSON.stringify(await page.evaluate(() => document.querySelector('[data-testid="bridge-card"]')?.innerText?.slice(0, 160) ?? null)));
  await page.screenshot({ path: join(outDir, 'overview-bridge-card.png') });
  await page.mouse.click(5, 850);
  await sleep(300);
  console.log('tap on nothing -> open', await view('openBridge'));
}

const biggest = (await view('screenClusters')).sort((a, b) => b.docs - a.docs)[0];
console.log('biggest island', biggest?.key, biggest?.docs, 'notes');
for (const [target, name] of [[0.1, 'z10'], [0.3, 'z30'], [1.0, 'z100']]) {
  await view('zoomAt', target / (await view('zoom')), 206, 430);
  await sleep(1600);
  const z = await view('zoom');
  console.log(name, 'zoom', z.toFixed(3), 'facts drawn', await view('factsShown'), 'bridge px', await bridgePixels());
  await page.screenshot({ path: join(outDir, `${name}.png`) });
}

// Close in on the END of one fact-to-fact bridge line (the zoom is anchored on it, so it stays on the screen):
// the dashed lines must be painted there, and a tap on one opens the card of its bridge.
await view('fit', false);
await sleep(800);
const line = (await view('screenLines', 1))[0];
if (line) {
  await view('zoomAt', 0.6 / (await view('zoom')), line.x1, line.y1);
  await sleep(1800);
  const [cur] = await view('screenLines', 1);
  const len = Math.hypot(cur.x2 - cur.x1, cur.y2 - cur.y1) || 1;
  const px = cur.x1 + ((cur.x2 - cur.x1) / len) * 45;
  const py = cur.y1 + ((cur.y2 - cur.y1) / len) * 45;
  console.log('lines: zoom', (await view('zoom')).toFixed(3), 'bridge px', await bridgePixels(), 'end of line at', Math.round(cur.x1), Math.round(cur.y1));
  await page.screenshot({ path: join(outDir, 'lines.png') });
  if (px > 5 && px < 405 && py > 5 && py < 855) {
    await page.mouse.click(px, py);
    await sleep(500);
    console.log('tap on the line ->', await view('openBridge'), '(expected', line.key + ')');
  }
}
console.log('errors', errors.slice(0, 5));
await browser.close();
