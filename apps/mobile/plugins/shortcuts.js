/**
 * Launcher shortcuts (long-press on the app icon) — data + resource XML, no Expo imports.
 *
 * Kept separate from `with-app-shortcuts.js` so the generated XML can be unit-tested without
 * booting a config plugin: `src/navigation/quick.test.ts` cross-checks the URLs written here
 * against the parser the app actually uses (`src/navigation/quick.ts`). A shortcut that opens the
 * wrong screen is invisible until someone long-presses the icon, so the two sides are pinned to
 * one another by a test.
 *
 * Every shortcut is a plain ACTION_VIEW intent on `hermes-phone://quick/<action>`; the app's own
 * MainActivity already declares `<data android:scheme="hermes-phone"/>`, so nothing new is needed
 * in the manifest beyond the `android.app.shortcuts` meta-data.
 */

/** Deep-link host/path prefix owned by launcher shortcuts. Keep in sync with src/navigation/quick.ts. */
const QUICK_PREFIX = 'hermes-phone://quick/';

/**
 * The three actions, in the order Android shows them (the system may reorder by usage).
 * `action` is the path segment: `hermes-phone://quick/<action>`.
 */
const SHORTCUTS = [
  {
    id: 'new_chat',
    action: 'new-chat',
    shortLabel: 'Новый чат',
    longLabel: 'Новый чат в Hermes',
    icon: 'ic_shortcut_new_chat',
  },
  {
    id: 'dictate',
    action: 'dictate',
    shortLabel: 'Диктовка',
    longLabel: 'Продиктовать задачу',
    icon: 'ic_shortcut_dictate',
  },
  {
    id: 'last_chat',
    action: 'last-chat',
    shortLabel: 'Последний чат',
    longLabel: 'Продолжить последний чат',
    icon: 'ic_shortcut_last_chat',
  },
];

/** `hermes-phone://quick/new-chat` — the intent data a shortcut fires. */
const shortcutUrl = (action) => `${QUICK_PREFIX}${action}`;

/** Blue on every launcher background (the app's accent, `colors.accent` in src/theme.ts). */
const ICON_COLOR = '#FF1F6FEB';

const path = (data) => `  <path android:fillColor="${ICON_COLOR}" android:pathData="${data}"/>`;

const vector = (body) => `<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp" android:height="24dp"
    android:viewportWidth="24" android:viewportHeight="24">
${body}
</vector>
`;

/** Vector drawables written into `res/drawable/` next to the resources file. */
const DRAWABLES = {
  // plus
  ic_shortcut_new_chat: vector(path('M11,4h2v7h7v2h-7v7h-2v-7H4v-2h7z')),
  // microphone: capsule + stem + base
  ic_shortcut_dictate: vector(
    [
      path('M9,3h6a3,3 0 0 1,3 3v6a3,3 0 0 1,-3 3H9a3,3 0 0 1,-3 -3V6a3,3 0 0 1,3 -3z'),
      path('M11,16h2v4h-2z'),
      path('M8,20h8v2H8z'),
    ].join('\n'),
  ),
  // chat bubble with two text lines (same artwork as the notification icon)
  ic_shortcut_last_chat: vector(
    path('M4,4h16a2,2 0 0 1,2 2v10a2,2 0 0 1,-2 2H8l-4,4V6a2,2 0 0 1,2 -2zM7,9v2h10V9H7zM7,12v2h7v-2H7z'),
  ),
};

const escapeXml = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/**
 * `res/xml/shortcuts.xml`: one static `<shortcut>` per entry, each firing ACTION_VIEW on the
 * deep link. `targetPackage`/`targetClass` make the intent explicit — a shortcut must not depend on
 * another app resolving the scheme, and it must work while the app is installed but not running.
 */
function buildShortcutsXml(packageName) {
  if (!packageName) throw new Error('shortcuts: android package name is required');
  const items = SHORTCUTS.map(
    (s) => `  <shortcut
    android:shortcutId="${s.id}"
    android:enabled="true"
    android:icon="@drawable/${s.icon}"
    android:shortcutShortLabel="@string/shortcut_${s.id}_short"
    android:shortcutLongLabel="@string/shortcut_${s.id}_long">
    <intent
      android:action="android.intent.action.VIEW"
      android:targetPackage="${escapeXml(packageName)}"
      android:targetClass="${escapeXml(packageName)}.MainActivity"
      android:data="${escapeXml(shortcutUrl(s.action))}"/>
  </shortcut>`,
  );
  return `<?xml version="1.0" encoding="utf-8"?>
<shortcuts xmlns:android="http://schemas.android.com/apk/res/android">
${items.join('\n')}
</shortcuts>
`;
}

/** `res/values/shortcuts.xml`: the labels the shortcut XML references by name. */
function buildStringsXml() {
  const strings = SHORTCUTS.flatMap((s) => [
    `  <string name="shortcut_${s.id}_short">${escapeXml(s.shortLabel)}</string>`,
    `  <string name="shortcut_${s.id}_long">${escapeXml(s.longLabel)}</string>`,
  ]);
  return `<?xml version="1.0" encoding="utf-8"?>
<resources>
${strings.join('\n')}
</resources>
`;
}

module.exports = {
  QUICK_PREFIX,
  SHORTCUTS,
  DRAWABLES,
  shortcutUrl,
  buildShortcutsXml,
  buildStringsXml,
};
