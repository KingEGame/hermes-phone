package expo.modules.hermesbackground

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteException
import android.net.Uri
import android.util.Log
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.util.concurrent.TimeUnit

/** One run. `unreachable`: no PC address answered (or the link dropped) — the caller retries later. */
internal class ResumeResult(val ok: Int, val failed: Int, val unreachable: Boolean)

/** The PC answered with an error for this item (not a missing link). */
private class PcError(val code: Int, message: String) : IOException(message)

/**
 * Continues the uploads in `outbox.db` (the table `src/bridge/outbox.ts` writes) without the React side: the same
 * tus protocol, the same rows and states, the same bearer token and pinned TLS as the rest of the bridge.
 *
 * An acked file is NOT deleted here: `pruneAcked` in `outbox.ts` removes it 24 h after the ack (decision #85).
 */
internal object OutboxResume {
  private const val TAG = "HermesBackground"
  private val JSON_TYPE = "application/json".toMediaType()
  private val OCTET_TYPE = "application/octet-stream".toMediaType()

  @Volatile private var client: OkHttpClient? = null

  private fun http(ctx: Context): OkHttpClient =
    client ?: synchronized(this) {
      client ?: TrustedTls.client(ctx).newBuilder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(120, TimeUnit.SECONDS)
        .build()
        .also { client = it }
    }

  private class Row(
    val id: Long,
    val path: String,
    val sha256: String,
    val size: Long,
    val recordingId: String,
  )

  /** Raised when no address of the PC answered: the rest of the queue waits for the next run. */
  private class Unreached(message: String) : IOException(message)

  fun run(ctx: Context): ResumeResult {
    val cfg = BridgePrefs.load(ctx) ?: return ResumeResult(0, 0, false) // not paired: nothing can be sent
    val dbFile = File(ctx.filesDir, "${OutboxResumeCore.DB_DIR}/${OutboxResumeCore.DB_NAME}")
    if (!dbFile.exists()) return ResumeResult(0, 0, false) // the app never queued an upload
    val db = try {
      SQLiteDatabase.openDatabase(dbFile.path, null, SQLiteDatabase.OPEN_READWRITE)
    } catch (e: SQLiteException) {
      Log.w(TAG, "resume: cannot open the upload outbox: ${e.message}")
      return ResumeResult(0, 0, true)
    }
    var ok = 0
    var failed = 0
    var unreachable = false
    db.use { d ->
      // The JS side may hold the WAL write lock for a moment: wait for it instead of failing at once.
      d.rawQuery("PRAGMA busy_timeout = 5000", null).close()
      val rows = try {
        readRows(d)
      } catch (e: SQLiteException) {
        Log.w(TAG, "resume: outbox not readable yet: ${e.message}")
        return ResumeResult(0, 0, false)
      }
      for (row in rows) {
        try {
          if (resumeRow(ctx, cfg, d, row)) ok++ else failed++
        } catch (e: Unreached) {
          unreachable = true
          break
        } catch (e: PcError) {
          markFailed(d, row.id, e.message ?: "pc_error")
          failed++
        } catch (e: IOException) {
          // The link dropped mid-item: the row stays resumable (state uploading) and the next run continues it.
          Log.w(TAG, "resume: link lost: ${e.message}")
          unreachable = true
          break
        } catch (e: Exception) {
          markFailed(d, row.id, (e.message ?: "error").take(120))
          failed++
        }
      }
    }
    return ResumeResult(ok, failed, unreachable)
  }

  private fun readRows(d: SQLiteDatabase): List<Row> {
    val states = OutboxResumeCore.RESUMABLE_STATES.joinToString(", ") { "'$it'" }
    val out = ArrayList<Row>()
    d.rawQuery(
      "SELECT id, path, sha256, size, recording_id FROM ${OutboxResumeCore.TABLE} " +
        "WHERE state IN ($states) ORDER BY created_at ASC",
      null,
    ).use { c ->
      while (c.moveToNext()) {
        out.add(Row(c.getLong(0), c.getString(1), c.getString(2), c.getLong(3), c.getString(4)))
      }
    }
    return out
  }

