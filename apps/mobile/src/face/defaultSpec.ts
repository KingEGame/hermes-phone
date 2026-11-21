/**
 * The built-in spec: `assets/expressions.json`, the PC's `runtime/face/expressions.toml` converted by
 * `scripts/face_export_for_node.py` (Mate repo), validated on load. Refresh the asset by running that script
 * and copying `expressions.json` here; `spec.test.ts` fails when the file stops being valid.
 */
import raw from './assets/expressions.json';
import { parseSpec, type FaceSpec } from './spec';

export const defaultSpec: FaceSpec = parseSpec(raw);
