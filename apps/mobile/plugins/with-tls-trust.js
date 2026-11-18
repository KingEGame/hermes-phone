/**
 * Expo config plugin — T16+ root-CA trust for the phone bridge.
 *
 * The PC's bridge serves HTTPS with a leaf certificate issued by a per-machine root CA.
 * This plugin wires the trust anchor into both TLS paths the app uses:
 *
 *   1. Platform fetch/XHR (discovery, health, pairing, uploads) — a network-security-config
 *      that keeps the system trust anchors and ADDS the bundled bridge root CA
 *      (`@raw/bridge_root_ca`). Without it, release builds (cleartext off) cannot verify
 *      the PC's chain at all.
 *   2. OkHttp in the hermes-background module (foreground socket + background service) —
 *      the module reads the same PEM from `res/raw/bridge_root_ca` (see TrustedTls.kt).
 *
 * The source of truth for the PEM is `apps/mobile/bridge_root_ca.pem` (copied from the PC's
 * `~/.hermes/phone_bridge/tls/root-ca.pem` at release time). The placeholder in the repo is
 * rejected by the release gate so a release can never ship without the real root.
 */
const fs = require('node:fs');
const path = require('node:path');
const { withAndroidManifest, withDangerousMod, AndroidConfig } = require('expo/config-plugins');

const NSC_XML = `<?xml version="1.0" encoding="utf-8"?>
<!-- tools:ignore: AGP 9 lint false-positives the valid \`source="system"\` attribute
     (AOSP NSC syntax) as a misspelling of \`src\`; the check is scoped off for this
     small curated file so system trust anchors + the bridge root stay the policy. -->
<network-security-config xmlns:tools="http://schemas.android.com/tools"
  tools:ignore="NetworkSecurityConfig">
  <!-- T16+: the phone bridge (https://<pc-address>:8097) uses a per-machine root CA.
       Keep the system trust anchors and add the bundled bridge root so platform
       fetch/XHR can verify the PC's chain on both Wi-Fi and Tailscale. -->
  <base-config>
    <trust-anchors>
      <certificates source="system" />
      <certificates src="@raw/bridge_root_ca" />
    </trust-anchors>
  </base-config>
</network-security-config>
`;

const withTlsTrust = (config) => {
  // 1) Root CA into the module's res/raw (gradle compiles the module against it;
  //    the app-level NSC references it after resource merging).
  const root = path.join(__dirname, '..');
  const srcPem = path.join(root, 'bridge_root_ca.pem');
  const dstPem = path.join(root, 'modules/hermes-background/android/src/main/res/raw/bridge_root_ca.pem');
  if (!fs.existsSync(srcPem)) {
    throw new Error(
      'with-tls-trust: apps/mobile/bridge_root_ca.pem is missing — copy the PC root CA ' +
        '(~/.hermes/phone_bridge/tls/root-ca.pem) there before building.',
    );
  }
  fs.mkdirSync(path.dirname(dstPem), { recursive: true });
  fs.copyFileSync(srcPem, dstPem);

  // 2) NSC + manifest attribute in the prebuilt android project.
  config = withDangerousMod(config, [
    'android',
    (cfg) => {
      const xmlDir = path.join(cfg.modRequest.platformProjectRoot, 'app/src/main/res/xml');
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, 'network_security_config.xml'), NSC_XML);
      return cfg;
    },
  ]);
  config = withAndroidManifest(config, (cfg) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(cfg.modResults);
    app.$['android:networkSecurityConfig'] = '@xml/network_security_config';
    return cfg;
  });
  return config;
};

module.exports = withTlsTrust;
