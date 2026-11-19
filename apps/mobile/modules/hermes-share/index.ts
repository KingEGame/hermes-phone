import { requireOptionalNativeModule } from 'expo';

/** An ACTION_SEND intent, flattened: `{id, text, subject, files: [{uri,name,mime,size}], receivedAt}`. */
export type RawShare = Record<string, unknown>;

interface NativeHermesShare {
  /** The launch intent of a cold start, read (and forgotten) exactly once. */
  getInitialShare(): Promise<RawShare | null>;
  /** Forget the payload the screen is done with. */
  dismiss(): void;
  addListener(event: 'onShare', handler: (body: RawShare) => void): { remove: () => void };
}

const native = requireOptionalNativeModule<NativeHermesShare>('HermesShare');

/**
 * «Поделиться в Hermes» (Android share sheet).
 *
 * Files are copied into the app cache natively before this resolves, because the sender's
 * `content://` grant dies with the activity. No-op where the module is missing (tests, iOS,
 * Expo Go), so the app still starts and the parser simply never sees a share.
 */
export const HermesShare = {
  available: native != null,
  async takeInitial(): Promise<RawShare | null> {
    try {
      return (await native?.getInitialShare()) ?? null;
    } catch {
      return null;
    }
  },
  onShare(handler: (raw: RawShare) => void): () => void {
    const sub = native?.addListener('onShare', handler);
    return () => sub?.remove();
  },
  /** The screen consumed the share: forget it so a JS reload cannot resurrect it. */
  dismiss(): void {
    try {
      native?.dismiss();
    } catch {
      // nothing to forget
    }
  },
};