  /** @return true when the item is acked. */
  private fun resumeRow(ctx: Context, cfg: BridgePrefs.Config, d: SQLiteDatabase, row: Row): Boolean {
    val file = File(OutboxResumeCore.filePath(row.path))
    if (!file.exists()) {
      markFailed(d, row.id, "file not found on disk")
      return false
    }
    val created = create(ctx, cfg, row)
    val base = created.first
    val res = created.second
    if (res.optBoolean("complete", false)) {
      markAcked(d, row.id)
      return true
    }
    val uploadId = res.getString("uploadId")
    d.execSQL(
      "UPDATE ${OutboxResumeCore.TABLE} SET state = 'uploading', upload_id = ?, attempts = attempts + 1 WHERE id = ?",
      arrayOf<Any?>(uploadId, row.id),
    )
    val io = Upload(http(ctx), base, cfg.token, uploadId, file, d, row.id)
    OutboxResumeCore.uploadFrom(res.optLong("offset", 0L), row.size, io)
    markAcked(d, row.id)
    return true
  }

  /** `POST /v1/uploads` on the first address that answers (the walk `BridgePost` uses). */
  private fun create(ctx: Context, cfg: BridgePrefs.Config, row: Row): Pair<String, JSONObject> {
    val body = OutboxResumeCore
      .createBody(row.sha256, row.size, row.recordingId, System.currentTimeMillis() / 1000)
      .toRequestBody(JSON_TYPE)
    for (base in cfg.urls) {
      val req = Request.Builder()
        .url(base.trimEnd('/') + "/v1/uploads")
        .header("Authorization", "Bearer ${cfg.token}")
        .header("Accept", "application/json")
        .post(body)
        .build()
      try {
        http(ctx).newCall(req).execute().use { res ->
          val text = res.body?.string().orEmpty()
          if (!res.isSuccessful) throw PcError(res.code, "Tus upload failed: HTTP ${res.code}")
          return base to JSONObject(text)
        }
      } catch (e: PcError) {
        throw e
      } catch (e: IOException) {
        Log.w(TAG, "resume: ${base.substringBefore("://")} unreachable: ${e.message}")
      }
    }
    throw Unreached("no PC address answered")
  }

  private fun markAcked(d: SQLiteDatabase, id: Long) {
    d.execSQL(
      "UPDATE ${OutboxResumeCore.TABLE} SET state = 'acked', acked_at = ? WHERE id = ?",
      arrayOf<Any?>(System.currentTimeMillis(), id),
    )
  }

  private fun markFailed(d: SQLiteDatabase, id: Long, error: String) {
    d.execSQL(
      "UPDATE ${OutboxResumeCore.TABLE} SET state = 'failed', last_error = ? WHERE id = ?",
      arrayOf<Any?>(error, id),
    )
  }

  /** One upload on one PC address: HEAD / PATCH with the tus headers, the offset kept in the outbox row. */
  private class Upload(
    private val http: OkHttpClient,
    base: String,
    private val token: String,
    private val uploadId: String,
    private val file: File,
    private val d: SQLiteDatabase,
    private val rowId: Long,
  ) : OutboxResumeCore.Io {
    private val url = base.trimEnd('/') + "/v1/uploads/" + Uri.encode(uploadId)

    private fun auth(b: Request.Builder): Request.Builder = b.header("Authorization", "Bearer $token")

    override fun head(): Long {
      val req = auth(Request.Builder().url(url)).head().build()
      http.newCall(req).execute().use { res ->
        if (!res.isSuccessful) throw PcError(res.code, "Tus upload failed: HTTP ${res.code}")
        return res.header("Upload-Offset")?.toLongOrNull() ?: 0L
      }
    }

    override fun readChunk(offset: Long, length: Int): ByteArray =
      RandomAccessFile(file, "r").use { raf ->
        raf.seek(offset)
        ByteArray(length).also { raf.readFully(it) }
      }

    override fun patch(bytes: ByteArray, offset: Long, chunkSha256: String) {
      val req = auth(Request.Builder().url(url))
        .header("Upload-Offset", offset.toString())
        .header("Upload-Checksum", "sha256 $chunkSha256")
        .patch(bytes.toRequestBody(OCTET_TYPE))
        .build()
      http.newCall(req).execute().use { res ->
        if (!res.isSuccessful) throw PcError(res.code, "Tus upload failed: HTTP ${res.code}")
      }
    }

    override fun saveOffset(offset: Long) {
      d.execSQL("UPDATE ${OutboxResumeCore.TABLE} SET \"offset\" = ? WHERE id = ?", arrayOf<Any?>(offset, rowId))
    }
  }
}
