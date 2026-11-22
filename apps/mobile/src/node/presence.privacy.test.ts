import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { EXPORTED_ALLOWED, FORBIDDEN, MOBILE_ROOT, presenceFiles, scanPresence, type PackageFile } from '../../scripts/check-presence-privacy';

/**
 * Acceptance P3 (voice spec §8): the presence package cannot write, encode, stream or export an image. The scan itself is
 * `scripts/check-presence-privacy.ts`; this file runs it on the real tree as part of `npm test`, and proves that it bites by
 * feeding it planted violations (a check that cannot fail is no check).
 */
const kt = (text: string, path = 'modules/x/NodePresenceFake.kt'): PackageFile => ({ path, text, kind: 'kotlin' });
const js = (text: string, path = 'src/node/presence.ts'): PackageFile => ({ path, text, kind: 'js' });
const CLEAN_KT = `package expo.modules.hermesbackground

data class PresenceLabels(
  val present: Boolean?,
  val posture: String?,
  val confidence: Double,
  val frames: Int,
  val burstMs: Long,
)

internal object Geometry { fun f() = 1 }
private fun helper() = 2
class NodePresenceService
`;

describe('P3: the presence package of this checkout', () => {
  it('is scanned (native files and the JS brain) and is clean', () => {
    const files = presenceFiles();
    const names = files.map((f) => f.path.split('/').at(-1));
    for (const n of ['NodePresence.kt', 'NodePresenceCore.kt', 'NodePresenceService.kt', 'presence.ts', 'presence.device.ts']) assert.ok(names.includes(n), `${n} is part of the scan`);
    assert.deepEqual(scanPresence(files), []);
  });

  it('exports only labels: PresenceLabels and the Android service, nothing else is visible', () => {
    assert.deepEqual([...EXPORTED_ALLOWED].sort(), ['NodePresenceService', 'PresenceLabels']);
    const core = readFileSync(join(MOBILE_ROOT, 'modules', 'hermes-background', 'android', 'src', 'main', 'java', 'expo', 'modules', 'hermesbackground', 'NodePresenceCore.kt'), 'utf8');
    assert.ok(/^data class PresenceLabels\(/m.test(core));
    const exported = [...core.matchAll(/^(?!internal|private|\s|\/|\*|package|import|\})\S.*$/gm)].map((m) => m[0]).filter((l) => /\b(class|object|interface|fun|val|var)\b/.test(l));
    assert.deepEqual(exported.map((l) => /\bclass (\w+)/.exec(l)?.[1]), ['PresenceLabels']);
  });

  it('the camera is analysed by ImageAnalysis only: no preview, no capture, no encoder, no writer in NodePresence.kt', () => {
    const engine = readFileSync(join(MOBILE_ROOT, 'modules', 'hermes-background', 'android', 'src', 'main', 'java', 'expo', 'modules', 'hermesbackground', 'NodePresence.kt'), 'utf8');
    assert.ok(/ImageAnalysis/.test(engine) && /STRATEGY_KEEP_ONLY_LATEST/.test(engine));
    assert.ok(/image\.close\(\)/.test(engine), 'the analyzer closes every frame');
    assert.ok(/bmp\.recycle\(\)/.test(engine), 'the bitmap handed to the models is recycled');
    assert.ok(!/bindToLifecycle\([^)]*Preview/.test(engine));
  });

  it('the label frame has no field that could hold pixels: the wire payload is the labels and numbers of §5.2', () => {
    const proto = readFileSync(join(MOBILE_ROOT, 'src', 'node', 'protocol.ts'), 'utf8');
    const block = /export type PresencePayload = \{([\s\S]*?)\};/.exec(proto)![1]!;
    const types = [...block.matchAll(/:\s*([^;]+);/g)].map((m) => m[1]!.trim());
    for (const t of types) assert.ok(/^(boolean( \| null)?|number|string|\(typeof PRESENCE_POSTURES\)\[number\] \| null)$/.test(t), `type ${t}`);
  });
});

