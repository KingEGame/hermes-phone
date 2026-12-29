package expo.modules.hermesbackground

import java.security.GeneralSecurityException
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Mate checklist §6 row 12: the bridge token must not sit in plain text on the phone.
 *
 * This file has no Android classes in it (so the migration and the AES-GCM framing run as JVM tests,
 * `scripts/kotlin-jvm-test.sh`); `TokenVault.kt` binds it to the Android Keystore and SharedPreferences.
 *
 * Storage: one SharedPreferences value `token_enc` = hex(iv[12] || AES-GCM ciphertext+tag). The key never
 * leaves the Keystore. The old value `token` (plain text, written by builds up to 0.9.3) is migrated on first read.
 */
internal object TokenVaultCore {
  /** Where the two forms live. Real implementation: one SharedPreferences file; tests: a map. */
  interface Slots {
    fun readPlain(): String?
    fun readSealed(): String?

    /** Atomically: store the sealed blob AND delete the plain token (one commit, never "both gone" or "both kept" halfway). */
    fun putSealedDropPlain(blob: String)

    fun removePlain()
    fun removeSealed()
  }

  /** `seal` throws if it cannot encrypt; `open` returns null for a blob it cannot decrypt (key lost, tampered, garbage). */
  interface Sealer {
    fun seal(plain: String): String
    fun open(blob: String): String?
  }

  sealed class Source {
    /** Already encrypted. */
    object Sealed : Source()

    /** The old plain token was moved into the encrypted store and the plain key removed. */
    object Migrated : Source()

    /** Encryption failed: the plain token is returned and left in place so the pairing keeps working; retried on the next read. */
    object PlainKept : Source()
  }

  data class Read(val token: String, val source: Source)

  /**
   * The token, or null when there is none. Order matters: the encrypted copy wins; a plain `token` that is
   * still around next to a good encrypted one is a leftover and is deleted; a plain-only token is migrated.
   */
  fun read(slots: Slots, sealer: Sealer): Read? {
    val blob = slots.readSealed()
    if (blob != null) {
      val token = sealer.open(blob)
      if (!token.isNullOrBlank()) {
        if (slots.readPlain() != null) slots.removePlain()
        return Read(token, Source.Sealed)
      }
      // Unreadable (restored backup on another phone, key reset): never keep a blob nobody can open.
      slots.removeSealed()
    }
    val plain = slots.readPlain() ?: return null
    if (plain.isBlank()) {
      slots.removePlain()
      return null
    }
    return try {
      val sealed = sealer.seal(plain)
      // Prove the blob opens to the same token BEFORE the plain copy is deleted: a bad write must not cost the pairing.
      if (sealer.open(sealed) != plain) throw GeneralSecurityException("sealed token does not round-trip")
      slots.putSealedDropPlain(sealed)
      Read(plain, Source.Migrated)
    } catch (e: Exception) {
      Read(plain, Source.PlainKept)
    }
  }

  /** Stores a (new) token encrypted and makes sure no plain copy is left. Throws if it cannot encrypt: never falls back to plain. */
  fun write(slots: Slots, sealer: Sealer, token: String) {
    slots.putSealedDropPlain(sealer.seal(token))
  }

  fun clear(slots: Slots) {
    slots.removePlain()
    slots.removeSealed()
  }

  // --- AES-256-GCM framing, independent of where the key comes from ----------------------------------

  private const val TAG_BITS = 128
  private const val IV_BYTES = 12
  private val AAD = "hermes-phone/bridge-token/v1".toByteArray(Charsets.UTF_8)

  // Hex, not Base64: java.util.Base64 needs API 26 and android.util.Base64 does not exist on a JVM.
  internal fun toHex(b: ByteArray): String {
    val sb = StringBuilder(b.size * 2)
    for (x in b) sb.append("%02x".format(x.toInt() and 0xff))
    return sb.toString()
  }

  internal fun fromHex(s: String): ByteArray {
    require(s.length % 2 == 0) { "odd hex length" }
    return ByteArray(s.length / 2) { s.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
  }

  /** [key] is asked for on every call: the Android Keystore key is created lazily and may have to be re-created. */
  class AesGcmSealer(private val key: () -> SecretKey) : Sealer {
    override fun seal(plain: String): String {
      val c = Cipher.getInstance("AES/GCM/NoPadding")
      c.init(Cipher.ENCRYPT_MODE, key()) // the Keystore insists on generating the IV itself
      c.updateAAD(AAD)
      val ct = c.doFinal(plain.toByteArray(Charsets.UTF_8))
      val iv = c.iv
      require(iv.size == IV_BYTES) { "unexpected IV length ${iv.size}" }
      return toHex(iv + ct)
    }

    override fun open(blob: String): String? = try {
      val raw = fromHex(blob)
      if (raw.size <= IV_BYTES) null
      else {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, raw.copyOfRange(0, IV_BYTES)))
        c.updateAAD(AAD)
        String(c.doFinal(raw, IV_BYTES, raw.size - IV_BYTES), Charsets.UTF_8)
      }
    } catch (e: Exception) {
      null
    }
  }
}
