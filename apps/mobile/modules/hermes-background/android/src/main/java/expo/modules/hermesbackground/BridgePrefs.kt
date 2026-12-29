package expo.modules.hermesbackground

import android.content.Context
import android.util.Log
import org.json.JSONObject

/** Service config in app-private storage (the service must reconnect after reboot without the JS side). */
internal object BridgePrefs {
  private const val FILE = "hermes_background"
  private const val TAG = "HermesBackground"
  /** sessionId → last message id already shown as a notification. */
  private const val NOTIFIED = "notified"
  private const val NOTIFIED_MAX = 100

  data class Config(val urls: List<String>, val token: String, val pcName: String, val certFingerprint: String = "")

  /**
   * Privacy switches pushed from the app (`HermesBackground.setPrivacy`). Kept next to the config
   * rather than inside it: turning previews off must not look like a new PC and force a reconnect.
   */
  data class Privacy(val notifyPreview: Boolean, val lockOpen: Boolean, val lockSend: Boolean) {
    /** Any lock on the app itself: what hides a preview while the device is locked. */
    val lockOn: Boolean get() = lockOpen || lockSend
  }

  fun save(ctx: Context, urls: List<String>, token: String, pcName: String, certFingerprint: String = "") {
    val p = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)
    // The token goes in Keystore-encrypted (Mate checklist §6 row 12) and the old plain `token` key is removed in the
    // same commit. If the Keystore is unusable we store NOTHING rather than a plain token: load() then returns null.
    try {
      TokenVault.write(p, token)
    } catch (e: Exception) {
      Log.e(TAG, "bridge token not saved: Keystore unavailable (${e.javaClass.simpleName})")
      return
    }
    p.edit()
      .putString("urls", urls.joinToString("\n"))
      .putString("pcName", pcName)
      .putString("certFingerprint", certFingerprint)
      .apply()
  }

  fun load(ctx: Context): Config? {
    val p = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)
    // Decrypts; a token left in plain text by builds <= 0.9.3 is moved into the encrypted store here (pairing survives the update).
    val token = TokenVault.read(p) ?: return null
    val urls = (p.getString("urls", "") ?: "").split("\n").map { it.trim() }.filter { it.isNotEmpty() }
    if (urls.isEmpty() || token.isBlank()) return null
    return Config(urls, token, p.getString("pcName", null) ?: "PC",
      p.getString("certFingerprint", "") ?: "")
  }

  /**
   * Which message was already announced per session, kept across service restarts: the socket
   * replays `session.updated` after every reconnect (and after a reboot), and a phone that buzzes
   * twice for one reply is worse than one that stays quiet.
   */
  fun loadNotified(ctx: Context): MutableMap<String, Long> {
    val raw = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getString(NOTIFIED, null) ?: return HashMap()
    val out = HashMap<String, Long>()
    try {
      val obj = JSONObject(raw)
      for (key in obj.keys()) out[key] = obj.optLong(key, 0L)
    } catch (e: Exception) {
      Log.w(TAG, "notified prefs unreadable: ${e.message}")
    }
    return out
  }

  fun saveNotified(ctx: Context, notified: Map<String, Long>) {
    // Message ids grow monotonically: keeping the newest NOTIFIED_MAX sessions is enough to
    // recognise a replay without letting the file grow for every session the phone ever saw.
    val newest = notified.entries.sortedByDescending { it.value }.take(NOTIFIED_MAX)
    val obj = JSONObject()
    for (e in newest) obj.put(e.key, e.value)
    ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putString(NOTIFIED, obj.toString()).apply()
  }

  fun clear(ctx: Context) {
    val p = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)
    TokenVault.clear(p)
    p.edit().clear().apply()
  }

  /**
   * Privacy switches. Defaults are the private ones: no previews, no locks — so a freshly installed
   * phone never shows the reply's text in the shade before the user opted in.
   */
  fun savePrivacy(ctx: Context, notifyPreview: Boolean, lockOpen: Boolean, lockSend: Boolean) {
    ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit()
      .putBoolean("notifyPreview", notifyPreview)
      .putBoolean("lockOpen", lockOpen)
      .putBoolean("lockSend", lockSend)
      .apply()
  }

  fun privacy(ctx: Context): Privacy {
    val p = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)
    return Privacy(
      notifyPreview = p.getBoolean("notifyPreview", false),
      lockOpen = p.getBoolean("lockOpen", false),
      lockSend = p.getBoolean("lockSend", false),
    )
  }
}