describe('P3: the scan bites', () => {
  it('passes a clean package', () => {
    assert.deepEqual(scanPresence([kt(CLEAN_KT), js('export const x = 1;\n')]), []);
  });

  const planted: Array<[string, string]> = [
    ['ImageCapture', 'val c = ImageCapture.Builder().build()'],
    ['takePicture', 'capture.takePicture(executor, cb)'],
    ['Bitmap.compress', 'bmp.compress(Bitmap.CompressFormat.JPEG, 90, out)'],
    ['Bitmap.compress', 'Bitmap.compress(x)'],
    ['JPEG / YUV encoding', 'val y = YuvImage(data, ImageFormat.NV21, w, h, null)'],
    ['MediaStore', 'val uri = MediaStore.Images.Media.EXTERNAL_CONTENT_URI'],
    ['FileOutputStream', 'FileOutputStream(File(dir, "a")).use { }'],
    ['file writers', 'File(x).writeBytes(b)'],
    ['file writers', 'openFileOutput("f", 0)'],
    ['external storage', 'val d = context.getExternalFilesDir(null)'],
    ['video / recording / codecs', 'val r = MediaRecorder()'],
    ['preview surface', 'val p = androidx.camera.core.Preview.Builder().build()'],
    ['preview surface', 'view: PreviewView'],
    ['content resolver', 'context.contentResolver.insert(u, v)'],
  ];
  for (const [label, line] of planted) {
    it(`flags ${label}: ${line.slice(0, 40)}`, () => {
      const problems = scanPresence([kt(`${CLEAN_KT}\ninternal object X {\n  fun f() { ${line} }\n}\n`)]);
      assert.ok(problems.some((p) => p.includes(`forbidden ${label}`)), problems.join('\n'));
    });
  }

  it('flags a forbidden word even inside a comment (it must not hide in a doc line)', () => {
    assert.ok(scanPresence([kt(`${CLEAN_KT}\n// then we call takePicture later\n`)]).some((p) => p.includes('takePicture')));
  });

  it('flags the JS side too: a file module or the camera module in the brain', () => {
    assert.ok(scanPresence([kt(CLEAN_KT), js("import * as FS from 'expo-file-system';\n")]).some((p) => p.includes('JS file / media / camera modules')));
    assert.ok(scanPresence([kt(CLEAN_KT), js("import { Camera } from 'expo-camera';\n")]).length > 0);
    assert.ok(scanPresence([kt(CLEAN_KT), js('const u = canvas.toDataURL();\n')]).length > 0);
  });

  it('flags a public type other than the labels and the service', () => {
    for (const decl of ['class Frame(val data: ByteArray)', 'object Camera', 'interface Sink', 'fun leak() = 1', 'data class Burst(val n: Int)', 'val shared = 1']) {
      const problems = scanPresence([kt(`${CLEAN_KT}\n${decl}\n`)]);
      assert.ok(problems.some((p) => p.includes('is exported')), `${decl}: ${problems.join('\n')}`);
    }
    // internal and private ones are fine
    assert.deepEqual(scanPresence([kt(`${CLEAN_KT}\ninternal class A\nprivate class B\ninternal data class C(val bmp: ByteArray)\n`)]), []);
  });

  it('flags a PresenceLabels field that could hold an image or a collection', () => {
    for (const type of ['ByteArray', 'Bitmap', 'ByteBuffer', 'IntArray', 'List<Double>', 'Any', 'ImageProxy']) {
      const text = CLEAN_KT.replace('val frames: Int,', `val frames: Int,\n  val extra: ${type},`);
      const problems = scanPresence([kt(text)]);
      assert.ok(problems.some((p) => p.includes('PresenceLabels.extra')), `${type}: ${problems.join('\n')}`);
    }
  });

  it('does not accept an empty scan', () => {
    assert.ok(scanPresence([]).length > 0);
    assert.ok(scanPresence([js('export {};\n')]).some((p) => p.includes('no NodePresence*.kt')));
  });

  it('every forbidden pattern has a label and is a regular expression', () => {
    assert.ok(FORBIDDEN.length >= 10);
    for (const [label, re] of FORBIDDEN) assert.ok(label && re instanceof RegExp);
  });
});
