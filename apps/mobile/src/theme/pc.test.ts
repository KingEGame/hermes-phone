/**
 * PC theme sync: the PC id → local palette mapping, and the two frames that carry it
 * (`status.snapshot` on connect, `theme.changed` live) landing in the mirror.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyEvent, emptyMirror } from '../bridge/mirror';
import { THEMES } from './registry';
import { PC_THEME_MAP, isKnownPcTheme, pcThemeForPhoneTheme, phoneThemeForPcTheme } from './pc';

const PALETTES = new Set(THEMES.map((t) => t.id));

describe('phoneThemeForPcTheme', () => {
  it('maps every PC dashboard theme onto a palette this build ships', () => {
    for (const pcId of Object.keys(PC_THEME_MAP)) {
      const id = phoneThemeForPcTheme(pcId);
      assert.ok(id && PALETTES.has(id), `${pcId} -> ${String(id)}`);
    }
  });

  it('covers the dashboard catalog as of this build', () => {
    // hermes_cli/web_server_dashboard._BUILTIN_DASHBOARD_THEMES — a new one on the PC must be added
    // here (an unmapped id is ignored, i.e. the phone keeps its look) and the test should say so.
    const builtins = ['default', 'default-large', 'nous-blue', 'midnight', 'ember', 'mono', 'cyberpunk', 'rose'];
    assert.deepEqual(builtins.filter((id) => !isKnownPcTheme(id)), []);
  });

  it('keeps light themes light and dark themes dark', () => {
    const isDark = (id: string) => THEMES.find((t) => t.id === id)!.isDark;
    for (const [pc, phone] of Object.entries(PC_THEME_MAP)) {
      const pcIsDark = !['nous-blue', 'rose'].includes(pc);
      assert.equal(isDark(phone), pcIsDark, `${pc} -> ${phone}`);
    }
  });

  it('passes a local palette id straight through', () => {
    for (const t of THEMES) assert.equal(phoneThemeForPcTheme(t.id), t.id);
  });

  it('returns null for a theme it has never seen, so the caller keeps the current palette', () => {
    for (const unknown of ['solar-flare', 'nope', 'default-xxl', '']) {
      assert.equal(phoneThemeForPcTheme(unknown), null, unknown);
    }
    assert.equal(phoneThemeForPcTheme(null), null);
    assert.equal(phoneThemeForPcTheme(undefined), null);
  });

  it('trims the id (YAML/JSON round-trips can leave spaces)', () => {
    assert.equal(phoneThemeForPcTheme('  ember  '), 'dracula');
    assert.equal(phoneThemeForPcTheme(' nord '), 'nord');
  });
});

describe('pcThemeForPhoneTheme', () => {
  it('round-trips: the PC id it stores maps back to the palette that was picked', () => {
    for (const t of THEMES) {
      const pcId = pcThemeForPhoneTheme(t.id);
      if (!pcId) continue;
      assert.equal(phoneThemeForPcTheme(pcId), t.id, `${t.id} -> ${pcId} -> ${String(phoneThemeForPcTheme(pcId))}`);
    }
  });

  it('never stores the id `default`, which this build maps to its own light palette', () => {
    for (const t of THEMES) assert.notEqual(pcThemeForPhoneTheme(t.id), 'default');
  });

  it('says nothing for a palette with no PC counterpart, and never guesses', () => {
    assert.equal(pcThemeForPhoneTheme('default'), null); // light Hermes has no PC twin
    assert.equal(pcThemeForPhoneTheme('ghost'), null);
    assert.equal(pcThemeForPhoneTheme(''), null);
    assert.equal(pcThemeForPhoneTheme(null), null);
  });

  it('trims the id', () => {
    assert.equal(pcThemeForPhoneTheme(' nord '), 'mono');
  });
});

describe('theme frames in the mirror', () => {
  it('status.snapshot carries the PC theme on connect', () => {
    const st = applyEvent(emptyMirror, { type: 'status.snapshot', working: [], theme: 'midnight' });
    assert.equal(st.theme, 'midnight');
  });

  it('an old bridge without the field leaves the theme untouched', () => {
    const seen = applyEvent(emptyMirror, { type: 'status.snapshot', working: [], theme: 'ember' });
    const older = applyEvent(seen, { type: 'status.snapshot', working: [] });
    assert.equal(older.theme, 'ember');
  });

  it('theme.changed updates the id and re-sends nothing when it is unchanged', () => {
    const first = applyEvent(emptyMirror, { type: 'theme.changed', theme: 'rose', at: '2026-11-19T22:00:00Z' });
    assert.equal(first.theme, 'rose');
    assert.equal(applyEvent(first, { type: 'theme.changed', theme: 'rose', at: '2026-11-19T22:00:01Z' }), first);
    assert.equal(applyEvent(first, { type: 'theme.changed', theme: 'cyberpunk', at: '2026-11-19T22:00:02Z' }).theme,
      'cyberpunk');
  });

  it('an empty id never wipes the remembered theme', () => {
    const st = applyEvent(emptyMirror, { type: 'theme.changed', theme: 'mono', at: '2026-11-19T22:00:00Z' });
    assert.equal(applyEvent(st, { type: 'theme.changed', theme: '', at: '2026-11-19T22:00:01Z' }).theme, 'mono');
  });
});
