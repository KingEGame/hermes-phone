/**
 * The app-wide live face: one `FaceController` fed by the node channel for as long as the app runs, so the
 * face is already in the right expression when a screen mounts it (the PC re-sends the newest `express` only on
 * connect and every 30 s). Imported once from `App.tsx`; screens read it with `liveFace()`.
 *
 * MP-N16: it is also fed by the node's own speaker (`nodeEvents.tts`: the mouth, anchored to the first audible sample)
 * and reads the indicator strip (`liveIndicators`) once per frame.
 */
import { nodeEvents } from '../node/events';
import { liveIndicators } from '../node/liveIndicators';
import { FaceController } from './controller';
import { defaultSpec } from './defaultSpec';

let controller: FaceController | null = null;

export function liveFace(): FaceController {
  if (controller === null) {
    const c = new FaceController(defaultSpec);
    nodeEvents.face.on((event) => c.apply(event));
    nodeEvents.link.on((link) => c.setLink(link.kind));
    nodeEvents.tts.on((event) => c.applyTts(event));
    c.setIndicatorSource((expression) => liveIndicators.view(expression));
    controller = c;
  }
  return controller;
}

liveFace();
