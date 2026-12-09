package expo.modules.hermesbackground

import java.io.ByteArrayOutputStream
import java.security.MessageDigest

/**
 * The pure part of the upload resume after a reboot (FIX-126b). No Android in it, so the JVM tests cover it.
 *
 * The `const val` lines are the contract with `src/bridge/outboxContract.ts`: its test reads them, so keep the form
 * `const val NAME = "value"` and `val RESUMABLE_STATES = listOf(...)`, `const val CHUNK = a * b * c`.
 */
internal object OutboxResumeCore {
  /** expo-sqlite keeps `openDatabaseAsync(name)` under `<app files>/SQLite/<name>`. */
  const val DB_DIR = "SQLite"
  const val DB_NAME = "outbox.db"
  const val TABLE = "outbox"
  /** Rows still to send: queued, interrupted mid-upload, failed (retried). */
  val RESUMABLE_STATES = listOf("queued", "uploading", "failed")
  /** One PATCH body, the same cut as the JS queue (4 MiB). */
  const val CHUNK = 4 * 1024 * 1024
  const val WORK_NAME = "hermes-outbox-resume"
  /** Runs that could not reach the PC before the resume gives up until the next boot or app update. */
  const val MAX_RUN_ATTEMPTS = 12

  /** End of the chunk that starts at [offset] (never past [size]). */
  fun chunkEnd(offset: Long, size: Long): Long = minOf(offset + CHUNK, size)

  /** A stored path: expo-audio keeps `file://…` URIs, percent-encoded. */
  fun filePath(stored: String): String {
    val raw = if (stored.startsWith("file://")) stored.substring("file://".length) else stored
    return percentDecode(raw)
  }

  fun percentDecode(s: String): String {
    if (!s.contains('%')) return s
    val out = ByteArrayOutputStream()
    var i = 0
    while (i < s.length) {
      val c = s[i]
      val hex = if (c == '%' && i + 2 < s.length) s.substring(i + 1, i + 3).toIntOrNull(16) else null
      if (hex != null) {
        out.write(hex)
        i += 3
      } else {
        out.write(c.toString().toByteArray(Charsets.UTF_8))
        i++
      }
    }
    return out.toString(Charsets.UTF_8.name())
  }

  fun sha256Hex(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes)
      .joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }

  /** Body of `POST /v1/uploads`, as `TusClient.create` sends it with `kind: 'audio'`. */
  fun createBody(sha256: String, size: Long, recordingId: String, startedAtSec: Long): String =
    "{\"sha256\":\"${jsonEscape(sha256)}\",\"size\":$size,\"recordingId\":\"${jsonEscape(recordingId)}\"," +
      "\"kind\":\"audio\",\"startedAt\":$startedAtSec}"

  fun jsonEscape(s: String): String = buildString {
    for (c in s) {
      when {
        c == '"' -> append("\\\"")
        c == '\\' -> append("\\\\")
        c < ' ' -> append(String.format("\\u%04x", c.code))
        else -> append(c)
      }
    }
  }

  /** What the upload loop needs from the network and the disk. */
  interface Io {
    /** The server's current offset (tus HEAD). */
    fun head(): Long
    fun readChunk(offset: Long, length: Int): ByteArray
    fun patch(bytes: ByteArray, offset: Long, chunkSha256: String)
    /** Persist the confirmed offset so a crash resumes from here. */
    fun saveOffset(offset: Long)
  }

  /**
   * Sends `[startOffset, size)`; the same loop as `uploadFrom` in `src/bridge/uploadLoop.ts`. The server's offset is the
   * truth: before every chunk after the first the server is asked, and the chunk is read from ITS offset.
   */
  fun uploadFrom(startOffset: Long, size: Long, io: Io): Long {
    var offset = startOffset
    while (offset < size) {
      if (offset > 0) {
        val server = io.head()
        if (server != offset) {
          offset = server
          io.saveOffset(offset)
          if (offset >= size) break
        }
      }
      val end = chunkEnd(offset, size)
      val bytes = io.readChunk(offset, (end - offset).toInt())
      io.patch(bytes, offset, sha256Hex(bytes))
      offset = end
      io.saveOffset(offset)
    }
    return offset
  }
}
