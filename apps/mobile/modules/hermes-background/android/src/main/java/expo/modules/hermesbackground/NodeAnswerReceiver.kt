package expo.modules.hermesbackground

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.app.NotificationManagerCompat

/**
 * An option button on a Mate node card. Not exported: only this app's own notification sends to it.
 * The card is cancelled at once (so the buttons cannot be tapped twice), the answer is stored, and JS is
 * poked to write it into the node outbox — where it is replayed if the PC is away.
 */
class NodeAnswerReceiver : BroadcastReceiver() {
  companion object {
    const val ACTION_ANSWER = "expo.modules.hermesbackground.action.NODE_ANSWER"
    const val EXTRA_QUESTION = "questionId"
    const val EXTRA_CHOICE = "choice"
    const val EXTRA_NOTIFICATION = "notificationId"

    /** Immutable: nothing is written into it by the system. One request code per (question, option). */
    fun pendingAnswer(context: Context, questionId: String, choice: String, notificationId: Int): PendingIntent =
      PendingIntent.getBroadcast(
        context,
        ("node-answer:$questionId:$choice").hashCode(),
        Intent(context, NodeAnswerReceiver::class.java)
          .setAction(ACTION_ANSWER)
          .putExtra(EXTRA_QUESTION, questionId)
          .putExtra(EXTRA_CHOICE, choice)
          .putExtra(EXTRA_NOTIFICATION, notificationId),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
  }

  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != ACTION_ANSWER) return
    val questionId = intent.getStringExtra(EXTRA_QUESTION) ?: return
    val choice = intent.getStringExtra(EXTRA_CHOICE) ?: return
    val notificationId = intent.getIntExtra(EXTRA_NOTIFICATION, NodeBridge.notificationId(questionId))
    try {
      NotificationManagerCompat.from(context).cancel(notificationId)
    } catch (e: SecurityException) {
      Log.w("HermesNode", "cancel: ${e.message}")
    }
    NodeBridge.pushAnswer(context, questionId, choice)
  }
}
