package expo.modules.hermesbackground

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationManagerCompat
import android.app.Notification

/**
 * What other apps' notifications are there, as a COUNT source (MATE-A4). The PC only ever learns «how many, from which
 * app label»; this file hands JS a posted/removed stream of `{key, app}` and nothing else.
 *
 * HARD PRIVACY RULE (a static test greps this file and its service): the only things read from a notification are the
 * posting package name, the system key, the ongoing flag and the flag bits. No title, no text, no ticker, no icon, no
 * views, no buttons, no intent: not read, not copied, not logged. Nothing here is ever logged. The key is opaque and
 * JS never forwards it; the app label is the package's display name (the last package segment when it has none).
 *
 * While not active ([setActive] false, the default) nothing is emitted and nothing is kept except the connected
 * service handle; turning it off drops even that stream. Skipped natively and never emitted: this app's own
 * notifications, ongoing ones, group summaries and foreground-service ones.
 */
object NodeNotifications {
  /** Set by the module while a JS runtime listens. */
  @Volatile var onEvent: ((Map<String, Any?>) -> Unit)? = null

  @Volatile private var active = false
  @Volatile private var connected: NodeNotificationListener? = null

  private const val MAX_SNAPSHOT = 200

  /** `granted` iff the owner enabled this app on Android's notification-access page. */
  fun access(context: Context): String = try {
    if (NotificationManagerCompat.getEnabledListenerPackages(context).contains(context.packageName)) "granted" else "denied"
  } catch (e: Exception) {
    "unavailable"
  }

  /** Opens Android's own page (the grant is the owner's, never ours). */
  fun openSettings(context: Context): Boolean = try {
    context.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    true
  } catch (e: Exception) {
    false
  }

  /** On: one snapshot of what is there now (now, or when the listener connects), then posted/removed. Off: silence. */
  fun setActive(context: Context, on: Boolean) {
    active = on
    if (!on) return
    val svc = connected
    if (svc != null) {
      emitSnapshot(svc)
    } else if (access(context) == "granted") {
      // Enabled but not bound (a killed process): ask the system to bind it again; onConnected then sends the snapshot.
      try {
        NotificationListenerService.requestRebind(ComponentName(context, NodeNotificationListener::class.java))
      } catch (_: Exception) {
      }
    }
  }

  /** The module's JS runtime is gone: silent and stays silent. */
  fun release() {
    active = false
    onEvent = null
  }

  internal fun onConnected(svc: NodeNotificationListener) {
    connected = svc
    if (active) emitSnapshot(svc)
  }

  internal fun onDisconnected(svc: NodeNotificationListener) {
    if (connected === svc) connected = null
  }

  internal fun onPosted(svc: NodeNotificationListener, sbn: StatusBarNotification) {
    if (!active || skip(svc, sbn)) return
    emit(mapOf("type" to "posted", "key" to sbn.key, "app" to appLabel(svc, sbn.packageName)))
  }

  internal fun onRemoved(svc: NodeNotificationListener, sbn: StatusBarNotification) {
    if (!active || skip(svc, sbn)) return
    emit(mapOf("type" to "removed", "key" to sbn.key))
  }

  private fun emitSnapshot(svc: NodeNotificationListener) {
    val items = ArrayList<Map<String, String>>()
    try {
      for (sbn in svc.activeNotifications ?: emptyArray()) {
        if (items.size >= MAX_SNAPSHOT) break
        if (skip(svc, sbn)) continue
        items.add(mapOf("key" to sbn.key, "app" to appLabel(svc, sbn.packageName)))
      }
    } catch (e: Exception) {
      // not bound (any more) or refused: an empty snapshot is the honest answer
    }
    emit(mapOf("type" to "snapshot", "items" to items))
  }

  /** Own, ongoing, group summary, foreground service: never counted. */
  private fun skip(svc: NodeNotificationListener, sbn: StatusBarNotification): Boolean {
    if (sbn.packageName == svc.packageName) return true
    if (sbn.isOngoing) return true
    val flags = sbn.notification.flags
    return (flags and Notification.FLAG_GROUP_SUMMARY) != 0 || (flags and Notification.FLAG_FOREGROUND_SERVICE) != 0
  }

  private fun appLabel(context: Context, pkg: String): String {
    val fallback = pkg.substringAfterLast('.').ifEmpty { pkg }
    return try {
      val pm = context.packageManager
      pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString().ifBlank { fallback }
    } catch (e: Exception) {
      fallback
    }
  }

  private fun emit(body: Map<String, Any?>) {
    try {
      onEvent?.invoke(body)
    } catch (_: Exception) {
    }
  }
}
