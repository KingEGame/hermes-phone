import type { ConfigContext, ExpoConfig } from 'expo/config';

/**
 * Android versionCode from the app version: major * 10000 + minor * 100 + patch.
 * Every version bump in app.json therefore installs as an update over the last one.
 * Mirrored in scripts/version-code.mjs.
 */
export function versionCodeFor(version: string): number {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!m) throw new Error(`app version "${version}" must be x.y.z`);
  const [major, minor, patch] = m.slice(1).map(Number);
  if (minor > 99 || patch > 99) throw new Error(`app version "${version}": minor/patch must be ≤ 99`);
  return major * 10000 + minor * 100 + patch;
}

/**
 * Hermes Phone — client of the Hermes Gateway phone bridge (port 8097) over Tailscale.
 * Default PC address from EXPO_PUBLIC_HUB_URL or app.json extra.hubUrl (only prefills Pair).
 */
export default ({ config }: ConfigContext): ExpoConfig => {
  const hubUrl =
    process.env.EXPO_PUBLIC_HUB_URL?.trim() ||
    (typeof config.extra?.hubUrl === 'string' && !config.extra.hubUrl.includes('${') ? config.extra.hubUrl : '') ||
    '';

  const version = config.version ?? '0.2.0';

  return {
    ...config,
    name: config.name ?? 'Hermes Phone',
    slug: config.slug ?? 'hermes-phone',
    version,
    android: {
      ...config.android,
      versionCode: versionCodeFor(version),
      // No self-updater and no gallery any more: keep the manifest to what the app uses.
      blockedPermissions: [
        'android.permission.REQUEST_INSTALL_PACKAGES',
        'android.permission.READ_MEDIA_IMAGES',
        'android.permission.READ_MEDIA_VIDEO',
        'android.permission.READ_EXTERNAL_STORAGE',
        'android.permission.WRITE_EXTERNAL_STORAGE',
      ],
    },
    plugins: [
      ...(config.plugins ?? []),
      // Release APK: R8 code shrinking + resource shrinking (smaller download, faster cold start).
      [
        'expo-build-properties',
        {
          android: {
            enableProguardInReleaseBuilds: true,
            enableShrinkResourcesInReleaseBuilds: true,
            // MP-N17: MediaPipe tasks ship AutoValue's shaded javapoet, which references the
            // compile-time javax.lang.model API that Android does not have. R8 must not fail on it
            // (rules from android/app/build/outputs/mapping/release/missing_rules.txt).
            extraProguardRules: [
              '-dontwarn javax.lang.model.SourceVersion',
              '-dontwarn javax.lang.model.element.Element',
              '-dontwarn javax.lang.model.element.ElementKind',
              '-dontwarn javax.lang.model.type.TypeMirror',
              '-dontwarn javax.lang.model.type.TypeVisitor',
              '-dontwarn javax.lang.model.util.SimpleTypeVisitor8',
              // MP-N17: MediaPipe's JNI layer looks up its Java classes and protobuf messages by name;
              // R8 renaming them makes FaceDetector/PoseLandmarker.createFromOptions throw RuntimeException.
              '-keep class com.google.mediapipe.** { *; }',
              '-keep class com.google.protobuf.** { *; }',
              '-dontwarn com.google.mediapipe.**',
            ].join('\n'),
          },
        },
      ],
      './plugins/with-release-signing',
      // The bridge speaks only TLS (T16); the manifest flag enforces it.
      './plugins/with-cleartext-hub',
      // T16+: trust the PC's bridge root CA for platform fetch/XHR (NSC) and the module's OkHttp.
      './plugins/with-tls-trust',
      // T16: no app data should be backed up to the cloud.
      './plugins/with-no-backup',
      // «Поделиться в Hermes»: ACTION_SEND (text/plain, image/*) on MainActivity.
      './plugins/with-share-target',
      // MP-N5: HOME launcher filter on MainActivity, so the app comes up as the desk face after unlock.
      './plugins/with-desk-launcher',
      // MP-N15: the node microphone's foreground service (type microphone) and its permissions. No receiver, ever.
      './plugins/with-node-sensors',
      // MATE-L1: Mate's own brain on the phone. llama.rn's plugin only adds the optional GPU/DSP native
      // libraries to the manifest; the spike's CPU build (4 threads) does not use them, so they stay off.
      ['llama.rn', { enableEntitlements: false, forceCxx20: false, enableOpenCLAndHexagon: false }],
      // Launcher shortcuts: long-press the icon → new chat / dictate / last chat (shortcuts.xml).
      './plugins/with-app-shortcuts',
      // T11: audio recording
      ['expo-audio', { enableBackgroundRecording: true, recordAudioAndroid: true }],
      'expo-sqlite',
      // Camera only to scan the pairing QR shown on the PC.
      ['expo-camera', { cameraPermission: 'Scan the pairing QR code shown on your PC.', recordAudioAndroid: false }],
    ],
    extra: {
      ...config.extra,
      hubUrl,
      apiVersion: '1',
    },
  };
};
