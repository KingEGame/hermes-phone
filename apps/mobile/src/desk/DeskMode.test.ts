/**
 * DeskMode (MP-N8): asks for the landscape lock when it is shown and puts the lock back when it leaves.
 *
 * The component is rendered once against a minimal fake `react` (hooks recorded, effects run by hand), with the native
 * modules stubbed through Module._load, so the real `DeskMode.tsx` source and its wiring to the orientation module are
 * what is under test. The orientation module is mocked: `expo-screen-orientation` records every lock.
 */
import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';

type Effect = () => void | (() => void);

const locks: string[] = [];
let current = 'PORTRAIT_UP';
const effects: Effect[] = [];
const cleanups: Array<() => void> = [];

const fakeReact = {
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
  useState: <T,>(init: T | (() => T)) => [typeof init === 'function' ? (init as () => T)() : init, () => {}],
  useRef: <T,>(init: T) => ({ current: init }),
  useEffect: (fn: Effect) => {
    effects.push(fn);
  },
};

const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props });

const stubs: Record<string, unknown> = {
  react: fakeReact,
  'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
  'react/jsx-dev-runtime': { jsxDEV: jsx, Fragment: 'Fragment' },
  'react-native': {
    Pressable: 'Pressable',
    StatusBar: 'StatusBar',
    View: 'View',
    StyleSheet: { create: (s: unknown) => s, absoluteFill: {} },
    useWindowDimensions: () => ({ width: 915, height: 412 }),
  },
  'expo-keep-awake': { activateKeepAwakeAsync: async () => {}, deactivateKeepAwake: () => {} },
  'expo-screen-orientation': {
    OrientationLock: {
      PORTRAIT: 'PORTRAIT',
      PORTRAIT_UP: 'PORTRAIT_UP',
      PORTRAIT_DOWN: 'PORTRAIT_DOWN',
      LANDSCAPE: 'LANDSCAPE',
      LANDSCAPE_LEFT: 'LANDSCAPE_LEFT',
      LANDSCAPE_RIGHT: 'LANDSCAPE_RIGHT',
    },
    getOrientationLockAsync: async () => current,
    lockAsync: async (l: string) => {
      locks.push(l);
      current = l;
    },
  },
  '../../modules/hermes-background': {
    HermesBackground: { setDesk: () => false, nodeStatus: () => null },
  },
  '../face/FaceView': { CAPTION_H: 56, FaceView: 'FaceView' },
  '../face/liveFace': { liveFace: () => ({ expression: 'neutral', setFpsCap: () => {} }) },
  './liveDesk': {
    liveDesk: {
      getConfig: () => ({ face: { caption: true }, desk: { drift_px: 4, drift_period_s: 45 } }),
      wake: () => {},
      stop: () => {},
      evaluate: () => ({ mode: 'face', level: 1, reason: 'day', pixel: 1, fpsCap: null, quiet: false }),
    },
  },
};

const M = Module as unknown as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
const realLoad = M._load;
M._load = function (request, parent, isMain) {
  if (request in stubs) return stubs[request];
  return realLoad.call(this, request, parent, isMain);
};

const settle = () => new Promise((r) => setImmediate(r));

describe('DeskMode orientation lifecycle', () => {
  it('requests the landscape lock on mount and restores the previous lock on unmount', async () => {
    // Loaded after the stubs are in place.
    const { DeskMode } = await import('./DeskMode');
    const tree = DeskMode({}) as { type: unknown; props: { testID?: string } };
    assert.equal(tree.props.testID, 'desk-root');

    // Mount: run every effect the render registered.
    for (const e of effects) {
      const c = e();
      if (typeof c === 'function') cleanups.push(c);
    }
    await settle();
    assert.deepEqual(locks, ['LANDSCAPE']);

    // Unmount: run the cleanups.
    for (const c of cleanups) c();
    await settle();
    assert.deepEqual(locks, ['LANDSCAPE', 'PORTRAIT_UP']);
  });
});
