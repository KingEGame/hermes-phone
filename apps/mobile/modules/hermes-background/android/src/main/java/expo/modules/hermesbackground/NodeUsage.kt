package expo.modules.hermesbackground

import android.app.AppOpsManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Process
import android.provider.Settings

/**
 * Usage stats for the Mate node (MATE-A4): how long the screen was on, how often the foreground app changed, the
 * longest stretch in ONE app — as three numbers for a window. The aggregation is [aggregate] (pure, tested on a JVM);
 * this file only asks Android for the events. Package names are read to tell apps apart and are never stored, never
 * logged and never leave this function.
 */
object NodeUsage {
  /** `granted` iff the owner enabled usage access for this app on Android's own page. */
  fun access(context: Context): String = try {
    val ops = context.getSystemService(Context.APP_OPS_SERVICE) as? AppOpsManager
    if (ops == null || context.getSystemService(Context.USAGE_STATS_SERVICE) == null) {
      "unavailable"
    } else {
      val uid = Process.myUid()
      val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        ops.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, uid, context.packageName)
      } else {
        @Suppress("DEPRECATION")
        ops.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, uid, context.packageName)
      }
      val granted = if (mode == AppOpsManager.MODE_DEFAULT) {
        context.checkCallingOrSelfPermission(android.Manifest.permission.PACKAGE_USAGE_STATS) == PackageManager.PERMISSION_GRANTED
      } else {
        mode == AppOpsManager.MODE_ALLOWED
      }
      if (granted) "granted" else "denied"
    }
  } catch (e: Exception) {
    "unavailable"
  }

  fun openSettings(context: Context): Boolean = try {
    context.startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    true
  } catch (e: Exception) {
    false
  }

  /** The last [windowMin] minutes (clamped to 1..180) as `{windowMin, screenOnMin, switches, longestFocusMin}`; null without access. */
  fun query(context: Context, windowMin: Double): Map<String, Any>? {
    if (access(context) != "granted") return null
    val minutes = (if (windowMin.isNaN()) 1.0 else windowMin).coerceIn(1.0, 180.0).toInt()
    return try {
      val usm = context.getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager ?: return null
      val end = System.currentTimeMillis()
      val start = end - minutes * 60_000L
      val events = ArrayList<UsageEv>()
      val raw = usm.queryEvents(start, end)
      val e = UsageEvents.Event()
      while (raw.hasNextEvent()) {
        raw.getNextEvent(e)
        val type = when (e.eventType) {
          UsageEvents.Event.ACTIVITY_RESUMED -> UsageEvType.FOREGROUND
          UsageEvents.Event.ACTIVITY_PAUSED -> UsageEvType.BACKGROUND
          UsageEvents.Event.SCREEN_INTERACTIVE -> UsageEvType.SCREEN_ON
          UsageEvents.Event.SCREEN_NON_INTERACTIVE -> UsageEvType.SCREEN_OFF
          else -> continue
        }
        events.add(UsageEv(type, e.timeStamp, e.packageName ?: ""))
      }
      val a = aggregate(events, start, end)
      mapOf(
        "windowMin" to minutes,
        "screenOnMin" to a.screenOnMin,
        "switches" to a.switches,
        "longestFocusMin" to a.longestFocusMin,
      )
    } catch (e: Exception) {
      null
    }
  }
}
