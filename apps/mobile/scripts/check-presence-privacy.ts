/**
 * Static privacy check of the presence package (voice spec §8 acceptance P3, MP-N17): the camera's frames never leave the
 * phone, so nothing in the presence code may be able to write, encode, stream or even type-export an image.
 *
 *   node --import tsx scripts/check-presence-privacy.ts        # from apps/mobile; exit 1 on a violation
 *
 * The same scan runs inside `npm test` (`src/node/presence.privacy.test.ts`), so a change that adds `takePicture` or a
 * `Bitmap` field to `PresenceLabels` turns the suite red.
 *
 * "The presence package" is:
 *   - native: `modules/hermes-background/android/src/main/java/**` `/NodePresence*.kt` (the engine, the pure core, the service);
 *   - JS: `src/node/presence.ts`, `src/node/presence.device.ts` (the brain and its native adapter).
 *
 * Rules:
 *  1. No forbidden API in any of those files (comments included, so a forbidden call cannot hide in a doc line):
 *     image capture, encoding (JPEG, `Bitmap.compress`, codecs, muxers), preview surfaces, video, the media store, and any
 *     file or storage writer. Frames are analysed in RAM by CameraX `ImageAnalysis` and closed in the analyzer.
 *  2. The package exports ONLY labels: every top-level Kotlin declaration of `NodePresence*.kt` is `internal` or `private`,
 *     except `PresenceLabels` (the labels) and `NodePresenceService` (the Android service the manifest names).
 *  3. `PresenceLabels` holds only booleans, numbers and short strings: no array, buffer, bitmap, image or collection type.
 *  4. The package is not empty (a scan that finds nothing must not pass).
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface PackageFile {
  /** Path for messages. */
  path: string;
  text: string;
  kind: 'kotlin' | 'js';
}

