/**
 * Mate checklist §6 row 12: no bridge token in plain text on the phone. Source guards (the behaviour itself is
 * covered by the Kotlin JVM tests, TokenVaultCoreTest): the native module must not write the token to
 * SharedPreferences directly, and the JS side must keep pairing tokens in SecureStore, not AsyncStorage.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ANDROID = join(HERE, '../../modules/hermes-background/android/src/main/java/expo/modules/hermesbackground');
const read = (p: string) => readFileSync(p, 'utf8');
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('bridge token storage', () => {
  it('only TokenVault.kt touches the `token` preference key', () => {
    for (const f of readdirSync(ANDROID).filter((n) => n.endsWith('.kt'))) {
      const text = stripComments(read(join(ANDROID, f)));
      if (f === 'TokenVault.kt') continue;
      assert.ok(!/(put|get)String\(\s*"token"/.test(text), `${f} reads/writes the plain "token" key`);
    }
  });

  it('BridgePrefs goes through TokenVault for save, load and clear', () => {
    const text = stripComments(read(join(ANDROID, 'BridgePrefs.kt')));
    assert.ok(text.includes('TokenVault.write('), 'save encrypts');
    assert.ok(text.includes('TokenVault.read('), 'load decrypts + migrates');
    assert.ok(text.includes('TokenVault.clear('), 'clear wipes both forms');
  });

  it('the vault uses an Android Keystore AES-GCM key and migrates the old plain value', () => {
    const vault = read(join(ANDROID, 'TokenVault.kt'));
    assert.ok(vault.includes('"AndroidKeyStore"') && vault.includes('BLOCK_MODE_GCM'));
    assert.ok(vault.includes('PLAIN = "token"') && vault.includes('SEALED = "token_enc"'));
    assert.ok(vault.includes('.remove(PLAIN)'), 'the plain key is removed on migration');
  });

  it('the JS side keeps pairing tokens in SecureStore, never AsyncStorage', () => {
    const dev = read(join(HERE, '../bridge/pairing.device.ts'));
    assert.ok(dev.includes("from 'expo-secure-store'"));
    assert.ok(!dev.includes('AsyncStorage'));
  });
});
