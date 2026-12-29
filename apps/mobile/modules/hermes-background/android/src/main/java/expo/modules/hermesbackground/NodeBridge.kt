package expo.modules.hermesbackground

import android.app.KeyguardManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject

/**
 * The native half of the Mate node channel (Phase 1): what the phone reports about itself and the
 * notifications with answer buttons. The channel itself (socket, outbox, protocol) is JS in
 * `src/node/`; nothing here opens a socket, and there is no microphone or camera code.
 *
 * - [status]: battery, thermal state, screen, lock, network, device — read-only system state that
 *   needs no runtime permission (sticky battery broadcast, PowerManager, ConnectivityManager).
 * - [notify] / [cancel]: a heads-up card for a `cmd.owner.ask|tell`. Taps on an option go to
 *   [NodeAnswerReceiver], which stores the answer in app-private storage and pokes JS; JS drains
 *   [takeAnswers] and writes the answer to the node outbox. So a tap is never lost when JS is busy.
 */
internal object NodeBridge {
  private const val TAG = "HermesNode"
  private const val FILE = "hermes_node"
  private const val CH_NODE = "hermes_node_messages"
  private const val ANSWERS = "answers"
  private const val ANSWERS_MAX = 50
  /** Android shows at most three actions on a card; the rest of the options live on the in-app card. */
  private const val MAX_ACTIONS = 3

  /** Set by the module while JS is alive; called (from any thread) when an answer was stored. */
  @Volatile var answerListener: (() -> Unit)? = null

  // status ----------------------------------------------------------------------------------------
  fun status(ctx: Context): Map<String, Any?> {
    val out = HashMap<String, Any?>()
    try {
      battery(ctx)?.let { out["battery"] = it }
    } catch (e: Exception) {
      Log.w(TAG, "battery: ${e.message}")
    }
    try {
      val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager
      if (pm != null) {
        out["screenOn"] = pm.isInteractive
        if (Build.VERSION.SDK_INT >= 29) out["thermalStatus"] = thermalName(pm.currentThermalStatus)
      }
    } catch (e: Exception) {
      Log.w(TAG, "power: ${e.message}")
    }
    try {
      val km = ctx.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
      if (km != null) out["locked"] = km.isDeviceLocked
    } catch (e: Exception) {
      Log.w(TAG, "keyguard: ${e.message}")
    }
    try {
      network(ctx)?.let { out["net"] = it }
    } catch (e: Exception) {
      Log.w(TAG, "network: ${e.message}")
    }
    out["device"] = mapOf(
      "model" to Build.MODEL,
      "os" to "Android ${Build.VERSION.RELEASE}",
      "patch" to if (Build.VERSION.SDK_INT >= 23) Build.VERSION.SECURITY_PATCH else null,
    )
    out["sinceBootS"] = SystemClock.elapsedRealtime() / 1000.0
    return out
  }

