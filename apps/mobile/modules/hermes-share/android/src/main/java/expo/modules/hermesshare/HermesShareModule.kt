package expo.modules.hermesshare

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Log
import android.webkit.MimeTypeMap
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors

/**
 * «Поделиться в Hermes»: the Android share sheet hands us an ACTION_SEND intent.
 *
 * Two delivery paths, one payload shape:
 *  - cold start — the share is the activity's launch intent, read once by `getInitialShare()`;
 *  - warm app — `singleTask` delivers it to `onNewIntent`, forwarded here by expo-modules-core and
 *    emitted as `onShare`.
 *
 * Files are copied into the app cache immediately: the sender's `content://` grant is tied to the
 * activity that received it, so a URI kept for later (outbox retry, app restart) would be dead.
 * Copying happens on a worker thread — a 10 MB photo must never block the UI — while text-only
 * shares are just a few string reads.
 */
class HermesShareModule : Module() {
  private val io = Executors.newSingleThreadExecutor()
  private val lock = Any()

  /** A share that arrived before JS subscribed (backgrounded app, slow bundle): handed over once. */
  private var pending: Map<String, Any?>? = null

  /** The intent we already turned into a payload — never deliver the same share twice. */
  private var consumed: Intent? = null

  private val context: Context?
    get() = appContext.reactContext

  private fun emit(event: String, body: Map<String, Any?>) = sendEvent(event, body)

  /** True exactly once per SEND intent; also tells us the intent is worth parsing at all. */
  private fun claim(intent: Intent?): Boolean = synchronized(lock) {
    if (intent == null || intent === consumed) return false
    val action = intent.action
    if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return false
    consumed = intent
    true
  }

  /** The intent of a share that launched the app, or a warm share JS has not seen yet. */
  private fun initialShare(): Map<String, Any?>? {
    val ctx = context ?: return null
    synchronized(lock) {
      pending?.let {
        pending = null
        return it
      }
    }
    val intent = appContext.currentActivity?.intent ?: return null
    if (!claim(intent)) return null
    return buildPayload(ctx, intent)
  }

  private fun buildPayload(ctx: Context, intent: Intent): Map<String, Any?>? {
    val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.trim().orEmpty()
    val subject = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()?.trim().orEmpty()
    val files = streamUris(intent).mapIndexedNotNull { i, uri -> copyToCache(ctx, uri, i) }
    if (text.isEmpty() && subject.isEmpty() && files.isEmpty()) return null
    return mapOf(
      "id" to UUID.randomUUID().toString(),
      "text" to text,
      "subject" to subject,
      "files" to files,
      "receivedAt" to System.currentTimeMillis(),
    )
  }

  /** EXTRA_STREAM (one Uri or a list) plus ClipData, de-duplicated — senders use both. */
  private fun streamUris(intent: Intent): List<Uri> {
    val out = mutableListOf<Uri>()
    intent.clipData?.let { clip ->
      for (i in 0 until clip.itemCount) clip.getItemAt(i)?.uri?.let { out.add(it) }
    }
    when (val extra = intent.extras?.get(Intent.EXTRA_STREAM)) {
      is Uri -> out.add(extra)
      is ArrayList<*> -> for (item in extra) if (item is Uri) out.add(item)
    }
    return out.distinctBy { it.toString() }
  }

  private fun copyToCache(ctx: Context, uri: Uri, index: Int): Map<String, Any?>? {
    return try {
      val resolver = ctx.contentResolver
      val mime = resolver.getType(uri)?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
      var name = displayName(ctx, uri)?.trim()?.takeIf { it.isNotEmpty() } ?: "shared_$index"
      if (!name.contains('.')) {
        MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)?.let { name = "$name.$it" }
      }
      val dir = File(ctx.cacheDir, "share").apply { mkdirs() }
      prune(dir)
      val safe = name.replace(Regex("[^\\p{L}\\p{N}._-]"), "_").takeLast(80)
      val target = File(dir, "${System.currentTimeMillis()}_$index$safe")
      // Resolve the stream here, on the worker thread: grants are checked at open time.
      val input = resolver.openInputStream(uri) ?: return null
      input.use { source -> target.outputStream().use { sink -> source.copyTo(sink) } }
      mapOf(
        "uri" to Uri.fromFile(target).toString(),
        "name" to name,
        "mime" to mime,
        "size" to target.length(),
      )
    } catch (e: Exception) {
      Log.w("HermesShare", "cannot read shared file $uri", e)
      null
    }
  }

  private fun displayName(ctx: Context, uri: Uri): String? = try {
    ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
      if (c.moveToFirst()) {
        val col = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        if (col >= 0) c.getString(col) else null
      } else null
    }
  } catch (_: Exception) {
    null
  }

  /** Cache files are only needed until the message is out; drop yesterday's copies. */
  private fun prune(dir: File) {
    val cut = System.currentTimeMillis() - 24L * 60 * 60 * 1000
    dir.listFiles()?.forEach { f -> if (f.lastModified() < cut) f.delete() }
  }

  override fun definition() = ModuleDefinition {
    Name("HermesShare")

    // Files are read from disk, so this is an AsyncFunction: Expo runs it off the JS thread.
    AsyncFunction("getInitialShare") { initialShare() as Any? }

    // The screen is done with the share (sent or dismissed) — never hand this payload out again
    // after a JS reload.
    Function("dismiss") {
      synchronized(lock) { pending = null }
    }

    OnNewIntent { intent ->
      val ctx = context ?: return@OnNewIntent
      if (!claim(intent)) return@OnNewIntent
      io.execute {
        val payload = buildPayload(ctx, intent) ?: return@execute
        synchronized(lock) { pending = payload }
        emit("onShare", payload)
      }
    }

    Events("onShare")
  }
}
