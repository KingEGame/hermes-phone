/**
 * The theme is only as real as its migration.
 *
 * A screen that imports the old static palette, or builds its `StyleSheet` once at module load,
 * freezes the default colours into the bundle: a theme switch then silently skips it. These checks
 * read the app surface itself (screens + components) and fail on both patterns, so a new screen
 * cannot quietly re-introduce the bug.
 *
 * The one deliberate exception is not an import of the theme at all: `MateScreen` keeps its own
 * hard-coded dark palette for the always-on presence display, so it never mentions `colors.` and
 * these rules do not apply to it.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..');

/** Every screen/component source, nested components included. */
function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) sources(p, out);
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(p);
  }
  return out;
}

const FILES = [...sources(join(SRC, 'screens')), ...sources(join(SRC, 'components'))].map((p) => ({
  name: relative(SRC, p),
  text: readFileSync(p, 'utf8'),
}));

describe('screen migration to usePalette/useThemedStyles', () => {
  it('finds the app surface it is supposed to guard', () => {
    // A silent glob failure would turn every other check into a no-op.
    assert.ok(FILES.length > 25, `only ${FILES.length} files scanned`);
    assert.ok(FILES.some((f) => f.name === 'screens/SettingsScreen.tsx'), 'Settings came first');
    assert.ok(FILES.some((f) => f.name === 'components/kanban/TaskCard.tsx'), 'nested components too');
  });

  it('never imports the old static palette', () => {
    const offenders = FILES.filter((f) => /\bimport\s*\{[^}]*\b(colors|defaultPalette)\b[^}]*\}\s*from\s*'[^']*theme'/.test(f.text));
    assert.deepEqual(offenders.map((f) => f.name), [], 'these still freeze the default palette');
  });

  it('builds every palette-driven StyleSheet from the current palette', () => {
    const offenders = FILES.filter((f) => /\bcolors\./.test(f.text) && /^const \w+ = StyleSheet\.create\(/m.test(f.text));
    assert.deepEqual(offenders.map((f) => f.name), [], 'module-level sheets ignore a theme switch');
  });

  it('wires every style factory through useThemedStyles', () => {
    const offenders = FILES.filter((f) => f.text.includes('=> StyleSheet.create(') && !f.text.includes('useThemedStyles('));
    assert.deepEqual(offenders.map((f) => f.name), [], 'a factory nobody calls stays on the default palette');
  });

  it('keeps the palette hook the way in for values outside a sheet', () => {
    // Inside a `makeStyles(colors)` factory the palette is right there as the parameter; anywhere
    // else it has to come from the hook — otherwise there is no `colors` in scope at all (tsc's job)
    // or, worse, a stale module-level copy (ours).
    const offenders = FILES.filter(
      (f) => /\bcolors\./.test(f.text) && !f.text.includes('usePalette(') && !f.text.includes('=> StyleSheet.create('),
    );
    assert.deepEqual(offenders.map((f) => f.name), [], 'palette values must come from the hook');
  });
});

describe('theme entry point', () => {
  const index = readFileSync(join(HERE, 'index.ts'), 'utf8');

  it('no longer exports a static colours object', () => {
    assert.doesNotMatch(index, /export\s*\{[^}]*\bcolors\b/, 'the shim must stay deleted');
    assert.ok(!index.includes('defaultPalette as colors'), 'defaultPalette as colors');
  });

  it('still hands out the two hooks screens use', () => {
    assert.match(index, /\busePalette\b/);
    assert.match(index, /\buseThemedStyles\b/);
    assert.match(index, /\bThemeProvider\b/);
  });
});