  private fun battery(ctx: Context): Map<String, Any?>? {
    // A sticky broadcast: registering with a null receiver just returns the last value.
    val i = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) ?: return null
    val level = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
    val scale = i.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
    if (level < 0 || scale <= 0) return null
    val status = i.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
    val plugged = i.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)
    val temp = i.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Int.MIN_VALUE)
    return mapOf(
      "pct" to level * 100.0 / scale,
      "charging" to (status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL),
      "plugged" to pluggedName(plugged),
      // EXTRA_TEMPERATURE is tenths of a degree Celsius.
      "tempC" to if (temp == Int.MIN_VALUE) null else temp / 10.0,
      "health" to healthName(i.getIntExtra(BatteryManager.EXTRA_HEALTH, 0)),
    )
  }

  private fun pluggedName(p: Int): String? = when {
    p and BatteryManager.BATTERY_PLUGGED_AC != 0 -> "ac"
    p and BatteryManager.BATTERY_PLUGGED_USB != 0 -> "usb"
    p and BatteryManager.BATTERY_PLUGGED_WIRELESS != 0 -> "wireless"
    else -> null
  }

  private fun healthName(h: Int): String = when (h) {
    BatteryManager.BATTERY_HEALTH_GOOD -> "good"
    BatteryManager.BATTERY_HEALTH_OVERHEAT -> "overheat"
    BatteryManager.BATTERY_HEALTH_DEAD -> "dead"
    BatteryManager.BATTERY_HEALTH_OVER_VOLTAGE -> "over_voltage"
    BatteryManager.BATTERY_HEALTH_COLD -> "cold"
    else -> "unknown"
  }

  private fun thermalName(s: Int): String = when (s) {
    PowerManager.THERMAL_STATUS_NONE -> "none"
    PowerManager.THERMAL_STATUS_LIGHT -> "light"
    PowerManager.THERMAL_STATUS_MODERATE -> "moderate"
    PowerManager.THERMAL_STATUS_SEVERE -> "severe"
    PowerManager.THERMAL_STATUS_CRITICAL -> "critical"
    PowerManager.THERMAL_STATUS_EMERGENCY -> "emergency"
    PowerManager.THERMAL_STATUS_SHUTDOWN -> "shutdown"
    else -> "unknown"
  }

  private fun network(ctx: Context): Map<String, Any?>? {
    val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return null
    val caps = cm.getNetworkCapabilities(cm.activeNetwork ?: return mapOf("type" to "none")) ?: return mapOf("type" to "none")
    val type = when {
      caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
      caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
      caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
      caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"
      else -> "other"
    }
    var rssi: Int? = null
    if (type == "wifi") {
      try {
        val wm = ctx.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
        @Suppress("DEPRECATION")
        val r = wm?.connectionInfo?.rssi
        // -127 is "unknown"; the SSID is never read (it would need the location permission).
        if (r != null && r > -127) rssi = r
      } catch (e: SecurityException) {
        Log.w(TAG, "wifi rssi: ${e.message}")
      }
    }
    return mapOf("type" to type, "rssiDbm" to rssi)
  }

  // why the app started ---------------------------------------------------------------------------
  fun noteStart(ctx: Context, action: String?) {
    val reason = when (action) {
      Intent.ACTION_BOOT_COMPLETED -> "boot"
      Intent.ACTION_MY_PACKAGE_REPLACED -> "update"
      else -> return
    }
    ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putString("start_reason", reason).apply()
  }

  /** `boot` / `update` once after such a start, `unknown` otherwise (a user launch looks like a crash restart). */
  fun takeStartReason(ctx: Context): String {
    val p = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)
    val r = p.getString("start_reason", null) ?: return "unknown"
    p.edit().remove("start_reason").apply()
    return r
  }

  // notifications ---------------------------------------------------------------------------------
  fun notificationId(key: String): Int = 0x6e0de000 xor key.hashCode()

  private fun ensureChannel(ctx: Context) {
    if (Build.VERSION.SDK_INT < 26) return
    val nm = ctx.getSystemService(NotificationManager::class.java)
    nm.createNotificationChannel(NotificationChannel(CH_NODE, "Mate node messages", NotificationManager.IMPORTANCE_HIGH))
  }

  private fun locked(ctx: Context): Boolean = try {
    (ctx.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager)?.isDeviceLocked == true
  } catch (e: Exception) {
    false
  }

  /**
   * A card for one message. `key` is the question id (asks) or the frame id (tells): posting again with the
   * same key replaces the card, which is what a re-sent ask must do. The text and the option buttons are
   * shown only when the user allowed previews and the phone is not locked behind an app lock (same rule as
   * reply cards); otherwise it is a neutral card that opens the app, where the in-app card has the buttons.
   */
  fun notify(ctx: Context, key: String, title: String, text: String, options: List<String>, urgent: Boolean, expiresInMs: Long) {
    if (Build.VERSION.SDK_INT >= 33 &&
      ContextCompat.checkSelfPermission(ctx, android.Manifest.permission.POST_NOTIFICATIONS) !=
      android.content.pm.PackageManager.PERMISSION_GRANTED) return
    ensureChannel(ctx)
    val privacy = BridgePrefs.privacy(ctx)
    val show = privacy.notifyPreview && !(privacy.lockOn && locked(ctx))
    val id = notificationId(key)
    val launch = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)
    val open = launch?.let {
      PendingIntent.getActivity(ctx, id, it, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }
    val builder = NotificationCompat.Builder(ctx, CH_NODE)
      .setSmallIcon(R.drawable.ic_hermes_notification)
      .setContentTitle(if (show) title else "Mate")
      .setContentText(if (show) text else if (options.isEmpty()) "Mate has a message" else "Mate asks a question")
      .setCategory(NotificationCompat.CATEGORY_MESSAGE)
      .setPriority(if (urgent) NotificationCompat.PRIORITY_MAX else NotificationCompat.PRIORITY_HIGH)
      .setAutoCancel(true)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setContentIntent(open)
    if (show) builder.setStyle(NotificationCompat.BigTextStyle().bigText(text))
    if (expiresInMs > 0) builder.setTimeoutAfter(expiresInMs)
    if (show) {
      for (option in options.take(MAX_ACTIONS)) {
        builder.addAction(NotificationCompat.Action(R.drawable.ic_hermes_notification, option,
          NodeAnswerReceiver.pendingAnswer(ctx, key, option, id)))
      }
    }
    try {
      NotificationManagerCompat.from(ctx).notify(id, builder.build())
    } catch (e: SecurityException) {
      Log.w(TAG, "notify: ${e.message}")
    }
  }

  fun cancel(ctx: Context, key: String) {
    try {
      NotificationManagerCompat.from(ctx).cancel(notificationId(key))
    } catch (e: SecurityException) {
      Log.w(TAG, "cancel: ${e.message}")
    }
  }

  // answers tapped on a card ----------------------------------------------------------------------
  @Synchronized
  fun pushAnswer(ctx: Context, questionId: String, choice: String) {
    val p = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)
    val arr = try {
      JSONArray(p.getString(ANSWERS, "[]"))
    } catch (e: Exception) {
      JSONArray()
    }
    arr.put(JSONObject().put("questionId", questionId).put("choice", choice))
    // Keep the newest few: a card lives 20 minutes, so more than this are stale anyway.
    val trimmed = JSONArray()
    for (i in maxOf(0, arr.length() - ANSWERS_MAX) until arr.length()) trimmed.put(arr.get(i))
    p.edit().putString(ANSWERS, trimmed.toString()).apply()
    answerListener?.invoke()
  }

  /** Everything tapped since the last call, oldest first; the store is emptied. */
  @Synchronized
  fun takeAnswers(ctx: Context): List<Map<String, Any?>> {
    val p = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)
    val raw = p.getString(ANSWERS, null) ?: return emptyList()
    p.edit().remove(ANSWERS).apply()
    val out = ArrayList<Map<String, Any?>>()
    try {
      val arr = JSONArray(raw)
      for (i in 0 until arr.length()) {
        val o = arr.getJSONObject(i)
        out.add(mapOf("questionId" to o.getString("questionId"), "choice" to o.getString("choice")))
      }
    } catch (e: Exception) {
      Log.w(TAG, "answers unreadable: ${e.message}")
    }
    return out
  }
}
