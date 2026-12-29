package expo.modules.hermesbackground

import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Log
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/**
 * The bridge token, encrypted with an Android Keystore AES-256-GCM key (Mate checklist §6 row 12).
 * Logic and migration: `TokenVaultCore` (JVM-tested). This file only binds it to the Keystore and to the
 * `hermes_background` SharedPreferences. Builds up to 0.9.3 stored the token in plain text under `token`;
 * the first [read] moves it, so an `adb install -r` update keeps the pairing.
 */
internal object TokenVault {
  private const val TAG = "HermesBackground"
  private const val KEY_ALIAS = "hermes_bridge_token_v1"
  private const val PLAIN = "token"
  private const val SEALED = "token_enc"

  private val sealer = TokenVaultCore.AesGcmSealer { key() }

  private class PrefsSlots(private val p: SharedPreferences) : TokenVaultCore.Slots {
    override fun readPlain(): String? = p.getString(PLAIN, null)
    override fun readSealed(): String? = p.getString(SEALED, null)

    // commit(), not apply(): the plain copy must really be gone (and the sealed one really there) before we return.
    override fun putSealedDropPlain(blob: String) {
      check(p.edit().putString(SEALED, blob).remove(PLAIN).commit()) { "token prefs commit failed" }
    }

    override fun removePlain() {
      p.edit().remove(PLAIN).commit()
    }

    override fun removeSealed() {
      p.edit().remove(SEALED).commit()
    }
  }

  @Synchronized
  fun read(p: SharedPreferences): String? {
    val r = TokenVaultCore.read(PrefsSlots(p), sealer) ?: return null
    when (r.source) {
      TokenVaultCore.Source.Migrated -> Log.i(TAG, "bridge token moved from plain prefs to the Keystore-encrypted store")
      TokenVaultCore.Source.PlainKept -> Log.e(TAG, "bridge token could NOT be encrypted; plain copy kept, will retry")
      TokenVaultCore.Source.Sealed -> Unit
    }
    return r.token
  }

  /** Throws if the Keystore is unusable: a token is never written in plain text. */
  @Synchronized
  fun write(p: SharedPreferences, token: String) {
    TokenVaultCore.write(PrefsSlots(p), sealer, token)
  }

  @Synchronized
  fun clear(p: SharedPreferences) {
    TokenVaultCore.clear(PrefsSlots(p))
  }

  /** The Keystore key, created on first use. Not user-auth-bound: the service reads it while the phone is locked. */
  private fun key(): SecretKey {
    val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (ks.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
    val spec = KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .build()
    val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    gen.init(spec)
    return gen.generateKey()
  }
}
