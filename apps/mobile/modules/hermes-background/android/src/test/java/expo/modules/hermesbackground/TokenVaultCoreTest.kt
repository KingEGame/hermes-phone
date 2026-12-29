package expo.modules.hermesbackground

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/** Mate checklist §6 row 12: the bridge token is stored encrypted and the old plain value is migrated, not lost. */
class TokenVaultCoreTest {
  private class MapSlots(var plain: String? = null, var sealed: String? = null) : TokenVaultCore.Slots {
    var atomicWrites = 0
    override fun readPlain() = plain
    override fun readSealed() = sealed
    override fun putSealedDropPlain(blob: String) {
      sealed = blob
      plain = null
      atomicWrites++
    }
    override fun removePlain() { plain = null }
    override fun removeSealed() { sealed = null }
  }

  private fun newKey(): SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
  private fun sealer(key: SecretKey = newKey()) = TokenVaultCore.AesGcmSealer { key }

  private val token = "tok-ABCDEF0123456789-secret-value"

  @Test fun migratesPlainTokenAndRemovesThePlainKey() {
    val slots = MapSlots(plain = token)
    val r = TokenVaultCore.read(slots, sealer())
    assertNotNull(r)
    assertEquals(token, r!!.token)
    assertSame(TokenVaultCore.Source.Migrated, r.source)
    assertNull("plain key must be gone", slots.plain)
    assertNotNull(slots.sealed)
    assertFalse("blob is not the token", slots.sealed!!.contains(token))
    assertEquals("one atomic commit", 1, slots.atomicWrites)
  }

  @Test fun secondReadComesFromTheEncryptedStoreOnly() {
    val s = sealer()
    val slots = MapSlots(plain = token)
    TokenVaultCore.read(slots, s)
    val r = TokenVaultCore.read(slots, s)!!
    assertEquals(token, r.token)
    assertSame(TokenVaultCore.Source.Sealed, r.source)
    assertEquals(1, slots.atomicWrites)
  }

  @Test fun leftoverPlainNextToGoodSealedIsDeleted() {
    val s = sealer()
    val slots = MapSlots()
    TokenVaultCore.write(slots, s, token)
    slots.plain = "stale-old-token"
    val r = TokenVaultCore.read(slots, s)!!
    assertEquals("the encrypted copy wins", token, r.token)
    assertNull(slots.plain)
  }

  @Test fun nothingStoredMeansNoToken() {
    assertNull(TokenVaultCore.read(MapSlots(), sealer()))
  }

  @Test fun blankPlainTokenIsDroppedNotMigrated() {
    val slots = MapSlots(plain = "  ")
    assertNull(TokenVaultCore.read(slots, sealer()))
    assertNull(slots.plain)
    assertNull(slots.sealed)
  }

  @Test fun writeStoresEncryptedAndDropsAnyPlainCopy() {
    val s = sealer()
    val slots = MapSlots(plain = "old")
    TokenVaultCore.write(slots, s, token)
    assertNull(slots.plain)
    assertFalse(slots.sealed!!.contains(token))
    assertEquals(token, TokenVaultCore.read(slots, s)!!.token)
  }

  @Test fun encryptionFailureDuringMigrationKeepsThePairing() {
    val broken = object : TokenVaultCore.Sealer {
      override fun seal(plain: String): String = throw java.security.GeneralSecurityException("keystore down")
      override fun open(blob: String): String? = null
    }
    val slots = MapSlots(plain = token)
    val r = TokenVaultCore.read(slots, broken)!!
    assertEquals(token, r.token)
    assertSame(TokenVaultCore.Source.PlainKept, r.source)
    assertEquals("plain kept so the next read can retry", token, slots.plain)
    // ...and the retry works once the Keystore is back.
    val again = TokenVaultCore.read(slots, sealer())!!
    assertSame(TokenVaultCore.Source.Migrated, again.source)
    assertNull(slots.plain)
  }

  @Test fun plainIsNotDeletedWhenTheBlobDoesNotRoundTrip() {
    val lying = object : TokenVaultCore.Sealer {
      override fun seal(plain: String) = "00ff"
      override fun open(blob: String): String? = "something else"
    }
    val slots = MapSlots(plain = token)
    val r = TokenVaultCore.read(slots, lying)!!
    assertSame(TokenVaultCore.Source.PlainKept, r.source)
    assertEquals(token, slots.plain)
    assertNull(slots.sealed)
  }

  @Test fun writeNeverFallsBackToPlain() {
    val broken = object : TokenVaultCore.Sealer {
      override fun seal(plain: String): String = throw java.security.GeneralSecurityException("keystore down")
      override fun open(blob: String): String? = null
    }
    val slots = MapSlots()
    try {
      TokenVaultCore.write(slots, broken, token)
      fail("must throw")
    } catch (e: java.security.GeneralSecurityException) {
      // expected
    }
    assertNull(slots.plain)
    assertNull(slots.sealed)
  }

  @Test fun sealedBlobWithALostKeyIsDiscardedAndFallsBackToPlainIfAny() {
    val slots = MapSlots()
    TokenVaultCore.write(slots, sealer(), token)            // sealed with key A
    assertNull(TokenVaultCore.read(slots, sealer()))         // key B cannot open it
    assertNull("an unreadable blob is not kept", slots.sealed)
    slots.sealed = "zz-not-hex"
    slots.plain = token
    val r = TokenVaultCore.read(slots, sealer())!!           // garbage blob + plain token: migrate the plain one
    assertEquals(token, r.token)
    assertSame(TokenVaultCore.Source.Migrated, r.source)
  }

  @Test fun clearRemovesBothForms() {
    val slots = MapSlots(plain = "a", sealed = "b")
    TokenVaultCore.clear(slots)
    assertNull(slots.plain)
    assertNull(slots.sealed)
  }

  @Test fun gcmUsesAFreshIvAndDetectsTampering() {
    val s = sealer()
    val a = s.seal(token)
    val b = s.seal(token)
    assertNotEquals("random IV per seal", a, b)
    assertEquals(token, s.open(a))
    // flip one ciphertext nibble: the GCM tag must reject it
    val i = a.length - 3
    val tampered = a.substring(0, i) + (if (a[i] == '0') '1' else '0') + a.substring(i + 1)
    assertNull(s.open(tampered))
    assertNull(s.open(""))
    assertNull(s.open("0011"))
    assertTrue(a.length > 24 + 32)
  }
}
