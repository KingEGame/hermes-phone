package expo.modules.hermesbackground

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

/** JVM tests of the upload resume core (FIX-126b): the same cases as `src/bridge/uploadLoop.test.ts`, plus encodings. */
class OutboxResumeCoreTest {
  private val chunk = OutboxResumeCore.CHUNK.toLong()

  /** A fake server that keeps the bytes it got; every call is recorded. */
  private class FakeIo(size: Long, serverStart: Long) : OutboxResumeCore.Io {
    val file = ByteArray(size.toInt()) { (it % 251).toByte() }
    val received = ByteArray(size.toInt())
    var server = serverStart
    val calls = ArrayList<String>()
    val saved = ArrayList<Long>()

    override fun head(): Long {
      calls.add("head")
      return server
    }

    override fun readChunk(offset: Long, length: Int): ByteArray {
      calls.add("read@$offset+$length")
      return file.copyOfRange(offset.toInt(), offset.toInt() + length)
    }

    override fun patch(bytes: ByteArray, offset: Long, chunkSha256: String) {
      calls.add("patch@$offset+${bytes.size}")
      assertEquals(OutboxResumeCore.sha256Hex(bytes), chunkSha256)
      // The server only takes a chunk at its own offset.
      assertEquals("PATCH must go to the server offset", server, offset)
      bytes.copyInto(received, offset.toInt())
      server = offset + bytes.size
    }

    override fun saveOffset(offset: Long) {
      saved.add(offset)
    }
  }

  @Test
  fun chunkEndIsCappedAtTheSize() {
    assertEquals(chunk, OutboxResumeCore.chunkEnd(0, 10L * chunk))
    assertEquals(10L * chunk, OutboxResumeCore.chunkEnd(9L * chunk, 10L * chunk))
    assertEquals(9L * chunk + 5, OutboxResumeCore.chunkEnd(9L * chunk, 9L * chunk + 5))
  }

  @Test
  fun freshUploadAsksTheServerBeforeEveryChunkAfterTheFirst() {
    val size = 2 * chunk + 5
    val io = FakeIo(size, 0)
    assertEquals(size, OutboxResumeCore.uploadFrom(0, size, io))
    assertEquals(
      listOf(
        "read@0+$chunk", "patch@0+$chunk",
        "head", "read@$chunk+$chunk", "patch@$chunk+$chunk",
        "head", "read@${2 * chunk}+5", "patch@${2 * chunk}+5",
      ),
      io.calls,
    )
    assertEquals(listOf(chunk, 2 * chunk, size), io.saved)
    assertArrayEquals(io.file, io.received)
  }

  @Test
  fun afterARebootTheChunkIsReadAtTheServerOffset() {
    // The client recorded one chunk, but the server already has two: a PATCH was lost before the offset was saved.
    val size = 2 * chunk + 5
    val io = FakeIo(size, 2 * chunk)
    assertEquals(size, OutboxResumeCore.uploadFrom(chunk, size, io))
    assertEquals("head", io.calls[0])
    assertEquals("read@${2 * chunk}+5", io.calls[1])
    assertEquals(listOf(2 * chunk, size), io.saved)
    assertArrayEquals(io.file.copyOfRange(2 * chunk.toInt(), io.file.size), io.received.copyOfRange(2 * chunk.toInt(), io.file.size))
  }

  @Test
  fun aServerThatIsBehindMakesTheClientResendFromItsOffset() {
    val size = 2 * chunk + 5
    val io = FakeIo(size, 1000)
    OutboxResumeCore.uploadFrom(chunk, size, io)
    assertEquals("read@1000+$chunk", io.calls[1])
    assertArrayEquals(
      io.file.copyOfRange(1000, size.toInt()),
      io.received.copyOfRange(1000, size.toInt()),
    )
  }

  @Test
  fun aCompleteServerGetsNoPatch() {
    val size = 2 * chunk + 5
    val io = FakeIo(size, size)
    assertEquals(size, OutboxResumeCore.uploadFrom(chunk, size, io))
    assertEquals(listOf("head"), io.calls)
    assertEquals(listOf(size), io.saved)
  }

  @Test
  fun filePathDropsTheSchemeAndDecodesPercentEscapes() {
    assertEquals(
      "/data/user/0/app/cache/Recording One.m4a",
      OutboxResumeCore.filePath("file:///data/user/0/app/cache/Recording%20One.m4a"),
    )
    assertEquals("/data/x/plain.m4a", OutboxResumeCore.filePath("/data/x/plain.m4a"))
    assertEquals("/a/\u0430.m4a", OutboxResumeCore.filePath("file:///a/%D0%B0.m4a"))
    assertEquals("/a/100%.m4a", OutboxResumeCore.filePath("file:///a/100%.m4a"))
  }

  @Test
  fun sha256MatchesTheKnownDigest() {
    assertEquals(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      OutboxResumeCore.sha256Hex("abc".toByteArray()),
    )
  }

  @Test
  fun createBodyIsTheTusCreateJson() {
    assertEquals(
      "{\"sha256\":\"ab\",\"size\":12,\"recordingId\":\"rec-\\\"1\\\"\",\"kind\":\"audio\",\"startedAt\":1700000000}",
      OutboxResumeCore.createBody("ab", 12, "rec-\"1\"", 1_700_000_000L),
    )
  }

  @Test
  fun resumableStatesAreTheJsQueueStates() {
    assertEquals(listOf("queued", "uploading", "failed"), OutboxResumeCore.RESUMABLE_STATES)
  }
}
