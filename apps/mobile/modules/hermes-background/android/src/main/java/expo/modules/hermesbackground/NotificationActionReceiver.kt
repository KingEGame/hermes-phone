package expo.modules.hermesbackground

import android.app.KeyguardManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput

/**
 * Buttons on a "Hermes replied" notification.
 *
 * - «Стоп» posts `/stop` to that session (the gateway runs it as a command).
 * - «Ответить» takes the text from the notification's RemoteInput and posts it as the next user
 *   message; the platform only offers inline reply where it is supported.
 *
 * Both are plain broadcasts to this app's own receiver (exported=false): the notification is the
 * only sender, and the payload (a session id + at most one message) never leaves the app.
 * The notification is cancelled the moment the user taps — so the actions cannot be replayed, and a
 * delivered answer never leaves a stale card in the shade. When the PC cannot be reached the
 * service posts a short "не отправлено" note instead of failing silently.
 */
class NotificationActionReceiver : BroadcastReceiver() {
  companion object {
    private const val TAG = "HermesBackground"

    const val ACTION_STOP = "expo.modules.hermesbackground.action.STOP"
    const val ACTION_REPLY = "expo.modules.hermesbackground.action.REPLY"
    const val EXTRA_SESSION = "sessionId"
    const val EXTRA_NOTIFICATION = "notificationId"
    const val REPLY_KEY = "replyText"

    private fun base(context: Context, action: String, sessionId: String, notificationId: Int): Intent =
      Intent(context, NotificationActionReceiver::class.java)
        .setAction(action)
        .putExtra(EXTRA_SESSION, sessionId)
        .putExtra(EXTRA_NOTIFICATION, notificationId)

    /** «Стоп». Immutable: nothing is written into it by the system. */
    fun pendingStop(context: Context, sessionId: String, notificationId: Int): PendingIntent =
      PendingIntent.getBroadcast(
        context,
        ("stop:" + sessionId).hashCode(),
        base(context, ACTION_STOP, sessionId, notificationId),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )

    /** «Ответить». Must be mutable — that is how the RemoteInput text is attached. */
    fun pendingReply(context: Context, sessionId: String, notificationId: Int): PendingIntent =
      PendingIntent.getBroadcast(
        context,
        ("reply:" + sessionId).hashCode(),
        base(context, ACTION_REPLY, sessionId, notificationId),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
      )
  }

  override fun onReceive(context: Context, intent: Intent) {
    val sessionId = intent.getStringExtra(EXTRA_SESSION) ?: return
    val notificationId = intent.getIntExtra(EXTRA_NOTIFICATION, sessionId.hashCode())
    val text = when (intent.action) {
      ACTION_STOP -> "/stop"
      ACTION_REPLY -> {
        val typed = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(REPLY_KEY)?.toString()
        typed?.trim()?.takeIf { it.isNotEmpty() }
      }
      else -> null
    } ?: return

    // «Unlock to send» is a phone-wide rule, and an answer typed into the shade is a send like any
    // other. A receiver cannot show a biometric prompt, so while the phone is locked the answer is
    // not posted; the consumed card is replaced by a note saying why. «Стоп» is a command, not a
    // message, so it is not gated.
    if (intent.action == ACTION_REPLY && lockedOut(context)) {
      cancel(context, notificationId)
      HermesBridgeService.notifyLocked(context, sessionId)
      return
    }

    // The card has done its job the instant it is answered: drop it (and its actions) now, before
    // the network call, so the shade never shows an answerable notification for a sent reply.
    cancel(context, notificationId)

    val pending = goAsync()
    Thread({
      try {
        if (!BridgePost.send(context, sessionId, text) && !HermesBridgeService.appInForeground) {
          HermesBridgeService.notifyUndelivered(context, sessionId, text)
        }
      } finally {
        pending.finish()
      }
    }, "hermes-notification-action").start()
  }

  private fun cancel(context: Context, notificationId: Int) {
    try {
      NotificationManagerCompat.from(context).cancel(notificationId)
    } catch (e: SecurityException) {
      Log.w(TAG, "cancel notification: ${e.message}")
    }
  }

  /** "Unlock to send" is on and the phone is behind its lock screen right now. */
  private fun lockedOut(context: Context): Boolean {
    if (!BridgePrefs.privacy(context).lockSend) return false
    return try {
      val km = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
      km?.isDeviceLocked == true
    } catch (e: Exception) {
      Log.w(TAG, "keyguard: ${e.message}")
      false
    }
  }
}
