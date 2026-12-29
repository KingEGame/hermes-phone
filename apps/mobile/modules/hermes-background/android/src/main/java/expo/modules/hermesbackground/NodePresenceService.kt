package expo.modules.hermesbackground

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat

/**
 * Foreground service of type `camera` (MP-N17): the OS-visible half of the node presence camera. It owns nothing but the
 * notification «Mate: камера» (so the owner always sees that the camera may open, in addition to the OS dot at each
 * burst); the bursts themselves are `NodePresence`. Two services, one per sensor, so each stops alone and each has its own
 * notification (spec §2.2, §6.3).
 *
 * Start rules (spec §2.2, §6.2 rules 3 and 5), the same as the microphone's:
 *  - only `NodePresence.start` starts it, and that is only called from the visible desk activity;
 *  - START_NOT_STICKY: if the OS kills it, nothing restarts it — the next resume of the activity does;
 *  - it refuses to run when the start has no fresh permit (an intent from anywhere else, a redelivered intent after a
 *    crash, a receiver) and when the app is not visible;
 *  - a refused `startForeground` is `blocked`, reported once, never retried here.
 */
class NodePresenceService : Service() {
  companion object {
    private const val TAG = "HermesNodePresence"
    private const val CHANNEL = "hermes_node_camera"
    private const val NOTIFICATION_ID = 7303
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    // A null intent is the OS re-creating a killed service; a stale permit is any start that did not come from the module.
    if (intent == null || !NodePresence.permitFresh() || !NodePresence.appVisible(this)) {
      Log.i(TAG, "start refused: no fresh permit")
      stopSelf()
      return START_NOT_STICKY
    }
    try {
      goForeground()
    } catch (e: Exception) {
      // ForegroundServiceStartNotAllowedException / MissingForegroundServiceTypePermission / SecurityException.
      Log.w(TAG, "foreground refused: ${e.javaClass.simpleName}")
      NodePresence.failStart(e.javaClass.simpleName.ifEmpty { "refused" })
      stopSelf()
      return START_NOT_STICKY
    }
    NodePresence.serviceReady()
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    NodePresence.serviceGone()
    super.onDestroy()
  }

  private fun goForeground() {
    createChannel()
    val n = notification()
    if (Build.VERSION.SDK_INT >= 30) {
      startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA)
    } else {
      startForeground(NOTIFICATION_ID, n)
    }
  }

  private fun createChannel() {
    if (Build.VERSION.SDK_INT < 26) return
    val nm = getSystemService(NotificationManager::class.java)
    nm.createNotificationChannel(
      NotificationChannel(CHANNEL, getString(R.string.hermes_node_camera_channel), NotificationManager.IMPORTANCE_LOW)
        .apply { setShowBadge(false) },
    )
  }

  private fun notification(): Notification {
    val launch = packageManager.getLaunchIntentForPackage(packageName)
    val pi = launch?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }
    return NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(R.drawable.ic_hermes_notification)
      .setContentTitle(getString(R.string.hermes_node_camera_title))
      .setContentText(getString(R.string.hermes_node_camera_text))
      .setOngoing(true)
      .setSilent(true)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setContentIntent(pi)
      .build()
  }
}