/** What must not appear: [label, pattern]. Word-ish boundaries so `Preview` does not hit `previewer` prose by accident. */
export const FORBIDDEN: ReadonlyArray<readonly [string, RegExp]> = [
  ['ImageCapture', /\bImageCapture\b/],
  ['takePicture', /\btakePicture\b/],
  ['Bitmap.compress', /\bcompress\s*\(\s*(?:Bitmap\.)?CompressFormat|\bBitmap\s*\.\s*compress\b|\.compress\s*\(\s*Bitmap/],
  ['JPEG / YUV encoding', /\bYuvImage\b|\bcompressToJpeg\b|\btoJpeg\b|\bJpegUtils\b|\bImageFormat\.JPEG\b/],
  ['MediaStore', /\bMediaStore\b/],
  ['FileOutputStream', /\bFileOutputStream\b/],
  ['file writers', /\bFileWriter\b|\bopenFileOutput\b|\bRandomAccessFile\b|\bFileChannel\b|\bFiles\s*\.\s*write\b|\bwriteBytes\b|\bwriteText\b|\bBufferedOutputStream\b|\bDataOutputStream\b|\bObjectOutputStream\b/],
  ['external storage', /\bgetExternal\w*\b|\bexternalCacheDir\b|\bexternalMediaDirs\b|\bEnvironment\s*\.\s*getExternal/],
  ['video / recording / codecs', /\bVideoCapture\b|\bMediaRecorder\b|\bMediaCodec\b|\bMediaMuxer\b|\bImageWriter\b/],
  ['preview surface', /\bandroidx\.camera\.core\.Preview\b|\bPreviewView\b|\bSurfaceView\b|\bTextureView\b|\bSurfaceTexture\b|\bsetSurfaceProvider\b/],
  ['content resolver', /\bContentResolver\b|\bcontentResolver\b/],
  ['JS file / media / camera modules', /expo-file-system|expo-media-library|expo-camera|expo-image-manipulator|\btoDataURL\b|\breadAsBase64\b|\bFileReader\b/],
];

/** The only top-level declarations of `NodePresence*.kt` that may be visible outside the module. */
export const EXPORTED_ALLOWED: readonly string[] = ['PresenceLabels', 'NodePresenceService'];
/** The field types `PresenceLabels` may have: labels and numbers. */
export const LABEL_TYPES: readonly string[] = ['Boolean?', 'Boolean', 'String?', 'String', 'Double', 'Double?', 'Int', 'Int?', 'Long', 'Long?'];

const TOP_LEVEL = /^(?:(public|internal|private|protected)\s+)?(?:(?:data|enum|sealed|abstract|open|annotation|inline|value|const|fun)\s+)*(class|object|interface|typealias|fun|val|var)\s+(?:<[^>]*>\s*)?([A-Za-z0-9_.]+)/;

/** Problems in a set of presence files (empty = clean). Pure: the tests call it with planted files. */
export function scanPresence(files: readonly PackageFile[]): string[] {
  const problems: string[] = [];
  if (files.length === 0) problems.push('the presence package is empty: nothing was scanned');
  if (!files.some((f) => f.kind === 'kotlin')) problems.push('no NodePresence*.kt found: nothing native was scanned');
  for (const f of files) {
    f.text.split(/\r?\n/).forEach((line, i) => {
      for (const [label, re] of FORBIDDEN) if (re.test(line)) problems.push(`${f.path}:${i + 1}: forbidden ${label}`);
    });
    if (f.kind !== 'kotlin') continue;
    f.text.split(/\r?\n/).forEach((line, i) => {
      if (!/^[a-z@]/.test(line) || /^(package|import)\b/.test(line)) return; // top level only (column 0), not annotations' targets
      const m = TOP_LEVEL.exec(line);
      if (!m) return;
      const [, visibility, , name] = m;
      if (visibility === 'internal' || visibility === 'private') return;
      if (!EXPORTED_ALLOWED.includes(name!)) problems.push(`${f.path}:${i + 1}: \`${name}\` is exported; the package may export only ${EXPORTED_ALLOWED.join(' and ')} (make it internal)`);
    });
    problems.push(...labelFieldProblems(f));
  }
  return problems;
}

/** `PresenceLabels` may hold labels and numbers only. */
function labelFieldProblems(f: PackageFile): string[] {
  const at = f.text.search(/\bclass\s+PresenceLabels\s*\(/);
  if (at < 0) return [];
  const open = f.text.indexOf('(', at);
  // The constructor's closing parenthesis: the first `)` at nesting depth 0 (types may contain `<…>` and nested parens in defaults).
  let depth = 0;
  let close = -1;
  for (let i = open; i < f.text.length; i++) {
    const c = f.text[i];
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) {
      close = i;
      break;
    }
  }
  if (close < 0) return [`${f.path}: PresenceLabels has no closing parenthesis`];
  const body = f.text.slice(open + 1, close).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const out: string[] = [];
  for (const field of body.split(',')) {
    const t = field.trim();
    if (!t) continue;
    const m = /^(?:val|var)\s+(\w+)\s*:\s*([^=]+?)\s*(?:=.*)?$/s.exec(t);
    if (!m) {
      out.push(`${f.path}: PresenceLabels: cannot read the field \`${t.slice(0, 40)}\``);
      continue;
    }
    if (!LABEL_TYPES.includes(m[2]!.trim())) out.push(`${f.path}: PresenceLabels.${m[1]} has type ${m[2]!.trim()}; only labels and numbers (${LABEL_TYPES.join(', ')}) may be exported`);
  }
  return out;
}

const HERE = dirname(fileURLToPath(import.meta.url));
export const MOBILE_ROOT = join(HERE, '..');

function walk(dir: string, keep: (p: string) => boolean, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, keep, out);
    else if (keep(p)) out.push(p);
  }
  return out;
}

/** The real presence package of this checkout. */
export function presenceFiles(root: string = MOBILE_ROOT): PackageFile[] {
  const src = join(root, 'modules', 'hermes-background', 'android', 'src', 'main');
  const kotlin = walk(src, (p) => /NodePresence[A-Za-z]*\.kt$/.test(p)).map((p): PackageFile => ({ path: relative(root, p), text: readFileSync(p, 'utf8'), kind: 'kotlin' }));
  const js = ['presence.ts', 'presence.device.ts']
    .map((n) => join(root, 'src', 'node', n))
    .filter((p) => existsSync(p))
    .map((p): PackageFile => ({ path: relative(root, p), text: readFileSync(p, 'utf8'), kind: 'js' }));
  return [...kotlin, ...js];
}

function main(): number {
  const files = presenceFiles();
  const problems = scanPresence(files);
  if (problems.length) {
    console.error(`presence privacy check FAILED (${problems.length}):`);
    for (const p of problems) console.error(`  ${p}`);
    return 1;
  }
  console.log(`presence privacy check OK: ${files.length} files, no forbidden API, only labels exported`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main());
