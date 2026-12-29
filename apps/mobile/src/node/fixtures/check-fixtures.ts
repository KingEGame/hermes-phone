/**
 * Fixture drift check (spec §4.5 / acceptance A14): `MANIFEST.sha256` here must equal the Mate repo's
 * `tests/fixtures/node_protocol/MANIFEST.sha256`, and every file here must hash to what the manifest says.
 *
 *   npm run check-fixtures                       # from apps/mobile
 *   MATE_REPO=/path/to/Mate npm run check-fixtures
 *
 * Exit 0: local files match the local manifest, and (when the Mate repo is reachable) the manifests are equal.
 * Exit 1: a mismatch. When the Mate repo is not reachable the cross-repo comparison is skipped and said so.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const MANIFEST = 'MANIFEST.sha256';

/** `<hex>  <name>` lines → name → hex. */
export function parseManifest(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/.exec(line.trim());
    if (m) out.set(m[2]!, m[1]!);
  }
  return out;
}

export function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Problems between a manifest and the files next to it (empty = in sync). */
export function verifyDir(dir: string): string[] {
  const problems: string[] = [];
  const manifest = parseManifest(readFileSync(join(dir, MANIFEST), 'utf8'));
  for (const [name, hex] of manifest) {
    const p = join(dir, name);
    if (!existsSync(p)) problems.push(`${name}: listed in the manifest, file missing`);
    else if (sha256File(p) !== hex) problems.push(`${name}: sha256 differs from the manifest`);
  }
  for (const name of readdirSync(dir)) {
    if (name.endsWith('.json') && !manifest.has(name)) problems.push(`${name}: file not in the manifest`);
  }
  return problems;
}

/**
 * The fixtures of protocol 1.1 (voice spec §2.5–§2.9) the microphone card (MP-N15) needs in the copy. A manifest that
 * is in sync but lacks these means the copy was taken from a Mate checkout that predates MP-N11.
 */
export const VOICE_FIXTURES = [
  'audio.start',
  'audio.chunk',
  'audio.end',
  'audio.hb',
  'audio.ctl',
  'gw.hello.features',
  'node.hello.av',
  'node.config.av',
] as const;

/** Problems with fixture files that are not valid JSON objects (the manifest hash would not notice a consistently bad copy). */
export function verifyParses(dir: string): string[] {
  const problems: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const v: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (typeof v !== 'object' || v === null || Array.isArray(v)) problems.push(`${name}: not a JSON object`);
    } catch {
      problems.push(`${name}: not valid JSON`);
    }
  }
  return problems;
}

/** Required fixtures that are missing from the directory. */
export function verifyRequired(dir: string, required: readonly string[] = VOICE_FIXTURES): string[] {
  return required.filter((n) => !existsSync(join(dir, `${n}.json`))).map((n) => `${n}.json: required by the voice card, file missing`);
}

/** Differences between two manifests (empty = equal lists). */
export function diffManifests(local: Map<string, string>, mate: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [name, hex] of local) {
    if (!mate.has(name)) out.push(`${name}: only in the phone repo`);
    else if (mate.get(name) !== hex) out.push(`${name}: differs from the Mate repo`);
  }
  for (const name of mate.keys()) if (!local.has(name)) out.push(`${name}: only in the Mate repo`);
  return out;
}

/** Where the Mate repo's manifest may be: `$MATE_REPO`, then the usual sibling checkout. First that exists wins. */
export function mateManifestCandidates(env: Record<string, string | undefined> = process.env): string[] {
  const rel = join('tests', 'fixtures', 'node_protocol', MANIFEST);
  const roots = [env.MATE_REPO, resolve(HERE, '../../../../../../Mate'), '/mnt/data/projects/Mate'].filter((r): r is string => !!r);
  return roots.map((r) => join(r, rel));
}

export function findMateManifest(env: Record<string, string | undefined> = process.env): string | null {
  return mateManifestCandidates(env).find((p) => existsSync(p)) ?? null;
}

function main(): number {
  const local = [...verifyDir(HERE), ...verifyParses(HERE), ...verifyRequired(HERE)];
  for (const p of local) console.error(`LOCAL  ${p}`);
  const mate = findMateManifest();
  let cross: string[] = [];
  if (!mate) {
    console.log('Mate repo manifest not reachable: cross-repo comparison skipped (set MATE_REPO to compare).');
  } else {
    cross = diffManifests(parseManifest(readFileSync(join(HERE, MANIFEST), 'utf8')), parseManifest(readFileSync(mate, 'utf8')));
    for (const p of cross) console.error(`MATE   ${p}`);
    if (!cross.length) console.log(`fixtures in sync with ${mate}`);
  }
  if (!local.length) console.log(`local fixtures match ${MANIFEST}`);
  return local.length || cross.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
