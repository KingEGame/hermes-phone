package expo.modules.hermesbackground

import android.content.Context
import android.net.Uri
import android.util.Log
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Sends a plain message to an existing session on the PC — the same REST route the chat screen
 * uses (`POST /v1/sessions/{id}/messages`, see `src/bridge/client.ts`).
 *
 * Used only by notification actions, which run without the React side: «Стоп» posts `/stop` and
 * «Ответить» posts whatever the user typed. The gateway turns any text starting with `/` into a
 * command, so `/stop` really stops the running turn (it is not a special frame on the socket — the
 * bridge's WebSocket is receive-only for messages by design).
 */
internal object BridgePost {
  private const val TAG = "HermesBackground"

  @Volatile private var client: OkHttpClient? = null

  /**
   * The bridge socket client has no read timeout (a WebSocket must not be cut), so REST calls get
   * their own short deadline: an action tapped from a notification must finish or fail quickly.
   */
  private fun http(ctx: Context): OkHttpClient =
    client ?: synchronized(this) {
      client ?: TrustedTls.client(ctx)
        .newBuilder()
        .callTimeout(20, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .build()
        .also { client = it }
    }

  /** Blocking: call from a worker thread. Walks the known addresses like the socket does. */
  fun send(ctx: Context, sessionId: String, text: String): Boolean {
    val cfg = BridgePrefs.load(ctx) ?: return false
    val body = JSONObject().put("text", text).toString().toRequestBody("application/json".toMediaType())
    val path = "/v1/sessions/" + Uri.encode(sessionId) + "/messages"
    for (url in cfg.urls) {
      val request = Request.Builder()
        .url(url.trimEnd('/') + path)
        .header("Authorization", "Bearer ${cfg.token}")
        .header("Accept", "application/json")
        .post(body)
        .build()
      try {
        http(ctx).newCall(request).execute().use { res ->
          if (res.isSuccessful) return true
          Log.w(TAG, "send to $path: HTTP ${res.code}")
          if (res.code == 401) return false   // token revoked: another address will not help
        }
      } catch (e: Exception) {
        Log.w(TAG, "send to $url: ${e.message}")
      }
    }
    return false
  }
}
